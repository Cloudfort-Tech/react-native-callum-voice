// Copyright Cloudfort. All Rights Reserved.

/**
 * Pure-JS test for src/CallumProtocol.ts (via the checked-in lib/ output).
 * Run with: node scripts/test-framing.cjs
 *
 * The three hex vectors are the ones the Go relay suite asserts in
 * protocol_web_test.go (TestWebSDKFramesMatchServerEncoder). Keep them in sync:
 * if this file disagrees with the Go suite, the Go suite is right.
 */
'use strict';

const P = require('../lib/CallumProtocol.js');

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log('PASS  ' + name + (detail ? '  ' + detail : ''));
  } else {
    failures++;
    console.log('FAIL  ' + name + (detail ? '  ' + detail : ''));
  }
}

// ── shared vectors (Go protocol_web_test.go) ────────────────────────────────

const AUDIO_HEX =
  'cf020207726f6f6d2d343206706565722d4112345678e803d007b80ba00f88137017581b401f';
const SPATIAL_HEX =
  'cf020307726f6f6d2d343206706565722d417b2278223a312e352c2279223a302c227a223a2d322e32352c226761696e223a317d';
const PING_HEX = 'cf02040172017017979cfe362a000017979cfe362be240';

// audio: room "room-42", peer "peer-A", seq 0x12345678,
// PCM 1000..8000 int16 little-endian (the Go test decodes
// "e803d007b80ba00f88137017581b401f").
const pcm = new Int16Array([1000, 2000, 3000, 4000, 5000, 6000, 7000, 8000]);
const audioFrameBytes = new Uint8Array(pcm.buffer);
const audio = P.encodeAudio('room-42', 'peer-A', 0x12345678, audioFrameBytes);
const audioHex = P.toHex(audio);
check('audio vector matches Go suite', audioHex === AUDIO_HEX, audioHex);

// seq is 4-byte big-endian right after the ids:
// 3 header + 1 + roomLen(7) + 1 + peerLen(6) = 18 bytes = hex chars 36..44
check('seq header is 4-byte big-endian',
  audioHex.slice(36, 44) === '12345678',
  'seq bytes = ' + audioHex.slice(36, 44));

// spatial: {"x":1.5,"y":0,"z":-2.25,"gain":1}
const spatialJson = JSON.stringify({ x: 1.5, y: 0, z: -2.25, gain: 1 });
const spatial = P.encodeSpatial('room-42', 'peer-A', spatialJson);
const spatialHex = P.toHex(spatial);
check('spatial vector matches Go suite', spatialHex === SPATIAL_HEX, spatialHex);

// ping: room "r", peer "p", clientTsNs=1700000000000000000,
// serverTsNs=1700000000000123456 (BigInt: 123456 ns offset is not exactly
// representable as a double at epoch magnitude).
const ping = P.encodePing('r', 'p', 1700000000000000000n, 1700000000000123456n);
const pingHex = P.toHex(ping);
check('ping vector matches Go suite', pingHex === PING_HEX, pingHex);

// ping round-trip of the ns stamps
const decodedPing = P.tryDecode(ping);
check('ping decode stamps',
  decodedPing &&
  P.readTsNsExact(decodedPing.payload, 0) === 1700000000000000000n &&
  P.readTsNsExact(decodedPing.payload, 1) === 1700000000000123456n,
  decodedPing ? 'stamps ok' : 'decode failed');

// ── audio payload round-trip ────────────────────────────────────────────────

const decodedAudio = P.tryDecode(audio);
const seqRead = decodedAudio && P.readAudioSeq(decodedAudio.payload);
check('audio decode ids',
  !!decodedAudio && decodedAudio.room === 'room-42' && decodedAudio.peer === 'peer-A');
check('audio decode seq + pcm',
  !!seqRead &&
  seqRead.seq === 0x12345678 &&
  P.toHex(new Uint8Array(P.pcmFromLe16(seqRead.frame).buffer)) === P.toHex(audioFrameBytes));

// ── Persian room id round-trip ──────────────────────────────────────────────

const persianRoom = 'اتاق-سلام';
const persianPacket = P.encodeSpatial(persianRoom, 'کاربر-۱', spatialJson);
const decodedPersian = P.tryDecode(persianPacket);
check('persian ids round-trip',
  !!decodedPersian &&
  decodedPersian.room === persianRoom &&
  decodedPersian.peer === 'کاربر-۱',
  'room="' + (decodedPersian && decodedPersian.room) + '" peer="' +
  (decodedPersian && decodedPersian.peer) + '"');
// Raw UTF-8 on the wire, not ASCII folding: "ا" is 0xd8 0xa7, "ت" is 0xd8 0xaa.
check('utf-8 bytes verbatim on wire',
  P.toHex(persianPacket).includes('d8a7d8aa'),
  'first id bytes = ' + P.toHex(persianPacket.slice(4, 10)));

