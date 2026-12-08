import CryptoKit
import Foundation

/// Sotto Connect's two Noise handshakes on CryptoKit (ADR-0224, decision 4): `Noise_IK_25519_ChaChaPoly_SHA256` for every
/// connection after pairing and `Noise_IKpsk2_25519_ChaChaPoly_SHA256` for pairing, with the link's secret as the
/// pre-shared key. The phone is the initiator. It gives the same bytes as the desktop's `src/main/connect/noise.ts`, and
/// both pass `tests/fixtures/connect/noise-vectors.json`.
public enum NoisePattern: String, Sendable {
    case ik = "IK"
    case ikpsk2 = "IKpsk2"

    var protocolName: String { "Noise_\(rawValue)_25519_ChaChaPoly_SHA256" }
}

public enum NoiseLimits {
    /// Noise's limit on one message, handshake or transport, tag included.
    public static let maxMessage = 65_535
    static let tagLength = 16
    /// The most one transport message carries once its tag is added.
    public static let maxPlaintext = maxMessage - tagLength
    public static let keyLength = 32
    /// Each direction rekeys after this many records it sends, counted the same on both ends and never by the clock.
    public static let rekeyEvery: UInt64 = 1 << 20
}

/// Why a handshake or a record failed. Any of them ends the connection; the app says so in its own words.
public enum NoiseError: Error, Equatable, Sendable {
    /// A key, pre-shared key or message is not the length it must be.
    case wrongLength
    /// A public key no handshake can use: low order, or not written canonically.
    case unusableKey
    /// A message or record is longer than Noise allows.
    case tooLong
    /// A handshake message arrived, or was written, out of turn.
    case outOfTurn
    /// IKpsk2 needs its pre-shared key, and IK takes none; the initiator needs the responder's static key, and the
    /// responder learns the initiator's from its first message.
    case wrongKeys
    case notFinished
    case alreadySplit
    case alreadyFailed
    /// A sealed message did not open: the wrong key, or changed on the way. Nothing in it was read.
    case didNotOpen
    /// This direction has used every nonce.
    case noncesUsed
}

/* ---------- primitives ---------- */

func sha256(_ parts: Data...) -> Data {
    var hash = SHA256()
    for part in parts { hash.update(data: part) }
    return Data(hash.finalize())
}

func hmacSHA256(_ key: Data, _ parts: Data...) -> Data {
    var code = HMAC<SHA256>(key: SymmetricKey(data: key))
    for part in parts { code.update(data: part) }
    return Data(code.finalize())
}

/// Noise's HKDF: three 32-byte outputs from the chaining key and the input.
func noiseHKDF(_ chainingKey: Data, _ input: Data) -> (Data, Data, Data) {
    let temp = hmacSHA256(chainingKey, input)
    let one = hmacSHA256(temp, Data([1]))
    let two = hmacSHA256(temp, one, Data([2]))
    let three = hmacSHA256(temp, two, Data([3]))
    return (one, two, three)
}

/// ChaChaPoly's 96-bit nonce as Noise writes it: four zero bytes, then the counter little-endian.
func noiseNonce(_ n: UInt64) throws -> ChaChaPoly.Nonce {
    var bytes = Data(count: 4)
    withUnsafeBytes(of: n.littleEndian) { bytes.append(contentsOf: $0) }
    return try ChaChaPoly.Nonce(data: bytes)
}

func noiseSeal(_ key: Data, _ n: UInt64, _ ad: Data, _ plaintext: Data) throws -> Data {
    let box = try ChaChaPoly.seal(plaintext, using: SymmetricKey(data: key), nonce: noiseNonce(n), authenticating: ad)
    // A new Data indexed from zero: `box.ciphertext` may be a slice of the sealed box, and `+` would keep its indices,
    // which `subdata(in: 0..<32)` on rekey would then run past.
    var sealed = Data(capacity: box.ciphertext.count + box.tag.count)
    sealed.append(box.ciphertext)
    sealed.append(box.tag)
    return sealed
}

