// Copyright Cloudfort. All Rights Reserved.

/** Reconnect, room and UDP hand-over behaviour. Run with: node scripts/test-reconnect.cjs */
'use strict';

const Module = require('module');
const assert = require('assert');

const native = [];
let emit = null;
const done = (name) => (...args) => { native.push([name, ...args]); return Promise.resolve(); };
const rnStub = {
  NativeModules: {
    CallumVoice: Object.fromEntries([
      'configureSession', 'setUdpTarget', 'setRoomCodec', 'startCapture', 'stopCapture',
      'stopSession', 'deliverWsFrame', 'setLocalPosition', 'setSpeakerphoneOn', 'configureAudioSession',
    ].map((name) => [name, done(name)])),
  },
  NativeEventEmitter: class {
    addListener(_event, cb) { emit = cb; return { remove() {} }; }
  },
  Platform: { OS: 'android' },
};
const load = Module._load;
Module._load = function (request) {
  return request === 'react-native' ? rnStub : load.apply(this, arguments);
};

/** What the next sockets do: 'open', 'fail', or an onerror message. */
let script = [];
let sockets = [];
class FakeWebSocket {
  constructor(url) {
    this.url = url;
    this.sent = [];
    this.readyState = 0;
    sockets.push(this);
    const plan = script.shift() ?? 'open';
    setImmediate(() => {
      if (this.readyState === 3) return;
      if (plan === 'open') {
        this.readyState = 1;
        this.onopen?.();
        return;
      }
      this.readyState = 3;
      this.onerror?.({ message: plan === 'fail' ? 'refused' : plan });
      this.onclose?.({ code: 1006, reason: '' });
    });
  }
  send(data) { this.sent.push(data); }
  close(code) { this.drop(code); }
  drop(code = 1006) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    setImmediate(() => this.onclose?.({ code, reason: '' }));
  }
  say(msg) { this.onmessage({ data: JSON.stringify(msg) }); }
  types() {
    return this.sent.filter((m) => typeof m === 'string').map((m) => JSON.parse(m).type);
  }
}
FakeWebSocket.OPEN = 1;
global.WebSocket = FakeWebSocket;

const lib = require('../lib/index.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, cond) => {
  for (let i = 0; i < 400; i++) {
    if (cond()) return;
    await sleep(5);
  }
  assert.fail('timed out waiting for ' + what);
};
const last = () => sockets[sockets.length - 1];
const token = { type: 'udp_token', token: 'tk', host: 'h', port: 1, proto: 2, room_codec: 'opus' };

async function inRoom(options = {}) {
  sockets = [];
  script = [];
  native.length = 0;
  const events = [];
  const client = new lib.CallumClient('test-key', {
    reconnectDelayMs: 5, maxReconnectAttempts: 3, ...options,
  });
  for (const name of ['error', 'auth-failed', 'reconnecting']) {
    client.on(name, (v) => events.push([name, String((v && v.message) || v)]));
  }
  await client.joinRoom('game');
  return { client, events };
}

const cases = {
  async 'failed attempts are retried and the room and mic come back'() {
    const { client } = await inRoom();
    await client.enableMic();
    script = ['fail', 'fail', 'open'];
    last().drop();
    await until('rejoin', () => sockets.length === 4 && client.isInRoom && client.isMicEnabled);
    assert.strictEqual(client.currentRoomId, 'game');
    assert.ok(last().types().includes('join'));
    client.dispose();
  },
  async 'it gives up after maxReconnectAttempts'() {
    const { client } = await inRoom();
    script = ['fail', 'fail', 'fail', 'open'];
    last().drop();
    await until('attempts', () => sockets.length === 4);
    await sleep(40);
    assert.strictEqual(sockets.length, 4);
    assert.strictEqual(client.state, lib.VoiceClientState.Disconnected);
    client.dispose();
  },
  async 'disconnect() cancels a pending reconnect, and connect() still works'() {
    const { client } = await inRoom({ reconnectDelayMs: 30 });
    last().drop();
    await until('reconnecting', () => client.state === lib.VoiceClientState.Reconnecting);
    assert.strictEqual(client.isConnected, false);
    client.disconnect();
    await sleep(60);
    assert.strictEqual(sockets.length, 1);
    await client.connect();
    assert.ok(client.isConnected && !client.isInRoom);
    assert.strictEqual(client.config.autoReconnect, true);
    client.dispose();
  },
  async 'a refused key is not retried'() {
    const { client, events } = await inRoom();
    script = ["Expected HTTP 101 response but was '401 Unauthorized'"];
    last().drop();
    await until('auth failure', () => events.some((e) => e[0] === 'auth-failed'));
    await sleep(40);
    assert.strictEqual(sockets.length, 2);
    client.dispose();
  },
  async 'late events of an old socket are ignored'() {
    const { client } = await inRoom();
    const old = last();
    client.disconnect();
    await client.connect();
    old.onclose({ code: 1006, reason: '' });
    assert.ok(client.isConnected);
    client.dispose();
  },
  async 'leaving tells the relay, switching rooms only joins'() {
    const { client } = await inRoom();
    await client.joinRoom('other');
    assert.ok(!last().types().includes('leave'));
    await client.leaveRoom();
    assert.ok(last().types().includes('leave'));
    client.dispose();
  },
  async 'a refused join is undone and reported'() {
    const { client, events } = await inRoom();
    last().say({ type: 'error', request: 'join', room: 'game', error: 'room full' });
    await until('error', () => events.some((e) => e[1].includes('room full')));
    assert.ok(client.isConnected && !client.isInRoom);
    client.dispose();
  },
  async 'a token that arrives in the lobby is used on join'() {
    const { client } = await inRoom();
    await client.leaveRoom();
    native.length = 0;
    last().say(token);
    assert.ok(!native.some((c) => c[0] === 'setUdpTarget'));
    await client.joinRoom('game');
    assert.ok(native.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk'));
    client.dispose();
  },
  async 'a dead UDP path asks for a new token and binds again'() {
    const { client } = await inRoom();
    last().say(token);
    emit({ type: 'transport', transport: 'udp' });
    emit({ type: 'transport', transport: 'websocket' });
    assert.ok(last().types().includes('udp_token_refresh'));
    last().say({ ...token, token: 'tk2' });
    assert.ok(native.some((c) => c[0] === 'setUdpTarget' && c[3] === 'tk2'));
    client.dispose();
  },
  async 're-joining a PCM room configures the new native session for PCM'() {
    const { client } = await inRoom();
    last().say({ type: 'join_ack', codec: 'pcm16', peers: [] });
    await client.leaveRoom();
    native.length = 0;
    await client.joinRoom('game');
    last().say({ type: 'join_ack', codec: 'pcm16', peers: [] });
    assert.ok(native.some((c) => c[0] === 'setRoomCodec' && c[1] === 'pcm16'));
    client.dispose();
  },
};

(async () => {
  let failed = 0;
  for (const [name, run] of Object.entries(cases)) {
    try {
      await run();
      console.log('PASS  ' + name);
    } catch (e) {
      failed++;
      console.log('FAIL  ' + name + '\n' + e.stack);
    }
  }
  console.log(failed === 0 ? '\nALL PASS' : `\n${failed} FAILURE(S)`);
  process.exit(failed === 0 ? 0 : 1);
})();
