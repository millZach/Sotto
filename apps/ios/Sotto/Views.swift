import SwiftUI
import UIKit
import SottoCore

/// Pairing until this iPhone holds a computer, then Threads, Computers and Settings.
struct RootView: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if model.computers.isEmpty { PairFlow() } else { MainTabs() }
    }
}

/// The tabs: Threads, Watcher when a paired computer runs it, Computers and Settings. The system tab bar keeps its own
/// glass; the theme's accent tints it.
struct MainTabs: View {
    @EnvironmentObject var model: AppModel
    @State private var tab = Tab.threads
    @State private var threadPath = NavigationPath()
    @State private var watcherPath = NavigationPath()
    enum Tab: Hashable { case threads, watcher, computers, settings }
    var body: some View {
        let watcher = model.watcherTab
        TabView(selection: $tab) {
            NavigationStack(path: $threadPath) {
                ThreadsView(openCreated: { ref in threadPath.append(ThreadRoute(ref: ref)) }).threadDestination()
                    .background(TabItemAccessibility(title: "Watcher", value: watcher.spoken))
            }
                .tabItem { Label("Threads", systemImage: "bubble.left") }
                .badge(model.threadsBadge)
                .tag(Tab.threads)
            // Watcher's tab (1B), only for a computer that runs Watcher and shows it to this iPhone. Its owl carries a dot
            // while Watcher works, and its badge counts what needs the user that only Watcher's page shows.
            if let hostID = model.watcherHostID {
                NavigationStack(path: $watcherPath) { WatcherView(hostID: hostID).threadDestination() }
                    .tabItem { Label("Watcher", image: watcher.working ? "WatcherTabWorking" : "WatcherTab") }
                    .badge(watcher.needs)
                    .tag(Tab.watcher)
            }
            NavigationStack { ComputersView() }
                .tabItem { Label("Computers", systemImage: "desktopcomputer") }
                .tag(Tab.computers)
            NavigationStack { SettingsView() }
                .tabItem { Label("Settings", systemImage: "slider.horizontal.3") }
                .tag(Tab.settings)
        }
        .sheet(isPresented: $model.adding, onDismiss: { model.closeAdding() }) { AddComputerSheet() }
        // A tapped alert opens its thread on Threads (ADR-0051), and Watcher's own opens the Watcher tab.
        .onChange(of: model.alertOpened) { _, ref in openAlerted(ref) }
        .onChange(of: model.watcherAlertOpened) { _, hostID in openWatcher(hostID) }
        .onAppear {
            openAlerted(model.alertOpened); openWatcher(model.watcherAlertOpened)
            #if DEBUG
            openForCapture()
            #endif
        }
        // A confirmation belongs to the page that showed it (ADR-0051): another tab or page clears it.
        .onChange(of: tab) { model.pageLeft() }
        .onChange(of: threadPath) { model.pageLeft() }
        .onChange(of: watcherPath) { model.pageLeft() }
        // A computer that stops offering Watcher takes its tab with it.
        .onChange(of: model.watcherHostID) { _, hostID in
            if hostID == nil, tab == .watcher { tab = .threads; watcherPath = NavigationPath() }
        }
    }
    #if DEBUG
    /// Captures of the UI fixture open a page at launch: `--ui-open-thread <id>` opens one of the laptop's threads, and
    /// `--ui-open-watcher` the Watcher tab.
    private func openForCapture() {
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "--ui-open-thread"), index + 1 < arguments.count {
            threadPath = NavigationPath([ThreadRoute(ref: ThreadRef(hostID: "11111111-1111-4111-8111-111111111111", threadID: arguments[index + 1]))])
        }
        if arguments.contains("--ui-open-watcher"), model.watcherHostID != nil { tab = .watcher }
    }
    #endif
    private func openAlerted(_ ref: ThreadRef?) {
        guard let ref else { return }
        model.alertOpened = nil
        tab = .threads
        threadPath = NavigationPath([ThreadRoute(ref: ref)])
    }
    private func openWatcher(_ hostID: String?) {
        guard hostID != nil else { return }
        model.watcherAlertOpened = nil
        guard model.watcherHostID != nil else { return }
        tab = .watcher
        watcherPath = NavigationPath()
    }
}

