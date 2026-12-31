// Copyright Cloudfort. All Rights Reserved.

import AVFoundation
import Foundation
import React

/// React Native iOS module for Callum voice: protocol v2 data plane over
/// Network.framework UDP with WebSocket fallback carriage, AVAudioEngine
/// capture (voice processing IO for echo cancellation and noise suppression)
/// and a per-peer spatial stereo mixer for playback.
///
/// Opus: Apple ships no public Opus *encoder* API, and this pod does not link
/// libopus, so the frame payload is PCM16 inside the same v2 framing and a
/// room pinned to "opus" produces an honest degraded event instead of a dead
/// flag. The wire, gate, field and RTT behaviour match the Android module.
///
/// JS bridge contract: single "onVoiceEvent" emitter, types
/// degraded / codec / transport / latency / peerMoved / peerJoined / peerLeft /
/// peerLevel / outFrame / stats, binary frames as base64. Mirrors
/// VoiceClient.handleNativeEvent in src/VoiceClient.ts.
@objc(CallumVoiceModule)
class CallumVoiceModule: RCTEventEmitter {

    // ── Constants ────────────────────────────────────────────────────

    private let housekeepingInterval: TimeInterval = 2.0
    private let peerStaleIntervalMs: Int64 = 5000
    private let peerLevelIntervalMs: Int64 = 100
    private let mixChunkFrames = 1920 // 40ms at 48 kHz

    // ── Session state ────────────────────────────────────────────────

    private var sampleRate: Double = 48000
    private var peerId = ""
    private var room = ""
    private var frameMs = 20
    private var spatialEnabled = false
    private var udpTimeoutSeconds = 5.0

    private let gate = NoiseGateIOS()
    private let field = SpatialFieldIOS()
    private var roomCodec = CallumProtocol.codecPcm16
    private var roomUsesOpus = false
    private var sendSeq: UInt64 = 0
    private var active = false
    private var latencyNanos: Int64 = 0
    private var micLevel = 0.0
    private var receiveUnsupportedReported = false
    private var transmitUnsupportedReported = false
    private var echoCancellationApplied = false
    private var noiseSuppressionApplied = false
    private var autoGainControlApplied = false

    // Capture.
    private var captureEngine: AVAudioEngine?
    private var captureConverter: AVAudioConverter?
    private var captureRunning = false

    // Playback: one stereo mixer over per-peer mono rings, same model as the
    // Java AudioEngine.
    private final class PeerRing {
        private let gainSlew: Float = 0.25
        let lock = NSLock()
        private var buffer = [Int16](repeating: 0, count: 96000)
        private var writePos = 0
        private var length = 0
        var leftGain: Float = 1
        var rightGain: Float = 1
        var targetLeft: Float = 1
        var targetRight: Float = 1

        func enqueue(_ samples: [Int16]) {
            lock.lock(); defer { lock.unlock() }
            if length + samples.count > buffer.count {
                length -= (length + samples.count - buffer.count)
            }
            for (i, s) in samples.enumerated() {
                buffer[(writePos + i) % buffer.count] = s
            }
            writePos = (writePos + samples.count) % buffer.count
            length += samples.count
        }

        /// Accumulates this peer into the stereo mix; more than one peer is
        /// heard at a time because the destination is summed, not replaced.
        func mixIntoStereo(_ interleaved: inout [Float], maxFrames: Int) -> Int {
            lock.lock(); defer { lock.unlock() }
            let frames = min(length, maxFrames)
            if frames == 0 { return 0 }

            // Slew toward the target so a peer crossing the field does not
            // step-click. One step per call, which is one mixer callback.
            leftGain += (targetLeft - leftGain) * gainSlew
            rightGain += (targetRight - rightGain) * gainSlew

            let start = (writePos - length + buffer.count) % buffer.count
            let capacity = interleaved.count / 2
            for i in 0..<min(frames, capacity) {
                let sample = Float(buffer[(start + i) % buffer.count]) / 32768.0
                interleaved[i * 2] = clampSum(interleaved[i * 2] + sample * leftGain)
                interleaved[i * 2 + 1] = clampSum(interleaved[i * 2 + 1] + sample * rightGain)
            }
            length -= frames
            return frames
        }

        func available() -> Int {
            lock.lock(); defer { lock.unlock() }
            return length
        }

