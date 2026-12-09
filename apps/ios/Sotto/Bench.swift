import SwiftUI
import SottoCore
#if DEBUG && os(iOS)
import Darwin
import UIKit

/// The app's half of the iPhone benchmarks (`Scripts/bench.sh`, `docs/perf/2026-10-31-iphone-benchmarks.md`). It runs
/// only in the UI fixture with `--bench-threads`, and only when `SOTTO_BENCH_FILE` names its report.
///
/// With `--bench-journey all` the app walks the journey itself, so nothing outside it touches the screen: XCUITest
/// turns on and reads the whole accessibility tree, which on a long thread cost more than the thread did. The phases:
/// `launch` to the first frame showing every thread, `list-scroll` down the list and back, `open` the long thread as a
/// notification opens it, `thread-scroll` up through it and back, `stream` a reply into it, `reply-box` the reply box
/// going small and back with nothing else happening, `reply-box-stream` the same while a reply streams, `back` to the
/// Threads list, then the phases added after it on November 10: `idle-list` half a minute there with nothing arriving and
/// one thread working, `reopen` the long thread again, `stream-real-push` the stream again with each list push the size a
/// running host sends, `idle-thread` half a minute on the long thread once its turn has ended, and `finished`. Each phase
/// lasts until the screen is quiet, the idle ones for their fixed half minute, and records its frames, hitches, CPU time,
/// memory and what the probes counted; an idle phase records its main thread's wake-ups in place of frames (`idle`), and
/// the short phase before each (`settle-others`, `end-turn`) holds the push that sets it up. With `--bench-journey idle`
/// it walks only the two idle phases. With `--bench-journey launch` it stops after the first. With `--bench-journey look`
/// it opens the long thread and photographs the page at fixed distances above its end (`look`), so two builds can be held
/// to the same look. It reads and changes nothing the app shows, but for the draft that moves the reply box, which it
/// takes out again, and the list and turn it settles for the idle phases.
@MainActor final class BenchDriver {
    private static var running: BenchDriver?

    static func start(model: AppModel, chunks: Int, journey: String, long: ThreadRef) {
        guard running == nil, let path = ProcessInfo.processInfo.environment["SOTTO_BENCH_FILE"], !path.isEmpty else { return }
        let driver = BenchDriver(model: model, report: URL(fileURLWithPath: path), chunks: chunks, long: long)
        running = driver
        driver.begin(journey: journey)
    }
    /// The laptop's whole list has been applied: the next Threads body draws it.
    static func listApplied() { running?.waiting.insert("first-list") }
    /// The long thread's detail has been applied: the next conversation body draws it, the first open's or the second's.
    static func detailApplied() {
        guard let running else { return }
        running.waiting.insert(running.phase == "reopen" ? "reopen-rendered" : "open-rendered")
    }

    private weak var model: AppModel?
    private let report: URL
    private let chunks: Int
    private let long: ThreadRef
    private let launched = BenchDriver.processStart()
    private var phase = "launch"
    private var frames = Frames(from: CACurrentMediaTime())
    private var countsAtPhase: [String: Int] = [:]
    private var cpuAtPhase = 0.0
    private var phases: [String: Any] = [:]
    private var marks: [String: Double] = [:]
    /// Marks waiting for the body that draws them, then for the first display frame after that body's frame was
    /// committed: that frame is the mark.
    private var waiting: Set<String> = []
    private var drawing: Set<String> = []
    private var peakFootprint = 0.0
    private var link: CADisplayLink?
    private var motion: Motion?
    private var timer: Timer?
    private var sampler: BenchSampler?
    private let writes = DispatchQueue(label: "com.millzach.sotto.bench.report", qos: .utility)

    private init(model: AppModel, report: URL, chunks: Int, long: ThreadRef) {
        self.model = model; self.report = report; self.chunks = chunks; self.long = long
    }

    private func begin(journey: String) {
        BenchProbe.onBody = { name in MainActor.assumeIsolated { BenchDriver.running?.body(name) } }
        let link = CADisplayLink(target: FrameTarget(self), selector: #selector(FrameTarget.tick(_:)))
        link.add(to: .main, forMode: .common)
        self.link = link
        startReports()
        mark("driver-start")
        let arguments = ProcessInfo.processInfo.arguments
        if let index = arguments.firstIndex(of: "--bench-sample"), arguments.indices.contains(index + 1) {
            sampler = BenchSampler(output: URL(fileURLWithPath: arguments[index + 1]))
            sampler?.start(phase: phase)
        }
        Task { await self.journey(journey) }
    }

    private func journey(_ kind: String) async {
        guard await until({ self.marks["first-list"] != nil }) else { return finish("no-list") }
        await quiet()
        if kind == "look" { return await look() }
        if kind == "pictures" { return await pictures() }
        if kind == "idle" { return await idleOnly() }
        if kind == "typing" { return await typing() }
        guard kind == "all" else { return finish(nil) }

        next("list-scroll")
        scrolled(await scroll(up: false))
        await quiet()

        next("open")
        mark("open-begin")
        model?.alertOpened = long
        guard await until({ self.marks["open-rendered"] != nil }) else { return finish("no-thread") }
        await quiet()

        next("thread-scroll")
        scrolled(await scroll(up: true))
        await quiet()

        next("stream")
        let started = CACurrentMediaTime()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            model?.benchStream(chunks: chunks) { done.resume() }
        }
        mark("stream-done")
        phaseNotes["wallMs"] = (CACurrentMediaTime() - started) * 1000
        await quiet()

        // A draft moves the box with no keyboard, whose own room moves the page on purpose.
        next("reply-box")
        await moveReplyBox(times: Self.replyBoxMoves) { false }
        await quiet()

        next("reply-box-stream")
        var streaming = true
        let streamed = CACurrentMediaTime()
        model?.benchStream(chunks: chunks) { streaming = false }
        await moveReplyBox(times: nil) { !streaming }
        mark("reply-box-stream-done")
        phaseNotes["wallMs"] = (CACurrentMediaTime() - streamed) * 1000
        await quiet()

        // Back to the list, as Back and a swipe back go: the Threads page comes into sight again under the thread and lets
        // go of the list it held while the reply streamed (`ThreadsView.held`). A journey that can't go back, or whose page
        // never comes back drawn as it stands, fails: its stale-frame count would say nothing.
        next("back")
        guard let navigation = Self.threadNavigation(), navigation.popViewController(animated: true) != nil else { return finish("no-back") }
        guard await until({ self.pageInWindow && !self.pageHeld }) else { return finish("no-list-back") }
        await quiet()

        // What follows came on November 10 (#2400, #2390). It runs after everything before it, so those phases still
        // measure what they measured.
        await idleList()

        // The long thread opened a second time, as the first was, so its own numbers stay out of `open`'s. It is read
        // again from its first detail, with the reply as short as `stream` found it.
        next("reopen")
        mark("reopen-begin")
        model?.alertOpened = long
        guard await until({ self.marks["reopen-rendered"] != nil }) else { return finish("no-reopen") }
        await quiet()

        // The stream again, its shell pushes what a running host sends a phone (#2390, #2595): the first carries the parts
        // the phone reads whole, about 67 KB, and each after it names them kept, about 2 KB, as `stream`'s are.
        next("stream-real-push")
        let pushed = CACurrentMediaTime()
        await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
            model?.benchStream(chunks: chunks, hostSized: true) { done.resume() }
        }
        mark("stream-real-push-done")
        phaseNotes["wallMs"] = (CACurrentMediaTime() - pushed) * 1000
        await quiet()

