import SwiftUI
import UIKit
import SottoCore

/// Pairing until this iPhone holds a computer, then Threads, Computers and Settings. It watches only whether there is a
/// computer, so the model's other updates don't run it, nor the tabs under it (#2120).
struct RootView: View {
    @Environment(\.unwatchedModel) private var unwatchedModel
    private var model: AppModel { unwatchedModel! }
    @State private var revision = 0
    var body: some View {
        let _ = BenchProbe.body("RootView")
        let _ = revision
        // The whole screen, safe areas included, for Glass's backdrop on every page, pairing included.
        GeometryReader { frame in
            let insets = frame.safeAreaInsets
            Group { if model.computers.isEmpty { PairFlow() } else { MainTabs() } }
                .environment(\.sottoScreen, CGSize(width: frame.size.width + insets.leading + insets.trailing,
                                                    height: frame.size.height + insets.top + insets.bottom))
        }
        .modifier(ModelWatch(read: { $0.computers.isEmpty }, revision: $revision))
    }
}

/// The model, for a view that reads it without watching it, and watches only what it shows through `ModelWatch`.
private struct UnwatchedModelKey: EnvironmentKey { static let defaultValue: AppModel? = nil }
extension EnvironmentValues {
    var unwatchedModel: AppModel? {
        get { self[UnwatchedModelKey.self] }
        set { self[UnwatchedModelKey.self] = newValue }
    }
}

/// A view's watch on the model, kept to what it reads. `@EnvironmentObject` runs a view's body on every update to any
/// thread, a dozen times a second while a reply streams, and in some launches SwiftUI then runs the pages under it too,
/// past their equality: the held Threads list drew all its rows for nobody to see (#2120). Here `revision`, which the
/// view's body reads, moves only when `read` gives something new. A small view under it watches the model and compares,
/// in the same update as the change, so nothing it shows lands later than it did.
struct ModelWatch<Value: Equatable>: ViewModifier {
    let read: @MainActor (AppModel) -> Value
    @Binding var revision: Int
    func body(content: Content) -> some View {
        content.background { ModelReading(read: read, changed: { revision &+= 1 }).accessibilityHidden(true) }
    }
}

private struct ModelReading<Value: Equatable>: View {
    @EnvironmentObject var model: AppModel
    let read: @MainActor (AppModel) -> Value
    let changed: () -> Void
    var body: some View {
        Color.clear.onChange(of: read(model)) { changed() }
    }
}

/// The folded shelf shared by Threads and the sidebar. Searching shows its matching rows.
struct SnoozedSection<Row: View>: View {
    let groups: FocusThreads
    @ViewBuilder let row: (HostedThread) -> Row
    @State private var expanded = false
    var body: some View {
        if !groups.snoozed.isEmpty {
            DisclosureGroup(isExpanded: Binding(get: { expanded || groups.searching }, set: { expanded = $0 })) {
                ForEach(groups.snoozedProjects) { project in
                    Text(verbatim: project.title)
                        .font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
                        .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, Space.s3)
                    ForEach(project.rows) { row($0) }
                }
            } label: {
                HStack(spacing: Space.s2) {
                    Text("Snoozed", comment: "The heading over threads put aside until a time.")
                    Text("\(groups.snoozed.count)")
                }
                .font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted).frame(minHeight: 52)
            }
            .padding(.horizontal, Space.s3).padding(.top, Space.s5)
            .accessibilityIdentifier("snoozed-threads")
        }
    }
}

/// What `MainTabs` reads of the model as it draws: its badges, its tabs and rail, and what opens a page. A read added to
/// its body joins this, or the tabs don't follow it.
private struct MainTabsInputs: Equatable {
    var badge: Int
    var watcherHostID: String?
    var watcherTab: WatcherTabState
    var selected: ThreadRef?
    var railNested: ThreadRef?
    var adding: Bool
    var alertOpened: ThreadRef?
    var watcherAlertOpened: String?
    var shareOpened: ShareDestination?
    var owletsShown: Bool
    var owletsBadge: Int
    @MainActor init(_ model: AppModel) {
        badge = model.threadsBadge; watcherHostID = model.watcherHostID; watcherTab = model.watcherTab
        owletsShown = model.owletsShown; owletsBadge = model.owletsShown ? model.owletsBadge : 0
        selected = model.selected; railNested = model.railNested; adding = model.adding
        alertOpened = model.alertOpened; watcherAlertOpened = model.watcherAlertOpened; shareOpened = model.shareOpened
    }
}

