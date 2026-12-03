import Foundation

/// One block of a message as the thread page draws it. Inline Markdown (emphasis, code spans, links) stays inside each
/// block, so a stray backtick or asterisk can reach no further than the block it is in.
public enum MarkdownBlock: Equatable, Sendable {
    /// `#` through `######`. A paragraph that is only bold text reads as a heading of level 4.
    case heading(level: Int, text: MarkdownInline)
    case paragraph(MarkdownInline)
    /// A run of list items; a nested item has a greater depth.
    case list([MarkdownListItem])
    /// A fenced code block and the language its fence named. Nothing inside it is read as Markdown.
    case code(language: String?, text: String)
    case quote(MarkdownInline)
    case rule
    /// A header row, a separator row of dashes, then the rows under them, as GitHub reads a table.
    case table(MarkdownTable)
}

/// A table's cells, each with its own inline Markdown. Every row has as many cells as the header: a short row is
/// filled with empty cells and a long one loses the cells past the header's.
public struct MarkdownTable: Equatable, Sendable {
    /// How a column's separator cell sets it: `---` and `:---` leading, `:---:` centred, `---:` trailing.
    public enum Alignment: Equatable, Sendable { case leading, center, trailing }
    public let header: [MarkdownInline]
    public let alignments: [Alignment]
    public let rows: [[MarkdownInline]]
    public init(header: [MarkdownInline], alignments: [Alignment], rows: [[MarkdownInline]]) {
        self.header = header
        self.alignments = alignments
        self.rows = rows
    }
}

/// One item of a list, with its own marker so a nested list may be numbered under bullets.
public struct MarkdownListItem: Equatable, Sendable {
    public enum Marker: Equatable, Sendable {
        case bullet
        /// The number as written, so a list that starts at 3 reads 3, 4, 5.
        case number(Int)
    }
    public let marker: Marker
    /// 0 for a top-level item, 1 for one nested under it, and so on.
    public let depth: Int
    public let text: MarkdownInline
    public init(marker: Marker, depth: Int, text: MarkdownInline) {
        self.marker = marker
        self.depth = depth
        self.text = text
    }
}

/// A block's inline Markdown, with every key chord that ends in a backtick (Ctrl+`, Cmd+Shift+`) set aside first: each
/// is replaced by one private-use character, so its backtick can never open a code span, and put back as a key once
/// the inline Markdown has been read.
public struct MarkdownInline: Hashable, Sendable {
    /// The inline Markdown with each key chord replaced by `placeholder(index)`.
    public let source: String
    /// The key chords, in the order their placeholders appear.
    public let keys: [String]

    public init(_ text: String) {
        let aside = KeyChords.setAside(text)
        source = aside.source
        keys = aside.keys
    }

    /// The text as written, key chords back in place.
    public var text: String {
        var restored = source
        for (index, key) in keys.enumerated() {
            restored = restored.replacingOccurrences(of: Self.placeholder(index), with: key)
        }
        return restored
    }

    /// The character that stands for the key chord at `index`.
    public static func placeholder(_ index: Int) -> String {
        guard let scalar = Unicode.Scalar(UInt32(0xE000 + index)) else { return "" }
        return String(Character(scalar))
    }

