// Copyright Cloudfort. All Rights Reserved.

// React Native discovery file for the Swift module. CallumVoiceModule is
// implemented in Swift (@objc(CallumVoiceModule) : RCTEventEmitter); these
// extern declarations expose its methods to the Objective-C bridge, which is
// the supported pattern for Swift RN modules. The selector shapes must match
// the Swift signatures in CallumVoiceModule.swift.

#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

@interface RCT_EXTERN_MODULE(CallumVoiceModule, RCTEventEmitter)

// ── v2 surface (src/VoiceClient.ts CallumNativeModule) ──
RCT_EXTERN_METHOD(configureSession:(NSDictionary *)params
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setRoomCodec:(NSString *)codec
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setUdpTarget:(NSString *)host
                  port:(nonnull NSNumber *)port
                  token:(NSString *)token
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(startCapture:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopCapture:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopSession:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(deliverWsFrame:(NSString *)frameBase64)
RCT_EXTERN_METHOD(setLocalPosition:(nonnull NSNumber *)x
                  y:(nonnull NSNumber *)y
                  z:(nonnull NSNumber *)z
                  gain:(nonnull NSNumber *)gain
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(setSpeakerphoneOn:(nonnull NSNumber *)on
                  resolve:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(configureAudioSession:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)

// ── legacy v1 surface ──
RCT_EXTERN_METHOD(startAudioCapture:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopAudioCapture:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(startAudioPlayback:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stopAudioPlayback:(RCTPromiseResolveBlock)resolve
                  reject:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(enqueuePeerAudio:(NSString *)peerId
                  samples:(NSArray<NSNumber *> *)samples)

@end
