import CoreGraphics
import Foundation
import SottoCore

// Watcher on this iPhone (ADR-0073, amended October 11, 2026). The Owl desktop that runs Watcher offers `watcher-phone`
// to a phone that opts in, and hands it Watcher's page with every shell: its conversation, what it did for each reply,
// the threads it works with and the cards waiting on the user. The phone sends the user's own words, answers and Stop
// all back to that computer, which checks each one again. SottoCore decodes the page and builds those operations
// (`WatcherPhoneState`, `WatcherWire`); this is what the Watcher tab reads from them.

/// Watcher's page, as the computer that runs it projects it for a phone. It carries no tool arguments, prompt copies or
/// tokens. A provider the computer can't name is nil, and shows no logo.
typealias WatcherPage = WatcherPhoneState

extension WatcherTarget {
    /// The thread as this iPhone names it.
    var ref: ThreadRef { ThreadRef(hostID: hostId, threadID: threadId) }
}

extension WatcherPhoneState.RequestCard {
    /// A card's identity: its thread and its request.
    var key: String { target.ref.id + "/" + request.id }
}

extension WatcherPhoneState.ReceiptGroup {
    /// A group's identity: Watcher's request and the reply it belongs to, if any.
    var key: String { requestId + "/" + (replyMessageId ?? "unattached") }
}

extension WatcherPhoneState {
    /// Watcher's own thread, as this iPhone names it.
    var ownRef: ThreadRef? { current?.target.ref }
    /// Whether a card is Watcher's own request rather than a worker's.
    func isOwn(_ card: RequestCard) -> Bool { current?.target == card.target }
    /// The threads Watcher works with now.
    var watched: [WatchedThread] { watchedThreads.filter(\.watched) }
    func isWatched(_ ref: ThreadRef) -> Bool { watchedThreads.contains { $0.watched && $0.target.ref == ref } }
    /// The standing watch on this thread: Watcher keeps it going until the user stops it (ADR-0073, amended October 13,
    /// 2026). Nil from a computer that keeps none.
    func standingWatch(_ ref: ThreadRef) -> StandingWatch? { standingWatches?.first { $0.target.ref == ref } }
    /// The mark for a reply in which Watcher changed files itself, as its computer read it from the provider's own record
    /// of file changes in that turn.
    func ownChange(for replyID: String) -> OwnChange? { ownChanges?.first { $0.replyMessageId == replyID } }
    /// What Watcher may do without asking: the choice its computer keeps for Watcher, which a new Watcher starts on, or
    /// from a computer that keeps none, the current Watcher's own. The first Watcher ever asks first.
    var permission: String { runtimeMode ?? current?.runtimeMode ?? WatcherPermissions.first }
    /// The card, if it is still waiting.
    func card(_ ref: ThreadRef, requestID: String) -> RequestCard? {
        needsYou.first { $0.target.ref == ref && $0.request.id == requestID }
    }
    /// Where Watcher's computer says a draft this iPhone sent stands: `queued`, `submitting`, `accepted`, `uncertain` or
    /// `failed`, or nil when it says nothing of it.
    func delivery(of draftID: String) -> String? {
        draftDeliveries?.first { $0.draftId.lowercased() == draftID.lowercased() }?.status
    }
    /// The follow-up a draft this iPhone sent became, while it waits in Watcher's queue to go next (#1229).
    func followup(of draftID: String) -> Followup? {
        followups?.first { $0.draftId.lowercased() == draftID.lowercased() }
    }
    /// Whether Watcher's computer says it took this draft, or holds it in Watcher's queue to go next: either way it has
    /// the words.
    func holds(_ draftID: String) -> Bool { delivery(of: draftID) == "accepted" || followup(of: draftID) != nil }
    /// Older than `other`, by when the computer read it. A page read before another one already shown is left unshown.
    func isOlder(than other: WatcherPhoneState, otherDate: Date? = nil) -> Bool {
        if observedAt == other.observedAt { return false }
        guard let mine = Stamp.date(observedAt), let theirs = otherDate ?? Stamp.date(other.observedAt) else { return false }
        return mine < theirs
    }
}

// MARK: - Asking Watcher

/// A message on its way to Watcher: its words, its draft ID, and the messages Watcher's conversation held when it left.
/// A choice just made in Watcher's box, shown on its chip while Watcher's computer takes it.
struct WatcherSettingPick: Equatable, Sendable {
    let kind: ThreadSettingKind
    let value: String
}

struct WatcherSending: Equatable, Sendable {
    let text: String
    let draftID: String
    let before: Set<String>
    /// Whether this page shows the message itself: the computer holds its draft, or the user's own message with its words
    /// has joined the conversation since it left.
    func shown(in page: WatcherPage) -> Bool {
        let words = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return page.holds(draftID) || page.conversation.messages.contains {
            $0.role == "user" && !before.contains($0.id) && $0.text.trimmingCharacters(in: .whitespacesAndNewlines) == words
        }
    }
}