    private static let inlineOptions = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)

    /// True when `text` contains any ASCII byte or sequence that can trigger inline Markdown or GFM autolinking
    /// (`! & * < @ [ \ ] _ ` ~`, `://`, or case-insensitive `www.`).
    static func hasInlineSyntax(_ text: String) -> Bool {
        var schemeState = 0 // 0: none, 1: ':', 2: ':/'
        var wwwState = 0    // 0: none, 1: 'w', 2: 'ww', 3: 'www'
        for b in text.utf8 {
            switch b {
            case 0x21, 0x26, 0x2A, 0x3C, 0x40, 0x5B, 0x5C, 0x5D, 0x5F, 0x60, 0x7E: // ! & * < @ [ \ ] _ ` ~
                return true
            case 0x3A: // ':'
                schemeState = 1
                wwwState = 0
            case 0x2F: // '/'
                if schemeState == 1 { schemeState = 2 }
                else if schemeState == 2 { return true }
                else { schemeState = 0 }
                wwwState = 0
            case 0x77, 0x57: // 'w', 'W'
                schemeState = 0
                wwwState = min(wwwState + 1, 3)
            case 0x2E: // '.'
                schemeState = 0
                if wwwState == 3 { return true }
                wwwState = 0
            default:
                schemeState = 0
                wwwState = 0
            }
        }
        return false
    }

    /// The inline Markdown as Foundation reads it, each key chord back in place and marked with `KeyChordAttribute`.
    /// Plain text, chords still marked, when it doesn't parse.
    public func attributed() -> AttributedString {
        if keys.isEmpty && !Self.hasInlineSyntax(source) {
            return AttributedString(source)
        }
        var result = (try? AttributedString(markdown: source, options: Self.inlineOptions)) ?? AttributedString(source)
        for (index, key) in keys.enumerated() {
            guard let range = result.range(of: Self.placeholder(index)) else { continue }
            var chord = AttributedString(key)
            // The chord keeps what surrounds it, such as bold, and is marked as a key.
            if let run = result[range].runs.first { chord.mergeAttributes(run.attributes) }
            var mark = AttributeContainer()
            mark[KeyChordAttribute.self] = true
            chord.mergeAttributes(mark)
            result.replaceSubrange(range, with: chord)
        }
        return result
    }

    /// `attributed()`, read once for each block a page shows: Foundation's Markdown reader is most of what a message
    /// costs to draw, and a page draws its messages again whenever the thread or Watcher moves.
    public func cachedAttributed() -> AttributedString { Self.attributedKept.value(for: self) { $0.attributed() } }
    /// Up to 256 KB of inline Markdown at a time, as a reply streaming in grows a new last block with every word.
    static let attributedKept = RecentCache<MarkdownInline, AttributedString>(limit: 512, budget: 256 * 1024) { $0.source.utf8.count }
}

/// Marks a key chord such as Ctrl+` in a block's inline text, so the view draws it as a key.
public enum KeyChordAttribute: AttributedStringKey {
    public typealias Value = Bool
    public static let name = "SottoKeyChord"
}

/// Finds key chords that end in a backtick: one or more modifier names joined by `+`, then the backtick key.
enum KeyChords {
    static let modifiers: Set<String> = ["ctrl", "control", "cmd", "command", "mod", "alt", "opt", "option", "shift", "meta"]
    /// Placeholders come from the private-use area; past this many chords the rest are left as written.
    static let limit = 0x1000

    static func setAside(_ text: String) -> (source: String, keys: [String]) {
        // Every key chord ends with "+`"; skip scalar/grapheme work when those two adjacent bytes never occur.
        var hasPlusBacktick = false
        var prevWasPlus = false
        for b in text.utf8 {
            if b == 0x60 && prevWasPlus { hasPlusBacktick = true; break }
            prevWasPlus = (b == 0x2B)
        }
        guard hasPlusBacktick else { return (text, []) }
        // Text that already carries private-use characters keeps its chords, so nothing can be mistaken for one.
        if text.unicodeScalars.contains(where: { $0.value >= 0xE000 && $0.value < 0xE000 + UInt32(limit) }) { return (text, []) }
        let chars = Array(text)
        var spans: [(start: Int, end: Int)] = []
        var index = 2
        while index < chars.count {
            if chars[index] == "`", chars[index - 1] == "+", spans.count < limit, let start = chordStart(chars, plus: index - 1) {
                let clear = spans.last.map { start > $0.end } ?? true
                if clear { spans.append((start: start, end: index)) }
            }
            index += 1
        }
        guard !spans.isEmpty else { return (text, []) }
        var source = ""
        var keys: [String] = []
        var cursor = 0
        for span in spans {
            source.append(contentsOf: chars[cursor..<span.start])
            keys.append(String(chars[span.start...span.end]))
            source.append(MarkdownInline.placeholder(keys.count - 1))
            cursor = span.end + 1
        }
        source.append(contentsOf: chars[cursor..<chars.count])
        return (source, keys)
    }

    /// Where the chord whose last `+` is at `plus` begins, or nil when no modifier name comes before it.
    static func chordStart(_ chars: [Character], plus: Int) -> Int? {
        var plus = plus
        var start: Int?
        while true {
            var cursor = plus - 1
            while cursor >= 0 && chars[cursor].isLetter { cursor -= 1 }
            let word = String(chars[(cursor + 1)..<plus]).lowercased()
            guard !word.isEmpty, modifiers.contains(word) else { break }
            start = cursor + 1
            if cursor >= 1 && chars[cursor] == "+" { plus = cursor } else { break }
        }
        guard let found = start else { return nil }
        if found > 0 {
            let before = chars[found - 1]
            if before.isLetter || before.isNumber || before == "_" { return nil }
        }
        return found
    }
}

