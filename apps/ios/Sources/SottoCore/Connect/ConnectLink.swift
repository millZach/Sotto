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
    /// Show the host with its port, just as the validated link spells it.
    public var relayDisplayHost: String { String(relayAddress.dropFirst(Self.relayPrefix.count)) }
    public let relayID: Data
    /// The public key of the handshake half of the computer's Connect key, which the phone pins.
    public let handshakeKey: Data
    /// Names this link in the phone's first pairing message, so the computer knows which secret to try.
    public let linkID: Data
    /// The one-time secret, the IKpsk2 pre-shared key.
    public let secret: Data
    /// The pairing code the phone redeems with `pair` once the handshake has passed.
    public let code: String

    public static let scheme = "sotto"
    public static let prefix = scheme + "://connect#"
    private static let relayPrefix = "https://"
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
    case connectKey = "Connect key"
    case linkID = "link ID"
    case secret
    case pairingCode = "pairing code"
}

/// Why a Connect link was refused, and which part. The app words it as the desktop's `link.ts` does: a link cut off
/// asks for the whole link to be copied again, another version asks for Sotto to be updated, and the rest ask for a
/// new link.
public struct ConnectLinkError: Error, Equatable, Sendable {
    public enum Reason: String, Sendable {
        case notALink, unknownPart, cutOff, outOfOrder, repeated, missing, empty, otherVersion, notAnHTTPSAddress, damaged, cannotBeUsed
    }
    public let part: ConnectLinkPart
    public let reason: Reason
}

extension ConnectLink {
    /// The parameters in the order a link writes them, and the part each one is.
    private static let parts: [(name: String, part: ConnectLinkPart)] = [
        ("v", .version), ("relay", .relayAddress), ("id", .relayID), ("key", .connectKey), ("link", .linkID), ("secret", .secret), ("code", .pairingCode),
    ]

    /// Reads a Connect link, or refuses it naming the part that is wrong. The link is read as Unicode scalars, the way
    /// the desktop reads code units: Swift's `String` and `Character` compare by canonical equivalence, so the Kelvin
    /// sign would otherwise pass for a `K`, and a link would have more than one spelling.
    public init(reading text: String) throws {
        let scalars = Array(text.unicodeScalars)
        let start = scalars.firstIndex { !Self.javaScriptWhitespace.contains($0) } ?? scalars.endIndex
        let end = scalars.lastIndex { !Self.javaScriptWhitespace.contains($0) }.map { $0 + 1 } ?? start
        let link = Array(scalars[start..<end])
        let prefix = Array(Self.prefix.unicodeScalars)
        guard link.starts(with: prefix) else { throw ConnectLinkError(part: .link, reason: .notALink) }
        let pairs = link[prefix.count...].split(separator: "&", omittingEmptySubsequences: false)
        func required(_ part: ConnectLinkPart, _ found: String.UnicodeScalarView?) throws -> String.UnicodeScalarView {
            guard let found else { throw ConnectLinkError(part: part, reason: .missing) }
            guard !found.isEmpty else { throw ConnectLinkError(part: part, reason: .empty) }
            return found
        }
        // Another version may use different parts or put them in a different order.
        let version = pairs.first { $0.elementsEqual("v".unicodeScalars) || $0.starts(with: "v=".unicodeScalars) }
        let number = version.map { String.UnicodeScalarView($0.dropFirst(2)) }
        guard try required(.version, number).elementsEqual(Self.version.unicodeScalars) else { throw ConnectLinkError(part: .version, reason: .otherVersion) }

        var values: [Int: String.UnicodeScalarView] = [:]
        var last = -1
        for (index, pair) in pairs.enumerated() {
            let equals = pair.firstIndex(of: "=")
            let name = pair[..<(equals ?? pair.endIndex)]
            guard let place = Self.parts.firstIndex(where: { $0.name.unicodeScalars.elementsEqual(name) }) else {
                // A link cut off inside the next part's name, or just before it, as a short copy leaves it, names that part.
                if equals == nil, index == pairs.count - 1, last + 1 < Self.parts.count, Self.parts[last + 1].name.unicodeScalars.starts(with: name) {
                    throw ConnectLinkError(part: Self.parts[last + 1].part, reason: .cutOff)
                }
                throw ConnectLinkError(part: .link, reason: .unknownPart)
            }
            guard values[place] == nil else { throw ConnectLinkError(part: Self.parts[place].part, reason: .repeated) }
            guard place > last else { throw ConnectLinkError(part: .link, reason: .outOfOrder) }
            last = place
            values[place] = String.UnicodeScalarView(equals.map { pair[pair.index(after: $0)...] } ?? [])
        }
        func value(_ part: ConnectLinkPart) throws -> String.UnicodeScalarView {
            let place = Self.parts.firstIndex { $0.part == part }!
            return try required(part, values[place])
        }

        let encodedRelay = String(try value(.relayAddress))
        guard let relay = encodedRelay.removingPercentEncoding else {
            throw ConnectLinkError(part: .relayAddress, reason: .notAnHTTPSAddress)
        }
        guard Self.isRelayOrigin(relay) else {
            throw ConnectLinkError(part: .relayAddress, reason: Self.isHTTPSOrigin(relay) ? .damaged : .notAnHTTPSAddress)
        }
        guard Self.encodeURIComponent(relay).unicodeScalars.elementsEqual(encodedRelay.unicodeScalars) else {
            throw ConnectLinkError(part: .relayAddress, reason: .damaged)
        }
        // Each binary part is checked in the desktop's order, and the Connect key's use after them all, so a link
        // with two damaged parts names the same one on both.
        func binary(_ part: ConnectLinkPart, length: Int) throws -> Data { try Self.base64URL(value(part), length: length, part: part) }
        let relayID = try binary(.relayID, length: Self.relayIDLength)
        let key = try binary(.connectKey, length: NoiseLimits.keyLength)
        let linkID = try binary(.linkID, length: Self.linkIDLength)
        let secret = try binary(.secret, length: NoiseLimits.keyLength)
        guard ConnectKeys.isUsableX25519PublicKey(key) else { throw ConnectLinkError(part: .connectKey, reason: .cannotBeUsed) }
        let code = try value(.pairingCode)
        guard code.count == PairingCode.length, code.allSatisfy({ $0.isASCII && PairingCode.alphabet.contains(Character($0)) }) else {
            throw ConnectLinkError(part: .pairingCode, reason: .damaged)
        }
        self.init(relayAddress: relay, relayID: relayID, handshakeKey: key, linkID: linkID, secret: secret, code: String(code))
    }