/// The draft IDs the Watcher box sent with that its computer may still deliver, each with its exact words. The same
/// words go with the same ID until a page asked for after their send ended says where that draft stands, even after
/// other words were sent in between: a message whose acknowledgement was lost keeps its ID through any edits, so sending
/// it again can't deliver it twice. Once such a page shows it is no longer on its way, the same words are a new message.
struct WatcherDrafts: Equatable, Sendable {
    struct Sent: Equatable, Sendable {
        let text: String
        /// The staged handles of the photos that went with the words, by ID, in order: the same words with other photos, or
        /// with the same photos staged again, are another message, as the host holds a draft ID to one packet.
        var photos: [String] = []
        let draftID: String
        /// Its send has ended, so a page asked for from now on says where it stands.
        var ended = false
        /// How many times these words have gone with this ID. A page asked for before the last of them can't speak for it.
        var sends = 1
    }
    /// The most kept for one computer. Past it the oldest is let go, after this many other messages went unconfirmed.
    static let limit = 32
    /// Oldest first.
    private(set) var unresolved: [Sent] = []
    init() {}
    /// The ID these exact words and photos go with: the one they last went with, or a new one.
    mutating func id(for text: String, photos: [String] = [], minting: () -> String = { UUID().uuidString.lowercased() }) -> String {
        if let index = unresolved.firstIndex(where: { $0.text == text && $0.photos == photos }) {
            unresolved[index].ended = false
            unresolved[index].sends += 1
            return unresolved[index].draftID
        }
        let draftID = minting()
        unresolved.append(Sent(text: text, photos: photos, draftID: draftID))
        if unresolved.count > Self.limit { unresolved.removeFirst(unresolved.count - Self.limit) }
        return draftID
    }
    /// Watcher took this draft. Its words get a new ID if they are sent again.
    mutating func resolve(_ draftID: String) {
        unresolved.removeAll { $0.draftID.lowercased() == draftID.lowercased() }
    }
    /// The drafts whose send has ended, by lowercased ID, with how many times each has gone: a page asked for from now on
    /// says where they stand, until one of them is sent again.
    var endedSends: [String: Int] {
        Dictionary(unresolved.filter(\.ended).map { ($0.draftID.lowercased(), $0.sends) }, uniquingKeysWith: { first, _ in first })
    }
    /// This draft's send ended: a page asked for from now on says where it stands.
    mutating func end(_ draftID: String) {
        for index in unresolved.indices where unresolved[index].draftID.lowercased() == draftID.lowercased() {
            unresolved[index].ended = true
        }
    }
    /// Lets go of the drafts a page says Watcher took, or that wait in its queue to go next, and returns them, oldest
    /// first. With `proof`, the drafts whose send
    /// had ended when the page was asked for (`endedSends`), it also lets go of those it no longer shows on their way,
    /// unless they have been sent again since. Watcher's computer lists
    /// a draft from the moment it reads its send until Watcher took it or it failed, and won't take again one whose result
    /// it doesn't know, so a draft such a page shows neither queued, submitting nor uncertain was taken, failed or never
    /// reached it: the same words sent again can't arrive twice. A page pushed with a shell is no proof, since the computer
    /// may have made it before it read the send, and a page that says nothing of drafts is no proof either.
    mutating func retire(after page: WatcherPage, proof: [String: Int]) -> [Sent] {
        guard page.draftDeliveries != nil else { return [] }
        let taken = unresolved.filter { page.delivery(of: $0.draftID) == "accepted" || page.followup(of: $0.draftID) != nil }
        let gone = unresolved.filter { sent in
            guard sent.ended, proof[sent.draftID.lowercased()] == sent.sends else { return false }
            switch page.delivery(of: sent.draftID) {
            case "queued", "submitting", "uncertain": return false
            default: return true
            }
        }
        let leaving = Set((taken + gone).map(\.draftID))
        unresolved.removeAll { leaving.contains($0.draftID) }
        return taken
    }
}

/// Words that didn't reach Watcher, or that it didn't confirm, kept while newer words are in its box (CONTEXT.md, Sent
/// message: a refused one is offered back when something newer is written there).
struct WatcherSetAside: Equatable, Sendable {
    let text: String
    /// The computer didn't say: Watcher may have taken them.
    let unconfirmed: Bool
}

// MARK: - The tab

/// What the rest of the app reads of Watcher's page: whether Watcher works, the threads with a card waiting on the user,
/// and the threads Watcher works with, by `ThreadRef.id`. It changes far less often than the page, whose conversation
/// grows with every shell while Watcher answers, so the model publishes it only when it changes (ADR-0051).
struct WatcherSummary: Equatable, Sendable {
    let working: Bool
    let waiting: [ThreadRef]
    let watched: Set<String>
    /// Watched threads where the user's own turn runs, which Watcher can only steer until it ends.
    let paused: Set<String>
    /// Watched threads under a standing watch, which lasts until the user stops it. The rest are watched for a Watcher
    /// request, which the user's own send there takes over.
    let standing: Set<String>
    init(_ page: WatcherPage) {
        working = page.working
        waiting = page.needsYou.map(\.target.ref)
        let standingRefs = Set((page.standingWatches ?? []).map(\.target.ref))
        var watchedIDs: Set<String> = []
        var pausedIDs: Set<String> = []
        var standingIDs: Set<String> = []
        watchedIDs.reserveCapacity(page.watchedThreads.count)
        for thread in page.watchedThreads where thread.watched {
            let ref = thread.target.ref
            let id = ref.id
            watchedIDs.insert(id)
            if thread.paused == true { pausedIDs.insert(id) }
            if standingRefs.contains(ref) { standingIDs.insert(id) }
        }
        watched = watchedIDs
        paused = pausedIDs
        standing = standingIDs
    }
}

