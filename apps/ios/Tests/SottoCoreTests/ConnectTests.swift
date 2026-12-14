import CryptoKit
import XCTest
@testable import SottoCore

/// Sotto Connect on the phone against the vectors and transcript the desktop passes (ADR-0224): the same Noise bytes,
/// the same records and the same Connect links, from `tests/fixtures/connect/`.
final class ConnectTests: XCTestCase {
    /* ---------- fixtures ---------- */

    private struct NoiseVectors: Decodable {
        struct Vector: Decodable {
            struct Message: Decodable { let payload: String; let ciphertext: String }
            let protocolName: String
            let initPrologue: String, initStatic: String, initEphemeral: String, initRemoteStatic: String
            let initPsks: [String]?
            let respPrologue: String, respStatic: String, respEphemeral: String
            let respPsks: [String]?
            let handshakeHash: String
            let messages: [Message]
        }
        let vectors: [Vector]
    }

    private struct Transcript: Decodable {
        struct Item: Decodable {
            struct Part: Decodable {
                let text: String
                let times: Int?
                // `repeat` is a Swift keyword.
                enum CodingKeys: String, CodingKey { case text, times = "repeat" }
            }
            let from: String, stream: UInt32, call: String?, parts: [Part], records: [String]
            var end: ConnectEnd { from == "phone" ? .phone : .computer }
            var message: Data { Data(parts.map { String(repeating: $0.text, count: $0.times ?? 1) }.joined().utf8) }
        }
        let prologue: String, phoneStatic: String, phoneEphemeral: String, computerStatic: String, computerEphemeral: String
        let handshake: [String]
        let handshakeHash: String
        let exchange: [Item]
    }

    private struct LinkVectors: Decodable {
        struct Key: Decodable { let handshakePrivate: String; let handshakePublic: String; let relayId: String }
        struct Link: Decodable { let relay: String; let linkId: String; let secret: String; let code: String; let text: String }
        struct Refused: Decodable { let why: String; let text: String; let part: String; let reason: String? }
        let key: Key
        let links: [Link]
        let refused: [Refused]
    }

    private func fixture<T: Decodable>(_ name: String, as type: T.Type) throws -> T {
        // This file is apps/ios/Tests/SottoCoreTests/ConnectTests.swift; the fixtures are at the repository's root.
        var root = URL(fileURLWithPath: #filePath)
        for _ in 0..<5 { root.deleteLastPathComponent() }
        let decoder = JSONDecoder()
        decoder.keyDecodingStrategy = .convertFromSnakeCase
        return try decoder.decode(type, from: Data(contentsOf: root.appendingPathComponent("tests/fixtures/connect/\(name)")))
    }

    private func hex(_ text: String) -> Data {
        var bytes = Data(capacity: text.count / 2)
        var index = text.startIndex
        while index < text.endIndex {
            let next = text.index(index, offsetBy: 2)
            bytes.append(UInt8(text[index..<next], radix: 16)!)
            index = next
        }
        return bytes
    }

    private func hexText(_ bytes: Data) -> String { bytes.map { String(format: "%02x", $0) }.joined() }

    /* ---------- The phone's way in ---------- */

    private var pairing: Pairing {
        Pairing(v: 1, hostId: "11111111-1111-4111-8111-111111111111", clientId: "phone", token: "fixture")
    }

    func testFirstPairingMessageIncludesTheDesktopPrologue() throws {
        struct First: Decodable { let phoneStatic: String, phoneEphemeral: String, frame: String }
        let vector = try fixture("first-message.json", as: First.self)
        let link = try ConnectLink(reading: fixture("link-vectors.json", as: LinkVectors.self).links[0].text)
        let keys = ConnectPairing(link: link, phoneKey: hex(vector.phoneStatic))
        let (_, frame) = try ConnectChannel.firstMessage(keys, link: link, testOnlyEphemeralPrivateKey: hex(vector.phoneEphemeral))
        XCTAssertEqual(frame, hex(vector.frame))
    }

    func testTailnetFirstThenConnectAndBackWhenTheTailnetAnswers() async throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        let link = try ConnectLink(reading: vectors.links[0].text)
        let keys = ConnectPairing(link: link)
        let saved = try HostEndpoint("https://forge.example.ts.net:8443")
        var ports: [Int] = []
        let relay = try await HostFinder.path(to: saved, fallback: keys) { candidate in
            ports.append(candidate.port)
            throw ClientError.hostUnreachable(candidate.machine)
        }
        XCTAssertEqual(ports, [8443, 10000])
        XCTAssertEqual(relay.url.absoluteString, "wss://connect.saysotto.com/v1/relay/XR2xRDzwbwbPuzyr3tHyIA/phone")
        let socket = ComputerSocket(key: hex(vectors.key.handshakePrivate), pairing: pairing)
        let (channel, access) = try await ConnectChannel.connect(XCTUnwrap(relay.connect), pairing: pairing, socket: socket)
        let hello = try Wire.request(id: "one", session: access.session, operation: Wire.snapshotHello)
        try await channel.sendFrame(String(decoding: hello, as: UTF8.self))
        let echoed = try await channel.receiveFrame()
        XCTAssertEqual(echoed, hello)

        let back = try await HostFinder.path(to: saved, fallback: keys) { ports.append($0.port) }
        XCTAssertEqual(back, saved)
        XCTAssertEqual(ports, [8443, 10000, 8443])
        do {
            _ = try await HostFinder.path(to: saved, fallback: keys) { _ in throw ClientError.invalidIdentity }
            XCTFail("A different host answering is not a timeout")
        } catch { XCTAssertEqual(error as? ClientError, .invalidIdentity) }
    }

