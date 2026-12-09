import SwiftUI
import UIKit
import PhotosUI
import UniformTypeIdentifiers
import AVFoundation
import AVKit
import ImageIO
import SottoCore

// MARK: Sent photos

/// Sent photos and agent pictures as a thread draws them: fetched from their computer when in view, kept in memory while
/// the app runs, and backed by `ThumbnailDiskCache` in `Caches` keyed by `(digest, edge)` so reconnects reuse unchanged
/// thumbnails. A tile that scrolls away before its turn is never fetched.
@MainActor final class PhotoPreviews: ObservableObject {
    /// A sent photo by its message and attachment; an agent's picture (ADR-0170) by its step, with `attachmentID` its
    /// handle's ID and `messageID` the step's. `digest` carries the content SHA-256 when known for disk thumbnail caching.
    struct Key: Hashable { let ref: ThreadRef; let messageID: String; let attachmentID: String; var activityID: String? = nil; var digest: String? = nil }
    private final class Box { let image: CGImage; init(_ image: CGImage) { self.image = image } }
    private let thumbnails: NSCache<NSString, Box> = {
        let cache = NSCache<NSString, Box>(); cache.countLimit = 150; cache.totalCostLimit = 64 * 1024 * 1024; return cache
    }()
    /// Bounds concurrent thumbnail load/decode pipelines so fast scrolling never piles up off-screen fetches.
    private static let maxConcurrentThumbnails = 4
    private var activeThumbnails = 0
    private var thumbnailWaiters: [(key: Key, continuation: CheckedContinuation<Bool, Never>)] = []
    private var loading: [Key: Task<CGImage?, Never>] = [:]
    /// How many thumbnails, and separately how many open viewers, show each photo now.
    private var shown: [Key: Int] = [:]
    private var viewed: [Key: Int] = [:]
    /// The last photo opened full size, so swiping back to it doesn't fetch it again.
    private var opened: (key: Key, image: CGImage)?
    private var openingFull: [Key: Task<CGImage?, Never>] = [:]
    private var resetGeneration = 0

    private static func name(_ ref: ThreadRef, _ attachmentID: String, activityID: String? = nil) -> NSString {
        (activityID.map { "\(ref.id)/\($0)/\(attachmentID)" } ?? "\(ref.id)/\(attachmentID)") as NSString
    }
    func cached(_ key: Key) -> CGImage? { thumbnails.object(forKey: Self.name(key.ref, key.attachmentID, activityID: key.activityID))?.image }
    /// Keeps the thumbnails of a reply this iPhone just sent under their staged IDs, which its message's photos
    /// carry, so the thread draws them without asking the computer for them.
    func keep(_ photos: [DraftPhoto], ref: ThreadRef) {
        for photo in photos {
            guard let id = photo.staged?.id, let image = photo.prepared?.thumbnail else { continue }
            thumbnails.setObject(Box(image), forKey: Self.name(ref, id), cost: image.bytesPerRow * image.height)
        }
    }
    func appeared(_ key: Key) { shown[key, default: 0] += 1 }
    func disappeared(_ key: Key) {
        shown[key] = (shown[key] ?? 1) > 1 ? shown[key]! - 1 : nil
        if (shown[key] ?? 0) == 0 { dropThumbnailWaiters(for: key) }
    }
    /// A closed viewer's full-size photo is never fetched, even while its thumbnail is still in the thread.
    func viewerOpened(_ key: Key) { viewed[key, default: 0] += 1 }
    func viewerClosed(_ key: Key) { viewed[key] = (viewed[key] ?? 1) > 1 ? viewed[key]! - 1 : nil }
    #if DEBUG && os(iOS)
    /// Cancels in-flight preview loads and clears cached thumbnails between in-process UI fixture journeys.
    func resetForFixture() {
        resetGeneration &+= 1
        for task in loading.values { task.cancel() }
        for task in openingFull.values { task.cancel() }
        loading.removeAll()
        openingFull.removeAll()
        let waiters = thumbnailWaiters
        thumbnailWaiters.removeAll()
        activeThumbnails = 0
        for waiter in waiters { waiter.continuation.resume(returning: false) }
        thumbnails.removeAllObjects()
        shown.removeAll()
        viewed.removeAll()
        opened = nil
    }
    #endif
    private func dropThumbnailWaiters(for key: Key) {
        var kept: [(key: Key, continuation: CheckedContinuation<Bool, Never>)] = []
        for waiter in thumbnailWaiters {
            if waiter.key == key { waiter.continuation.resume(returning: false) }
            else { kept.append(waiter) }
        }
        thumbnailWaiters = kept
    }
    private func acquireThumbnailSlot(for key: Key) async -> Bool {
        guard (shown[key] ?? 0) > 0, !Task.isCancelled else { return false }
        if activeThumbnails < Self.maxConcurrentThumbnails {
            activeThumbnails += 1
            return true
        }
        return await withCheckedContinuation { continuation in
            thumbnailWaiters.append((key: key, continuation: continuation))
        }
    }
    private func releaseThumbnailSlot() {
        while !thumbnailWaiters.isEmpty {
            let next = thumbnailWaiters.removeFirst()
            if (shown[next.key] ?? 0) > 0 {
                next.continuation.resume(returning: true)
                return
            }
            next.continuation.resume(returning: false)
        }
        activeThumbnails = max(0, activeThumbnails - 1)
    }
    func thumbnail(_ key: Key, model: AppModel) async -> CGImage? {
        if let hit = cached(key) { return hit }
        if let running = loading[key] { return await running.value }
        guard (shown[key] ?? 0) > 0 else { return nil }
        let generation = resetGeneration
        let task = Task { [weak self] () -> CGImage? in
            guard let self, self.resetGeneration == generation else { return nil }
            guard await self.acquireThumbnailSlot(for: key) else { return nil }
            defer { if self.resetGeneration == generation { self.releaseThumbnailSlot() } }
            guard !Task.isCancelled, self.resetGeneration == generation, (self.shown[key] ?? 0) > 0 else { return nil }
            // At the thumbnail's own edge, from disk cache or a computer that makes the copy (ADR-0170, November 10 amendment).
            let data = await model.photoBytes(key.ref, messageID: key.messageID, attachmentID: key.attachmentID, activityID: key.activityID,
                                              edge: PhotoPipeline.thumbnailEdge, digest: key.digest) {
                self.resetGeneration == generation && (self.shown[key] ?? 0) > 0
            }
            guard !Task.isCancelled, self.resetGeneration == generation, (self.shown[key] ?? 0) > 0,
                  let data, let image = await PhotoPipeline.image(data, edge: PhotoPipeline.thumbnailEdge) else { return nil }
            guard self.resetGeneration == generation else { return nil }
            BenchProbe.count("pictures.decoded")
            self.thumbnails.setObject(Box(image), forKey: PhotoPreviews.name(key.ref, key.attachmentID, activityID: key.activityID), cost: image.bytesPerRow * image.height)
            return image
        }
        loading[key] = task
        let image = await task.value
        if resetGeneration == generation { loading[key] = nil }
        return image
    }
    /// A sent photo at about the size of the screen, for the viewer. Asked for once however often it is opened,
    /// and not at all if the viewer has closed before its turn on the computer comes.
    func full(_ key: Key, model: AppModel) async -> CGImage? {
        if let opened, opened.key == key { return opened.image }
        if let running = openingFull[key] { return await running.value }
        let generation = resetGeneration
        let task = Task { [weak self] () -> CGImage? in
            guard let data = await model.photoBytes(key.ref, messageID: key.messageID, attachmentID: key.attachmentID, activityID: key.activityID, wanted: {
                self?.resetGeneration == generation && (self?.viewed[key] ?? 0) > 0
            }), let image = await PhotoPipeline.image(data, edge: PhotoPipeline.screenEdge) else { return nil }
            guard let self, self.resetGeneration == generation else { return nil }
            self.opened = (key, image)
            return image
        }
        openingFull[key] = task
        let image = await task.value
        if resetGeneration == generation { openingFull[key] = nil }
        return image
    }
}

/// A user message's photos its computer keeps, each standing on its own above the words, as in Messages: a press opens
/// them full screen. A thread's and Watcher's conversation draw them the same way.
struct SentPhotoButtons: View {
    let ref: ThreadRef
    let messageID: String
    let photos: [Attachment]
    let open: (OpenPhotos) -> Void
    var body: some View {
        ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
            Button { open(OpenPhotos(ref: ref, messageID: messageID, photos: photos, index: index)) } label: {
                SentPhotoView(key: PhotoPreviews.Key(ref: ref, messageID: messageID, attachmentID: photo.id, digest: photo.digest), name: photo.name)
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Open photo \(photo.name)")
        }
    }
}

