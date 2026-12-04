// Copyright Cloudfort. All Rights Reserved.

/**
 * Callum wire protocol v2 — the byte layout the Go relay speaks.
 *
 * <pre>
 * [1B magic=0xCF][1B version=2][1B type][1B roomLen][room][1B peerLen][peer][payload]
 * audio payload = [4B big-endian seq][Opus packet | int16-LE mono PCM]
 * </pre>
 *
 * The same framing rides UDP and WebSocket binary messages, so a UDP peer and a
 * WebSocket peer exchange byte-identical audio. Port of
 * ir.cloudfort.callum.voice.wire.CallumProtocol (Java),
 * Callum.Voice.Wire.CallumPacket (.NET/Unity) and web/callum-v2.js; the Go
 * suite (protocol_web_test.go) asserts the exact vectors this file produces.
 */

// Module-scoped ambient declarations so this file compiles under the repo's
// lib ["es2017"] without lib.dom or @types/node. Both exist at runtime on
// Node ≥11, Hermes and JSC.
declare const TextEncoder: { new (): { encode(input?: string): Uint8Array } };
declare const TextDecoder: {
  new (label?: string): { decode(input?: ArrayBufferView | ArrayBuffer): string };
};

export const MAGIC = 0xcf;
export const VERSION = 0x02;

export const TYPE_HANDSHAKE = 0x01;
export const TYPE_AUDIO = 0x02;
export const TYPE_SPATIAL = 0x03;
export const TYPE_PING = 0x04;
export const TYPE_PONG = 0x05;
export const TYPE_BYE = 0x06;
export const TYPE_ACK = 0x07;
export const TYPE_ERROR = 0x08;

export const CODEC_OPUS = 'opus';
export const CODEC_PCM16 = 'pcm16';

/** Audio payloads carry a sequence number so receivers can detect loss and run PLC. */
export const SEQ_BYTES = 4;

/**
 * An Opus packet never exceeds this on the wire (measured 2026-12-04 against
 * the Go relay; a v2 frame therefore never exceeds one datagram plus ids).
 */
export const MAX_OPUS_PACKET_BYTES = 1275;

export const MAX_ID_BYTES = 255;
/** 3 header bytes + (1 + 255) room + (1 + 255) peer. */
export const MAX_HEADER_BYTES = 3 + 1 + MAX_ID_BYTES + 1 + MAX_ID_BYTES;

/**
 * Largest payload a v2 frame may carry. Sized for the codec a room falls back to,
 * not the preferred one: a 60 ms frame at 48 kHz PCM is 5760 bytes plus the
 * 4-byte sequence header, where an Opus packet never exceeds 1275. A cap sized
 * for Opus alone silently drops every frame of a room that pinned PCM.
 */
export const MAX_PAYLOAD_BYTES = 8192;

/** The whole frame, which is also the size a receive buffer must hold. */
export const MAX_PACKET_BYTES = MAX_HEADER_BYTES + MAX_PAYLOAD_BYTES;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

/**
 * Ids travel as raw UTF-8, the way the Go relay encodes them, so a room named
 * in any script (Persian included) matches between clients. The length header
 * is one byte: an over-long id is clamped to 255 bytes on a code-point
 * boundary. Backing off `(b & 0xC0) === 0x80` continuation bytes means a
 * character is never cut mid-sequence, and the declared length is never
 * smaller than the bytes written (casting a 300-byte length down to 44 would
 * split the frame). Mirrors clampId in web/callum-v2.js and the Java SDK.
 */
export function clampId(value: string): Uint8Array {
  const bytes = utf8Encoder.encode(value == null ? '' : value);
  if (bytes.length <= MAX_ID_BYTES) return bytes;
  let end = MAX_ID_BYTES;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end--;
  return bytes.subarray(0, end);
}

/** A decoded v2 packet. Payload is a view onto the received buffer. */
export interface CallumPacket {
  type: number;
  room: string;
  peer: string;
  payload: Uint8Array;
}