/// Splits a message into blocks. Line endings may be `\n`, `\r\n` or `\r`.
public enum Markdown {
    /// `blocks(text)`, split once for each text a page shows. A message streaming in is a new text with every word, and
    /// reuses already-finalized prefix blocks so only the growing tail is parsed again; earlier blocks stay identical,
    /// so their inline Markdown is still read only once.
    public static func cachedBlocks(_ text: String) -> [MarkdownBlock] {
        blocksKept.value(for: text) { parseStreaming($0) }
    }
    /// Up to 256 KB of messages at a time, as a reply streaming in is a new text with every word.
    static let blocksKept = RecentCache<String, [MarkdownBlock]>(limit: 256, budget: 256 * 1024) { $0.utf8.count }

    /// Remembers a small set of finalized streaming prefixes so append-only messages parse in O(tail).
    private final class StreamAnchors: @unchecked Sendable {
        struct Entry {
            var text: String
            var commitUTF8: Int
            var verifiedUTF8: Int
            var blocks: [MarkdownBlock]
        }
        private let lock = NSLock()
        private var entries: [Entry] = []
        private let capacity = 4

        func match(_ text: String) -> (index: Int, entry: Entry)? {
            let incomingLen = text.utf8.count
            lock.lock(); defer { lock.unlock() }
            for (idx, entry) in entries.enumerated() {
                guard entry.commitUTF8 > 0, entry.verifiedUTF8 <= incomingLen, incomingLen > entry.commitUTF8 else { continue }
                if Self.prefixesMatch(text, entry.text, byteCount: entry.verifiedUTF8) {
                    return (idx, entry)
                }
            }
            return nil
        }

        func record(_ entry: Entry, replacing index: Int?) {
            guard entry.commitUTF8 > 0, !entry.blocks.isEmpty else { return }
            lock.lock(); defer { lock.unlock() }
            if let index, index < entries.count {
                entries[index] = entry
                if index != 0 {
                    let moved = entries.remove(at: index)
                    entries.insert(moved, at: 0)
                }
                return
            }
            entries.insert(entry, at: 0)
            if entries.count > capacity { entries.removeLast() }
        }

        private static func prefixesMatch(_ a: String, _ b: String, byteCount: Int) -> Bool {
            var copyA = a
            var copyB = b
            return copyA.withUTF8 { bytesA in
                copyB.withUTF8 { bytesB in
                    guard byteCount <= bytesA.count, byteCount <= bytesB.count else { return false }
                    guard let baseA = bytesA.baseAddress, let baseB = bytesB.baseAddress else { return byteCount == 0 }
                    return memcmp(baseA, baseB, byteCount) == 0
                }
            }
        }
    }
    private static let streamAnchors = StreamAnchors()

    private static func parseStreaming(_ text: String) -> [MarkdownBlock] {
        guard !text.utf8.contains(0x0D) else { return blocks(text) }
        if let matched = streamAnchors.match(text) {
            let anchor = matched.entry
            let suffixStart = text.utf8.index(text.startIndex, offsetBy: anchor.commitUTF8)
            BenchProbe.count("markdown.blocks")
            BenchProbe.count("markdown.bytes", by: text.utf8.count - anchor.commitUTF8)
            let parsed = parseLines(splitLines(text[suffixStart...], baseUTF8: anchor.commitUTF8))
            var combined = anchor.blocks
            combined.reserveCapacity(anchor.blocks.count + parsed.blocks.count)
            combined.append(contentsOf: parsed.blocks)
            if parsed.commitUTF8 > anchor.commitUTF8 && parsed.committedCount > 0 {
                var nextCommitted = anchor.blocks
                nextCommitted.reserveCapacity(anchor.blocks.count + parsed.committedCount)
                nextCommitted.append(contentsOf: parsed.blocks[..<parsed.committedCount])
                streamAnchors.record(
                    StreamAnchors.Entry(text: text, commitUTF8: parsed.commitUTF8, verifiedUTF8: parsed.verifiedUTF8, blocks: nextCommitted),
                    replacing: matched.index
                )
            }
            return combined
        }
        BenchProbe.count("markdown.blocks")
        BenchProbe.count("markdown.bytes", by: text.utf8.count)
        let parsed = parseLines(splitLines(text[...], baseUTF8: 0))
        if parsed.commitUTF8 > 0 && parsed.committedCount > 0 {
            streamAnchors.record(
                StreamAnchors.Entry(text: text, commitUTF8: parsed.commitUTF8, verifiedUTF8: parsed.verifiedUTF8, blocks: Array(parsed.blocks[..<parsed.committedCount])),
                replacing: nil
            )
        }
        return parsed.blocks
    }

