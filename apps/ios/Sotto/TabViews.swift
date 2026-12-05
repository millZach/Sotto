import SwiftUI
import SottoCore

/// A request shown on a Needs you card: the thread, and the first request waiting in it.
private struct NeedsItem {
    let row: HostedThread
    /// The thread that asks: the row's own, or the delegated thread it stands for (ADR-0081).
    let asking: HostedThread
    let request: AgentRequest
}

/// An answer sent from a Needs you card. The card reads Sending, then Answered once the thread's computer confirms
/// the answer, or No longer waiting if the request left without that, before it leaves.
private struct CardAnswer {
    let requestID: String
    let busy: String
    let done: String
    /// Where the card stood in Needs you, so it keeps its place once its thread has moved on.
    let index: Int
    let row: HostedThread
    /// The thread the answer went to: the row's own, or the delegated thread it stands for.
    let asking: HostedThread
    let request: AgentRequest
    /// Until the model has finished sending it.
    var inFlight = true
    var answered = false
    /// Whether the computer confirmed it. A request that left without that reads as no longer waiting instead.
    var confirmed = false
    /// What it answered. The card's row can go on to show another thread's request, so the answer is matched on both.
    var asked: AskedRequest { AskedRequest(thread: asking.ref, requestID: requestID) }
}

/// The thread list as the Threads page last drew it, held while the page is out of sight (`ThreadsView.held`).
private struct HeldList {
    let id = UUID()
    let groups: FocusThreads
    let unsearched: FocusThreads
    let watch: ListWatch
    let shelfOffers: [String: AppModel.ShelfOffer]
}

/// What the Settled shelf shows besides the threads the phone holds: how many settled threads its computers left out of
/// their lists, and those read from them, or found by a search (ADR-0028, November 1 amendment, part 2).
private struct Shelf {
    let heldBack: Int
    let older: [HostedThread]
}

/// What Threads' search of the computers' older settled threads depends on: the words, the computer menu, and which
/// computers can be asked, so connecting one or choosing All computers searches again.
private struct SettledSearchKey: Hashable {
    let query: String; let show: ComputerFilter; let sources: [String]
}

/// What Threads' search of what was said in the computers' threads depends on: the words as a computer reads them, the
/// computer menu, and which computers can be asked.
private struct ThreadWordsKey: Hashable {
    let query: String; let show: ComputerFilter; let sources: [String]
}

/// The search field's frame, kept outside SwiftUI's state so scrolling doesn't redraw the page.
private final class FrameBox {
    var frame: CGRect = .zero
}

