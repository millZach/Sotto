import SwiftUI
import SottoCore

// The Agents view (ADR-0103, an Owl feature; variant A of docs/prototypes/iphone-agents-view-prototype.html): Agents in a
// thread's top bar, with a count, opens a sheet of the thread's delegated threads and its provider's own sub-agents,
// newest start first, as the desktop's Tools › Agents lists them. A delegated thread's row opens that thread, and Back
// comes back to the sheet; a sub-agent's row opens in place to its task and result. Nothing here answers anything: a
// thread that waits on the user opens to be answered there.

/// One agent, as the desktop draws it: Lucide's Bot (ISC), in the asset catalog as a template, in the colour of what holds
/// it. It marks the Agents button, a sub-agent's row in the sheet and a sub-agent's step in a thread, and grows with the
/// text beside it. Decorative: the words beside it name it.
struct AgentMark: View {
    @ScaledMetric private var size: CGFloat
    init(size: CGFloat, relativeTo style: Font.TextStyle) { _size = ScaledMetric(wrappedValue: size, relativeTo: style) }
    var body: some View {
        Image("AgentBot")
            .renderingMode(.template)
            .resizable()
            .scaledToFit()
            .frame(width: size, height: size)
            .accessibilityHidden(true)
    }
}

/// Agents beside the thread's state: the count of its delegated threads and agents, with the Needs you light while a
/// delegated thread waits on the user. At compact width, where the bar's room goes to the thread's title, and at the
/// largest text sizes it is the mark and the count alone. On the Duo's rail it is a tile: the mark with its count as a
/// badge, as a tab carries one, in the warning colour only while a delegated thread waits on the user.
struct AgentsButton: View, Equatable {
    let count: AgentsCount
    var tile = false
    let action: () -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.horizontalSizeClass) private var sizeClass
    static func == (a: Self, b: Self) -> Bool { a.count == b.count && a.tile == b.tile }
    var body: some View {
        let needs = count.needs > 0
        let compact = typeSize.isAccessibilitySize || sizeClass != .regular
        Button(action: action) {
            if tile {
                // The badge counts only the delegated threads that wait on the user, in amber, so amber still means
                // Needs you; the sheet counts the rest (Zach's pick B, November 9, 2026, round 4).
                AgentMark(size: 24, relativeTo: .footnote)
                    .frame(width: DuoRailMetrics.icon, height: DuoRailMetrics.icon)
                    .overlay(alignment: .topTrailing) { if needs { DuoRailBadge(count: count.needs, warning: true) } }
                    .foregroundStyle(Palette.muted)
                    .frame(width: DuoRailMetrics.tile, height: DuoRailMetrics.tile)
                    .contentShape(Circle())
            } else {
                HStack(spacing: 6) {
                    AgentMark(size: 16, relativeTo: .footnote)
                    if !compact { Text("Agents").lineLimit(1) }
                    if needs { Light(tone: .warning, size: 7) }
                    Text("\(count.total)")
                        .monospacedDigit()
                        .foregroundStyle(needs ? Palette.warningText : Palette.muted)
                }
                .font(.sotto(.small, .semibold))
                .foregroundStyle(Palette.ink)
                .padding(.horizontal, Space.s3)
                .frame(minHeight: 32)
                .background(needs ? Palette.warning.opacity(Tint.needsYou) : Palette.fillSoft, in: Capsule())
                .overlay(Capsule().strokeBorder(needs ? Palette.warning.opacity(0.55) : Palette.hairline, lineWidth: 1))
                .frame(minHeight: 44)
                .contentShape(Rectangle())
            }
        }
        .buttonStyle(PressStyle())
        .accessibilityLabel("Agents")
        .accessibilityValue(spokenCount)
        .accessibilityHint("Opens this thread’s delegated threads and agents")
        .accessibilityIdentifier("thread-agents")
    }
    /// The count as VoiceOver reads it: how many agents, and how many of them need the user.
    private var spokenCount: String {
        let agents = count.total == 1 ? String(localized: "1 agent") : String(localized: "\(count.total) agents")
        guard count.needs > 0 else { return agents }
        let waiting = count.needs == 1 ? String(localized: "1 needs you") : String(localized: "\(count.needs) need you")
        return String(localized: "\(agents), \(waiting)", comment: "First %@ is how many agents the thread has, such as 3 agents; second is how many need the user, such as 1 needs you.")
    }
}

