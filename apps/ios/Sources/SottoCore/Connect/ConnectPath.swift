import CryptoKit
import Foundation

/// The lasting part of a Connect pairing, inside the computer's Keychain item. Never save the link,
/// its code, its ID or its one-time secret.
public struct ConnectPairing: Codable, Equatable, Sendable {
    public let relayAddress: String
    public let relayID: Data
    let handshakeKey: Data
    let phoneKey: Data

    init(link: ConnectLink, phoneKey: Data = Curve25519.KeyAgreement.PrivateKey().rawRepresentation) {
        relayAddress = link.relayAddress
        relayID = link.relayID
        handshakeKey = link.handshakeKey
        self.phoneKey = phoneKey
    }

    /// A new link can give the same computer a different Connect relay.
    public func matches(_ link: ConnectLink) -> Bool {
        relayID == link.relayID && handshakeKey == link.handshakeKey
    }

    func socketURL() throws -> URL {
        guard ConnectLink.isRelayOrigin(relayAddress), relayID.count == ConnectLink.relayIDLength,
              phoneKey.count == NoiseLimits.keyLength, ConnectKeys.isUsableX25519PublicKey(handshakeKey),
              let url = URL(string: "wss:" + relayAddress.dropFirst("https:".count) + "/v1/relay/" + ConnectLink.base64URLText(relayID) + "/phone")
        else { throw ClientError.invalidHost }
        return url
    }
}

extension SavedComputer {
    /// Only the address changes. Prove the saved pairing there before replacing its Keychain item.
    public func updatingRelay(from link: ConnectLink, verify: (ConnectPairing, Pairing) async throws -> Void) async throws -> SavedComputer {
        guard let connect, connect.matches(link) else { throw ClientError.invalidIdentity }
        let moved = ConnectPairing(link: link, phoneKey: connect.phoneKey)
        try await verify(moved, pairing)
        return SavedComputer(address: address, pairing: pairing, reportedName: reportedName, localName: localName, connect: moved)
    }
}

extension HostFinder {
    /// Every new connection starts here, including a return to the foreground. Only failure to find
    /// a running Sotto on the tailnet allows the second path. A refusal is still a refusal.
    public static func path(to saved: HostEndpoint, fallback: ConnectPairing?,
                            check: (HostEndpoint) async throws -> Void) async throws -> HostEndpoint {
        if saved.connect != nil { return saved }
        do { return try await reconnect(saved, check: check).endpoint }
        catch {
            try Task.checkCancellation()
            guard let fallback else { throw error }
            switch error as? ClientError {
            case .hostUnreachable?, .notASottoHost?, .sottoNotRunning?: return try HostEndpoint(connect: fallback)
            default: throw error
            }
        }
    }
}
