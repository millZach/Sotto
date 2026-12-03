import SwiftUI
import SottoCore

/// A thread's pull request in a full-height sheet, from the chip under the thread's title (ADR-0102, variant A): its
/// state, title and branches, three lines that say where it stands, then its summary, checks, reviews and files, with
/// chips that jump to each part and follow the scroll, and babysitting docked at the bottom. GitHub is read through the
/// thread's computer when the sheet opens and when it is pulled to refresh. Read only, but for babysitting.
struct PullRequestSheet: View {
    @EnvironmentObject var model: AppModel
    @Environment(\.dismiss) private var systemDismiss
    @Environment(\.sheetClose) private var sheetClose
    /// Closes the sheet: Sotto's own over the page on the Duo held sideways, iOS's anywhere else.
    private func dismiss() { if let sheetClose { sheetClose() } else { systemDismiss() } }
    @Environment(\.openURL) private var openURL
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    @Environment(\.duoLayout) private var duo
    /// Folded, the strip's width: what stands beside the clock keeps clear of it, and everything under it runs to the
    /// sheet's own margin, as the question sheet does (Zach's pick A, November 9, 2026, round 5).
    private var foldedStrip: CGFloat { if case .folded(let strip) = duo { return strip } else { return 0 } }
    /// Folded, where the sheet's left edge stands on the screen, and so how far in from its right edge the strip
    /// reaches: the state and actions row and the chips' divider end there (`DuoLayout.stripReach`).
    @State private var sheetLeft: CGFloat = 0
    private var stripReach: CGFloat { duo.stripReach(sheetLeft: sheetLeft) }
    let ref: ThreadRef
    let url: String
    let number: Int

    private enum Phase: Equatable {
        case reading
        case shown(PullRequestDetail)
        case nothing
        case limited(String)
        case failed(String)
    }
    @State private var phase = Phase.reading
    @StateObject private var scrollBox = PullRequestScrollBox()
    @State private var toast: String?
    /// The pull request's scroll view's height, for landing a folded jump below the clock.
    @State private var viewport: CGFloat = 0
    /// Folded, whether the page has scrolled from its top, which brings in the fade under the chips' line.
    @State private var scrolled = false
    /// Folded, how far under the chips' line a jump lands a part's top, so its heading and count clear the clock. The
    /// chips' line stands `foldedTrim` higher than it did, so the landing reaches that much further to stay as clear.
    private static let foldedLanding: CGFloat = Space.s6 + Space.s1 + foldedTrim
    /// Folded, how much closer the state and actions row and the jump chips' row stand above, between and below: 8, 4
    /// and 4 points, so the title starts 16 points higher, where the two rows took the top fifth of the screen. The
    /// chips keep their full 44 points (Zach's round 8 pick A, November 10, 2026).
    private static let foldedTrim: CGFloat = Space.s2 + Space.s1 + Space.s1