/// The photos of one message in a thread, or the pictures of one run of steps: what a press opens full screen.
struct OpenPhotos: Identifiable {
    struct Item: Identifiable {
        let key: PhotoPreviews.Key; let name: String
        /// An agent's picture's callouts (ADR-0170, part 6), its size in pixels, and who placed them.
        var callouts: [Activity.Media.Callout] = []
        var size: MarkupSize? = nil
        var by: String? = nil
        var id: String { (key.activityID ?? "") + "/" + key.attachmentID }
    }
    let ref: ThreadRef; let id: String; let items: [Item]; var index: Int
    init(ref: ThreadRef, messageID: String, photos: [Attachment], index: Int) {
        self.ref = ref; self.id = messageID; self.index = index
        self.items = photos.map { Item(key: PhotoPreviews.Key(ref: ref, messageID: messageID, attachmentID: $0.id, digest: $0.digest), name: $0.name) }
    }
    init(ref: ThreadRef, id: String, items: [Item], index: Int) { self.ref = ref; self.id = id; self.items = items; self.index = index }
}

/// One sent photo in the thread, at its own shape. It shows a placeholder until its thumbnail arrives.
struct SentPhotoView: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var previews: PhotoPreviews
    let key: PhotoPreviews.Key
    let name: String
    @State private var image: CGImage?
    @State private var missing = false
    var body: some View {
        // A photo already in memory takes its own shape on its first layout, so a row made again as it scrolls back into
        // view keeps its height rather than growing from the placeholder under the reader.
        let shown = image ?? previews.cached(key)
        Group {
            if let shown {
                Image(decorative: shown, scale: 1).resizable().scaledToFill()
            } else {
                ZStack {
                    Rectangle().fill(Palette.raised)
                    if missing { Image(systemName: "photo").font(.title2).foregroundStyle(Palette.muted) }
                    else { ProgressView() }
                }
            }
        }
        .frame(width: Self.size(shown).width, height: Self.size(shown).height)
        .clipShape(RoundedRectangle(cornerRadius: 16))
        .onAppear { previews.appeared(key) }
        .onDisappear { previews.disappeared(key) }
        .task(id: key) {
            if image == nil { image = previews.cached(key) }
            if image == nil { image = await previews.thumbnail(key, model: model); missing = image == nil }
        }
    }
    /// At most 220 by 240 points, at the photo's own shape once it is known.
    private static func size(_ image: CGImage?) -> CGSize {
        guard let image, image.width > 0, image.height > 0 else { return CGSize(width: 160, height: 160) }
        let scale = min(220 / Double(image.width), 240 / Double(image.height))
        return CGSize(width: max(60, Double(image.width) * scale), height: max(60, Double(image.height) * scale))
    }
}

/// A message's photos full screen, one at a time; swipe for the others. Given the reply box they would go to, and on a
/// computer that shows its agents' pictures, Mark up opens the one shown in the mark-up editor (ADR-0170, part 5).
struct PhotoViewer: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var previews: PhotoPreviews
    @Environment(\.dismiss) private var dismiss
    @Environment(\.scenePhase) private var phase
    @State var opened: OpenPhotos
    /// The reply box a marked copy goes into: the thread's, or Watcher's.
    var box: PhotoBox? = nil
    @State private var marking: MarkupTarget?
    @State private var markRefusal: String?
    /// The pictures the pages on screen are showing, the same images, so Mark up opens the one shown and fetches nothing.
    @State private var shown: [PhotoPreviews.Key: CGImage] = [:]
    @State private var closeAfterMarking = false
    var body: some View {
        VStack(spacing: 0) {
            HStack {
                Button("Done") { dismiss() }.fontWeight(.semibold).frame(minHeight: 44)
                Spacer()
                if opened.items.count > 1 { Text("\(opened.index + 1) of \(opened.items.count)").foregroundStyle(Palette.muted) }
                if let box, model.showsAgentPictures(box.hostID) {
                    Button("Mark up") { markUp(box) }.fontWeight(.semibold).frame(minHeight: 44).padding(.leading, 12)
                        .accessibilityIdentifier("photo-mark-up")
                }
            }.padding(.horizontal, 20).foregroundStyle(Palette.ink)
            if let markRefusal {
                Text(markRefusal).font(.sotto(.small)).foregroundStyle(Palette.ink).multilineTextAlignment(.center)
                    .padding(.horizontal, 20).paragraphDirection()
            }
            TabView(selection: $opened.index) {
                ForEach(Array(opened.items.enumerated()), id: \.element.id) { index, item in
                    FullPhoto(key: item.key, name: item.name, callouts: item.callouts, isSelected: index == opened.index) { shown[item.key] = $0 }.tag(index)
                }
            }.tabViewStyle(.page(indexDisplayMode: opened.items.count > 1 ? .always : .never))
            Text(opened.items[safe: opened.index]?.name ?? "").font(.footnote).foregroundStyle(Palette.muted)
                .lineLimit(1).truncationMode(.middle).padding(.horizontal, 20).padding(.vertical, 12)
            // The agent's callouts on the picture shown (ADR-0170, part 6), listed by their numbers under it.
            if let item = opened.items[safe: opened.index], !item.callouts.isEmpty {
                VStack(alignment: .leading, spacing: 8) {
                    Text("Callouts from \(item.by ?? "")").font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
                        .accessibilityAddTraits(.isHeader)
                    CalloutNotes.Bounded(callouts: item.callouts, height: 160)
                }
                .padding(.horizontal, 20).padding(.bottom, 12)
            }
        }
        .background(Palette.canvas)
        // A full-screen cover sits above the root's own cover, so it covers itself while Sotto isn't in front,
        // and the app switcher never shows a photo.
        .overlay {
            if phase != .active {
                Rectangle().fill(Palette.canvas).ignoresSafeArea().overlay(Text("Sotto").font(.title2).foregroundStyle(Palette.ink))
            }
        }
        .accessibilityAction(.escape) { dismiss() }
        .onChange(of: opened.index) { _, _ in markRefusal = nil }
        .fullScreenCover(item: $marking, onDismiss: { if closeAfterMarking { dismiss() } }) { target in
            MarkupEditor(target: target) { closeAfterMarking = true }
        }
    }

    /// Opens the picture shown in the editor, the image its page already holds, unless its reply can't take it. It asks
    /// the computer for nothing (ADR-0170, decision 18).
    private func markUp(_ box: PhotoBox) {
        if let refusal = model.markedCopyRefusal(box) { markRefusal = refusal; return }
        guard let item = opened.items[safe: opened.index] else { return }
        guard let image = shown[item.key] else {
            markRefusal = String(localized: "This picture is still loading. Try again in a moment.")
            return
        }
        marking = MarkupTarget(image: image, name: item.name, box: box, callouts: item.callouts, calloutsBy: item.by)
    }
}

private struct FullPhoto: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var previews: PhotoPreviews
    let key: PhotoPreviews.Key
    let name: String
    /// The agent's callouts on it (part 6), drawn over the picture where it sits.
    var callouts: [Activity.Media.Callout] = []
    /// Only the active page in `TabView` fetches unresized full-resolution bytes (`edge: nil`); off-screen pages show
    /// any already-cached thumbnail without triggering full-resolution network downloads.
    let isSelected: Bool
    /// Tells the viewer which image this page shows, and nil once it goes.
    var showing: (CGImage?) -> Void = { _ in }
    @Environment(\.sottoTheme) private var theme
    @State private var image: CGImage?
    @State private var missing = false
    @State private var viewingActive = false
    var body: some View {
        let shownImage = image ?? previews.cached(key)
        ZStack {
            if let shownImage {
                Image(shownImage, scale: 1, label: Text("Photo: \(name)")).resizable().scaledToFit()
                    .overlay { if !callouts.isEmpty { CalloutLayer(callouts: callouts, image: shownImage, fills: false, theme: theme) } }
            } else if missing {
                Text("This photo couldn’t be loaded from \(model.name(key.ref.hostID)). Nothing was lost. Try again when it’s connected.", comment: "%@ is the computer’s name.")
                    .multilineTextAlignment(.center).foregroundStyle(Palette.muted).padding(32)
                    .paragraphDirection()
            } else { ProgressView() }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .onAppear { setViewing(isSelected) }
        .onChange(of: isSelected) { _, selected in setViewing(selected) }
        .onDisappear { setViewing(false); showing(nil) }
        .task(id: isSelected ? key : nil) {
            guard isSelected else { return }
            setViewing(true)
            if let image { showing(image); return }
            missing = false
            let loaded = await previews.full(key, model: model)
            guard !Task.isCancelled, isSelected else { return }
            image = loaded
            missing = loaded == nil
            showing(loaded)
        }
    }
    private func setViewing(_ active: Bool) {
        guard active != viewingActive else { return }
        viewingActive = active
        if active { previews.viewerOpened(key) } else { previews.viewerClosed(key) }
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? { indices.contains(index) ? self[index] : nil }
}

// MARK: The reply box's photos

/// The photos waiting in a reply box, at their own shape, then its videos as square tiles (ADR-0131, November 9 amendment),
/// each with its own Remove button.
struct DraftPhotoStrip: View {
    @EnvironmentObject var model: AppModel
    let box: PhotoBox
    var body: some View {
        let photos = model.photos(box), videos = model.videos(box), locked = model.preparingSends.contains(box.id)
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(alignment: .bottom, spacing: 6) {
                ForEach(Array(photos.enumerated()), id: \.element.id) { index, photo in
                    DraftPhotoView(photo: photo, number: index + 1, count: photos.count, locked: locked) { model.removePhoto(photo.id, from: box) }
                        .equatable()
                }
                ForEach(videos) { file in
                    if let video = file.video {
                        DraftVideoTile(file: file, video: video, locked: locked) { model.removeFile(file.id, from: box) }
                    }
                }
            }.padding(.top, 2)
        }.frame(height: 92)
    }
}

