import Compression
import Foundation

/// Sotto Connect's records (ADR-0224, decision 4), as the desktop's `src/main/connect/records.ts` makes them. Each record
/// is one Noise transport message. Inside the seal it is
///
///     flags (1 byte) | stream (4 bytes, big-endian) | body
///
/// where flag 0x01 says the record ends its message and 0x02 says its body is raw deflate. A longer message is cut across
/// records of its stream, in order, and joined on arrival; every record but a message's last carries a full body.
/// Stream 0 carries the calls; each socket is its own stream. Any error ends the connection.
///
/// A body is deflated on its own, only when that makes it smaller, and never when it may carry a pairing code, a token
/// or a session: `pair`, `session` and `revoke` on stream 0, and every phone record on a socket stream.
public enum RecordLimits {
    public static let controlStream: UInt32 = 0
    /// The largest message a stream carries, the same as a host protocol frame.
    public static let maxMessage = Wire.maximumFrameBytes
    static let headerLength = 5
    /// The most a record's body holds, raw or deflated, so a sealed record is at most one Noise message.
    public static let maxBody = NoiseLimits.maxPlaintext - headerLength
    static let endsMessage: UInt8 = 0x01
    static let deflated: UInt8 = 0x02
}

/// Which end wrote a record: the phone starts each connection, the computer answers.
public enum ConnectEnd: Sendable {
    case phone, computer
}

/// The calls stream 0 carries.
public enum ControlCall: String, Sendable {
    case health, pair, session, revoke
}

/// Why records were refused. Any of them ends the connection; the app says so in its own words.
public enum RecordError: Error, Equatable, Sendable {
    /// Stream 0 names its call, and only stream 0 does.
    case callOnWrongStream
    case tooLong
    case tooShort
    case unknownFlags
    /// A record that may carry a session came compressed.
    case compressedSession
    /// A record that does not end its message was not full.
    case notFull
    case tooManyHalfRead
    case truncatedMessage
    case didNotInflate
    /// A record did not open: Noise refused it.
    case didNotOpen(NoiseError)
    case alreadyFailed
}

/// Whether a message may be deflated: never when it may carry a pairing code, a token or a session.
public func mayDeflate(from end: ConnectEnd, stream: UInt32, call: ControlCall? = nil) -> Bool {
    if stream == RecordLimits.controlStream { return call == .health }
    return end == .computer
}

/// Cuts this end's messages into records and seals them.
public final class RecordWriter {
    private let send: NoiseSender
    private let end: ConnectEnd

    public init(send: NoiseSender, from end: ConnectEnd) {
        self.send = send
        self.end = end
    }

    /// The sealed records for one message. Each is sealed with the next nonce, so they must be sent in this order and
    /// before anything else this writer seals.
    public func write(stream: UInt32, message: Data, call: ControlCall? = nil) throws -> [Data] {
        guard (stream == RecordLimits.controlStream) == (call != nil) else { throw RecordError.callOnWrongStream }
        guard message.count <= RecordLimits.maxMessage else { throw RecordError.tooLong }
        let bytes = Data(message)
        let deflate = mayDeflate(from: end, stream: stream, call: call)
        var records: [Data] = []
        var start = 0
        repeat {
            let chunk = bytes.subdata(in: start..<min(start + RecordLimits.maxBody, bytes.count))
            start += chunk.count
            let packed = deflate ? deflatedIfSmaller(chunk) : nil
            var header = Data([(start >= bytes.count ? RecordLimits.endsMessage : 0) | (packed != nil ? RecordLimits.deflated : 0)])
            withUnsafeBytes(of: stream.bigEndian) { header.append(contentsOf: $0) }
            records.append(try send.encrypt(header + (packed ?? chunk)))
        } while start < bytes.count
        return records
    }
}

/// A whole message read from one stream.
public struct StreamMessage: Equatable, Sendable {
    public let stream: UInt32
    public let message: Data
    /// Whether any of its records came deflated. On stream 0 only the call says whether that was allowed, so whatever
    /// reads the call refuses a deflated `pair`, `session` or `revoke`.
    public let deflated: Bool
}

/// Opens the other end's records and joins each stream's messages. `from` is the end that wrote them, so a deflated
/// record on a phone's socket stream is refused.
public final class RecordReader {
    private let receive: NoiseReceiver
    private let end: ConnectEnd
    /// Each stream's message still arriving: its bodies so far, their total length, and whether any came deflated.
    private var partial: [UInt32: (parts: [Data], length: Int, deflated: Bool)] = [:]
    private var buffered = 0
    private var failed = false

    public init(receive: NoiseReceiver, from end: ConnectEnd) {
        self.receive = receive
        self.end = end
    }

    /// Opens one record. Returns the message it finishes, or nil while its stream's message is still arriving. After any
    /// error the reader refuses everything, since the records that follow can no longer be trusted to line up.
    public func read(_ record: Data) throws -> StreamMessage? {
        guard !failed else { throw RecordError.alreadyFailed }
        do {
            return try open(record)
        } catch let error as NoiseError {
            failed = true
            throw RecordError.didNotOpen(error)
        } catch {
            failed = true
            throw error
        }
    }

