// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import io.github.jaredmdobson.concentus.OpusApplication
import io.github.jaredmdobson.concentus.OpusDecoder
import io.github.jaredmdobson.concentus.OpusEncoder
import io.github.jaredmdobson.concentus.OpusSignal
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Opus through Concentus, the pure Java libopus port — a direct port of
 * ir.cloudfort.callum.voice.codec.OpusCodec from the Java SDK.
 *
 * Android's own MediaCodec does expose audio/opus, but it is the wrong tool
 * here: AOSP's encoder hard-codes OPUS_SET_DTX(0) and never calls
 * OPUS_SET_INBAND_FEC, so in-band forward error correction and discontinuous
 * transmission cannot be requested through it at all, and the encoder is only
 * documented as available from Android 10. Concentus has no native library, so
 * the codec behaves identically on every device and every frame size, and the
 * FEC/DTX/loss settings reach the encoder for real.
 *
 * Measured on 2026-12-04 against concentus 1.0.2, 48 kHz mono, 20 ms frames,
 * 24 kbps target with in-band FEC: 85 bytes per speech frame (~34 kbps),
 * FULLBAND decode, 1-byte frames once DTX settles on silence. An Opus packet
 * never exceeds 1275 bytes.
 */
object OpusCodec {
    /** An Opus packet never exceeds this on the wire. */
    const val MAX_PACKET_BYTES = 1275

    /** libopus convention: a decode call may return up to 120 ms of audio. */
    internal const val MAX_FRAME_SAMPLES = 5760

    /** Concealing many lost frames in a row sounds worse than one gap. */
    internal const val MAX_CONCEAL_FRAMES = 3

    private val VALID_FRAME_MS = intArrayOf(2, 3, 5, 10, 20, 40, 60)

    @Volatile
    private var libraryPresent: Boolean? = null

    /**
     * Whether the codec is on the classpath. An app that strips the dependency
     * gets PCM inside v2 framing plus a degraded event, not a crash.
     */
    fun isOpusAvailable(): Boolean {
        libraryPresent?.let { return it }
        val present = try {
            Class.forName("io.github.jaredmdobson.concentus.OpusEncoder")
            true
        } catch (t: Throwable) {
            false
        }
        libraryPresent = present
        return present
    }

    fun isEncodeSupported(): Boolean = isOpusAvailable()

    fun isDecodeSupported(): Boolean = isOpusAvailable()

    /** What the negotiated codec will actually be, for stats and for the app. */
    fun libraryName(): String = if (isOpusAvailable()) "concentus" else "none"

    fun isValidFrameMilliseconds(frameMs: Int): Boolean = VALID_FRAME_MS.any { it == frameMs }

    fun interface PacketSink {
        fun onPacket(data: ByteArray, offset: Int, size: Int)
    }