/// What the last Watch or Stop watching press did, said for a few seconds with Undo (watch B). Nothing was asked first.
struct WatchNotice: Equatable, Sendable {
    let id: UUID
    /// The computer whose Watcher took the press.
    let hostID: String
    let target: ThreadRef
    let title: String
    /// What the press asked for: watched, or no longer.
    let watched: Bool
    var words: String { WatcherWords.watching(title, watched) }
    /// What Undo does, for VoiceOver.
    var undo: String {
        watched ? String(localized: "Undo: stop watching \(title)", comment: "%@ is a thread's title")
            : String(localized: "Undo: watch \(title) again", comment: "%@ is a thread's title")
    }
}

/// What the Watcher tab says on its icon: a dot while Watcher works, and a count of what needs the user that only
/// Watcher's page shows: Watcher's own requests, and workers on computers this iPhone doesn't list. A worker's request
/// that Threads already shows is counted there, not twice.
struct WatcherTabState: Equatable {
    let working: Bool
    let needs: Int
    init(working: Bool, needs: Int) { self.working = working; self.needs = needs }
    init(summary: WatcherSummary?, listed: (ThreadRef) -> Bool) {
        working = summary?.working ?? false
        needs = summary?.waiting.filter { !listed($0) }.count ?? 0
    }
    /// What VoiceOver says after the tab's name, for the dot and the badge.
    var spoken: String {
        var parts: [String] = []
        if working { parts.append(String(localized: "Working", comment: "Watcher's state: it is taking a turn")) }
        if needs > 0 {
            parts.append(needs == 1 ? String(localized: "1 needs you", comment: "How many requests wait on the user, on the Watcher tab")
                : String(localized: "\(needs) need you", comment: "How many requests wait on the user, on the Watcher tab"))
        }
        return parts.joined(separator: ", ")
    }
}

// MARK: - The conversation

/// A message in Watcher's conversation, what Watcher did for one of its replies, or the line saying it changed files
/// itself in one.
enum WatcherItem: Identifiable, Equatable {
    case message(Message)
    case receipts(WatcherPage.ReceiptGroup, attached: Bool)
    case ownChange(WatcherPage.OwnChange)
    var id: String {
        switch self {
        case .message(let message): return "message/" + message.id
        case .receipts(let group, _): return "receipts/" + group.key
        case .ownChange(let change): return "own/" + change.replyMessageId
        }
    }
}

/// Pre-resolved values for one row of `ReceiptCard`, so `ReceiptCard` is `Equatable` and never observes `AppModel`.
struct WatcherReceiptRowModel: Identifiable, Equatable {
    let row: WatcherPage.Receipt
    /// Where the thread runs: provider · project · computer.
    let place: String
    /// Whether this iPhone lists the thread, so the row opens it.
    let opens: Bool
    /// The thread's live state, when this iPhone lists it.
    let threadState: ThreadState?
    let watched: Bool
    var id: String { row.id }
}

/// Pre-resolved values for `ReceiptCard`, built per visible card from O(1) lookups and cached timestamps.
struct WatcherReceiptCardModel: Equatable {
    let rows: [WatcherReceiptRowModel]
    let time: String?
}

enum WatcherConversation {
    /// Messages in order, each reply followed by what Watcher did for it (2B), then by the line saying it changed files
    /// itself, when it did (mark B). A group whose reply isn't in the conversation is never attached to another reply: it
    /// stands alone, placed by when it happened. A mark whose reply isn't there is left out: it says nothing on its own.
    static func items(_ page: WatcherPage, date: (String) -> Date? = Stamp.date) -> [WatcherItem] {
        let messages = page.conversation.messages
        let ids = Set(messages.map(\.id))
        var attached: [String: [WatcherPage.ReceiptGroup]] = [:]
        var loose: [WatcherPage.ReceiptGroup] = []
        for group in page.receiptGroups where !group.rows.isEmpty {
            if let reply = group.replyMessageId, ids.contains(reply) { attached[reply, default: []].append(group) }
            else { loose.append(group) }
        }
        var ownByReply: [String: WatcherPage.OwnChange] = [:]
        if let changes = page.ownChanges, !changes.isEmpty {
            ownByReply = Dictionary(changes.map { ($0.replyMessageId, $0) }, uniquingKeysWith: { first, _ in first })
        }
        // Each loose group goes after the last message written before it; with no times to go by, at the end.
        // Skip parsing message timestamps altogether when every receipt group attaches directly to a reply.
        var after: [Int: [WatcherPage.ReceiptGroup]] = [:]
        var leading: [WatcherPage.ReceiptGroup] = []
        var trailing: [WatcherPage.ReceiptGroup] = []
        if !loose.isEmpty {
            let dated: [(index: Int, date: Date)] = messages.enumerated().compactMap { index, message in
                guard let stamp = message.createdAt, let parsed = date(stamp) else { return nil }
                return (index, parsed)
            }
            for group in loose {
                guard !dated.isEmpty, let when = group.rows.compactMap({ date($0.createdAt) }).min() else {
                    trailing.append(group)
                    continue
                }
                if let index = dated.last(where: { $0.date <= when })?.index { after[index, default: []].append(group) }
                else { leading.append(group) }
            }
        }
        var items: [WatcherItem] = []
        items.reserveCapacity(leading.count + messages.count + page.receiptGroups.count + ownByReply.count + trailing.count)
        for group in leading { items.append(.receipts(group, attached: false)) }
        for (index, message) in messages.enumerated() {
            items.append(.message(message))
            if let groups = attached[message.id] {
                for group in groups { items.append(.receipts(group, attached: true)) }
            }
            if message.role == "assistant", let change = ownByReply[message.id], max(change.fileCount, change.files.count) > 0 {
                items.append(.ownChange(change))
            }
            if let groups = after[index] {
                for group in groups { items.append(.receipts(group, attached: false)) }
            }
        }
        for group in trailing { items.append(.receipts(group, attached: false)) }
        return items
    }