/// Threads: questions and permissions first, then working threads, recent ones and the settled shelf (ADR-0039,
/// ADR-0051). On every iPhone but the unfolded Duo it is the thread list, a row each, as the unfolded Duo's sidebar
/// shows it, and a press opens the thread (ADR-0151, amended October 30, 2026). The unfolded Duo keeps its columns of
/// cards, answerable in place. The heading, the computer menu and search scroll with the list as one sheet. Focus reads
/// only host list summaries; opening a thread subscribes to its detail.
struct ThreadsView: View, Equatable {
    /// The model, watched through `revision` rather than `@EnvironmentObject`, so the page stops watching while it is
    /// held and nothing in it runs for an update nobody sees (#2120). It catches up as it lets go.
    @Environment(\.unwatchedModel) private var unwatchedModel
    private var model: AppModel { unwatchedModel! }
    @State private var revision = 0
    /// Opens a thread over the page, from the list or once New thread has made it.
    var open: (ThreadRef) -> Void = { _ in }
    /// The page has no other input, and its caller's `open` always pushes onto the same path, so the tabs drawing again
    /// never draws it again.
    static func == (lhs: ThreadsView, rhs: ThreadsView) -> Bool { true }
    @State private var creating = false
    @State private var query = ""
    @State private var settledExpanded = false
    @State private var sent: [String: CardAnswer] = [:]
    @State private var searchBox = FrameBox()
    /// The list as the page last drew it, held while the page is out of sight: under a thread opened over it, or on
    /// another tab. The page stays alive there and the list is its costliest part: made again with every update to any
    /// thread, for nobody to see, it was half the work of each word a reply streamed into the thread over it. The page
    /// lets go as it starts to come back, at the start of a swipe back or a press on Back and before that first frame,
    /// so it never shows an old row.
    @State private var held: HeldList?
    @FocusState private var searching: Bool
    /// Whether the cover screen's search field is open; its magnifier on the heading's row opens it.
    @State private var searchOpen = false
    @Environment(\.sottoTheme) private var theme
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.duoLayout) private var duo
    /// The unfolded Duo keeps its cards: side by side, a column each, except at the accessibility text sizes, where a
    /// third of the width can't hold a title and the page keeps one column. Every other iPhone shows the thread list.
    private var unfolded: Bool { duo.sideways || duo == .upright }
    private var inColumns: Bool { unfolded && !typeSize.isAccessibilitySize }
    /// The folded Duo's cover screen, below the accessibility text sizes.
    private var coverScreen: Bool { if case .folded = duo { return !typeSize.isAccessibilitySize } else { return false } }

    var body: some View {
        let _ = BenchProbe.body("ThreadsView")
        let _ = revision
        let shown = held.map { (groups: $0.groups, unsearched: $0.unsearched) } ?? lists()
        let groups = shown.groups
        let unsearched = shown.unsearched
        let _ = BenchPage.drawn(held: held != nil)
        SheetPage(warm: unsearched.requestCount > 0) {
            VStack(alignment: .leading, spacing: 0) {
                // The unfolded Duo's columns put the heading, the computer menu and search on one row, so the cards start
                // higher (Zach's pick B, November 9, 2026).
                if inColumns {
                    PageHeading(String(localized: "Threads")) {
                        ComputerMenu()
                        searchPill.frame(maxWidth: 420)
                    }
                    .padding(.top, Space.s3)
                } else if coverScreen {
                    coverHeading
                } else {
                    heading
                }
                // The computer menu shares the search row, and the sections count their own threads (#1849). At the
                // accessibility text sizes the row can't hold both, so search goes under the menu. On the cover screen
                // both stand on the heading's row, and the field shows under it only once the magnifier opens it.
                if inColumns {
                    EmptyView()
                } else if coverScreen {
                    if searchOpen || !query.isEmpty {
                        searchPill
                            .padding(.top, Space.s3)
                            .onAppear { DispatchQueue.main.async { searching = true } }
                    }
                } else if typeSize.isAccessibilitySize {
                    VStack(alignment: .leading, spacing: Space.s3) { ComputerMenu(); searchPill }
                        .padding(.top, Space.s3)
                } else {
                    HStack(spacing: Space.s3) {
                        ComputerMenu()
                        searchPill
                    }
                    .padding(.top, Space.s3)
                }
                notices
                let shelf = Shelf(heldBack: model.settledHeldBack(show: model.show),
                                  older: query.isEmpty ? model.olderSettledRows(show: model.show) : model.settledSearchRows(query: query, show: model.show))
                if unfolded { sections(groups, shelf) } else { list(groups, shelf) }
            }
            // A Max held sideways reads the list at the reading width, as a thread does; the unfolded Duo's columns
            // take the whole width.
            .readingWidth(on: !unfolded)
            // Pause background relative-time TimelineViews while a thread covers ThreadsView in NavigationStack.
            .environment(\.threadsListActive, held == nil)
        }
        // A tap anywhere outside the search field closes its keyboard; so does scrolling.
        .simultaneousGesture(SpatialTapGesture(coordinateSpace: .global).onEnded { tap in
            if searching && !searchBox.frame.contains(tap.location) { searching = false }
        })
        .scrollDismissesKeyboard(.immediately)
        .refreshable { await model.refresh() }
        .navigationTitle("Threads")
        .toolbar(.hidden, for: .navigationBar)
        .onChange(of: model.pending) { _, _ in
            for id in Array(sent.keys) { resolve(id) }
        }
        .duoSheet(isPresented: $creating, onDismiss: { model.newThreadClosed() }) {
            NewThreadSheet(opened: { ref in model.newThreadOpened(ref); open(ref) })
        }
        // The cover screen's field closes again when it lets go of the keyboard with nothing typed.
        .onChange(of: searching) { _, now in if !now && query.isEmpty { searchOpen = false } }
        .onChange(of: model.shareOpened) { _, destination in openForShare(destination) }
        .onAppear { held = nil; openForShare(model.shareOpened) }
        .onDisappear { hold() }
        .onReceive(model.objectWillChange) { _ in if held == nil { revision &+= 1 } }
        .background { ThreadPageWarmUp() }
        .benchPageWindow()
        // What the list is searched for, so unfolding the Duo opens the top row of the list shown.
        .onChange(of: query, initial: true) { _, typed in model.listQuery = typed }
        // The search also asks the computers for their older settled threads, a moment after typing stops, and again when
        // the computers it can ask change.
        .task(id: SettledSearchKey(query: query, show: model.show, sources: model.settledSources(show: model.show))) {
            if !query.isEmpty { try? await Task.sleep(nanoseconds: 400_000_000) }
            guard !Task.isCancelled else { return }
            await model.searchSettled(query, show: model.show)
        }
        // It also asks them what was said in their threads, a moment after typing stops, so a thread found only by its
        // words lists with a quote of them (Zach's pick A, November 19, 2026).
        .task(id: ThreadWordsKey(query: Wire.threadWordsQuery(query), show: model.show, sources: model.threadWordsSources(show: model.show))) {
            if !query.isEmpty { try? await Task.sleep(nanoseconds: 200_000_000) }
            guard !Task.isCancelled else { return }
            await model.searchThreadWords(query, show: model.show)
        }
    }

    /// The list as it stands, searched for what is typed, and unsearched.
    private func lists() -> (groups: FocusThreads, unsearched: FocusThreads) {
        let groups = model.focusThreads(show: model.show, query: query, opened: model.selected)
        return (groups, query.isEmpty ? groups : model.focusThreads(show: model.show, opened: model.selected))
    }

    /// Holds the list as it stands, as the page goes out of sight.
    private func hold() {
        BenchPage.holding()
        let (groups, unsearched) = lists()
        held = HeldList(groups: groups, unsearched: unsearched, watch: model.listWatch(groups), shelfOffers: model.shelfOffers(groups))
    }

    private func openForShare(_ destination: ShareDestination?) {
        guard destination == .newThread else { return }
        model.shareOpened = nil
        creating = true
    }

    // MARK: Top of the sheet

    private var heading: some View {
        PageHeading(String(localized: "Threads")) {
            // On the iPhone Duo, New thread is on the rail instead (ADR-0151, amended).
            if duo == .none {
                Button { creating = true } label: { Image(systemName: "plus") }
                    .buttonStyle(GlassCircleStyle())
                    .accessibilityLabel("New thread")
                    .accessibilityIdentifier("new-thread")
            }
        }
        // On the unfolded Duo the heading lines up with the rail's first button beside it.
        .padding(.top, unfolded ? Space.s3 : Space.s1)
    }

    /// The folded Duo's heading: the computer menu, compact, and a magnifier that opens search stand on the title's row,
    /// left of the clock's strip, so the list starts a row higher (Zach's round 6 pick A, November 10, 2026).
    private var coverHeading: some View {
        PageHeading(String(localized: "Threads")) {
            ComputerMenu().frame(maxWidth: 160)
            Button { searchOpen = true; searching = true } label: {
                Image(systemName: "magnifyingglass").iconFont(17, weight: .semibold)
                    .foregroundStyle(Palette.muted)
                    .frame(width: 44, height: 44)
                    .background(Palette.fillSoft, in: Circle())
                    .overlay(Circle().strokeBorder(Palette.hairline, lineWidth: 1))
                    .contentShape(Circle())
            }
            .buttonStyle(PressStyle())
            .accessibilityLabel("Search threads")
            .accessibilityIdentifier("thread-search-open")
        }
        .padding(.top, Space.s1)
    }

    private var searchPill: some View {
        HStack(spacing: Space.s2) {
            Image(systemName: "magnifyingglass").foregroundStyle(Palette.muted).accessibilityHidden(true)
            TextField("Search threads", text: $query, prompt: Text("Search threads").foregroundStyle(Palette.placeholder))
                .focused($searching)
                .font(.sotto(.body))
                .foregroundStyle(Palette.ink)
                .textInputAutocapitalization(.never)
                .autocorrectionDisabled()
                .submitLabel(.search)
                .onSubmit { searching = false }
                .accessibilityLabel("Search threads")
                .accessibilityIdentifier("thread-search")
            if !query.isEmpty {
                Button { query = ""; searching = true } label: {
                    Image(systemName: "xmark.circle.fill").foregroundStyle(Palette.muted)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Clear search")
            }
        }
        .padding(.leading, Space.s4)
        .padding(.trailing, query.isEmpty ? Space.s4 : Space.s1)
        .frame(minHeight: 46)
        .background(Palette.surface.opacity(0.7), in: Capsule())
        .overlay(Capsule().strokeBorder(searching ? Palette.accent.opacity(0.6) : Palette.hairline, lineWidth: 1))
        .background {
            // The focus ring: a soft accent halo just outside the field.
            Capsule().strokeBorder(theme.color(.accent).opacity(0.14), lineWidth: 4).padding(-4)
                .opacity(searching ? 1 : 0)
        }
        .animation(.easeInOut(duration: 0.3), value: searching)
        .background {
            GeometryReader { proxy in
                Color.clear
                    .onAppear { searchBox.frame = proxy.frame(in: .global) }
                    .onChange(of: proxy.frame(in: .global)) { _, frame in searchBox.frame = frame }
            }
        }
    }

    /// What just went wrong, creations waiting on a computer, and computers that can't be reached.
    @ViewBuilder private var notices: some View {
        if model.feedback != nil { FeedbackBanner().padding(.top, Space.s4) }
        ForEach(model.pendingCreations.filter { model.show.admits($0.hostID) }) { operation in
            CreationPendingRow(operation: operation).padding(.top, Space.s3)
        }
        // Every computer that can't be reached shares one note (#1849).
        let unreachable = model.lists.filter { model.show.admits($0.hostID) && $0.status != .online }
        if query.isEmpty && !unreachable.isEmpty {
            ConnectionNote(computers: unreachable, trying: unreachable.allSatisfy { $0.status == .connecting }, oneLine: inColumns || coverScreen, headlineOnly: coverScreen)
        }
    }

    // MARK: The thread list

    /// The thread list, then the settled shelf, folded unless a search reaches into it. Opened, it reads the settled threads
    /// its computers left out, 30 at a time, and shows them with any the phone holds, newest settled first (ADR-0028,
    /// November 1).
    @ViewBuilder private func list(_ groups: FocusThreads, _ shelf: Shelf) -> some View {
        if groups.isEmpty && !shows(shelf, settled: groups.settled, groups) { empty(groups) }
        ThreadListSections(groups: groups, watch: held?.watch ?? model.listWatch(groups), shelfOffers: held?.shelfOffers ?? model.shelfOffers(groups), held: held?.id, open: open,
                           setWatched: { row, on in Task { await model.setWatched(row.ref, on, title: row.thread.title) } },
                           shelve: { row, action in Task { await model.shelve(row.ref, action) } })
            .equatable()
        if shows(shelf, settled: groups.settled, groups) {
            if groups.searching {
                ThreadListHeading(title: String(localized: "Settled", comment: "The heading over threads the user has put aside."), count: groups.settled.count + shelf.older.count, id: "settled")
            } else {
                settledToggle(groups.settled.count + shelf.heldBack)
            }
            if settledExpanded || groups.searching {
                let watched = model.watchedThreadIDs
                let row = { (row: HostedThread) in
                    ThreadListRow(row: row, kind: .recent(unread: groups.isUnreadFinish(row)), quote: groups.quote(row), watched: watched.contains(row.id), chosen: false,
                                  canWatch: model.offersWatch(row), shelf: model.shelfOffer(row), identifier: "thread-",
                                  open: { open(row.ref) },
                                  setWatched: { on in Task { await model.setWatched(row.ref, on, title: row.thread.title) } },
                                  shelve: { action in Task { await model.shelve(row.ref, action) } })
                        .equatable()
                }
                ForEach(shelfRows(groups.settled, shelf, groups)) { row($0) }
                olderControls(groups)
            }
        }
    }

    /// Whether the shelf has anything to show: settled threads here or held back on a computer, or, while Threads is
    /// searched, those that match here or on a computer, or a computer still being asked.
    private func shows(_ shelf: Shelf, settled: [HostedThread], _ groups: FocusThreads) -> Bool {
        groups.searching ? !settled.isEmpty || !shelf.older.isEmpty || searchingComputers(groups) || model.settledSearch.failed
            : !settled.isEmpty || shelf.heldBack > 0
    }

    /// A read of older settled threads that failed, with Try again, which reads them again.
    private func olderFailed(_ retry: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: Space.s2) {
            Text("Settled threads couldn’t be read. Nothing was lost.").font(.sotto(.small)).foregroundStyle(Palette.muted)
                .fixedSize(horizontal: false, vertical: true)
            Button("Try again", action: retry)
                .font(.sotto(.small, .semibold)).frame(minHeight: 44)
        }
        .padding(.horizontal, Space.s3).padding(.top, Space.s2)
    }

    /// The shelf's rows as it shows them. While a computer holds settled threads back, what the list carries, such as a
    /// thread settled since this phone connected, and what was read from the computers, as one list, newest settled first.
    /// Otherwise the list's rows then what was found, and while searching, those found by their own words before those
    /// found only by what was said in them.
    private func shelfRows(_ settled: [HostedThread], _ shelf: Shelf, _ groups: FocusThreads) -> [HostedThread] {
        if groups.searching { return groups.ownWordsFirst(settled + shelf.older) }
        guard shelf.heldBack > 0 || !shelf.older.isEmpty else { return settled + shelf.older }
        return ThreadGroups.newestSettledFirst(settled + shelf.older)
    }

    /// While Threads is searched, whether a computer is still being asked for its held-back settled threads.
    private func searchingComputers(_ groups: FocusThreads) -> Bool { groups.searching && model.settledSearch.reading }

    /// Under the shelf's rows: reading, a read that failed with Try again, or Show 30 more. Opening the shelf reads the first
    /// 30 from each computer, as does a computer connecting while it is open.
    private func olderControls(_ groups: FocusThreads) -> some View {
        // The clear line is always there, so the read starts even before anything shows under the rows.
        VStack(spacing: 0) { Color.clear.frame(height: 0); olderControlsBody(groups) }
            .frame(maxWidth: .infinity)
            .task(id: groups.searching ? [] : model.settledSources(show: model.show)) {
                if !groups.searching { await model.readOlderSettled(show: model.show, first: true) }
            }
    }
    @ViewBuilder private func olderControlsBody(_ groups: FocusThreads) -> some View {
        if model.olderSettledReading || searchingComputers(groups) {
            HStack(spacing: Space.s2) {
                ProgressView()
                Text("Reading threads…").font(.sotto(.small)).foregroundStyle(Palette.muted)
            }
            .padding(.horizontal, Space.s3).frame(minHeight: 52)
            .accessibilityElement(children: .combine)
        } else if groups.searching && model.settledSearch.failed {
            olderFailed { Task { await model.searchSettled(query, show: model.show) } }
        } else if !groups.searching && model.olderSettledFailed {
            olderFailed { Task { await model.readOlderSettled(show: model.show) } }
        } else if groups.searching && !model.settledSearch.next.isEmpty {
            moreButton { Task { await model.searchMoreSettled() } }
        } else if !groups.searching && model.moreOlderSettled(show: model.show) && !model.olderSettledRows(show: model.show).isEmpty {
            moreButton { Task { await model.readOlderSettled(show: model.show) } }
        }
    }

    /// Reads the next 30 settled threads from each computer that has more.
    private func moreButton(_ action: @escaping () -> Void) -> some View {
        Button(action: action) {
            Text("Show 30 more").font(.sotto(.small, .semibold)).frame(maxWidth: .infinity, minHeight: 48)
        }
        .buttonStyle(PressStyle())
        .padding(.top, Space.s2)
        .accessibilityIdentifier("older-settled-threads")
    }

    private func empty(_ groups: FocusThreads) -> some View {
        (groups.searching ? Text("No matching threads.") : model.anyConnecting ? Text("Reading threads…") : Text("No threads here yet. Tap New thread to start one."))
            .font(.sotto(.body)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
            // On the unfolded Duo it stands in the middle of the wide page, as an empty page's words do on the desktop.
            .multilineTextAlignment(unfolded ? .center : .leading)
            .frame(maxWidth: unfolded ? .infinity : nil, alignment: unfolded ? .center : .leading)
            .padding(.vertical, unfolded ? Space.s8 : Space.s7)
            .paragraphDirection()
    }

    // MARK: Sections

    private struct SectionData {
        let needs: [NeedsItem]
        let working: [HostedThread]
        let recent: [HostedThread]
        let settled: [HostedThread]
        let unread: Set<String>
        let watch: ListWatch
        let shelfOffers: [String: AppModel.ShelfOffer]
    }

    private func sectionData(_ groups: FocusThreads) -> SectionData {
        let needs = needsItems(groups)
        let working: [HostedThread]
        let recent: [HostedThread]
        let settled: [HostedThread]
        if sent.isEmpty {
            working = groups.working
            recent = groups.recent
            settled = groups.settled
        } else {
            let departing = Set(needs.map(\.row.id)).subtracting(groups.questions.map(\.id))
            if departing.isEmpty {
                working = groups.working
                recent = groups.recent
                settled = groups.settled
            } else {
                working = groups.working.filter { !departing.contains($0.id) }
                recent = groups.recent.filter { !departing.contains($0.id) }
                settled = groups.settled.filter { !departing.contains($0.id) }
            }
        }
        var unread: Set<String> = []
        for row in recent where groups.isUnreadFinish(row) { unread.insert(row.id) }
        for row in settled where groups.isUnreadFinish(row) { unread.insert(row.id) }
        return SectionData(needs: needs, working: working, recent: recent, settled: settled,
                           unread: unread,
                           watch: held?.watch ?? model.listWatch(groups),
                           shelfOffers: held?.shelfOffers ?? model.shelfOffers(groups))
    }

    @ViewBuilder private func sections(_ groups: FocusThreads, _ shelf: Shelf) -> some View {
        let data = sectionData(groups)
        let shelved = shows(shelf, settled: data.settled, groups)
        if data.needs.isEmpty && data.working.isEmpty && data.recent.isEmpty && groups.snoozed.isEmpty && !shelved { empty(groups) }
        if inColumns && duo == .upright {
            // Upright, beside the rail, the width holds two columns (Zach's pick, November 1, 2026): what needs you over
            // what finished, and what works beside them. A column with nothing in it gives its width to the other.
            // Settled counts as the shelf does elsewhere, so a search whose only matches a computer read for it still shows.
            let quiet = !data.needs.isEmpty || !data.recent.isEmpty || shelved || !groups.snoozed.isEmpty
            HStack(alignment: .top, spacing: Space.s4) {
                if quiet {
                    VStack(alignment: .leading, spacing: 0) {
                        if !data.needs.isEmpty { needsColumn(data.needs) }
                        if !data.recent.isEmpty || shelved || !groups.snoozed.isEmpty {
                            recentColumn(data: data, groups: groups, shelf: shelf, shelved: shelved)
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                }
                if !data.working.isEmpty {
                    workingColumn(data: data, groups: groups).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } else if inColumns {
            // Only the sections that hold threads become columns, as the phone shows only those, and share the width.
            HStack(alignment: .top, spacing: Space.s4) {
                if !data.needs.isEmpty { needsColumn(data.needs).frame(maxWidth: .infinity, alignment: .leading) }
                if !data.working.isEmpty { workingColumn(data: data, groups: groups).frame(maxWidth: .infinity, alignment: .leading) }
                if !data.recent.isEmpty || !groups.snoozed.isEmpty || shelved {
                    recentColumn(data: data, groups: groups, shelf: shelf, shelved: shelved).frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        } else {
            if !data.needs.isEmpty { needsColumn(data.needs) }
            if !data.working.isEmpty { workingColumn(data: data, groups: groups) }
            recentColumn(data: data, groups: groups, shelf: shelf, shelved: shelved)
        }
    }

    private func needsColumn(_ needs: [NeedsItem]) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionHeading(String(localized: "Needs you", comment: "The heading over threads waiting on the user's answer."), count: needs.count, light: .warning).equatable()
            VStack(spacing: Space.s3) {
                ForEach(Array(needs.enumerated()), id: \.element.row.id) { index, item in
                    RequestCard(row: item.row, asking: item.asking, request: item.request, answer: sent[item.row.id]) { choice, busy, done in
                        answer(item, choice: choice, busy: busy, done: done, index: index)
                    }
                    .transition(reduceMotion ? AnyTransition.opacity : AnyTransition.opacity.combined(with: .scale(scale: 0.96)))
                }
            }
        }
    }

    private func workingColumn(data: SectionData, groups: FocusThreads) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            SectionHeading(String(localized: "Working now"), count: data.working.count, light: .accent).equatable()
            VStack(spacing: Space.s3) {
                ForEach(data.working) { row in
                    WorkingCard(row: row, working: groups.workingIn[row.id], quote: groups.quote(row),
                                watched: data.watch.watched.contains(row.id),
                                canWatch: data.watch.changeable.contains(row.id),
                                shelf: data.shelfOffers[row.id],
                                setWatched: { on in Task { await model.setWatched(row.ref, on, title: row.thread.title) } },
                                shelve: { action in Task { await model.shelve(row.ref, action) } })
                        .equatable()
                }
            }
        }
    }

    private func recentColumn(data: SectionData, groups: FocusThreads, shelf: Shelf, shelved: Bool) -> some View {
        // Held sideways, Settled is the Recent card's last row, inside the card, where it stood alone under the card with the
        // lower right of the page empty, and its threads open under it in the card (Zach's round 7 pick A, November 10,
        // 2026). Folded, upright and while searching it keeps its own place.
        let settledInRecent = duo.sideways && !data.recent.isEmpty && !groups.searching && shelved
        let watched = data.watch.watched
        let setWatched: (HostedThread, Bool) -> Void = { row, on in Task { await model.setWatched(row.ref, on, title: row.thread.title) } }
        let shelve: (HostedThread, AppModel.ShelfAction) -> Void = { row, action in Task { await model.shelve(row.ref, action) } }
        return VStack(alignment: .leading, spacing: 0) {
            if !data.recent.isEmpty {
                SectionHeading(String(localized: "Recent", comment: "The heading over threads that finished lately."), count: data.recent.count).equatable()
                if settledInRecent {
                    let rows = shelfRows(data.settled, shelf, groups)
                    VStack(spacing: 0) {
                        ThreadRowList(rows: data.recent, unread: data.unread, watched: watched, carded: false,
                                      quote: { groups.quote($0) },
                                      canWatch: { data.watch.changeable.contains($0.id) },
                                      shelfOffer: { data.shelfOffers[$0.id] },
                                      setWatched: setWatched, shelve: shelve)
                        Rectangle().fill(Palette.hairline).frame(height: 1)
                        settledToggle(data.settled.count + shelf.heldBack, inCard: true)
                        if settledExpanded && !rows.isEmpty {
                            Rectangle().fill(Palette.hairline).frame(height: 1)
                            ThreadRowList(rows: rows, unread: data.unread, watched: watched, carded: false, lazy: true,
                                          quote: { groups.quote($0) },
                                          canWatch: { model.offersWatch($0) },
                                          shelfOffer: { model.shelfOffer($0) },
                                          setWatched: setWatched, shelve: shelve)
                        }
                    }
                    .sottoCard(.plain)
                    if settledExpanded { olderControls(groups) }
                } else {
                    ThreadRowList(rows: data.recent, unread: data.unread, watched: watched,
                                  quote: { groups.quote($0) },
                                  canWatch: { data.watch.changeable.contains($0.id) },
                                  shelfOffer: { data.shelfOffers[$0.id] },
                                  setWatched: setWatched, shelve: shelve)
                }
            }
            SnoozedSection(groups: groups) { row in
                ThreadListRow(row: row, kind: .snoozed, quote: groups.quote(row), watched: watched.contains(row.id), chosen: false,
                              canWatch: false, shelf: nil, identifier: "snoozed-thread-", open: { open(row.ref) },
                              setWatched: { _ in }, shelve: { _ in })
            }
            if shelved && !settledInRecent {
                if groups.searching {
                    SectionHeading(String(localized: "Settled", comment: "The heading over threads the user has put aside."), count: data.settled.count + shelf.older.count).equatable()
                } else {
                    settledToggle(data.settled.count + shelf.heldBack)
                }
                if settledExpanded || groups.searching {
                    let rows = shelfRows(data.settled, shelf, groups)
                    if !rows.isEmpty {
                        ThreadRowList(rows: rows, unread: data.unread, watched: watched, lazy: true,
                                      quote: { groups.quote($0) },
                                      canWatch: { model.offersWatch($0) },
                                      shelfOffer: { model.shelfOffer($0) },
                                      setWatched: setWatched, shelve: shelve)
                    }
                    olderControls(groups)
                }
            }
        }
    }

    /// Settled, folded or open. `inCard`, it is the last row of the Recent card, with a row's margins.
    private func settledToggle(_ count: Int, inCard: Bool = false) -> some View {
        let threads = count == 1 ? String(localized: "1 thread") : String(localized: "\(count) threads")
        return Button { settledExpanded.toggle() } label: {
            HStack(spacing: Space.s2) {
                Image(systemName: "chevron.right").iconFont(12, weight: .semibold)
                    .rotationEffect(.degrees(settledExpanded ? 90 : 0))
                    .animation(reduceMotion ? nil : .easeInOut(duration: 0.3), value: settledExpanded)
                Text("Settled", comment: "The heading over threads the user has put aside.")
                Spacer()
                Text("\(count)").fontWeight(.regular)
            }
            .font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
            .padding(.horizontal, inCard ? Space.s4 : Space.s1)
            .frame(minHeight: inCard ? 48 : 52)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .padding(.top, inCard ? 0 : Space.s6)
        .accessibilityIdentifier("settled-threads")
        .accessibilityLabel(settledExpanded ? String(localized: "Hide settled threads") : String(localized: "Show settled threads"))
        .accessibilityValue(settledExpanded ? String(localized: "\(threads), expanded", comment: "%@ is how many settled threads there are, such as 3 threads.")
                            : String(localized: "\(threads), collapsed", comment: "%@ is how many settled threads there are, such as 3 threads."))
    }

    /// The live requests, with any card that was just answered here kept in its place until it leaves.
    private func needsItems(_ groups: FocusThreads) -> [NeedsItem] {
        var items: [NeedsItem] = groups.questions.compactMap { row in
            let asking = groups.asking(row)
            guard let request = asking.thread.requests.first else { return nil }
            return NeedsItem(row: row, asking: asking, request: request)
        }
        guard !sent.isEmpty else { return items }
        let live = Set(items.map { $0.row.id })
        let leaving = sent.values.filter { !live.contains($0.row.id) && model.show.admits($0.row.ref.hostID) }.sorted { $0.index < $1.index }
        for answer in leaving {
            items.insert(NeedsItem(row: answer.row, asking: answer.asking, request: answer.request), at: min(answer.index, items.count))
        }
        return items
    }

    // MARK: Answering in place

    /// Sends a card's answer through the model's own answer path, which checks this iPhone may answer there and
    /// keeps a marker until the computer confirms it.
    private func answer(_ item: NeedsItem, choice: String, busy: String, done: String, index: Int) {
        let id = item.row.id
        sent[id] = CardAnswer(requestID: item.request.id, busy: busy, done: done, index: index, row: item.row, asking: item.asking, request: item.request)
        Task {
            await model.answer(item.request, in: item.asking.ref, choice: choice, answers: Self.oneTapAnswers(item.request, choice: choice))
            sent[id]?.inFlight = false
            resolve(id)
        }
    }

    /// A chip on a card for one structured question answers that question; plain options and permissions go as the
    /// choice alone. As a choice alone, a structured question had no answer, and the phone refused to send it.
    static func oneTapAnswers(_ request: AgentRequest, choice: String) -> [String: QuestionAnswer] {
        guard request.kind == "question", let question = request.questions?.first else { return [:] }
        return [question.id: QuestionAnswer(optionIds: [choice])]
    }

    /// Settles a card once the model has finished with its answer. Confirmed, it reads Answered for a moment and
    /// leaves; gone without confirmation, it reads No longer waiting and leaves; refused, it returns to its choices and the banner says why. While the
    /// computer hasn't confirmed it, the card says so and waits.
    private func resolve(_ id: String) {
        guard let answer = sent[id], !answer.inFlight, !answer.answered else { return }
        let ref = answer.asking.ref
        if model.pending(for: ref).contains(where: { $0.kind == "answer" && $0.requestID == answer.requestID }) { return }
        let waiting = model.thread(ref)?.requests.contains(where: { $0.id == answer.requestID }) ?? false
        if waiting {
            sent[id] = nil
            return
        }
        let confirmed = model.answerConfirmed(answer.requestID, in: ref)
        withAnimation(.easeInOut(duration: 0.4)) { sent[id]?.answered = true; sent[id]?.confirmed = confirmed }
        Task {
            try? await Task.sleep(nanoseconds: 900_000_000)
            withAnimation(reduceMotion ? .easeInOut(duration: 0.15) : .easeInOut(duration: 0.42)) { sent[id] = nil }
        }
    }
}

// MARK: - The computer menu and the summary

/// The note for the computers that can't be reached, one line however many there are (#1849). Try again is its own
/// view so one press gives one press's feedback, and it tries each of them that isn't being tried already; it waits
/// only while every one of them is.
private struct ConnectionNote: View {
    let computers: [ComputerThreads]
    let trying: Bool
    /// Over the unfolded Duo's columns the note is one line, its two sentences side by side.
    var oneLine = false
    /// On the folded Duo the one line is the headline alone, beside Try again (Zach's pick B, November 9, 2026).
    var headlineOnly = false
    /// Their names, joined as the language joins a list: "Studio Mac and Desktop".
    private var names: String { ListFormatter.localizedString(byJoining: computers.map(\.name)) }
    @EnvironmentObject var model: AppModel
    @Environment(\.sottoTheme) private var theme
    @State private var retries = 0

    var body: some View {
        let shape = RoundedRectangle(cornerRadius: Radius.md, style: .continuous)
        HStack(spacing: Space.s3) {
            Image(systemName: "desktopcomputer").foregroundStyle(Palette.muted).accessibilityHidden(true)
            if oneLine {
                (headline.font(.sotto(.small, .semibold)).foregroundStyle(theme.color(.ink))
                    + (trying || headlineOnly ? Text(verbatim: "") : Text(verbatim: " ") + showing.font(.sotto(.small)).foregroundStyle(theme.color(.muted))))
                    .lineLimit(1)
            } else {
                VStack(alignment: .leading, spacing: 2) {
                    headline
                        .font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink)
                        // Several names hold one line, cut at its end; VoiceOver reads them all.
                        .lineLimit(computers.count > 1 ? 1 : nil)
                    if !trying {
                        showing
                            .font(.sotto(.small)).foregroundStyle(Palette.muted)
                            .paragraphDirection()
                    }
                }
                .fixedSize(horizontal: false, vertical: true)
            }
            Spacer(minLength: Space.s2)
            // Each computer is tried on its own, so a slow one holds up none of the others.
            Button { retries += 1; for computer in computers where computer.status != .connecting { Task { await model.connect(computer.hostID) } } } label: {
                if trying {
                    HStack(spacing: 6) { ProgressView().controlSize(.mini); Text("Trying", comment: "On the button while Sotto tries to reach a computer again.") }
                } else {
                    Text("Try again")
                }
            }
            .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
            .sensoryFeedback(.impact(flexibility: .soft), trigger: retries)
            .disabled(trying)
            .accessibilityLabel(trying ? String(localized: "Trying to reach \(names)", comment: "%@ is the computer's name.")
                                : String(localized: "Try reaching \(names) again", comment: "%@ is the computer's name."))
        }
        .padding(.vertical, oneLine ? Space.s1 : Space.s3).padding(.leading, Space.s4).padding(.trailing, oneLine ? Space.s1 : Space.s3)
        .background {
            LinearGradient(colors: [trying ? theme.color(.surface) : theme.tinted(.surface, with: .danger, 0.09), theme.color(.surface)],
                           startPoint: .leading, endPoint: UnitPoint(x: 0.7, y: 0.5))
        }
        .clipShape(shape)
        .overlay(shape.strokeBorder(Palette.hairline, lineWidth: 1))
        .padding(.top, oneLine ? Space.s3 : Space.s4)
    }
    private var headline: Text {
        trying ? Text("Checking \(names)…") : Text(String(localized: "computer-row.cant-reach", defaultValue: "Can’t reach \(names).", comment: "Over a computer's last shared threads when it can't be reached. %@ is the computer's name"))
    }
    private var showing: Text {
        computers.count == 1 ? Text("Showing its last shared threads.") : Text("Showing their last shared threads.")
    }
}

private struct ComputerMenu: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        Menu {
            Picker("Computer", selection: $model.show) {
                Text("All computers").tag(ComputerFilter.all)
                ForEach(model.computers, id: \.hostID) { computer in
                    Text("\(computer.name) · \(model.status(computer.hostID).words)").tag(ComputerFilter.only(computer.hostID))
                }
            }
        } label: {
            HStack(spacing: Space.s2) {
                if case .only(let id) = model.show { ComputerDot(status: model.status(id)) } else { Light(tone: .accent) }
                Text(title).lineLimit(1).minimumScaleFactor(0.8)
                Image(systemName: "chevron.down").iconFont(11, weight: .semibold)
            }
            .font(.sotto(.small, .semibold))
            .foregroundStyle(Palette.ink)
            .padding(.horizontal, Space.s3)
            .frame(minHeight: 44)
            .background(Palette.fillSoft, in: Capsule())
            .overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1))
            .contentShape(Capsule())
        }
        .accessibilityLabel("Choose a computer")
        .accessibilityValue(title)
        .accessibilityIdentifier("computer-filter")
    }
    private var title: String {
        if case .only(let id) = model.show { return model.name(id) }
        return String(localized: "All computers")
    }
}