    public static func blocks(_ text: String) -> [MarkdownBlock] {
        BenchProbe.count("markdown.blocks")
        BenchProbe.count("markdown.bytes", by: text.utf8.count)
        let normalized: String
        if text.utf8.contains(0x0D) {
            normalized = text.replacingOccurrences(of: "\r\n", with: "\n").replacingOccurrences(of: "\r", with: "\n")
        } else {
            normalized = text
        }
        return parseLines(splitLines(normalized[...], baseUTF8: 0)).blocks
    }

    private struct LineSlice {
        let text: Substring
        let startUTF8: Int
        let endUTF8: Int
        let hasNewline: Bool
    }

    private static func splitLines(_ source: Substring, baseUTF8: Int) -> [LineSlice] {
        var result: [LineSlice] = []
        let utf8 = source.utf8
        var lineStart = utf8.startIndex
        var lineStartOffset = baseUTF8
        var cursor = lineStart
        var offset = baseUTF8
        while cursor < utf8.endIndex {
            if utf8[cursor] == 0x0A { // '\n'
                let next = utf8.index(after: cursor)
                result.append(LineSlice(text: source[lineStart..<cursor], startUTF8: lineStartOffset, endUTF8: offset + 1, hasNewline: true))
                lineStart = next
                offset += 1
                lineStartOffset = offset
                cursor = next
            } else {
                cursor = utf8.index(after: cursor)
                offset += 1
            }
        }
        result.append(LineSlice(text: source[lineStart..<utf8.endIndex], startUTF8: lineStartOffset, endUTF8: offset, hasNewline: false))
        return result
    }

    private static func parseLines(_ lines: [LineSlice]) -> (blocks: [MarkdownBlock], commitUTF8: Int, verifiedUTF8: Int, committedCount: Int) {
        var blocks: [MarkdownBlock] = []
        var paragraph: [Substring] = []
        var commitUTF8 = 0
        var verifiedUTF8 = 0
        var committedCount = 0

        func flushParagraph() {
            guard !paragraph.isEmpty else { return }
            if paragraph.count == 1, let inner = MarkdownLine.boldOnly(paragraph[0]) {
                blocks.append(.heading(level: 4, text: MarkdownInline(inner)))
            } else if paragraph.count == 1 {
                blocks.append(.paragraph(MarkdownInline(String(paragraph[0]))))
            } else {
                blocks.append(.paragraph(MarkdownInline(paragraph.joined(separator: "\n"))))
            }
            paragraph.removeAll(keepingCapacity: true)
        }

        var index = 0
        while index < lines.count {
            let slice = lines[index]
            let line = slice.text
            if let fence = MarkdownLine.fence(line) {
                flushParagraph()
                var body: [Substring] = []
                index += 1
                var closedAt: Int? = nil
                // An unclosed fence runs to the end of the message, as it does while an agent is still writing it.
                while index < lines.count {
                    if MarkdownLine.closes(lines[index].text, fence) {
                        closedAt = index
                        break
                    }
                    body.append(MarkdownLine.dropIndent(lines[index].text, upTo: fence.indent))
                    index += 1
                }
                index += 1
                while let last = body.last, MarkdownLine.isBlank(last) { body.removeLast() }
                blocks.append(.code(language: fence.language, text: body.joined(separator: "\n")))
                if let closedAt, lines[closedAt].hasNewline {
                    commitUTF8 = lines[closedAt].endUTF8
                    verifiedUTF8 = commitUTF8
                    committedCount = blocks.count
                }
                continue
            }
            if MarkdownLine.isBlank(line) {
                flushParagraph()
                if slice.hasNewline {
                    commitUTF8 = slice.endUTF8
                    verifiedUTF8 = commitUTF8
                    committedCount = blocks.count
                }
                index += 1
                continue
            }
            if let heading = MarkdownLine.heading(line) {
                flushParagraph()
                blocks.append(.heading(level: heading.level, text: MarkdownInline(heading.text)))
                if slice.hasNewline {
                    commitUTF8 = slice.endUTF8
                    verifiedUTF8 = commitUTF8
                    committedCount = blocks.count
                }
                index += 1
                continue
            }
            if MarkdownLine.isRule(line) {
                flushParagraph()
                blocks.append(.rule)
                if slice.hasNewline {
                    commitUTF8 = slice.endUTF8
                    verifiedUTF8 = commitUTF8
                    committedCount = blocks.count
                }
                index += 1
                continue
            }
            if let first = MarkdownLine.quote(line) {
                flushParagraph()
                var parts = [first]
                index += 1
                while index < lines.count, let next = MarkdownLine.quote(lines[index].text) {
                    parts.append(next)
                    index += 1
                }
                blocks.append(.quote(MarkdownInline(parts.joined(separator: "\n"))))
                if index < lines.count && lines[index].hasNewline {
                    commitUTF8 = lines[index].startUTF8
                    verifiedUTF8 = lines[index].endUTF8
                    committedCount = blocks.count
                }
                continue
            }
            if let table = parseTable(lines, from: index) {
                flushParagraph()
                blocks.append(.table(table.table))
                index = table.next
                if index < lines.count && lines[index].hasNewline {
                    commitUTF8 = lines[index].startUTF8
                    verifiedUTF8 = lines[index].endUTF8
                    committedCount = blocks.count
                }
                continue
            }
            if MarkdownLine.listItem(line) != nil {
                flushParagraph()
                let list = parseList(lines, from: index)
                blocks.append(.list(list.items))
                index = list.next
                if index + 1 < lines.count && lines[index].hasNewline && lines[index + 1].hasNewline {
                    commitUTF8 = lines[index].startUTF8
                    verifiedUTF8 = lines[index + 1].endUTF8
                    committedCount = blocks.count
                }
                continue
            }
            paragraph.append(MarkdownLine.trimSpaces(line))
            index += 1
        }
        flushParagraph()
        return (blocks, commitUTF8, verifiedUTF8, committedCount)
    }

