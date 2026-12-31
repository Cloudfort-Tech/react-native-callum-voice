// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import org.json.JSONArray
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The UDP data plane. A short-lived token issued on the WebSocket control
 * channel authenticates these datagrams, so voice travels without WebSocket
 * framing or TCP head-of-line blocking while still being billed and gated by
 * the account's plan. Port of
 * ir.cloudfort.callum.voice.transport.UdpDataChannel (Java SDK).
 */
class UdpDataChannel : AutoCloseable {
    companion object {
        /** One datagram is a whole v2 frame, PCM fallback included. */
        private const val MAX_DATAGRAM_BYTES = CallumProtocol.MAX_PACKET_BYTES
        private const val KEEPALIVE_INTERVAL_MS = 10_000L
        private const val HANDSHAKE_RESEND_MS = 700L

        /** Every ping is answered; this long without any datagram means the path is gone. */
        private const val SILENCE_LIMIT_MS = 25_000L

        /**
         * Positions travel as plain JSON numbers; trailing zeros would only waste
         * bytes in a datagram that has to stay under the path MTU.
         */
        fun trim(value: Float, decimals: Int): String {
            val scale = Math.pow(10.0, decimals.toDouble())
            val rounded = Math.round(value * scale) / scale
            if (rounded == Math.floor(rounded) && !rounded.isInfinite()) {
                return rounded.toLong().toString()
            }
            var text = rounded.toString()
            if (text.contains('.')) {
                text = text.trimEnd('0').trimEnd('.')
            }
            return text
        }

        /** Resolve to an IPv4 target: the relay advertises an A record for its UDP port. */
        fun resolveIPv4(hostName: String?): InetAddress? {
            val all = InetAddress.getAllByName(hostName)
            for (address in all) {
                if (address is Inet4Address) return address
            }
            return if (all.isNotEmpty()) all[0] else null
        }
    }

    interface Listener {
        /** Audio payload for a peer, sequence header already removed. */
        fun onAudio(peerId: String, seq: Long, frame: ByteArray)

        /** Raw spatial JSON for a peer. */
        fun onSpatial(peerId: String, json: String)

        /** Round trip measured on the data plane, in nanoseconds. */
        fun onRoundTrip(nanos: Long)

        /** Handshake accepted: the room codec plus everyone already in it. */
        fun onAcknowledged(codec: String, peers: List<String>)

        /** The server refused the token or the socket died. */
        fun onFailed(reason: String)
    }

    private val socket = DatagramSocket().also { it.setReceiveBufferSize(256 * 1024) }
    private val receiveBuf = ByteArray(MAX_DATAGRAM_BYTES)
    private val running = AtomicBoolean(false)
    private val failed = AtomicBoolean(false)

    @Volatile
    private var lastReceivedNs = 0L
    private val handshakeLatch = CountDownLatch(1)

    @Volatile
    var isBound = false
        private set

    @Volatile
    var rttNanos = 0L
        private set

    @Volatile
    private var acknowledged = false

    private var listener: Listener? = null
    private var host: InetAddress? = null
    private var port = 0
    private var token = ""
    private var room = ""
    private var peer = ""
    private var receiveThread: Thread? = null
    private var keepaliveThread: Thread? = null

    fun setListener(listener: Listener?) {
        this.listener = listener
    }