/// What waits in a reply box above its words, a thread's or Watcher's, as in Messages: the photos across the box, the
/// files under them as pills, and why the last one chosen wasn't added. Nothing while the box holds none of them.
struct DraftAttachments: View {
    @EnvironmentObject var model: AppModel
    let box: PhotoBox
    var body: some View {
        let photos = model.photos(box), files = model.files(box), notice = model.photoNotices[box.id]
        let videos = files.contains { $0.video != nil }, others = files.contains { $0.video == nil }
        if !photos.isEmpty || !files.isEmpty || notice != nil {
            VStack(alignment: .leading, spacing: Space.s2) {
                if !photos.isEmpty || videos { DraftPhotoStrip(box: box) }
                if let line = model.videoLine(box) { DraftVideoLine(line: line) }
                if others { DraftFilePills(box: box) }
                if let notice {
                    Text(notice).font(.sotto(.small)).foregroundStyle(Palette.dangerText).fixedSize(horizontal: false, vertical: true)
                        .paragraphDirection()
                        .padding(.horizontal, ComposerMetrics.wordsInset - ComposerMetrics.attachmentsInset)
                        .accessibilityAddTraits(.updatesFrequently)
                }
            }
            .padding([.horizontal, .top], ComposerMetrics.attachmentsInset)
            .padding(.bottom, Space.s2)
        }
    }
}

private struct DraftPhotoView: View, Equatable {
    let photo: DraftPhoto
    let number: Int
    let count: Int
    let locked: Bool
    let remove: () -> Void
    @State private var removed = 0
    static func == (a: Self, b: Self) -> Bool {
        a.photo.id == b.photo.id && a.photo.preparing == b.photo.preparing && a.photo.staging == b.photo.staging
            && a.photo.prepared?.byteCount == b.photo.prepared?.byteCount
            && a.number == b.number && a.count == b.count && a.locked == b.locked
    }
    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let thumbnail = photo.prepared?.thumbnail {
                    Image(decorative: thumbnail, scale: 1).resizable().scaledToFill()
                } else { Rectangle().fill(Palette.surface) }
            }
            .frame(width: width, height: 88)
            .overlay { if photo.preparing || photo.staging { ZStack { Rectangle().fill(Palette.canvas.opacity(0.55)); ProgressView() } } }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .accessibilityElement()
            .accessibilityLabel("Photo \(number) of \(count)")
            .accessibilityValue(photo.preparing ? String(localized: "Getting it ready", comment: "Accessibility value: a photo in the reply box is being prepared.") : photo.staging ? String(localized: "Sending it to the computer", comment: "Accessibility value: a photo in the reply box is being sent to the computer.") : String(localized: "Ready", comment: "Accessibility value: a photo in the reply box is ready to send."))
            Button {
                removed += 1
                remove()
            } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Palette.canvas)
                    .frame(width: 22, height: 22).background(Palette.ink.opacity(0.85), in: Circle())
                    .frame(width: 44, height: 44, alignment: .topTrailing).padding(4).contentShape(Rectangle())
            }
            .buttonStyle(.plain).sensoryFeedback(.impact(flexibility: .soft), trigger: removed).offset(x: 4, y: -4).disabled(locked)
            .accessibilityLabel("Remove photo \(number)")
        }
    }
    /// The photo's own shape at 88 points tall, between a tall portrait and a wide screenshot.
    private var width: Double {
        guard let thumbnail = photo.prepared?.thumbnail, thumbnail.height > 0 else { return 66 }
        return min(132, max(60, 88 * Double(thumbnail.width) / Double(thumbnail.height)))
    }
}

/// A video waiting in a reply box (ADR-0131, November 9 amendment, A · Tile): a square the photos' height with its first
/// frame, its length on a badge at the bottom, and its own Remove button. While it arrives, uploads or waits to carry on,
/// a ring over the frame shows how much has come or gone.
private struct DraftVideoTile: View {
    let file: DraftFile
    let video: DraftVideo
    let locked: Bool
    let remove: () -> Void
    @State private var removed = 0
    var body: some View {
        ZStack(alignment: .topTrailing) {
            Group {
                if let poster = video.poster {
                    Image(decorative: poster, scale: 1).resizable().scaledToFill()
                } else {
                    ZStack {
                        Rectangle().fill(Palette.raised)
                        if !file.reading { Image(systemName: "film").font(.title2).foregroundStyle(Palette.muted) }
                    }
                }
            }
            .frame(width: 88, height: 88)
            .overlay { progress }
            .overlay(alignment: .bottomLeading) { if let duration = video.duration { VideoBadge(text: Videos.length(duration)) } }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .accessibilityElement()
            .accessibilityLabel(label)
            .accessibilityValue(state)
            Button {
                removed += 1
                remove()
            } label: {
                Image(systemName: "xmark").font(.system(size: 11, weight: .bold)).foregroundStyle(Palette.canvas)
                    .frame(width: 22, height: 22).background(Palette.ink.opacity(0.85), in: Circle())
                    .frame(width: 44, height: 44, alignment: .topTrailing).padding(4).contentShape(Rectangle())
            }
            .buttonStyle(.plain).sensoryFeedback(.impact(flexibility: .soft), trigger: removed).offset(x: 4, y: -4).disabled(locked)
            .accessibilityLabel("Remove \(file.name)")
        }
    }
    /// How much has come from iCloud, or gone to the computer, from 0 to 1; nil while that isn't known yet.
    private var share: Double? {
        switch video.phase {
        case .getting: return file.reading ? video.arriving : nil
        case .uploading, .paused: return Double(video.bytesSent) / Double(max(1, file.sizeBytes))
        case .ready: return nil
        }
    }
    @ViewBuilder private var progress: some View {
        if video.phase != .ready {
            ZStack {
                Rectangle().fill(Palette.canvas.opacity(0.55))
                if let share {
                    ZStack {
                        ProgressRing(progress: share)
                        Text(verbatim: Videos.percent(share)).font(.sotto(.caption, .bold)).foregroundStyle(Palette.ink).monospacedDigit()
                    }
                    .frame(width: 46, height: 46)
                } else if file.reading {
                    ProgressView()
                }
            }
        }
    }
    private var label: String {
        guard !file.reading else { return file.name }
        let size = Files.size(file.sizeBytes)
        if let duration = video.duration {
            return String(localized: "Video \(file.name), \(Videos.length(duration)), \(size)",
                          comment: "A video waiting in the reply box: its name, its length, such as 0:48, and its size, such as 84 MB")
        }
        return String(localized: "Video \(file.name), \(size)", comment: "A video: its name, then its length, such as 0:48, or its size, such as 84 MB")
    }
    private var state: String {
        switch video.phase {
        case .getting:
            return String(localized: "file.getting-ready", defaultValue: "Getting it ready",
                          comment: "Accessibility value: a file in the reply box is being read, as a photo is prepared. Said of a file, not a photo.")
        case .uploading, .paused: return Videos.percent(share ?? 0)
        case .ready:
            return String(localized: "video.ready", defaultValue: "Ready",
                          comment: "Accessibility value: a video in the reply box is on its computer and ready to send. Said of a video, not a photo.")
        }
    }
}