    /// Where the latest `turns` turns begin: the index of the `turns`-th user message, counted from the end.
    /// Zero when the conversation holds no more turns than that.
    static func latestTurnsStart(_ items: [WatcherItem], turns: Int = ThreadTimeline.openingTurns) -> Int {
        guard turns > 0 else { return items.count }
        var seen = 0
        for index in items.indices.reversed() {
            guard case .message(let message) = items[index], message.role == "user" else { continue }
            seen += 1
            if seen == turns { return index }
        }
        return 0
    }
}

/// Memoizes Watcher's conversation items and parsed timestamps across body evaluations so redraws from composer typing,
/// scroll-anchor updates, or unrelated model publishes do not rebuild the item list or re-parse ISO dates.
final class WatcherConversationCache {
    struct Key: Equatable {
        let hostID: String
        let threadID: String?
        let revision: Int
        let messageCount: Int
        let firstMessageID: String?
        let lastMessageID: String?
        let lastMessageText: String?
        let receiptGroups: [WatcherPage.ReceiptGroup]
        let ownChanges: [WatcherPage.OwnChange]?
    }
    /// Cap on items kept eager at the bottom so jumping to the end lands on materialized rows even when a long
    /// conversation has few user messages or many unattached receipts.
    static let maxTailItems = 24
    private var key: Key?
    private var cached: [WatcherItem] = []
    /// Index of the first item laid out eagerly at the bottom; items before it live in a lazy stack.
    private(set) var latestTurnsStart = 0
    /// That item's identity, so a split held while words are selected can be found again in the next revision.
    private var latestTurnsStartID: String?
    /// Number of times `WatcherConversation.items` was recomputed (for tests).
    private(set) var builds = 0
    /// Number of ISO date strings parsed on cache misses (for tests).
    private(set) var dateParses = 0
    private var dates: [String: Date] = [:]

    func items(for page: WatcherPage?, hostID: String, holdSplit: Bool = false) -> [WatcherItem] {
        guard let page else {
            key = nil
            cached = []
            latestTurnsStart = 0
            latestTurnsStartID = nil
            return []
        }
        let messages = page.conversation.messages
        let next = Key(hostID: hostID, threadID: page.current?.target.threadId, revision: page.conversation.revision,
                       messageCount: messages.count, firstMessageID: messages.first?.id,
                       lastMessageID: messages.last?.id, lastMessageText: messages.last?.text,
                       receiptGroups: page.receiptGroups, ownChanges: page.ownChanges)
        if next == key { return cached }
        key = next
        if dates.count > 10_000 { dates.removeAll(keepingCapacity: true) }
        builds += 1
        let built = WatcherConversation.items(page, date: { self.date($0) })
        let byTurns = WatcherConversation.latestTurnsStart(built)
        let byCap = max(0, built.count - Self.maxTailItems)
        var start = max(byTurns, byCap)
        if holdSplit, let held = latestTurnsStartID, let index = built.firstIndex(where: { $0.id == held }), index < start {
            start = index
        }
        latestTurnsStart = start
        latestTurnsStartID = start < built.count ? built[start].id : nil
        cached = built
        return built
    }

    func date(_ stamp: String) -> Date? {
        if let known = dates[stamp] { return known }
        dateParses += 1
        guard let parsed = Stamp.date(stamp) else { return nil }
        dates[stamp] = parsed
        return parsed
    }

    /// Short time string for a receipt group's latest row timestamp, reusing cached parsed dates.
    func receiptTime(for group: WatcherPage.ReceiptGroup) -> String? {
        group.rows.compactMap { date($0.createdAt) }.max()?.formatted(date: .omitted, time: .shortened)
    }
}