/// How long ago, or how long a turn has run, in the fewest letters ("2m", "12m"), on the Duo's overview cards. One short
/// form on every card, with no "ago" and no ticking seconds; seconds tick only on the open thread's rail (Zach's pick B,
/// November 9, 2026, round 4). It refreshes every half minute.
/// A card's thread name at the lead step. Held sideways on the Duo it fills its first line before it wraps, as the
/// sidebar's names do (`FilledLines`), where `Text` wrapped it balanced, "Refine the iPhone" over "thread view" (the Duo
/// design climb's round 6).
private struct CardTitle: View {
    let title: String
    @Environment(\.duoLayout) private var duo
    @Environment(\.sottoTheme) private var theme
    var body: some View {
        if duo.sideways {
            FilledLines(text: title, weight: .semibold, color: theme.color(.ink), lines: 0, scale: .lead)
        } else {
            Text(verbatim: title).font(.sotto(.lead, .semibold)).foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
        }
    }
}

private struct ShortAge: View {
    let iso: String?
    @Environment(\.threadsListActive) private var active
    var body: some View {
        if active {
            TimelineView(.periodic(from: ThreadsClockAnchor.minute, by: 30)) { _ in
                label
            }
        } else {
            label
        }
    }
    @ViewBuilder private var label: some View {
        if let ago = Words.agoShort(iso) {
            Text(ago).font(.sotto(.caption, .semibold).monospacedDigit()).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
        }
    }
}

