// Copyright Cloudfort. All Rights Reserved.

/**
 * Which carrier the audio data plane runs on — the one-variable UDP/TCP switch.
 *
 * - `auto` (default): bind UDP when the relay issues a `udp_token`, otherwise
 *   silently keep the WebSocket data plane (the behaviour before this switch).
 * - `websocket`: never attempt UDP, even when a `udp_token` is issued. The v2
 *   framing on the control socket stays byte-identical.
 * - `udp`: UDP is **required** — audio is not carried over the WebSocket, and a
 *   failure to establish UDP is reported loudly (`error` + `transport-degraded`)
 *   instead of silently degrading.
 */
export type TransportMode = 'auto' | 'websocket' | 'udp';

/** The canonical spelling of every mode; shared verbatim across the Callum SDKs. */
export const TRANSPORT_MODES: readonly TransportMode[] = ['auto', 'websocket', 'udp'];

/** Case/whitespace-tolerant parse; an unknown value normalizes to `auto`. */
export function normalizeTransportMode(value: unknown): TransportMode {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return v === 'websocket' || v === 'udp' ? v : 'auto';
}

/** The UDP endpoint the data plane will actually use, after overrides. */
export interface UdpEndpoint {
  host: string;
  port: number;
  /** True when `udpHostOverride` replaced the advertised host. */
  hostOverridden: boolean;
  /** True when `udpPortOverride` replaced the advertised port. */
  portOverridden: boolean;
  /** True when `udpHostOverride` was set but malformed (advertised host used instead). */
  invalidHostOverride: boolean;
  /** True when `udpPortOverride` was set but out of range (advertised port used instead). */
  invalidPortOverride: boolean;
}

/**
 * A plain host for `udpHostOverride`: hostname or IPv4/IPv6 literal, no scheme,
 * no path, and no inline `:port` (that is what `udpPortOverride` is for).
 */
function isPlainHost(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 253 &&
    /^[A-Za-z0-9.:-]+$/.test(value) &&
    // A trailing ":port" does not belong in a host: udpPortOverride carries it.
    !/:\d+$/.test(value)
  );
}

/**
 * Resolve the UDP endpoint to hand the native socket: an override wins over the
 * relay-advertised value, and an invalid override is reported (never silently
 * dropped — the caller can see `invalidHostOverride`/`invalidPortOverride`).
 */
export function resolveUdpEndpoint(
  advertisedHost: string,
  advertisedPort: number,
  config: Pick<VoiceConfig, 'udpHostOverride' | 'udpPortOverride'>,
): UdpEndpoint {
  const rawHost = typeof config.udpHostOverride === 'string' ? config.udpHostOverride.trim() : '';
  const hostOverridden = rawHost !== '' && isPlainHost(rawHost);
  const invalidHostOverride = rawHost !== '' && !hostOverridden;

  const rawPort = config.udpPortOverride;
  const portOverridden =
    typeof rawPort === 'number' &&
    Number.isInteger(rawPort) &&
    rawPort >= 1 &&
    rawPort <= 65535 &&
    rawPort !== 0;
  const invalidPortOverride = rawPort !== undefined && rawPort !== 0 && !portOverridden;

  return {
    host: hostOverridden ? rawHost : advertisedHost,
    port: portOverridden ? (rawPort as number) : advertisedPort,
    hostOverridden,
    portOverridden,
    invalidHostOverride,
    invalidPortOverride,
  };
}

/**
 * Configuration for connecting to the voice chat service.
 */
export interface VoiceConfig {
  /** Server address (e.g. "callem.cloudfort.ir"). Do NOT include scheme or port. */
  server: string;

  /** API key obtained from account registration (vc_live_...) */
  apiKey: string;

  /** Unique identifier for this peer / user */
  peerId: string;

  /** Use WSS (TLS) instead of WS. Auto-detected when undefined. */
  useTls?: boolean;

  /** Audio sample rate in Hz (default 48000) */
  sampleRate: number;

  /** Automatically reconnect on unexpected disconnect (default true) */
  autoReconnect: boolean;

  /** Maximum reconnection attempts before giving up (default 5) */
  maxReconnectAttempts: number;

  /** Delay between reconnection attempts in milliseconds (default 2000) */
  reconnectDelayMs: number;

  /** Enable platform echo cancellation (default true) */
  echoCancellation: boolean;

  /** Enable platform noise suppression (default true) */
  noiseSuppression: boolean;

