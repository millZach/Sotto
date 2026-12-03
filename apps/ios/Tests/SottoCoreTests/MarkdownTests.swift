import XCTest
@testable import SottoCore

final class MarkdownTests: XCTestCase {
    /// The review reply from the bug report, as the agent wrote it: two Ctrl+` chords in one item once opened a code
    /// span across the rest of the message.
    private let review = """
    **Not asked for**
    - **Remembered state:** open state and height are remembered per thread across restarts.
    - **The shortcut itself:** the spec named no key. The code comment calls Ctrl+` "T3's own", and the reviewer recalls T3 uses Mod+J (unverified). Ctrl+` is also blocked in the Tools and Terminal-mode terminals.
    - **Reduce transparency:** the frost follows the system's reduce-transparency setting.

    **Implemented but looks wrong**
    1. **Ctrl+` in Terminal mode:** the same off-screen drawer toggle as Standards #2.
    2. **Tooltips:** they always say "(Ctrl+`)", even when dictation owns that chord and the shortcut is off.
    """

    private func inlines(_ blocks: [MarkdownBlock]) -> [MarkdownInline] {
        blocks.flatMap { block -> [MarkdownInline] in
            switch block {
            case .heading(_, let text), .paragraph(let text), .quote(let text): return [text]
            case .list(let items): return items.map(\.text)
            case .table(let table): return table.header + table.rows.flatMap { $0 }
            case .code, .rule: return []
            }
        }
    }

    private func hasCodeSpan(_ text: AttributedString) -> Bool {
        text.runs.contains { $0.inlinePresentationIntent?.contains(.code) == true }
    }

    private func keyRuns(_ text: AttributedString) -> [(text: String, bold: Bool)] {
        text.runs.compactMap { run in
            guard run.attributes[KeyChordAttribute.self] == true else { return nil }
            let bold = run.inlinePresentationIntent?.contains(.stronglyEmphasized) == true
            return (String(text[run.range].characters), bold)
        }
    }

    func testTheReviewReplyKeepsItsBlocksAndReadsItsChordsAsKeys() throws {
        let blocks = Markdown.blocks(review)
        XCTAssertEqual(blocks.count, 4)
        XCTAssertEqual(blocks[0], .heading(level: 4, text: MarkdownInline("Not asked for")))
        XCTAssertEqual(blocks[2], .heading(level: 4, text: MarkdownInline("Implemented but looks wrong")))

        guard case .list(let bullets) = blocks[1] else { return XCTFail("Expected the bulleted list") }
        XCTAssertEqual(bullets.map(\.marker), [.bullet, .bullet, .bullet])
        XCTAssertEqual(bullets.map(\.depth), [0, 0, 0])
        XCTAssertEqual(bullets[1].text.keys, ["Ctrl+`", "Ctrl+`"])
        XCTAssertTrue(bullets[1].text.text.hasPrefix("**The shortcut itself:** the spec named no key. The code comment calls Ctrl+` \"T3's own\""))

        guard case .list(let numbered) = blocks[3] else { return XCTFail("Expected the numbered list") }
        XCTAssertEqual(numbered.map(\.marker), [.number(1), .number(2)])
        XCTAssertEqual(numbered[0].text.keys, ["Ctrl+`"])

        // No backtick is left to open a code span, and nothing in the message reads as code.
        for inline in inlines(blocks) {
            XCTAssertFalse(inline.source.contains("`"), inline.text)
            XCTAssertFalse(hasCodeSpan(inline.attributed()), inline.text)
        }

        // The chord inside bold stays bold, and reads as the key it names.
        let first = keyRuns(numbered[0].text.attributed())
        XCTAssertEqual(first.map { $0.text }, ["Ctrl+`"])
        XCTAssertEqual(first.map { $0.bold }, [true])
        let quoted = numbered[1].text.attributed()
        XCTAssertEqual(keyRuns(quoted).map { $0.text }, ["Ctrl+`"])
        XCTAssertTrue(String(quoted.characters).contains("they always say \"(Ctrl+`)\", even when"))
    }

