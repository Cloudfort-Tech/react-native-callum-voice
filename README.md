# Callum React Native SDK (`@cloudfort/react-native`)

Real-time voice chat for React Native apps on iOS and Android, speaking the
**Callum protocol v2** to the hosted relay (`callem.cloudfort.ir`) or any
self-hosted Go server. Audio capture, coding and playout run in native
modules (Kotlin `AudioRecord`/`AudioTrack` + Concentus on Android, Swift
`AVAudioEngine` on iOS); the TypeScript layer owns the control channel, the
room lifecycle and the app-facing event surface.

## Install

```bash
npm install @cloudfort/react-native
# then run: cd ios && pod install
```

Android needs nothing else (autolinking registers `CallumVoicePackage`; the
Gradle build pulls `io.github.jaredmdobson:concentus:1.0.2` for Opus). On
React Native versions without autolinking, register the package manually in
`MainApplication.kt` and add `pod 'callum-voice', :path => '../node_modules/@cloudfort/react-native'`
to the Podfile.

### Permissions

Android (`android/app/src/main/AndroidManifest.xml`):

```xml
<uses-permission android:name="android.permission.INTERNET" />
<uses-permission android:name="android.permission.RECORD_AUDIO" />
<uses-permission android:name="android.permission.MODIFY_AUDIO_SETTINGS" />
```

iOS (`Info.plist`):

```xml
<key>NSMicrophoneUsageDescription</key>
<string>This app needs microphone access for voice chat</string>
```

The microphone runtime permission is requested by the app
(`PermissionsAndroid` / `AVAudioApplication`); the SDK reports capture
failures through `onError` / `onTransportDegraded` instead of crashing.

## Quick start

```tsx
import { CallumClient } from '@cloudfort/react-native';

const client = new CallumClient('vc_live_YOUR_API_KEY');
await client.joinRoom('game-lobby');
```

`new CallumClient(apiKey)` needs nothing else: the relay defaults to
`callem.cloudfort.ir` over `wss://`, a peer id is generated per session, and
protocol v2 is enabled. `joinRoom` connects first when the client is offline.
The second argument accepts any `VoiceConfig` override (custom `peerId`,
`server`, `useTls: false` for a LAN dev server, Opus/noise-gate/spatial knobs).

```tsx
await client.enableMic();                    // start transmitting
client.setPeerPosition(3, 0, -2, 1);         // move in the 3D field
client.on('peer-speaking', (id) => …);       // see Events below
client.on('latency', (us) => …);             // measured round trip
await client.leaveRoom();
client.dispose();
```

## React hook

```tsx
import { useCallumClient } from '@cloudfort/react-native';

function VoiceRoom() {
  const { client, snapshot, joinRoom, toggleMic } =
    useCallumClient('vc_live_YOUR_API_KEY');
  // snapshot: { state, isConnected, isInRoom, peers, speakingPeers,
  //             latencyMicros, transport, codec, degradedReason, … }
  return <>{snapshot.peers.join(', ')}</>;
}
```

`useCallumClient` owns the client for the component lifetime: it creates it
once, re-renders on every client event and disposes it on unmount.

## API surface

| Export | What |
| --- | --- |
| `CallumClient` | Zero-config facade (above): lifecycle, rooms, mic/speaker, spatial, `on()/off()` events, state getters, and the data-plane factories `overUdp` / `overWebSocket` / `withTransport`. |
| `VoiceClient` | Full client used by `CallumClient` — takes a `VoiceConfig`, exposes `setListener(VoiceEventListener)`, the same room/mic/speaker/spatial methods, plus `isProtocolV2`, `latencyMicros`, `packetsLost`, `framesConcealed`, `usingInbandFec`, `microphoneLevel`, `transport`, `transportMode`, `udpEndpoint`, `codec`, `degradedReason`. |
| `createVoiceConfig`, `VoiceConfig` | Typed configuration with defaults (48 kHz, Opus 20 ms/24 kbps + FEC, `transportMode: 'auto'` UDP plane, spatial, noise gate). |
| `TransportMode`, `normalizeTransportMode`, `resolveUdpEndpoint` | The canonical UDP/TCP switch values and their resolution logic (exported so tests/apps assert the same rules the client applies). |
| `VoiceClientState`, `VoiceEventListener` | State enum and the callback interface. |
| `CallumProtocol` | The v2 wire codec (`encode`, `tryDecode`, `clampId`, base64 bridge helpers). |
| `useCallumClient` | React hook managing a `CallumClient`. |

