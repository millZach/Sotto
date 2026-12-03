import XCTest
@testable import SottoCore

final class StreamingTests: XCTestCase {
    private func decode<T: Decodable>(_ type: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(type, from: Data(json.utf8))
    }
    private let detail = #"{"threadId":"t","revision":2,"earlierAvailable":true,"messages":[{"id":"m","role":"assistant","text":"Hello"}],"activities":[{"id":"a","sequence":1,"kind":"command","status":"running","title":"Testing"}]}"#

    func testStreamingAppendAndActivityCompletionKeepHistory() throws {
        let original = try decode(ThreadDetail.self, detail)
        let delta = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":2,"revision":3,"messageDeltas":[{"id":"m","appendText":" world"}],"activityDeltas":[{"record":{"id":"a","sequence":1,"kind":"command","status":"completed","title":"Tested"}}]}"#)
        let next = try XCTUnwrap(original.applying(delta))
        XCTAssertEqual(next.messages.first?.text, "Hello world")
        XCTAssertEqual(next.activities?.first?.status, "completed")
        XCTAssertEqual(next.earlierAvailable, true)
        XCTAssertEqual(next.revision, 3)
        XCTAssertEqual(original.messages.first?.text, "Hello")
    }
    /// A step window's count of earlier steps (ADR-0194) comes with the whole detail and stays through its deltas; a
    /// removal of a step the phone never held, as a full thread's oldest steps go, changes nothing.
    func testStepWindowCountSurvivesDeltasAndUnheldRemovals() throws {
        let windowed = try decode(ThreadDetail.self, #"{"threadId":"t","revision":2,"earlierAvailable":true,"earlierSteps":1751,"messages":[{"id":"m","role":"assistant","text":"Hello"}],"activities":[{"id":"a","sequence":1,"kind":"command","status":"running","title":"Testing"}]}"#)
        XCTAssertEqual(windowed.earlierSteps, 1751)
        let delta = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":2,"revision":3,"messageDeltas":[],"activityDeltas":[{"id":"oldest","removed":true},{"record":{"id":"b","sequence":2,"kind":"command","status":"running","title":"Testing"}}]}"#)
        let next = try XCTUnwrap(windowed.applying(delta))
        XCTAssertEqual(next.earlierSteps, 1751)
        XCTAssertEqual(next.activities?.map(\.id), ["a", "b"])
        XCTAssertNil(try decode(ThreadDetail.self, detail).earlierSteps)
        XCTAssertEqual(StepWindow.earlier(threadID: "t"), ["op": .string("earlier-steps"), "threadId": .string("t")])
    }
    func testMissingBaseAndUnknownAppendTargetRequireResync() throws {
        let original = try decode(ThreadDetail.self, detail)
        for json in [
            #"{"threadId":"t","baseRevision":1,"revision":3,"messageDeltas":[],"activityDeltas":[]}"#,
            #"{"threadId":"other","baseRevision":2,"revision":3,"messageDeltas":[],"activityDeltas":[]}"#,
            #"{"threadId":"t","baseRevision":2,"revision":2,"messageDeltas":[],"activityDeltas":[]}"#,
            #"{"threadId":"t","baseRevision":2,"revision":3,"messageDeltas":[{"id":"m","appendText":" discarded"},{"id":"missing","appendText":"x"}],"activityDeltas":[]}"#
        ] { XCTAssertNil(original.applying(try decode(ThreadDetailDelta.self, json))) }
        XCTAssertEqual(original.messages.first?.text, "Hello")
    }
    func testNewMessagesAndActivityRemoval() throws {
        let original = try decode(ThreadDetail.self, detail)
        let delta = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":2,"revision":4,"messageDeltas":[{"message":{"id":"n","role":"user","text":"Continue"}},{"message":{"id":"m","role":"assistant","text":"Updated"}}],"activityDeltas":[{"id":"a","removed":true}]}"#)
        let next = try XCTUnwrap(original.applying(delta))
        XCTAssertEqual(next.messages.map(\.id), ["m", "n"])
        XCTAssertEqual(next.messages.first?.text, "Updated")
        XCTAssertEqual(next.activities?.count, 0)
    }
    func testFullAndIncrementalFramesUseSameProtocol() async throws {
        let full = try await Wire.readFrame(Data("{\"v\":1,\"event\":\"detail\",\"threadId\":\"t\",\"detail\":\(detail)}".utf8))
        guard case .detail(let id, let snapshot) = full else { return XCTFail("Expected full detail") }
        XCTAssertEqual(id, "t"); XCTAssertEqual(snapshot?.revision, 2)
        let delta = try await Wire.readFrame(Data(#"{"v":1,"event":"detail-delta","threadId":"t","delta":{"threadId":"t","baseRevision":2,"revision":3,"messageDeltas":[],"activityDeltas":[]}}"#.utf8))
        guard case .delta(let threadID, let update) = delta else { return XCTFail("Expected delta") }
        XCTAssertEqual(threadID, "t"); XCTAssertEqual(snapshot?.applying(update)?.revision, 3)
        XCTAssertEqual(Wire.snapshotHello["afterSeq"], .number(9_007_199_254_740_991))
        XCTAssertEqual(Wire.snapshotHello["accepts"], .array([.string("detail-delta"), .string("client-liveness"), .string("activity-summaries"), .string("model-catalog-revision"), .string("provider-opencode"), .string("provider-cursor"), .string("provider-deepseek"), .string("provider-antigravity"), .string("changed-thread-records"), .string("reply-thread-records"), .string("provider-mode-lists"), .string("settled-threads-on-request"), .string("thread-words"), .string("usable-models"), .string("command-changed-thread-records"), .string("step-window"), .string("thread-media-edge"), .string("kept-parts"), .string("plugin-meshy-phone"), .string("owlets")]))
    }
    func testInvalidFramesAndUnrequestedPushesAreRefused() async {
        for json in [#"{"v":2,"event":"detail","threadId":"t","detail":null}"#,
                     #"{"v":1,"event":"unrecognized"}"#,
                     #"{"v":1,"id":"r","ok":true}"#] {
            do { _ = try await Wire.readFrame(Data(json.utf8)); XCTFail("Invalid frame accepted") } catch {}
        }
    }
    @MainActor func testDetailReplyDecodesItsResultOnceFromOriginalBytes() async throws {
        CountedDetail.reset()
        // This revision loses precision if the reply passes through JSONValue's Double.
        let data = Data(#"{"v":1,"id":"detail","ok":true,"result":{"threadId":"t","revision":9007199254740993,"messages":[{"id":"m","role":"assistant","text":"Hello"}]}}"#.utf8)
        let frame = try await Wire.readFrame(data)
        guard case .reply(let id, let bytes, let catalog, let records) = frame else { return XCTFail("Expected reply") }
        XCTAssertEqual(id, "detail")
        XCTAssertNil(catalog)
        XCTAssertNil(records)
        XCTAssertEqual(bytes, data)
        XCTAssertEqual(CountedDetail.count, 0)
        let result = try await Wire.readReply(bytes, as: CountedDetail.self)
        XCTAssertEqual(result.detail.revision, 9_007_199_254_740_993)
        XCTAssertEqual(result.detail.messages.first?.text, "Hello")
        XCTAssertEqual(CountedDetail.count, 1)
        XCTAssertFalse(CountedDetail.usedMainThread)
    }
    func testNullDetailReplyAndTypedHello() async throws {
        let empty = try await Wire.readReply(Data(#"{"v":1,"id":"detail","ok":true,"result":null}"#.utf8), as: Optional<ThreadDetail>.self)
        XCTAssertNil(empty)
        let hello = try await Wire.readReply(Data(#"{"v":1,"id":"hello","ok":true,"result":{"hostId":"host","clientId":"phone","capabilities":{"mayAnswer":false},"shell":{"hostId":"host","host":{"hostId":"host","name":"Laptop","threads":[],"projects":[],"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}}}"#.utf8), as: Hello.self)
        XCTAssertEqual(hello.hostId, "host")
        XCTAssertEqual(hello.clientId, "phone")
        XCTAssertFalse(hello.capabilities.mayAnswer)
        XCTAssertTrue(hello.shell.host.threads.isEmpty)
    }
    func testSettledGroupingMatchesDesktopAndKeepsWaitingRequests() throws {
        let cases: [(String, Bool)] = [
            ("", false), (#", "workspaceSettledAt":"2026-09-28""#, true),
            (#", "settledAt":"2026-09-28""#, true), (#", "settledOverride":"settled""#, true),
            (#", "settledAt":"2026-09-28", "settledOverride":"active""#, false),
            (#", "archivedAt":"2026-09-28", "settledOverride":"active""#, true),
            (#", "workspaceSettledAt":"", "settledAt":null"#, false)
        ]
        for (extra, expected) in cases {
            let thread = try decode(ThreadSummary.self, #"{"id":"t","projectId":"p","title":"Thread","status":"idle","requests":[]\#(extra)}"#)
            XCTAssertEqual(ThreadGroups.isSettled(thread), expected)
        }
        let project = try decode(Project.self, #"{"id":"p","title":"Project","workspaceSettledAt":"2026-09-28"}"#)
        let thread = try decode(ThreadSummary.self, #"{"id":"t","projectId":"p","title":"Thread","status":"idle","requests":[{"id":"r","kind":"question","text":"Ready?","options":[]}]}"#)
        let computer = ComputerThreads(hostID: "host", name: "Laptop", status: .online, threads: [thread], projects: [project])
        XCTAssertTrue(try XCTUnwrap(ThreadGroups.merged([computer]).first).settled)
        XCTAssertEqual(ThreadGroups.waiting([computer]).count, 1, "Settlement never hides a waiting question")
    }

    func testInPlaceApplyMatchesApplyingAndFailsAtomically() throws {
        var current = try decode(ThreadDetail.self, detail)
        let d1 = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":2,"revision":3,"messageDeltas":[{"id":"m","appendText":" world"}],"activityDeltas":[]}"#)
        XCTAssertTrue(current.apply(d1))
        XCTAssertEqual(current.revision, 3)
        XCTAssertEqual(current.messages.first?.text, "Hello world")

        // Out-of-order activity insertion still sorts by sequence.
        let d2 = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":3,"revision":4,"messageDeltas":[],"activityDeltas":[{"record":{"id":"a0","sequence":0,"kind":"command","status":"completed","title":"Earlier"}}]}"#)
        XCTAssertTrue(current.apply(d2))
        XCTAssertEqual(current.activities?.map(\.id), ["a0", "a"])

        // Multi-delta failure leaves detail untouched.
        let bad = try decode(ThreadDetailDelta.self, #"{"threadId":"t","baseRevision":4,"revision":5,"messageDeltas":[{"id":"m","appendText":" discarded"},{"id":"missing","appendText":"x"}],"activityDeltas":[]}"#)
        XCTAssertFalse(current.apply(bad))
        XCTAssertEqual(current.revision, 4)
        XCTAssertEqual(current.messages.first?.text, "Hello world")
    }

    func testFastReplyEnvelopeAndCatalogReuseDecodeCorrectly() async throws {
        // Non-catalog replies with various JSON shapes & key orders.
        for json in [
            #"{"v":1,"id":"r1","ok":true,"result":{"threadId":"t","revision":1,"messages":[]}}"#,
            #"{"v":1,"id":"r2","ok":true,"result":null}"#,
            #"{"v":1,"id":"r3","ok":true,"result":"ok"}"#,
            #"{"v":1,"id":"r\"4","ok":true,"result":[]}"#,
            #"{"ok":true,"id":"r5","v":1,"result":{"status":"completed"}}"#
        ] {
            let frame = try await Wire.readFrame(Data(json.utf8))
            guard case .reply(_, _, let catalog, let records) = frame else { return XCTFail("Expected reply for \(json)") }
            XCTAssertNil(catalog)
            XCTAssertNil(records)
        }
        // Fail closed on invalid primitive result tokens and invalid UTF-8 bytes in `id`.
        var invalidIDBytes = Data(#"{"v":1,"id":""#.utf8)
        invalidIDBytes.append(contentsOf: [0xFF, 0xFE])
        invalidIDBytes.append(contentsOf: #"","ok":true,"result":null}"#.utf8)
        for bad in [Data(#"{"v":1,"id":"r1","ok":true,"result":NOT_JSON}"#.utf8), invalidIDBytes] {
            do { _ = try await Wire.readFrame(bad); XCTFail("Invalid frame accepted") } catch {}
        }
        // Catalog reply reused via ModelCatalogCache avoids re-decoding models while returning a complete Hello.
        let model = #"{"id":"m1","name":"M1","provider":"Claude","providerId":"claude","ready":true}"#
        let helloBytes = Data(#"{"v":1,"id":"hello","ok":true,"result":{"hostId":"h","clientId":"c","capabilities":{"mayAnswer":true},"shell":{"hostId":"h","host":{"hostId":"h","name":"Laptop","threads":[],"projects":[],"models":[\#(model)],"modelsRevision":9,"capabilities":{"submit":true,"interrupt":true,"questions":true,"permissions":true}}}}}"#.utf8)
        let frame = try await Wire.readFrame(helloBytes)
        guard case .reply(_, let bytes, let carried, _) = frame, let carried else { return XCTFail("Expected carried catalog") }
        var cache = ModelCatalogCache()
        cache.hold(carried)
        let hello = try await Wire.readReply(bytes, as: Hello.self, reusing: cache)
        XCTAssertEqual(hello.shell.host.models?.map(\.id), ["m1"])
        XCTAssertEqual(hello.shell.host.modelsRevision, 9)
    }
}

private struct CountedDetail: Decodable, Sendable {
    private static let lock = NSLock()
    private static var decodes = 0
    private static var mainThread = false
    let detail: ThreadDetail
    init(from decoder: Decoder) throws {
        Self.lock.lock()
        Self.decodes += 1; Self.mainThread = Self.mainThread || Thread.isMainThread
        Self.lock.unlock()
        detail = try ThreadDetail(from: decoder)
    }
    static func reset() { lock.lock(); defer { lock.unlock() }; decodes = 0; mainThread = false }
    static var count: Int { lock.lock(); defer { lock.unlock() }; return decodes }
    static var usedMainThread: Bool { lock.lock(); defer { lock.unlock() }; return mainThread }
}

final class LivenessProgressTests: XCTestCase {
    func testUnrequestedLargePushWithOnlyByteProgressStaysConnected() {
        var liveness = LivenessProgress()
        XCTAssertFalse(liveness.shouldDisconnect(now: 35, messagesAdvanced: false, pong: false))
        for now in [60.0, 85.0, 110.0, 135.0] {
            XCTAssertFalse(liveness.shouldDisconnect(now: now, messagesAdvanced: false, pong: false, bytesAdvanced: true))
        }
        XCTAssertFalse(liveness.shouldDisconnect(now: 160, messagesAdvanced: false, pong: false))
        XCTAssertTrue(liveness.shouldDisconnect(now: 185, messagesAdvanced: false, pong: false))
    }
    func testSlowDetailWithoutCompleteMessagesForSixtySecondsStaysConnected() {
        for operation in ["observe", "detail"] {
            var liveness = LivenessProgress()
            liveness.beginRequest(id: "read", operation: operation, now: 0)
            XCTAssertEqual(LivenessProgress.requestTimeout(operation: operation), 120)
            for now in [35.0, 60.0, 85.0, 110.0] {
                XCTAssertFalse(liveness.shouldDisconnect(now: now, messagesAdvanced: false, pong: false))
            }
            liveness.finishRequest(id: "read")
            XCTAssertFalse(liveness.shouldDisconnect(now: 135, messagesAdvanced: false, pong: false))
            XCTAssertTrue(liveness.shouldDisconnect(now: 160, messagesAdvanced: false, pong: false))
        }
    }
    func testDeadConnectionClosesAtSecondRoundEvenWithExpiredRead() {
        var liveness = LivenessProgress()
        XCTAssertFalse(liveness.shouldDisconnect(now: 35, messagesAdvanced: false, pong: false))
        XCTAssertTrue(liveness.shouldDisconnect(now: 60, messagesAdvanced: false, pong: false))
        liveness = LivenessProgress()
        liveness.beginRequest(id: "read", operation: "observe", now: 0)
        XCTAssertFalse(liveness.shouldDisconnect(now: 110, messagesAdvanced: false, pong: false))
        XCTAssertFalse(liveness.shouldDisconnect(now: 135, messagesAdvanced: false, pong: false))
        XCTAssertTrue(liveness.shouldDisconnect(now: 160, messagesAdvanced: false, pong: false))
    }
    func testPongOrMessageResetsConsecutiveSilence() {
        XCTAssertEqual(LivenessProgress.requestTimeout(operation: "command"), 30)
        for pong in [true, false] {
            var liveness = LivenessProgress()
            XCTAssertFalse(liveness.shouldDisconnect(now: 35, messagesAdvanced: false, pong: false))
            XCTAssertFalse(liveness.shouldDisconnect(now: 60, messagesAdvanced: !pong, pong: pong))
            XCTAssertFalse(liveness.shouldDisconnect(now: 85, messagesAdvanced: false, pong: false))
            XCTAssertTrue(liveness.shouldDisconnect(now: 110, messagesAdvanced: false, pong: false))
        }
    }
}
