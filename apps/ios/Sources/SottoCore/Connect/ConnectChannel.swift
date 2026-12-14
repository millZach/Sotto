import Foundation

/// An absent computer can also just be offline. The Connect relay cannot tell us whether its address changed.
public enum ConnectProblem: Error, LocalizedError, Equatable, Sendable {
    case keyChanged, refused, missingComputer

    public var errorDescription: String? {
        switch self {
        case .keyChanged: return String(localized: "This computer’s key has changed. Nothing on the computer was lost. Pair again with a new Connect link.", bundle: .module)
        case .refused: return String(localized: "This computer no longer accepts this iPhone. Nothing on the computer was lost. Pair again with a new Connect link.", bundle: .module)
        case .missingComputer: return String(localized: "This computer isn’t on the saved Connect relay. If you changed the Relay address, pair again with a new Connect link.", bundle: .module)
        }
    }
}

/// On the phone side the Worker takes one binary WebSocket message per record, without a connection number.
protocol ConnectSocket: Sendable {
    var relayClose: (code: Int, reason: String) { get }
    func sendRecord(_ data: Data) async throws
    func receiveRecord() async throws -> Data
}

extension URLSessionWebSocketTask: ConnectSocket {
    // Some URLSession implementations replace application close codes with a standard
    // one but preserve the Worker's fixed reason. Never display a peer's own text.
    var relayClose: (code: Int, reason: String) {
        (closeCode.rawValue, closeReason.map { String(decoding: $0, as: UTF8.self) } ?? "")
    }
    func sendRecord(_ data: Data) async throws { try await send(.data(data)) }

    func receiveRecord() async throws -> Data {
        guard case .data(let bytes) = try await receive() else { throw ClientError.invalidProtocol }
        return bytes
    }
}

