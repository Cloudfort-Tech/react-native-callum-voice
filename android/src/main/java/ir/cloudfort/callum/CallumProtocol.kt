// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import java.nio.ByteBuffer
import java.nio.charset.StandardCharsets

/**
 * Callum wire protocol v2 — the byte layout the Go relay speaks. Port of
 * ir.cloudfort.callum.voice.wire.CallumProtocol (Java SDK); divergence there
 * is a bug here.
 *
 * <pre>
 * [1B magic=0xCF][1B version=2][1B type][1B roomLen][room][1B peerLen][peer][payload]
 * </pre>
 *
 * The same framing is used on the UDP data plane and, once negotiated, as the
 * payload of WebSocket binary frames, so a UDP peer and a WebSocket peer
 * exchange byte-identical audio. Identical to CallumProtocol.ts in this
 * package, Callum.Voice.Wire.CallumProtocol (.NET/Unity), web/callum-v2.js
 * and ir.cloudfort.callum.voice.wire.CallumProtocol (Java).
 */
object CallumProtocol {
    // Byte-typed constants cannot be `const` (the widening conversion is a call
    // expression), which costs nothing: object fields are static finals anyway.
    val MAGIC: Byte = 0xCF.toByte()
    val VERSION: Byte = 0x02

    val TYPE_HANDSHAKE: Byte = 0x01
    val TYPE_AUDIO: Byte = 0x02
    val TYPE_SPATIAL: Byte = 0x03
    val TYPE_PING: Byte = 0x04
    val TYPE_PONG: Byte = 0x05
    val TYPE_BYE: Byte = 0x06
    val TYPE_ACK: Byte = 0x07
    val TYPE_ERROR: Byte = 0x08

    const val CODEC_OPUS = "opus"
    const val CODEC_PCM16 = "pcm16"

    /** Audio payloads carry a sequence number so receivers can detect loss and run PLC. */
    const val SEQ_HEADER_BYTES = 4

    private const val MAX_ID_BYTES = 255

    /** 2 framing + 1 type + (1 + 255) room + (1 + 255) peer. */
    private const val MAX_HEADER_BYTES = 2 + 1 + 1 + MAX_ID_BYTES + 1 + MAX_ID_BYTES

    /**
     * Largest payload a v2 frame may carry. Sized for the codec a room falls back
     * to, not the preferred one: a 60 ms frame at 48 kHz PCM is 5760 bytes plus the
     * 4-byte sequence header, where an Opus packet never exceeds 1275. A cap sized
     * for Opus alone silently drops every frame of a room that pinned PCM.
     */
    private const val MAX_PAYLOAD_BYTES = 8192

    /** The whole frame: also the size a UDP receive buffer must be. */
    const val MAX_PACKET_BYTES = MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES

    /**
     * A decoded protocol v2 packet. The payload is copied out of the receive
     * buffer so callers may keep it.
     */
    class Packet(
        val type: Byte,
        val roomId: String,
        val peerId: String,
        val payload: ByteArray,
    )

    /**
     * Serialise a packet. Room and peer ids are UTF-8, clamped to the one byte
     * length header, so an over-long identifier never fragments a datagram.
     */
    fun encode(type: Byte, roomId: String?, peerId: String?, payload: ByteArray?): ByteArray {
        return encode(type, roomId, peerId, payload, 0, payload?.size ?: 0)
    }

    fun encode(
        type: Byte,
        roomId: String?,
        peerId: String?,
        payload: ByteArray?,
        offset: Int,
        length: Int,
    ): ByteArray {
        val room = clampId(roomId)
        val peer = clampId(peerId)
        val payloadLen = length.coerceAtLeast(0)
        val buf = ByteArray(3 + 1 + room.size + 1 + peer.size + payloadLen)

        buf[0] = MAGIC
        buf[1] = VERSION
        buf[2] = type
        buf[3] = room.size.toByte()
        System.arraycopy(room, 0, buf, 4, room.size)

        val at = 4 + room.size
        buf[at] = peer.size.toByte()
        System.arraycopy(peer, 0, buf, at + 1, peer.size)

        if (payloadLen > 0 && payload != null) {
            System.arraycopy(payload, offset, buf, at + 1 + peer.size, payloadLen)
        }
        return buf
    }