// ── clamp cases ─────────────────────────────────────────────────────────────

const longAscii = 'x'.repeat(300);
const clamped = P.encode(P.TYPE_AUDIO, longAscii, longAscii, null);
check('ascii clamp room=255 peer=255 total=515',
  clamped[3] === 255 && clamped[4 + 255] === 255 && clamped.length === 515,
  'roomLen=' + clamped[3] + ' peerLen=' + clamped[4 + 255] + ' bytes=' + clamped.length);

const clampedAudio = P.encodeAudio(longAscii, longAscii, 1, new Uint8Array(0));
check('clamp with seq payload total=519',
  clampedAudio.length === 519, 'bytes=' + clampedAudio.length);

// 130 Persian characters = 260 UTF-8 bytes; byte index 255 of the clamp lands
// mid-character, so the boundary-safe clamp must drop back to 254 and never
// emit a torn sequence.
const persianLong = 'ی'.repeat(130);
const clampedPersian = P.clampId(persianLong);
const tornBack = P.encodeSpatial(persianLong, 'p', spatialJson);
const decodedClamp = P.tryDecode(tornBack);
check('utf-8 boundary clamp (254 not 255, no torn char)',
  clampedPersian.length === 254 && clampedPersian.length % 2 === 0 &&
  !!decodedClamp && !decodedClamp.room.includes('\uFFFD'),
  'clampedBytes=' + clampedPersian.length +
  ' roomLenDeclared=' + tornBack[3] +
  ' decoded=' + (decodedClamp ? JSON.stringify(decodedClamp.room) : 'null'));

// Never declare a length smaller than the bytes written.
check('declared length == written bytes',
  clampedPersian.length === tornBack[3]);

// ── legacy v1 frames stay unreadable as v2 ──────────────────────────────────

const legacy = new Uint8Array([7, 0x72, 0x6f, 0x6f, 0x6d, 0x2d, 0x34, 0x32]);
check('legacy v1 buffer is not v2', P.tryDecode(legacy) === null && !P.isV2(legacy));

// ── base64 bridge carriage (JS↔native binary frames travel as strings) ──────

const allBytes = new Uint8Array(256);
for (let i = 0; i < 256; i++) allBytes[i] = i;
const b64 = P.encodeBase64(allBytes);
const b64Node = Buffer.from(allBytes).toString('base64');
const b64Back = P.decodeBase64(b64Node);
let b64Same = b64 === b64Node && b64Back.length === 256;
for (let i = 0; b64Same && i < 256; i++) if (b64Back[i] !== i) b64Same = false;
const audioB64 = P.decodeBase64(P.encodeBase64(audio));
check('base64 round-trip matches Node Buffer (all 256 byte values + audio vector)',
  b64Same && P.toHex(audioB64) === AUDIO_HEX, 'sample=' + b64.slice(0, 20) + '…');

// ── the PCM fallback fits the declared frame, at every Opus frame size ───────
// A room that pins PCM16 puts 20/40/60 ms of Int16 mono on the same framing an
// Opus packet uses. A cap sized for Opus (1275 B) silently drops those frames,
// and a truncated PCM frame is not silence — it is noise played to the room.

for (const frameMs of [20, 40, 60]) {
  const pcm = new Uint8Array(48 * frameMs * 2); // 48 kHz Int16 mono
  for (let i = 0; i < pcm.length; i++) pcm[i] = (i * 7) & 0xff;
  const wire = P.encodeAudio(longAscii, longAscii, 1, pcm); // worst-case ids
  const back = P.tryDecode(wire);
  check(frameMs + 'ms pcm-in-v2 fits MAX_PACKET_BYTES and round-trips',
    wire.length <= P.MAX_PACKET_BYTES && !!back &&
    back.payload.length === pcm.length + P.SEQ_BYTES &&
    Buffer.from(back.payload.subarray(P.SEQ_BYTES)).equals(Buffer.from(pcm)),
    'bytes=' + wire.length + ' cap=' + P.MAX_PACKET_BYTES);
}

const overCap = P.encode(P.TYPE_AUDIO, 'room-42', 'peer-A',
  new Uint8Array(P.MAX_PAYLOAD_BYTES + 1));
check('an over-cap payload is refused whole, never half-decoded',
  P.tryDecode(overCap) === null);

// Handshake frames carry JSON ids too — field contract used by VoiceClient.
const hs = P.tryDecode(P.encodeHandshake('اتاق', 'peer-٢', '{"proto":2,"codec":"opus"}'));
check('handshake decode exposes room/peer/payload',
  !!hs && hs.type === P.TYPE_HANDSHAKE && hs.room === 'اتاق' && hs.peer === 'peer-٢' &&
  Buffer.from(hs.payload).toString('utf8') === '{"proto":2,"codec":"opus"}');

console.log(failures === 0 ? '\nALL PASS' : '\n' + failures + ' FAILURE(S)');
process.exit(failures === 0 ? 0 : 1);
