// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import android.Manifest
import android.content.pm.PackageManager
import android.media.AudioManager
import android.util.Base64
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import org.json.JSONObject
import java.util.concurrent.ConcurrentHashMap

/**
 * React Native Android module for Callum voice: owns the protocol v2 data
 * plane (Opus capture/decode, authenticated UDP with WebSocket fallback
 * carriage, noise gate, spatial mixing, measured RTT) and the audio engine.
 *
 * The JavaScript layer (src/VoiceClient.ts) owns the control channel and the
 * app-facing API; binary v2 frames cross the bridge as base64 strings because
 * Hermes does not guarantee atob/btoa and ArrayBuffer bridge support varies by
 * RN version. Event contract: a single "onVoiceEvent" emitter whose `type` is
 * one of degraded / codec / transport / latency / peerMoved / peerJoined /
 * peerLeft / peerLevel / outFrame / stats, handled in VoiceClient.handleNativeEvent.
 *
 * This is a port of ir.cloudfort.callum.voice.VoiceChannelV2 + AudioEngine
 * wiring from the Java SDK; divergence there is a bug here.
 */
class CallumVoiceModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    companion object {
        private const val MODULE_NAME = "CallumVoice"
        private const val EVENT_NAME = "onVoiceEvent"

        private const val SAMPLE_RATE_DEFAULT = 48000
        private const val FRAME_MS_DEFAULT = 20

        /** RTT probe + stats + presence reap cadence. */
        private const val HOUSEKEEPING_INTERVAL_MS = 2000L

        /** A peer with no audio and no spatial update this long is presumed gone. */
        private const val PEER_STALE_MS = 5000L

