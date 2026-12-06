import SwiftUI
import QuickLook
import UserNotifications
import SottoCore

@main struct SottoApp: App {
    /// Held, not watched. As a `@StateObject` the scene ran again on every change the model publishes, an update to any
    /// thread included, and handed the window its tint, theme and the rest anew each time, so every view that reads its
    /// environment, its text and its UIKit views were checked again several times a second while the user typed. The
    /// views below watch what they show of the model themselves.
    @State private var model: AppModel
    @StateObject private var previews = PhotoPreviews()
    @StateObject private var files = SentFiles()
    @Environment(\.scenePhase) private var phase
    init() {
        // The earlier Larger text switch becomes the Larger step of the five text sizes (ADR-0051).
        PhonePreferences().migrate()
        // Set before launch finishes, so a tapped alert that launches Sotto still reaches its thread.
        UNUserNotificationCenter.current().delegate = AlertDelegate.shared
        // Made after both, as the `@StateObject` it was made it when the scene first drew.
        _model = State(initialValue: AppModel())
    }
    var body: some Scene {
        WindowGroup {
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
                .onOpenURL { url in if url.scheme == ShareInbox.openURL.scheme { model.takeShares() } }
                .modifier(PhoneDisplayPreferences())
                // In Arabic and Urdu the window keeps its English layout; only paragraph text runs right to left,
                // inside its own box (`paragraphDirection()`). Fonts follow the interface language, so Chinese and
                // Japanese get their own glyph shapes (ADR-0123).
                .environment(\.layoutDirection, .leftToRight)
                .typesettingLanguage(Locale.Language(identifier: Interface.language))
        }
    }
}
