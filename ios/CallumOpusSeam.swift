// Copyright Cloudfort. All Rights Reserved.

import Foundation

///
/// The clearly-named Opus seam for the iOS side of the SDK.
///
/// Apple ships no public Opus encoder/decoder and this pod deliberately does
/// not link libopus, so out of the box the iOS SDK transmits PCM16 inside the
/// same protocol-v2 framing and announces `pcm16` to the relay (the .NET,
/// Unity, Java, Android and web SDKs all accept PCM frames in a v2 room that
/// pins `pcm16`).
///
/// To enable real Opus on iOS:
///
/// 1. Vendor libopus into the app (e.g. an `opus-cocoa` pod) and add it to the
///    app target's podfile next to the `callum-voice` pod.
/// 2. Implement `CallumOpusCodec` over it (20 ms frames at the session sample
///    rate, mono, int16 PCM; encode returns one Opus packet per frame).
/// 3. Assign `CallumOpusSeam.codec = MyOpusCodec()` once at app launch, before
///    joining any room.
///
/// The module then negotiates `opus` in hello/join/UDP-handshake, encodes the
/// capture path through the seam and decodes inbound Opus packets. With no
/// codec installed nothing changes and the room-pinned-Opus degraded events
/// stay honest.
///
protocol CallumOpusCodec: AnyObject {
    /// Human-readable codec library name reported in module constants.
    var libraryName: String { get }
    /// Encode one capture frame (frameSize samples, int16 mono) into exactly
    /// one Opus packet; nil drops the frame (e.g. DTX silence decision).
    func encode(pcm: [Int16], frameSize: Int) -> Data?
    /// Decode one inbound Opus packet into int16 mono PCM (empty on failure).
    func decode(opus: Data) -> [Int16]
    /// Drop all codec state; called on session start and stop so a reused
    /// encoder never carries state across rooms.
    func reset()
}

enum CallumOpusSeam {
    /// Set from the app before `joinRoom`; nil keeps the PCM16 path.
    static var codec: CallumOpusCodec?
    static var isOpusAvailable: Bool { codec != nil }
}
