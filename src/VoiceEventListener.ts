// Copyright Cloudfort. All Rights Reserved.

import { VoiceClientState } from './VoiceClientState';

/**
 * Callback interface for receiving voice client events.
 *
 * Implement only the methods you need — all methods have no-op defaults.
 *
 * @example
 * ```ts
 * const listener: VoiceEventListener = {
 *   onConnected: () => console.log('Connected!'),
 *   onPeerSpeaking: (peerId) => console.log(`${peerId} speaking`),
 * };
 * ```
 */
export interface VoiceEventListener {
  /** Connection established */
  onConnected?(): void;

  /** Connection lost */
  onDisconnected?(): void;

  /** Reconnection attempt in progress */
  onReconnecting?(attempt: number): void;

  /** Authentication failed */
  onAuthFailed?(reason: string): void;

  /** Joined a room */
  onRoomJoined?(roomId: string): void;

  /** Left a room */
  onRoomLeft?(roomId: string): void;

  /** New peer joined the room */
  onPeerJoined?(peerId: string): void;

  /** Peer left the room */
  onPeerLeft?(peerId: string): void;

  /** Peer started speaking */
  onPeerSpeaking?(peerId: string): void;

  /** Peer stopped speaking */
  onPeerStopped?(peerId: string): void;

  /** Microphone enabled */
  onMicEnabled?(): void;

  /** Microphone disabled */
  onMicDisabled?(): void;

  /** Speaker enabled */
  onSpeakerEnabled?(): void;

  /** Speaker disabled */
  onSpeakerDisabled?(): void;

  /** Error occurred */
  onError?(error: Error): void;

  /** Connection state changed */
  onStateChanged?(newState: VoiceClientState): void;

  /**
   * The v2 upgrade or the UDP data plane did not come up; audio keeps flowing
   * over the WebSocket control channel in the same v2 framing (or the room
   * pinned a codec this platform cannot carry, e.g. iOS without libopus).
   * Mirrors VoiceEventListener.onTransportDegraded on Java/.NET.
   */
  onTransportDegraded?(reason: string): void;

  /** The room's negotiated codec changed ("opus" or "pcm16"). */
  onCodecChanged?(codec: string): void;

  /** A fresh round-trip measurement, in microseconds. */
  onLatencyMeasured?(latencyMicros: number): void;

  /** A remote peer reported a new position in the spatial field. */
  onPeerMoved?(peerId: string, x: number, y: number, z: number): void;
}
