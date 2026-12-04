// Copyright Cloudfort. All Rights Reserved.

import { createVoiceConfig, TransportMode, VoiceConfig } from './VoiceConfig';
import { VoiceClient } from './VoiceClient';
import { VoiceClientState } from './VoiceClientState';
import { VoiceEventListener } from './VoiceEventListener';

/** Hosted Callum relay. The published snippet works against this with no config. */
export const DEFAULT_RELAY = 'callem.cloudfort.ir';

/** Random per-session peer id, the way the .NET/Java SDKs generate defaults. */
export function generatePeerId(): string {
  return (
    'rn-' +
    Math.random().toString(36).slice(2, 8) +
    Date.now().toString(36).slice(-4)
  );
}

/**
 * Events accepted by {@link CallumClient.on}. Each mirrors one
 * {@link VoiceEventListener} callback, minus the `on` prefix, kebab-cased
 * (same vocabulary as the web SDK's `client.on('peer-speaking', ...)`).
 */
export type CallumClientEvent =
  | 'connected'
  | 'disconnected'
  | 'reconnecting'
  | 'auth-failed'
  | 'room-joined'
  | 'room-left'
  | 'peer-joined'
  | 'peer-left'
  | 'peer-speaking'
  | 'peer-stopped'
  | 'peer-moved'
  | 'mic-enabled'
  | 'mic-disabled'
  | 'speaker-enabled'
  | 'speaker-disabled'
  | 'state-changed'
  | 'transport-degraded'
  | 'codec-changed'
  | 'latency'
  | 'error';

type Handler = (...args: any[]) => void;

/**
 * The published React Native entry point:
 *
 * ```tsx
 * import { CallumClient } from '@cloudfort/react-native';
 *
 * const client = new CallumClient('vc_live_YOUR_API_KEY');
 * await client.joinRoom('game-lobby');
 * ```
 *
 * A thin, zero-config facade over {@link VoiceClient}: the constructor takes
 * the API key alone, defaults to the hosted relay `callem.cloudfort.ir`,
 * generates a peer id, and speaks protocol v2. `joinRoom` connects first if
 * needed. Every richer knob (custom peer id, codec policy, noise gate,
 * spatial field, reconnect policy) is a {@link VoiceConfig} override in the
 * second argument; {@link CallumClient.on} gives listener-style events.
 *
 * The UDP-versus-WebSocket switch is one config variable —
 * `transportMode: 'auto' | 'websocket' | 'udp'` — or, for "a different object
 * construction" without touching options, the factories
 * {@link CallumClient.overUdp} and {@link CallumClient.overWebSocket}
 * (plus {@link CallumClient.withTransport} for the variable's factory form).
 */
export class CallumClient {
  readonly config: VoiceConfig;
  private readonly voice: VoiceClient;
  private readonly handlers = new Map<CallumClientEvent, Set<Handler>>();

  constructor(apiKey: string, options: Partial<VoiceConfig> = {}) {
    this.config = createVoiceConfig({
      server: DEFAULT_RELAY,
      apiKey,
      peerId: generatePeerId(),
      useProtocolV2: true,
      ...options,
    });
    this.voice = new VoiceClient(this.config);
    this.voice.setListener(this.buildListener());
  }

  // ── Data-plane construction (the UDP/TCP switch) ─────────────────

  /**
   * The same client over the WebSocket/TCP data plane, explicitly: the relay's
   * `udp_token` pushes are ignored and audio never leaves the control socket's
   * byte-identical v2 framing — the zero-code alternative to the config
   * variable `transportMode: 'websocket'` (or the UI checkbox behind it).
   */
  static overWebSocket(apiKey: string, options: Partial<VoiceConfig> = {}): CallumClient {
    return new CallumClient(apiKey, { ...options, transportMode: 'websocket' });
  }

  /**
   * The same client with UDP **required**: no audio is carried over the
   * WebSocket, and a UDP channel that cannot be established is reported loudly
   * (`error` + `transport-degraded`) instead of silently degrading. Pass
   * `udpHostOverride` / `udpPortOverride` here (or per-instance in the options)
   * to pin the raw endpoint when the advertised host answers only over the
   * reverse-proxied control plane — an HTTP reverse proxy cannot carry UDP.
   */
  static overUdp(apiKey: string, options: Partial<VoiceConfig> = {}): CallumClient {
    return new CallumClient(apiKey, { ...options, transportMode: 'udp' });
  }

