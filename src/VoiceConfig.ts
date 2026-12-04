// Copyright Cloudfort. All Rights Reserved.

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

  /** Prefer the authenticated UDP data plane over the control socket (default true) */
  enableUdp: boolean;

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