/// The tabs: Threads, Owlets when a paired computer makes them (ADR-0213), Watcher when one runs it, Computers and Settings. The system's tab bar is hidden
/// for `TabsBar`, which sits on the page with no glass behind it (ADR-0051, amended).
struct MainTabs: View {
    @Environment(\.unwatchedModel) private var unwatchedModel
    private var model: AppModel { unwatchedModel! }
    /// Moves when what the tabs read of the model changes (`MainTabsInputs`).
    @State private var revision = 0
    @State private var tab = Tab.threads
    @State private var threadPath = NavigationPath()
    @State private var watcherPath = NavigationPath()
    @State private var owletPath = NavigationPath()
    /// New owlet, opened from the Duo's rail while the Owlets tab shows.
    @State private var creatingOwlet = false
    @State private var covered = Set<UUID>()
    @State private var keyboard = false
    /// Each tab's count of presses asking its first page to scroll to the top.
    @State private var tops: [Tab: Int] = [:]
    /// The sidebar brought over an upright unfolded Duo's page, by a thumb's drag or the rail's sidebar button.
    @State private var drawer = false
    /// Where a thumb has the upright sidebar while it drags it, read by the drawer alone so a drag redraws nothing else.
    @State private var pull = SidebarPull()
    /// Held sideways, the sidebar beside a page that isn't a thread: hidden until the rail's button or a drag brings it.
    @State private var sidebarElse = false
    /// New thread, opened from the Duo's rail.
    @State private var creating = false
    /// Where the Duo held sideways draws its own sheets, over the page (`DuoSheetLayer`). Held, not watched: only the
    /// layer redraws when a sheet comes or goes.
    @State private var sheetHost = DuoSheetHost()
    /// The Duo was last folded, on the Threads list, so unfolding it opens the list's top row (`openTopRow`).
    @State private var foldedOnList = false
    /// This window has been laid out as the Duo's, so its pages can keep clear of the upright rail (`clearOfUprightRail`).
    /// It never turns back: a page's layout must not change with it once it is showing.
    @State private var onDuo = false
    /// How much of the page shows: below one while a change that isn't a push or a pop fades it (`crossfade`, `fadeIn`).
    @State private var pageShown = 1.0
    enum Tab: Hashable { case threads, owlets, watcher, computers, settings }
    @Environment(\.horizontalSizeClass) private var width
    @Environment(\.verticalSizeClass) private var height
    @Environment(\.sottoGlass) private var glass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @AppStorage(PhonePreferenceKey.duoTabsSide) private var railSide = DuoTabsSide.right.rawValue
    @AppStorage(PhonePreferenceKey.duoSidebarHidden) private var sidebarHidden = false
    var body: some View {
        let _ = BenchProbe.body("MainTabs")
        let _ = revision
        GeometryReader { frame in
            let duo = duoLayout(frame.safeAreaInsets)
            tabs(duo: duo).environment(\.duoLayout, duo).environment(\.onDuo, onDuo || duo != .none)
        }
        .modifier(ModelWatch(read: { MainTabsInputs($0) }, revision: $revision))
    }
    /// Which of the iPhone Duo's screens this is (ADR-0151, amended). Its cover screen leaves a strip down its right
    /// edge, under the clock and battery, outside the safe area but inside the window, and unfolded and held sideways
    /// the clock keeps such a strip. An upright iPhone has no side insets, and one held sideways has two alike, so neither
    /// has a strip; a Max held sideways is regular width but compact height, which the Duo unfolded and upright is not.
    /// The app is always left to right, so a strip on the right is the trailing inset.
    private func duoLayout(_ insets: EdgeInsets) -> DuoLayout {
        let side = insets.trailing - insets.leading
        if width == .compact { return side >= 60 ? .folded(strip: insets.trailing) : .none }
        if abs(side) >= 60 { return .sideways(strip: max(insets.leading, insets.trailing), stripTrailing: side > 0) }
        return height == .regular ? .upright : .none
    }
    /// Where the tabs stand: along the bottom; as a rail in the Duo's strip, where the pages get the whole height; over
    /// the page's right edge on the unfolded Duo held upright, where the right thumb rests (Zach's pick, November 1, 2026);
    /// or, held sideways with the rail on the side away from the clock, in a column of the strip's width.
    /// Upright the pages run on under the rail to the screen's edge, each page's safe area ending where it starts
    /// (`clearOfUprightRail`), as they run on under the strip: in a column of its own beside them, the navigation views
    /// cut the page's wash at the rail's edge and left the rail on plain ground (Zach, November 10, 2026).
    private enum RailPlace: Equatable { case bottom, strip(trailing: Bool, width: CGFloat), over(width: CGFloat), column(leading: Bool, width: CGFloat) }
    private func railPlace(_ duo: DuoLayout) -> RailPlace {
        switch duo {
        case .none: return .bottom
        case .upright: return .over(width: DuoLayout.uprightRail)
        case .folded(let strip): return .strip(trailing: true, width: strip)
        case .sideways(let strip, let stripTrailing):
            let right = DuoTabsSide(rawValue: railSide) != .left
            return right == stripTrailing ? .strip(trailing: stripTrailing, width: strip) : .column(leading: !right, width: strip)
        }
    }
    /// A thread is open on the tab that shows.
    private var threadOpen: Bool {
        switch tab {
        case .threads: return !threadPath.isEmpty
        case .watcher: return !watcherPath.isEmpty
        case .owlets: return !owletPath.isEmpty
        case .computers, .settings: return false
        }
    }
    private func tabs(duo: DuoLayout) -> some View {
        let place = railPlace(duo)
        let opened = duo.sideways || duo == .upright
        let upright = duo == .upright
        // A thread and the keyboard cover the tabs, except on the unfolded Duo, where the rail stays in its place beside
        // the page (Zach's picks of October 30 and November 1, 2026): sideways it is the way out of a thread, and upright
        // it holds the sidebar and the tabs where the right thumb rests, so the keyboard draws over its foot rather than
        // taking it away.
        let shown = opened || threadRail(duo) || (!keyboard && covered.isEmpty)
        let sidebar = duo.sideways && sidebarShown
        let railOver: CGFloat = if case .over(let width) = place { width } else { 0 }
        // The bar sits under the pages rather than in their safe area, which a NavigationStack doesn't pass on to its
        // pages: they end above it, as they did above the system's.
        return HStack(spacing: 0) {
            if case .column(leading: true, width: let strip) = place { rail(shown, top: Space.s4, duo: duo).frame(width: strip) }
            if sidebar {
                // Held sideways, a thread's rail has no room for New thread, which moves to the sidebar's heading. Beside an
                // owlet the sidebar lists the owlets (Zach's pick A, November 21, 2026).
                Group {
                    if tab == .owlets { OwletSidebar(open: openFromSidebar, newOwlet: threadOpen).equatable() }
                    else { ThreadSidebar(open: openFromSidebar, newThread: threadOpen).equatable() }
                }
                    // With Reduce Motion it fades in on its own, so nothing of the page beside it moves.
                    .modifier(FadeOnAppear(enabled: reduceMotion))
                    .transition(reduceMotion ? .identity : .move(edge: .leading).combined(with: .opacity))
            }
            VStack(spacing: 0) {
                // The theme's ground stays behind the page as it fades in, so no other colour shows through.
                pages.opacity(pageShown).background { if glass == nil { PageGround().ignoresSafeArea().accessibilityHidden(true) } }
                if place == .bottom && covered.isEmpty && !keyboard {
                    TabsBar(tab: tabChoice, threadsBadge: model.threadsBadge, watcher: model.watcherHostID == nil ? nil : model.watcherTab,
                            owlets: model.owletsShown ? model.owletsBadge : nil, style: .bar, reselect: reselect)
                }
            }
            // Upright, the sidebar comes over the page from its left edge and stops at the rail, which stays in reach.
            .overlay {
                if upright && sidebarAvailable {
                    SidebarDrawer(shown: $drawer, pull: pull, owlets: tab == .owlets, open: openFromSidebar).equatable().padding(.trailing, railOver)
                }
            }
            // Upright it starts just under the status bar.
            .overlay(alignment: .trailing) { if railOver > 0 { rail(shown, top: Space.s3, duo: duo).frame(width: railOver) } }
            .anchorPreference(key: DuoPageFrame.self, value: .bounds) { $0 }
            if case .column(leading: false, width: let strip) = place {
                // Sideways, in a column of its own, it starts a step down from the top.
                rail(shown, top: Space.s4, duo: duo).frame(width: strip)
            }
        }
        // A thumb's drag moves the sidebar: upright it follows the thumb in and out from anywhere on a page; sideways a
        // drag right brings it beside the page and a drag left puts it away (Zach's picks, November 1, 2026).
        .background {
            if opened {
                SidebarSwipe(enabled: sidebarAvailable, follows: upright, shown: upright ? drawer : sidebarShown,
                             pull: pull, settle: { settleSidebar($0, upright: upright) })
                    .accessibilityHidden(true)
            }
        }
        .animation(reduceMotion ? nil : .easeInOut(duration: 0.25), value: sidebar)
        // Folding or unfolding the Duo reshapes the page into its new place rather than jumping there; with Reduce
        // Motion the page fades in instead (Zach, TestFlight build 45, point 6).
        .animation(reduceMotion ? nil : .spring(response: 0.48, dampingFraction: 0.9), value: duo)
        .overlay(alignment: .trailing) {
            if case .strip(trailing: true, width: let strip) = place {
                Group {
                    // Folded, an open thread's controls take the strip in place of its bar and the tabs (Zach's pick A),
                    // crossfading with them as the thread comes and goes.
                    if threadRail(duo) { FoldedThreadRail(ref: model.selected, clear: duo.clockClearance, back: popThread).equatable().transition(.opacity) }
                    else { rail(shown, top: duo.clockClearance, duo: duo).transition(.opacity) }
                }
                .animation(.easeInOut(duration: reduceMotion ? 0.2 : 0.25), value: threadRail(duo))
                .frame(width: strip).offset(x: strip)
            }
        }
        .overlay(alignment: .leading) {
            if case .strip(trailing: false, width: let strip) = place { rail(shown, top: duo.clockClearance, duo: duo).frame(width: strip).offset(x: -strip) }
        }
        // Behind the Duo's own sheet every glow goes out, so nothing under the scrim competes with it (Zach's pick B,
        // November 9, 2026, round 5).
        .modifier(GlowsOutBehindSheet(host: sheetHost))
        // Held sideways, a sheet stands over the page from the sidebar's edge to the rail (Zach's pick A, round 4).
        .overlayPreferenceValue(DuoPageFrame.self) { anchor in
            if duo.sideways, let anchor {
                GeometryReader { proxy in DuoSheetLayer(host: sheetHost, page: proxy[anchor]) }
            }
        }
        .duoSheet(isPresented: $creating, onDismiss: { model.newThreadClosed() }) {
            NewThreadSheet(opened: { ref in
                model.newThreadOpened(ref)
                tab = .threads
                threadPath = NavigationPath([ThreadRoute(ref: ref)])
            })
        }
        .duoSheet(isPresented: $creatingOwlet, onDismiss: { model.creationFeedback = nil }) {
            OwletSetupSheet(editing: nil, opened: { ref in
                tab = .owlets
                owletPath = NavigationPath([ThreadRoute(ref: ref)])
            })
        }
        .onChange(of: sidebarAvailable) { _, available in if !available { drawer = false } }
        .onChange(of: duo, initial: true) { before, now in
            if now != .none { onDuo = true }
            drawer = false
            if reduceMotion, before != now { fadeIn() }
            unfolded(to: now)
        }
        .onChange(of: threadPath) { _, path in if case .folded = duo { foldedOnList = path.isEmpty && tab == .threads } }
        .onChange(of: tab) { _, chosen in if case .folded = duo { foldedOnList = threadPath.isEmpty && chosen == .threads } }
        // The page's ground runs on under the Duo's strip and rail, so the rail stands on the page's own ground and the
        // page reaches every edge of the screen, with no band at the top (Zach, November 1, 2026). Under Glass the
        // backdrop reaches every edge on any iPhone. Any other iPhone has its pages' own ground and no second one.
        .background { if glass != nil || duo != .none { PageGround().ignoresSafeArea().accessibilityHidden(true) } }
        .environment(\.tabsCovered, $covered)
        // The bar goes under the keyboard, as the system's did; a hardware keyboard's slim bar leaves it.
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)) { note in
            keyboard = ((note.userInfo?[UIResponder.keyboardFrameEndUserInfoKey] as? CGRect)?.height ?? 0) > 120
        }
        .onReceive(NotificationCenter.default.publisher(for: UIResponder.keyboardWillHideNotification)) { _ in keyboard = false }
        .sheet(isPresented: Binding(get: { model.adding }, set: { model.adding = $0 }), onDismiss: { model.closeAdding() }) { AddComputerSheet() }
        // A tapped alert opens its thread on Threads (ADR-0051), and Watcher's own opens the Watcher tab.
        .onChange(of: model.alertOpened) { _, ref in openAlerted(ref) }
        .onChange(of: model.watcherAlertOpened) { _, hostID in openWatcher(hostID) }
        // Something shared to Sotto opens where it went: Watcher, or Threads, whose new thread's sheet takes it (ADR-0157).
        .onChange(of: model.shareOpened) { _, destination in openShared(destination) }
        .onAppear {
            openAlerted(model.alertOpened); openWatcher(model.watcherAlertOpened); openShared(model.shareOpened)
            #if DEBUG
            openForCapture()
            #endif
        }
        // A confirmation belongs to the page that showed it (ADR-0051): another tab or page clears it.
        .onChange(of: tab) { model.pageLeft() }
        .onChange(of: threadPath) { model.pageLeft() }
        .onChange(of: watcherPath) { model.pageLeft() }
        .onChange(of: owletPath) { model.pageLeft() }
        // A computer that stops making owlets, with none of them left, takes the Owlets tab with it.
        .onChange(of: model.owletsShown) { _, shown in
            if !shown, tab == .owlets { tab = .threads; owletPath = NavigationPath() }
        }
        // A computer that stops offering Watcher takes its tab with it.
        .onChange(of: model.watcherHostID) { _, hostID in
            if hostID == nil, tab == .watcher { tab = .threads; watcherPath = NavigationPath() }
        }
        .environment(\.duoSheetHost, duo.sideways ? sheetHost : nil)
    }
    /// The sidebar has a page to stand beside: every page but the Threads list, which is the same list.
    private var sidebarAvailable: Bool { !(tab == .threads && threadPath.isEmpty) && !(tab == .owlets && owletPath.isEmpty) }
    /// Whether the sidebar shows held sideways: beside a thread unless the user hid it there, beside another page only
    /// once they bring it.
    private var sidebarShown: Bool {
        guard sidebarAvailable else { return false }
        return threadOpen ? !sidebarHidden : sidebarElse
    }
    /// The rail's sidebar button and a drag both land here: upright the sidebar comes over the page or goes, sideways it
    /// stands beside the page or goes.
    private func settleSidebar(_ show: Bool, upright: Bool) {
        guard sidebarAvailable || !show else { return }
        let motion: Animation = reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.3, dampingFraction: 0.9)
        withAnimation(motion) {
            if upright { drawer = show } else if threadOpen { sidebarHidden = !show } else { sidebarElse = show }
        }
    }
    /// The rail: on the unfolded Duo the sidebar's button, then New thread, under the clock and battery and apart from
    /// the tabs, on every tab; and the tabs in one pill at the foot, where the thumb rests (Zach's picks, October 30 and
    /// November 1, 2026). In the Duo's strip the page beside it, wash and all, shows under it and the strip reads as the
    /// page's own (ADR-0151, amended). Beside an open thread, which has no bar there, the rail carries the thread's own
    /// pill over the tabs and, upright, its Back (Zach's picks, November 3, 2026). Held sideways the strip is 635 points
    /// tall and the clock takes the first 124, so two whole pills fit only with New thread gone and tighter gaps.
    /// There a delegated thread's Back takes the sidebar button's place, and a drag still moves the sidebar.
    @ViewBuilder private func rail(_ shown: Bool, top: CGFloat, duo: DuoLayout) -> some View {
        if shown {
            let beside = threadOpen && (duo.sideways || duo == .upright)
            let tight = beside && duo.sideways
            let nestedBack = tight && model.railNested != nil
            VStack(spacing: tight ? Space.s1 : Space.s3) {
                if beside && (duo == .upright || nestedBack) { RailBackButton(back: popThread) }
                if (duo.sideways || duo == .upright) && !nestedBack { sidebarButton(upright: duo == .upright) }
                if !tight { newThread }
                Spacer(minLength: tight ? 0 : Space.s3)
                if beside, let ref = model.selected {
                    ThreadRailPill(ref: ref)
                    // Held sideways the thread's pill stands as far under the sidebar's button as over the tabs, where
                    // it sat 4 points over them (the Duo design climb's round 6).
                    if tight { Spacer(minLength: 0) }
                }
                // Held sideways, the tabs step away while the keyboard is up, where they showed through its corner, and
                // come back when it goes (Zach's pick A, November 9, 2026, round 5). The thread's pill above them stays.
                let underKeyboard = keyboard && duo.sideways
                TabsBar(tab: tabChoice, threadsBadge: model.threadsBadge, watcher: model.watcherHostID == nil ? nil : model.watcherTab,
                        owlets: model.owletsShown ? model.owletsBadge : nil, style: .rail, reselect: reselect)
                    .opacity(underKeyboard ? 0 : 1)
                    .allowsHitTesting(!underKeyboard)
                    .accessibilityHidden(underKeyboard)
                    .animation(.easeInOut(duration: 0.2), value: underKeyboard)
            }
            .padding(.top, top)
            .padding(.bottom, Space.s5)
            // No lower limit on the height: with the keyboard up, a rail taller than the page would rise past the clock.
            .frame(maxWidth: .infinity, minHeight: 0, maxHeight: .infinity)
            .ignoresSafeArea(.keyboard)
        } else {
            Color.clear
        }
    }
    /// Shows or hides the threads' sidebar, as a drag does. On the Threads list the list is the page, so it rests there.
    private func sidebarButton(upright: Bool) -> some View {
        let showing = upright ? drawer : sidebarShown
        return Button { settleSidebar(!showing, upright: upright) } label: { Image(systemName: "sidebar.left") }
            .buttonStyle(GlassCircleStyle(flatOnDuo: true))
            .disabled(!sidebarAvailable)
            .accessibilityLabel(showing ? String(localized: "Hide the threads", comment: "Hides the list of threads beside the open thread on the iPhone Duo unfolded")
                                : String(localized: "Show the threads", comment: "Shows the list of threads beside the open thread on the iPhone Duo unfolded"))
            .accessibilityIdentifier("duo-sidebar")
    }
    /// Unfolding the Duo from the Threads list and holding it sideways opens the list's top row beside the sidebar, marked
    /// there, as if it were tapped: Needs you first, then Working now, then Recent, so a question waiting rises as its
    /// sheet (Zach, TestFlight build 45). Upright keeps the list. The window can pass through other sizes as the Duo
    /// opens, so the fold is remembered until it lands.
    private func unfolded(to now: DuoLayout) {
        switch now {
        case .folded: foldedOnList = tab == .threads && threadPath.isEmpty
        case .sideways:
            if foldedOnList, tab == .threads, threadPath.isEmpty { openTopRow() }
            foldedOnList = false
        case .upright: foldedOnList = false
        case .none: break
        }
    }
    /// The top row of the list as shown, search and all, opened as a press on it opens it: a delegated thread that asks opens
    /// over the one that delegated. A search that finds nothing opens nothing.
    private func openTopRow() {
        let groups = model.focusThreads(show: model.show, query: model.listQuery)
        guard let row = groups.questions.first ?? groups.working.first ?? groups.recent.first else { return }
        var routes = [ThreadRoute(ref: row.ref)]
        let asking = groups.asking(row)
        if asking.ref != row.ref { routes.append(ThreadRoute(ref: asking.ref)) }
        // It comes in with the unfolding, beside the sidebar sliding in, rather than pushing across the new screen.
        quietly { threadPath = NavigationPath(routes) }
        fadeIn()
    }
    /// Whether the folded Duo's strip holds an open thread's controls rather than the tabs.
    private func threadRail(_ duo: DuoLayout) -> Bool {
        if case .folded = duo { return threadOpen } else { return false }
    }
    /// Back from the thread rail: the thread showing goes back itself, since a delegated thread opened from Agents
    /// sits on its page rather than on the tab's path. With no thread read yet, the tab's path goes back one.
    private func popThread() {
        if let ref = model.selected { model.railAsked = RailAsk(ref: ref, action: .back); return }
        if tab == .watcher, !watcherPath.isEmpty { watcherPath.removeLast() }
        else if tab == .owlets, !owletPath.isEmpty { owletPath.removeLast() }
        else if !threadPath.isEmpty { threadPath.removeLast() }
    }
    /// New thread on the Duo's rail or row, the round button the Threads page heading has on every other iPhone; New owlet
    /// while the Owlets tab shows, as its heading has it on every other iPhone.
    @ViewBuilder private var newThread: some View {
        if tab == .owlets {
            Button { creatingOwlet = true } label: { Image(systemName: "plus") }
                .buttonStyle(GlassCircleStyle())
                .accessibilityLabel("New owlet")
                .accessibilityIdentifier("new-owlet")
        } else {
            Button { creating = true } label: { Image(systemName: "plus") }
                .buttonStyle(GlassCircleStyle())
                .accessibilityLabel("New thread")
                .accessibilityIdentifier("new-thread")
        }
    }
    private var pages: some View {
        TabView(selection: $tab) {
            NavigationStack(path: $threadPath) {
                ThreadsView(open: { ref in threadPath.append(ThreadRoute(ref: ref)) }).equatable().clearOfUprightRail().threadDestination()
            }
                .environment(\.pageTop, tops[.threads, default: 0])
                .toolbar(.hidden, for: .tabBar)
                .tag(Tab.threads)
            // The Owlets tab, after Threads (Zach's pick A, November 21, 2026), only while a computer makes owlets or one
            // this iPhone reads still lists one.
            if model.owletsShown {
                NavigationStack(path: $owletPath) {
                    OwletsView(open: { ref in owletPath.append(ThreadRoute(ref: ref)) }).equatable().clearOfUprightRail().threadDestination()
                }
                    .environment(\.pageTop, tops[.owlets, default: 0])
                    .toolbar(.hidden, for: .tabBar)
                    .tag(Tab.owlets)
            }
            // Watcher's tab (1B), only for a computer that runs Watcher and shows it to this iPhone.
            if let hostID = model.watcherHostID {
                NavigationStack(path: $watcherPath) { WatcherView(hostID: hostID).clearOfUprightRail().threadDestination() }
                    .environment(\.pageTop, tops[.watcher, default: 0])
                    .toolbar(.hidden, for: .tabBar)
                    .tag(Tab.watcher)
            }
            NavigationStack { ComputersView().clearOfUprightRail() }
                .environment(\.pageTop, tops[.computers, default: 0])
                .toolbar(.hidden, for: .tabBar)
                .tag(Tab.computers)
            NavigationStack { SettingsView().clearOfUprightRail() }
                .environment(\.pageTop, tops[.settings, default: 0])
                .toolbar(.hidden, for: .tabBar)
                .tag(Tab.settings)
        }
    }
    /// A page change that isn't a push or a pop, as the prototype draws it (Zach, TestFlight build 45, point 6): the page
    /// fades out to the theme's ground, changes with nothing moving, and fades in, in about a quarter of a second, a little
    /// slower with Reduce Motion. A push and a pop stay iOS's own, with its swipe back, and with Reduce Motion they follow
    /// iOS's Prefer Cross-Fade Transitions. Another tab and another thread from the sidebar go this way.
    private func crossfade(_ change: @escaping () -> Void) {
        withAnimation(.easeIn(duration: reduceMotion ? 0.12 : 0.08)) { pageShown = 0 } completion: {
            quietly(change)
            withAnimation(.easeOut(duration: reduceMotion ? 0.2 : 0.14)) { pageShown = 1 }
        }
    }
    /// The page fades in where it already stands, for a change the window made, such as the Duo unfolding onto the list's
    /// top row, or folding with Reduce Motion.
    private func fadeIn() {
        quietly { pageShown = 0 }
        // The next turn of the run loop, so the page draws clear before it fades in.
        DispatchQueue.main.async { withAnimation(.easeOut(duration: reduceMotion ? 0.2 : 0.16)) { pageShown = 1 } }
    }
    /// Changes something with nothing moving.
    private func quietly(_ change: () -> Void) {
        var still = Transaction()
        still.disablesAnimations = true
        withTransaction(still, change)
    }
    /// The tab the tabs choose: another one crossfades in.
    private var tabChoice: Binding<Tab> {
        Binding(get: { tab }, set: { chosen in
            guard chosen != tab else { return }
            crossfade { tab = chosen }
        })
    }
    /// A thread chosen in the sidebar opens in place of the one showing, on the tab that shows it, with a quick fade
    /// rather than a push: the sidebar stays where it is.
    private func openFromSidebar(_ ref: ThreadRef) {
        drawer = false
        guard ref != model.selected else { return }
        crossfade {
            if tab == .watcher, !watcherPath.isEmpty {
                watcherPath.removeLast()
                watcherPath.append(ThreadRoute(ref: ref))
            } else if tab == .owlets {
                owletPath = NavigationPath([ThreadRoute(ref: ref)])
            } else {
                tab = .threads
                threadPath = NavigationPath([ThreadRoute(ref: ref)])
            }
        }
    }
    #if DEBUG
    /// Captures of the UI fixture open a page at launch: `--ui-open-thread <id>` opens one of the laptop's threads, and
    /// `--ui-open-watcher` the Watcher tab and `--ui-open-settings` Settings.
    private func openForCapture() {
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "--ui-open-thread"), index + 1 < arguments.count {
            threadPath = NavigationPath([ThreadRoute(ref: ThreadRef(hostID: "11111111-1111-4111-8111-111111111111", threadID: arguments[index + 1]))])
        }
        if arguments.contains("--ui-open-watcher"), model.watcherHostID != nil { tab = .watcher }
        // `--ui-open-owlets` the Owlets tab, and `--ui-open-owlet <id>` one of the laptop's owlets on it.
        if arguments.contains("--ui-open-owlets"), model.owletsShown { tab = .owlets }
        if let index = arguments.firstIndex(of: "--ui-open-owlet"), index + 1 < arguments.count, model.owletsShown {
            tab = .owlets
            owletPath = NavigationPath([ThreadRoute(ref: ThreadRef(hostID: "11111111-1111-4111-8111-111111111111", threadID: arguments[index + 1]))])
        }
        if arguments.contains("--ui-open-settings") { tab = .settings }
        // `--ui-orientation portrait|landscapeLeft|landscapeRight` turns the window, to capture the unfolded Duo upright
        // and sideways; `--ui-open-sidebar` then brings an upright thread's sidebar over it, once the turn has settled.
        if let index = arguments.firstIndex(of: "--ui-orientation"), index + 1 < arguments.count,
           let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first {
            let turns: [String: UIInterfaceOrientationMask] = ["portrait": .portrait, "landscapeLeft": .landscapeLeft, "landscapeRight": .landscapeRight]
            if let mask = turns[arguments[index + 1]] { scene.requestGeometryUpdate(.iOS(interfaceOrientations: mask)) }
        }
        if arguments.contains("--ui-open-sidebar") { DispatchQueue.main.asyncAfter(deadline: .now() + 2) { drawer = true } }
    }
    #endif
    /// A press on the tab already chosen goes back to its first page, as the system's tab bar did; a press with the
    /// first page showing scrolls it to its top.
    private func reselect(_ chosen: Tab) {
        switch chosen {
        case .threads where !threadPath.isEmpty: threadPath = NavigationPath()
        case .watcher where !watcherPath.isEmpty: watcherPath = NavigationPath()
        case .owlets where !owletPath.isEmpty: owletPath = NavigationPath()
        default: tops[chosen, default: 0] += 1
        }
    }
    private func openAlerted(_ ref: ThreadRef?) {
        guard let ref else { return }
        model.alertOpened = nil
        tab = .threads
        threadPath = NavigationPath([ThreadRoute(ref: ref)])
    }
    private func openShared(_ destination: ShareDestination?) {
        switch destination {
        case .watcher?:
            model.shareOpened = nil
            guard model.watcherHostID != nil else { return }
            tab = .watcher; watcherPath = NavigationPath()
        case .newThread?:
            tab = .threads; threadPath = NavigationPath()
        case nil: return
        }
    }
    private func openWatcher(_ hostID: String?) {
        guard hostID != nil else { return }
        model.watcherAlertOpened = nil
        guard model.watcherHostID != nil else { return }
        tab = .watcher
        watcherPath = NavigationPath()
    }
}