// MARK: - Needs you

/// A question or permission waiting on the user, warm with its glow. One-tap answers are made here: a chip
/// and Send answer, or Deny and Allow once. Anything more opens the thread, where the full sheet waits.
private struct RequestCard: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.duoLayout) private var duo
    let row: HostedThread
    /// The thread that asks and takes the answer: the row's own, or the delegated thread the row stands for (ADR-0081).
    /// Opening the card opens the row's thread; reviewing the request opens the thread that asks.
    let asking: HostedThread
    let request: AgentRequest
    let answer: CardAnswer?
    let send: (_ choice: String, _ busy: String, _ done: String) -> Void
    /// The chip picked and not sent yet, kept with the request it was picked for, so it is gone once the card shows
    /// another request, from another delegated thread or the same one.
    @State private var choice: CardChoice?

    enum Phase: Equatable { case idle, sending, answered, unconfirmed }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            NavigationLink(value: ThreadRoute(ref: row.ref)) { summary }
                .buttonStyle(PressStyle())
                .accessibilityLabel(openLabel)
                .accessibilityHint("Opens the thread")
                .accessibilityIdentifier("thread-\(row.id)")
            actions
                .padding(.horizontal, Space.s4)
                .padding(.top, Space.s1)
                .padding(.bottom, Space.s3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .sottoCard(phase == .answered ? .answered : .needsYou)
        .animation(.easeInOut(duration: 0.4), value: phase)
    }

    private var asked: AskedRequest { AskedRequest(thread: asking.ref, requestID: request.id) }
    private var picked: Binding<String?> {
        Binding(get: { choice?.chosen(for: asked) }, set: { option in choice = option.map { CardChoice(asked: asked, option: $0) } })
    }

    private var phase: Phase {
        guard let answer, answer.asked == asked else { return .idle }
        if answer.answered { return .answered }
        if let marker = model.pending(for: asking.ref).first(where: { $0.kind == "answer" && $0.requestID == answer.requestID }) {
            return model.isSending(marker) ? .sending : .unconfirmed
        }
        return .sending
    }
    /// Whether the computer confirmed the answer this card sent; otherwise its request left without one.
    private var answerConfirmed: Bool { answer?.confirmed == true }
    private var isPermission: Bool { request.kind == "permission" }
    private var tag: String {
        isPermission ? String(localized: "Permission", comment: "The tag on a card whose thread asks the user for a permission.")
            : String(localized: "Question", comment: "The tag on a card whose thread asks the user a question.")
    }
    private var ask: String { isPermission ? RequestText.permissionAsk(request, provider: Words.provider(asking.thread.providerId)) : (request.questions?.first?.question ?? request.text) }
    /// The delegated thread the request waits in, when it is not the row's own.
    private var delegated: Bool { asking.ref != row.ref }
    private var place: String {
        let provider = Words.provider(row.thread.providerId)
        if delegated {
            return String(localized: "\(provider) on \(row.computer) · Waiting in \(asking.thread.title)",
                          comment: "First %@ is the agent's name, such as Codex; second is the computer's name; third is the title of the delegated thread the request waits in.")
        }
        return String(localized: "\(provider) on \(row.computer)", comment: "First %@ is the agent's name, such as Codex; second is the computer's name.")
    }
    private var openLabel: String {
        let provider = Words.provider(row.thread.providerId)
        let title = row.thread.title
        var label: String
        if delegated {
            label = isPermission
                ? String(localized: "\(title). Permission from \(provider) on \(row.computer), waiting in \(asking.thread.title)",
                         comment: "First %@ is the thread's title; second is the agent's name, such as Codex; third is the computer's name; fourth is the delegated thread the request waits in.")
                : String(localized: "\(title). Question from \(provider) on \(row.computer), waiting in \(asking.thread.title)",
                         comment: "First %@ is the thread's title; second is the agent's name, such as Codex; third is the computer's name; fourth is the delegated thread the request waits in.")
        } else {
            label = isPermission
                ? String(localized: "\(title). Permission from \(provider) on \(row.computer)",
                         comment: "First %@ is the thread's title; second is the agent's name, such as Codex; third is the computer's name.")
                : String(localized: "\(title). Question from \(provider) on \(row.computer)",
                         comment: "First %@ is the thread's title; second is the agent's name, such as Codex; third is the computer's name.")
        }
        if model.watchedByWatcher(row.ref) {
            label = String(localized: "\(label), watched by Watcher", comment: "%@ is what VoiceOver reads of the thread before this: its title and where it runs.")
        }
        return String(localized: "\(label): \(ask)", comment: "First %@ is the thread's title and where it runs; second is the question or permission, in the agent's own words.")
    }
    private var reviewWords: String {
        if asking.thread.requests.count > 1 {
            return String(localized: "Review \(asking.thread.requests.count) requests", comment: "%lld is how many requests wait in the thread, always more than one.")
        }
        return isPermission ? String(localized: "Review permission") : String(localized: "Review question")
    }

    /// Whether the card's way into the thread says how many requests wait there ("Review 2 requests"). Held sideways the
    /// card's own line "1 more request in this thread" then goes, where the two and the note between them said much the
    /// same (Zach's round 7 pick A, November 10, 2026).
    private var reviewLinkCounts: Bool {
        switch phase {
        case .sending, .answered: return false
        case .unconfirmed: return true
        case .idle:
            if !request.supported || !model.mayAnswer(asking.ref.hostID) { return true }
            if isPermission { return moreWords == reviewWords }
            if request.oneTapOptions != nil { return request.questions?.first?.allowFreeText != true }
            return true
        }
    }

    private var summary: some View {
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: Space.s2) {
                Light(tone: phase == .answered ? .accent : .warning)
                Text(tag).font(.sotto(.caption, .semibold))
                    .foregroundStyle(phase == .answered ? Palette.accentText : Palette.warningText)
                Spacer(minLength: Space.s2)
                if duo != .none {
                    ShortAge(iso: row.thread.summary?.lastMessageAt)
                } else if let ago = Words.ago(row.thread.summary?.lastMessageAt) {
                    Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
                }
            }
            .frame(minHeight: 18)
            CardTitle(title: row.thread.title)
                .padding(.top, Space.s2)
            PlaceLine(providerID: row.thread.providerId, watched: model.watchedByWatcher(row.ref),
                      text: duo != .none && !delegated ? Words.placeWithoutProvider(row) : place)
                .padding(.top, Space.s1)
            Text(verbatim: ask).font(.sotto(.body)).foregroundStyle(Palette.ink).lineLimit(4)
                .fixedSize(horizontal: false, vertical: true)
                .paragraphDirection()
                .padding(.top, Space.s3)
            if let command = request.context?.command, !command.isEmpty {
                Text(verbatim: command).font(.mono).foregroundStyle(Palette.codeInk).lineLimit(3)
                    .padding(.horizontal, Space.s3).padding(.vertical, Space.s2)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(Palette.code, in: RoundedRectangle(cornerRadius: Radius.sm, style: .continuous))
                    .overlay(RoundedRectangle(cornerRadius: Radius.sm, style: .continuous).strokeBorder(Palette.hairline, lineWidth: 1))
                    .padding(.top, Space.s2)
            }
            if isPermission { CompactPermissionDetails(context: request.context) }
            if asking.thread.requests.count > 1 && !(duo.sideways && reviewLinkCounts) {
                (asking.thread.requests.count == 2 ? Text("1 more request in this thread")
                    : Text("\(asking.thread.requests.count - 1) more requests in this thread"))
                    // On the Duo folded or sideways it takes the card's other secondary lines' step, the place line's
                    // and the notes' (the Duo design climb's round 6).
                    .font(.sotto(duo != .none && duo != .upright ? .small : .caption)).foregroundStyle(Palette.muted)
                    .padding(.top, Space.s2)
            }
        }
        .padding(.horizontal, Space.s4)
        .padding(.top, Space.s4)
        .padding(.bottom, Space.s2)
        .frame(maxWidth: .infinity, alignment: .leading)
        .contentShape(Rectangle())
    }

    @ViewBuilder private var actions: some View {
        switch phase {
        case .sending:
            HStack(spacing: Space.s2) {
                Spacer(minLength: 0)
                ProgressView().controlSize(.small)
                Text(answer?.busy ?? String(localized: "Sending…"))
            }
            .font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
        case .answered:
            HStack(spacing: Space.s2) {
                Spacer(minLength: 0)
                if answerConfirmed { Image(systemName: "checkmark").accessibilityHidden(true) }
                (answerConfirmed ? Text(answer?.done ?? String(localized: "Answered", comment: "A card's answer reached the thread's computer."))
                    : Text("No longer waiting", comment: "A card's request left without the computer confirming the answer."))
            }
            .font(.sotto(.small, .semibold)).foregroundStyle(answerConfirmed ? Palette.accentText : Palette.muted)
            .frame(minHeight: 44)
            .accessibilityElement(children: .combine)
        case .unconfirmed:
            reviewOnly(String(localized: "Not confirmed yet. Check the thread before answering again."))
        case .idle:
            idleActions
        }
    }

    @ViewBuilder private var idleActions: some View {
        let ready = model.canAnswer(request, in: asking.ref) && !model.answering(asking.ref.hostID)
        if !request.supported {
            reviewOnly(String(localized: "Answer this one in the thread."))
        } else if !model.mayAnswer(asking.ref.hostID) {
            reviewOnly(DuoWords.cantAnswerHere(computer: asking.computer, onDuo: duo != .none))
        } else if isPermission {
            permissionActions(enabled: ready)
        } else if let options = request.oneTapOptions {
            questionActions(options, enabled: ready)
        } else {
            reviewOnly(nil)
        }
    }

    /// On the Duo a note on its own line, then the way into the thread on a row of its own, where the two side by side had
    /// wrapped into a corner of the column (Zach's pick B, November 9, 2026). Every other iPhone keeps them side by side.
    @ViewBuilder private func reviewOnly(_ note: String?) -> some View {
        if duo == .none {
            HStack(spacing: Space.s3) {
                if let note {
                    Text(note).font(.sotto(.small)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                        .paragraphDirection()
                }
                Spacer(minLength: 0)
                NavigationLink(value: ThreadRoute(ref: asking.ref)) { Text(reviewWords) }
                    .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
            }
        } else {
            duoReviewOnly(note)
        }
    }
    private func duoReviewOnly(_ note: String?) -> some View {
        VStack(alignment: .leading, spacing: Space.s1) {
            if let note {
                Text(note).font(.sotto(.small)).foregroundStyle(Palette.muted).fixedSize(horizontal: false, vertical: true)
                    .paragraphDirection()
            }
            // Its words line up with the note's, where the pill's own inset had set them in (November 9, 2026).
            NavigationLink(value: ThreadRoute(ref: asking.ref)) { Text(reviewWords) }
                .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
                .padding(.leading, -Space.s3)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private func questionActions(_ options: [RequestOption], enabled: Bool) -> some View {
        let ownWords = request.questions?.first?.allowFreeText == true ? String(localized: "Write your own") : reviewWords
        return OneTapQuestion(options: options, enabled: enabled, picked: picked) { option in
            send(option, String(localized: "Sending…"), String(localized: "Answered", comment: "A card's answer reached the thread's computer."))
        } more: {
            NavigationLink(value: ThreadRoute(ref: asking.ref)) { Text(ownWords) }
                .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
        }
    }

    private func permissionActions(enabled: Bool) -> some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: Space.s2) {
                NavigationLink(value: ThreadRoute(ref: asking.ref)) { Text(moreWords) }
                    .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
                Spacer(minLength: 0)
                permissionButtons(enabled: enabled)
            }
            VStack(alignment: .trailing, spacing: Space.s2) {
                HStack(spacing: Space.s2) { permissionButtons(enabled: enabled) }
                NavigationLink(value: ThreadRoute(ref: asking.ref)) { Text(moreWords) }
                    .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
            }
            .frame(maxWidth: .infinity, alignment: .trailing)
        }
    }

    private var moreWords: String { request.cardPermissionChoices == nil && request.permissionChoices != nil ? reviewWords : String(localized: "More choices") }

    /// Deny, then Allow once, on the computer's own words. A request with no choices of its own takes Allow and Deny.
    private func permissionButtons(enabled: Bool) -> some View {
        CardPermissionButtons(request: request, enabled: enabled) { choice, allows in
            send(choice, allows ? String(localized: "Allowing…") : String(localized: "Denying…"),
                 allows ? String(localized: "Allowed", comment: "A permission the user allowed from a card.") : String(localized: "Denied", comment: "A permission the user denied from a card."))
        }
    }
}