extension View {
    /// The Agents sheet on a thread's page, and the delegated thread a row of it opens. Back from that thread opens the
    /// sheet again.
    /// `covered` is true while a delegated thread opened from it is on top; `closed` runs when the sheet goes with nothing
    /// to open, so the page can offer a request that came while it was up.
    func agentsSheet(ref: ThreadRef, open: Binding<Bool>, covered: Binding<Bool>, closed: @escaping () -> Void) -> some View {
        modifier(AgentsPresenter(ref: ref, open: open, covered: covered, closed: closed))
    }
}

private struct AgentsPresenter: ViewModifier {
    let ref: ThreadRef
    @Binding var open: Bool
    @Binding var covered: Bool
    let closed: () -> Void
    /// The delegated thread a row asked for, opened once the sheet has gone.
    @State private var pending: ThreadRef?
    @State private var pushed: ThreadRef?
    /// Opened from the sheet, so coming back opens the sheet again.
    @State private var reopen = false
    func body(content: Content) -> some View {
        content
            .duoSheet(isPresented: $open, toFoot: true, onDismiss: {
                guard let next = pending else { closed(); return }
                pending = nil
                reopen = true
                pushed = next
            }) {
                AgentsSheet(ref: ref) { target in
                    pending = target
                    open = false
                }
                .presentationDetents([.large])
                .presentationDragIndicator(.visible)
                .overThread()
            }
            .navigationDestination(item: $pushed) { target in ThreadView(ref: target, nested: true).clearOfUprightRail() }
            // Only once the delegated thread has gone: a swipe back that is cancelled leaves it open, and the sheet shut.
            .onChange(of: pushed) { old, new in
                covered = new != nil
                guard old != nil, new == nil, reopen else { return }
                reopen = false
                open = true
            }
    }
}

