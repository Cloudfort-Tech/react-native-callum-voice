// Copyright Cloudfort. All Rights Reserved.

import { useEffect, useMemo, useRef, useState } from 'react';

import { CallumClient } from './CallumClient';
import { VoiceConfig } from './VoiceConfig';
import { VoiceClientState } from './VoiceClientState';

/** Snapshot of client state a component can render from. */
export interface CallumClientSnapshot {
  state: VoiceClientState;
  isConnected: boolean;
  isInRoom: boolean;
  isMicEnabled: boolean;
  currentRoomId: string | null;
  peers: string[];
  speakingPeers: string[];
  latencyMicros: number;
  transport: string;
  codec: string;
  degradedReason: string | null;
}

function snapshotOf(client: CallumClient, speaking: Set<string>): CallumClientSnapshot {
  return {
    state: client.state,
    isConnected: client.isConnected,
    isInRoom: client.isInRoom,
    isMicEnabled: client.isMicEnabled,
    currentRoomId: client.currentRoomId,
    peers: client.peerIds,
    speakingPeers: Array.from(speaking),
    latencyMicros: client.latencyMicros,
    transport: client.transport,
    codec: client.codec,
    degradedReason: client.degradedReason,
  };
}

/**
 * React hook owning a {@link CallumClient} for the component's lifetime.
 *
 * ```tsx
 * const { client, snapshot, joinRoom } = useCallumClient('vc_live_...');
 * await joinRoom('game-lobby');
 * ```
 *
 * The client is created once per mount, every listener event refreshes the
 * returned snapshot, and dispose runs automatically on unmount.
 */
export function useCallumClient(
  apiKey: string,
  options: Partial<VoiceConfig> = {},
): {
  client: CallumClient;
  snapshot: CallumClientSnapshot;
  joinRoom: (roomId: string) => Promise<void>;
  leaveRoom: () => Promise<void>;
  toggleMic: () => Promise<boolean>;
} {
  const client = useMemo(() => new CallumClient(apiKey, options), []); // eslint-disable-line react-hooks/exhaustive-deps
  const speakingRef = useRef<Set<string>>(new Set());
  const [snapshot, setSnapshot] = useState<CallumClientSnapshot>(() =>
    snapshotOf(client, speakingRef.current),
  );

  useEffect(() => {
    const refresh = () => setSnapshot(snapshotOf(client, speakingRef.current));
    const unsubs = [
      client.on('connected', refresh),
      client.on('disconnected', refresh),
      client.on('reconnecting', refresh),
      client.on('state-changed', refresh),
      client.on('room-joined', refresh),
      client.on('room-left', (room: string) => {
        speakingRef.current.clear();
        refresh();
        void room;
      }),
      client.on('peer-joined', refresh),
      client.on('peer-left', (peerId: string) => {
        speakingRef.current.delete(peerId);
        refresh();
      }),
      client.on('peer-speaking', (peerId: string) => {
        speakingRef.current.add(peerId);
        refresh();
      }),
      client.on('peer-stopped', (peerId: string) => {
        speakingRef.current.delete(peerId);
        refresh();
      }),
      client.on('mic-enabled', refresh),
      client.on('mic-disabled', refresh),
      client.on('latency', refresh),
      client.on('transport-degraded', refresh),
      client.on('codec-changed', refresh),
    ];
    return () => {
      for (const off of unsubs) off();
    };
  }, [client]);

  useEffect(
    () => () => {
      client.dispose();
    },
    [client],
  );

  return {
    client,
    snapshot,
    joinRoom: (roomId: string) => client.joinRoom(roomId),
    leaveRoom: () => client.leaveRoom(),
    toggleMic: () => client.toggleMic(),
  };
}