func noiseOpen(_ key: Data, _ n: UInt64, _ ad: Data, _ ciphertext: Data) throws -> Data {
    let sealed = Data(ciphertext)
    guard sealed.count >= NoiseLimits.tagLength else { throw NoiseError.didNotOpen }
    let bodyLength = sealed.count - NoiseLimits.tagLength
    do {
        let box = try ChaChaPoly.SealedBox(nonce: noiseNonce(n), ciphertext: sealed.subdata(in: 0..<bodyLength), tag: sealed.subdata(in: bodyLength..<sealed.count))
        return try ChaChaPoly.open(box, using: SymmetricKey(data: key), authenticating: ad)
    } catch {
        throw NoiseError.didNotOpen
    }
}

/// X25519. A low-order public key makes the secret all zeros, which is refused, as node:crypto refuses it.
func x25519(_ privateKey: Data, _ publicKey: Data) throws -> Data {
    guard privateKey.count == NoiseLimits.keyLength, publicKey.count == NoiseLimits.keyLength else { throw NoiseError.wrongLength }
    let secret = try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey)
        .sharedSecretFromKeyAgreement(with: Curve25519.KeyAgreement.PublicKey(rawRepresentation: publicKey))
    let bytes = secret.withUnsafeBytes { Data($0) }
    guard bytes.contains(where: { $0 != 0 }) else { throw NoiseError.unusableKey }
    return bytes
}

public enum ConnectKeys {
    /// The 32-byte public key of a 32-byte X25519 private key.
    public static func x25519PublicKey(_ privateKey: Data) throws -> Data {
        guard privateKey.count == NoiseLimits.keyLength else { throw NoiseError.wrongLength }
        return try Curve25519.KeyAgreement.PrivateKey(rawRepresentation: privateKey).publicKey.rawRepresentation
    }

    /// 2^255 - 19, little-endian: a canonical X25519 public key is a number below it.
    private static let field: [UInt8] = [0xED] + Array(repeating: 0xFF, count: 30) + [0x7F]
    /// Any private key will do to try a public one: a low-order key gives an all-zero secret with every one.
    private static let probe = Data(repeating: 1, count: NoiseLimits.keyLength)

    /// Whether a public key can take part in a handshake as written: canonical, since Noise hashes the bytes as given,
    /// and not of low order. The desktop's `isUsableX25519PublicKey` says the same.
    public static func isUsableX25519PublicKey(_ publicKey: Data) -> Bool {
        let bytes = [UInt8](publicKey)
        guard bytes.count == NoiseLimits.keyLength else { return false }
        var canonical = false
        for index in stride(from: bytes.count - 1, through: 0, by: -1) where bytes[index] != field[index] {
            canonical = bytes[index] < field[index]
            break
        }
        guard canonical else { return false }
        return (try? x25519(probe, publicKey)) != nil
    }
}

/* ---------- the transport ---------- */

/// One direction of a finished handshake. Each record uses the next nonce and zero-length associated data, so a record
/// replayed, dropped or reordered fails to open. Every `NoiseLimits.rekeyEvery` records the key is replaced by Noise's
/// `Rekey()`, on the sender after sealing and on the receiver after opening, so both ends turn at the same record.
final class NoiseCipher {
    private var key: Data
    private var n: UInt64 = 0
    private let rekeyEvery: UInt64

    /// `rekeyEvery` is for tests alone; everything else uses `NoiseLimits.rekeyEvery`, which both ends must share.
    init(key: Data, rekeyEvery: UInt64 = NoiseLimits.rekeyEvery) throws {
        guard key.count == NoiseLimits.keyLength else { throw NoiseError.wrongLength }
        self.key = Data(key)
        self.rekeyEvery = rekeyEvery
    }

    var count: UInt64 { n }