/// The sheet: the thread's delegated threads and agents in one list, newest start first, under a line that counts them
/// and says what needs the user and what is working. It reads what the computer's delegation record and the provider's
/// agents say when it opens, and again when the thread list says one of them changed. While an agent runs it reads the
/// agents again every few seconds, since nothing tells the phone of an agent's new update until its counts change.
private struct AgentsSheet: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var systemDismiss
    @Environment(\.sheetClose) private var sheetClose
    /// Closes the sheet: Sotto's own over the page on the Duo held sideways, iOS's anywhere else.
    private func dismiss() { if let sheetClose { sheetClose() } else { systemDismiss() } }
    @Environment(\.duoLayout) private var duo
    /// Folded, the strip's width: what stands beside the clock keeps clear of it, and everything under it runs to the
    /// sheet's own margin, as the question sheet does (Zach's pick A, November 9, 2026, round 5).
    private var foldedStrip: CGFloat { if case .folded(let strip) = duo { return strip } else { return 0 } }
    /// Folded, where the sheet's left edge stands on the screen, and so how far in from its right edge the strip
    /// reaches: the title row and the thread's name end there (`DuoLayout.stripReach`).
    @State private var sheetLeft: CGFloat = 0
    private var stripReach: CGFloat { duo.stripReach(sheetLeft: sheetLeft) }
    /// Folded, how far the title row and the thread's name stand lower, so the two centre in the clock's band rather
    /// than pinning to the sheet's top; the first section stands where it did (Zach's round 8 pick A, November 10, 2026).
    private static let foldedBandDrop: CGFloat = 10
    let ref: ThreadRef
    let open: (ThreadRef) -> Void
    @State private var delegations: [DelegatedThreadRecord]?
    @State private var page: SubagentPage?
    @State private var problem = false
    /// Until the first read has answered, the list is loading rather than empty.
    @State private var loading = true
    /// Counts the user's own refreshes, so an opened agent reads its task and result again with the list.
    @State private var refreshes = 0

    var body: some View {
        let source = model.agentsSource(ref)
        // The delegated threads on every computer the phone knows, each row placed on its own (#2750).
        let rows = source.map { source in
            AgentsRoster.rows(owner: source.owner, on: ref.hostID, below: AgentsRoster.delegatedAcross(below: ref, in: source.computers), delegations: delegations,
                              agents: page?.rows ?? [], models: source.models, failuresSeen: source.failuresSeen,
                              place: { hostID in AgentsRoster.Place(projects: model.projectsListed(hostID), computer: model.computerName(hostID),
                                                                    models: hostID == ref.hostID ? source.models : model.threadModels(hostID),
                                                                    failuresSeen: model.offersFailuresSeen(hostID),
                                                                    reachable: model.reachable(hostID)) })
        } ?? []
        let counts = AgentsRoster.countLine(rows, summary: page?.summary ?? source?.owner.subagentSummary)
        let needs = rows.contains { $0.tone == .needs }
        ScrollView {
            VStack(alignment: .leading, spacing: Space.s3) {
                HStack(alignment: .firstTextBaseline, spacing: Space.s3) {
                    Text("Agents").font(.sotto(.title, .bold)).headingTracking(-0.4).foregroundStyle(Palette.ink)
                        .accessibilityAddTraits(.isHeader)
                    Spacer(minLength: Space.s2)
                    Button("Done") { dismiss() }
                        .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
                        .keyboardShortcut(.cancelAction)
                        .accessibilityIdentifier("agents-done")
                }
                .padding(.trailing, max(0, stripReach - Space.gutter))
                .padding(.top, foldedStrip > 0 ? Self.foldedBandDrop : 0)
                if let title = source?.owner.title {
                    Text(verbatim: title).font(.sotto(.small)).foregroundStyle(Palette.muted).lineLimit(2).fixedSize(horizontal: false, vertical: true)
                        .padding(.trailing, max(0, stripReach - Space.gutter))
                        // Held sideways, the thread's name stands as far above the first section's heading as a
                        // section's last words stand above the next heading: a row's own 12 under its words and the
                        // sections' 12 between them. Closer, the heading's light reached the name, and the grey name
                        // read as one more heading (the Duo design climb's round 8).
                        .padding(.bottom, duo.sideways ? Space.s3 : 0)
                }
                // Folded, the first section's heading and its rows start below the clock, where a row's button had run
                // into it once rows went wide. Only the thread's name stands beside the clock, and the first heading
                // keeps the same gap above its rows as the others (Zach's round 7 pick A, November 10, 2026).
                if foldedStrip > 0 { Color.clear.frame(height: Space.s5 - Self.foldedBandDrop) }
                if duo == .none {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s3) {
                        Text(counts.title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink)
                        Spacer(minLength: Space.s2)
                        Text(counts.detail).font(.sotto(.small, needs ? .semibold : .regular)).foregroundStyle(needs ? Palette.warningText : Palette.muted)
                    }
                    .padding(.top, Space.s2)
                    .accessibilityElement(children: .combine)
                }
                // On the Duo the sections count themselves, so the summary of counts over them goes (Zach's pick B,
                // November 9, 2026).
                if problem {
                    VStack(alignment: .leading, spacing: Space.s2) {
                        Text("Couldn’t read the agents on \(model.name(ref.hostID)). Nothing was changed. Try again.")
                            .font(.sotto(.small)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
                            .paragraphDirection()
                        Button("Try again") { Task { await refresh() } }
                            .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
                            .disabled(loading)
                    }
                    .padding(Space.s4)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .sottoCard(.plain)
                }
                if rows.isEmpty {
                    (loading ? Text("Loading agents…") : Text("This thread has no delegated threads or agents now."))
                        .font(.sotto(.body)).foregroundStyle(Palette.muted)
                        .fixedSize(horizontal: false, vertical: true).padding(.vertical, Space.s6)
                        .paragraphDirection()
                } else if duo != .none {
                    // On the Duo they stand under what they're doing, what needs the user first (Zach's pick B, November 8,
                    // 2026). A section's heading says what its rows' status lines would; Finished and Failed rows keep
                    // theirs, since the words differ row to row.
                    ForEach(AgentsSection.sections(rows)) { section in
                        VStack(alignment: .leading, spacing: Space.s2) {
                            HStack(spacing: Space.s2) {
                                Light(tone: section.tone.light, size: 7, breathing: section.tone == .working)
                                Text(section.title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted).accessibilityAddTraits(.isHeader)
                                Text("\(section.rows.count)").font(.sotto(.small)).monospacedDigit().foregroundStyle(Palette.muted)
                            }
                            .padding(.horizontal, Space.s1)
                            .accessibilityElement(children: .combine)
                            agentRows(section.rows)
                                .environment(\.agentsInSection, section.showsStatus)
                        }
                    }
                } else {
                    agentRows(rows)
                        .accessibilityLabel("Delegated threads and agents, newest first")
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.top, Space.s6)
            .padding(.bottom, Space.s6)
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        .ignoresSafeArea(.container, edges: foldedStrip > 0 ? .trailing : [])
        .sheetLeft($sheetLeft)
        .refreshable { await refresh() }
        // Only its own computer's threads ask for the reads again: a delegated thread on another computer redraws from its own
        // computer's list, and the reads, which only the sheet's computer answers, know nothing of it (#2750).
        .task(id: source.map { AgentsRoster.refreshSignal($0.owner, in: $0.threads) } ?? "") { await load() }
        // Ends when nothing is running or the sheet goes.
        .task(id: AgentsRoster.followsAgents(page?.rows ?? [])) { if AgentsRoster.followsAgents(page?.rows ?? []) { await follow() } }
        .presentationBackground { SheetBackdrop(wash: false) }
        .environment(\.sottoOnSheet, true)
        .presentationCornerRadius(Radius.xl)
        .accessibilityAction(.escape) { dismiss() }
    }

    private func agentRows(_ rows: [AgentsRow]) -> some View {
        VStack(spacing: 0) {
            ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
                if index > 0 { Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, Space.s4) }
                switch row.kind {
                case .thread:
                    AgentsThreadRow(row: row, sheetWatched: model.watchedByWatcher(ref)) {
                        // A delegated thread on another computer opens there (#2750).
                        if let id = row.threadID { open(ThreadRef(hostID: row.hostID ?? ref.hostID, threadID: id)) }
                    }
                case .agent:
                    AgentsAgentRow(ref: ref, row: row, refreshes: refreshes)
                }
            }
        }
        .sottoCard(.plain)
        .accessibilityElement(children: .contain)
    }

    /// The user's own refresh: the list, and every opened agent's task and result with it.
    private func refresh() async {
        refreshes += 1
        await load()
    }

    /// The agents alone, read again while one runs. An opened agent reads its task and result again only when its run,
    /// revision or status moves. A read that fails leaves the list as it was and is tried at the next one.
    private func follow() async {
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: AgentsRoster.followInterval)
            guard !Task.isCancelled, !loading else { continue }
            if let next = try? await model.readSubagents(ref), !Task.isCancelled { page = next }
        }
    }

    private func load() async {
        loading = true
        defer { loading = false }
        var failed = false
        var read: [DelegatedThreadRecord]? = nil, agents: SubagentPage? = nil
        do { read = try await model.readDelegations(ref).threads } catch { failed = true }
        do { agents = try await model.readSubagents(ref) } catch { failed = true }
        // A read a newer one replaced leaves the sheet to the newer read.
        guard !Task.isCancelled else { return }
        if let read { delegations = read }
        if let agents { page = agents }
        problem = failed
    }
}