        await idleThread()
        finish(nil)
    }

    /// The two idle phases alone, from a cold launch: `bench.sh` runs this journey with the looping animations and again
    /// with `--ui-still`, which stops every one of them, so the difference is what the loops cost the app.
    private func idleOnly() async {
        await idleList()
        next("open")
        model?.alertOpened = long
        guard await until({ self.marks["open-rendered"] != nil }) else { return finish("no-thread") }
        await quiet()
        await idleThread()
        finish(nil)
    }

    /// `idle-list`: the Threads list with nothing arriving and one thread working, the long one. The others the list
    /// shows working settle first, in a phase of their own.
    private func idleList() async {
        next("settle-others")
        await model?.benchSettleOthers()
        await settled()
        next("idle-list")
        await idle()
    }

    /// `idle-thread`: the open long thread with nothing arriving, once its turn has ended in a phase of its own, so it
    /// shows no working line, running step or breathing light.
    private func idleThread() async {
        next("end-turn")
        await model?.benchEndTurn()
        await settled()
        next("idle-thread")
        await idle()
    }

    /// The typing journey (`--bench-journey typing`, run with `--ui-watcher`): keys typed into the long thread's reply box
    /// and Watcher's box as a keyboard types them, each through the text view's own `insertText`, ten a second. Each box
    /// is typed into with nothing arriving, while other threads' list pushes arrive, and while its own conversation
    /// streams. Each phase records, besides its frames and counts, how long each key held the main thread (`keyWorkMs`,
    /// from when the key was due to the main run loop's next wait) and how long until the next frame after it
    /// (`keyFrameMs`).
    private func typing() async {
        next("open")
        mark("open-begin")
        model?.alertOpened = long
        guard await until({ self.marks["open-rendered"] != nil }) else { return finish("no-thread") }
        await quiet()

        guard await typeKeys(into: long.id, phase: "type-thread-stream", start: {
            self.typingStreaming = true
            self.model?.benchStream(chunks: Self.typingKeys * 2 + 40) { self.typingStreaming = false }
        }, stop: {}) else { return finish("no-thread-typing") }
        _ = await until({ !self.typingStreaming })
        await quiet()
        next("end-turn")
        await model?.benchEndTurn()
        await settled()
        guard await typeKeys(into: long.id, phase: "type-thread", start: {}, stop: {}) else { return finish("no-thread-typing") }
        guard await typeKeys(into: long.id, phase: "type-thread-pushes", start: { self.model?.benchOthersWorking(every: Self.pushEvery) },
                         stop: { self.model?.benchStopBackground() }) else { return finish("no-thread-typing") }

        next("to-watcher")
        guard let navigation = Self.threadNavigation(), navigation.popViewController(animated: false) != nil else { return finish("no-back") }
        let host = long.hostID
        guard let model else { return finish("no-model") }
        let watcherKey = model.watcherDraftKey(host)
        model.watcherAlertOpened = host
        await settled()
        guard await typeKeys(into: watcherKey, phase: "type-watcher", start: {}, stop: {}) else { return finish("no-watcher-typing") }
        guard await typeKeys(into: watcherKey, phase: "type-watcher-pushes", start: { self.model?.benchOthersWorking(every: Self.pushEvery) },
                         stop: { self.model?.benchStopBackground() }) else { return finish("no-watcher-typing") }
        guard await typeKeys(into: watcherKey, phase: "type-watcher-stream", start: { self.model?.benchWatcherWriting(every: Self.watcherEvery) },
                         stop: { self.model?.benchStopBackground() }) else { return finish("no-watcher-typing") }
        // Watcher writing with no key typed, so what a Watcher update costs is seen apart from what a key does.
        next("watcher-stream")
        model.benchWatcherWriting(every: Self.watcherEvery)
        try? await Task.sleep(nanoseconds: UInt64(Double(Self.typingKeys) / Self.keysPerSecond * 1_000_000_000))
        model.benchStopBackground()
        await quiet()
        finish(nil)
    }

    private static let typingKeys = 100
    private static let keysPerSecond = 10.0
    /// Another working thread's list push every this many seconds, and Watcher's page every `watcherEvery`.
    private static let pushEvery = 0.25
    private static let watcherEvery = 0.25
    private static let typedWords = Array("Check the breaker sizes again, then tell me what changes for the conduit fill and the panel. ")

    /// When the key now being measured was due, until the main run loop next waits (`keyWork`) and the next frame
    /// (`keyFrame`).
    private var keyAt: CFTimeInterval = 0
    private var keyWorkPending = false
    /// When the key before was last measured, its work and its frame both: the driver types no key before then, so a
    /// key waiting on that is the driver's wait, not the app's.
    private var keyMeasuredAt: CFTimeInterval = 0
    private var keyFramePending = false
    private var keyWork: [Double] = []
    private var keyFrame: [Double] = []
    private var typingStreaming = false

    /// Focuses the box whose draft is `key` as a reply's Add to prompt does, then types `typingKeys` keys into it, ten a
    /// second, during `start` until `stop`, as phase `name`; the box is emptied after. False when no text view took the
    /// focus, or the box lost it or a key never reached the draft, so a phase is never measured short.
    private func typeKeys(into key: String, phase name: String, start: () -> Void, stop: () -> Void) async -> Bool {
        model?.drafts[key] = ""
        model?.focusRequest = key
        guard await until({ Self.typingField() != nil }) else { return false }
        // The keyboard rises and the box grows to full before the first key.
        try? await Task.sleep(nanoseconds: 1_200_000_000)
        await quiet()
        next(name)
        keyWork = []; keyFrame = []
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { _, _ in
            MainActor.assumeIsolated { BenchDriver.running?.mainWaits() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        start()
        let gap = UInt64(1_000_000_000 / Self.keysPerSecond)
        // Each key is due a tenth of a second after the one before. A main thread still busy then keeps it waiting, as it
        // keeps a finger's key waiting, so a key is measured from when it was due, the wait included; not from before the
        // key before it was measured, which the driver waits for, polling.
        var due = CACurrentMediaTime()
        for index in 0..<Self.typingKeys {
            // A key still unmeasured after two seconds is counted at that.
            for _ in 0..<40 where keyWorkPending || keyFramePending { try? await Task.sleep(nanoseconds: 50_000_000) }
            if keyWorkPending { keyWork.append(2_000); keyWorkPending = false }
            if keyFramePending { keyFrame.append(2_000); keyFramePending = false }
            guard let field = Self.typingField() else { break }
            let now = CACurrentMediaTime()
            keyAt = min(max(due, keyMeasuredAt), now); keyWorkPending = true; keyFramePending = true
            field.insertText(String(Self.typedWords[index % Self.typedWords.count]))
            due = now + 1 / Self.keysPerSecond
            try? await Task.sleep(nanoseconds: gap)
        }
        _ = await until({ !self.keyWorkPending && !self.keyFramePending })
        stop()
        CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes)
        let typed = model?.drafts[key]?.count ?? 0
        phaseNotes["typedChars"] = typed
        phaseNotes["keyWorkMs"] = Self.spread(keyWork)
        phaseNotes["keyFrameMs"] = Self.spread(keyFrame)
        await quiet()
        // Emptying the box is no key's: it goes in a phase of its own.
        next("typing-rest")
        Self.typingField()?.resignFirstResponder()
        model?.drafts[key] = ""
        try? await Task.sleep(nanoseconds: 800_000_000)
        await quiet()
        return typed == Self.typingKeys && keyWork.count == Self.typingKeys && keyFrame.count == Self.typingKeys
    }

    /// The main run loop is about to wait: the key's own work, and whatever ran beside it, is done.
    private func mainWaits() {
        guard keyWorkPending else { return }
        keyWorkPending = false
        keyWork.append((CACurrentMediaTime() - keyAt) * 1000)
        if !keyFramePending { keyMeasuredAt = CACurrentMediaTime() }
    }

    /// The median, 90th percentile, largest and mean of `values`, and how many passed 50 and 100 ms.
    private static func spread(_ values: [Double]) -> [String: Double] {
        guard !values.isEmpty else { return ["n": 0] }
        let sorted = values.sorted()
        func at(_ share: Double) -> Double { sorted[min(sorted.count - 1, Int(Double(sorted.count - 1) * share))] }
        return ["n": Double(sorted.count), "p50": at(0.5), "p90": at(0.9), "max": sorted.last ?? 0,
                "mean": sorted.reduce(0, +) / Double(sorted.count),
                "over50": Double(sorted.filter { $0 > 50 }.count), "over100": Double(sorted.filter { $0 > 100 }.count)]
    }

    /// The text view that has the keyboard: the box being typed into.
    private static func typingField() -> UITextView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        var found: UITextView?
        func visit(_ view: UIView) {
            if found != nil { return }
            if let text = view as? UITextView, text.isFirstResponder, text.isEditable { found = text; return }
            view.subviews.forEach(visit)
        }
        windows.filter { !$0.isHidden }.forEach(visit)
        return found
    }

    /// Waits out what a push set going, and after a launch the thread page's warm-up, before an idle phase starts.
    private func settled() async {
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        await quiet()
    }

    private static let idleSeconds: Double = 30
    /// The main run loop's wake-ups while an idle phase lasts.
    private var wakes = 0

    /// Holds still for `idleSeconds` with nothing arriving: a fixed length, so every journey's idle lasts as long, not
    /// `quiet()`'s. The driver's own display link and report timer stop meanwhile, since each would wake the main thread at
    /// every frame or every half second, and the main run loop's wake-ups are counted instead: the display link ticks at
    /// every refresh whether or not anything was drawn, so it cannot count frames drawn, and a frame the app commits needs
    /// its main thread awake. Core Animation's own loops, the background wash and a working card's glow, draw in the render
    /// server without waking the app, so neither CPU time nor wake-ups hold them; what they cost the app is the difference
    /// with `--ui-still` (`idleOnly`). The threads working as it starts are kept, so a phase that shows the wrong ones is seen.
    private func idle() async {
        if let model { phaseNotes["workingThreads"] = ThreadGroups.working(model.lists).count }
        link?.isPaused = true
        timer?.invalidate(); timer = nil
        wakes = 0
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.afterWaiting.rawValue, true, 0) { _, _ in
            MainActor.assumeIsolated { BenchDriver.running?.wakes += 1 }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        let started = CACurrentMediaTime()
        try? await Task.sleep(nanoseconds: UInt64(Self.idleSeconds * 1_000_000_000))
        CFRunLoopRemoveObserver(CFRunLoopGetMain(), observer, .commonModes)
        phaseNotes["idleSeconds"] = CACurrentMediaTime() - started
        phaseNotes["wakes"] = wakes
        // The frames the link missed belong to no phase: it starts again from now.
        frames = Frames(from: CACurrentMediaTime())
        link?.isPaused = false
        startReports()
    }

    /// The report, written every half second so the script sees how far the journey has got.
    private func startReports() {
        timer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { _ in MainActor.assumeIsolated { BenchDriver.running?.write() } }
    }

    /// The picture thread (`--bench-pictures`): opened, its first tiles read, the whole page scrolled up and back, then held
    /// still in its middle, settled and while the thread works, then held inside the run that is growing, then given to a
    /// finger while the thread works, and last worked on from its end. What the page does is read each frame and what
    /// the screen shows about once a second, so a jump shows with nothing touching the screen.
    /// `testAPictureThreadStaysStillUnderItsReader` holds what it finds to account, and is the finger; without one the
    /// journey waits out the phase. The held phases' frames count those looks, so `open`, `images`, `thread-scroll` and
    /// `working-end` are the phases to read for what the thread costs.
    private func pictures() async {
        next("open")
        mark("open-begin")
        model?.alertOpened = long
        guard await until({ self.marks["open-rendered"] != nil }) else { return finish("no-thread") }
        await quiet()
        next("images")
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        await quiet()
        guard let view = Self.pageScroller() else { return finish("no-page") }
        next("thread-scroll")
        watch = PageWatch(view: view)
        scrolled(await scrollWhole(view))
        await quiet()
        await settle(view, "settle-mid", at: view.contentSize.height * 0.5)
        next("hold-mid")
        await hold(view, seconds: 6, working: false)
        next("working-mid")
        await hold(view, seconds: 15, working: true)
        // Well inside the last run's pictures, with the run still growing below the reader.
        await settle(view, "settle-live", at: view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom - 1_200)
        next("working-live")
        await hold(view, seconds: 15, working: true)
        await settle(view, "settle-finger", at: view.contentSize.height * 0.5)
        await fingerOnPage(view)
        await settle(view, "back-to-end", at: view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
        next("working-end")
        watch = PageWatch(view: view)
        var working = true
        let updates = 30
        let started = CACurrentMediaTime()
        model?.benchWork(updates: updates) { working = false }
        while working { try? await Task.sleep(nanoseconds: 100_000_000) }
        phaseNotes["updates"] = updates
        phaseNotes["wallMs"] = (CACurrentMediaTime() - started) * 1000
        await quiet()
        finish(nil)
    }

    private func settle(_ view: UIScrollView, _ name: String, at offset: CGFloat) async {
        next(name)
        view.setContentOffset(CGPoint(x: view.contentOffset.x, y: max(0, offset)), animated: false)
        try? await Task.sleep(nanoseconds: 2_500_000_000)
        await quiet()
    }

    /// The thread works while whoever launched the journey drags the page, until they leave a file beside the report or
    /// four minutes pass. XCUITest waits on a busy app before each drag, so six can take minutes in a Debug build, and the
    /// page must not walk off to its end under the last of them.
    private func fingerOnPage(_ view: UIScrollView) async {
        next("finger")
        watch = PageWatch(view: view)
        var busy = true
        model?.benchWork(updates: 480) { busy = false }
        let started = CACurrentMediaTime()
        let done = report.path + ".done"
        while !FileManager.default.fileExists(atPath: done), CACurrentMediaTime() - started < 240 {
            try? await Task.sleep(nanoseconds: 200_000_000)
        }
        model?.benchStopWork()
        while busy { try? await Task.sleep(nanoseconds: 100_000_000) }
        await quiet()
    }

    /// Holds the page where it is and reads what moves: each frame's offset and height, and the screen itself about once
    /// a second, as the share of its pixels between the bar and the reply box that differ from the first look. `looks`
    /// counts only the looks set against a first one, so a screen that couldn't be read never passes for a still one.
    private func hold(_ view: UIScrollView, seconds: Double, working: Bool) async {
        watch = PageWatch(view: view)
        let first = glance(view)
        var last = first
        var fromFirst = 0.0, step = 0.0, looks = 0
        var busy = working
        if working { model?.benchWork(updates: Int(seconds * 2)) { busy = false } }
        let started = CACurrentMediaTime()
        while CACurrentMediaTime() - started < seconds || busy {
            try? await Task.sleep(nanoseconds: 1_000_000_000)
            guard let now = glance(view) else { continue }
            if let first { fromFirst = max(fromFirst, Self.changedShare(first, now)); looks += 1 }
            if let last { step = max(step, Self.changedShare(last, now)) }
            last = now
        }
        phaseNotes["looks"] = looks
        phaseNotes["pixelsChangedFromFirstPct"] = fromFirst
        phaseNotes["pixelsChangedBetweenLooksPct"] = step
    }

    private static let glanceWidth = 120, glanceHeight = 240
    /// The window, small, as RGBA bytes.
    private func glance(_ page: UIScrollView) -> [UInt8]? {
        guard let window = page.window else { return nil }
        let width = Self.glanceWidth, height = Self.glanceHeight
        let size = CGSize(width: width, height: height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let image = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            _ = window.drawHierarchy(in: CGRect(origin: .zero, size: size), afterScreenUpdates: false)
        }
        guard let picture = image.cgImage else { return nil }
        var bytes = [UInt8](repeating: 0, count: width * height * 4)
        let drawn: Bool = bytes.withUnsafeMutableBytes { raw in
            guard let context = CGContext(data: raw.baseAddress, width: width, height: height, bitsPerComponent: 8, bytesPerRow: width * 4,
                                          space: CGColorSpaceCreateDeviceRGB(), bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue) else { return false }
            context.draw(picture, in: CGRect(origin: .zero, size: size))
            return true
        }
        return drawn ? bytes : nil
    }
    /// The share of pixels between the bar and the reply box that differ between two glances, in percent.
    private static func changedShare(_ a: [UInt8], _ b: [UInt8]) -> Double {
        let width = glanceWidth, height = glanceHeight
        var changed = 0, total = 0
        for row in (height / 4)..<(height * 7 / 10) {
            for column in 0..<width {
                let at = (row * width + column) * 4
                let red: Int = abs(Int(a[at]) - Int(b[at]))
                let green: Int = abs(Int(a[at + 1]) - Int(b[at + 1]))
                let blue: Int = abs(Int(a[at + 2]) - Int(b[at + 2]))
                total += 1
                if max(red, max(green, blue)) > 24 { changed += 1 }
            }
        }
        return total > 0 ? Double(changed) / Double(total) * 100 : 0
    }

    /// The whole page up and back, at 3,000 points a second or faster if that would outlast fifteen seconds each way.
    private func scrollWhole(_ view: UIScrollView) async -> CGFloat? {
        let top = -view.adjustedContentInset.top
        let from = view.contentOffset.y
        let distance = abs(from - top)
        guard distance > 0 else { return nil }
        let seconds = min(15, Double(distance) / 3_000)
        for (a, b) in [(from, top), (top, from)] {
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                motion = Motion(view: view, from: a, to: b, seconds: seconds, done: done)
            }
        }
        return distance
    }

    /// What the page does, read each frame.
    @MainActor private struct PageWatch {
        weak var view: UIScrollView?
        var firstOffset: CGFloat, lastOffset: CGFloat, firstHeight: CGFloat, lastHeight: CGFloat
        var minHeight: CGFloat, maxHeight: CGFloat
        var heightChanges = 0, offsetSteps = 0
        var biggestHeightStep: CGFloat = 0, biggestOffsetStep: CGFloat = 0, furthest: CGFloat = 0
        /// Each frame the height stepped by more than a row: when, where the reader stood, and from what to what.
        var swings: [[String: Double]] = []
        /// Each finger the page followed, from its landing to its lift: when it lifted, and how far the page went, up the
        /// page negative. Read here on the frame it happened, so a busy main thread can't make a reading late.
        var drags: [[String: Double]] = []
        /// With `--bench-row-frames`, each drag frame by frame, from the finger's first frame to half a second after it
        /// lifted: `[seconds, state, offset, height, finger y in the window, top of the row under the finger in the page]`,
        /// the state 1 while the finger is on the glass, 2 while the page coasts after it and 0 once it rests. A row's top moves in
        /// the page only when something above it changes height, and the row stays under the finger while its top less
        /// the offset moves as the finger does.
        var dragFrames: [[[Double]]] = []
        private var dragFrom: CGFloat?
        private var anchor: String?
        private var liftedAt: Double?
        private let started = CACurrentMediaTime()
        init(view: UIScrollView) {
            self.view = view
            firstOffset = view.contentOffset.y; lastOffset = firstOffset
            firstHeight = view.contentSize.height; lastHeight = firstHeight
            minHeight = firstHeight; maxHeight = firstHeight
        }
        mutating func update() {
            guard let view else { return }
            let offset = view.contentOffset.y, height = view.contentSize.height
            let heightStep = abs(height - lastHeight), offsetStep = abs(offset - lastOffset)
            if heightStep > 0.5 { heightChanges += 1; biggestHeightStep = max(biggestHeightStep, heightStep) }
            if offsetStep > 0.5 { offsetSteps += 1; biggestOffsetStep = max(biggestOffsetStep, offsetStep) }
            let now = CACurrentMediaTime() - started
            if heightStep > 200, swings.count < 40 {
                swings.append(["at": now, "offset": Double(offset), "from": Double(lastHeight), "to": Double(height)])
            }
            if view.isDragging {
                if dragFrom == nil {
                    dragFrom = lastOffset
                    if RowFrames.watched { anchor = Self.row(under: view.panGestureRecognizer.location(in: view).y); dragFrames.append([]) }
                }
                liftedAt = nil
            } else if let from = dragFrom {
                drags.append(["at": now, "moved": Double(offset - from)])
                dragFrom = nil
                liftedAt = now
            }
            if let anchor, !dragFrames.isEmpty {
                // `isTracking`, not `isDragging`: the scroll view stays dragging through the coast after a lift (#2211).
                let state: Double = view.isTracking ? 1 : view.isDecelerating || view.isDragging ? 2 : 0
                dragFrames[dragFrames.count - 1].append([now, state, Double(offset), Double(height),
                                                         Double(view.panGestureRecognizer.location(in: nil).y),
                                                         Double(RowFrames.now[anchor]?.minY ?? -1)])
                if let liftedAt, now - liftedAt > 0.5 { self.anchor = nil }
            }
            furthest = max(furthest, abs(offset - firstOffset))
            minHeight = min(minHeight, height); maxHeight = max(maxHeight, height)
            lastOffset = offset; lastHeight = height
        }
        func notes() -> [String: Any] {
            ["firstOffset": Double(firstOffset), "lastOffset": Double(lastOffset), "firstHeight": Double(firstHeight), "lastHeight": Double(lastHeight),
             "minHeight": Double(minHeight), "maxHeight": Double(maxHeight), "heightChanges": Double(heightChanges), "offsetSteps": Double(offsetSteps),
             "biggestHeightStep": Double(biggestHeightStep), "biggestOffsetStep": Double(biggestOffsetStep), "furthest": Double(furthest),
             "swings": swings, "drags": drags, "dragFrames": dragFrames]
        }
        /// The row whose part lies under a point of the page, or the nearest one to it.
        private static func row(under y: CGFloat) -> String? {
            RowFrames.now.min { a, b in distance(a.value, y) < distance(b.value, y) }?.key
        }
        private static func distance(_ frame: CGRect, _ y: CGFloat) -> CGFloat { y < frame.minY ? frame.minY - y : max(0, y - frame.maxY) }
    }
    private var watch: PageWatch?

    /// Opens the long thread and photographs the page at its end's distances: inside the latest turns, which are made at
    /// open, at their edge, and among the earlier turns, made as they scroll in. Its end is left out, as the working
    /// line there glows, and so is the bar. Each photo is the report's name and the distance (`look-1-1500.png`).
    private func look() async {
        next("open")
        model?.alertOpened = long
        guard await until({ self.marks["open-rendered"] != nil }) else { return finish("no-thread") }
        await quiet()
        next("look")
        for distance in [1_500, 5_000, 10_000] as [CGFloat] {
            guard let view = Self.pageScroller() else { return finish("no-page") }
            let bottom = view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom
            view.setContentOffset(CGPoint(x: view.contentOffset.x, y: max(-view.adjustedContentInset.top, bottom - distance)), animated: false)
            await quiet()
            try? await Task.sleep(nanoseconds: 500_000_000)
            snap("\(Int(distance))", page: view)
            // Back to the end, so each distance is reached from there as the one before it was.
            let end = view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom
            view.setContentOffset(CGPoint(x: view.contentOffset.x, y: end), animated: false)
            await quiet()
        }
        finish(nil)
    }

    /// The window as drawn below the bar, written beside the report. The bar is left out: its Working light breathes.
    private func snap(_ name: String, page: UIScrollView) {
        guard let window = page.window else { return }
        let top = page.convert(CGPoint(x: 0, y: page.bounds.minY + page.adjustedContentInset.top), to: window).y
        let area = CGRect(x: 0, y: top, width: window.bounds.width, height: window.bounds.height - top)
        let image = UIGraphicsImageRenderer(bounds: area).image { _ in
            _ = window.drawHierarchy(in: window.bounds, afterScreenUpdates: true)
        }
        let file = URL(fileURLWithPath: report.deletingPathExtension().path + "-" + name + ".png")
        try? image.pngData()?.write(to: file, options: .atomic)
    }

    /// Extra numbers for the phase now running, kept in its summary.
    private var phaseNotes: [String: Any] = [:]

    private static let replyBoxMoves = 20

    /// The reply box out to full and back to small, at a pace that lets each move finish, `times` times or until `done`.
    private func moveReplyBox(times: Int?, until done: () -> Bool) async {
        var moves = 0
        while !done(), times.map({ moves < $0 }) ?? true {
            model?.drafts[long.id] = "A"
            try? await Task.sleep(nanoseconds: 300_000_000)
            model?.drafts[long.id] = ""
            try? await Task.sleep(nanoseconds: 300_000_000)
            moves += 1
        }
        phaseNotes["replyBoxMoves"] = moves
    }

    private func next(_ name: String) {
        phases[phase] = summary()
        frames = Frames(from: CACurrentMediaTime())
        countsAtPhase = BenchProbe.snapshot()
        cpuAtPhase = Self.cpuMs()
        phaseNotes = [:]
        watch = nil
        phase = name
        sampler?.phase(name)
        mark("phase-" + name)
        write()
    }

    /// Ends the journey: `finished`, or `failed-<why>` when a phase never got what it waited for, which the script
    /// counts as a failed run and the summary leaves out.
    private func finish(_ failure: String?) {
        // The samples are written before the report says `finished`, which the script waits for.
        sampler?.finish()
        sampler = nil
        next(failure.map { "failed-" + $0 } ?? "finished")
        link?.invalidate(); link = nil
        timer?.invalidate(); timer = nil
        write()
    }

    private func scrolled(_ distance: CGFloat?) {
        phaseNotes["scrolledPoints"] = distance.map(Double.init) ?? 0
    }

    /// Waits up to a minute for a condition the main actor sees.
    private func until(_ condition: @escaping () -> Bool) async -> Bool {
        for _ in 0..<1_200 {
            if condition() { return true }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        return false
    }

    /// Waits until half a second has passed without a late frame, so work a phase started is counted in it; ten
    /// seconds at most.
    private func quiet() async {
        let start = CACurrentMediaTime()
        while CACurrentMediaTime() - start < 10 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            // Frames must be arriving again too: a main thread still blocked has not yet drawn the late frame.
            let now = CACurrentMediaTime()
            if now - frames.last < 0.1, now - max(frames.lastHitch, start) >= 0.5 { return }
        }
    }

    /// Scrolls the page's scroller 12,000 points (or to its end) at 3,000 points a second and back, the offset set
    /// from the clock each frame, so a late frame jumps as a finger's fling would. Returns the distance, or nil when
    /// there was nothing to scroll.
    private func scroll(up: Bool) async -> CGFloat? {
        guard let view = Self.pageScroller() else { return nil }
        let top = -view.adjustedContentInset.top
        let bottom = max(top, view.contentSize.height - view.bounds.height + view.adjustedContentInset.bottom)
        let from = view.contentOffset.y
        let to = up ? max(top, from - 12_000) : min(bottom, from + 12_000)
        let distance = abs(to - from)
        guard distance > 0 else { return nil }
        for (a, b) in [(from, to), (to, from)] {
            await withCheckedContinuation { (done: CheckedContinuation<Void, Never>) in
                motion = Motion(view: view, from: a, to: b, seconds: Double(distance) / 3_000, done: done)
            }
        }
        return distance
    }

    /// The scroller the page shows: the tallest visible vertical scroll view that is not a text view.
    private static func pageScroller() -> UIScrollView? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        var best: UIScrollView?
        func visit(_ view: UIView) {
            if view.isHidden || view.alpha == 0 { return }
            if let scroller = view as? UIScrollView, !(scroller is UITextView),
               scroller.contentSize.height > scroller.bounds.height + 100,
               scroller.contentSize.height > (best?.contentSize.height ?? 0) {
                best = scroller
            }
            view.subviews.forEach(visit)
        }
        windows.filter { !$0.isHidden }.forEach(visit)
        return best
    }

    /// The navigation stack with a thread open on it.
    private static func threadNavigation() -> UINavigationController? {
        func visit(_ controller: UIViewController) -> UINavigationController? {
            if let navigation = controller as? UINavigationController, navigation.viewControllers.count > 1 { return navigation }
            for child in controller.children { if let found = visit(child) { return found } }
            return controller.presentedViewController.flatMap(visit)
        }
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap(\.windows)
        return windows.lazy.compactMap { $0.rootViewController.flatMap(visit) }.first
    }

    // The Threads page's hold (`ThreadsView.held`). The page is in the window while any of it can show: from the start of
    // a push over it to that push's end, and again from the start of a pop. Each turn of the main run loop that ends with
    // the page in the window and drawn from its held list, after Core Animation's commit, counts as `page.stale_frames`:
    // a frame that could have shown an old row. A hold taken while the page is still in the window counts as
    // `page.held_in_window`.
    private var pageHeld = false
    private var pageInWindow = false
    private var staleWatch: CFRunLoopObserver?

    static func pageDrawn(held: Bool) { running?.pageHeld = held }
    static func pageHolding() {
        guard let running else { return }
        BenchProbe.count("page.holds")
        if running.pageInWindow { BenchProbe.count("page.held_in_window") }
    }
    static func pageWindow(_ inWindow: Bool) { running?.pageMoved(inWindow) }
    private func pageMoved(_ inWindow: Bool) {
        pageInWindow = inWindow
        guard inWindow else {
            if let staleWatch { CFRunLoopRemoveObserver(CFRunLoopGetMain(), staleWatch, .commonModes) }
            staleWatch = nil
            return
        }
        guard staleWatch == nil else { return }
        BenchProbe.count("page.shown")
        // Core Animation commits the frame before the run loop waits, at order 2,000,000; this runs after it.
        let observer = CFRunLoopObserverCreateWithHandler(nil, CFRunLoopActivity.beforeWaiting.rawValue, true, CFIndex.max) { _, _ in
            MainActor.assumeIsolated { BenchDriver.running?.checkPage() }
        }
        CFRunLoopAddObserver(CFRunLoopGetMain(), observer, .commonModes)
        staleWatch = observer
    }
    /// Every turn while the page is in the window, so a hold taken later while it still shows is caught too.
    private func checkPage() {
        if pageInWindow && pageHeld { BenchProbe.count("page.stale_frames") }
    }

    private func body(_ name: String) {
        let drawn: String?
        switch name {
        case "ThreadsView": drawn = waiting.contains("first-list") ? "first-list" : nil
        case "Conversation": drawn = ["open-rendered", "reopen-rendered"].first { waiting.contains($0) }
        default: drawn = nil
        }
        guard let drawn else { return }
        waiting.remove(drawn)
        // The body runs before layout and the frame's commit, both in this turn of the main run loop. The display link's
        // next frame comes after that commit, once the main thread is free: the mark is taken there.
        drawing.insert(drawn)
    }

    /// The current phase's frames, CPU time, memory and what was counted in it.
    private func summary() -> [String: Any] {
        let now = BenchProbe.snapshot()
        var counts: [String: Int] = [:]
        for (key, value) in now where value != (countsAtPhase[key] ?? 0) {
            counts[key] = key.hasSuffix(".max") ? value : value - (countsAtPhase[key] ?? 0)
        }
        sampleFootprint()
        var result: [String: Any] = ["frames": frames.summary(), "counts": counts, "cpuMs": Self.cpuMs() - cpuAtPhase,
                                     "footprintMB": Self.footprintMB(), "peakFootprintMB": peakFootprint]
        result.merge(phaseNotes) { _, new in new }
        if let watch { result["page"] = watch.notes() }
        return result
    }

    private func mark(_ name: String) {
        guard marks[name] == nil else { return }
        marks[name] = (Date().timeIntervalSince1970 - launched) * 1000
    }

    fileprivate func tick(_ link: CADisplayLink) {
        let previous = frames.last
        frames.tick(link)
        if keyFramePending {
            keyFramePending = false
            keyFrame.append((CACurrentMediaTime() - keyAt) * 1000)
            if !keyWorkPending { keyMeasuredAt = CACurrentMediaTime() }
        }
        if link.timestamp - previous > BenchSampler.longFrame { sampler?.longFrame(from: previous, to: link.timestamp) }
        if !drawing.isEmpty {
            drawing.forEach(mark)
            drawing = []
            write()
        }
        if frames.count % 30 == 0 { sampleFootprint() }
        watch?.update()
        guard let motion else { return }
        if motion.started == 0 { self.motion?.started = link.timestamp }
        let progress = motion.started == 0 ? 0 : min(1, (link.timestamp - motion.started) / max(motion.seconds, 0.001))
        motion.view?.setContentOffset(CGPoint(x: motion.view?.contentOffset.x ?? 0, y: motion.from + (motion.to - motion.from) * progress), animated: false)
        if progress >= 1 || motion.view == nil {
            self.motion = nil
            motion.done.resume()
        }
    }

    /// The kernel's high-water mark of the footprint, so a peak between two samples still counts.
    private func sampleFootprint() { peakFootprint = max(peakFootprint, Self.footprintMB(peak: true)) }

    private func write() {
        let object: [String: Any] = ["phase": phase, "chunks": chunks, "marks": marks, "phases": phases, "current": summary(),
                                     "peakFootprintMB": peakFootprint]
        guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
        let report = report
        writes.async { try? data.write(to: report, options: .atomic) }
    }

    /// One scroll the display link moves a frame at a time.
    private struct Motion {
        weak var view: UIScrollView?
        let from: CGFloat, to: CGFloat, seconds: Double
        let done: CheckedContinuation<Void, Never>
        var started: CFTimeInterval = 0
    }

    /// Frames the display drew while a phase lasted, and the hitches: a frame later than one and a half of the frame
    /// times the display link is running at (`targetTimestamp - timestamp`, not its fastest possible `duration`).
    /// It counts from when the phase began, not from its first frame, so a main thread blocked the moment a phase
    /// starts (opening the long thread does) is one long late frame rather than time nobody counted.
    private struct Frames {
        var count = 0, hitches = 0, over80 = 0
        var first: CFTimeInterval, last: CFTimeInterval, lastHitch: CFTimeInterval = 0, hitchMs = 0.0, longestMs = 0.0
        init(from start: CFTimeInterval) { first = start; last = start }
        mutating func tick(_ link: CADisplayLink) {
            let now = link.timestamp
            let gap = now - last, expected = link.targetTimestamp - link.timestamp
            if gap > 0 {
                if expected > 0, gap > expected * 1.5 { hitches += 1; hitchMs += (gap - expected) * 1000; lastHitch = CACurrentMediaTime() }
                longestMs = max(longestMs, gap * 1000)
                if gap > 0.08 { over80 += 1 }
            }
            last = max(last, now); count += 1
        }
        func summary() -> [String: Double] {
            let seconds = max(0, last - first)
            return ["frames": Double(count), "seconds": seconds, "hitches": Double(hitches), "over80": Double(over80), "hitchMs": hitchMs,
                    "longestFrameMs": longestMs, "hitchMsPerSecond": seconds > 0 ? hitchMs / seconds : 0]
        }
    }

    /// The display link holds its target strongly; this holds the driver weakly.
    private final class FrameTarget: NSObject {
        weak var driver: BenchDriver?
        init(_ driver: BenchDriver) { self.driver = driver }
        @objc func tick(_ link: CADisplayLink) { MainActor.assumeIsolated { driver?.tick(link) } }
    }

    /// When this process started, from the kernel, so a launch counts from before `main`.
    nonisolated private static func processStart() -> Double {
        var info = kinfo_proc()
        var size = MemoryLayout<kinfo_proc>.stride
        var name: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, getpid()]
        guard sysctl(&name, 4, &info, &size, nil, 0) == 0 else { return Date().timeIntervalSince1970 }
        let start = info.kp_proc.p_un.__p_starttime
        return Double(start.tv_sec) + Double(start.tv_usec) / 1_000_000
    }

    /// CPU time this process has used on every thread, in milliseconds.
    nonisolated private static func cpuMs() -> Double {
        var usage = rusage()
        getrusage(RUSAGE_SELF, &usage)
        let user = Double(usage.ru_utime.tv_sec) * 1000 + Double(usage.ru_utime.tv_usec) / 1000
        let system = Double(usage.ru_stime.tv_sec) * 1000 + Double(usage.ru_stime.tv_usec) / 1000
        return user + system
    }

    /// The memory the system charges this app, as Xcode's memory gauge shows it, or the most it has charged so far.
    nonisolated private static func footprintMB(peak: Bool = false) -> Double {
        var info = task_vm_info_data_t()
        var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
        let result = withUnsafeMutablePointer(to: &info) {
            $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
        }
        guard result == KERN_SUCCESS else { return 0 }
        return Double(peak ? UInt64(info.ledger_phys_footprint_peak) : info.phys_footprint) / 1_048_576
    }
}