/// SwiftUI's tab items take a title, an image and a badge, and nothing VoiceOver can read for the Watcher tab's working
/// dot. This finds the tab bar's item by its title, once SwiftUI has set it up for this update, and gives it the words:
/// "Working, 1 needs you". It sits in a tab's own page, where the tab bar's controller is above it.
struct TabItemAccessibility: UIViewControllerRepresentable {
    let title: String
    let value: String
    func makeUIViewController(context: Context) -> Probe { Probe() }
    func updateUIViewController(_ probe: Probe, context: Context) {
        if probe.wanted?.title == title && probe.wanted?.value == value && probe.applied?.title == title && probe.applied?.value == value {
            return
        }
        probe.wanted = (title, value)
        probe.apply()
    }
    final class Probe: UIViewController {
        var wanted: (title: String, value: String)?
        var applied: (title: String, value: String)?
        override func loadView() {
            let view = UIView()
            view.isUserInteractionEnabled = false
            view.isAccessibilityElement = false
            self.view = view
        }
        override func viewDidAppear(_ animated: Bool) {
            super.viewDidAppear(animated)
            apply()
        }
        func apply() {
            DispatchQueue.main.async { [weak self] in
                guard let self, let wanted = self.wanted, let items = self.tabBarController?.tabBar.items else { return }
                let target = wanted.value.isEmpty ? nil : wanted.value
                var matched = false
                for item in items where item.title == wanted.title {
                    matched = true
                    if item.accessibilityValue != target {
                        item.accessibilityValue = target
                    }
                }
                if matched { self.applied = wanted }
            }
        }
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
        navigationDestination(for: ThreadRoute.self) { ThreadView(ref: $0.ref) }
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
    /// "4 min. ago", or nothing when the host did not say. Cached per second under a minute, per 30s beyond.
    static func ago(_ iso: String?) -> String? {
        guard let parsed = date(iso) else { return nil }
        let now = Date()
        let delta = now.timeIntervalSince(parsed)
        let step: Double = abs(delta) < 60 ? 1 : 30
        let bucket = Int(floor(delta / step))
        let key = "\(Int(step))|\(bucket)|\(Locale.current.identifier)" as NSString
        if let hit = agoCache.object(forKey: key) { return hit as String }
        let formatted = relative.localizedString(for: parsed, relativeTo: now)
        agoCache.setObject(formatted as NSString, forKey: key)
        return formatted
    }
    /// A card's or row's second line: the agent, the project and the computer.
    static func place(_ row: HostedThread) -> String {
        [provider(row.thread.providerId), row.project, row.computer].compactMap { $0 }.joined(separator: " · ")
    }
    static func duration(_ ms: Double?) -> String? {
        guard let ms, ms >= 1000 else { return nil }
        let seconds = Int(ms / 1000)
        return StepRun.clock(seconds)
    }
}

/// Says what just happened, above whatever page is open: a problem until dismissed, a confirmation for a few seconds.
struct FeedbackBanner: View {
    @EnvironmentObject var model: AppModel
    var body: some View {
        if let feedback = model.feedback {
            HStack(alignment: .top, spacing: Space.s2) {
                Text(feedback).font(.sotto(.small)).foregroundStyle(Palette.ink)
                    .fixedSize(horizontal: false, vertical: true)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.vertical, Space.s3)
                    .paragraphDirection()
                Button { model.feedback = nil } label: {
                    Image(systemName: "xmark").font(.system(size: 13, weight: .semibold)).foregroundStyle(Palette.muted)
                        .frame(width: 44, height: 44).contentShape(Rectangle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel("Dismiss message")
            }
            .padding(.leading, Space.s4)
            .glass(in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .accessibilityAddTraits(.updatesFrequently)
            .transition(.opacity)
            .task(id: model.passing) {
                if let id = model.passing, model.confirmationShown(id) { UIAccessibility.post(notification: .announcement, argument: feedback) }
            }
        }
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
            .failedEdge(tint: 0.09)
            .background(Palette.surface, in: RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .clipShape(RoundedRectangle(cornerRadius: Radius.md, style: .continuous))
            .overlay(RoundedRectangle(cornerRadius: Radius.md, style: .continuous).strokeBorder(Palette.hairline, lineWidth: 1))
        } else {
            FeedbackBanner()
        }
    }
}