/// How a row's light and status words are coloured.
private extension AgentsRow.Tone {
    var light: Light.Tone {
        switch self {
        case .needs: return .warning
        case .working: return .accent
        case .failed: return .danger
        case .done, .quiet: return .off
        }
    }
    var words: ThemeRole {
        switch self {
        case .needs: return Palette.warningText
        case .working: return Palette.accentText
        case .failed: return Palette.dangerText
        case .done, .quiet: return Palette.muted
        }
    }
}

/// The rows that are doing one thing, on the Duo's Agents sheet.
private struct AgentsSection: Identifiable {
    let tone: AgentsRow.Tone
    let title: String
    let showsStatus: Bool
    let rows: [AgentsRow]
    var id: String { title }
    static func sections(_ rows: [AgentsRow]) -> [AgentsSection] {
        let all = [
            AgentsSection(tone: .needs, title: String(localized: "Needs you", comment: "The heading over threads waiting on the user's answer."), showsStatus: false,
                          rows: rows.filter { $0.tone == .needs }),
            AgentsSection(tone: .working, title: String(localized: "Working", comment: "A thread's state in its bar"), showsStatus: false,
                          rows: rows.filter { $0.tone == .working }),
            AgentsSection(tone: .failed, title: String(localized: "Failed"), showsStatus: true, rows: rows.filter { $0.tone == .failed }),
            AgentsSection(tone: .done, title: String(localized: "Finished", comment: "The heading over delegated threads and agents that have stopped working."), showsStatus: true,
                          rows: rows.filter { $0.tone == .done || $0.tone == .quiet }),
        ]
        return all.filter { !$0.rows.isEmpty }
    }
}

