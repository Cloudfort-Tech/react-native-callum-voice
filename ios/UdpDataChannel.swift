// Copyright Cloudfort. All Rights Reserved.

import Foundation
import Network

/// The UDP data plane over Network.framework. A short-lived token issued on the
/// WebSocket control channel authenticates these datagrams, so voice travels
/// without WebSocket framing or TCP head-of-line blocking while still being
/// gated by the account's plan. Port of
/// ir.cloudfort.callum.voice.transport.UdpDataChannel (Java SDK).
final class UdpDataChannelIOS {
    protocol Listener: AnyObject {
        /// Audio payload for a peer, sequence header already removed.
        func onAudio(peerId: String, seq: UInt64, frame: Data)
        /// Raw spatial JSON for a peer.
        func onSpatial(peerId: String, json: String)
        /// Round trip measured on the data plane, in nanoseconds.
        func onRoundTrip(nanos: Int64)
        /// Handshake accepted: the room codec plus everyone already in it.
        func onAcknowledged(codec: String, peers: [String])
        /// The server refused the token or the socket died.
        func onFailed(reason: String)
    }

    /// One datagram is a whole v2 frame, PCM fallback included: a receive buffer
    /// smaller than the frame loses its tail, and the tail of a PCM frame is audio.
    private static let maxDatagramBytes = CallumProtocol.maxPacketBytes
    private static let keepaliveInterval: TimeInterval = 10
    private static let handshakeResend: TimeInterval = 0.7
    /// Every ping is answered; this long without any datagram means the path is gone.
    private static let silenceLimit: TimeInterval = 25

    weak var listener: Listener?
    private(set) var isBound = false
    private(set) var rttNanos: Int64 = 0

    private var connection: NWConnection?
    private let queue = DispatchQueue(label: "ir.cloudfort.callum.udp")
    private var keepalive: DispatchSourceTimer?
    private let ackSemaphore = DispatchSemaphore(value: 0)

    private var room = ""
    private var peer = ""
    private var host = ""
    private var port: UInt16 = 0
    private var acknowledged = false
    private var closed = false
    private var failed = false
    private var lastReceived = Date()

    /// Bind, authenticate, and start receiving. Returns false when the server
    /// never answers the handshake, which lets the caller keep voice flowing
    /// over the control connection in the exact same v2 framing.
    /// Must not be called on the main queue: it blocks on the ack timeout.
    func bind(host: String, port: UInt16, token: String, room: String, peer: String,
              codec: String, frameMs: Int, spatial: Bool, timeoutSeconds: TimeInterval) -> Bool {
        self.host = host
        self.port = port
        self.room = room
        self.peer = peer
        closed = false

        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            fail("dns: invalid port \(port)")
            return false
        }