/// A video's length, or its size, on its tile's bottom edge, after a play symbol that says the tile is a video.
private struct VideoBadge: View {
    let text: String
    var body: some View {
        HStack(spacing: 3) {
            Image(systemName: "play.fill").font(.system(size: 8, weight: .bold))
            Text(verbatim: text).monospacedDigit()
        }
        .font(.sotto(.caption, .semibold)).foregroundStyle(Palette.canvas)
        .padding(.horizontal, 5).padding(.vertical, 1)
        .background(Palette.ink.opacity(0.85), in: RoundedRectangle(cornerRadius: 6, style: .continuous))
        .padding(5)
        .accessibilityHidden(true)
    }
}

/// A user message's videos, each a tile standing above its words (ADR-0131, November 9 amendment): its first frame while
/// this iPhone still has it, a film symbol on a plain tile otherwise, and its length, or its size, on a badge. A press says
/// where the video is; it doesn't play here. A thread's and Watcher's conversation draw them the same way.
struct SentVideoTiles: View {
    @Environment(\.unwatchedModel) private var unwatchedModel
    let ref: ThreadRef
    let videos: [Attachment]
    var body: some View {
        ForEach(videos) { video in
            let frame = unwatchedModel?.videoFrames.frame(forAttachment: video.id)
            let badge = frame?.duration.map(Videos.length) ?? video.sizeBytes.flatMap { $0 > 0 ? Files.size($0) : nil }
            Button { tell(where: video) } label: {
                Group {
                    if let poster = frame?.poster {
                        Image(decorative: poster, scale: 1).resizable().scaledToFill()
                    } else {
                        ZStack {
                            Rectangle().fill(Palette.raised)
                            Image(systemName: "film").font(.title2).foregroundStyle(Palette.muted)
                        }
                    }
                }
                .frame(width: 150, height: 150)
                .overlay(alignment: .bottomLeading) { if let badge { VideoBadge(text: badge) } }
                .clipShape(RoundedRectangle(cornerRadius: 16))
            }
            .buttonStyle(.plain)
            // Named for what a press does; its length, or its size, is its value.
            .accessibilityLabel(String(localized: "Show where \(video.name) is kept",
                                       comment: "The name of a sent video's tile in a thread: pressing it says where the video is kept. %@ is the video's file name, such as IMG_0412.MOV"))
            .accessibilityValue(badge ?? "")
        }
    }
    /// Where the video is: on its computer, in the thread's working folder, where the agent reads it.
    private func tell(where video: Attachment) {
        guard let model = unwatchedModel else { return }
        let computer = model.name(ref.hostID), folder = Interface.isolated(".sotto/attachments")
        model.feedback = String(localized: "This video is on \(computer), in the thread’s working folder under \(folder).",
                                comment: "Said when a sent video is pressed. The first %@ is the computer's name; the second is a folder's path, .sotto/attachments, left as it is")
    }
}

/// The one line beneath the strip for its videos: the one uploading, paused or arriving from iCloud, else the last one up.
/// It is calm, in the muted colour, because nothing was lost even when an upload waits for its computer.
private struct DraftVideoLine: View {
    let line: VideoLine
    var body: some View {
        HStack(spacing: 0) {
            if let name = line.name {
                Text(verbatim: name).lineLimit(1).truncationMode(.middle)
                Text(verbatim: " · ").fixedSize()
            }
            Text(verbatim: line.rest).lineLimit(1).fixedSize()
        }
        .font(.sotto(.caption)).foregroundStyle(Palette.muted).monospacedDigit()
        .padding(.horizontal, ComposerMetrics.wordsInset - ComposerMetrics.attachmentsInset)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel(line.text)
        .accessibilityAddTraits(.updatesFrequently)
    }
}

// MARK: Choosing photos

/// The reply box's + button, the first in its row: Photos and videos, Camera and Files (ADR-0131 and its November 9
/// amendment). When the box can't take photos, or files, those choices stay in the menu, unavailable, with the reason beneath
/// them; a video is a file, so the library offers videos alone where only files can go, and photos alone where only photos
/// can. A thread's box and Watcher's work the same way. Whatever goes into the box, from here, a paste or the share sheet,
/// answers with the same tap.
struct AttachPhotosButton: View {
    @EnvironmentObject var model: AppModel
    let box: PhotoBox
    let small: Bool
    private enum Source { case library, camera, files }
    @State private var showingSources = false
    @State private var distanceToCardTop: CGFloat = 0
    @State private var nextPicker: Source?
    @State private var choosing = false
    @State private var shooting = false
    @State private var choosingFiles = false
    @State private var picked: [PhotosPickerItem] = []
    @ScaledMetric(relativeTo: .body) private var menuWidth: CGFloat = 208

    var body: some View {
        let reason = self.reason, fileReason = self.fileReason
        let takesVideos = fileReason == nil
        let ink = reason == nil || takesVideos ? Palette.ink : Palette.muted
        let lift = small ? ComposerMetrics.rowInset : distanceToCardTop
        let anchor = CGRect(x: 0, y: -lift, width: ComposerMetrics.button, height: 1)
        Button { showingSources.toggle() } label: {
            Image(systemName: showingSources ? "xmark" : "plus").fontWeight(.semibold)
                .foregroundStyle(showingSources ? Palette.accentText : ink)
                .composerDisc(showingSources ? Palette.accent.opacity(0.16) : Palette.fillSoft)
        }
        .buttonStyle(PressStyle())
        // Measure the full reply box so drafts and attachments stay below the popover.
        .onGeometryChange(for: CGFloat.self, of: { $0.frame(in: .named(ComposerMetrics.space)).minY }) { distanceToCardTop = $0 }
        .popover(isPresented: $showingSources, attachmentAnchor: .rect(.rect(anchor)), arrowEdge: .bottom) {
            let rows = VStack(alignment: .leading, spacing: 0) {
                sourceRow(takesVideos ? String(localized: "Photos and videos") : String(localized: "Photo library"),
                          icon: "photo.on.rectangle", source: .library, enabled: reason == nil || takesVideos)
                sourceRow(String(localized: "Camera"), icon: "camera", source: .camera, enabled: reason == nil && CameraPicker.available)
                if let reason { sourceNote(reason) }
                sourceRow(String(localized: "Files"), icon: "folder", source: .files, enabled: fileReason == nil)
                if let fileReason, fileReason != reason { sourceNote(fileReason) }
            }
            .padding(Space.s1)
            .frame(width: min(menuWidth, 280))
            ViewThatFits(in: .vertical) {
                rows.fixedSize(horizontal: false, vertical: true)
                ScrollView { rows }
            }
            .presentationCompactAdaptation(.popover)
            .presentationBackground(Palette.overlay)
            .accessibilityAction(.escape) { showingSources = false }
            .onDisappear {
                // Let iOS dismiss this presentation before handing off to the system picker.
                switch nextPicker {
                case .library: choosing = true
                case .camera: openCamera()
                case .files: choosingFiles = true
                case nil: break
                }
                nextPicker = nil
            }
        }
        .accessibilityLabel(showingSources ? String(localized: "Close") : takesVideos ? String(localized: "Attach photos, videos or files") : String(localized: "Attach photos or files"))
        .accessibilityHint([reason, fileReason].compactMap { $0 }.first ?? (takesVideos
            ? String(localized: "Choose photos and videos from the library, take a photo with the camera, or choose files.")
            : String(localized: "Choose photos from the library, take one with the camera, or choose files.")))
        .accessibilityIdentifier(watcher ? "watcher-attach-photos" : "thread-attach-photos")
        // The original files, so a video comes as it was recorded, never transcoded.
        .photosPicker(isPresented: $choosing, selection: $picked, maxSelectionCount: max(1, room),
                      selectionBehavior: .ordered, matching: libraryFilter, preferredItemEncoding: .current)
        .onChange(of: picked) { _, items in
            guard !items.isEmpty else { return }
            let photoItems = items.filter { !PickedVideo.isVideo($0) }, videoItems = items.filter { PickedVideo.isVideo($0) }
            let start = model.photos(box).count, videoStart = model.videos(box).count
            model.attach(box, photos: photoItems.enumerated().map { offset, item in
                PhotoSource(name: "Photo \(start + offset + 1)") {
                    guard let data = try await item.loadTransferable(type: Data.self) else { throw PhotoPipelineError.unreadable }
                    return data
                }
            }, files: [], videos: videoItems.enumerated().map { offset, item in
                let number = videoStart + offset + 1
                return PickedVideo.source(item, name: String(localized: "Video \(number)", comment: "Stands in for a video's name until it arrives from the photo library"))
            })
            picked = []
        }
        // Opened where they are, not copied in: only the files chosen are handed over, each read under its own access.
        .fileImporter(isPresented: $choosingFiles, allowedContentTypes: [.item], allowsMultipleSelection: true) { result in
            if case .success(let urls) = result { pickedFiles(urls) }
        }
        .fullScreenCover(isPresented: $shooting) {
            CameraPicker(shown: $shooting) { image in
                model.attachPhotos(box, from: [PhotoSource(name: "Camera photo") {
                    guard let data = image.jpegData(compressionQuality: 0.95) else { throw PhotoPipelineError.unreadable }
                    return data
                }])
            }.ignoresSafeArea()
        }
        .sensoryFeedback(.selection, trigger: model.attachHaptics[box.id] ?? 0)
    }
    private func sourceRow(_ title: String, icon: String, source: Source, enabled: Bool) -> some View {
        Button {
            nextPicker = source
            showingSources = false
        } label: {
            HStack(spacing: Space.s3) {
                Image(systemName: icon).frame(width: 21).foregroundStyle(enabled ? Palette.accentText : Palette.muted)
                    .accessibilityHidden(true)
                Text(verbatim: title).font(.sotto(.body)).foregroundStyle(enabled ? Palette.ink : Palette.muted)
                    .multilineTextAlignment(.leading)
                    .fixedSize(horizontal: false, vertical: true)
            }
            .padding(.horizontal, Space.s3).padding(.vertical, Space.s1)
            .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
            .contentShape(Rectangle())
        }
        .buttonStyle(PressStyle())
        .disabled(!enabled)
    }