private struct AgentsInSectionKey: EnvironmentKey { static let defaultValue: Bool? = nil }
private extension EnvironmentValues {
    /// Whether a row in a section says its status; nil for a row in the one list.
    var agentsInSection: Bool? {
        get { self[AgentsInSectionKey.self] }
        set { self[AgentsInSectionKey.self] = newValue }
    }
}

/// How long a row has worked, counting each second while it does.
private struct RowElapsed: View, Equatable {
    let elapsed: AgentsElapsed
    var body: some View {
        switch elapsed {
        case .since(let start): ElapsedText(since: start).equatable()
        case .took(let seconds): Text(Elapsed.words(seconds))
        case .unknown: EmptyView()
        }
    }
}

/// Whether a row in the Agents sheet takes the Duo's sectioned layout: in a section, below the accessibility text sizes.
private func agentsRowSectioned(_ inSection: Bool?, _ typeSize: DynamicTypeSize) -> Bool {
    inSection != nil && !typeSize.isAccessibilitySize
}

/// What every row shows: its mark, its title with Thread or Agent and its time, who delegated it, its brief or
/// description, where it runs and its status.
private struct RowBody<Mark: View>: View {
    let row: AgentsRow
    let tag: String
    /// Whether Watcher watches the sheet's own thread, which reaches a thread below through the one that delegated it.
    var sheetWatched = false
    /// Room kept at the end of the name's line in the Duo's sections, for Open to answer standing there.
    var nameRoom: CGFloat = 0
    @ViewBuilder let mark: () -> Mark
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.agentsInSection) private var inSection
    var body: some View {
        if agentsRowSectioned(inSection, typeSize) { sectioned } else { listed }
    }
    /// In the Duo's sections the mark sits beside the name, so the words below take the row's whole width; the kind, the
    /// time and the clock share a line, and where it runs is one line cut at its end (Zach's pick B, November 9, 2026).
    private var sectioned: some View {
        VStack(alignment: .leading, spacing: 3) {
            HStack(alignment: .center, spacing: Space.s2) {
                mark()
                    .frame(width: 24, height: 24)
                    .background(Palette.fillSoft, in: Circle())
                    .foregroundStyle(Palette.ink)
                    .accessibilityHidden(true)
                title.fixedSize(horizontal: false, vertical: true)
            }
            .padding(.trailing, nameRoom)
            HStack(alignment: .firstTextBaseline, spacing: Space.s1) {
                Text(tag)
                if case .unknown = row.elapsed {} else {
                    Text(verbatim: "·")
                    RowElapsed(elapsed: row.elapsed).equatable().monospacedDigit()
                }
                if let started = row.startedAt {
                    Text(verbatim: "·")
                    Text(Words.clock(started))
                }
            }
            .font(.sotto(.caption)).foregroundStyle(Palette.muted)
            if let by = row.delegatedBy {
                (row.watchedThrough(sheetWatched: sheetWatched)
                    ? Text("Delegated by \(by) · Watched by Watcher through it", comment: "A delegated thread's line on the Agents sheet while Watcher watches the thread this sheet belongs to, which reaches it through the thread named; %@ is that thread's title.")
                    : Text("Delegated by \(by)"))
                    .font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            if let preview = row.preview {
                Text(preview).font(.sotto(.small)).foregroundStyle(Palette.ink.opacity(0.86)).lineLimit(3)
                    .fixedSize(horizontal: false, vertical: true)
            }
            if !row.facts.isEmpty {
                Text(verbatim: row.facts.joined(separator: " · "))
                    .font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
            }
            if let status = row.status, inSection != false {
                HStack(spacing: 6) {
                    // A finished task carries the finished check, where a hollow ring read as still waiting (Zach's
                    // pick B, November 9, 2026, round 4).
                    // The check's disc is 14 points across, wider than the light's own frame, so it takes its full room
                    // here rather than reaching over the word and past the text's edge.
                    if row.tone == .done { Light(tone: .accent, size: 7, finished: true).frame(width: 14, height: 14) }
                    else { Light(tone: row.tone.light, size: 7, breathing: row.tone == .working) }
                    Text(status)
                }
                .font(.sotto(.small, row.tone == .done || row.tone == .quiet ? .regular : .semibold))
                .foregroundStyle(row.tone.words)
                .padding(.top, 2)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }
    private var listed: some View {
        HStack(alignment: .top, spacing: Space.s3) {
            mark()
                .frame(width: 28, height: 28)
                .background(Palette.fillSoft, in: Circle())
                .foregroundStyle(Palette.ink)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 3) {
                if inSection != nil {
                    // In a section the name has the row's whole width, with the kind and the time under it.
                    title.fixedSize(horizontal: false, vertical: true)
                    HStack(alignment: .firstTextBaseline, spacing: Space.s1) {
                        Text(tag).font(.sotto(.caption)).foregroundStyle(Palette.muted)
                        if case .unknown = row.elapsed {} else {
                            Text(verbatim: "·").font(.sotto(.caption)).foregroundStyle(Palette.muted)
                            RowElapsed(elapsed: row.elapsed).equatable().font(.sotto(.caption).monospacedDigit()).foregroundStyle(Palette.muted)
                        }
                    }
                } else if typeSize.isAccessibilitySize {
                    // At the largest sizes the kind and the time go under the name, which beside them was cut to a few
                    // letters.
                    title.lineLimit(4)
                    HStack(alignment: .firstTextBaseline, spacing: Space.s2) { kind; Spacer(minLength: Space.s1); elapsed }
                } else {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                        title.lineLimit(2)
                        kind
                        Spacer(minLength: Space.s1)
                        elapsed
                    }
                }
                if let by = row.delegatedBy {
                    (row.watchedThrough(sheetWatched: sheetWatched)
                        ? Text("Delegated by \(by) · Watched by Watcher through it", comment: "A delegated thread's line on the Agents sheet while Watcher watches the thread this sheet belongs to, which reaches it through the thread named; %@ is that thread's title.")
                        : Text("Delegated by \(by)"))
                        .font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
                }
                if let preview = row.preview {
                    Text(preview).font(.sotto(.small)).foregroundStyle(Palette.ink.opacity(0.86)).lineLimit(2)
                        .fixedSize(horizontal: false, vertical: true)
                }
                Text(row.meta(clock: Words.clock))
                    .font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(2)
                if let status = row.status, inSection != false {
                    HStack(spacing: 6) {
                        Light(tone: row.tone.light, size: 7, breathing: row.tone == .working).equatable()
                        Text(status)
                    }
                    .font(.sotto(.small, row.tone == .done || row.tone == .quiet ? .regular : .semibold))
                    .foregroundStyle(row.tone.words)
                    .padding(.top, 2)
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
        }
        // A row under another is set in, as Tools › Agents sets it. In a section it may stand apart from the row it's under.
        .padding(.leading, inSection != nil ? 0 : CGFloat(min(row.level - 1, 3)) * 18)
    }
    private var title: Text { Text(verbatim: row.title).font(.sotto(.body, .semibold)).foregroundStyle(Palette.ink) }
    private var kind: some View {
        Text(tag)
            .font(.sotto(.caption, .semibold)).foregroundStyle(Palette.muted)
            .padding(.horizontal, 7).padding(.vertical, 1)
            .overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1))
            .fixedSize()
    }
    private var elapsed: some View {
        RowElapsed(elapsed: row.elapsed)
            .font(.sotto(.caption).monospacedDigit()).foregroundStyle(Palette.muted)
            .fixedSize()
    }
}