    /// Reads list items from `start` until something that isn't one of them, and says where that is.
    private static func parseList(_ lines: [LineSlice], from start: Int) -> (items: [MarkdownListItem], next: Int) {
        var items: [(marker: MarkdownListItem.Marker, depth: Int, lines: [Substring])] = []
        var indents: [Int] = []
        var baseIndent = 0
        var blankBefore = false
        var index = start
        while index < lines.count {
            let line = lines[index].text
            if MarkdownLine.isBlank(line) {
                blankBefore = true
                index += 1
                continue
            }
            if MarkdownLine.startsBlock(line) || tableStart(lines, at: index) != nil { break }
            if let item = MarkdownLine.listItem(line) {
                if let first = items.first {
                    // A top-level item of the other kind starts a list of its own.
                    if item.indent <= baseIndent && isNumbered(item.marker) != isNumbered(first.marker) { break }
                } else {
                    baseIndent = item.indent
                }
                let depth = Self.depth(for: item.indent, in: &indents)
                items.append((marker: item.marker, depth: depth, lines: [item.text]))
                blankBefore = false
                index += 1
                continue
            }
            // A line under an item continues it when it is indented, or comes straight after it.
            if !items.isEmpty && (MarkdownLine.indent(line) > 0 || !blankBefore) {
                items[items.count - 1].lines.append(MarkdownLine.trimSpaces(line))
                blankBefore = false
                index += 1
                continue
            }
            break
        }
        let read = items.map { item in
            let text = item.lines.count == 1 ? String(item.lines[0]) : item.lines.joined(separator: "\n")
            return MarkdownListItem(marker: item.marker, depth: item.depth, text: MarkdownInline(text))
        }
        return (read, index)
    }

    private static func tableStart(_ lines: [LineSlice], at index: Int) -> (header: [String], alignments: [MarkdownTable.Alignment])? {
        guard index + 1 < lines.count else { return nil }
        return MarkdownLine.tableStart(head: lines[index].text, separator: lines[index + 1].text)
    }