    func testALoneBacktickStaysAsWritten() {
        let blocks = Markdown.blocks("Press the ` key, then type the name.")
        XCTAssertEqual(blocks, [.paragraph(MarkdownInline("Press the ` key, then type the name."))])
        guard case .paragraph(let text) = blocks[0] else { return XCTFail("Expected a paragraph") }
        XCTAssertTrue(text.keys.isEmpty)
        let read = text.attributed()
        XCTAssertFalse(hasCodeSpan(read))
        XCTAssertEqual(String(read.characters), "Press the ` key, then type the name.")
    }

    func testABacktickCanReachNoFurtherThanItsBlock() {
        let blocks = Markdown.blocks("A stray ` here.\n\nAnd `real code` there.")
        XCTAssertEqual(blocks.count, 2)
        guard case .paragraph(let first) = blocks[0], case .paragraph(let second) = blocks[1] else { return XCTFail("Expected two paragraphs") }
        XCTAssertFalse(hasCodeSpan(first.attributed()))
        let read = second.attributed()
        let code = read.runs.filter { $0.inlinePresentationIntent?.contains(.code) == true }
        XCTAssertEqual(code.map { String(read[$0.range].characters) }, ["real code"])
    }

    func testKeyChordsAreSetAsideAndCodeSpansAreNot() {
        let chords = MarkdownInline("Open it with Ctrl+`, Cmd+`, Mod+`, Alt+`, Shift+`, Option+` or Ctrl+Shift+`.")
        XCTAssertEqual(chords.keys, ["Ctrl+`", "Cmd+`", "Mod+`", "Alt+`", "Shift+`", "Option+`", "Ctrl+Shift+`"])
        XCTAssertFalse(chords.source.contains("`"))
        XCTAssertEqual(chords.text, "Open it with Ctrl+`, Cmd+`, Mod+`, Alt+`, Shift+`, Option+` or Ctrl+Shift+`.")
        XCTAssertEqual(keyRuns(chords.attributed()).map { $0.text }, chords.keys)

        // A word that only ends in a modifier's name, and a plus that isn't after one, are not chords.
        XCTAssertTrue(MarkdownInline("Run `npm test` and press X+`.").keys.isEmpty)
        XCTAssertTrue(MarkdownInline("SuperCtrl+` is not a key").keys.isEmpty)
        let code = MarkdownInline("Use `Ctrl+K` to search.")
        XCTAssertTrue(code.keys.isEmpty)
        XCTAssertTrue(hasCodeSpan(code.attributed()))
    }

    func testNestedEmphasisInsideListItems() {
        let blocks = Markdown.blocks("- **Bold with _italic_ inside** and after\n- plain *one*")
        guard case .list(let items) = blocks.first, blocks.count == 1 else { return XCTFail("Expected one list") }
        XCTAssertEqual(items.map(\.text.source), ["**Bold with _italic_ inside** and after", "plain *one*"])
        let read = items[0].text.attributed()
        XCTAssertEqual(String(read.characters), "Bold with italic inside and after")
        let both = read.runs.filter {
            ($0.inlinePresentationIntent ?? []).contains([.stronglyEmphasized, .emphasized])
        }
        XCTAssertEqual(both.map { String(read[$0.range].characters) }, ["italic"])
    }

    func testNumberedListsKeepTheirNumbersAndNest() {
        let blocks = Markdown.blocks("3. Third\n4. Fourth\n   - Under fourth\n     continued\n5) Fifth")
        guard case .list(let items) = blocks.first, blocks.count == 1 else { return XCTFail("Expected one list") }
        XCTAssertEqual(items.map(\.marker), [.number(3), .number(4), .bullet, .number(5)])
        XCTAssertEqual(items.map(\.depth), [0, 0, 1, 0])
        XCTAssertEqual(items[2].text.text, "Under fourth\ncontinued")
    }

    func testAListOfTheOtherKindStartsItsOwnBlock() {
        let blocks = Markdown.blocks("- one\n- two\n1. first\n\nAfter the list.")
        XCTAssertEqual(blocks.count, 3)
        guard case .list(let bullets) = blocks[0], case .list(let numbers) = blocks[1] else { return XCTFail("Expected two lists") }
        XCTAssertEqual(bullets.count, 2)
        XCTAssertEqual(numbers.map(\.marker), [.number(1)])
        XCTAssertEqual(blocks[2], .paragraph(MarkdownInline("After the list.")))
    }

