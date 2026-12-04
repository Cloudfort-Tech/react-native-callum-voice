// Copyright Cloudfort. All Rights Reserved.

import Foundation

/// Callum wire protocol v2 — the byte layout the Go relay speaks.
///
/// [1B magic=0xCF][1B version=2][1B type][1B roomLen][room][1B peerLen][peer][payload]
///
/// Port of ir.cloudfort.callum.voice.wire.CallumProtocol (Java) and
/// CallumProtocol.ts in this package; divergence there is a bug here.
enum CallumProtocol {
    static let magic: UInt8 = 0xCF
    static let version: UInt8 = 0x02

    static let typeHandshake: UInt8 = 0x01
    static let typeAudio: UInt8 = 0x02
    static let typeSpatial: UInt8 = 0x03
    static let typePing: UInt8 = 0x04
    static let typePong: UInt8 = 0x05
    static let typeBye: UInt8 = 0x06
    static let typeAck: UInt8 = 0x07
    static let typeError: UInt8 = 0x08

    static let codecOpus = "opus"
    static let codecPcm16 = "pcm16"

    /// Audio payloads carry a sequence number so receivers can detect loss and run PLC.
    static let seqHeaderBytes = 4

    private static let maxIdBytes = 255
    private static let maxHeaderBytes = 2 + 1 + 1 + maxIdBytes + 1 + maxIdBytes

    /// Largest payload a v2 frame may carry: a 60 ms PCM frame is 5760 + 4 bytes,
    /// far more than an Opus packet, so the cap follows the fallback codec.
    private static let maxPayloadBytes = 8192
    /// The whole frame: also the size a UDP receive buffer must be.
    static let maxPacketBytes = maxHeaderBytes + maxPayloadBytes

    struct Packet {
        let type: UInt8
        let roomId: String
        let peerId: String
        let payload: Data
    }

    /// Ids travel as UTF-8 bytes, clamped to the one byte length header on a
    /// code-point boundary: a 300 byte id announced as 44 would split the frame,
    /// and cutting mid-character would corrupt the next one.
    static func clampId(_ value: String?) -> Data {
        guard let value = value, !value.isEmpty else { return Data() }
        let array = [UInt8](value.utf8)
        if array.count <= maxIdBytes { return Data(array) }
        var end = maxIdBytes
        // A continuation byte at the cut means the clamp landed inside a
        // multi-byte character; drop back to the start of that character.
        // (array[end] is the first dropped byte — it must not be a continuation.)
        while end > 0 && (array[end] & 0xC0) == 0x80 { end -= 1 }
        return Data(array[0..<end])
    }

    static func encode(type: UInt8, roomId: String?, peerId: String?, payload: Data?) -> Data {
        let room = clampId(roomId)
        let peer = clampId(peerId)
        var out = Data(capacity: 6 + room.count + peer.count + (payload?.count ?? 0))
        out.append(magic)
        out.append(version)
        out.append(type)
        out.append(UInt8(room.count))
        out.append(room)
        out.append(UInt8(peer.count))
        out.append(peer)
        if let payload = payload { out.append(payload) }
        return out
    }

    /// Audio frame: big-endian sequence number plus the Opus (or PCM) payload.
    static func encodeAudio(roomId: String?, peerId: String?, seq: UInt64, frame: Data) -> Data {
        var payload = Data(capacity: seqHeaderBytes + frame.count)
        payload.append(UInt8((seq >> 24) & 0xFF))
        payload.append(UInt8((seq >> 16) & 0xFF))
        payload.append(UInt8((seq >> 8) & 0xFF))
        payload.append(UInt8(seq & 0xFF))
        payload.append(frame)
        return encode(type: typeAudio, roomId: roomId, peerId: peerId, payload: payload)
    }

    static func encodeSpatial(roomId: String?, peerId: String?, json: String) -> Data {
        encode(type: typeSpatial, roomId: roomId, peerId: peerId, payload: Data(json.utf8))
    }