/// A delegated thread: pressed, it opens. One that waits on the user says Open to answer, as the desktop does; it opens
/// the thread, where the request is answered as any other.
private struct AgentsThreadRow: View, Equatable {
    let row: AgentsRow
    let sheetWatched: Bool
    let open: () -> Void
    @Environment(\.agentsInSection) private var inSection
    @Environment(\.dynamicTypeSize) private var typeSize
    /// How wide Open to answer stands at the end of the name's line, so the name keeps clear of it.
    @State private var answerWidth: CGFloat = 0
    /// In the Duo's sections Open to answer ends the name's line in the chevron's place, so the brief gets the room
    /// below (Zach's pick B, November 9, 2026, round 4).
    private var answerBesideName: Bool { row.waitingFor != nil && agentsRowSectioned(inSection, typeSize) }
    static func == (a: Self, b: Self) -> Bool { a.row == b.row && a.sheetWatched == b.sheetWatched }
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button(action: open) {
                HStack(alignment: .center, spacing: Space.s2) {
                    RowBody(row: row, tag: String(localized: "Thread", comment: "The tag on a row of the Agents sheet that is a delegated thread."),
                            sheetWatched: sheetWatched, nameRoom: answerBesideName ? answerWidth + Space.s2 : 0) {
                        if ProviderLogo.asset(row.providerID) != nil {
                            ProviderLogo(providerID: row.providerID)
                        } else {
                            Image(systemName: "bubble.left").font(.system(size: 12, weight: .semibold))
                        }
                    }
                    if !answerBesideName {
                        Image(systemName: "chevron.right").iconFont(12, weight: .semibold).foregroundStyle(Palette.muted)
                            .accessibilityHidden(true)
                    }
                }
                .padding(.horizontal, Space.s4)
                .padding(.vertical, Space.s3)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel(row.spokenLabel)
            .accessibilityIdentifier("agents-row-\(row.id)")
            .overlay(alignment: .topTrailing) {
                if answerBesideName {
                    answer
                        .onGeometryChange(for: CGFloat.self, of: { $0.size.width }) { answerWidth = $0 }
                        .padding(.top, Space.s3 - 6)
                        .padding(.trailing, Space.s3)
                }
            }
            if row.waitingFor != nil, !answerBesideName {
                answer
                    .padding(.leading, Space.s4 + 28 + Space.s3 + (inSection != nil ? 0 : CGFloat(min(row.level - 1, 3)) * 18))
                    .padding(.bottom, Space.s3)
            }
        }
    }
    private var answer: some View {
        Button("Open to answer", action: open)
            .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
            .accessibilityLabel("Open \(row.title) to answer its request")
            .accessibilityIdentifier("agents-answer-\(row.id)")
    }
}