    func testFencedBlockKeepsBackticksAndItsLanguage() {
        let text = "Before:\n\n```swift\nlet name = \"`x`\"\nprint(\"``\")\n```\nAfter `code`."
        let blocks = Markdown.blocks(text)
        XCTAssertEqual(blocks, [
            .paragraph(MarkdownInline("Before:")),
            .code(language: "swift", text: "let name = \"`x`\"\nprint(\"``\")"),
            .paragraph(MarkdownInline("After `code`."))
        ])
    }

    func testAnIndentedFenceAndATildeFence() {
        let blocks = Markdown.blocks("  ~~~\n  indented\n    deeper\n  ~~~")
        XCTAssertEqual(blocks, [.code(language: nil, text: "indented\n  deeper")])
    }

    func testAnUnclosedFenceRunsToTheEnd() {
        let blocks = Markdown.blocks("Running:\n```sh\nnpm test\n\n**not bold**\n")
        XCTAssertEqual(blocks, [
            .paragraph(MarkdownInline("Running:")),
            .code(language: "sh", text: "npm test\n\n**not bold**")
        ])
    }

    func testCRLFLineEndingsReadAsLines() {
        let blocks = Markdown.blocks("# Title\r\n\r\n- one\r\n- two\r\n\r\n```\r\ncode\r\n```\r\nEnd\rline")
        XCTAssertEqual(blocks, [
            .heading(level: 1, text: MarkdownInline("Title")),
            .list([MarkdownListItem(marker: .bullet, depth: 0, text: MarkdownInline("one")),
                   MarkdownListItem(marker: .bullet, depth: 0, text: MarkdownInline("two"))]),
            .code(language: nil, text: "code"),
            .paragraph(MarkdownInline("End\nline"))
        ])
    }

    func testHeadingsQuotesAndRules() {
        let blocks = Markdown.blocks("## Plan ##\n> quoted\n> more\n\n---\n#not a heading\n**Bold:** then words")
        XCTAssertEqual(blocks, [
            .heading(level: 2, text: MarkdownInline("Plan")),
            .quote(MarkdownInline("quoted\nmore")),
            .rule,
            .paragraph(MarkdownInline("#not a heading\n**Bold:** then words"))
        ])
    }

    private func cells(_ texts: [String]) -> [MarkdownInline] { texts.map { MarkdownInline($0) } }

    /// The table from the bug report: it showed on the iPhone as rows of pipes.
    func testATableReadsAsOneBlockWithItsAlignments() {
        let text = """
        Most of it came from waits inside subagents:

        | Cause of the waste | laptop | forge |
        |---|---:|---:|
        | Sleep and wait loops | 50% | 70% |
        | Messaging a subagent after it finished (his case) | 18% | 1% |
        | Watching CI inside a subagent | 10% | 0% |

        The forge waits were mostly studio workflow agents.
        """
        XCTAssertEqual(Markdown.blocks(text), [
            .paragraph(MarkdownInline("Most of it came from waits inside subagents:")),
            .table(MarkdownTable(
                header: cells(["Cause of the waste", "laptop", "forge"]),
                alignments: [.leading, .trailing, .trailing],
                rows: [cells(["Sleep and wait loops", "50%", "70%"]),
                       cells(["Messaging a subagent after it finished (his case)", "18%", "1%"]),
                       cells(["Watching CI inside a subagent", "10%", "0%"])])),
            .paragraph(MarkdownInline("The forge waits were mostly studio workflow agents."))
        ])
    }

    func testATableWithoutOuterPipesAndEveryAlignment() {
        let blocks = Markdown.blocks("Name | Kind | Size\n:--- | :---: | ---:\nicon.png | image | 2 KB")
        XCTAssertEqual(blocks, [.table(MarkdownTable(
            header: cells(["Name", "Kind", "Size"]),
            alignments: [.leading, .center, .trailing],
            rows: [cells(["icon.png", "image", "2 KB"])]))])
    }