/// The tabs' bar: icons and names straight on the canvas, the chosen tab in the accent, with no shape behind them. Under
/// Glass they float on a capsule of Liquid Glass instead. On the iPhone Duo they are a rail of icons alone in one rounded
/// pill, the chosen one filled on a round tile of the accent (Zach's picks of October 30 and November 1, 2026): every
/// icon one optical size and weight in the same 50-point tile, the owl drawn a little smaller since it is solid where
/// the system's symbols are lines. Watcher's owl carries a dot while Watcher works, and its badge counts what needs the
/// user that only Watcher's page shows; VoiceOver reads both after its name ("Working, 1 needs you").
struct TabsBar: View {
    @Binding var tab: MainTabs.Tab
    let threadsBadge: Int
    let watcher: WatcherTabState?
    /// The Owlets tab's badge, the owlets waiting on the user, or nil while no computer makes owlets.
    var owlets: Int? = nil
    /// The bar along the bottom of every other iPhone, or the Duo's pill of icons down its rail.
    enum Style { case bar, rail }
    var style = Style.bar
    /// A press on the tab already chosen.
    var reselect: (MainTabs.Tab) -> Void = { _ in }
    /// A tab's icon: one of the system's symbols, or an image of Sotto's own, the owl.
    enum Icon {
        /// The owlet mark, drawn rather than an image; the large content viewer shows the system's bird for it.
        case symbol(String), asset(String), owlet
        var image: Image {
            switch self {
            case .symbol(let name): return Image(systemName: name)
            case .asset(let name): return Image(name)
            case .owlet: return Image(systemName: "bird")
            }
        }
        var isSymbol: Bool { if case .symbol = self { return true } else { return false } }
    }
    private var rail: Bool { style == .rail }
    var body: some View {
        let layout = rail ? AnyLayout(VStackLayout(spacing: DuoRailMetrics.tileGap)) : AnyLayout(HStackLayout(spacing: 0))
        layout {
            item(.threads, .symbol("bubble.left"), Text("Threads"), badge: threadsBadge, spoken: threadsBadge > 0 ? "\(threadsBadge)" : "")
            if let owlets {
                item(.owlets, .owlet, Text("Owlets"), badge: owlets, spoken: owlets > 0 ? "\(owlets)" : "")
            }
            if let watcher {
                item(.watcher, .asset(watcher.working ? "WatcherTabWorking" : "WatcherTab"), Text("Watcher"), badge: watcher.needs, spoken: watcher.spoken)
            }
            item(.computers, .symbol("desktopcomputer"), Text("Computers"), badge: 0, spoken: "")
            item(.settings, .symbol("slider.horizontal.3"), Text("Settings"), badge: 0, spoken: "")
        }
        .padding(rail ? .all : .horizontal, rail ? DuoRailMetrics.pillInset : Space.s2)
        .padding(.top, rail ? 0 : Space.s1)
        .background { if rail { DuoRailPillGround().accessibilityHidden(true) } }
        // The names stay at the size the system's tab bar keeps; at the accessibility sizes a long press shows the
        // large content viewer instead. Grown with the text, four names ran together on a small iPhone.
        .dynamicTypeSize(...DynamicTypeSize.large)
        .modifier(TabsGlass(shown: !rail))
        // The bar stands on the page's ground; the rail's pill has its own.
        .background { if !rail { PageGround().ignoresSafeArea().accessibilityHidden(true) } }
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isTabBar)
        .accessibilityIdentifier("tabs")
    }
    @ViewBuilder private func glyph(_ icon: Icon, chosen: Bool) -> some View {
        if case .owlet = icon {
            // The owlets' own mark, drawn in lines at the size of the system's symbols beside it, as the owl is.
            OwletMark(threadID: "", size: rail ? DuoRailMetrics.owl : 24, plain: true)
                .frame(width: rail ? DuoRailMetrics.icon : 24, height: rail ? DuoRailMetrics.icon : 24)
        } else if rail && icon.isSymbol {
            // Drawn as type rather than stretched to a box, so every symbol keeps the system's own margins and weight.
            icon.image.font(.system(size: DuoRailMetrics.symbol, weight: .medium))
                .symbolVariant(chosen ? .fill : .none)
                .frame(width: DuoRailMetrics.icon, height: DuoRailMetrics.icon)
        } else {
            let size: CGFloat = rail ? DuoRailMetrics.owl : 24
            icon.image.renderingMode(.template).resizable().scaledToFit()
                .frame(width: size, height: size)
                .frame(width: rail ? DuoRailMetrics.icon : 24, height: rail ? DuoRailMetrics.icon : 24)
        }
    }
    private func item(_ id: MainTabs.Tab, _ icon: Icon, _ title: Text, badge: Int, spoken: String) -> some View {
        let chosen = tab == id
        return Button { if chosen { reselect(id) } else { tab = id } } label: {
            VStack(spacing: 3) {
                glyph(icon, chosen: chosen)
                    .overlay(alignment: .topTrailing) {
                        if badge > 0 { DuoRailBadge(count: badge) }
                    }
                if !rail { title.font(.sotto(.caption, .medium)).lineLimit(1).minimumScaleFactor(0.8) }
            }
            .foregroundStyle(chosen ? Palette.accentText : Palette.muted)
            .frame(width: rail ? DuoRailMetrics.tile : nil, height: rail ? DuoRailMetrics.tile : nil)
            .background { if rail && chosen { Circle().fill(ThemeRole(.accentSurface)) } }
            .frame(maxWidth: rail ? nil : .infinity, minHeight: 44)
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(title)
        .accessibilityValue(Text(verbatim: spoken))
        .accessibilityAddTraits(chosen ? [.isButton, .isSelected] : .isButton)
        .accessibilityShowsLargeContentViewer { Label { title } icon: { icon.image.renderingMode(.template) } }
        .accessibilityIdentifier("tab-\(id)")
    }
}

/// The Duo rail's measures (Zach's pick, November 1, 2026): a pill of 50-point tiles, each icon in a 28-point frame, the
/// system's symbols drawn as 21-point type and the solid owl at 23 points so its ink matches theirs.
enum DuoRailMetrics {
    static let tile: CGFloat = 50
    static let tileGap: CGFloat = 2
    static let pillInset: CGFloat = 5
    static let icon: CGFloat = 28
    static let symbol: CGFloat = 21
    static let owl: CGFloat = 23
}