/// Where the reader of Watcher's conversation stands, worked out from frames in one coordinate space where they let go of
/// the page or the box moves. Cards waiting on the user sit after the conversation, so following Watcher's new words
/// would push a card under the box; a reader on a card is held on it instead, and nothing but the reader moves it away
/// (#1277).
struct WatcherReaderPlace: Equatable {
    /// How near the box, or the page's top, the newest words or the page's end must be to count as in view, and how much of
    /// a card must show above the box for the reader to be on it.
    static let slack: CGFloat = 56
    /// The key of the card the reader is on: the lowest one they see whole, or with none whole, the one they see most of,
    /// as long as they see enough of it to read. A whole card wins over a lower one cut off by the box: keeping the
    /// cut-off one whole above the box would push the whole one under the page's top. Keeping the lowest whole one where it
    /// is keeps any above it where they are too.
    let heldCard: String?
    /// The reader sees the newest words, or the page's end, and is on no card, so the page follows Watcher's new words.
    let following: Bool

    /// - Parameters:
    ///   - newest: the bottom of the newest words; `end`, the bottom of the page.
    ///   - top: the top of what the page shows, under the status bar; `dockTop`, the top of the box.
    ///   - cards: each waiting card's frame, by its key.
    init(newest: CGFloat, end: CGFloat, top: CGFloat, dockTop: CGFloat, cards: [String: CGRect]) {
        let slack = Self.slack
        let seen = cards.filter { $0.value.minY < dockTop - slack && $0.value.maxY > top }
        let whole = seen.filter { $0.value.minY >= top - 1 && $0.value.maxY <= dockTop + 1 }
        func shown(_ card: CGRect) -> CGFloat { min(card.maxY, dockTop) - max(card.minY, top) }
        if whole.isEmpty {
            heldCard = seen.max(by: { shown($0.value) < shown($1.value) })?.key
        } else {
            heldCard = whole.max(by: { $0.value.minY < $1.value.minY })?.key
        }
        let seesNewest = newest >= top - slack && newest <= dockTop + slack
        following = heldCard == nil && (seesNewest || end <= dockTop + slack)
    }

    /// Where the card the reader is on goes when the page changes around it: `offset` below the page's top, where the reader
    /// left it, but no lower than keeps it whole above the box and never under the page's top. A card taller than the room
    /// between them stays where the reader left it as long as it fills that room. Cards removed or added below it, the
    /// user's follow-ups coming and going and Watcher's words growing all move the page's end, and the page keeps its end
    /// where it was, which would carry the card off with it (#1277).
    ///
    /// Returns the point, as a fraction of the card's height and of the visible page's, that `ScrollViewProxy.scrollTo`
    /// lines up to put the card's top there, or nil when it is already within a point of there.
    /// - Parameters:
    ///   - card: the card's frame now; `offset`, its top's distance below the page's top where the reader left it.
    ///   - top: the top of what the page shows, under the status bar; `dockTop`, the top of the box.
    static func anchor(card: CGRect, offset: CGFloat, top: CGFloat, dockTop: CGFloat) -> CGFloat? {
        let spare = dockTop - top - card.height
        let wanted = min(max(top + offset, min(top, top + spare)), max(top, top + spare))
        guard abs(card.minY - wanted) > 1 else { return nil }
        // A card as tall as the room between the page's top and the box has its top at the page's top.
        guard abs(spare) > 1 else { return 0 }
        return min(max((wanted - top) / spare, 0), 1)
    }

    /// How far above the box following leaves the newest words, so they end clear of it rather than against the top of
    /// its frame, which sits only the box's padding above its glass.
    static let newestGap: CGFloat = 12
    /// Where following puts the newest words: `newestGap` above the box. Returns the point, as a fraction of the visible
    /// page's height, that `ScrollViewProxy.scrollTo` lines a zero-height mark under the newest words up with, or nil
    /// before the box has been measured or while the room between the page's top and the box is no taller than the gap.
    /// `.bottom` would line the mark up with the top of the box's frame. A gap-tall mark inside a zero-height frame
    /// doesn't help: on CI's phones `scrollTo` lined up the frame, and the newest words still ended against the box.
    /// - Parameters:
    ///   - top: the top of what the page shows, under the status bar; `dockTop`, the top of the box.
    static func newestAnchor(top: CGFloat, dockTop: CGFloat) -> CGFloat? {
        let room = dockTop - top
        guard dockTop < .greatestFiniteMagnitude / 2, room > newestGap else { return nil }
        return (room - newestGap) / room
    }