  /** Enable platform automatic gain control (default true) */
  autoGainControl: boolean;

  /** Speak protocol v2 (Opus + FEC, spatial, UDP data plane). Default true. */
  useProtocolV2: boolean;

  /**
   * Prefer the authenticated UDP data plane over the control socket (default true).
   * Legacy parity flag: while `transportMode` is left at its `auto` default,
   * `enableUdp: false` behaves exactly like `transportMode: 'websocket'`. An
   * explicit `transportMode` is the canonical switch and always wins.
   */
  enableUdp: boolean;

  /**
   * The UDP-vs-WebSocket data-plane switch: 'auto' (default — bind UDP when the
   * relay issues a udp_token, else keep the WebSocket plane), 'websocket'
   * (never attempt UDP; v2 framing stays byte-identical), 'udp' (UDP required:
   * audio is not carried over the WebSocket and a failed bind is reported
   * loudly instead of silently degrading).
   */
  transportMode: TransportMode;

  /**
   * Pin the UDP host instead of the relay-advertised one ('' = advertised).
   * Measured need: the hosted control plane is served through a domain/reverse
   * proxy (callem.cloudfort.ir) while UDP only answers on a raw IP
   * (194.62.43.188:1111) — an HTTP reverse proxy cannot carry UDP, so a client
   * on the advertised domain may have to pin the raw endpoint. Empty or
   * malformed values fall back to the advertised host (malformed ones are
   * reported through `transport-degraded`, never silently dropped).
   */
  udpHostOverride: string;

  /** Pin the UDP port instead of the relay-advertised one (0 = advertised). */
  udpPortOverride: number;

  /** Transmit Opus when the room pins it; false keeps PCM inside v2 framing */
  useOpus: boolean;

  /** Opus frame size in ms — 2/3/5/10/20/40/60 (default 20) */
  opusFrameMilliseconds: number;

  /** Opus target bitrate in bits/s (default 24000; 20 ms speech frames measured
   *  49–86 bytes with in-band FEC on 2026-12-04, ≈34 kbps vs 768 kbps for PCM) */
  opusBitrate: number;

  /** Encoder complexity 0-10, -1 leaves the codec default (default 10) */
  opusComplexity: number;

  /** Ask for in-band FEC in every Opus packet (default true) */
  enableOpusFec: boolean;

  /** Expected packet loss percent, 0-100 (the libopus range), sizing how much redundancy FEC carries */
  expectedPacketLossPercent: number;

  /** Discontinuous transmission: skip silence instead of encoding it (default false) */
  enableOpusDtx: boolean;

  /** How long to wait for the UDP handshake before falling back to the control socket */
  udpHandshakeTimeoutSeconds: number;

  /** Gate the microphone before the encoder (default true) */
  enableNoiseGate: boolean;

  /** RMS (0-1) at which the gate opens (default 0.012) */
  noiseGateThreshold: number;

  /** How long the gate stays open after speech stops, in ms (default 220) */
  noiseGateHangoverMs: number;

  /** Exchange positions and pan remote peers (default true) */
  enableSpatialAudio: boolean;

  /** Full level within this distance (default 1) */
  spatialMinDistance: number;

  /** Fully attenuated beyond this distance (default 60) */
  spatialMaxDistance: number;
}

/**
 * Create a VoiceConfig with sensible defaults.
 */
export function createVoiceConfig(overrides: Partial<VoiceConfig>): VoiceConfig {
  return {
    server: '',
    apiKey: '',
    peerId: '',
    sampleRate: 48000,
    autoReconnect: true,
    maxReconnectAttempts: 5,
    reconnectDelayMs: 2000,
    echoCancellation: true,
    noiseSuppression: true,
    autoGainControl: true,
    useProtocolV2: true,
    enableUdp: true,
    transportMode: 'auto',
    udpHostOverride: '',
    udpPortOverride: 0,
    useOpus: true,
    opusFrameMilliseconds: 20,
    opusBitrate: 24000,
    opusComplexity: 10,
    enableOpusFec: true,
    expectedPacketLossPercent: 10,
    enableOpusDtx: false,
    udpHandshakeTimeoutSeconds: 5,
    enableNoiseGate: true,
    noiseGateThreshold: 0.012,
    noiseGateHangoverMs: 220,
    enableSpatialAudio: true,
    spatialMinDistance: 1,
    spatialMaxDistance: 60,
    ...overrides,
  };
}
