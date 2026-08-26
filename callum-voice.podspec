require_relative '../node_modules/react-native/scripts/react_native_pods'
require_relative '../node_modules/@react-native-community/cli-platform-ios/native_modules'

platform :ios, '13.0'

Pod::Spec.new do |s|
  s.name         = "callum-voice"
  s.version      = "1.0.0"
  s.summary      = "Real-time voice chat SDK for React Native"
  s.homepage     = "https://cloudfort.ir"
  s.license      = "MIT"
  s.author       = "Cloudfort"
  s.source       = { :git => "https://github.com/cloudfort/callum-voice.git", :tag => s.version.to_s }
  s.platforms    = { :ios => "13.0" }

  s.source_files = "ios/**/*.{h,m,swift}"

  s.dependency "React-Core"

  s.frameworks = "AVFoundation", "AudioToolbox"
end
