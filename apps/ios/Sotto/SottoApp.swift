import SwiftUI
import QuickLook
import UserNotifications
import SottoCore
#if DEBUG && os(iOS)
import UIKit

/// Process-lifetime Darwin notification bridge for in-process UI fixture resets (`FocusJourneyTests`).
/// Absent from Release and activated only when `SottoApp.startedReusableFixture` is true.
private enum FixtureResetChannel {
    static let darwinName = "app.sotto.ui.fixture-reset"
    static let localNotification = Notification.Name("SottoFixtureResetRequested")
    @MainActor private static var registered = false
    @MainActor private static var inFlightEpoch = 0
    @MainActor private static var keyboardVisible = false
    @MainActor private static var nextWaiterID = 0
    @MainActor private static var keyboardHideWaiters: [Int: CheckedContinuation<Void, Never>] = [:]

    @MainActor static func startIfNeeded() {
        guard !registered else { return }
        registered = true
        _ = NotificationCenter.default.addObserver(forName: UIResponder.keyboardWillShowNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { FixtureResetChannel.keyboardVisible = true }
        }
        _ = NotificationCenter.default.addObserver(forName: UIResponder.keyboardDidHideNotification, object: nil, queue: .main) { _ in
            MainActor.assumeIsolated { FixtureResetChannel.keyboardDidHide() }
        }
        CFNotificationCenterAddObserver(
            CFNotificationCenterGetDarwinNotifyCenter(),
            nil,
            { _, _, _, _, _ in
                Task { @MainActor in
                    NotificationCenter.default.post(name: FixtureResetChannel.localNotification, object: nil)
                }
            },
            darwinName as CFString,
            nil,
            .deliverImmediately
        )
    }

    @MainActor private static func keyboardDidHide() {
        keyboardVisible = false
        let waiters = keyboardHideWaiters
        keyboardHideWaiters.removeAll()
        for continuation in waiters.values { continuation.resume() }
    }

    @MainActor static func beginReset(epoch: Int) -> Bool {
        guard epoch > inFlightEpoch else { return false }
        inFlightEpoch = epoch
        return true
    }

    @MainActor static func isCurrentReset(epoch: Int) -> Bool { epoch == inFlightEpoch }

    /// Writes the bare epoch integer atomically to `<resetPath>.ack` on the next main runloop turn after SwiftUI
    /// mounts the new epoch overlay, so `FocusJourneyTests` can wait for reset completion on the local filesystem
    /// before checking the `ui-fixture-epoch-<n>` accessibility marker. Keep the `.ack` suffix and bare-epoch format
    /// in sync with `FocusJourneyTests.fixtureResetAckFile(for:)`.
    @MainActor static func acknowledgeReset(epoch: Int, resetPath: String?) {
        guard let resetPath, epoch > 0 else { return }
        let ackURL = URL(fileURLWithPath: resetPath + ".ack")
        DispatchQueue.main.async {
            MainActor.assumeIsolated {
                guard epoch == inFlightEpoch else { return }
                do {
                    try Data("\(epoch)".utf8).write(to: ackURL, options: .atomic)
                } catch {
                    NSLog("ui-fixture-reset: failed to write ack for epoch %ld: %@", epoch, String(describing: error))
                }
            }
        }
    }

    /// Dismisses any visible software keyboard while the current view hierarchy is still mounted and waits for
    /// `keyboardDidHideNotification` (capped at 1 s) before tearing down `RootView`, so iOS's remote keyboard
    /// transition cannot leave UIKit's animation counter non-zero on non-Reduce-Motion simulators.
    @MainActor static func dismissKeyboardAndWait() async {
        let wasVisible = keyboardVisible
        for scene in UIApplication.shared.connectedScenes {
            guard let windowScene = scene as? UIWindowScene else { continue }
            for window in windowScene.windows {
                window.endEditing(true)
            }
        }
        guard wasVisible else { return }
        if keyboardVisible {
            nextWaiterID &+= 1
            let id = nextWaiterID
            await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
                keyboardHideWaiters[id] = continuation
                Task { @MainActor in
                    try? await Task.sleep(for: .seconds(1))
                    if let pending = keyboardHideWaiters.removeValue(forKey: id) {
                        pending.resume()
                    }
                }
            }
        }
        try? await Task.sleep(for: .milliseconds(50))
    }
}