/// The rounded pill behind a row of the rail's tiles: the tabs, or a thread's controls.
struct DuoRailPillGround: View {
    var body: some View {
        Capsule().fill(Palette.surface).overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1))
    }
}

/// A count on one of the rail's tiles, overhanging its icon's corner. The warning colour means the user is needed; a
/// count that only counts, such as a thread's agents, is quiet.
struct DuoRailBadge: View {
    let count: Int
    var warning = true
    @Environment(\.colorScheme) private var colorScheme
    var body: some View {
        Text(verbatim: "\(count)").font(.sotto(.caption, .semibold)).monospacedDigit()
            .foregroundStyle(warning ? Palette.canvas : Palette.ink)
            .environment(\.colorScheme, warning ? .dark : colorScheme)
            .padding(.horizontal, 5).frame(minWidth: 18, minHeight: 18)
            .background {
                if warning { Capsule().fill(Palette.warning) }
                else { Capsule().fill(Palette.surface).overlay(Capsule().strokeBorder(Palette.hairline, lineWidth: 1)) }
            }
            .offset(x: 12, y: -6)
    }
}

// The capsule of Liquid Glass the bottom bar floats on under Glass, on iOS 26 and later. The Duo's icons have none.
private struct TabsGlass: ViewModifier {
    let shown: Bool
    @Environment(\.sottoGlass) private var glass
    @ViewBuilder func body(content: Content) -> some View {
        if shown, glass != nil, #available(iOS 26, *) {
            content
                .padding(.bottom, Space.s1)
                .glassEffect(.regular, in: Capsule())
                .padding(.horizontal, Space.s3)
        } else {
            content
        }
    }
}

/// How many times a tab's first page has been asked to scroll to its top, by a press on its tab while it shows. Set for
/// each tab's stack by `MainTabs`; `SheetPage` scrolls whenever it changes.
private struct PageTopKey: EnvironmentKey { static let defaultValue = 0 }
extension EnvironmentValues {
    var pageTop: Int {
        get { self[PageTopKey.self] }
        set { self[PageTopKey.self] = newValue }
    }
}

/// The open threads covering the tabs' bar. A thread joins while it is on screen and leaves when it goes, a press
/// on another tab included, so the bar shows wherever no thread is open.
private struct TabsCoveredKey: EnvironmentKey { static let defaultValue: Binding<Set<UUID>> = .constant([]) }
extension EnvironmentValues {
    var tabsCovered: Binding<Set<UUID>> {
        get { self[TabsCoveredKey.self] }
        set { self[TabsCoveredKey.self] = newValue }
    }
}
private struct CoversTabs: ViewModifier {
    @Environment(\.tabsCovered) private var covered
    @State private var id = UUID()
    func body(content: Content) -> some View {
        content
            .onAppear { covered.wrappedValue.insert(id) }
            .onDisappear { covered.wrappedValue.remove(id) }
    }
}
extension View {
    /// Hides the tabs' bar while this view is on screen, as a thread does.
    func coversTabs() -> some View { modifier(CoversTabs()) }
}

/// Fades a view in when it first shows, while `enabled`: the sidebar with Reduce Motion, which then neither slides nor
/// moves the page beside it.
private struct FadeOnAppear: ViewModifier {
    let enabled: Bool
    @State private var shown = false
    func body(content: Content) -> some View {
        content
            .opacity(!enabled || shown ? 1 : 0)
            .onAppear { if enabled { withAnimation(.easeOut(duration: 0.2)) { shown = true } } }
    }
}

/// Coalesces rapid streaming scroll requests within a short window (~65 ms) without dropping the final scroll.
/// Shared by a thread's conversation and Watcher's conversation so 20 Hz text chunks never thrash scroll layout.
final class StreamScrollCoalescer {
    private let interval: CFTimeInterval
    private var lastScroll: CFTimeInterval = 0
    private var pending = false

    init(interval: CFTimeInterval = 0.065) { self.interval = interval }

    func reset() { pending = false }

    /// Returns `true` when the caller may scroll immediately (recording the window start). Otherwise schedules one
    /// trailing pass at the end of the current window and returns `false`; `trailing` returns `true` if it scrolled.
    @MainActor func beginOrSchedule(_ trailing: @escaping @MainActor () -> Bool) -> Bool {
        let now = CACurrentMediaTime()
        let elapsed = now - lastScroll
        if elapsed < interval {
            guard !pending else { return false }
            pending = true
            let delayNs = UInt64(max(10_000_000, (interval - elapsed) * 1_000_000_000))
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: delayNs)
                guard let self, self.pending else { return }
                self.pending = false
                if trailing() { self.lastScroll = CACurrentMediaTime() }
            }
            return false
        }
        lastScroll = now
        pending = false
        return true
    }
}

/// A thread, named with its computer: two computers can hold the same thread ID.
struct ThreadRoute: Hashable { let ref: ThreadRef }
extension View {
    func threadDestination() -> some View {
        navigationDestination(for: ThreadRoute.self) { ThreadView(ref: $0.ref).clearOfUprightRail() }
    }
    /// Upright on the unfolded Duo, ends the page's safe area at the rail standing over its right edge, so content keeps
    /// clear of the rail while the ground and wash run on under it, as they do under the strip folded and sideways. A
    /// safe area set around the tabs doesn't reach the pages inside their navigation stacks, so each page and each page
    /// pushed onto one sets it itself.
    ///
    /// Anywhere but the Duo the page is left as it is. A safe area padding, even of nothing, laid a thread out again with
    /// every word of a streaming reply, which measured each new paragraph three times (#2613). On the Duo the padding stays
    /// on in every posture, so turning it keeps an open thread's page rather than making it again.
    func clearOfUprightRail() -> some View { modifier(ClearOfUprightRail()) }
}
private struct ClearOfUprightRail: ViewModifier {
    @Environment(\.duoLayout) private var duo
    @Environment(\.onDuo) private var onDuo
    @ViewBuilder func body(content: Content) -> some View {
        if onDuo {
            content.safeAreaPadding(.trailing, duo == .upright ? DuoLayout.uprightRail : 0)
        } else {
            content
        }
    }
}

// MARK: - The iPhone Duo

/// Which of the iPhone Duo's screens the app fills, as `MainTabs` reads it from the window (ADR-0151, amended). Every
/// other iPhone is `.none`.
enum DuoLayout: Equatable {
    case none
    /// The cover screen: the tabs stand in the strip down its right edge.
    case folded(strip: CGFloat)
    /// Unfolded and held sideways: the clock's strip runs down one edge, the right one when `stripTrailing`.
    case sideways(strip: CGFloat, stripTrailing: Bool)
    /// Unfolded and held upright: the rail stands in a column down the right edge, `uprightRail` wide.
    case upright
    var sideways: Bool { if case .sideways = self { return true } else { return false } }
    var isFolded: Bool { if case .folded = self { return true } else { return false } }
    /// How wide the upright rail's column is: room for the tabs' pill and the round buttons, with a margin each side.
    static let uprightRail: CGFloat = 80
    /// With a Live Activity above the folded Duo's clock, the battery and signal dots can reach 198 points
    /// down the cover screen. Leave room below them for the first button.
    var clockClearance: CGFloat { isFolded ? 216 : 124 }
    /// How wide the strip is on each side of the window, where a page that reaches it carries its ground on under it.
    var strip: (leading: CGFloat, trailing: CGFloat) {
        switch self {
        case .folded(let strip): return (0, strip)
        case .sideways(let strip, let trailing): return trailing ? (0, strip) : (strip, 0)
        // Upright the rail's column is the app's own, not the system's, but the page's ground runs on under it the same.
        case .upright: return (0, Self.uprightRail)
        case .none: return (0, 0)
        }
    }
}
extension DuoLayout {
    /// Folded, how far the clock's strip reaches into a sheet from the sheet's right edge: the strip's width less the
    /// sheet's own margin from the screen's edge, taken from its left margin, `sheetLeft`, since iOS stands a sheet in
    /// the middle. A folded sheet's short header ends this far in, on the strip's left edge, so its title row, step bar
    /// and dividers end on one edge beside the clock (Zach's round 8 pick A, November 10, 2026). Nothing elsewhere.
    func stripReach(sheetLeft: CGFloat) -> CGFloat {
        if case .folded(let strip) = self { return max(0, strip - max(0, sheetLeft)) } else { return 0 }
    }
}
extension View {
    /// Keeps `left` at where this view's left edge stands on the screen: a sheet's margin, for `DuoLayout.stripReach`.
    func sheetLeft(_ left: Binding<CGFloat>) -> some View {
        onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).minX }) { left.wrappedValue = $0 }
    }
}
private struct DuoLayoutKey: EnvironmentKey { static let defaultValue = DuoLayout.none }
private struct OnDuoKey: EnvironmentKey { static let defaultValue = false }
extension EnvironmentValues {
    var duoLayout: DuoLayout {
        get { self[DuoLayoutKey.self] }
        set { self[DuoLayoutKey.self] = newValue }
    }
    /// The window has been laid out as the iPhone Duo's in any posture, and stays so (`MainTabs.onDuo`).
    var onDuo: Bool {
        get { self[OnDuoKey.self] }
        set { self[OnDuoKey.self] = newValue }
    }
}

/// The threads beside an open thread on the unfolded Duo, as on the desktop (Zach's picks, October 30, 2026): the
/// thread list, the open thread on the chip the chosen tab wears. A press opens another thread in place of the one
/// showing. The settled shelf stays on the Threads page.
struct ThreadSidebar: View, Equatable {
    @EnvironmentObject var model: AppModel
    let open: (ThreadRef) -> Void
    var width: CGFloat = 280
    /// Upright, over the thread, the sidebar has New thread of its own; sideways the rail beside it has one.
    var newThread = false
    @State private var creating = false
    var body: some View {
        let groups = model.focusThreads(show: model.show, opened: model.selected)
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: Space.s3) {
                    Text("Threads").font(.sotto(.title, .bold)).foregroundStyle(Palette.ink).accessibilityAddTraits(.isHeader)
                    Spacer(minLength: Space.s2)
                    if newThread {
                        Button { creating = true } label: { Image(systemName: "plus") }
                            .buttonStyle(GlassCircleStyle())
                            .accessibilityLabel("New thread")
                            .accessibilityIdentifier("sidebar-new-thread")
                    }
                }
                .frame(minHeight: 44)
                .padding(.horizontal, Space.s2)
                .padding(.top, Space.s3)
                ThreadListSections(groups: groups, watch: model.listWatch(groups), shelfOffers: model.shelfOffers(groups), chosen: model.selected, identifier: "sidebar-thread-", open: open,
                                   setWatched: { row, on in Task { await model.setWatched(row.ref, on, title: row.thread.title) } },
                                   shelve: { row, action in Task { await model.shelve(row.ref, action) } })
                    .equatable()
            }
            .padding(.horizontal, Space.s2)
            .padding(.bottom, Space.s6)
        }
        // The list fades out over its last 40 points, so a row the screen's foot cuts reads as more below rather than as
        // sliced (Zach's pick, November 9, 2026, round 4). The ground behind it doesn't fade.
        .mask {
            VStack(spacing: 0) {
                Rectangle()
                LinearGradient(colors: [.black, .black.opacity(0)], startPoint: .top, endPoint: .bottom).frame(height: 40)
            }
            .ignoresSafeArea(.container, edges: .bottom)
        }
        .frame(width: width)
        .background(Palette.surface.opacity(0.7))
        .overlay(alignment: .trailing) { Rectangle().fill(Palette.hairline).frame(width: 1) }
        .accessibilityIdentifier("duo-sidebar-list")
        .duoSheet(isPresented: $creating, onDismiss: { model.newThreadClosed() }) {
            NewThreadSheet(opened: { ref in model.newThreadOpened(ref); open(ref) })
        }
    }
    /// It draws from the model it watches, its width and whether it has New thread; the closure never changes what it draws.
    static func == (lhs: ThreadSidebar, rhs: ThreadSidebar) -> Bool { lhs.width == rhs.width && lhs.newThread == rhs.newThread }
}