        let conn = NWConnection(host: NWEndpoint.Host(host), port: nwPort, using: .udp)
        connection = conn
        conn.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed(let error):
                self?.fail("udp socket failed: \(error.localizedDescription)")
            case .cancelled:
                break
            default:
                break
            }
        }
        conn.start(queue: queue)

        let handshake: [String: Any] = [
            "token": token,
            "room": room,
            "peer": peer,
            "proto": 2,
            "codec": codec,
            "frame_ms": frameMs,
            "spatial": spatial,
            "client_ts_ns": Int64(Date().timeIntervalSince1970 * 1_000_000_000),
        ]
        guard let json = toJsonString(handshake) else {
            fail("udp handshake encoding failed")
            return false
        }

        receiveNext()
        // A single datagram can be lost, so it is repeated until it is answered.
        let packet = CallumProtocol.encodeHandshake(roomId: room, peerId: peer, json: json)
        let deadline = Date().addingTimeInterval(timeoutSeconds)
        while !closed && !failed && Date() < deadline {
            send(packet)
            let wait = min(Self.handshakeResend, max(0, deadline.timeIntervalSinceNow))
            if ackSemaphore.wait(timeout: .now() + wait) == .success { break }
        }

        if !acknowledged {
            isBound = false
            fail("udp handshake timed out")
            return false
        }

        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + Self.keepaliveInterval, repeating: Self.keepaliveInterval)
        timer.setEventHandler { [weak self] in
            guard let self = self, self.isBound, !self.closed else { return }
            if Date().timeIntervalSince(self.lastReceived) > Self.silenceLimit {
                self.fail("udp went silent")
                return
            }
            self.sendPing()
        }
        timer.resume()
        keepalive = timer
        return true
    }

    private func receiveNext() {
        connection?.receiveMessage(completion: { [weak self] content, _, _, error in
            guard let self = self, !self.closed else { return }
            if let error = error {
                if !self.closed { self.fail("udp receive failed: \(error.localizedDescription)") }
                return
            }
            self.lastReceived = Date()
            if let content = content, let pkt = CallumProtocol.tryDecode(content) {
                self.handle(pkt)
            }
            self.receiveNext()
        })
    }

    private func handle(_ pkt: CallumProtocol.Packet) {
        switch pkt.type {
        case CallumProtocol.typeAck:
            guard !acknowledged else { return } // duplicate acks stay silent
            acknowledged = true
            isBound = true
            var codec = "pcm16"
            var peers: [String] = []
            if let obj = try? JSONSerialization.jsonObject(with: pkt.payload) as? [String: Any] {
                codec = (obj["codec"] as? String) ?? "pcm16"
                peers = (obj["peers"] as? [String]) ?? []
            }
            // An ack without a readable body still means the plane is up.
            listener?.onAcknowledged(codec: codec, peers: peers)
            ackSemaphore.signal()

        case CallumProtocol.typeAudio:
            guard let seq = CallumProtocol.readAudioSeq(pkt.payload) else { return }
            listener?.onAudio(peerId: pkt.peerId, seq: seq, frame: CallumProtocol.audioFrame(pkt.payload))

        case CallumProtocol.typeSpatial:
            listener?.onSpatial(
                peerId: pkt.peerId,
                json: String(decoding: pkt.payload, as: UTF8.self)
            )

        case CallumProtocol.typePong:
            let clientTs = CallumProtocol.readTsNs(pkt.payload, index: 0)
            if clientTs <= 0 { return }
            let now = Int64(Date().timeIntervalSince1970 * 1_000_000_000)
            rttNanos = max(0, now - clientTs)
            listener?.onRoundTrip(nanos: rttNanos)

        case CallumProtocol.typeError:
            let reason = String(decoding: pkt.payload, as: UTF8.self)
            fail(reason.isEmpty ? "server rejected the udp session" : reason)
            ackSemaphore.signal()

        default:
            break
        }
    }

    /// Ask the relay to echo our stamp back; the answer updates rttNanos.
    /// Eight bytes, big-endian, exactly what the Go decoder reads.
    func sendPing() {
        guard isBound else { return }
        let ts = Int64(Date().timeIntervalSince1970 * 1_000_000_000)
        var be = ts.bigEndian
        var payload = Data(capacity: 8)
        withUnsafeBytes(of: &be) { payload.append(contentsOf: $0) }
        send(CallumProtocol.encode(type: CallumProtocol.typePing, roomId: room, peerId: peer, payload: payload))
    }

    func sendAudio(seq: UInt64, frame: Data) {
        guard isBound else { return }
        send(CallumProtocol.encodeAudio(roomId: room, peerId: peer, seq: seq, frame: frame))
    }

    func sendSpatial(x: Float, y: Float, z: Float, gain: Float) {
        guard isBound else { return }
        let json = "{\"x\":\(Self.trim(x, 4)),\"y\":\(Self.trim(y, 4)),\"z\":\(Self.trim(z, 4)),\"gain\":\(Self.trim(gain, 3))}"
        send(CallumProtocol.encodeSpatial(roomId: room, peerId: peer, json: json))
    }

    private func send(_ datagram: Data) {
        guard !closed, datagram.count <= Self.maxDatagramBytes else { return }
        connection?.send(content: datagram, completion: .contentProcessed { [weak self] error in
            if let error = error, let self = self, !self.closed {
                self.fail("udp send failed: \(error.localizedDescription)")
            }
        })
    }

    private func fail(_ reason: String) {
        isBound = false
        // One failure is one report, and a channel closed on purpose has not failed.
        if failed || closed { return }
        failed = true
        listener?.onFailed(reason: reason)
    }

    /// Positions travel as plain JSON numbers; trailing zeros would only waste
    /// bytes in a datagram that has to stay under the path MTU.
    static func trim(_ value: Float, _ decimals: Int) -> String {
        let rounded = (Double(value) * pow(10.0, Double(decimals))).rounded() / pow(10.0, Double(decimals))
        if rounded == rounded.rounded(.down) && rounded.isFinite {
            return String(Int64(rounded))
        }
        var text = String(rounded)
        if text.contains(".") {
            while text.hasSuffix("0") { text.removeLast() }
            if text.hasSuffix(".") { text.removeLast() }
        }
        return text
    }

    private func toJsonString(_ obj: [String: Any]) -> String? {
        guard JSONSerialization.isValidJSONObject(obj),
              let data = try? JSONSerialization.data(withJSONObject: obj) else { return nil }
        return String(decoding: data, as: UTF8.self)
    }

    func close() {
        let wasBound = isBound
        isBound = false
        if wasBound {
            // Best effort farewell so the relay frees the session immediately.
            send(CallumProtocol.encodeBye(roomId: room, peerId: peer))
        }
        closed = true
        keepalive?.cancel()
        keepalive = nil
        connection?.cancel()
        connection = nil
    }
}
