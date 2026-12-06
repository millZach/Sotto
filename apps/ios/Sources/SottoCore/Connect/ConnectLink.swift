import Foundation

/// A Connect link as the phone reads it (ADR-0224, decision 5): what pairs it with a computer over Sotto Connect, from a
/// QR code or a pasted link,
///
///     sotto://connect#v=1&relay=…&id=…&key=…&link=…&secret=…&code=…
///
/// The desktop's `src/main/connect/link.ts` writes it, and both pass `tests/fixtures/connect/link-vectors.json`. A link
/// with any part missing, repeated, malformed, unknown or out of order is refused, naming the part.
public struct ConnectLink: Equatable, Sendable {
    /// The relay's https origin, such as `https://connect.saysotto.com`.
    public let relayAddress: String
    public let relayID: Data
    /// The public key of the handshake half of the computer's Connect key, which the phone pins.
    public let handshakeKey: Data
    /// Names this link in the phone's first pairing message, so the computer knows which secret to try.
    public let linkID: Data
    /// The one-time secret, the IKpsk2 pre-shared key.
    public let secret: Data
    /// The pairing code the phone redeems with `pair` once the handshake has passed.
    public let code: String

    public static let prefix = "sotto://connect#"
    static let version = "1"
    static let relayIDLength = 16
    static let linkIDLength = 16
    /// Longer than any real origin, as the desktop's `relayOrigin` holds it.
    static let maxRelayAddressLength = 300
}

/// A part of a Connect link, as a refusal names it; `link` is the link as a whole.
public enum ConnectLinkPart: String, Sendable {
    case link, version
    case relayAddress = "relay address"
    case relayID = "relay ID"
    case computerKey = "computer key"
    case linkID = "link ID"
    case secret
    case pairingCode = "pairing code"
}

/// Why a Connect link was refused, and which part. The app words it; every refusal asks for a new link.
public struct ConnectLinkError: Error, Equatable, Sendable {
    public enum Reason: Sendable {
        case notALink, unknownPart, outOfOrder, repeated, missing, otherVersion, damaged
    }
    public let part: ConnectLinkPart
    public let reason: Reason
}

extension ConnectLink {
    /// The parameters in the order a link writes them, and the part each one is.
    private static let parts: [(name: String, part: ConnectLinkPart)] = [
        ("v", .version), ("relay", .relayAddress), ("id", .relayID), ("key", .computerKey), ("link", .linkID), ("secret", .secret), ("code", .pairingCode),
    ]

    /// Reads a Connect link, or refuses it naming the part that is wrong.
    public init(reading text: String) throws {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard trimmed.hasPrefix(Self.prefix) else { throw ConnectLinkError(part: .link, reason: .notALink) }
        var values: [String: String] = [:]
        var last = -1
        for pair in trimmed.dropFirst(Self.prefix.count).split(separator: "&", omittingEmptySubsequences: false) {
            let name = pair.firstIndex(of: "=").map { String(pair[..<$0]) } ?? String(pair)
            guard let place = Self.parts.firstIndex(where: { $0.name == name }) else { throw ConnectLinkError(part: .link, reason: .unknownPart) }
            let part = Self.parts[place].part
            guard values[name] == nil else { throw ConnectLinkError(part: part, reason: .repeated) }
            guard place > last else { throw ConnectLinkError(part: .link, reason: .outOfOrder) }
            last = place
            values[name] = pair.firstIndex(of: "=").map { String(pair[pair.index(after: $0)...]) } ?? ""
        }
        func value(_ name: String, _ part: ConnectLinkPart) throws -> String {
            guard let found = values[name], !found.isEmpty else { throw ConnectLinkError(part: part, reason: .missing) }
            return found
        }

        guard try value("v", .version) == Self.version else { throw ConnectLinkError(part: .version, reason: .otherVersion) }
        let encodedRelay = try value("relay", .relayAddress)
        guard let relay = encodedRelay.removingPercentEncoding, Self.isRelayOrigin(relay),
              Self.encodeURIComponent(relay) == encodedRelay else { throw ConnectLinkError(part: .relayAddress, reason: .damaged) }
        let relayID = try Self.base64URL(value("id", .relayID), length: Self.relayIDLength, part: .relayID)
        let key = try Self.base64URL(value("key", .computerKey), length: NoiseLimits.keyLength, part: .computerKey)
        guard ConnectKeys.isUsableX25519PublicKey(key) else { throw ConnectLinkError(part: .computerKey, reason: .damaged) }
        let linkID = try Self.base64URL(value("link", .linkID), length: Self.linkIDLength, part: .linkID)
        let secret = try Self.base64URL(value("secret", .secret), length: NoiseLimits.keyLength, part: .secret)
        let code = try value("code", .pairingCode)
        guard code.count == PairingCode.length, code.allSatisfy({ PairingCode.alphabet.contains($0) }) else { throw ConnectLinkError(part: .pairingCode, reason: .damaged) }
        self.init(relayAddress: relay, relayID: relayID, handshakeKey: key, linkID: linkID, secret: secret, code: code)
    }

    /// Base64url without padding, in its one spelling.
    private static func base64URL(_ text: String, length: Int, part: ConnectLinkPart) throws -> Data {
        let alphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_")
        var base64 = text.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard text.allSatisfy({ alphabet.contains($0) }), let bytes = Data(base64Encoded: base64), bytes.count == length,
              Self.base64URLText(bytes) == text else { throw ConnectLinkError(part: part, reason: .damaged) }
        return bytes
    }

    static func base64URLText(_ bytes: Data) -> String {
        bytes.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
    }

    /// What JavaScript's `encodeURIComponent` leaves alone.
    private static let uriComponent = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_.!~*'()")

    static func encodeURIComponent(_ text: String) -> String {
        text.addingPercentEncoding(withAllowedCharacters: uriComponent) ?? ""
    }

    /// An https origin as the desktop writes one: lower-case host labels or a bracketed IPv6 address, then a port only
    /// when it is not 443, with no leading zero. The desktop writes only origins in that form.
    static func isRelayOrigin(_ text: String) -> Bool {
        guard text.count <= maxRelayAddressLength, text.hasPrefix("https://") else { return false }
        let rest = String(text.dropFirst("https://".count))
        let label = "[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?"
        let shape = "^(\(label)(\\.\(label))*\\.?|\\[[0-9a-f:.]+\\])(:[1-9][0-9]{0,4})?$"
        guard rest.range(of: shape, options: .regularExpression) != nil else { return false }
        if let colon = rest.lastIndex(of: ":"), !rest.hasSuffix("]"), let port = Int(rest[rest.index(after: colon)...]) {
            return port <= 65_535 && port != 443
        }
        return true
    }
}