        /** Throttle for per-peer level events: 10 Hz is plenty for UI. */
        private const val PEER_LEVEL_INTERVAL_MS = 100L
    }

    override fun getName(): String = MODULE_NAME

    override fun getConstants(): Map<String, Any> = hashMapOf(
        "SAMPLE_RATE" to SAMPLE_RATE_DEFAULT,
        "FRAME_SIZE" to SAMPLE_RATE_DEFAULT * FRAME_MS_DEFAULT / 1000,
        "PROTOCOL_VERSION" to 2,
        "OPUS_AVAILABLE" to OpusCodec.isOpusAvailable(),
        "CODEC_LIBRARY" to OpusCodec.libraryName(),
    )

    // ── Session state ───────────────────────────────────────────────

    private val engineLock = Any()
    private var engine: AudioEngine? = null

    private val gate = NoiseGate()
    private val field = SpatialField()
    private val decoders = ConcurrentHashMap<String, OpusCodec.Decoder>()
    private val peerLastHeard = ConcurrentHashMap<String, Long>()
    private val peerLevelAt = ConcurrentHashMap<String, Long>()
    private val sendLock = Any()

    private var encoder: OpusCodec.Encoder? = null
    @Volatile
    private var udp: UdpDataChannel? = null

    /** The channel the current room uses, from the start of its handshake. */
    @Volatile
    private var udpWanted: UdpDataChannel? = null

    private var peerId: String = ""
    private var room: String = ""
    private var sampleRate: Int = SAMPLE_RATE_DEFAULT
    private var frameMs: Int = FRAME_MS_DEFAULT
    private var bitrate = 24000
    private var complexity = 5
    private var fecEnabled = true
    private var dtxEnabled = false
    private var lossPercent = 5
    private var wantOpus = true
    private var spatialEnabled = false
    private var udpTimeoutSeconds = 5

    private var roomCodec = CallumProtocol.CODEC_OPUS
    private var roomUsesOpus = true
    private var sendSeq = 0L

    @Volatile
    private var active = false

    @Volatile
    private var latencyNanos = 0L

    @Volatile
    private var micLevel = 0.0

    private var receiveUnsupportedReported = false
    private var transmitUnsupportedReported = false

    private var housekeeping: Thread? = null

    @Volatile
    private var housekeepingRunning = false

    // ── Bridge: events ──────────────────────────────────────────────

    private fun emitEvent(build: (WritableMap) -> Unit) {
        val map = Arguments.createMap()
        build(map)
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(EVENT_NAME, map)
        } catch (ignored: Exception) {
            // No JS surface (instance being torn down); the native session stands on its own.
        }
    }

    private fun emitDegraded(reason: String) = emitEvent {
        it.putString("type", "degraded")
        it.putString("reason", reason)
    }

    private fun emitCodec(codec: String) = emitEvent {
        it.putString("type", "codec")
        it.putString("codec", codec)
    }

    private fun emitTransport(name: String) = emitEvent {
        it.putString("type", "transport")
        it.putString("transport", name)
    }

    private fun emitLatency(micros: Long) = emitEvent {
        it.putString("type", "latency")
        it.putDouble("micros", micros.toDouble())
    }

    private fun emitOutFrame(bytes: ByteArray) = emitEvent {
        it.putString("type", "outFrame")
        it.putString("frame", Base64.encodeToString(bytes, Base64.NO_WRAP))
    }

    private fun codecName(): String =
        if (encoder != null) CallumProtocol.CODEC_OPUS else CallumProtocol.CODEC_PCM16

    private fun transportName(): String =
        if (udp?.isBound == true) "udp" else "websocket"

    // ── Bridge: session lifecycle ───────────────────────────────────

    @ReactMethod
    fun configureSession(params: ReadableMap, promise: Promise) {
        try {
            peerId = params.getString("peerId") ?: ""
            room = params.getString("room") ?: ""
            sampleRate = params.getInt("sampleRate").takeIf { it > 0 } ?: SAMPLE_RATE_DEFAULT
            frameMs = params.getInt("frameMs").takeIf { it > 0 } ?: FRAME_MS_DEFAULT
            bitrate = params.getInt("bitrate").takeIf { it > 0 } ?: bitrate
            complexity = if (params.hasKey("complexity")) params.getInt("complexity") else complexity
            fecEnabled = !params.hasKey("fec") || params.getBoolean("fec")
            dtxEnabled = params.hasKey("dtx") && params.getBoolean("dtx")
            lossPercent = if (params.hasKey("lossPercent")) params.getInt("lossPercent") else lossPercent
            wantOpus = params.getString("codec") != CallumProtocol.CODEC_PCM16
            udpTimeoutSeconds = if (params.hasKey("udpTimeoutSeconds")) {
                params.getInt("udpTimeoutSeconds")
            } else {
                udpTimeoutSeconds
            }

            if (params.hasKey("noiseGate")) params.getMap("noiseGate")?.let { ng ->
                gate.isEnabled = !ng.hasKey("enabled") || ng.getBoolean("enabled")
                if (ng.hasKey("threshold") && ng.getDouble("threshold") > 0) {
                    gate.threshold = ng.getDouble("threshold")
                }
                if (ng.hasKey("hangoverMs")) gate.hangoverMs = ng.getDouble("hangoverMs").toLong()
            }

            if (params.hasKey("spatial")) params.getMap("spatial")?.let { sp ->
                spatialEnabled = sp.hasKey("enabled") && sp.getBoolean("enabled")
                if (sp.hasKey("minDistance") && sp.getDouble("minDistance") > 0) {
                    field.minDistance = sp.getDouble("minDistance").toFloat()
                }
                if (sp.hasKey("maxDistance") && sp.getDouble("maxDistance") > 0) {
                    field.maxDistance = sp.getDouble("maxDistance").toFloat()
                }
            }

            val effects = if (params.hasKey("effects")) params.getMap("effects") else null
            val echoCancellation = effects == null || !effects.hasKey("echoCancellation") ||
                effects.getBoolean("echoCancellation")
            val noiseSuppression = effects == null || !effects.hasKey("noiseSuppression") ||
                effects.getBoolean("noiseSuppression")
            val autoGainControl = effects == null || !effects.hasKey("autoGainControl") ||
                effects.getBoolean("autoGainControl")

            stopSessionInternal()

            val newEngine = AudioEngine(sampleRate, reactApplicationContext)
            newEngine.setPlatformEffects(echoCancellation, noiseSuppression, autoGainControl)
            newEngine.setErrorListener { message -> emitDegraded("audio: $message") }
            synchronized(engineLock) { engine = newEngine }
            newEngine.startPlayback()

            active = false // the room codec pins the channel; setRoomCodec flips it
            startHousekeeping()
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("SESSION_ERROR", "configureSession failed: ${e.message}", e)
        }
    }

    @ReactMethod
    fun setRoomCodec(codec: String?, promise: Promise) {
        configureRoom(codec)
        promise.resolve(null)
    }

    @ReactMethod
    fun setUdpTarget(host: String?, port: Int, token: String?, promise: Promise) {
        if (host.isNullOrEmpty() || port == 0 || token.isNullOrEmpty() ||
            room.isEmpty() || peerId.isEmpty()
        ) {
            promise.resolve(null)
            return
        }

        closeUdp()

        val channel = try {
            UdpDataChannel()
        } catch (e: Exception) {
            emitDegraded("udp socket unavailable: ${e.message}")
            promise.resolve(null)
            return
        }

        udpWanted = channel
        channel.setListener(object : UdpDataChannel.Listener {
            override fun onAudio(peerId: String, seq: Long, frame: ByteArray) {
                handleAudioPayload(peerId, seq, frame)
            }

            override fun onSpatial(peerId: String, json: String) {
                handleSpatialJson(peerId, json)
            }

            override fun onRoundTrip(nanos: Long) {
                latencyNanos = nanos
                emitLatency(nanos / 1000L)
            }

            override fun onAcknowledged(codec: String, peers: List<String>) {
                if (udpWanted !== channel) return // its room was left during the handshake
                configureRoom(codec)
                emitTransport("udp")
            }

            override fun onFailed(reason: String) {
                if (udpWanted !== channel) return
                emitDegraded("udp: $reason")
                emitTransport("websocket")
            }
        })

        val codec = codecName()
        val targetRoom = room
        Thread({
            val ok = channel.bind(
                host, port, token, targetRoom, peerId, codec, frameMs, spatialEnabled,
                udpTimeoutSeconds.coerceAtLeast(1) * 1000L,
            )
            if (ok && udpWanted === channel) {
                udp = channel
            } else {
                channel.close()
            }
        }, "CallumUdp-Bind").apply {
            isDaemon = true
            start()
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun startCapture(promise: Promise) {
        val e = synchronized(engineLock) { engine }
        if (e == null) {
            promise.reject("AUDIO_ERROR", "session not configured")
            return
        }
        if (reactApplicationContext.checkSelfPermission(Manifest.permission.RECORD_AUDIO) !=
            PackageManager.PERMISSION_GRANTED
        ) {
            promise.reject("PERMISSION_DENIED", "Microphone permission not granted")
            return
        }
        try {
            e.setAudioCapturedListener { samples -> sendCaptured(samples) }
            e.startCapture()
            // Report honestly which platform effects the device actually gave us
            // instead of assuming the request was honoured.
            emitStats()
            promise.resolve(null)
        } catch (err: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to start audio capture: ${err.message}", err)
        }
    }

    @ReactMethod
    fun stopCapture(promise: Promise) {
        synchronized(engineLock) { engine }?.stopCapture()
        promise.resolve(null)
    }

    @ReactMethod
    fun stopSession(promise: Promise) {
        stopSessionInternal()
        promise.resolve(null)
    }

    /**
     * A v2 binary frame that arrived on the WebSocket control channel, relayed
     * from JS as base64 (WS fallback carriage). Frames for this peer are dropped
     * at the boundary, same as the Java SDK.
     */
    @ReactMethod
    fun deliverWsFrame(frameBase64: String) {
        val data = try {
            Base64.decode(frameBase64, Base64.NO_WRAP)
        } catch (e: IllegalArgumentException) {
            return
        }
        val pkt = CallumProtocol.tryDecode(data, 0, data.size) ?: return
        if (pkt.peerId == peerId) return

        when (pkt.type) {
            CallumProtocol.TYPE_AUDIO -> {
                val seq = CallumProtocol.readAudioSeq(pkt.payload)
                if (seq >= 0) handleAudioPayload(pkt.peerId, seq, CallumProtocol.audioFrame(pkt.payload))
            }

            CallumProtocol.TYPE_SPATIAL ->
                handleSpatialJson(pkt.peerId, String(pkt.payload, Charsets.UTF_8))

            CallumProtocol.TYPE_ACK -> {
                val codec = try {
                    JSONObject(String(pkt.payload, Charsets.UTF_8)).optString("codec", roomCodec)
                } catch (ignored: Exception) {
                    roomCodec
                }
                configureRoom(codec)
            }

            CallumProtocol.TYPE_ERROR -> emitDegraded(String(pkt.payload, Charsets.UTF_8))

            else -> {}
        }
    }

    @ReactMethod
    fun setLocalPosition(x: Double, y: Double, z: Double, gain: Double, promise: Promise) {
        publishPosition(x.toFloat(), y.toFloat(), z.toFloat(), gain.toFloat())
        promise.resolve(null)
    }

    @ReactMethod
    fun setSpeakerphoneOn(on: Boolean, promise: Promise) {
        val e = synchronized(engineLock) { engine }
        if (e == null) {
            promise.reject("AUDIO_ERROR", "session not configured")
            return
        }
        e.setSpeakerphoneOn(on)
        promise.resolve(null)
    }

    @ReactMethod
    fun configureAudioSession(promise: Promise) {
        try {
            val am = reactApplicationContext
                .getSystemService(android.content.Context.AUDIO_SERVICE) as? AudioManager
            am?.mode = AudioManager.MODE_IN_COMMUNICATION
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("AUDIO_ERROR", "Failed to configure audio session: ${e.message}", e)
        }
    }

    // ── Legacy v1 surface (kept for apps on the pre-v2 API) ────────

    @ReactMethod
    fun startAudioCapture(promise: Promise) = startCapture(promise)

    @ReactMethod
    fun stopAudioCapture(promise: Promise) = stopCapture(promise)

    @ReactMethod
    fun startAudioPlayback(promise: Promise) {
        val e = synchronized(engineLock) { engine }
        if (e == null) {
            promise.reject("AUDIO_ERROR", "session not configured")
            return
        }
        e.startPlayback()
        promise.resolve(null)
    }

    @ReactMethod
    fun stopAudioPlayback(promise: Promise) {
        // Playback lives for the whole session; apps tearing a call down call
        // stopSession, which stops it.
        promise.resolve(null)
    }

    @ReactMethod
    fun enqueuePeerAudio(peerId: String, samples: ReadableArray) {
        val pcm = ShortArray(samples.size())
        for (i in 0 until samples.size()) pcm[i] = samples.getInt(i).toShort()
        synchronized(engineLock) { engine }?.enqueuePeerAudio(peerId, pcm)
    }

    // ── v2 channel internals (port of VoiceChannelV2) ──────────────

    /**
     * Pin the negotiated codec. The room's first joiner decides it, so a late
     * joiner has to follow rather than insist: Opus and PCM frames never mix.
     */
    private fun configureRoom(codec: String?) {
        roomCodec = if (codec.isNullOrEmpty()) CallumProtocol.CODEC_OPUS else codec
        roomUsesOpus = roomCodec == CallumProtocol.CODEC_OPUS

        val want = roomUsesOpus && wantOpus
        if (want && encoder == null && OpusCodec.isEncodeSupported()) {
            try {
                encoder = OpusCodec.Encoder(
                    sampleRate, frameMs, bitrate, complexity, fecEnabled, lossPercent, dtxEnabled,
                )
            } catch (e: Exception) {
                // Encoding is a codec-availability question, not a session failure:
                // the frame payload becomes PCM inside v2 and the app hears why.
                emitDegraded("opus encode unavailable: ${e.message}")
            }
        } else if (!want && encoder != null) {
            encoder?.close()
            encoder = null
            clearPeers()
        }

        // v2 framing carries PCM too, so the channel is live as soon as the
        // relay has answered the handshake with a codec.
        active = true
        emitCodec(codecName())
    }

    /** Send captured microphone audio through gate → encoder → transport. */
    private fun sendCaptured(samples: ShortArray) {
        if (!active || samples.isEmpty()) return

        micLevel = NoiseGate.rms(samples, samples.size)
        // The gate runs before the encoder so silence costs no bandwidth and
        // the receiver keeps its comfort-noise / DTX state.
        if (gate.isEnabled && !gate.shouldTransmit(samples, samples.size)) return

        synchronized(sendLock) {
            val enc = encoder
            if (enc == null) {
                if (roomUsesOpus) {
                    // The room speaks Opus and this build cannot encode it.
                    // Sending PCM into it would corrupt every peer's stream, so the
                    // microphone stays quiet and the app is told once why.
                    if (!transmitUnsupportedReported) {
                        transmitUnsupportedReported = true
                        emitDegraded("opus codec not on the classpath; microphone not transmitted")
                    }
                    return
                }
                val bytes = OpusCodec.asBytes(samples, samples.size)
                emitFrame(bytes, 0, bytes.size)
                return
            }

            val frames = ArrayList<ByteArray>(2)
            enc.encode(samples, samples.size) { data, offset, size ->
                frames.add(data.copyOfRange(offset, offset + size))
            }
            for (frame in frames) emitFrame(frame, 0, frame.size)
        }
    }

    private fun emitFrame(frame: ByteArray, offset: Int, count: Int) {
        val seq = ++sendSeq
        val channel = udp
        if (channel != null && channel.isBound) {
            channel.sendAudio(seq, frame, offset, count)
            return
        }

        // WS fallback carriage: frame it and hand it to JS, which puts it on the
        // control socket's binary channel verbatim.
        val payload = ByteArray(CallumProtocol.SEQ_HEADER_BYTES + count)
        java.nio.ByteBuffer.wrap(payload).putInt((seq and 0xFFFFFFFFL).toInt())
        System.arraycopy(frame, offset, payload, CallumProtocol.SEQ_HEADER_BYTES, count)
        emitOutFrame(CallumProtocol.encode(CallumProtocol.TYPE_AUDIO, room, peerId, payload))
    }

    /** Publish where the local listener is; remote peers mix against this. */
    private fun publishPosition(x: Float, y: Float, z: Float, gain: Float) {
        field.setPosition(x, y, z)
        if (!spatialEnabled || !active) return

        val channel = udp
        if (channel != null && channel.isBound) {
            channel.sendSpatial(x, y, z, gain)
            return
        }

        val json = "{\"x\":" + UdpDataChannel.trim(x, 4) + ",\"y\":" + UdpDataChannel.trim(y, 4) +
            ",\"z\":" + UdpDataChannel.trim(z, 4) + ",\"gain\":" + UdpDataChannel.trim(gain, 3) + "}"
        emitOutFrame(CallumProtocol.encodeSpatial(room, peerId, json))
    }

    private fun handleAudioPayload(peer: String, seq: Long, frame: ByteArray) {
        if (frame.isEmpty()) return
        markPeerSeen(peer)

        val pcm = if (!roomUsesOpus) {
            OpusCodec.pcmFromLe16(frame)
        } else if (OpusCodec.isDecodeSupported()) {
            val decoder = decoders.getOrPut(peer) {
                OpusCodec.Decoder(sampleRate, frameMs)
            }
            decoder.decode(seq, frame)
        } else {
            // A room pinned to a codec this build cannot decode: the payload is
            // dropped and the app is told once, rather than playing noise.
            if (!receiveUnsupportedReported) {
                receiveUnsupportedReported = true
                emitDegraded("opus codec not on the classpath; cannot decode this room")
            }
            return
        }

        if (pcm.isNotEmpty()) {
            val e = synchronized(engineLock) { engine }
            e?.enqueuePeerAudio(peer, pcm)
            reportPeerLevel(peer, NoiseGate.rms(pcm, pcm.size))
        }
    }

    private fun handleSpatialJson(peer: String, json: String) {
        if (json.isEmpty() || json.length > 4096) return
        try {
            val pos = JSONObject(json)
            val x = pos.optDouble("x", 0.0).toFloat()
            val y = pos.optDouble("y", 0.0).toFloat()
            val z = pos.optDouble("z", 0.0).toFloat()

            markPeerSeen(peer)
            // The local listener owns the field: place this peer's stream in it.
            val gains = field.gainsFor(x, y, z, pos.optDouble("gain", 1.0).toFloat())
            synchronized(engineLock) { engine }?.setPeerGains(peer, gains.left, gains.right)

            emitEvent { ev ->
                ev.putString("type", "peerMoved")
                ev.putString("peerId", peer)
                ev.putDouble("x", x.toDouble())
                ev.putDouble("y", y.toDouble())
                ev.putDouble("z", z.toDouble())
            }
        } catch (ignored: Exception) {
            // A malformed position is dropped rather than breaking playback.
        }
    }

    private fun reportPeerLevel(peer: String, rms: Double) {
        val now = System.currentTimeMillis()
        val last = peerLevelAt[peer] ?: 0L
        if (now - last < PEER_LEVEL_INTERVAL_MS) return
        peerLevelAt[peer] = now
        emitEvent { ev ->
            ev.putString("type", "peerLevel")
            ev.putString("peerId", peer)
            ev.putDouble("rms", rms)
        }
    }

    private fun markPeerSeen(peer: String) {
        val now = System.currentTimeMillis()
        if (peerLastHeard.putIfAbsent(peer, now) == null) {
            emitEvent { ev ->
                ev.putString("type", "peerJoined")
                ev.putString("peerId", peer)
            }
        }
        peerLastHeard[peer] = now
    }

    private fun forgetPeer(peer: String) {
        peerLastHeard.remove(peer)
        peerLevelAt.remove(peer)
        decoders.remove(peer)?.close()
        synchronized(engineLock) { engine }?.removePeer(peer)
        emitEvent { ev ->
            ev.putString("type", "peerLeft")
            ev.putString("peerId", peer)
        }
    }

    private fun clearPeers() {
        for (decoder in decoders.values) decoder.close()
        decoders.clear()
        peerLastHeard.clear()
        peerLevelAt.clear()
        synchronized(engineLock) { engine }?.clearPeers()
    }

    // ── Housekeeping: ping, stats, presence ─────────────────────────

    private fun startHousekeeping() {
        if (housekeepingRunning) return
        housekeepingRunning = true
        housekeeping = Thread(this::runHousekeeping, "CallumHousekeeping").apply {
            isDaemon = true
            start()
        }
    }

    private fun runHousekeeping() {
        while (housekeepingRunning) {
            try {
                Thread.sleep(HOUSEKEEPING_INTERVAL_MS)
                if (!housekeepingRunning) return
                if (active) {
                    val channel = udp
                    if (channel != null && channel.isBound) {
                        // Measured RTT: the stamp only the receiver can resolve.
                        channel.sendPing()
                        latencyNanos = channel.rttNanos
                    }
                }
                reapStalePeers()
                emitStats()
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
                return
            } catch (e: Exception) {
                // A probe failure never takes the session down with it.
            }
        }
    }

    private fun reapStalePeers() {
        val now = System.currentTimeMillis()
        for ((peer, last) in peerLastHeard) {
            if (now - last > PEER_STALE_MS) forgetPeer(peer)
        }
    }

    private fun emitStats() {
        var lost = 0L
        var concealed = 0L
        for (decoder in decoders.values) {
            lost += decoder.lostFrames()
            concealed += decoder.concealedFrames()
        }
        val enc = encoder
        emitEvent { ev ->
            ev.putString("type", "stats")
            ev.putDouble("packetsLost", lost.toDouble())
            ev.putDouble("framesConcealed", concealed.toDouble())
            // True only when the encoder really carries in-band FEC redundancy.
            ev.putBoolean("inbandFec", enc != null && enc.usesInbandFec())
            ev.putDouble("micLevel", micLevel)
            ev.putString("transport", transportName())
            ev.putString("codec", codecName())
            ev.putBoolean("echoCancellation", synchronized(engineLock) { engine }?.isEchoCancellationApplied() == true)
            ev.putBoolean("noiseSuppression", synchronized(engineLock) { engine }?.isNoiseSuppressionApplied() == true)
            ev.putBoolean("autoGainControl", synchronized(engineLock) { engine }?.isAutoGainControlApplied() == true)
        }
    }

    // ── Teardown ────────────────────────────────────────────────────

    private fun closeUdp() {
        udpWanted = null
        val existing = udp
        udp = null
        existing?.close()
    }

    private fun stopSessionInternal() {
        active = false
        housekeepingRunning = false
        housekeeping?.interrupt()
        housekeeping = null

        closeUdp()

        synchronized(sendLock) {
            encoder?.close()
            encoder = null
        }
        clearPeers()

        val e = synchronized(engineLock) { engine }
        engine = null
        e?.dispose()

        receiveUnsupportedReported = false
        transmitUnsupportedReported = false
        latencyNanos = 0L
        micLevel = 0.0
        sendSeq = 0L
    }

    @Suppress("DEPRECATION") // still the teardown hook RN fires on bridge destroy
    override fun onCatalystInstanceDestroy() {
        super.onCatalystInstanceDestroy()
        stopSessionInternal()
    }
}