    var body: some View {
        ScrollViewReader { proxy in
            VStack(spacing: 0) {
                header.padding(.trailing, max(0, stripReach - Space.s4))
                if case .shown(let detail) = phase {
                    PullRequestJumpBar(detail: detail, scrollBox: scrollBox, duo: duo, isFolded: isFolded,
                                       foldedLanding: Self.foldedLanding, viewport: viewport,
                                       reduceMotion: reduceMotion, proxy: proxy)
                        .padding(.trailing, stripReach)
                }
                content
            }
            .ignoresSafeArea(.container, edges: foldedStrip > 0 ? .trailing : [])
            .sheetLeft($sheetLeft)
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: Space.s2) {
                if model.feedback != nil { FeedbackBanner() }
                if case .shown(let detail) = phase { BabysitDock(ref: ref, detail: detail, toast: $toast) }
            }
            .padding(.horizontal, Space.s3)
            .padding(.bottom, Space.s2)
            .ignoresSafeArea(.container, edges: foldedStrip > 0 ? .trailing : [])
            // On the Duo the words fade out over a longer reach above Babysit, where a short one left half a line cut
            // off over the dock (Zach's pick C, November 9, 2026).
            .dockFade(reach: duo == .none ? Space.s4 : Space.s8) { SheetBackdrop(wash: false) }
        }
        .foregroundStyle(Palette.ink)
        .presentationDetents([.large])
        .presentationDragIndicator(.visible)
        .presentationBackground { SheetBackdrop(wash: false) }
        .environment(\.sottoOnSheet, true)
        .presentationCornerRadius(Radius.xl)
        .toast($toast)
        .task { await load() }
    }

    // MARK: Header and jump chips

    private var header: some View {
        HStack(spacing: Space.s2) {
            // On the Duo the pull request's state and number stand in this row's empty start, so the title comes straight
            // after the chips (Zach's pick B, November 9, 2026).
            if duo != .none, case .shown(let detail) = phase {
                HStack(spacing: Space.s2) {
                    StatePill(state: detail.shownState)
                    Text("#\(String(detail.number))").font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
            }
            Spacer(minLength: 0)
            if let page = PullRequests.openable(url) {
                Button { openURL(page) } label: {
                    Image(systemName: "arrow.up.right.square").font(.system(size: 16, weight: .semibold))
                }
                .buttonStyle(GlassCircleStyle(flatOnDuo: true))
                .accessibilityLabel("Open #\(String(number)) on GitHub")
                .accessibilityHint("Opens it in Safari.")
                .accessibilityIdentifier("pull-request-github")
            }
            // Done, trailing, as every sheet that only shows things closes (#1860); Open on GitHub stays beside it.
            Button("Done") { dismiss() }
                .buttonStyle(PillButtonStyle(kind: .ghost, compact: true))
                .keyboardShortcut(.cancelAction)
                .accessibilityIdentifier("pull-request-done")
        }
        .padding(.horizontal, Space.s4)
        .padding(.top, isFolded ? Space.s2 : Space.s4)
    }

    /// On the Duo's cover screen, where four jump chips of the usual width cut the last at the strip.
    private var isFolded: Bool { if case .folded = duo { return true } else { return false } }

    // MARK: Content

    @ViewBuilder private var content: some View {
        switch phase {
        case .reading:
            VStack(spacing: Space.s3) {
                ProgressView()
                Text("Reading #\(String(number)) from GitHub…").font(.sotto(.small)).foregroundStyle(Palette.muted)
            }
            .frame(maxWidth: .infinity, maxHeight: .infinity)
            .accessibilityElement(children: .combine)
        case .nothing:
            message(String(localized: "This thread has no pull request to show. It may have been unlinked on the computer."), retry: false)
        case .limited(let words), .failed(let words):
            message(words, retry: true)
        case .shown(let detail):
            ScrollView {
                PullRequestBody(ref: ref, detail: detail) { which, top in scrollBox.moved(which, top: top) }
                    .equatable()
                    .padding(.horizontal, Space.s4)
                    .padding(.top, Space.s4)
                    .padding(.bottom, Space.s8)
                    .onGeometryChange(for: Bool.self, of: { $0.frame(in: .named(PullRequestBody.space)).minY < -1 }) { scrolled = $0 }
            }
            .coordinateSpace(.named(PullRequestBody.space))
            .overlay(alignment: .top) {
                // Folded, a jump lands a part's top in the band under the chips' line, where the foot of the part
                // before it showed. Once the page has scrolled, the sheet's fill covers that band and fades out at its
                // foot, so a jump shows only the part it went to (the Duo design climb's round 6).
                if isFolded {
                    SheetBackdrop(wash: false)
                        .mask {
                            LinearGradient(stops: [.init(color: .black, location: 0), .init(color: .black, location: 0.6), .init(color: .clear, location: 1)],
                                           startPoint: .top, endPoint: .bottom)
                        }
                        .frame(height: Self.foldedLanding)
                        .opacity(scrolled ? 1 : 0)
                        .animation(reduceMotion ? nil : .easeOut(duration: 0.15), value: scrolled)
                        .allowsHitTesting(false)
                        .accessibilityHidden(true)
                }
            }
            .background {
                GeometryReader { box in
                    Color.clear
                        .onAppear { viewport = box.size.height }
                        .onChange(of: box.size.height) { _, height in viewport = height }
                }
            }
            .refreshable { await load() }
        }
    }

    private func message(_ words: String, retry: Bool) -> some View {
        VStack(alignment: .leading, spacing: Space.s4) {
            Text(words).font(.sotto(.body)).foregroundStyle(Palette.ink).fixedSize(horizontal: false, vertical: true)
                .paragraphDirection()
            if retry {
                Button("Try again") { phase = .reading; Task { await load() } }
                    .buttonStyle(PillButtonStyle(kind: .soft))
            }
            Spacer(minLength: 0)
        }
        .padding(Space.gutter)
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    private func load() async {
        let next: Phase
        do {
            switch try await model.readPullRequest(ref, url: url) {
            case .detail(let detail): next = .shown(detail)
            case .noPullRequest: next = .nothing
            case .limited(let retryAt):
                let words = Stamp.date(retryAt).map {
                    String(localized: "GitHub is limiting requests from your gh sign-in, so Sotto could not read the pull request. Nothing was lost. Try again after \(PullRequests.clock($0)).", comment: "%@ is a time of day, such as 3:40 PM.")
                } ?? String(localized: "GitHub is limiting requests from your gh sign-in, so Sotto could not read the pull request. Nothing was lost. Try again in a few minutes.")
                next = .limited(words)
            }
        } catch {
            next = .failed(failureWords(error))
        }
        // A refresh that could not read it keeps what the sheet shows, and says why above the dock.
        if case .shown = phase {
            switch next {
            case .limited(let words), .failed(let words): model.feedback = words; return
            default: break
            }
        }
        phase = next
    }
    private func failureWords(_ error: Error) -> String {
        if let refusal = error as? HostRefusal, refusal.failure.code == "unavailable" {
            return PullRequests.readFailureWords(reason: refusal.failure.reason, computer: model.name(ref.hostID))
        }
        return error.localizedDescription
    }
}

/// The parts of the sheet the jump chips go to.
enum PullRequestPart: String, CaseIterable, Identifiable {
    case summary, checks, reviews, files
    var id: String { rawValue }
    var title: String {
        switch self {
        case .summary: return String(localized: "Summary", comment: "A part of a pull request: its description.")
        case .checks: return String(localized: "Checks", comment: "A part of a pull request: its CI checks.")
        case .reviews: return String(localized: "Reviews", comment: "A part of a pull request: its reviews.")
        case .files: return String(localized: "Files", comment: "A part of a pull request: the files it changes.")
        }
    }
    /// Whether the part holds something that failed: a failing check, or a request for changes.
    func flagged(_ detail: PullRequestDetail) -> Bool {
        switch self {
        case .checks: return detail.checks.contains { PullRequests.tone(ofCheck: $0.status) == .failing }
        case .reviews: return detail.reviewDecision == "changes_requested"
        case .summary, .files: return false
        }
    }
    /// The jump chip's name for VoiceOver when the part holds something that failed.
    var flaggedTitle: String {
        switch self {
        case .checks: return String(localized: "Checks, a check failed", comment: "VoiceOver name of a pull request’s Checks chip when a check failed.")
        case .reviews: return String(localized: "Reviews, changes requested", comment: "VoiceOver name of a pull request’s Reviews chip when a reviewer asked for changes.")
        case .summary, .files: return title
        }
    }
}

/// Tracks which section sits under the jump chips without invalidating `PullRequestSheet` or `PullRequestBody` while scrolling.
@MainActor private final class PullRequestScrollBox: ObservableObject {
    @Published private(set) var part = PullRequestPart.summary
    private var tops: [PullRequestPart: CGFloat] = [:]
    private var jumping = false
    nonisolated init() {}

    func moved(_ which: PullRequestPart, top: CGFloat) {
        tops[which] = top
        guard !jumping else { return }
        var next = PullRequestPart.summary
        for candidate in PullRequestPart.allCases where (tops[candidate] ?? .infinity) <= 96 {
            next = candidate
        }
        if next != part { part = next }
    }

    func jump(to target: PullRequestPart, proxy: ScrollViewProxy, lift: CGFloat, reduceMotion: Bool) {
        part = target
        jumping = true
        // Folded, a part's heading would land level with the clock and its count run under it, so the jump lands it a
        // step lower: what stands beside the clock keeps clear of the strip (Zach's round 5 pick A, November 9, 2026).
        // scrollTo lines up the anchor's point on the target with the same point on the scroll view; the target is a
        // mark with no height at the part's top, so that top lands `lift` of the scroll view's height below its top.
        withAnimation(reduceMotion ? nil : .easeOut(duration: 0.3)) { proxy.scrollTo(target, anchor: UnitPoint(x: 0, y: lift)) }
        Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 450_000_000)
            self?.jumping = false
        }
    }
}