    /// How far above the box following leaves the page's end, as far as other content stands from the box. The page
    /// keeps this much room under its last line, so a page that opens or rests at its end shows it the same way.
    static let endGap: CGFloat = 16
    /// What following scrolls to: the page's end, or the newest words.
    struct FollowAim: Equatable {
        enum Mark: Equatable { case end, newest }
        let mark: Mark
        /// The point, as a fraction of the visible page's height, that `ScrollViewProxy.scrollTo` lines the mark's
        /// zero-height place up with.
        let y: CGFloat
    }
    /// Where following puts the page. Watcher's working line, and the user's follow-ups after it, sit under the newest words
    /// at the page's end, so following puts the page's end `endGap` above the box, and they show whole above it rather
    /// than under the box. Cards waiting on the user sit between the newest words and the end too: while what sits there
    /// is too tall to show with at least `slack` of the newest words above it, following puts the newest words
    /// `newestGap` above the box instead (`newestAnchor`), as it always did. What Watcher did for a reply doesn't count as
    /// its words: it can fill the screen with the reply gone above it. Nil before the box has been measured or while the
    /// room between the page's top and the box is no taller than the gap.
    /// - Parameters:
    ///   - newest: the bottom of the last message or the words on their way, or nil while the page has none; `end`, the
    ///     bottom of the page.
    ///   - top: the top of what the page shows, under the status bar; `dockTop`, the top of the box.
    ///   - wordsShown: how much of the newest words must show above what sits under them for the end to win, `slack`
    ///     unless the caller says otherwise. The Duo folded passes 0: its page is so short with the keyboard up that
    ///     keeping `slack` of the words put the card waiting on the user under the box, where a thread's last item and
    ///     Watcher's held sideways end above it (the Duo design climb's round 8).
    static func followAim(newest: CGFloat?, end: CGFloat, top: CGFloat, dockTop: CGFloat, wordsShown: CGFloat = slack) -> FollowAim? {
        let room = dockTop - top
        guard dockTop < .greatestFiniteMagnitude / 2, room > endGap else { return nil }
        if let newest, end - newest > room - endGap - wordsShown, let y = newestAnchor(top: top, dockTop: dockTop) {
            return FollowAim(mark: .newest, y: y)
        }
        return FollowAim(mark: .end, y: (room - endGap) / room)
    }
}

// MARK: - Words

enum WatcherWords {
    /// What Watcher did, in a word or two.
    static func action(_ action: String) -> String {
        switch action {
        case "start": return String(localized: "Started", comment: "What Watcher did: it started a thread")
        case "send": return String(localized: "Sent a message", comment: "What Watcher did: it sent a message to a thread")
        case "stop": return String(localized: "Stopped", comment: "What Watcher did: it stopped a thread")
        case "settle": return String(localized: "Settled", comment: "What Watcher did: it settled a thread")
        default: return String(localized: "Changed", comment: "What Watcher did: it changed a thread")
        }
    }
    /// Where Watcher's action stands, when the thread hasn't simply taken it.
    static func delivery(_ receipt: WatcherPage.Receipt) -> String? {
        switch receipt.deliveryState {
        case "queued": return String(localized: "Waiting to go", comment: "Where Watcher's action stands: queued")
        case "dispatching": return String(localized: "watcher-action.sending", defaultValue: "Sending", comment: "Where Watcher's action stands: on its way")
        case "failed": return String(localized: "Didn’t reach it", comment: "Where Watcher's action stands: it didn't reach the thread")
        case "uncertain": return String(localized: "Not confirmed", comment: "Where Watcher's action stands: the computer didn't confirm it")
        default: return nil
        }
    }
    /// The question Stop Watcher’s threads asks first.
    static func stopQuestion(_ count: Int) -> String {
        count == 1 ? String(localized: "Stop the thread Watcher started?") : String(localized: "Stop the \(count) threads Watcher started?")
    }
    static func stopButton(_ count: Int) -> String {
        count == 1 ? String(localized: "Stop 1 thread") : String(localized: "Stop \(count) threads")
    }
    /// What stopping Watcher's threads did, thread by thread when not everything stopped. `titles` are by `ThreadRef.id`.
    static func stopped(_ results: [WatcherStopResult.StoppedTarget], titles: [String: String]) -> String {
        if results.isEmpty { return String(localized: "Watcher had no threads to stop. Nothing was stopped.") }
        let done = results.filter { $0.status == "stopped" || $0.status == "requested" }
        if done.count == results.count {
            return done.count == 1 ? String(localized: "Stopped 1 thread Watcher started.")
                : String(localized: "Stopped \(done.count) threads Watcher started.")
        }
        let rest = results.filter { $0.status != "stopped" && $0.status != "requested" }.map { outcome in
            let title = titles[outcome.target.ref.id] ?? String(localized: "A thread", comment: "Stands in for a thread whose title isn't known")
            return outcome.status == "uncertain" ? String(localized: "\(title) isn’t confirmed.", comment: "%@ is a thread's title")
                : String(localized: "\(title): \(outcome.message)", comment: "The first %@ is a thread's title; the second is what its computer said about stopping it")
        }
        return String(localized: "Stopped \(done.count) of \(results.count).", comment: "The first number is how many threads stopped; the second is how many Stop all tried")
            + " " + rest.joined(separator: " ")
    }

    // Watching (watch B, Zach's pick on October 13, 2026): a thread stays watched until the user stops it, with no limit.