    /**
     * Bind, authenticate, and start receiving. Returns false when the server
     * never answers the handshake, which lets the caller keep voice flowing over
     * the control connection in the exact same v2 framing.
     */
    fun bind(
        hostName: String?,
        port: Int,
        token: String?,
        room: String?,
        peerId: String?,
        codec: String,
        frameMs: Int,
        spatial: Boolean,
        timeoutMs: Long,
    ): Boolean {
        this.port = port
        this.token = token ?: ""
        this.room = room ?: ""
        this.peer = peerId ?: ""

        val address = try {
            resolveIPv4(hostName) ?: run {
                fail("dns: no A record for $hostName")
                return false
            }
        } catch (e: Exception) {
            fail("dns: ${e.message}")
            return false
        }
        this.host = address

        running.set(true)
        receiveThread = Thread(this::receiveLoop, "CallumUdp-Rx").apply {
            isDaemon = true
            start()
        }

        val handshake = try {
            val hs = JSONObject()
            hs.put("token", this.token)
            hs.put("room", this.room)
            hs.put("peer", this.peer)
            hs.put("proto", 2)
            hs.put("codec", codec)
            hs.put("frame_ms", frameMs)
            hs.put("spatial", spatial)
            hs.put("client_ts_ns", System.currentTimeMillis() * 1_000_000L)

            CallumProtocol.encodeHandshake(this.room, this.peer, hs.toString())
        } catch (e: Exception) {
            fail("udp handshake failed: ${e.message}")
            return false
        }

        try {
            // A single datagram can be lost, so it is repeated until it is answered.
            val deadline = System.nanoTime() + timeoutMs * 1_000_000L
            var leftMs = timeoutMs
            while (leftMs > 0) {
                send(handshake)
                if (handshakeLatch.await(minOf(leftMs, HANDSHAKE_RESEND_MS), TimeUnit.MILLISECONDS)) break
                leftMs = (deadline - System.nanoTime()) / 1_000_000L
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }

        if (!acknowledged) {
            isBound = false
            fail("udp handshake timed out")
            return false
        }

        keepaliveThread = Thread(this::keepaliveLoop, "CallumUdp-Ka").apply {
            isDaemon = true
            start()
        }
        return true
    }

    private fun receiveLoop() {
        val packet = DatagramPacket(receiveBuf, receiveBuf.size)
        try {
            while (running.get()) {
                socket.receive(packet)
                val pkt = CallumProtocol.tryDecode(receiveBuf, 0, packet.length)
                packet.setLength(receiveBuf.size)
                lastReceivedNs = System.nanoTime()
                if (pkt != null) handle(pkt)
            }
        } catch (e: Exception) {
            if (running.get()) fail("udp receive failed: ${e.message}")
        }
    }

    private fun handle(pkt: CallumProtocol.Packet) {
        when (pkt.type) {
            CallumProtocol.TYPE_ACK -> if (handshakeLatch.count > 0) {
                acknowledged = true
                isBound = true
                var codec = "pcm16"
                val peers = ArrayList<String>()
                try {
                    val ack = JSONObject(String(pkt.payload, StandardCharsets.UTF_8))
                    codec = ack.optString("codec", "pcm16")
                    val list: JSONArray? = ack.optJSONArray("peers")
                    if (list != null) {
                        for (i in 0 until list.length()) peers.add(list.optString(i))
                    }
                } catch (ignored: Exception) {
                    // An ack without a readable body still means the plane is up.
                }
                listener?.onAcknowledged(codec, peers)
                handshakeLatch.countDown()
            }

            CallumProtocol.TYPE_AUDIO -> {
                val seq = CallumProtocol.readAudioSeq(pkt.payload)
                if (seq < 0) return
                listener?.onAudio(pkt.peerId, seq, CallumProtocol.audioFrame(pkt.payload))
            }

            CallumProtocol.TYPE_SPATIAL ->
                listener?.onSpatial(pkt.peerId, String(pkt.payload, StandardCharsets.UTF_8))

            CallumProtocol.TYPE_PONG -> {
                val clientTs = CallumProtocol.readTsNs(pkt.payload, 0)
                if (clientTs <= 0) return
                val now = System.currentTimeMillis() * 1_000_000L
                rttNanos = maxOf(0L, now - clientTs)
                listener?.onRoundTrip(rttNanos)
            }

            CallumProtocol.TYPE_ERROR -> {
                val reason = String(pkt.payload, StandardCharsets.UTF_8)
                fail(if (reason.isEmpty()) "server rejected the udp session" else reason)
                handshakeLatch.countDown()
            }

            else -> {}
        }
    }

    private fun keepaliveLoop() {
        try {
            while (running.get() && isBound) {
                TimeUnit.MILLISECONDS.sleep(KEEPALIVE_INTERVAL_MS)
                if (!running.get() || !isBound) return
                if (System.nanoTime() - lastReceivedNs > SILENCE_LIMIT_MS * 1_000_000L) {
                    fail("udp went silent")
                    return
                }
                sendPing()
            }
        } catch (e: InterruptedException) {
            Thread.currentThread().interrupt()
        }
    }

    /**
     * Ask the relay to echo our stamp back; the answer updates [rttNanos].
     * Eight bytes, big-endian, exactly what the Go decoder reads.
     */
    fun sendPing() {
        if (!isBound) return
        val ts = System.currentTimeMillis() * 1_000_000L
        val payload = ByteBuffer.allocate(8).putLong(ts).array()
        send(CallumProtocol.encode(CallumProtocol.TYPE_PING, room, peer, payload))
    }

    fun sendAudio(seq: Long, frame: ByteArray, offset: Int, length: Int) {
        if (!isBound) return
        val payload = ByteArray(CallumProtocol.SEQ_HEADER_BYTES + length)
        ByteBuffer.wrap(payload).putInt((seq and 0xFFFFFFFFL).toInt())
        System.arraycopy(frame, offset, payload, CallumProtocol.SEQ_HEADER_BYTES, length)
        send(CallumProtocol.encode(CallumProtocol.TYPE_AUDIO, room, peer, payload))
    }

    fun sendSpatial(x: Float, y: Float, z: Float, gain: Float) {
        if (!isBound) return
        val json = "{\"x\":" + trim(x, 4) + ",\"y\":" + trim(y, 4) +
            ",\"z\":" + trim(z, 4) + ",\"gain\":" + trim(gain, 3) + "}"
        send(CallumProtocol.encodeSpatial(room, peer, json))
    }

    private fun send(datagram: ByteArray) {
        try {
            socket.send(DatagramPacket(datagram, datagram.size, host, port))
        } catch (e: Exception) {
            fail("udp send failed: ${e.message}")
        }
    }

    private fun fail(reason: String) {
        isBound = false
        // One failure is one report: after a send error the receive loop fails as well.
        val first = failed.compareAndSet(false, true)
        handshakeLatch.countDown()
        if (first) listener?.onFailed(reason)
    }

    override fun close() {
        if (isBound) {
            isBound = false
            try {
                send(CallumProtocol.encodeBye(room, peer))
            } catch (ignored: Exception) {
                // best effort
            }
        }
        running.set(false)
        socket.close()
        receiveThread?.interrupt()
        keepaliveThread?.interrupt()
    }
}