    func encrypt(_ plaintext: Data) throws -> Data {
        guard plaintext.count <= NoiseLimits.maxPlaintext else { throw NoiseError.tooLong }
        guard n < UInt64.max else { throw NoiseError.noncesUsed }
        let sealed = try noiseSeal(key, n, Data(), plaintext)
        try afterRecord()
        return sealed
    }

    func decrypt(_ ciphertext: Data) throws -> Data {
        guard ciphertext.count <= NoiseLimits.maxMessage else { throw NoiseError.tooLong }
        guard n < UInt64.max else { throw NoiseError.noncesUsed }
        let opened = try noiseOpen(key, n, Data(), ciphertext)
        try afterRecord()
        return opened
    }

    private func afterRecord() throws {
        n += 1
        if n % rekeyEvery == 0 {
            // Noise's Rekey(): the new key is the old one sealing 32 zero bytes at the reserved last nonce.
            key = try noiseSeal(key, UInt64.max, Data(), Data(count: NoiseLimits.keyLength)).subdata(in: 0..<NoiseLimits.keyLength)
        }
    }
}

/// The sending direction of a transport: it can only seal.
public struct NoiseSender {
    let cipher: NoiseCipher
    public func encrypt(_ plaintext: Data) throws -> Data { try cipher.encrypt(plaintext) }
    public var count: UInt64 { cipher.count }
}

/// The receiving direction of a transport: it can only open.
public struct NoiseReceiver {
    let cipher: NoiseCipher
    public func decrypt(_ ciphertext: Data) throws -> Data { try cipher.decrypt(ciphertext) }
    public var count: UInt64 { cipher.count }
}

public struct NoiseTransport {
    public let send: NoiseSender
    public let receive: NoiseReceiver
    /// The handshake hash, the same on both ends.
    public let handshakeHash: Data
    /// The other end's static public key. Each end has proven it holds the matching private key.
    public let remoteStaticKey: Data
}

/* ---------- the handshake ---------- */

struct SymmetricState {
    private(set) var h: Data
    private var ck: Data
    private var k: Data?
    private var n: UInt64 = 0

    init(protocolName: String) {
        let name = Data(protocolName.utf8)
        h = name.count <= 32 ? name + Data(count: 32 - name.count) : sha256(name)
        ck = h
    }

    mutating func mixHash(_ data: Data) { h = sha256(h, data) }

    mutating func mixKey(_ input: Data) {
        let (chaining, key, _) = noiseHKDF(ck, input)
        ck = chaining
        k = key
        n = 0
    }

    mutating func mixKeyAndHash(_ input: Data) {
        let (chaining, hash, key) = noiseHKDF(ck, input)
        ck = chaining
        mixHash(hash)
        k = key
        n = 0
    }

    mutating func encryptAndHash(_ plaintext: Data) throws -> Data {
        var out = plaintext
        if let key = k {
            out = try noiseSeal(key, n, h, plaintext)
            n += 1
        }
        mixHash(out)
        return out
    }

    mutating func decryptAndHash(_ ciphertext: Data) throws -> Data {
        var out = ciphertext
        if let key = k {
            out = try noiseOpen(key, n, h, ciphertext)
            n += 1
        }
        mixHash(ciphertext)
        return out
    }

    func split() -> (Data, Data) {
        let (one, two, _) = noiseHKDF(ck, Data())
        return (one, two)
    }
}

/// One Noise handshake, IK or IKpsk2:
///
///     <- s
///     ...
///     -> e, es, s, ss
///     <- e, ee, se        (IKpsk2 adds psk at the end)
///
/// Two messages, the initiator's then the responder's. Any failure ends the handshake for good.
public final class NoiseHandshake {
    private let pattern: NoisePattern
    private let initiator: Bool
    private let fixedEphemeral: Data?
    private var state: SymmetricState
    private let staticPrivateKey: Data
    private let staticPublicKey: Data
    private var ephemeralPrivateKey: Data?
    private var rs: Data?
    private var re: Data?
    private var psk: Data?
    private var step = 0
    private var failed = false
    private var wasSplit = false