/// One relay connection owns one Noise transport. Stream 0 finishes its calls before the
/// app starts its single host socket on stream 1. A reconnect always starts a new handshake.
public actor ConnectChannel {
    /// CLOSE and LIMITS.admitWithinMs in workers/connect/src/wire.ts (ADR-0224, decision 3).
    private enum RelayClose: Int {
        case tooManyAttaches = 4001, overBudget = 4003, relayFull = 4004, noComputer = 4005
        case closedByComputer = 4007, tooMuchData = 4009, computerGone = 4014
    }
    private static let admissionTimeout: Duration = .seconds(10)
    /// Stream 0 before compression (ADR-0224, decision 5).
    private static let maxControlCallBytes = 8 * 1024

    private let socket: any ConnectSocket
    private let reader: RecordReader
    private let writer: RecordWriter
    private var writing: Task<Void, Error>?

    private init(socket: any ConnectSocket, transport: NoiseTransport) {
        self.socket = socket
        reader = RecordReader(receive: transport.receive, from: .computer)
        writer = RecordWriter(send: transport.send, from: .phone)
    }

    public static func socket(for endpoint: HostEndpoint, in network: URLSession) throws -> URLSessionWebSocketTask {
        guard endpoint.connect != nil else { throw ClientError.invalidHost }
        let task = network.webSocketTask(with: endpoint.url)
        task.maximumMessageSize = NoiseLimits.maxMessage
        task.resume()
        return task
    }

    /// The clear prefix is also the entire Noise prologue (ADR-0224, December 14).
    static func firstMessage(_ keys: ConnectPairing, link: ConnectLink?, testOnlyEphemeralPrivateKey: Data? = nil) throws -> (NoiseHandshake, Data) {
        let prefix = link.map { Data([0x02]) + $0.linkID } ?? Data([0x01])
        let handshake = try NoiseHandshake(pattern: link == nil ? .ik : .ikpsk2, initiator: true, prologue: prefix,
                                           staticPrivateKey: keys.phoneKey, remoteStaticKey: keys.handshakeKey,
                                           psk: link?.secret, testOnlyEphemeralPrivateKey: testOnlyEphemeralPrivateKey)
        return (handshake, prefix + (try handshake.writeMessage()))
    }

    private static func open(_ keys: ConnectPairing, socket: any ConnectSocket) async throws -> ConnectChannel {
        let (handshake, first) = try firstMessage(keys, link: nil)
        let reply: Data
        do {
            try await socket.sendRecord(first)
            reply = try await socket.receiveRecord()
        } catch {
            // A close alone cannot prove a key change. The computer also closes on a forgotten phone.
            let close = socket.relayClose
            switch (RelayClose(rawValue: close.code), close.reason) {
            case (.noComputer, _), (.computerGone, _), (_, "no-computer"), (_, "computer-gone"): throw ConnectProblem.missingComputer
            case (.closedByComputer, _), (_, "closed-by-computer"): throw ConnectProblem.refused
            case (.tooManyAttaches, _), (.overBudget, _), (.relayFull, _), (.tooMuchData, _),
                 (_, "too-many-attaches"), (_, "over-budget"), (_, "relay-full"), (_, "too-much-data"): throw ClientError.rateLimited
            default: throw ClientError.disconnected
            }
        }
        do {
            // Only the pinned computer can open message 1 and authenticate message 2.
            _ = try handshake.readMessage(reply)
        } catch NoiseError.didNotOpen { throw ConnectProblem.keyChanged }
        catch { throw ClientError.invalidProtocol }
        return try ConnectChannel(socket: socket, transport: handshake.split())
    }

    /// A WebSocket receive has no HTTP request deadline. Bound the initial exchange even
    /// if the connection goes silent before the Worker's admission deadline reaches us.
    private static func withDeadline<T>(_ task: URLSessionWebSocketTask, _ work: () async throws -> T) async throws -> T {
        let timeout = Task {
            do { try await Task.sleep(for: admissionTimeout) } catch { return }
            task.cancel(with: .goingAway, reason: nil)
        }
        defer { timeout.cancel() }
        return try await work()
    }

    public static func connect(_ keys: ConnectPairing, pairing: Pairing, task: URLSessionWebSocketTask) async throws -> (ConnectChannel, HostSession) {
        try await withDeadline(task) { try await connect(keys, pairing: pairing, socket: task) }
    }

    static func connect(_ keys: ConnectPairing, pairing: Pairing, socket: any ConnectSocket) async throws -> (ConnectChannel, HostSession) {
        let channel = try await open(keys, socket: socket)
        let access: HostSession = try await channel.call(.session, ["token": pairing.token])
        try access.validate(pairing: pairing)
        return (channel, access)
    }

    public static func revoke(_ keys: ConnectPairing, pairing: Pairing, task: URLSessionWebSocketTask) async throws {
        struct Answer: Decodable { let v: Int; let hostId: String; let revoked: Bool }
        let answer: Answer = try await withDeadline(task) {
            let channel = try await open(keys, socket: task)
            return try await channel.call(.revoke, ["token": pairing.token])
        }
        guard answer.v == 1, answer.hostId == pairing.hostId, answer.revoked else { throw ClientError.invalidProtocol }
    }

    private func call<T: Decodable>(_ call: ControlCall, _ fields: [String: String]) async throws -> T {
        var request = fields
        request["call"] = call.rawValue
        let data = try JSONEncoder().encode(request)
        guard data.count <= Self.maxControlCallBytes else { throw ClientError.invalidRequest }
        try await send(data, stream: 0, call: call)
        let answer = try await receive(stream: 0)
        guard !answer.deflated || call == .health else { throw RecordError.compressedSession }
        return try JSONDecoder().decode(T.self, from: answer.message)
    }

    public func sendFrame(_ text: String) async throws { try await send(Data(text.utf8), stream: 1) }
    public func receiveFrame() async throws -> Data { try await receive(stream: 1).message }

    private func send(_ data: Data, stream: UInt32, call: ControlCall? = nil) async throws {
        // Awaiting a WebSocket write lets another request enter the actor. Keep every message's
        // records together and in nonce order, even when several requests arrive at once.
        let records = try writer.write(stream: stream, message: data, call: call)
        let next = Task { [writing, socket] in
            try await writing?.value
            for record in records { try await socket.sendRecord(record) }
        }
        writing = next
        try await next.value
    }

    private func receive(stream: UInt32) async throws -> StreamMessage {
        while true {
            let record: Data
            do { record = try await socket.receiveRecord() }
            catch { try reader.finish(); throw error }
            guard let value = try reader.read(record) else { continue }
            guard value.stream == stream else { throw ClientError.invalidProtocol }
            return value
        }
    }
}