/// The thread list (CONTEXT.md): Needs you, Working now and Recent, a row each, as the desktop's sidebar lists them
/// (Zach's pick A, rows only, October 30, 2026). The Threads page shows it on every iPhone but the unfolded Duo, and the
/// unfolded Duo's sidebar shows it beside a thread. A Needs you row is a row like the others: its thread opens on its
/// question.
struct ThreadListSections: View, Equatable {
    let groups: FocusThreads
    /// What it reads from Watcher for its rows. Its caller reads it from the model, so the list watches nothing itself and
    /// draws again only when what it shows has changed, not with every update to any thread.
    let watch: ListWatch
    /// What its rows' long presses offer for the shelf, by row ID, read by its caller for the same reason.
    let shelfOffers: [String: AppModel.ShelfOffer]
    /// The thread showing beside the list, on the accent's soft chip.
    var chosen: ThreadRef? = nil
    /// Each row's identifier starts with this: `thread-` on the Threads page, `sidebar-thread-` beside a thread.
    var identifier = "thread-"
    /// Set while the Threads page holds the list it drew as it went out of sight (`ThreadsView`): one hold is one list.
    var held: UUID? = nil
    let open: (ThreadRef) -> Void
    /// Watch or Stop watching, pressed on a row.
    let setWatched: (HostedThread, Bool) -> Void
    /// Settle or Restore, pressed on a row.
    let shelve: (HostedThread, AppModel.ShelfAction) -> Void
    var body: some View {
        let _ = BenchProbe.body("ThreadListSections")
        VStack(alignment: .leading, spacing: 0) {
            section(String(localized: "Needs you", comment: "The heading over threads waiting on the user's answer."), "needs", groups.questions) { row in
                rowView(row, .needs, asking: groups.asking(row))
            }
            section(String(localized: "Working now"), "working", groups.working) { row in
                rowView(row, .working, working: groups.workingIn[row.id])
            }
            section(String(localized: "Recent", comment: "The heading over threads that finished lately."), "recent", groups.recent) { row in
                rowView(row, .recent(unread: groups.isUnreadFinish(row)))
            }
            SnoozedSection(groups: groups) { row in rowView(row, .snoozed) }
        }
        .benchEnvironment("EnvironmentUnderList")
    }
    /// A Needs you row can stand for a delegated thread that asks (ADR-0081): a press opens the row's thread and then
    /// the one that asks, so its question opens there and Back returns to the thread that delegated it.
    private func rowView(_ row: HostedThread, _ kind: ThreadListRow.Kind, asking: HostedThread? = nil, working: HostedThread? = nil) -> some View {
        let isWatched = watch.watched.contains(row.id)
        let delegated = asking.flatMap { $0.ref == row.ref ? nil : $0 }
        // A delegated thread has no row of its own: the row its delegation is reached from is marked while it shows.
        let marked = chosen.map { groups.rowID(for: $0) == row.id } ?? false
        return ThreadListRow(row: row, kind: kind, asking: delegated, working: working, quote: groups.quote(row), watched: isWatched, chosen: marked,
                             canWatch: watch.changeable.contains(row.id), shelf: shelfOffers[row.id], identifier: identifier,
                             open: { open(row.ref); if let delegated { open(delegated.ref) } },
                             setWatched: { on in setWatched(row, on) },
                             shelve: { action in shelve(row, action) })
            .equatable()
    }
    /// It draws from these alone: the rows' threads, which section each is in, who asks and what they wait on, the quote
    /// of what was said in a thread the search found only by that, what Watcher and the shelf offer for each, the chosen
    /// one and its identifiers. It watches no model, so `drawn` must name everything
    /// a row shows, or a row keeps old words. The closures never change what it draws. A list held from one moment is
    /// the same list, so two of the same hold are equal without reading their rows.
    static func == (lhs: ThreadListSections, rhs: ThreadListSections) -> Bool {
        if let held = lhs.held, held == rhs.held { return true }
        return lhs.identifier == rhs.identifier && lhs.chosen == rhs.chosen && lhs.watch == rhs.watch && lhs.shelfOffers == rhs.shelfOffers && drawn(lhs.groups) == drawn(rhs.groups)
    }
    private static func drawn(_ groups: FocusThreads) -> [String] {
        func rows(_ section: String, _ rows: [HostedThread]) -> [String] {
            rows.map { row in
                let thread = row.thread
                let asking = groups.asking(row)
                let working = groups.workingIn[row.id]
                let said = groups.quote(row).map { "\($0.match.role.rawValue)|\($0.match.more)|\($0.query)|\($0.match.quote)" } ?? ""
                return [section, row.id, thread.title, thread.status, ThreadState(thread).rawValue, "\(thread.requests.count)", said,
                        thread.providerId ?? "", row.project ?? "", row.computer, "\(row.status)",
                        thread.summary?.runningTurnStartedAt ?? "", thread.summary?.lastMessageAt ?? "", thread.snoozedUntil ?? "", thread.updatedAt ?? "",
                        asking.id, asking.thread.title, ThreadState(asking.thread).rawValue,
                        working?.id ?? "", working?.thread.summary?.runningTurnStartedAt ?? "",
                        "\(groups.isUnreadFinish(row))", "\(row.failed)"].joined(separator: "|")
            }
        }
        return rows("needs", groups.questions) + rows("working", groups.working) + rows("recent", groups.recent) + rows("snoozed", groups.snoozed)
    }
    @ViewBuilder private func section<Row: View>(_ title: String, _ id: String, _ rows: [HostedThread],
                                                 @ViewBuilder row: @escaping (HostedThread) -> Row) -> some View {
        if !rows.isEmpty {
            ThreadListHeading(title: title, count: rows.count, id: id)
            ForEach(rows) { row($0) }
        }
    }
}

/// Settle or Restore in a row's long-press menu, as in a thread's •••. It acts at once, and the banner that confirms it
/// offers Undo (#1859).
@MainActor func shelfMenuButton(_ action: AppModel.ShelfAction, held: Bool, press: @escaping () -> Void) -> some View {
    Button(action: press) {
        Label(action == .settle ? String(localized: "Settle", comment: "Settle the thread: put it away on the Settled shelf.")
              : String(localized: "Restore", comment: "Restore a settled thread to open work."),
              systemImage: action == .settle ? "archivebox" : "tray.and.arrow.up")
    }
    .disabled(held)
    .accessibilityIdentifier(action == .settle ? "row-settle" : "row-restore")
}

/// What the thread list reads from Watcher for its rows (ADR-0073): the threads it watches, and the rows whose Watch or
/// Stop watching can be pressed now, by row ID.
struct ListWatch: Equatable {
    let watched: Set<String>
    let changeable: Set<String>
}
extension AppModel {
    /// What the thread list reads from Watcher for these groups' Needs you, Working now and Recent rows.
    func listWatch(_ groups: FocusThreads) -> ListWatch {
        let rows = groups.questions + groups.working + groups.recent + groups.snoozed
        return ListWatch(watched: watchedThreadIDs, changeable: Set(rows.filter { offersWatch($0) }.map(\.id)))
    }
    /// What these groups' Working now and Recent rows offer for the shelf, by row ID. A Needs you row offers neither, as
    /// its card never did: settling leaves its question waiting, and the row where it stands.
    func shelfOffers(_ groups: FocusThreads) -> [String: ShelfOffer] {
        var offers: [String: ShelfOffer] = [:]
        for row in groups.working + groups.recent + groups.snoozed { offers[row.id] = shelfOffer(row) }
        return offers
    }
}

/// A section's quiet heading in the thread list: its name and how many threads it holds.
struct ThreadListHeading: View {
    let title: String
    let count: Int
    let id: String
    @Environment(\.duoLayout) private var duo
    private var folded: Bool { if case .folded = duo { return true } else { return false } }
    var body: some View {
        // Folded, it starts on the left edge the page's title and banner share, where it stood a third edge between them
        // and the names (the Duo design climb's round 6). Beside a thread it keeps its inset.
        HStack(spacing: Space.s2) {
            Text(title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
            Text("\(count)").font(.sotto(.small)).foregroundStyle(Palette.muted)
        }
        .padding(.leading, folded ? 0 : Space.s3)
        .padding(.trailing, Space.s3)
        .padding(.top, Space.s5)
        .padding(.bottom, Space.s1)
        .accessibilityElement(children: .combine)
        .accessibilityAddTraits(.isHeader)
        .accessibilityIdentifier("threads-heading-\(id)")
    }
}

/// One thread in the thread list: its light, title and line, and how long ago, on the accent's soft chip while it is
/// open beside the list. A thread Watcher can keep going offers Watch or Stop watching on a long press.
struct ThreadListRow: View, Equatable {
    /// Which section it is in; a recent or settled thread that finished while nothing showed it is `unread`.
    enum Kind: Equatable { case needs, working, recent(unread: Bool), snoozed }
    let row: HostedThread
    let kind: Kind
    /// The delegated thread whose request a Needs you row stands for, when it isn't the row's own.
    var asking: HostedThread? = nil
    /// The delegated thread whose work puts an otherwise idle row in Working now.
    var working: HostedThread? = nil
    /// What was said in the thread, when Threads' search found it only by that: a quote of it under the name.
    var quote: ThreadWordQuote? = nil
    let watched: Bool
    let chosen: Bool
    let canWatch: Bool
    /// Settle or Restore in its long-press menu. A Needs you row offers neither, as its card never did: settling leaves
    /// its question waiting, and the row where it stands.
    let shelf: AppModel.ShelfOffer?
    let identifier: String
    let open: () -> Void
    let setWatched: (Bool) -> Void
    let shelve: (AppModel.ShelfAction) -> Void
    @Environment(\.dynamicTypeSize) private var typeSize
    /// What the row draws: the thread's title, state, place and times, its section, light and chip, and a quote of what was
    /// said in it.
    static func == (lhs: ThreadListRow, rhs: ThreadListRow) -> Bool {
        lhs.row.id == rhs.row.id && lhs.kind == rhs.kind && lhs.asking?.id == rhs.asking?.id && lhs.working?.id == rhs.working?.id
            && lhs.quote == rhs.quote && lhs.watched == rhs.watched && lhs.chosen == rhs.chosen
            && lhs.canWatch == rhs.canWatch && lhs.shelf == rhs.shelf && lhs.identifier == rhs.identifier
            && lhs.words(duo: false) == rhs.words(duo: false) && lhs.words(duo: true) == rhs.words(duo: true) && lhs.label == rhs.label
            && lhs.row.thread.summary?.runningTurnStartedAt == rhs.row.thread.summary?.runningTurnStartedAt
            && lhs.working?.thread.summary?.runningTurnStartedAt == rhs.working?.thread.summary?.runningTurnStartedAt
            && lhs.row.thread.summary?.lastMessageAt == rhs.row.thread.summary?.lastMessageAt
    }
    private var state: ThreadState { ThreadState(row.thread) }
    private var unread: Bool { if case .recent(true) = kind { return true } else { return false } }
    private var tone: Light.Tone {
        switch kind {
        case .needs: return .warning
        case .working: return .accent
        case .snoozed: return .off
        case .recent(let unread): return unread ? .accent : row.failed ? .danger : .off
        }
    }
    @Environment(\.duoLayout) private var duo
    @Environment(\.sottoTheme) private var theme
    private var folded: Bool { if case .folded = duo { return true } else { return false } }
    /// What the row says under its title.
    private var line: String { words(duo: duo != .none) }
    /// What the row says under its title: the request it waits on, where a working thread lives, or for a recent one
    /// just finished, can't be reached, failed, or where it lives, as the Threads page always wrote it. On the Duo the
    /// provider's mark stands for its name, so the line keeps room for the project and computer, and a waiting thread
    /// says Question or Permission under Needs you (Zach's pick B, November 9, 2026). VoiceOver still says it all.
    func words(duo: Bool) -> String {
        let place = duo ? Words.placeWithoutProvider(row) : Words.place(row)
        switch kind {
        case .needs:
            // On the Duo a request waiting in a delegated thread reads as any waiting row does, by the delegated thread's
            // own request; VoiceOver still names the thread it waits in (round 5).
            if let asking, duo {
                let short = ThreadState(asking.thread) == .needsAnswer ? String(localized: "Permission") : String(localized: "Question")
                return "\(short) · \(row.computer)"
            }
            if let asking {
                let provider = Words.provider(row.thread.providerId)
                return String(localized: "\(provider) on \(row.computer) · Waiting in \(asking.thread.title)",
                              comment: "First %@ is the agent's name, such as Codex; second is the computer's name; third is the title of the delegated thread the request waits in.")
            }
            if duo {
                let short = state == .needsAnswer ? String(localized: "Permission") : String(localized: "Question")
                return "\(short) · \(row.computer)"
            }
            return "\(state.words) · \(row.computer)"
        case .working, .snoozed: return place
        case .recent(let unread):
            if unread { return String(localized: "Just finished · \(row.computer)", comment: "%@ is the computer's name.") }
            if !row.reachable { return "\(row.status.words) · \(row.computer)" }
            if row.failed { return "\(state.words) · \(row.computer)" }
            return place
        }
    }
    /// The row as VoiceOver reads it: its title, then its state where that matters, then where it runs.
    private var label: String {
        let place = Words.place(row)
        let spoken: String
        switch kind {
        case .needs: spoken = "\(row.thread.title), \(ThreadState((asking ?? row).thread).words), \(asking.map { _ in words(duo: false) } ?? place)"
        case .working: spoken = "\(row.thread.title), \((state.workInProgress ? state : .working).words), \(place)"
        case .snoozed: spoken = "\(row.thread.title), \(wakeTime ?? ""), \(place)"
        case .recent(let unread):
            if unread {
                spoken = String(localized: "\(row.thread.title), just finished, not opened yet, \(place)",
                                comment: "First %@ is the thread's title; second is where it runs: its agent, project and computer.")
            } else if !row.reachable { spoken = "\(row.thread.title), \(row.status.words), \(place)" }
            else if row.failed { spoken = "\(row.thread.title), \(state.words), \(place)" }
            else { spoken = "\(row.thread.title), \(place)" }
        }
        let heard = SaidQuote.heard(spoken, quote, provider: Words.provider(row.thread.providerId))
        return watched ? String(localized: "\(heard), watched by Watcher", comment: "%@ is what VoiceOver reads of the thread before this: its title and where it runs.") : heard
    }
    var body: some View {
        let _ = BenchProbe.body("ThreadListRow")
        if canWatch || shelf != nil {
            button.contextMenu {
                if canWatch {
                    Button { setWatched(!watched) } label: {
                        Label(watched ? String(localized: "Stop watching", comment: "Context menu: Watcher stops watching this thread") : String(localized: "Watch", comment: "Context menu: Watcher keeps this thread going"), systemImage: watched ? "eye.slash" : "eye")
                    }
                }
                if let shelf { shelfMenuButton(shelf.action, held: shelf.held) { shelve(shelf.action) } }
            }
        } else {
            button
        }
    }
    private var wakeTime: String? {
        guard case .snoozed = kind, let date = row.thread.snoozedUntil.flatMap(Stamp.date) else { return nil }
        let when: String
        if Calendar.current.isDateInToday(date) { when = date.formatted(date: .omitted, time: .shortened) }
        else if date.timeIntervalSinceNow < 6 * 24 * 60 * 60 { when = date.formatted(.dateTime.weekday(.abbreviated).hour().minute()) }
        else { when = date.formatted(.dateTime.month(.abbreviated).day().hour().minute()) }
        return String(localized: "Until \(when)", comment: "%@ is the time a snoozed thread wakes.")
    }
    private var button: some View {
        // At the accessibility text sizes a title can't hold one line: titles and lines wrap and the age goes under them.
        let large = typeSize.isAccessibilitySize
        // Beside a thread on the Duo, the name has the row's whole width and up to two lines, and the time ends the second
        // line, where a column of times had cut nearly every name (Zach's pick C, November 8, 2026).
        let side = identifier == "sidebar-thread-" && !large
        // Folded, a row's time ends its second line too, as the sidebar's does, so the name has its line to itself (Zach's
        // round 6 pick A, November 10, 2026).
        let timeEndsLine = side || (folded && !large)
        // Folded, the time ends on the right edge the banner and the search button share, with no gap or padding after
        // it, where it ended 27 points short (the Duo design climb's round 6). Beside a thread the row keeps its own.
        let flush = folded && timeEndsLine
        // A thread waiting on the user gives the time it last changed, when it asked, as its Needs you card does; one at
        // work gives how long its turn has run. A waiting row once said "22m" beside its card's "3m" (the Duo design
        // climb's round 6). On the Duo alone.
        let started = kind == .needs && duo != .none ? (asking ?? row).thread.summary?.lastMessageAt
            : row.thread.summary?.runningTurnStartedAt ?? working?.thread.summary?.runningTurnStartedAt ?? row.thread.summary?.lastMessageAt
        // On the Duo every row gives one short time, "2m", as the sidebar and the overview's cards do (round 4's pick B).
        let ago = wakeTime ?? (side || duo != .none ? Words.agoShort(started) : Words.ago(started))
        return Button(action: open) {
            HStack(alignment: .top, spacing: Space.s3) {
                // On the Duo a thread that just finished carries a check in its light, so it can't pass for one at
                // work (Zach's pick A, November 9, 2026).
                Light(tone: tone, breathing: kind == .working, finished: unread && duo != .none).padding(.top, 6)
                VStack(alignment: .leading, spacing: 2) {
                    if side {
                        // Beside a thread a name fills its first line before it wraps: Text moves a word down so no last
                        // line is a lone word, which broke names at about 60% of the row (Zach's pick A, November 9, 2026,
                        // round 5).
                        FilledLines(text: row.thread.title, weight: unread ? .bold : .semibold,
                                    color: theme.color(chosen ? .accentText : .ink), lines: 2)
                    } else {
                        Text(verbatim: row.thread.title).font(.sotto(.body, unread ? .bold : .semibold))
                            .foregroundStyle(chosen ? Palette.accentText : Palette.ink).lineLimit(large ? 4 : 1)
                    }
                    if let quote { SaidQuote(quote: quote, provider: Words.provider(row.thread.providerId), lines: large ? 4 : 2) }
                    HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                        PlaceLine(providerID: row.thread.providerId, watched: watched, text: line,
                                  tone: row.failed ? Palette.dangerText : Palette.muted, lines: large ? 3 : 1)
                        if timeEndsLine, let ago {
                            Spacer(minLength: 0)
                            Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1).fixedSize()
                        }
                    }
                    if large, let ago { Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted) }
                }
                if !flush { Spacer(minLength: Space.s1) }
                if !large, !timeEndsLine, let ago {
                    Text(ago).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1).padding(.top, 3)
                }
            }
            .padding(.leading, Space.s3)
            .padding(.trailing, flush ? 0 : Space.s3)
            .padding(.vertical, Space.s2 + 2)
            .frame(maxWidth: .infinity, minHeight: 52, alignment: .leading)
            .background { if chosen { RoundedRectangle(cornerRadius: Radius.md, style: .continuous).fill(ThemeRole(.accentSurface)) } }
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(Text(verbatim: label))
        .accessibilityAddTraits(chosen ? [.isButton, .isSelected] : .isButton)
        .accessibilityHint("Opens the thread")
        .accessibilityIdentifier("\(identifier)\(row.id)")
    }
}