  /** Factory form of the single `transportMode` config variable. */
  static withTransport(
    apiKey: string,
    mode: TransportMode,
    options: Partial<VoiceConfig> = {},
  ): CallumClient {
    return new CallumClient(apiKey, { ...options, transportMode: mode });
  }

  // ── Lifecycle ────────────────────────────────────────────────────

  /** Connect to the relay (joinRoom does this automatically). */
  async connect(): Promise<void> {
    await this.voice.connect();
  }

  /**
   * Join a voice room. Connects to the relay first when necessary, so
   * `await client.joinRoom('game-lobby')` is a complete start sequence.
   */
  async joinRoom(roomId: string): Promise<void> {
    if (!this.voice.isConnected) {
      await this.voice.connect();
    }
    await this.voice.joinRoom(roomId);
  }

  async leaveRoom(): Promise<void> {
    await this.voice.leaveRoom();
  }

  disconnect(): void {
    this.voice.disconnect();
  }

  /** Release all resources; the client must not be reused afterwards. */
  dispose(): void {
    this.handlers.clear();
    this.voice.dispose();
  }

  // ── Audio controls ───────────────────────────────────────────────

  enableMic(): Promise<void> {
    return this.voice.enableMic();
  }

  disableMic(): void {
    this.voice.disableMic();
  }

  toggleMic(): Promise<boolean> {
    return this.voice.toggleMic();
  }

  enableSpeaker(): void {
    this.voice.enableSpeaker();
  }

  disableSpeaker(): void {
    this.voice.disableSpeaker();
  }

  toggleSpeaker(): boolean {
    return this.voice.toggleSpeaker();
  }

  /** Publish this peer's position in the room's 3D audio field. */
  setPeerPosition(x: number, y: number, z: number, gain = 1): void {
    this.voice.setPeerPosition(x, y, z, gain);
  }

  // ── State ────────────────────────────────────────────────────────

  get state(): VoiceClientState {
    return this.voice.state;
  }

  get isConnected(): boolean {
    return this.voice.isConnected;
  }

  get isInRoom(): boolean {
    return this.voice.isInRoom;
  }

  get isMicEnabled(): boolean {
    return this.voice.isMicEnabled;
  }

  get isSpeakerEnabled(): boolean {
    return this.voice.isSpeakerEnabled;
  }

  get currentRoomId(): string | null {
    return this.voice.currentRoomId;
  }

  get peerIds(): string[] {
    return this.voice.peerIds;
  }

  isPeerSpeaking(peerId: string): boolean {
    return this.voice.isPeerSpeaking(peerId);
  }

  /** True while protocol v2 framing carries the session. */
  get isProtocolV2(): boolean {
    return this.voice.isProtocolV2;
  }

  /** Measured round-trip time in microseconds (0 before the first sample). */
  get latencyMicros(): number {
    return this.voice.latencyMicros;
  }

  get packetsLost(): number {
    return this.voice.packetsLost;
  }

  get framesConcealed(): number {
    return this.voice.framesConcealed;
  }

  get usingInbandFec(): boolean {
    return this.voice.usingInbandFec;
  }

  get microphoneLevel(): number {
    return this.voice.microphoneLevel;
  }

  /** "udp" or "websocket" — the carrier audio travels on. */
  get transport(): string {
    return this.voice.transport;
  }

  /** The effective carrier switch: 'auto' | 'websocket' | 'udp'. */
  get transportMode(): TransportMode {
    return this.voice.transportMode;
  }

  /** "host:port" of the last UDP bind (overrides applied), or null. */
  get udpEndpoint(): string | null {
    return this.voice.udpEndpoint;
  }

  /** "opus" (Android + Concentus) or "pcm16" inside v2 framing. */
  get codec(): string {
    return this.voice.codec;
  }

  /** Why v2/UDP/Opus did not come up, or null. */
  get degradedReason(): string | null {
    return this.voice.degradedReason;
  }

  // ── Events ───────────────────────────────────────────────────────