/// One of the provider's own agents: pressed, it opens in place to what it was asked and its latest update or result,
/// read from the computer when it opens.
private struct AgentsAgentRow: View {
    @EnvironmentObject var model: AppModel
    let ref: ThreadRef
    let row: AgentsRow
    /// The sheet's count of the user's refreshes: each one reads an opened agent again.
    let refreshes: Int
    @Environment(\.agentsInSection) private var inSection
    @State private var open = false
    @State private var assignment: SubagentAssignment?
    @State private var failed = false
    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button { open.toggle() } label: {
                HStack(alignment: .center, spacing: Space.s2) {
                    RowBody(row: row, tag: row.workflow ? String(localized: "Workflow", comment: "The tag on a row of the Agents sheet that is a workflow's run.")
                                : String(localized: "Agent", comment: "The tag on a row of the Agents sheet that is one of the provider's own agents.")) {
                        if row.workflow {
                            Image(systemName: "square.stack.3d.up").iconFont(13, weight: .semibold)
                        } else {
                            AgentMark(size: 15, relativeTo: .footnote)
                        }
                    }
                    Image(systemName: "chevron.right").iconFont(12, weight: .semibold).foregroundStyle(Palette.muted)
                        .rotationEffect(.degrees(open ? 90 : 0))
                        .accessibilityHidden(true)
                }
                .padding(.horizontal, Space.s4)
                .padding(.vertical, Space.s3)
                .frame(maxWidth: .infinity, minHeight: 56, alignment: .leading)
                .contentShape(Rectangle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel(row.spokenLabel)
            .accessibilityValue(open ? FoldWords.open : FoldWords.closed)
            .accessibilityHint(open ? String(localized: "Hides its task and result") : String(localized: "Shows its task and result"))
            .accessibilityIdentifier("agents-row-\(row.id)")
            if open { details }
        }
        // Opened, it reads again when its run, its revision or its status changes, and on the user's refresh, so a running
        // agent that finishes shows its result rather than its last update.
        .task(id: [String(open), row.detailsKey ?? "", String(refreshes)].joined(separator: "|")) { if open { await load() } }
    }