    /// A phone's handshake starts as the initiator, pinned to the computer's key from its Connect link.
    public convenience init(pattern: NoisePattern, initiator: Bool, prologue: Data = Data(), staticPrivateKey: Data, remoteStaticKey: Data? = nil, psk: Data? = nil) throws {
        try self.init(pattern: pattern, initiator: initiator, prologue: prologue, staticPrivateKey: staticPrivateKey, remoteStaticKey: remoteStaticKey, psk: psk, testOnlyEphemeralPrivateKey: nil)
    }

    /// `testOnlyEphemeralPrivateKey` is for published test vectors alone: reusing one breaks forward secrecy.
    init(pattern: NoisePattern, initiator: Bool, prologue: Data = Data(), staticPrivateKey: Data, remoteStaticKey: Data? = nil, psk: Data? = nil, testOnlyEphemeralPrivateKey: Data?) throws {
        if initiator, remoteStaticKey == nil { throw NoiseError.wrongKeys }
        if !initiator, remoteStaticKey != nil { throw NoiseError.wrongKeys }
        if pattern == .ik, psk != nil { throw NoiseError.wrongKeys }
        if let psk, psk.count != NoiseLimits.keyLength { throw NoiseError.wrongLength }
        if let remoteStaticKey, remoteStaticKey.count != NoiseLimits.keyLength { throw NoiseError.wrongLength }
        // Everything is copied now, so nothing the caller changes later can change this handshake.
        let publicKey = try ConnectKeys.x25519PublicKey(staticPrivateKey)
        var state = SymmetricState(protocolName: pattern.protocolName)
        state.mixHash(prologue)
        state.mixHash(remoteStaticKey ?? publicKey)
        self.pattern = pattern
        self.initiator = initiator
        self.fixedEphemeral = testOnlyEphemeralPrivateKey.map { Data($0) }
        self.staticPrivateKey = Data(staticPrivateKey)
        self.staticPublicKey = publicKey
        self.rs = remoteStaticKey.map { Data($0) }
        self.psk = psk.map { Data($0) }
        self.state = state
    }

    /// True once both messages have passed.
    public var finished: Bool { step == 2 && !failed }

    /// The initiator's static key, known to the responder once its first message has opened.
    public var remoteStaticKey: Data? { rs }

    /// The responder's way to name IKpsk2's key after reading which link the first message is for.
    public func setPSK(_ key: Data) throws {
        guard pattern == .ikpsk2 else { throw NoiseError.wrongKeys }
        guard key.count == NoiseLimits.keyLength else { throw NoiseError.wrongLength }
        guard step <= 1 else { throw NoiseError.outOfTurn }
        psk = Data(key)
    }

    public func writeMessage(_ payload: Data = Data()) throws -> Data {
        try guarded {
            guard step == (initiator ? 0 : 1) else { throw NoiseError.outOfTurn }
            let out = try step == 0 ? writeFirst(payload) : writeSecond(payload)
            guard out.count <= NoiseLimits.maxMessage else { throw NoiseError.tooLong }
            step += 1
            return out
        }
    }

    public func readMessage(_ message: Data) throws -> Data {
        try guarded {
            guard step == (initiator ? 1 : 0) else { throw NoiseError.outOfTurn }
            guard message.count <= NoiseLimits.maxMessage else { throw NoiseError.tooLong }
            let payload = try step == 0 ? readFirst(Data(message)) : readSecond(Data(message))
            step += 1
            return payload
        }
    }