    /**
     * Turns microphone PCM into Opus packets with in-band FEC. Capture callbacks
     * are not guaranteed to land on a frame boundary, so PCM is accumulated and
     * emitted in exact frame-sized slices.
     */
    class Encoder(
        sampleRate: Int,
        frameMilliseconds: Int,
        bitrateBitsPerSecond: Int,
        complexity: Int,
        inbandFec: Boolean,
        expectedPacketLossPercent: Int,
        dtx: Boolean,
    ) : AutoCloseable {
        private val encoder: OpusEncoder
        val frameSamples: Int
        private val pending: ShortArray
        private val packet = ByteArray(MAX_PACKET_BYTES)
        private var pendingCount = 0
        private var framesEncodedCount = 0L
        private var bytesOutCount = 0L
        private var failuresCount = 0L

        init {
            if (!isOpusAvailable()) throw IllegalStateException("concentus is not on the classpath")
            require(isValidFrameMilliseconds(frameMilliseconds)) {
                "opus frame size must be one of 2/3/5/10/20/40/60 ms"
            }

            // VOIP application plus the voice signal type is what enables the
            // speech-optimised mode and makes in-band FEC meaningful.
            encoder = try {
                OpusEncoder(sampleRate, 1, OpusApplication.OPUS_APPLICATION_VOIP)
            } catch (e: Exception) {
                throw IllegalStateException("opus encoder unavailable: ${e.message}", e)
            }

            encoder.setBitrate(bitrateBitsPerSecond.coerceAtLeast(6000))
            encoder.setSignalType(OpusSignal.OPUS_SIGNAL_VOICE)
            if (complexity >= 0) encoder.setComplexity(complexity.coerceAtMost(10))
            encoder.setUseInbandFEC(inbandFec)
            // The loss figure sizes how much redundancy FEC carries. libopus takes
            // a percentage (0-100), so the value is clamped to that range rather
            // than passed through unchecked.
            encoder.setPacketLossPercent(expectedPacketLossPercent.coerceIn(0, 100))
            // DTX only takes effect while the bitrate is allowed to vary.
            encoder.setUseVBR(true)
            encoder.setUseDTX(dtx)

            frameSamples = sampleRate * frameMilliseconds / 1000
            pending = ShortArray(frameSamples)
        }

        fun encode(pcm: ShortArray, samples: Int, sink: PacketSink) {
            var offset = 0
            while (offset < samples) {
                val take = minOf(frameSamples - pendingCount, samples - offset)
                System.arraycopy(pcm, offset, pending, pendingCount, take)
                pendingCount += take
                offset += take

                if (pendingCount < frameSamples) return
                pendingCount = 0
                encodeFrame(sink)
            }
        }

        private fun encodeFrame(sink: PacketSink) {
            try {
                val size = encoder.encode(pending, 0, frameSamples, packet, 0, packet.size)
                if (size > 0) {
                    framesEncodedCount++
                    bytesOutCount += size.toLong()
                    sink.onPacket(packet, 0, size)
                }
            } catch (e: Exception) {
                // A frame that will not encode is dropped, not fatal: the peer
                // hears one concealed gap instead of losing the session.
                failuresCount++
            }
        }

        fun framesEncoded(): Long = framesEncodedCount

        fun bytesOut(): Long = bytesOutCount

        fun failures(): Long = failuresCount

        /** In-band FEC bytes ride along with every packet, so the wire cost is real. */
        fun usesInbandFec(): Boolean = encoder.getUseInbandFEC()

        fun packetLossPercent(): Int = encoder.getPacketLossPercent()

        fun usesDtx(): Boolean = encoder.getUseDTX()

        override fun close() {
            try {
                encoder.resetState()
            } catch (ignored: Exception) {
            }
        }
    }

    /**
     * Turns Opus packets back into PCM. Packets arrive with the wire sequence
     * number, so a gap is visible: the missing frames are concealed from the
     * FEC redundancy the encoder carried, instead of played as a hole.
     */
    class Decoder(sampleRate: Int, frameMilliseconds: Int) : AutoCloseable {
        private val decoder: OpusDecoder
        val frameSamples: Int
        private val out = ShortArray(MAX_FRAME_SAMPLES)
        private val concealBuf: ShortArray
        private var lastSeq = -1L
        private var packetsDecodedCount = 0L
        private var lostFramesCount = 0L
        private var concealedFramesCount = 0L
        private var failuresCount = 0L

        init {
            if (!isOpusAvailable()) throw IllegalStateException("concentus is not on the classpath")
            decoder = try {
                OpusDecoder(sampleRate, 1)
            } catch (e: Exception) {
                throw IllegalStateException("opus decoder unavailable: ${e.message}", e)
            }
            frameSamples = sampleRate * frameMilliseconds / 1000
            concealBuf = ShortArray(frameSamples)
        }