export function isV2(bytes: ArrayLike<number> | null | undefined): boolean {
  return (
    !!bytes &&
    bytes.length >= 2 &&
    (bytes as ArrayLike<number>)[0] === MAGIC &&
    (bytes as ArrayLike<number>)[1] === VERSION
  );
}

/** Serialise a v2 packet. `payload` may be null for header-only frames (bye). */
export function encode(
  type: number,
  roomId: string,
  peerId: string,
  payload?: Uint8Array | null,
): Uint8Array {
  const room = clampId(roomId);
  const peer = clampId(peerId);
  const len = payload ? payload.byteLength : 0;
  const buf = new Uint8Array(3 + 1 + room.length + 1 + peer.length + len);
  let o = 0;
  buf[o++] = MAGIC;
  buf[o++] = VERSION;
  buf[o++] = type;
  buf[o++] = room.length;
  buf.set(room, o);
  o += room.length;
  buf[o++] = peer.length;
  buf.set(peer, o);
  o += peer.length;
  if (len) buf.set(payload as Uint8Array, o);
  return buf;
}

/**
 * Audio frame: 4-byte big-endian sequence plus the Opus (or PCM) payload.
 * `seq` wraps at 2^32; values above that are masked, same as every other client.
 */
export function encodeAudio(
  roomId: string,
  peerId: string,
  seq: number,
  frame: Uint8Array,
): Uint8Array {
  const payload = new Uint8Array(SEQ_BYTES + frame.byteLength);
  new DataView(payload.buffer).setUint32(0, seq >>> 0, false);
  payload.set(frame, SEQ_BYTES);
  return encode(TYPE_AUDIO, roomId, peerId, payload);
}

export function encodeSpatial(roomId: string, peerId: string, json: string): Uint8Array {
  return encode(TYPE_SPATIAL, roomId, peerId, utf8Encoder.encode(json));
}

/**
 * UDP handshake payload:
 * {"token","room","peer","proto","codec","frame_ms","spatial","bitrate_bps","client_ts_ns"}
 */
export function encodeHandshake(roomId: string, peerId: string, json: string): Uint8Array {
  return encode(TYPE_HANDSHAKE, roomId, peerId, utf8Encoder.encode(json));
}

/**
 * Ping/pong RTT payload: 16 bytes big-endian int64 clientTsNs + int64 serverTsNs.
 * (An 8-byte send is also accepted by the relay; a pong always echoes 16.)
 * `bigint` inputs are encoded exactly; `number` inputs beyond 2^53 quantise to
 * the nearest representable double, which is ±0.5 µs at voice-call epoch
 * nanosecond magnitudes — irrelevant against a sub-millisecond budget, and the
 * same convention web/callum-v2.js uses.
 */
export function encodePing(
  roomId: string,
  peerId: string,
  clientTsNs: number | bigint,
  serverTsNs: number | bigint,
): Uint8Array {
  const payload = new Uint8Array(16);
  const view = new DataView(payload.buffer);
  writeInt64BE(view, 0, clientTsNs);
  writeInt64BE(view, 8, serverTsNs);
  return encode(TYPE_PING, roomId, peerId, payload);
}

export function encodeBye(roomId: string, peerId: string): Uint8Array {
  return encode(TYPE_BYE, roomId, peerId, null);
}

function writeInt64BE(view: DataView, offset: number, value: number | bigint): void {
  if (typeof value === 'bigint') {
    const base = BigInt(0x100000000);
    const lo = Number(((value % base) + base) % base);
    const hi = Number(BigInt.asUintN(64, value) / base);
    view.setUint32(offset, hi, false);
    view.setUint32(offset + 4, lo, false);
  } else {
    const s = value < 0 ? -1 : 1;
    const abs = Math.abs(value);
    view.setUint32(offset, Math.floor(abs / 0x100000000) * s, false);
    view.setUint32(offset + 4, abs % 0x100000000, false);
  }
}

/**
 * Parse a v2 packet. Returns null when the buffer is not a well-formed v2
 * frame, which is how legacy v1 audio stays readable on the same socket.
 */