    func testATableStraightAfterAParagraphOrAListEndsThem() {
        let blocks = Markdown.blocks("Open threads:\n| Thread | State |\n|---|---|\n| One | Working |\n- after")
        XCTAssertEqual(blocks, [
            .paragraph(MarkdownInline("Open threads:")),
            .table(MarkdownTable(header: cells(["Thread", "State"]), alignments: [.leading, .leading],
                                 rows: [cells(["One", "Working"])])),
            .list([MarkdownListItem(marker: .bullet, depth: 0, text: MarkdownInline("after"))])
        ])
        let afterList = Markdown.blocks("- one\n| A | B |\n| - | - |\n| 1 | 2 |")
        XCTAssertEqual(afterList.count, 2)
        guard case .table(let table) = afterList.last else { return XCTFail("Expected the table after the list") }
        XCTAssertEqual(table.rows, [cells(["1", "2"])])
    }

    func testRowsAreFittedToTheHeader() {
        let blocks = Markdown.blocks("| A | B | C |\n|---|---|---|\n| 1 |\n| 1 | 2 | 3 | 4 |\nno pipes at all")
        guard case .table(let table) = blocks.first, blocks.count == 1 else { return XCTFail("Expected one table") }
        XCTAssertEqual(table.rows, [cells(["1", "", ""]), cells(["1", "2", "3"]), cells(["no pipes at all", "", ""])])
    }

    func testAnEscapedPipeStaysInItsCellAndInlineMarkdownReads() {
        let text = #"""
        | Command | Meaning |
        |---|---|
        | `a \| b` | **pipe** it, then Ctrl+` |
        """#
        guard case .table(let table) = Markdown.blocks(text).first else { return XCTFail("Expected a table") }
        XCTAssertEqual(table.rows[0].map(\.text), ["`a | b`", "**pipe** it, then Ctrl+`"])
        let code = table.rows[0][0].attributed()
        XCTAssertEqual(String(code.characters), "a | b")
        XCTAssertTrue(hasCodeSpan(code))
        let words = table.rows[0][1].attributed()
        XCTAssertEqual(String(words.characters), "pipe it, then Ctrl+`")
        XCTAssertEqual(keyRuns(words).map { $0.text }, ["Ctrl+`"])
    }

    func testATableStillBeingWrittenHasNoRowsYet() {
        XCTAssertEqual(Markdown.blocks("| Thread | State |\n|---|---|"), [
            .table(MarkdownTable(header: cells(["Thread", "State"]), alignments: [.leading, .leading], rows: []))
        ])
        // Until its separator row is whole, the header reads as the paragraph it might still be.
        XCTAssertEqual(Markdown.blocks("| Thread | State |\n|--"), [.paragraph(MarkdownInline("| Thread | State |\n|--"))])
    }

    func testPipesThatAreNotATableStayAsWritten() {
        XCTAssertEqual(Markdown.blocks("Run a | b to pipe it."), [.paragraph(MarkdownInline("Run a | b to pipe it."))])
        // A separator with a different number of cells, and a paragraph over a rule, are not tables.
        XCTAssertEqual(Markdown.blocks("| A | B |\n|---|"), [.paragraph(MarkdownInline("| A | B |\n|---|"))])
        XCTAssertEqual(Markdown.blocks("Words\n---"), [.paragraph(MarkdownInline("Words")), .rule])
        // Inside a fence a table is code.
        XCTAssertEqual(Markdown.blocks("```\n| A |\n|---|\n```"), [.code(language: nil, text: "| A |\n|---|")])
    }

    func testEmptyInputHasNoBlocks() {
        XCTAssertEqual(Markdown.blocks(""), [])
        XCTAssertEqual(Markdown.blocks("  \n\r\n\t"), [])
        XCTAssertEqual(MarkdownInline("").attributed().characters.count, 0)
    }

    /// A page reads each message once and asks again on every redraw: what it is handed again is what a fresh read gives.
    func testAMessageReadAgainIsTheSameAsAFreshRead() {
        for _ in 0..<2 {
            XCTAssertEqual(Markdown.cachedBlocks(review), Markdown.blocks(review))
            for inline in inlines(Markdown.blocks(review)) { XCTAssertEqual(inline.cachedAttributed(), inline.attributed()) }
        }
        // A message growing word by word is a new text each time, read as itself.
        let longer = review + " More words."
        XCTAssertEqual(Markdown.cachedBlocks(longer), Markdown.blocks(longer))
        XCTAssertNotEqual(Markdown.cachedBlocks(longer), Markdown.cachedBlocks(review))
    }