/// The quote under a row Threads' search found only by what was said in its thread (Zach's pick A, November 19, 2026):
/// whose words they were, the search's words marked in them, at most two lines, then how many other messages of the
/// thread match too. VoiceOver reads it after the row's own words (`heard`).
struct SaidQuote: View {
    let quote: ThreadWordQuote
    /// The thread's agent, whose reply a quote of an agent's words is.
    let provider: String
    var lines = 2
    @Environment(\.sottoTheme) private var theme
    var body: some View {
        VStack(alignment: .leading, spacing: 1) {
            // The quote is a message, so in Arabic and Urdu it runs from the right edge of its box.
            Text(Self.line(quote, provider: provider, theme: theme))
                .font(.sotto(.small))
                .lineLimit(lines)
                .fixedSize(horizontal: false, vertical: true)
                .paragraphDirection()
            if quote.match.more > 0 {
                Text(Self.more(quote.match.more)).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1)
            }
        }
    }
    /// Whose words the quote is, as it says before them: "You:", or the agent's name for its reply.
    static func who(_ quote: ThreadWordQuote, provider: String) -> String {
        let name = quote.match.role == .user
            ? String(localized: "You", comment: "Before a quote of the user's own message, under a thread a search found by it: “You: …”.")
            : provider
        return String(localized: "thread-words.who", defaultValue: "\(name):",
                      comment: "%@ is “You” or the agent's name, such as Codex, before a quote of their message under a thread a search found by it.")
    }
    /// How many other messages of the thread hold the search.
    static func more(_ count: Int) -> String {
        String(localized: "\(count) more in this thread", comment: "Under a quote of the message a search found in a thread: how many other messages of that thread match too.")
    }
    /// The quote's line: whose words in the muted ink, then the words, with the search's words in the accent's text colour.
    static func line(_ quote: ThreadWordQuote, provider: String, theme: ThemeSwatch) -> AttributedString {
        var line = AttributedString(who(quote, provider: provider) + " ")
        var muted = AttributeContainer()
        muted[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] = theme.color(.muted)
        line.mergeAttributes(muted)
        var words = AttributeContainer()
        words[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] = theme.color(.ink)
        var hit = AttributeContainer()
        hit[AttributeScopes.SwiftUIAttributes.ForegroundColorAttribute.self] = theme.color(.accentText)
        hit[AttributeScopes.SwiftUIAttributes.FontAttribute.self] = Font.sotto(.small, .semibold)
        for part in quote.parts {
            var piece = AttributedString(part.text)
            piece.mergeAttributes(part.hit ? hit : words)
            line.append(piece)
        }
        return line
    }
    /// A row's words as VoiceOver reads them, followed by the quote of what was said in its thread when there is one.
    static func heard(_ spoken: String, _ quote: ThreadWordQuote?, provider: String) -> String {
        guard let quote else { return spoken }
        let said = "\(spoken), \(who(quote, provider: provider)) \(quote.match.quote)"
        return quote.match.more > 0 ? "\(said), \(more(quote.match.more))" : said
    }
}

    /// Where a thumb has the upright sidebar while it drags it: 0 out of sight, 1 all the way in, nil while nothing holds it.
/// Only the drawer reads it, so a drag redraws the drawer and nothing else.
@Observable final class SidebarPull {
    var progress: CGFloat?
}

/// Upright, the unfolded Duo's page has the screen, and the sidebar comes over it from the left edge (Zach's picks,
/// October 30 and November 1, 2026): a thumb's drag right anywhere on the page pulls it in, following the thumb, and a
/// drag left pushes it out the same way (`SidebarSwipe`); the rail's sidebar button does both too. A press beside it,
/// Escape or a chosen thread puts it away. The handle at the left edge is a button for VoiceOver and a press.
private struct SidebarDrawer: View, Equatable {
    @Binding var shown: Bool
    let pull: SidebarPull
    /// Beside an owlet the drawer lists the owlets, with New owlet; anywhere else the threads.
    var owlets = false
    let open: (ThreadRef) -> Void
    static let width: CGFloat = 320
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    static func == (lhs: SidebarDrawer, rhs: SidebarDrawer) -> Bool { lhs.shown == rhs.shown && lhs.pull === rhs.pull && lhs.owlets == rhs.owlets }
    var body: some View {
        let held = pull.progress
        let fraction = held ?? (shown ? 1 : 0)
        ZStack(alignment: .leading) {
            if shown || held != nil {
                Color.black.opacity(0.35 * fraction)
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture { shown = false }
                    .allowsHitTesting(shown && held == nil)
                    .accessibilityHidden(true)
                    .transition(.opacity)
                Group {
                    if owlets { OwletSidebar(open: open, width: Self.width, newOwlet: true).equatable() }
                    else { ThreadSidebar(open: open, width: Self.width, newThread: true).equatable() }
                }
                    .background { PageGround().ignoresSafeArea() }
                    // Escape on a hardware keyboard puts it away, as VoiceOver's escape gesture does.
                    .background {
                        Button(String(localized: "Hide the threads", comment: "Hides the list of threads beside the open thread on the iPhone Duo unfolded")) { shown = false }
                            .keyboardShortcut(.cancelAction)
                            .opacity(0)
                            .accessibilityHidden(true)
                    }
                    .offset(x: (fraction - 1) * (Self.width + Space.s6))
                    .accessibilityAction(.escape) { shown = false }
                    // VoiceOver stays in the sidebar while it is over the page.
                    .accessibilityAddTraits(.isModal)
                    .transition(reduceMotion ? .opacity : .move(edge: .leading))
            } else {
                Button { shown = true } label: {
                    Capsule().fill(Palette.muted.opacity(0.45)).frame(width: 4, height: 44)
                        .frame(width: 32, height: 88)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(String(localized: "Show the threads", comment: "Shows the list of threads beside the open thread on the iPhone Duo unfolded"))
                .accessibilityIdentifier("duo-sidebar-edge")
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .leading)
        .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.3, dampingFraction: 0.9), value: shown)
    }
}

/// A thumb's sideways drag anywhere over the unfolded Duo's pages moves the threads' sidebar (Zach's picks, November 1,
/// 2026). Upright, it `follows` the thumb in and out through `SidebarPull` and settles where the thumb lets go, or where
/// a flick sends it; sideways, a drag right brings the sidebar beside the page and a drag left puts it away. The drag is
/// UIKit's, on the window, so it starts anywhere and never takes a press: it begins only for a drag that is mostly
/// sideways and towards where the sidebar would go, leaves a row or a block of code that scrolls sideways to scroll
/// while it can still scroll that way, and stays out of sheets. Once it begins, the page under it stops scrolling.
private struct SidebarSwipe: UIViewRepresentable {
    let enabled: Bool
    let follows: Bool
    let shown: Bool
    let pull: SidebarPull
    let settle: (Bool) -> Void
    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeUIView(context: Context) -> Anchor {
        let anchor = Anchor()
        anchor.isUserInteractionEnabled = false
        anchor.coordinator = context.coordinator
        context.coordinator.anchor = anchor
        return anchor
    }
    func updateUIView(_ anchor: Anchor, context: Context) {
        let coordinator = context.coordinator
        coordinator.enabled = enabled
        coordinator.follows = follows
        coordinator.shown = shown
        coordinator.pull = pull
        coordinator.settle = settle
    }
    static func dismantleUIView(_ anchor: Anchor, coordinator: Coordinator) { coordinator.detach() }

    /// Where the drag may start, the size of the pages; it puts the drag on its window.
    final class Anchor: UIView {
        weak var coordinator: Coordinator?
        override func didMoveToWindow() {
            super.didMoveToWindow()
            coordinator?.attach(to: window)
        }
    }