/// A card's one-tap answer to a question with a few choices: the choices as chips, then the card's own way to say more
/// and Send answer, which stays off until a chip is chosen. Threads and Watcher's page share it, and each says where the
/// chosen answer goes.
struct OneTapQuestion<More: View>: View {
    let options: [RequestOption]
    let enabled: Bool
    @Binding var picked: String?
    let sendID: String?
    let send: (String) -> Void
    let more: More
    @Environment(\.duoLayout) private var duo
    init(options: [RequestOption], enabled: Bool, picked: Binding<String?>, sendID: String? = nil,
         send: @escaping (String) -> Void, @ViewBuilder more: () -> More) {
        self.options = options
        self.enabled = enabled
        self._picked = picked
        self.sendID = sendID
        self.send = send
        self.more = more()
    }
    var body: some View {
        VStack(alignment: .leading, spacing: Space.s3) {
            FlowLayout(spacing: Space.s2) {
                ForEach(options) { option in
                    Button { picked = picked == option.id ? nil : option.id } label: { Text(verbatim: option.label) }
                        .buttonStyle(ChipStyle(selected: picked == option.id))
                        .accessibilityAddTraits(picked == option.id ? .isSelected : [])
                }
            }
            .disabled(!enabled)
            if duo != .none {
                // On the Duo the way into the thread keeps one line: beside Send answer while both fit, otherwise on a
                // row of its own lined up with the card's words, with Send answer under it (Zach's pick B, November 9,
                // 2026), where it had wrapped to two lines in a narrow column.
                ViewThatFits(in: .horizontal) {
                    HStack(spacing: Space.s2) {
                        more.fixedSize()
                        Spacer(minLength: Space.s2)
                        sendButton
                    }
                    // Folded or sideways, the way in is words without a fill, so it is measured on its words: lined up
                    // with the card's words, with only a step between them and Send answer. Held sideways, "Review 2
                    // requests" and Send answer fit a Needs you card this way where the pill's clear inset had pushed the
                    // link onto a row of its own (the Duo design climb's round 8).
                    if duo != .upright {
                        HStack(spacing: 0) {
                            more.fixedSize().padding(.horizontal, -Space.s3)
                            Spacer(minLength: Space.s2)
                            sendButton
                        }
                    }
                    // Folded or sideways, Send answer stands right under the way in: that pill's own height leaves
                    // about 12 points under its words, the card's usual gap, where 8 more read loose (the Duo design
                    // climb's round 6).
                    VStack(alignment: .leading, spacing: duo == .upright ? Space.s2 : 0) {
                        more.padding(.leading, -Space.s3)
                        HStack { Spacer(minLength: 0); sendButton }
                    }
                }
            } else {
                HStack(spacing: Space.s2) {
                    more
                    Spacer(minLength: 0)
                    sendButton
                }
            }
        }
    }
    @ViewBuilder private var sendButton: some View {
        let button = Button("Send answer") { if let picked { send(picked) } }
            .buttonStyle(PillButtonStyle(kind: .primary, compact: true))
            .disabled(!enabled || picked == nil)
        if let sendID { button.accessibilityIdentifier(sendID) } else { button }
    }
}