    /// A reply streaming in word by word, 10 MB of versions between them, leaves no more than the budget's worth of them.
    func testAStreamingReplyKeepsOnlyItsRecentVersions() {
        var text = ""
        for _ in 0..<2_000 {
            text += "word "
            for block in Markdown.cachedBlocks(text) { if case .paragraph(let inline) = block { _ = inline.cachedAttributed() } }
        }
        let budget = 256 * 1024
        XCTAssertLessThanOrEqual(Markdown.blocksKept.held.cost, 2 * (budget + text.utf8.count))
        XCTAssertLessThanOrEqual(MarkdownInline.attributedKept.held.cost, 2 * (budget + text.utf8.count))
    }

    /// Incremental streaming prefix reuse must match fresh `Markdown.blocks` at every chunk boundary across every block type.
    func testStreamingCachedBlocksMatchesFreshBlocksAtEveryBoundary() {
        let doc = """
        # Top heading ##

        **Bold heading**

        Plain paragraph with no syntax at all.
        Second line of paragraph.

        - bullet one with `code` and Ctrl+`
        - bullet two
          nested continuation

          - nested bullet
        1. numbered one
        2) numbered two

        | Col A | Col B | Col C |
        |:---|:---:|---:|
        | `a \\| b` | **bold** | plain |
        | short |

        > Quoted line one
        > Quoted line two

        ---

        ```swift
        let x = 1
        // ``` not a closer because of comment
        ```

          ~~~
          indented tilde fence
          ~~~

        Paragraph straight before table:
        | Key | Value |
        |---|---|
        | one | two |
        - list straight after table
        | X | Y |
        |-|-|
        | 1 | 2 |

        Trailing plain paragraph with emoji 🚀 and café.
        """
        var idx = doc.startIndex
        var step = 0
        while idx < doc.endIndex {
            let advance = (step % 5) + 1
            idx = doc.index(idx, offsetBy: advance, limitedBy: doc.endIndex) ?? doc.endIndex
            let prefix = String(doc[..<idx])
            XCTAssertEqual(Markdown.cachedBlocks(prefix), Markdown.blocks(prefix), "Mismatch at step \(step), len \(prefix.count)")
            step += 1
        }
        // Also verify plain-text inline fast path matches Foundation's parser, and autolinkable URLs/emails never skip it.
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        for plain in ["Plain text.", "Note: step 1/2 done.", "Line one\nLine two", "Café 🚀 123 (a/b) :;.,", ""] {
            XCTAssertFalse(MarkdownInline.hasInlineSyntax(plain), plain)
            let inline = MarkdownInline(plain)
            XCTAssertEqual(inline.attributed(), (try? AttributedString(markdown: plain, options: options)) ?? AttributedString(plain), plain)
        }
        let autolinks: [(String, [URL])] = [
            ("See https://example.com/docs for details.", [URL(string: "https://example.com/docs")!]),
            ("Open http://example.org/docs now.", [URL(string: "http://example.org/docs")!]),
            ("Check www.example.com now.", [URL(string: "http://www.example.com")!]),
            ("Email dev@example.com for access.", [URL(string: "mailto:dev@example.com")!]),
        ]
        for (sample, expectedLinks) in autolinks {
            XCTAssertTrue(MarkdownInline.hasInlineSyntax(sample), sample)
            let actual = MarkdownInline(sample).attributed()
            let expected = (try? AttributedString(markdown: sample, options: options)) ?? AttributedString(sample)
            XCTAssertEqual(actual, expected, sample)
            XCTAssertEqual(actual.runs.compactMap(\.link), expectedLinks, sample)
        }
        let upperWWW = "Check WWW.Example.com now."
        XCTAssertTrue(MarkdownInline.hasInlineSyntax(upperWWW), upperWWW)
        XCTAssertEqual(MarkdownInline(upperWWW).attributed(), (try? AttributedString(markdown: upperWWW, options: options)) ?? AttributedString(upperWWW))
    }
}