private struct PullRequestJumpBar: View {
    let detail: PullRequestDetail
    @ObservedObject var scrollBox: PullRequestScrollBox
    let duo: DuoLayout
    let isFolded: Bool
    let foldedLanding: CGFloat
    let viewport: CGFloat
    let reduceMotion: Bool
    let proxy: ScrollViewProxy
    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            HStack(spacing: Space.s2) {
                ForEach(PullRequestPart.allCases) { each in
                    let selected = scrollBox.part == each
                    Button {
                        let lift: CGFloat = isFolded && viewport > 0 ? foldedLanding / viewport : 0
                        scrollBox.jump(to: each, proxy: proxy, lift: lift, reduceMotion: reduceMotion)
                    } label: {
                        HStack(spacing: 6) {
                            Text(each.title)
                            // On the Duo the chips carry no dots: red ones read as unread badges and repeated the status
                            // lines just below. VoiceOver still names a part that failed (Zach's round 7 pick A, November
                            // 10, 2026).
                            if each.flagged(detail) && duo == .none { Circle().fill(Palette.danger).frame(width: 7, height: 7).accessibilityHidden(true) }
                        }
                    }
                    .buttonStyle(ChipStyle(selected: selected, tight: isFolded))
                    .accessibilityLabel(each.flagged(detail) ? each.flaggedTitle : each.title)
                    .accessibilityHint("Goes to this part of the pull request.")
                    .accessibilityAddTraits(selected ? .isSelected : [])
                    .accessibilityIdentifier("pull-request-jump-\(each.rawValue)")
                }
            }
            .padding(.horizontal, Space.gutter)
            .padding(.vertical, isFolded ? Space.s1 : Space.s2)
        }
        .overlay(alignment: .bottom) { Rectangle().fill(Palette.hairline).frame(height: 1) }
    }
}

// MARK: - The pull request

/// The pull request as one page: its header, where it stands, then each part. Pre-sorts checks, reviews and files
/// once per detail and conforms to `Equatable` so scroll-chip updates never re-evaluate the body.
private struct PullRequestBody: View, Equatable {
    @Environment(\.duoLayout) private var duo
    private var foldedStrip: CGFloat { if case .folded(let strip) = duo { return strip } else { return 0 } }
    @Environment(\.sottoTheme) private var theme
    static let space = "pull-request-sheet"
    let ref: ThreadRef
    let detail: PullRequestDetail
    let onPartMoved: (PullRequestPart, CGFloat) -> Void
    private let orderedChecks: [PullRequestDetail.Check]
    private let notPassedChecks: [PullRequestDetail.Check]
    private let reversedReviews: [PullRequestDetail.Review]
    private let orderedFiles: [PullRequestDetail.File]?
    private let computedFileAside: String?
    @State private var showPassed = false

    init(ref: ThreadRef, detail: PullRequestDetail, onPartMoved: @escaping (PullRequestPart, CGFloat) -> Void) {
        self.ref = ref
        self.detail = detail
        self.onPartMoved = onPartMoved
        let ordered = PullRequests.ordered(detail.checks)
        self.orderedChecks = ordered
        self.notPassedChecks = ordered.filter { PullRequests.tone(ofCheck: $0.status) != .passed }
        self.reversedReviews = Array(detail.reviews.reversed())
        if let files = detail.files {
            self.orderedFiles = PullRequests.ordered(files)
            if let count = PullRequests.fileCount(detail) {
                var added = 0, removed = 0
                for file in files { added += file.additions; removed += file.deletions }
                self.computedFileAside = "\(count), +\(added) −\(removed)"
            } else {
                self.computedFileAside = nil
            }
        } else {
            self.orderedFiles = nil
            self.computedFileAside = nil
        }
    }

