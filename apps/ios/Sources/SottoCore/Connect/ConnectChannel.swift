import Foundation

/// The two problems that ask for a new link on the computer's row. An absent computer can
/// also just be offline. The relay cannot tell us whether its address changed.
public enum ConnectProblem: Error, LocalizedError, Equatable, Sendable {
    case keyChanged, missingComputer

    public var errorDescription: String? {
        switch self {
        case .keyChanged: return String(localized: "Its key has changed. Pair again with a new Connect link.", bundle: .module)
        case .missingComputer: return String(localized: "This computer isn’t on the saved relay. If the relay address changed, pair again with a new Connect link.", bundle: .module)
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

    private static func open(_ keys: ConnectPairing, link: ConnectLink? = nil, socket: any ConnectSocket) async throws -> ConnectChannel {
        let (handshake, first) = try firstMessage(keys, link: link)
        let reply: Data
        do {
            try await socket.sendRecord(first)
            reply = try await socket.receiveRecord()
        } catch {
            // A computer with another key cannot open message 1. The listener then closes
            // instead of sending message 2. During pairing, an expired link also closes it.
            switch socket.relayClose {
            case (4005, _), (4014, _), (_, "no-computer"), (_, "computer-gone"): throw ConnectProblem.missingComputer
            case (4007, _), (_, "closed-by-computer"):
                if link == nil { throw ConnectProblem.keyChanged }
                throw ClientError.disconnected
            case (4001, _), (4003, _), (4004, _), (4009, _),
                 (_, "too-many-attaches"), (_, "over-budget"), (_, "relay-full"), (_, "too-much-data"): throw ClientError.rateLimited
            default: throw ClientError.disconnected
            }
        }
        do {
            // Only the pinned computer can open message 1 and authenticate message 2.
            _ = try handshake.readMessage(reply)
            return try ConnectChannel(socket: socket, transport: handshake.split())
        } catch { throw ConnectProblem.keyChanged }
    }

    /// A WebSocket receive has no HTTP request deadline. Bound the initial exchange even
    /// if the connection goes silent before the Worker's admission deadline reaches us.
    private static func deadline(_ task: URLSessionWebSocketTask) -> Task<Void, Never> {
        Task {
            do { try await Task.sleep(for: .seconds(10)) } catch { return }
            task.cancel(with: .goingAway, reason: nil)
        }
    }

    /// Link redemption is the first sealed call. Only the resulting pairing and lasting keys go to the Keychain.
    public static func pair(_ link: ConnectLink, in network: URLSession) async throws -> SavedComputer {
        let keys = ConnectPairing(link: link)
        let task = try socket(for: HostEndpoint(connect: keys), in: network)
        let timeout = deadline(task)
        defer { timeout.cancel(); task.cancel(with: .goingAway, reason: nil) }
        let channel = try await open(keys, link: link, socket: task)
        let pairing: Pairing = try await channel.call(.pair, ["code": link.code, "name": "iPhone"])
        try pairing.validate()
        let health: Health = try await channel.call(.health, [:])
        try health.validate()
        guard pairing.hostId == health.hostId else { throw ClientError.invalidIdentity }
        let address = health.tailnetAddress.flatMap { try? HostEndpoint($0).url.absoluteString }
        return SavedComputer(address: address, pairing: pairing, reportedName: health.computerName, connect: keys)
    }

    public static func connect(_ keys: ConnectPairing, pairing: Pairing, task: URLSessionWebSocketTask) async throws -> (ConnectChannel, HostSession) {
        let timeout = deadline(task)
        defer { timeout.cancel() }
        return try await connect(keys, pairing: pairing, socket: task)
    }

    static func connect(_ keys: ConnectPairing, pairing: Pairing, socket: any ConnectSocket) async throws -> (ConnectChannel, HostSession) {
        let channel = try await open(keys, socket: socket)
        let access: HostSession = try await channel.call(.session, ["token": pairing.token])
        try access.validate(pairing: pairing)
        return (channel, access)
    }

    public static func revoke(_ keys: ConnectPairing, pairing: Pairing, task: URLSessionWebSocketTask) async throws {
        let timeout = deadline(task)
        defer { timeout.cancel() }
        let channel = try await open(keys, socket: task)
        struct Answer: Decodable { let v: Int; let hostId: String; let revoked: Bool }
        let answer: Answer = try await channel.call(.revoke, ["token": pairing.token])
        guard answer.v == 1, answer.hostId == pairing.hostId, answer.revoked else { throw ClientError.invalidProtocol }
    }

    private func call<T: Decodable>(_ call: ControlCall, _ fields: [String: String]) async throws -> T {
        var request = fields
        request["call"] = call.rawValue
        let data = try JSONEncoder().encode(request)
        guard data.count <= 8192 else { throw ClientError.invalidRequest }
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