    private func sourceNote(_ reason: String) -> some View {
        Text(verbatim: reason).font(.sotto(.caption)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
            .padding(.horizontal, Space.s3).padding(.bottom, Space.s2)
    }

    private var watcher: Bool { if case .watcher = box { return true }; return false }
    /// What the library shows: photos where the box takes photos, videos where it takes files, or both.
    private var libraryFilter: PHPickerFilter {
        switch (reason == nil, fileReason == nil) {
        case (true, false): return .images
        case (false, true): return .videos
        default: return .any(of: [.images, .videos])
        }
    }
    /// Photos and files count toward the same eight.
    private var room: Int { PhotoLimits.count - model.photos(box).count - model.files(box).count }
    private var reason: String? {
        if let reason = model.photoSupport(box).reason(computer: model.name(box.hostID), watcher: watcher) { return reason }
        if model.preparingSends.contains(box.id) {
            return watcher ? String(localized: "Your message is being sent.", comment: "A message to Watcher is on its way, so its photos can't change")
                : String(localized: "Your reply is being sent.")
        }
        if room > 0 { return nil }
        return model.files(box).isEmpty ? box.photoLimitWords : FileWords.full
    }
    private var fileReason: String? {
        if let reason = model.fileSupport(box).reason(computer: model.name(box.hostID)) { return reason }
        if model.preparingSends.contains(box.id) {
            return watcher ? String(localized: "Your message is being sent.", comment: "A message to Watcher is on its way, so its photos can't change")
                : String(localized: "Your reply is being sent.")
        }
        return room > 0 ? nil : FileWords.full
    }
    /// A photo chosen in Files goes as a photo and a movie as a video (ADR-0131, November 9 amendment); the rest as files.
    private func pickedFiles(_ urls: [URL]) {
        let photos = urls.filter { PhotoLimits.mimeTypes.contains(Files.mimeType(forName: $0.lastPathComponent)) }
        let videos = urls.filter { !photos.contains($0) && PickedFile.isVideo($0) }
        model.attach(box, photos: photos.map { url in
            PhotoSource(name: url.deletingPathExtension().lastPathComponent) { try await Task.detached { try PickedFile.read(url) }.value }
        }, files: urls.filter { !photos.contains($0) && !videos.contains($0) }.map(PickedFile.source), videos: videos.map(PickedFile.videoSource))
    }
    /// The camera asks for access the first time. Once it has been refused, iOS won't ask again, so say where to turn it on.
    private func openCamera() {
        switch AVCaptureDevice.authorizationStatus(for: .video) {
        case .denied, .restricted:
            model.photoNotices[box.id] = String(localized: "Sotto can’t use the camera. Turn it on in Settings › Sotto › Camera.")
        default: shooting = true
        }
    }
}

/// A video chosen in the photo library (ADR-0131, November 9 amendment): the original file, moved as it arrives into its
/// protected temporary copy. How much has come from iCloud is reported in whole percents, and the load stops when the video
/// leaves the box first.
enum PickedVideo {
    /// Whether a chosen item is a video. A Live Photo, which carries a movie with its picture, is a photo.
    static func isVideo(_ item: PhotosPickerItem) -> Bool {
        let types = item.supportedContentTypes
        return types.contains { $0.conforms(to: .movie) } && !types.contains { $0.conforms(to: .image) }
    }
    static func source(_ item: PhotosPickerItem, name: String) -> VideoSource {
        VideoSource(name: name, sizeBytes: nil) { arriving in try await load(item, arriving: arriving) }
    }
    private static func load(_ item: PhotosPickerItem, arriving: @escaping @Sendable (Double) -> Void) async throws -> VideoCopy {
        let loading = Loading()
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { continuation in
                let progress = item.loadTransferable(type: ReceivedVideo.self) { result in
                    loading.stop()
                    switch result {
                    case .success(let video?): continuation.resume(returning: video.copy)
                    case .success(nil): continuation.resume(throwing: CocoaError(.fileReadUnknown))
                    case .failure(let error): continuation.resume(throwing: error)
                    }
                }
                loading.watch(progress, arriving)
            }
        } onCancel: {
            loading.cancel()
        }
    }
    /// One load's progress: watched while it lasts, and cancelled if the video leaves the box first.
    private final class Loading: @unchecked Sendable {
        private let lock = NSLock()
        private var progress: Progress?
        private var observation: NSKeyValueObservation?
        private var stopped = false
        private var cancelled = false
        private var shown = -1
        func watch(_ progress: Progress, _ arriving: @escaping @Sendable (Double) -> Void) {
            lock.lock(); defer { lock.unlock() }
            self.progress = progress
            if cancelled { progress.cancel() }
            guard !stopped, !cancelled else { return }
            observation = progress.observe(\.fractionCompleted, options: [.new]) { [weak self] progress, _ in
                self?.report(progress.fractionCompleted, to: arriving)
            }
        }
        /// Each whole percent once, so the reply box redraws a hundred times at most.
        private func report(_ fraction: Double, to arriving: @Sendable (Double) -> Void) {
            let percent = Int(fraction * 100)
            lock.lock()
            let changed = percent != shown
            shown = percent
            lock.unlock()
            if changed { arriving(fraction) }
        }
        func stop() {
            lock.lock(); defer { lock.unlock() }
            stopped = true
            observation?.invalidate(); observation = nil
        }
        func cancel() {
            lock.lock()
            cancelled = true
            let progress = self.progress
            lock.unlock()
            progress?.cancel()
        }
    }
    /// The video as the library hands it over, already moved into its temporary copy. The library's own file is gone once
    /// this returns, so the copy is made here.
    private struct ReceivedVideo: Transferable {
        let copy: VideoCopy
        static var transferRepresentation: some TransferRepresentation {
            FileRepresentation(importedContentType: .movie) { received in
                ReceivedVideo(copy: VideoCopy(url: try ReplyVideoCopies().take(received.file, move: !received.isOriginalFile),
                                              name: received.file.lastPathComponent))
            }
        }
    }
}

/// The system camera, for one photo. Nothing is saved to the photo library.
struct CameraPicker: UIViewControllerRepresentable {
    static var available: Bool { UIImagePickerController.isSourceTypeAvailable(.camera) }
    @Binding var shown: Bool
    let taken: @MainActor (UIImage) -> Void
    func makeUIViewController(context: Context) -> UIImagePickerController {
        let picker = UIImagePickerController()
        picker.sourceType = .camera; picker.delegate = context.coordinator
        return picker
    }
    func updateUIViewController(_ controller: UIImagePickerController, context: Context) {}
    func makeCoordinator() -> Coordinator { Coordinator(shown: $shown, taken: taken) }
    @MainActor final class Coordinator: NSObject, UIImagePickerControllerDelegate, UINavigationControllerDelegate {
        let shown: Binding<Bool>
        let taken: @MainActor (UIImage) -> Void
        init(shown: Binding<Bool>, taken: @escaping @MainActor (UIImage) -> Void) { self.shown = shown; self.taken = taken }
        func imagePickerController(_ picker: UIImagePickerController, didFinishPickingMediaWithInfo info: [UIImagePickerController.InfoKey: Any]) {
            if let image = info[.originalImage] as? UIImage { taken(image) }
            shown.wrappedValue = false
        }
        func imagePickerControllerDidCancel(_ picker: UIImagePickerController) { shown.wrappedValue = false }
    }
}