    func testRedeemConnectLinkBeforeReadingTheComputersNameAndTailnetAddress() async throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        let link = try ConnectLink(reading: vectors.links[0].text)
        let keys = ConnectPairing(link: link)
        let socket = ComputerSocket(key: hex(vectors.key.handshakePrivate), pairing: pairing, link: link,
                                    tailnetAddress: "https://studio.example.ts.net:8443")
        let saved = try await ConnectChannel.pair(link, keys: keys, socket: socket)
        try saved.validate()
        XCTAssertTrue(saved.pairing == pairing && saved.connect == keys)
        XCTAssertEqual(saved.name, "Studio")
        XCTAssertEqual(saved.address, "https://studio.example.ts.net:8443")
    }

    func testNewRelayUsesTheSavedPairingAndOnlyChangesTheAddress() async throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        let old = ConnectPairing(link: try ConnectLink(reading: vectors.links[0].text))
        let link = try ConnectLink(reading: vectors.links[1].text)
        let saved = SavedComputer(address: nil, pairing: pairing, localName: "Studio", connect: old)
        let socket = ComputerSocket(key: hex(vectors.key.handshakePrivate), pairing: pairing)
        var verified = false
        let updated = try await saved.updatingRelay(from: link) { keys, pairing in
            XCTAssertEqual(try keys.socketURL().host, "sotto-connect.example.workers.dev")
            _ = try await ConnectChannel.connect(keys, pairing: pairing, socket: socket)
            verified = true
        }
        XCTAssertTrue(verified)
        XCTAssertTrue(updated.pairing == saved.pairing && updated.connect?.phoneKey == old.phoneKey)
        XCTAssertEqual(updated.connect?.relayAddress, link.relayAddress)
        XCTAssertEqual(updated.name, saved.name)
    }

    /// Answer pairing or a returning phone's session on stream 0. The host uses a single
    /// pair of ciphers throughout, so either resetting the nonces or swapping streams fails.
    private actor ComputerSocket: ConnectSocket {
        let relayClose = (code: 0, reason: "")
        let key: Data, pairing: Pairing
        let tailnetAddress: String?
        var link: ConnectLink?
        var reader: RecordReader?
        var writer: RecordWriter?
        var replies: [Data] = []
        init(key: Data, pairing: Pairing, link: ConnectLink? = nil, tailnetAddress: String? = nil) {
            self.key = key; self.pairing = pairing; self.link = link; self.tailnetAddress = tailnetAddress
        }

        func sendRecord(_ data: Data) throws {
            guard let reader, let writer else {
                let prefix = link.map { Data([2]) + $0.linkID } ?? Data([1])
                let handshake = try NoiseHandshake(pattern: link == nil ? .ik : .ikpsk2, initiator: false,
                                                   prologue: prefix, staticPrivateKey: key, psk: link?.secret)
                XCTAssertTrue(data.starts(with: prefix))
                _ = try handshake.readMessage(data.dropFirst(prefix.count))
                replies = [try handshake.writeMessage()]
                let transport = try handshake.split()
                self.reader = RecordReader(receive: transport.receive, from: .phone)
                self.writer = RecordWriter(send: transport.send, from: .computer)
                return
            }
            let message = try XCTUnwrap(reader.read(data))
            if message.stream == 0 {
                XCTAssertFalse(message.deflated)
                let request = try JSONDecoder().decode([String: String].self, from: message.message)
                if let link {
                    XCTAssertTrue(request == ["call": "pair", "code": link.code, "name": "iPhone"])
                    self.link = nil
                    replies = try writer.write(stream: 0, message: JSONEncoder().encode(pairing), call: .pair)
                    return
                }
                if request == ["call": "health"] {
                    var health: [String: Any] = ["v": 1, "hostId": pairing.hostId, "status": "ready", "name": "Studio"]
                    health["tailnetAddress"] = tailnetAddress
                    replies = try writer.write(stream: 0, message: JSONSerialization.data(withJSONObject: health), call: .health)
                    return
                }
                XCTAssertTrue(request == ["call": "session", "token": pairing.token])
                let answer = #"{"v":1,"hostId":"\#(pairing.hostId)","clientId":"phone","session":"live","expiresAt":"later"}"#
                replies = try writer.write(stream: 0, message: Data(answer.utf8), call: .session)
            } else {
                XCTAssertEqual(message.stream, 1)
                replies = try writer.write(stream: 1, message: message.message)
            }
        }
        func receiveRecord() throws -> Data {
            guard !replies.isEmpty else { throw ClientError.disconnected }
            return replies.removeFirst()
        }
    }

    func testConnectOnlyPairingKeepsNoLinkSecretAndNeedsNoTailnet() async throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        let link = try ConnectLink(reading: vectors.links[0].text)
        let socket = ComputerSocket(key: hex(vectors.key.handshakePrivate), pairing: pairing, link: link)
        let saved = try await ConnectChannel.pair(link, keys: ConnectPairing(link: link), socket: socket)
        XCTAssertNil(saved.address)
        XCTAssertTrue(saved.connect?.matches(link) == true)
        let data = try JSONEncoder().encode(saved)
        let stored = try XCTUnwrap((JSONSerialization.jsonObject(with: data) as? [String: Any])?["connect"] as? [String: Any])
        XCTAssertEqual(Set(stored.keys), ["relayAddress", "relayID", "handshakeKey", "phoneKey"])
        let restored = try JSONDecoder().decode(SavedComputer.self, from: data)
        try restored.validate()
        XCTAssertEqual(restored, saved)
        let endpoint = try await HostFinder.path(to: XCTUnwrap(restored.endpoint), fallback: restored.connect) { _ in XCTFail("No tailnet to probe") }
        XCTAssertEqual(endpoint.connect, saved.connect)
    }

    func testUnprovedKeyRefusedPhoneAndAbsentComputerGetNoSessionCall() async throws {
        let link = try ConnectLink(reading: fixture("link-vectors.json", as: LinkVectors.self).links[0].text)
        // A reply that cannot authenticate, the listener closing on message 1, and the Worker's no-computer.
        for (code, reason, problem) in [(0, "", ConnectProblem.keyChanged), (4007, "", .refused),
                                        (4005, "", .missingComputer), (1003, "no-computer", .missingComputer)] {
            let socket = RefusedSocket(code, reason)
            do {
                _ = try await ConnectChannel.connect(ConnectPairing(link: link), pairing: pairing, socket: socket)
                XCTFail("No computer proved the pinned key")
            } catch { XCTAssertEqual(error as? ConnectProblem, problem) }
            let sent = await socket.sent
            XCTAssertEqual(sent.count, 1)
            XCTAssertEqual(sent.first?.first, 0x01)
            XCTAssertEqual(sent.first?.count, 97, "Just the prefix and empty-payload IK message")
        }
    }

    private actor RefusedSocket: ConnectSocket {
        let relayClose: (code: Int, reason: String)
        var sent: [Data] = []
        init(_ code: Int, _ reason: String) { relayClose = (code, reason) }
        func sendRecord(_ data: Data) { sent.append(data) }
        func receiveRecord() throws -> Data {
            if relayClose.code != 0 { throw ClientError.disconnected }
            return Data(repeating: 7, count: 48)
        }
    }

    /* ---------- Noise ---------- */

    func testNoiseGivesThePublishedBytesOnBothEnds() throws {
        let vectors = try fixture("noise-vectors.json", as: NoiseVectors.self).vectors
        XCTAssertEqual(vectors.map(\.protocolName).sorted(), ["Noise_IK_25519_ChaChaPoly_SHA256", "Noise_IKpsk2_25519_ChaChaPoly_SHA256"])
        for vector in vectors {
            let pattern: NoisePattern = vector.protocolName.contains("psk2") ? .ikpsk2 : .ik
            let initiator = try NoiseHandshake(pattern: pattern, initiator: true, prologue: hex(vector.initPrologue), staticPrivateKey: hex(vector.initStatic),
                                               remoteStaticKey: hex(vector.initRemoteStatic), psk: vector.initPsks.map { hex($0[0]) }, testOnlyEphemeralPrivateKey: hex(vector.initEphemeral))
            let responder = try NoiseHandshake(pattern: pattern, initiator: false, prologue: hex(vector.respPrologue), staticPrivateKey: hex(vector.respStatic),
                                               testOnlyEphemeralPrivateKey: hex(vector.respEphemeral))
            let first = vector.messages[0], second = vector.messages[1]

            let one = try initiator.writeMessage(hex(first.payload))
            XCTAssertEqual(hexText(one), first.ciphertext, vector.protocolName)
            XCTAssertEqual(hexText(try responder.readMessage(one)), first.payload)
            XCTAssertEqual(responder.remoteStaticKey, try ConnectKeys.x25519PublicKey(hex(vector.initStatic)))
            // The computer names the pairing secret only after reading which link the phone is pairing with.
            if let psks = vector.respPsks { try responder.setPSK(hex(psks[0])) }
            let two = try responder.writeMessage(hex(second.payload))
            XCTAssertEqual(hexText(two), second.ciphertext, vector.protocolName)
            XCTAssertEqual(hexText(try initiator.readMessage(two)), second.payload)

            let a = try initiator.split(), b = try responder.split()
            XCTAssertEqual(hexText(a.handshakeHash), vector.handshakeHash)
            XCTAssertEqual(hexText(b.handshakeHash), vector.handshakeHash)
            for (index, message) in vector.messages.dropFirst(2).enumerated() {
                let (sender, receiver) = index % 2 == 0 ? (a, b) : (b, a)
                let sealed = try sender.send.encrypt(hex(message.payload))
                XCTAssertEqual(hexText(sealed), message.ciphertext, "\(vector.protocolName) transport \(index)")
                XCTAssertEqual(hexText(try receiver.receive.decrypt(sealed)), message.payload)
            }
        }
    }

    private func keyPair() -> (privateKey: Data, publicKey: Data) {
        let key = Curve25519.KeyAgreement.PrivateKey()
        return (key.rawRepresentation, key.publicKey.rawRepresentation)
    }

    func testNoiseRefusesAComputerThatDoesNotHoldThePinnedKey() throws {
        let phone = keyPair(), computer = keyPair(), stranger = keyPair()
        let initiator = try NoiseHandshake(pattern: .ik, initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: stranger.publicKey)
        let responder = try NoiseHandshake(pattern: .ik, initiator: false, staticPrivateKey: computer.privateKey)
        XCTAssertThrowsError(try responder.readMessage(initiator.writeMessage())) { XCTAssertEqual($0 as? NoiseError, .didNotOpen) }
        XCTAssertNil(responder.remoteStaticKey)
        XCTAssertThrowsError(try responder.writeMessage()) { XCTAssertEqual($0 as? NoiseError, .alreadyFailed) }
    }

    func testNoiseRefusesAComputerWithAnotherPairingSecret() throws {
        let phone = keyPair(), computer = keyPair()
        let initiator = try NoiseHandshake(pattern: .ikpsk2, initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: computer.publicKey,
                                           psk: Data(repeating: 1, count: 32))
        let responder = try NoiseHandshake(pattern: .ikpsk2, initiator: false, staticPrivateKey: computer.privateKey, psk: Data(repeating: 2, count: 32))
        _ = try responder.readMessage(initiator.writeMessage())
        XCTAssertThrowsError(try initiator.readMessage(responder.writeMessage())) { XCTAssertEqual($0 as? NoiseError, .didNotOpen) }
        XCTAssertFalse(initiator.finished)
    }

    func testNoiseGivesItsTransportOnce() throws {
        let phone = keyPair(), computer = keyPair()
        let initiator = try NoiseHandshake(pattern: .ik, initiator: true, staticPrivateKey: phone.privateKey, remoteStaticKey: computer.publicKey)
        let responder = try NoiseHandshake(pattern: .ik, initiator: false, staticPrivateKey: computer.privateKey)
        _ = try responder.readMessage(initiator.writeMessage())
        _ = try initiator.readMessage(responder.writeMessage())
        let a = try initiator.split(), b = try responder.split()
        XCTAssertEqual(try b.receive.decrypt(a.send.encrypt(Data("request".utf8))), Data("request".utf8))
        XCTAssertThrowsError(try initiator.split()) { XCTAssertEqual($0 as? NoiseError, .alreadySplit) }
    }

    func testNoiseRekeysAtTheSameRecordOnBothEnds() throws {
        let key = Data(repeating: 7, count: 32)
        let sender = try NoiseCipher(key: key, rekeyEvery: 4), receiver = try NoiseCipher(key: key, rekeyEvery: 4)
        for index in 0..<13 { XCTAssertEqual(try receiver.decrypt(sender.encrypt(Data("r\(index)".utf8))), Data("r\(index)".utf8)) }
        let early = try NoiseCipher(key: key, rekeyEvery: 3), again = try NoiseCipher(key: key, rekeyEvery: 4)
        for _ in 0..<3 { _ = try early.decrypt(again.encrypt(Data("x".utf8))) }
        XCTAssertThrowsError(try early.decrypt(again.encrypt(Data("x".utf8))))
    }

    func testNoiseRekeysTheWayTheDesktopDoes() throws {
        // The desktop's `new CipherState(Buffer.alloc(32, 7), 4)` sealing "r0" to "r4": the fifth is the first under the
        // new key, so both ends' Rekey() must agree for it to match.
        let desktop = ["45b48b828fdb258729b6bfed6398cdb3ce9a", "c862538301f9fdfcb8267957bb265d9636ce", "e5e7379b8a94207bac7843f23856a6f404ee",
                       "ff0eeb6396ed96ca0ca2e773a491da637614", "bce4a45ad50969864d3812997e7aa5a4a68d"]
        let cipher = try NoiseCipher(key: Data(repeating: 7, count: 32), rekeyEvery: 4)
        XCTAssertEqual(try (0..<5).map { hexText(try cipher.encrypt(Data("r\($0)".utf8))) }, desktop)
    }

    /* ---------- records ---------- */

    private func transcriptHandshake(_ transcript: Transcript) throws -> (one: Data, two: Data, phone: NoiseTransport, computer: NoiseTransport) {
        let phone = try NoiseHandshake(pattern: .ik, initiator: true, prologue: hex(transcript.prologue), staticPrivateKey: hex(transcript.phoneStatic),
                                       remoteStaticKey: ConnectKeys.x25519PublicKey(hex(transcript.computerStatic)), testOnlyEphemeralPrivateKey: hex(transcript.phoneEphemeral))
        let computer = try NoiseHandshake(pattern: .ik, initiator: false, prologue: hex(transcript.prologue), staticPrivateKey: hex(transcript.computerStatic), testOnlyEphemeralPrivateKey: hex(transcript.computerEphemeral))
        let one = try phone.writeMessage()
        _ = try computer.readMessage(one)
        let two = try computer.writeMessage()
        _ = try phone.readMessage(two)
        return (one, two, try phone.split(), try computer.split())
    }

    /// The receiving side that opens what each end wrote.
    private func openers(_ ends: (one: Data, two: Data, phone: NoiseTransport, computer: NoiseTransport)) -> [ConnectEnd: NoiseReceiver] {
        [.phone: ends.computer.receive, .computer: ends.phone.receive]
    }

    private func readAll(_ reader: RecordReader, _ records: [Data]) throws -> StreamMessage? {
        let read = try records.map { try reader.read($0) }
        XCTAssertTrue(read.dropLast().allSatisfy { $0 == nil }, "only a message's last record finishes it")
        return read.last ?? nil
    }

    func testRecordsRunTheTranscriptsHandshake() throws {
        let transcript = try fixture("records-transcript.json", as: Transcript.self)
        let ends = try transcriptHandshake(transcript)
        XCTAssertEqual([hexText(ends.one), hexText(ends.two)], transcript.handshake)
        XCTAssertEqual(hexText(ends.phone.handshakeHash), transcript.handshakeHash)
    }

    func testRecordsOpenTheStoredRecordsToEachMessage() throws {
        let transcript = try fixture("records-transcript.json", as: Transcript.self)
        let opens = openers(try transcriptHandshake(transcript))
        let readers: [ConnectEnd: RecordReader] = [.phone: RecordReader(receive: opens[.phone]!, from: .phone), .computer: RecordReader(receive: opens[.computer]!, from: .computer)]
        for item in transcript.exchange {
            let read = try readAll(readers[item.end]!, item.records.map(hex))
            XCTAssertEqual(read?.stream, item.stream)
            XCTAssertEqual(read?.message, item.message)
        }
    }

    func testRecordsWriteTheSameRecordsAndReadTheirOwnBack() throws {
        let transcript = try fixture("records-transcript.json", as: Transcript.self)
        let ends = try transcriptHandshake(transcript)
        let writers: [ConnectEnd: RecordWriter] = [.phone: RecordWriter(send: ends.phone.send, from: .phone), .computer: RecordWriter(send: ends.computer.send, from: .computer)]
        // Separate copies of the same transport: one opens the stored records for their flags, one opens ours for theirs,
        // and one reads ours back into messages.
        let storedFlagOpeners = openers(try transcriptHandshake(transcript)), writtenFlagOpeners = openers(try transcriptHandshake(transcript))
        let messageOpeners = openers(try transcriptHandshake(transcript))
        let readers: [ConnectEnd: RecordReader] = [.phone: RecordReader(receive: messageOpeners[.phone]!, from: .phone),
                                                   .computer: RecordReader(receive: messageOpeners[.computer]!, from: .computer)]
        func flags(_ opener: NoiseReceiver, _ records: [Data]) throws -> [UInt8] { try records.map { try opener.decrypt($0).first! } }
        var deflatedRecords = 0
        for item in transcript.exchange {
            let written = try writers[item.end]!.write(stream: item.stream, message: item.message, call: item.call.flatMap(ControlCall.init(rawValue:)))
            guard written.count == item.records.count else {
                // Stop here: the writer's nonces have moved on, so every later comparison would fail for this reason.
                return XCTFail("\(written.count) records where the desktop wrote \(item.records.count)")
            }
            let storedFlags = try flags(storedFlagOpeners[item.end]!, item.records.map(hex))
            // Each record ends its message and is deflated exactly where the desktop's was.
            XCTAssertEqual(try flags(writtenFlagOpeners[item.end]!, written), storedFlags)
            for (index, record) in written.enumerated() {
                // A deflated record's bytes depend on the deflate implementation; every other record matches byte for byte.
                if storedFlags[index] & 0x02 != 0 { deflatedRecords += 1 } else { XCTAssertEqual(hexText(record), item.records[index]) }
            }
            let deflated = storedFlags.contains { $0 & 0x02 != 0 }
            XCTAssertEqual(try readAll(readers[item.end]!, written), StreamMessage(stream: item.stream, message: item.message, deflated: deflated))
        }
        XCTAssertGreaterThan(deflatedRecords, 0)
    }

    func testRecordsNeverDeflateARecordThatMayCarryASession() throws {
        XCTAssertTrue(mayDeflate(from: .phone, stream: 0, call: .health))
        for call in [ControlCall.pair, .session, .revoke] {
            XCTAssertFalse(mayDeflate(from: .phone, stream: 0, call: call))
            XCTAssertFalse(mayDeflate(from: .computer, stream: 0, call: call))
        }
        XCTAssertFalse(mayDeflate(from: .phone, stream: 1))
        XCTAssertTrue(mayDeflate(from: .computer, stream: 1))
        let (send, receive) = try sealedPair()
        let message = Data(repeating: 0x61, count: 4000)
        let record = try RecordWriter(send: send, from: .phone).write(stream: 0, message: message, call: .pair)
        XCTAssertEqual(try receive.decrypt(record[0]).count, 5 + message.count, "sent whole, however well it would compress")
    }

    /// A sender and receiver sharing a fresh key, for records no writer would make.
    private func sealedPair() throws -> (NoiseSender, NoiseReceiver) {
        let key = Data((0..<32).map { _ in UInt8.random(in: 0...255) })
        return (NoiseSender(cipher: try NoiseCipher(key: key)), NoiseReceiver(cipher: try NoiseCipher(key: key)))
    }

    private func byHand(_ flags: UInt8, stream: UInt32, _ body: Data) -> Data {
        var plain = Data([flags])
        withUnsafeBytes(of: stream.bigEndian) { plain.append(contentsOf: $0) }
        return plain + body
    }

    func testRecordsCutALongMessageAcrossFullRecords() throws {
        let (send, receive) = try sealedPair()
        let message = Data((0..<(RecordLimits.maxBody * 2 + 10)).map { _ in UInt8.random(in: 0...255) })
        let records = try RecordWriter(send: send, from: .phone).write(stream: 70_000, message: message)
        XCTAssertEqual(records.map(\.count), [65_535, 65_535, 10 + 21])
        XCTAssertEqual(try readAll(RecordReader(receive: receive, from: .phone), records), StreamMessage(stream: 70_000, message: message, deflated: false))
    }

    func testRecordsReportAHalfReadMessageWhenTheConnectionEnds() throws {
        let (send, receive) = try sealedPair()
        let reader = RecordReader(receive: receive, from: .computer)
        XCTAssertNil(try reader.read(send.encrypt(byHand(0x00, stream: 1, Data(count: RecordLimits.maxBody)))))
        XCTAssertThrowsError(try reader.finish()) { XCTAssertEqual($0 as? RecordError, .truncatedMessage) }
    }

    func testRecordsRefuseACompressedSessionOnAPhonesSocketStream() throws {
        let (send, receive) = try sealedPair()
        let reader = RecordReader(receive: receive, from: .phone)
        let packed = deflatedIfSmaller(Data(String(repeating: "{\"op\":\"hello\"}", count: 20).utf8))!
        XCTAssertThrowsError(try reader.read(send.encrypt(byHand(0x03, stream: 1, packed)))) { XCTAssertEqual($0 as? RecordError, .compressedSession) }
        XCTAssertThrowsError(try reader.read(Data())) { XCTAssertEqual($0 as? RecordError, .alreadyFailed) }
    }

    func testRecordsRefuseABodyThatInflatesPastARecord() throws {
        let (send, receive) = try sealedPair()
        let bomb = deflatedIfSmaller(Data(count: RecordLimits.maxBody + 1000))!
        XCTAssertThrowsError(try RecordReader(receive: receive, from: .computer).read(send.encrypt(byHand(0x03, stream: 1, bomb)))) {
            XCTAssertEqual($0 as? RecordError, .didNotInflate)
        }
    }

    func testRecordsRefuseAShortRecordThatSaysMoreFollows() throws {
        let (send, receive) = try sealedPair()
        XCTAssertThrowsError(try RecordReader(receive: receive, from: .computer).read(send.encrypt(byHand(0x00, stream: 1, Data("a".utf8))))) {
            XCTAssertEqual($0 as? RecordError, .notFull)
        }
    }

    func testRecordsSayWhenAStreamZeroMessageCameDeflated() throws {
        let (send, receive) = try sealedPair()
        let session = Data(String(repeating: "{\"call\":\"session\"}", count: 10).utf8)
        let read = try RecordReader(receive: receive, from: .phone).read(send.encrypt(byHand(0x03, stream: 0, deflatedIfSmaller(session)!)))
        XCTAssertEqual(read, StreamMessage(stream: 0, message: session, deflated: true))
    }

    func testRecordsRefuseBytesAfterTheDeflateStream() throws {
        let (send, receive) = try sealedPair()
        let message = Data(String(repeating: "x", count: 200).utf8)
        let body = deflatedIfSmaller(message)! + Data("tail".utf8)
        XCTAssertThrowsError(try RecordReader(receive: receive, from: .computer).read(send.encrypt(byHand(0x03, stream: 1, body)))) {
            XCTAssertEqual($0 as? RecordError, .didNotInflate)
        }
    }

    /* ---------- the Connect link ---------- */

    func testConnectLinksTakeARelayAddressOnlyInTheDesktopsSpelling() {
        // Each answer is the desktop's: whether `relayOrigin` gives the text back unchanged.
        let answers: [(String, Bool)] = [
            ("https://connect.saysotto.com", true), ("https://xn--bcher-kva.example", true), ("https://relay.example:8443", true),
            ("https://-relay.example", true), ("https://a..b", true), ("https://1.2.3.4", true),
            ("https://[::1]", true), ("https://[1:0:0:2::3]", true), ("https://[::ffff:102:304]", true), ("https://a.0x1g", true),
            ("https://127.1", false), ("https://0x7f.1", false), ("https://01.2.3.4", false), ("https://1.2.3.4.", false), ("https://a.09", false),
            ("https://[0:0::1]", false), ("https://[1::2:0:0:0:3]", false), ("https://[::ffff:1.2.3.4]", false), ("https://[::FFFF:1:2]", false),
            ("https://Relay.example", false), ("https://relay.example:443", false), ("https://relay.example:00", false),
            ("https://relay.example:65536", false), ("https://relay.example:", false), ("https://relay.example/", false),
            ("http://relay.example", false), ("https://a^b.example", false), ("https://relay.example:0", false), ("https://relay.example.", false),
        ]
        for (address, desktop) in answers { XCTAssertEqual(ConnectLink.isRelayOrigin(address), desktop, address) }
    }

    func testConnectLinksRefuseALookalikeOfAPairingCodeLetter() throws {
        let link = try fixture("link-vectors.json", as: LinkVectors.self).links[0]
        // The Kelvin sign is canonically equivalent to K, so a `Character` comparison would take it.
        let lookalike = link.text.replacingOccurrences(of: "code=\(link.code)", with: "code=\u{212A}\(link.code.dropFirst())")
        XCTAssertFalse(lookalike.unicodeScalars.elementsEqual(link.text.unicodeScalars))
        XCTAssertThrowsError(try ConnectLink(reading: lookalike)) { XCTAssertEqual($0 as? ConnectLinkError, ConnectLinkError(part: .pairingCode, reason: .damaged)) }
    }

    func testConnectKeysGiveThePublishedHandshakeKey() throws {
        let key = try fixture("link-vectors.json", as: LinkVectors.self).key
        XCTAssertEqual(hexText(try ConnectKeys.x25519PublicKey(hex(key.handshakePrivate))), key.handshakePublic)
    }

    func testConnectLinksReadThePublishedLinks() throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        for link in vectors.links {
            XCTAssertEqual(try ConnectLink(reading: link.text), ConnectLink(relayAddress: link.relay, relayID: hex(vectors.key.relayId), handshakeKey: hex(vectors.key.handshakePublic),
                                                                           linkID: hex(link.linkId), secret: hex(link.secret), code: link.code))
            XCTAssertEqual(try ConnectLink(reading: "  \(link.text)\n").code, link.code, "as a paste leaves it")
            // The desktop trims what JavaScript's trim() does: a byte order mark, but not U+0085.
            XCTAssertEqual(try ConnectLink(reading: "\u{FEFF}\(link.text)").code, link.code)
            XCTAssertThrowsError(try ConnectLink(reading: "\u{85}\(link.text)")) { XCTAssertEqual(($0 as? ConnectLinkError)?.part, .link) }
        }
    }

    func testConnectLinksRefuseThePublishedRefusalsByName() throws {
        let vectors = try fixture("link-vectors.json", as: LinkVectors.self)
        XCTAssertFalse(vectors.refused.isEmpty)
        for refusal in vectors.refused {
            XCTAssertThrowsError(try ConnectLink(reading: refusal.text), refusal.why) {
                XCTAssertEqual(($0 as? ConnectLinkError)?.part.rawValue, refusal.part, refusal.why)
                if let reason = refusal.reason { XCTAssertEqual(($0 as? ConnectLinkError)?.reason.rawValue, reason, refusal.why) }
                // A cut-off link asks for the whole link to be copied again, not for a new one.
                XCTAssertEqual(($0 as? ConnectLinkError)?.reason == .cutOff, refusal.why.hasPrefix("the link cut off"), refusal.why)
            }
        }
    }
}
