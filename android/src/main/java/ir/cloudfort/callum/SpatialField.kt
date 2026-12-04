// Copyright Cloudfort. All Rights Reserved.

package ir.cloudfort.callum

import kotlin.math.atan2
import kotlin.math.cos
import kotlin.math.sin
import kotlin.math.sqrt

/**
 * Turns a 3D position into per-peer playback gains, which is how spatial audio
 * is rendered without forcing every platform engine to own a 3D mixer: the SDK
 * computes distance attenuation and azimuth panning, the app applies them.
 * Port of ir.cloudfort.callum.voice.audio.SpatialField (Java SDK).
 */
class SpatialField {
    var minDistance = 1f
    var maxDistance = 60f

    var x = 0f
        private set
    var y = 0f
        private set
    var z = 0f
        private set

    /** Listener heading in radians; 0 looks down +Z. */
    var yawRadians = 0f

    fun setPosition(x: Float, y: Float, z: Float) {
        this.x = x
        this.y = y
        this.z = z
    }

    class SpatialGains(val left: Float, val right: Float, val distance: Float)

    fun gainsFor(px: Float, py: Float, pz: Float): SpatialGains = gainsFor(px, py, pz, 1f)

    fun gainsFor(px: Float, py: Float, pz: Float, sourceGain: Float): SpatialGains {
        val dx = px - x
        val dy = py - y
        val dz = pz - z
        val dist = maxOf(minDistance, sqrt(dx * dx + dy * dy + dz * dz))

        val span = maxOf(0.001f, maxDistance - minDistance)
        val falloff = clamp(1f - (dist - minDistance) / span, 0f, 1f)

        // Equal-power pan from the azimuth relative to where the listener looks.
        val forward = dx * sin(yawRadians.toDouble()).toFloat() +
            dz * cos(yawRadians.toDouble()).toFloat()
        val right = dx * cos(yawRadians.toDouble()).toFloat() -
            dz * sin(yawRadians.toDouble()).toFloat()
        val azimuth = atan2(right.toDouble(), (if (kotlin.math.abs(forward) < 1e-4f) 1e-4f else forward).toDouble())
            .toFloat()
        val t = clamp(0.5f + azimuth / Math.PI.toFloat() * 0.5f, 0f, 1f)

        val master = falloff * clamp(sourceGain, 0f, 2f)
        return SpatialGains(
            master * cos((t * Math.PI * 0.5).toDouble()).toFloat(),
            master * sin((t * Math.PI * 0.5).toDouble()).toFloat(),
            dist,
        )
    }

    companion object {
        fun clamp(value: Float, lo: Float, hi: Float): Float =
            if (value < lo) lo else if (value > hi) hi else value
    }
}
