import Foundation

/// How the question sheet reads a request's own words, as the desktop's request card does
/// (`requestExplanation` in src/renderer/src/agents/requests/AgentRequestCard.tsx).
public enum RequestText {
    /// A structured request's own explanation, exactly as the provider sent it, or nil when its text only restates the
    /// questions. Providers without a request-level message fill the text from the question prompts, numbered when
    /// there are several and sometimes followed by the choice labels; a Codex form keeps its message there.
    public static func explanation(_ request: AgentRequest) -> String? {
        guard !request.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else { return nil }
        var rest = collapse(request.text)
        let questions = request.questions ?? []
        // Prompts first, longest first, so a prompt containing a shorter one or a choice label is removed whole.
        let pieces = questions.map(\.question) + questions.flatMap { [$0.header ?? ""] + $0.options.map(\.label) }
        for piece in pieces.map(collapse).filter({ !$0.isEmpty }).sorted(by: { $0.count > $1.count }) {
            rest = rest.replacingOccurrences(of: piece, with: " ")
        }
        return isOnlyBoilerplate(rest) ? nil : request.text
    }

    /// Matches `^(?:\s|[0-9]+\.|[()/;,])*$` without compiling a regular expression on every render.
    private static func isOnlyBoilerplate(_ text: String) -> Bool {
        var index = text.startIndex
        while index < text.endIndex {
            let ch = text[index]
            if ch.isWhitespace || ch == "(" || ch == ")" || ch == "/" || ch == ";" || ch == "," {
                index = text.index(after: index)
            } else if ch.isASCII && ch >= "0" && ch <= "9" {
                var next = text.index(after: index)
                while next < text.endIndex && text[next].isASCII && text[next] >= "0" && text[next] <= "9" {
                    next = text.index(after: next)
                }
                guard next < text.endIndex && text[next] == "." else { return false }
                index = text.index(after: next)
            } else {
                return false
            }
        }
        return true
    }

    /// Every run of white space as one space, with none at either end.
    private static func collapse(_ value: String) -> String {
        value.split(whereSeparator: \.isWhitespace).joined(separator: " ")
    }
}

/// The web links in a request, lifted into rows of their own so a tap opens the page and never picks a choice.
public enum WebLinks {
    private static let detectorLock = NSLock()
    private static let linkDetector = try? NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)

    private static func mightContainScheme(_ text: String) -> Bool {
        let utf8 = text.utf8
        guard utf8.count >= 8 else { return false }
        var state = 0
        for b in utf8 {
            if state == 0 { state = (b == 0x3A) ? 1 : 0 } // ':'
            else if state == 1 { state = (b == 0x2F) ? 2 : (b == 0x3A ? 1 : 0) } // '/'
            else { if b == 0x2F { return true }; state = (b == 0x3A) ? 1 : 0 }
        }
        return false
    }

    /// Every http and https address written out in these texts, each once, in the order they first appear. An address
    /// needs its scheme: a bare name such as README.md is never a link. Punctuation that ends a sentence, or closes a
    /// bracket the address didn't open, is left out.
    public static func find(in texts: [String]) -> [URL] {
        guard texts.contains(where: mightContainScheme), let detector = linkDetector else { return [] }
        var found: [URL] = []
        var seen: Set<String> = []
        for text in texts where mightContainScheme(text) {
            let matches: [NSTextCheckingResult]
            detectorLock.lock()
            matches = detector.matches(in: text, options: [], range: NSRange(text.startIndex..., in: text))
            detectorLock.unlock()
            for match in matches {
                guard let range = Range(match.range, in: text) else { continue }
                let written = trimmed(String(text[range]))
                let lower = written.lowercased()
                guard lower.hasPrefix("http://") || lower.hasPrefix("https://"), let url = URL(string: written),
                      let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https",
                      let host = url.host, !host.isEmpty, seen.insert(url.absoluteString).inserted else { continue }
                found.append(url)
            }
        }
        return found
    }

    /// The links in one question: in its prompt, its header, and each choice's label and description.
    public static func find(in question: Question) -> [URL] { find(in: texts(question)) }

    /// Every link in a request: its own words, then each question's, then any choices it carries without questions.
    public static func find(in request: AgentRequest) -> [URL] { find(in: texts(request)) }

    /// Every link a question's sheet shows: the request's own, then those in the agent's message just before it that the
    /// request doesn't already show, which the sheet covers. A request has no place in the thread of its own, but the
    /// agent waits on the answer, so its newest message is the one the question follows. A visual reaches a phone as its
    /// words alone, and words alone are a reply like any other (ADR-0056).
    public static func find(in request: AgentRequest, after messages: [Message]) -> [URL] {
        guard let message = messages.last(where: { $0.role == "assistant" }) else { return find(in: request) }
        return find(in: texts(request) + [message.text])
    }

    private static func texts(_ request: AgentRequest) -> [String] {
        [request.text] + (request.questions ?? []).flatMap(texts) + request.options.flatMap { [$0.label, $0.description ?? ""] }
    }

    private static func texts(_ question: Question) -> [String] {
        [question.question, question.header ?? ""] + question.options.flatMap { [$0.label, $0.description ?? ""] }
    }

    /// The links without the loopback addresses a question's pages already open (ADR-0085). Such a page opens through the
    /// computer that runs the thread; its own address names that computer's loopback, which a phone cannot reach.
    public static func withoutPages(_ links: [URL], _ pages: [RequestPage]) -> [URL] {
        guard !links.isEmpty && !pages.isEmpty else { return links }
        let served = Set(pages.filter { $0.kind == "server" }.map { "\($0.name.lowercased())/\($0.start)" })
        guard !served.isEmpty else { return links }
        return links.filter { url in
            let host = ((url.host ?? "") + (url.port.map { ":\($0)" } ?? "")).lowercased()
            // The page's start is its path without the leading slash, then its query and fragment, as the computer wrote it.
            let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.percentEncodedPath ?? ""
            let start = String(path.drop { $0 == "/" }) + (url.query.map { "?\($0)" } ?? "") + (url.fragment.map { "#\($0)" } ?? "")
            return !served.contains("\(host)/\(start)")
        }
    }

    /// Where a link goes, as its row shows it: the host, its port when it names one, and the path, without the scheme.
    public static func place(_ url: URL) -> String {
        let host = (url.host ?? "") + (url.port.map { ":\($0)" } ?? "")
        let path = URLComponents(url: url, resolvingAgainstBaseURL: false)?.path ?? ""
        return path.isEmpty || path == "/" ? host : host + path
    }

    /// The address without what ends the sentence around it.
    private static func trimmed(_ written: String) -> String {
        var value = written
        while let last = value.last {
            switch last {
            case ".", ",", ";", ":", "!", "?", "'", "\"":
                value.removeLast()
            case ")", "]", "}", ">":
                let opening: Character = last == ")" ? "(" : last == "]" ? "[" : last == "}" ? "{" : "<"
                var opens = 0
                var closes = 0
                for ch in value {
                    if ch == opening { opens += 1 } else if ch == last { closes += 1 }
                }
                if opens < closes { value.removeLast() } else { return value }
            default:
                return value
            }
        }
        return value
    }
}
