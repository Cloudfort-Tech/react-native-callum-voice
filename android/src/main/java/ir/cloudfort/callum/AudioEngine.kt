// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AutomaticGainControl
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.util.Log
import java.util.concurrent.ConcurrentHashMap

/**
 * AudioRecord capture (48 kHz mono int16, VOICE_COMMUNICATION profile) and
 * stereo AudioTrack playback with per-peer spatial gains, platform effect
 * attachment and honest reporting of which effects the device actually gave
 * us. Port of ir.cloudfort.callum.voice.AudioEngine (Java SDK).
 */
class AudioEngine(
    val sampleRate: Int = 48000,
    private var context: Context? = null,
) {
    companion object {
        private const val TAG = "CallumAudioEngine"
        private const val PEER_RING_CAPACITY = 96000 // ~2s at 48 kHz
        private const val FRAME_SAMPLES = 960        // 20ms at 48 kHz
        private const val JITTER_FRAMES = 4          // 80ms jitter buffer
        private const val MIX_SAMPLES = FRAME_SAMPLES * JITTER_FRAMES // 3840

        /** Fraction of the remaining gain error closed per mixer callback. */
        private const val GAIN_SLEW = 0.25f
    }

    /**
     * Ring buffer for one peer's decoded PCM, mixed into the stereo output with
     * its spatial gains.
     */
    private class PeerRing {
        private val buffer = ShortArray(PEER_RING_CAPACITY)
        private var writePos = 0
        private var length = 0
        private val lock = Any()
        private var leftGain = 1f
        private var rightGain = 1f
        private var targetLeft = 1f
        private var targetRight = 1f

        fun enqueue(samples: ShortArray) {
            synchronized(lock) {
                if (length + samples.size > PEER_RING_CAPACITY) {
                    val drop = length + samples.size - PEER_RING_CAPACITY
                    length -= drop
                }
                for (i in samples.indices) {
                    buffer[(writePos + i) % PEER_RING_CAPACITY] = samples[i]
                }
                writePos = (writePos + samples.size) % PEER_RING_CAPACITY
                length += samples.size
            }
        }

        /**
         * Add this peer's queued audio into a stereo interleaved mix buffer with
         * its spatial gains. Accumulating rather than replacing is what lets more
         * than one peer be heard at a time.
         *
         * @param interleaved L,R,L,R… destination
         * @param maxFrames   frames (not samples) to consume
         * @return frames mixed
         */
        fun mixIntoStereo(interleaved: ShortArray, maxFrames: Int): Int {
            synchronized(lock) {
                val frames = minOf(length, maxFrames)
                if (frames == 0) return 0

                // Slew toward the target so a peer crossing the field does not
                // step-click. One step per call, which is one mixer callback.
                leftGain += (targetLeft - leftGain) * GAIN_SLEW
                rightGain += (targetRight - rightGain) * GAIN_SLEW

                val start = (writePos - length + PEER_RING_CAPACITY) % PEER_RING_CAPACITY
                val capacity = interleaved.size / 2
                for (i in 0 until frames) {
                    val sample = buffer[(start + i) % PEER_RING_CAPACITY]
                    if (i >= capacity) break
                    interleaved[i * 2] = addClamped(interleaved[i * 2], sample * leftGain)
                    interleaved[i * 2 + 1] = addClamped(interleaved[i * 2 + 1], sample * rightGain)
                }
                length -= frames
                return frames
            }
        }

        /** Spatial placement for this peer; the mixer slews toward it. */
        fun setGains(left: Float, right: Float) {
            synchronized(lock) {
                targetLeft = left
                targetRight = right
            }
        }

        fun available(): Int = synchronized(lock) { length }

        fun clear() {
            synchronized(lock) {
                writePos = 0
                length = 0
            }
        }

        private fun addClamped(current: Short, addition: Float): Short {
            val sum = current + addition.toDouble()
            return when {
                sum > Short.MAX_VALUE -> Short.MAX_VALUE
                sum < Short.MIN_VALUE -> Short.MIN_VALUE
                else -> sum.toInt().toShort()
            }
        }
    }

    fun interface AudioCapturedListener {
        fun onAudioCaptured(samples: ShortArray)
    }

    fun interface ErrorListener {
        fun onError(message: String)
    }

    private val peerQueues = ConcurrentHashMap<String, PeerRing>()

    private var recorder: AudioRecord? = null
    private var player: AudioTrack? = null
    private var captureThread: Thread? = null
    private var playbackThread: Thread? = null

    @Volatile
    private var captureRunning = false

    @Volatile
    private var playbackRunning = false

    private var volume = 1.0f

    /**
     * Loudspeaker preference, applied when the track exists. Null means the host has not
     * chosen: Android routes MODE_IN_COMMUNICATION to the earpiece, which a phone lying on a
     * table reports as "no audio comes back", so the default resolves to the loudspeaker.
     */
    private var speakerPreferred: Boolean? = null

    /**
     * Platform pre-processing on the capture path. Whether each effect exists at
     * all is a device property, so the applied state is readable rather than
     * assumed: VOICE_COMMUNICATION asks for the call profile, and
     * android.media.audiofx attaches the individual processors when the device
     * offers them.
     */
    private var echoCanceler: AcousticEchoCanceler? = null
    private var noiseSuppressor: NoiseSuppressor? = null
    private var gainControl: AutomaticGainControl? = null
    private var echoCancellationRequested = true
    private var noiseSuppressionRequested = true
    private var autoGainControlRequested = true

    private var capturedListener: AudioCapturedListener? = null
    private var errorListener: ErrorListener? = null

    fun setContext(context: Context?) {
        this.context = context
    }

    /** Request the platform processors before [startCapture]; all default to on. */
    fun setPlatformEffects(echoCancellation: Boolean, noiseSuppression: Boolean, autoGainControl: Boolean) {
        echoCancellationRequested = echoCancellation
        noiseSuppressionRequested = noiseSuppression
        autoGainControlRequested = autoGainControl
    }

    /** True only when the device exposes an echo canceler and it was attached. */
    fun isEchoCancellationApplied(): Boolean =
        echoCanceler?.enabled == true

    fun isNoiseSuppressionApplied(): Boolean =
        noiseSuppressor?.enabled == true

    fun isAutoGainControlApplied(): Boolean =
        gainControl?.enabled == true

    /** A requested effect the hardware does not provide, e.g. "noiseSuppression". */
    fun missingPlatformEffects(): List<String> {
        val missing = ArrayList<String>(3)
        if (echoCancellationRequested && !isEchoCancellationApplied()) missing.add("echoCancellation")
        if (noiseSuppressionRequested && !isNoiseSuppressionApplied()) missing.add("noiseSuppression")
        if (autoGainControlRequested && !isAutoGainControlApplied()) missing.add("autoGainControl")
        return missing
    }

    private fun attachPlatformEffects(sessionId: Int) {
        try {
            if (echoCancellationRequested && AcousticEchoCanceler.isAvailable()) {
                echoCanceler = AcousticEchoCanceler.create(sessionId)?.also { it.enabled = true }
            }
        } catch (e: Exception) {
            Log.w(TAG, "AcousticEchoCanceler unavailable: ${e.message}")
        }
        try {
            if (noiseSuppressionRequested && NoiseSuppressor.isAvailable()) {
                noiseSuppressor = NoiseSuppressor.create(sessionId)?.also { it.enabled = true }
            }
        } catch (e: Exception) {
            Log.w(TAG, "NoiseSuppressor unavailable: ${e.message}")
        }
        try {
            if (autoGainControlRequested && AutomaticGainControl.isAvailable()) {
                gainControl = AutomaticGainControl.create(sessionId)?.also { it.enabled = true }
            }
        } catch (e: Exception) {
            Log.w(TAG, "AutomaticGainControl unavailable: ${e.message}")
        }
    }

    private fun releasePlatformEffects() {
        echoCanceler?.release()
        echoCanceler = null
        noiseSuppressor?.release()
        noiseSuppressor = null
        gainControl?.release()
        gainControl = null
    }

    fun setAudioCapturedListener(listener: AudioCapturedListener?) {
        capturedListener = listener
    }

    fun setErrorListener(listener: ErrorListener?) {
        errorListener = listener
    }

    /** Start capturing audio from the microphone. */
    fun startCapture() {
        if (captureRunning) return

        var minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) minBuf = 4096

        val record = AudioRecord(
            MediaRecorder.AudioSource.VOICE_COMMUNICATION,
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            minBuf * 2,
        )

        if (record.state != AudioRecord.STATE_INITIALIZED) {
            record.release()
            errorListener?.onError("AudioRecord failed to initialize")
            return
        }

        recorder = record
        record.startRecording()
        attachPlatformEffects(record.audioSessionId)
        captureRunning = true

        captureThread = Thread(this::captureLoop, "CallumAudio-Capture").apply {
            isDaemon = true
            start()
        }
    }

    private fun captureLoop() {
        val buffer = ShortArray(FRAME_SAMPLES) // 20ms at 48 kHz
        try {
            while (captureRunning) {
                val read = recorder?.read(buffer, 0, buffer.size) ?: -1
                if (read > 0) {
                    val samples = buffer.copyOf(read)
                    capturedListener?.onAudioCaptured(samples)
                } else if (read < 0) {
                    errorListener?.onError("AudioRecord read error: $read")
                    Thread.sleep(10)
                }
            }
        } catch (e: Exception) {
            if (captureRunning) errorListener?.onError("Capture error: ${e.message}")
        }
    }

    fun stopCapture() {
        captureRunning = false
        releasePlatformEffects()
        captureThread?.let {
            try {
                it.join(2000)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        captureThread = null

        recorder?.let {
            try {
                it.stop()
            } catch (ignored: Exception) {
            }
            it.release()
        }
        recorder = null
    }

    /** Start playback engine (mixer ready to accept peer audio). */
    fun startPlayback() {
        if (playbackRunning) return

        var minBuf = AudioTrack.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_OUT_STEREO,
            AudioFormat.ENCODING_PCM_16BIT,
        )
        if (minBuf <= 0) minBuf = 4096

        // Buffer sizes are in bytes: two channels x two bytes per frame.
        val trackBuf = maxOf(minBuf * 8, MIX_SAMPLES * 2 * 2)

        val attrs = AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH)
            .build()

        val fmt = AudioFormat.Builder()
            .setSampleRate(sampleRate)
            .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
            .setChannelMask(AudioFormat.CHANNEL_OUT_STEREO)
            .build()

        val track = AudioTrack.Builder()
            .setAudioAttributes(attrs)
            .setAudioFormat(fmt)
            .setBufferSizeInBytes(trackBuf)
            .setTransferMode(AudioTrack.MODE_STREAM)
            .build()

        if (track.state != AudioTrack.STATE_INITIALIZED) {
            track.release()
            errorListener?.onError("AudioTrack failed to initialize")
            return
        }

        player = track
        track.play()
        playbackRunning = true
        track.setVolume(1.0f)

        try {
            val am = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            if (am != null) {
                am.mode = AudioManager.MODE_IN_COMMUNICATION
                val max = am.getStreamMaxVolume(AudioManager.STREAM_VOICE_CALL)
                val target = (max * 0.8f).toInt()
                if (target > 0) {
                    am.setStreamVolume(AudioManager.STREAM_VOICE_CALL, target, 0)
                }
                // The output device is chosen on the track itself, so it only works once the
                // track exists: a setSpeakerphoneOn() issued before the room was joined used to
                // be dropped, and MODE_IN_COMMUNICATION then keeps the earpiece.
                applyOutputRouting(am)
            }
        } catch (ignored: Exception) {
        }

        playbackThread = Thread(this::playbackLoop, "CallumAudio-Playback").apply {
            isDaemon = true
            start()
        }
    }

    private fun playbackLoop() {
        // Stereo interleaved: two shorts per frame, which is what carries a
        // peer's left/right spatial gains to the ear that should hear them.
        val mixBuffer = ShortArray(MIX_SAMPLES * 2)
        // Jitter pre-buffer, in samples: PeerRing.available() counts mono samples, so the
        // threshold this replaces was written in frames and opened on 16 samples (0.33 ms)
        // instead of 80 ms of audio — no jitter cover at all.
        var warmupSamples = FRAME_SAMPLES * JITTER_FRAMES

        try {
            while (playbackRunning) {
                mixBuffer.fill(0)
                var hasData = false

                if (warmupSamples > 0) {
                    var totalAvailable = 0
                    for (ring in peerQueues.values) totalAvailable += ring.available()
                    if (totalAvailable < warmupSamples) {
                        player?.write(mixBuffer, 0, mixBuffer.size)
                        Thread.sleep(10)
                        continue
                    }
                    warmupSamples = 0
                }

                for (ring in peerQueues.values) {
                    if (ring.mixIntoStereo(mixBuffer, MIX_SAMPLES) > 0) hasData = true
                }

                player?.write(mixBuffer, 0, mixBuffer.size)

                if (!hasData) Thread.sleep(10)
            }
        } catch (e: Exception) {
            if (playbackRunning) errorListener?.onError("Playback error: ${e.message}")
        }
    }

    fun stopPlayback() {
        playbackRunning = false
        playbackThread?.let {
            try {
                it.join(2000)
            } catch (e: InterruptedException) {
                Thread.currentThread().interrupt()
            }
        }
        playbackThread = null

        player?.let {
            try {
                it.stop()
            } catch (ignored: Exception) {
            }
            try {
                it.flush()
            } catch (ignored: Exception) {
            }
            it.release()
        }
        player = null
    }

    /** Enqueue PCM 16-bit mono samples from a remote peer for playback. */
    fun enqueuePeerAudio(peerId: String, samples: ShortArray) {
        peerQueues.getOrPut(peerId) { PeerRing() }.enqueue(samples)
    }

    /**
     * Place a peer in the stereo field. Gains are linear per ear and the mixer
     * slews toward them, so a call here does not click.
     */
    fun setPeerGains(peerId: String, left: Float, right: Float) {
        peerQueues.getOrPut(peerId) { PeerRing() }.setGains(left, right)
    }

    /** Remove a peer's buffers. */
    fun removePeer(peerId: String) {
        peerQueues.remove(peerId)?.clear()
    }

    /** Clear all peer buffers without stopping playback. */
    fun clearPeers() {
        for (ring in peerQueues.values) ring.clear()
        peerQueues.clear()
    }

    /** Set the playback volume (0.0 to 2.0). */
    fun setPlaybackVolume(volume: Float) {
        this.volume = volume.coerceIn(0f, 2f)
        player?.setVolume(this.volume)
    }

    /** Switch audio output between earpiece and loudspeaker. */
    fun setSpeakerphoneOn(on: Boolean) {
        // Remembered even before a track exists: startPlayback applies the stored choice, so a
        // route picked while connecting is not silently dropped.
        speakerPreferred = on
        try {
            val am = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return
            am.mode = AudioManager.MODE_IN_COMMUNICATION
            applyOutputRouting(am)
        } catch (e: Exception) {
            errorListener?.onError("SetSpeakerphone failed: ${e.message}")
        }
    }

    /**
     * Which route a new AudioTrack is aimed at: the loudspeaker until the host asks for the
     * earpiece. A phone nobody holds to its ear reads an earpiece route as "no audio comes
     * back", so the speaker is the default and the choice is queryable without a track.
     */
    fun preferSpeaker(): Boolean = speakerPreferred ?: true

    /**
     * Aim the live AudioTrack at the loudspeaker or the earpiece.
     *
     * [AudioManager.setSpeakerphoneOn] is kept as the pre-API-23 fallback only: on a modern
     * device it recreates the AudioTrack, which drops this preference and the buffered audio
     * with it.
     */
    private fun applyOutputRouting(am: AudioManager) {
        val speaker = preferSpeaker()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.M && player != null) {
            var targetDevice: AudioDeviceInfo? = null
            for (dev in am.getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
                if (speaker && dev.type == AudioDeviceInfo.TYPE_BUILTIN_SPEAKER) {
                    targetDevice = dev
                    break
                }
                if (!speaker && dev.type == AudioDeviceInfo.TYPE_BUILTIN_EARPIECE) {
                    targetDevice = dev
                    break
                }
            }
            if (targetDevice != null) {
                val ok = player!!.setPreferredDevice(targetDevice)
                Log.d(TAG, "setPreferredDevice type=${targetDevice.type} result=$ok")
            } else {
                Log.d(TAG, "No output device found for speaker=$speaker")
            }
        } else {
            @Suppress("DEPRECATION")
            am.isSpeakerphoneOn = speaker
        }
    }

    /** Release all resources. */
    fun dispose() {
        stopCapture()
        stopPlayback()
        clearPeers()

        try {
            val am = context?.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
            am?.mode = AudioManager.MODE_NORMAL
        } catch (ignored: Exception) {
        }
    }
}