    /// Reads a table whose header row is at `start`, and says where the line after its last row is. Nil when `start`
    /// is not followed by a separator row with as many cells, such as a lone line with a pipe in it, or a table
    /// whose separator row is still being written.
    private static func parseTable(_ lines: [LineSlice], from start: Int) -> (table: MarkdownTable, next: Int)? {
        guard let head = tableStart(lines, at: start) else { return nil }
        let width = head.header.count
        func fit(_ cells: [String]) -> [MarkdownInline] {
            (0..<width).map { MarkdownInline($0 < cells.count ? cells[$0] : "") }
        }
        var rows: [[MarkdownInline]] = []
        var index = start + 2
        // As on GitHub, a row runs until a blank line or the start of another block.
        while index < lines.count {
            let line = lines[index].text
            if MarkdownLine.isBlank(line) || MarkdownLine.startsBlock(line) || MarkdownLine.listItem(line) != nil { break }
            rows.append(fit(MarkdownLine.cells(line)))
            index += 1
        }
        return (MarkdownTable(header: fit(head.header), alignments: head.alignments, rows: rows), index)
    }

    static func isNumbered(_ marker: MarkdownListItem.Marker) -> Bool {
        if case .number = marker { return true }
        return false
    }

    /// The depth of an item indented by `indent`, given the indents of the levels open above it.
    static func depth(for indent: Int, in indents: inout [Int]) -> Int {
        while let last = indents.last, indent < last { indents.removeLast() }
        if let last = indents.last, indent == last { return min(indents.count - 1, 6) }
        indents.append(indent)
        return min(indents.count - 1, 6)
    }
}

/// How one line of a message reads.
enum MarkdownLine {
    struct Fence {
        let marker: UInt8
        let length: Int
        let indent: Int
        let language: String?
    }

    struct Item {
        let indent: Int
        let marker: MarkdownListItem.Marker
        let text: Substring
    }

    /// Leading spaces, a tab counting as four.
    static func indent(_ line: Substring) -> Int {
        var count = 0
        for b in line.utf8 {
            if b == 0x20 { count += 1 } else if b == 0x09 { count += 4 } else { break }
        }
        return count
    }

    /// Trims leading and trailing spaces/tabs via UTF-8, falling back to `CharacterSet.whitespaces` only for non-ASCII edge bytes.
    static func trimSpaces(_ line: Substring) -> Substring {
        let utf8 = line.utf8
        var start = utf8.startIndex
        let endLimit = utf8.endIndex
        while start < endLimit {
            let b = utf8[start]
            if b == 0x20 || b == 0x09 {
                start = utf8.index(after: start)
            } else if b >= 0x80 {
                return line.trimmingCharacters(in: .whitespaces)[...]
            } else {
                break
            }
        }
        var end = endLimit
        while end > start {
            let prev = utf8.index(before: end)
            let b = utf8[prev]
            if b == 0x20 || b == 0x09 {
                end = prev
            } else if b >= 0x80 {
                return line[start..<end].trimmingCharacters(in: .whitespaces)[...]
            } else {
                break
            }
        }
        return line[start..<end]
    }

    static func isBlank(_ line: Substring) -> Bool {
        for b in line.utf8 {
            if b == 0x20 || b == 0x09 { continue }
            if b >= 0x80 { return line.trimmingCharacters(in: .whitespaces).isEmpty }
            return false
        }
        return true
    }

    /// A rule, a fence, a heading or a quote, any of which ends a list or a table above it.
    static func startsBlock(_ line: Substring) -> Bool {
        isRule(line) || fence(line) != nil || heading(line) != nil || quote(line) != nil
    }

    static func content(_ line: Substring) -> Substring {
        let utf8 = line.utf8
        var idx = utf8.startIndex
        while idx < utf8.endIndex {
            let b = utf8[idx]
            if b == 0x20 || b == 0x09 { idx = utf8.index(after: idx) } else { break }
        }
        return line[idx...]
    }

    static func fence(_ line: Substring) -> Fence? {
        let rest = content(line)
        let utf8 = rest.utf8
        guard let mark = utf8.first, mark == 0x60 || mark == 0x7E else { return nil } // '`' or '~'
        var idx = utf8.startIndex
        var length = 0
        while idx < utf8.endIndex && utf8[idx] == mark {
            length += 1
            idx = utf8.index(after: idx)
        }
        guard length >= 3 else { return nil }
        let info = trimSpaces(rest[idx...])
        // A backtick fence's info can't hold a backtick; such a line is inline code, not a fence.
        if mark == 0x60 && info.utf8.contains(0x60) { return nil }
        let language: String?
        if info.isEmpty {
            language = nil
        } else if let space = info.utf8.firstIndex(of: 0x20) {
            language = String(info[..<space])
        } else {
            language = String(info)
        }
        return Fence(marker: mark, length: length, indent: indent(line), language: language)
    }