    static func == (a: Self, b: Self) -> Bool { a.ref == b.ref && a.detail == b.detail }

    var body: some View {
        // On the Duo the top sits closer and each status is one line, so Summary starts where it can be read without
        // scrolling (Zach's pick C, November 9, 2026).
        VStack(alignment: .leading, spacing: duo == .none ? Space.s5 : Space.s3) {
            heading
            standing
            part(.summary, aside: nil) { summary }
            part(.checks, aside: PullRequests.rollup(detail.checks)) { checks }
            part(.reviews, aside: PullRequests.reviewLine(detail).title) { reviews }
            part(.files, aside: computedFileAside) { files }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    private var heading: some View {
        VStack(alignment: .leading, spacing: duo == .none ? Space.s2 : Space.s1 + 2) {
            // On the Duo the state and number stand in the sheet's top row instead.
            if duo == .none {
                HStack(spacing: Space.s2) {
                    StatePill(state: detail.shownState)
                    Text("#\(String(detail.number))").font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
                }
                .accessibilityElement(children: .combine)
            }
            Text(verbatim: detail.title)
                .font(.sotto(.title, .bold)).headingTracking(-0.4)
                .foregroundStyle(Palette.ink)
                .fixedSize(horizontal: false, vertical: true)
                // Folded, the title stands beside the clock, so it keeps clear of the strip; what follows runs wide.
                .padding(.trailing, foldedStrip)
                .accessibilityAddTraits(.isHeader)
                .accessibilityIdentifier("pull-request-title")
            if !detail.headBranch.isEmpty {
                HStack(spacing: 6) {
                    Image(systemName: "arrow.triangle.branch").iconFont(11, weight: .semibold).accessibilityHidden(true)
                    BranchName(name: detail.headBranch, wraps: duo != .none)
                    Text("into", comment: "Between two branch names, as in: feature-branch into main.")
                    BranchName(name: detail.baseBranch)
                }
                .font(.sotto(.caption))
                .foregroundStyle(Palette.muted)
                .accessibilityElement(children: .ignore)
                .accessibilityLabel("Branch \(Interface.isolated(detail.headBranch)) into \(Interface.isolated(detail.baseBranch))")
            }
        }
    }

    private var standing: some View {
        let lines = [PullRequests.checksLine(detail), PullRequests.reviewLine(detail), PullRequests.mergeLine(detail)]
        return VStack(spacing: 0) {
            ForEach(Array(lines.enumerated()), id: \.offset) { index, line in
                if index > 0 { Hairline() }
                HStack(alignment: .top, spacing: Space.s3) {
                    ToneMark(tone: line.tone, size: 18)
                    if duo == .none {
                        VStack(alignment: .leading, spacing: 2) {
                            Text(line.title).font(.sotto(.body, .semibold)).foregroundStyle(Palette.ink)
                            Text(line.detail).font(.sotto(.small)).foregroundStyle(Palette.muted)
                        }
                        .fixedSize(horizontal: false, vertical: true)
                    } else {
                        // One line while it fits; otherwise the detail drops whole to the next line rather than
                        // breaking mid-phrase (Zach's pick B, November 9, 2026).
                        ViewThatFits(in: .horizontal) {
                            (Text(line.title).font(.sotto(.body, .semibold)).foregroundStyle(theme.color(.ink))
                                + Text(verbatim: " · ").font(.sotto(.small)).foregroundStyle(theme.color(.muted))
                                + Text(line.detail).font(.sotto(.small)).foregroundStyle(theme.color(.muted)))
                                .lineLimit(1).fixedSize(horizontal: true, vertical: false)
                            VStack(alignment: .leading, spacing: 2) {
                                Text(line.title).font(.sotto(.body, .semibold)).foregroundStyle(Palette.ink)
                                Text(line.detail).font(.sotto(.small)).foregroundStyle(Palette.muted)
                            }
                            .fixedSize(horizontal: false, vertical: true)
                        }
                    }
                    Spacer(minLength: 0)
                }
                .padding(.horizontal, Space.s4).padding(.vertical, duo == .none ? Space.s3 : Space.s2)
                .accessibilityElement(children: .combine)
                .accessibilityIdentifier("pull-request-standing-\(index)")
            }
        }
        .sottoCard(.plain)
    }

    private func part<Content: View>(_ which: PullRequestPart, aside: String?, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 0) {
            // A jump lands on this mark at the part's top. It has no height, so the jump's anchor places the part's top
            // exactly, whatever the part's own height.
            Color.clear.frame(height: 0).accessibilityHidden(true).id(which)
            VStack(alignment: .leading, spacing: Space.s2) {
                // On the Duo, Summary drops its grey heading and starts at its own words, where the chip, the heading and
                // "What this does" stacked three headings over two lines of text. The other parts keep theirs (Zach's
                // round 7 pick A, November 10, 2026).
                if which != .summary || duo == .none {
                    HStack(alignment: .firstTextBaseline, spacing: Space.s2) {
                        Text(which.title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.muted)
                            .accessibilityAddTraits(.isHeader)
                        Spacer(minLength: Space.s2)
                        if let aside { Text(aside).font(.sotto(.caption)).foregroundStyle(Palette.muted).multilineTextAlignment(.trailing) }
                    }
                    .padding(.horizontal, Space.s1)
                }
                content()
            }
            // A jump to this part leaves its heading room under the chips' line, on the Duo.
            .padding(.top, duo == .none ? 0 : Space.s3)
        }
        .background(alignment: .top) {
            GeometryReader { proxy in
                let top = proxy.frame(in: .named(Self.space)).minY
                Color.clear
                    .onAppear { onPartMoved(which, top) }
                    .onChange(of: top) { _, value in onPartMoved(which, value) }
            }
        }
    }

    // MARK: Summary

    @ViewBuilder private var summary: some View {
        let description = detail.body.trimmingCharacters(in: .whitespacesAndNewlines)
        Group {
            if description.isEmpty {
                Text("It has no description.").font(.sotto(.body)).foregroundStyle(Palette.muted)
                    .paragraphDirection()
            } else {
                MarkdownText(text: description).equatable().foregroundStyle(Palette.ink)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .padding(Space.s4)
        .sottoCard(.plain)
    }

    // MARK: Checks

    @ViewBuilder private var checks: some View {
        let passed = orderedChecks.count - notPassedChecks.count
        // The passed checks fold away while any is not passed; with all passed, they are the list.
        let folds = !notPassedChecks.isEmpty && passed > 0
        let shown = folds && !showPassed ? notPassedChecks : orderedChecks
        if detail.checks.isEmpty {
            Note(words: PullRequests.checksLine(detail).detail)
        } else {
            let list = Group {
                ForEach(Array(shown.enumerated()), id: \.offset) { index, check in
                    if index > 0 { Hairline() }
                    CheckRow(check: check).equatable()
                }
                if folds {
                    Hairline()
                    Button {
                        showPassed.toggle()
                    } label: {
                        HStack(spacing: 6) {
                            Image(systemName: showPassed ? "chevron.up" : "chevron.down").iconFont(11, weight: .bold).accessibilityHidden(true)
                            (showPassed ? Text("Hide passed checks") : passed == 1 ? Text("Show 1 passed", comment: "Shows the one check that passed.") : Text("Show \(passed) passed", comment: "Shows the checks that passed; the number counts them."))
                        }
                        .font(.sotto(.small, .semibold))
                        .foregroundStyle(Palette.accentText)
                        .frame(maxWidth: .infinity, minHeight: 44, alignment: .leading)
                        .padding(.horizontal, Space.s4)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(PressStyle())
                    .accessibilityIdentifier("pull-request-passed-checks")
                }
                if detail.checksUnknown { Hairline(); Note(words: String(localized: "GitHub did not let Sotto read every check."), inCard: true) }
            }
            Group {
                if shown.count > 20 {
                    LazyVStack(spacing: 0) { list }
                } else {
                    VStack(spacing: 0) { list }
                }
            }
            .sottoCard(.plain)
        }
    }

    // MARK: Reviews

    @ViewBuilder private var reviews: some View {
        if reversedReviews.isEmpty {
            Note(words: detail.draft ? String(localized: "Nobody has reviewed it. Reviewers wait until it is ready.") : String(localized: "Nobody has reviewed it yet."))
        } else {
            VStack(spacing: 0) {
                // The newest review first.
                ForEach(Array(reversedReviews.enumerated()), id: \.offset) { index, review in
                    if index > 0 { Hairline() }
                    ReviewRow(review: review).equatable()
                }
            }
            .sottoCard(.plain)
        }
    }

    // MARK: Files

    @ViewBuilder private var files: some View {
        if let orderedFiles {
            if orderedFiles.isEmpty {
                Note(words: String(localized: "It changes no files."))
            } else {
                let list = Group {
                    ForEach(Array(orderedFiles.enumerated()), id: \.offset) { index, file in
                        if index > 0 { Hairline() }
                        FileRow(file: file).equatable()
                    }
                    if let total = detail.changedFiles, total > orderedFiles.count {
                        Hairline()
                        Note(words: String(localized: "GitHub listed \(orderedFiles.count) of its \(Self.fileWords(total)). Open it on GitHub for the rest.", comment: "%lld is how many files GitHub listed; %@ counts all the files, such as “40 files”."), inCard: true)
                    }
                }
                Group {
                    if orderedFiles.count > 20 {
                        LazyVStack(spacing: 0) { list }
                    } else {
                        VStack(spacing: 0) { list }
                    }
                }
                .sottoCard(.plain)
            }
        } else {
            Note(words: String(localized: "GitHub did not list the changed files. Open it on GitHub to see them."))
        }
    }

    /// All of a pull request's files, counted: "1 file", "40 files".
    private static func fileWords(_ total: Int) -> String {
        total == 1 ? String(localized: "1 file") : String(localized: "\(total) files")
    }
}

// MARK: - Rows and marks

private struct CheckRow: View, Equatable {
    @Environment(\.openURL) private var openURL
    let check: PullRequestDetail.Check
    static func == (a: Self, b: Self) -> Bool { a.check == b.check }
    var body: some View {
        let tone = PullRequests.tone(ofCheck: check.status)
        let link = PullRequests.openable(check.url)
        let row = HStack(spacing: Space.s3) {
            ToneMark(tone: tone, size: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: check.name).font(.sotto(.body)).foregroundStyle(Palette.ink).lineLimit(2)
                if let description = check.description, !description.isEmpty {
                    Text(description).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(2)
                }
            }
            Spacer(minLength: Space.s2)
            if let duration = PullRequests.duration(check) {
                Text(duration).font(.sotto(.caption)).monospacedDigit().foregroundStyle(Palette.muted)
            }
            if link != nil {
                Image(systemName: "chevron.right").iconFont(11, weight: .bold).foregroundStyle(Palette.muted).accessibilityHidden(true)
            }
        }
        .padding(.horizontal, Space.s4).padding(.vertical, Space.s2)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        let words = [check.name, PullRequests.checkWord(check.status), PullRequests.spokenDuration(check)].compactMap { $0 }.joined(separator: ", ")
        if let link {
            Button { openURL(link) } label: { row }
                .buttonStyle(PressStyle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(words)
                .accessibilityHint("Opens the check on GitHub.")
                .accessibilityIdentifier("pull-request-check")
                .accessibilityAddTraits(.isLink)
        } else {
            row.accessibilityElement(children: .ignore).accessibilityLabel(words).accessibilityIdentifier("pull-request-check")
        }
    }
}

private struct ReviewRow: View, Equatable {
    @Environment(\.openURL) private var openURL
    let review: PullRequestDetail.Review
    static func == (a: Self, b: Self) -> Bool { a.review == b.review }
    var body: some View {
        let approved = review.state == "approved"
        let link = PullRequests.openable(review.url)
        let words = approved ? String(localized: "Approved", comment: "A pull request review that approved it.") : String(localized: "Asked for changes", comment: "A pull request review that asked for changes.")
        let spoken = approved ? String(localized: "\(review.author), approved", comment: "VoiceOver name of a review; %@ is the reviewer’s GitHub name.")
            : String(localized: "\(review.author), asked for changes", comment: "VoiceOver name of a review; %@ is the reviewer’s GitHub name.")
        let row = HStack(spacing: Space.s3) {
            ToneMark(tone: approved ? .passed : .failing, size: 18)
            VStack(alignment: .leading, spacing: 2) {
                Text(verbatim: review.author).font(.sotto(.body)).foregroundStyle(Palette.ink).lineLimit(1)
                Text(words).font(.sotto(.caption)).foregroundStyle(Palette.muted)
            }
            Spacer(minLength: Space.s2)
            if link != nil {
                Image(systemName: "chevron.right").iconFont(11, weight: .bold).foregroundStyle(Palette.muted).accessibilityHidden(true)
            }
        }
        .padding(.horizontal, Space.s4).padding(.vertical, Space.s2)
        .frame(minHeight: 52)
        .contentShape(Rectangle())
        if let link {
            Button { openURL(link) } label: { row }
                .buttonStyle(PressStyle())
                .accessibilityElement(children: .ignore)
                .accessibilityLabel(spoken)
                .accessibilityHint("Opens the review on GitHub.")
                .accessibilityAddTraits(.isLink)
        } else {
            row.accessibilityElement(children: .ignore).accessibilityLabel(spoken)
        }
    }
}

private struct FileRow: View, Equatable {
    let file: PullRequestDetail.File
    var body: some View {
        HStack(spacing: Space.s3) {
            Image(systemName: "doc").iconFont(14, weight: .semibold).foregroundStyle(Palette.muted).frame(minWidth: 18).accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                Text(file.name).font(.system(.subheadline, design: .monospaced)).foregroundStyle(Palette.ink).lineLimit(1).truncationMode(.middle)
                Text(file.folder ?? String(localized: "The top folder")).font(.sotto(.caption)).foregroundStyle(Palette.muted).lineLimit(1).truncationMode(.head)
            }
            Spacer(minLength: Space.s2)
            HStack(spacing: 6) {
                Text("+\(file.additions)").foregroundStyle(Palette.accentText)
                Text("−\(file.deletions)").foregroundStyle(Palette.dangerText)
            }
            .font(.sotto(.caption, .semibold)).monospacedDigit()
            .fixedSize()
        }
        .padding(.horizontal, Space.s4).padding(.vertical, Space.s2)
        .frame(minHeight: 52)
        .accessibilityElement(children: .ignore)
        .accessibilityLabel("\(Interface.isolated(file.path)), \(file.additions) added, \(file.deletions) removed")
    }
}

/// A line's mark, in the colour of how it stands.
struct ToneMark: View {
    let tone: PullRequests.Tone
    var size: CGFloat = 18
    var body: some View {
        Image(systemName: symbol)
            .font(.system(size: size, weight: .semibold))
            .foregroundStyle(color)
            .frame(width: size + 2)
            .accessibilityHidden(true)
    }
    private var symbol: String {
        switch tone {
        case .failing: return "xmark.circle"
        case .running: return "clock"
        case .passed: return "checkmark.circle"
        case .quiet: return "minus.circle"
        }
    }
    private var color: ThemeRole {
        switch tone {
        case .failing: return Palette.dangerText
        case .running: return Palette.warningText
        case .passed: return Palette.accentText
        case .quiet: return Palette.muted
        }
    }
}

/// The chip's dot for the checks: failing, running or passed.
struct ChecksDot: View {
    let tone: PullRequests.Tone
    var body: some View {
        Circle().fill(color).frame(width: 7, height: 7).accessibilityHidden(true)
    }
    private var color: ThemeRole {
        switch tone {
        case .failing: return Palette.danger
        case .running: return Palette.warning
        case .passed: return Palette.accent
        case .quiet: return Palette.muted
        }
    }
}

/// Open, Draft, Merged or Closed, in the pill the prototype draws.
private struct StatePill: View {
    let state: String
    @Environment(\.sottoTheme) private var theme
    var body: some View {
        HStack(spacing: 5) {
            Image(systemName: state == "merged" ? "arrow.triangle.merge" : "arrow.triangle.pull").iconFont(11, weight: .bold).accessibilityHidden(true)
            Text(word)
        }
        .font(.sotto(.caption, .bold))
        .foregroundStyle(foreground)
        .padding(.horizontal, 9)
        .frame(minHeight: 24)
        .background(Capsule().fill(fill))
        .accessibilityLabel(word)
    }
    private var word: String {
        switch state {
        case "draft": return String(localized: "Draft", comment: "A pull request’s state: a draft.")
        case "merged": return String(localized: "Merged", comment: "A pull request’s state: merged.")
        case "closed": return String(localized: "Closed", comment: "A pull request’s state: closed without merging.")
        default: return String(localized: "Open", comment: "A pull request’s state: open.")
        }
    }
    private var foreground: Color {
        switch state {
        case "merged": return theme.color(.onAccent)
        case "closed": return theme.color(.dangerText)
        case "draft": return theme.color(.muted)
        default: return theme.color(.accentText)
        }
    }
    private var fill: Color {
        switch state {
        case "merged": return theme.color(.accent)
        case "closed": return theme.color(.danger).opacity(0.14)
        case "draft": return theme.color(.fillSoft)
        default: return theme.color(.accent).opacity(0.16)
        }
    }
}

private struct BranchName: View {
    let name: String
    /// On the Duo the head branch wraps after a slash, never at a hyphen, as the ••• card writes it, rather than being
    /// cut in the middle of a word (round 5).
    var wraps = false
    var body: some View {
        Text(verbatim: wraps ? ThreadMenu.breaksAtSlashes(name) : name)
            .font(.system(.caption, design: .monospaced))
            .foregroundStyle(Palette.ink)
            .lineLimit(wraps ? 2 : 1).truncationMode(.middle)
            .fixedSize(horizontal: false, vertical: wraps)
            .padding(.horizontal, 6).padding(.vertical, 2)
            .background(Palette.fillSoft, in: RoundedRectangle(cornerRadius: 6, style: .continuous))
    }
}

private struct Hairline: View {
    var body: some View { Rectangle().fill(Palette.hairline).frame(height: 1).padding(.leading, 48).accessibilityHidden(true) }
}

/// A quiet sentence where a part has nothing to list, on its own card or inside one.
private struct Note: View {
    let words: String
    var inCard = false
    var body: some View {
        let text = Text(words).font(.sotto(.small)).foregroundStyle(Palette.muted)
            .fixedSize(horizontal: false, vertical: true)
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, Space.s4).padding(.vertical, Space.s3)
            .paragraphDirection()
        if inCard { text } else { text.sottoCard(.plain) }
    }
}

// MARK: - Babysitting

/// Babysitting docked at the bottom of the sheet (ADR-0061): Babysit pull request, or the line with Stop babysitting,
/// on a computer that offers it; nothing to babysit once it merged or closed.
private struct BabysitDock: View {
    @EnvironmentObject var model: AppModel
    let ref: ThreadRef
    let detail: PullRequestDetail
    @Binding var toast: String?
    @Environment(\.duoLayout) private var duo
    @State private var pressing = false
    @State private var presses = 0
    /// On the Duo, whether the one row shows what babysitting does.
    @State private var explaining = false

    var body: some View {
        if model.offersBabysitting(ref.hostID) {
            let marks = model.babysitting(ref)
            let state = PullRequests.babysitState(babysitting: marks.current, ended: marks.ended, detail: detail,
                                                  agent: Words.provider(model.thread(ref)?.providerId))
            if duo == .none { card(state) } else { oneRow(state) }
        }
    }

    /// On the Duo the dock is one row, with its explanation behind ⓘ: as a card it covered the sheet's reading area on the
    /// cover screen (Zach's pick A, November 8, 2026).
    @ViewBuilder private func oneRow(_ state: PullRequests.BabysitState) -> some View {
        let waiting = pressing || model.babysitPress(ref) != nil
        VStack(alignment: .leading, spacing: Space.s2) {
            if explaining {
                Text(explanation(state)).font(.sotto(.small)).foregroundStyle(Palette.muted)
                    .fixedSize(horizontal: false, vertical: true)
                    .paragraphDirection()
                    .accessibilityIdentifier("pull-request-babysit-words")
            }
            HStack(spacing: Space.s2) {
                switch state {
                case .babysitting(let title, _):
                    Image(systemName: "alarm").iconFont(17, weight: .semibold).foregroundStyle(Palette.accentText).accessibilityHidden(true)
                    Text(title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink).lineLimit(2)
                    Spacer(minLength: Space.s1)
                    Button { press(false) } label: { waiting ? Text("Stopping…") : Text("Stop babysitting") }
                        .buttonStyle(PillButtonStyle(kind: .soft, compact: true))
                        .disabled(waiting || !model.canChangeBabysitting(ref))
                        .accessibilityLabel("Stop babysitting #\(String(detail.number))")
                        .accessibilityIdentifier("stop-babysitting")
                case .offered:
                    Button { press(true) } label: {
                        HStack(spacing: 6) {
                            Image(systemName: "alarm").accessibilityHidden(true)
                            (waiting ? Text("Starting…", comment: "Babysitting a pull request is starting.") : Text("Babysit pull request"))
                        }
                        .frame(maxWidth: .infinity)
                    }
                    .buttonStyle(PillButtonStyle(kind: .primary, wide: true))
                    .disabled(waiting || !model.canChangeBabysitting(ref))
                    .accessibilityLabel("Babysit pull request #\(String(detail.number))")
                    .accessibilityIdentifier("babysit-pull-request")
                case .finished(let title, _):
                    Image(systemName: "alarm").iconFont(17, weight: .semibold).foregroundStyle(Palette.muted).accessibilityHidden(true)
                    Text(title).font(.sotto(.small, .semibold)).foregroundStyle(Palette.ink).lineLimit(2)
                    Spacer(minLength: Space.s1)
                }
                Button { explaining.toggle() } label: {
                    Image(systemName: "info.circle").iconFont(17, weight: .medium).foregroundStyle(Palette.muted)
                        .frame(width: 44, height: 44)
                        .background(Palette.fillSoft, in: Circle())
                        .contentShape(Circle())
                }
                .buttonStyle(PressStyle())
                .accessibilityLabel("What babysitting does")
                .accessibilityAddTraits(explaining ? .isSelected : [])
                .accessibilityIdentifier("pull-request-babysit-info")
            }
        }
        // With the dock's own margin, this lines up with the sheet's words.
        .padding(.horizontal, Space.s2)
        .sensoryFeedback(.impact(weight: .medium), trigger: presses)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pull-request-babysit")
    }

    private func explanation(_ state: PullRequests.BabysitState) -> String {
        switch state {
        case .babysitting(_, let words): return words
        case .offered(let words): return words
        case .finished(_, let words): return words
        }
    }

    @ViewBuilder private func card(_ state: PullRequests.BabysitState) -> some View {
        let waiting = pressing || model.babysitPress(ref) != nil
        let shape = RoundedRectangle(cornerRadius: Radius.lg, style: .continuous)
        VStack(alignment: .leading, spacing: Space.s3) {
            switch state {
            case .babysitting(let title, let words):
                line(icon: "alarm", tone: .passed, title: title, words: words)
                Button { press(false) } label: { (waiting ? Text("Stopping…") : Text("Stop babysitting")).frame(maxWidth: .infinity) }
                    .buttonStyle(PillButtonStyle(kind: .soft, wide: true))
                    .disabled(waiting || !model.canChangeBabysitting(ref))
                    .accessibilityLabel("Stop babysitting #\(String(detail.number))")
                    .accessibilityIdentifier("stop-babysitting")
            case .offered(let words):
                line(icon: "alarm", tone: .quiet, title: nil, words: words)
                Button { press(true) } label: {
                    HStack(spacing: 6) {
                        Image(systemName: "alarm").accessibilityHidden(true)
                        (waiting ? Text("Starting…", comment: "Babysitting a pull request is starting.") : Text("Babysit pull request"))
                    }
                    .frame(maxWidth: .infinity)
                }
                .buttonStyle(PillButtonStyle(kind: .primary, wide: true))
                .disabled(waiting || !model.canChangeBabysitting(ref))
                .accessibilityLabel("Babysit pull request #\(String(detail.number))")
                .accessibilityIdentifier("babysit-pull-request")
            case .finished(let title, let words):
                line(icon: "alarm", tone: .quiet, title: title, words: words)
            }
        }
        .padding(.horizontal, Space.s4).padding(.vertical, Space.s3)
        .glass(in: shape, strong: true)
        .sensoryFeedback(.impact(weight: .medium), trigger: presses)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("pull-request-babysit")
    }

    private func line(icon: String, tone: PullRequests.Tone, title: String?, words: String) -> some View {
        HStack(alignment: .top, spacing: Space.s3) {
            Image(systemName: icon).iconFont(17, weight: .semibold)
                .foregroundStyle(tone == .passed ? Palette.accentText : Palette.muted)
                .accessibilityHidden(true)
            VStack(alignment: .leading, spacing: 2) {
                if let title { Text(title).font(.sotto(.body, .semibold)).foregroundStyle(Palette.ink) }
                Text(words).font(.sotto(.small)).foregroundStyle(Palette.muted)
                    .paragraphDirection()
            }
            .fixedSize(horizontal: false, vertical: true)
            Spacer(minLength: 0)
        }
        .accessibilityElement(children: .combine)
    }

    private func press(_ on: Bool) {
        guard !pressing else { return }
        presses += 1
        pressing = true
        Task {
            await model.setBabysitting(on, url: detail.url, in: ref)
            pressing = false
            let key = PullRequests.key(detail.url)
            let now = model.babysitting(ref).current.contains { PullRequests.key($0.url) == key }
            // Said only once the computer's thread agrees; a refusal shows above as feedback instead.
            if now == on { toast = on ? String(localized: "Babysitting #\(String(detail.number))", comment: "%@ is the pull request’s number.") : String(localized: "Stopped babysitting #\(String(detail.number))", comment: "%@ is the pull request’s number.") }
        }
    }
}