/// A card's permission buttons: Deny, then Allow once, in the provider's own words, and Deny and Allow for a request with
/// no choices of its own. Each press hands over the choice and whether it allows; where it goes is the card's.
struct CardPermissionButtons: View {
    let request: AgentRequest
    let enabled: Bool
    let send: (_ choice: String, _ allows: Bool) -> Void
    var body: some View {
        if let choices = request.cardPermissionChoices {
            let ordered: [PermissionChoice] = choices.sorted { $0.kind == "deny" && $1.kind != "deny" }
            ForEach(ordered) { choice in
                let allows = choice.kind != "deny"
                Button(choice.label) { send(choice.id, allows) }
                    .buttonStyle(PillButtonStyle(kind: allows ? .primary : .soft, compact: true))
                    .disabled(!enabled)
            }
        } else if request.permissionChoices == nil {
            Button("Deny") { send("deny", false) }
                .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
                .disabled(!enabled)
            Button("Allow") { send("allow", true) }
                .buttonStyle(PillButtonStyle(kind: .primary, compact: true))
                .disabled(!enabled)
        }
    }
}

// MARK: - Working now

private func sameHostedThread(_ a: HostedThread, _ b: HostedThread) -> Bool {
    a.ref == b.ref && a.computer == b.computer && a.status == b.status && a.project == b.project
        && a.settled == b.settled && a.thread == b.thread
}