// MARK: An agent's pictures

/// The pictures of a run of steps that stand in the thread (ADR-0170), as tiles two across under the run, whether it is
/// open or folded: what the agent showed through `sotto_media` and an image the user asked it to make. A press opens them
/// full screen. Every other picture sits small in its step's line (`StepPictureStrip`). Each tile reads its picture from
/// the computer when it first shows, and the thumbnail is made here, as a sent photo's is.
struct AgentPictures: View {
    let ref: ThreadRef
    let steps: [Activity]
    /// Who wrote the steps, the thread's provider: the viewer names a picture's callouts as theirs.
    var by: String? = nil
    let open: (OpenPhotos) -> Void
    private var tiled: [Activity] { StepPictures.inThread(steps) }
    private var items: [OpenPhotos.Item] {
        tiled.flatMap { step in (step.media ?? []).filter { $0.kind == "image" }.map { AgentPictures.viewed(ref: ref, step: step, picture: $0, by: by) } }
    }
    /// One of a step's pictures as the viewer shows it: read by its handle, named by its step, with its callouts and size.
    static func viewed(ref: ThreadRef, step: Activity, picture: Activity.Media, by: String?) -> OpenPhotos.Item {
        OpenPhotos.Item(key: PhotoPreviews.Key(ref: ref, messageID: step.id, attachmentID: picture.id, activityID: step.id, digest: picture.digest), name: title(of: step),
                        callouts: picture.callouts ?? [], size: picture.width.flatMap { width in picture.height.map { MarkupSize(width: Double(width), height: Double($0)) } }, by: by)
    }
    /// The GIFs among the pictures, by their key's ID: each plays in its tile when asked.
    private var gifs: Set<String> {
        Set(tiled.flatMap { step in (step.media ?? []).filter { $0.mimeType == "image/gif" }.map { step.id + "/" + $0.id } })
    }
    /// A step's name: the computer's words, or this iPhone's for the step Sotto makes for a turn's written files.
    static func title(of step: Activity) -> String {
        step.id.hasPrefix("sotto-written-")
            ? String(localized: "Pictures and videos it wrote", comment: "The step that holds the pictures and videos an agent wrote in its folder during a turn.")
            : step.title
    }
    /// A video a step's turn wrote (ADR-0170, part 4), by its step and its handle.
    private struct WrittenVideo: Identifiable {
        let step: Activity; let video: Activity.Media
        var id: String { step.id + "/" + video.id }
    }
    /// The videos the steps' turns wrote, each played in its own tile.
    private var videos: [WrittenVideo] {
        tiled.flatMap { step in (step.media ?? []).filter { $0.kind == "video" }.map { WrittenVideo(step: step, video: $0) } }
    }
    var body: some View {
        let _ = BenchProbe.body("AgentPictures")
        let items = self.items
        let gifs = self.gifs
        let videos = self.videos
        // A step still making an image shows the owl at the easel in its picture's place.
        let making = tiled.filter(\.makingImage)
        if !items.isEmpty || !videos.isEmpty || !making.isEmpty {
            TwoAcross(tiles: items.count + videos.count + making.count) {
                LazyVGrid(columns: [GridItem(.flexible(), spacing: Space.s2), GridItem(.flexible(), spacing: Space.s2)], alignment: .leading, spacing: Space.s2) {
                    ForEach(Array(items.enumerated()), id: \.element.id) { index, item in
                        AgentPictureCell(item: item, gif: gifs.contains(item.id), number: index + 1, count: items.count) {
                            open(OpenPhotos(ref: ref, id: "pictures-" + (steps.first?.id ?? ""), items: items, index: index))
                        }
                    }
                    ForEach(Array(videos.enumerated()), id: \.element.id) { index, item in
                        AgentVideoTile(ref: ref, step: item.step, video: item.video, number: index + 1, count: videos.count)
                    }
                    ForEach(making) { step in OwlEaselTile(startedAt: step.startedAt) }
                }
            }
            .padding(.vertical, Space.s2)
        }
    }
}

/// An agent's pictures in its steps (ADR-0170, pictures in steps; Zach's pick A): the newest three of a line's pictures,
/// small, at the line's end, with a count for the rest. A picture opens the viewer, where Mark up is, stepping through the
/// pictures of the run around the line; a video's mark plays it in a tile under the line (`playing`).
struct StepPictureStrip: View {
    let ref: ThreadRef
    /// The pictures and videos the line stands for, in the order their steps came.
    let items: [StepPictures.Item]
    /// The run around the line: the viewer steps through its pictures.
    let run: [Activity]
    var by: String? = nil
    @Binding var playing: String?
    let open: (OpenPhotos) -> Void
    var body: some View {
        let line = StepPictures.line(items)
        // The count opens the first picture it stands for, or plays its first video when it stands for videos alone.
        let first = line.hidden.first { $0.media.kind == "image" } ?? line.hidden.first
        let opensPicture = first?.media.kind == "image"
        HStack(spacing: 4) {
            if let first {
                Button { if opensPicture { show(first) } else { play(first) } } label: {
                    Text(verbatim: "+" + line.hidden.count.formatted()).font(.sotto(.caption).monospacedDigit()).foregroundStyle(Palette.muted)
                        .padding(.horizontal, 5).frame(minWidth: 26, minHeight: 23)
                        .overlay(RoundedRectangle(cornerRadius: 5).stroke(Palette.hairline, lineWidth: 1))
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(opensPicture
                    ? Text("Open all pictures", comment: "The count before a step's newest pictures, which opens the viewer at the first of the rest.")
                    : Text("Play the next video", comment: "The count before a step's newest pictures when it stands for videos alone; a tap plays the first under the line."))
            }
            ForEach(line.shown) { item in
                if item.media.kind == "video" {
                    Button { play(item) } label: {
                        Image(systemName: "film").iconFont(11, weight: .semibold, relativeTo: .footnote).foregroundStyle(playing == item.id ? Palette.ink : Palette.muted)
                            .frame(width: 34, height: 23).background(Palette.raised, in: RoundedRectangle(cornerRadius: 5))
                            .overlay(RoundedRectangle(cornerRadius: 5).stroke(playing == item.id ? Palette.accent : Palette.hairline, lineWidth: 1))
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(playing == item.id
                        ? Text("Close video from \(AgentPictures.title(of: item.step))", comment: "A small mark at the end of a step's line for a video playing under it; %@ names the step. A tap takes the video away.")
                        : Text("Play video from \(AgentPictures.title(of: item.step))", comment: "A small mark at the end of a step's line for a video it wrote; %@ names the step. It plays under the line."))
                    .accessibilityAddTraits(playing == item.id ? .isSelected : [])
                } else {
                    Button { show(item) } label: { StepPictureThumb(key: key(item)) }
                        .buttonStyle(.plain)
                        .accessibilityLabel(Text("Open picture from \(AgentPictures.title(of: item.step))", comment: "A small picture at the end of a step's line; %@ names the step that made it."))
                }
            }
        }
        .accessibilityElement(children: .contain)
    }
    private func key(_ item: StepPictures.Item) -> PhotoPreviews.Key {
        PhotoPreviews.Key(ref: ref, messageID: item.step.id, attachmentID: item.media.id, activityID: item.step.id, digest: item.media.digest)
    }
    /// Plays a video under the line, or takes it away when it is the one playing.
    private func play(_ item: StepPictures.Item) { playing = playing == item.id ? nil : item.id }
    /// Opens the viewer at `item`, among the run's pictures, or the line's own when the run does not hold it.
    private func show(_ item: StepPictures.Item?) {
        guard let item else { return }
        let around = StepPictures.inSteps(run)
        let pictures = (around.contains { $0.id == item.id } ? around : items).filter { $0.media.kind == "image" }
        guard let index = pictures.firstIndex(where: { $0.id == item.id }) else { return }
        let viewed = pictures.map { AgentPictures.viewed(ref: ref, step: $0.step, picture: $0.media, by: by) }
        open(OpenPhotos(ref: ref, id: "step-pictures-" + (run.first?.id ?? item.step.id), items: viewed, index: index))
    }
}

/// The video a line's strip set playing, in a picture's tile under the line.
struct StepPictureVideo: View {
    let ref: ThreadRef
    let items: [StepPictures.Item]
    let playing: String?
    var body: some View {
        let videos = items.filter { $0.media.kind == "video" }
        if let playing, let index = videos.firstIndex(where: { $0.id == playing }) {
            // A tap on its mark was the ask, so it plays at once; another video's tile starts afresh.
            AgentVideoTile(ref: ref, step: videos[index].step, video: videos[index].media, number: index + 1, count: videos.count, playsAtOnce: true)
                .id(playing)
                .frame(maxWidth: 260)
                .padding(.vertical, Space.s1)
        }
    }
}

/// One of a line's pictures, small: its thumbnail is read when it shows and let go when it leaves, as a tile's is.
private struct StepPictureThumb: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var previews: PhotoPreviews
    let key: PhotoPreviews.Key
    @State private var image: CGImage?
    var body: some View {
        Rectangle().fill(Palette.raised)
            .frame(width: 34, height: 23)
            .overlay { if let image { Image(decorative: image, scale: 1).resizable().scaledToFill() } }
            .clipShape(RoundedRectangle(cornerRadius: 5))
            .overlay(RoundedRectangle(cornerRadius: 5).stroke(Palette.hairline, lineWidth: 1))
            .contentShape(Rectangle())
            .onAppear { previews.appeared(key) }
            .onDisappear { previews.disappeared(key); image = nil }
            .task(id: key) {
                if image == nil { image = previews.cached(key) }
                guard image == nil else { return }
                let read = await previews.thumbnail(key, model: model)
                guard !Task.isCancelled else { return }
                image = read
            }
    }
}

/// Gives a run's grid the height its tiles come to: two across, each half the width less the gap and two-thirds as tall as
/// it is wide, the shape every tile in `AgentPictures` keeps. A `LazyVGrid` makes only the rows near the screen and guesses
/// the height of the rest, and laid out again it can guess anew by thousands of points with nothing in it changed. Every
/// working update lays each run's grid out again, so a reader among the pictures saw the page jump under them, and a
/// finger on it lost its place. With the height known, the page's height changes only when a tile is added.
private struct TwoAcross: Layout {
    let tiles: Int
    func sizeThatFits(proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) -> CGSize {
        guard let width = proposal.width, width.isFinite else { return subviews.first?.sizeThatFits(proposal) ?? .zero }
        let rows = CGFloat((tiles + 1) / 2)
        return CGSize(width: width, height: max(0, rows * (width - Space.s2) / 2 / 1.5 + max(0, rows - 1) * Space.s2))
    }
    func placeSubviews(in bounds: CGRect, proposal: ProposedViewSize, subviews: Subviews, cache: inout ()) {
        subviews.first?.place(at: bounds.origin, anchor: .topLeading, proposal: ProposedViewSize(width: bounds.width, height: bounds.height))
    }
}

/// Tracks whether a tile is actually inside the enclosing scroll view's visible viewport (iOS 18+), falling back to
/// `onAppear`/`onDisappear` on iOS 17. Prevents off-screen tiles inside fixed-height `TwoAcross` grids from starting
/// eager thumbnail downloads.
private struct ScrollVisibilityModifier: ViewModifier {
    let changed: (Bool) -> Void
    func body(content: Content) -> some View {
        if #available(iOS 18.0, *) {
            content.onScrollVisibilityChange(threshold: 0.01) { changed($0) }
        } else {
            content
                .onAppear { changed(true) }
                .onDisappear { changed(false) }
        }
    }
}