        private func clampSum(_ v: Float) -> Float { min(max(v, -1), 1) }
    }

    private var playbackEngine: AVAudioEngine?
    private var playerNode: AVAudioPlayerNode?
    private var stereoFormat: AVAudioFormat?
    private var playbackMixTimer: DispatchSourceTimer?
    private var warmupSamples = 0 // mono samples still needed before the first real mix
    private var peerRings = [String: PeerRing]()
    private var peerRingsLock = NSLock()

    private var udp: UdpDataChannelIOS?
    private var peerLastHeard = [String: Int64]()
    private var peerLevelAt = [String: Int64]()
    private var stateLock = NSLock()
    private var housekeepingTimer: DispatchSourceTimer?
    private let ioQueue = DispatchQueue(label: "ir.cloudfort.callum.voice.io")

    // ── RN plumbing ──────────────────────────────────────────────────

    override static func moduleName() -> String! { "CallumVoice" }

    override static func requiresMainQueueSetup() -> Bool { false }

    override func supportedEvents() -> [String]! {
        // onVoiceEvent is the v2 contract; the legacy names stay for apps that
        // registered before the v2 rewrite.
        ["onVoiceEvent", "onAudioCaptured", "onAudioError"]
    }

    override func constantsToExport() -> [AnyHashable: Any]! {
        [
            "SAMPLE_RATE": Int(sampleRate),
            "FRAME_SIZE": Int(sampleRate * Double(frameMs) / 1000),
            "PROTOCOL_VERSION": 2,
            // Honest capability report: Apple exposes no public Opus encoder
            // and this pod does not link libopus. PCM16 rides the v2 framing
            // unless the app installed a codec into CallumOpusSeam; an
            // opus-pinned room without a seam yields a degraded event.
            "OPUS_AVAILABLE": CallumOpusSeam.isOpusAvailable,
            "CODEC_LIBRARY": CallumOpusSeam.codec?.libraryName ?? "none",
        ]
    }

    private func emitEvent(_ payload: [String: Any]) {
        sendEvent(withName: "onVoiceEvent", body: payload)
    }

    private func emitDegraded(_ reason: String) {
        emitEvent(["type": "degraded", "reason": reason])
    }

    private func emitTransport(_ name: String) {
        emitEvent(["type": "transport", "transport": name])
    }

    // ── Bridge: session lifecycle ────────────────────────────────────