    /// The two directions of the finished handshake. It can be taken once: a second pair would seal with the same keys
    /// and nonces as the first.
    public func split() throws -> NoiseTransport {
        guard finished else { throw NoiseError.notFinished }
        guard !wasSplit else { throw NoiseError.alreadySplit }
        wasSplit = true
        let (one, two) = state.split()
        let (send, receive) = initiator ? (one, two) : (two, one)
        let sender = NoiseSender(cipher: try NoiseCipher(key: send)), receiver = NoiseReceiver(cipher: try NoiseCipher(key: receive))
        return NoiseTransport(send: sender, receive: receiver, handshakeHash: state.h, remoteStaticKey: rs!)
    }

    /* -> e, es, s, ss */
    private func writeFirst(_ payload: Data) throws -> Data {
        let e = try makeEphemeral()
        var out = mixE(e)
        state.mixKey(try x25519(ephemeralPrivateKey!, rs!))
        out += try state.encryptAndHash(staticPublicKey)
        state.mixKey(try x25519(staticPrivateKey, rs!))
        out += try state.encryptAndHash(payload)
        return out
    }

    private func readFirst(_ message: Data) throws -> Data {
        let key = NoiseLimits.keyLength, sealedStatic = NoiseLimits.keyLength + NoiseLimits.tagLength
        guard message.count >= key + sealedStatic + NoiseLimits.tagLength else { throw NoiseError.wrongLength }
        re = mixE(message.subdata(in: 0..<key))
        state.mixKey(try x25519(staticPrivateKey, re!))
        let theirStatic = try state.decryptAndHash(message.subdata(in: key..<(key + sealedStatic)))
        state.mixKey(try x25519(staticPrivateKey, theirStatic))
        let payload = try state.decryptAndHash(message.subdata(in: (key + sealedStatic)..<message.count))
        // Only a message whose payload opened proves the sender holds this key, so only then is it the remote static key.
        rs = theirStatic
        return payload
    }

    /* <- e, ee, se (, psk) */
    private func writeSecond(_ payload: Data) throws -> Data {
        let e = try makeEphemeral()
        var out = mixE(e)
        state.mixKey(try x25519(ephemeralPrivateKey!, re!))
        state.mixKey(try x25519(ephemeralPrivateKey!, rs!))
        try mixPSK()
        out += try state.encryptAndHash(payload)
        return out
    }

    private func readSecond(_ message: Data) throws -> Data {
        let key = NoiseLimits.keyLength
        guard message.count >= key + NoiseLimits.tagLength else { throw NoiseError.wrongLength }
        re = mixE(message.subdata(in: 0..<key))
        state.mixKey(try x25519(ephemeralPrivateKey!, re!))
        state.mixKey(try x25519(staticPrivateKey, re!))
        try mixPSK()
        return try state.decryptAndHash(message.subdata(in: key..<message.count))
    }

    /// A new ephemeral key, or the fixed one a test vector gives; returns its public key.
    private func makeEphemeral() throws -> Data {
        let privateKey = fixedEphemeral ?? Curve25519.KeyAgreement.PrivateKey().rawRepresentation
        ephemeralPrivateKey = privateKey
        return try ConnectKeys.x25519PublicKey(privateKey)
    }

    /// The `e` token. In a psk handshake it also feeds the chaining key (Noise section 9.2).
    private func mixE(_ publicKey: Data) -> Data {
        state.mixHash(publicKey)
        if pattern == .ikpsk2 { state.mixKey(publicKey) }
        return publicKey
    }

    private func mixPSK() throws {
        guard pattern == .ikpsk2 else { return }
        guard let psk else { throw NoiseError.wrongKeys }
        state.mixKeyAndHash(psk)
    }

    private func guarded<T>(_ run: () throws -> T) throws -> T {
        guard !failed else { throw NoiseError.alreadyFailed }
        do {
            return try run()
        } catch {
            failed = true
            // Every length is checked before a key reaches CryptoKit, so what fails there is a message that did not open.
            throw (error as? NoiseError) ?? NoiseError.didNotOpen
        }
    }
}
