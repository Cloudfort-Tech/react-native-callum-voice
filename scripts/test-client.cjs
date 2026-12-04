// Copyright Cloudfort. All Rights Reserved.

/**
 * Node-level test for the published React Native entry point:
 *
 *   import { CallumClient } from '@cloudfort/react-native';
 *   const client = new CallumClient('vc_live_YOUR_API_KEY');
 *   await client.joinRoom('game-lobby');
 *
 * Run with: node scripts/test-client.cjs
 *
 * 'react-native' is stubbed at the module loader (no device here) and a fake
 * WebSocket stands in for RN's global. The test asserts the exact defaults the
 * API reference promises (relay host, generated peer id, protocol v2 enabled),
 * the control-channel message contract the Go relay expects (hello/join with
 * proto 2, wss scheme) and the throttled {"type":"stats","rtt_us":...} report
 * that main.go:708 needs to show latency on the dashboard.
 */
'use strict';

const Module = require('module');
const assert = require('assert');

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''));
  } else {
    failures++;
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''));
  }
}

// ── react-native stub ───────────────────────────────────────────────────────

const nativeCalls = [];
let nativeEventCallback = null;
const rnStub = {
  NativeModules: {
    CallumVoice: {
      configureSession: (p) => { nativeCalls.push(['configureSession', p]); return Promise.resolve(); },
      setUdpTarget: (h, pt, t) => { nativeCalls.push(['setUdpTarget', h, pt, t]); return Promise.resolve(); },
      setRoomCodec: (c) => { nativeCalls.push(['setRoomCodec', c]); return Promise.resolve(); },
      startCapture: () => Promise.resolve(),
      stopCapture: () => Promise.resolve(),
      stopSession: () => Promise.resolve(),
      deliverWsFrame: (b64) => nativeCalls.push(['deliverWsFrame', b64]),
      setLocalPosition: () => Promise.resolve(),
      setSpeakerphoneOn: () => Promise.resolve(),
      configureAudioSession: () => Promise.resolve(),
    },
  },
  NativeEventEmitter: class {
    addListener(event, cb) {
      assert.strictEqual(event, 'onVoiceEvent');
      nativeEventCallback = cb;
      return { remove() { nativeEventCallback = null; } };
    }
  },
  Platform: { OS: 'android' },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'react-native') return rnStub;
  return origLoad.apply(this, arguments);
};

// ── fake WebSocket ──────────────────────────────────────────────────────────

class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    FakeWebSocket.instances.push(this);
    setImmediate(() => {
      this.readyState = FakeWebSocket.OPEN;
      if (this.onopen) this.onopen();
    });
  }
  send(data) { this.sent.push(data); }
  close() { this.readyState = 3; }
}
FakeWebSocket.OPEN = 1;
FakeWebSocket.CLOSED = 3;
FakeWebSocket.instances = [];
global.WebSocket = FakeWebSocket;

// ── load the package exactly as an app would ────────────────────────────────

const pkg = require('../package.json');
const lib = require('../lib/index.js');

check('package name matches the published coordinate',
  pkg.name === '@cloudfort/react-native', pkg.name + '@' + pkg.version);
check('package version is 0.0.1', pkg.version === '0.0.1');
check('repository URL is the one the site links',
  pkg.repository && pkg.repository.url ===
  'https://github.com/Cloudfort-Tech/react-native-callum-voice',
  pkg.repository && pkg.repository.url);
check('named export CallumClient is a class',
  typeof lib.CallumClient === 'function');