    private var details: some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            Text("Task").font(.sotto(.caption, .semibold)).foregroundStyle(Palette.muted).accessibilityAddTraits(.isHeader)
            Text(taskWords).font(.sotto(.small)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
            if let assignment {
                Text(AgentsRoster.resultHeading(assignment.status)).font(.sotto(.caption, .semibold)).foregroundStyle(Palette.muted)
                    .padding(.top, Space.s2).accessibilityAddTraits(.isHeader)
                Text(AgentsRoster.resultWords(assignment)).font(.sotto(.small)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
            } else if failed {
                Text("Couldn’t read its result. Nothing was changed. Close it and open it again to try again.")
                    .font(.sotto(.small)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true).padding(.top, Space.s2)
                    .paragraphDirection()
            } else {
                Text("Loading its result…").font(.sotto(.small)).foregroundStyle(Palette.muted).padding(.top, Space.s2)
            }
        }
        .padding(.leading, Space.s4 + 28 + Space.s3 + (inSection != nil ? 0 : CGFloat(min(row.level - 1, 3)) * 18))
        .padding(.trailing, Space.s4)
        .padding(.bottom, Space.s3)
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("agents-details-\(row.id)")
    }

    private var taskWords: String {
        if let prompt = assignment?.prompt, !prompt.isEmpty { return prompt }
        return row.preview ?? row.title
    }

    private func load() async {
        guard let agentID = row.agentID else { return }
        failed = false
        do {
            let page = try await model.readAssignments(ref, agentID: agentID)
            // A read a newer one replaced (its run, revision or a refresh changed) leaves the row to the newer read.
            guard !Task.isCancelled else { return }
            assignment = page.assignments.first
        } catch {
            guard !Task.isCancelled else { return }
            // The words already shown may be an earlier run's, under a row that now names a newer one, so a failed read
            // says so rather than keeping them.
            assignment = nil
            failed = true
        }
    }
}
