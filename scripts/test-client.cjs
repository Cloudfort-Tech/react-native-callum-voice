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
      // 'tk-fail' stands in for a native bind that rejects: transportMode 'udp'
      // must report that loudly instead of degrading silently.
      setUdpTarget: (h, pt, t) => {
        nativeCalls.push(['setUdpTarget', h, pt, t]);
        return t === 'tk-fail' ? Promise.reject(new Error('bind refused by native')) : Promise.resolve();
      },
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
check('package version is a release version', /^\d+\.\d+\.\d+$/.test(pkg.version), pkg.version);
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

  // ── transportMode: the one-variable UDP/TCP data-plane switch ────────
  // 'auto' binds on an issued udp_token (default, today's behaviour),
  // 'websocket' never binds, 'udp' requires the channel and refuses to carry
  // audio over the control socket while it is down. udpHostOverride /
  // udpPortOverride pin the endpoint over the relay-advertised one (the hosted
  // control plane is a domain behind an HTTP reverse proxy, which cannot carry
  // UDP; the raw IP answers instead).

  const udpTokenMsg = (token, host, port) => JSON.stringify({
    type: 'udp_token', token, host, port, proto: 2, room_codec: 'opus', expires_in: 300,
  });
  const bindCalls = () => nativeCalls.filter((c) => c[0] === 'setUdpTarget').length;
  const lastSocket = () => FakeWebSocket.instances[FakeWebSocket.instances.length - 1];

  // Factory construction ("a different object construction").
  const factoryUdp = lib.CallumClient.overUdp('vc_live_KEY');
  const factoryWs = lib.CallumClient.overWebSocket('vc_live_KEY');
  check('CallumClient.overUdp constructs a udp-mode client',
    factoryUdp.config.transportMode === 'udp' && factoryUdp.transportMode === 'udp');
  check('CallumClient.overWebSocket constructs a websocket-mode client',
    factoryWs.config.transportMode === 'websocket' && factoryWs.transportMode === 'websocket');
  check('CallumClient.withTransport covers every mode',
    lib.CallumClient.withTransport('k', 'auto').transportMode === 'auto' &&
    lib.CallumClient.withTransport('k', 'udp').transportMode === 'udp' &&
    lib.CallumClient.withTransport('k', 'websocket').transportMode === 'websocket');
  check('default transportMode is auto', client.config.transportMode === 'auto');

  // (1) websocket mode: an issued udp_token must NOT reach the native binder.
  const bindsBeforeWs = bindCalls();
  const wsModeClient = new lib.CallumClient('vc_live_KEY', { transportMode: 'websocket' });
  await wsModeClient.joinRoom('ws-mode-room');
  lastSocket().onmessage({ data: udpTokenMsg('tk-ws-mode', 'callem.cloudfort.ir', 27015) });
  check('websocket mode ignores a udp_token push (no native bind call)',
    bindCalls() === bindsBeforeWs, 'binds=' + bindCalls());
  check('websocket mode still negotiates v2 and the room codec',
    wsModeClient.isProtocolV2 && wsModeClient.codec === 'opus' &&
    wsModeClient.transport === 'websocket');

  // (2) auto mode: the first issued token binds, on the advertised endpoint.
  const bindsBeforeAuto = bindCalls();
  const autoClient = new lib.CallumClient('vc_live_KEY');
  await autoClient.joinRoom('auto-mode-room');
  lastSocket().onmessage({ data: udpTokenMsg('tk-auto', 'callem.cloudfort.ir', 27017) });
  check('auto mode binds on the first udp_token',
    bindCalls() === bindsBeforeAuto + 1 &&
    nativeCalls.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk-auto' &&
      c[1] === 'callem.cloudfort.ir' && c[2] === 27017),
    autoClient.udpEndpoint);

  // (2b) The relay pushes its credential at connect, while the app has not
  // joined any room yet — and it does not push another for half its TTL, so a
  // client that drops that push stays on the WebSocket plane for the whole call.
  const bindsBeforeEarly = bindCalls();
  const earlyClient = new lib.CallumClient('vc_live_KEY');
  await earlyClient.connect();
  lastSocket().onmessage({ data: udpTokenMsg('tk-early', 'callem.cloudfort.ir', 27021) });
  check('a token pushed before the room does not bind without a session',
    bindCalls() === bindsBeforeEarly, 'binds=' + (bindCalls() - bindsBeforeEarly));
  await earlyClient.joinRoom('early-token-room');
  check('the connect-time credential binds once the room has a session',
    bindCalls() === bindsBeforeEarly + 1 &&
    nativeCalls.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk-early' && c[2] === 27021),
    earlyClient.udpEndpoint);

  // (2c) The handshake answer names the peers already in the room. Without it a
  // late joiner sees an empty call until somebody happens to speak.
  const rosterClient = new lib.CallumClient('vc_live_KEY');
  const joined = [];
  rosterClient.on('peer-joined', (peerId) => joined.push(peerId));
  await rosterClient.joinRoom('roster-room');
  lastSocket().onmessage({ data: JSON.stringify({
    type: 'hello_ack', proto: 2, codec: 'opus',
    peers: [rosterClient.config.peerId, 'web-C'],
  }) });
  check('ack peers that never spoke are still listed',
    joined.length === 1 && joined[0] === 'web-C', JSON.stringify(joined));

  joined.length = 0;
  lastSocket().onmessage({ data: JSON.stringify({
    type: 'join_ack', proto: 2, codec: 'opus', room: 'a-room-left', peers: ['web-D'],
  }) });
  check('an ack for a room already left adds no peers', joined.length === 0,
    JSON.stringify(joined));

  // (3) udp mode + overrides: the pinned endpoint beats the advertised one, and
  // while no UDP channel is up, audio frames never go out over the socket.
  const pinnedClient = new lib.CallumClient('vc_live_KEY', {
    transportMode: 'udp', udpHostOverride: '194.62.43.188', udpPortOverride: 1111,
  });
  const pinnedErrors = [];
  pinnedClient.on('error', (e) => pinnedErrors.push(String(e && e.message || e)));
  await pinnedClient.joinRoom('udp-mode-room');
  const pinnedSock = lastSocket();
  pinnedSock.onmessage({ data: udpTokenMsg('tk-pin', 'callem.cloudfort.ir', 27015) });
  check('override host/port beat the advertised endpoint',
    nativeCalls.some((c) => c[0] === 'setUdpTarget' && c[1] === '194.62.43.188' &&
      c[2] === 1111 && c[3] === 'tk-pin') && pinnedClient.udpEndpoint === '194.62.43.188:1111',
    pinnedClient.udpEndpoint);
  const udpModeErrorsBefore = pinnedErrors.length;
  nativeEventCallback({ type: 'outFrame', frame: 'wVIAEXJvb20tc3BlZWtlcgIBAAAA9wAAAAA=' });
  check('udp mode does not send audio frames over the socket when no UDP channel is up',
    pinnedSock.sent.filter((m) => typeof m !== 'string').length === 0,
    'binary frames on socket=' + pinnedSock.sent.filter((m) => typeof m !== 'string').length);
  check('udp mode reports the missing UDP channel loudly (error event)',
    pinnedErrors.length === udpModeErrorsBefore + 1 &&
    /udp/i.test(String(pinnedErrors[pinnedErrors.length - 1])) &&
    typeof pinnedClient.degradedReason === 'string' &&
    /udp/i.test(pinnedClient.degradedReason),
    pinnedErrors[pinnedErrors.length - 1]);

  // (4) udp mode: a native bind failure is an announced failure, not a silent degrade.
  const flakyClient = new lib.CallumClient('vc_live_KEY', { transportMode: 'udp' });
  const flakyErrors = [];
  flakyClient.on('error', (e) => flakyErrors.push(String(e && e.message || e)));
  await flakyClient.joinRoom('flaky-room');
  lastSocket().onmessage({ data: udpTokenMsg('tk-fail', 'callem.cloudfort.ir', 27018) });
  await new Promise((r) => setImmediate(r));
  check('udp mode announces a failed bind loudly',
    flakyErrors.some((m) => m.includes('udp bind failed')),
    JSON.stringify(flakyErrors));

  // (5) validation: legacy enableUdp:false folds into the switch; unknown and
  // malformed values fall back to the safe reading but are reported, never ignored.
  check('enableUdp:false behaves as websocket mode while transportMode is auto',
    new lib.CallumClient('k', { enableUdp: false }).transportMode === 'websocket');
  const badMode = new lib.CallumClient('k', { transportMode: 'tcp' });
  check('an unknown transportMode normalizes to auto', badMode.transportMode === 'auto');
  await badMode.joinRoom('bad-mode-room');
  check('an unknown transportMode is reported, not silently ignored',
    typeof badMode.degradedReason === 'string' &&
    badMode.degradedReason.includes('unknown transportMode'),
    badMode.degradedReason);
  const badOverride = lib.resolveUdpEndpoint('advertised.host', 27015, {
    udpHostOverride: 'http://194.62.43.188', udpPortOverride: 70000,
  });
  check('malformed overrides fall back to the advertised endpoint and say so',
    badOverride.host === 'advertised.host' && badOverride.port === 27015 &&
    badOverride.invalidHostOverride && badOverride.invalidPortOverride,
    JSON.stringify(badOverride));

  // (6) audibility: a mobile call that lands on the earpiece reads as "nothing comes back",
  // and both native engines default to the loudspeaker (Android AudioTrack preference, iOS
  // .defaultToSpeaker). The client state has to agree, or the first toggle does nothing audible.
  const audioClient = new lib.CallumClient('k');
  check('a fresh call reports the loudspeaker it is actually routed to',
    audioClient.isSpeakerEnabled === true, String(audioClient.isSpeakerEnabled));
  check('the first toggleSpeaker really moves the route to the earpiece',
    audioClient.toggleSpeaker() === false);
  check('toggling back returns to the audible default',
    audioClient.toggleSpeaker() === true);

  client.on('peer-speaking', () => {});
  client.dispose();
  console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURE(S)');
  process.exit(failures === 0 ? 0 : 1);
})().catch((e) => {
  console.error('TEST CRASH', e);
  process.exit(2);
});