(async () => {
  // The published snippet, verbatim:
  const client = new lib.CallumClient('vc_live_YOUR_API_KEY');
  await client.joinRoom('game-lobby');

  check('default relay is callem.cloudfort.ir',
    client.config.server === 'callem.cloudfort.ir');
  check('protocol v2 enabled by default', client.config.useProtocolV2 === true);
  check('peer id is generated', /^rn-[a-z0-9]+$/.test(client.config.peerId),
    client.config.peerId);
  check('api key passed through', client.config.apiKey === 'vc_live_YOUR_API_KEY');

  const ws = FakeWebSocket.instances[0];
  check('one control WebSocket opened', FakeWebSocket.instances.length === 1);
  check('wss scheme against the hosted relay',
    ws.url.startsWith('wss://callem.cloudfort.ir/ws?room=__lobby__'), ws.url);
  check('api key and v2 params on the handshake URL',
    ws.url.includes('api_key=vc_live_YOUR_API_KEY') &&
    ws.url.includes('proto=2') && ws.url.includes('codec='), ws.url);

  const texts = ws.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m));
  const hello = texts.find((m) => m.type === 'hello');
  const join = texts.find((m) => m.type === 'join');
  check('hello announces proto 2', !!hello && hello.proto === 2,
    hello && JSON.stringify(hello).slice(0, 80));
  check('join carries the room and proto 2',
    !!join && join.room === 'game-lobby' && join.proto === 2,
    join && JSON.stringify(join));
  check('native session configured for the room',
    nativeCalls.some((c) => c[0] === 'configureSession' && c[1].room === 'game-lobby'));
  check('in room after joinRoom()', client.isInRoom && client.currentRoomId === 'game-lobby');

  // udp_token: the relay upgrades the session; codec flips and native binds UDP.
  ws.onmessage({ data: JSON.stringify({
    type: 'udp_token', token: 'tk', host: 'callem.cloudfort.ir', port: 27015,
    proto: 2, room_codec: 'opus', expires_in: 300,
  }) });
  check('udp_token marks v2 active and pins the codec',
    client.isProtocolV2 && client.codec === 'opus');
  check('native got the UDP target',
    nativeCalls.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk'));
  // The stub module reports no OPUS_AVAILABLE constant → the client must say
  // honestly that this build cannot carry the pinned codec (seam check in
  // VoiceClient.nativeHasOpus).
  check('opus-pinned room degrades without a native codec',
    typeof client.degradedReason === 'string' &&
    client.degradedReason.includes('opus'),
    client.degradedReason);

  // Token renewal: the relay re-pushes udp_token at half its TTL, and native
  // closes the socket on every setUdpTarget — so a same-endpoint renewal must not
  // interrupt a live UDP channel, while a different endpoint must still re-bind.
  nativeEventCallback({ type: 'transport', transport: 'udp' });
  check('transport flips to udp after the native event', client.transport === 'udp');
  const bindsAfterFirst = nativeCalls.filter((c) => c[0] === 'setUdpTarget').length;
  ws.onmessage({ data: JSON.stringify({
    type: 'udp_token', token: 'tk-renewed', host: 'callem.cloudfort.ir', port: 27015,
    proto: 2, room_codec: 'opus', expires_in: 3600,
  }) });
  check('same-endpoint renewal keeps the live udp channel',
    nativeCalls.filter((c) => c[0] === 'setUdpTarget').length === bindsAfterFirst);
  ws.onmessage({ data: JSON.stringify({
    type: 'udp_token', token: 'tk-other', host: 'callem.cloudfort.ir', port: 27016,
    proto: 2, room_codec: 'opus', expires_in: 3600,
  }) });
  check('a different endpoint re-binds',
    nativeCalls.filter((c) => c[0] === 'setUdpTarget').length === bindsAfterFirst + 1 &&
    nativeCalls.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk-other'));

  // Measured RTT must reach the relay: main.go:708 only records
  // {"type":"stats","rtt_us":N}; the native latency event feeds applyLatency.
  nativeEventCallback({ type: 'latency', micros: 15300 });
  const statsMsgs = ws.sent
    .filter((m) => typeof m === 'string' && m.includes('"stats"'))
    .map((m) => JSON.parse(m));
  check('stats report sent with measured rtt_us',
    statsMsgs.length === 1 && statsMsgs[0].type === 'stats' &&
    statsMsgs[0].rtt_us === 15300, JSON.stringify(statsMsgs));

  // Throttle: a second sample within 2 s must not spam the control channel.
  nativeEventCallback({ type: 'latency', micros: 15400 });
  const afterThrottle = ws.sent
    .filter((m) => typeof m === 'string' && m.includes('"stats"')).length;
  check('stats throttled to about one per 2 s', afterThrottle === 1);

  client.on('peer-speaking', () => {});
  client.dispose();
  console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURE(S)');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});