/// The owl at the easel (ADR-0170) in the tile of an image a step is still making. It draws twelve frames a second only
/// while it is on screen and the app is in front, holds one still frame under Reduce Motion, and is gone, timeline and
/// all, the moment the picture lands.
private struct OwlEaselTile: View {
    let startedAt: String?
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.scenePhase) private var scenePhase
    @State private var shown = false
    @State private var began: Date?
    var body: some View {
        let still = reduceMotion || !shown || scenePhase != .active
        Rectangle().fill(Palette.raised)
            .aspectRatio(1.5, contentMode: .fit)
            .overlay {
                GeometryReader { box in
                    TimelineView(.animation(minimumInterval: 1 / OwlEasel.framesPerSecond, paused: still)) { context in
                        scene(in: box.size, at: reduceMotion ? nil : context.date)
                    }
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .accessibilityElement(children: .ignore)
            .accessibilityLabel(Text("Making the image", comment: "A tile standing in for an image an agent is still making."))
            .onAppear { shown = true; if began == nil { began = startedAt.flatMap(Stamp.date) ?? Date() } }
            .onDisappear { shown = false }
    }

    /// One frame sized to the tile: the scene's rows fill its height and its columns its width. `at` nil is the still frame.
    private func scene(in size: CGSize, at date: Date?) -> some View {
        let grid = OwlEasel.grid(width: Double(size.width), height: Double(max(1, size.height)))
        let seconds = date.map { max(0, $0.timeIntervalSince(began ?? $0)) } ?? 0
        let frame = OwlEasel.frame(cols: grid.cols, rows: grid.rows, progress: date == nil ? 0.5 : OwlEasel.progress(seconds: seconds), seconds: seconds)
        let font = Font.system(size: max(1, grid.fontSize), design: .monospaced)
        return ZStack {
            Text(verbatim: frame.sketch).foregroundStyle(Palette.muted)
            Text(verbatim: frame.paint).foregroundStyle(Palette.accent)
        }
        .font(font)
        .lineSpacing(0)
        .fixedSize()
        .frame(width: size.width, height: size.height)
    }
}

/// One of an agent's pictures in its grid: a press opens the viewer. A GIF (ADR-0170, part 4) shows its first frame still
/// and has a button of its own that plays it in the tile until it is pressed again or scrolls away.
private struct AgentPictureCell: View {
    let item: OpenPhotos.Item
    let gif: Bool
    let number: Int
    let count: Int
    let open: () -> Void
    @State private var playing = false
    var body: some View {
        ZStack(alignment: .topTrailing) {
            Button(action: open) { AgentPictureTile(key: item.key, playing: gif && playing, callouts: item.callouts, size: item.size) }
                .buttonStyle(.plain)
                .accessibilityLabel(Text("Open picture \(number) of \(count), from \(item.name)", comment: "%1$lld of %2$lld pictures an agent's steps made; %3$@ names the step."))
                .accessibilityValue(item.callouts.isEmpty ? Text(verbatim: "") : Text("Callouts: \(item.callouts.count)", comment: "How many numbered boxes with notes an agent placed on a picture."))
            if gif {
                Button { playing.toggle() } label: {
                    Image(systemName: playing ? "pause.circle.fill" : "play.circle.fill").font(.title2).foregroundStyle(Palette.muted)
                        .padding(Space.s2).contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(playing ? Text("Stop GIF \(number)", comment: "%lld is the place of an agent's GIF among the pictures of one run.")
                                            : Text("Play GIF \(number)", comment: "%lld is the place of an agent's GIF among the pictures of one run."))
            }
        }
        .onDisappear { playing = false }
    }
}

/// A GIF's frames at tile size and how long each shows, decoded off the main actor; at most 300 frames, each at most
/// 480 points on its longer side, so a large GIF stays small in memory. Never changed once made, so it crosses tasks freely.
private struct GIFFrames: @unchecked Sendable {
    let images: [CGImage]; let delays: [Double]
    var duration: Double { delays.reduce(0, +) }
    init?(data: Data) {
        guard let source = CGImageSourceCreateWithData(data as CFData, nil) else { return nil }
        let count = min(CGImageSourceGetCount(source), 300)
        let options = [kCGImageSourceCreateThumbnailFromImageAlways: true, kCGImageSourceThumbnailMaxPixelSize: 480, kCGImageSourceCreateThumbnailWithTransform: true] as CFDictionary
        var images: [CGImage] = [], delays: [Double] = []
        for index in 0..<count {
            guard let image = CGImageSourceCreateThumbnailAtIndex(source, index, options) else { continue }
            let properties = CGImageSourceCopyPropertiesAtIndex(source, index, nil) as? [CFString: Any]
            let gif = properties?[kCGImagePropertyGIFDictionary] as? [CFString: Any]
            let delay = (gif?[kCGImagePropertyGIFUnclampedDelayTime] as? Double) ?? (gif?[kCGImagePropertyGIFDelayTime] as? Double) ?? 0.1
            images.append(image); delays.append(max(0.02, delay))
        }
        guard images.count > 1 else { return nil }
        self.images = images; self.delays = delays
    }
    /// The frame showing `seconds` into the loop.
    func frame(at seconds: Double) -> CGImage {
        var left = seconds.truncatingRemainder(dividingBy: duration)
        for (index, delay) in delays.enumerated() { if left < delay { return images[index] }; left -= delay }
        return images[images.count - 1]
    }
}

/// A video an agent wrote (ADR-0170, part 4), in a tile the size of a picture's. It is fetched from its computer only when
/// it is tapped, plays only then, and pauses the moment it scrolls away. One larger than this iPhone fetches says it
/// plays on the desktop.
struct AgentVideoTile: View {
    @EnvironmentObject var model: AppModel
    let ref: ThreadRef
    let step: Activity
    let video: Activity.Media
    let number: Int
    let count: Int
    /// Opened by a tap on its mark in a step's line, it fetches and plays when it first shows.
    var playsAtOnce = false
    @State private var player: AVPlayer?
    @State private var progress: Double?
    @State private var problem: Problem?
    @State private var shown = false
    private enum Problem { case tooLarge, unplayable }
    var body: some View {
        Rectangle().fill(Palette.raised)
            .aspectRatio(1.5, contentMode: .fit)
            .overlay {
                if let player { VideoPlayer(player: player) }
                else if let problem {
                    Text(problem == .tooLarge
                         ? String(localized: "Too large to play on this iPhone. Play it on the desktop.", comment: "On a tile of a video an agent wrote that is over the size this iPhone fetches.")
                         : String(localized: "Could not play. The file may have changed or been removed on its computer. Ask the agent to write it again.", comment: "On a tile of a video an agent wrote that could not be fetched or played."))
                        .font(.footnote).foregroundStyle(Palette.muted).multilineTextAlignment(.center).padding(Space.s2)
                } else if let progress { ProgressView(value: progress).padding(Space.s3) }
                else {
                    Button(action: start) {
                        Image(systemName: "play.circle.fill").font(.largeTitle).foregroundStyle(Palette.muted)
                            .frame(maxWidth: .infinity, maxHeight: .infinity).contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel(Text("Play video \(number) of \(count), from \(AgentPictures.title(of: step))", comment: "%1$lld of %2$lld videos an agent's steps wrote; %3$@ names the step."))
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .onAppear { shown = true; if playsAtOnce, player == nil, progress == nil, problem == nil { start() } }
            // Scrolled away, it pauses at once; its fetch, if any, stops asking for parts.
            .onDisappear { shown = false; player?.pause() }
    }
    private func start() {
        guard AgentVideos.playsHere(sizeBytes: video.sizeBytes ?? 0) else { problem = .tooLarge; return }
        progress = 0
        Task {
            let outcome = await model.agentVideo(ref, activityID: step.id, mediaID: video.id, progress: { progress = $0 }, wanted: { shown })
            progress = nil
            guard case .file(let url) = outcome else { problem = .unplayable; return }
            let made = AVPlayer(url: url)
            player = made
            if shown { made.play() }
        }
    }
}

/// One of an agent's pictures as a tile, three by two, filled. It shows a placeholder until its thumbnail arrives, and
/// says so when the computer no longer keeps it.
private struct AgentPictureTile: View {
    @EnvironmentObject var model: AppModel
    @EnvironmentObject var previews: PhotoPreviews
    let key: PhotoPreviews.Key
    /// A GIF asked to play: its whole bytes are fetched and its frames drawn in the tile, from the first.
    var playing = false
    /// The agent's callouts (ADR-0170, part 6), drawn over the picture where it sits in the tile, and the picture's size.
    var callouts: [Activity.Media.Callout] = []
    var size: MarkupSize? = nil
    @Environment(\.sottoTheme) private var theme
    @State private var image: CGImage?
    @State private var missing = false
    @State private var inViewport = false
    @State private var frames: GIFFrames?
    @State private var began = Date()
    var body: some View {
        let _ = BenchProbe.body("AgentPictureTile")
        Rectangle().fill(Palette.raised)
            .aspectRatio(1.5, contentMode: .fit)
            .overlay {
                if playing, let frames {
                    TimelineView(.animation) { context in
                        let frame = Image(decorative: frames.frame(at: context.date.timeIntervalSince(began)), scale: 1).resizable()
                        // Fitted like its still picture when it has callouts, so the boxes stay on it as it plays.
                        if callouts.isEmpty { frame.scaledToFill() } else { frame.scaledToFit() }
                    }
                } else if let image {
                    // A picture with callouts shows whole, at its own shape, so every box lands on it (ADR-0170, part 6).
                    if callouts.isEmpty { Image(decorative: image, scale: 1).resizable().scaledToFill() }
                    else { Image(decorative: image, scale: 1).resizable().scaledToFit() }
                }
                else if missing { Image(systemName: "photo").font(.title2).foregroundStyle(Palette.muted) }
                else { ProgressView() }
            }
            .overlay { if image != nil || (playing && frames != nil), !callouts.isEmpty, let size { CalloutLayer(callouts: callouts, size: size, fills: false, unit: true, theme: theme) } }
            .overlay(alignment: .topLeading) {
                if !callouts.isEmpty {
                    Text(verbatim: "\(callouts.count)").font(.sotto(.small, .bold)).foregroundStyle(ThemeRole(.onAccent))
                        .padding(.horizontal, 7).padding(.vertical, 1).background(Palette.accent, in: Capsule()).padding(6)
                        .accessibilityHidden(true)
                }
            }
            .clipShape(RoundedRectangle(cornerRadius: 12))
            .modifier(ScrollVisibilityModifier { setVisible($0) })
            .onChange(of: key) { oldKey, newKey in
                if inViewport {
                    previews.disappeared(oldKey)
                    previews.appeared(newKey)
                }
                image = nil
                missing = false
            }
            // A tile that leaves view lets go of its picture; the memory and disk caches keep the thumbnail for its return.
            .onDisappear { setVisible(false) }
            .task(id: inViewport ? key : nil) {
                guard inViewport else { return }
                if image == nil { image = previews.cached(key) }
                guard image == nil else { return }
                let read = await previews.thumbnail(key, model: model)
                // A read that ends after the tile left draws nothing into it.
                guard !Task.isCancelled, inViewport else { return }
                image = read; missing = read == nil
            }
            .task(id: playing) {
                guard playing else { frames = nil; return }
                let data = await model.photoBytes(key.ref, messageID: key.messageID, attachmentID: key.attachmentID, activityID: key.activityID, wanted: { playing })
                guard !Task.isCancelled, let data else { return }
                let decoded = await Task.detached { GIFFrames(data: data) }.value
                guard !Task.isCancelled, playing else { return }
                began = Date(); frames = decoded
            }
    }
    private func setVisible(_ now: Bool) {
        guard now != inViewport else { return }
        inViewport = now
        if now {
            previews.appeared(key)
        } else {
            previews.disappeared(key)
            image = nil
        }
    }
}

/// An agent's callouts (ADR-0170, part 6) over a picture laid out in the frame the layer fills: whole inside it, as
/// the viewer and a tile with callouts show it, or cut to it. With `unit`, as on a tile, the lines and pins keep a fixed
/// size on screen; without it they are a share of the picture.
private struct CalloutLayer: View {
    let callouts: [Activity.Media.Callout]
    let size: MarkupSize
    let fills: Bool
    var unit = false
    let theme: ThemeSwatch
    init(callouts: [Activity.Media.Callout], size: MarkupSize, fills: Bool, unit: Bool = false, theme: ThemeSwatch) {
        self.callouts = callouts; self.size = size; self.fills = fills; self.unit = unit; self.theme = theme
    }
    init(callouts: [Activity.Media.Callout], image: CGImage, fills: Bool, theme: ThemeSwatch) {
        self.init(callouts: callouts, size: MarkupSize(width: Double(image.width), height: Double(image.height)), fills: fills, theme: theme)
    }
    var body: some View {
        Canvas { context, frame in
            let placed = Callouts.placement(of: size, inWidth: frame.width, height: frame.height, fills: fills)
            context.translateBy(x: placed.x, y: placed.y)
            context.scaleBy(x: placed.scale, y: placed.scale)
            CalloutDrawing.draw(callouts, size: size, accent: theme.rgb(.accent).color, onAccent: theme.rgb(.onAccent).color,
                                unit: unit ? 1 / placed.scale : nil, in: &context)
        }
        .allowsHitTesting(false)
        .accessibilityHidden(true)
    }
}
