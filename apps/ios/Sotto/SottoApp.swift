import SwiftUI
import QuickLook
import UserNotifications
import SottoCore
#if DEBUG && os(iOS)
import UIKit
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
    /// Mirrors `FocusJourneyTests.canKeepProcessForReuse` so only a clean `--ui-fixture --ui-still` launch can reset in-process.
    private static func isReusableFixtureArgs(_ args: [String], requireReset: Bool) -> Bool {
        args.contains("--ui-fixture")
            && args.contains("--ui-still")
            && (!requireReset || args.contains("--reset-ui-preferences"))
            && !args.contains("-UIPreferredContentSizeCategoryName")
            && !args.contains("--ui-files")
            && !args.contains("--ui-shared")
            && !args.contains(where: { $0.hasPrefix("--bench-") })
    }
    private static let startedReusableFixture: Bool = {
        let env = ProcessInfo.processInfo.environment
        return isReusableFixtureArgs(ProcessInfo.processInfo.arguments, requireReset: false)
            && env["SOTTO_BENCH_FILE"] == nil
            && env["SOTTO_SEND_WATCH_FILE"] == nil
    }()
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
    }
    @MainActor private func handleOpenURL(_ url: URL) {
        #if DEBUG && os(iOS)
        if handleFixtureReset(url) { return }
        #endif
        if url.scheme == ShareInbox.openURL.scheme { model.takeShares() }
    }
    #if DEBUG && os(iOS)
    /// Resets the UI fixture in-process for `FocusJourneyTests` when launched as a clean `--ui-fixture --ui-still`
    /// process, avoiding repeated cold simulator launches between journeys. Absent from Release. Keep the exclusion
    /// list in sync with `FocusJourneyTests.canKeepProcessForReuse`.
    @MainActor private func handleFixtureReset(_ url: URL) -> Bool {
        guard Self.startedReusableFixture,
              url.scheme == ShareInbox.openURL.scheme,
              url.host == DebugFlags.fixtureResetHost,
              let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems,
              let epochText = items.first(where: { $0.name == "epoch" })?.value,
              let epoch = Int(epochText), epoch > fixtureEpoch,
              let argsText = items.first(where: { $0.name == "args" })?.value,
              let argsData = argsText.data(using: .utf8),
              let newArgs = try? JSONDecoder().decode([String].self, from: argsData),
              Self.isReusableFixtureArgs(newArgs, requireReset: true) else { return false }
        UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
        files.background()
        previews.resetForFixture()
        AlertCenter.shared.resetForFixture()
        resetThreadViewFixtureCaches()
        model.stopForFixtureReset()
        DebugFlags.setArguments(newArgs)
        model = AppModel()
        fixtureEpoch = epoch
        return true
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
            // Share to Sotto opens the app with this when it has left something in the inbox (ADR-0157).
            .onOpenURL { url in handleOpenURL(url) }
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
                        if fixtureEpoch > 0 {
                            // Drawn all but invisibly so XCUITest sees the new epoch once SwiftUI renders the reset tree.
                            Text(verbatim: "\(fixtureEpoch)").font(.system(size: 2)).opacity(0.02).allowsHitTesting(false)
                                .accessibilityLabel("ui-fixture-epoch-\(fixtureEpoch)")
                                .accessibilityIdentifier("ui-fixture-epoch-\(fixtureEpoch)")
                        }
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