/// Where the main thread spends each phase of the benchmarks' traced journey (`--bench-sample <file>`, Scripts/bench.sh
/// with BENCH_TRACE=1), for when Instruments cannot record the simulator, as on GitHub's runners. About once a
/// millisecond a background thread suspends the main thread, reads its registers and walks its frame pointers, and
/// resumes it; nothing is allocated while it is suspended, as the main thread may hold the allocator's lock. Each
/// distinct stack is counted under the phase it fell in. At the end it writes the stacks and, for every address in
/// them, the image it lies in and its load address, which `Scripts/bench-sample.py` turns into function names. Each
/// sample's time is kept too, so the frames longer than `longFrame` are written with the stacks sampled while they lasted.
/// It slows the app it samples, so the traced journey's own numbers are not summarized.
final class BenchSampler: @unchecked Sendable {
    private static let depth = 512
    private let output: URL
    /// The main thread, read on the main thread.
    private let target = mach_thread_self()
    private let frames = UnsafeMutablePointer<UInt>.allocate(capacity: BenchSampler.depth)
    private let lock = NSLock()
    private var current = ""
    private var stopping = false
    private var stacks: [String: [[UInt]: Int]] = [:]
    private var order: [String] = []
    private let stopped = DispatchSemaphore(value: 0)
    /// A frame longer than this is kept with the samples taken while it lasted.
    static let longFrame: CFTimeInterval = 0.05
    /// Each sample's time, phase and stack, so the samples inside a long frame can be found again.
    private var timeline: [(time: CFTimeInterval, phase: String, stack: Int)] = []
    private var stackIDs: [[UInt]: Int] = [:]
    private var stackList: [[UInt]] = []
    private var long: [(phase: String, start: CFTimeInterval, end: CFTimeInterval)] = []