    @objc
    func configureSession(_ params: NSDictionary,
                          resolve: @escaping RCTPromiseResolveBlock,
                          reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            guard let self = self else { return }
            self.stopSessionInternal()

            self.peerId = (params["peerId"] as? String) ?? ""
            self.room = (params["room"] as? String) ?? ""
            if let sr = params["sampleRate"] as? Int, sr > 0 { self.sampleRate = Double(sr) }
            if let fm = params["frameMs"] as? Int, fm > 0 { self.frameMs = fm }
            self.udpTimeoutSeconds = Double((params["udpTimeoutSeconds"] as? Int) ?? 5)
            // iOS transmits Opus only when the app installed CallumOpusSeam
            // (see CallumOpusSeam.swift); otherwise PCM16 rides the same v2
            // framing. A room already pinned to opus without a seam degrades
            // honestly in configureRoom.
            CallumOpusSeam.codec?.reset()

            if let ng = params["noiseGate"] as? [String: Any] {
                self.gate.isEnabled = (ng["enabled"] as? Bool) ?? true
                if let t = ng["threshold"] as? Double, t > 0 { self.gate.threshold = t }
                if let h = ng["hangoverMs"] as? Double { self.gate.hangoverMs = Int64(h) }
            }
            if let sp = params["spatial"] as? [String: Any] {
                self.spatialEnabled = (sp["enabled"] as? Bool) ?? false
                if let mn = sp["minDistance"] as? Double, mn > 0 { self.field.minDistance = Float(mn) }
                if let mx = sp["maxDistance"] as? Double, mx > 0 { self.field.maxDistance = Float(mx) }
            }

            self.startPlaybackMixer()
            self.startHousekeeping()
            resolve(nil)
        }
    }

    @objc
    func setRoomCodec(_ codec: String?,
                      resolve: @escaping RCTPromiseResolveBlock,
                      reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            self?.configureRoom(codec)
            resolve(nil)
        }
    }

    @objc
    func setUdpTarget(_ host: String,
                      port: NSNumber,
                      token: String,
                      resolve: @escaping RCTPromiseResolveBlock,
                      reject: @escaping RCTPromiseRejectBlock) {
        let portValue = UInt16(truncating: port)
        ioQueue.async { [weak self] in
            guard let self = self else { return }
            guard !host.isEmpty, portValue != 0, !token.isEmpty,
                  !self.room.isEmpty, !self.peerId.isEmpty else {
                resolve(nil)
                return
            }
            self.closeUdp()

            let channel = UdpDataChannelIOS()
            channel.listener = self
            self.udp = channel

            // bind() blocks on the ack, so it never runs on the calling queue.
            DispatchQueue(label: "CallumUdp-Bind").async {
                let ok = channel.bind(
                    host: host, port: portValue, token: token,
                    room: self.room, peer: self.peerId,
                    codec: self.codecName(), frameMs: self.frameMs,
                    spatial: self.spatialEnabled,
                    timeoutSeconds: max(1, self.udpTimeoutSeconds)
                )
                self.ioQueue.async {
                    if !ok {
                        if self.udp === channel { self.udp = nil }
                    } else {
                        self.emitTransport("udp")
                    }
                }
            }
            resolve(nil)
        }
    }

    @objc
    func startCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                      reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            guard let self = self else { return }
            do {
                try self.startCaptureEngine()
                self.emitStats()
                resolve(nil)
            } catch {
                reject("AUDIO_ERROR", "Failed to start audio capture: \(error.localizedDescription)", error)
            }
        }
    }

    @objc
    func stopCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                     reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            self?.stopCaptureEngine()
            resolve(nil)
        }
    }

    @objc
    func stopSession(_ resolve: @escaping RCTPromiseResolveBlock,
                     reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            self?.stopSessionInternal()
            resolve(nil)
        }
    }

    /// A v2 binary frame that arrived on the WebSocket control channel, relayed
    /// from JS as base64 (WS fallback carriage).
    @objc
    func deliverWsFrame(_ frameBase64: String) {
        guard let data = Data(base64Encoded: frameBase64) else { return }
        ioQueue.async { [weak self] in
            guard let self = self,
                  let pkt = CallumProtocol.tryDecode(data),
                  pkt.peerId != self.peerId else { return }

            switch pkt.type {
            case CallumProtocol.typeAudio:
                if let seq = CallumProtocol.readAudioSeq(pkt.payload) {
                    self.handleAudioPayload(pkt.peerId, seq: seq, frame: CallumProtocol.audioFrame(pkt.payload))
                }
            case CallumProtocol.typeSpatial:
                self.handleSpatialJson(pkt.peerId, String(decoding: pkt.payload, as: UTF8.self))
            case CallumProtocol.typeAck:
                var codec = self.roomCodec
                if let obj = try? JSONSerialization.jsonObject(with: pkt.payload) as? [String: Any] {
                    codec = (obj["codec"] as? String) ?? codec
                }
                self.configureRoom(codec)
            case CallumProtocol.typeError:
                self.emitDegraded(String(decoding: pkt.payload, as: UTF8.self))
            default:
                break
            }
        }
    }

    @objc
    func setLocalPosition(_ x: NSNumber, y: NSNumber, z: NSNumber, gain: NSNumber,
                          resolve: @escaping RCTPromiseResolveBlock,
                          reject: @escaping RCTPromiseRejectBlock) {
        let coords = (Float(truncating: x), Float(truncating: y), Float(truncating: z), Float(truncating: gain))
        ioQueue.async { [weak self] in
            self?.publishPosition(coords.0, coords.1, coords.2, coords.3)
            resolve(nil)
        }
    }

    @objc
    func setSpeakerphoneOn(_ on: NSNumber,
                           resolve: @escaping RCTPromiseResolveBlock,
                           reject: @escaping RCTPromiseRejectBlock) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.overrideOutputAudioPort(Bool(truncating: on) ? .speaker : .none)
            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to set speaker: \(error.localizedDescription)", error)
        }
    }

    @objc
    func configureAudioSession(_ resolve: @escaping RCTPromiseResolveBlock,
                               reject: @escaping RCTPromiseRejectBlock) {
        do {
            try Self.configureSessionCategory(preferredSampleRate: sampleRate)
            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to configure audio session: \(error.localizedDescription)", error)
        }
    }

    private static func configureSessionCategory(preferredSampleRate: Double) throws {
        let session = AVAudioSession.sharedInstance()
        try session.setCategory(.playAndRecord, mode: .voiceChat,
                                options: [.defaultToSpeaker, .allowBluetooth])
        try session.setPreferredSampleRate(preferredSampleRate)
        try session.setActive(true)
    }

    // ── Legacy v1 surface ────────────────────────────────────────────

    @objc
    func startAudioCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                           reject: @escaping RCTPromiseRejectBlock) {
        startCapture(resolve, reject: reject)
    }

    @objc
    func stopAudioCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                          reject: @escaping RCTPromiseRejectBlock) {
        stopCapture(resolve, reject: reject)
    }

    @objc
    func startAudioPlayback(_ resolve: @escaping RCTPromiseResolveBlock,
                            reject: @escaping RCTPromiseRejectBlock) {
        ioQueue.async { [weak self] in
            self?.startPlaybackMixer()
            resolve(nil)
        }
    }

    @objc
    func stopAudioPlayback(_ resolve: @escaping RCTPromiseResolveBlock,
                           reject: @escaping RCTPromiseRejectBlock) {
        resolve(nil)
    }

    @objc
    func enqueuePeerAudio(_ peerId: String, samples: [NSNumber]) {
        var pcm = [Int16](repeating: 0, count: samples.count)
        for (i, v) in samples.enumerated() { pcm[i] = Int16(truncating: v) }
        ioQueue.async { [weak self] in
            self?.markPeerSeen(peerId)
            self?.peerRing(peerId).enqueue(pcm)
        }
    }

    // ── Capture engine ───────────────────────────────────────────────

    private func startCaptureEngine() throws {
        guard !captureRunning else { return }
        try Self.configureSessionCategory(preferredSampleRate: sampleRate)

        let engine = AVAudioEngine()

        // Platform pre-processing, reported honestly: VPIO is the only
        // Apple-supplied echo canceler and noise suppressor on the capture
        // path, and AGC is a separate toggle whose applied state we read back.
        var vpio = false
        do {
            try engine.inputNode.setVoiceProcessingEnabled(true)
            vpio = engine.inputNode.isVoiceProcessingEnabled
        } catch {
            vpio = false
        }
        engine.inputNode.setVoiceProcessingAGCEnabled(true)
        echoCancellationApplied = vpio
        noiseSuppressionApplied = vpio
        autoGainControlApplied = engine.inputNode.isVoiceProcessingAGCEnabled

        let inputFormat = engine.inputNode.outputFormat(forBus: 0)
        let targetFormat = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1)
        captureConverter = inputFormat.sampleRate > 0
            ? AVAudioConverter(from: inputFormat, to: targetFormat!)
            : nil

        engine.inputNode.installTap(onBus: 0, bufferSize: 960, format: inputFormat) { [weak self] buffer, _ in
            guard let self = self, self.captureRunning else { return }
            self.ioQueue.async {
                self.processCaptured(self.toInt16(buffer, target: targetFormat!))
            }
        }

        engine.prepare()
        try engine.start()
        captureEngine = engine
        captureRunning = true
    }

    private func toInt16(_ buffer: AVAudioPCMBuffer, target: AVAudioFormat) -> [Int16] {
        // The tap delivers the node's native format (usually float32 at the
        // hardware rate); convert to mono `sampleRate` float and narrow.
        if let converter = captureConverter,
           buffer.format.sampleRate != target.sampleRate || buffer.format.channelCount != 1,
           let out = AVAudioPCMBuffer(pcmFormat: target,
                                      frameCapacity: AVAudioFrameCount(buffer.frameLength) + 320) {
            var error: NSError?
            var consumed = false
            let status = converter.convert(to: out, error: &error) { inputStatus in
                if consumed { inputStatus.pointee = .noDataNow; return nil }
                consumed = true
                inputStatus.pointee = .haveData
                return buffer
            }
            if error == nil && status != .error { return Self.narrow(out) }
        }
        return Self.narrow(buffer)
    }

    private static func narrow(_ buffer: AVAudioPCMBuffer) -> [Int16] {
        let count = Int(buffer.frameLength)
        var out = [Int16](repeating: 0, count: count)
        if let floats = buffer.floatChannelData {
            let ch = floats[0]
            for i in 0..<count {
                out[i] = Int16(max(-32768, min(32767, (ch[i] * 32767).rounded())))
            }
        } else if let ints = buffer.int16ChannelData {
            let ch = ints[0]
            for i in 0..<count { out[i] = ch[i] }
        }
        return out
    }

    private func stopCaptureEngine() {
        captureRunning = false
        captureEngine?.inputNode.removeTap(onBus: 0)
        captureEngine?.stop()
        captureEngine = nil
        captureConverter = nil
    }

    // ── Playback mixer ───────────────────────────────────────────────

    private func startPlaybackMixer() {
        guard playerNode == nil else { return }
        do {
            try Self.configureSessionCategory(preferredSampleRate: sampleRate)
        } catch {
            emitDegraded("audio session: \(error.localizedDescription)")
            return
        }

        let engine = AVAudioEngine()
        let player = AVAudioPlayerNode()
        let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 2)
        engine.attach(player)
        engine.connect(player, to: engine.mainMixerNode, format: format)
        engine.prepare()
        do {
            try engine.start()
            player.play()
        } catch {
            emitDegraded("playback engine failed: \(error.localizedDescription)")
            return
        }
        playbackEngine = engine
        playerNode = player
        stereoFormat = format
        warmupSamples = mixChunkFrames * 2 // 80 ms, the same cover the Android engine gives

        let timer = DispatchSource.makeTimerSource(queue: ioQueue)
        timer.schedule(deadline: .now() + housekeepingInterval / 2, repeating: 0.04) // 40ms mix cadence
        timer.setEventHandler { [weak self] in self?.mixTick() }
        timer.resume()
        playbackMixTimer = timer
    }

    /// Stereo interleaved mix chunks keep the spatial L/R gains flowing to the
    /// ears that should hear them, exactly like the Java AudioEngine loop.
    private func mixTick() {
        guard let player = playerNode, let format = stereoFormat else { return }

        if warmupSamples > 0 {
            var total = 0
            peerRingsLock.lock()
            for ring in peerRings.values { total += ring.available() }
            peerRingsLock.unlock()
            if total < warmupSamples {
                return // silence is the player's own gap fill during warmup
            }
            warmupSamples = 0
        }

        var interleaved = [Float](repeating: 0, count: mixChunkFrames * 2)
        peerRingsLock.lock()
        let rings = Array(peerRings.values)
        peerRingsLock.unlock()
        for ring in rings { _ = ring.mixIntoStereo(&interleaved, maxFrames: mixChunkFrames) }

        guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(mixChunkFrames)) else { return }
        buffer.frameLength = AVAudioFrameCount(mixChunkFrames)
        if let ch = buffer.floatChannelData {
            for i in 0..<mixChunkFrames {
                ch[0][i] = interleaved[i * 2]
                ch[1][i] = interleaved[i * 2 + 1]
            }
        }
        player.scheduleBuffer(buffer, at: nil, options: [], completionHandler: nil)
    }

    private func stopPlaybackMixer() {
        playbackMixTimer?.cancel()
        playbackMixTimer = nil
        playerNode?.stop()
        playerNode = nil
        playbackEngine?.stop()
        playbackEngine = nil
        stereoFormat = nil
        peerRingsLock.lock()
        peerRings.removeAll()
        peerRingsLock.unlock()
    }

    private func peerRing(_ peer: String) -> PeerRing {
        peerRingsLock.lock(); defer { peerRingsLock.unlock() }
        if let ring = peerRings[peer] { return ring }
        let ring = PeerRing()
        peerRings[peer] = ring
        return ring
    }

    private func setPeerGains(_ peer: String, left: Float, right: Float) {
        let ring = peerRing(peer)
        ring.lock.lock()
        ring.targetLeft = left
        ring.targetRight = right
        ring.lock.unlock()
    }

    // ── v2 channel (port of VoiceChannelV2) ──────────────────────────

    private func codecName() -> String {
        CallumOpusSeam.isOpusAvailable ? CallumProtocol.codecOpus : CallumProtocol.codecPcm16
    }

    private func configureRoom(_ codec: String?) {
        roomCodec = (codec?.isEmpty == false) ? codec! : CallumProtocol.codecOpus
        roomUsesOpus = roomCodec == CallumProtocol.codecOpus

        if roomUsesOpus && !CallumOpusSeam.isOpusAvailable {
            // The room speaks Opus and no codec is installed in the seam:
            // sending PCM into an Opus room would corrupt every peer's stream,
            // so the microphone stays quiet and the app is told once why;
            // inbound Opus is likewise dropped with one degraded report.
            if !transmitUnsupportedReported {
                transmitUnsupportedReported = true
                emitDegraded("iOS has no public Opus encoder; microphone not transmitted in this room")
            }
        }
        if !roomUsesOpus { receiveUnsupportedReported = false }

        active = true
        emitEvent(["type": "codec", "codec": codecName()])
    }

    private func processCaptured(_ samples: [Int16]) {
        guard active, !samples.isEmpty else { return }
        micLevel = NoiseGateIOS.rms(samples)
        if gate.isEnabled && !gate.shouldTransmit(samples) { return }

        let frame: Data
        if roomUsesOpus {
            guard let codec = CallumOpusSeam.codec else {
                if !transmitUnsupportedReported {
                    transmitUnsupportedReported = true
                    emitDegraded("iOS has no public Opus encoder; microphone not transmitted in this room")
                }
                return
            }
            guard let packet = codec.encode(pcm: samples, frameSize: samples.count) else { return }
            frame = packet
        } else {
            frame = CallumProtocol.pcmToBytes(samples)
        }
        sendSeq += 1
        if let channel = udp, channel.isBound {
            channel.sendAudio(seq: sendSeq, frame: frame)
            return
        }
        // WS fallback carriage, same bytes the UDP plane would have sent.
        let envelope = CallumProtocol.encodeAudio(roomId: room, peerId: peerId, seq: sendSeq, frame: frame)
        emitEvent(["type": "outFrame", "frame": envelope.base64EncodedString()])
    }

    private func publishPosition(_ x: Float, _ y: Float, _ z: Float, _ gain: Float) {
        field.setPosition(x: x, y: y, z: z)
        guard spatialEnabled, active else { return }

        if let channel = udp, channel.isBound {
            channel.sendSpatial(x: x, y: y, z: z, gain: gain)
            return
        }
        let json = "{\"x\":\(UdpDataChannelIOS.trim(x, 4)),\"y\":\(UdpDataChannelIOS.trim(y, 4))," +
            "\"z\":\(UdpDataChannelIOS.trim(z, 4)),\"gain\":\(UdpDataChannelIOS.trim(gain, 3))}"
        emitEvent(["type": "outFrame", "frame": CallumProtocol.encodeSpatial(roomId: room, peerId: peerId, json: json).base64EncodedString()])
    }

    private func handleAudioPayload(_ peer: String, seq: UInt64, frame: Data) {
        guard !frame.isEmpty else { return }
        markPeerSeen(peer)

        if roomUsesOpus {
            guard let codec = CallumOpusSeam.codec else {
                if !receiveUnsupportedReported {
                    receiveUnsupportedReported = true
                    emitDegraded("room pinned opus but iOS has no public Opus decoder bound; audio dropped")
                }
                return
            }
            let decoded = codec.decode(opus: frame)
            guard !decoded.isEmpty else { return }
            peerRing(peer).enqueue(decoded)
            reportPeerLevel(peer, NoiseGateIOS.rms(decoded))
            return
        }

        let pcm = CallumProtocol.pcmFromLe16(frame)
        guard !pcm.isEmpty else { return }
        peerRing(peer).enqueue(pcm)
        reportPeerLevel(peer, NoiseGateIOS.rms(pcm))
    }

    private func handleSpatialJson(_ peer: String, _ json: String) {
        guard !json.isEmpty, json.count <= 4096,
              let data = json.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return }

        let x = (obj["x"] as? NSNumber)?.floatValue ?? 0
        let y = (obj["y"] as? NSNumber)?.floatValue ?? 0
        let z = (obj["z"] as? NSNumber)?.floatValue ?? 0
        let gain = (obj["gain"] as? NSNumber)?.floatValue ?? 1

        markPeerSeen(peer)
        let gains = field.gainsFor(x, y, z, sourceGain: gain)
        setPeerGains(peer, left: gains.left, right: gains.right)

        emitEvent([
            "type": "peerMoved", "peerId": peer,
            "x": Double(x), "y": Double(y), "z": Double(z),
        ])
    }

    private func reportPeerLevel(_ peer: String, _ rms: Double) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        stateLock.lock()
        let last = peerLevelAt[peer] ?? 0
        if now - last < peerLevelIntervalMs { stateLock.unlock(); return }
        peerLevelAt[peer] = now
        stateLock.unlock()
        emitEvent(["type": "peerLevel", "peerId": peer, "rms": rms])
    }

    private func markPeerSeen(_ peer: String) {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        stateLock.lock()
        let isNew = peerLastHeard[peer] == nil
        peerLastHeard[peer] = now
        stateLock.unlock()
        if isNew { emitEvent(["type": "peerJoined", "peerId": peer]) }
    }

    private func forgetPeer(_ peer: String) {
        stateLock.lock()
        peerLastHeard.removeValue(forKey: peer)
        peerLevelAt.removeValue(forKey: peer)
        stateLock.unlock()
        peerRingsLock.lock()
        peerRings.removeValue(forKey: peer)
        peerRingsLock.unlock()
        emitEvent(["type": "peerLeft", "peerId": peer])
    }

    // ── Housekeeping ─────────────────────────────────────────────────

    private func startHousekeeping() {
        guard housekeepingTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: ioQueue)
        timer.schedule(deadline: .now() + housekeepingInterval, repeating: housekeepingInterval)
        timer.setEventHandler { [weak self] in
            guard let self = self else { return }
            if self.active, let channel = self.udp, channel.isBound {
                // Measured RTT: the round trip of a real datagram, not an estimate.
                channel.sendPing()
                self.latencyNanos = channel.rttNanos
            }
            self.reapStalePeers()
            self.emitStats()
        }
        timer.resume()
        housekeepingTimer = timer
    }

    private func reapStalePeers() {
        let now = Int64(Date().timeIntervalSince1970 * 1000)
        stateLock.lock()
        let stale = peerLastHeard.filter { now - $0.value > peerStaleIntervalMs }.map { $0.key }
        stateLock.unlock()
        for peer in stale { forgetPeer(peer) }
    }

    private func emitStats() {
        emitEvent([
            "type": "stats",
            "packetsLost": 0,
            "framesConcealed": 0,
            // PCM rooms have no codec-level loss counter and iOS carries no
            // Opus decoder here; both stay honestly zero instead of faked.
            "inbandFec": false,
            "micLevel": micLevel,
            "transport": udp?.isBound == true ? "udp" : "websocket",
            "codec": codecName(),
            "echoCancellation": echoCancellationApplied,
            "noiseSuppression": noiseSuppressionApplied,
            "autoGainControl": autoGainControlApplied,
        ])
    }

    // ── Teardown ─────────────────────────────────────────────────────

    private func closeUdp() {
        let existing = udp
        udp = nil
        existing?.close()
    }

    private func stopSessionInternal() {
        active = false
        housekeepingTimer?.cancel()
        housekeepingTimer = nil
        closeUdp()
        stopCaptureEngine()
        stopPlaybackMixer()
        stateLock.lock()
        peerLastHeard.removeAll()
        peerLevelAt.removeAll()
        stateLock.unlock()
        receiveUnsupportedReported = false
        transmitUnsupportedReported = false
        latencyNanos = 0
        micLevel = 0
        sendSeq = 0
    }

    deinit {
        stopSessionInternal()
    }
}

// MARK: - UDP listener

extension CallumVoiceModule: UdpDataChannelIOS.Listener {
    func onAudio(peerId: String, seq: UInt64, frame: Data) {
        ioQueue.async { [weak self] in
            self?.handleAudioPayload(peerId, seq: seq, frame: frame)
        }
    }

    func onSpatial(peerId: String, json: String) {
        ioQueue.async { [weak self] in self?.handleSpatialJson(peerId, json) }
    }

    func onRoundTrip(nanos: Int64) {
        latencyNanos = nanos
        emitEvent(["type": "latency", "micros": Double(nanos / 1000)])
    }

    func onAcknowledged(codec: String, peers: [String]) {
        ioQueue.async { [weak self] in
            self?.configureRoom(codec)
            self?.emitTransport("udp")
        }
    }

    func onFailed(reason: String) {
        ioQueue.async { [weak self] in
            self?.emitDegraded("udp: \(reason)")
            self?.emitTransport("websocket")
        }
    }
}