private func sameOptionalHostedThread(_ a: HostedThread?, _ b: HostedThread?) -> Bool {
    switch (a, b) {
    case (nil, nil): return true
    case let (x?, y?): return sameHostedThread(x, y)
    default: return false
    }
}

/// A thread at work: a breathing accent halo, how long it has been at it, and what it is doing.
/// Does not subscribe to `DetailStore` or `AppModel` directly so background working cards stay idle while an open
/// thread streams; only `WorkingCardLiveLine` subscribes to `DetailMetaStore` for running-step changes.
private struct WorkingCard: View, Equatable {
    @Environment(\.duoLayout) private var duo
    /// The height of the name's first line, which the light and the time centre on when they stand on its row.
    @ScaledMetric(relativeTo: .body) private var titleLine: CGFloat = TextScale.lead.size * 1.2
    let row: HostedThread
    /// The delegated thread whose work puts an otherwise idle row in Working now.
    var working: HostedThread? = nil
    /// What was said in the thread, when Threads' search found it only by that.
    var quote: ThreadWordQuote? = nil
    let watched: Bool
    let canWatch: Bool
    let shelf: AppModel.ShelfOffer?
    let setWatched: (Bool) -> Void
    let shelve: (AppModel.ShelfAction) -> Void
    static func == (a: Self, b: Self) -> Bool {
        a.watched == b.watched && a.canWatch == b.canWatch && a.shelf == b.shelf
            && a.quote == b.quote && sameHostedThread(a.row, b.row)
            && sameOptionalHostedThread(a.working, b.working)
    }
    private var state: ThreadState { ThreadState(row.thread) }
    private var displayState: ThreadState { state.workInProgress ? state : .working }
    private var runningSince: String? { row.thread.summary?.runningTurnStartedAt ?? working?.thread.summary?.runningTurnStartedAt }
    private var startedISO: String? { runningSince ?? row.thread.summary?.lastMessageAt }
    var body: some View {
        Group {
            if canWatch || shelf != nil {
                link.contextMenu {
                    if canWatch {
                        Button { setWatched(!watched) } label: {
                            Label(watched ? String(localized: "Stop watching", comment: "Context menu: Watcher stops watching this thread") : String(localized: "Watch", comment: "Context menu: Watcher keeps this thread going"), systemImage: watched ? "eye.slash" : "eye")
                        }
                    }
                    if let shelf {
                        shelfMenuButton(shelf.action, held: shelf.held) { shelve(shelf.action) }
                    }
                }
            } else {
                link
            }
        }
        .accessibilityLabel(spokenLabel)
        .accessibilityHint("Opens the thread")
        .accessibilityIdentifier("thread-\(row.id)")
    }
    @ViewBuilder private var link: some View {
        NavigationLink(value: ThreadRoute(ref: row.ref)) {
            VStack(alignment: .leading, spacing: 0) {
                if duo.sideways {
                    // Sideways, under a column already headed Working now, the card drops its Working line: the light
                    // starts the name's row and the time ends it (Zach's round 8 pick A, November 10, 2026).
                    HStack(alignment: .top, spacing: Space.s2) {
                        Light(tone: .accent, breathing: true).equatable().frame(height: titleLine)
                        CardTitle(title: row.thread.title).frame(maxWidth: .infinity, alignment: .leading)
                        ShortAge(iso: startedISO)
                            .frame(height: titleLine)
                    }
                } else {
                    HStack(spacing: Space.s2) {
                        Light(tone: .accent, breathing: true).equatable()
                        Text(displayState.words).font(.sotto(.caption, .semibold)).foregroundStyle(Palette.accentText)
                        Spacer(minLength: Space.s2)
                        if duo != .none {
                            ShortAge(iso: startedISO)
                        } else if let since = Words.date(runningSince) {
                            WorkingElapsedText(since: since).equatable()
                        } else if let iso = row.thread.summary?.lastMessageAt {
                            AgoText(iso: iso).equatable()
                        }
                    }
                    .frame(minHeight: 18)
                    CardTitle(title: row.thread.title)
                        .padding(.top, Space.s2)
                }
                if let quote {
                    SaidQuote(quote: quote, provider: Words.provider(row.thread.providerId)).padding(.top, Space.s1)
                }
                PlaceLine(providerID: row.thread.providerId, watched: watched,
                          text: duo != .none ? Words.placeWithoutProvider(row) : place)
                    .padding(.top, Space.s1)
                WorkingCardLiveLine(ref: row.ref, fallback: fallbackLine)
            }
            .padding(Space.s4)
            .frame(maxWidth: .infinity, alignment: .leading)
            .overlay(alignment: .bottom) { Runner().equatable() }
            .sottoCard(.working)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
    }
    private var place: String {
        let provider = Words.provider(row.thread.providerId)
        guard let project = row.project else {
            return String(localized: "\(provider) on \(row.computer)", comment: "First %@ is the agent's name, such as Codex; second is the computer's name.")
        }
        return String(localized: "\(provider) on \(row.computer) · \(project)",
                      comment: "First %@ is the agent's name, such as Codex; second is the computer's name; third is the project's name.")
    }
    /// The card as VoiceOver reads it.
    private var spokenLabel: String {
        let label = SaidQuote.heard("\(row.thread.title), \(displayState.words), \(place)", quote, provider: Words.provider(row.thread.providerId))
        return watched
            ? String(localized: "\(label), watched by Watcher", comment: "%@ is what VoiceOver reads of the thread before this: its title and where it runs.")
            : label
    }
    /// What the card says when no running step is loaded for this thread. On the Duo nothing when all it could say
    /// is that the agent works on its computer (`DuoWords.workingLine`).
    private var fallbackLine: String? {
        if state == .compacting { return String(localized: "Making room in the thread’s context.") }
        if state == .waiting { return String(localized: "A background command is still running.") }
        if row.thread.status != "running", !(row.thread.backgroundWork ?? []).isEmpty { return String(localized: "Background agents are still working.") }
        return DuoWords.workingLine(provider: Words.provider(row.thread.providerId), computer: row.computer, onDuo: duo != .none)
    }
}

/// Elapsed run time on a Working card; pauses its 1 Hz `TimelineView` while a pushed thread covers `ThreadsView`.
private struct WorkingElapsedText: View, Equatable {
    let since: Date
    @Environment(\.threadsListActive) private var active
    static func == (a: Self, b: Self) -> Bool { a.since == b.since }
    var body: some View {
        Group {
            if active {
                ElapsedText(since: since).equatable()
            } else {
                Text(Elapsed.words(Date().timeIntervalSince(since)))
            }
        }
        .font(.sotto(.caption, .semibold).monospacedDigit())
        .foregroundStyle(Palette.muted)
    }
}

/// Relative age ("4 min. ago") that advances every minute while `ThreadsView` is visible without redrawing its parent card.
private struct AgoText: View, Equatable {
    let iso: String
    @Environment(\.threadsListActive) private var active
    static func == (a: Self, b: Self) -> Bool { a.iso == b.iso }
    var body: some View {
        if active {
            TimelineView(.periodic(from: ThreadsClockAnchor.minute, by: 60)) { _ in
                label
            }
        } else {
            label
        }
    }
    @ViewBuilder private var label: some View {
        if let ago = Words.ago(iso) {
            Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
        }
    }
}

/// The step running now when this iPhone holds the thread's detail; watches `DetailMetaStore` so it updates only when
/// the running step changes and never on streaming message text.
private struct WorkingCardLiveLine: View {
    @EnvironmentObject var detailMetaStore: DetailMetaStore
    let ref: ThreadRef
    let fallback: String?
    var body: some View {
        if let line = detailMetaStore.runningStep.flatMap({ $0.ref == ref ? $0.line : nil }) ?? fallback {
            Text(line).font(.sotto(.small)).foregroundStyle(Palette.muted).lineLimit(2)
                .fixedSize(horizontal: false, vertical: true)
                .padding(.top, Space.s3)
        }
    }
}

// MARK: - Recent and settled

/// Quiet rows on one surface, for Recent and the settled shelf. Settled is top-anchored and may hold hundreds of rows,
/// so it lays out lazily when `lazy` is true.
private struct ThreadRowList: View {
    let rows: [HostedThread]
    let unread: Set<String>
    var watched: Set<String> = []
    /// On a card of their own; false for rows inside a card that holds more, such as Recent's with Settled under it.
    var carded = true
    var lazy = false
    /// What was said in a row's thread, when Threads' search found it only by that.
    var quote: (HostedThread) -> ThreadWordQuote? = { _ in nil }
    var canWatch: (HostedThread) -> Bool = { _ in false }
    var shelfOffer: (HostedThread) -> AppModel.ShelfOffer? = { _ in nil }
    var setWatched: (HostedThread, Bool) -> Void = { _, _ in }
    var shelve: (HostedThread, AppModel.ShelfAction) -> Void = { _, _ in }
    var body: some View {
        let _ = BenchProbe.body("ThreadRowList")
        let list = Group {
            if lazy {
                LazyVStack(spacing: 0) { content }
            } else {
                VStack(spacing: 0) { content }
            }
        }
        if carded { list.sottoCard(.plain) } else { list }
    }
    @ViewBuilder private var content: some View {
        ForEach(Array(rows.enumerated()), id: \.element.id) { index, row in
            if index > 0 {
                Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, Space.s4 + 20)
            }
            ThreadRow(row: row, unread: unread.contains(row.id), watched: watched.contains(row.id),
                      quote: quote(row), canWatch: canWatch(row), shelf: shelfOffer(row),
                      setWatched: { setWatched(row, $0) }, shelve: { shelve(row, $0) })
                .equatable()
        }
    }
}