    /// What a Watch or Stop watching press did.
    static func watching(_ title: String, _ watched: Bool) -> String {
        watched ? String(localized: "Watcher is watching \(title).", comment: "%@ is a thread's title")
            : String(localized: "Watcher stopped watching \(title).", comment: "%@ is a thread's title")
    }
    static func watchUnconfirmed(_ title: String, watched: Bool, computer: String) -> String {
        (watched ? String(localized: "\(computer) didn’t confirm that Watcher is watching \(title).", comment: "The first %@ is the computer's name; the second is a thread's title")
            : String(localized: "\(computer) didn’t confirm that Watcher stopped watching \(title).", comment: "The first %@ is the computer's name; the second is a thread's title"))
            + " " + String(localized: "Check the thread’s Watch before you try again.")
    }
    /// Why New Watcher can't start one now, in the desktop's words (`WatcherNew.tsx`).
    static let newWatcherBusy = String(localized: "Watcher is working. Stop its turn to start a new one.")
    static let newWatcherEmpty = String(localized: "This Watcher is new, so there is nothing to hand over yet.")
    /// A change from Watcher's box whose answer was lost on the way.
    static func changeUnconfirmed(_ computer: String) -> String {
        String(localized: "\(computer) didn’t confirm the change to Watcher. Check Watcher’s page before you change it again.", comment: "%@ is the computer's name")
    }
    static func permissionUnconfirmed(_ computer: String) -> String {
        String(localized: "\(computer) didn’t confirm the change to Watcher’s permissions. Check what they say before you change them again.", comment: "%@ is the computer's name")
    }

    // Steering Watcher while it works (#1229, Zach's pick B): Send steers into Watcher's turn, or the words go next.

    /// A computer on an older Sotto refuses a message while Watcher works. The words stay in the box.
    static func updateToSteer(_ computer: String) -> String {
        String(localized: "Update Sotto on \(computer) to send to Watcher while it works. Your message is still here.", comment: "%@ is the computer's name")
    }
    static func removeUnconfirmed(_ computer: String) -> String {
        String(localized: "\(computer) didn’t confirm that your message was removed. Check Watcher’s conversation before you send it again.", comment: "%@ is the computer's name")
    }
    /// What a follow-up waiting for Watcher says over its words.
    static func followup(_ status: String) -> String {
        switch status {
        case "dispatching": return String(localized: "Going to Watcher now")
        case "uncertain": return String(localized: "Watcher didn’t confirm this message")
        case "failed": return String(localized: "Didn’t reach Watcher")
        case "paused": return String(localized: "Held after a stop", comment: "A follow-up message held in Watcher's queue after the user stopped Watcher")
        default: return String(localized: "Goes next, after this turn")
        }
    }
    /// The line under its words, when there's more to say: why it didn't steer, or what to do next.
    static func followupNote(_ status: String, page: WatcherPage, computer: String) -> String? {
        switch status {
        case "queued":
            if page.needsYou.contains(where: { page.isOwn($0) }) { return nil }
            guard let current = page.current, current.steers == false else { return nil }
            return String(localized: "\(AgentNames.name(current.provider)) can’t take a steer.", comment: "%@ is the provider's name, such as Claude Code")
        case "uncertain": return String(localized: "Check the conversation before you send it again.")
        case "failed": return String(localized: "Remove it, then send it again.")
        case "paused": return String(localized: "Resume Watcher’s queue in Sotto on \(computer), or remove it.", comment: "%@ is the computer's name")
        default: return nil
        }
    }

    // Watcher's own changes (mark B): Sotto's count of what the provider changed, and Watcher's reason in its own words.

    static func files(_ count: Int) -> String { count == 1 ? String(localized: "1 file") : String(localized: "\(count) files") }
    static func ownChangeHeadline(_ count: Int) -> String {
        count == 1 ? String(localized: "Watcher changed 1 file itself.") : String(localized: "Watcher changed \(count) files itself.")
    }
    /// The press that shows the file names, and folds them again.
    static func ownChangeToggle(_ count: Int, open: Bool) -> String {
        if open { return count == 1 ? String(localized: "Hide the file") : String(localized: "Hide the \(count) files") }
        return count == 1 ? String(localized: "Show the file") : String(localized: "Show the \(count) files")
    }
}