    init(output: URL) { self.output = output }

    func start(phase: String) {
        self.phase(phase)
        let thread = Thread { [self] in run() }
        thread.qualityOfService = .userInteractive
        thread.start()
    }

    func phase(_ name: String) {
        lock.lock(); defer { lock.unlock() }
        current = name
        if !order.contains(name) { order.append(name) }
    }

    /// A frame the display link saw come late by more than `longFrame`, in `CACurrentMediaTime`'s clock.
    func longFrame(from start: CFTimeInterval, to end: CFTimeInterval) {
        lock.lock(); defer { lock.unlock() }
        long.append((current, start, end))
    }

    /// Stops sampling and writes what it found. Called on the main thread at the journey's end.
    func finish() {
        lock.lock(); stopping = true; lock.unlock()
        stopped.wait()
        var table: [UInt: Int] = [:]
        var addresses: [[String: Any]] = []
        /// A stack as indexes into `addresses`, each address described once.
        func indexed(_ stack: [UInt]) -> [Int] {
            stack.map { address in
                if let index = table[address] { return index }
                table[address] = addresses.count
                addresses.append(Self.describe(address))
                return addresses.count - 1
            }
        }
        var phases: [[String: Any]] = []
        for name in order {
            guard let counted = stacks[name] else { continue }
            var rows: [[Any]] = []
            var samples = 0
            for (stack, count) in counted {
                samples += count
                rows.append([count, indexed(stack)])
            }
            phases.append(["phase": name, "samples": samples, "stacks": rows])
        }
        // The longest frames of each phase, with the stacks sampled while each lasted.
        var longFrames: [[String: Any]] = []
        for name in order {
            for frame in long.filter({ $0.phase == name }).sorted(by: { $0.end - $0.start > $1.end - $1.start }).prefix(60) {
                var counted: [Int: Int] = [:]
                for sample in timeline where sample.time > frame.start && sample.time <= frame.end { counted[sample.stack, default: 0] += 1 }
                let rows: [[Any]] = counted.map { id, count in [count, indexed(stackList[id])] }
                longFrames.append(["phase": name, "ms": (frame.end - frame.start) * 1000, "stacks": rows])
            }
        }
        let object: [String: Any] = ["phases": phases, "longFrames": longFrames, "addresses": addresses]
        if let data = try? JSONSerialization.data(withJSONObject: object) { try? data.write(to: output, options: .atomic) }
    }