    static func closes(_ line: Substring, _ fence: Fence) -> Bool {
        let rest = content(line)
        let utf8 = rest.utf8
        var idx = utf8.startIndex
        var length = 0
        while idx < utf8.endIndex && utf8[idx] == fence.marker {
            length += 1
            idx = utf8.index(after: idx)
        }
        return length >= fence.length && isBlank(rest[idx...])
    }

    static func dropIndent(_ line: Substring, upTo count: Int) -> Substring {
        var removed = 0
        let utf8 = line.utf8
        var position = utf8.startIndex
        while removed < count && position < utf8.endIndex && utf8[position] == 0x20 {
            removed += 1
            position = utf8.index(after: position)
        }
        return line[position...]
    }

    static func heading(_ line: Substring) -> (level: Int, text: String)? {
        let rest = content(line)
        let utf8 = rest.utf8
        guard utf8.first == 0x23, indent(line) <= 3 else { return nil } // '#'
        var idx = utf8.startIndex
        var level = 0
        while idx < utf8.endIndex && utf8[idx] == 0x23 {
            level += 1
            idx = utf8.index(after: idx)
        }
        guard level >= 1 && level <= 6 else { return nil }
        if idx < utf8.endIndex {
            let afterByte = utf8[idx]
            guard afterByte == 0x20 || afterByte == 0x09 else { return nil }
        }
        var title = trimSpaces(rest[idx...])
        // An optional closing run of #s, after a space.
        if title.utf8.last == 0x23 {
            let tUtf8 = title.utf8
            var end = tUtf8.endIndex
            while end > tUtf8.startIndex {
                let prev = tUtf8.index(before: end)
                if tUtf8[prev] == 0x23 { end = prev } else { break }
            }
            if end == tUtf8.startIndex {
                title = ""
            } else {
                let beforeHashes = tUtf8.index(before: end)
                if tUtf8[beforeHashes] == 0x20 {
                    title = trimSpaces(title[..<beforeHashes])
                }
            }
        }
        return (level, String(title))
    }

    static func isRule(_ line: Substring) -> Bool {
        var indentCount = 0
        var mark: UInt8 = 0
        var markCount = 0
        var leading = true
        for b in line.utf8 {
            if b == 0x20 {
                if leading { indentCount += 1; if indentCount > 3 { return false } }
                continue
            }
            if b == 0x09 {
                if leading { indentCount += 4; if indentCount > 3 { return false } }
                continue
            }
            leading = false
            if mark == 0 {
                guard b == 0x2D || b == 0x2A || b == 0x5F else { return false } // '-', '*', '_'
                mark = b
            } else if b != mark {
                return false
            }
            markCount += 1
        }
        return markCount >= 3
    }

    static func quote(_ line: Substring) -> Substring? {
        let rest = content(line)
        let utf8 = rest.utf8
        guard utf8.first == 0x3E, indent(line) <= 3 else { return nil } // '>'
        var idx = utf8.index(after: utf8.startIndex)
        if idx < utf8.endIndex && utf8[idx] == 0x20 { idx = utf8.index(after: idx) }
        return rest[idx...]
    }

    static func listItem(_ line: Substring) -> Item? {
        let rest = content(line)
        let utf8 = rest.utf8
        guard let first = utf8.first else { return nil }
        if first == 0x2D || first == 0x2A || first == 0x2B { // '-', '*', '+'
            let afterIdx = utf8.index(after: utf8.startIndex)
            if afterIdx < utf8.endIndex {
                let next = utf8[afterIdx]
                guard next == 0x20 || next == 0x09 else { return nil }
            }
            return Item(indent: indent(line), marker: .bullet, text: trimSpaces(rest[afterIdx...]))
        }
        guard first >= 0x30 && first <= 0x39 else { return nil }
        var idx = utf8.startIndex
        var digits = 0
        var number = 0
        while idx < utf8.endIndex {
            let b = utf8[idx]
            guard b >= 0x30 && b <= 0x39 else { break }
            digits += 1
            if digits > 9 { return nil }
            number = number * 10 + Int(b &- 0x30)
            idx = utf8.index(after: idx)
        }
        guard idx < utf8.endIndex else { return nil }
        let delimiter = utf8[idx]
        guard delimiter == 0x2E || delimiter == 0x29 else { return nil } // '.' or ')'
        let bodyIdx = utf8.index(after: idx)
        if bodyIdx < utf8.endIndex {
            let next = utf8[bodyIdx]
            guard next == 0x20 || next == 0x09 else { return nil }
        }
        return Item(indent: indent(line), marker: .number(number), text: trimSpaces(rest[bodyIdx...]))
    }

