// Copyright Cloudfort. All Rights Reserved.

import { NativeEventEmitter, NativeModules } from 'react-native';

import { VoiceClientState } from './VoiceClientState';
import {
  resolveUdpEndpoint,
  normalizeTransportMode,
  TRANSPORT_MODES,
  TransportMode,
  VoiceConfig,
} from './VoiceConfig';
import { VoiceEventListener } from './VoiceEventListener';
import * as Protocol from './CallumProtocol';

// ── Constants ────────────────────────────────────────────────────────
const SPEAKING_CHECK_INTERVAL_MS = 80;
const SPEAKING_RMS_THRESHOLD = 0.012;
const PEER_RING_CAPACITY = 96000; // ~2s at 48 kHz
const WS_PING_INTERVAL_MS = 2000;
/**
 * How often a freshly measured RTT may be reported to the relay's control
 * channel. The Go relay records WS-peer latency only at main.go:708
 * (peer.rttMicros.Store(msg.RTTUs) on {"type":"stats","rtt_us":...}), so
 * without this the dashboard's latency column stays empty for this SDK —
 * same cadence as the .NET, Unity, Java and web SDKs.
 */
const STATS_REPORT_INTERVAL_MS = 2000;

// ── Native bridge ────────────────────────────────────────────────────

interface CallumNativeModule {
  configureSession(params: object): Promise<void>;
  setUdpTarget(host: string, port: number, token: string): Promise<void>;
  setRoomCodec(codec: string): Promise<void>;
  startCapture(): Promise<void>;
  stopCapture(): Promise<void>;
  stopSession(): Promise<void>;
  /** v2 frames are carried to native as base64 (Hermes lacks guaranteed atob). */
  deliverWsFrame(frameBase64: string): void;
  setLocalPosition(x: number, y: number, z: number, gain: number): Promise<void>;
  setSpeakerphoneOn(on: boolean): Promise<void>;
  configureAudioSession(): Promise<void>;
  getConstants?(): Record<string, unknown>;
}

type NativeVoiceEvent = {
  type: string;
  reason?: string;
  codec?: string;
  micros?: number;
  peerId?: string;
  x?: number;
  y?: number;
  z?: number;
  rms?: number;
  frame?: string;
  transport?: string;
  packetsLost?: number;
  framesConcealed?: number;
  inbandFec?: boolean;
  micLevel?: number;
  echoCancellation?: boolean;
  noiseSuppression?: boolean;
  autoGainControl?: boolean;
};

function nativeModule(): CallumNativeModule | null {
  const mod = (NativeModules as Record<string, unknown>).CallumVoice as
    | CallumNativeModule
    | undefined;
  return mod && typeof mod.configureSession === 'function' ? mod : null;
}

// ── Peer State (legacy v1 path only; v2 audio lives in the native engine) ──

interface PeerState {
  peerId: string;
  isSpeaking: boolean;
  rmsLevel: number;
  ring: Int16Array;
  writePos: number;
  length: number;
}

function createPeerState(peerId: string): PeerState {
  return {
    peerId,
    isSpeaking: false,
    rmsLevel: 0,
    ring: new Int16Array(PEER_RING_CAPACITY),
    writePos: 0,
    length: 0,
  };
}

function peerEnqueue(peer: PeerState, samples: Int16Array): void {
  if (peer.length + samples.length > PEER_RING_CAPACITY) {
    const drop = peer.length + samples.length - PEER_RING_CAPACITY;
    peer.length -= drop;
  }
  for (let i = 0; i < samples.length; i++) {
    peer.ring[(peer.writePos + i) % PEER_RING_CAPACITY] = samples[i];
  }
  peer.writePos = (peer.writePos + samples.length) % PEER_RING_CAPACITY;
  peer.length += samples.length;
}

function peerComputeRms(peer: PeerState): number {
  const count = Math.min(peer.length, 480); // ~10ms at 48 kHz
  if (count === 0) return 0;

  let sum = 0;
  const start = (peer.writePos - count + PEER_RING_CAPACITY) % PEER_RING_CAPACITY;
  for (let i = 0; i < count; i++) {
    const v = peer.ring[(start + i) % PEER_RING_CAPACITY] / 32768.0;
    sum += v * v;
  }
  return Math.sqrt(sum / count);
}

// ── VoiceClient ──────────────────────────────────────────────────────

/**
 * Cross-platform voice-chat client for React Native.
 *
 * Speaks Callum protocol v2: Opus HD with in-band FEC over an authenticated
 * UDP data plane (pure datagrams, no TCP head-of-line blocking), with the
 * control WebSocket as a fallback carrier for the *same* binary framing,
 * spatial audio, a microphone-side noise gate, and measured ping/pong RTT.
 *
 * The carrier is a one-variable switch: `transportMode` in the config —
 * 'auto' (default, binds UDP when the relay issues a udp_token, else keeps the
 * WebSocket plane silently), 'websocket' (never attempts UDP; v2 framing stays
 * byte-identical), 'udp' (UDP required: audio is never carried over the
 * WebSocket and a failed UDP establishment is reported loudly). Pair it with
 * `udpHostOverride`/`udpPortOverride` when the relay advertises an address
 * that cannot answer UDP (the hosted control plane sits behind a domain/reverse
 * proxy — an HTTP reverse proxy cannot carry UDP — while the raw IP
 * 194.62.43.188:1111 does).
 * Audio capture, coding and playback run in the native modules (Concentus
 * libopus on Android, AVAudioEngine on iOS); this class owns the control
 * channel and the app-facing event surface.
 *
 * When the server predates v2 (no v2 frames ever arrive and the hello is not
 * acknowledged), the client falls back to the legacy v1 WebSocket/PCM path.
 *
 * @example
 * ```ts
 * const client = new VoiceClient(createVoiceConfig({
 *   server: 'callem.cloudfort.ir',
 *   apiKey: 'vc_live_...',
 *   peerId: 'user_123',
 * }));
 *
 * client.setListener({
 *   onConnected: () => console.log('Connected!'),
 *   onLatencyMeasured: (us) => console.log(`RTT ${us} µs (measured)`),
 * });
 *
 * await client.connect();
 * await client.joinRoom('game_room_1');
 * await client.enableMic();
 * ```
 */
export class VoiceClient {
  private readonly config: VoiceConfig;
  private listener: VoiceEventListener | null = null;