    private func run() {
        while true {
            lock.lock()
            let done = stopping
            let name = current
            lock.unlock()
            if done { break }
            usleep(1_000)
            let time = CACurrentMediaTime()
            let count = capture()
            guard count > 0 else { continue }
            let stack = Array(UnsafeBufferPointer(start: frames, count: count))
            lock.lock()
            stacks[name, default: [:]][stack, default: 0] += 1
            let id: Int
            if let known = stackIDs[stack] { id = known } else { id = stackList.count; stackIDs[stack] = id; stackList.append(stack) }
            timeline.append((time, name, id))
            lock.unlock()
        }
        stopped.signal()
    }

    /// One sample of the main thread's stack into `frames`, leaf first: the program counter, then each return address
    /// less one, so it falls inside the call. Returns how many it read.
    private func capture() -> Int {
        #if arch(arm64)
        guard thread_suspend(target) == KERN_SUCCESS else { return 0 }
        defer { thread_resume(target) }
        var state = arm_thread_state64_t()
        var count = mach_msg_type_number_t(MemoryLayout<arm_thread_state64_t>.size / MemoryLayout<natural_t>.size)
        let result = withUnsafeMutablePointer(to: &state) {
            $0.withMemoryRebound(to: natural_t.self, capacity: Int(count)) {
                thread_get_state(target, thread_state_flavor_t(ARM_THREAD_STATE64), $0, &count)
            }
        }
        guard result == KERN_SUCCESS else { return 0 }
        frames[0] = UInt(state.__pc)
        var read = 1
        if state.__lr > 1 { frames[1] = UInt(state.__lr) - 1; read = 2 }
        var frame = UInt(state.__fp)
        var pair: (UInt, UInt) = (0, 0)
        while frame != 0, frame % 8 == 0, read < Self.depth {
            var size: vm_size_t = 0
            let copied = withUnsafeMutablePointer(to: &pair) {
                vm_read_overwrite(mach_task_self_, vm_address_t(frame), vm_size_t(16), vm_address_t(UInt(bitPattern: $0)), &size)
            }
            guard copied == KERN_SUCCESS, pair.1 > 1 else { break }
            // The saved link register usually repeats the one already read for the leaf's caller.
            if !(read == 2 && frames[1] == pair.1 - 1) { frames[read] = pair.1 - 1; read += 1 }
            guard pair.0 > frame else { break }
            frame = pair.0
        }
        return read
        #else
        return 0
        #endif
    }