/// What Watcher may do without asking (control A, Zach's pick on October 13, 2026): the four modes a thread has, with the
/// names this iPhone's new-thread sheet gives them and a line for each. The computer that runs Watcher keeps the choice,
/// and a new Watcher starts on it. Lasting grants stay refused in every mode.
enum WatcherPermissions {
    /// What the first Watcher ever starts on.
    static let first = "approval-required"
    static let modes = ["approval-required", "auto-accept-edits", "auto", "full-access"]
    static let title = String(localized: "What Watcher may do without asking")
    /// What stays true in every mode, under the list.
    static let foot = String(localized: "When Watcher asks, you can allow it once, not for good. Its instructions still tell it to hand changes to a thread.")
    static func name(_ mode: String) -> String {
        switch mode {
        case "approval-required": return String(localized: "Ask before actions", comment: "A permission mode's name")
        case "auto-accept-edits": return String(localized: "Allow edits", comment: "A permission mode's name")
        case "auto": return String(localized: "Allow actions", comment: "A permission mode's name")
        case "full-access": return String(localized: "Full access", comment: "A permission mode's name")
        default: return mode
        }
    }
    /// What Watcher does under a mode, in one line. Under Allow actions the provider decides, so the line names it. A
    /// Codex Watcher takes a Codex thread's lines (#2161): the general ones misstate Allow edits and Allow actions there.
    static func line(_ mode: String, provider: String, providerID: String? = nil, computer: String) -> String {
        if providerID == "codex", let codex = ThreadSettingWords.codexPermissionLine(mode, computer: computer) { return codex }
        switch mode {
        case "auto-accept-edits": return String(localized: "Edits files without asking. Asks before a command that changes something.")
        case "auto": return String(localized: "\(provider) decides what to ask you about.", comment: "%@ is the provider's name, such as Claude Code, or “The provider”")
        case "full-access": return String(localized: "Edits files and runs any command without asking, anywhere on \(computer).", comment: "%@ is the computer's name")
        default: return String(localized: "Asks you before it edits a file or runs a command that changes something.")
        }
    }
    /// Whether a mode lets Watcher act without asking, which only an iPhone that may answer there can choose.
    static func grants(_ mode: String) -> Bool { mode != first }
    /// The modes Watcher's model offers, in Sotto's order; a model that names none, or no model yet, offers all four.
    static func offered(_ model: ThreadModel?) -> [String] {
        let listed = (model?.runtimeModes ?? []).filter { modes.contains($0) }
        return listed.isEmpty ? modes : modes.filter { listed.contains($0) }
    }
    /// When the chip can be pressed again, as its hint while Watcher works, as on the desktop.
    static let fixedHint = String(localized: "It can change once Watcher finishes and nothing waits on you.")
    /// What stays in force while Watcher's provider hasn't confirmed the mode just chosen.
    static func inForce(_ mode: String, provider: String) -> String {
        String(localized: "\(provider) stays on \(name(mode)) until it confirms.",
               comment: "The first %@ is the provider's name, such as Claude Code; the second is a permission mode's name, such as Allow edits")
    }
    /// Why the wider modes can't be chosen from this iPhone.
    static func asksOnly(_ computer: String) -> String {
        String(localized: "This iPhone can’t answer on \(computer), so it can only keep Watcher asking first.", comment: "%@ is the computer's name")
    }
}

// MARK: - Alerts

/// Alerts for Watcher's own requests and errors, under the alert switches every thread uses (5A). Never for Watcher's
/// own finished turns: they end after every batch of news. Workers alert from their own computer's thread list. The
/// first page after connecting is not news, and a request alerts once.
struct WatcherWatch: Sendable {
    /// An alert whose ID starts with this is Watcher's, and opens the Watcher tab when tapped.
    static let alertPrefix = "watcher/"
    private var seen: Set<String>?
    private var failed = false
    init() {}
    mutating func observe(_ page: WatcherPage, hostID: String, computer: String, onScreen: Bool, switches: AlertSwitches) -> [ThreadAlert] {
        let first = seen == nil
        var known = seen ?? []
        var alerts: [ThreadAlert] = []
        let own = page.needsYou.filter { page.isOwn($0) }
        let nowFailed = page.current?.status == "error"
        defer { seen = known; failed = nowFailed }
        guard let current = page.current else { return [] }
        let ref = current.target.ref
        for card in own {
            guard known.insert(card.request.id).inserted, !first, !onScreen, switches.needsYou else { continue }
            let permission = card.request.kind == "permission"
            alerts.append(ThreadAlert(ref: ref, kind: permission ? .permission : .question, title: "Watcher",
                                      body: permission ? String(localized: "Watcher is asking for permission on \(computer).", comment: "%@ is the computer's name")
                                          : String(localized: "Watcher is asking a question on \(computer).", comment: "%@ is the computer's name"),
                                      id: Self.alertPrefix + ref.id + "/request/" + card.request.id))
        }
        if nowFailed && !failed && !first && !onScreen && switches.failed {
            alerts.append(ThreadAlert(ref: ref, kind: .failed, title: "Watcher", body: String(localized: "Watcher stopped with an error on \(computer).", comment: "%@ is the computer's name"),
                                      id: Self.alertPrefix + ref.id + "/failed/" + UUID().uuidString))
        }
        if known.count > 500 { known = known.intersection(own.map(\.request.id)) }
        return alerts
    }
}

/// The words a watched thread carries, shared by its rows, cards and its Watch.
enum WatchedWords {
    static let label = String(localized: "Watched by Watcher")
    /// What Watch's hint says first where watching is not the standing kind the lit owl already shows (ADR-0073, October
    /// 31 amendment): on a computer whose watching a send takes over, one that keeps no standing watches, or for a
    /// thread watched only for a Watcher request; and while the user's own turn runs under a standing watch.
    static let takeover = String(localized: "Watched by Watcher. If you send here, Watcher stops sending to it.")
    static let paused = String(localized: "Watched by Watcher. While your own turn here runs, it can only steer that turn.")
    /// The words a row or card adds for VoiceOver after where the thread runs.
    static func spoken(_ watched: Bool) -> String {
        watched ? ", " + String(localized: "thread-label.watched-by-watcher", defaultValue: "watched by Watcher", comment: "Added for VoiceOver after a thread's title and where it runs") : ""
    }
}