  private ws: WebSocket | null = null;
  private _state: VoiceClientState = VoiceClientState.Disconnected;
  private currentRoom: string | null = null;
  private micEnabled = false;
  // Both native engines route a new call to the loudspeaker unless the host asks for the
  // earpiece (Android: AudioTrack preference; iOS: .defaultToSpeaker), so the client starts in
  // that state. A false default made isSpeakerEnabled() contradict what the user hears and the
  // first toggleSpeaker() tap change nothing audible.
  private speakerEnabled = true;
  private reconnectAttempts = 0;
  private prevRoom: string | null = null;
  private prevMicEnabled = false;
  /** False once the app disconnected or the relay refused the key: do not retry. */
  private mayReconnect = false;
  private connecting: Promise<void> | null = null;
  /** Last data-plane token; it usually arrives before a room is joined. */
  private udpToken: { host: string; port: number; token: string } | null = null;
  /** Codec the native session currently runs. */
  private nativeCodec: string | null = null;

  private native: CallumNativeModule | null = null;
  private emitter: NativeEventEmitter | null = null;
  private subscription: { remove(): void } | null = null;

  /** v2 is carrying this session (relay acknowledged the upgrade). */
  private v2Active = false;
  /** Codec the room pinned (authoritative), as reported by native/relay. */
  private negotiatedCodec = 'pcm16';
  private transportName = 'websocket';
  /** {@code "host:port"} the native UDP channel was last asked to bind. */
  private udpBoundTarget: string | null = null;
  /** transportMode 'udp' reports its failure loudly — but only once per session. */
  private udpRequiredAnnounced = false;
  private nativeStarted = false;
  /** getConstants().OPUS_AVAILABLE of the native engine; null until read. */
  private nativeOpusAvailable: boolean | null = null;
  private wsPingSentNs = 0;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private lastStatsSentMs = 0;

  private _latencyMicros = 0;
  private _packetsLost = 0;
  private _framesConcealed = 0;
  private _usingInbandFec = false;
  private _microphoneLevel = 0;
  private _degradedReason: string | null = null;

  private peers: Map<string, PeerState> = new Map();
  private speakingTimer: ReturnType<typeof setInterval> | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(config: VoiceConfig) {
    this.config = config;
  }

  // ── Public Properties ────────────────────────────────────────────

  /** Current connection state */
  get state(): VoiceClientState {
    return this._state;
  }

  /** Whether connected to server */
  get isConnected(): boolean {
    // Reconnecting is numerically above InRoom but has no usable connection.
    return this._state === VoiceClientState.Connected || this._state === VoiceClientState.InRoom;
  }

  /** Whether joined a room */
  get isInRoom(): boolean {
    return this._state === VoiceClientState.InRoom;
  }

  /** Whether microphone is active */
  get isMicEnabled(): boolean {
    return this.micEnabled;
  }

  /** Whether speaker output is active */
  get isSpeakerEnabled(): boolean {
    return this.speakerEnabled;
  }

  /** Current room ID (null if not in room) */
  get currentRoomId(): string | null {
    return this.currentRoom;
  }

  /** List of peer IDs in the current room */
  get peerIds(): string[] {
    return Array.from(this.peers.keys());
  }

  /** True when protocol v2 framing carries this session. */
  get isProtocolV2(): boolean {
    return this.v2Active;
  }

  /** Measured round-trip time in microseconds; 0 until the first sample. */
  get latencyMicros(): number {
    return this._latencyMicros;
  }

  /** Frames missing from peer sequence numbers, summed across peers. */
  get packetsLost(): number {
    return this._packetsLost;
  }

  /**
   * Frames reconstructed for lost packets. The first frame of a gap is taken
   * from the arriving packet's in-band FEC redundancy, the rest by plain
   * concealment; the codec does not report which, so the two are counted
   * together rather than claimed separately (same convention as the Java SDK).
   */
  get framesConcealed(): number {
    return this._framesConcealed;
  }

  /** True only when the encoder really carries in-band FEC redundancy. */
  get usingInbandFec(): boolean {
    return this._usingInbandFec;
  }

  /** Microphone RMS level (0-1) from the noise gate. */
  get microphoneLevel(): number {
    return this._microphoneLevel;
  }

  /** {@code "udp"} or {@code "websocket"} — the carrier audio travels on. */
  get transport(): string {
    return this.transportName;
  }

  /**
   * The effective UDP-vs-WebSocket switch for this client: the normalized
   * `transportMode`, with the legacy `enableUdp: false` honoured as 'websocket'
   * while the mode is at its 'auto' default.
   */
  get transportMode(): TransportMode {
    return this.effectiveMode();
  }

  /** {@code "host:port"} of the last UDP bind handed to native, or null. */
  get udpEndpoint(): string | null {
    return this.udpBoundTarget;
  }

  /** {@code "opus"} or {@code "pcm16"} as negotiated for the room. */
  get codec(): string {
    return this.negotiatedCodec;
  }

  /** Why v2 did not come up, or null. */
  get degradedReason(): string | null {
    return this._degradedReason;
  }

  // ── Listener ─────────────────────────────────────────────────────

  /** Set the event listener */
  setListener(listener: VoiceEventListener | null): void {
    this.listener = listener;
  }

  // ── Connection ───────────────────────────────────────────────────