    /// The image an address lies in, its load address, and the nearest exported symbol, for when `atos` has none.
    private static func describe(_ address: UInt) -> [String: Any] {
        var info = Dl_info()
        guard dladdr(UnsafeRawPointer(bitPattern: address), &info) != 0 else { return ["address": String(address, radix: 16)] }
        var result: [String: Any] = ["address": String(address, radix: 16)]
        if let image = info.dli_fname { result["image"] = String(cString: image) }
        if let base = info.dli_fbase { result["base"] = String(UInt(bitPattern: base), radix: 16) }
        if let symbol = info.dli_sname { result["symbol"] = String(cString: symbol) }
        return result
    }
}
#endif

extension View {
    /// Counts, for the benchmarks, each change to the environment that reaches this view, as the body `Environment<name>`:
    /// any value set anywhere above it, made anew on a redraw rather than kept, has every text below it checked again.
    /// Outside a benchmark run it adds nothing; in a build without `DEBUG` it is not there.
    func benchEnvironment(_ name: StaticString) -> some View {
        #if DEBUG && os(iOS)
        background { if BenchProbe.enabled { EnvironmentProbe(name: name) } }
        #else
        self
        #endif
    }
}

#if DEBUG && os(iOS)
/// Reads the whole environment, so SwiftUI runs its body again whenever any value in it changes, and counts each run.
private struct EnvironmentProbe: View {
    let name: StaticString
    @Environment(\.self) private var environment
    var body: some View {
        let _ = BenchProbe.body(name)
        Color.clear.accessibilityHidden(true)
    }
}
#endif