Events (`client.on(event, handler)`): `connected`, `disconnected`,
`reconnecting`, `auth-failed`, `room-joined`, `room-left`, `peer-joined`,
`peer-left`, `peer-speaking`, `peer-stopped`, `peer-moved`, `mic-enabled`,
`mic-disabled`, `speaker-enabled`, `speaker-disabled`, `state-changed`,
`transport-degraded`, `codec-changed`, `latency`, `error`.

## Transport mode: switching the audio plane between UDP and WebSocket/TCP

One config variable decides the carrier — `transportMode` — and the same thing
can be expressed as a different object construction (factory), so a UI checkbox
or a build-time constant both map cleanly:

```ts
// (a) one variable
const client = new CallumClient('vc_live_…', { transportMode: 'udp' });
// (b) a different object construction
const udp = CallumClient.overUdp('vc_live_…');
const tcp = CallumClient.overWebSocket('vc_live_…');
```

| Mode | Behaviour |
| --- | --- |
| `auto` (default) | Bind UDP when the relay issues a `udp_token`; otherwise silently keep the WebSocket data plane (the behaviour before this switch). |
| `websocket` | Never attempt UDP, even when a `udp_token` is issued: no native bind happens. v2 framing on the control socket stays byte-identical. |
| `udp` | UDP is **required**: audio frames are never carried over the control WebSocket, and a failure to establish UDP fires `error` + `transport-degraded` loudly instead of degrading silently. |

Endpoint pinning (optional, same on every SDK): `udpHostOverride` (empty =
advertised host) and `udpPortOverride` (0 = advertised port). The measured
reason: the hosted control plane is served via a domain behind an HTTP reverse
proxy (`callem.cloudfort.ir`) — a reverse proxy cannot carry UDP — while UDP
only answers on the raw IP (`194.62.43.188:1111`), so a client that resolves
the advertised domain may need to pin the raw endpoint:

```ts
const client = CallumClient.overUdp('vc_live_…', {
  udpHostOverride: '194.62.43.188',
  udpPortOverride: 1111,
});
```

Malformed overrides are never silently dropped: the advertised endpoint is used
and a `transport-degraded` event names what was ignored. `resolveUdpEndpoint`
and `normalizeTransportMode` are exported for apps that want the same
resolution logic. The legacy `enableUdp: false` remains honoured: while
`transportMode` is at its `auto` default it behaves exactly like
`transportMode: 'websocket'`; an explicit `transportMode` wins.

The overrides are applied in TypeScript before the `setUdpTarget(host, port,
token)` bridge call, so the native Kotlin/Swift socket connects to the pinned
endpoint with **no native change** (hand-verified against
`CallumVoiceModule.kt` / `CallumVoiceModule.swift`; not compiler-checked here —
there is no Kotlin/Swift toolchain on this machine). The UDP data plane itself
(native `UdpDataChannel`) is untouched.

## Protocol v2 wire format

Identical framing over UDP datagrams and inside WebSocket binary frames
(byte-verified against the Go relay; the server suite, the Java JUnit suite,
the web SDK tests and `scripts/test-framing.cjs` assert the same vectors):

```
[1B magic 0xCF][1B version 0x02][1B type][1B roomLen][room utf8][1B peerLen][peer utf8][payload]
audio payload: [4B big-endian seq][Opus packet | int16-LE mono PCM]
types: 01 handshake, 02 audio, 03 spatial, 04 ping, 05 pong, 06 bye, 07 ack, 08 error
```

Room/peer ids travel as raw UTF-8 (never ASCII-folded) clamped to 255 bytes on
a code-point boundary, so a Persian room id keys the same room here as on the
relay and every other SDK.

The control channel additionally sends `hello`/`join` with `proto: 2`, JSON
`ping`/`pong` with `ts_ns`, and `{"type":"stats","rtt_us":…}` after each
measured round trip (throttled to ~1/2 s, both planes). That stats message is
the only way the relay records a WebSocket peer's latency — without it the
live dashboard's latency column stays empty for this peer.

### Tests

```bash
npm test
# = node scripts/test-framing.cjs   (Go-suite hex vectors, Persian ids,
#                                    255-byte code-point clamp, base64 bridge)
# + node scripts/test-client.cjs    (published snippet end-to-end against a
#                                    stub react-native/WebSocket: defaults,
#                                    wss URL, hello/join proto 2, udp_token,
#                                    throttled stats, codec honesty)
```