        /** @return decoded PCM, one frame per packet plus any concealed frames. */
        fun decode(seq: Long, packet: ByteArray): ShortArray {
            val pieces = ArrayList<ShortArray>(3)

            if (lastSeq >= 0 && seq > lastSeq + 1) {
                val lost = seq - lastSeq - 1
                lostFramesCount += lost
                val gap = minOf(lost, MAX_CONCEAL_FRAMES.toLong())
                for (i in 0 until gap) {
                    // libopus pattern: decoding the packet that just arrived with the
                    // FEC flag set rebuilds the frame before it from the redundancy the
                    // encoder carried, which is real audio rather than a synthesised
                    // bridge. Only the first lost frame can be recovered this way; the
                    // rest are concealed.
                    val recovered = if (i == 0L) decodeFec(packet) else ShortArray(0)
                    pieces.add(if (recovered.isNotEmpty()) recovered else conceal())
                }
            }
            lastSeq = seq

            try {
                val count = decoder.decode(packet, 0, packet.size, out, 0, out.size, false)
                if (count > 0) {
                    packetsDecodedCount++
                    pieces.add(copy(out, count))
                }
            } catch (e: Exception) {
                failuresCount++
            }

            return flatten(pieces)
        }

        /** Ask the arriving packet for the previous frame's in-band FEC redundancy. */
        private fun decodeFec(packet: ByteArray): ShortArray {
            return try {
                // One frame of samples, same budget as conceal(): asking for the
                // output capacity would inject 120 ms per recovered 20 ms frame.
                val count = decoder.decode(packet, 0, packet.size, out, 0, frameSamples, true)
                if (count > 0) {
                    concealedFramesCount++
                    copy(out, count)
                } else ShortArray(0)
            } catch (e: Exception) {
                // The packet carried no usable redundancy: the caller conceals
                // instead. Not a decoder failure.
                ShortArray(0)
            }
        }

        private fun conceal(): ShortArray {
            return try {
                // Measured against concentus 1.0.2: with no packet the decoder
                // returns exactly as many samples as this argument asks for, so it
                // has to be one frame. Passing the output capacity instead (5760)
                // injects 120 ms of synthetic audio for every lost 20 ms frame.
                val count = decoder.decode(null, 0, 0, concealBuf, 0, frameSamples, true)
                if (count > 0) {
                    concealedFramesCount++
                    copy(concealBuf, count)
                } else ShortArray(0)
            } catch (e: Exception) {
                failuresCount++
                ShortArray(0)
            }
        }

        private fun copy(source: ShortArray, count: Int): ShortArray = source.copyOf(count)

        private fun flatten(pieces: List<ShortArray>): ShortArray {
            if (pieces.isEmpty()) return ShortArray(0)
            if (pieces.size == 1) return pieces[0]

            var total = 0
            for (piece in pieces) total += piece.size
            val merged = ShortArray(total)
            var at = 0
            for (piece in pieces) {
                System.arraycopy(piece, 0, merged, at, piece.size)
                at += piece.size
            }
            return merged
        }

        fun lostFrames(): Long = lostFramesCount

        /**
         * Frames generated for packets that never arrived. The first frame of a gap
         * is taken from the arriving packet through the decoder's FEC path, the rest
         * by plain concealment; the codec does not report which, so the two are
         * counted together rather than claimed separately.
         */
        fun concealedFrames(): Long = concealedFramesCount

        fun packetsDecoded(): Long = packetsDecodedCount

        fun failures(): Long = failuresCount

        override fun close() {
            try {
                decoder.resetState()
            } catch (ignored: Exception) {
            }
        }
    }

    fun asBytes(samples: ShortArray, count: Int): ByteArray {
        val out = ByteArray(count * 2)
        ByteBuffer.wrap(out).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().put(samples, 0, count)
        return out
    }

    fun pcmFromLe16(frame: ByteArray): ShortArray {
        val pcm = ShortArray(frame.size / 2)
        ByteBuffer.wrap(frame).order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(pcm)
        return pcm
    }
}