/// The Threads page's hold (`ThreadsView.held`), told to the benchmarks. Outside a benchmark run each does nothing; in a
/// build without `DEBUG` each is empty.
enum BenchPage {
    /// The page drew, from its held list or the model's.
    @MainActor static func drawn(held: Bool) {
        #if DEBUG && os(iOS)
        BenchDriver.pageDrawn(held: held)
        #endif
    }
    /// The page is about to hold its list.
    @MainActor static func holding() {
        #if DEBUG && os(iOS)
        BenchDriver.pageHolding()
        #endif
    }
}

extension View {
    /// Tells the benchmarks when this page enters and leaves the window. Outside a benchmark run it adds nothing; in a
    /// build without `DEBUG` it is not there.
    func benchPageWindow() -> some View {
        #if DEBUG && os(iOS)
        background { if BenchProbe.enabled { PageWindowProbe() } }
        #else
        self
        #endif
    }
}

#if DEBUG && os(iOS)
private struct PageWindowProbe: UIViewRepresentable {
    func makeUIView(context: Context) -> WindowWatcher {
        let view = WindowWatcher()
        view.isUserInteractionEnabled = false
        view.isAccessibilityElement = false
        return view
    }
    func updateUIView(_ view: WindowWatcher, context: Context) {}
    final class WindowWatcher: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            BenchDriver.pageWindow(window != nil)
        }
    }
}
#endif