Both run on plain Node — no device needed.

## Codec reality (read this before claiming Opus on iOS)

| Platform | Transmit codec | Why |
| --- | --- | --- |
| Android | **Opus** (48 kHz mono, in-band FEC, DTX, loss-based bitrate via **Concentus**, the pure-Java libopus port) | Real Opus on every device; if an app strips the Concentus dependency the SDK falls back to PCM16 inside v2 framing and says so through `transport-degraded`. |
| iOS | **PCM16 inside v2 framing**, announced as `pcm16` to the relay | Apple ships no public Opus encoder/decoder and this pod deliberately does not link libopus or fake a codec. `getConstants().OPUS_AVAILABLE` reports the truth. |

**iOS Opus seam:** `ios/CallumOpusSeam.swift` defines
`CallumOpusCodec` (encode/decode/reset) and the `CallumOpusSeam.codec` holder.
Vendor libopus into the app (e.g. an opus CocoaPods), implement the protocol
over it, and assign the seam once at launch — the module then negotiates
`opus` and both planes carry Opus. With no seam installed and a room pinned to
`opus`, the SDK **does not** transmit corrupt audio: it stays quiet, drops
inbound Opus rather than playing it as noise, and fires
`onTransportDegraded` exactly once per room.

## Architecture notes

```
App ──▶ CallumClient / VoiceClient (TS)
          │  control: wss://{server}/ws?room=__lobby__&peer=…&api_key=…&proto=2…
          │  audio:   authenticated UDP (from the relay's udp_token),
          │           same v2 frames over the WS as fallback carriage
          ▼
        Native module "CallumVoice"
          Android: AudioRecord/AudioTrack, Concentus Opus, NoiseGate,
                   SpatialField, UDP channel (CallumProtocol.kt)
          iOS:     AVAudioEngine capture (voice processing: AEC/NS),
                   stereo mixer playout, NoiseGate, SpatialField,
                   Network.framework UDP (CallumProtocol.swift)
```

Binary audio never round-trips through JS in v2: capture → encode → UDP/WS
happens on native threads; inbound WS frames are handed to native as base64
(`deliverWsFrame`) and the native→JS channel carries only events (peers,
levels, RTT, stats). Room/peer ids in v2 frames are clamped to 255 UTF-8 bytes
on both planes.

### New architecture (Fabric / TurboModules)

The native modules use the classic bridge API (`RCT_EXTERN_MODULE` on iOS,
`ReactContextBaseJavaModule` on Android). They run under the React Native
**new architecture via the interop layer**, which is enabled by default on
RN 0.74+; this package does not yet ship hand-written TurboModule
specs/codegen. If your app disables the interop layer, the JS side degrades
gracefully (`onTransportDegraded` with "native audio module unavailable") but
there is no audio on device.

## Latency

"Ultra-low latency" on the product page refers to the UDP data plane
(no TCP head-of-line blocking) plus 20 ms Opus frames on Android. The
`latencyMicros` getter is a **measured** ping/pong RTT (UDP plane and control
socket), never an estimate, and is reported to the relay so the dashboard
shows real numbers. A commonly quoted "~5 ms" is transport RTT, not
voice-in-to-voice-out: with 20 ms frames and jitter buffering, end-to-end
speech delay on mobile is tens of milliseconds.

## What still needs a real device to confirm

No Xcode, Android device/emulator or `pod install` was available during this
port, so beyond the Node suites above, these are **hand-checked only** and
must be confirmed by a device build:

1. iOS: `pod install` resolves `callum-voice.podspec` (name must match the
   file name), Swift 5.5 compile of `ios/*.swift`, AVAudioEngine
   voice-processing I/O on a real device (simulator mic is unreliable).
2. Android: Gradle build with the Concentus dependency, `AudioRecord` capture
   at 48 kHz with VOICE_COMMUNICATION effects, `AudioTrack` stereo playout.
3. Live interop against the Go relay: UDP hole/timing under mobile NAT,
   handshake→ack latency, and cross-talk with the web/Unity/.NET/Java SDKs in
   one room (opus Android↔pcm16 iOS is two rooms by design: rooms pin a codec).

## License

MIT — Cloudfort.
