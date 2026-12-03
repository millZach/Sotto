import Foundation

/// Local receive order, scoped to one socket connection. It is never a host revision or wire field.
public struct Received<Value: Sendable>: Sendable {
    public let value: Value
    public let sequence: Int
    public init(_ value: Value, sequence: Int) { self.value = value; self.sequence = sequence }
}

/// Decode pushes directly into the fields the phone displays. In particular, shell event pages
/// and unused activity bodies never become recursive JSONValue trees on the UI actor.
public enum IncomingFrame: Sendable {
    /// `catalog` is the model catalog the reply's shell carries whole under a revision, read here in socket order.
    case reply(id: String, data: Data, catalog: CarriedCatalog?)
    case refusal(id: String, failure: WireFailure)
    case shell(Shell)
    case detail(threadID: String, value: ThreadDetail?)
    case delta(threadID: String, value: ThreadDetailDelta)
    case failure(WireFailure)
}

/// Route replies without materializing their result. Their caller supplies its expected type.
private enum FrameEnvelope: Decodable {
    case reply(String, CarriedCatalog?)
    case frame(IncomingFrame)
    private enum Keys: String, CodingKey { case v, id, ok, result, error, event, state, threadId, detail, delta }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        guard try c.decode(Int.self, forKey: .v) == 1 else { throw ClientError.invalidProtocol }
        if let event = try c.decodeIfPresent(String.self, forKey: .event) {
            switch event {
            case "shell": self = .frame(.shell(try c.decode(Shell.self, forKey: .state)))
            case "detail": self = .frame(.detail(threadID: try c.decode(String.self, forKey: .threadId), value: try c.decode(Optional<ThreadDetail>.self, forKey: .detail)))
            case "detail-delta": self = .frame(.delta(threadID: try c.decode(String.self, forKey: .threadId), value: try c.decode(ThreadDetailDelta.self, forKey: .delta)))
            case "error": self = .frame(.failure(try c.decode(WireFailure.self, forKey: .error)))
            default: throw ClientError.invalidProtocol
            }
        } else {
            let id = try c.decode(String.self, forKey: .id)
            if try c.decode(Bool.self, forKey: .ok) {
                guard c.contains(.result) else { throw ClientError.invalidProtocol }
                // Any result that is not a shell or a hello, null included, carries no catalog.
                self = .reply(id, (try? c.decode(ReplyCatalog.self, forKey: .result))?.carried)
            } else { self = .frame(.refusal(id: id, failure: try c.decode(WireFailure.self, forKey: .error))) }
        }
    }
}

private struct ReplyValue<Value: Decodable>: Decodable {
    let value: Value
    private enum Keys: String, CodingKey { case v, id, ok, result }
    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        guard try c.decode(Int.self, forKey: .v) == 1, try c.decode(Bool.self, forKey: .ok) else { throw ClientError.invalidProtocol }
        _ = try c.decode(String.self, forKey: .id)
        value = try c.decode(Value.self, forKey: .result)
    }
}

public extension Wire {
    /// The phone reads snapshots, not event history. Match the desktop's v1 snapshot-only hello.
    /// `activity-summaries` asks for activity as its rows read it, without command output, text or diffs (#701).
    /// `provider-opencode` asks for OpenCode's provider row, models and threads, which this phone names and opens (ADR-0087),
    /// and `provider-cursor` the same for Cursor (ADR-0128).
    static let snapshotHello: [String: JSONValue] = ["op": .string("hello"), "afterSeq": .number(9_007_199_254_740_991),
        "accepts": .array([.string("detail-delta"), .string("client-liveness"), .string("activity-summaries"), .string("model-catalog-revision"), .string("provider-opencode"), .string("provider-cursor")])]

    // Nonisolated async functions run on the generic executor in this package's Swift 5 mode.
    // Awaiting each frame before receiving the next keeps pushes and replies in socket order.
    static func readFrame(_ data: Data) async throws -> IncomingFrame {
        guard data.count <= maximumFrameBytes else { throw ClientError.invalidProtocol }
        if let replyID = fastNonCatalogReplyID(data) {
            return .reply(id: replyID, data: data, catalog: nil)
        }
        switch try JSONDecoder().decode(FrameEnvelope.self, from: data) {
        case .reply(let id, let catalog): return .reply(id: id, data: data, catalog: catalog)
        case .frame(let frame): return frame
        }
    }
    /// Decode the result once from its original bytes, without a JSONValue round trip.
    static func readReply<T: Decodable & Sendable>(_ data: Data, as type: T.Type) async throws -> T {
        guard data.count <= maximumFrameBytes else { throw ClientError.invalidProtocol }
        return try JSONDecoder().decode(ReplyValue<T>.self, from: data).value
    }
    /// Decode a reply while reusing a model catalog already decoded during `readFrame` for the same revision,
    /// avoiding a second decode of large model catalogs on `hello` or `shell` replies.
    static func readReply<T: Decodable & Sendable>(_ data: Data, as type: T.Type, reusing catalog: ModelCatalogCache) async throws -> T {
        guard data.count <= maximumFrameBytes else { throw ClientError.invalidProtocol }
        guard let held = catalog.held else {
            return try JSONDecoder().decode(ReplyValue<T>.self, from: data).value
        }
        let decoder = JSONDecoder()
        decoder.userInfo[Wire.skipCarriedModelsKey] = held.revision
        let decoded = try decoder.decode(ReplyValue<T>.self, from: data).value
        if let shell = decoded as? Shell, let restored = catalog.whole(shell) as? T { return restored }
        if let hello = decoded as? Hello, let restored = catalog.whole(hello) as? T { return restored }
        return decoded
    }