    final class Coordinator: NSObject, UIGestureRecognizerDelegate {
        var enabled = false
        var follows = false
        var shown = false
        var pull: SidebarPull?
        var settle: (Bool) -> Void = { _ in }
        weak var anchor: UIView?
        private weak var host: UIView?
        private var from = false
        private lazy var pan: UIPanGestureRecognizer = {
            let pan = UIPanGestureRecognizer(target: self, action: #selector(moved(_:)))
            pan.delegate = self
            return pan
        }()

        func attach(to window: UIWindow?) {
            detach()
            guard let window else { return }
            window.addGestureRecognizer(pan)
            host = window
        }
        func detach() {
            host?.removeGestureRecognizer(pan)
            host = nil
        }

        func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
            guard gestureRecognizer === pan, enabled, let anchor, let window = anchor.window else { return false }
            // Nothing presented over the page, such as a sheet, moves the sidebar under it.
            if window.rootViewController?.presentedViewController != nil { return false }
            guard anchor.bounds.contains(pan.location(in: anchor)) else { return false }
            let velocity = pan.velocity(in: anchor)
            guard abs(velocity.x) > abs(velocity.y) * 1.2, shown ? velocity.x < 0 : velocity.x > 0 else { return false }
            guard let touched = window.hitTest(pan.location(in: window), with: nil) else { return true }
            if (touched as? UITextInput) != nil, touched.isFirstResponder { return false }
            return !scrolls(touched, right: velocity.x > 0)
        }
        /// Whether a row or block under the thumb that scrolls sideways can still scroll the way the thumb goes, so it
        /// keeps the drag: a drag right on one away from its start, a drag left on one short of its end.
        private func scrolls(_ view: UIView, right: Bool) -> Bool {
            var next: UIView? = view
            while let current = next {
                if let scroll = current as? UIScrollView, scroll.contentSize.width > scroll.bounds.width + 1 {
                    let start = -scroll.adjustedContentInset.left
                    let end = scroll.contentSize.width - scroll.bounds.width + scroll.adjustedContentInset.right
                    if right ? scroll.contentOffset.x > start + 1 : scroll.contentOffset.x < end - 1 { return true }
                }
                next = current.superview
            }
            return false
        }
        func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer,
                               shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

        @objc private func moved(_ recognizer: UIPanGestureRecognizer) {
            guard let anchor else { return }
            let dx = recognizer.translation(in: anchor).x
            switch recognizer.state {
            case .began:
                from = shown
                stopScrolling(under: recognizer)
                if follows { pull?.progress = progress(dx) }
            case .changed:
                if follows { pull?.progress = progress(dx) }
            case .ended, .cancelled, .failed:
                let speed = recognizer.velocity(in: anchor).x
                var show: Bool
                if follows {
                    show = abs(speed) > 400 ? speed > 0 : progress(dx) > 0.5
                } else {
                    show = from ? !(dx < -60 || speed < -400) : (dx > 60 || speed > 400)
                }
                if recognizer.state != .ended { show = from }
                withAnimation(.spring(response: 0.3, dampingFraction: 0.9)) { pull?.progress = nil }
                settle(show)
            default:
                break
            }
        }
        private func progress(_ dx: CGFloat) -> CGFloat {
            min(1, max(0, (from ? 1 : 0) + dx / SidebarDrawer.width))
        }
        /// The page under the thumb stops scrolling once the drag is the sidebar's: its pan is turned off and on, which
        /// ends it.
        private func stopScrolling(under recognizer: UIPanGestureRecognizer) {
            guard let window = anchor?.window, let touched = window.hitTest(recognizer.location(in: window), with: nil) else { return }
            var next: UIView? = touched
            while let current = next {
                if let scroll = current as? UIScrollView, scroll.panGestureRecognizer.isEnabled {
                    scroll.panGestureRecognizer.isEnabled = false
                    scroll.panGestureRecognizer.isEnabled = true
                }
                next = current.superview
            }
        }
    }
}

enum Words {
    static func provider(_ id: String?) -> String {
        AgentNames.name(id)
    }
    private static let relative: RelativeDateTimeFormatter = { let f = RelativeDateTimeFormatter(); f.unitsStyle = .abbreviated; return f }()
    private static let dateCache: NSCache<NSString, NSDate> = {
        let c = NSCache<NSString, NSDate>(); c.countLimit = 2048; return c
    }()
    private static let clockCache: NSCache<NSString, NSString> = {
        let c = NSCache<NSString, NSString>(); c.countLimit = 512; return c
    }()
    private static let agoCache: NSCache<NSString, NSString> = {
        let c = NSCache<NSString, NSString>(); c.countLimit = 1024; return c
    }()
    static func date(_ iso: String?) -> Date? {
        guard let iso, !iso.isEmpty else { return nil }
        let key = iso as NSString
        if let hit = dateCache.object(forKey: key) { return hit as Date }
        guard let parsed = Stamp.date(iso) else { return nil }
        dateCache.setObject(parsed as NSDate, forKey: key)
        return parsed
    }
    /// Short time of day ("3:40 PM"), cached per minute and locale/time zone.
    static func clock(_ date: Date) -> String {
        let minute = Int(floor(date.timeIntervalSinceReferenceDate / 60))
        let tz = TimeZone.current.secondsFromGMT(for: date)
        let key = "\(minute)|\(tz)|\(Locale.current.identifier)" as NSString
        if let hit = clockCache.object(forKey: key) { return hit as String }
        let formatted = date.formatted(date: .omitted, time: .shortened)
        clockCache.setObject(formatted as NSString, forKey: key)
        return formatted
    }
    /// "4 min. ago", or nothing when the host did not say. Sub-day deltas are cached per second under a minute and
    /// per 30s up to a day; day-or-older deltas bypass the cache so calendar-dependent phrases never collide.
    static func ago(_ iso: String?) -> String? {
        guard let parsed = date(iso) else { return nil }
        let now = Date()
        let delta = now.timeIntervalSince(parsed)
        guard abs(delta) < 86_400 else {
            return relative.localizedString(for: parsed, relativeTo: now)
        }
        let step: Double = abs(delta) < 60 ? 1 : 30
        let bucket = Int(floor(delta / step))
        let key = "\(Int(step))|\(bucket)|\(Locale.current.identifier)" as NSString
        if let hit = agoCache.object(forKey: key) { return hit as String }
        let formatted = relative.localizedString(for: parsed, relativeTo: now)
        agoCache.setObject(formatted as NSString, forKey: key)
        return formatted
    }
    private static let shortAgo: DateComponentsFormatter = {
        let formatter = DateComponentsFormatter()
        formatter.unitsStyle = .abbreviated
        formatter.allowedUnits = [.day, .hour, .minute]
        formatter.maximumUnitCount = 1
        return formatter
    }()
    /// How long ago in the fewest letters, such as 12m, for a row with little room; under a minute it is `ago`'s words.
    static func agoShort(_ iso: String?) -> String? {
        guard let when = date(iso) else { return nil }
        let seconds = Date().timeIntervalSince(when)
        guard seconds >= 60 else { return ago(iso) }
        return shortAgo.string(from: seconds) ?? ago(iso)
    }
    /// How long something has run in the fewest letters, minutes and up ("12m", "1h"), and seconds under a minute.
    static func runShort(_ seconds: TimeInterval) -> String {
        guard seconds >= 60 else { return Elapsed.words(seconds) }
        return shortAgo.string(from: seconds) ?? Elapsed.words(seconds)
    }
    private static let spokenRun: DateComponentsFormatter = {
        let formatter = DateComponentsFormatter()
        formatter.unitsStyle = .full
        formatter.allowedUnits = [.hour, .minute, .second]
        formatter.maximumUnitCount = 1
        return formatter
    }()
    /// How long something has run as VoiceOver says it, in the interface language's own words: "12 minutes".
    static func runSpoken(_ seconds: TimeInterval) -> String {
        spokenRun.string(from: max(0, seconds)) ?? Elapsed.words(seconds)
    }
    /// A card's or row's second line: the agent, the project and the computer.
    static func place(_ row: HostedThread) -> String {
        [provider(row.thread.providerId), row.project, row.computer].compactMap { $0 }.joined(separator: " · ")
    }
    /// Where a thread lives for a line that already shows its provider's mark: the project, then the computer.
    static func placeWithoutProvider(_ row: HostedThread) -> String {
        [row.project, row.computer].compactMap { $0 }.joined(separator: " · ")
    }
    static func duration(_ ms: Double?) -> String? {
        guard let ms, ms >= 1000 else { return nil }
        let seconds = Int(ms / 1000)
        return StepRun.clock(seconds)
    }
}

/// Says what just happened, above whatever page is open: a problem until dismissed, a confirmation for a few seconds.
/// Either can be swiped away.
struct FeedbackBanner: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        Group {
            if let feedback = model.feedback {
                HStack(spacing: Space.s2) {
                    Text(feedback).font(.sotto(.small)).foregroundStyle(Palette.ink)
                        .fixedSize(horizontal: false, vertical: true)
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.vertical, Space.s3)
                        .paragraphDirection()
                    if let undo = model.shelfUndoOffered {
                        Button("Undo") { Task { await model.undoShelf() } }
                            .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
                            .disabled(model.actionHeld(undo.ref) != nil)
                            .accessibilityIdentifier("feedback-undo")
                    }
                    Button { model.feedback = nil } label: {
                        Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.muted)
                            .frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityLabel("Dismiss message")
                }
                .padding(.leading, Space.s4)
                .glass(in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
                .swipeAway { model.feedback = nil }
                .accessibilityAddTraits(.updatesFrequently)
                .transition(.opacity)
                .task(id: model.passing) {
                    if let id = model.passing, model.confirmationShown(id) { UIAccessibility.post(notification: .announcement, argument: feedback) }
                }
            }
        }
        .sensoryFeedback(trigger: model.feedback) { _, now in now == nil || model.passing != nil ? nil : .warning }
    }
}

/// In a thread: says when its computer can't be reached, that it is reconnecting under the thread as last read, or
/// else what just went wrong.
struct ComputerBanner: View {
    @EnvironmentObject var model: AppModel
    /// Watched so the reconnecting line follows whether a held copy is shown, without redrawing on every streaming chunk.
    @EnvironmentObject var detailMetaStore: DetailMetaStore
    let ref: ThreadRef
    private var hostID: String { ref.hostID }
    var body: some View {
        if model.status(hostID) == .connecting && (detailMetaStore.shownRef == ref || model.shown(for: ref) != nil) {
            HStack(spacing: Space.s3) {
                ProgressView().controlSize(.small)
                Text("Reconnecting to \(model.name(hostID))…").font(.sotto(.small)).foregroundStyle(Palette.muted)
                Spacer(minLength: 0)
            }
            .padding(.horizontal, Space.s4)
            .padding(.vertical, Space.s3)
            .glass(in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .accessibilityElement(children: .combine)
        } else if model.status(hostID) == .unreachable {
            HStack(spacing: Space.s3) {
                Light(tone: .danger)
                VStack(alignment: .leading, spacing: 2) {
                    Text("Can’t reach \(model.name(hostID))").font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink)
                    Text("Work carries on there. Your drafts are kept.").font(.sotto(.small)).foregroundStyle(Palette.muted)
                        .paragraphDirection()
                }
                Spacer(minLength: 0)
                Button("Reconnect") { Task { await model.connect(hostID) } }.buttonStyle(PlainStyle(compact: true))
                    .accessibilityLabel("Reconnect to \(model.name(hostID))")
            }
            .padding(Space.s3)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).strokeBorder(Palette.hairline, lineWidth: 1))
        } else {
            FeedbackBanner()
        }
    }
}

// MARK: - The Duo's own sheet, held sideways

/// Closes the sheet a view stands in when Sotto draws that sheet itself (`duoSheet`); nil inside iOS's own sheets.
private struct SheetCloseKey: EnvironmentKey { static let defaultValue: (() -> Void)? = nil }
/// Where Sotto draws its own sheet on the Duo held sideways; nil anywhere else.
private struct DuoSheetHostKey: EnvironmentKey { static let defaultValue: DuoSheetHost? = nil }
extension EnvironmentValues {
    var sheetClose: (() -> Void)? {
        get { self[SheetCloseKey.self] }
        set { self[SheetCloseKey.self] = newValue }
    }
    var duoSheetHost: DuoSheetHost? {
        get { self[DuoSheetHostKey.self] }
        set { self[DuoSheetHostKey.self] = newValue }
    }
}

extension View {
    /// A sheet that is iOS's own everywhere but the Duo held sideways, where Sotto draws it over the page (`DuoSheetHost`).
    /// A view inside it closes it with `dismiss`, which its sheets route through `sheetClose`. `toFoot`: held sideways,
    /// a sheet that takes the page's height runs on to the screen's foot.
    func duoSheet<Sheet: View>(isPresented: Binding<Bool>, wash: Bool = false, toFoot: Bool = false, onDismiss: (() -> Void)? = nil,
                               @ViewBuilder content: @escaping () -> Sheet) -> some View {
        modifier(DuoSheetPresenter(isPresented: isPresented, wash: wash, toFoot: toFoot, onDismiss: onDismiss, sheet: content))
    }
    func duoSheet<Item: Identifiable, Sheet: View>(item: Binding<Item?>, wash: Bool = false, onDismiss: (() -> Void)? = nil,
                                                   @ViewBuilder content: @escaping (Item) -> Sheet) -> some View {
        modifier(DuoItemSheetPresenter(item: item, wash: wash, onDismiss: onDismiss, sheet: content))
    }
}

