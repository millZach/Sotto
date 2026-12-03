import XCTest
@testable import SottoCore

final class ThreadPerformanceTests: XCTestCase {
    /// Opt-in stopwatch budget, as with the desktop performance suites. This is the real list path.
    func testBusyThreadListStaysWithinAnInteraction() throws {
        guard ProcessInfo.processInfo.environment["SOTTO_PERF_ASSERT"] == "1" else {
            throw XCTSkip("Set SOTTO_PERF_ASSERT=1 to measure list responsiveness")
        }
        let threads = try (0..<500).map { index in
            let second = (index * 137) % 500
            let stamp = String(format: "2026-09-28T12:%02d:%02d.000Z", second / 60, second % 60)
            let json = #"{"id":"\#(index)","projectId":"p","title":"Thread","status":"idle","requests":[],"summary":{"lastMessageAt":"\#(stamp)"}}"#
            return try JSONDecoder().decode(ThreadSummary.self, from: Data(json.utf8))
        }
        let computer = ComputerThreads(hostID: "host", name: "Laptop", status: .online, threads: threads)
        let start = Date()
        let rows = ThreadGroups.merged([computer])
        let elapsed = Date().timeIntervalSince(start)
        print("500-thread list: \(elapsed) seconds")
        XCTAssertEqual(rows.count, 500)
        XCTAssertLessThan(elapsed, 0.05, "Sorting one list blocks interaction on the UI actor")
    }

    func testStreamingMarkdownAndDeltaApplyStayWithinBudget() throws {
        guard ProcessInfo.processInfo.environment["SOTTO_PERF_ASSERT"] == "1" else {
            throw XCTSkip("Set SOTTO_PERF_ASSERT=1 to measure streaming responsiveness")
        }
        let section = """
        ## Section heading

        A paragraph with `inline code` and plain text.

        - item one
        - item two

        ```swift
        let value = 42
        ```
        """
        let full = Array(repeating: section, count: 12).joined(separator: "\n\n")
        let steps = 150
        let startMD = Date()
        var blockCount = 0
        for step in 1...steps {
            let end = full.index(full.startIndex, offsetBy: (full.count * step) / steps)
            blockCount = Markdown.cachedBlocks(String(full[..<end])).count
        }
        let mdElapsed = Date().timeIntervalSince(startMD)
        print("150-chunk streaming markdown: \(mdElapsed) seconds")
        XCTAssertGreaterThan(blockCount, 10)
        XCTAssertLessThan(mdElapsed, 0.05, "Streaming markdown re-parse should reuse finalized prefixes")

        let dec = JSONDecoder()
        let msgsJSON = (0..<100).map { i in
            #"{"id":"m\#(i)","role":"assistant","text":"Message \#(i)","createdAt":"2026-10-15T12:00:00.000Z"}"#
        }.joined(separator: ",")
        var detail = try dec.decode(ThreadDetail.self, from: Data(#"{"threadId":"t","revision":1,"messages":[\#(msgsJSON)],"activities":[]}"#.utf8))
        let deltas = try (0..<200).map { i in
            try dec.decode(ThreadDetailDelta.self, from: Data(#"{"threadId":"t","baseRevision":\#(i + 1),"revision":\#(i + 2),"messageDeltas":[{"id":"m99","appendText":"streaming chunk words "}],"activityDeltas":[]}"#.utf8))
        }
        let startDelta = Date()
        for delta in deltas { XCTAssertTrue(detail.apply(delta)) }
        let deltaElapsed = Date().timeIntervalSince(startDelta)
        print("200 streaming deltas: \(deltaElapsed) seconds")
        XCTAssertLessThan(deltaElapsed, 0.02, "In-place delta apply should stay O(chunk)")
    }
}
