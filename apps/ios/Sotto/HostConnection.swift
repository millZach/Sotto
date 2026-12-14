import Foundation
import Network
import SottoCore

/// Credentials must never follow redirects, including to another private host.
private final class NoRedirects: NSObject, URLSessionTaskDelegate {
    func urlSession(_ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
                    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void) { completionHandler(nil) }
}

@MainActor final class HostConnection {
    private static let httpTimeout: TimeInterval = 30
    /// A saved computer that doesn't answer is given up after about ten seconds: five on its saved port and five on
    /// phone access's other port.
    static let reconnectTimeout: TimeInterval = 5
    var onPush: ((IncomingFrame, Int) -> Void)?
    var onDisconnect: (() -> Void)?
    var onTailnetAvailable: (() -> Void)?
    var onLiveness: (() -> Void)?
    /// The address the last connect reached, which can be phone access's other port rather than the saved one. A
    /// question's pages open there (ADR-0085).
    private(set) var reached: HostEndpoint?
    private var answeredPing: UUID?
    private var liveness = LivenessProgress()
    private let redirects = NoRedirects()
    private var made: URLSession?
    private let configuration: URLSessionConfiguration
    init(configuration: URLSessionConfiguration = .ephemeral) { self.configuration = configuration }
    /// Made on first use. A session holds its delegate until it is invalidated, so `close()` ends it.
    private var network: URLSession {
        if let made { return made }
        configuration.httpCookieStorage = nil; configuration.urlCredentialStorage = nil
        configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
        configuration.timeoutIntervalForRequest = Self.httpTimeout
        let session = URLSession(configuration: configuration, delegate: redirects, delegateQueue: nil)
        made = session
        return session
    }
    private var socket: URLSessionWebSocketTask?
    private var channel: ConnectChannel?
    private var monitor: NWPathMonitor?
    private var lastPath: NWPath?
    private var reader: Task<Void, Never>?
    private var heartbeat: Task<Void, Never>?
    private var pending: [String: CheckedContinuation<Received<Reply>, Error>] = [:]
    /// A reply's bytes, and the model catalog and thread records this connection held when it arrived, which its shell
    /// may name or be measured from.
    private struct Reply: Sendable { let data: Data; let catalog: ModelCatalogCache; let records: ThreadRecordsCache }
    /// The last model catalog this connection was sent whole. It is kept as frames arrive, so every shell is
    /// read against the catalog that was current at its place in the socket, and a reconnect empties it.
    private var catalog = ModelCatalogCache()
    /// The thread records this connection's last shell push carried, which the next push's changed records go back on.
    private var threadRecords = ThreadRecordsCache()
    /// The parts of the last shell push this connection applied, which the next push's kept parts go back from.
    private var keptParts = KeptPartsCache()
    private var received = 0
    private var deadlines: [String: Task<Void, Never>] = [:]
    private var session = ""
    private var generation = UUID()

    private static let httpDecoder = JSONDecoder()
    private static let httpEncoder = JSONEncoder()
    private struct ErrorEnvelope: Decodable { let v: Int; let error: WireFailure? }
    private struct RevokeResponse: Decodable { let v: Int; let revoked: Bool? }

    /// Prefers the Serve port this connection last reached on the same host, avoiding a 5-second fallback timeout on reconnect.
    private func preferredEndpoint(for saved: HostEndpoint) -> HostEndpoint {
        guard saved.connect == nil, let prior = reached, prior.connect == nil, prior.host == saved.host,
              HostFinder.phoneAccessPorts.contains(saved.port),
              HostFinder.phoneAccessPorts.contains(prior.port) else { return saved }
        return prior
    }

    private static func decodeHTTP<T: Decodable>(_ type: T.Type, from data: Data) throws -> T {
        guard data.count <= Wire.maximumFrameBytes else { throw ClientError.invalidProtocol }
        return try httpDecoder.decode(type, from: data)
    }