private struct DuoSheetPresenter<Sheet: View>: ViewModifier {
    @Binding var isPresented: Bool
    let wash: Bool
    let toFoot: Bool
    let onDismiss: (() -> Void)?
    let sheet: () -> Sheet
    @Environment(\.duoLayout) private var duo
    @Environment(\.duoSheetHost) private var host
    /// The sheet this presenter has up in the host, if any.
    @State private var showing: UUID?
    /// Whether Sotto draws the sheet: on the Duo held sideways, where a host stands.
    private var own: Bool { duo.sideways && host != nil }
    func body(content: Content) -> some View {
        // One structure in every posture, the choice of who draws the sheet made by value, so a turn or a fold keeps
        // every page under this as it was. A branch here had given them a new identity on every turn and reset each tab,
        // its pushed thread and its scroll.
        content
            .sheet(isPresented: Binding(get: { isPresented && !own }, set: { if !own { isPresented = $0 } }),
                   // iOS's sheet also goes when the Duo turns sideways and Sotto takes it over; only a real close runs it.
                   onDismiss: { if !isPresented { onDismiss?() } }, content: sheet)
            .onChange(of: isPresented, initial: true) { _, _ in step() }
            // Turning or folding moves an open sheet between Sotto's and iOS's, where it had closed and lost the answer
            // or the New thread being set up.
            .onChange(of: own) { _, _ in step() }
            // Leaving the page closes the sheet, as iOS closes one whose page goes.
            .onDisappear {
                guard let id = showing else { return }
                showing = nil
                host?.gone(id)
                isPresented = false
                onDismiss?()
            }
    }
    private func step() {
        guard let host else { return }
        switch DuoSheetStep.next(presented: isPresented, own: own, inHost: showing != nil) {
        case .none: break
        case .show:
            let id = UUID()
            showing = id
            let binding = $isPresented
            host.show(.init(id: id, wash: wash, toFoot: toFoot, content: AnyView(sheet()), close: { binding.wrappedValue = false }))
        case .take(let dismissed):
            if let id = showing { host.gone(id) }
            showing = nil
            if dismissed { onDismiss?() }
        }
    }
}

private struct DuoItemSheetPresenter<Item: Identifiable, Sheet: View>: ViewModifier {
    @Binding var item: Item?
    let wash: Bool
    let onDismiss: (() -> Void)?
    let sheet: (Item) -> Sheet
    @Environment(\.duoLayout) private var duo
    @Environment(\.duoSheetHost) private var host
    @State private var showing: UUID?
    private var own: Bool { duo.sideways && host != nil }
    /// One structure in every posture, as `DuoSheetPresenter`'s.
    func body(content: Content) -> some View {
        content
            .sheet(item: Binding(get: { own ? nil : item }, set: { if !own { item = $0 } }),
                   onDismiss: { if item == nil { onDismiss?() } }, content: sheet)
            .onChange(of: item?.id, initial: true) { _, _ in
                // Another item takes the open one's place.
                if let id = showing {
                    showing = nil
                    host?.gone(id)
                    if item == nil { onDismiss?() }
                }
                step()
            }
            .onChange(of: own) { _, _ in step() }
            .onDisappear {
                guard let id = showing else { return }
                showing = nil
                host?.gone(id)
                item = nil
                onDismiss?()
            }
    }
    private func step() {
        guard let host else { return }
        switch DuoSheetStep.next(presented: item != nil, own: own, inHost: showing != nil) {
        case .none: break
        case .show:
            guard let item else { return }
            let id = UUID()
            showing = id
            let binding = $item
            host.show(.init(id: id, wash: wash, content: AnyView(sheet(item)), close: { binding.wrappedValue = nil }))
        case .take(let dismissed):
            if let id = showing { host.gone(id) }
            showing = nil
            if dismissed { onDismiss?() }
        }
    }
}

/// Words over up to `lines` lines (0 for no limit) at the body step, or `scale`'s, in Figtree as `Font.sotto(scale,
/// weight)` draws them, that fill each line before they wrap and end in an ellipsis past the last. SwiftUI's `Text`
/// moves a word down so a last line is never a single word, which left a two-line name's first line short. `scale` is a
/// step drawn relative to body, body or lead.
struct FilledLines: UIViewRepresentable {
    let text: String
    let weight: Font.Weight
    let color: Color
    var lines = 2
    var scale = TextScale.body
    @Environment(\.dynamicTypeSize) private var typeSize

    func makeUIView(context: Context) -> UILabel {
        let label = UILabel()
        label.lineBreakMode = .byTruncatingTail
        label.lineBreakStrategy = []
        label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
        label.setContentHuggingPriority(.defaultLow, for: .horizontal)
        label.isAccessibilityElement = false
        return label
    }

    func updateUIView(_ label: UILabel, context: Context) {
        style(label)
        label.textColor = UIColor(color)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: UILabel, context: Context) -> CGSize? {
        style(uiView)
        let bounded = proposal.width.flatMap { $0.isFinite ? $0 : nil }
        let fitted = uiView.sizeThatFits(CGSize(width: bounded ?? .greatestFiniteMagnitude, height: .greatestFiniteMagnitude))
        return CGSize(width: bounded ?? ceil(fitted.width), height: ceil(fitted.height))
    }

    private func style(_ label: UILabel) {
        let traits = UITraitCollection(preferredContentSizeCategory: Self.category(typeSize))
        let font = UIFont.figtree(scale.size, .body, weight, traits: traits)
        if label.font != font { label.font = font }
        if label.text != text { label.text = text }
        if label.numberOfLines != lines { label.numberOfLines = lines }
    }

    static func category(_ size: DynamicTypeSize) -> UIContentSizeCategory {
        switch size {
        case .xSmall: return .extraSmall
        case .small: return .small
        case .medium: return .medium
        case .large: return .large
        case .xLarge: return .extraLarge
        case .xxLarge: return .extraExtraLarge
        case .xxxLarge: return .extraExtraExtraLarge
        case .accessibility1: return .accessibilityMedium
        case .accessibility2: return .accessibilityLarge
        case .accessibility3: return .accessibilityExtraLarge
        case .accessibility4: return .accessibilityExtraExtraLarge
        case .accessibility5: return .accessibilityExtraExtraExtraLarge
        default: return .large
        }
    }
}

/// Puts out every glow under it while the Duo's own sheet is up. Only this modifier watches the host, so a sheet coming
/// or going redraws the glows rather than all of `MainTabs`.
private struct GlowsOutBehindSheet: ViewModifier {
    @ObservedObject var host: DuoSheetHost
    @Environment(\.sottoGlow) private var glow
    func body(content: Content) -> some View {
        content.environment(\.sottoGlow, host.shown == nil ? glow : PhoneGlow(0))
    }
}

/// Where the page stands beside the sidebar and the rail, for the Duo's own sheet.
struct DuoPageFrame: PreferenceKey {
    static let defaultValue: Anchor<CGRect>? = nil
    static func reduce(value: inout Anchor<CGRect>?, nextValue: () -> Anchor<CGRect>?) { value = nextValue() ?? value }
}

/// The Duo's own sheet over the page: a scrim over the whole screen, and the sheet inside the page's frame with a margin,
/// as tall as a question asks to be, or from the page's top to the screen's foot. A drag down on its grabber or a tap on
/// the scrim closes it, and VoiceOver treats it as a dialog that its escape gesture closes.
struct DuoSheetLayer: View {
    @ObservedObject var host: DuoSheetHost
    let page: CGRect
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.colorScheme) private var scheme
    /// How tall a question sheet asks to be (`RequestSheetFit`); nil for a sheet that takes the page's height.
    @State private var fit: CGFloat?
    @State private var drag: CGFloat = 0
    /// Where the layer's foot and the screen's foot stand on the screen: the layer stands in the safe area, so a sheet
    /// that runs to the screen's foot reaches the difference further down.
    @State private var layerFoot: CGFloat = 0
    @State private var screenFoot: CGFloat = 0
    /// Whether the sheet's content holds it open (`DuoSheetHeld`), as `interactiveDismissDisabled` holds iOS's own sheet.
    @State private var held = false
    /// The height of the grabber's strip over the sheet's content. A sheet that draws its own ground carries it up behind
    /// the grabber by this much (`NewThreadSheet`).
    static let grabber: CGFloat = 16
    /// The scrim in light: neutral, not the theme's, so the page under it greys rather than browns.
    static let lightScrim = Color(red: 10 / 255, green: 10 / 255, blue: 12 / 255).opacity(0.55)
    /// The lower corners of a sheet that runs to the screen's foot, which follow the screen's own rounded corners.
    static let footCorner: CGFloat = 44
    /// How far a sheet that runs to the screen's foot holds its content up from it, clear of the home indicator.
    static let footInset: CGFloat = Space.s4
    var body: some View {
        ZStack {
            if let shown = host.shown {
                // Darker than iOS's own dimming, so the page below the sheet's foot and the lights behind it don't read
                // through (Zach's pick B, November 9, 2026, round 5). At 62% black the thread's words still read below
                // the sheet, so in dark it is the theme's canvas at 86%, which leaves the page's words at about 1.4:1,
                // shapes rather than text (the Duo design climb's round 6). In light the theme's warm ink at 86% turned
                // the page a muddy brown, so it is a neutral near-black at 55%: the page goes grey (Zach's round 7 pick
                // A, November 10, 2026).
                Rectangle().fill(scheme == .dark ? AnyShapeStyle(ThemeRole(.canvas, amount: 0.86)) : AnyShapeStyle(Self.lightScrim))
                    .ignoresSafeArea()
                    .contentShape(Rectangle())
                    .onTapGesture { if !held { shown.close() } }
                    .accessibilityHidden(true)
                    .transition(.opacity)
                GeometryReader { proxy in
                    // The Agents and pull request sheets, which take the page's height, run on to the screen's foot,
                    // where they stopped short and the page's dimmed words showed in the strip below them; a question
                    // keeps fitting its choices and New thread its step (Zach's round 8 pick A, November 10, 2026).
                    let toFoot = shown.toFoot && fit == nil
                    let fitted = min(page.maxY, proxy.size.height) - Space.s2
                    let bottom = toFoot ? proxy.size.height + max(0, screenFoot - layerFoot) : fitted
                    let top = page.minY + Space.s2
                    let room = max(fitted - top, 160)
                    let height = fit.map { min($0 + Self.grabber, room) } ?? max(bottom - top, 160)
                    sheet(shown, toFoot: toFoot)
                        .frame(width: max(page.width - Space.s2 * 2, 0), height: height)
                        .position(x: page.midX, y: bottom - height / 2 + max(drag, 0))
                }
                .transition(reduceMotion ? .opacity : .move(edge: .bottom).combined(with: .opacity))
                .id(shown.id)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).maxY }) { layerFoot = $0 }
        .background {
            Color.clear
                .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .global).maxY }) { screenFoot = $0 }
                .ignoresSafeArea()
                .accessibilityHidden(true)
        }
        .animation(reduceMotion ? .easeInOut(duration: 0.2) : .spring(response: 0.38, dampingFraction: 0.9), value: host.shown?.id)
        .onChange(of: host.shown?.id) { _, _ in fit = nil; drag = 0; held = false }
    }
    private func sheet(_ shown: DuoSheetHost.Shown, toFoot: Bool) -> some View {
        let foot = toFoot ? Self.footCorner : Radius.xl
        let shape = UnevenRoundedRectangle(topLeadingRadius: Radius.xl, bottomLeadingRadius: foot, bottomTrailingRadius: foot,
                                           topTrailingRadius: Radius.xl, style: .continuous)
        return VStack(spacing: 0) {
            Capsule().fill(Palette.muted.opacity(0.5)).frame(width: 36, height: 5)
                .frame(maxWidth: .infinity, minHeight: Self.grabber)
                .contentShape(Rectangle())
                .gesture(DragGesture()
                    .onChanged { drag = $0.translation.height }
                    .onEnded { value in
                        if !held, value.translation.height > 90 || value.predictedEndTranslation.height > 260 { shown.close() }
                        withAnimation(reduceMotion ? nil : .spring(response: 0.3, dampingFraction: 0.9)) { drag = 0 }
                    })
                .accessibilityHidden(true)
                // Over a ground the content carries up behind it.
                .zIndex(1)
            shown.content
                .environment(\.sheetClose, shown.close)
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .top)
                // At the screen's foot the content stops a set way up from it, whatever iOS would give it there.
                .safeAreaPadding(.bottom, toFoot ? Self.footInset : 0)
                .ignoresSafeArea(.container, edges: toFoot ? .bottom : [])
        }
        .onPreferenceChange(RequestSheetFit.self) { fit = $0 }
        .onPreferenceChange(DuoSheetHeld.self) { held = $0 }
        .background { SheetBackdrop(wash: shown.wash) }
        .clipShape(shape)
        .overlay(shape.strokeBorder(Palette.hairline, lineWidth: 1))
        // Drawn once rather than on every frame the sheet moves (ADR-0051: no SwiftUI `.shadow`).
        .softShadow(shape, color: .black.opacity(0.28), radius: 24, y: 8)
        .environment(\.sottoOnSheet, true)
        .accessibilityElement(children: .contain)
        .accessibilityAddTraits(.isModal)
        .accessibilityAction(.escape) { if !held { shown.close() } }
    }
}

/// Whether a sheet's content holds Sotto's own sheet open, so the scrim, the grabber's drag and VoiceOver's escape leave
/// it standing, as `interactiveDismissDisabled` holds iOS's: New thread while it creates the thread.
struct DuoSheetHeld: PreferenceKey {
    static let defaultValue = false
    static func reduce(value: inout Bool, nextValue: () -> Bool) { value = value || nextValue() }
}