    /** Audio frame: big-endian sequence number plus the Opus (or PCM) payload. */
    fun encodeAudio(roomId: String?, peerId: String?, seq: Long, frame: ByteArray): ByteArray {
        val payload = ByteArray(SEQ_HEADER_BYTES + frame.size)
        ByteBuffer.wrap(payload).putInt((seq and 0xFFFFFFFFL).toInt())
        System.arraycopy(frame, 0, payload, SEQ_HEADER_BYTES, frame.size)
        return encode(TYPE_AUDIO, roomId, peerId, payload)
    }

    fun encodeSpatial(roomId: String?, peerId: String?, json: String): ByteArray =
        encode(TYPE_SPATIAL, roomId, peerId, json.toByteArray(StandardCharsets.UTF_8))

    fun encodeHandshake(roomId: String?, peerId: String?, json: String): ByteArray =
        encode(TYPE_HANDSHAKE, roomId, peerId, json.toByteArray(StandardCharsets.UTF_8))

    fun encodePing(roomId: String?, peerId: String?, clientTsNs: Long, serverTsNs: Long): ByteArray {
        val payload = ByteArray(16)
        ByteBuffer.wrap(payload).putLong(clientTsNs).putLong(serverTsNs)
        return encode(TYPE_PING, roomId, peerId, payload)
    }

    fun encodeBye(roomId: String?, peerId: String?): ByteArray =
        encode(TYPE_BYE, roomId, peerId, null)

    fun isV2(data: ByteArray?, offset: Int, length: Int): Boolean =
        data != null && length >= 2 && data[offset] == MAGIC && data[offset + 1] == VERSION

    /**
     * Parse a v2 packet. Returns null when the buffer is not a well-formed v2
     * frame, which is how legacy v1 audio stays readable on the same socket.
     */
    fun tryDecode(data: ByteArray?, offset: Int, length: Int): Packet? {
        if (data == null || length < 5 || !isV2(data, offset, length)) return null

        val type = data[offset + 2]
        val roomLen = data[offset + 3].toInt() and 0xFF
        if (length < 5 + roomLen) return null

        val peerLenAt = offset + 4 + roomLen
        val peerLen = data[peerLenAt].toInt() and 0xFF
        val peerStart = peerLenAt + 1
        if (length < 4 + roomLen + 1 + peerLen) return null

        val payloadStart = peerStart + peerLen
        val payloadLen = offset + length - payloadStart
        if (payloadLen > MAX_PAYLOAD_BYTES) return null

        return Packet(
            type,
            String(data, offset + 4, roomLen, StandardCharsets.UTF_8),
            String(data, peerStart, peerLen, StandardCharsets.UTF_8),
            data.copyOfRange(payloadStart, payloadStart + payloadLen),
        )
    }

    /** Reads the sequence header out of an audio payload; -1 when too short. */
    fun readAudioSeq(payload: ByteArray?): Long {
        if (payload == null || payload.size < SEQ_HEADER_BYTES) return -1
        return ByteBuffer.wrap(payload, 0, SEQ_HEADER_BYTES).int.toLong() and 0xFFFFFFFFL
    }

    fun audioFrame(payload: ByteArray?): ByteArray {
        if (payload == null || payload.size <= SEQ_HEADER_BYTES) return ByteArray(0)
        return payload.copyOfRange(SEQ_HEADER_BYTES, payload.size)
    }

    /** Big-endian nanosecond stamp from a ping/pong payload, or 0 when absent. */
    fun readTsNs(payload: ByteArray?, index: Int): Long {
        if (payload == null || payload.size < (index + 1) * 8) return 0
        return ByteBuffer.wrap(payload, index * 8, 8).long
    }

    /**
     * Ids travel as UTF-8 bytes, the way the Go relay encodes them, so a room
     * named in any script matches between clients. The length header is one byte,
     * so an over-long id is clamped to 255 bytes on a code-point boundary rather
     * than cast down (a 300 byte id announced as 44 would split the frame) or cut
     * mid-character.
     */
    internal fun clampId(value: String?): ByteArray {
        if (value.isNullOrEmpty()) return ByteArray(0)
        val bytes = value.toByteArray(StandardCharsets.UTF_8)
        if (bytes.size <= MAX_ID_BYTES) return bytes

        var end = MAX_ID_BYTES
        // A continuation byte here means the clamp landed inside a multi-byte
        // character; drop back to the start of that character.
        while (end > 0 && (bytes[end].toInt() and 0xC0) == 0x80) end--
        return bytes.copyOf(end)
    }
}
