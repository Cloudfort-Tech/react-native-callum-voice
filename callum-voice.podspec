Pod::Spec.new do |s|
  s.name         = "callum-voice"
  # Kept in lock-step with package.json (@cloudfort/react-native 0.1.0) — one
  # release train for JS and native. Autolinking resolves this pod by the
  # podspec file sitting in the package root, so name == file name stays.
  # No require_relative of the app's react_native_pods here: this file is
  # evaluated from node_modules/@cloudfort/react-native/, where that path does
  # not exist, so requiring it made `pod install` fail with a LoadError.
  s.version      = "0.1.0"
  s.summary      = "Real-time voice chat SDK for React Native (Callum protocol v2)"
  s.description  = <<-DESC
    Protocol v2 voice for React Native on iOS: AVAudioEngine capture with voice
    processing (echo cancellation / noise suppression), authenticated UDP data
    plane over Network.framework with WebSocket fallback carriage, spatial
    per-peer stereo mixing, noise gate and measured RTT. Audio frames are PCM16
    inside v2 framing: Apple exposes no public Opus encoder API and this pod
    deliberately does not claim a libopus dependency it does not build with;
    joining an Opus-pinned room raises a degraded event instead of failing
    silently.
  DESC
  s.homepage     = "https://github.com/Cloudfort-Tech/react-native-callum-voice"
  s.license      = "MIT"
  s.author       = "Cloudfort"
  # This repository's own remote (see .git/config). The previous
  # github.com/cloudfort/callum-voice.git URL pointed at nothing that exists.
  s.source       = { :git => "https://github.com/Cloudfort-Tech/react-native-callum-voice.git",
                     :tag => s.version.to_s }
  s.platforms    = { :ios => "13.0" }

  s.source_files = "ios/**/*.{h,m,swift}"

  s.dependency "React-Core"

  s.frameworks = "AVFoundation", "AudioToolbox", "Network"
  s.swift_versions = ["5.5"]
end