/// Tiny all-but-invisible accessibility marker drawn in the Debug fixture overlay for XCUITest verification.
private struct FixtureMarker: View {
    let id: String
    var body: some View {
        Text(verbatim: id).font(.system(size: 2)).opacity(0.02).allowsHitTesting(false)
            .accessibilityIdentifier(id)
    }
}

/// Exposes SwiftUI's `@Environment(\.accessibilityReduceMotion)` inside the Debug fixture overlay so
/// `FocusJourneyTests` can prove Sotto itself sees Reduce Motion enabled on the large simulator.
private struct ReduceMotionProbe: View {
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    var body: some View {
        if reduceMotion {
            FixtureMarker(id: "ui-reduce-motion-on")
        }
    }
}
#endif

@main struct SottoApp: App {
    /// Held, not watched. As a `@StateObject` the scene ran again on every change the model publishes, an update to any
    /// thread included, and handed the window its tint, theme and the rest anew each time, so every view that reads its
    /// environment, its text and its UIKit views were checked again several times a second while the user typed. The
    /// views below watch what they show of the model themselves.
    @State private var model: AppModel
    @StateObject private var previews = PhotoPreviews()
    @StateObject private var files = SentFiles()
    @Environment(\.scenePhase) private var phase
    #if DEBUG && os(iOS)
    /// Keep fields in sync with `FocusJourneyTests.FixtureResetRequest`.
    private struct FixtureResetRequest: Decodable {
        let epoch: Int
        let args: [String]
        let sendWatchFile: String?
    }
    /// Mirrors `FocusJourneyTests.isReusableLaunch` so only a clean `--ui-fixture --ui-still` launch with a reset file
    /// path can reset in-process.
    nonisolated private static func isReusableFixtureArgs(_ args: [String], requireReset: Bool) -> Bool {
        args.contains("--ui-fixture")
            && args.contains("--ui-still")
            && (!requireReset || args.contains("--reset-ui-preferences"))
            && !args.contains("-UIPreferredContentSizeCategoryName")
            && !args.contains(where: { $0.hasPrefix("--bench-") })
    }
    private static let fixtureResetPath: String? = {
        let env = ProcessInfo.processInfo.environment
        guard let path = env["SOTTO_FIXTURE_RESET_FILE"], !path.isEmpty,
              isReusableFixtureArgs(ProcessInfo.processInfo.arguments, requireReset: false),
              env["SOTTO_BENCH_FILE"] == nil else { return nil }
        return path
    }()
    private static var startedReusableFixture: Bool { fixtureResetPath != nil }
    /// Incremented on each in-process UI fixture reset so SwiftUI rebuilds `RootView` and `PhoneDisplayPreferences` cleanly.
    @State private var fixtureEpoch = 0
    #endif
    init() {
        // The earlier Larger text switch becomes the Larger step of the five text sizes (ADR-0051).
        PhonePreferences().migrate()
        // Set before launch finishes, so a tapped alert that launches Sotto still reaches its thread.
        UNUserNotificationCenter.current().delegate = AlertDelegate.shared
        // Made after both, as the `@StateObject` it was made it when the scene first drew.
        _model = State(initialValue: AppModel())
        #if DEBUG && os(iOS)
        if Self.startedReusableFixture {
            FixtureResetChannel.startIfNeeded()
        }
        #endif
    }
    #if DEBUG && os(iOS)
    /// Resets the UI fixture in-process for `FocusJourneyTests` when signalled via Darwin notification + atomic reset
    /// file (`SOTTO_FIXTURE_RESET_FILE`), avoiding repeated cold simulator launches and XCUITest session setups between
    /// journeys. Absent from Release. Keep the exclusion list in sync with `FocusJourneyTests.isReusableLaunch`.
    @MainActor private func handleFixtureReset() {
        guard let path = Self.fixtureResetPath,
              let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
              let request = try? JSONDecoder().decode(FixtureResetRequest.self, from: data),
              request.epoch > fixtureEpoch,
              Self.isReusableFixtureArgs(request.args, requireReset: true),
              FixtureResetChannel.beginReset(epoch: request.epoch) else { return }
        Task { @MainActor in
            await FixtureResetChannel.dismissKeyboardAndWait()
            guard request.epoch > fixtureEpoch, FixtureResetChannel.isCurrentReset(epoch: request.epoch) else { return }
            files.background()
            previews.resetForFixture()
            AlertCenter.shared.resetForFixture()
            resetThreadViewFixtureCaches()
            model.stopForFixtureReset()
            SendWatch.resetForFixture(reportPath: request.sendWatchFile)
            DebugFlags.setArguments(request.args)
            var transaction = Transaction(animation: nil)
            transaction.disablesAnimations = true
            withTransaction(transaction) {
                model = AppModel()
                fixtureEpoch = request.epoch
            }
        }
    }
    #endif
    private var sceneContent: some View {
        RootView().environment(\.unwatchedModel, model).environmentObject(model).environmentObject(model.draftStore).environmentObject(model.draftPresenceStore)
            .environmentObject(model.detailStore).environmentObject(model.detailMetaStore)
            .environmentObject(model.watcherStore).environmentObject(model.watcherMetaStore)
            .environmentObject(previews)
            .environmentObject(files)
            // A sent file opens in Quick Look over whatever is showing; its copy goes when the preview closes.
            .quickLookPreview($files.shown)
            .font(.sotto(.body))
            .foregroundStyle(Palette.ink)
            .overlay {
                if phase != .active {
                    Rectangle().fill(Palette.canvas).ignoresSafeArea()
                        .overlay(Text("Sotto").font(.sotto(.title, .bold)).foregroundStyle(Palette.ink))
                }
            }
            .task {
                // A sent reply's photos are drawn from this iPhone's own copies until the thread is read again.
                model.photosSent = { [weak previews] photos, ref in previews?.keep(photos, ref: ref) }
                // Local alerts while Sotto runs (ADR-0051); the model decides what is news.
                AlertCenter.shared.attach(model)
                model.phase(phase)
                if phase == .active { model.takeShares() }
            }
            .onChange(of: phase) { _, value in
                model.phase(value)
                if value == .active { model.takeShares() }
                if value == .background { files.background() }
            }
            .onOpenURL { url in
                if url.scheme == ShareInbox.openURL.scheme { model.takeShares() }
                else if url.scheme == ConnectLink.scheme { model.readConnectLink(url.absoluteString) }
            }
            .modifier(PhoneDisplayPreferences())
            // In Arabic and Urdu the window keeps its English layout; only paragraph text runs right to left,
            // inside its own box (`paragraphDirection()`). Fonts follow the interface language, so Chinese and
            // Japanese get their own glyph shapes (ADR-0123).
            .environment(\.layoutDirection, .leftToRight)
            .typesettingLanguage(Locale.Language(identifier: Interface.language))
    }
    var body: some Scene {
        WindowGroup {
            #if DEBUG && os(iOS)
            if Self.startedReusableFixture {
                sceneContent
                    .id(fixtureEpoch)
                    .overlay(alignment: .topLeading) {
                        ZStack(alignment: .topLeading) {
                            if fixtureEpoch > 0 {
                                // Drawn all but invisibly so XCUITest sees the new epoch once SwiftUI renders the reset tree.
                                let epoch = fixtureEpoch
                                FixtureMarker(id: "ui-fixture-epoch-\(epoch)")
                                    .id(epoch)
                                    .onAppear {
                                        FixtureResetChannel.acknowledgeReset(epoch: epoch, resetPath: Self.fixtureResetPath)
                                    }
                            }
                            ReduceMotionProbe()
                        }
                    }
                    .onReceive(NotificationCenter.default.publisher(for: FixtureResetChannel.localNotification)) { _ in
                        handleFixtureReset()
                    }
            } else {
                sceneContent
            }
            #else
            sceneContent
            #endif
        }
    }
}