extension View {
    /// Keeps, for the picture-thread journey's drags (`--bench-row-frames`), where this part of a conversation row sits
    /// in the page, so `PageWatch` can tell a page that moves under the reader's finger from one whose offset only takes
    /// up a row measured above them. It changes nothing laid out or drawn, and only that journey turns it on; in a build
    /// without `DEBUG` it is not there.
    @ViewBuilder func benchRowFrame(_ part: StaticString, _ row: String, in space: NamedCoordinateSpace) -> some View {
        #if DEBUG && os(iOS)
        if RowFrames.watched {
            let key = "\(part) \(row)"
            onGeometryChange(for: CGRect.self, of: { $0.frame(in: space) }) { RowFrames.now[key] = $0 }
                .onDisappear { RowFrames.now[key] = nil }
        } else {
            self
        }
        #else
        self
        #endif
    }
}

#if DEBUG && os(iOS)
/// Where the conversation's rows sit in the page, by row, as they were last laid out (`benchRowFrame`).
enum RowFrames {
    static let watched = ProcessInfo.processInfo.arguments.contains("--bench-row-frames")
    static var now: [String: CGRect] = [:]
}
#endif

// MARK: - What a send does to the page

#if DEBUG && os(iOS)
/// Reads the conversation's scroll view each frame around a send, for the send journeys: only with `SOTTO_SEND_WATCH_FILE`
/// naming its report. It keeps the seconds before the press and the seconds after it, then writes them all at once, so
/// nothing it does lands during the send. The page draws as it would without it.
@MainActor final class SendWatch {
    private(set) static var shared: SendWatch? = {
        guard let path = ProcessInfo.processInfo.environment["SOTTO_SEND_WATCH_FILE"], !path.isEmpty else { return nil }
        return SendWatch(report: URL(fileURLWithPath: path))
    }()
    static var isOn: Bool { shared != nil }
    static func press() { shared?.pressed() }
    static func mark(_ name: @autoclosure () -> String) { shared?.note(name()) }
    /// Stops any active display link and switches to a new report path (or disables SendWatch) for an in-process UI
    /// fixture reset.
    static func resetForFixture(reportPath: String?) {
        shared?.stop()
        if let reportPath, !reportPath.isEmpty {
            shared = SendWatch(report: URL(fileURLWithPath: reportPath))
        } else {
            shared = nil
        }
    }
    private static let before: CFTimeInterval = 4, after: CFTimeInterval = 7

    private let report: URL
    private weak var scroller: UIScrollView?
    private weak var dock: UIView?
    private var link: CADisplayLink?
    private var rows: [[Double]] = []
    private var marks: [[String: Any]] = []
    private var press: CFTimeInterval?

    private init(report: URL) { self.report = report }

    func attach(_ view: UIScrollView) {
        scroller = view
        guard link == nil else { return }
        let link = CADisplayLink(target: self, selector: #selector(tick))
        link.add(to: .main, forMode: .common)
        self.link = link
    }
    func attachDock(_ view: UIView) { dock = view }
    private func pressed() {
        guard press == nil else { return }
        press = CACurrentMediaTime()
        note("press")
    }
    private func note(_ name: String) {
        guard press != nil else { return }
        marks.append(["t": CACurrentMediaTime(), "name": name])
    }
    /// Time, the offset as set and as drawn, the content's height, the view's height, the room the box and keyboard take,
    /// whether a finger holds the page, and where the scroll view and the top of the box are drawn on the screen.
    @objc private func tick() {
        let now = CACurrentMediaTime()
        if let view = scroller, let dock {
            let drawn = view.layer.presentation()?.bounds.origin.y ?? view.contentOffset.y
            rows.append([now, view.contentOffset.y, drawn, view.contentSize.height, view.bounds.height, view.adjustedContentInset.bottom,
                         view.isTracking ? 1 : 0, Self.drawnTop(view), Self.drawnTop(dock)])
        }
        if let press {
            if now - press > Self.after { finish() }
        } else if let first = rows.first, now - first[0] > Self.before * 2 {
            rows.removeAll { now - $0[0] > Self.before }
        }
    }
    /// Where a view's top is drawn on the screen this frame, mid-animation included: each layer as drawn, less how far
    /// the layer it sits in has scrolled.
    private static func drawnTop(_ view: UIView) -> Double {
        var y = 0.0
        var layer: CALayer? = view.layer
        while let current = layer {
            y += Double((current.presentation() ?? current).frame.minY)
            if let parent = current.superlayer { y -= Double((parent.presentation() ?? parent).bounds.minY) }
            layer = current.superlayer
        }
        return y
    }
    private func stop() { link?.invalidate(); link = nil }
    private func finish() {
        stop()
        let whole: [String: Any] = ["press": press ?? 0, "marks": marks, "rows": rows]
        let data = (try? JSONSerialization.data(withJSONObject: whole)) ?? Data()
        let target = report.appendingPathExtension("part")
        try? data.write(to: target)
        try? FileManager.default.moveItem(at: target, to: report)
    }
}
/// Hands `SendWatch` the scroll view it sits in.
struct SendWatchAnchor: UIViewRepresentable {
    final class Anchor: UIView {
        override func didMoveToWindow() {
            super.didMoveToWindow()
            guard window != nil else { return }
            var view: UIView? = superview
            while let next = view {
                if let scroller = next as? UIScrollView { SendWatch.shared?.attach(scroller); return }
                view = next.superview
            }
        }
    }
    func makeUIView(context: Context) -> Anchor { Anchor() }
    func updateUIView(_ view: Anchor, context: Context) {}
}
/// Hands `SendWatch` the top of the box it sits behind.
private struct SendWatchDock: UIViewRepresentable {
    func makeUIView(context: Context) -> UIView {
        let view = UIView()
        view.isUserInteractionEnabled = false
        SendWatch.shared?.attachDock(view)
        return view
    }
    func updateUIView(_ view: UIView, context: Context) {}
}
extension View {
    /// Marks the top of a reply box for `SendWatch`, when a journey reads it.
    @MainActor @ViewBuilder func sendWatchDock() -> some View {
        if SendWatch.isOn { background(SendWatchDock()) } else { self }
    }
}
#else
enum SendWatch {
    static func press() {}
    static func mark(_ name: @autoclosure () -> String) {}
}
extension View {
    func sendWatchDock() -> some View { self }
}
#endif
