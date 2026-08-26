// Copyright Cloudfort. All Rights Reserved.

import Foundation
import AVFoundation
import React

/// React Native native module for iOS audio capture and playback.
///
/// Uses AVAudioEngine for microphone capture and audio playback.
/// Communicates audio data to/from the JavaScript layer via RCTEventEmitter.
@objc(CallumVoiceModule)
class CallumVoiceModule: RCTEventEmitter {

    private let sampleRate: Double = 48000
    private let frameSize: AVAudioFrameCount = 960 // 20ms at 48kHz

    private var audioEngine: AVAudioEngine?
    private var outputEngine: AVAudioEngine?
    private var captureRunning = false
    private var playbackRunning = false

    override static func moduleName() -> String! {
        return "CallumVoice"
    }

    override static func requiresMainQueueSetup() -> Bool {
        return false
    }

    override func supportedEvents() -> [String]! {
        return ["onAudioCaptured", "onAudioError"]
    }

    override func constantsToExport() -> [AnyHashable : Any]! {
        return [
            "SAMPLE_RATE": Int(sampleRate),
            "FRAME_SIZE": Int(frameSize)
        ]
    }

    // MARK: - Audio Capture

    @objc
    func startAudioCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: @escaping RCTPromiseRejectBlock) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord,
                                    mode: .voiceChat,
                                    options: [.defaultToSpeaker, .allowBluetooth])
            try session.setActive(true)
            try session.setPreferredSampleRate(sampleRate)

            let engine = AVAudioEngine()
            let inputNode = engine.inputNode
            let inputFormat = inputNode.outputFormat(forBus: 0)

            // Install tap to capture PCM audio
            inputNode.installTap(onBus: 0, bufferSize: frameSize, format: inputFormat) {
                [weak self] buffer, time in
                guard let self = self, self.captureRunning else { return }

                // Convert to Int16 array and send to JS
                let channelData = buffer.int16ChannelData![0]
                let frameLength = Int(buffer.frameLength)
                var samples = [Int16](repeating: 0, count: frameLength)
                for i in 0..<frameLength {
                    samples[i] = channelData[i]
                }

                self.sendEvent(withName: "onAudioCaptured", body: samples)
            }

            engine.prepare()
            try engine.start()

            audioEngine = engine
            captureRunning = true

            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to start audio capture: \(error.localizedDescription)", error)
        }
    }

    @objc
    func stopAudioCapture(_ resolve: @escaping RCTPromiseResolveBlock,
                          rejecter reject: @escaping RCTPromiseRejectBlock) {
        captureRunning = false
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine?.stop()
        audioEngine = nil
        resolve(nil)
    }

    // MARK: - Audio Playback

    @objc
    func startAudioPlayback(_ resolve: @escaping RCTPromiseResolveBlock,
                            rejecter reject: @escaping RCTPromiseRejectBlock) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord,
                                    mode: .voiceChat,
                                    options: [.defaultToSpeaker, .allowBluetooth])
            try session.setActive(true)

            let engine = AVAudioEngine()
            let outputNode = engine.outputNode
            let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate,
                                        channels: 1)

            engine.prepare()
            try engine.start()

            outputEngine = engine
            playbackRunning = true

            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to start audio playback: \(error.localizedDescription)", error)
        }
    }

    @objc
    func stopAudioPlayback(_ resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: @escaping RCTPromiseRejectBlock) {
        playbackRunning = false
        outputEngine?.stop()
        outputEngine = nil
        resolve(nil)
    }

    /// Enqueue PCM audio samples for a specific peer.
    @objc
    func enqueuePeerAudio(_ peerId: String, samples: [Int16]) {
        guard playbackRunning, let engine = outputEngine else { return }

        let frameCount = AVAudioFrameCount(samples.count)
        guard let format = AVAudioFormat(standardFormatWithSampleRate: sampleRate, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frameCount) else {
            return
        }

        buffer.frameLength = frameCount
        let channelData = buffer.int16ChannelData![0]
        for i in 0..<samples.count {
            channelData[i] = samples[i]
        }

        engine.outputNode.volume = 1.0
        engine.outputNode.scheduleBuffer(buffer, at: nil, options: .interrupts)
    }

    // MARK: - Speaker Routing

    @objc
    func setSpeakerphoneOn(_ on: Bool,
                           resolver resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: @escaping RCTPromiseRejectBlock) {
        do {
            let session = AVAudioSession.sharedInstance()
            if on {
                try session.overrideOutputAudioPort(.speaker)
            } else {
                try session.overrideOutputAudioPort(.none)
            }
            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to set speaker: \(error.localizedDescription)", error)
        }
    }

    // MARK: - Audio Session

    @objc
    func configureAudioSession(_ resolve: @escaping RCTPromiseResolveBlock,
                               rejecter reject: @escaping RCTPromiseRejectBlock) {
        do {
            let session = AVAudioSession.sharedInstance()
            try session.setCategory(.playAndRecord,
                                    mode: .voiceChat,
                                    options: [.defaultToSpeaker, .allowBluetooth])
            try session.setActive(true)
            resolve(nil)
        } catch {
            reject("AUDIO_ERROR", "Failed to configure audio session: \(error.localizedDescription)", error)
        }
    }

    deinit {
        captureRunning = false
        playbackRunning = false
        audioEngine?.inputNode.removeTap(onBus: 0)
        audioEngine?.stop()
        outputEngine?.stop()
    }
}