    /// Ends the reader and reports a message cut off on any stream.
    public func finish() throws {
        failed = true
        guard partial.isEmpty else { throw RecordError.truncatedMessage }
    }

    private func open(_ record: Data) throws -> StreamMessage? {
        let plain = try receive.decrypt(record)
        guard plain.count >= RecordLimits.headerLength else { throw RecordError.tooShort }
        let bytes = [UInt8](plain.prefix(RecordLimits.headerLength))
        let flags = bytes[0]
        guard flags & ~(RecordLimits.endsMessage | RecordLimits.deflated) == 0 else { throw RecordError.unknownFlags }
        let stream = bytes[1...4].reduce(UInt32(0)) { $0 << 8 | UInt32($1) }
        let isDeflated = flags & RecordLimits.deflated != 0
        if isDeflated, stream != RecordLimits.controlStream, !mayDeflate(from: end, stream: stream) { throw RecordError.compressedSession }
        let raw = Data(plain.dropFirst(RecordLimits.headerLength))
        let body = try isDeflated ? inflated(raw) : raw

        var arriving = partial[stream] ?? (parts: [], length: 0, deflated: false)
        let length = arriving.length + body.count
        guard length <= RecordLimits.maxMessage else { throw RecordError.tooLong }
        guard buffered + body.count <= RecordLimits.maxMessage * 2 else { throw RecordError.tooManyHalfRead }
        arriving.parts.append(body)
        arriving.length = length
        arriving.deflated = arriving.deflated || isDeflated

        guard flags & RecordLimits.endsMessage != 0 else {
            // A writer fills every record but a message's last, so a short one is not ours and could pile up streams.
            guard body.count == RecordLimits.maxBody else { throw RecordError.notFull }
            partial[stream] = arriving
            buffered += body.count
            return nil
        }
        buffered -= length - body.count
        partial[stream] = nil
        return StreamMessage(stream: stream, message: arriving.parts.reduce(into: Data(capacity: length)) { $0.append($1) }, deflated: arriving.deflated)
    }
}

/// Raw deflate of one record's body, or nil when it would not be smaller. The output buffer is one byte short of the
/// input, so Compression gives up, returning 0, exactly when deflating would not help.
func deflatedIfSmaller(_ chunk: Data) -> Data? {
    guard chunk.count > 1 else { return nil }
    let capacity = chunk.count - 1
    var out = Data(count: capacity)
    let written = out.withUnsafeMutableBytes { destination in
        chunk.withUnsafeBytes { source in
            compression_encode_buffer(destination.bindMemory(to: UInt8.self).baseAddress!, capacity,
                                      source.bindMemory(to: UInt8.self).baseAddress!, chunk.count, nil, COMPRESSION_ZLIB)
        }
    }
    return written == 0 ? nil : out.prefix(written)
}

/// Inflates one record's raw deflate body, refusing a body that is malformed, unfinished, has trailing bytes or would
/// grow past a record.
func inflated(_ body: Data) throws -> Data {
    guard !body.isEmpty else { throw RecordError.didNotInflate }
    var out = Data(count: RecordLimits.maxBody + 1)
    let (status, produced) = try decodeBody(body, into: &out)
    guard status == COMPRESSION_STATUS_END, produced <= RecordLimits.maxBody else { throw RecordError.didNotInflate }

    // Apple's decoder reports trailing bytes as consumed. A deflate stream needs at least two bytes.
    // If it still ends without the last byte, that byte was trailing data.
    guard body.count > 1 else { throw RecordError.didNotInflate }
    var scratch = Data(count: out.count)
    let (shorterStatus, _) = try decodeBody(Data(body.dropLast()), into: &scratch)
    guard shorterStatus != COMPRESSION_STATUS_END else { throw RecordError.didNotInflate }
    return out.prefix(produced)
}

private func decodeBody(_ body: Data, into out: inout Data) throws -> (compression_status, Int) {
    let capacity = out.count
    let stream = UnsafeMutablePointer<compression_stream>.allocate(capacity: 1)
    defer { stream.deallocate() }
    guard compression_stream_init(stream, COMPRESSION_STREAM_DECODE, COMPRESSION_ZLIB) == COMPRESSION_STATUS_OK else { throw RecordError.didNotInflate }
    defer { compression_stream_destroy(stream) }
    return out.withUnsafeMutableBytes { destination in
        body.withUnsafeBytes { source -> (compression_status, Int) in
            stream.pointee.src_ptr = source.bindMemory(to: UInt8.self).baseAddress!
            stream.pointee.src_size = body.count
            stream.pointee.dst_ptr = destination.bindMemory(to: UInt8.self).baseAddress!
            stream.pointee.dst_size = capacity
            // Compression may stop with OK before it has used all it was given, so it is called again while it has
            // room to write and is still moving. Once the room is full the body is too large.
            var status: compression_status
            repeat {
                let (unread, room) = (stream.pointee.src_size, stream.pointee.dst_size)
                status = compression_stream_process(stream, Int32(COMPRESSION_STREAM_FINALIZE.rawValue))
                if stream.pointee.src_size == unread, stream.pointee.dst_size == room { break }
            } while status == COMPRESSION_STATUS_OK && stream.pointee.dst_size > 0
            return (status, capacity - stream.pointee.dst_size)
        }
    }
}
