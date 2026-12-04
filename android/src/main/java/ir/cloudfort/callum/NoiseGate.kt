// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

/**
 * Microphone-side noise gate with an adaptive noise-floor estimate. Silence is
 * dropped before it reaches the network, which is also what makes Opus DTX
 * cheap: the peer's decoder conceals the gap instead of receiving it.
 * Port of ir.cloudfort.callum.voice.audio.NoiseGate (Java SDK).
 */
class NoiseGate {
    /** RMS (0..1) a frame must exceed to be transmitted. */
    var threshold = 0.012

    /** Keep transmitting this long after the last loud frame so word ends are not clipped. */
    var hangoverMs: Long = 220
        set(value) {
            field = value.coerceAtLeast(0)
        }

    /** Frames below the floor are scaled down instead of hard-muted (0 = mute). */
    var attenuation = 0.0

    var isEnabled = true

    var noiseFloor = 0.0
        private set

    /** Measured level of the last frame, useful for a transmit indicator. */
    var lastLevel = 0.0
        private set

    private var openUntilMs = 0L

    /**
     * Decide whether a capture buffer should be sent. The noise floor tracks
     * quiet frames quickly and loud frames slowly, so a room that becomes
     * noisy does not open the gate by itself.
     */
    fun shouldTransmit(samples: ShortArray, count: Int): Boolean {
        val rms = rms(samples, count)
        lastLevel = rms
        if (!isEnabled) return true

        val gate = maxOf(threshold, noiseFloor * 2.0)
        val now = System.currentTimeMillis()

        if (rms >= gate) {
            openUntilMs = now + hangoverMs
            return true
        }

        if (now < openUntilMs) return true

        // Learn the room's floor only while closed, otherwise speech would
        // raise the threshold and cut off the speaker.
        noiseFloor = if (noiseFloor == 0.0) rms * 0.5 else noiseFloor * 0.98 + rms * 0.02
        return false
    }

    /** Soft-attenuate a frame that passes the gate (used when a mute would be audible). */
    fun applyAttenuation(samples: ShortArray, count: Int) {
        if (attenuation <= 0 || attenuation >= 1) return
        val gain = attenuation.toFloat()
        for (i in 0 until count) samples[i] = (samples[i] * gain).toInt().toShort()
    }

    companion object {
        fun rms(samples: ShortArray?, count: Int): Double {
            if (samples == null || count == 0) return 0.0
            var sum = 0.0
            val n = minOf(count, samples.size)
            for (i in 0 until n) {
                val s = samples[i] / 32768.0
                sum += s * s
            }
            return if (n == 0) 0.0 else Math.sqrt(sum / n)
        }
    }
}