  /**
   * Connect to the voice server. Resolves once the control WebSocket is open
   * (state Connected), rejects when the socket fails or closes beforehand —
   * `await client.connect()` and the zero-config `await client.joinRoom(...)`
   * both rely on that ordering.
   */
  async connect(): Promise<void> {
    if (this.isConnected) return;
    if (this.connecting !== null) return this.connecting;

    // Called while a reconnect is waiting, this simply runs it now.
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this._state !== VoiceClientState.Reconnecting) this.reconnectAttempts = 0;
    this.mayReconnect = true;
    return this.openSocket();
  }

  private openSocket(): Promise<void> {
    const attempt = this.runConnect().finally(() => {
      if (this.connecting === attempt) this.connecting = null;
    });
    this.connecting = attempt;
    return attempt;
  }

  private async runConnect(): Promise<void> {
    // A retry stays Reconnecting until it succeeds or the attempts run out.
    if (this._state !== VoiceClientState.Reconnecting) this.setState(VoiceClientState.Connecting);
    this.ensureNativeListener();

    // Validate the transport switch before anything rides on it. An absent
    // value is the clean default (normalized to "auto" silently); anything
    // else that is not a canonical spelling is reported.
    const rawMode = this.config.transportMode;
    if (rawMode !== undefined && (typeof rawMode !== 'string' || !TRANSPORT_MODES.includes(rawMode as TransportMode))) {
      this.markDegraded(
        'unknown transportMode ' + JSON.stringify(rawMode) + '; using "auto"',
      );
    }
    if (this.effectiveMode() === 'udp') {
      if (!this.config.useProtocolV2) {
        // The UDP plane is negotiated through the v2 hello/udp_token exchange;
        // with v2 off there is no path to UDP, so say so loudly up front.
        this.announceUdpRequiredFailure(
          'transportMode "udp" requires protocol v2; useProtocolV2 is disabled',
        );
      } else if (this.native === null) {
        this.announceUdpRequiredFailure(
          'transportMode "udp" requires the native audio module, which is unavailable',
        );
      }
    }

    const scheme = this.resolveScheme();
    let url =
      `${scheme}://${this.config.server}/ws` +
      `?room=__lobby__` +
      `&peer=${encodeURIComponent(this.config.peerId)}` +
      `&api_key=${encodeURIComponent(this.config.apiKey)}`;
    if (this.config.useProtocolV2 && this.native !== null) {
      url += this.v2QueryParams();
    } else if (this.config.useProtocolV2) {
      // No native audio engine on this platform build: v2 frames are handled
      // at the JS level where possible, but capture/playback need native.
      this.markDegraded('native audio module unavailable; v2 limited to framing');
    }

    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const settleFail = (e: unknown) => {
        if (settled) return;
        settled = true;
        if (this._state === VoiceClientState.Connecting) {
          this.setState(VoiceClientState.Disconnected);
        }
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      try {
        const ws = new WebSocket(url);
        ws.binaryType = 'arraybuffer';
        this.ws = ws;

        // Every handler ignores a socket that was already replaced or closed: its
        // late events must not tear down the connection that took its place.
        ws.onopen = () => {
          if (settled || this.ws !== ws) return;
          settled = true;
          this.handleWebSocketConnected();
          resolve();
        };

        ws.onmessage = (event) => {
          if (this.ws !== ws) return;
          if (typeof event.data === 'string') {
            this.handleTextMessage(event.data);
          } else if (event.data instanceof ArrayBuffer) {
            this.handleBinaryMessage(new Uint8Array(event.data));
          }
        };

        ws.onclose = (event) => {
          if (this.ws === ws) {
            this.handleClose(event.code ?? 1006, event.reason ?? '');
            this.handleDisconnect();
          }
          settleFail(
            new Error('WebSocket closed before connect (code ' + (event.code ?? 1006) + ')'),
          );
        };

        ws.onerror = (event) => {
          const detail = String((event as { message?: unknown } | undefined)?.message ?? '');
          const error = new Error(detail ? 'WebSocket error: ' + detail : 'WebSocket error');
          if (this.ws === ws) {
            // A refused API key fails the upgrade itself; RN reports the status here.
            if (/\b(401|403)\b/.test(detail)) this.refuseKey('Authentication failed');
            this.raiseError(error);
            this.handleDisconnect();
          }
          settleFail(error);
        };
      } catch (e) {
        this.raiseError(e instanceof Error ? e : new Error(String(e)));
        this.setState(VoiceClientState.Disconnected);
        settleFail(e);
      }
    });
  }

  /** Disconnect from the server */
  disconnect(): void {
    this.mayReconnect = false;
    this.prevRoom = null;
    this.prevMicEnabled = false;
    this.cleanup();
    this.setState(VoiceClientState.Disconnected);
    this.listener?.onDisconnected?.();
  }

  // ── Room Management ──────────────────────────────────────────────

  /** Join a voice room (connects first when the client is offline). */
  async joinRoom(roomId: string): Promise<void> {
    if (!this.isConnected) {
      this.prevRoom = null; // an explicit join replaces the room to restore
      await this.connect();
    }
    if (!this.isConnected) {
      this.raiseError(new Error('Not connected'));
      return;
    }

    if (this.currentRoom !== null) {
      // The join itself moves this peer on the relay, so no separate leave is sent.
      await this.exitRoom(false);
    }
    const ws = this.ws;

    const joinMsg: Record<string, unknown> = {
      type: 'join',
      room: roomId,
      peer: this.config.peerId,
      sampleRate: this.config.sampleRate,
    };
    if (this.config.useProtocolV2) {
      joinMsg.proto = 2;
      joinMsg.codec = this.desiredCodec();
      joinMsg.frame_ms = this.config.opusFrameMilliseconds;
      joinMsg.spatial = this.config.enableSpatialAudio;
    }

    this.currentRoom = roomId;
    this.setState(VoiceClientState.InRoom);

    // The native session is the v2 data plane: capture, codec, playout, UDP.
    if (this.config.useProtocolV2 && this.native !== null) {
      try {
        await this.native.configureSession(this.nativeSessionParams(roomId));
        this.nativeStarted = true;
        this.nativeCodec = this.desiredCodec();
      } catch (e) {
        this.markDegraded('native session failed: ' + this.messageOf(e));
      }
    }

    // The connection may have dropped, or the app left, while native was starting.
    if (this.ws !== ws || this.currentRoom !== roomId) return;

    this.sendText(JSON.stringify(joinMsg));
    this.bindUdp();

    // Start speaking detection timer (legacy v1 rings; v2 levels arrive from
    // the native mixer as peerLevel events).
    this.speakingTimer = setInterval(() => {
      this.checkSpeaking();
    }, SPEAKING_CHECK_INTERVAL_MS);

    this.startWsPingTimer();

    this.listener?.onRoomJoined?.(roomId);
  }

  /** Leave the current room */
  async leaveRoom(): Promise<void> {
    await this.exitRoom(true);
  }

  private async exitRoom(tellRelay: boolean): Promise<void> {
    if (this.currentRoom === null) return;

    this.stopMic();
    if (this.speakingTimer !== null) {
      clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }
    this.stopWsPingTimer();

    const room = this.currentRoom;

    // Tell the relay goodbye in v2 framing before tearing the session down.
    if (this.v2Active && this.roomSendAllowed()) {
      try {
        this.wsSend(Protocol.encodeBye(room, this.config.peerId).buffer as ArrayBuffer);
      } catch {
        // best effort
      }
    }

    // Without this the relay keeps the seat and goes on sending the room's audio.
    if (tellRelay) this.sendText('{"type":"leave"}');

    if (this.nativeStarted && this.native !== null) {
      try {
        await this.native.stopSession();
      } catch {
        // ignore
      }
      this.nativeStarted = false;
    }
    // A dropped connection already cleaned up and may even have re-joined.
    if (this.currentRoom !== room) return;

    const peerIds = Array.from(this.peers.keys());
    this.peers.clear();
    for (const peerId of peerIds) {
      this.listener?.onPeerLeft?.(peerId);
    }

    this.v2Active = false;
    this.transportName = 'websocket';
    this.udpBoundTarget = null;
    this.udpRequiredAnnounced = false;
    this.currentRoom = null;
    this.setState(VoiceClientState.Connected);
    this.listener?.onRoomLeft?.(room);
  }

  // ── Microphone Control ───────────────────────────────────────────

  /** Enable microphone (must be in a room) */
  async enableMic(): Promise<void> {
    if (this.micEnabled) return;
    if (this._state !== VoiceClientState.InRoom) {
      this.raiseError(new Error('Must be in a room to enable mic'));
      return;
    }

    this.micEnabled = true;

    if (this.nativeStarted && this.native !== null) {
      try {
        await this.native.startCapture();
      } catch (e) {
        this.micEnabled = false;
        this.raiseError(
          e instanceof Error ? e : new Error('Failed to start capture: ' + this.messageOf(e)),
        );
        return;
      }
    }
    this.listener?.onMicEnabled?.();
  }

  /** Disable microphone */
  disableMic(): void {
    if (!this.micEnabled) return;
    this.stopMic();
    this.listener?.onMicDisabled?.();
  }

  /** Toggle microphone, returns new state */
  async toggleMic(): Promise<boolean> {
    if (this.micEnabled) {
      this.disableMic();
      return false;
    }
    await this.enableMic();
    return true;
  }

  // ── Speaker Control ──────────────────────────────────────────────

  /** Enable speaker output */
  enableSpeaker(): void {
    if (this.speakerEnabled) return;
    this.speakerEnabled = true;
    this.native?.setSpeakerphoneOn(true).catch(() => {
      // routing is a preference, not a session requirement
    });
    this.listener?.onSpeakerEnabled?.();
  }

  /** Disable speaker output (earpiece on Android, receiver routing on iOS) */
  disableSpeaker(): void {
    if (!this.speakerEnabled) return;
    this.speakerEnabled = false;
    this.native?.setSpeakerphoneOn(false).catch(() => {
      // ignore
    });
    this.listener?.onSpeakerDisabled?.();
  }

  /** Toggle speaker, returns new state */
  toggleSpeaker(): boolean {
    if (this.speakerEnabled) {
      this.disableSpeaker();
      return false;
    }
    this.enableSpeaker();
    return true;
  }

  // ── Spatial Audio ────────────────────────────────────────────────

  /**
   * Publish this peer's position in the room's 3D field. Remote SDKs mix our
   * voice against it (distance falloff plus equal-power pan); the returned
   * gain applies on top. Sends a v2 TYPE_SPATIAL frame over UDP or the control
   * socket, whichever carries the data plane.
   */
  setPeerPosition(x: number, y: number, z: number, gain = 1): void {
    if (this.nativeStarted && this.native !== null) {
      this.native
        .setLocalPosition(x, y, z, gain)
        .catch((e) => this.raiseError(e instanceof Error ? e : new Error(String(e))));
      return;
    }
    if (this.v2Active && this.roomSendAllowed()) {
      const json = JSON.stringify({ x, y, z, gain });
      this.wsSend(
        Protocol.encodeSpatial(this.currentRoom ?? '', this.config.peerId, json)
          .buffer as ArrayBuffer,
      );
    }
  }

  // ── Speaking Detection ───────────────────────────────────────────

  /** Check if a specific peer is speaking */
  isPeerSpeaking(peerId: string): boolean {
    return this.peers.get(peerId)?.isSpeaking ?? false;
  }

  /** Get peer speaking state with RMS level */
  getPeerSpeakingInfo(peerId: string): { speaking: boolean; rms: number } {
    const peer = this.peers.get(peerId);
    if (!peer) return { speaking: false, rms: 0 };
    return { speaking: peer.isSpeaking, rms: peer.rmsLevel };
  }

  // ── Cleanup ──────────────────────────────────────────────────────

  /** Dispose and release all resources */
  dispose(): void {
    this.mayReconnect = false;
    this.cleanup();
    this.subscription?.remove();
    this.subscription = null;
  }

  // ── Private: WebSocket Event Handlers ────────────────────────────

  private handleWebSocketConnected(): void {
    this.setState(VoiceClientState.Connected);
    this.reconnectAttempts = 0;
    this.listener?.onConnected?.();

    if (this.config.useProtocolV2) {
      this.announceV2();
    }

    // Re-join room if we were in one before disconnect
    if (this.prevRoom !== null) {
      const restoreMic = this.prevMicEnabled;
      const room = this.prevRoom;
      this.prevRoom = null;
      this.prevMicEnabled = false;

      this.joinRoom(room).then(() => {
        if (restoreMic) {
          this.enableMic();
        }
      }).catch((e) => {
        this.raiseError(e instanceof Error ? e : new Error(String(e)));
      });
    }
  }

  /** Declares v2 intent so the relay pins the room codec and issues a UDP token. */
  private announceV2(): void {
    this.sendText(JSON.stringify({
      type: 'hello',
      proto: 2,
      codec: this.desiredCodec(),
      frame_ms: this.config.opusFrameMilliseconds,
      spatial: this.config.enableSpatialAudio,
      bitrate_bps: this.config.opusBitrate,
      client_ts_ns: Date.now() * 1e6,
    }));
  }

  private handleTextMessage(text: string): void {
    try {
      const json = JSON.parse(text);
      if (!json || typeof json !== 'object') return;
      const type = json['type'];

      if (type === 'udp_token') {
        // The relay upgraded us to v2 and handed the native module an
        // authenticated UDP target; the message also carries the pinned codec.
        this.v2Active = true;
        const roomCodec = json['room_codec'] ?? this.negotiatedCodec;
        if (typeof roomCodec === 'string') {
          // Route through applyRoomCodec: the room's pinned codec is
          // authoritative and this platform's ability to carry it is checked
          // there (degraded event rather than a silent mismatch).
          this.applyRoomCodec(roomCodec);
        }

        this.udpToken = {
          host: String(json['host'] ?? ''),
          port: Number(json['port'] ?? 0),
          token: String(json['token'] ?? ''),
        };
        this.bindUdp();
        return;
      }

      if (type === 'hello_ack' || type === 'join_ack') {
        this.v2Active = true;
        const codec = json['codec'];
        if (typeof codec === 'string') this.applyRoomCodec(codec);
        const peers = json['peers'];
        // join_ack echoes the room it answers; an ack about a room this client
        // already left must not repopulate the roster. hello_ack has no room field.
        const echoedRoom = json['room'];
        if (Array.isArray(peers) && this.currentRoom !== null &&
            (typeof echoedRoom !== 'string' || echoedRoom === this.currentRoom)) {
          for (const p of peers) {
            if (typeof p === 'string' && p !== this.config.peerId && !this.peers.has(p)) {
              this.peers.set(p, createPeerState(p));
              this.listener?.onPeerJoined?.(p);
            }
          }
        }
        return;
      }

      if (type === 'pong') {
        if (this.wsPingSentNs !== 0) {
          const rttUs = Math.max(0, Math.round((Date.now() * 1e6 - this.wsPingSentNs) / 1000));
          this.wsPingSentNs = 0;
          this.applyLatency(rttUs);
        }
        return;
      }

      if (type === 'error' && json['request'] === 'join') {
        this.handleJoinRefused(String(json['room'] ?? ''), String(json['error'] ?? 'refused'));
        return;
      }

      if (type === 'error') {
        // A relay that rejects v2 keeps talking legacy on the same socket.
        this.markDegraded(String(json['error'] ?? 'server rejected v2'));
        return;
      }
    } catch (e) {
      this.raiseError(e instanceof Error ? e : new Error(String(e)));
    }
  }

  /**
   * Hand the stored token to native once there is a room to authenticate for.
   * The relay sends the token right after connect, while the client is still in
   * the lobby, so joinRoom() calls this as well as the token message itself.
   */
  private bindUdp(): void {
    // 'websocket' never adopts an issued token: no native bind happens and the
    // audio keeps riding the control socket in byte-identical v2 framing.
    if (this.udpToken === null || this.effectiveMode() === 'websocket') return;
    if (this.currentRoom === null) return;

    if (!(this.nativeStarted && this.native !== null)) {
      if (this.effectiveMode() === 'udp') {
        this.announceUdpRequiredFailure(
          'transportMode "udp" requires the native audio session, which is not running',
        );
      }
      return;
    }

    const endpoint = resolveUdpEndpoint(this.udpToken.host, this.udpToken.port, this.config);
    if (endpoint.invalidHostOverride || endpoint.invalidPortOverride) {
      // An invalid pin must never be silently dropped: say what was
      // ignored and which advertised endpoint is used instead.
      const ignored = endpoint.invalidHostOverride && endpoint.invalidPortOverride
        ? 'udpHostOverride and udpPortOverride'
        : endpoint.invalidHostOverride ? 'udpHostOverride' : 'udpPortOverride';
      this.markDegraded(
        'invalid ' + ignored + '; binding the advertised endpoint ' +
        endpoint.host + ':' + endpoint.port,
      );
    }
    const target = `${endpoint.host}:${endpoint.port}`;

    // The relay renews the token on its own (half of its TTL) so a long
    // call never expires. Native closes the socket before re-binding, so
    // handing it a renewal it does not need would interrupt live audio;
    // a changed endpoint still re-binds, and so does a channel that never
    // came up as udp. The comparison runs on the *effective* (post-override)
    // endpoint so a pin change and an advertised-address change both re-bind.
    if (this.transportName === 'udp' && this.udpBoundTarget === target) return;

    this.udpBoundTarget = target;
    this.native
      .setUdpTarget(endpoint.host, endpoint.port, this.udpToken.token)
      .catch((e) => {
        const reason = 'udp bind failed: ' + this.messageOf(e);
        if (this.effectiveMode() === 'udp') this.announceUdpRequiredFailure(reason);
        else this.markDegraded(reason);
      });
  }

  /**
   * The relay refused a join (room full, room limit of the plan). The client is
   * already "in" that room locally, so undo it rather than leave a silent room.
   */
  private handleJoinRefused(room: string, reason: string): void {
    const error = new Error(`Could not join room '${room}': ${reason}`);
    if (room !== this.currentRoom) {
      this.raiseError(error);
      return;
    }
    this.exitRoom(true).then(() => this.raiseError(error), () => this.raiseError(error));
  }

  // ── Private: Binary Packet Parsing ───────────────────────────────
  // v2: [CF][02][type][roomLen][room][peerLen][peer][payload] — same bytes as
  // over UDP, handed to the native session which owns the codec state.
  // Legacy v1 (fallback): [1B RoomLen][RoomID][1B PeerLen][PeerID][PCM]

  private handleBinaryMessage(data: Uint8Array): void {
    const pkt = Protocol.tryDecode(data);
    if (pkt) {
      this.v2Active = true;
      this.handleV2Packet(data, pkt);
      return;
    }
    this.handleLegacyBinary(data);
  }

  private handleV2Packet(raw: Uint8Array, pkt: Protocol.CallumPacket): void {
    if (pkt.peer === this.config.peerId) return; // ignore own echo

    switch (pkt.type) {
      case Protocol.TYPE_AUDIO: {
        const audio = Protocol.readAudioSeq(pkt.payload);
        if (!audio || this.native === null) return;
        this.native.deliverWsFrame(Protocol.encodeBase64(raw));
        return;
      }
      case Protocol.TYPE_SPATIAL: {
        this.handleSpatialJson(pkt.peer, utf8Decode(pkt.payload));
        return;
      }
      case Protocol.TYPE_PONG: {
        const clientTs = Protocol.readTsNs(pkt.payload, 0);
        if (this.wsPingSentNs !== 0 && clientTs !== null && clientTs > 0) {
          const rttUs = Math.max(0, Math.round((Date.now() * 1e6 - clientTs) / 1000));
          this.wsPingSentNs = 0;
          this.applyLatency(rttUs);
        }
        return;
      }
      case Protocol.TYPE_ACK: {
        try {
          const ack = JSON.parse(utf8Decode(pkt.payload));
          if (ack && typeof ack.codec === 'string') this.applyRoomCodec(ack.codec);
        } catch {
          // An ack without a readable body still means the plane is up.
        }
        return;
      }
      case Protocol.TYPE_ERROR: {
        this.markDegraded(utf8Decode(pkt.payload) || 'relay error');
        return;
      }
      default:
        return;
    }
  }

  /** Legacy v1 framing: [roomLen][room][peerLen][peer][PCM int16-LE]. */
  private handleLegacyBinary(data: Uint8Array): void {
    if (data.length < 4) return;

    const roomLen = data[0];
    if (data.length < 2 + roomLen) return;

    const peerLen = data[1 + roomLen];
    if (data.length < 2 + roomLen + peerLen) return;

    const peerId = utf8Decode(data.slice(2 + roomLen, 2 + roomLen + peerLen));
    if (peerId === this.config.peerId) return; // ignore own echo

    const audioOffset = 2 + roomLen + peerLen;
    const audioLen = data.length - audioOffset;
    if (audioLen === 0) return;

    const samples = Protocol.pcmFromLe16(data.subarray(audioOffset));
    this.handlePeerAudio(peerId, samples);
  }

  private handlePeerAudio(peerId: string, samples: Int16Array): void {
    let peer = this.peers.get(peerId);
    if (!peer) {
      peer = createPeerState(peerId);
      this.peers.set(peerId, peer);
      this.listener?.onPeerJoined?.(peerId);
    }

    // Legacy v1 only: the JS ring feeds speaking detection. v2 audio is
    // delivered whole (with its framing) to the native engine in
    // handleV2Packet, which owns jitter, decoding and spatial mixing.
    peerEnqueue(peer, samples);
  }

  private handleSpatialJson(peerId: string, json: string): void {
    if (!json || json.length > 4096) return;
    try {
      const pos = JSON.parse(json);
      if (!pos) return;
      const x = Number(pos.x) || 0;
      const y = Number(pos.y) || 0;
      const z = Number(pos.z) || 0;
      this.listener?.onPeerMoved?.(peerId, x, y, z);
    } catch {
      // A malformed position is dropped rather than breaking playback.
    }
  }

  private checkSpeaking(): void {
    for (const [peerId, peer] of this.peers) {
      const rms = peerComputeRms(peer);
      const wasSpeaking = peer.isSpeaking;
      const isSpeaking = rms > SPEAKING_RMS_THRESHOLD;

      if (isSpeaking !== wasSpeaking) {
        peer.isSpeaking = isSpeaking;
        if (isSpeaking) {
          this.listener?.onPeerSpeaking?.(peerId);
        } else {
          this.listener?.onPeerStopped?.(peerId);
        }
      }

      peer.rmsLevel = rms;
    }
  }

  // ── Private: Native Session Events ───────────────────────────────

  private ensureNativeListener(): void {
    if (this.native === null) this.native = nativeModule();
    if (this.native === null || this.emitter !== null) return;

    // RN's NativeModule surface for the emitter is just the listener bookkeeping;
    // the native bridge object satisfies it structurally once widened.
    this.emitter = new NativeEventEmitter(
      this.native as unknown as {
        addListener(eventType: string): void;
        removeListeners(count: number): void;
      },
    );
    this.subscription = this.emitter.addListener('onVoiceEvent', (ev: NativeVoiceEvent) => {
      this.handleNativeEvent(ev);
    });
  }

  private handleNativeEvent(ev: NativeVoiceEvent): void {
    if (!ev || typeof ev.type !== 'string') return;
    switch (ev.type) {
      case 'degraded':
        this.markDegraded(ev.reason ?? 'native v2 channel degraded');
        break;
      case 'codec':
        if (ev.codec) this.applyRoomCodec(ev.codec);
        break;
      case 'transport':
        if (ev.transport) {
          const lostUdp = this.transportName === 'udp' && ev.transport !== 'udp';
          this.transportName = ev.transport;
          if (lostUdp && this.nativeStarted && this.currentRoom !== null) {
            // The path was working and died (network change): ask for one fresh
            // attempt. If that fails, the relay's next renewed token tries again.
            this.udpBoundTarget = null;
            this.sendText('{"type":"udp_token_refresh"}');
          }
          if (ev.transport === 'udp' && this._degradedReason !== null) {
            // A data plane that came up after a failure is no longer degraded.
            this._degradedReason = null;
            this.udpRequiredAnnounced = false;
          }
          if (
            ev.transport === 'websocket' &&
            this.effectiveMode() === 'udp' &&
            this.udpBoundTarget !== null
          ) {
            // Native gave up on the required UDP channel (bind timeout or
            // handshake failure): that is a loud failure, not a silent degrade.
            this.announceUdpRequiredFailure(
              'transportMode "udp": the UDP channel dropped back to websocket ' +
              '(bind timeout or handshake failure)',
            );
          }
        }
        break;
      case 'latency':
        if (typeof ev.micros === 'number') this.applyLatency(ev.micros);
        break;
      case 'peerMoved':
        if (ev.peerId) {
          this.listener?.onPeerMoved?.(ev.peerId, ev.x ?? 0, ev.y ?? 0, ev.z ?? 0);
        }
        break;
      case 'peerJoined':
        if (ev.peerId && !this.peers.has(ev.peerId)) {
          this.peers.set(ev.peerId, createPeerState(ev.peerId));
          this.listener?.onPeerJoined?.(ev.peerId);
        }
        break;
      case 'peerLeft':
        if (ev.peerId && this.peers.delete(ev.peerId)) {
          this.listener?.onPeerLeft?.(ev.peerId);
        }
        break;
      case 'peerLevel': {
        if (!ev.peerId) break;
        let peer = this.peers.get(ev.peerId);
        if (!peer) {
          peer = createPeerState(ev.peerId);
          this.peers.set(ev.peerId, peer);
          this.listener?.onPeerJoined?.(ev.peerId);
        }
        const rms = ev.rms ?? 0;
        const wasSpeaking = peer.isSpeaking;
        peer.isSpeaking = rms > SPEAKING_RMS_THRESHOLD;
        peer.rmsLevel = rms;
        if (peer.isSpeaking !== wasSpeaking) {
          if (peer.isSpeaking) this.listener?.onPeerSpeaking?.(ev.peerId);
          else this.listener?.onPeerStopped?.(ev.peerId);
        }
        break;
      }
      case 'outFrame': {
        // WS fallback carriage: the v2 data plane failed or was never offered,
        // so the same framed bytes ride the control socket's binary messages.
        // transportMode 'udp' forbids that carriage — when the UDP channel is
        // not up, the frame is dropped and the failure is announced loudly
        // once, instead of audio silently slipping onto TCP.
        if (this.effectiveMode() === 'udp' && this.transportName !== 'udp') {
          this.announceUdpRequiredFailure(
            'transportMode "udp": no UDP channel is up, audio frames are not ' +
            'carried over the control WebSocket',
          );
          break;
        }
        if (ev.frame && this.ws?.readyState === WebSocket.OPEN) {
          // .slice() detaches from the pooled buffer so send() carries no slack.
          this.ws.send(Protocol.decodeBase64(ev.frame).slice().buffer as ArrayBuffer);
        }
        break;
      }
      case 'stats': {
        if (typeof ev.packetsLost === 'number') this._packetsLost = ev.packetsLost;
        if (typeof ev.framesConcealed === 'number') this._framesConcealed = ev.framesConcealed;
        if (typeof ev.inbandFec === 'boolean') this._usingInbandFec = ev.inbandFec;
        if (typeof ev.micLevel === 'number') this._microphoneLevel = ev.micLevel;
        if (typeof ev.transport === 'string') this.transportName = ev.transport;
        break;
      }
      default:
        break;
    }
  }

  private nativeSessionParams(roomId: string): Record<string, unknown> {
    const c = this.config;
    return {
      peerId: c.peerId,
      room: roomId,
      sampleRate: c.sampleRate,
      codec: this.desiredCodec(),
      frameMs: c.opusFrameMilliseconds,
      bitrate: c.opusBitrate,
      complexity: c.opusComplexity,
      fec: c.enableOpusFec,
      dtx: c.enableOpusDtx,
      lossPercent: c.expectedPacketLossPercent,
      noiseGate: {
        enabled: c.enableNoiseGate,
        threshold: c.noiseGateThreshold,
        hangoverMs: c.noiseGateHangoverMs,
      },
      spatial: {
        enabled: c.enableSpatialAudio,
        minDistance: c.spatialMinDistance,
        maxDistance: c.spatialMaxDistance,
      },
      effects: {
        echoCancellation: c.echoCancellation,
        noiseSuppression: c.noiseSuppression,
        autoGainControl: c.autoGainControl,
      },
      udpTimeoutSeconds: c.udpHandshakeTimeoutSeconds,
    };
  }

  // ── Private: Close / Disconnect / Reconnect ──────────────────────

  private handleClose(code: number, reason: string): void {
    // Close codes 1008 / 4001 indicate auth failure
    if (code === 1008 || code === 4001) {
      this.refuseKey(reason || 'Authentication failed');
    }
  }

  private refuseKey(reason: string): void {
    this.mayReconnect = false;
    this.listener?.onAuthFailed?.(reason);
  }

  private handleDisconnect(): void {
    const wasLive = this.isConnected;
    const wasRetrying = this._state === VoiceClientState.Reconnecting;

    // A failed attempt has no room of its own: keep the one to go back to.
    if (this.currentRoom !== null) {
      this.prevRoom = this.currentRoom;
      this.prevMicEnabled = this.micEnabled;
    }

    this.cleanup();

    if (wasLive) {
      this.setState(VoiceClientState.Disconnected);
      this.listener?.onDisconnected?.();
    }

    if (
      (wasLive || wasRetrying) &&
      this.mayReconnect &&
      this.config.autoReconnect &&
      this.reconnectAttempts < this.config.maxReconnectAttempts
    ) {
      this.reconnectAttempts++;
      this.setState(VoiceClientState.Reconnecting);
      this.listener?.onReconnecting?.(this.reconnectAttempts);

      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        // A failure is already reported, and retried, by the socket handlers.
        this.openSocket().catch(() => undefined);
      }, this.config.reconnectDelayMs);
      return;
    }

    this.prevRoom = null;
    this.prevMicEnabled = false;
    this.setState(VoiceClientState.Disconnected);
  }

  // ── Private: Send Helpers ────────────────────────────────────────

  private sendText(text: string): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(text);
    }
  }

  private wsSend(buffer: ArrayBuffer): void {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(buffer);
    }
  }

  /** Send captured audio to server — legacy v1 path only. */
  sendAudio(samples: Int16Array): void {
    if (!this.micEnabled || this.ws?.readyState !== WebSocket.OPEN) return;
    // transportMode 'udp' never carries audio on the control socket, not even
    // on the v1 fallback (v1 has no UDP plane at all — connect() says so).
    if (this.effectiveMode() === 'udp') {
      this.announceUdpRequiredFailure(
        'transportMode "udp": refusing to send audio over the control WebSocket',
      );
      return;
    }

    const bytes = new Uint8Array(samples.buffer, samples.byteOffset, samples.byteLength);
    this.ws.send(bytes.slice());
  }

  // ── Private: Cleanup ─────────────────────────────────────────────

  private cleanup(): void {
    this.stopMic();
    this.stopWsPingTimer();

    if (this.speakingTimer !== null) {
      clearInterval(this.speakingTimer);
      this.speakingTimer = null;
    }

    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }

    if (this.nativeStarted && this.native !== null) {
      this.native.stopSession().catch(() => {
        // the session dies with the app instance anyway
      });
      this.nativeStarted = false;
    }
    this.udpBoundTarget = null;
    this.udpRequiredAnnounced = false;

    // Notify peers leaving
    const peerIds = Array.from(this.peers.keys());
    this.peers.clear();
    for (const peerId of peerIds) {
      this.listener?.onPeerLeft?.(peerId);
    }

    if (this.ws !== null) {
      const ws = this.ws;
      this.ws = null; // first, so that its close event is recognised as stale
      try {
        ws.close(1000, 'bye');
      } catch {
        // ignore
      }
    }

    this.v2Active = false;
    this.transportName = 'websocket';
    this.udpToken = null; // the next connection brings its own
    this.lastStatsSentMs = 0;
    this.currentRoom = null;
  }

  private stopMic(): void {
    if (!this.micEnabled) return;
    if (this.nativeStarted && this.native !== null) {
      this.native.stopCapture().catch(() => {
        // ignore
      });
    }
    this.micEnabled = false;
  }

  // ── Private: Helpers ─────────────────────────────────────────────

  private resolveScheme(): string {
    if (this.config.useTls === true) return 'wss';
    if (this.config.useTls === false) return 'ws';
    // Hosted relays (callem.cloudfort.ir) are TLS-only; plain ws stays opt-in
    // for LAN/dev servers via useTls: false.
    return 'wss';
  }

  private desiredCodec(): string {
    return this.config.useOpus ? Protocol.CODEC_OPUS : Protocol.CODEC_PCM16;
  }

  /** Announced on the handshake URL so the relay can pin the room codec. */
  private v2QueryParams(): string {
    return '&proto=2&codec=' + this.desiredCodec() +
      '&frame_ms=' + this.config.opusFrameMilliseconds +
      '&spatial=' + (this.config.enableSpatialAudio ? 1 : 0);
  }

  private roomSendAllowed(): boolean {
    return this.currentRoom !== null && this.ws?.readyState === WebSocket.OPEN;
  }

  /**
   * The room's first joiner pins the codec and the ack is authoritative. If
   * this client cannot honour it (e.g. useOpus off against an opus room, or
   * iOS without libopus), say so via degraded instead of silently
   * transmitting something else.
   */
  private applyRoomCodec(codec: string): void {
    // Every joined room starts a native session with the preferred codec, so it
    // has to be told again even when the room codec is the one we already know.
    const nativeStale = this.nativeStarted && this.nativeCodec !== codec;
    if (codec === this.negotiatedCodec && !nativeStale) return;
    const changed = codec !== this.negotiatedCodec;
    this.negotiatedCodec = codec;
    if (changed) this.listener?.onCodecChanged?.(codec);
    if (nativeStale && this.native !== null) {
      this.nativeCodec = codec;
      this.native.setRoomCodec(codec).catch((e) =>
        this.markDegraded('codec apply failed: ' + this.messageOf(e)));
    }
    if (codec === Protocol.CODEC_OPUS && !this.config.useOpus) {
      this.markDegraded('room pinned opus but useOpus is disabled');
    }
    if (codec === Protocol.CODEC_OPUS && !this.nativeHasOpus()) {
      this.markDegraded(
        'room pinned opus but this platform build carries no Opus codec; see README',
      );
    }
  }

  /**
   * Whether the native engine actually has an Opus codec: Concentus on Android,
   * an app-installed CallumOpusSeam codec on iOS (false without one). Reported
   * by the modules through getConstants().OPUS_AVAILABLE.
   */
  private nativeHasOpus(): boolean {
    if (this.nativeOpusAvailable === null) {
      const constants = this.native?.getConstants?.() as
        | { OPUS_AVAILABLE?: boolean }
        | undefined;
      this.nativeOpusAvailable = constants?.OPUS_AVAILABLE === true;
    }
    return this.nativeOpusAvailable;
  }

  private applyLatency(latencyMicros: number): void {
    this._latencyMicros = latencyMicros;
    this.reportLatencyToRelay(latencyMicros);
    this.listener?.onLatencyMeasured?.(latencyMicros);
  }

  /**
   * Feed the measured round trip back to the relay on the control WebSocket:
   * main.go:708 is the only place a WS peer's rttMicros is recorded, and it
   * listens for {"type":"stats","rtt_us":<micros>}. Throttled so a fast UDP
   * ping cadence cannot flood the socket (the web/.NET/Java SDKs do the same).
   */
  private reportLatencyToRelay(latencyMicros: number): void {
    if (latencyMicros <= 0) return;
    const now = Date.now();
    if (now - this.lastStatsSentMs < STATS_REPORT_INTERVAL_MS) return;
    if (this.ws?.readyState !== WebSocket.OPEN) return;
    this.lastStatsSentMs = now;
    this.sendText(JSON.stringify({ type: 'stats', rtt_us: Math.round(latencyMicros) }));
  }

  private markDegraded(reason: string): void {
    this._degradedReason = reason;
    this.listener?.onTransportDegraded?.(reason);
  }

  /**
   * Resolve the transportMode config key: canonical spelling, tolerant parse,
   * and the legacy `enableUdp: false` honoured while the mode is untouched.
   */
  private effectiveMode(): TransportMode {
    const mode = normalizeTransportMode(this.config.transportMode);
    if (mode === 'auto' && this.config.enableUdp === false) return 'websocket';
    return mode;
  }

  /**
   * transportMode 'udp' means UDP is *required*: the failure surfaces as an
   * `error` event as well as `transport-degraded`, once per session, instead of
   * audio quietly continuing over the WebSocket.
   */
  private announceUdpRequiredFailure(reason: string): void {
    this.markDegraded(reason);
    if (this.udpRequiredAnnounced) return;
    this.udpRequiredAnnounced = true;
    this.raiseError(new Error(reason));
  }

  private messageOf(e: unknown): string {
    return e instanceof Error ? e.message : String(e);
  }

  private startWsPingTimer(): void {
    if (this.wsPingTimer !== null) return;
    this.wsPingTimer = setInterval(() => {
      // While UDP carries the data plane the native channel pings itself; the
      // socket ping only runs on the fallback carrier.
      if (!this.v2Active || this.transportName === 'udp') return;
      if (this.ws?.readyState !== WebSocket.OPEN) return;
      this.wsPingSentNs = Date.now() * 1e6;
      this.sendText(JSON.stringify({ type: 'ping', ts_ns: this.wsPingSentNs }));
    }, WS_PING_INTERVAL_MS);
  }

  private stopWsPingTimer(): void {
    if (this.wsPingTimer !== null) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    this.wsPingSentNs = 0;
  }

  private setState(newState: VoiceClientState): void {
    if (this._state === newState) return;
    this._state = newState;
    this.listener?.onStateChanged?.(newState);
  }

  private raiseError(error: Error): void {
    this.listener?.onError?.(error);
  }
}

// ── Small buffer utilities (kept out of the class to stay allocation-clear) ──

const decoder = new TextDecoder('utf-8');
function utf8Decode(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}
