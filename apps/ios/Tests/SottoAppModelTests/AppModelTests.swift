import XCTest
import Combine
import Security
import SottoCore

final class AppModelTests: XCTestCase {
    /// Lets the model's own tasks run until `condition` holds, or ten seconds pass.
    @MainActor private func until(_ condition: () -> Bool) async {
        let deadline = Date().addingTimeInterval(10)
        while !condition() && Date() < deadline { await Task.yield() }
    }
    @MainActor private func fixture() throws -> (AppModel, ThreadRef) {
        HostConnection.instances = []; HostConnection.failDetail = false; HostConnection.failConnect = false; HostConnection.holdDetail = false; TestKeychain.items = [:]
        HostConnection.connectAttempts = 0
        HostConnection.afterGreeting = nil
        HostConnection.revokeFailure = nil; HostConnection.revokeHandler = nil
        HostConnection.foundHealth = nil; HostConnection.freshPairing = nil; HostConnection.pairCalls = 0; HostConnection.revoked = []
        TestKeychain.unwritableAccount = nil
        TestKeychain.locked = false; TestKeychain.unreadableAccount = nil
        HostConnection.mayAnswer = false; HostConnection.receipt = .object(["status": .string("unknown")])
        HostConnection.loseAcknowledgement = false
        HostConnection.shells = [:]; HostConnection.commandHandler = nil; HostConnection.observeHandler = nil; HostConnection.folderHandler = nil
        HostConnection.stageHandler = nil; HostConnection.previewHandler = nil
        HostConnection.receipts = [:]; HostConnection.features = ["host-folders"]; HostConnection.settledPage = .null
        HostConnection.earlierHandler = nil
        let host = "00000000-0000-4000-8000-000000000001"
        let pairing = try JSONDecoder().decode(Pairing.self, from: Data(#"{"v":1,"hostId":"\#(host)","clientId":"phone","token":"fixture"}"#.utf8))
        let saved = SavedComputer(address: "https://laptop.example.ts.net:8443", pairing: pairing, reportedName: "Laptop")
        let store = TestKeychain.store
        try store.write([host], account: ComputerStore.indexAccount)
        try store.write(saved, account: ComputerStore.account(host))
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"hostId":"\#(host)","host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t","projectId":"p","title":"Thread","status":"idle","requests":[]}],"projects":[],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":1,"messages":[{"id":"m","role":"assistant","text":"Ready"}]}"#.utf8))
        return (AppModel(keychain: TestKeychain.store), ThreadRef(hostID: host, threadID: "t"))
    }
    @MainActor func testPairChecksStorageAndRevokesWhenSavingFreshPairingFails() async throws {
        let (_, ref) = try fixture()
        defer { TestKeychain.locked = false; TestKeychain.unwritableAccount = nil }
        let saved = try XCTUnwrap(TestKeychain.store.read(SavedComputer.self, account: ComputerStore.account(ref.hostID)))
        TestKeychain.items = [:]
        HostConnection.foundHealth = try JSONDecoder().decode(Health.self, from: Data(#"{"v":1,"hostId":"\#(ref.hostID)","status":"ready"}"#.utf8))
        HostConnection.freshPairing = saved.pairing
        let model = AppModel(keychain: TestKeychain.store)
        await model.find("laptop.example.ts.net")
        XCTAssertNotNil(model.found)
        TestKeychain.locked = true
        await model.pair(code: "ABCDEFGH")
        XCTAssertEqual(HostConnection.pairCalls, 0)
        TestKeychain.locked = false
        TestKeychain.unwritableAccount = ComputerStore.account(ref.hostID)
        await model.pair(code: "ABCDEFGH")
        XCTAssertEqual(HostConnection.pairCalls, 1)
        XCTAssertEqual(HostConnection.revoked, [saved.pairing.clientId])
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertNil(TestKeychain.items[ComputerStore.account(ref.hostID)])
        for account in [ComputerStore.indexAccount, ComputerStore.pendingAccount] {
            TestKeychain.unwritableAccount = account
            await model.pair(code: "ABCDEFGH")
            XCTAssertTrue(model.computers.isEmpty)
            XCTAssertNil(TestKeychain.items[ComputerStore.account(ref.hostID)])
        }
        XCTAssertEqual(HostConnection.pairCalls, 3)
        XCTAssertEqual(HostConnection.revoked, Array(repeating: saved.pairing.clientId, count: 3))
    }
    @MainActor func testFailedPairingRollbackCannotDeleteANewerPairingWhileRevocationWaits() async throws {
        let (_, ref) = try fixture()
        let saved = try XCTUnwrap(TestKeychain.store.read(SavedComputer.self, account: ComputerStore.account(ref.hostID)))
        TestKeychain.items = [:]
        HostConnection.foundHealth = try JSONDecoder().decode(Health.self, from: Data(#"{"v":1,"hostId":"\#(ref.hostID)","status":"ready"}"#.utf8))
        HostConnection.freshPairing = saved.pairing
        let model = AppModel(keychain: TestKeychain.store)
        await model.find("laptop.example.ts.net")
        TestKeychain.unwritableAccount = ComputerStore.indexAccount
        let revoking = expectation(description: "The failed pairing waits for revocation")
        var release: CheckedContinuation<Void, Never>?
        HostConnection.revokeHandler = { _ in
            await withCheckedContinuation { continuation in
                release = continuation; revoking.fulfill()
            }
        }
        defer { release?.resume(); HostConnection.revokeHandler = nil; TestKeychain.unwritableAccount = nil }
        let first = Task { await model.pair(code: "ABCDEFGH") }
        await fulfillment(of: [revoking], timeout: 10)
        model.closeAdding()
        TestKeychain.unwritableAccount = nil
        let newer = try JSONDecoder().decode(Pairing.self, from: Data(#"{"v":1,"hostId":"\#(ref.hostID)","clientId":"new-phone","token":"new-fixture"}"#.utf8))
        HostConnection.freshPairing = newer
        model.startAdding()
        await model.find("laptop.example.ts.net")
        await model.pair(code: "ABCDEFGH")
        XCTAssertEqual(model.computers.first?.pairing, newer)
        release?.resume(); release = nil
        await first.value
        XCTAssertEqual(try TestKeychain.store.read(SavedComputer.self, account: ComputerStore.account(ref.hostID))?.pairing, newer)
        let relaunched = AppModel(keychain: TestKeychain.store)
        XCTAssertEqual(relaunched.computers.first?.pairing, newer)
        XCTAssertNil(relaunched.feedback)
        XCTAssertEqual(HostConnection.revoked, [saved.pairing.clientId])
    }
    @MainActor func testRemoveReportsAnOfflineComputerAsUnreachable() async throws {
        let (model, ref) = try fixture()
        HostConnection.revokeFailure = .hostUnreachable("Laptop")
        await model.remove(ref.hostID)
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertNil(TestKeychain.items[ComputerStore.account(ref.hostID)])
        XCTAssertTrue(model.feedback?.contains("It couldn’t be reached") == true)
        XCTAssertFalse(model.feedback?.contains("couldn’t confirm removal there") == true)
        XCTAssertEqual(model.pairFeedback, model.feedback)
    }
    @MainActor func testRemoveKeepsLocalRemovalWhenRemoteRemovalIsUnconfirmed() async throws {
        let (model, ref) = try fixture()
        HostConnection.revokeFailure = .invalidIdentity
        defer { HostConnection.revokeFailure = nil }
        await model.remove(ref.hostID)
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertNil(TestKeychain.items[ComputerStore.account(ref.hostID)])
        XCTAssertTrue(model.feedback?.contains("couldn’t confirm removal there") == true)
        XCTAssertTrue(model.feedback?.contains("Settings › Hosts & phones") == true)
    }
    @MainActor func testDroppedConnectionRetriesWithoutResendingPendingCommands() async throws {
        let (_, ref) = try fixture()
        let clock = RetryClock()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, draftID: "draft", kind: "reply")
        try TestKeychain.store.write([marker], account: ComputerStore.pendingAccount)
        let waiting = expectation(description: "A disconnected computer schedules a retry")
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1 }, retrySleep: { delay in
            waiting.fulfill()
            try await clock.wait(delay)
        })
        let initial = expectation(description: "Initial connection")
        HostConnection.afterGreeting = { _ in initial.fulfill() }
        model.phase(.active)
        await fulfillment(of: [initial], timeout: 10)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.onDisconnect?()
        XCTAssertFalse(model.online(ref.hostID))
        await fulfillment(of: [waiting], timeout: 10)
        let delays = await clock.delays
        XCTAssertEqual(delays, [1_000_000_000])
        let restored = expectation(description: "Connection restored")
        HostConnection.afterGreeting = { _ in restored.fulfill() }
        await clock.release()
        await fulfillment(of: [restored], timeout: 10)
        XCTAssertTrue(model.online(ref.hostID))
        XCTAssertTrue(connection.commands.isEmpty)
        XCTAssertEqual(model.pending, [marker])
        model.phase(.background)
    }
    @MainActor func testALostConnectionRetriesQuietlyForAboutAMinuteThenWaitsForTheUser() async throws {
        let (_, ref) = try fixture()
        let clock = RetryClock()
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1 }, retrySleep: { delay in _ = await clock.record(delay) })
        let initial = expectation(description: "Initial connection")
        HostConnection.afterGreeting = { _ in initial.fulfill() }
        model.phase(.active)
        await fulfillment(of: [initial], timeout: 10); await model.waitForActivation()
        HostConnection.afterGreeting = nil
        HostConnection.failConnect = true
        defer { HostConnection.failConnect = false }
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.onDisconnect?()
        XCTAssertEqual(model.status(ref.hostID), .connecting, "A lost connection reads as reconnecting while it is tried again")
        await until { model.status(ref.hostID) == .unreachable }
        let delays = await clock.delays
        XCTAssertEqual(delays, [1, 2, 4, 8, 16, 30].map { UInt64($0) * 1_000_000_000 })
        XCTAssertEqual(HostConnection.connectAttempts, 7)
        XCTAssertEqual(model.problem(ref.hostID), "Couldn't reach Laptop. Check that it's on and that Tailscale is connected on this iPhone.")
        // Given up, it waits for the user: coming back to the app and pulling to refresh leave it alone.
        model.phase(.background)
        model.phase(.active); await model.waitForActivation()
        await model.refresh()
        XCTAssertEqual(HostConnection.connectAttempts, 7)
        XCTAssertEqual(model.status(ref.hostID), .unreachable)
        // Its Reconnect tries it, and once it is back a lost connection gets its quiet retries again.
        HostConnection.failConnect = false
        await model.connect(ref.hostID)
        XCTAssertTrue(model.online(ref.hostID))
        connection.onDisconnect?()
        await until { model.online(ref.hostID) }
        XCTAssertTrue(model.online(ref.hostID))
        let again = await clock.delays
        XCTAssertEqual(again.last, 1_000_000_000)
        model.phase(.background)
    }
    @MainActor func testAComputerThatNeverConnectedIsTriedOnceAndWaitsForTheUser() async throws {
        let (_, ref) = try fixture()
        HostConnection.failConnect = true
        defer { HostConnection.failConnect = false }
        let clock = RetryClock()
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1 }, retrySleep: { delay in _ = await clock.record(delay) })
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.status(ref.hostID), .unreachable)
        XCTAssertEqual(HostConnection.connectAttempts, 1)
        let delays = await clock.delays
        XCTAssertTrue(delays.isEmpty, "A computer that never connected is not retried")
        XCTAssertEqual(model.problem(ref.hostID), "Couldn't reach Laptop. Check that it's on and that Tailscale is connected on this iPhone.")
        model.phase(.background)
        model.phase(.active); await model.waitForActivation()
        await model.refresh()
        XCTAssertEqual(HostConnection.connectAttempts, 1, "Coming back and pulling to refresh leave it alone")
        // Its Try again tries it.
        HostConnection.failConnect = false
        await model.connect(ref.hostID)
        XCTAssertTrue(model.online(ref.hostID))
        XCTAssertEqual(HostConnection.connectAttempts, 2)
        model.phase(.background)
    }
    @MainActor func testTheOpenThreadStaysOnScreenWhileItIsReadAgain() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        await model.select(ref)
        XCTAssertEqual(model.detail(for: ref)?.messages.first?.text, "Ready")
        var shownWhileReconnecting: String?
        HostConnection.afterGreeting = { _ in shownWhileReconnecting = model.shown(for: ref)?.messages.first?.text }
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":2,"messages":[{"id":"m","role":"assistant","text":"Ready now"}]}"#.utf8))
        await model.connect(ref.hostID)
        HostConnection.afterGreeting = nil
        XCTAssertEqual(shownWhileReconnecting, "Ready", "The thread as last read stays on screen while its computer reconnects")
        XCTAssertEqual(model.shown(for: ref)?.messages.first?.text, "Ready now", "A fresh copy replaces it")
        XCTAssertNil(model.detailStore.held)
        // Leaving the thread and coming back to it keeps it on screen too, even when it can't be read again.
        await model.select(nil)
        XCTAssertNil(model.shown(for: ref))
        HostConnection.failDetail = true
        await model.select(ref)
        XCTAssertNil(model.detail(for: ref))
        XCTAssertEqual(model.shown(for: ref)?.messages.first?.text, "Ready now")
        XCTAssertNotNil(model.detailProblem)
        model.phase(.background)
    }
    @MainActor func testShortConnectionsKeepBackoffUntilLivenessSucceeds() async throws {
        let (_, ref) = try fixture()
        let clock = RetryClock()
        let scheduled = (1...3).map { expectation(description: "Retry \($0) scheduled") }
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1 }, retrySleep: { delay in
            let count = await clock.record(delay)
            if count <= scheduled.count { scheduled[count - 1].fulfill() }
            throw CancellationError()
        })
        let initial = expectation(description: "Initial connection")
        HostConnection.afterGreeting = { _ in initial.fulfill() }
        model.phase(.active)
        await fulfillment(of: [initial], timeout: 10)
        HostConnection.afterGreeting = nil
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.onDisconnect?()
        await fulfillment(of: [scheduled[0]], timeout: 10)
        await model.connect(ref.hostID)
        connection.onDisconnect?()
        await fulfillment(of: [scheduled[1]], timeout: 10)
        let shortDelays = await clock.delays
        XCTAssertEqual(shortDelays, [1_000_000_000, 2_000_000_000])
        await model.connect(ref.hostID)
        connection.onLiveness?()
        connection.onDisconnect?()
        await fulfillment(of: [scheduled[2]], timeout: 10)
        let recoveredDelays = await clock.delays
        XCTAssertEqual(recoveredDelays, [1_000_000_000, 2_000_000_000, 1_000_000_000])
        model.phase(.background)
    }
    @MainActor func testReconnectDelayIncludesJitterAndKeepsThirtySecondCap() async throws {
        _ = try fixture()
        let clock = RetryClock()
        let capped = expectation(description: "Jittered retry reaches cap")
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1.2 }, retrySleep: { delay in
            if await clock.record(delay) == 6 { capped.fulfill(); throw CancellationError() }
        })
        let initial = expectation(description: "Initial connection")
        HostConnection.afterGreeting = { _ in initial.fulfill() }
        model.phase(.active)
        await fulfillment(of: [initial], timeout: 10); await model.waitForActivation()
        HostConnection.afterGreeting = nil
        HostConnection.failConnect = true
        defer { HostConnection.failConnect = false }
        try XCTUnwrap(HostConnection.instances.last).onDisconnect?()
        await fulfillment(of: [capped], timeout: 10)
        let delays = await clock.delays
        XCTAssertEqual(delays, [1.2, 2.4, 4.8, 9.6, 19.2, 30].map { UInt64($0 * 1_000_000_000) })
        model.phase(.background)
    }
    @MainActor func testBackgroundCancelsScheduledReconnect() async throws {
        let (_, ref) = try fixture()
        let clock = RetryClock()
        let waiting = expectation(description: "Retry scheduled")
        let model = AppModel(keychain: TestKeychain.store, retryJitter: { 1 }, retrySleep: { delay in
            waiting.fulfill()
            try await clock.wait(delay)
        })
        let initial = expectation(description: "Initial connection")
        HostConnection.afterGreeting = { _ in initial.fulfill() }
        model.phase(.active)
        await fulfillment(of: [initial], timeout: 10)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.onDisconnect?()
        await fulfillment(of: [waiting], timeout: 10)
        model.phase(.background)
        let unwanted = expectation(description: "No background reconnect")
        unwanted.isInverted = true
        HostConnection.afterGreeting = { _ in unwanted.fulfill() }
        await clock.release()
        await fulfillment(of: [unwanted], timeout: 0.1)
        XCTAssertFalse(model.online(ref.hostID))
    }
    @MainActor func testLockedLaunchLoadsComputersAndMarkersWhenActiveAfterUnlock() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, draftID: "draft", kind: "reply")
        try TestKeychain.store.write([marker], account: ComputerStore.pendingAccount)
        TestKeychain.locked = true
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertFalse(model.storageReady)
        XCTAssertTrue(model.computers.isEmpty)
        model.phase(.active)
        XCTAssertFalse(model.storageReady)
        TestKeychain.locked = false
        let reconnected = expectation(description: "Recovered computers connect when storage becomes readable")
        HostConnection.afterGreeting = { _ in reconnected.fulfill() }
        model.phase(.active)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertEqual(model.pending, [marker])
        XCTAssertNil(model.feedback)
        XCTAssertNil(model.pairFeedback)
        await fulfillment(of: [reconnected], timeout: 10)
        XCTAssertTrue(model.online(ref.hostID))
    }
    @MainActor func testRealKeychainDecodingDistinguishesMissingDamagedAndInaccessibleItems() throws {
        _ = try fixture()
        XCTAssertNil(try TestKeychain.store.read([String].self, account: "missing"))
        TestKeychain.items["damaged"] = Data("incompatible item".utf8)
        XCTAssertThrowsError(try TestKeychain.store.read([String].self, account: "damaged")) { error in
            XCTAssertEqual((error as? KeychainStore.UndecodableItem)?.account, "damaged")
        }
        TestKeychain.locked = true
        XCTAssertThrowsError(try TestKeychain.store.read([String].self, account: "damaged")) { error in
            XCTAssertEqual(error as? ClientError, KeychainStore.failure)
        }
        TestKeychain.locked = false
    }
    @MainActor func testDamagedNoticeCacheDoesNotBlockHealthyPairings() throws {
        let (_, ref) = try fixture()
        TestKeychain.items["recovery-notices"] = Data("incompatible notice cache".utf8)
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertNil(model.feedback)
        XCTAssertEqual(try TestKeychain.store.read([String].self, account: "recovery-notices"), [])
        let relaunched = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(relaunched.storageReady)
        XCTAssertNil(relaunched.feedback)
    }
    @MainActor func testInaccessibleNoticeCacheStillRefusesLoading() throws {
        let (_, ref) = try fixture()
        let before = TestKeychain.items
        TestKeychain.unreadableAccount = "recovery-notices"
        defer { TestKeychain.unreadableAccount = nil }
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertFalse(model.storageReady)
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertEqual(TestKeychain.items, before)
        XCTAssertNotNil(TestKeychain.items[ComputerStore.account(ref.hostID)])
    }
    @MainActor func testDamagedIndexRecoversComputersAndMarkersWithoutReplacingOriginal() throws {
        let (_, ref) = try fixture()
        let bytes = Data("incompatible index".utf8)
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, draftID: "draft", kind: "reply")
        try TestKeychain.store.write([marker], account: ComputerStore.pendingAccount)
        TestKeychain.items[ComputerStore.indexAccount] = bytes
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertEqual(model.pending, [marker])
        XCTAssertEqual(TestKeychain.items[ComputerStore.indexAccount], bytes)
        XCTAssertEqual(try TestKeychain.store.read([String].self, account: ComputerStore.recoveredIndexAccount), [ref.hostID])
        XCTAssertEqual(model.feedback, "Recovered the saved computer list.")
        let relaunched = AppModel(keychain: TestKeychain.store)
        XCTAssertEqual(relaunched.computers, model.computers)
        XCTAssertNil(relaunched.feedback)
        XCTAssertNil(relaunched.pairFeedback)
    }
    @MainActor func testRecoveryPreservesADamagedRecoveredIndexToo() throws {
        let (_, ref) = try fixture()
        let bytes = Data("incompatible index".utf8)
        TestKeychain.items[ComputerStore.indexAccount] = bytes
        TestKeychain.items[ComputerStore.recoveredIndexAccount] = bytes
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertEqual(TestKeychain.items[ComputerStore.indexAccount], bytes)
        XCTAssertEqual(TestKeychain.items[ComputerStore.recoveredIndexAccount], bytes)
    }
    @MainActor func testDamagedIndexNamesUnrecoverableComputerAndKeepsItsItem() throws {
        let (_, ref) = try fixture()
        let damagedID = "00000000-0000-4000-8000-000000000002"
        let bytes = Data("incompatible computer".utf8)
        TestKeychain.items[ComputerStore.indexAccount] = Data("incompatible index".utf8)
        TestKeychain.items[ComputerStore.account(damagedID)] = bytes
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertTrue(model.feedback?.contains("1 saved computer needs pairing again.") == true)
        XCTAssertEqual(TestKeychain.items[ComputerStore.account(damagedID)], bytes)
        let relaunched = AppModel(keychain: TestKeychain.store)
        XCTAssertNil(relaunched.feedback)
        XCTAssertNil(relaunched.pairFeedback)
    }
    @MainActor func testDamagedMarkersAndLegacyPairingExplainWhatCouldNotBeRead() throws {
        for (account, expected) in [(ComputerStore.pendingAccount, "Saved unconfirmed actions could not be read."),
                                    (ComputerStore.legacyAccount, "1 saved computer needs pairing again.")] {
            let (_, ref) = try fixture()
            let bytes = Data("incompatible item".utf8)
            TestKeychain.items[account] = bytes
            let model = AppModel(keychain: TestKeychain.store)
            XCTAssertTrue(model.storageReady)
            XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
            XCTAssertTrue(model.feedback?.contains(expected) == true)
            XCTAssertEqual(model.feedback, model.pairFeedback)
            XCTAssertEqual(TestKeychain.items[account], bytes)
            XCTAssertNil(AppModel(keychain: TestKeychain.store).feedback)
        }
    }
    @MainActor func testUnreadableComputersAreCountedWithoutHostIDs() throws {
        let (_, ref) = try fixture()
        let other = "00000000-0000-4000-8000-000000000002"
        try TestKeychain.store.write([ref.hostID, other], account: ComputerStore.indexAccount)
        for id in [ref.hostID, other] { TestKeychain.items[ComputerStore.account(id)] = Data("damaged".utf8) }
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertEqual(model.feedback, "2 saved computers need pairing again.")
        let relaunched = AppModel(keychain: TestKeychain.store)
        XCTAssertNil(relaunched.feedback)
        XCTAssertNil(relaunched.pairFeedback)
    }

    @MainActor func testDisappearedThreadSettlesAnswerNeutrally() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.pending, [marker])
        let empty = try JSONDecoder().decode(Shell.self, from: Data(#"{"hostId":"\#(ref.hostID)","host":{"hostId":"\#(ref.hostID)","name":"Laptop","threads":[],"projects":[],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        try XCTUnwrap(HostConnection.instances.last).push(.shell(empty))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertFalse(model.answering(ref.hostID))
        XCTAssertEqual(model.feedback, "That request is no longer waiting.")
        model.phase(.background)
    }

    /// The badge and the groups are kept between redraws, and every new list from the computer is grouped afresh.
    @MainActor func testThreadsBadgeAndGroupsFollowEveryChangeToTheList() async throws {
        let (_, ref) = try fixture()
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.threadsBadge, 0)
        XCTAssertTrue(model.focusThreads().questions.isEmpty)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        try connection.push(.shell(changeShell(requests: [["id": "asked", "kind": "permission", "text": "Which branch?", "options": []]])))
        XCTAssertEqual(model.threadsBadge, 1)
        XCTAssertEqual(model.focusThreads().questions.map(\.ref), [ref])
        XCTAssertEqual(model.focusThreads(query: "branch").questions.map(\.ref), [ref])
        XCTAssertTrue(model.focusThreads(query: "nowhere").isEmpty)
        // Two requests in one thread are one thread that needs the user, as the desktop counts it.
        try connection.push(.shell(changeShell(requests: [["id": "asked", "kind": "permission", "text": "Which branch?", "options": []],
                                                          ["id": "also", "kind": "permission", "text": "Read the notes?", "options": []]])))
        XCTAssertEqual(model.threadsBadge, 1, "The badge counts threads, not requests")
        try connection.push(.shell(changeShell()))
        XCTAssertEqual(model.threadsBadge, 0)
        XCTAssertTrue(model.focusThreads().questions.isEmpty)
        XCTAssertTrue(model.focusThreads(query: "branch").isEmpty)
        // A thread that finished unseen is marked on its row, unless it is the one open here, and doesn't add to the badge;
        // another computer's filter shows nothing.
        var unseen = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(HostConnection.shell)) as? [String: Any])
        var host = try XCTUnwrap(unseen["host"] as? [String: Any])
        var threads = try XCTUnwrap(host["threads"] as? [[String: Any]])
        threads[0]["finishedUnread"] = true; host["threads"] = threads; unseen["host"] = host
        try connection.push(.shell(JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: unseen))))
        XCTAssertEqual(model.threadsBadge, 0)
        XCTAssertEqual(model.focusThreads().unreadFinishedCount, 1)
        XCTAssertEqual(model.focusThreads(opened: ref).unreadFinishedCount, 0)
        XCTAssertFalse(model.focusThreads(show: .only(ref.hostID)).isEmpty)
        XCTAssertTrue(model.focusThreads(show: .only("another computer")).isEmpty)
        model.phase(.background)
    }

    @MainActor func testSnoozedGroupsAndBadgeWakeTogether() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        var source = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(HostConnection.shell)) as? [String: Any])
        var host = try XCTUnwrap(source["host"] as? [String: Any])
        var threads = try XCTUnwrap(host["threads"] as? [[String: Any]])
        threads[0]["snoozedUntil"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(1))
        host["threads"] = threads; source["host"] = host
        try connection.push(.shell(JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: source))))
        XCTAssertEqual(model.focusThreads().snoozed.map(\.ref), [ref])
        XCTAssertTrue(model.focusThreads().recent.isEmpty)
        XCTAssertEqual(model.threadsBadge, 0)
        // No new shell arrives: the phone's own clock invalidates its cached grouping.
        await until { model.focusThreads().snoozed.isEmpty }
        XCTAssertEqual(model.focusThreads().recent.map(\.ref), [ref])
        // A later snooze still arms the clock after the first expired through a synchronous list read.
        threads[0]["snoozedUntil"] = ISO8601DateFormatter().string(from: Date().addingTimeInterval(1))
        host["threads"] = threads; source["host"] = host
        try connection.push(.shell(JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: source))))
        XCTAssertEqual(model.focusThreads().snoozed.map(\.ref), [ref])
        await until { model.focusThreads().snoozed.isEmpty }
        XCTAssertEqual(model.focusThreads().recent.map(\.ref), [ref])
        // Even a stale snooze field never hides a new request or its badge.
        threads[0]["snoozedUntil"] = "2099-01-01T00:00:00Z"
        threads[0]["requests"] = [["id":"ask", "kind":"permission", "text":"Approve?", "options":[]]]
        host["threads"] = threads; source["host"] = host
        try connection.push(.shell(JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: source))))
        XCTAssertEqual(model.focusThreads().questions.map(\.ref), [ref])
        XCTAssertTrue(model.focusThreads().snoozed.isEmpty)
        XCTAssertEqual(model.threadsBadge, 1)
        model.phase(.background)
    }

    @MainActor func testDamagedComputerInReadableIndexExplainsPairingAgain() throws {
        let (_, ref) = try fixture()
        TestKeychain.items[ComputerStore.account(ref.hostID)] = Data("incompatible computer".utf8)
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertTrue(model.storageReady)
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertTrue(model.feedback?.contains("1 saved computer needs pairing again.") == true)
    }
    @MainActor func testRecoveryRefusesInaccessibleItemsWithoutWritingAnIndex() throws {
        let (_, ref) = try fixture()
        let bytes = Data("incompatible index".utf8)
        TestKeychain.items[ComputerStore.indexAccount] = bytes
        TestKeychain.unreadableAccount = ComputerStore.account(ref.hostID)
        let model = AppModel(keychain: TestKeychain.store)
        XCTAssertFalse(model.storageReady)
        XCTAssertTrue(model.computers.isEmpty)
        XCTAssertEqual(TestKeychain.items[ComputerStore.indexAccount], bytes)
        XCTAssertNil(TestKeychain.items[ComputerStore.recoveredIndexAccount])
        XCTAssertEqual(model.feedback, "Secure connection details could not be read. Unlock this iPhone and return to Sotto.")
        TestKeychain.unreadableAccount = nil
    }
    @MainActor private func changeShell(status: String = "idle", requests: [[String: Any]] = [], error: String? = nil, deliveries: [[String: Any]] = []) throws -> Shell {
        var shell = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(HostConnection.shell)) as? [String: Any])
        var host = try XCTUnwrap(shell["host"] as? [String: Any])
        var threads = try XCTUnwrap(host["threads"] as? [[String: Any]])
        threads[0]["status"] = status; threads[0]["requests"] = requests
        host["threads"] = threads; shell["host"] = host; shell["error"] = error
        shell["deliveries"] = deliveries
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: JSONSerialization.data(withJSONObject: shell))
        return try HostConnection.shell.decode(Shell.self)
    }
    /// The computer's shell with its one thread settled or not, listed or held back, and busy or not.
    @MainActor private func shelfShell(settled: Bool, listed: Bool = true, busy: Bool = false) throws -> Shell {
        var shell = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(HostConnection.shell)) as? [String: Any])
        var host = try XCTUnwrap(shell["host"] as? [String: Any])
        var threads = try XCTUnwrap((shell["heldThreads"] as? [[String: Any]]) ?? (host["threads"] as? [[String: Any]]))
        if settled { threads[0]["workspaceSettledAt"] = "2026-11-02T12:00:00.000Z" } else { threads[0].removeValue(forKey: "workspaceSettledAt") }
        host["threads"] = listed ? threads : []; shell["host"] = host
        shell["heldThreads"] = threads; shell["busyThreadIds"] = busy ? ["t"] : []; shell["settledHeldBack"] = listed ? 0 : 1
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: JSONSerialization.data(withJSONObject: shell))
        return try HostConnection.shell.decode(Shell.self)
    }
    @MainActor func testUndoPressesTheOtherOneAndNeverGoesQuietWhenItCannot() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        _ = try shelfShell(settled: true)
        await model.shelve(ref, .settle)
        XCTAssertEqual(model.feedback, "Moved to Settled.")
        XCTAssertEqual(model.shelfUndoOffered?.action, .restore)
        _ = try shelfShell(settled: false)
        await model.undoShelf()
        XCTAssertEqual(connection.commands.last?["type"], .string("restore-thread"))
        XCTAssertEqual(model.feedback, "Restored.")
        XCTAssertEqual(model.shelfUndoOffered?.action, .settle)
        // The computer can't take it yet: the press says why, and sends nothing.
        var sent = connection.commands.count
        try connection.push(.shell(shelfShell(settled: false, busy: true)))
        let held = try XCTUnwrap(model.actionHeld(ref))
        await model.undoShelf()
        XCTAssertEqual(model.feedback, held)
        XCTAssertEqual(connection.commands.count, sent)
        // Restored on the desktop after a Settle here: Undo is no longer offered, and a press already on its way sends nothing.
        model.feedback = nil
        try connection.push(.shell(shelfShell(settled: false)))
        _ = try shelfShell(settled: true)
        await model.shelve(ref, .settle)
        XCTAssertEqual(model.shelfUndoOffered?.action, .restore)
        try connection.push(.shell(shelfShell(settled: false)))
        XCTAssertNil(model.shelfUndoOffered)
        sent = connection.commands.count
        await model.undoShelf()
        XCTAssertEqual(connection.commands.count, sent)
        XCTAssertEqual(model.feedback, "Moved to Settled.", "The words stay; only Undo goes")
        model.phase(.background)
    }
    @MainActor func testRestoringAThreadReadFromTheShelfMovesItToTheListAndOffersUndo() async throws {
        let (_, ref) = try fixture()
        HostConnection.features = ["host-folders", Wire.settledThreadsFeature]
        _ = try shelfShell(settled: true, listed: false)
        let threads = try XCTUnwrap(HostConnection.shell["heldThreads"])
        HostConnection.settledPage = .object(["threads": threads, "next": .null])
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        await model.readOlderSettled(show: .all, first: true)
        XCTAssertEqual(model.olderSettledRows(show: .all).map(\.ref), [ref])
        XCTAssertEqual(model.shelfAction(ref), .restore, "A row read from the computer offers Restore without a list entry")
        _ = try shelfShell(settled: false)
        await model.shelve(ref, .restore)
        XCTAssertEqual(connection.commands.last?["type"], .string("restore-thread"))
        XCTAssertEqual(model.feedback, "Restored.")
        XCTAssertTrue(model.olderSettledRows(show: .all).isEmpty, "Its row is now the list's")
        XCTAssertEqual(model.shelfUndoOffered?.action, .settle)
        _ = try shelfShell(settled: true)
        await model.undoShelf()
        XCTAssertEqual(connection.commands.last?["type"], .string("settle-thread"))
        XCTAssertEqual(model.feedback, "Moved to Settled.")
        model.phase(.background)
    }
    @MainActor private func modelWithMarker(_ marker: PendingOperation) throws -> AppModel {
        try TestKeychain.store.write([marker], account: ComputerStore.pendingAccount)
        return AppModel(keychain: TestKeychain.store)
    }
    @MainActor func testOwnCompletedReceiptConfirmsAnAnswerEvenWhileItsRequestStillAppears() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Answer sent.")
        XCTAssertTrue(model.answerConfirmed("request", in: ref), "A Threads card may say Answered")
    }
    @MainActor func testUnknownReceiptAndDisappearedRequestSettleNeutrallyDespiteUnrelatedShellError() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "old", kind: "answer")
        _ = try changeShell(requests: [["id": "next", "kind": "permission", "text": "Read files?", "options": []]], error: "Another thread failed")
        HostConnection.mayAnswer = true
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "That request is no longer waiting.")
        XCTAssertFalse(model.answerConfirmed("old", in: ref), "A request that left without a receipt is not an answer")
        XCTAssertTrue(model.canAnswer(try XCTUnwrap(model.thread(ref)?.requests.first), in: ref))
    }
    @MainActor func testUncertainOrMissingRequestThreadDoesNotConfirmAnAnswer() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": [], "delivery": "uncertain"]])
        HostConnection.receipt = .object(["status": .string("unknown")])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.pending, [marker])
        let missing = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: "missing", requestID: "request", kind: "answer")
        let missingModel = try modelWithMarker(missing)
        missingModel.phase(.active); await missingModel.waitForActivation()
        XCTAssertTrue(missingModel.pending.isEmpty)
        XCTAssertEqual(missingModel.feedback, "That request is no longer waiting.")
        XCTAssertNotEqual(missingModel.feedback, "Answer sent.")
        model.phase(.background); missingModel.phase(.background)
    }
    @MainActor func testOwnCompletedReceiptConfirmsAnswerAfterPushBeforeCommandReply() async throws {
        let (model, ref) = try fixture()
        HostConnection.mayAnswer = true
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        model.phase(.active); await model.waitForActivation()
        let request = try XCTUnwrap(model.thread(ref)?.requests.first)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        connection.afterReply = { op in
            if op == "command" { connection.push(.shell(try! self.changeShell())) }
        }
        await model.answer(request, in: ref, choice: "allow")
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Answer sent.")
        XCTAssertEqual(connection.operations.filter { $0 == "command" }.count, 1)
        XCTAssertEqual(connection.operations.filter { $0 == "receipt" }.count, 1)
    }
    /// The reply to a command is the shell after it. A second read sent the whole shell again, megabytes on a computer
    /// with many threads, on the one socket every other message waits behind (November 2, 2026).
    @MainActor func testAnAnswerReadsItsReceiptWithoutTheWholeShellAgain() async throws {
        let (model, ref) = try fixture()
        HostConnection.mayAnswer = true
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        model.phase(.active); await model.waitForActivation()
        let request = try XCTUnwrap(model.thread(ref)?.requests.first)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        await model.answer(request, in: ref, choice: "allow")
        XCTAssertEqual(connection.operations.filter { $0 == "command" }.count, 1)
        XCTAssertEqual(connection.operations.filter { $0 == "receipt" }.count, 1, "Its own receipt still confirms the answer")
        XCTAssertEqual(connection.operations.filter { $0 == "shell" }.count, 0, "The reply already was the shell")
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Answer sent.")
        model.phase(.background)
    }
    @MainActor func testReconnectReceiptCheckSurvivesANewerDisappearancePush() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        HostConnection.afterGreeting = { connection in
            connection.afterReply = { op in
                if op == "shell" { connection.push(.shell(try! self.changeShell())) }
            }
        }
        let model = try modelWithMarker(marker)
        let settled = expectation(description: "The reconnected answer marker settles")
        let observation = model.$pending.filter { $0.isEmpty }.prefix(1).sink { _ in settled.fulfill() }
        defer { observation.cancel(); model.phase(.background) }
        model.phase(.active); await model.waitForActivation()
        await fulfillment(of: [settled], timeout: 10)
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Answer sent.")
        let connection = try XCTUnwrap(HostConnection.instances.last)
        XCTAssertEqual(connection.operations.filter { $0 == "receipt" }.count, 1)
        XCTAssertEqual(connection.operations.filter { $0 == "command" }.count, 0)
    }
    @MainActor func testReconnectReceiptCheckSurvivesADisappearancePushBeforeHelloReturns() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        HostConnection.afterGreeting = { connection in connection.push(.shell(try! self.changeShell())) }
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Answer sent.")
        let connection = try XCTUnwrap(HostConnection.instances.last)
        XCTAssertEqual(connection.operations.filter { $0 == "receipt" }.count, 1)
        XCTAssertEqual(connection.operations.filter { $0 == "command" }.count, 0)
    }
    @MainActor func testOlderHostCompletedReceiptDoesNotConfirmAnAnswer() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed")])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.pending, [marker])
        XCTAssertNotEqual(model.feedback, "Answer sent.")
        try XCTUnwrap(HostConnection.instances.last).push(.shell(try changeShell()))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "That request is no longer waiting.")
    }
    @MainActor func testRefusedAnswerReceiptFollowedByDesktopResolutionSettlesNeutrally() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(false), "error": .object(["code": .string("unavailable"), "message": .string("Answer refused")])])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.pending, [marker])
        try XCTUnwrap(HostConnection.instances.last).push(.shell(try changeShell()))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "That request is no longer waiting.")
    }
    @MainActor func testConnectingAgainWaitsForTheAttemptInFlightAndItsReceiptCheck() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "answerDelivered": .bool(true)])
        let model = try modelWithMarker(marker)
        let joined = expectation(description: "The second connect returns once the first has checked its receipts")
        // Activation's own reconnect is the attempt in flight; this asks again before it finishes.
        HostConnection.afterGreeting = { _ in
            HostConnection.afterGreeting = nil
            Task {
                await model.connect(ref.hostID)
                XCTAssertTrue(model.pending.isEmpty)
                XCTAssertEqual(model.feedback, "Answer sent.")
                joined.fulfill()
            }
        }
        model.phase(.active)
        await fulfillment(of: [joined], timeout: 10)
        XCTAssertEqual(HostConnection.instances.last?.operations.filter { $0 == "receipt" }.count, 1, "The second request starts no connect of its own")
    }
    @MainActor func testCompletedReceiptWithErrorDoesNotConfirmAnAnswer() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        HostConnection.receipt = .object(["status": .string("completed"), "error": .object(["code": .string("unavailable"), "message": .string("Answer refused")])])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.pending, [marker])
        XCTAssertNotEqual(model.feedback, "Answer sent.")
    }
    @MainActor func testLiveReplySettlementPreservesUnrelatedFeedback() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.loseAcknowledgement = true
        model.drafts[ref.id] = "Continue"
        await model.send(ref)
        let marker = try XCTUnwrap(model.pending.first)
        model.feedback = "Studio Mac could not be reached."
        connection.push(.shell(try changeShell(deliveries: [["threadId": ref.threadID, "draftId": try XCTUnwrap(marker.draftID), "status": "accepted"]])))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Studio Mac could not be reached.")
    }
    @MainActor func testLiveAnswerSettlementPreservesUnrelatedFeedback() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        model.feedback = "Removed Studio Mac."
        XCTAssertEqual(model.pending, [marker])
        try XCTUnwrap(HostConnection.instances.last).push(.shell(try changeShell()))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "Removed Studio Mac.")
        XCTAssertFalse(HostConnection.instances.flatMap(\.operations).contains("command"))
    }
    @MainActor func testStopRemainsAvailableAfterAReplyAcknowledgementIsLost() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.loseAcknowledgement = true
        model.drafts[ref.id] = "Continue"
        await model.send(ref)
        XCTAssertEqual(model.pending(for: ref).map(\.kind), ["reply"])
        connection.push(.shell(try changeShell(status: "running")))
        XCTAssertTrue(model.canInterrupt(ref))
        await model.interrupt(ref)
        XCTAssertEqual(model.pending(for: ref).map(\.kind), ["reply", "interrupt"])
        XCTAssertFalse(model.canInterrupt(ref), "An unconfirmed stop must not create duplicate stops")
    }
    @MainActor func testLiveShellSettlesALostReplyWithoutCheckingAgainOrResending() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.loseAcknowledgement = true
        model.drafts[ref.id] = "Continue"
        await model.send(ref)
        let marker = try XCTUnwrap(model.pending.first)
        let accepted = try changeShell(deliveries: [["threadId": ref.threadID, "draftId": try XCTUnwrap(marker.draftID), "status": "accepted"]])
        connection.onPush?(.shell(accepted), 1)
        XCTAssertEqual(model.pending, [marker], "An older shell cannot confirm delivery")
        connection.push(.shell(accepted))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertTrue(model.canSend(ref))
        XCTAssertNil(model.feedback, "Only this marker's delivery message is cleared")
        XCTAssertEqual(connection.operations.filter { $0 == "command" }.count, 1)
        // One read asks whether the computer is still carrying the command out; it didn't know it, so nothing more.
        XCTAssertEqual(connection.operations.filter { $0 == "receipt" }.count, 1)
        XCTAssertEqual(try TestKeychain.store.read([PendingOperation].self, account: ComputerStore.pendingAccount), [])
    }
    @MainActor func testLiveShellSettlesAnAnswerAndRestoresAFailedReply() async throws {
        let (_, ref) = try fixture()
        let answer = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, requestID: "request", kind: "answer")
        _ = try changeShell(requests: [["id": "request", "kind": "permission", "text": "Read files?", "options": []]])
        let model = try modelWithMarker(answer)
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        try connection.push(.shell(changeShell()))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.feedback, "That request is no longer waiting.")
        HostConnection.loseAcknowledgement = true
        model.drafts[ref.id] = "Keep this reply"
        await model.send(ref)
        let reply = try XCTUnwrap(model.pending.first)
        connection.push(.shell(try changeShell(deliveries: [["threadId": ref.threadID, "draftId": try XCTUnwrap(reply.draftID), "status": "failed"]])))
        XCTAssertTrue(model.pending.isEmpty)
        XCTAssertEqual(model.failedReplies[ref.id], "Keep this reply")
        model.restoreReply(ref)
        XCTAssertEqual(model.drafts[ref.id], "Keep this reply")
        XCTAssertTrue(model.online(ref.hostID))
    }
    /// Add to prompt writes the words after the draft as the desktop's reply quote and asks that box for focus (ADR-0129).
    @MainActor func testQuotingAReplyAddsToTheDraftAndFocusesItsBox() throws {
        let (model, ref) = try fixture()
        model.drafts[ref.id] = "Do this:"
        XCTAssertTrue(model.quoteReply("Read the saved draft first.", into: ref.id))
        XCTAssertEqual(model.drafts[ref.id], "Do this:\n\nFrom your earlier reply:\n> Read the saved draft first.\n\n")
        let first = try XCTUnwrap(model.draftStore.focus)
        XCTAssertEqual(first.key, ref.id)
        XCTAssertTrue(model.quoteReply("Then skip the write-back.", into: ref.id))
        XCTAssertNotEqual(model.draftStore.focus, first, "A second quote asks for focus again")
        let watcher = model.watcherDraftKey(ref.hostID)
        XCTAssertFalse(model.quoteReply(" \n ", into: watcher))
        XCTAssertNil(model.drafts[watcher])
        XCTAssertEqual(model.draftStore.focus?.key, ref.id)
    }
    @MainActor func testMarkerStorageFailureDuringPushDoesNotDisconnectComputer() async throws {
        let (_, ref) = try fixture()
        let marker = PendingOperation(hostID: ref.hostID, clientID: "phone", threadID: ref.threadID, draftID: "draft", kind: "reply")
        let model = try modelWithMarker(marker)
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        TestKeychain.locked = true
        connection.push(.shell(try changeShell(deliveries: [["threadId": ref.threadID, "draftId": "draft", "status": "accepted"]])))
        TestKeychain.locked = false
        XCTAssertEqual(model.pending, [marker])
        XCTAssertTrue(model.online(ref.hostID))
        XCTAssertEqual(connection.disconnects, 0)
    }
    @MainActor private func shellWithAnswerAuthority(_ allowed: Bool) throws -> Shell {
        var shell = try XCTUnwrap(JSONSerialization.jsonObject(with: JSONEncoder().encode(HostConnection.shell)) as? [String: Any])
        shell["clientCapabilities"] = ["mayAnswer": allowed]
        return try JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: shell))
    }
    @MainActor func testLiveShellRefreshesAnswerAuthorityAndIgnoresStaleUpdates() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        XCTAssertFalse(model.mayAnswer(ref.hostID))
        connection.push(.shell(try shellWithAnswerAuthority(true)))
        XCTAssertTrue(model.mayAnswer(ref.hostID))
        connection.onPush?(.shell(try shellWithAnswerAuthority(false)), 1)
        XCTAssertTrue(model.mayAnswer(ref.hostID), "An old shell must not revoke newer authority")
        connection.push(.shell(try shellWithAnswerAuthority(false)))
        XCTAssertFalse(model.mayAnswer(ref.hostID))
        connection.push(.shell(try shellWithAnswerAuthority(true)))
        connection.push(.shell(try HostConnection.shell.decode(Shell.self)))
        XCTAssertTrue(model.mayAnswer(ref.hostID), "Older hosts omit the optional field; keep their hello authority")
    }
    @MainActor func testHelloDoesNotReplaceNewerPushedAnswerAuthority() async throws {
        let (model, ref) = try fixture()
        HostConnection.afterGreeting = { connection in
            connection.push(.shell(try! self.shellWithAnswerAuthority(true)))
        }
        model.phase(.active); await model.waitForActivation()
        XCTAssertTrue(model.mayAnswer(ref.hostID))
    }
    @MainActor func testOlderHostHelloSuppliesAuthorityAfterANewerShellPush() async throws {
        let (model, ref) = try fixture()
        HostConnection.mayAnswer = true
        HostConnection.afterGreeting = { connection in
            connection.push(.shell(try! HostConnection.shell.decode(Shell.self)))
        }
        model.phase(.active); await model.waitForActivation()
        XCTAssertTrue(model.mayAnswer(ref.hostID))
    }
    @MainActor func testAThreadReadFailureDoesNotDisconnectItsOnlineComputer() async throws {
        let (model, ref) = try fixture()
        await model.select(ref)
        HostConnection.failDetail = true
        model.phase(.active)
        await model.reconnectAll()
        XCTAssertTrue(model.online(ref.hostID), "The session and shell succeeded; a failed thread read must not require reconnecting")
        XCTAssertEqual(HostConnection.instances.last?.disconnects, 0)
    }
    @MainActor func testOpeningAThreadUsesTheObservedDetailOnce() async throws {
        let (model, ref) = try fixture()
        model.phase(.active)
        await model.reconnectAll()
        await model.select(ref)
        XCTAssertEqual(model.detail(for: ref)?.messages.first?.text, "Ready")
        XCTAssertEqual(HostConnection.instances.last?.operations.filter { $0 == "detail" }.count, 0,
                       "observe already sent the initial detail; do not download it again")
        XCTAssertEqual(HostConnection.instances.last?.operations.filter { $0 == "shell" }.count, 0,
                       "No pending delivery needs another copy of the shell")
    }
    @MainActor func testSeveralMissingDeltaBasesShareOneReadAndCannotRestoreAClosedThread() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let started = expectation(description: "Full detail read after a revision gap")
        connection.detailStarted = { started.fulfill() }; HostConnection.holdDetail = true
        let delta = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":8,"revision":9,"messageDeltas":[],"activityDeltas":[]}"#.utf8))
        connection.push(.delta(threadID: "t", value: delta))
        connection.push(.delta(threadID: "t", value: delta))
        await fulfillment(of: [started], timeout: 10)
        XCTAssertEqual(connection.operations.filter { $0 == "detail" }.count, 1)
        await model.select(nil)
        connection.heldDetail?.resume(returning: HostConnection.detail); connection.heldDetail = nil
        XCTAssertNil(model.selected)
        XCTAssertNil(model.detail(for: ref))
        XCTAssertTrue(model.online(ref.hostID))
    }
    @MainActor func testFinalDeltaDuringRepairTriggersAnotherRead() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        HostConnection.holdDetail = true
        let first = expectation(description: "First repair")
        let second = expectation(description: "Repair includes final missed delta")
        connection.detailStarted = { first.fulfill() }
        func delta(_ base: Int, _ revision: Int) throws -> ThreadDetailDelta {
            try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":\#(base),"revision":\#(revision),"messageDeltas":[],"activityDeltas":[]}"#.utf8))
        }
        connection.push(.delta(threadID: "t", value: try delta(8, 9)))
        await fulfillment(of: [first], timeout: 10)
        connection.push(.delta(threadID: "t", value: try delta(9, 10)))
        connection.detailStarted = { second.fulfill() }
        let older = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":9,"messages":[]}"#.utf8))
        connection.heldDetail?.resume(returning: older); connection.heldDetail = nil
        await fulfillment(of: [second], timeout: 10)
        XCTAssertEqual(connection.operations.filter { $0 == "detail" }.count, 2)
        let final = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":10,"messages":[]}"#.utf8))
        connection.heldDetail?.resume(returning: final); connection.heldDetail = nil
        // No later push can rescue the display: the repair itself must reach the final revision.
        let deadline = Date().addingTimeInterval(10)
        while model.detail(for: ref)?.revision != 10 && Date() < deadline { await Task.yield() }
        XCTAssertEqual(model.detail(for: ref)?.revision, 10)
    }
    /// Show earlier messages on a working thread (ADR-0194). An update taken in while the wider answer is on its way leaves
    /// that answer older than the copy held, so the thread is read again; that read comes at the revision the phone now
    /// holds and still takes its place, or the earlier messages never show (Zach, November 12, 2026).
    @MainActor func testShowEarlierMessagesKeepsItsAnswerWhenAnUpdateComesFirst() async throws {
        let (model, ref) = try fixture()
        func json(_ text: String) throws -> JSONValue { try JSONDecoder().decode(JSONValue.self, from: Data(text.utf8)) }
        HostConnection.features = ["host-folders", StepWindow.feature]
        HostConnection.detail = try json(#"{"threadId":"t","revision":1,"earlierAvailable":true,"earlierSteps":200,"messages":[{"id":"m","role":"assistant","text":"Ready"}]}"#)
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        XCTAssertEqual(model.detail(for: ref)?.messages.map(\.id), ["m"])
        HostConnection.earlierHandler = { connection in
            // An update the computer sent before its answer, taken in first.
            let delta = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":1,"revision":2,"messageDeltas":[{"id":"m","appendText":" now"}],"activityDeltas":[]}"#.utf8))
            connection.push(.delta(threadID: "t", value: delta))
            // The thread read again, from the window's new start.
            HostConnection.detail = try json(#"{"threadId":"t","revision":2,"messages":[{"id":"e","role":"user","text":"Earlier"},{"id":"m","role":"assistant","text":"Ready now"}]}"#)
            return try json(#"{"threadId":"t","revision":1,"messages":[{"id":"e","role":"user","text":"Earlier"},{"id":"m","role":"assistant","text":"Ready"}]}"#)
        }
        await model.earlier(ref)
        XCTAssertEqual(model.detail(for: ref)?.messages.map(\.id), ["e", "m"], "The earlier message shows")
        XCTAssertEqual(model.detail(for: ref)?.messages.last?.text, "Ready now", "The update is kept")
        XCTAssertEqual(model.detail(for: ref)?.revision, 2)
    }
    @MainActor func testAShellThatChangesNothingRedrawsNothing() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        var published = 0
        let watching = model.objectWillChange.sink { published += 1 }
        defer { watching.cancel() }
        // A working thread's computer sends its list many times a second, most of them the same as the last.
        connection.push(.shell(try HostConnection.shell.decode(Shell.self)))
        connection.push(.shell(try HostConnection.shell.decode(Shell.self)))
        XCTAssertEqual(published, 0, "Every view watches the model, so an unchanged shell must not publish on it")
        connection.push(.shell(try newerShell()))
        XCTAssertGreaterThan(published, 0)
        XCTAssertEqual(model.thread(ref)?.title, "New title")
    }
    @MainActor func testANewRevisionOfTheOpenThreadPublishesOnlyOnItsStore() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        var onModel = 0, onStore = 0
        let watchingModel = model.objectWillChange.sink { onModel += 1 }
        let watchingStore = model.detailStore.objectWillChange.sink { onStore += 1 }
        defer { watchingModel.cancel(); watchingStore.cancel() }
        let delta = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":1,"revision":2,"messageDeltas":[{"id":"m","appendText":" now"}],"activityDeltas":[]}"#.utf8))
        connection.push(.delta(threadID: "t", value: delta))
        XCTAssertEqual(model.detail(for: ref)?.messages.first?.text, "Ready now")
        XCTAssertGreaterThan(onStore, 0)
        XCTAssertEqual(onModel, 0, "A reply arriving a few words at a time redraws the conversation, not every view")
    }
    @MainActor private func newerShell() throws -> Shell {
        let json = String(decoding: try JSONEncoder().encode(HostConnection.shell), as: UTF8.self)
            .replacingOccurrences(of: "\"Thread\"", with: "\"New title\"")
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(json.utf8))
        return try HostConnection.shell.decode(Shell.self)
    }
    @MainActor func testHelloCannotReplaceAShellReceivedAfterIt() async throws {
        let (model, ref) = try fixture()
        HostConnection.afterGreeting = { connection in connection.push(.shell(try! self.newerShell())) }
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.thread(ref)?.title, "New title")
    }
    @MainActor func testCommandReplyCannotReplaceANewerShellPush() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.afterReply = { op in if op == "command" { connection.push(.shell(try! self.newerShell())) } }
        model.drafts[ref.id] = "Continue"
        await model.send(ref)
        XCTAssertEqual(model.thread(ref)?.title, "New title")
    }
    @MainActor func testDisconnectDuringHelloCannotMarkComputerOnlineAgain() async throws {
        let (model, ref) = try fixture()
        HostConnection.afterGreeting = { connection in connection.onDisconnect?() }
        model.phase(.active); await model.waitForActivation()
        XCTAssertEqual(model.status(ref.hostID), .unreachable)
    }
    @MainActor func testLiveShellTracksForegroundBackgroundAndCompletedWork() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let original = String(decoding: try JSONEncoder().encode(HostConnection.shell), as: UTF8.self)
        func push(status: String, extra: String = "") async throws {
            let shell = original.replacingOccurrences(of: #""status":"idle""#, with: #""status":"\#(status)"\#(extra)"#)
            let frame = try await Wire.readFrame(Data(#"{"v":1,"event":"shell","state":\#(shell)}"#.utf8))
            connection.push(frame)
        }
        try await push(status: "running")
        XCTAssertEqual(ThreadState(try XCTUnwrap(model.thread(ref))), .working)
        XCTAssertEqual(ThreadGroups.working(model.lists).map(\.id), [ref.id])
        try await push(status: "idle", extra: #", "backgroundWork":[{"type":"subagent","id":"00000000-0000-4000-8000-000000000002","label":"Checking"}]"#)
        XCTAssertEqual(ThreadState(try XCTUnwrap(model.thread(ref))), .working)
        XCTAssertEqual(ThreadGroups.working(model.lists).map(\.id), [ref.id])
        XCTAssertTrue(ThreadGroups.merged(model.lists, filter: .done).isEmpty)
        try await push(status: "idle", extra: #", "backgroundWork":[]"#)
        XCTAssertEqual(ThreadState(try XCTUnwrap(model.thread(ref))), .done)
        XCTAssertTrue(ThreadGroups.working(model.lists).isEmpty)
        XCTAssertEqual(connection.disconnects, 0)
    }

    @MainActor func testStreamingDeltasKeepModelAndDetailMetaAtZeroAndMarkTailAppend() async throws {
        let (model, ref) = try fixture()
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":1,"messages":[{"id":"m0","role":"user","text":"Hi"},{"id":"m1","role":"assistant","text":"Ready"}],"activities":[{"id":"a1","sequence":1,"kind":"command","status":"running","title":"Running","command":"swift test"}]}"#.utf8))
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        let connection = try XCTUnwrap(HostConnection.instances.last)
        XCTAssertEqual(model.detailMetaStore.shownRef, ref)
        XCTAssertTrue(model.detailMetaStore.hasCompactionHistory)
        XCTAssertEqual(model.detailMetaStore.runningStep?.line, "Running swift test")

        var onModel = 0, onMeta = 0, onDetail = 0
        let c1 = model.objectWillChange.sink { onModel += 1 }
        let c2 = model.detailMetaStore.objectWillChange.sink { onMeta += 1 }
        let c3 = model.detailStore.objectWillChange.sink { onDetail += 1 }
        defer { c1.cancel(); c2.cancel(); c3.cancel(); model.phase(.background) }

        let initialStructural = model.detailStore.structuralRevision
        for rev in 2...101 {
            let delta = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":\#(rev - 1),"revision":\#(rev),"messageDeltas":[{"id":"m1","appendText":" word"}],"activityDeltas":[]}"#.utf8))
            connection.push(.delta(threadID: "t", value: delta))
        }
        XCTAssertEqual(onModel, 0)
        XCTAssertEqual(onMeta, 0, "Text-only streaming deltas must not publish on DetailMetaStore")
        XCTAssertEqual(onDetail, 100)
        XCTAssertEqual(model.detailStore.lastChangeKind, .appendedLastMessage(threadID: "t", messageID: "m1"))
        XCTAssertEqual(model.detailStore.structuralRevision, initialStructural,
                       "Pure tail-append deltas must not bump structuralRevision")
        XCTAssertEqual(model.detail(for: ref)?.revision, 101)

        // Completing the running step bumps structuralRevision; a subsequent text-append delta before SwiftUI renders
        // overwrites lastChangeKind to .appendedLastMessage, while structuralRevision remains bumped so TimelineCache rebuilds.
        let done = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":101,"revision":102,"messageDeltas":[],"activityDeltas":[{"record":{"id":"a1","sequence":1,"kind":"command","status":"completed","title":"Ran","command":"swift test"}}]}"#.utf8))
        connection.push(.delta(threadID: "t", value: done))
        XCTAssertEqual(onMeta, 1)
        XCTAssertNil(model.detailMetaStore.runningStep)
        XCTAssertEqual(model.detailStore.lastChangeKind, .full)
        XCTAssertEqual(model.detailStore.structuralRevision, initialStructural + 1)

        let afterDoneAppend = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":102,"revision":103,"messageDeltas":[{"id":"m1","appendText":" done"}],"activityDeltas":[]}"#.utf8))
        connection.push(.delta(threadID: "t", value: afterDoneAppend))
        XCTAssertEqual(model.detailStore.lastChangeKind, .appendedLastMessage(threadID: "t", messageID: "m1"))
        XCTAssertEqual(model.detailStore.structuralRevision, initialStructural + 1,
                       "structuralRevision must stay bumped after an activity delta followed immediately by a text append")
    }

    @MainActor func testDraftPresenceStorePublishesOnlyOnEmptyAndLimitTransitions() throws {
        let (model, ref) = try fixture()
        var onPresence = 0, onModel = 0
        let c1 = model.draftPresenceStore.objectWillChange.sink { onPresence += 1 }
        let c2 = model.objectWillChange.sink { onModel += 1 }
        defer { c1.cancel(); c2.cancel() }

        var text = ""
        for ch in "Hello from Sotto iPhone!" {
            text.append(ch)
            model.drafts[ref.id] = text
        }
        XCTAssertEqual(onPresence, 1, "Intermediate keystrokes must not republish DraftPresenceStore")
        XCTAssertEqual(onModel, 0)
        XCTAssertTrue(model.draftPresenceStore.hasText(forKey: ref.id))
        model.drafts[ref.id] = "   \n  "
        XCTAssertEqual(onPresence, 2)
        XCTAssertFalse(model.draftPresenceStore.hasText(forKey: ref.id))
    }

    @MainActor func testTypingIntoOneBoxLeavesEveryOtherDraftAsItWas() throws {
        let (model, ref) = try fixture()
        let watcherKey = model.watcherDraftKey(ref.hostID)
        model.drafts = ["other/kept": "Words kept for later", watcherKey: String(repeating: "w", count: 20_001)]
        var onPresence = 0
        let c1 = model.draftPresenceStore.objectWillChange.sink { onPresence += 1 }
        defer { c1.cancel() }

        var text = ""
        for ch in "Hello" { text.append(ch); model.setDraft(text, forKey: ref.id) }
        XCTAssertEqual(model.drafts[ref.id], "Hello")
        XCTAssertEqual(onPresence, 1, "Only the box going from empty to words republishes")
        XCTAssertTrue(model.draftPresenceStore.hasText(forKey: ref.id))
        XCTAssertTrue(model.draftPresenceStore.hasText(forKey: "other/kept"), "Another box's draft stays")
        XCTAssertFalse(model.draftPresenceStore.withinWatcherLimit(forKey: watcherKey), "and so does Watcher's over its limit")

        model.setDraft("  ", forKey: ref.id)
        XCTAssertFalse(model.draftPresenceStore.hasText(forKey: ref.id), "White space alone is nothing to send")
        model.setDraft(String(repeating: "w", count: 20_000), forKey: watcherKey)
        XCTAssertTrue(model.draftPresenceStore.withinWatcherLimit(forKey: watcherKey), "Back within the limit")
        XCTAssertEqual(model.drafts["other/kept"], "Words kept for later")
    }

    @MainActor func testLeavingAThreadForAnotherDoesNotRetainEarlierThreadDetail() async throws {
        let (_, refA) = try fixture()
        let host = refA.hostID
        let refB = ThreadRef(hostID: host, threadID: "b")
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"hostId":"\#(host)","host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t","projectId":"p","title":"A","status":"idle","requests":[]},{"id":"b","projectId":"p","title":"B","status":"idle","requests":[]}],"projects":[{"id":"p","title":"Sotto"}],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()

        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":1,"messages":[{"id":"a1","role":"assistant","text":"Detail A"}]}"#.utf8))
        await model.select(refA)
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"b","revision":1,"messages":[{"id":"b1","role":"assistant","text":"Detail B"}]}"#.utf8))
        await model.select(refB)

        // ADR-0033: only the single open/just-left thread may be held during refresh; opening B drops A.
        HostConnection.failDetail = true
        await model.select(refA)
        XCTAssertNil(model.shown(for: refA), "Switching A -> B -> A must not retain A after leaving for B")
        model.phase(.background)
    }

    @MainActor func testCommandDispatchDoesNotFetchRedundantShell() async throws {
        let (model, ref) = try fixture()
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let before = connection.operations.filter { $0 == "shell" }.count
        model.drafts[ref.id] = "Continue"
        await model.send(ref)
        let after = connection.operations.filter { $0 == "shell" }.count
        XCTAssertEqual(after - before, 0, "command already returns a fresh Shell; dispatch must not fetch shell again")
        model.phase(.background)
    }

    @MainActor func testCrossHostThreadSelectDoesNotBlockOnPreviousHostUnsubscribe() async throws {
        let (_, ref1) = try fixture()
        let host2 = "00000000-0000-4000-8000-000000000002"
        let pairing2 = try JSONDecoder().decode(Pairing.self, from: Data(#"{"v":1,"hostId":"\#(host2)","clientId":"phone","token":"fixture2"}"#.utf8))
        let saved2 = SavedComputer(address: "https://forge.example.ts.net:8443", pairing: pairing2, reportedName: "Forge")
        try TestKeychain.store.write([ref1.hostID, host2], account: ComputerStore.indexAccount)
        try TestKeychain.store.write(saved2, account: ComputerStore.account(host2))
        HostConnection.shells[ref1.hostID] = HostConnection.shell
        HostConnection.shells[host2] = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"hostId":"\#(host2)","host":{"hostId":"\#(host2)","name":"Forge","threads":[{"id":"f","projectId":"fp","title":"Forge thread","status":"idle","requests":[]}],"projects":[{"id":"fp","title":"Forge Project"}],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()
        await model.select(ref1)

        var releaseUnsubscribe: CheckedContinuation<Void, Never>?
        HostConnection.observeHandler = { host, ids in
            if host == ref1.hostID && ids.isEmpty {
                await withCheckedContinuation { releaseUnsubscribe = $0 }
            }
        }
        defer { releaseUnsubscribe?.resume(); HostConnection.observeHandler = nil; model.phase(.background) }

        let ref2 = ThreadRef(hostID: host2, threadID: "f")
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"f","revision":1,"messages":[{"id":"fm","role":"assistant","text":"Forge ready"}]}"#.utf8))
        await model.select(ref2)
        XCTAssertEqual(model.detail(for: ref2)?.messages.first?.text, "Forge ready",
                       "Switching to a thread on another computer must not wait for the previous computer's unsubscribe")
        XCTAssertEqual(model.projectTitle(hostID: host2, projectID: "fp"), "Forge Project")
        XCTAssertEqual(model.list(for: host2)?.threads.map(\.id), ["f"])
    }

    @MainActor func testKeychainDiscoverySkipsAbsentAccountsAndNeverCombinesReturnDataWithLimitAll() throws {
        let (_, ref) = try fixture()
        func assertLegalKeychainQuery(_ query: [String: Any], file: StaticString = #filePath, line: UInt = #line) {
            let returnsData = (query[kSecReturnData as String] as? Bool) == true
            let limitAll = (query[kSecMatchLimit as String] as? String) == (kSecMatchLimitAll as String)
            XCTAssertFalse(returnsData && limitAll,
                           "Keychain generic-password queries must never combine kSecReturnData with kSecMatchLimitAll",
                           file: file, line: line)
        }
        let listQuery = KeychainStore.listQuery()
        assertLegalKeychainQuery(listQuery)
        XCTAssertEqual(listQuery[kSecReturnAttributes as String] as? Bool, true)
        XCTAssertNil(listQuery[kSecReturnData as String])
        let readQuery = KeychainStore.readQuery(ComputerStore.indexAccount)
        assertLegalKeychainQuery(readQuery)
        XCTAssertEqual(readQuery[kSecReturnData as String] as? Bool, true)
        XCTAssertEqual(readQuery[kSecMatchLimit as String] as? String, kSecMatchLimitOne as String)

        var listCalls = 0
        var readAccounts: [String] = []
        let items = TestKeychain.items
        let store = KeychainStore(
            readData: { account in
                assertLegalKeychainQuery(KeychainStore.readQuery(account))
                readAccounts.append(account)
                return items[account]
            },
            writeData: { _, _ in },
            removeItem: { _ in },
            listAccounts: {
                assertLegalKeychainQuery(KeychainStore.listQuery())
                listCalls += 1
                return Array(items.keys)
            },
            discoversExistingAccounts: true
        )
        let model = AppModel(keychain: store)
        XCTAssertTrue(model.storageReady)
        XCTAssertEqual(model.computers.map(\.hostID), [ref.hostID])
        XCTAssertEqual(listCalls, 1)
        XCTAssertEqual(readAccounts, [ComputerStore.indexAccount, ComputerStore.account(ref.hostID)],
                       "Absent optional accounts (recovery-notices, legacy, pending) must not incur per-item Keychain reads")
    }

    @MainActor func testUnchangedShellWithLargeModelCatalogPublishesZero() async throws {
        let (_, ref) = try fixture()
        let host = ref.hostID
        let models = (0..<753).map { i in
            #"{"id":"m-\#(i)","name":"Model \#(i)","provider":"Codex","providerId":"codex","ready":true}"#
        }.joined(separator: ",")
        let raw = #"{"hostId":"\#(host)","host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t","projectId":"p","title":"Thread","status":"idle","requests":[]}],"projects":[{"id":"p","title":"Sotto"}],"models":[\#(models)],"modelsRevision":1,"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(raw.utf8))
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let repeatShell = try JSONDecoder().decode(Shell.self, from: Data(raw.utf8))

        var published = 0
        let c = model.objectWillChange.sink { published += 1 }
        defer { c.cancel(); model.phase(.background) }
        for _ in 0..<50 { connection.push(.shell(repeatShell)) }
        XCTAssertEqual(published, 0)
    }

    /// Another thread's push, as each working thread sends several a second, leaves the open thread's page watch where it
    /// was, so its page and reply box run nothing while the user types; the open thread's own push and any change past the
    /// records move it.
    @MainActor func testAnotherThreadsPushLeavesTheOpenThreadsWatchWhereItWas() async throws {
        // A host that offers `model-catalog-revision` names its catalog's revision; an older one sends the catalog whole
        // with every shell. Either way another thread's record alone leaves the open pages where they were.
        for named in [true, false] {
            try await anotherThreadsPush(catalogRevisionNamed: named)
        }
    }
    @MainActor private func anotherThreadsPush(catalogRevisionNamed named: Bool) async throws {
        let (_, ref) = try fixture()
        let host = ref.hostID
        func raw(open: String, other: String, project: String, model: String = "Model") -> String {
            let catalog = #""models":[{"id":"m","name":"\#(model)","provider":"Claude","ready":true}]"# + (named ? #","modelsRevision":1"# : "")
            return #"{"hostId":"\#(host)","host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t","projectId":"p","title":"Thread","status":"\#(open)","requests":[]},{"id":"u","projectId":"p","title":"Other","status":"\#(other)","requests":[]}],"projects":[{"id":"p","title":"\#(project)"}],\#(catalog),"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#
        }
        func shell(open: String, other: String, project: String, model: String = "Model") throws -> Shell {
            try JSONDecoder().decode(Shell.self, from: Data(raw(open: open, other: other, project: project, model: model).utf8))
        }
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(raw(open: "idle", other: "idle", project: "Sotto").utf8))
        let model = AppModel(keychain: TestKeychain.store)
        model.phase(.active); await model.waitForActivation()
        defer { model.phase(.background) }
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let other = ThreadRef(hostID: host, threadID: "u")
        let form = named ? "named revision" : "catalog whole"

        let page = model.pageRevision, watch = OpenThreadWatch(model, ref)
        connection.push(.shell(try shell(open: "idle", other: "running", project: "Sotto")))
        XCTAssertEqual(model.thread(other)?.status, "running", "The other thread's push is applied (\(form))")
        XCTAssertEqual(model.pageRevision, page, "Another thread's record alone leaves the pages' revision (\(form))")
        XCTAssertEqual(OpenThreadWatch(model, ref), watch, "The open thread's page sees nothing new (\(form))")

        connection.push(.shell(try shell(open: "running", other: "running", project: "Sotto")))
        XCTAssertEqual(model.pageRevision, page, "The open thread's own record is a record too (\(form))")
        XCTAssertNotEqual(OpenThreadWatch(model, ref), watch, "but its page watches that record (\(form))")

        let beforeRename = model.pageRevision
        connection.push(.shell(try shell(open: "running", other: "idle", project: "Renamed")))
        XCTAssertGreaterThan(model.pageRevision, beforeRename, "A change past the records moves the pages' revision (\(form))")

        if !named {
            let beforeCatalog = model.pageRevision
            connection.push(.shell(try shell(open: "running", other: "running", project: "Renamed", model: "Renamed model")))
            XCTAssertGreaterThan(model.pageRevision, beforeCatalog, "A catalog sent whole that moved is not a record alone")
        }
    }

    @MainActor func testTheDocksQueueLetsGoOfADispatchedCardOnceTheConversationShowsIt() async throws {
        let (model, ref) = try fixture()
        let host = ref.hostID
        func raw(other: String) -> String {
            #"{"hostId":"\#(host)","followups":[{"id":"f1","threadId":"t","draftId":"d1","text":"Next","status":"dispatching","messageId":"m9"}],"host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t","projectId":"p","title":"Thread","status":"running","requests":[]},{"id":"u","projectId":"p","title":"Other","status":"\#(other)","requests":[]}],"projects":[{"id":"p","title":"Sotto"}],"models":[],"modelsRevision":1,"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#
        }
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(raw(other: "idle").utf8))
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":1,"messages":[{"id":"m0","role":"user","text":"Hi"}],"activities":[]}"#.utf8))
        model.phase(.active); await model.waitForActivation(); await model.select(ref)
        defer { model.phase(.background) }
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let before = ReplyDockWatch(model, ref)
        XCTAssertEqual(before.followups.map(\.id), ["f1"], "The card shows while its message is on its way")

        let delta = try JSONDecoder().decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":1,"revision":2,"messageDeltas":[{"message":{"id":"m9","role":"user","text":"Next"}}],"activityDeltas":[]}"#.utf8))
        connection.push(.delta(threadID: "t", value: delta))
        connection.push(.shell(try JSONDecoder().decode(Shell.self, from: Data(raw(other: "running").utf8))))
        XCTAssertEqual(model.pageRevision, before.page.page, "Another thread's record alone leaves the page's revision")
        XCTAssertEqual(ReplyDockWatch(model, ref).followups, [], "but the dock sees its card's message in the conversation")
        XCTAssertNotEqual(ReplyDockWatch(model, ref), before)
    }

    @MainActor func testIndexedThreadAndProjectLookupsStayInSyncAcrossLiveAndSettledUpdates() async throws {
        let (model, ref) = try fixture()
        let host = ref.hostID
        HostConnection.features = ["host-folders", Wire.settledThreadsFeature]
        let threads = (0..<1_200).map { i in
            #"{"id":"t-\#(i)","projectId":"p-\#(i % 20)","title":"Thread \#(i)","status":"idle","requests":[]}"#
        }.joined(separator: ",")
        let projects = (0..<20).map { i in
            #"{"id":"p-\#(i)","title":"Project \#(i)"}"#
        }.joined(separator: ",")
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"hostId":"\#(host)","settledHeldBack":1,"host":{"hostId":"\#(host)","name":"Laptop","threads":[\#(threads)],"projects":[\#(projects)],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        model.phase(.active); await model.waitForActivation()
        defer { model.phase(.background) }

        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-0"))?.title, "Thread 0")
        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-599"))?.title, "Thread 599")
        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-1199"))?.title, "Thread 1199")
        XCTAssertNil(model.thread(ThreadRef(hostID: host, threadID: "missing")))
        XCTAssertEqual(model.project("p-19", on: host)?.title, "Project 19")
        XCTAssertNil(model.project("p-missing", on: host))

        // Shell update invalidates the per-host index and bumps threadListRevision.
        let revisionBeforeShell = model.threadListRevision
        let connection = try XCTUnwrap(HostConnection.instances.last)
        let updatedShell = #"{"hostId":"\#(host)","settledHeldBack":1,"host":{"hostId":"\#(host)","name":"Laptop","threads":[{"id":"t-1199","projectId":"p-19","title":"Renamed 1199","status":"running","requests":[]}],"projects":[{"id":"p-19","title":"Renamed Project 19"}],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#
        connection.push(try await Wire.readFrame(Data(#"{"v":1,"event":"shell","state":\#(updatedShell)}"#.utf8)))
        XCTAssertGreaterThan(model.threadListRevision, revisionBeforeShell)
        XCTAssertNil(model.thread(ThreadRef(hostID: host, threadID: "t-0")), "Removed thread drops out of the index")
        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-1199"))?.title, "Renamed 1199")
        XCTAssertEqual(model.project("p-19", on: host)?.title, "Renamed Project 19")

        // Older settled threads read from the shelf and search are also resolved through the O(1) index.
        let revisionBeforeSettled = model.threadListRevision
        HostConnection.settledPage = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threads":[{"id":"t-settled","projectId":"p-19","title":"Settled thread","status":"idle","settledAt":"2026-10-10T00:00:00.000Z","requests":[]}],"next":null}"#.utf8))
        await model.readOlderSettled(show: .all)
        XCTAssertGreaterThan(model.threadListRevision, revisionBeforeSettled)
        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-settled"))?.title, "Settled thread")

        let revisionBeforeSearch = model.threadListRevision
        HostConnection.settledPage = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threads":[{"id":"t-search","projectId":"p-19","title":"Search match","status":"idle","settledAt":"2026-10-09T00:00:00.000Z","requests":[]}],"next":null}"#.utf8))
        await model.searchSettled("Search", show: .all)
        XCTAssertGreaterThan(model.threadListRevision, revisionBeforeSearch)
        XCTAssertEqual(model.thread(ThreadRef(hostID: host, threadID: "t-search"))?.title, "Search match")
    }

    @MainActor func testVanishedSelectedThreadAndDisconnectKeepDetailMetaStoreInSync() async throws {
        let (model, ref) = try fixture()
        HostConnection.detail = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"threadId":"t","revision":1,"messages":[{"id":"m1","role":"assistant","text":"Working"}],"activities":[{"id":"a1","sequence":1,"kind":"command","status":"running","title":"Running","command":"swift test"}]}"#.utf8))
        model.phase(.active); await model.waitForActivation()
        defer { model.phase(.background) }

        await model.select(ref)
        XCTAssertEqual(model.detailMetaStore.shownRef, ref)
        XCTAssertTrue(model.detailMetaStore.hasCompactionHistory)
        XCTAssertEqual(model.detailMetaStore.runningStep?.line, "Running swift test")

        // A disconnect holds the thread on screen (ADR-0033) while clearing the live running step immediately.
        let connection = try XCTUnwrap(HostConnection.instances.last)
        connection.onDisconnect?()
        XCTAssertNil(model.detail(for: ref))
        XCTAssertEqual(model.shown(for: ref)?.threadId, ref.threadID)
        XCTAssertEqual(model.detailMetaStore.shownRef, ref)
        XCTAssertNil(model.detailMetaStore.runningStep)

        // Reconnecting with a shell where the selected thread vanished clears selected, held, and detailMetaStore together.
        HostConnection.shell = try JSONDecoder().decode(JSONValue.self, from: Data(#"{"hostId":"\#(ref.hostID)","host":{"hostId":"\#(ref.hostID)","name":"Laptop","threads":[],"projects":[],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}"#.utf8))
        await model.connect(ref.hostID)
        XCTAssertNil(model.selected)
        XCTAssertNil(model.detailStore.held)
        XCTAssertNil(model.detailMetaStore.shownRef)
        XCTAssertFalse(model.detailMetaStore.hasCompactionHistory)
        XCTAssertNil(model.detailMetaStore.runningStep)
    }

}

private actor RetryClock {
    private(set) var delays: [UInt64] = []
    private var pending: CheckedContinuation<Void, Error>?
    func record(_ delay: UInt64) -> Int { delays.append(delay); return delays.count }
    func wait(_ delay: UInt64) async throws {
        delays.append(delay)
        try await withCheckedThrowingContinuation { pending = $0 }
    }
    func release() { pending?.resume(); pending = nil }
}