    /// What JavaScript's `trim()` removes, which is what the desktop trims from a pasted link: Foundation's whitespace
    /// differs, keeping a byte order mark and taking U+0085.
    private static let javaScriptWhitespace: Set<Unicode.Scalar> = {
        let points: [UInt32] = [0x09, 0x0A, 0x0B, 0x0C, 0x0D, 0x20, 0xA0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF] + Array(0x2000...0x200A)
        return Set(points.compactMap { Unicode.Scalar($0) })
    }()

    private static let base64URLAlphabet = Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_".unicodeScalars)

    /// Base64url without padding, in its one spelling.
    private static func base64URL(_ text: String.UnicodeScalarView, length: Int, part: ConnectLinkPart) throws -> Data {
        // Only ASCII from here, so `String` comparisons below are byte comparisons.
        guard text.allSatisfy({ base64URLAlphabet.contains($0) }) else { throw ConnectLinkError(part: part, reason: .damaged) }
        let encoded = String(text)
        var base64 = encoded.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
        base64 += String(repeating: "=", count: (4 - base64.count % 4) % 4)
        guard let bytes = Data(base64Encoded: base64), bytes.count == length, base64URLText(bytes) == encoded else {
            throw ConnectLinkError(part: part, reason: .damaged)
        }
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

    /// The ASCII a host keeps in its spelling when the desktop reads it as a URL. Upper case and the rest are rewritten
    /// or refused there, so here they are refused.
    private static let hostCharacters = Set("!\"$&'()*+,-.0123456789;=_`abcdefghijklmnopqrstuvwxyz{}~".unicodeScalars)

    /// For a refused spelling, would the desktop still get an https origin after rewriting it?
    private static func isHTTPSOrigin(_ text: String) -> Bool {
        guard text.utf16.count <= maxRelayAddressLength,
              text.range(of: #"^https://[^/?#@\\\s]+/?$"#, options: [.regularExpression, .caseInsensitive]) != nil,
              let url = URL(string: text), let host = url.host(percentEncoded: false)?.lowercased() else { return false }
        let port = url.port ?? 443
        guard (1...65_535).contains(port) else { return false }
        if host.hasPrefix("["), host.hasSuffix("]") { return canonicalIPv6(host.dropFirst().dropLast()) != nil }
        // The URL standard drops a final dot on an IPv4 address before checking the host.
        if endsInNumber(host[...]) {
            var address = in_addr()
            return inet_aton(host.hasSuffix(".") ? String(host.dropLast()) : host, &address) == 1
        }
        return isRelayOrigin("https://\(host)" + (port == 443 ? "" : ":\(port)"))
    }

    /// Whether the desktop's `relayOrigin` would give back this text unchanged: an https origin that the URL standard
    /// (which Node follows) writes the same way it reads. The desktop writes only such origins, so a link whose relay
    /// address is spelled any other way was not written by Sotto.
    /// Both readers run the same Punycode decode check. Swift does no further IDNA checks.
    /// Node's URL parser runs extra checks that vary by version. Swift can accept `xn--a.example`,
    /// which some Node versions refuse. No link Sotto writes has such a label.
    static func isRelayOrigin(_ text: String) -> Bool {
        let scalars = text.unicodeScalars
        guard scalars.count <= maxRelayAddressLength, scalars.allSatisfy(\.isASCII), text.hasPrefix(relayPrefix) else { return false }
        let rest = text.dropFirst(relayPrefix.count)
        let port: Substring
        if rest.hasPrefix("[") {
            guard let close = rest.firstIndex(of: "]") else { return false }
            let address = rest[rest.index(after: rest.startIndex)..<close]
            guard !address.isEmpty, address.allSatisfy({ "0123456789abcdef:".contains($0) }), canonicalIPv6(address) == String(address) else { return false }
            port = rest[rest.index(after: close)...]
        } else {
            let host = rest.prefix(while: { $0 != ":" })
            guard !host.isEmpty, !host.hasSuffix("."), host.unicodeScalars.allSatisfy({ hostCharacters.contains($0) }) else { return false }
            for label in host.split(separator: ".") where label.hasPrefix("xn--") {
                guard isPunycode(label.dropFirst(4)) else { return false }
            }
            // A host ending in a number is an IPv4 address to the URL standard, rewritten in dotted decimal.
            if endsInNumber(host), !isCanonicalIPv4(host) { return false }
            port = rest[host.endIndex...]
        }
        guard !port.isEmpty else { return true }
        // The URL standard drops 443 for https and leading zeros, so either would be a second spelling.
        guard port.range(of: "^:[1-9][0-9]{0,4}$", options: .regularExpression) != nil, let number = Int(port.dropFirst()) else { return false }
        return number <= 65_535 && number != 443
    }

    /// RFC 3492, sections 6.1 and 6.2. To check the scalars we need only the output count, not the decoded label.
    private static func isPunycode(_ text: Substring) -> Bool {
        let base = 36, tMin = 1, tMax = 26, skew = 38, damp = 700, initialBias = 72, initialN = 128
        let digits = Array("abcdefghijklmnopqrstuvwxyz0123456789")
        var count = text.lastIndex(of: "-").map { text[..<$0].count } ?? 0
        var input = text.dropFirst(count == 0 ? 0 : count + 1)
        guard !input.isEmpty else { return false }
        var n = initialN, i = 0, bias = initialBias
        while !input.isEmpty {
            let old = i
            var weight = 1, k = base
            while true {
                guard let next = input.popFirst(), let digit = digits.firstIndex(of: next) else { return false }
                i += digit * weight
                // A larger index cannot give a Unicode scalar. This also bounds the next weight.
                guard i / (count + 1) <= 0x10FFFF - n else { return false }
                let threshold = min(tMax, max(tMin, k - bias))
                if digit < threshold { break }
                weight *= base - threshold
                k += base
            }
            count += 1
            var delta = (i - old) / (old == 0 ? damp : 2)
            delta += delta / count
            bias = 0
            while delta > (base - tMin) * tMax / 2 { delta /= base - tMin; bias += base }
            bias += (base - tMin + 1) * delta / (delta + skew)
            n += i / count
            guard Unicode.Scalar(n) != nil else { return false }
            i = i % count + 1
        }
        return true
    }

    /// The URL standard's "ends in a number": the last label, after one trailing dot, is decimal digits or `0x` hex.
    private static func endsInNumber(_ host: Substring) -> Bool {
        var labels = host.split(separator: ".", omittingEmptySubsequences: false)
        if labels.last == "" {
            if labels.count == 1 { return false }
            labels.removeLast()
        }
        guard let last = labels.last else { return false }
        if !last.isEmpty, last.allSatisfy({ ("0"..."9").contains($0) }) { return true }
        return last.hasPrefix("0x") && last.dropFirst(2).allSatisfy(\.isHexDigit)
    }

    /// Four decimal numbers up to 255, without leading zeros: the only IPv4 spelling the URL standard writes.
    private static func isCanonicalIPv4(_ host: Substring) -> Bool {
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        return parts.count == 4 && parts.allSatisfy { part in
            guard let number = Int(part), number <= 255, part.allSatisfy({ ("0"..."9").contains($0) }) else { return false }
            return part == "0" || !part.hasPrefix("0")
        }
    }

    /// An IPv6 address as the URL standard writes it: lower-case pieces without leading zeros, and the first longest run
    /// of two or more zero pieces as `::`. Nil when it is not an IPv6 address.
    static func canonicalIPv6(_ text: Substring) -> String? {
        var address = in6_addr()
        guard inet_pton(AF_INET6, String(text), &address) == 1 else { return nil }
        let bytes = withUnsafeBytes(of: &address) { Array($0) }
        let pieces = (0..<8).map { UInt16(bytes[2 * $0]) << 8 | UInt16(bytes[2 * $0 + 1]) }
        var compress: Int?
        var longest = 1
        var index = 0
        while index < 8 {
            guard pieces[index] == 0 else { index += 1; continue }
            var end = index
            while end < 8, pieces[end] == 0 { end += 1 }
            if end - index > longest { compress = index; longest = end - index }
            index = end
        }
        var out = ""
        var ignoreZero = false
        for (index, piece) in pieces.enumerated() {
            if ignoreZero, piece == 0 { continue }
            ignoreZero = false
            if index == compress {
                out += index == 0 ? "::" : ":"
                ignoreZero = true
                continue
            }
            out += String(piece, radix: 16)
            if index != 7 { out += ":" }
        }
        return out
    }
}