export function tryDecode(buffer: ArrayBuffer | Uint8Array): CallumPacket | null {
  const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
  if (bytes.byteLength < 5) return null;
  if (bytes[0] !== MAGIC || bytes[1] !== VERSION) return null;

  const roomLen = bytes[3];
  const peerAt = 4 + roomLen;
  if (bytes.byteLength < peerAt + 1) return null;
  const peerLen = bytes[peerAt];
  const payloadAt = peerAt + 1 + peerLen;
  if (bytes.byteLength < payloadAt) return null;

  // Over-long payloads are refused, never truncated: half a PCM frame plays as
  // noise, and a frame this large is not a v2 packet anyone meant to send.
  if (bytes.byteLength - payloadAt > MAX_PAYLOAD_BYTES) return null;

  return {
    type: bytes[2],
    room: utf8Decoder.decode(bytes.subarray(4, peerAt)),
    peer: utf8Decoder.decode(bytes.subarray(peerAt + 1, payloadAt)),
    payload: bytes.subarray(payloadAt),
  };
}

/** Reads the 4-byte big-endian sequence out of an audio payload. */
export function readAudioSeq(payload: Uint8Array): { seq: number; frame: Uint8Array } | null {
  if (!payload || payload.byteLength < SEQ_BYTES) return null;
  return {
    seq: new DataView(payload.buffer, payload.byteOffset, payload.byteLength).getUint32(0, false),
    frame: payload.subarray(SEQ_BYTES),
  };
}

/** Frame bytes of an audio payload, sequence header removed. */
export function audioFrame(payload: Uint8Array): Uint8Array {
  if (!payload || payload.byteLength <= SEQ_BYTES) return new Uint8Array(0);
  return payload.subarray(SEQ_BYTES);
}

/**
 * Big-endian nanosecond stamp from a ping/pong payload (index 0 = clientTsNs,
 * index 1 = serverTsNs), or null when the payload is too short. An 8-byte
 * send is accepted by the relay; index 1 then reads as absent.
 */
export function readTsNs(payload: Uint8Array, index: number): number | null {
  const exact = readTsNsExact(payload, index);
  return exact === null ? null : Number(exact);
}

export function readTsNsExact(payload: Uint8Array, index: number): bigint | null {
  if (!payload || payload.byteLength < (index + 1) * 8) return null;
  const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
  const hi = view.getUint32(index * 8, false);
  const lo = view.getUint32(index * 8 + 4, false);
  return BigInt(hi) * BigInt(0x100000000) + BigInt(lo);
}

/** int16 little-endian mono PCM bytes, matching OpusCodec.asBytes on Java. */
export function pcmToBytes(samples: Int16Array): Uint8Array {
  return new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
}

export function pcmFromLe16(frame: Uint8Array): Int16Array {
  const count = Math.floor(frame.byteLength / 2);
  const out = new Int16Array(count);
  const view = new DataView(frame.buffer, frame.byteOffset, count * 2);
  for (let i = 0; i < count; i++) out[i] = view.getInt16(i * 2, true);
  return out;
}

export function toHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += bytes[i].toString(16).padStart(2, '0');
  return out;
}

// ── Base64 (binary carriage across the React Native bridge) ──────────
// Hermes does not guarantee atob/btoa, so the bridge contract between this
// SDK and the native modules is base64 strings encoded here in pure JS.

const B64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      B64_ALPHABET[n & 63];
  }
  const rem = bytes.length - i;
  if (rem === 1) {
    const n = bytes[i] << 16;
    out += B64_ALPHABET[(n >> 18) & 63] + B64_ALPHABET[(n >> 12) & 63] + '==';
  } else if (rem === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      B64_ALPHABET[(n >> 6) & 63] +
      '=';
  }
  return out;
}

export function decodeBase64(text: string): Uint8Array {
  const clean = text.replace(/[^A-Za-z0-9+/]/g, '');
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4));
  let o = 0;
  let bits = 0;
  let carry = 0;
  for (let i = 0; i < clean.length; i++) {
    const v = B64_ALPHABET.indexOf(clean[i]);
    if (v < 0) continue;
    carry = (carry << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (carry >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}