    /// Fast zero-allocation envelope check for standard `{"v":1,"id":"...","ok":true,"result":...}` replies that do
    /// not carry a model catalog revision. Returns `nil` for events, refusals, catalog replies, escaped IDs, or any
    /// non-canonical key order so `JSONDecoder` handles them identically.
    private static func fastNonCatalogReplyID(_ data: Data) -> String? {
        // Needle: "modelsRevision" (16 bytes)
        let needle: [UInt8] = [0x22, 0x6D, 0x6F, 0x64, 0x65, 0x6C, 0x73, 0x52, 0x65, 0x76, 0x69, 0x73, 0x69, 0x6F, 0x6E, 0x22]
        return data.withUnsafeBytes { raw -> String? in
            guard let base = raw.bindMemory(to: UInt8.self).baseAddress else { return nil }
            let n = raw.count
            guard n >= 30 else { return nil }

            @inline(__always) func isWS(_ b: UInt8) -> Bool { b == 0x20 || b == 0x09 || b == 0x0A || b == 0x0D }
            @inline(__always) func skipWS(_ i: inout Int) { while i < n && isWS(base[i]) { i += 1 } }
            @inline(__always) func matchLiteral(_ i: inout Int, _ bytes: StaticString) -> Bool {
                let len = bytes.utf8CodeUnitCount
                guard i + len <= n else { return false }
                let ptr = bytes.utf8Start
                for k in 0..<len { if base[i + k] != ptr[k] { return false } }
                i += len
                return true
            }

            var i = 0
            skipWS(&i)
            guard i < n && base[i] == 0x7B else { return nil } // '{'
            i += 1; skipWS(&i)
            guard matchLiteral(&i, "\"v\"") else { return nil }
            skipWS(&i); guard i < n && base[i] == 0x3A else { return nil }; i += 1; skipWS(&i)
            guard i < n && base[i] == 0x31 else { return nil }; i += 1; skipWS(&i)
            guard i < n && base[i] == 0x2C else { return nil }; i += 1; skipWS(&i)

            guard matchLiteral(&i, "\"id\"") else { return nil }
            skipWS(&i); guard i < n && base[i] == 0x3A else { return nil }; i += 1; skipWS(&i)
            guard i < n && base[i] == 0x22 else { return nil }; i += 1
            let idStart = i
            while i < n {
                let b = base[i]
                if b == 0x22 { break }
                if b == 0x5C || b < 0x20 || b >= 0x80 { return nil } // escaped, control, or non-ASCII -> fallback
                i += 1
            }
            guard i < n && base[i] == 0x22 else { return nil }
            let idEnd = i
            i += 1; skipWS(&i)
            guard i < n && base[i] == 0x2C else { return nil }; i += 1; skipWS(&i)

            guard matchLiteral(&i, "\"ok\"") else { return nil }
            skipWS(&i); guard i < n && base[i] == 0x3A else { return nil }; i += 1; skipWS(&i)
            guard matchLiteral(&i, "true") else { return nil }
            skipWS(&i); guard i < n && base[i] == 0x2C else { return nil }; i += 1; skipWS(&i)

            guard matchLiteral(&i, "\"result\"") else { return nil }
            skipWS(&i); guard i < n && base[i] == 0x3A else { return nil }; i += 1; skipWS(&i)
            guard i < n else { return nil }

            // If result mentions "modelsRevision", fall back so ReplyCatalog decodes it in socket order.
            let resultStart = i
            if n - resultStart >= needle.count {
                let found = needle.withUnsafeBytes { needleRaw -> Bool in
                    guard let needleBase = needleRaw.baseAddress else { return false }
                    return memmem(base + resultStart, n - resultStart, needleBase, needle.count) != nil
                }
                if found { return nil }
            }

            // Skip balanced JSON value for `result` and confirm `}` sits at EOF (no trailing keys such as `event`).
            var depth = 0
            var inString = false
            var escaped = false
            let firstResultByte = base[i]
            if firstResultByte == 0x7B || firstResultByte == 0x5B { // '{' or '['
                while i < n {
                    let b = base[i]
                    if inString {
                        if escaped { escaped = false }
                        else if b == 0x5C { escaped = true }
                        else if b == 0x22 { inString = false }
                        else if b < 0x20 { return nil }
                    } else {
                        if b == 0x22 { inString = true }
                        else if b == 0x7B || b == 0x5B { depth += 1 }
                        else if b == 0x7D || b == 0x5D {
                            depth -= 1
                            if depth == 0 { i += 1; break }
                        }
                    }
                    i += 1
                }
                guard depth == 0 && !inString else { return nil }
            } else if firstResultByte == 0x22 { // string
                i += 1
                while i < n {
                    let b = base[i]
                    if escaped { escaped = false }
                    else if b == 0x5C { escaped = true }
                    else if b == 0x22 { i += 1; break }
                    else if b < 0x20 { return nil }
                    i += 1
                }
                guard i <= n && base[i - 1] == 0x22 && !escaped else { return nil }
            } else if matchLiteral(&i, "null") || matchLiteral(&i, "true") || matchLiteral(&i, "false") {
                // Valid JSON literal primitive.
            } else {
                // Numbers and any invalid primitive tokens fall back to JSONDecoder for strict RFC 8259 validation.
                return nil
            }

            skipWS(&i)
            guard i < n && base[i] == 0x7D else { return nil } // closing '}'
            i += 1
            skipWS(&i)
            guard i == n else { return nil }

            return String(decoding: UnsafeBufferPointer(start: base + idStart, count: idEnd - idStart), as: UTF8.self)
        }
    }
}