    /// Confirms Sotto is listening before pairing, reconnecting or removing a computer.
    func health(endpoint: HostEndpoint, reconnecting: Bool = false) async throws -> Health {
        guard endpoint.connect == nil else { throw ClientError.invalidHost }
        let name = endpoint.machine
        var request = URLRequest(url: endpoint.route("/v1/health")); request.httpMethod = "GET"
        request.timeoutInterval = reconnecting ? Self.reconnectTimeout : Self.httpTimeout
        let fetched: (Data, URLResponse)
        do { fetched = try await network.data(for: request) } catch { throw ClientError.hostUnreachable(name) }
        let (data, response) = fetched
        guard let response = response as? HTTPURLResponse, response.url == endpoint.route("/v1/health") else { throw ClientError.notASottoHost(name) }
        if response.statusCode == 429 { throw ClientError.rateLimited }
        if reconnecting && [502, 503].contains(response.statusCode) { throw ClientError.sottoNotRunning(name) }
        guard (200..<300).contains(response.statusCode),
              let health = try? Self.decodeHTTP(Health.self, from: data) else { throw ClientError.notASottoHost(name) }
        try health.validate()
        return health
    }
    /// Pairs only with the host `health` found: a different host answering at the same address is refused.
    func pair(endpoint: HostEndpoint, expectedHostID: String, code: String) async throws -> Pairing {
        let pairing = try await post(endpoint: endpoint, route: "/v1/pair",
                                     body: .object(["v": .number(1), "code": .string(code), "name": .string(Pairing.clientName)]),
                                     as: Pairing.self)
        try pairing.validate()
        guard pairing.hostId == expectedHostID else { throw ClientError.invalidIdentity }
        return pairing
    }
    func pair(link: ConnectLink) async throws -> SavedComputer {
        try await ConnectChannel.pair(link, in: network)
    }
    /// Go straight to the new Connect relay. A reply on the tailnet cannot verify its address.
    func verifyRelay(_ keys: ConnectPairing, pairing: Pairing) async throws {
        let task = try ConnectChannel.socket(for: HostEndpoint(connect: keys), in: network)
        defer { task.cancel(with: .goingAway, reason: nil) }
        _ = try await ConnectChannel.connect(keys, pairing: pairing, task: task)
    }
    private func path(_ saved: HostEndpoint, pairing: Pairing, fallback: ConnectPairing?) async throws -> HostEndpoint {
        try await HostFinder.path(to: preferredEndpoint(for: saved), fallback: fallback) { candidate in
            let health = try await self.health(endpoint: candidate, reconnecting: true)
            guard health.hostId == pairing.hostId else { throw ClientError.invalidIdentity }
        }
    }
    func revoke(endpoint saved: HostEndpoint, pairing: Pairing, connectPath: ConnectPairing? = nil) async throws {
        let endpoint = try await path(saved, pairing: pairing, fallback: connectPath)
        if let keys = endpoint.connect {
            let task = try ConnectChannel.socket(for: endpoint, in: network)
            defer { task.cancel(with: .goingAway, reason: nil) }
            return try await ConnectChannel.revoke(keys, pairing: pairing, task: task)
        }
        let result = try await post(endpoint: endpoint, route: "/v1/revoke", token: pairing.token, as: RevokeResponse.self)
        guard result.v == 1, result.revoked == true else { throw ClientError.invalidProtocol }
    }
    func connect(endpoint saved: HostEndpoint, pairing: Pairing, connectPath: ConnectPairing? = nil) async throws -> Received<Hello> {
        disconnect()
        let current = generation
        let endpoint = try await path(saved, pairing: pairing, fallback: connectPath)
        guard current == generation else { throw CancellationError() }
        reached = endpoint
        let task: URLSessionWebSocketTask
        if let keys = endpoint.connect {
            task = try ConnectChannel.socket(for: endpoint, in: network)
            socket = task
            let (opened, access) = try await ConnectChannel.connect(keys, pairing: pairing, task: task)
            guard current == generation else { throw CancellationError() }
            channel = opened
            session = access.session
        } else {
            let access = try await post(endpoint: endpoint, route: "/v1/session", token: pairing.token, as: HostSession.self)
            guard current == generation else { throw CancellationError() }
            try access.validate(pairing: pairing)
            session = access.session
            var request = URLRequest(url: endpoint.route("/v1/socket", socket: true))
            request.setValue("Bearer " + session, forHTTPHeaderField: "Authorization")
            task = network.webSocketTask(with: request); task.maximumMessageSize = Wire.maximumFrameBytes
            socket = task; task.resume()
        }
        reader = Task.detached { [weak self, channel] in
            while !Task.isCancelled {
                do {
                    let data: Data
                    if let channel { data = try await channel.receiveFrame() }
                    else {
                        switch try await task.receive() {
                        case .string(let text): data = Data(text.utf8)
                        case .data(let bytes): data = bytes
                        @unknown default: throw ClientError.invalidProtocol
                        }
                    }
                    let frame = try await Wire.readFrame(data)
                    let active = await MainActor.run { [weak self] () -> Bool in
                        guard let self, self.generation == current else { return false }
                        self.receive(frame)
                        return true
                    }
                    if !active { return }
                } catch {
                    await MainActor.run { [weak self] in
                        guard let self, self.generation == current else { return }
                        self.disconnect(); self.onDisconnect?()
                    }
                    return
                }
            }
        }
        heartbeat = Task { [weak self] in
            var interval: UInt64 = 25_000_000_000
            var receivedBytes = task.countOfBytesReceived
            while !Task.isCancelled {
                do { try await Task.sleep(nanoseconds: interval) } catch { return }
                guard let self, self.generation == current else { return }
                let ping = UUID()
                let messages = self.received
                task.sendPing { [weak self] error in
                    Task { @MainActor in
                        guard let self, self.generation == current, error == nil else { return }
                        self.answeredPing = ping
                    }
                }
                do { try await Task.sleep(nanoseconds: 10_000_000_000) } catch { return }
                guard self.generation == current else { return }
                // Use byte growth when URLSession exposes it, including between rounds. Keep
                // pending-read protection because partial-frame counters are not guaranteed.
                let bytes = task.countOfBytesReceived
                let bytesAdvanced = bytes > receivedBytes
                receivedBytes = bytes
                let alive = self.received > messages || self.answeredPing == ping || bytesAdvanced
                if self.liveness.shouldDisconnect(now: ProcessInfo.processInfo.systemUptime, messagesAdvanced: self.received > messages, pong: self.answeredPing == ping, bytesAdvanced: bytesAdvanced) {
                    self.disconnect(); self.onDisconnect?(); return
                }
                if alive { self.onLiveness?() }
                interval = 15_000_000_000
            }
        }
        let helloResult = try await callReceived(Self.hello, as: Hello.self)
        let hello = helloResult.value
        guard hello.hostId == pairing.hostId, hello.clientId == pairing.clientId else { disconnect(); throw ClientError.invalidIdentity }
        try hello.shell.validate(hostID: pairing.hostId)
        if current == generation, channel != nil, saved.connect == nil { watchTailnet(saved, pairing: pairing) }
        return Received(hello, sequence: helloResult.sequence)
    }
    /// Keep the working relay while checking a changed network. The monitor's first update
    /// describes the network we just tried. Foregrounding already opens a fresh connection.
    private func watchTailnet(_ saved: HostEndpoint, pairing: Pairing) {
        let current = generation
        let monitor = NWPathMonitor()
        self.monitor = monitor
        monitor.pathUpdateHandler = { [weak self] next in
            Task { @MainActor in
                guard let self, current == self.generation else { return }
                let previous = self.lastPath
                self.lastPath = next
                guard let previous, previous != next, next.status == .satisfied,
                      (try? await self.path(saved, pairing: pairing, fallback: nil)) != nil,
                      current == self.generation else { return }
                self.onTailnetAvailable?()
            }
        }
        monitor.start(queue: .main)
    }
    /// Ends the connection and its URL session for good, when its computer is removed.
    func close() {
        disconnect(); made?.invalidateAndCancel(); made = nil
    }
    func disconnect() {
        generation = UUID(); liveness = LivenessProgress(); received = 0; answeredPing = nil; reader?.cancel(); reader = nil
        catalog = ModelCatalogCache(); threadRecords = ThreadRecordsCache(); keptParts = KeptPartsCache()
        heartbeat?.cancel(); heartbeat = nil
        monitor?.cancel(); monitor = nil; lastPath = nil; channel = nil
        socket?.cancel(with: .goingAway, reason: nil); socket = nil; session = ""
        let waiting = pending; pending.removeAll()
        deadlines.values.forEach { $0.cancel() }; deadlines.removeAll()
        waiting.values.forEach { $0.resume(throwing: ClientError.disconnected) }
    }
    func call(_ operation: [String: JSONValue], id: String = UUID().uuidString) async throws -> JSONValue {
        try await call(operation, as: JSONValue.self, id: id)
    }
    func call<T: Decodable & Sendable>(_ operation: [String: JSONValue], as type: T.Type, id: String = UUID().uuidString) async throws -> T {
        try await callReceived(operation, as: type, id: id).value
    }
    func callReceived<T: Decodable & Sendable>(_ operation: [String: JSONValue], as type: T.Type, id: String = UUID().uuidString) async throws -> Received<T> {
        let current = generation
        let reply = try await request(operation, id: id)
        let value = try await Wire.readReply(reply.value.data, as: type, reusing: reply.value.catalog)
        return Received(try whole(value, reply: reply.value, generation: current), sequence: reply.sequence)
    }
    /// A shell or hello with its model catalog and thread records put back from what this connection held when the reply
    /// arrived. One naming a catalog this connection was never sent, or measured from records it does not hold, cannot be
    /// shown whole, and must not read as a computer with no models or threads, so the connection starts again: the host
    /// sends a new connection's hello whole.
    private func whole<T>(_ value: T, reply: Reply, generation current: UUID) throws -> T {
        let restored: T?
        if let shell = value as? Shell { restored = reply.catalog.whole(shell).flatMap { reply.records.reply($0) }.flatMap { $0 as? T } }
        else if let hello = value as? Hello { restored = reply.catalog.whole(hello).flatMap { $0 as? T } }
        else { return value }
        if let restored { return restored }
        if generation == current { disconnect(); onDisconnect?() }
        throw ClientError.disconnected
    }
    private func request(_ operation: [String: JSONValue], id: String) async throws -> Received<Reply> {
        guard let socket, !session.isEmpty else { throw ClientError.disconnected }
        let operationName = operation["op"]?.string ?? ""
        let text: String
        if operationName == "stage-attachment" || operationName == "stage-file-part" {
            // An image or file part makes a multi-MB frame: made off the main actor, then sent only on the
            // connection it was made for.
            let current = generation
            text = try await Wire.requestTextInBackground(id: id, session: session, operation: operation)
            guard current == generation, self.socket === socket else { throw ClientError.disconnected }
        } else { text = String(decoding: try Wire.request(id: id, session: session, operation: operation), as: UTF8.self) }
        guard text.utf8.count <= Wire.maximumFrameBytes else { throw ClientError.invalidRequest }
        return try await withCheckedThrowingContinuation { continuation in
            pending[id] = continuation
            liveness.beginRequest(id: id, operation: operationName, now: ProcessInfo.processInfo.systemUptime)
            let timeout = UInt64(LivenessProgress.requestTimeout(operation: operationName) * 1_000_000_000)
            deadlines[id] = Task { [weak self] in
                do { try await Task.sleep(nanoseconds: timeout) } catch { return }
                self?.finish(id: id, result: .failure(Self.requestFailure(operation: operationName)))
            }
            Task { [weak self, channel] in
                do {
                    if let channel { try await channel.sendFrame(text) }
                    else { try await socket.send(.string(text)) }
                } catch {
                    guard let self, self.socket === socket else { return }
                    self.finish(id: id, result: .failure(Self.requestFailure(operation: operationName)))
                    if channel != nil { self.disconnect(); self.onDisconnect?() }
                }
            }
        }
    }
    private func receive(_ frame: IncomingFrame) {
        received += 1
        switch frame {
        case .reply(let id, let data, let carried, let records):
            if let carried { catalog.hold(carried) }
            // The records a hello or a shell read listed whole, which the next push is measured from.
            if let records { threadRecords.hold(records) }
            finish(id: id, result: .success(Received(Reply(data: data, catalog: catalog, records: threadRecords), sequence: received)))
        case .refusal(let id, let failure): finish(id: id, result: .failure(HostRefusal(failure: failure)))
        case .shell(let pushed):
            // A push whose kept parts this connection cannot put back, measured from another push or naming a part that push
            // did not have: start again rather than show a computer with parts missing. The new connection's hello is whole.
            guard let shell = keptParts.whole(pushed) else { disconnect(); onDisconnect?(); return }
            catalog.hold(shell)
            // A shell naming a catalog this connection was never sent: start again rather than show no models.
            guard let restored = catalog.whole(shell) else { disconnect(); onDisconnect?(); return }
            // A push measured from thread records this connection does not hold: start again rather than show threads
            // missing. The new connection's hello lists every one.
            guard let whole = threadRecords.whole(restored) else { disconnect(); onDisconnect?(); return }
            onPush?(.shell(whole), received)
        default: onPush?(frame, received)
        }
    }
    private func finish(id: String, result: Result<Received<Reply>, Error>) {
        liveness.finishRequest(id: id)
        deadlines.removeValue(forKey: id)?.cancel(); pending.removeValue(forKey: id)?.resume(with: result)
    }
    private func post<T: Decodable>(endpoint: HostEndpoint, route: String, token: String? = nil, body: JSONValue? = nil, as type: T.Type) async throws -> T {
        guard endpoint.connect == nil else { throw ClientError.invalidHost }
        var request = URLRequest(url: endpoint.route(route)); request.httpMethod = "POST"
        request.timeoutInterval = Self.httpTimeout
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if let token { request.setValue("Bearer " + token, forHTTPHeaderField: "Authorization") }
        if let body { request.httpBody = try Self.httpEncoder.encode(body) }
        let (data, response) = try await network.data(for: request)
        guard let response = response as? HTTPURLResponse, response.url == endpoint.route(route) else { throw ClientError.disconnected }
        // Retrying Forget after revocation succeeded but local deletion failed is safe.
        if route == "/v1/revoke" && response.statusCode == 401, let fallback = RevokeResponse(v: 1, revoked: true) as? T { return fallback }
        guard (200..<300).contains(response.statusCode) else {
            let envelope = try? Self.decodeHTTP(ErrorEnvelope.self, from: data)
            let failure = envelope?.v == 1 ? envelope?.error : nil
            throw Self.refusal(route: route, status: response.statusCode, name: endpoint.machine, failure: failure)
        }
        return try Self.decodeHTTP(type, from: data)
    }
}
extension HostConnection {
    /// The snapshot hello, opting in to Watcher's page (`watcher-phone`), its Stop all (`watcher-phone-stop-all`) and its
    /// permission and watch controls (`watcher-phone-manage`), now that the Watcher tab can show them and read what a
    /// change did after a lost acknowledgement. Only an Owl desktop that runs Watcher offers them; any other computer reads
    /// the names and offers nothing new.
    nonisolated static var hello: [String: JSONValue] { WatcherWire.managementHello }
    /// What a request that failed means: a timeout's cause, by what the request was for.
    nonisolated static func requestFailure(operation: String) -> ClientError {
        switch operation {
        case "hello": return .connectionTimedOut
        case "command": return .uncertain
        default: return .readTimedOut
        }
    }
    /// What a refused request means. Only 401 and 403 say the pairing is gone; anything else from a
    /// computer that answered means Sotto isn't running, apart from a rate limit's explicit wait. A 403
    /// whose body is `forbidden` with a sentence is the computer keeping the pairing but not letting this
    /// iPhone in now, such as a host with phone access off: the iPhone shows the sentence and keeps the pairing.
    nonisolated static func refusal(route: String, status: Int, name: String, failure: WireFailure? = nil) -> ClientError {
        if status == 429 { return .rateLimited }
        if status == 403, let failure, failure.code == "forbidden", !failure.message.isEmpty, failure.message.count <= 500 {
            return .hostRefused(failure.message)
        }
        if route == "/v1/pair" && (400..<500).contains(status) {
            return .rejected(String(localized: "That code didn't work. Codes work once and last five minutes; get a new one on that computer."))
        }
        if status == 401 || status == 403 {
            return .rejected(String(localized: "This iPhone is no longer paired with \(name). Remove it in Computers and add it again.", comment: "%@ is the computer's name."))
        }
        return .sottoNotRunning(name)
    }
}
struct HostRefusal: Error, LocalizedError {
    let failure: WireFailure
    var errorDescription: String? { failure.message }
}