/// A finished, failed or settled thread. One that finished while nothing showed it (ADR-0046) has an accent
/// light, a bold title and Just finished until it is opened here or on the desktop. A settled thread says neither
/// that nor Turn failed.
private struct ThreadRow: View, Equatable {
    let row: HostedThread
    let unread: Bool
    /// Watcher works with it: the owl follows its provider's logo.
    var watched = false
    /// What was said in the thread, when Threads' search found it only by that.
    var quote: ThreadWordQuote? = nil
    var canWatch = false
    var shelf: AppModel.ShelfOffer? = nil
    var setWatched: (Bool) -> Void = { _ in }
    var shelve: (AppModel.ShelfAction) -> Void = { _ in }
    @Environment(\.sottoDensity) private var density
    @Environment(\.duoLayout) private var duo
    @Environment(\.sottoTheme) private var theme
    static func == (a: Self, b: Self) -> Bool {
        a.unread == b.unread && a.watched == b.watched && a.canWatch == b.canWatch
            && a.shelf == b.shelf && a.quote == b.quote && sameHostedThread(a.row, b.row)
    }
    private var state: ThreadState { ThreadState(row.thread) }
    /// Settled is quiet: a settled thread whose last turn failed doesn't say so here.
    private var failed: Bool { row.failed }
    var body: some View {
        let _ = BenchProbe.body("ThreadRow")
        Group {
            if canWatch || shelf != nil {
                link.contextMenu {
                    if canWatch {
                        Button { setWatched(!watched) } label: {
                            Label(watched ? String(localized: "Stop watching", comment: "Context menu: Watcher stops watching this thread") : String(localized: "Watch", comment: "Context menu: Watcher keeps this thread going"), systemImage: watched ? "eye.slash" : "eye")
                        }
                    }
                    if let shelf {
                        shelfMenuButton(shelf.action, held: shelf.held) { shelve(shelf.action) }
                    }
                }
            } else {
                link
            }
        }
        .accessibilityLabel(watched ? String(localized: "\(label), watched by Watcher", comment: "%@ is what VoiceOver reads of the thread before this: its title and where it runs.") : label)
        .accessibilityHint("Opens the thread")
        .accessibilityIdentifier("thread-\(row.id)")
    }
    @ViewBuilder private var link: some View {
        NavigationLink(value: ThreadRoute(ref: row.ref)) {
            HStack(alignment: .top, spacing: Space.s3) {
                // These rows stand only in the unfolded Duo's columns, where a thread that just finished carries a check in
                // its light (Zach's pick A, November 9, 2026).
                Light(tone: unread ? .accent : failed ? .danger : .off, finished: unread).padding(.top, 6)
                // The name has the first line to itself and the second ends with the time, as the sidebar's rows do, so
                // neither the name nor the computer is cut beside it (Zach's pick B, November 9, 2026).
                VStack(alignment: .leading, spacing: 2) {
                    if duo.sideways {
                        // Held sideways the name fills its first line before it wraps, as the sidebar's do (the Duo
                        // design climb's round 6).
                        FilledLines(text: row.thread.title, weight: unread ? .bold : .semibold, color: theme.color(.ink), lines: 2)
                    } else {
                        Text(verbatim: row.thread.title).font(.sotto(.body, unread ? .bold : .semibold)).foregroundStyle(Palette.ink)
                            .lineLimit(2).fixedSize(horizontal: false, vertical: true)
                    }
                    if let quote { SaidQuote(quote: quote, provider: Words.provider(row.thread.providerId)) }
                    HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                        PlaceLine(providerID: row.thread.providerId, watched: watched, text: line,
                                  tone: failed ? Palette.dangerText : Palette.muted)
                        Spacer(minLength: 0)
                        if let iso = row.thread.summary?.runningTurnStartedAt ?? row.thread.summary?.lastMessageAt {
                            ShortAgoText(iso: iso).equatable()
                        }
                    }
                }
            }
            .padding(.horizontal, Space.s4)
            .padding(.vertical, Space.dense(Space.s3, density) + 2)
            .frame(maxWidth: .infinity, minHeight: 60, alignment: .leading)
            .failedEdge(failed)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
    }
    /// What the row says under its title: just finished, can't be reached, failed, or where it lives.
    private var line: String {
        if unread { return String(localized: "Just finished · \(row.computer)", comment: "%@ is the computer's name.") }
        // "Can't reach it · Studio Mac" was cut in the column; this says the same in one phrase (Zach's pick B, round 4).
        if !row.reachable { return String(localized: "Can’t reach \(row.computer)") }
        if failed { return "\(state.words) · \(row.computer)" }
        // The provider's mark stands for its name, as in the thread rows (Zach's pick B, November 9, 2026).
        return Words.placeWithoutProvider(row)
    }
    /// The row as VoiceOver reads it, with what was said in it when the search found it only by that.
    private var label: String { SaidQuote.heard(spoken, quote, provider: Words.provider(row.thread.providerId)) }
    /// The row's own words as VoiceOver reads them; a thread that finished out of sight says so right after its name.
    private var spoken: String {
        if unread {
            let place = Words.place(row)
            return String(localized: "\(row.thread.title), just finished, not opened yet, \(place)",
                          comment: "First %@ is the thread's title; second is where it runs: its agent, project and computer.")
        }
        if !row.reachable { return "\(row.thread.title), \(row.status.words), \(Words.place(row))" }
        if failed { return "\(row.thread.title), \(state.words), \(Words.place(row))" }
        return "\(row.thread.title), \(Words.place(row))"
    }
}

/// Short relative age ("2m", "3h") that advances every minute while `ThreadsView` is visible without redrawing its parent `Equatable` row.
private struct ShortAgoText: View, Equatable {
    let iso: String
    @Environment(\.threadsListActive) private var active
    static func == (a: Self, b: Self) -> Bool { a.iso == b.iso }
    var body: some View {
        if active {
            TimelineView(.periodic(from: ThreadsClockAnchor.minute, by: 60)) { _ in
                label
            }
        } else {
            label
        }
    }
    @ViewBuilder private var label: some View {
        if let ago = Words.agoShort(iso) {
            Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
        }
    }
}

private enum ThreadsClockAnchor {
    /// Shared minute boundary established at process launch so every row's periodic `TimelineView` aligns cleanly.
    static let minute = Date(timeIntervalSinceReferenceDate: floor(Date().timeIntervalSinceReferenceDate / 60) * 60)
}

private struct ThreadsListActiveKey: EnvironmentKey {
    static let defaultValue = true
}

private extension EnvironmentValues {
    var threadsListActive: Bool {
        get { self[ThreadsListActiveKey.self] }
        set { self[ThreadsListActiveKey.self] = newValue }
    }
}