  /**
   * Subscribe to a client event (see {@link CallumClientEvent}). Returns an
   * unsubscribe function. The full callback surface is also available via
   * {@link setListener}.
   */
  on(event: CallumClientEvent, handler: Handler): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler);
    return () => {
      this.handlers.get(event)?.delete(handler);
    };
  }

  off(event: CallumClientEvent, handler: Handler): void {
    this.handlers.get(event)?.delete(handler);
  }

  /** Direct VoiceEventListener registration (merges with on() subscribers). */
  setListener(listener: VoiceEventListener | null): void {
    this.voice.setListener(listener ? this.mergeWithHandlers(listener) : this.buildListener());
  }

  /** Escape hatch to the underlying client for advanced configuration. */
  get voiceClient(): VoiceClient {
    return this.voice;
  }

  // ── Private ──────────────────────────────────────────────────────

  private emit(event: CallumClientEvent, ...args: any[]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    for (const handler of set) {
      try {
        handler(...args);
      } catch {
        // A subscriber throwing must not break the receive loop.
      }
    }
  }

  private buildListener(): VoiceEventListener {
    return {
      onConnected: () => this.emit('connected'),
      onDisconnected: () => this.emit('disconnected'),
      onReconnecting: (attempt) => this.emit('reconnecting', attempt),
      onAuthFailed: (reason) => this.emit('auth-failed', reason),
      onRoomJoined: (room) => this.emit('room-joined', room),
      onRoomLeft: (room) => this.emit('room-left', room),
      onPeerJoined: (peerId) => this.emit('peer-joined', peerId),
      onPeerLeft: (peerId) => this.emit('peer-left', peerId),
      onPeerSpeaking: (peerId) => this.emit('peer-speaking', peerId),
      onPeerStopped: (peerId) => this.emit('peer-stopped', peerId),
      onPeerMoved: (peerId, x, y, z) => this.emit('peer-moved', peerId, x, y, z),
      onMicEnabled: () => this.emit('mic-enabled'),
      onMicDisabled: () => this.emit('mic-disabled'),
      onSpeakerEnabled: () => this.emit('speaker-enabled'),
      onSpeakerDisabled: () => this.emit('speaker-disabled'),
      onStateChanged: (state) => this.emit('state-changed', state),
      onTransportDegraded: (reason) => this.emit('transport-degraded', reason),
      onCodecChanged: (codec) => this.emit('codec-changed', codec),
      onLatencyMeasured: (us) => this.emit('latency', us),
      onError: (error) => this.emit('error', error),
    };
  }

  private mergeWithHandlers(listener: VoiceEventListener): VoiceEventListener {
    const bridge = this.buildListener();
    const merged: VoiceEventListener = { ...listener };
    const chain = <K extends keyof VoiceEventListener>(key: K, other: VoiceEventListener[K]) => {
      const emitFn = bridge[key];
      if (typeof emitFn !== 'function') return;
      (merged as any)[key] = (...args: any[]) => {
        (listener[key] as any)?.(...args);
        (emitFn as any)(...args);
      };
    };
    chain('onConnected', listener.onConnected);
    chain('onDisconnected', listener.onDisconnected);
    chain('onReconnecting', listener.onReconnecting);
    chain('onAuthFailed', listener.onAuthFailed);
    chain('onRoomJoined', listener.onRoomJoined);
    chain('onRoomLeft', listener.onRoomLeft);
    chain('onPeerJoined', listener.onPeerJoined);
    chain('onPeerLeft', listener.onPeerLeft);
    chain('onPeerSpeaking', listener.onPeerSpeaking);
    chain('onPeerStopped', listener.onPeerStopped);
    chain('onPeerMoved', listener.onPeerMoved);
    chain('onMicEnabled', listener.onMicEnabled);
    chain('onMicDisabled', listener.onMicDisabled);
    chain('onSpeakerEnabled', listener.onSpeakerEnabled);
    chain('onSpeakerDisabled', listener.onSpeakerDisabled);
    chain('onStateChanged', listener.onStateChanged);
    chain('onTransportDegraded', listener.onTransportDegraded);
    chain('onCodecChanged', listener.onCodecChanged);
    chain('onLatencyMeasured', listener.onLatencyMeasured);
    chain('onError', listener.onError);
    return merged;
  }
}
