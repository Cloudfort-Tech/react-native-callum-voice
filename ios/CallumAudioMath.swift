// Copyright Cloudfort. All Rights Reserved.

import Foundation

/// Microphone-side noise gate with an adaptive noise-floor estimate.
/// Port of ir.cloudfort.callum.voice.audio.NoiseGate (Java SDK).
final class NoiseGateIOS {
    /// RMS (0..1) a frame must exceed to be transmitted.
    var threshold = 0.012

    /// Keep transmitting this long after the last loud frame so word ends are not clipped.
    var hangoverMs: Int64 = 220 { didSet { hangoverMs = max(0, hangoverMs) } }

    /// Frames below the floor are scaled down instead of hard-muted (0 = mute).
    var attenuation = 0.0

    var isEnabled = true

    private(set) var noiseFloor = 0.0

    /// Measured level of the last frame, useful for a transmit indicator.
    private(set) var lastLevel = 0.0

    private var openUntilMs: Int64 = 0

    /// Decide whether a capture buffer should be sent. The noise floor tracks
    /// quiet frames quickly and loud frames slowly, so a room that becomes
    /// noisy does not open the gate by itself.
    func shouldTransmit(_ samples: [Int16]) -> Bool {
        let level = NoiseGateIOS.rms(samples)
        lastLevel = level
        guard isEnabled else { return true }

        let gate = max(threshold, noiseFloor * 2.0)
        let now = Int64(Date().timeIntervalSince1970 * 1000)

        if level >= gate {
            openUntilMs = now + hangoverMs
            return true
        }
        if now < openUntilMs { return true }

        // Learn the room's floor only while closed, otherwise speech would
        // raise the threshold and cut off the speaker.
        noiseFloor = noiseFloor == 0 ? level * 0.5 : noiseFloor * 0.98 + level * 0.02
        return false
    }

    static func rms(_ samples: [Int16]) -> Double {
        guard !samples.isEmpty else { return 0 }
        var sum = 0.0
        for s in samples {
            let v = Double(s) / 32768.0
            sum += v * v
        }
        return (sum / Double(samples.count)).squareRoot()
    }
}

/// Turns a 3D position into per-peer stereo playback gains.
/// Port of ir.cloudfort.callum.voice.audio.SpatialField (Java SDK).
final class SpatialFieldIOS {
    struct Gains {
        let left: Float
        let right: Float
        let distance: Float
    }

    var minDistance: Float = 1
    var maxDistance: Float = 60
    var yawRadians: Float = 0
    private(set) var position: (x: Float, y: Float, z: Float) = (0, 0, 0)

    func setPosition(x: Float, y: Float, z: Float) { position = (x, y, z) }

    func gainsFor(_ px: Float, _ py: Float, _ pz: Float, sourceGain: Float = 1) -> Gains {
        let dx = px - position.x
        let dy = py - position.y
        let dz = pz - position.z
        let dist = max(minDistance, sqrtf(dx * dx + dy * dy + dz * dz))

        let span = max(0.001, maxDistance - minDistance)
        let falloff = clamp(1 - (dist - minDistance) / span, 0, 1)

        // Equal-power pan from the azimuth relative to where the listener looks.
        let forward = dx * sinf(yawRadians) + dz * cosf(yawRadians)
        let right = dx * cosf(yawRadians) - dz * sinf(yawRadians)
        let azimuth = atan2f(right, abs(forward) < 1e-4 ? 1e-4 : forward)
        let t = clamp(0.5 + azimuth / Float.pi * 0.5, 0, 1)

        let master = falloff * clamp(sourceGain, 0, 2)
        return Gains(
            left: master * cosf(t * Float.pi * 0.5),
            right: master * sinf(t * Float.pi * 0.5),
            distance: dist
        )
    }

    private func clamp(_ value: Float, _ lo: Float, _ hi: Float) -> Float {
        min(max(value, lo), hi)
    }
}