    /// A table's header cells and column alignments when `head` is a header row and `separator` is a
    /// separator row with as many cells. Both lines need a pipe, so a paragraph over a rule is never a table.
    static func tableStart(head: Substring, separator: Substring) -> (header: [String], alignments: [MarkdownTable.Alignment])? {
        guard head.utf8.contains(0x7C), separator.utf8.contains(0x7C),
              indent(head) <= 3, indent(separator) <= 3,
              let aligned = alignments(separator) else { return nil }
        let header = cells(head)
        guard header.count == aligned.count else { return nil }
        return (header, aligned)
    }

    /// The alignment each cell of a separator row sets, or nil when a cell is anything but dashes with an optional
    /// colon at either end.
    static func alignments(_ line: Substring) -> [MarkdownTable.Alignment]? {
        var result: [MarkdownTable.Alignment] = []
        for cell in cells(line) {
            let utf8 = cell.utf8
            guard !utf8.isEmpty else { return nil }
            var start = utf8.startIndex
            var end = utf8.endIndex
            let leading = utf8[start] == 0x3A // ':'
            if leading { start = utf8.index(after: start) }
            let trailing = end > start && utf8[utf8.index(before: end)] == 0x3A
            if trailing { end = utf8.index(before: end) }
            guard start < end else { return nil }
            var idx = start
            while idx < end {
                guard utf8[idx] == 0x2D else { return nil } // '-'
                idx = utf8.index(after: idx)
            }
            result.append(leading && trailing ? .center : trailing ? .trailing : .leading)
        }
        return result.isEmpty ? nil : result
    }

    /// A table row's cells, trimmed: split at every pipe a backslash doesn't escape, with one pipe at either end of
    /// the line dropped. An escaped pipe reads as a pipe, even inside a code span, as it does on GitHub.
    static func cells(_ line: Substring) -> [String] {
        let row = trimSpaces(line)
        var cells: [String] = []
        var current = ""
        var escaped = false
        var endsWithPipe = false
        for character in row {
            endsWithPipe = false
            if escaped {
                if character != "|" { current.append("\\") }
                current.append(character)
                escaped = false
            } else if character == "\\" {
                escaped = true
            } else if character == "|" {
                cells.append(current)
                current = ""
                endsWithPipe = true
            } else {
                current.append(character)
            }
        }
        if escaped { current.append("\\") }
        if !endsWithPipe { cells.append(current) }
        if row.utf8.first == 0x7C, !cells.isEmpty { cells.removeFirst() }
        return cells.map { String(trimSpaces($0[...])) }
    }

    /// The words of a line that is only bold text, such as `**Not asked for**`.
    static func boldOnly(_ line: Substring) -> String? {
        let trimmed = trimSpaces(line)
        let utf8 = trimmed.utf8
        guard utf8.count > 4 else { return nil }
        let firstByte = utf8[utf8.startIndex]
        guard firstByte == 0x2A || firstByte == 0x5F else { return nil } // '*' or '_'
        let secondIdx = utf8.index(after: utf8.startIndex)
        guard utf8[secondIdx] == firstByte else { return nil }
        let lastIdx = utf8.index(before: utf8.endIndex)
        let secondLastIdx = utf8.index(before: lastIdx)
        guard utf8[lastIdx] == firstByte && utf8[secondLastIdx] == firstByte else { return nil }
        let innerStart = utf8.index(after: secondIdx)
        let inner = trimmed[innerStart..<secondLastIdx]
        guard !inner.isEmpty, inner.utf8.first != 0x20, inner.utf8.last != 0x20 else { return nil }
        let mark = firstByte == 0x2A ? "**" : "__"
        guard !inner.contains(mark) else { return nil }
        return String(inner)
    }
}