    static func encodeHandshake(roomId: String?, peerId: String?, json: String) -> Data {
        encode(type: typeHandshake, roomId: roomId, peerId: peerId, payload: Data(json.utf8))
    }

    static func encodePing(roomId: String?, peerId: String?, clientTsNs: Int64, serverTsNs: Int64) -> Data {
        var payload = Data(capacity: 16)
        withUnsafeBigEndian(payload: &payload, value: clientTsNs)
        withUnsafeBigEndian(payload: &payload, value: serverTsNs)
        return encode(type: typePing, roomId: roomId, peerId: peerId, payload: payload)
    }

    private static func withUnsafeBigEndian(payload: inout Data, value: Int64) {
        var be = value.bigEndian
        withUnsafeBytes(of: &be) { payload.append(contentsOf: $0) }
    }

    static func encodeBye(roomId: String?, peerId: String?) -> Data {
        encode(type: typeBye, roomId: roomId, peerId: peerId, payload: nil)
    }

    static func isV2(_ data: Data?) -> Bool {
        guard let data = data, data.count >= 2 else { return false }
        return data[data.startIndex] == magic && data[data.startIndex + 1] == version
    }

    /// Parse a v2 packet. Returns nil when the buffer is not a well-formed v2
    /// frame, which is how legacy v1 audio stays readable on the same socket.
    static func tryDecode(_ data: Data?) -> Packet? {
        guard let data = data, data.count >= 5, isV2(data) else { return nil }
        let array = [UInt8](data)
        let type = array[2]
        let roomLen = Int(array[3])
        if data.count < 5 + roomLen { return nil }

        let peerLenAt = 4 + roomLen
        let peerLen = Int(array[peerLenAt])
        let peerStart = peerLenAt + 1
        if data.count < 4 + roomLen + 1 + peerLen { return nil }

        let payloadStart = peerStart + peerLen
        let payloadLen = data.count - payloadStart
        if payloadLen > maxPayloadBytes { return nil }

        return Packet(
            type: type,
            roomId: String(decoding: array[4..<4 + roomLen], as: UTF8.self),
            peerId: String(decoding: array[peerStart..<peerStart + peerLen], as: UTF8.self),
            payload: Data(array[payloadStart..<payloadStart + payloadLen])
        )
    }

    /// Reads the sequence header out of an audio payload; nil when too short.
    static func readAudioSeq(_ payload: Data?) -> UInt64? {
        guard let payload = payload, payload.count >= seqHeaderBytes else { return nil }
        let a = [UInt8](payload)
        return (UInt64(a[0]) << 24) | (UInt64(a[1]) << 16) | (UInt64(a[2]) << 8) | UInt64(a[3])
    }

    static func audioFrame(_ payload: Data?) -> Data {
        guard let payload = payload, payload.count > seqHeaderBytes else { return Data() }
        return payload.dropFirst(seqHeaderBytes)
    }

    /// Big-endian nanosecond stamp from a ping/pong payload, or 0 when absent.
    static func readTsNs(_ payload: Data?, index: Int) -> Int64 {
        guard let payload = payload, payload.count >= (index + 1) * 8 else { return 0 }
        let a = [UInt8](payload)
        var value: Int64 = 0
        for i in 0..<8 {
            value = (value << 8) | Int64(a[index * 8 + i])
        }
        return value
    }

    /// int16 little-endian mono PCM bytes.
    static func pcmToBytes(_ samples: [Int16]) -> Data {
        var out = Data(capacity: samples.count * 2)
        for s in samples {
            out.append(UInt8(truncatingIfNeeded: s))
            out.append(UInt8(truncatingIfNeeded: Int(s) >> 8))
        }
        return out
    }

    static func pcmFromLe16(_ frame: Data) -> [Int16] {
        let a = [UInt8](frame)
        var out = [Int16](repeating: 0, count: a.count / 2)
        for i in 0..<out.count {
            out[i] = Int16(bitPattern: UInt16(a[i * 2]) | (UInt16(a[i * 2 + 1]) << 8))
        }
        return out
    }
}
