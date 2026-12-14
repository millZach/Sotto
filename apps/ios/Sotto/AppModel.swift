import Combine
import Foundation
import CoreGraphics
import SwiftUI
import UniformTypeIdentifiers
import SottoCore

// Watcher on this iPhone (ADR-0073, amended October 11, 2026): the Watcher tab reads the page of the computer that runs
// Watcher, which comes with each of its shells, and sends the user's own words, answers and Stop all to it. Watcher
// answers nothing, and nothing here is sent again on its own.
extension AppModel {
    static let watcherFeature = WatcherWire.feature
    static let watcherStopFeature = WatcherWire.stopFeature
    static let watcherSteerFeature = WatcherWire.steerFeature

    /// Whether this computer runs Watcher and shows it to this iPhone: an Owl desktop, after this iPhone opted in.
    func offersWatcher(_ hostID: String) -> Bool { live[hostID]?.features.contains(Self.watcherFeature) == true }
    func offersWatcherStop(_ hostID: String) -> Bool { offersWatcher(hostID) && live[hostID]?.features.contains(Self.watcherStopFeature) == true }
    /// Whether this computer takes a message while Watcher works (#1229): Send steers into Watcher's turn, or the words go
    /// next as their own turn, and a follow-up waiting for Watcher can be removed. An older one refuses it while Watcher works.
    func offersWatcherSteer(_ hostID: String) -> Bool { offersWatcher(hostID) && live[hostID]?.features.contains(Self.watcherSteerFeature) == true }
    /// Whether this computer's Watcher page names its machines (#1032): the line under Watcher's name and each machine's
    /// panel. Only a computer with Work across machines on offers it.
    func offersWatcherMachines(_ hostID: String) -> Bool { offersWatcher(hostID) && live[hostID]?.features.contains(WatcherWire.machinesFeature) == true }
    /// Whether this computer answers `watcher-phone-read` (`machines: true`) with compact `{ status: 'ok', machines }`.
    func offersWatcherMachinesRead(_ hostID: String) -> Bool { offersWatcherMachines(hostID) && live[hostID]?.features.contains(WatcherWire.machinesReadFeature) == true }
    /// The computer whose Watcher the Watcher tab shows: the one last chosen, by a Watcher alert or the menu in the tab's
    /// header, while it still runs Watcher, and otherwise the first paired computer that runs one. With none, there is no
    /// tab, and nothing else in the app changes.
    var watcherHostID: String? {
        if let chosen = chosenWatcherHost, offersWatcher(chosen) { return chosen }
        return computers.first { offersWatcher($0.hostID) }?.hostID
    }
    /// Every paired computer whose Watcher this iPhone can show, in the order they were added.
    var watcherHostIDs: [String] { computers.filter { offersWatcher($0.hostID) }.map(\.hostID) }
    /// Shows this computer's Watcher on the Watcher tab.
    func chooseWatcher(_ hostID: String) {
        guard offersWatcher(hostID), chosenWatcherHost != hostID else { return }
        chosenWatcherHost = hostID
    }
    /// Watcher's page, from `watcherStore`. A view that reads it watches that store, which publishes on its own: the
    /// page's conversation grows with every shell while Watcher answers, and only the Watcher tab reads it.
    func watcherPage(_ hostID: String) -> WatcherPage? { offersWatcher(hostID) ? watcherStore.pages[hostID] : nil }
    /// What the rest of the app reads of Watcher's page, published on the model only when it changes.
    private func watcherSummary(_ hostID: String) -> WatcherSummary? { offersWatcher(hostID) ? live[hostID]?.watcherSummary : nil }
    /// The tab's dot and badge. A computer that can't be reached claims neither.
    var watcherTab: WatcherTabState {
        guard let hostID = watcherHostID, online(hostID) else { return WatcherTabState(working: false, needs: 0) }
        let refs = listed.refs ?? Set(lists.flatMap { list in list.threads.map { ThreadRef(hostID: list.hostID, threadID: $0.id).id } })
        listed.refs = refs
        return WatcherTabState(summary: watcherSummary(hostID), listed: { refs.contains($0.id) })
    }
    /// The thread lists grouped as Threads shows them, worked out once until a computer's list changes.
    func focusThreads(show: ComputerFilter = .all, query: String = "", opened: ThreadRef? = nil) -> FocusThreads {
        if let wake = snoozeWakeAt, wake <= Date() {
            snoozeWakeTask?.cancel()
            snoozeWakeAt = nil
            listed = Listed()
        }
        let holding = holdingThreads
        let key = Listed.GroupKey(show: show, query: query, opened: opened, holding: holding)
        if let kept = listed.groups[key] { return kept }
        // Each search typed is its own key; a list that stays the same while the user types keeps only the latest few.
        if listed.groups.count >= 8 { listed.groups = [:] }
        // While Threads is searched, the threads the computers found by what was said in them are found too.
        let words = query.isEmpty ? [:] : threadWords.matches(for: query)
        let groups = BenchProbe.time("list.focusThreads") { FocusThreads(lists, show: show, query: query, opened: opened, holding: holding, words: words) }
        listed.groups[key] = groups
        if let wake = groups.nextSnoozeWake, snoozeWakeAt == nil || wake < snoozeWakeAt! {
            snoozeWakeAt = wake
            snoozeWakeTask?.cancel()
            snoozeWakeTask = Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(max(0, wake.timeIntervalSinceNow) * 1_000_000_000))
                guard !Task.isCancelled, let self else { return }
                self.snoozeWakeAt = nil
                self.listed = Listed()
                self.objectWillChange.send()
            }
        }
        return groups
    }
    /// The threads this iPhone holds something for, by `ThreadRef.id`: words, photos or files in the reply box, a refused
    /// reply, or anything sent and not yet confirmed. An unsent thread is listed only while it is one of these.
    private var holdingThreads: Set<String> {
        if listed.holdingVersion == holdingVersion { return listed.holdingCache }
        var refs: Set<String> = []
        for (key, state) in draftPresenceStore.states where state.hasText { refs.insert(key) }
        for (key, photos) in draftPhotos where !photos.isEmpty { refs.insert(key) }
        for (key, files) in draftFiles where !files.isEmpty { refs.insert(key) }
        refs.formUnion(failedReplies.keys)
        for item in pending { refs.insert(ThreadRef(hostID: item.hostID, threadID: item.threadID).id) }
        listed.holdingVersion = holdingVersion
        listed.holdingCache = refs
        return refs
    }
    /// The Threads tab's badge: the threads this page's Needs you lists, so it agrees with that heading and a thread with
    /// two requests counts once (ADR-0046, amended). A Recent thread that finished unseen keeps its dot and bold title
    /// without adding to it. A delegated thread counts only through the row that stands for it (ADR-0081).
    var threadsBadge: Int {
        if let kept = listed.badge, kept.opened == selected, kept.holdingVersion == holdingVersion { return kept.count }
        let groups = focusThreads(opened: selected)
        let count = groups.questions.count
        listed.badge = (opened: selected, holdingVersion: holdingVersion, count: count)
        return count
    }
    /// Whether Watcher works with this thread now: the owl after its provider's logo, and the line in its reply box.
    func watchedByWatcher(_ ref: ThreadRef) -> Bool {
        watchedThreadIDs.contains(ref.id)
    }
    /// Every thread Watcher works with now, by `ThreadRef.id`, cached until `computers` or `live` changes.
    var watchedThreadIDs: Set<String> {
        if let kept = listed.watched { return kept }
        var ids: Set<String> = []
        for computer in computers {
            if let watched = watcherSummary(computer.hostID)?.watched { ids.formUnion(watched) }
        }
        listed.watched = ids
        return ids
    }
    /// The name a thread's computer goes by here, or nil for a computer this iPhone isn't paired with.
    func computerName(_ hostID: String) -> String? { computer(hostID)?.name }
    /// O(1) model lookup in a computer's catalog, scoped to the applied shell's catalog version and revision.
    private func catalogModel(_ modelID: String, on hostID: String) -> ThreadModel? {
        guard let host = live[hostID]?.shell?.host, let models = host.models else { return nil }
        if let revision = host.modelsRevision, let version = shellCatalogVersion[hostID] {
            if let kept = modelsByHost[hostID], kept.version == version, kept.revision == revision, kept.count == models.count {
                return kept.map[modelID]
            }
            var map: [String: ThreadModel] = [:]
            map.reserveCapacity(models.count)
            for model in models where map[model.id] == nil { map[model.id] = model }
            modelsByHost[hostID] = (version: version, revision: revision, count: models.count, map: map)
            return map[modelID]
        }
        if let map = listed.modelsByHost[hostID] { return map[modelID] }
        var map: [String: ThreadModel] = [:]
        map.reserveCapacity(models.count)
        for model in models where map[model.id] == nil { map[model.id] = model }
        listed.modelsByHost[hostID] = map
        return map[modelID]
    }
    /// Watcher's model, as its computer names it: "Codex · GPT-6.1 Sol", with OpenCode's model source or Cursor's model maker
    /// when it has one.
    func watcherModel(_ hostID: String) -> String? {
        guard let current = watcherPage(hostID)?.current else { return nil }
        let model = catalogModel(current.modelId, on: hostID)
        return ThreadModel.label(providerID: current.provider, source: model?.source, name: model?.name ?? current.modelId)
    }

    // MARK: Watcher's page

    /// Reads Watcher's page again, when the user pulls to refresh, after an unconfirmed action, or when a hello came
    /// without it. Every shell from the computer carries it otherwise. One read at a time on each computer; a request
    /// during a read asks for one more after it, which runs even when this one fails or its connection changes. A read that
    /// fails says so, on the page and in the box, until one works.
    func readWatcher(_ hostID: String) async {
        #if DEBUG && os(iOS)
        if isUIFixture { refreshFixtureWatcher(on: hostID); return }
        #endif
        guard offersWatcher(hostID), online(hostID) else { return }
        guard watcherReads.insert(hostID).inserted else { watcherRereads.insert(hostID); return }
        defer { watcherReads.remove(hostID) }
        repeat {
            watcherRereads.remove(hostID)
            guard online(hostID), let connection = connections[hostID], let epoch = generations[hostID] else { return }
            // Drafts whose send has ended before this read is asked for: its page says where they stand.
            let proof = watcherDrafts[hostID]?.endedSends ?? [:]
            do {
                let reply = try await connection.call(WatcherWire.read, as: WatcherPhoneResult.self)
                // Over a connection that has since changed: its page is left, and a read asked for meanwhile still runs.
                guard generations[hostID] == epoch else { continue }
                switch reply {
                case .ok(let page):
                    if !applyWatcher(page, from: hostID, proof: proof) { setWatcherReadProblem(Self.watcherUnreadable(name(hostID)), on: hostID) }
                case .refused(let refusal):
                    setWatcherReadProblem(refusal.message, on: hostID)
                }
            } catch let refusal as HostRefusal {
                if generations[hostID] == epoch { setWatcherReadProblem(refusal.localizedDescription, on: hostID) }
                continue
            } catch {
                if generations[hostID] == epoch { setWatcherReadProblem(Self.watcherUnreadable(name(hostID)), on: hostID) }
                continue
            }
        } while watcherRereads.contains(hostID)
    }
    /// Reads Watcher's page with each machine's facts read afresh (#1032): when the user opens a machine's numbers, or
    /// Watcher has placed work the line has not been read for. Never on a timer. One at a time on each computer; a request
    /// during one asks for one more after it, so a placement made meanwhile is still read for. A read that fails leaves the
    /// last page, whose machines say when they were read.
    func readWatcherMachines(_ hostID: String) async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard offersWatcherMachines(hostID), online(hostID) else { return }
        guard watcherMachineReads.insert(hostID).inserted else { watcherMachineRereads.insert(hostID); return }
        defer { watcherMachineReads.remove(hostID) }
        repeat {
            watcherMachineRereads.remove(hostID)
            guard online(hostID), let connection = connections[hostID], let epoch = generations[hostID] else { return }
            if offersWatcherMachinesRead(hostID) {
                guard case .ok(let machines)? = try? await connection.call(WatcherWire.readMachines, as: WatcherPhoneMachinesResult.self),
                      generations[hostID] == epoch else { continue }
                if let shown = watcherStore.pages[hostID] {
                    if shown.machines != machines {
                        watcherStore.setPage(shown.replacingMachines(machines), for: hostID)
                        syncWatcherMeta(for: hostID)
                    }
                } else {
                    await readWatcher(hostID)
                }
            } else {
                guard case .ok(let page)? = try? await connection.call(WatcherWire.readMachines, as: WatcherPhoneResult.self),
                      generations[hostID] == epoch else { continue }
                applyWatcher(page, from: hostID)
            }
        } while watcherMachineRereads.contains(hostID)
    }
    /// Reads the machines once for each set of Watcher's starts the line has not been read for (#1032), so the line's words
    /// follow a start. Starts are the page's start receipts; the same set is not read for twice while the app runs.
    func readWatcherMachinesAfterStarts(_ hostID: String) {
        guard offersWatcherMachines(hostID), let starts = watcherStore.startReceiptsKey[hostID],
              !starts.isEmpty, watcherStore.machinesReadFor[hostID] != starts else { return }
        watcherStore.machinesReadFor[hostID] = starts
        Task { await readWatcherMachines(hostID) }
    }
    static func watcherUnreadable(_ computer: String) -> String {
        String(localized: "Watcher on \(computer) couldn’t be read. Nothing was lost. Pull down to read it again.", comment: "%@ is the computer's name")
    }
    /// Why Watcher's page couldn't be read, or nil once it is. Set only when it changes, so nothing redraws for nothing.
    private func setWatcherReadProblem(_ problem: String?, on hostID: String) {
        if watcherReadProblems[hostID] != problem { watcherReadProblems[hostID] = problem }
    }
    /// Takes a page from its computer, unless it names another computer or is older than the one shown. False when the
    /// page doesn't belong to the computer that sent it.
    /// `proof` holds the draft IDs whose send had ended when this page was asked for (see `WatcherDrafts.retire`).
    @discardableResult private func applyWatcher(_ page: WatcherPage, from hostID: String, proof: [String: Int] = [:]) -> Bool {
        guard offersWatcher(hostID), (try? page.validate(hostID: hostID)) != nil else { return false }
        setWatcherReadProblem(nil, on: hostID)
        if let shown = watcherStore.pages[hostID], page.isOlder(than: shown, otherDate: watcherStore.observedDate(for: hostID)) { return true }
        let contentChanged = showWatcher(page, on: hostID)
        if contentChanged || watcherWatches[hostID] == nil {
            noticeWatcher(page, from: hostID)
        }
        if watcherDrafts[hostID] != nil {
            settleWatcherDraft(page, on: hostID, proof: proof)
        }
        // A card that left the page settles the answer this iPhone sent it, unless that answer is still being checked.
        if !pending.isEmpty {
            for item in scoped(hostID) where item.kind == "watcher-answer" {
                if connecting.contains(hostID) || dispatchingOperations.keys.contains(item.id) || (deliveryChecks[hostID] ?? 0) > 0 { continue }
                do { try settle(item, shell: live[hostID]?.shell) } catch { feedback = error.localizedDescription }
            }
        }
        return true
    }
    /// Shows a page: the whole page on its own store (publishing only when display content changes, ignoring `observedAt`),
    /// its bar/hero/dock metadata on `watcherMetaStore`, and only what the rest of the app reads on the model.
    @discardableResult private func showWatcher(_ page: WatcherPage, on hostID: String) -> Bool {
        let changed = watcherStore.setPage(page, for: hostID, forcePublish: Self.publishesEverything)
        if changed { publishOnModelIfComparing() }
        if changed || live[hostID]?.watcherSummary == nil || watcherMetaStore.meta(for: hostID) == nil {
            let summary = WatcherSummary(page)
            if live[hostID]?.watcherSummary != summary || Self.publishesEverything {
                update(hostID, sameCatalog: true) { $0.watcherSummary = summary }
            }
            syncWatcherMeta(for: hostID)
        }
        return changed
    }
    private func syncWatcherMeta(for hostID: String) {
        guard let page = watcherStore.pages[hostID] else {
            watcherMetaStore.set(nil, for: hostID)
            return
        }
        var watchedCount = 0
        for row in page.watchedThreads where row.watched { watchedCount += 1 }
        let hasOwnRequest = page.needsYou.contains { page.isOwn($0) }
        let hasPendingDelivery = page.draftDeliveries?.contains(where: { ["queued", "submitting", "uncertain"].contains($0.status) }) == true
            || page.followups?.contains(where: { $0.status == "dispatching" || $0.status == "uncertain" }) == true
        let next = WatcherMetaStore.Meta(
            current: page.current,
            working: page.working,
            hasMessages: !page.conversation.messages.isEmpty,
            watchedCount: watchedCount,
            inFlight: page.inFlight,
            inFlightLimit: page.inFlightLimit,
            needsYouCount: page.needsYou.count,
            hasOwnRequest: hasOwnRequest,
            permission: page.permission,
            runtimeMode: page.runtimeMode,
            machines: page.machines,
            recoveryNotice: page.recoveryNotice,
            nextTurnOptions: page.nextTurnOptions,
            newWatcher: page.newWatcher,
            handoverOffered: page.handoverOffered == true,
            hasPendingDelivery: hasPendingDelivery,
            readProblem: watcherReadProblems[hostID],
            sending: watcherSending[hostID] != nil,
            managingPermission: watcherManaging.contains(Self.permissionKey(hostID)),
            managingComposer: watcherManaging.contains(Self.composerKey(hostID)),
            permissionPick: watcherPermissionPicks[hostID],
            settingPick: watcherSettingPicks[hostID],
            stopping: watcherStopping.contains(hostID)
        )
        watcherMetaStore.set(next, for: hostID)
    }
    /// Watcher's own requests and errors alert under the switches every thread uses; its finished turns never do.
    private func noticeWatcher(_ page: WatcherPage, from hostID: String) {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        var watch = watcherWatches[hostID] ?? WatcherWatch()
        let switches = AlertSwitches(needsYou: preferences.notifyNeedsYou, finished: preferences.notifyFinished, failed: preferences.notifyFailed)
        // Quiet only for the Watcher on screen; another computer's Watcher still alerts while the tab is open.
        let onScreen = foreground && watcherOnScreen && watcherHostID == hostID
        let news = watch.observe(page, hostID: hostID, computer: name(hostID), onScreen: onScreen, switches: switches)
        watcherWatches[hostID] = watch
        guard let alerts, !news.isEmpty else { return }
        for alert in news { alerts.post(alert, sound: preferences.notifySound) }
    }

    // MARK: Asking Watcher

    /// The Watcher box's words live with the other reply boxes, under this key.
    func watcherDraftKey(_ hostID: String) -> String { PhotoBox.watcher(hostID: hostID).id }
    /// Why the Watcher box can't send now, in a sentence, or nil when it can. A computer that can't be reached says so in
    /// its own banner.
    func watcherSendHeld(_ hostID: String) -> String? {
        guard online(hostID) else { return nil }
        guard let page = watcherPage(hostID) else {
            return watcherReadProblems[hostID] ?? String(localized: "Reading Watcher on \(name(hostID))…", comment: "%@ is the computer's name")
        }
        guard let current = page.current else {
            return String(localized: "Watcher isn’t running on \(name(hostID)). Start it in Sotto on \(name(hostID)), then ask it here.", comment: "Both placeholders are the computer's name")
        }
        if !current.connected {
            return String(localized: "\(AgentNames.name(current.provider)) isn’t connected on \(name(hostID)), so Watcher can’t take messages. Nothing was sent.", comment: "The first placeholder is the provider's name, such as Codex; the second is the computer's name")
        }
        return nil
    }
    /// Whether the Watcher box holds something it can send now: words, photos, files or any of them, every photo prepared and
    /// file read, photos only to a Watcher whose model takes them, and files only to a computer that takes them for Watcher.
    func canSendToWatcher(_ hostID: String) -> Bool {
        let box = PhotoBox.watcher(hostID: hostID), photos = self.photos(box), files = self.files(box)
        let written = draftPresenceStore.hasText(forKey: box.id)
        return online(hostID) && watcherSendHeld(hostID) == nil && watcherSending[hostID] == nil && !preparingSends.contains(box.id)
            && (written || !photos.isEmpty || !files.isEmpty) && draftPresenceStore.withinWatcherLimit(forKey: box.id)
            && !photos.contains(where: \.preparing) && (photos.isEmpty || photoSupport(box) == .available)
            && !files.contains(where: \.reading) && (files.isEmpty || fileSupport(box) == .available)
    }
    /// Sends the box's words and photos to Watcher as the user's own instruction, from this iPhone. While Watcher works, a computer
    /// that takes it steers them into Watcher's turn, or queues them to go next when it can't (#1229, Zach's pick B); an
    /// older one refuses them, and the box says to update Sotto there. Refused or unconfirmed, the words
    /// go back in the box, or are kept under the conversation when newer words are there, and nothing is sent again on
    /// its own. The same words keep the same draft ID until Watcher's
    /// computer says it took them, through any other words sent in between, so sending them again after an unconfirmed
    /// send can't deliver them twice, and a later page that says Watcher took them clears them.
    func sendToWatcher(_ hostID: String) async {
        guard canSendToWatcher(hostID), computer(hostID) != nil, var current = watcherPage(hostID)?.current else { return }
        let box = PhotoBox.watcher(hostID: hostID), key = box.id
        // The words as pressed. A message with photos locks the box from the press until Watcher answers, so nothing typed
        // or chosen meanwhile joins it, and a message that comes back finds the box as it left it.
        let text = drafts[key] ?? ""
        var photos = self.photos(box), files = self.files(box)
        var images: [StagedImage] = [], stagedFiles: [StagedFile] = []
        if !photos.isEmpty || !files.isEmpty {
            preparingSends.insert(box.id)
            var ready: [StagedImage]? = []
            if !photos.isEmpty { ready = await readyPhotos(box) }
            var readyFiles: [StagedFile]? = []
            if ready != nil, !files.isEmpty { readyFiles = await self.readyFiles(box) }
            guard let ready, let readyFiles else { preparingSends.remove(box.id); return }
            images = ready; stagedFiles = readyFiles
            // Watcher may have changed or been held while they were staged: the message stays in the box.
            guard online(hostID), watcherSendHeld(hostID) == nil, watcherSending[hostID] == nil, images.isEmpty || photoSupport(box) == .available,
                  stagedFiles.isEmpty || fileSupport(box) == .available,
                  let now = watcherPage(hostID)?.current, now.target == current.target else {
                preparingSends.remove(box.id)
                photoNotices[box.id] = String(localized: "Your message wasn’t sent. It’s still in the box.", comment: "A message to Watcher that wasn't sent")
                return
            }
            current = now
            // As staged: their handles are what their message's photos and files carry, and what the box gets back.
            photos = self.photos(box); files = self.files(box)
        }
        guard let computer = computer(hostID) else { preparingSends.remove(box.id); return }
        // The host holds a draft ID to one packet, its photos' and files' handles included: staged again, they go as another message.
        let draftID = watcherDrafts[hostID, default: WatcherDrafts()].id(for: text, photos: images.map(\.id) + stagedFiles.map(\.id))
        watcherSending[hostID] = WatcherSending(text: text, draftID: draftID, before: Set(watcherPage(hostID)?.conversation.messages.map(\.id) ?? []))
        drafts[key] = ""
        if !photos.isEmpty { watcherSendingPhotos[hostID] = photos; draftPhotos[key] = nil; photoNotices[key] = nil }
        if !files.isEmpty { watcherSendingFiles[hostID] = files; draftFiles[key] = nil; photoNotices[key] = nil }
        defer {
            watcherSending[hostID] = nil
            watcherSendingPhotos[hostID] = nil
            watcherSendingFiles[hostID] = nil
            // Taken, its videos' temporary copies go; back in the box, they stay.
            if !files.isEmpty { sweepVideoCopies() }
            preparingSends.remove(box.id)
            watcherDrafts[hostID]?.end(draftID)
            // The page read after a lost acknowledgement came while the words were still on their way, and may say
            // Watcher took them: settled now, they leave the box.
            if let page = watcherPage(hostID) { settleWatcherDraft(page, on: hostID, proof: [:]) }
        }
        #if DEBUG && os(iOS)
        if isUIFixture { await sendToFixtureWatcher(text, on: hostID); watcherDrafts[hostID]?.resolve(draftID); return }
        #endif
        guard let connection = connections[hostID], let epoch = generations[hostID] else { restoreWatcherDraft(text, photos: photos, files: files, on: hostID, unconfirmed: false); return }
        let steer = offersWatcherSteer(hostID)
        // Whether Watcher's turn ran when these words left: an older computer's refusal of them says only that, even if a
        // page saying Watcher finished arrives before it.
        let workingAtSend = current.status == "running"
        let operation = WatcherWire.send(target: current.target, clientID: computer.pairing.clientId, draftID: draftID, text: text, steer: steer,
                                         images: images, files: stagedFiles, handover: watcherHandoverOffered(hostID))
        do {
            let reply = try await connection.call(operation, as: WatcherSendResult.self)
            // A reply over a connection that has since changed doesn't say what happened to the words.
            guard generations[hostID] == epoch else {
                feedback = restoreWatcherDraft(text, photos: photos, files: files, on: hostID, unconfirmed: true) ? Self.watcherUnconfirmed : Self.watcherUnconfirmedSetAside
                return
            }
            switch reply {
            case .ok(_, let state):
                watcherDrafts[hostID]?.resolve(draftID)
                // Watcher's conversation draws them from here, under the IDs its message's photos carry, without asking for them.
                if !photos.isEmpty { photosSent?(photos, ThreadRef(hostID: hostID, threadID: current.target.threadId)) }
                applyWatcher(state, from: hostID)
            case .refused(let refusal):
                // A page pushed while the words were on their way may already say Watcher took them or that they wait in
                // its queue. Its word wins: put back in the box, they could be sent a second time.
                if let page = watcherPage(hostID), page.holds(draftID) {
                    watcherDrafts[hostID]?.resolve(draftID)
                    return
                }
                // A refused message's photos are staged again before they go, as a refused reply's are (ADR-0031), unless
                // the computer can't say whether Watcher took it: sent again, it is then the same message.
                restoreWatcherDraft(text, photos: photos, files: files, on: hostID, unconfirmed: false, restage: refusal.code != "DELIVERY_UNCERTAIN")
                // An older computer refuses a message while Watcher works, in words that don't say why.
                let busy = !steer && refusal.code == "PROVIDER_UNAVAILABLE" && workingAtSend
                feedback = busy ? WatcherWords.updateToSteer(name(hostID)) : refusal.message
            }
        } catch let refusal as HostRefusal {
            restoreWatcherDraft(text, photos: photos, files: files, on: hostID, unconfirmed: false, restage: true)
            feedback = refusal.localizedDescription
        } catch {
            // Lost on its way, perhaps after Watcher took it. Its part on the wire has ended either way, so the page read
            // now, after it on the same connection, says where the draft stands; the box waits until that read is done.
            // A page that already says Watcher took it settles it; otherwise the words go back in the box, or under the
            // conversation, and the page is read again.
            watcherDrafts[hostID]?.end(draftID)
            // Taken, or waiting in Watcher's queue to go next: either way the computer has the words.
            if watcherPage(hostID)?.holds(draftID) == true {
                watcherDrafts[hostID]?.resolve(draftID)
            } else {
                feedback = restoreWatcherDraft(text, photos: photos, files: files, on: hostID, unconfirmed: true) ? Self.watcherUnconfirmed : Self.watcherUnconfirmedSetAside
                await readWatcher(hostID)
            }
        }
    }
    /// The words on their way to Watcher, to show under the conversation, until the page shows them itself: the computer
    /// puts them in Watcher's conversation, or its queue, as soon as it takes the send, often before it answers it, and
    /// shown in both they read twice.
    func watcherSendingShown(_ hostID: String) -> WatcherSending? {
        guard let sending = watcherSending[hostID], let page = watcherPage(hostID) else { return watcherSending[hostID] }
        return sending.shown(in: page) ? nil : sending
    }
    static let watcherUnconfirmed = String(localized: "Watcher didn’t confirm your message, so it’s back in the box. Check the conversation before you send it again.")
    static let watcherUnconfirmedSetAside = String(localized: "Watcher didn’t confirm your message. It’s kept under the conversation, because the box has newer words. Check the conversation before you send it again.")
    /// Puts words that didn't reach Watcher, or that it didn't confirm, back in its box. When the user has written
    /// something new there since, they are kept under the conversation instead, to be put back once the box is empty.
    /// Says whether they went back in the box. Photos and files always go back in the box: it stayed locked while they were away. With
    /// `restage`, they are staged again before they next go.
    @discardableResult private func restoreWatcherDraft(_ text: String, photos: [DraftPhoto] = [], files: [DraftFile] = [], on hostID: String,
                                                        unconfirmed: Bool, restage: Bool = false) -> Bool {
        let key = watcherDraftKey(hostID)
        let returned = restage ? photos.map { var photo = $0; photo.staged = nil; photo.stagedAt = nil; return photo } : photos
        if !returned.isEmpty { draftPhotos[key] = (draftPhotos[key] ?? []) + returned }
        let returnedFiles = restage ? files.map { $0.unstaged() } : files
        if !returnedFiles.isEmpty { draftFiles[key] = (draftFiles[key] ?? []) + returnedFiles; carryOnVideos(hostID) }
        let box = drafts[key] ?? ""
        if box.isEmpty || box == text { drafts[key] = text; return true }
        var kept = watcherSetAside[hostID] ?? []
        kept.removeAll { $0.text == text }
        kept.append(WatcherSetAside(text: text, unconfirmed: unconfirmed))
        watcherSetAside[hostID] = kept
        return false
    }
    /// Whether words kept under the conversation can go back in Watcher's box: once it is empty, and not while a message
    /// with photos is on its way, whose words and photos come back to the box together if it doesn't go.
    func canRestoreWatcherWords(on hostID: String) -> Bool {
        let box = PhotoBox.watcher(hostID: hostID)
        return (drafts[box.id] ?? "").isEmpty && !preparingSends.contains(box.id)
    }
    /// Puts words kept under the conversation back in Watcher's box, once it is empty.
    func restoreWatcherWords(_ words: WatcherSetAside, on hostID: String) {
        let key = watcherDraftKey(hostID)
        guard canRestoreWatcherWords(on: hostID), var kept = watcherSetAside[hostID], let index = kept.firstIndex(of: words) else { return }
        drafts[key] = words.text
        kept.remove(at: index)
        watcherSetAside[hostID] = kept.isEmpty ? nil : kept
    }
    /// Words put back after an unconfirmed send leave the box once Watcher's computer says it took them. A page asked for
    /// after their send ended (`proof`) also lets go of draft IDs it no longer shows on their way, so the same words sent
    /// again later go as a new message. It runs while a send is on its way too: that send's draft hasn't ended, so no page
    /// lets go of it, and the read after a lost acknowledgement is how its draft is settled.
    private func settleWatcherDraft(_ page: WatcherPage, on hostID: String, proof: [String: Int]) {
        guard watcherDrafts[hostID] != nil else { return }
        let taken = watcherDrafts[hostID]?.retire(after: page, proof: proof) ?? []
        guard !taken.isEmpty else { return }
        let key = watcherDraftKey(hostID)
        for sent in taken {
            // Only the whole message leaves the box, its words and photos together: one the user has changed since stays.
            if drafts[key] == sent.text && (draftPhotos[key] ?? []).map(\.staged?.id) == sent.photos.map(Optional.some) {
                drafts[key] = ""; draftPhotos[key] = nil
            }
            if let kept = watcherSetAside[hostID] {
                let left = kept.filter { $0.text != sent.text }
                if left != kept { watcherSetAside[hostID] = left.isEmpty ? nil : left }
            }
        }
        if feedback == Self.watcherUnconfirmed || feedback == Self.watcherUnconfirmedSetAside { feedback = nil }
    }

    // MARK: Cards in Watcher's page (4B)

    /// Where the answer to a card in Watcher's page goes, whether or not it can be answered now: through Watcher's page
    /// for a thread on the computer that runs Watcher, or to the thread's own computer when this iPhone is paired with
    /// it. Nil for a thread on a computer this iPhone isn't paired with.
    func watcherCardPlace(_ card: WatcherPage.RequestCard, on hostID: String) -> RequestPlace? {
        if card.target.hostId == hostID { return .watcher(hostID: hostID, target: card.target.ref) }
        return computer(card.target.hostId) != nil ? .thread(card.target.ref) : nil
    }
    /// Whether a card in Watcher's page can be answered from here, with the request as the computer that holds it has it
    /// now. A card for a thread on another computer is Watcher's copy, not that computer's word: it is answered only
    /// while that computer, reached now, still holds the same request in that thread. Otherwise the card says why.
    func watcherCardRoute(_ card: WatcherPage.RequestCard, on hostID: String) -> WatcherCardRoute {
        guard let place = watcherCardPlace(card, on: hostID) else {
            return .note(String(localized: "Answer this one in Sotto on \(name(hostID)).", comment: "%@ is the computer's name"))
        }
        switch place {
        case .watcher:
            guard let request = waitingRequest(card.request.id, at: place) else { return .note(Self.requestNoLongerWaiting) }
            return .answer(place, request)
        case .thread(let ref):
            let computer = name(ref.hostID)
            guard online(ref.hostID) else { return .note(String(localized: "Reconnect to \(computer) to answer this one.", comment: "%@ is the computer's name")) }
            guard let request = waitingRequest(card.request.id, at: place), request.kind == card.request.kind else {
                return .note(String(localized: "This request is no longer waiting on \(computer). Nothing was answered.", comment: "%@ is the computer's name"))
            }
            return .answer(place, request)
        }
    }
    /// Whether a card in Watcher's page can take an answer through Watcher's computer now. The computer checks this
    /// iPhone's answers grant again. A card for a thread on another computer is answered there, through that computer's own pairing.
    func canAnswerWatcherCard(_ card: WatcherPage.RequestCard, on hostID: String) -> Bool {
        guard online(hostID), mayAnswer(hostID), card.mayAnswer, card.connected, card.request.supported, !answering(hostID),
              card.target.hostId == hostID, watcherPage(hostID)?.card(card.target.ref, requestID: card.request.id) != nil else { return false }
        return true
    }
    /// The answer this iPhone sent to a card in Watcher's page, while its computer hasn't confirmed it.
    func watcherAnswerMarker(_ card: WatcherPage.RequestCard, on hostID: String) -> PendingOperation? {
        scoped(hostID).first { $0.kind == "watcher-answer" && $0.threadID == card.target.threadId && $0.requestID == card.request.id }
    }
    /// Answers a card in Watcher's page as the user's own answer to the thread that asked, through the computer that runs
    /// Watcher, which checks this iPhone's answers grant before it acts. Answering keeps the thread watched; Watcher answers nothing.
    func answerWatcherCard(_ card: WatcherPage.RequestCard, on hostID: String, choice: String? = nil, text: String = "",
                           answers: [String: QuestionAnswer] = [:]) async {
        guard canAnswerWatcherCard(card, on: hostID), let computer = computer(hostID), let page = watcherPage(hostID) else { return }
        let waiting = page.needsYou.filter { $0.target == card.target }.map(\.request)
        do {
            let command = try Commands.answer(threadID: card.target.threadId, request: card.request, currentRequests: waiting,
                                              choice: choice, text: text, answers: answers)
            guard case .object(let fields) = command else { throw ClientError.invalidRequest }
            let request = try WatcherWire.answer(target: card.target, command: fields)
            #if DEBUG && os(iOS)
            if isUIFixture { settleFixtureWatcherCard(card, on: hostID); return }
            #endif
            guard let connection = connections[hostID] else { return }
            let epoch = generations[hostID]
            let operation = PendingOperation(hostID: hostID, clientID: computer.pairing.clientId, threadID: card.target.threadId,
                                             requestID: card.request.id, kind: "watcher-answer")
            try remember(operation)
            dispatchingOperations[operation.id] = .some(epoch)
            defer { dispatchingOperations[operation.id] = nil }
            do {
                // The request's ID is the marker's, so a lost acknowledgement reads this answer's own receipt.
                let reply = try await connection.call(request, as: WatcherPhoneResult.self, id: operation.id)
                guard generations[hostID] == epoch else { return }
                switch reply {
                case .ok(let state):
                    applyWatcher(state, from: hostID)
                    // Only this answer's own receipt says it reached the thread, and reading it costs a few bytes.
                    await readReceipts(hostID)
                case .refused(let refusal):
                    try rejectOperation(operation)
                    feedback = refusal.message
                }
            } catch let error as HostRefusal {
                guard generations[hostID] == epoch else { return }
                if ["invalid_request", "stale_request", "forbidden", "busy"].contains(error.failure.code) { try rejectOperation(operation) }
                if error.failure.code == "forbidden" { update(hostID) { $0.mayAnswer = false } }
                feedback = error.failure.code == "stale_request"
                    ? String(localized: "That request changed before your answer reached it. Nothing was answered. Check the card again.")
                    : error.localizedDescription
                await readWatcher(hostID)
            } catch {
                guard generations[hostID] == epoch else { return }
                if let token = claimReceipt(operation.id, over: epoch) { await followReceipt(operation, on: connection, epoch: epoch, token: token) }
            }
            if generations[hostID] == epoch, pending.contains(where: { $0.id == operation.id }) {
                operationFeedback(String(localized: "Your answer isn’t confirmed. Check the thread before you answer again. Nothing was resent."), operations: [operation.id])
            }
        } catch { feedback = error.localizedDescription }
    }

    // MARK: Stop all

    /// Stop all's first step: what it would stop, for the user to confirm. Nothing is stopped yet.
    func prepareWatcherStop(_ hostID: String) async -> WatcherStopPreview? {
        guard offersWatcherStop(hostID), online(hostID), !watcherStopping.contains(hostID) else { return nil }
        watcherStopping.insert(hostID)
        defer { watcherStopping.remove(hostID) }
        #if DEBUG && os(iOS)
        if isUIFixture { return fixtureWatcherStopPreview(hostID) }
        #endif
        guard let connection = connections[hostID], let epoch = generations[hostID] else { return nil }
        do {
            let reply = try await connection.call(WatcherWire.prepareStop, as: WatcherStopPreviewResult.self)
            guard generations[hostID] == epoch else { return nil }
            switch reply {
            case .ok(let preview): return preview
            case .refused(let refusal): feedback = refusal.message; return nil
            }
        } catch let refusal as HostRefusal {
            feedback = refusal.localizedDescription
        } catch {
            feedback = String(localized: "\(name(hostID)) couldn’t say which threads Watcher started. Nothing was stopped. Try again.", comment: "%@ is the computer's name")
        }
        return nil
    }
    /// Stops what the user confirmed: only threads Watcher started that it still works with. Each thread's result is said;
    /// nothing is tried again on its own. The computer keeps what Stop all did under its request's ID for a few minutes,
    /// so a lost acknowledgement reads that receipt rather than leave the outcome unsaid.
    func confirmWatcherStop(_ preview: WatcherStopPreview, on hostID: String) async {
        guard offersWatcherStop(hostID), online(hostID), !watcherStopping.contains(hostID) else { return }
        watcherStopping.insert(hostID)
        defer { watcherStopping.remove(hostID) }
        let titles = Dictionary(preview.targets.map { (ThreadRef(hostID: $0.hostId, threadID: $0.threadId).id, $0.title) }, uniquingKeysWith: { first, _ in first })
        #if DEBUG && os(iOS)
        if isUIFixture { stopFixtureWatcher(preview, on: hostID, titles: titles); return }
        #endif
        guard let connection = connections[hostID], let epoch = generations[hostID] else { return }
        let request = WatcherStopRequest(id: UUID().uuidString.lowercased(), titles: titles)
        watcherStops[hostID] = request
        do {
            let reply = try await connection.call(WatcherWire.stop(confirmationID: preview.confirmationId), as: WatcherStopResult.self, id: request.id)
            // Over a connection that has since changed, the outcome is read from the receipt once the computer is back.
            guard generations[hostID] == epoch else { return }
            watcherStops[hostID] = nil
            switch reply {
            case .ok(let state, let results):
                applyWatcher(state, from: hostID)
                sayStopped(results, titles: titles)
            case .refused(let refusal):
                feedback = refusal.message
            }
        } catch let refusal as HostRefusal {
            if watcherStops[hostID]?.id == request.id { watcherStops[hostID] = nil }
            feedback = refusal.localizedDescription
        } catch {
            // Said until its receipt says more; a connection that is gone reads it once the computer is back.
            feedback = Self.watcherStopUnconfirmed
            await recoverWatcherStop(hostID)
        }
    }
    static let watcherStopUnconfirmed = String(localized: "Stopping Watcher’s threads isn’t confirmed. Check Threads before you stop anything again.", comment: "Threads is the name of the tab that lists the user's threads")
    /// Reads what a Stop all whose acknowledgement was lost did, from the receipt its computer keeps under the request's
    /// ID, then reads Watcher's page again. Still being carried out, or not read, it is kept and read again once the
    /// computer is reached again. Nothing is stopped again.
    func recoverWatcherStop(_ hostID: String) async {
        guard let request = watcherStops[hostID], online(hostID), let connection = connections[hostID], let epoch = generations[hostID] else { return }
        // One read of a Stop all receipt at a time on each connection to a computer. A read over a newer connection runs,
        // since one over an older connection stops at its next read.
        guard watcherStopRecoveries[hostID] != epoch else { return }
        watcherStopRecoveries[hostID] = epoch
        defer { if watcherStopRecoveries[hostID] == epoch { watcherStopRecoveries[hostID] = nil } }
        let marked = watcherStopping.insert(hostID).inserted
        defer { if marked { watcherStopping.remove(hostID) } }
        var receipt: Receipt?
        for read in 1...Self.receiptReads {
            do { receipt = try await connection.call(["op": .string("receipt"), "commandId": .string(request.id)], as: Receipt.self) }
            catch { receipt = nil; break }
            guard generations[hostID] == epoch, watcherStops[hostID]?.id == request.id else { return }
            guard receipt?.stillWorking == true, read < Self.receiptReads else { break }
            do { try await receiptSleep(Self.receiptInterval) } catch { return }
        }
        guard generations[hostID] == epoch, watcherStops[hostID]?.id == request.id else { return }
        if let receipt, !receipt.stillWorking {
            // What it did, what the computer refused, or that the computer doesn't know it: settled either way.
            watcherStops[hostID] = nil
            switch receipt.watcherStop {
            case .ok(let results)?: sayStopped(results, titles: request.titles)
            case .refused(let refusal)?: feedback = refusal.message
            case nil: feedback = Self.watcherStopUnconfirmed
            }
        } else {
            feedback = Self.watcherStopUnconfirmed
        }
        await readWatcher(hostID)
    }
}

// What Watcher may do without asking, and the threads it watches (ADR-0073, amended October 13, 2026; Zach's picks:
// control A, mark B, watch B). A computer that offers `watcher-phone-manage` takes these from this iPhone and checks each
// one again: a mode that lets Watcher act without asking needs this iPhone's answers grant there, which its pairing
// wrote (ADR-0033, October 30 amendment), and watching needs only the pairing. None of it answers anything. Each change has its own request ID, so a lost acknowledgement reads what the
// computer did under it; nothing is sent again on its own.
extension AppModel {
    static let watcherManageFeature = WatcherWire.manageFeature
    /// Where `watcherManaging` marks a change to Watcher's permissions on a computer, to a thread's watch, and the
    /// removal of a follow-up waiting for Watcher.
    static func permissionKey(_ hostID: String) -> String { "permission/" + hostID }
    static func watchKey(_ ref: ThreadRef) -> String { "watch/" + ref.id }
    static func followupKey(_ hostID: String, _ itemID: String) -> String { "followup/" + hostID + "/" + itemID }

    /// Whether this computer takes changes to Watcher's permissions and watches from this iPhone. An older one shows its
    /// page without them, and this iPhone offers neither.
    func offersWatcherManage(_ hostID: String) -> Bool {
        offersWatcher(hostID) && live[hostID]?.features.contains(Self.watcherManageFeature) == true
    }

    // MARK: Watcher's permissions (control A)

    /// What Watcher may do without asking on this computer, as its chip says it: the mode just chosen while the computer
    /// takes it, then the one the computer keeps for Watcher.
    func watcherPermission(_ hostID: String) -> String {
        watcherPermissionPicks[hostID] ?? watcherPage(hostID)?.permission ?? WatcherPermissions.first
    }
    /// The modes Watcher's model offers on this computer, in Sotto's order.
    func watcherPermissionModes(_ hostID: String) -> [String] {
        let current = watcherPage(hostID)?.current
        return WatcherPermissions.offered(current.flatMap { catalogModel($0.modelId, on: hostID) })
    }
    /// What is still in force while Watcher's provider hasn't confirmed the mode chosen; nil once it has, and before
    /// Watcher runs, when nothing is.
    func watcherPermissionInForce(_ hostID: String) -> String? {
        guard let current = watcherPage(hostID)?.current, let mode = current.runtimeMode, mode != watcherPermission(hostID) else { return nil }
        return WatcherPermissions.inForce(mode, provider: AgentNames.name(current.provider))
    }
    /// Whether the chip can be pressed now: once Watcher's page is read, while no other change to it is on its way, and
    /// not while Watcher works, as on the desktop.
    func canChangeWatcherPermission(_ hostID: String) -> Bool {
        offersWatcherManage(hostID) && online(hostID) && watcherPage(hostID) != nil && !watcherManaging.contains(Self.permissionKey(hostID))
            && !watcherPermissionFixed(hostID)
    }
    /// Whether Watcher's permissions are fixed now: while its turn runs or a card of its own waits on the user, its
    /// computer refuses a change, so the chip waits too.
    func watcherPermissionFixed(_ hostID: String) -> Bool {
        guard let page = watcherPage(hostID) else { return false }
        return page.current?.status == "running" || page.needsYou.contains { page.isOwn($0) }
    }
    /// Whether this iPhone may choose `mode` there: asking first always, and a mode that lets Watcher act without asking
    /// only under this iPhone's answers grant on that computer, which the computer checks again.
    func mayChooseWatcherPermission(_ mode: String, on hostID: String) -> Bool {
        !WatcherPermissions.grants(mode) || mayAnswer(hostID)
    }
    /// Sets what Watcher may do without asking. The chip shows the choice at once; the computer keeps it for Watcher, and
    /// a new Watcher starts on it. Refused, the chip goes back and the computer's words say why.
    func setWatcherPermission(_ mode: String, on hostID: String) async {
        guard canChangeWatcherPermission(hostID), mode != watcherPermission(hostID), mayChooseWatcherPermission(mode, on: hostID),
              watcherPermissionModes(hostID).contains(mode), let operation = try? WatcherWire.setPermission(runtimeMode: mode) else { return }
        let key = Self.permissionKey(hostID)
        watcherManaging.insert(key)
        watcherPermissionPicks[hostID] = mode
        defer { watcherManaging.remove(key); watcherPermissionPicks[hostID] = nil }
        #if DEBUG && os(iOS)
        if isUIFixture { await setFixtureWatcherPermission(mode, on: hostID); return }
        #endif
        _ = await manageWatcher(operation, on: hostID, unconfirmed: WatcherWords.permissionUnconfirmed(name(hostID)))
    }

    // MARK: Watching (watch B)

    /// The computer whose Watcher takes Watch or Stop watching for this thread, or nil where none can: the one that
    /// watches it; otherwise the thread's own computer when it runs Watcher, then the Watcher tab's. Watcher's own thread
    /// is never offered.
    func watchHost(for ref: ThreadRef) -> String? {
        if computers.contains(where: { watcherPage($0.hostID)?.ownRef == ref }) { return nil }
        if let watching = computers.first(where: { watcherSummary($0.hostID)?.watched.contains(ref.id) == true })?.hostID {
            return offersWatcherManage(watching) ? watching : nil
        }
        if offersWatcherManage(ref.hostID) { return ref.hostID }
        return watcherHostID.flatMap { offersWatcherManage($0) ? $0 : nil }
    }
    /// Whether Watch or Stop watching can be pressed for this thread now.
    func canChangeWatch(_ ref: ThreadRef) -> Bool {
        guard let host = watchHost(for: ref) else { return false }
        return online(host) && !watcherManaging.contains(Self.watchKey(ref))
    }
    /// Whether a row offers Watch or Stop watching now: never a delegated thread's, whose parent is the one to watch (#1217).
    func offersWatch(_ row: HostedThread) -> Bool { ThreadGroups.offersWatch(row.thread) && canChangeWatch(row.ref) }
    /// Whether a Watch or Stop watching press for this thread is on its way.
    func changingWatch(_ ref: ThreadRef) -> Bool { watcherManaging.contains(Self.watchKey(ref)) }
    /// What a watched thread's Watch adds to its hint, where the lit owl alone doesn't say it (ADR-0073, October 31
    /// amendment): watched only for a Watcher request, or on a computer that keeps no standing watches, that a send there
    /// takes it over; under a standing watch, that Watcher only steers while the user's own turn runs. Nil for a thread
    /// Watcher doesn't watch, and for a standing watch at rest, which the lit owl says.
    func watchFact(_ ref: ThreadRef) -> String? {
        guard let host = computers.first(where: { watcherSummary($0.hostID)?.watched.contains(ref.id) == true })?.hostID,
              let summary = watcherSummary(host) else { return nil }
        guard offersWatcherManage(host), summary.standing.contains(ref.id) else { return WatchedWords.takeover }
        return summary.paused.contains(ref.id) ? WatchedWords.paused : nil
    }
    /// Watches the thread, or stops watching it, through the computer that runs Watcher. It asks nothing first; what it
    /// did is said with Undo for a few seconds. Watching lasts until the user stops it, with no limit on how many. A
    /// refusal is said in the computer's own words, and an answer lost on the way is read from its receipt.
    /// `recorded` names the computer whose Watcher took an earlier press, for Undo to go back to it, never to another.
    func setWatched(_ ref: ThreadRef, _ watched: Bool, title: String? = nil, on recorded: String? = nil) async {
        guard let host = recorded ?? watchHost(for: ref), offersWatcherManage(host), online(host),
              !watcherManaging.contains(Self.watchKey(ref)), watchedByWatcher(ref) != watched else { return }
        let key = Self.watchKey(ref)
        watcherManaging.insert(key)
        defer { watcherManaging.remove(key) }
        let named = title ?? thread(ref)?.title ?? watcherPage(host)?.watchedThreads.first { $0.target.ref == ref }?.title
            ?? String(localized: "this thread", comment: "Stands in for a thread's title in a sentence when the title isn't known")
        let target = WatcherTarget(hostId: ref.hostID, threadId: ref.threadID)
        let notice = WatchNotice(id: UUID(), hostID: host, target: ref, title: named, watched: watched)
        #if DEBUG && os(iOS)
        if isUIFixture { await watchFixtureThread(ref, watched, title: named, on: host); showWatchNotice(notice); return }
        #endif
        let operation = watched ? WatcherWire.watch(target: target) : WatcherWire.unwatch(target: target)
        let outcome = await manageWatcher(operation, on: host, unconfirmed: WatcherWords.watchUnconfirmed(named, watched: watched, computer: name(host)))
        if outcome == .applied { showWatchNotice(notice) }
    }
    // MARK: What goes next (#1229)

    /// Whether Remove can be pressed for a follow-up waiting for Watcher: one that hasn't started on its way, on a
    /// computer that takes the removal, while no other removal of it is on its way.
    func canRemoveWatcherFollowup(_ item: WatcherPage.Followup, on hostID: String) -> Bool {
        offersWatcherSteer(hostID) && online(hostID) && ["queued", "paused", "failed"].contains(item.status)
            && !watcherManaging.contains(Self.followupKey(hostID, item.itemId))
    }
    /// Takes a follow-up out of Watcher's queue before it goes, through the computer that runs Watcher. Nothing is asked
    /// first: the line leaves the page the computer sends back. A refusal is said in the computer's own words, and an
    /// answer lost on the way is read from its receipt; nothing is sent again on its own.
    func removeWatcherFollowup(_ item: WatcherPage.Followup, on hostID: String) async {
        guard canRemoveWatcherFollowup(item, on: hostID), let target = watcherPage(hostID)?.current?.target else { return }
        let key = Self.followupKey(hostID, item.itemId)
        watcherManaging.insert(key)
        defer { watcherManaging.remove(key) }
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        _ = await manageWatcher(WatcherWire.removeFollowup(target: target, itemID: item.itemId), on: hostID,
                                unconfirmed: WatcherWords.removeUnconfirmed(name(hostID)))
    }

    /// Undo: the press taken back, as a press of its own the other way, on the computer whose Watcher took it. If the
    /// Watcher tab has moved to another computer since, Undo still goes to that one, never to the newly chosen one.
    func undoWatch(_ notice: WatchNotice) async {
        dismissWatchNotice(notice.id)
        await setWatched(notice.target, !notice.watched, title: notice.title, on: notice.hostID)
    }
    func dismissWatchNotice(_ id: UUID) {
        if watchNotice?.id == id { watchNotice = nil }
    }
    /// Says what a press did for eight seconds, long enough to reach Undo; a newer press replaces it.
    private func showWatchNotice(_ notice: WatchNotice) {
        watchNotice = notice
        watchNoticeDismissal?.cancel()
        watchNoticeDismissal = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 8_000_000_000)
            guard !Task.isCancelled, !Self.watchNoticeStays else { return }
            self?.dismissWatchNotice(notice.id)
        }
    }

    // MARK: Carrying a change

    enum WatcherManageOutcome: Equatable { case applied, refused, unconfirmed }
    /// Sends one change under its own request ID and shows the page that comes back. A refusal says why in the computer's
    /// words. An acknowledgement lost on the way reads that request's receipt, and then the page.
    private func manageWatcher(_ operation: [String: JSONValue], on hostID: String, unconfirmed: String) async -> WatcherManageOutcome {
        guard let connection = connections[hostID], let epoch = generations[hostID] else {
            feedback = String(localized: "Sotto can’t reach \(name(hostID)) now. Nothing changed.", comment: "%@ is the computer's name")
            return .refused
        }
        let id = UUID().uuidString.lowercased()
        do {
            switch try await connection.call(operation, as: WatcherPhoneResult.self, id: id) {
            case .ok(let state):
                // A page older than the one shown is left unshown; the change took either way.
                applyWatcher(state, from: hostID)
                return .applied
            case .refused(let refusal):
                feedback = refusal.message
                return .refused
            }
        } catch let refusal as HostRefusal {
            feedback = refusal.localizedDescription
            return .refused
        } catch {
            return await recoverWatcherManage(id, on: hostID, over: connection, epoch: epoch, unconfirmed: unconfirmed)
        }
    }
    /// Reads what the computer did with a change whose acknowledgement was lost, from the receipt it keeps under the
    /// request's ID for a few minutes, then reads Watcher's page. A receipt it no longer has, or one that can't be read,
    /// leaves the change unconfirmed and says so; the page shows how things stand.
    private func recoverWatcherManage(_ id: String, on hostID: String, over connection: HostConnection, epoch: UUID,
                                      unconfirmed: String) async -> WatcherManageOutcome {
        var receipt: Receipt?
        if generations[hostID] == epoch {
            for read in 1...Self.receiptReads {
                do { receipt = try await connection.call(["op": .string("receipt"), "commandId": .string(id)], as: Receipt.self) }
                catch { receipt = nil; break }
                guard generations[hostID] == epoch, receipt?.stillWorking == true, read < Self.receiptReads else { break }
                do { try await receiptSleep(Self.receiptInterval) } catch { break }
            }
        }
        var outcome = WatcherManageOutcome.unconfirmed
        if generations[hostID] == epoch, let receipt, !receipt.stillWorking {
            switch receipt.watcherManage {
            case .ok?: outcome = .applied
            case .refused(let refusal)?: feedback = refusal.message; outcome = .refused
            case nil: feedback = unconfirmed
            }
        } else {
            feedback = unconfirmed
        }
        await readWatcher(hostID)
        return outcome
    }
}

// Watcher's box (Zach, October 31, 2026): the thread box's line, model, effort, speed and permissions, with New Watcher
// after them, and Stop while Watcher's own turn runs, as the desktop's composer has them. A computer that offers
// `watcher-phone-composer` takes each from this iPhone through its own Watcher, under the request's ID, as a management
// change; another provider's model and New Watcher start a new Watcher there, which offers a handover of the last one.
// None answers anything, and none widens what Watcher may do: a new Watcher keeps the saved permission mode.
extension AppModel {
    static let watcherComposerFeature = WatcherWire.composerFeature
    /// Where `watcherManaging` marks a change from Watcher's box on a computer.
    static func composerKey(_ hostID: String) -> String { "composer/" + hostID }

    /// Whether this computer takes Watcher's box's changes from this iPhone. An older one keeps only the permissions.
    func offersWatcherComposer(_ hostID: String) -> Bool {
        offersWatcherManage(hostID) && live[hostID]?.features.contains(Self.watcherComposerFeature) == true
    }
    /// The models Watcher's computer lists, which the model menu draws from.
    func watcherCatalog(_ hostID: String) -> [ThreadModel] { live[hostID]?.shell?.host.models ?? [] }
    /// What the model, effort and speed chips show: the choice just made while the computer takes it, then the choice the
    /// computer keeps for Watcher's next turn, then Watcher's own.
    func watcherSettingValues(_ hostID: String) -> ThreadSettingValues? {
        guard let page = watcherPage(hostID), let current = page.current else { return nil }
        var values = WatcherSettings.values(current, next: page.nextTurnOptions, catalog: watcherCatalog(hostID))
        if let pick = watcherSettingPicks[hostID] { values[pick.kind] = pick.value }
        return values
    }
    /// Whether the effort Watcher's chip shows is the top its model offers Watcher, where its box's trace lights.
    func watcherAtTopEffort(_ hostID: String) -> Bool {
        watcherSettingValues(hostID).map { WatcherSettings.atTopEffort($0, catalog: watcherCatalog(hostID)) } ?? false
    }
    /// Whether Watcher's computer keeps a change to its model, effort or speed for its next turn while it works, rather
    /// than refusing it until Watcher rests (November 1, 2026).
    func keepsWatcherSettingsForNextTurn(_ hostID: String) -> Bool {
        live[hostID]?.features.contains(WatcherWire.settingsLaterFeature) == true
    }
    /// Why the model, effort and speed chips can't be pressed now: while another change to Watcher is on its way, away from
    /// its computer, or while a permission change waits. On an older computer, also while Watcher's turn runs, a card of its
    /// own waits or a message to it is on its way, as that computer refuses a change then. Nil when they can.
    func watcherSettingsHeld(_ hostID: String) -> String? {
        guard let page = watcherPage(hostID), let current = page.current, online(hostID), current.connected else { return ThreadSettings.FixedReason.away.hint }
        if watcherManaging.contains(Self.composerKey(hostID)) || watcherManaging.contains(Self.permissionKey(hostID)) {
            return String(localized: "Can change once the last change to Watcher is done.")
        }
        // A message on its way starts a turn, which a change would run behind on an older computer.
        let onItsWay = watcherSending[hostID] != nil || page.draftDeliveries?.contains(where: { ["queued", "submitting", "uncertain"].contains($0.status) }) == true
            || page.followups?.contains(where: { $0.status == "dispatching" || $0.status == "uncertain" }) == true
        switch WatcherSettings.busyHold(keptForNextTurn: keepsWatcherSettingsForNextTurn(hostID), working: watcherPermissionFixed(hostID), messageOnItsWay: onItsWay) {
        case .working?: return WatcherPermissions.fixedHint
        case .messageOnItsWay?: return ThreadSettings.FixedReason.working.hint
        case nil: break
        }
        // A permission mode its provider hasn't confirmed holds the rest, as on a thread's chips (ADR-0166).
        return watcherPermissionInForce(hostID) != nil ? ThreadSettings.FixedReason.unconfirmed.hint : nil
    }
    /// Chooses Watcher's model, effort or speed. The chip shows it at once; another provider's model starts a new Watcher.
    /// While Watcher works, its computer keeps the change for Watcher's next turn and the chip shows it until then.
    /// Refused, the chip goes back and the computer's words say why.
    func chooseWatcherSetting(_ kind: ThreadSettingKind, _ value: String, on hostID: String) async {
        guard offersWatcherComposer(hostID), watcherSettingsHeld(hostID) == nil, let page = watcherPage(hostID), let current = page.current,
              let operation = WatcherSettings.press(kind, value: value, current: current, next: page.nextTurnOptions, catalog: watcherCatalog(hostID)) else { return }
        // Another provider needs this iPhone's answers grant there, which the computer checks again.
        if kind == .model, WatcherSettings.replaces(value, current: current, catalog: watcherCatalog(hostID)), !mayAnswer(hostID) { return }
        let key = Self.composerKey(hostID)
        watcherManaging.insert(key)
        watcherSettingPicks[hostID] = WatcherSettingPick(kind: kind, value: value)
        defer { watcherManaging.remove(key); watcherSettingPicks[hostID] = nil }
        #if DEBUG && os(iOS)
        if isUIFixture { await setFixtureWatcherSetting(kind, value, on: hostID); return }
        #endif
        _ = await manageWatcher(operation, on: hostID, unconfirmed: WatcherWords.changeUnconfirmed(name(hostID)))
    }

    /// Why New Watcher can't start one now, in the desktop's words, or nil when a press may go: Watcher's own turn running,
    /// or nothing said yet to hand over. A press still asks the computer.
    func newWatcherUnavailable(_ hostID: String) -> String? {
        guard let page = watcherPage(hostID), page.current != nil else { return ThreadSettings.FixedReason.away.hint }
        if watcherManaging.contains(Self.composerKey(hostID)) { return String(localized: "Starting a new Watcher…") }
        switch page.newWatcher {
        case "busy"?: return WatcherWords.newWatcherBusy
        case "empty"?: return WatcherWords.newWatcherEmpty
        default: return online(hostID) ? nil : ThreadSettings.FixedReason.away.hint
        }
    }
    /// Starts a new Watcher on the current one's model, effort, speed and permissions. The last conversation goes to Watcher
    /// history on the computer, and its handover is offered over the new one's box.
    func startNewWatcher(_ hostID: String) async {
        guard offersWatcherComposer(hostID), newWatcherUnavailable(hostID) == nil, let target = watcherPage(hostID)?.current?.target else { return }
        let key = Self.composerKey(hostID)
        watcherManaging.insert(key)
        defer { watcherManaging.remove(key) }
        #if DEBUG && os(iOS)
        if isUIFixture { await replaceFixtureWatcher(provider: nil, modelID: nil, on: hostID); return }
        #endif
        _ = await manageWatcher(WatcherWire.startNew(target: target), on: hostID, unconfirmed: WatcherWords.changeUnconfirmed(name(hostID)))
    }

    /// Whether Stop shows in Watcher's box: while Watcher's own turn runs, on a computer that takes it from here.
    func canStopWatcherTurn(_ hostID: String) -> Bool {
        offersWatcherComposer(hostID) && online(hostID) && watcherPage(hostID)?.current?.status == "running"
    }
    /// Stops Watcher's own turn. The threads it started carry on.
    func stopWatcherTurn(_ hostID: String) async {
        guard canStopWatcherTurn(hostID), !watcherManaging.contains(Self.composerKey(hostID)), let target = watcherPage(hostID)?.current?.target else { return }
        let key = Self.composerKey(hostID)
        watcherManaging.insert(key)
        defer { watcherManaging.remove(key) }
        #if DEBUG && os(iOS)
        if isUIFixture { await stopFixtureWatcherTurn(on: hostID); return }
        #endif
        _ = await manageWatcher(WatcherWire.stopTurn(target: target), on: hostID, unconfirmed: WatcherWords.changeUnconfirmed(name(hostID)))
    }

    /// Whether the handover strip stands over Watcher's box: a new Watcher's offer, until its first message or until the
    /// user puts it away.
    func watcherHandoverOffered(_ hostID: String) -> Bool {
        offersWatcherComposer(hostID) && watcherPage(hostID)?.handoverOffered == true
    }
    /// Puts the handover away. Nothing is sent, and the new Watcher's first message goes without it.
    func dismissWatcherHandover(_ hostID: String) async {
        guard watcherHandoverOffered(hostID), let target = watcherPage(hostID)?.current?.target else { return }
        #if DEBUG && os(iOS)
        if isUIFixture { changeFixtureWatcher(on: hostID) { $0["handoverOffered"] = false }; return }
        #endif
        _ = await manageWatcher(WatcherWire.dismissHandover(target: target), on: hostID, unconfirmed: WatcherWords.changeUnconfirmed(name(hostID)))
    }
}

/// Whether a card in Watcher's page can be answered from here.
enum WatcherCardRoute: Equatable {
    /// Answered at this place, with the request as its computer holds it now.
    case answer(RequestPlace, AgentRequest)
    /// Not answered from here now, and why, in a sentence.
    case note(String)
}

/// Where a waiting request lives, and so where its answer goes: its own thread, on its own computer, or a card in
/// Watcher's page on the computer that runs Watcher (4B). Either way the answer is the user's own, to the thread that asked.
enum RequestPlace: Equatable {
    case thread(ThreadRef)
    /// A card for `target`, a thread on `hostID`, the computer that runs Watcher.
    case watcher(hostID: String, target: ThreadRef)
    /// The computer this iPhone sends the answer to.
    var hostID: String {
        switch self {
        case .thread(let ref): return ref.hostID
        case .watcher(let hostID, _): return hostID
        }
    }
    /// The thread that asked.
    var asker: ThreadRef {
        switch self {
        case .thread(let ref): return ref
        case .watcher(_, let target): return target
        }
    }
}

// The request sheet reads and answers a request wherever it waits.
extension AppModel {
    /// The request as its computer holds it now; nil once it is answered or replaced.
    func waitingRequest(_ id: String, at place: RequestPlace) -> AgentRequest? {
        switch place {
        case .thread(let ref): return thread(ref)?.requests.first { $0.id == id }
        case .watcher(let hostID, let target): return watcherPage(hostID)?.card(target, requestID: id)?.request
        }
    }
    /// The asking thread's title and provider.
    func requestOwner(_ place: RequestPlace) -> (title: String, providerID: String?)? {
        switch place {
        case .thread(let ref): return thread(ref).map { ($0.title, $0.providerId) }
        case .watcher(let hostID, let target):
            guard let page = watcherPage(hostID), let card = page.needsYou.first(where: { $0.target.ref == target }) else { return nil }
            return (page.isOwn(card) ? "Watcher" : card.title, card.provider)
        }
    }
    func mayAnswer(at place: RequestPlace) -> Bool {
        switch place {
        case .thread(let ref): return mayAnswer(ref.hostID)
        case .watcher(let hostID, let target):
            return mayAnswer(hostID) && target.hostID == hostID
                && watcherPage(hostID)?.needsYou.contains { $0.target.ref == target && $0.mayAnswer } == true
        }
    }
    func canAnswer(_ request: AgentRequest, at place: RequestPlace) -> Bool {
        switch place {
        case .thread(let ref): return canAnswer(request, in: ref)
        case .watcher(let hostID, let target):
            guard let card = watcherPage(hostID)?.card(target, requestID: request.id), card.request.asksTheSame(as: request) else { return false }
            return canAnswerWatcherCard(card, on: hostID)
        }
    }
    func answer(_ request: AgentRequest, at place: RequestPlace, choice: String? = nil, text: String = "", answers: [String: QuestionAnswer] = [:]) async {
        switch place {
        case .thread(let ref): await answer(request, in: ref, choice: choice, text: text, answers: answers)
        case .watcher(let hostID, let target):
            guard let card = watcherPage(hostID)?.card(target, requestID: request.id), card.request.asksTheSame(as: request) else { return }
            await answerWatcherCard(card, on: hostID, choice: choice, text: text, answers: answers)
        }
    }
    /// The answer this iPhone sent for the request, while its computer hasn't confirmed it.
    func answerMarker(_ requestID: String, at place: RequestPlace) -> PendingOperation? {
        switch place {
        case .thread(let ref): return pending(for: ref).first { $0.kind == "answer" && $0.requestID == requestID }
        case .watcher(let hostID, let target):
            return scoped(hostID).first { $0.kind == "watcher-answer" && $0.threadID == target.threadID && $0.requestID == requestID }
        }
    }
    /// Whether anything this iPhone sent there is still unconfirmed.
    func hasPending(at place: RequestPlace) -> Bool {
        switch place {
        case .thread(let ref): return !pending(for: ref).isEmpty
        case .watcher(let hostID, let target): return scoped(hostID).contains { $0.kind == "watcher-answer" && $0.threadID == target.threadID }
        }
    }
}

/// A computer step 1 of adding found at a private address, with the health it answered.
struct FoundHost: Equatable {
    let endpoint: HostEndpoint; let health: Health
    /// The computer's own name, or its name on the tailnet from a host that sends none.
    var name: String { health.computerName ?? endpoint.machine }
}

/// A Stop all this iPhone confirmed: the request's ID, under which its computer keeps what it did for a few minutes, and
/// the confirmed threads' titles, by `ThreadRef.id`, to say it with.
struct WatcherStopRequest: Sendable {
    let id: String
    let titles: [String: String]
}

/// What this iPhone knows about one paired computer while the app runs. Nothing here is saved. Equatable, so a state
/// that changes nothing is never published: a working thread's computer sends its shell up to twenty times a second,
/// and most of those change nothing this iPhone reads.
struct Live: Equatable {
    var status = ComputerStatus.connecting
    var shell: Shell?
    var mayAnswer = false
    var features: [String] = []
    /// Why the last connection ended, for the computer's own page.
    var problem: String?
    var connectProblem: ConnectProblem?
    /// What the rest of the app reads of Watcher's page, from a computer that runs Watcher and offers it to this iPhone
    /// (`watcher-phone`). The page itself is in `WatcherStore`.
    var watcherSummary: WatcherSummary?

    /// Compares two states, skipping the 753-element model catalog scan when both shells share the same catalog revision on the same connection.
    func equals(_ other: Live, sameCatalog: Bool) -> Bool { equals(other, sameCatalog: sameCatalog, besideThreads: false) }
    /// Whether two states differ only in their thread records: the computer's threads and the records its push carried.
    /// Off the same catalog revision, as from a host that sends its catalog whole with every shell, the catalogs
    /// themselves are compared, so a catalog that moved is never taken for records alone.
    func equalsBesideThreadRecords(_ other: Live, sameCatalog: Bool) -> Bool {
        equals(other, sameCatalog: sameCatalog, besideThreads: true)
    }
    private func equals(_ other: Live, sameCatalog: Bool, besideThreads: Bool) -> Bool {
        guard status == other.status, mayAnswer == other.mayAnswer, features == other.features,
              problem == other.problem, connectProblem == other.connectProblem, watcherSummary == other.watcherSummary else { return false }
        switch (shell, other.shell) {
        case (nil, nil): return true
        case (let a?, let b?):
            guard sameCatalog || besideThreads else { return a == b }
            if !sameCatalog, a.host.models != b.host.models { return false }
            guard a.hostId == b.hostId, a.deliveries == b.deliveries, a.deliveredDrafts == b.deliveredDrafts,
                  a.globalLaneBusy == b.globalLaneBusy, a.busyThreadIds == b.busyThreadIds, a.error == b.error,
                  a.clientCapabilities == b.clientCapabilities, a.configuration == b.configuration,
                  a.watcher == b.watcher, a.followups == b.followups, a.followupReceipts == b.followupReceipts,
                  a.unconfirmedSettings == b.unconfirmedSettings, besideThreads || a.threadRecords == b.threadRecords,
                  a.keptParts == b.keptParts, a.settledHeldBack == b.settledHeldBack else { return false }
            let ah = a.host, bh = b.host
            return ah.hostId == bh.hostId && ah.name == bh.name && (besideThreads || ah.threads == bh.threads)
                && ah.projects == bh.projects && ah.providers == bh.providers
                && ah.modelsRevision == bh.modelsRevision && ah.models?.count == bh.models?.count
                && ah.capabilities == bh.capabilities && ah.providerModeLists == bh.providerModeLists
        default: return false
        }
    }
}

/// What the share extension handed over, moved out of its inbox and waiting for a box (ADR-0157).
struct SharedArrival: Equatable {
    var folders: [URL] = []
    var words: [String] = []
    var files: [URL] = []
}
enum ShareDestination: Equatable { case watcher, newThread }

/// Where a photo comes from: a name for it and its original bytes, read when its turn comes.
struct PhotoSource: Sendable {
    let name: String
    let load: @Sendable () async throws -> Data
}

/// A reply box that takes photos: a thread's, or Watcher's on one computer. Each keeps its own photos, under its own key,
/// so Watcher's box and its thread's never share them.
enum PhotoBox: Hashable {
    case thread(ThreadRef)
    case watcher(hostID: String)
    var isWatcher: Bool { if case .watcher = self { return true }; return false }
    var hostID: String {
        switch self {
        case .thread(let ref): return ref.hostID
        case .watcher(let hostID): return hostID
        }
    }
    /// The box's key in the model's maps: a thread's `ThreadRef.id`, or the key Watcher's words live under.
    var id: String {
        switch self {
        case .thread(let ref): return ref.id
        case .watcher(let hostID): return hostID + "/watcher"
        }
    }
    /// How many photos the box takes, in the words its notices use, each a whole sentence so a language words it whole.
    var photoLimitWords: String {
        let limit = PhotoLimits.count
        if case .watcher = self {
            return limit == 1 ? String(localized: "A message to Watcher can carry 1 photo.")
                : String(localized: "A message to Watcher can carry \(limit) photos.")
        }
        return limit == 1 ? String(localized: "A reply can carry 1 photo.") : String(localized: "A reply can carry \(limit) photos.")
    }
    /// The same, when only some of the photos chosen fitted.
    var photoLimitOthersWords: String {
        let limit = PhotoLimits.count
        if case .watcher = self {
            return limit == 1 ? String(localized: "A message to Watcher can carry 1 photo. The others weren’t added.")
                : String(localized: "A message to Watcher can carry \(limit) photos. The others weren’t added.")
        }
        return limit == 1 ? String(localized: "A reply can carry 1 photo. The others weren’t added.")
            : String(localized: "A reply can carry \(limit) photos. The others weren’t added.")
    }
    /// Why a photo that would take the box's message past the limit wasn't added.
    var photosTooLargeWords: String {
        if case .watcher = self {
            return String(localized: "These photos would take the message over 20 MB, so this one wasn’t added. Send these first, or remove one.",
                          comment: "The message is one to Watcher")
        }
        return String(localized: "These photos would take the reply over 20 MB, so this one wasn’t added. Send these first, or remove one.")
    }
}

/// A photo in a reply box. It is prepared on this iPhone, then staged on the box's computer,
/// and stays in memory until its message is sent or the photo is removed. Nothing is written to disk.
struct DraftPhoto: Identifiable {
    let id = UUID()
    var prepared: PreparedPhoto?
    var staged: StagedImage?
    var stagedAt: Date?
    /// The connection generation it was staged over. A computer reached again may have restarted and let it go.
    var stagedGeneration: UUID?
    var staging = false
    var preparing: Bool { prepared == nil }
    /// Not yet on the computer, on it long enough that the computer may have let it go, or staged over a
    /// connection that has since ended.
    func needsStaging(generation: UUID?) -> Bool {
        staged == nil || stagedGeneration != generation || stagedAt.map { Photos.needsRestaging(stagedAt: $0) } != false
    }
}

/// Where a file comes from (ADR-0131): its name, the size the Files app gives for it, when it gives one, and its bytes,
/// read when its turn comes.
struct FileSource: Sendable {
    let name: String
    let sizeBytes: Int?
    let load: @Sendable () async throws -> Data
}

/// A file in a thread's reply box. It is read into memory on this iPhone, then staged on the thread's computer in parts,
/// and stays in memory until its reply is sent or the file is removed. Nothing is written to disk. A video chosen from the
/// photo library or Files is the exception (ADR-0131, November 9 amendment): it is kept as a protected temporary copy and
/// staged from it, one part at a time, and carries its `video`.
struct DraftFile: Identifiable {
    let id = UUID()
    /// A video's own name and type once it has arrived; a placeholder until then.
    var name: String
    var mimeType: String
    /// The size the Files app gave until it is read, then its own.
    var sizeBytes: Int
    var bytes: Data?
    var digest: String?
    var staged: StagedFile?
    var stagedAt: Date?
    var stagedGeneration: UUID?
    /// The share of it its computer has, from 0 to 1, while it is being sent there.
    var progress: Double?
    /// What a video adds: its temporary copy, its frame and length, and how far its upload has gone.
    var video: DraftVideo?
    /// Still being read, or for a video, still arriving or being hashed. A reply waits for neither.
    var reading: Bool { video.map { $0.url == nil || digest == nil } ?? (bytes == nil) }
    /// A video staged on a computer that lists `video-staging` is kept on its disk, so a connection that ended doesn't
    /// lose it; only the 45-minute rule stages it again (November 9 amendment). Every other file follows ADR-0031.
    func needsStaging(generation: UUID?) -> Bool {
        let connectionEnded = stagedGeneration != generation && video?.stagedAsVideo != true
        return staged == nil || connectionEnded || stagedAt.map { Photos.needsRestaging(stagedAt: $0) } != false
    }
    /// The file as it goes back in the box from a reply that didn't go: staged again before it is next sent, a video from
    /// its first part.
    func unstaged() -> DraftFile {
        var file = self
        file.staged = nil; file.stagedAt = nil
        if file.video != nil { file.video?.restart(); file.video?.phase = .paused }
        return file
    }
}

/// A video in a reply box (ADR-0131, November 9 amendment): the original file, kept as a protected temporary copy until its
/// reply is sent and taken or it leaves the box, and staged from that copy one 8 MiB part at a time. Its frame and length
/// are read from the copy, and its frame is kept in memory for the sent tile.
struct DraftVideo {
    enum Phase: Equatable { case getting, uploading, paused, ready }
    var phase = Phase.getting
    /// The temporary copy, once it has arrived.
    var url: URL?
    /// How much has come from iCloud, from 0 to 1, while the photo library hands it over.
    var arriving: Double?
    var duration: Double?
    var poster: CGImage?
    /// The upload under way: its ID, the parts its computer holds, and how many bytes those are.
    var uploadID: UUID?
    var partsDone = 0
    var bytesSent = 0
    /// Where this stretch of the upload began, for about how long the rest takes.
    var stretchBytes = 0
    var stretchStart: Date?
    /// Staged on a computer that lists `video-staging`, which keeps it on disk.
    var stagedAsVideo = false
    /// The next upload starts from the first part, under a new ID.
    mutating func restart() { uploadID = nil; partsDone = 0; bytesSent = 0; stretchStart = nil; stagedAsVideo = false }
}

/// A video's temporary copy, and the name it came with.
struct VideoCopy: Sendable {
    let url: URL
    let name: String
}

/// Where a video comes from (ADR-0131, November 9 amendment): a name for it until it arrives, the size Files gives when it
/// gives one, and how to make its temporary copy, which reports how much has come from iCloud as it goes.
struct VideoSource: Sendable {
    let name: String
    let sizeBytes: Int?
    let copy: @Sendable (_ arriving: @escaping @Sendable (Double) -> Void) async throws -> VideoCopy
}

/// What a thread's page showed when a reply was sent to it: its user messages, its last message, and how many replies from
/// this iPhone were still to join it. The reply has joined once more of the user's messages than that are new since, after
/// that last message, so earlier messages loaded meanwhile don't count.
struct ReplySentFrom {
    let before: Set<String>
    let last: String?
    let ahead: Int
    func joined(_ messages: [Message]) -> Bool {
        let since = last.flatMap { last in messages.lastIndex { $0.id == last } }.map { messages[($0 + 1)...] } ?? messages[...]
        return since.lazy.filter { $0.role == "user" && !before.contains($0.id) }.count > ahead
    }
}

/// A reply the computer took, kept as it was sent until its words join the page (`AppModel.arriving`).
struct ArrivingReply {
    let item: PendingOperation
    let text: String?
    let photos: [DraftPhoto]
    let files: [DraftFile]
    let from: ReplySentFrom
    let at: Date
}

/// A row under a thread's conversation for something on its way or unconfirmed (`AppModel.replyRows`).
struct ReplyRow: Identifiable {
    let item: PendingOperation
    let text: String?
    let photos: [DraftPhoto]
    let files: [DraftFile]
    let sending: Bool
    var id: String { item.id }
}

/// A video an agent wrote, as this iPhone fetched it to play (ADR-0170, part 4).
enum AgentVideoOutcome: Equatable {
    case file(URL)
    /// Its computer can no longer read it: the file changed or went since the turn wrote it.
    case notKept
    case failed
}

/// What came of asking a thread's computer for a sent file to open.
enum SentFileOutcome: Equatable {
    case file(name: String, data: Data)
    /// The computer no longer keeps it.
    case notKept
    case failed
}

/// A photo's original on its way: whichever of its arrival, its time limit or its removal comes first decides,
/// and the others are ignored.
@MainActor private final class PhotoLoad {
    var continuation: CheckedContinuation<Data, Error>?
    var tasks: [Task<Void, Never>] = []
    func finish(_ result: Result<Data, Error>) {
        continuation?.resume(with: result); continuation = nil
        tasks.forEach { $0.cancel() }; tasks = []
    }
}

/// A video's temporary copy on its way: whichever of its arrival, its time limit or its removal comes first decides. Says
/// whether it was the first, so a copy that arrives after that can be removed.
@MainActor private final class VideoLoad {
    var continuation: CheckedContinuation<VideoCopy, Error>?
    var tasks: [Task<Void, Never>] = []
    @discardableResult func finish(_ result: Result<VideoCopy, Error>) -> Bool {
        guard let continuation else { return false }
        continuation.resume(with: result); self.continuation = nil
        tasks.forEach { $0.cancel() }; tasks = []
        return true
    }
}

/// Each video's frame and length by its digest, and the digest each staged video's handle names, so a sent video's tile
/// shows its frame while the app runs (ADR-0131, November 9 amendment). Nothing here is written to disk.
@MainActor final class VideoFrames {
    private final class Kept { let frame: VideoFrame; init(_ frame: VideoFrame) { self.frame = frame } }
    private let frames: NSCache<NSString, Kept> = {
        let cache = NSCache<NSString, Kept>(); cache.countLimit = 40; cache.totalCostLimit = 48 * 1024 * 1024; return cache
    }()
    private var digests: [String: String] = [:]
    func keep(_ frame: VideoFrame, digest: String) {
        frames.setObject(Kept(frame), forKey: digest as NSString, cost: frame.poster.map { $0.bytesPerRow * $0.height } ?? 0)
    }
    func staged(_ handleID: String, digest: String) { digests[handleID] = digest }
    /// A sent video's frame and length, by the attachment its message carries, while this iPhone still has them.
    func frame(forAttachment id: String) -> VideoFrame? { digests[id].flatMap { frames.object(forKey: $0 as NSString)?.frame } }
}

/// Whether iOS lets Sotto show alerts.
enum AlertPermission: Equatable { case undecided, allowed, denied }

/// Shows local alerts (ADR-0051): only on this iPhone, with no push service. The app hands the model iOS's
/// notification centre; the model's tests hand it a fake.
@MainActor protocol AlertPosting: AnyObject {
    func permission() async -> AlertPermission
    /// Asks iOS, which asks the user the first time. True when alerts may be shown.
    func requestPermission() async -> Bool
    func post(_ alert: ThreadAlert, sound: Bool)
}

/// The reply boxes' words, by `ThreadRef.id`. A store of its own so that typing publishes here and not on `AppModel`,
/// which nearly every view watches: with the words on the model, each keystroke made the thread page, its conversation
/// and the Threads list underneath it evaluate their bodies again.
@MainActor final class DraftStore: ObservableObject {
    /// Held here rather than `@Published`, whose setter takes the whole dictionary and gives it back, so one box's key
    /// changed a copy of every draft kept.
    private var words: [String: String] = [:]
    var text: [String: String] {
        get { words }
        set { objectWillChange.send(); words = newValue }
    }
    /// One box's words, changed in place.
    func set(_ value: String, forKey key: String) {
        objectWillChange.send()
        words[key] = value
    }
    /// The reply box that should take focus, by its draft key: asked for each time words from a reply are added to it.
    @Published var focus: Focus?
    struct Focus: Equatable {
        let key: String
        let id = UUID()
    }
}

/// Empty vs non-empty (and Watcher's 20,000 UTF-16 limit) per reply box, by key. Publishes only when a box transitions
/// between those states, so send buttons, docks and failed-reply cards never redraw on every keystroke.
@MainActor final class DraftPresenceStore: ObservableObject {
    struct State: Equatable {
        let hasText: Bool
        let withinWatcherLimit: Bool
    }
    @Published private(set) var states: [String: State] = [:]
    func hasText(forKey key: String) -> Bool { states[key]?.hasText == true }
    func isEmpty(forKey key: String) -> Bool { !hasText(forKey: key) }
    func withinWatcherLimit(forKey key: String) -> Bool { states[key]?.withinWatcherLimit ?? true }

    @discardableResult func sync(_ text: [String: String]) -> Bool {
        var next: [String: State] = [:]
        next.reserveCapacity(text.count)
        for (key, value) in text { if let state = Self.state(value) { next[key] = state } }
        guard next != states else { return false }
        states = next
        return true
    }
    /// One box's words changed: only that box is read again, however many other drafts are kept.
    @discardableResult func sync(_ key: String, _ value: String) -> Bool {
        let next = Self.state(value)
        guard states[key] != next else { return false }
        states[key] = next
        return true
    }
    /// Nil for a box with nothing to send and within the limit, which is how a box without a draft reads too.
    private static func state(_ value: String) -> State? {
        guard !value.isEmpty else { return nil }
        let trimmedEmpty = value.allSatisfy { $0.isWhitespace || $0.isNewline }
        let withinLimit = value.utf16.count <= 20_000
        return !trimmedEmpty || !withinLimit ? State(hasText: !trimmedEmpty, withinWatcherLimit: withinLimit) : nil
    }
}

/// What the latest `DetailStore.detail` update changed, so `TimelineCache` can fast-path streaming text appends.
enum DetailChangeKind: Equatable {
    case full
    case appendedLastMessage(threadID: String, messageID: String)
}

/// The open thread's history. A store of its own for the same reason: a working thread's message arrives a few words at
/// a time, up to twenty times a second, and only the conversation watches it.
@MainActor final class DetailStore: ObservableObject {
    private var _detail: ThreadDetail?
    var detail: ThreadDetail? {
        get { _detail }
        set { setDetail(newValue, change: .full) }
    }
    /// The open thread as it was last read, kept on screen while it is read again: after its computer reconnects, the
    /// app comes back, or the user returns to the thread. A fresh copy replaces it.
    private var _held: HeldDetail?
    var held: HeldDetail? {
        get { _held }
        set {
            if _held == nil && newValue == nil { return }
            objectWillChange.send()
            structuralRevision &+= 1
            _held = newValue
        }
    }
    /// Hint for `TimelineCache` on whether the last update only appended text to the already-last message.
    private(set) var lastChangeKind: DetailChangeKind = .full
    /// Incremented on every structural detail change (full replace, clear, held change, or non-tail-append delta) so
    /// `TimelineCache` never reuses a stale prefix if an activity delta precedes a text append before SwiftUI renders.
    private(set) var structuralRevision: Int = 0

    func setDetail(_ next: ThreadDetail?, change: DetailChangeKind = .full) {
        if _detail == nil && next == nil {
            lastChangeKind = .full
            return
        }
        objectWillChange.send()
        lastChangeKind = change
        if case .appendedLastMessage = change {} else { structuralRevision &+= 1 }
        _detail = next
    }

    /// Applies `delta` in-place while `_detail` is uniquely referenced (O(chunk) on streaming appends) without publishing on failure.
    func applyDelta(_ delta: ThreadDetailDelta, change: DetailChangeKind) -> Bool {
        guard var copy = _detail else { return false }
        _detail = nil
        guard copy.apply(delta) else {
            _detail = copy
            return false
        }
        objectWillChange.send()
        lastChangeKind = change
        if case .appendedLastMessage = change {} else { structuralRevision &+= 1 }
        _detail = copy
        return true
    }
}

/// Narrow metadata derived from `DetailStore` that changes rarely (never on streaming text appends), so `ComputerBanner`,
/// `ThreadMenu`, and background `WorkingCard`s stay at 0 Hz while the open thread streams.
@MainActor final class DetailMetaStore: ObservableObject {
    struct RunningStep: Equatable {
        let ref: ThreadRef
        let line: String
    }
    private(set) var shownRef: ThreadRef?
    private(set) var hasCompactionHistory = false
    private(set) var runningStep: RunningStep?

    func update(shownRef nextShown: ThreadRef?, hasCompactionHistory nextHistory: Bool, runningStep nextStep: RunningStep?) {
        guard shownRef != nextShown || hasCompactionHistory != nextHistory || runningStep != nextStep else { return }
        objectWillChange.send()
        shownRef = nextShown
        hasCompactionHistory = nextHistory
        runningStep = nextStep
    }
}

/// Watcher's pages and Watcher-only UI state, by computer. A store of its own so while Watcher answers, its conversation
/// and send state redraw only the Watcher tab. `observedAt`-only refreshes update the stored page without publishing.
@MainActor final class WatcherStore: ObservableObject {
    private var _pages: [String: WatcherPage] = [:]
    private var observedDates: [String: Date] = [:]

    var pages: [String: WatcherPage] {
        get { _pages }
        set {
            var changed = false
            for key in Set(_pages.keys).union(newValue.keys) {
                let old = _pages[key], next = newValue[key]
                switch (old, next) {
                case (nil, nil): break
                case (let a?, let b?): if !a.hasSameContent(as: b) { changed = true }
                default: changed = true
                }
                if changed { break }
            }
            if changed { objectWillChange.send() }
            _pages = newValue
            for (key, page) in newValue { observedDates[key] = Stamp.date(page.observedAt) }
            for key in observedDates.keys where newValue[key] == nil { observedDates[key] = nil }
            refreshStartReceipts()
        }
    }

    func observedDate(for hostID: String) -> Date? { observedDates[hostID] }

    @discardableResult func setPage(_ page: WatcherPage?, for hostID: String, forcePublish: Bool = false) -> Bool {
        let old = _pages[hostID]
        let changed: Bool
        switch (old, page) {
        case (nil, nil): changed = false
        case (let a?, let b?): changed = !a.hasSameContent(as: b)
        default: changed = true
        }
        if changed || forcePublish { objectWillChange.send() }
        _pages[hostID] = page
        if let page {
            if old?.observedAt != page.observedAt { observedDates[hostID] = Stamp.date(page.observedAt) }
        } else {
            observedDates[hostID] = nil
        }
        if changed || (page == nil) != (startReceiptsKey[hostID] == nil) {
            refreshStartReceipts(for: hostID)
        }
        if changed || (page == nil) != (namedThreads[hostID] == nil) {
            refreshNamedThreads(for: hostID, from: old)
        }
        return changed
    }

    private var _sending: [String: WatcherSending] = [:]
    var sending: [String: WatcherSending] {
        get { _sending }
        set { guard newValue != _sending else { return }; objectWillChange.send(); _sending = newValue }
    }
    private var _sendingPhotos: [String: [DraftPhoto]] = [:]
    var sendingPhotos: [String: [DraftPhoto]] {
        get { _sendingPhotos }
        set {
            if _sendingPhotos.isEmpty && newValue.isEmpty { return }
            objectWillChange.send()
            _sendingPhotos = newValue
        }
    }
    private var _sendingFiles: [String: [DraftFile]] = [:]
    var sendingFiles: [String: [DraftFile]] {
        get { _sendingFiles }
        set {
            if _sendingFiles.isEmpty && newValue.isEmpty { return }
            objectWillChange.send()
            _sendingFiles = newValue
        }
    }
    private var _setAside: [String: [WatcherSetAside]] = [:]
    var setAside: [String: [WatcherSetAside]] {
        get { _setAside }
        set { guard newValue != _setAside else { return }; objectWillChange.send(); _setAside = newValue }
    }
    private var _readProblems: [String: String] = [:]
    var readProblems: [String: String] {
        get { _readProblems }
        set { guard newValue != _readProblems else { return }; objectWillChange.send(); _readProblems = newValue }
    }
    private var _stopping: Set<String> = []
    var stopping: Set<String> {
        get { _stopping }
        set { guard newValue != _stopping else { return }; objectWillChange.send(); _stopping = newValue }
    }
    private var _permissionPicks: [String: String] = [:]
    var permissionPicks: [String: String] {
        get { _permissionPicks }
        set { guard newValue != _permissionPicks else { return }; objectWillChange.send(); _permissionPicks = newValue }
    }
    private var _settingPicks: [String: WatcherSettingPick] = [:]
    var settingPicks: [String: WatcherSettingPick] {
        get { _settingPicks }
        set { guard newValue != _settingPicks else { return }; objectWillChange.send(); _settingPicks = newValue }
    }
    /// The starts each computer's machines were last read for, so a placement is read for once however often the tab opens.
    var machinesReadFor: [String: String] = [:]
    /// Monotonic revision per computer that bumps only when its `"start"` receipt operation IDs change, giving
    /// `WatcherMachinesLine` an O(1) `.onChange(of:)` trigger without deep-comparing `receiptGroups`.
    private(set) var startReceiptsRevision: [String: Int] = [:]
    /// Precomputed comma-joined `"start"` operation IDs per computer, read by `AppModel.readWatcherMachinesAfterStarts`.
    private(set) var startReceiptsKey: [String: String] = [:]
    /// The threads each computer's page names, Needs you's first and then its receipts', each once: made when the page
    /// changes, so `WatcherPageWatch` reads them on every publish without walking Watcher's receipts.
    private(set) var namedThreads: [String: [ThreadRef]] = [:]

    private static func namedThreads(in page: WatcherPage) -> [ThreadRef] {
        var seen: Set<String> = []
        var named: [ThreadRef] = []
        func add(_ target: WatcherTarget) { if seen.insert(target.ref.id).inserted { named.append(target.ref) } }
        for card in page.needsYou { add(card.target) }
        for group in page.receiptGroups { for row in group.rows { add(row.target) } }
        return named
    }

    /// Lists the threads a page names again only when its cards or receipts changed: a page that changed only its
    /// conversation, as Watcher writes, keeps the list.
    private func refreshNamedThreads(for hostID: String, from old: WatcherPage?) {
        guard let page = _pages[hostID] else { namedThreads[hostID] = nil; return }
        if let old, namedThreads[hostID] != nil, old.needsYou == page.needsYou, old.receiptGroups == page.receiptGroups { return }
        namedThreads[hostID] = Self.namedThreads(in: page)
    }

    private func refreshStartReceipts(for hostID: String) {
        guard let page = _pages[hostID] else {
            startReceiptsKey.removeValue(forKey: hostID)
            startReceiptsRevision.removeValue(forKey: hostID)
            return
        }
        let key = Self.startsKey(in: page)
        if startReceiptsKey[hostID] != key {
            startReceiptsKey[hostID] = key
            startReceiptsRevision[hostID, default: 0] &+= 1
        }
    }

    private func refreshStartReceipts() {
        namedThreads = _pages.mapValues(Self.namedThreads)
        for hostID in Array(startReceiptsKey.keys) where _pages[hostID] == nil {
            startReceiptsKey.removeValue(forKey: hostID)
            startReceiptsRevision.removeValue(forKey: hostID)
        }
        for (hostID, page) in _pages {
            let key = Self.startsKey(in: page)
            if startReceiptsKey[hostID] != key {
                startReceiptsKey[hostID] = key
                startReceiptsRevision[hostID, default: 0] &+= 1
            }
        }
    }

    static func startsKey(in page: WatcherPage) -> String {
        var ids: [String] = []
        for group in page.receiptGroups {
            for row in group.rows where row.action == "start" {
                ids.append(row.operationId)
            }
        }
        return ids.joined(separator: ",")
    }
}

/// Watcher bar/hero/dock/permission metadata, publishing only when non-conversation metadata changes so Watcher's header,
/// hero, machines line, permission chip and dock stay at 0 Hz while Watcher streams conversation text.
@MainActor final class WatcherMetaStore: ObservableObject {
    struct Meta: Equatable {
        let current: WatcherPage.Current?
        let working: Bool
        let hasMessages: Bool
        let watchedCount: Int
        let inFlight: Int
        let inFlightLimit: Int
        let needsYouCount: Int
        let hasOwnRequest: Bool
        let permission: String
        let runtimeMode: String?
        let machines: WatcherMachines?
        let recoveryNotice: String?
        let nextTurnOptions: WatcherPage.NextTurnOptions?
        let newWatcher: String?
        let handoverOffered: Bool
        let hasPendingDelivery: Bool
        let readProblem: String?
        let sending: Bool
        let managingPermission: Bool
        let managingComposer: Bool
        let permissionPick: String?
        let settingPick: WatcherSettingPick?
        let stopping: Bool
    }
    @Published private(set) var meta: [String: Meta] = [:]
    func meta(for hostID: String) -> Meta? { meta[hostID] }
    func set(_ next: Meta?, for hostID: String) {
        if meta[hostID] == next { return }
        meta[hostID] = next
    }
}

/// A thread's history as it was last read, and the thread it belongs to.
struct HeldDetail {
    let ref: ThreadRef
    let detail: ThreadDetail
}

/// What a press on the Duo's thread rail asks of the thread showing. It lives with the model, which
/// holds it, so the model's tests compile without the views.
struct RailAsk: Equatable {
    enum Action: Equatable { case back, agents }
    let ref: ThreadRef
    let action: Action
}

/// What the reply dock watches: the open thread's page, and its follow-up queue as the dock shows it. The queue leaves out
/// a dispatched message once the conversation shows it, which a detail push alone can do with the records unmoved, so the
/// card goes at the next update of any kind, as it did when the dock watched the whole model.
struct ReplyDockWatch: Equatable {
    let page: OpenThreadWatch
    let followups: [Followup]
    @MainActor init(_ model: AppModel, _ ref: ThreadRef) {
        page = OpenThreadWatch(model, ref)
        followups = model.followups(ref)
    }
}

/// What the open thread's page draws from the model, watched in place of the whole model (`ModelWatch`): every change
/// but other threads' records, this thread's record, and the count of the threads it delegated to, which are records of
/// other threads. A push that moved only another thread's record leaves it equal, so the page and its reply box stay put.
struct OpenThreadWatch: Equatable {
    let page: Int
    let thread: ThreadSummary?
    let agents: AgentsCount?
    @MainActor init(_ model: AppModel, _ ref: ThreadRef) {
        page = model.pageRevision
        thread = model.thread(ref)
        agents = model.agentsCount(ref)
    }
}

/// What Watcher's page draws from the model, watched in place of the whole model (`ModelWatch`): every change but thread
/// records, and of those, what its receipts and cards show of the threads they name: whether this iPhone lists the
/// thread, its state, its project and whether it is an owlet (its place line), and the requests it is waiting on (a
/// card's answer).
struct WatcherPageWatch: Equatable {
    struct Named: Equatable {
        let id: String
        let listed: Bool
        let state: ThreadState?
        let projectId: String?
        let owlet: Bool
        let requests: [AgentRequest]
    }
    let page: Int
    let named: [Named]
    @MainActor init(_ model: AppModel, _ hostID: String) {
        page = model.pageRevision
        guard model.watcherPage(hostID) != nil else { named = []; return }
        named = (model.watcherStore.namedThreads[hostID] ?? []).map { ref in
            let thread = model.thread(ref)
            return Named(id: ref.id, listed: thread != nil, state: thread.map(ThreadState.init), projectId: thread?.projectId,
                         owlet: thread?.owlet != nil, requests: thread?.requests ?? [])
        }
    }
}

/// Every paired computer, each with its own connection, session and state. A computer that can't be
/// reached, or fails, never holds up the others. Everything that names a thread names its computer too.
@MainActor final class AppModel: ObservableObject {
    private static let answerSent = String(localized: "Answer sent.", comment: "Said once the computer confirms the user's answer to a request")
    private static let requestNoLongerWaiting = String(localized: "That request is no longer waiting.")
    private static let markersUnreadable = String(localized: "Saved unconfirmed actions could not be read. Check your threads before sending again. Nothing was resent.")
    private static func pairingWarning(_ count: Int) -> String {
        count == 1 ? String(localized: "1 saved computer needs pairing again.") : String(localized: "\(count) saved computers need pairing again.")
    }
    /// In the order they were added. Credentials live in the Keychain, one item per host ID.
    @Published private(set) var computers: [SavedComputer] = [] { didSet { listed = Listed(); threadListRevision &+= 1 } }
    @Published private(set) var live: [String: Live] = [:] { didSet { listed = Listed(); threadIndex.clearLive(); threadListRevision &+= 1 } }
    @Published private(set) var selected: ThreadRef?
    /// The Settled shelf's threads read from each computer so far (`settled-threads-on-request`), and whether a read is
    /// under way or the last one failed.
    @Published private(set) var olderSettled: [String: OlderSettled] = [:] { didSet { threadIndex.clearSettled(); threadListRevision &+= 1 } }
    @Published private(set) var olderSettledReading = false
    @Published private(set) var olderSettledFailed = false
    /// What Threads' search last asked the computers for among their held-back settled threads, and what each found.
    @Published private(set) var settledSearch = SettledSearch() { didSet { threadIndex.clearSearch(); threadListRevision &+= 1 } }
    /// Monotonic revision bumped whenever `computers`, `live`, `olderSettled`, or `settledSearch` changes.
    private(set) var threadListRevision: UInt64 = 0
    /// Per-host dictionaries built lazily on first lookup so `thread(_:)` and `project(_:on:)` are O(1) (#1702).
    private let threadIndex = ThreadIndex()
    private final class ThreadIndex {
        var liveThreads: [String: [String: ThreadSummary]] = [:]
        var liveProjects: [String: [String: Project]] = [:]
        var settledThreads: [String: [String: ThreadSummary]] = [:]
        var searchThreads: [String: [String: ThreadSummary]] = [:]
        func clearLive() { liveThreads.removeAll(keepingCapacity: true); liveProjects.removeAll(keepingCapacity: true) }
        func clearSettled() { settledThreads.removeAll(keepingCapacity: true) }
        func clearSearch() { searchThreads.removeAll(keepingCapacity: true) }
    }
    /// What Threads' search last read of what was said in each computer's threads (`thread-words`), and the search it
    /// answers. The lists are grouped again with it.
    @Published private(set) var threadWords = ThreadWordsSearch() { didSet { if threadWords != oldValue { listed = Listed() } } }
    /// The search last sent to the computers for what was said, so an answer to one the field has left is dropped.
    private var threadWordsAsked = ""
    /// A thread opened here that its computer's list does not carry yet, such as a settled one from a notification.
    /// It stays open until the list carries it, which it does once the computer hears it is open.
    private var openedUnlisted: ThreadRef?
    /// What the thread lists work out from `computers` and `live`, kept until either changes. The Threads list, the tab
    /// bar and a thread's top bar each ask on every redraw, and nearly every redraw comes from something else.
    private var listed = Listed()
    private var snoozeWakeAt: Date?
    private var snoozeWakeTask: Task<Void, Never>?
    private struct Listed {
        struct GroupKey: Hashable { let show: ComputerFilter; let query: String; let opened: ThreadRef?; let holding: Set<String> }
        var groups: [GroupKey: FocusThreads] = [:]
        var refs: Set<String>?
        var watched: Set<String>?
        var badge: (opened: ThreadRef?, holdingVersion: Int, count: Int)?
        var agents: [ThreadRef: AgentsCount?] = [:]
        var computersByID: [String: SavedComputer]?
        var lists: [ComputerThreads]?
        var listByHost: [String: ComputerThreads]?
        var providersByHost: [String: [String: Provider]] = [:]
        var modelsByHost: [String: [String: ThreadModel]] = [:]
        var holdingVersion = -1
        var holdingCache: Set<String> = []
    }
    /// Incremented whenever `draftPresenceStore`, `draftPhotos`, `draftFiles`, `failedReplies` or `pending` change.
    private var holdingVersion = 0
    /// Model catalogs indexed by model ID, scoped to `(shellCatalogVersion, modelsRevision, count)`.
    private var modelsByHost: [String: (version: UInt64, revision: Int, count: Int, map: [String: ThreadModel])] = [:]
    /// Monotonic version of the model catalog currently stored in `live[hostID]?.shell`, bumped only when `applyShell`
    /// accepts a new catalog so pre-`hello` lookups during reconnect can never poison the new connection's cache.
    private var nextCatalogVersion: UInt64 = 0
    private var shellCatalogVersion: [String: UInt64] = [:]
    /// Last applied `(connectionGeneration, modelsRevision)` per computer, for O(1) catalog equality on repeat shells.
    private var catalogRevisions: [String: (generation: UUID?, revision: Int)] = [:]
    @Published private(set) var pending: [PendingOperation] = [] { didSet { holdingVersion += 1 } }
    /// Finding or pairing a computer.
    @Published private(set) var working = false
    @Published private(set) var storageReady = false
    /// The computer being removed, while its pairing is revoked.
    @Published private(set) var removing: String?
    /// What just happened on the tabs. A problem stays until the user dismisses it; a confirmation passes (`confirm`).
    @Published var feedback: String? { didSet { feedbackOperations = []; if passing != nil { passing = nil }; feedbackExpiry?.cancel(); if shelfUndo != nil { shelfUndo = nil } } }
    /// The Settle or Restore the computer just confirmed, offered back as Undo beside its words until they go (#1859).
    @Published private(set) var shelfUndo: ShelfUndo?
    struct ShelfUndo: Equatable { let ref: ThreadRef; let action: ShelfAction }
    /// Set while `feedback` only says a thing worked, so it leaves by itself and with the page; new for each confirmation.
    @Published private(set) var passing: UUID?
    private var passingShown: UUID?
    /// How long the passing confirmation stays once shown: longer when it offers Undo, so there is time to reach it.
    private var passingFor: UInt64 = 5_000_000_000
    private var feedbackExpiry: Task<Void, Never>?
    /// Answers whose own receipt the computer confirmed, as `host/thread/request`, so a Threads card can say Answered
    /// only for those. An answer whose request left without that receipt is not in here.
    @Published private(set) var confirmedAnswers: Set<String> = []
    /// Each thread's chip presses its agent hasn't confirmed yet, and the ones it refused, by `ThreadRef.id` (ADR-0166).
    @Published private(set) var threadSettingsPending: [String: PendingThreadSettings] = [:]
    /// Whether the computer confirmed this iPhone's answer to a request.
    func answerConfirmed(_ requestID: String, in ref: ThreadRef) -> Bool {
        confirmedAnswers.contains(ref.hostID + "/" + ref.threadID + "/" + requestID)
    }
    private var feedbackOperations: Set<String> = []
    /// More than one check can await the same computer; keep markers until every check returns.
    private var deliveryChecks: [String: Int] = [:]
    /// What went wrong while finding or pairing a computer.
    @Published var pairFeedback: String?
    /// Moves with every change the model publishes but one that moved only thread records (`update(_:sameCatalog:_:)`).
    /// The open thread's page and Watcher's page watch this and the records they show, through `ModelWatch`, rather than
    /// the whole model: each list push from a computer with threads at work redrew both pages, their conversations and
    /// their reply boxes, about a sixth of a second each time on a 300-thread list, while the user typed.
    private(set) var pageRevision = 0
    private var publishingRecordsOnly = false
    private var pageRevisionWatch: AnyCancellable?
    /// Unsent replies, by `ThreadRef.id`. They live in `draftStore`, which publishes on its own: only the reply box and
    /// what depends on it watch that, so a keystroke redraws the reply box, not every view that watches the model.
    let draftStore = DraftStore()
    /// Publishes only empty ↔ non-empty and 20,000-char limit transitions per reply box.
    let draftPresenceStore = DraftPresenceStore()
    var drafts: [String: String] {
        get { draftStore.text }
        set {
            draftStore.text = newValue
            if draftPresenceStore.sync(newValue) { holdingVersion += 1 }
            publishOnModelIfComparing()
        }
    }
    /// The words in the box whose draft is `key`, as its field types them: a key reads that box alone again, not every
    /// draft kept.
    func setDraft(_ text: String, forKey key: String) {
        draftStore.set(text, forKey: key)
        if draftPresenceStore.sync(key, text) { holdingVersion += 1 }
        publishOnModelIfComparing()
    }
    /// Words selected in a reply, added to the end of the draft under `key` as a reply quote, the box then focused
    /// (ADR-0129). False when the words are only white space, which adds nothing.
    @discardableResult func quoteReply(_ words: String, into key: String) -> Bool {
        guard let draft = ReplyQuote.appending(words, to: drafts[key] ?? "") else { return false }
        drafts[key] = draft
        draftStore.focus = DraftStore.Focus(key: key)
        return true
    }
    /// The open thread's history, in `detailStore`, which publishes on its own in the same way.
    let detailStore = DetailStore()
    /// Narrow open-thread metadata (`shownRef`, `hasCompactionHistory`, `runningStep`) that stays at 0 Hz during text streaming.
    let detailMetaStore = DetailMetaStore()
    /// Watcher's pages, in `watcherStore`, which publishes on its own in the same way.
    let watcherStore = WatcherStore()
    /// Narrow Watcher header/hero/dock/permission metadata that stays at 0 Hz during Watcher conversation streaming.
    let watcherMetaStore = WatcherMetaStore()
    /// The 3D models' views (the Meshy plan's ticket 7), in `models3dStore`, which publishes on its own in the same way.
    let models3dStore = Models3dStore()
    private var openDetail: ThreadDetail? {
        get { detailStore.detail }
        set { detailStore.setDetail(newValue, change: .full); publishOnModelIfComparing(); syncDetailMeta() }
    }
    private func setOpenDetail(_ next: ThreadDetail?, change: DetailChangeKind, activityChanged: Bool) {
        detailStore.setDetail(next, change: change)
        publishOnModelIfComparing()
        syncDetailMeta(activityChanged: activityChanged)
    }
    private func syncDetailMeta(activityChanged: Bool = true) {
        let shownDetail = selected.flatMap { shown(for: $0) }
        let shownRef = shownDetail != nil ? selected : nil
        let hasHistory = shownDetail.map { !$0.messages.isEmpty || $0.earlierAvailable == true } ?? false
        let runningStep: DetailMetaStore.RunningStep?
        if activityChanged {
            if let selected, let detail = detail(for: selected), let step = detail.activities?.last(where: { $0.status == "running" }) {
                let line = [step.title, step.subject].compactMap { $0 }.joined(separator: " ")
                runningStep = DetailMetaStore.RunningStep(ref: selected, line: line)
            } else {
                runningStep = nil
            }
        } else {
            runningStep = detailMetaStore.runningStep
        }
        detailMetaStore.update(shownRef: shownRef, hasCompactionHistory: hasHistory, runningStep: runningStep)
    }
    /// Why the open thread could not be read. It changes rarely, so it stays on the model. Every new revision clears it,
    /// so a revision sets it only when it holds something, and an unchanged nil publishes nothing.
    @Published private(set) var detailProblem: String?
    #if DEBUG && os(iOS)
    /// The journey that reads what a Watch press said holds it up (`--ui-watch-notice-stays`): a look at the page can take
    /// longer on a loaded simulator than the eight seconds it lasts.
    private static var watchNoticeStays: Bool { DebugFlags.watchNoticeStays }
    /// The journey that reads the line over Watcher's box holds its Codex back (`--ui-watcher-permission-unconfirmed`): a
    /// look at Watcher's page can outlast the while before Codex confirms.
    private static var watcherPermissionUnconfirmed: Bool { DebugFlags.watcherPermissionUnconfirmed }
    /// The measuring journeys' comparison (`--ui-publish-everything`): every change published on the whole model, as the
    /// app did before the draft and detail stores, and before a computer's unchanged state was left unpublished.
    private static var publishesEverything: Bool { DebugFlags.publishesEverything }
    #else
    private static let publishesEverything = false
    private static let watchNoticeStays = false
    private static let watcherPermissionUnconfirmed = false
    #endif
    /// Called after a store publishes a change. Only the comparison publishes it on the model too.
    private func publishOnModelIfComparing() {
        if Self.publishesEverything { objectWillChange.send() }
    }
    @Published private(set) var submitted: [String: String] = [:]
    /// Replies the computer took whose words haven't joined their thread's page yet, by operation ID. Each keeps its row
    /// under the conversation, as on its way, until the update that shows its words, so the row and the message swap in one
    /// step. The computer confirms a reply and adds it to the thread in separate pushes, in either order; between the two
    /// the page lost the row or showed the words twice, and a reader at its end saw it jump up and back down.
    @Published private(set) var arriving: [String: ArrivingReply] = [:]
    /// What each reply's thread showed when it was sent, by operation ID, to tell its own message from the others'.
    private var sentFrom: [String: ReplySentFrom] = [:]
    @Published private(set) var failedReplies: [String: String] = [:] { didSet { holdingVersion += 1 } }
    /// Photos in each reply box, by `PhotoBox.id`, in the order they were chosen.
    @Published private(set) var draftPhotos: [String: [DraftPhoto]] = [:] { didSet { holdingVersion += 1 } }
    /// Why the last photo chosen for a reply box wasn't added, by `PhotoBox.id`.
    @Published var photoNotices: [String: String] = [:]
    /// The photos of a reply on its way, by operation ID, and of a refused reply, by `ThreadRef.id`.
    @Published private(set) var submittedPhotos: [String: [DraftPhoto]] = [:]
    @Published private(set) var failedPhotos: [String: [DraftPhoto]] = [:]
    /// Files in each thread's reply box, by `ThreadRef.id`, in the order they were chosen (ADR-0131); and those of a reply
    /// on its way, by operation ID, and of a refused reply, by `ThreadRef.id`. Their notices are the photos'.
    @Published private(set) var draftFiles: [String: [DraftFile]] = [:] { didSet { holdingVersion += 1 } }
    /// Rises each time photos or files go into a box, from the + menu, a paste or the share sheet, so the box answers with one tap.
    @Published private(set) var attachHaptics: [String: Int] = [:]
    /// The box whose text field should have the caret next, as one a share went into. Its field takes it when it shows.
    @Published var focusRequest: String?
    /// Where a share just went, for the tabs to open it: Watcher, or a new thread. They set it back to nil.
    @Published var shareOpened: ShareDestination?
    @Published private(set) var heldShare: SharedArrival?
    private var shareDelivery: Task<Void, Never>?
    private var sharesSwept = false
    @Published private(set) var submittedFiles: [String: [DraftFile]] = [:]
    @Published private(set) var failedFiles: [String: [DraftFile]] = [:]
    /// Reply boxes, by `PhotoBox.id`, whose message is having its photos staged again before it is sent, and Watcher's
    /// until its computer answers. A second press finds it here.
    @Published private(set) var preparingSends: Set<String> = []
    /// Replies, answers and stops on their way: the computer hasn't answered yet, or says it is still
    /// carrying the command out. They read as sending, not as unconfirmed.
    /// Commands being dispatched, each with the connection generation it went out on.
    @Published private var dispatchingOperations: [String: UUID?] = [:]
    /// Who is reading each command's receipt, and over which connection. A newer connection takes over from an
    /// older one, which then stops without touching what the newer one shows.
    @Published private var receiptFollowers: [String: ReceiptFollower] = [:]
    private struct ReceiptFollower { let token: UUID; let generation: UUID? }
    /// The kinds that read as sending. A thread or project creation keeps its own sheet and its own wait.
    private static let sendingKinds: Set<String> = ["reply", "queue", "answer", "watcher-answer", "interrupt", "steer", "remove", "compact", "settle", "restore", "babysit", "stop-babysitting"]
    /// The kinds whose refusal the computer says only in its shell's error, said here as feedback.
    private static let queueActionKinds: Set<String> = ["steer", "remove", "compact", "settle", "restore", "babysit", "stop-babysitting"]
    /// A receipt the computer says is still being carried out is read again this often, this many times: about ten minutes.
    private static let receiptInterval: UInt64 = 2_000_000_000
    private static let receiptReads = 300
    private var stagingTasks: [UUID: Task<Bool, Never>] = [:]
    private var fileStagingTasks: [UUID: Task<Bool, Never>] = [:]
    /// Files are read one at a time, so several large files are never read at once.
    private var fileWork: Task<Void, Never>?
    /// Videos are made ready one at a time: each arrives, is checked and hashed, and has its frame read before the next.
    private var videoWork: Task<Void, Never>?
    /// The box each video is in, to carry its upload on when its computer is back.
    private var videoBoxes: [UUID: PhotoBox] = [:]
    /// Videos whose temporary copy is on its way, which the sweep of copies waits for.
    private var videosArriving = 0
    private var videoLoads: [UUID: VideoLoad] = [:]
    private let videoCopies = ReplyVideoCopies()
    /// The copies a box has held this run, so one whose video left the box goes at once, even while another is still arriving.
    private var heldVideoCopies: Set<URL> = []
    /// Waits out how long a video may take to arrive, from iCloud for one not on this iPhone: ten minutes.
    private let videoArrivalLimit: @Sendable () async throws -> Void
    private let readVideoFrame: @Sendable (URL) async -> VideoFrame
    let thumbnailCache: ThumbnailDiskCache
    /// Each video's frame and length, for the tiles of the videos this iPhone sent.
    let videoFrames = VideoFrames()
    /// The last upload queued for each computer, which keeps one upload for this client.
    private var uploads: [String: Task<Void, Never>] = [:]
    /// The last large request queued for each computer, which refuses a second while one is on its way.
    private var largeRequests: [String: Task<Void, Never>] = [:]
    /// Photos are prepared one at a time, so several large photos are never decoded at once.
    private var photoWork: Task<Void, Never>?
    private let preparePhoto: @Sendable (Data, String) async throws -> PreparedPhoto
    /// Waits out how long a photo's original may take to arrive, from iCloud for one not on this iPhone, before it
    /// is left out: two minutes.
    private let photoLoadLimit: @Sendable () async throws -> Void
    private var photoLoads: [UUID: PhotoLoad] = [:]
    /// Hands a sent reply's photos to whatever draws the thread, so it has them before their message arrives.
    var photosSent: (([DraftPhoto], ThreadRef) -> Void)?
    private let receiptSleep: @Sendable (UInt64) async throws -> Void
    enum AddStep { case choose, scan, machineName, confirm(ConnectLink) }
    @Published private(set) var addStep = AddStep.choose
    /// The computer step 1 of adding found, waiting for its code in step 2.
    @Published private(set) var found: FoundHost?
    /// Whether the Add computer sheet is over the tabs.
    @Published var adding = false
    @Published private(set) var creatingHostID: String?
    @Published var creationFeedback: String?
    /// The computer menu on Threads.
    @Published var show = ComputerFilter.all
    /// A thread whose alert was tapped, for the tabs to open. They set it back to nil once it is open.
    @Published var alertOpened: ThreadRef?
    /// A press on the Duo's thread rail, for the thread showing to act on: its page owns Back and its Agents sheet, and a
    /// delegated thread opened from Agents is pushed by that page, not by the tabs. Set back to nil once taken.
    @Published var railAsked: RailAsk?
    /// The delegated thread showing over the thread it came from, if one is: the unfolded rail then carries its Back.
    @Published var railNested: ThreadRef?
    /// How many sheets stand over a thread now: its request, its pull request or its Agents. On the Duo the thread's reply
    /// box steps away while one is up, so nothing beside the sheet looks like a control (Zach's pick B, November 9, 2026).
    @Published var sheetsOverThread = 0
    /// What the Threads list is searched for now, read once when the Duo unfolds from it. Not published: nothing draws it.
    var listQuery = ""

    /// A computer whose Watcher alert was tapped, for the tabs to open the Watcher tab. Set back to nil once it is open.
    @Published var watcherAlertOpened: String?
    /// The computer whose Watcher was last chosen for the Watcher tab, by its alert or the header's menu.
    @Published private var chosenWatcherHost: String?
    /// The message on its way to Watcher, by computer. It locks the box until the computer answers the send.
    var watcherSending: [String: WatcherSending] {
        get { watcherStore.sending }
        set {
            let before = watcherStore.sending
            guard newValue != before else { return }
            watcherStore.sending = newValue
            publishOnModelIfComparing()
            for hostID in Set(before.keys).union(newValue.keys) { syncWatcherMeta(for: hostID) }
        }
    }
    /// The photos of the message on its way to Watcher, by computer. Watcher's box stays locked meanwhile, so they go back
    /// in it, with the words, when Watcher refuses them or doesn't confirm them.
    var watcherSendingPhotos: [String: [DraftPhoto]] {
        get { watcherStore.sendingPhotos }
        set {
            if watcherStore.sendingPhotos.isEmpty && newValue.isEmpty { return }
            watcherStore.sendingPhotos = newValue
            publishOnModelIfComparing()
        }
    }
    var watcherSendingFiles: [String: [DraftFile]] {
        get { watcherStore.sendingFiles }
        set {
            if watcherStore.sendingFiles.isEmpty && newValue.isEmpty { return }
            watcherStore.sendingFiles = newValue
            publishOnModelIfComparing()
        }
    }
    /// Words that didn't reach Watcher, or that it didn't confirm, while newer words were in its box, by computer, oldest
    /// first. Each is offered back under the conversation, to go back in the box once it is empty. Nothing here is sent.
    var watcherSetAside: [String: [WatcherSetAside]] {
        get { watcherStore.setAside }
        set {
            guard newValue != watcherStore.setAside else { return }
            watcherStore.setAside = newValue
            publishOnModelIfComparing()
        }
    }
    /// Why each computer's Watcher page couldn't be read, until a read works.
    var watcherReadProblems: [String: String] {
        get { watcherStore.readProblems }
        set {
            let before = watcherStore.readProblems
            guard newValue != before else { return }
            watcherStore.readProblems = newValue
            publishOnModelIfComparing()
            for hostID in Set(before.keys).union(newValue.keys) { syncWatcherMeta(for: hostID) }
        }
    }
    /// A Stop all whose outcome its computer hasn't told this iPhone yet, by computer.
    private var watcherStops: [String: WatcherStopRequest] = [:]
    /// The connection each computer's Stop all receipt is being read over now.
    private var watcherStopRecoveries: [String: UUID] = [:]
    /// Computers whose Stop all is being checked or carried out.
    var watcherStopping: Set<String> {
        get { watcherStore.stopping }
        set {
            let before = watcherStore.stopping
            guard newValue != before else { return }
            watcherStore.stopping = newValue
            publishOnModelIfComparing()
            for hostID in before.symmetricDifference(newValue) { syncWatcherMeta(for: hostID) }
        }
    }
    /// Whether the Watcher tab is on screen, so its own alerts stay quiet there.
    var watcherOnScreen = false
    /// The draft IDs each computer's Watcher box sent with that Watcher hasn't been confirmed to take, with their exact
    /// words: the same words sent again go with the same ID, even after other words, so the computer can't deliver them
    /// twice. Other words get a new one.
    private var watcherDrafts: [String: WatcherDrafts] = [:]
    /// Computers whose page is being read, and ones asked to read again once that read is done.
    private var watcherReads: Set<String> = []
    private var watcherRereads: Set<String> = []
    /// Computers whose machines are being read afresh, and ones asked to read them again once that read is done (#1032).
    private var watcherMachineReads: Set<String> = []
    private var watcherMachineRereads: Set<String> = []
    /// What each computer's Watcher page held when this iPhone last read it, for Watcher's own alerts.
    private var watcherWatches: [String: WatcherWatch] = [:]
    /// Watcher's permissions, by computer, and threads' watches, by thread, being changed until their computer answers
    /// (`AppModel.permissionKey`, `AppModel.watchKey`).
    @Published private(set) var watcherManaging: Set<String> = [] {
        didSet {
            for key in oldValue.symmetricDifference(watcherManaging) {
                if key.hasPrefix("permission/") {
                    syncWatcherMeta(for: String(key.dropFirst("permission/".count)))
                } else if key.hasPrefix("composer/") {
                    syncWatcherMeta(for: String(key.dropFirst("composer/".count)))
                }
            }
        }
    }
    /// The mode just chosen for Watcher on each computer, shown on its chip while the computer takes it.
    var watcherPermissionPicks: [String: String] {
        get { watcherStore.permissionPicks }
        set {
            let before = watcherStore.permissionPicks
            guard newValue != before else { return }
            watcherStore.permissionPicks = newValue
            publishOnModelIfComparing()
            for hostID in Set(before.keys).union(newValue.keys) { syncWatcherMeta(for: hostID) }
        }
    }
    /// The model, effort or speed just chosen in Watcher's box on each computer, shown on its chip while the computer takes it.
    var watcherSettingPicks: [String: WatcherSettingPick] {
        get { watcherStore.settingPicks }
        set {
            let before = watcherStore.settingPicks
            guard newValue != before else { return }
            watcherStore.settingPicks = newValue
            publishOnModelIfComparing()
            for hostID in Set(before.keys).union(newValue.keys) { syncWatcherMeta(for: hostID) }
        }
    }
    /// What the last Watch or Stop watching press did, said with Undo for a few seconds.
    @Published private(set) var watchNotice: WatchNotice?
    /// Each pull request as this iPhone last read it while running, by computer and pull request, for the chip's dot
    /// (ADR-0102). Kept in memory only, and read again whenever its sheet opens.
    @Published private(set) var pullRequestReads: [String: PullRequestDetail] = [:]
    private var watchNoticeDismissal: Task<Void, Never>?
    /// This iPhone's own preferences: alert switches and new-thread defaults.
    var preferences = PhonePreferences()
    /// Posts local alerts. Nil until the app hands it over.
    var alerts: AlertPosting?
    /// What each computer's thread list held when this iPhone last read it, for alerts. Emptied when a connection
    /// ends, so the first list after connecting is never news.
    private var watches: [String: ThreadWatch] = [:]
    /// Whether the app is on screen now, rather than inactive or in the background.
    private var foreground = false
    private var threadSelectionGeneration = UUID()
    private let keychain: KeychainStore
    private var computerIndexAccount: String? = ComputerStore.indexAccount
    /// Finds and pairs computers; each paired computer gets its own connection.
    private let finder = HostConnection()
    private var connections: [String: HostConnection] = [:]
    private var generations: [String: UUID] = [:]
    private var connecting: Set<String> = [] { didSet { releaseConnectWaiters() } }
    /// Requests to connect a computer that was already connecting, each waiting for that attempt to end.
    private var connectWaiters: [String: [CheckedContinuation<Void, Never>]] = [:]
    private var active = false
    private var activationConnection: Task<Void, Never>?
    private var retries: [String: Task<Void, Never>] = [:]
    private var retryAttempts: [String: Int] = [:]
    /// Computers that have been online since they last gave up. A lost connection to one of them is tried again quietly,
    /// about a minute in all; a computer that never connected is tried once. A computer that gives up reads Can't reach
    /// it and waits for the user's Try again or Reconnect: coming back to the app and pulling to refresh leave it alone.
    private var wasOnline: Set<String> = []
    /// Quiet retries after a lost connection, at 1, 2, 4, 8, 16 and 30 seconds, within about a minute of the loss: a
    /// computer that doesn't answer takes ten seconds an attempt, and six of those would double it.
    private static let quietRetries = 6
    private static let quietRetryWindow: TimeInterval = 60
    /// When each computer's quiet retries began.
    private var retryingSince: [String: Date] = [:]
    private let retryJitter: @Sendable () -> Double
    private let retrySleep: @Sendable (UInt64) async throws -> Void
    private var pairGeneration = UUID()
    /// Counts the copies of the open thread taken in. A step window moved back (ADR-0194) arrives at the revision the phone
    /// already holds, so the page keys its rows on this as well as the revision: on the revision alone it kept the rows it
    /// had, and Show earlier messages showed nothing new.
    private(set) var detailVersion = 0
    private var detailReload: Task<Void, Never>?
    private var detailReloadID: UUID?
    private var detailWantedRevision = 0
    private var shellSequences: [String: Int] = [:]
    #if DEBUG && os(iOS)
    /// Simulator journeys use in-memory display data; this code is absent from Release.
    private var isUIFixture = false
    /// Background fixture tasks (streaming, Watcher ticks, delayed confirmations) cancelled on an in-process fixture reset.
    private var fixtureTasks: [Task<Void, Never>] = []
    private var fixtureStopped = false
    /// Stops background fixture tasks and clears static fixture hooks and temporary share folders before an in-process UI fixture reset.
    func stopForFixtureReset() {
        fixtureStopped = true
        detailReload?.cancel()
        shareDelivery?.cancel()
        shareDelivery = nil
        heldShare = nil
        for task in fixtureTasks { task.cancel() }
        fixtureTasks.removeAll()
        Self.fixtureNotesAnswered = nil
        try? FileManager.default.removeItem(at: Self.fixtureShareGroupFolder)
        try? FileManager.default.removeItem(at: Self.takenSharesFolder)
    }
    /// The fixture hands a thread's messages over a moment after it opens, as a computer does over the network.
    private var fixtureSlowDetail = false
    /// The reconnecting journey: a moment after a thread opens, its computer loses its connection and is tried again.
    private var fixtureReconnecting = false
    /// The pictures journeys: the laptop hands back the long thread's pictures and photos.
    private var fixturePictures = false
    private var fixtureDetails: [String: ThreadDetail] = [:]
    /// The long thread whole, under `--ui-step-window`, which Show earlier messages takes in at the same revision as the
    /// window it opened on, as a computer's `earlier-steps` answers (ADR-0194).
    private var fixtureEarlierDetails: [String: ThreadDetail] = [:]
    private var fixtureShells: [String: [String: Any]] = [:]
    /// The laptop's Watcher page in the Watcher journeys, as the laptop would send it.
    private var fixtureWatcher: [String: Any]?
    /// The iPhone benchmarks (`--bench-threads`, `Scripts/bench.sh`): the computer their frames come from, the long
    /// thread's `detail` push being built, the records the laptop's pushes were measured from, and the laptop's state.
    private var benchLaptop: String?
    private var benchTurns = 0
    private var benchLongFrame: Task<Data, Never>?
    private var benchRecords = ThreadRecordsCache()
    private var benchParts = KeptPartsCache()
    private var benchShellRevision = 0
    private var benchSequence = 1_000
    private var benchState: Data?
    /// How many records the laptop's list has, and the time they were made from.
    private var benchThreads = 0
    private var benchNow = Date()
    /// Which form of the picture thread this journey measures: full, noimages (grids whose pictures never come), nomedia
    /// (the same steps, no pictures) or nosteps (only the messages).
    private var benchPictureArm: String?
    private var benchWorkSequence = 0
    private var benchWorkStopped = false
    private var benchBackgroundStopped = false
    private func loadUIFixture() {
        isUIFixture = true
        let arguments = DebugFlags.arguments
        if arguments.contains("--reset-ui-preferences"), let bundle = Bundle.main.bundleIdentifier {
            UserDefaults.standard.removePersistentDomain(forName: bundle)
        }
        func decode<T: Decodable>(_ type: T.Type, _ object: Any) -> T {
            // Invalid fixed test data should fail loudly in the simulator, never become an empty list.
            try! JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: object))
        }
        let laptop = "11111111-1111-4111-8111-111111111111"
        let studio = "22222222-2222-4222-8222-222222222222"
        if arguments.contains("--ui-light") {
            UserDefaults.standard.set("light", forKey: PhonePreferenceKey.appearance)
        }
        // The question journey: the working thread asks a question, and the laptop lets this iPhone answer it.
        let asking = arguments.contains("--ui-question-while-reading")
        // The Watcher journeys: the laptop runs Watcher, with two workers of its own and two on the studio Mac. With
        // --ui-watcher-can-answer the laptop lets this iPhone answer; with --ui-watcher-asks Watcher itself is asking.
        let watching = arguments.contains("--ui-watcher")
        let watcherAnswers = watching && arguments.contains("--ui-watcher-can-answer")
        let watcherBox = watching && arguments.contains("--ui-watcher-box")
        // The thread settings journey: the idle Add keyboard shortcuts thread runs on a known model whose computer changes a
        // thread's settings in place, and the laptop lets this iPhone answer, so every mode can be chosen (ADR-0166).
        let settingThreads = arguments.contains("--ui-thread-settings")
        var caps: [String: Bool] = ["submit": false, "interrupt": false, "questions": false, "permissions": false, "projects": true, "threads": true]
        var answeringCaps: [String: Bool] = ["submit": false, "interrupt": false, "questions": true, "permissions": true, "projects": true, "threads": true]
        if settingThreads { caps["configureThread"] = true; answeringCaps["configureThread"] = true }
        // The small reply box's journey: this computer can stop a running turn, so the box offers Stop (ADR-0184).
        if arguments.contains("--ui-can-stop") { caps["interrupt"] = true; answeringCaps["interrupt"] = true }
        // The send journeys: a reply goes as from a computer that takes it (`deliverFixtureReply`).
        let sendJourney = arguments.contains("--ui-send-order")
        if sendJourney { caps["submit"] = true; answeringCaps["submit"] = true }
        let rows: [(String, String, String, String, Int)] = [
            ("release", "Choose the release target", "sotto", "idle", 2),
            ("iphone", "Refine the iPhone thread view", "sotto", "running", 6),
            ("wiring", "Clean up the wiring schedule", "panel", "idle", 12),
            ("shortcuts", "Add keyboard shortcuts", "sotto", "idle", 18),
            ("drives", "Compare motor drive options", "panel", "idle", 60),
            ("lighting", "Update the lighting plan", "house", "idle", 1440),
            ("settings", "Simplify the settings screen", "sotto", "idle", 2880),
            ("notes", "Organize the panel notes", "panel", "idle", 4320)
        ]
        let stamp = ISO8601DateFormatter()
        func at(_ secondsAgo: Double) -> String { stamp.string(from: Date().addingTimeInterval(-secondsAgo)) }
        var threads: [String: [[String: Any]]] = [:]
        for (id, title, project, status, minutes) in rows {
            let host = id == "lighting" ? studio : laptop
            let date = stamp.string(from: Date().addingTimeInterval(-Double(minutes * 60)))
            var row: [String: Any] = ["id": id, "hostId": host, "projectId": project, "title": title,
                "providerId": id == "release" || id == "wiring" ? "claude" : "codex", "status": status,
                "requests": [], "summary": ["lastMessageAt": date]]
            if id == "release" {
                row["requests"] = [["id": "release-target", "kind": "question",
                    "text": "Which release should I prepare?", "options": [
                        ["id": "testflight", "label": "TestFlight"], ["id": "desktop", "label": "Desktop"]]],
                    ["id": "release-permission", "kind": "permission", "text": "Allow reading the release checklist?", "options": []]]
            }
            if id == "iphone" {
                // The thread page journeys read this one: its turn's start, its worktree's Git status and a draft
                // pull request for the chips, and in the question journey a question waiting in it.
                let summary: [String: Any] = ["lastMessageAt": date, "runningTurnStartedAt": at(12 * 60)]
                row["summary"] = summary
                row["worktree"] = Self.fixtureWorktree
                if asking { row["requests"] = [Self.fixtureQuestion] }
            }
            if id == "wiring" { row["backgroundWork"] = [["type": "agent"]] }
            // The send journeys send from a thread at rest, whose turn starts with the send.
            if sendJourney && id == "iphone" { row["status"] = "idle"; row["summary"] = ["lastMessageAt": date] }
            if id == "iphone" && settingThreads { row["modelId"] = "fixture-model"; row["runtimeMode"] = "approval-required" }
            if id == "shortcuts" && settingThreads {
                // `--ui-top-effort` puts it at its model's top level, where the reply box's trace lights.
                row["modelId"] = "fixture-model"; row["reasoningEffort"] = arguments.contains("--ui-top-effort") ? "xhigh" : "high"; row["runtimeMode"] = "approval-required"
            }
            // Finished while nothing showed it, so Recent marks it until it is opened (ADR-0046).
            if id == "shortcuts" { row["finishedUnread"] = true }
            if id == "settings" || id == "notes" { row["settledAt"] = date }
            // Settled by the user rather than by age, so its long press offers Restore.
            if id == "notes" { row["workspaceSettledAt"] = date }
            threads[host, default: []].append(row)
            fixtureDetails[host + "/" + id] = decode(ThreadDetail.self, ["threadId": id, "revision": 1,
                "messages": [["id": "prompt", "role": "user", "text": title + ". Keep the changes focused."],
                    ["id": "reply", "role": "assistant", "text": "I have the context and am checking the details. The next update will summarize the changes and anything that needs your attention."]],
                "activities": [["id": "read", "sequence": 1, "kind": "command", "status": "completed", "title": "Read project notes"]]])
            // A new thread with nothing in it yet, whose reply box stays full.
            if id == "shortcuts" && arguments.contains("--ui-empty-thread") {
                fixtureDetails[host + "/" + id] = decode(ThreadDetail.self, ["threadId": id, "revision": 1, "messages": [[String: Any]](), "activities": [[String: Any]]()])
            }
        }
        if watching {
            // Watcher's two workers on the laptop: one it started, which asks which account to use, and one it sent a note.
            let login: [String: Any] = ["id": "login", "hostId": laptop, "projectId": "sotto", "title": "Fix login test", "providerId": "claude",
                "status": "running", "requests": [Self.fixtureLoginQuestion], "summary": ["lastMessageAt": at(3 * 60), "runningTurnStartedAt": at(22 * 60)]]
            let notes: [String: Any] = ["id": "notes845", "hostId": laptop, "projectId": "sotto", "title": "Babysit #845 release notes",
                "providerId": "codex", "status": "running",
                "requests": arguments.contains("--ui-watcher-two-cards") ? [Self.fixtureNotesPublish] : [[String: Any]](),
                "summary": ["lastMessageAt": at(5 * 60), "runningTurnStartedAt": at(12 * 60)]]
            threads[laptop, default: []] += [login, notes]
            fixtureDetails[laptop + "/login"] = decode(ThreadDetail.self, ["threadId": "login", "revision": 1, "messages": [
                ["id": "brief", "role": "user", "text": "The login test fails about one run in five. Find out why and make it pass every time.", "createdAt": at(22 * 60)],
                ["id": "found", "role": "assistant", "text": "Overlapping runs share one test account, so one run signs the other out. Which account should it use?", "createdAt": at(3 * 60)]]])
            fixtureDetails[laptop + "/notes845"] = decode(ThreadDetail.self, ["threadId": "notes845", "revision": 1, "messages": [
                ["id": "brief", "role": "user", "text": "Write the release notes for #845 once its checks pass.", "createdAt": at(12 * 60)]]])
        }
        // The Agents journey: the working thread's delegated threads and its provider's agents (ADR-0103).
        let agents = arguments.contains("--ui-agents")
        if agents { addFixtureAgents(to: &threads, laptop: laptop, at: at) }
        // The Owlets journeys: the laptop makes owlets and keeps four (ADR-0213), one asking to send an email.
        let owlets = arguments.contains("--ui-owlets")
        if owlets { addFixtureOwlets(to: &threads, laptop: laptop, at: at) }
        // The working thread's own conversation: a review reply in Markdown and a follow-up, with the agent's steps
        // between them by time, the last one still running.
        let conversation: [[String: Any]] = [
            ["id": "ask-review", "role": "user", "text": "Review the frosted window branch against the spec and tell me what’s off.", "createdAt": at(40 * 60)],
            ["id": "review", "role": "assistant", "text": Self.fixtureReview, "createdAt": at(36 * 60)],
            ["id": "ask-fix", "role": "user", "text": "Fix the tooltips first, then the drawer chord.", "createdAt": at(12 * 60)],
            ["id": "update", "role": "assistant", "text": "Still working through the review fixes. The tooltips are done; the drawer’s chord is next.", "createdAt": at(6 * 60)]
        ]
        let opened: [[String: String]] = [["path": "src/renderer/src/agents/TerminalDrawer.tsx", "kind": "read"]]
        let tooltips: [[String: String]] = [["path": "src/renderer/src/agents/terminalTooltips.ts", "kind": "update"]]
        let drawer: [[String: String]] = [["path": "src/renderer/src/agents/TerminalDrawer.tsx", "kind": "update"]]
        let steps: [[String: Any]] = [
            ["id": "think", "sequence": 1, "kind": "reasoning", "status": "completed", "title": "Thought for 12s", "startedAt": at(39 * 60)],
            ["id": "read-drawer", "sequence": 2, "kind": "tool", "status": "completed", "title": "Read", "changes": opened, "startedAt": at(38 * 60 + 30)],
            ["id": "edit-tooltips", "sequence": 3, "kind": "file-change", "status": "completed", "title": "Edited", "changes": tooltips, "startedAt": at(11 * 60)],
            ["id": "edit-drawer", "sequence": 4, "kind": "file-change", "status": "completed", "title": "Edited", "changes": drawer, "startedAt": at(10 * 60)],
            ["id": "typecheck", "sequence": 5, "kind": "command", "status": "completed", "title": "Ran", "command": "npm run typecheck",
             "exitCode": 0, "durationMs": 38_000, "startedAt": at(8 * 60)],
            ["id": "drawer-test", "sequence": 6, "kind": "command", "status": "running", "title": "Running",
             "command": "npm test -- tests/unit/renderer/terminalDrawer.test.ts", "startedAt": at(41)]
        ]
        fixtureDetails[laptop + "/iphone"] = decode(ThreadDetail.self, ["threadId": "iphone", "revision": 2,
            "messages": conversation, "activities": steps])
        // A long conversation of tall replies, for the journey that opens a thread and expects its end on screen at once,
        // with the turns before the latest ten not yet made.
        // With --ui-pictures, its later turns carry pictures as turns that took screenshots do, and three of its questions
        // a photo the user sent; each is read a moment after its tile asks, as from a computer.
        fixturePictures = arguments.contains("--ui-pictures")
        if arguments.contains("--ui-long-thread") {
            let (longMessages, longSteps) = Self.fixtureLongThread(at, pictures: fixturePictures)
            fixtureDetails[laptop + "/drives"] = decode(ThreadDetail.self, ["threadId": "drives", "revision": 1,
                "messages": longMessages, "activities": longSteps])
            // With --ui-step-window it opens on a step window of its newest ten turns, with thirty steps above it.
            if arguments.contains("--ui-step-window") {
                fixtureEarlierDetails[laptop + "/drives"] = fixtureDetails[laptop + "/drives"]
                let start = longMessages.firstIndex { ($0["id"] as? String) == "ask-30" } ?? 0
                let windowSteps = longSteps.filter { ($0["sequence"] as? Int ?? 0) > 30 }
                fixtureDetails[laptop + "/drives"] = decode(ThreadDetail.self, ["threadId": "drives", "revision": 1,
                    "messages": Array(longMessages[start...]), "activities": windowSteps,
                    "earlierAvailable": true, "earlierSteps": longSteps.count - windowSteps.count])
            }
        }
        fixtureSlowDetail = arguments.contains("--ui-slow-detail")
        fixtureReconnecting = arguments.contains("--ui-reconnecting")
        // Watcher's model offers all four modes in the Watcher journeys, as Codex does.
        let modes: [String] = watching ? WatcherPermissions.modes : ["approval-required", "full-access"]
        for (host, name) in [(laptop, "Laptop"), (studio, "Studio Mac")] {
            let answers = (asking || watcherAnswers || settingThreads) && host == laptop
            let hostCaps = answers ? answeringCaps : caps
            let pairing = decode(Pairing.self, ["v": 1, "hostId": host, "clientId": "ui-fixture", "token": "not-a-credential"])
            computers.append(SavedComputer(address: "https://fixture.invalid.ts.net", pairing: pairing, reportedName: name))
            let shellObject: [String: Any] = ["hostId": host, "host": ["hostId": host, "name": name,
                "threads": threads[host] ?? [], "projects": [["id": "sotto", "title": "Sotto", "path": "D:\\Talk to Text Application"],
                    ["id": "panel", "title": "Panel tools", "path": "D:\\Engineering\\Panel tools"], ["id": "house", "title": "House", "path": "D:\\House"]]
                    + (owlets && host == laptop ? Self.fixtureOwletProjects : []),
                "models": settingThreads ? Self.fixtureSettingModels(modes) : [["id": "fixture-model", "name": "GPT-6.1 Sol", "provider": "Codex", "providerId": "codex", "ready": true,
                    "reasoningEfforts": ["low", "medium", "high"], "defaultReasoningEffort": "high", "runtimeModes": modes]]
                    // Watcher's box lists another provider Watcher runs on, whose model starts a new Watcher, with an older
                    // model of its line that the settings sheet keeps under Legacy (ADR-0171).
                    + (watcherBox ? [["id": "fixture-opus", "name": "Opus 5.5", "provider": "Claude Code", "providerId": "claude", "ready": true,
                                      "reasoningEfforts": ["low", "high"], "defaultReasoningEffort": "high", "runtimeModes": modes],
                                     ["id": "fixture-opus-5", "name": "Opus 5", "provider": "Claude Code", "providerId": "claude", "ready": true,
                                      "reasoningEfforts": ["low", "high"], "defaultReasoningEffort": "high", "runtimeModes": modes, "legacy": true]] : []) as [[String: Any]],
                "providers": [["id": "codex", "connection": "connected", "capabilities": hostCaps]], "capabilities": hostCaps]]
            fixtureShells[host] = shellObject
            let shell = decode(Shell.self, shellObject)
            var features = ["host-folders"]
            if watching && host == laptop { features += [Self.watcherFeature, Self.watcherStopFeature, Self.watcherManageFeature, Self.watcherComposerFeature] }
            // The pull request journey: the laptop is an Owl computer that offers the pull request sheet and babysitting.
            if arguments.contains("--ui-pull-request") && host == laptop { features += [Self.pullRequestViewFeature, Self.babysitFeature] }
            if agents && host == laptop { features += [AgentsRoster.feature, "subagents", "failure-seen"] }
            // The paste and share journeys: the laptop keeps files, for a thread and for Watcher.
            if arguments.contains("--ui-files") && host == laptop { features += [FileLimits.stagingFeature, WatcherWire.filesFeature] }
            if fixturePictures && host == laptop { features += [Photos.threadMediaFeature] }
            if owlets && host == laptop { features += [Owlets.feature] }
            live[host] = Live(status: host == laptop ? .online : .unreachable, shell: shell, mayAnswer: answers, features: features)
        }
        // The share journey: a link and a PDF wait in the inbox, as the share extension leaves them.
        if arguments.contains("--ui-shared"), let container = shareContainer {
            let share = ShareInbox.folder(in: container).appendingPathComponent(UUID().uuidString, isDirectory: true)
            try? FileManager.default.createDirectory(at: share, withIntermediateDirectories: true)
            try? Data("%PDF-1.4\n%%EOF\n".utf8).write(to: share.appendingPathComponent("Quarterly report.pdf"))
            try? ShareInbox.write(.init(words: "https://example.com/release-notes", files: ["Quarterly report.pdf"], sharedAt: Date()), to: share)
        }
        if watching {
            var page = Self.fixtureWatcherPage(laptop: laptop, studio: studio, mayAnswer: watcherAnswers,
                                               asks: arguments.contains("--ui-watcher-asks"),
                                               reasoned: !arguments.contains("--ui-watcher-no-reason"), at: at)
            // With --ui-watcher-keeps-writing, Fix login test's question arrives while Watcher writes, and Watcher goes on
            // writing above it (#1277). With --ui-watcher-two-cards too, Babysit #845 release notes asks for a permission
            // under it, which the laptop answers when the journey says so.
            let keepsWriting = arguments.contains("--ui-watcher-keeps-writing")
            var waiting = page["needsYou"]
            if keepsWriting, arguments.contains("--ui-watcher-two-cards"), let cards = waiting as? [[String: Any]] {
                waiting = cards + [Self.fixtureNotesPermission(laptop: laptop, mayAnswer: watcherAnswers)]
            }
            if keepsWriting { page["needsYou"] = [[String: Any]]() }
            // Watcher's box: New Watcher can start one, and nothing is handed over yet. With --ui-watcher-turn, Watcher's
            // own turn runs, so its box offers Stop and New Watcher waits for it.
            page["newWatcher"] = "available"; page["handoverOffered"] = false; page["replaced"] = false
            if arguments.contains("--ui-watcher-turn"), var current = page["current"] as? [String: Any] {
                current["status"] = "running"; page["current"] = current; page["newWatcher"] = "busy"
            }
            // With --ui-watcher-nothing-waits, no card waits on the user, so the page ends on Watcher's working line.
            if arguments.contains("--ui-watcher-nothing-waits") { page["needsYou"] = [[String: Any]]() }
            // The send journeys' Watcher can be at rest, starting a turn with the send.
            if arguments.contains("--ui-send-watcher-idle") {
                page["working"] = false
                if var current = page["current"] as? [String: Any] { current["status"] = "idle"; page["current"] = current }
            }
            fixtureWatcher = page
            showWatcher(decode(WatcherPage.self, page), on: laptop)
            if keepsWriting { keepFixtureWatcherWriting(on: laptop, then: waiting) }
            if arguments.contains("--ui-watcher-two-cards") { answerFixtureNotesWhenAsked(on: laptop) }
        }
        storageReady = true
        // Words already in the box with no keyboard up, as the mic leaves them.
        if let at = arguments.firstIndex(of: "--ui-send-draft"), arguments.indices.contains(at + 1) {
            for id in rows.map(\.0) { drafts[laptop + "/" + id] = arguments[at + 1] }
            drafts[watcherDraftKey(laptop)] = arguments[at + 1]
        }
        if arguments.contains("--bench-threads") { startBench(laptop: laptop, arguments: arguments) }
        if arguments.contains("--ui-streaming") {
            // In the pictures journeys the long thread's last reply grows instead of the working thread's update.
            if fixturePictures { streamFixture(host: laptop, threadID: "drives", messageID: "reply-39") } else { streamFixture(host: laptop) }
        }
        if arguments.contains("--ui-feedback-request-gone") { feedback = Self.requestNoLongerWaiting }
        if arguments.contains("--ui-feedback-markers-unreadable") { feedback = Self.markersUnreadable }
        if arguments.contains("--ui-feedback-computer-unreadable") { feedback = String(localized: "Recovered the saved computer list.") + " " + Self.pairingWarning(1) }
    }
    /// The fixture's owlets (ADR-0213), each in a folder of its own: Tawny asks to send an email, Scops finished while nothing
    /// showed it, Elf ran yesterday and Barn has never run.
    private static let fixtureOwletRows: [(id: String, name: String, role: String, provider: String, minutes: Int?)] = [
        ("owlet-tawny", "Tawny", "Keeps my inbox", "claude", 3),
        ("owlet-scops", "Scops", "Repo upkeep", "codex", 20),
        ("owlet-elf", "Elf", "Morning brief", "claude", 1440),
        ("owlet-barn", "Barn", "Receipts", "codex", nil)
    ]
    private static var fixtureOwletProjects: [[String: Any]] {
        fixtureOwletRows.map { ["id": $0.id + "-folder", "title": $0.name, "path": "C:\\Users\\zach\\AppData\\Roaming\\sotto\\owlets\\" + $0.name] }
    }
    private func addFixtureOwlets(to threads: inout [String: [[String: Any]]], laptop: String, at: (Double) -> String) {
        for owlet in Self.fixtureOwletRows {
            var row: [String: Any] = ["id": owlet.id, "hostId": laptop, "projectId": owlet.id + "-folder", "title": owlet.name,
                "providerId": owlet.provider, "modelId": "fixture-model", "status": "idle", "requests": [[String: Any]](),
                "owlet": ["name": owlet.name, "role": owlet.role], "nativeSessionStarted": owlet.minutes != nil]
            if let minutes = owlet.minutes { row["summary"] = ["lastMessageAt": at(Double(minutes * 60))] }
            if owlet.id == "owlet-tawny" {
                row["requests"] = [["id": "tawny-send", "kind": "permission", "text": "Wants to send an email to Dana Lee: “Thursday works, see you at 2.”",
                                    "options": [[String: Any]]()]]
            }
            if owlet.id == "owlet-scops" { row["finishedUnread"] = true }
            threads[laptop, default: []].append(row)
            let messages: [[String: Any]] = owlet.minutes == nil ? [] : owlet.id == "owlet-tawny" ? [
                ["id": "ask", "role": "user", "text": "Anything from Dana that needs an answer today?", "createdAt": at(Double(6 * 60))],
                ["id": "found", "role": "assistant", "text": "One: she asks whether Thursday still works. I drafted a short yes and asked to send it.", "createdAt": at(Double(3 * 60))]
            ] : [
                ["id": "ask", "role": "user", "text": owlet.id == "owlet-scops" ? "Bump the dev dependencies that have patch releases." : "Write today’s brief.", "createdAt": at(Double((owlet.minutes ?? 0) * 60 + 300))],
                ["id": "done", "role": "assistant", "text": owlet.id == "owlet-scops" ? "Bumped three dev dependencies. Typecheck and the unit tests pass." : "Today’s brief is in brief.md: two meetings, one review due.", "createdAt": at(Double((owlet.minutes ?? 0) * 60))]
            ]
            // Invalid fixed test data should fail loudly in the simulator, never become an empty thread.
            fixtureDetails[laptop + "/" + owlet.id] = try! JSONDecoder().decode(ThreadDetail.self, from: JSONSerialization.data(withJSONObject:
                ["threadId": owlet.id, "revision": 1, "messages": messages, "activities": [[String: Any]]()] as [String: Any]))
        }
    }
    /// A reply going as from a computer: it is on its way for a moment, then the thread's update holds it and the computer's
    /// list confirms it, in the order `--ui-send-order` names (`message-first`, `confirm-first` or `together`), as the two
    /// are separate pushes. The thread works, and a moment later a step and the answer arrive and it rests.
    private func deliverFixtureReply(_ text: String, operation: PendingOperation) async {
        let arguments = DebugFlags.arguments
        let order = arguments.firstIndex(of: "--ui-send-order").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil } ?? "message-first"
        let ref = ThreadRef(hostID: operation.hostID, threadID: operation.threadID)
        dispatchingOperations[operation.id] = .some(nil)
        SendWatch.mark("marker-kept")
        func stamp() -> String { ISO8601DateFormatter().string(from: Date()) }
        func apply(messages: [[String: Any]] = [], activities: [[String: Any]] = []) {
            guard selected == ref, let detail = openDetail else { return }
            let delta: [String: Any] = ["threadId": ref.threadID, "baseRevision": detail.revision, "revision": detail.revision + 1,
                                        "messageDeltas": messages.map { ["message": $0] }, "activityDeltas": activities.map { ["record": $0] }]
            guard let change = try? JSONDecoder().decode(ThreadDetailDelta.self, from: JSONSerialization.data(withJSONObject: delta)),
                  let next = detail.applying(change) else { return }
            openDetail = next; detailVersion += 1
        }
        func setStatus(_ status: String) {
            guard var root = fixtureShells[ref.hostID], var host = root["host"] as? [String: Any], var threads = host["threads"] as? [[String: Any]],
                  let index = threads.firstIndex(where: { ($0["id"] as? String) == ref.threadID }) else { return }
            threads[index]["status"] = status
            host["threads"] = threads; root["host"] = host
            guard let shell = try? JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: root)) else { return }
            fixtureShells[ref.hostID] = root
            update(ref.hostID) { $0.shell = shell }
        }
        func joined() { SendWatch.mark("message-joined"); apply(messages: [["id": "sent-" + operation.id, "role": "user", "text": text, "createdAt": stamp()]]) }
        func confirmed() {
            SendWatch.mark("confirmed")
            dispatchingOperations[operation.id] = nil
            try? forgetDelivered(operation)
            setStatus("running")
        }
        try? await Task.sleep(nanoseconds: 300_000_000)
        guard !fixtureStopped else { return }
        switch order {
        case "confirm-first": confirmed(); try? await Task.sleep(nanoseconds: 150_000_000); guard !fixtureStopped else { return }; joined()
        case "together": joined(); confirmed()
        default: joined(); try? await Task.sleep(nanoseconds: 150_000_000); guard !fixtureStopped else { return }; confirmed()
        }
        try? await Task.sleep(nanoseconds: 900_000_000)
        guard !fixtureStopped else { return }
        SendWatch.mark("step")
        apply(activities: [["id": "sent-step-" + operation.id, "sequence": 900_000, "kind": "command", "status": "completed", "title": "Read project notes", "startedAt": stamp()]])
        try? await Task.sleep(nanoseconds: 700_000_000)
        guard !fixtureStopped else { return }
        SendWatch.mark("answer")
        apply(messages: [["id": "answer-" + operation.id, "role": "assistant", "text": "Done. The notes say nothing has changed since the last pass, so there is nothing more to do here.", "createdAt": stamp()]])
        setStatus("idle")
    }
    /// The streaming journeys: the working thread's update grows by a word every 50 milliseconds, as often as a computer
    /// sends, and each time the computer's thread list comes again unchanged, as it does while a thread streams.
    private func streamFixture(host: String, threadID: String = "iphone", messageID: String = "update") {
        guard let object = fixtureShells[host],
              let shell = try? JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: object)) else { return }
        let ref = ThreadRef(hostID: host, threadID: threadID)
        let words = "The drawer’s chord is next, then the tests run again and the branch is ready for review.".split(separator: " ")
        let task = Task { [weak self] in
            var sequence = 0
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 50_000_000)
                guard !Task.isCancelled, let self else { return }
                sequence += 1
                push(.shell(shell), from: host, sequence: sequence)
                guard selected == ref, let detail = openDetail else { continue }
                let delta: [String: Any] = ["threadId": ref.threadID, "baseRevision": detail.revision, "revision": detail.revision + 1,
                                            "messageDeltas": [["id": messageID, "appendText": " " + String(words[sequence % words.count])]],
                                            "activityDeltas": [[String: Any]]()]
                guard let change = try? JSONDecoder().decode(ThreadDetailDelta.self, from: JSONSerialization.data(withJSONObject: delta)),
                      detailStore.applyDelta(change, change: .appendedLastMessage(threadID: ref.threadID, messageID: messageID)) else { continue }
                publishOnModelIfComparing()
                syncDetailMeta(activityChanged: false)
                detailVersion += 1
            }
        }
        fixtureTasks.append(task)
    }
    /// The iPhone benchmarks' computer (`docs/perf/2026-10-31-iphone-benchmarks.md`). The laptop's list becomes
    /// `--bench-threads` records and a long thread of `--bench-turns` turns, sent as wire bytes the way a host that
    /// offers `changed-thread-records` sends them, and read as `HostConnection` reads them: decoded off the main actor,
    /// the records put back, then `push`, the path every computer's update takes.
    private func startBench(laptop: String, arguments: [String]) {
        func number(_ name: String) -> Int? {
            guard let index = arguments.firstIndex(of: name), arguments.indices.contains(index + 1) else { return nil }
            return Int(arguments[index + 1])
        }
        guard let threads = number("--bench-threads"), var state = fixtureShells[laptop] else { return }
        let turns = number("--bench-turns") ?? 200
        var host = state["host"] as? [String: Any] ?? [:]
        host["threads"] = [Any]()
        state["host"] = host
        guard let stateData = try? JSONSerialization.data(withJSONObject: state) else { return }
        BenchProbe.enabled = true
        benchLaptop = laptop; benchTurns = turns; benchState = stateData
        // As on a live connection, so the laptop's pushes are taken, not set aside as a finished connection's.
        generations[laptop] = UUID()
        let journey = arguments.firstIndex(of: "--bench-journey").flatMap { arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }
        BenchDriver.start(model: self, chunks: number("--bench-chunks") ?? 200, journey: journey ?? "all",
                          long: ThreadRef(hostID: laptop, threadID: BenchWire.longThreadID))
        let now = Date()
        benchThreads = threads; benchNow = now
        // With --bench-watcher-turns (and --ui-watcher), Watcher's conversation holds that many earlier turns before the
        // fixture's own, as a Watcher that has run all day does (the typing journey).
        if let watcherTurns = number("--bench-watcher-turns"), watcherTurns > 0 {
            changeFixtureWatcher(on: laptop) { page in
                guard var conversation = page["conversation"] as? [String: Any] else { return }
                let earlier: [[String: Any]] = BenchWire.watcherTurns(count: watcherTurns).map {
                    ["id": $0.id, "role": $0.role, "text": $0.text, "createdAt": BenchWire.stamp(now, $0.secondsAgo)]
                }
                conversation["messages"] = earlier + (conversation["messages"] as? [[String: Any]] ?? [])
                conversation["revision"] = (conversation["revision"] as? Int ?? 0) + 1
                page["conversation"] = conversation
            }
        }
        benchLongFrame = Task.detached(priority: .userInitiated) { BenchWire.longDetailFrame(turns: turns, now: now) }
        // With --bench-pictures, the picture thread's shape in place of the long thread, as one `detail` push.
        if let arm = arguments.firstIndex(of: "--bench-pictures").flatMap({ arguments.indices.contains($0 + 1) ? arguments[$0 + 1] : nil }) {
            benchPictureArm = arm
            BenchProbe.count("fixture.imageBytes", by: Self.benchShot.count)
            _ = Self.benchShotURL
            let (runMessages, runSteps) = Self.fixturePictureRuns({ BenchWire.stamp(now, $0) }, media: arm == "full" || arm == "noimages", steps: arm != "nosteps")
            let detail: [String: Any] = ["threadId": BenchWire.longThreadID, "revision": 1, "earlierAvailable": false, "messages": runMessages, "activities": runSteps]
            let frame: [String: Any] = ["v": 1, "event": "detail", "threadId": BenchWire.longThreadID, "detail": detail]
            let data = (try? JSONSerialization.data(withJSONObject: frame)) ?? Data()
            BenchProbe.count("fixture.detailBytes", by: data.count)
            benchLongFrame = Task { data }
        }
        Task { [weak self] in
            let records = await Task.detached(priority: .userInitiated) { BenchWire.threadRecords(count: threads, hostID: laptop, now: now) }.value
            guard let self else { return }
            benchShellRevision = 1
            await benchDeliver(BenchWire.shellFrame(state: stateData, revision: 1, base: nil, changed: records), kind: "shell-full")
            BenchDriver.listApplied()
        }
    }
    /// One frame from the benchmarks' computer, read as `HostConnection.receive` reads it, with its bytes and its time
    /// to decode and to apply counted by kind.
    private func benchDeliver(_ data: Data, kind: String) async {
        guard let laptop = benchLaptop else { return }
        BenchProbe.count("frames." + kind)
        BenchProbe.count("bytes." + kind, by: data.count)
        let read = DispatchTime.now().uptimeNanoseconds
        guard var frame = try? await Wire.readFrame(data) else { BenchProbe.count("frames.unreadable"); return }
        let applied = DispatchTime.now().uptimeNanoseconds
        BenchProbe.record("decode." + kind, nanoseconds: Int(applied - read))
        if case .shell(let shell) = frame {
            guard let parts = benchParts.whole(shell), let whole = benchRecords.whole(parts) else { BenchProbe.count("frames.unplaced"); return }
            frame = .shell(whole)
        }
        benchSequence += 1
        push(frame, from: laptop, sequence: benchSequence)
        BenchProbe.record("apply." + kind, nanoseconds: Int(DispatchTime.now().uptimeNanoseconds - applied))
    }
    /// A working thread's steps: one every half second, a picture every fourth where this form has pictures, each followed
    /// by a shell push listing the thread's record. `done` is called after the last, or once `benchStopWork` is.
    func benchStopWork() { benchWorkStopped = true }
    func benchWork(updates: Int, done: @escaping @MainActor () -> Void) {
        guard let laptop = benchLaptop, let state = benchState else { done(); return }
        let ref = ThreadRef(hostID: laptop, threadID: BenchWire.longThreadID)
        let pictures = benchPictureArm == "full" || benchPictureArm == "noimages"
        benchWorkStopped = false
        Task { [weak self] in
            for _ in 0..<max(1, updates) {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard let self, !benchWorkStopped, selected == ref, let detail = openDetail else { break }
                benchWorkSequence += 1
                let sequence = benchWorkSequence
                var record: [String: Any] = ["id": "live-\(sequence)", "sequence": 100_000 + sequence, "kind": "tool", "status": "completed", "title": "Ran",
                                             "command": "node shoot.js --live \(sequence)", "exitCode": 0, "durationMs": 1_000,
                                             "startedAt": BenchWire.stamp(Date(), 1)]
                if pictures, sequence % 4 == 0 {
                    record["media"] = [["id": "shot", "kind": "image", "mimeType": "image/png", "width": 1600, "height": 1000, "name": "live-\(sequence).png",
                                        "source": "tool-result", "sizeBytes": 192_000]]
                }
                let delta: [String: Any] = ["threadId": BenchWire.longThreadID, "baseRevision": detail.revision, "revision": detail.revision + 1,
                                            "messageDeltas": [[String: Any]](), "activityDeltas": [["record": record]]]
                let frame: [String: Any] = ["v": 1, "event": "detail-delta", "threadId": BenchWire.longThreadID, "delta": delta]
                await benchDeliver((try? JSONSerialization.data(withJSONObject: frame)) ?? Data(), kind: "delta")
                let shell = BenchWire.longThreadRecord(hostID: laptop, now: Date())
                await benchDeliver(BenchWire.shellFrame(state: state, revision: benchShellRevision + 1, base: benchShellRevision, changed: [shell]), kind: "shell")
                benchShellRevision += 1
            }
            done()
        }
    }
    /// Streams `chunks` words into the long thread's last reply, one every 50 ms as a computer sends them, each a
    /// `detail-delta` push; every fifth is followed by a shell push listing only the long thread's record, and every
    /// twentieth finishes a step and starts another. `done` is called after the last, or once the thread is closed. With
    /// `hostSized`, the shell pushes are what a running host sends a phone (#2390, #2595): the first carries the parts the
    /// phone reads whole (`BenchWire.hostSizedState`), and each after it names them and every other part kept
    /// (`BenchWire.keptState`, `kept-parts`), made before the first word. Those are counted as `shell-whole` and
    /// `shell-kept`, so each kind's average is over pushes of one size (#2615).
    func benchStream(chunks: Int, hostSized: Bool = false, done: @escaping @MainActor () -> Void) {
        guard let laptop = benchLaptop, let small = benchState else { done(); return }
        let ref = ThreadRef(hostID: laptop, threadID: BenchWire.longThreadID)
        let steps = BenchWire.streamStepSequence(turns: benchTurns)
        Task { [weak self] in
            let now = Date()
            var state = small, kept: Data? = nil
            if hostSized {
                state = await Task.detached(priority: .userInitiated) { BenchWire.hostSizedState(small, now: now) }.value
                kept = await Task.detached(priority: .userInitiated) { [state] in BenchWire.keptState(state) }.value
            }
            var sentWhole = false
            for chunk in 1...max(1, chunks) {
                try? await Task.sleep(nanoseconds: 50_000_000)
                guard let self, selected == ref, let detail = openDetail else { break }
                await benchDeliver(BenchWire.deltaFrame(chunk: chunk, revision: detail.revision, firstSequence: steps, now: now), kind: "delta")
                if chunk % 5 == 0 {
                    let record = BenchWire.longThreadRecord(hostID: laptop, now: Date())
                    let pushed = sentWhole ? (kept ?? state) : state, kind = !hostSized ? "shell" : sentWhole ? "shell-kept" : "shell-whole"
                    await benchDeliver(BenchWire.shellFrame(state: pushed, revision: benchShellRevision + 1, base: benchShellRevision, changed: [record]), kind: kind)
                    benchShellRevision += 1
                    sentWhole = true
                }
            }
            done()
        }
    }
    /// One list push that settles every thread the laptop's list shows working but the long one, so the long thread is
    /// the only one working (`idle-list`, #2400).
    func benchSettleOthers() async {
        guard let laptop = benchLaptop, let state = benchState else { return }
        let settled = BenchWire.othersSettled(count: benchThreads, hostID: laptop, now: benchNow)
        await benchDeliver(BenchWire.shellFrame(state: state, revision: benchShellRevision + 1, base: benchShellRevision, changed: settled), kind: "shell")
        benchShellRevision += 1
    }
    /// The long thread's turn ends as a host ends one: a `detail-delta` that finishes every step still running, then a
    /// list push with its record settled, so its page shows no working line, running step or breathing light
    /// (`idle-thread`, #2400).
    func benchEndTurn() async {
        guard let laptop = benchLaptop, let state = benchState else { return }
        let ref = ThreadRef(hostID: laptop, threadID: BenchWire.longThreadID)
        if selected == ref, let detail = openDetail {
            let running = (detail.activities ?? []).filter { $0.status == "running" }
            if !running.isEmpty {
                await benchDeliver(BenchWire.endTurnFrame(finishing: running, revision: detail.revision, now: Date()), kind: "delta")
            }
        }
        let record = BenchWire.longThreadRecord(hostID: laptop, now: Date(), running: false)
        await benchDeliver(BenchWire.shellFrame(state: state, revision: benchShellRevision + 1, base: benchShellRevision, changed: [record]), kind: "shell")
        benchShellRevision += 1
    }
    /// The typing journey's background (`--bench-journey typing`): until `benchStopBackground`, a list push every `interval`
    /// seconds that moves one of the other threads the list shows working, as a computer with several threads at work
    /// sends them while the user types somewhere else.
    func benchOthersWorking(every interval: Double) {
        guard let laptop = benchLaptop, let state = benchState else { return }
        let working = BenchWire.othersWorking(count: benchThreads)
        guard !working.isEmpty else { return }
        benchBackgroundStopped = false
        Task { [weak self] in
            var turn = 0
            while true {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard let self, !benchBackgroundStopped else { return }
                let record = BenchWire.workingRecord(index: working[turn % working.count], hostID: laptop, now: Date())
                turn += 1
                await benchDeliver(BenchWire.shellFrame(state: state, revision: benchShellRevision + 1, base: benchShellRevision, changed: [record]), kind: "shell")
                benchShellRevision += 1
            }
        }
    }
    /// The typing journey's Watcher at work: until `benchStopBackground`, every `interval` seconds Watcher's newest answer
    /// grows by a sentence, and its page comes as a computer that runs Watcher sends it, in a shell push listing no thread
    /// records, made off the main actor and read by `benchDeliver` as every other frame is.
    func benchWatcherWriting(every interval: Double) {
        guard let laptop = benchLaptop, let state = benchState, fixtureWatcher != nil else { return }
        benchBackgroundStopped = false
        let id = "bench-watcher-writing-" + UUID().uuidString
        appendFixtureWatcherMessage(["id": id, "role": "assistant", "createdAt": BenchWire.stamp(Date(), 0), "text": "Checking the threads I watch."], on: laptop)
        Task { [weak self] in
            var tick = 0
            while true {
                try? await Task.sleep(nanoseconds: UInt64(interval * 1_000_000_000))
                guard let self, !benchBackgroundStopped, var page = fixtureWatcher,
                      var conversation = page["conversation"] as? [String: Any],
                      var messages = conversation["messages"] as? [[String: Any]],
                      let index = messages.lastIndex(where: { $0["id"] as? String == id }) else { return }
                tick += 1
                messages[index]["text"] = (messages[index]["text"] as? String ?? "") + " Still waiting on #\(845 + tick % 7)’s checks."
                conversation["messages"] = messages
                conversation["revision"] = (conversation["revision"] as? Int ?? 0) + 1
                page["conversation"] = conversation
                page["observedAt"] = BenchWire.stamp(Date(), 0)
                fixtureWatcher = page
                let sent = BenchPage(value: page)
                let withWatcher = await Task.detached(priority: .userInitiated) { () -> Data? in
                    guard var shell = (try? JSONSerialization.jsonObject(with: state)) as? [String: Any] else { return nil }
                    shell["watcher"] = sent.value
                    return try? JSONSerialization.data(withJSONObject: shell)
                }.value
                guard let withWatcher, !benchBackgroundStopped else { return }
                await benchDeliver(BenchWire.shellFrame(state: withWatcher, revision: benchShellRevision + 1, base: benchShellRevision, changed: []), kind: "shell-watcher")
                benchShellRevision += 1
            }
        }
    }
    func benchStopBackground() { benchBackgroundStopped = true }
    /// The fixture's Watcher page, handed to the task that writes it as a shell push; nothing changes it there.
    private struct BenchPage: @unchecked Sendable { let value: [String: Any] }
    /// Twelve turns of a question and a long Markdown reply, a command between each, and a last step after the final reply.
    /// With `pictures`, the last fourteen turns' commands each hand back two screenshots, so pictures sit both in the latest
    /// turns and in the turns before them, and three questions carry a photo the user sent.
    private static func fixtureLongThread(_ at: (Double) -> String, pictures: Bool = false) -> ([[String: Any]], [[String: Any]]) {
        var messages: [[String: Any]] = []
        var steps: [[String: Any]] = []
        let turns = 40
        for turn in 0..<turns {
            let base = Double(turns - turn) * 600
            var ask: [String: Any] = ["id": "ask-\(turn)", "role": "user", "createdAt": at(base),
                                      "text": "Compare drive option \(turn + 1) with the last one, and say what changes for the panel."]
            if pictures && [28, 33, 37].contains(turn) {
                ask["attachments"] = [["id": "panel-photo-\(turn)", "name": "Panel \(turn + 1).jpg", "mimeType": "image/jpeg",
                                       "sizeBytes": 240_000, "preview": ["available": true]]]
            }
            messages.append(ask)
            var check: [String: Any] = ["id": "check-\(turn)", "sequence": turn + 1, "kind": "command", "status": "completed", "title": "Ran",
                                        "command": "python compare_drives.py --option \(turn + 1)", "exitCode": 0, "durationMs": 4_000, "startedAt": at(base - 60)]
            if pictures && turn >= turns - 14 {
                check["media"] = (1...2).map { shot -> [String: Any] in
                    ["id": "shot-\(shot)", "kind": "image", "mimeType": "image/png", "width": Self.fixtureScreenshotSize.width,
                     "height": Self.fixtureScreenshotSize.height, "name": "drive-\(turn + 1)-\(shot).png", "source": "tool-result",
                     "sizeBytes": 60_000]
                }
            }
            steps.append(check)
            let lead = turn == turns - 1 ? "Final comparison: the second drive wins." : "Option \(turn + 1) against the last one."
            let bullets: [String] = (0..<(3 + turn % 4)).map { point in
                "- **Point \(point + 1):** the drive's rated current, its cooling and the cable run all change, so the breaker and the conduit fill need checking again before anything is ordered."
            }
            let text = "**\(lead)**\n" + bullets.joined(separator: "\n")
                + "\n\n1. Check the breaker.\n2. Check the conduit fill.\n\n```sh\npython compare_drives.py --option \(turn + 1) --report\n```"
            messages.append(["id": "reply-\(turn)", "role": "assistant", "createdAt": at(base - 120), "text": text])
        }
        steps.append(["id": "long-final", "sequence": turns + 1, "kind": "command", "status": "completed", "title": "Ran",
                      "command": "python summarize_drives.py", "exitCode": 0, "durationMs": 2_000, "startedAt": at(30)])
        return (messages, steps)
    }
    /// The shape of the thread that showed a page jumping under its reader, November 4, 2026: "steps:pictures" for a run,
    /// "u" or "a" and a length for a message, with the lengths and counts as they were and none of its words. It ends on
    /// a run of forty pictures, the size of run it has when work goes on past a turn's end.
    private static func fixturePictureRuns(_ at: (Double) -> String, media: Bool = true, steps wantsSteps: Bool = true) -> ([[String: Any]], [[String: Any]]) {
        let shape = "24:0 u7570 10:0 u264 18:0 a1035 142:6 a264 53:29 a171 30:0 a1013 52:1 u3277 5:1 a1180 6:0 a138 53:27 a107 10:4 a275 15:0 a83 35:17 a107 4:0 a134 19:2 a109 14:3 a144 2:0 a58 22:5 a116 80:76 a130 83:23 a1397 320:34 a99 75:6 a131 60:16 a86 45:7 a55 10:0 a94 10:6 u65 3:0 a2717 13:0 a70 15:0 a84 19:1 a88 17:4 a126 13:0 a86 47:7 a90 60:40"
        let sentence = "The page at this width keeps its rhythm, and the next pass tightens the spacing of the list. "
        var messages: [[String: Any]] = []
        var steps: [[String: Any]] = []
        var clock = 8_000.0
        for (index, part) in shape.split(separator: " ").enumerated() {
            if let role = part.first, role == "u" || role == "a" {
                let length = Int(part.dropFirst()) ?? 80
                let text = String(String(repeating: sentence, count: length / sentence.count + 1).prefix(length))
                messages.append(["id": "run-message-\(index)", "role": role == "u" ? "user" : "assistant", "createdAt": at(clock), "text": text])
                clock -= 5
                continue
            }
            let counts = part.split(separator: ":").compactMap { Int($0) }
            if !wantsSteps { continue }
            for step in 0..<counts[0] {
                var record: [String: Any] = ["id": "run-\(index)-\(step)", "sequence": steps.count + 1, "kind": step < counts[1] ? "tool" : "command", "status": "completed",
                                             "title": "Ran", "command": "node shoot.js --page \(step)", "exitCode": 0, "durationMs": 1_000, "startedAt": at(clock)]
                if media, step < counts[1] {
                    record["media"] = [["id": "shot", "kind": "image", "mimeType": "image/png", "width": 1600, "height": 1000, "name": "shot-\(index)-\(step).png",
                                        "source": "tool-result", "sizeBytes": 192_000]]
                }
                steps.append(record)
                clock -= 1
            }
        }
        return (messages, steps)
    }
    private static let fixtureScreenshotSize = (width: 1280, height: 800)
    /// A screenshot, wider than a tile, and a photo, taller than wide, each made once.
    private static let fixtureScreenshot = fixtureImage(width: fixtureScreenshotSize.width, height: fixtureScreenshotSize.height)
    private static let fixturePhoto = fixtureImage(width: 900, height: 1200)
    private static func fixtureImage(width: Int, height: Int) -> Data {
        let size = CGSize(width: width, height: height)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            UIColor.systemTeal.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor.white.setFill()
            context.fill(CGRect(x: size.width / 4, y: size.height / 4, width: size.width / 2, height: size.height / 2))
        }
    }
    /// The picture thread's median picture: 1600 by 1000, about 190 KB of PNG, the size coming from a patch of noise.
    private static let benchShot: Data = {
        let size = CGSize(width: 1600, height: 1000)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        var seed: UInt32 = 12_345
        return UIGraphicsImageRenderer(size: size, format: format).pngData { context in
            UIColor.darkGray.setFill()
            context.fill(CGRect(origin: .zero, size: size))
            UIColor.systemTeal.setFill()
            context.fill(CGRect(x: 800, y: 100, width: 700, height: 800))
            for y in 0..<240 {
                for x in 0..<240 {
                    seed = seed &* 1_664_525 &+ 1_013_904_223
                    let red = CGFloat((seed >> 24) & 255) / 255
                    let green = CGFloat((seed >> 16) & 255) / 255
                    let blue = CGFloat((seed >> 8) & 255) / 255
                    UIColor(red: red, green: green, blue: blue, alpha: 1).setFill()
                    context.fill(CGRect(x: 200 + x, y: 200 + y, width: 1, height: 1))
                }
            }
        }
    }()
    private static let benchShotURL: String = "data:image/png;base64," + benchShot.base64EncodedString()
    /// A picture or photo of the pictures journeys, handed over most of a second after it is asked for, as a computer
    /// across the network does, and not at all once nothing shows it.
    private func fixturePicture(photo: Bool, wanted: @escaping @MainActor () -> Bool) async -> Data? {
        guard fixturePictures else { return nil }
        try? await Task.sleep(nanoseconds: 800_000_000)
        guard wanted() else { return nil }
        // The picture thread's journey: its median picture, read from a data URL as a computer's answer is.
        if let arm = benchPictureArm {
            if arm == "noimages" { return nil }
            return await Photos.bytes(fromDataURL: Self.benchShotURL)
        }
        return photo ? Self.fixturePhoto : Self.fixtureScreenshot
    }
    /// The working thread's worktree record, as a host sends it: its own branch, uncommitted changes and a draft pull request.
    private static var fixtureWorktree: [String: Any] {
        let pullRequest: [String: Any] = ["number": 721, "title": "Let the window frost and put a terminal in the bottom third",
                                          "url": "https://github.com/millZach/Sotto/pull/721", "state": "open", "draft": true]
        let git: [String: Any] = ["branch": "feat/frosted-window-and-pane-terminal", "changedFiles": 7, "insertions": 212,
                                  "deletions": 48, "ahead": 4, "behind": 0, "dirty": true, "pullRequest": pullRequest]
        return ["mode": "independent", "branch": "feat/frosted-window-and-pane-terminal", "git": git]
    }
    /// A one-question request with three choices and room for the user's own words.
    private static var fixtureQuestion: [String: Any] {
        let choices: [[String: String]] = [
            ["id": "j", "label": "Ctrl+J", "description": "T3 Code’s own. Free on Windows; dictation doesn’t use it."],
            ["id": "tick", "label": "Ctrl+`", "description": "What the branch uses now. Clashes when dictation holds it."],
            ["id": "none", "label": "No shortcut", "description": "Open it from the Terminal button only."]
        ]
        let question: [String: Any] = ["id": "shortcut", "question": "Which shortcut should open the terminal drawer?",
                                       "options": choices, "multiSelect": false, "allowFreeText": true, "required": true]
        let none: [[String: String]] = []
        return ["id": "drawer-shortcut", "kind": "question", "text": "Which shortcut should open the terminal drawer?",
                "options": none, "questions": [question]]
    }
    /// A review reply as an agent wrote it, in Markdown: bold headings, a bulleted and a numbered list with bold lead-ins,
    /// key chords that end in a backtick, a fenced code block, a table narrow enough for a grid and one too wide for it.
    private static let fixtureReview = """
    **Not asked for**
    - **Remembered state:** open state and height are remembered per thread across restarts.
    - **The shortcut itself:** the spec named no key. The code comment calls Ctrl+` "T3's own", and the reviewer recalls T3 uses Mod+J (unverified). Ctrl+` is also blocked in the Tools and Terminal-mode terminals.
    - **Reduce transparency:** the frost follows the system's reduce-transparency setting.

    **Implemented but looks wrong**
    1. **Ctrl+` in Terminal mode:** the same off-screen drawer toggle as Standards #2.
    2. **Tooltips:** they always say "(Ctrl+`)", even when dictation owns that chord and the shortcut is off.

    The check I ran:

    ```sh
    npm test -- tests/unit/renderer/terminalDrawer.test.ts
    ```

    Where the time went:

    | Step | Before | After |
    |---|---:|---:|
    | Open the thread | 1.2 s | 0.3 s |
    | First reply | 2.4 s | 0.9 s |

    What is left:

    | Finding | Where | Fixed | What to do next |
    |---|---|:---:|---|
    | Drawer toggle | Terminal mode | No | Move the toggle on screen before the drawer opens |
    | Tooltips | Every pane | No | Name the chord only while the shortcut is on |
    """
    /// Codex's models in the thread settings journey: Sol with Fast and Ultra fast in Codex's own words, Astra with Fast,
    /// and one not ready, which the model chip leaves out.
    private static func fixtureSettingModels(_ modes: [String]) -> [[String: Any]] {
        let fast: [String: Any] = ["id": "fast", "name": "Fast", "description": "Faster answers. Uses more of your plan."]
        let ultra: [String: Any] = ["id": "ultrafast", "name": "Ultra fast", "description": "The fastest answers. Uses the most of your plan."]
        return [["id": "fixture-model", "name": "GPT-6.1 Sol", "provider": "Codex", "providerId": "codex", "ready": true,
                 "reasoningEfforts": ["low", "medium", "high", "xhigh"], "defaultReasoningEffort": "high", "runtimeModes": modes, "speeds": [fast, ultra]],
                ["id": "fixture-astra", "name": "GPT-6 Astra", "provider": "Codex", "providerId": "codex", "ready": true,
                 "reasoningEfforts": ["low", "medium", "high"], "defaultReasoningEffort": "medium", "runtimeModes": modes, "speeds": [fast]],
                ["id": "fixture-luna", "name": "GPT-6.1 Luna", "provider": "Codex", "providerId": "codex", "ready": false,
                 "reasoningEfforts": ["low", "medium"], "runtimeModes": modes]]
    }
    /// The fixture has no computer to carry an answer, so once the answer is checked its request leaves the thread, as
    /// it would when the computer confirmed it.
    private func settleFixtureAnswer(_ request: AgentRequest, in ref: ThreadRef) throws {
        guard var root = fixtureShells[ref.hostID], var host = root["host"] as? [String: Any],
              var rows = host["threads"] as? [[String: Any]],
              let index = rows.firstIndex(where: { ($0["id"] as? String) == ref.threadID }) else { return }
        let waiting = rows[index]["requests"] as? [[String: Any]] ?? []
        rows[index]["requests"] = waiting.filter { ($0["id"] as? String) != request.id }
        host["threads"] = rows
        root["host"] = host
        let next = try JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: root))
        fixtureShells[ref.hostID] = root
        update(ref.hostID) { $0.shell = next }
        confirmedAnswers.insert(ref.hostID + "/" + ref.threadID + "/" + request.id)
        confirm(Self.answerSent)
    }

    // MARK: Watcher in the simulator journeys

    /// Fix login test asks which account to use: one question with two choices and room for the user's own words.
    private static var fixtureLoginQuestion: [String: Any] {
        let choices: [[String: String]] = [["id": "fresh", "label": "A fresh account for each run"],
                                           ["id": "seeded", "label": "The seeded test user, one run at a time"]]
        let question: [String: Any] = ["id": "account", "question": "Which account should the login test sign in with?",
                                       "options": choices, "multiSelect": false, "allowFreeText": true, "required": true]
        let none: [[String: String]] = []
        return ["id": "login-account", "kind": "question", "text": "Which account should the login test sign in with?",
                "options": none, "questions": [question]]
    }
    /// Babysit #845 release notes asks to publish the notes: a permission, taller than Fix login test's question.
    private static var fixtureNotesPublish: [String: Any] {
        let choices: [[String: String]] = [["id": "notes-once", "label": "Allow once", "kind": "allow-once"],
                                           ["id": "notes-deny", "label": "Deny", "kind": "deny"]]
        return ["id": "notes-publish", "kind": "permission",
                "text": "Wants to publish the release notes for #845 to the draft release, replacing the notes already there.",
                "options": [[String: String]](), "permissionChoices": choices,
                "context": ["command": "gh release edit v0.84.5 --draft --notes-file docs/release/notes-845.md"]]
    }
    /// Babysit #845 release notes's permission as a card in Watcher's page.
    private static func fixtureNotesPermission(laptop: String, mayAnswer: Bool) -> [String: Any] {
        ["target": ["hostId": laptop, "threadId": "notes845"], "title": "Babysit #845 release notes", "provider": "codex",
         "request": fixtureNotesPublish, "connected": true, "mayAnswer": mayAnswer]
    }
    /// The laptop's Watcher page: a morning's exchange with what Watcher did for each reply, three threads watched until
    /// the user stops them, one it no longer watches, a reply in which Watcher changed two files itself, with its reason
    /// unless `reasoned` is false, and Fix login test's question waiting. Watcher asks before actions. With `asks`,
    /// Watcher itself waits for permission to run a command.
    private static func fixtureWatcherPage(laptop: String, studio: String, mayAnswer: Bool, asks: Bool, reasoned: Bool,
                                           at: @escaping (Double) -> String) -> [String: Any] {
        let watcher: [String: String] = ["hostId": laptop, "threadId": "watcher"]
        let login: [String: String] = ["hostId": laptop, "threadId": "login"]
        let notes: [String: String] = ["hostId": laptop, "threadId": "notes845"]
        let fixed = reasoned ? "I fixed “npm instal” in README.md and docs/guide.md myself: a one-word typo in two files is smaller than briefing a thread."
            : "The install line is fixed."
        let messages: [[String: Any]] = [
            ["id": "ask-login", "role": "user", "createdAt": at(40 * 60),
             "text": "The login test fails about one run in five. Start a thread to fix it on Claude Code, in a new worktree."],
            ["id": "started-login", "role": "assistant", "createdAt": at(39 * 60), "text": "Started it. I’ll tell you what it finds."],
            ["id": "ask-notes", "role": "user", "createdAt": at(14 * 60), "text": "How are the release notes for #845 doing?"],
            ["id": "noted", "role": "assistant", "createdAt": at(13 * 60),
             "text": "**Babysit #845 release notes** is waiting for the checks on #845. I asked it to tell me when they pass. " + fixed],
            ["id": "found", "role": "assistant", "createdAt": at(3 * 60),
             "text": "**Fix login test** found the cause: overlapping runs share one account. It’s asking you which account to use. Only you can answer it."]
        ]
        func receipt(_ id: String, _ target: [String: String], _ title: String, _ provider: String, _ action: String, _ minutes: Double) -> [String: Any] {
            ["operationId": id, "target": target, "title": title, "provider": provider, "action": action,
             "deliveryState": "accepted", "createdAt": at(minutes * 60), "updatedAt": at(minutes * 60)]
        }
        let groups: [[String: Any]] = [
            ["replyMessageId": "started-login", "requestId": "aaaaaaaa-0000-4000-8000-000000000001",
             "rows": [receipt("bbbbbbbb-0000-4000-8000-000000000001", login, "Fix login test", "claude", "start", 39)]],
            ["replyMessageId": "noted", "requestId": "aaaaaaaa-0000-4000-8000-000000000002",
             "rows": [receipt("bbbbbbbb-0000-4000-8000-000000000002", notes, "Babysit #845 release notes", "codex", "send", 13)]]
        ]
        func watched(_ target: [String: String], _ title: String, _ provider: String, _ status: String, _ watched: Bool) -> [String: Any] {
            ["target": target, "title": title, "provider": provider, "status": status, "connected": true, "watched": watched,
             "takenOver": false, "backgroundWorkCount": 0]
        }
        let android: [String: String] = ["hostId": studio, "threadId": "android"]
        let watches: [[String: Any]] = [(login, 39.0, 1), (notes, 30.0, 2), (android, 25.0, 3)].map { target, minutes, index -> [String: Any] in
            ["id": "dddddddd-0000-4000-8000-00000000000\(index)", "target": target, "createdAt": at(minutes * 60), "generation": 1]
        }
        // Sotto's own count of what Watcher changed in its reply, and its reason in its own words.
        let reason: Any = reasoned ? "A one-word typo in two files is smaller than briefing a thread." as Any : NSNull() as Any
        let change: [String: Any] = ["replyMessageId": "noted", "turnId": "turn-noted", "files": ["README.md", "docs/guide.md"], "fileCount": 2,
                                     "reason": reason, "source": "provider-file-change"]
        let threads: [[String: Any]] = [
            watched(login, "Fix login test", "claude", "running", true),
            watched(notes, "Babysit #845 release notes", "codex", "running", true),
            watched(android, "Add Android share sheet", "claude", "running", true),
            watched(["hostId": studio, "threadId": "webhook"], "Payment webhook retries", "codex", "idle", false)
        ]
        var cards: [[String: Any]] = [["target": login, "title": "Fix login test", "provider": "claude", "request": fixtureLoginQuestion,
                                       "connected": true, "mayAnswer": mayAnswer]]
        if asks {
            let choices: [[String: String]] = [["id": "watcher-once", "label": "Allow once", "kind": "allow-once"],
                                               ["id": "watcher-deny", "label": "Deny", "kind": "deny"]]
            let request: [String: Any] = ["id": "watcher-checks", "kind": "permission", "text": "Wants to run gh pr checks 845.",
                                          "options": [[String: String]](), "permissionChoices": choices, "context": ["command": "gh pr checks 845"]]
            cards.append(["target": watcher, "title": "Watcher", "provider": "codex", "request": request, "connected": true, "mayAnswer": mayAnswer])
        }
        // Watcher waits between turns while its workers run, so its permissions can change unless its own request waits.
        let current: [String: Any] = ["target": watcher, "provider": "codex", "modelId": "fixture-model", "reasoningEffort": "high",
                                      "status": "idle", "connected": true, "runtimeMode": WatcherPermissions.first]
        return ["hostId": laptop, "current": current,
                "conversation": ["messages": messages, "earlierAvailable": false, "revision": 5],
                "receiptGroups": groups, "watchedThreads": threads, "needsYou": cards,
                "inFlight": 3, "inFlightLimit": 4, "working": !asks, "observedAt": at(0),
                "runtimeMode": WatcherPermissions.first, "standingWatches": watches, "ownChanges": [change]]
    }
    /// Changes the fixture's Watcher page as the laptop would, and shows it.
    private func changeFixtureWatcher(on hostID: String, _ change: (inout [String: Any]) -> Void) {
        guard var page = fixtureWatcher else { return }
        change(&page)
        page["observedAt"] = ISO8601DateFormatter().string(from: Date())
        fixtureWatcher = page
        if let decoded = try? JSONDecoder().decode(WatcherPage.self, from: JSONSerialization.data(withJSONObject: page)) {
            showWatcher(decoded, on: hostID)
        }
    }
    /// The laptop keeps the mode for Watcher a moment after it is chosen, and Watcher's provider confirms it a while later,
    /// so the chip says what is still in force between the two. `--ui-watcher-permission-unconfirmed` holds the second back.
    private func setFixtureWatcherPermission(_ mode: String, on hostID: String) async {
        try? await Task.sleep(nanoseconds: 300_000_000)
        guard !fixtureStopped else { return }
        changeFixtureWatcher(on: hostID) { $0["runtimeMode"] = mode }
        guard !Self.watcherPermissionUnconfirmed else { return }
        let task = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 15_000_000_000)
            guard !Task.isCancelled else { return }
            self?.changeFixtureWatcher(on: hostID) { page in
                guard var current = page["current"] as? [String: Any] else { return }
                current["runtimeMode"] = page["runtimeMode"]
                page["current"] = current
            }
        }
        fixtureTasks.append(task)
    }
    /// The laptop takes a change from Watcher's box a moment after it is made: the effort or speed on Watcher's thread, or
    /// another provider's model, which starts a new Watcher there.
    private func setFixtureWatcherSetting(_ kind: ThreadSettingKind, _ value: String, on hostID: String) async {
        if kind == .model, WatcherSettings.replaces(value, current: watcherPage(hostID)!.current!, catalog: watcherCatalog(hostID)) {
            let provider = CatalogEntry.model(watcherCatalog(hostID), id: value)?.providerId
            await replaceFixtureWatcher(provider: provider, modelID: value, on: hostID); return
        }
        try? await Task.sleep(nanoseconds: 300_000_000)
        changeFixtureWatcher(on: hostID) { page in
            guard var current = page["current"] as? [String: Any] else { return }
            switch kind {
            case .model: current["modelId"] = value; current["reasoningEffort"] = NSNull()
            case .effort: current["reasoningEffort"] = value
            case .speed: current["speed"] = value == ThreadSettings.standard ? NSNull() : value
            case .permissions: break
            }
            page["current"] = current
        }
    }
    /// A new Watcher on the laptop, by New Watcher or another provider's model: an empty conversation on a new thread, the
    /// last one's handover offered, and nothing to hand over yet. The threads it watches carry on.
    private func replaceFixtureWatcher(provider: String?, modelID: String?, on hostID: String) async {
        try? await Task.sleep(nanoseconds: 300_000_000)
        changeFixtureWatcher(on: hostID) { page in
            guard var current = page["current"] as? [String: Any] else { return }
            current["target"] = ["hostId": hostID, "threadId": "watcher-" + UUID().uuidString.lowercased()]
            if let provider { current["provider"] = provider }
            if let modelID { current["modelId"] = modelID; current["reasoningEffort"] = NSNull() }
            current["status"] = "idle"
            page["current"] = current
            page["conversation"] = ["messages": [[String: Any]](), "earlierAvailable": false, "revision": 0]
            page["receiptGroups"] = [[String: Any]](); page["ownChanges"] = [[String: Any]]()
            page["needsYou"] = (page["needsYou"] as? [[String: Any]] ?? []).filter { ($0["title"] as? String) != "Watcher" }
            page["handoverOffered"] = true; page["replaced"] = true; page["newWatcher"] = "empty"
        }
    }
    /// Watcher's own turn stops on the laptop a moment after Stop; the threads it started carry on.
    private func stopFixtureWatcherTurn(on hostID: String) async {
        try? await Task.sleep(nanoseconds: 300_000_000)
        changeFixtureWatcher(on: hostID) { page in
            guard var current = page["current"] as? [String: Any] else { return }
            current["status"] = "idle"; page["current"] = current; page["newWatcher"] = "available"
        }
    }
    /// The laptop watches the thread until the user stops it, or stops watching it, as it would: a watched row with its
    /// standing watch, or the row no longer watched and its watch gone.
    private func watchFixtureThread(_ ref: ThreadRef, _ watched: Bool, title: String, on hostID: String) async {
        try? await Task.sleep(nanoseconds: 300_000_000)
        let target: [String: String] = ["hostId": ref.hostID, "threadId": ref.threadID]
        let listed = thread(ref)
        changeFixtureWatcher(on: hostID) { page in
            var rows = page["watchedThreads"] as? [[String: Any]] ?? []
            var watches = page["standingWatches"] as? [[String: Any]] ?? []
            let same: ([String: Any]) -> Bool = { ($0["target"] as? [String: String]) == target }
            watches.removeAll(where: same)
            if let index = rows.firstIndex(where: same) {
                rows[index]["watched"] = watched
                rows[index]["takenOver"] = false
            } else if watched {
                var row: [String: Any] = ["target": target, "title": title, "status": listed?.status ?? "idle", "connected": true,
                                          "watched": true, "takenOver": false, "backgroundWorkCount": 0]
                if let provider = listed?.providerId { row["provider"] = provider }
                rows.append(row)
            }
            if watched {
                watches.append(["id": UUID().uuidString.lowercased(), "target": target, "generation": 1,
                                "createdAt": ISO8601DateFormatter().string(from: Date())])
            }
            page["watchedThreads"] = rows
            page["standingWatches"] = watches
        }
    }
    /// A pull to refresh reads nothing new from the fixture's computer, except in the journey that checks a reader of
    /// earlier messages keeps their place: there Watcher says something new each time.
    private func refreshFixtureWatcher(on hostID: String) {
        guard DebugFlags.arguments.contains("--ui-watcher-refresh-news") else { return }
        appendFixtureWatcherMessage(["id": "refresh-" + UUID().uuidString, "role": "assistant",
                                     "createdAt": ISO8601DateFormatter().string(from: Date()),
                                     "text": "Nothing new needs you. Babysit #845 release notes is still waiting for its checks."], on: hostID)
    }
    /// Watcher writes one long reply a few words at a time, twice a second for two minutes, and `cards` arrive under it a
    /// moment after it starts, as a worker's question reaches Watcher's page while Watcher writes.
    private func keepFixtureWatcherWriting(on hostID: String, then cards: Any?) {
        let id = "writing-" + UUID().uuidString
        appendFixtureWatcherMessage(["id": id, "role": "assistant", "createdAt": ISO8601DateFormatter().string(from: Date()),
                                     "text": "Checking the threads I watch."], on: hostID)
        let task = Task { [weak self] in
            for tick in 1...240 {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard !Task.isCancelled, let self else { return }
                changeFixtureWatcher(on: hostID) { page in
                    if tick == 3, let cards { page["needsYou"] = cards }
                    guard var conversation = page["conversation"] as? [String: Any],
                          var messages = conversation["messages"] as? [[String: Any]],
                          let index = messages.firstIndex(where: { $0["id"] as? String == id }) else { return }
                    messages[index]["text"] = (messages[index]["text"] as? String ?? "") + " Still waiting on #845’s checks."
                    conversation["messages"] = messages
                    conversation["revision"] = (conversation["revision"] as? Int ?? 0) + 1
                    page["conversation"] = conversation
                }
            }
        }
        fixtureTasks.append(task)
    }
    /// The Darwin notification the two-card journey posts when the laptop should answer Babysit #845 release notes's
    /// permission. The journey decides when, so the card leaves only once the reader is held on the question above it.
    private static let fixtureNotesAnsweredSignal = "app.sotto.ui.watcher-notes-answered"
    /// What the signal does, as a C callback can't hold the model.
    private static var fixtureNotesAnswered: (() -> Void)?
    private static var fixtureNotesObserverRegistered = false
    /// The laptop answers Babysit #845 release notes's permission when the journey signals it: the card leaves Watcher's
    /// page on its own, as a card answered elsewhere does, and Watcher's conversation and its revision stay as they are.
    private func answerFixtureNotesWhenAsked(on hostID: String) {
        Self.fixtureNotesAnswered = { [weak self] in
            self?.changeFixtureWatcher(on: hostID) { page in
                let cards = page["needsYou"] as? [[String: Any]] ?? []
                page["needsYou"] = cards.filter { (($0["request"] as? [String: Any])?["id"] as? String) != "notes-publish" }
            }
        }
        guard !Self.fixtureNotesObserverRegistered else { return }
        Self.fixtureNotesObserverRegistered = true
        CFNotificationCenterAddObserver(CFNotificationCenterGetDarwinNotifyCenter(), nil, { _, _, _, _, _ in
            Task { @MainActor in AppModel.fixtureNotesAnswered?() }
        }, Self.fixtureNotesAnsweredSignal as CFString, nil, .deliverImmediately)
    }
    private func appendFixtureWatcherMessage(_ message: [String: Any], on hostID: String, receipts: [String: Any]? = nil) {
        changeFixtureWatcher(on: hostID) { page in
            guard var conversation = page["conversation"] as? [String: Any] else { return }
            conversation["messages"] = (conversation["messages"] as? [[String: Any]] ?? []) + [message]
            conversation["revision"] = (conversation["revision"] as? Int ?? 0) + 1
            page["conversation"] = conversation
            if let receipts { page["receiptGroups"] = (page["receiptGroups"] as? [[String: Any]] ?? []) + [receipts] }
        }
    }
    /// Watcher takes the words, then a moment later answers and sends Babysit #845 release notes a note.
    private func sendToFixtureWatcher(_ text: String, on hostID: String) async {
        let stamp = ISO8601DateFormatter()
        // The send journeys: the words are on their way a moment, and Watcher works until it answers.
        let journey = DebugFlags.arguments.contains("--ui-send-order")
        if journey { SendWatch.mark("sending"); try? await Task.sleep(nanoseconds: 300_000_000); guard !fixtureStopped else { return }; SendWatch.mark("message-joined") }
        // The first message spends the handover offer, carried or not, and a Watcher that has said something can be replaced.
        changeFixtureWatcher(on: hostID) { $0["handoverOffered"] = false; $0["newWatcher"] = "available" }
        appendFixtureWatcherMessage(["id": "phone-" + UUID().uuidString, "role": "user", "text": text, "createdAt": stamp.string(from: Date())], on: hostID)
        if journey { changeFixtureWatcher(on: hostID) { $0["working"] = true } }
        let watcherIdle = DebugFlags.arguments.contains("--ui-send-watcher-idle")
        let task = Task { [weak self] in
            try? await Task.sleep(nanoseconds: journey ? 1_500_000_000 : 700_000_000)
            guard !Task.isCancelled else { return }
            if journey { SendWatch.mark("answer") }
            self?.answerFixtureWatcher(on: hostID)
            if journey, watcherIdle { self?.changeFixtureWatcher(on: hostID) { $0["working"] = false } }
        }
        fixtureTasks.append(task)
    }
    private func answerFixtureWatcher(on hostID: String) {
        let stamp = ISO8601DateFormatter()
        let reply = "phone-reply-" + UUID().uuidString
        let notes: [String: String] = ["hostId": hostID, "threadId": "notes845"]
        let row: [String: Any] = ["operationId": UUID().uuidString.lowercased(), "target": notes, "title": "Babysit #845 release notes",
                                  "provider": "codex", "action": "send", "delivery": "queue", "deliveryState": "accepted",
                                  "createdAt": stamp.string(from: Date()), "updatedAt": stamp.string(from: Date())]
        appendFixtureWatcherMessage(["id": reply, "role": "assistant", "createdAt": stamp.string(from: Date()),
                                     "text": "On it. I asked **Babysit #845 release notes** to tell me when the checks pass."],
                                    on: hostID, receipts: ["replyMessageId": reply, "requestId": UUID().uuidString.lowercased(), "rows": [row]])
    }
    /// The fixture has no computer to carry the answer: once it is checked, the card leaves Watcher's page and its
    /// thread, as it would when the computer confirmed it.
    private func settleFixtureWatcherCard(_ card: WatcherPage.RequestCard, on hostID: String) {
        changeFixtureWatcher(on: hostID) { page in
            let cards = page["needsYou"] as? [[String: Any]] ?? []
            page["needsYou"] = cards.filter { (($0["request"] as? [String: Any])?["id"] as? String) != card.request.id }
        }
        if card.target.hostId == hostID, thread(card.target.ref) != nil { try? settleFixtureAnswer(card.request, in: card.target.ref) }
        confirmedAnswers.insert(hostID + "/" + card.target.threadId + "/" + card.request.id)
        confirm(Self.answerSent)
    }
    private func fixtureWatcherStopPreview(_ hostID: String) -> WatcherStopPreview? {
        guard let page = watcherPage(hostID) else { return nil }
        let targets: [[String: Any]] = page.watched.filter { !$0.takenOver }.map { thread -> [String: Any] in
            var target: [String: Any] = ["hostId": thread.target.hostId, "threadId": thread.target.threadId, "title": thread.title]
            if let provider = thread.provider { target["provider"] = provider }
            return target
        }
        let preview: [String: Any] = ["status": "ok", "confirmationId": "cccccccc-0000-4000-8000-000000000001", "targets": targets,
                                      "expiresAt": ISO8601DateFormatter().string(from: Date().addingTimeInterval(60))]
        return try? JSONDecoder().decode(WatcherStopPreview.self, from: JSONSerialization.data(withJSONObject: preview))
    }
    private func stopFixtureWatcher(_ preview: WatcherStopPreview, on hostID: String, titles: [String: String]) {
        let stopping = Set(preview.targets.map { $0.hostId + "/" + $0.threadId })
        changeFixtureWatcher(on: hostID) { page in
            let threads = page["watchedThreads"] as? [[String: Any]] ?? []
            page["watchedThreads"] = threads.map { thread -> [String: Any] in
                guard let target = thread["target"] as? [String: String], let host = target["hostId"], let id = target["threadId"],
                      stopping.contains(host + "/" + id) else { return thread }
                var stopped = thread; stopped["watched"] = false; stopped["status"] = "idle"
                return stopped
            }
            page["inFlight"] = 0
            page["working"] = false
        }
        let outcomes: [[String: Any]] = preview.targets.map { target in
            ["target": ["hostId": target.hostId, "threadId": target.threadId], "status": "stopped", "message": "Stopped."]
        }
        let results = (try? JSONDecoder().decode([WatcherStopResult.StoppedTarget].self,
                                                 from: JSONSerialization.data(withJSONObject: outcomes))) ?? []
        sayStopped(results, titles: titles)
    }
    #endif

    // MARK: Reading

    func computer(_ hostID: String) -> SavedComputer? {
        if let map = listed.computersByID { return map[hostID] }
        var map: [String: SavedComputer] = [:]
        map.reserveCapacity(computers.count)
        for item in computers where map[item.hostID] == nil { map[item.hostID] = item }
        listed.computersByID = map
        return map[hostID]
    }
    /// Where a computer's question pages open (ADR-0085): the address its connection reached, which can be phone access's
    /// other port, else the one it was saved with.
    func pageEndpoint(_ hostID: String) -> HostEndpoint? { connections[hostID]?.reached ?? computer(hostID)?.endpoint }
    func name(_ hostID: String) -> String {
        computer(hostID)?.name ?? String(localized: "the computer", comment: "Stands in for a computer's name in a sentence when the name isn't known")
    }
    func status(_ hostID: String) -> ComputerStatus { live[hostID]?.status ?? .connecting }
    func throughConnect(_ hostID: String) -> Bool { connections[hostID]?.reached?.connect != nil }
    func connectProblem(_ hostID: String) -> ConnectProblem? { live[hostID]?.connectProblem }
    func online(_ hostID: String) -> Bool { status(hostID) == .online }

    // MARK: The Settled shelf's threads read from the computers

    func offersOlderSettled(_ hostID: String) -> Bool { live[hostID]?.features.contains(Wire.settledThreadsFeature) == true }
    /// How many settled threads the computers the strip admits left out of their lists.
    func settledHeldBack(show: ComputerFilter) -> Int {
        computers.filter { show.admits($0.hostID) }.reduce(0) { $0 + (live[$1.hostID]?.shell?.settledHeldBack ?? 0) }
    }
    /// The computers whose settled threads can be read now: admitted, reachable, offering the read, holding some back.
    func settledSources(show: ComputerFilter) -> [String] {
        computers.map(\.hostID).filter { show.admits($0) && online($0) && offersOlderSettled($0) && (live[$0]?.shell?.settledHeldBack ?? 0) > 0 }
    }
    /// The settled threads read so far, as the shelf's rows.
    func olderSettledRows(show: ComputerFilter) -> [HostedThread] {
        ThreadGroups.older(lists, read: olderSettled.mapValues(\.threads), show: show)
    }
    /// Whether a computer the strip admits has settled threads it has not sent yet.
    func moreOlderSettled(show: ComputerFilter) -> Bool {
        settledSources(show: show).contains { (olderSettled[$0] ?? OlderSettled()).more }
    }
    /// Reads the next page of settled threads from each computer that has more, or with `first`, the first page from each
    /// not read yet, as the shelf opens or a computer connects while it is open. Nothing shown changes on failure.
    func readOlderSettled(show: ComputerFilter, first: Bool = false) async {
        guard !olderSettledReading else { return }
        olderSettledReading = true; olderSettledFailed = false
        defer { olderSettledReading = false }
        for hostID in settledSources(show: show) {
            let held = olderSettled[hostID] ?? OlderSettled()
            guard held.more, !(first && held.read), let connection = connections[hostID] else { continue }
            let epoch = generations[hostID]
            do {
                let page = try await connection.call(Wire.settledThreads(after: held.next), as: SettledThreadsPage.self)
                guard generations[hostID] == epoch else { continue }
                var next = olderSettled[hostID] ?? OlderSettled()
                next.add(page)
                olderSettled[hostID] = next
            } catch { olderSettledFailed = true }
        }
    }
    /// Asks each computer for its older settled threads that match `query`, as Threads' search is typed. An empty search
    /// clears what was found; a later search replaces an earlier one still being read.
    func searchSettled(_ query: String, show: ComputerFilter) async {
        let words = query.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !words.isEmpty else { settledSearch = SettledSearch(); return }
        settledSearch = SettledSearch(query: words, reading: true)
        var found: [String: [ThreadSummary]] = [:], next: [String: String] = [:]
        var failed = false
        for hostID in settledSources(show: show) {
            guard let connection = connections[hostID] else { continue }
            let epoch = generations[hostID]
            do {
                let page = try await connection.call(Wire.settledThreads(query: words), as: SettledThreadsPage.self)
                // A page read over a connection that has since been replaced is left out, as the shelf leaves one out.
                if generations[hostID] == epoch {
                    found[hostID] = page.threads
                    if let after = page.next { next[hostID] = after }
                }
            } catch { failed = true }
            guard settledSearch.query == words else { return }
        }
        settledSearch = SettledSearch(query: words, found: found, failed: failed, next: next)
    }
    /// Reads the next matches from each computer that has more for the search on screen.
    func searchMoreSettled() async {
        let current = settledSearch
        guard !current.query.isEmpty, !current.reading, !current.next.isEmpty else { return }
        settledSearch = SettledSearch(query: current.query, found: current.found, reading: true, next: current.next)
        var found = current.found, next: [String: String] = [:]
        var failed = false
        for (hostID, after) in current.next {
            guard let connection = connections[hostID] else { continue }
            let epoch = generations[hostID]
            do {
                let page = try await connection.call(Wire.settledThreads(after: after, query: current.query), as: SettledThreadsPage.self)
                // A page read over a replaced connection is left out, and the search can read on from where it was.
                if generations[hostID] == epoch {
                    let held = Set((found[hostID] ?? []).map(\.id))
                    found[hostID, default: []] += page.threads.filter { !held.contains($0.id) }
                    if let more = page.next { next[hostID] = more }
                } else { next[hostID] = after }
            } catch { failed = true; next[hostID] = after }
            guard settledSearch.query == current.query else { return }
        }
        settledSearch = SettledSearch(query: current.query, found: found, failed: failed, next: next)
    }
    /// The older settled threads the computers found for `query`, as Settled's rows while Threads is searched.
    func settledSearchRows(query: String, show: ComputerFilter) -> [HostedThread] {
        guard settledSearch.query == query.trimmingCharacters(in: .whitespacesAndNewlines) else { return [] }
        return ThreadGroups.older(lists, read: settledSearch.found, show: show)
    }

    // MARK: What was said in the threads, for Threads' search

    func offersThreadWords(_ hostID: String) -> Bool { live[hostID]?.features.contains(Wire.threadWordsFeature) == true }
    /// Whether this computer makes owlets now (ADR-0213): its Owl answer for Owlets is on, so it lists `owlets`.
    func offersOwlets(_ hostID: String) -> Bool { live[hostID]?.features.contains(Owlets.feature) == true }
    /// The computers an owlet can be made on, in the order they were added.
    var owletHostIDs: [String] { computers.map(\.hostID).filter(offersOwlets) }
    /// Whether the Owlets tab shows: a computer makes owlets, or one this iPhone reads still lists one.
    var owletsShown: Bool { !owletHostIDs.isEmpty || lists.contains { $0.threads.contains { $0.owlet != nil } } }
    /// The owlets as the Owlets tab lists them.
    func owletList(query: String = "") -> OwletList { OwletList(lists, query: query) }
    /// The Owlets tab's badge: the owlets waiting on the user, as its Needs you lists them.
    var owletsBadge: Int { OwletList(lists).needsYouCount }
    /// The models an owlet can be made with on this computer: Claude Code's and Codex's that are ready there.
    func owletModels(_ hostID: String) -> [ThreadModel] { creationModels(hostID).filter { Owlets.providerAllowed($0.providerId) } }
    /// The computers Threads' search asks what was said in their threads: admitted by the strip, reachable, offering the read.
    func threadWordsSources(show: ComputerFilter) -> [String] {
        computers.map(\.hostID).filter { show.admits($0) && online($0) && offersThreadWords($0) }
    }
    /// Asks each computer that offers it for the threads whose messages hold `query`, as Threads' search is typed. Each
    /// computer searches its own threads, and all are asked at once, each answer showing as it comes, so one slow to answer
    /// holds back none of the others. An empty search clears what was found. An answer to a search the field has since left
    /// is dropped, and until a computer's new answer comes, the list keeps its last one's matches that still hold the search
    /// (`ThreadWordsSearch.matches`). A computer that can't answer finds nothing, as one without the read does.
    func searchThreadWords(_ query: String, show: ComputerFilter) async {
        let words = Wire.threadWordsQuery(query)
        threadWordsAsked = words
        // With no search, or no computer to ask, nothing is asked and nothing changes on the page.
        let sources = threadWordsSources(show: show)
        guard let operation = Wire.threadWords(query: words), !sources.isEmpty else {
            if threadWords != ThreadWordsSearch() { threadWords = ThreadWordsSearch() }
            return
        }
        // A computer no longer asked has nothing to say of this search.
        var asked = threadWords
        asked.keep(Set(sources))
        if asked != threadWords { threadWords = asked }
        await withTaskGroup(of: Void.self) { group in
            for hostID in sources { group.addTask { await self.readThreadWords(on: hostID, operation, for: words) } }
        }
    }
    /// One computer's answer to Threads' search for `words`, taken unless the field has left that search or the answer came
    /// over a connection that has since been replaced, as the settled search leaves one out.
    private func readThreadWords(on hostID: String, _ operation: [String: JSONValue], for words: String) async {
        guard let connection = connections[hostID] else { return }
        let epoch = generations[hostID]
        let found: [ThreadWordMatch]
        do { found = try await connection.call(operation, as: Optional<ThreadWordsAnswer>.self)?.found ?? [] } catch { found = [] }
        guard threadWordsAsked == words, generations[hostID] == epoch, !Task.isCancelled else { return }
        threadWords.take(found, for: words, from: hostID)
    }
    func mayAnswer(_ hostID: String) -> Bool { live[hostID]?.mayAnswer ?? false }
    /// The thread the user is reading now: the open thread while the app is on screen, or Watcher's own while its tab is.
    var threadOnScreen: ThreadRef? {
        guard foreground else { return nil }
        if watcherOnScreen, let hostID = watcherHostID, let ref = watcherPage(hostID)?.ownRef { return ref }
        return selected
    }
    func problem(_ hostID: String) -> String? { live[hostID]?.problem }
    var anyConnecting: Bool { computers.contains { status($0.hostID) == .connecting } }
    /// Every computer as the lists read it, in the order they were added, cached until `computers` or `live` changes.
    var lists: [ComputerThreads] {
        if let kept = listed.lists { return kept }
        let built = computers.map { computer in
            let state = live[computer.hostID]
            return ComputerThreads(hostID: computer.hostID, name: computer.name, status: state?.status ?? .connecting,
                                   threads: state?.shell?.host.threads ?? [], projects: state?.shell?.host.projects ?? [])
        }
        listed.lists = built
        return built
    }
    /// O(1) lookup for one computer's `ComputerThreads` snapshot.
    func list(for hostID: String) -> ComputerThreads? {
        if let map = listed.listByHost { return map[hostID] }
        let all = lists
        var map: [String: ComputerThreads] = [:]
        map.reserveCapacity(all.count)
        for item in all where map[item.hostID] == nil { map[item.hostID] = item }
        listed.listByHost = map
        return map[hostID]
    }
    /// O(1) lookup for a project's title on a computer.
    func projectTitle(hostID: String, projectID: String) -> String? { project(projectID, on: hostID)?.title }
    /// A thread from its computer's list, or an older settled one the shelf or search read, which the list leaves out.
    /// Indexed per host on first lookup after a list change so lookups are O(1) (#1702).
    func thread(_ ref: ThreadRef) -> ThreadSummary? { liveThread(ref) ?? readSettled(ref) }
    private func liveThread(_ ref: ThreadRef) -> ThreadSummary? {
        if let indexed = threadIndex.liveThreads[ref.hostID] { return indexed[ref.threadID] }
        let threads = live[ref.hostID]?.shell?.host.threads ?? []
        let indexed = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        threadIndex.liveThreads[ref.hostID] = indexed
        return indexed[ref.threadID]
    }
    private func readSettled(_ ref: ThreadRef) -> ThreadSummary? {
        if let settled = settledThread(ref) { return settled }
        return searchThread(ref)
    }
    private func settledThread(_ ref: ThreadRef) -> ThreadSummary? {
        if let indexed = threadIndex.settledThreads[ref.hostID] { return indexed[ref.threadID] }
        let threads = olderSettled[ref.hostID]?.threads ?? []
        let indexed = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        threadIndex.settledThreads[ref.hostID] = indexed
        return indexed[ref.threadID]
    }
    private func searchThread(_ ref: ThreadRef) -> ThreadSummary? {
        if let indexed = threadIndex.searchThreads[ref.hostID] { return indexed[ref.threadID] }
        let threads = settledSearch.found[ref.hostID] ?? []
        let indexed = Dictionary(threads.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        threadIndex.searchThreads[ref.hostID] = indexed
        return indexed[ref.threadID]
    }
    /// A project from its computer's list, indexed per host so `projectTitle(_:)` and `placeLine(_:provider:computer:)` are O(1).
    func project(_ id: String, on hostID: String) -> Project? {
        if let indexed = threadIndex.liveProjects[hostID] { return indexed[id] }
        let projects = live[hostID]?.shell?.host.projects ?? []
        let indexed = Dictionary(projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        threadIndex.liveProjects[hostID] = indexed
        return indexed[id]
    }
    func detail(for ref: ThreadRef) -> ThreadDetail? { selected == ref && openDetail?.threadId == ref.threadID ? openDetail : nil }
    /// The open thread as its page shows it: the latest copy, or while that is being read again, the copy read before,
    /// so a reconnect or a return to the thread never empties the page.
    func shown(for ref: ThreadRef) -> ThreadDetail? {
        if let detail = detail(for: ref) { return detail }
        guard selected == ref, let held = detailStore.held, held.ref == ref else { return nil }
        return held.detail
    }
    /// Clears the open thread, any held copy, any in-flight reload, and `detailMetaStore` together.
    private func clearSelected() {
        cancelDetailReload()
        if selected != nil { selected = nil }
        if detailStore.held != nil { detailStore.held = nil }
        openDetail = nil
        if detailProblem != nil { detailProblem = nil }
    }
    /// Lets go of the open thread's copy, holding it on screen until a fresh one is read (ADR-0033).
    private func holdDetail() {
        if let selected, let openDetail, openDetail.threadId == selected.threadID {
            detailStore.held = HeldDetail(ref: selected, detail: openDetail)
        }
        openDetail = nil
    }
    private func scoped(_ hostID: String) -> [PendingOperation] {
        guard !pending.isEmpty, let computer = self.computer(hostID) else { return [] }
        return pending.filter { $0.matches(hostID: hostID, clientID: computer.pairing.clientId) }
    }
    func pending(for ref: ThreadRef) -> [PendingOperation] {
        guard !pending.isEmpty else { return [] }
        return scoped(ref.hostID).filter { $0.threadID == ref.threadID }
    }
    /// The rows under the open thread's conversation for what is on its way or unconfirmed: each kept marker, but a reply
    /// still sending whose words the page already shows, and each reply the computer took whose words it doesn't show yet.
    func replyRows(for ref: ThreadRef) -> [ReplyRow] {
        let messages = shown(for: ref)?.messages ?? []
        let now = Date()
        let taken = arriving.values
            .filter { $0.item.hostID == ref.hostID && $0.item.threadID == ref.threadID && now.timeIntervalSince($0.at) < Self.arrivingLimit
                && !$0.from.joined(messages) }
            .sorted { $0.at < $1.at }
            .map { ReplyRow(item: $0.item, text: $0.text, photos: $0.photos, files: $0.files, sending: true) }
        let kept = pending(for: ref).compactMap { item -> ReplyRow? in
            let sending = isSending(item)
            if sending, sentFrom[item.id]?.joined(messages) == true { return nil }
            return ReplyRow(item: item, text: submitted[item.id], photos: submittedPhotos[item.id] ?? [],
                            files: submittedFiles[item.id] ?? [], sending: sending)
        }
        return taken + kept
    }
    /// How long a reply the computer took keeps its row for words that haven't joined the page, as when the thread
    /// isn't open to read them.
    private static let arrivingLimit: TimeInterval = 30
    func provider(for ref: ThreadRef) -> Provider? {
        guard let providerID = thread(ref)?.providerId else { return nil }
        if let map = listed.providersByHost[ref.hostID] { return map[providerID] }
        guard let providers = live[ref.hostID]?.shell?.host.providers else { return nil }
        var map: [String: Provider] = [:]
        map.reserveCapacity(providers.count)
        for item in providers where map[item.id] == nil { map[item.id] = item }
        listed.providersByHost[ref.hostID] = map
        return map[providerID]
    }
    private func capabilities(for ref: ThreadRef) -> ProviderCapabilities? { provider(for: ref)?.capabilities ?? live[ref.hostID]?.shell?.host.capabilities }
    /// An answer this iPhone sent to that computer that it hasn't confirmed. Cards wait for it, so a card that
    /// moves under a finger after the first answer can't take a second tap meant for the first.
    func answering(_ hostID: String) -> Bool {
        guard !pending.isEmpty else { return false }
        return scoped(hostID).contains { ["answer", "watcher-answer"].contains($0.kind) }
    }
    private func canAct(on ref: ThreadRef) -> Bool { online(ref.hostID) && thread(ref) != nil && pending(for: ref).isEmpty }
    /// Whether the reply box can send now. While the thread works, what it sends waits in the thread's queue.
    func canSend(_ ref: ThreadRef) -> Bool {
        guard canAct(on: ref), let thread = self.thread(ref), thread.requests.isEmpty else { return false }
        let source = provider(for: ref)
        return (capabilities(for: ref)?.submit ?? false) && (source == nil || source?.connection == "connected")
    }
    /// Whether a reply sent now is queued for after the running turn, rather than sent at once.
    func queuesReply(_ ref: ThreadRef) -> Bool { thread(ref)?.status == "running" }
    /// Whether the reply box holds something to send and nothing still being made ready: words or photos,
    /// every photo prepared, and none of them on a thread whose model can't take them.
    func canSendReply(_ ref: ThreadRef) -> Bool {
        let photos = self.photos(ref), files = self.files(ref)
        let written = draftPresenceStore.hasText(forKey: ref.id)
        return canSend(ref) && !preparingSends.contains(ref.id) && (written || !photos.isEmpty || !files.isEmpty)
            && !photos.contains(where: \.preparing) && (photos.isEmpty || photoSupport(ref) == .available)
            && !files.contains(where: \.reading) && (files.isEmpty || fileSupport(ref) == .available)
    }
    /// Whether a thread's reply box holds something to send: words, photos or files.
    func replyHoldsAnything(_ ref: ThreadRef) -> Bool { boxHoldsAnything(.thread(ref), draftKey: ref.id) }
    func watcherBoxHoldsAnything(_ hostID: String) -> Bool { boxHoldsAnything(.watcher(hostID: hostID), draftKey: watcherDraftKey(hostID)) }
    private func boxHoldsAnything(_ box: PhotoBox, draftKey: String) -> Bool {
        draftPresenceStore.hasText(forKey: draftKey) || !photos(box).isEmpty || !files(box).isEmpty
    }
    func photos(_ ref: ThreadRef) -> [DraftPhoto] { photos(.thread(ref)) }
    func photos(_ box: PhotoBox) -> [DraftPhoto] { draftPhotos[box.id] ?? [] }
    func files(_ ref: ThreadRef) -> [DraftFile] { files(.thread(ref)) }
    func files(_ box: PhotoBox) -> [DraftFile] { draftFiles[box.id] ?? [] }
    /// The videos among a box's files, which wait in its photo strip as tiles (ADR-0131, November 9 amendment).
    func videos(_ box: PhotoBox) -> [DraftFile] { files(box).filter { $0.video != nil } }
    /// Whether this computer takes videos of up to 500 MB, keeps their parts on disk and lets an upload carry on.
    func stagesVideos(_ hostID: String) -> Bool { live[hostID]?.features.contains(VideoLimits.stagingFeature) == true }
    /// The one line beneath a box's photo strip for its videos: the one going, stopped or arriving from iCloud, else the
    /// last one up and ready.
    func videoLine(_ box: PhotoBox) -> VideoLine? {
        let videos = self.videos(box)
        let busy = videos.first { $0.video?.phase == .uploading } ?? videos.first { $0.video?.phase == .paused }
            ?? videos.first { file in file.video?.phase == .getting && file.video?.arriving.map { $0 > 0 && $0 < 1 } == true }
        guard let file = busy ?? videos.last(where: { $0.staged != nil }), let video = file.video else { return nil }
        let state: VideoState
        switch video.phase {
        case .getting: state = .arriving(video.arriving ?? 0)
        case .uploading:
            let left = video.stretchStart.flatMap { Videos.secondsLeft(sent: video.bytesSent, of: file.sizeBytes, from: video.stretchBytes, since: $0) }
            state = .uploading(sent: video.bytesSent, secondsLeft: left)
        case .paused: state = .paused(sent: video.bytesSent)
        case .ready: state = .ready
        }
        return VideoWords.line(name: file.name, sizeBytes: file.sizeBytes, duration: video.duration, state: state, computer: name(box.hostID))
    }
    func fileSupport(_ ref: ThreadRef) -> FileSupport { fileSupport(.thread(ref)) }
    /// Whether a reply box can take files: its computer keeps them only where its own `attach-any-file` answer is on, and
    /// Watcher's box only where that computer also takes them for Watcher (ADR-0131, October 28 amendment).
    func fileSupport(_ box: PhotoBox) -> FileSupport {
        let features = live[box.hostID]?.features ?? []
        if box.isWatcher, !features.contains(WatcherWire.filesFeature) { return FileSupport(online: online(box.hostID), features: []) }
        return FileSupport(online: online(box.hostID), features: features)
    }
    /// Whether a thread's computer hands its sent files back to open here (`attachment-files`).
    func opensSentFiles(_ hostID: String) -> Bool { live[hostID]?.features.contains(FileLimits.openingFeature) == true }
    func photoSupport(_ ref: ThreadRef) -> PhotoSupport { photoSupport(.thread(ref)) }
    func photoSupport(_ box: PhotoBox) -> PhotoSupport {
        let hostID = box.hostID, host = live[hostID]?.shell?.host, features = live[hostID]?.features ?? []
        switch box {
        case .thread(let ref): return PhotoSupport(online: online(hostID), thread: thread(ref), host: host, features: features)
        case .watcher: return PhotoSupport(online: online(hostID), watcher: watcherPage(hostID)?.current, host: host, features: features)
        }
    }
    /// A reply, answer or stop still on its way, as opposed to one its computer couldn't confirm.
    func isSending(_ item: PendingOperation) -> Bool { dispatchingOperations.keys.contains(item.id) || receiptFollowers[item.id] != nil }
    /// Stop waits only for another stop or an answer on its way; a reply, a queued reply, a steer, a removal or a settle
    /// never holds it.
    func canInterrupt(_ ref: ThreadRef) -> Bool {
        online(ref.hostID) && pending(for: ref).allSatisfy { ["reply", "queue", "steer", "remove", "settle", "restore"].contains($0.kind) }
            && thread(ref)?.status == "running" && (capabilities(for: ref)?.interrupt ?? false)
    }
    /// The thread's follow-up queue, in order, as the reply box shows it.
    func followups(_ ref: ThreadRef) -> [Followup] {
        FollowupQueue.items(live[ref.hostID]?.shell, threadID: ref.threadID, messages: shown(for: ref)?.messages)
    }
    /// Whether a queued message's card offers Steer now.
    func steerOffered(_ item: Followup, in ref: ThreadRef) -> Bool {
        guard let thread = self.thread(ref) else { return false }
        return FollowupQueue.steerOffered(item, thread: thread, capabilities: capabilities(for: ref))
    }
    /// Whether a press of Steer now would go now.
    func canSteer(_ item: Followup, in ref: ThreadRef) -> Bool {
        guard canAct(on: ref), steerOffered(item, in: ref), let thread = self.thread(ref), let shell = live[ref.hostID]?.shell else { return false }
        return FollowupQueue.steerClear(shell, thread: thread)
    }
    func canRemove(_ item: Followup, in ref: ThreadRef) -> Bool { canAct(on: ref) && FollowupQueue.removable(item) }
    /// Whether the thread offers Compact context at all.
    func compactionOffered(_ ref: ThreadRef) -> Bool {
        guard let thread = self.thread(ref) else { return false }
        return ContextCompaction.offered(capabilities(for: ref), thread: thread)
    }
    /// Why Compact context can't go now, in a few words, or nil when it can.
    func compactionHeld(_ ref: ThreadRef) -> String? {
        guard let thread = self.thread(ref) else { return String(localized: "This thread is no longer open", comment: "Why Compact context can't be pressed now") }
        if let held = actionHeld(ref) { return held }
        let detail = shown(for: ref)
        return ContextCompaction.held(thread, messages: detail?.messages,
                                      earlierAvailable: detail?.earlierAvailable == true || thread.earlierAvailable == true)
    }
    /// Why none of the thread's ••• actions can go now, or nil when they can: its computer is away, or hasn't confirmed the
    /// last one.
    func actionHeld(_ ref: ThreadRef) -> String? {
        if !online(ref.hostID) {
            return String(localized: "Available when \(name(ref.hostID)) is connected", comment: "Why a thread action can't be pressed now. %@ is the computer's name")
        }
        if !pending(for: ref).isEmpty || live[ref.hostID]?.shell?.busyThreadIds?.contains(ref.threadID) == true {
            return String(localized: "Available once \(name(ref.hostID)) confirms your last action", comment: "Why a thread action can't be pressed now. %@ is the computer's name")
        }
        return nil
    }
    /// What the thread offers for the Settled shelf, as the desktop's ••• does: Settle while it is open, Restore once it is
    /// settled on its own. One settled with its project, or one its provider closed, offers neither.
    func shelfAction(_ ref: ThreadRef) -> ShelfAction? {
        guard let thread = self.thread(ref) else { return nil }
        return shelfAction(thread, hostID: ref.hostID)
    }
    private func shelfAction(_ thread: ThreadSummary, hostID: String) -> ShelfAction? {
        let project = live[hostID]?.shell?.host.projects.first { $0.id == thread.projectId }
        if project?.workspaceSettledAt?.isEmpty == false { return nil }
        if thread.workspaceSettledAt?.isEmpty == false { return .restore }
        return ThreadGroups.isSettled(thread, project: project) ? nil : .settle
    }
    enum ShelfAction { case settle, restore }
    /// What a list row's long press offers for the shelf, read from the row's own thread so a whole list doesn't search the
    /// threads once per row, and whether its computer can take it now.
    func shelfOffer(_ row: HostedThread) -> ShelfOffer? {
        shelfAction(row.thread, hostID: row.ref.hostID).map { ShelfOffer(action: $0, held: actionHeld(row.ref) != nil) }
    }
    struct ShelfOffer: Equatable { let action: ShelfAction; let held: Bool }
    /// The Undo the banner offers: the thread must still stand where the press put it. One moved on another device, or
    /// held back from a new connection and not read here, has nothing to take back.
    var shelfUndoOffered: ShelfUndo? { shelfUndo.flatMap { shelfAction($0.ref) == $0.action ? $0 : nil } }
    /// Undo beside a confirmed Settle or Restore: the other one, as a press of its own. Settling is reversible, so it acts
    /// at once and offers this rather than asking first. A press its computer can't take yet says why instead.
    func undoShelf() async {
        guard let undo = shelfUndoOffered else { shelfUndo = nil; return }
        if let held = actionHeld(undo.ref) { feedback = held; return }
        feedback = nil
        await shelve(undo.ref, undo.action)
    }
    func canAnswer(_ request: AgentRequest, in ref: ThreadRef) -> Bool {
        guard canAct(on: ref), mayAnswer(ref.hostID), request.supported else { return false }
        let allowed = capabilities(for: ref)
        return request.kind == "permission" ? (allowed?.permissions ?? false) : (allowed?.questions ?? false)
    }

    // MARK: Starting and stopping

    init(keychain: KeychainStore = KeychainStore(),
         retryJitter: @escaping @Sendable () -> Double = { Double.random(in: 0.8...1.2) },
         retrySleep: @escaping @Sendable (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) },
         preparePhoto: @escaping @Sendable (Data, String) async throws -> PreparedPhoto = { try await PhotoPipeline.prepare($0, name: $1) },
         receiptSleep: @escaping @Sendable (UInt64) async throws -> Void = { try await Task.sleep(nanoseconds: $0) },
         photoLoadLimit: @escaping @Sendable () async throws -> Void = { try await Task.sleep(nanoseconds: 120_000_000_000) },
         videoArrivalLimit: @escaping @Sendable () async throws -> Void = { try await Task.sleep(nanoseconds: UInt64(VideoLimits.arrivalLimit * 1_000_000_000)) },
         readVideoFrame: @escaping @Sendable (URL) async -> VideoFrame = { await PhotoPipeline.videoFrame($0) },
         thumbnailCache: ThumbnailDiskCache = .shared) {
        self.keychain = keychain
        self.retrySleep = retrySleep
        self.retryJitter = retryJitter
        self.preparePhoto = preparePhoto
        self.receiptSleep = receiptSleep
        self.photoLoadLimit = photoLoadLimit
        self.videoArrivalLimit = videoArrivalLimit
        self.readVideoFrame = readVideoFrame
        self.thumbnailCache = thumbnailCache
        // Before anything publishes, so the open pages' watch counts every change but thread records alone. The model
        // publishes on the main actor, and the count moves before SwiftUI reads it.
        pageRevisionWatch = objectWillChange.sink { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                if self.publishingRecordsOnly { BenchProbe.count("model.publish.records") } else { self.pageRevision &+= 1; BenchProbe.count("model.publish.page") }
            }
        }
        // A video's temporary copy that a crash or a force quit left is removed at launch.
        videoCopies.removeAll()
        #if DEBUG && os(iOS)
        if DebugFlags.arguments.contains("--ui-fixture") {
            loadUIFixture()
            return
        }
        #endif
        loadComputers()
    }
    /// Secure storage may be locked during a prewarmed launch. Publish nothing until all reads succeed.
    private func loadComputers() {
        guard !storageReady else { return }
        let storageProblem = String(localized: "Secure connection details could not be read. Unlock this iPhone and return to Sotto.")
        do {
            // Query attributes once (`kSecReturnAttributes` + `kSecMatchLimitAll`, never `kSecReturnData`) so absent
            // optional accounts (`recovery-notices`, `legacy`, `pending-operations`) cost zero Keychain data XPC calls.
            let discoveredAccounts: [String]? = keychain.discoversExistingAccounts ? try keychain.accounts() : nil
            let presentAccounts: Set<String>? = discoveredAccounts.map(Set.init)
            func readItem<T: Decodable>(_ type: T.Type, account: String) throws -> T? {
                if let presentAccounts, !presentAccounts.contains(account) { return nil }
                return try keychain.read(type, account: account)
            }
            func readComputerItem(_ account: String) throws -> SavedComputer? {
                guard let computer = try readItem(SavedComputer.self, account: account) else { return nil }
                do { try computer.validate(); return computer }
                catch { throw KeychainStore.UndecodableItem(account: account) }
            }
            func allAccounts() throws -> [String] {
                if let discoveredAccounts { return discoveredAccounts }
                return try keychain.accounts()
            }
            var warnings: [String] = []
            let noticesAccount = "recovery-notices"
            let previousNotices: [String]
            var resetNotices = false
            do { previousNotices = try readItem([String].self, account: noticesAccount) ?? [] }
            catch is KeychainStore.UndecodableItem {
                // This is only notice bookkeeping. Healthy pairings must still load; actual
                // Keychain access failures keep refusing the load through the outer catch.
                previousNotices = []; resetNotices = true
            }
            var notices = Set(previousNotices)
            var unreadableComputers = 0
            func unreadableComputer(_ account: String) {
                if notices.insert(account).inserted { unreadableComputers += 1 }
            }
            var announceRecovery = false
            var index: [String]?
            var indexAccount: String? = ComputerStore.indexAccount
            var recoveredIndex = false
            do { index = try readItem([String].self, account: ComputerStore.indexAccount) }
            catch is KeychainStore.UndecodableItem {
                // Preserve the original bytes. A separate index keeps the recovered order on later
                // launches and is the one pairing and removal may update from now on.
                recoveredIndex = true; indexAccount = ComputerStore.recoveredIndexAccount
                let accounts = try allAccounts()
                announceRecovery = !accounts.contains(ComputerStore.recoveredIndexAccount)
                do { index = try readItem([String].self, account: ComputerStore.recoveredIndexAccount) }
                catch is KeychainStore.UndecodableItem { index = nil; indexAccount = nil }
                let discovered = accounts.filter { $0.hasPrefix("computer.") }.map { String($0.dropFirst("computer.".count)) }.sorted()
                index = (index ?? []) + discovered
            }
            var legacy: SavedComputer?
            do { legacy = try readComputerItem(ComputerStore.legacyAccount) }
            catch is KeychainStore.UndecodableItem { unreadableComputer(ComputerStore.legacyAccount) }
            let plan = ComputerStore.plan(index: index, legacy: legacy)
            var kept: [SavedComputer] = []
            for hostID in plan.index {
                do {
                    let computer = try plan.adopt.flatMap { $0.hostID == hostID ? $0 : nil }
                        ?? readComputerItem(ComputerStore.account(hostID))
                    if let computer, computer.hostID == hostID { kept.append(computer) }
                    else { unreadableComputer(ComputerStore.account(hostID)) }
                } catch is KeychainStore.UndecodableItem {
                    unreadableComputer(ComputerStore.account(hostID))
                }
            }
            var markers: [PendingOperation] = []
            do { markers = try readItem([PendingOperation].self, account: ComputerStore.pendingAccount) ?? [] }
            catch is KeychainStore.UndecodableItem {
                if notices.insert(ComputerStore.pendingAccount).inserted { warnings.append(Self.markersUnreadable) }
            }
            // All reads must succeed before migration writes: a locked item never looks missing.
            if let adopt = plan.adopt { try keychain.write(adopt, account: ComputerStore.account(adopt.hostID)) }
            if let indexAccount, recoveredIndex || plan.index != index { try keychain.write(plan.index, account: indexAccount) }
            if plan.removeLegacy { try keychain.remove(account: ComputerStore.legacyAccount) }
            if resetNotices || notices != Set(previousNotices) { try keychain.write(notices.sorted(), account: noticesAccount) }
            // A terminal answer saved by a build that still had Terminal mode has nothing left to settle it.
            let filteredMarkers = markers.filter { marker in
                marker.kind != "terminal-answer" && kept.contains { marker.matches(hostID: $0.hostID, clientID: $0.pairing.clientId) }
            }
            if !filteredMarkers.isEmpty || !pending.isEmpty { pending = filteredMarkers }
            computers = kept; computerIndexAccount = indexAccount
            var initialLive: [String: Live] = [:]
            initialLive.reserveCapacity(kept.count)
            for computer in kept { initialLive[computer.hostID] = Live() }
            live = initialLive
            storageReady = true
            if unreadableComputers > 0 { warnings.append(Self.pairingWarning(unreadableComputers)) }
            if announceRecovery {
                warnings.insert(kept.isEmpty ? String(localized: "The saved computer list could not be recovered.")
                                    : String(localized: "Recovered the saved computer list."), at: 0)
            }
            if !warnings.isEmpty { feedback = warnings.joined(separator: " "); pairFeedback = feedback }
            else {
                if feedback == storageProblem { feedback = nil }
                if pairFeedback == storageProblem { pairFeedback = nil }
            }
        } catch {
            feedback = storageProblem
            pairFeedback = feedback
        }
    }
    func phase(_ phase: ScenePhase) {
        foreground = phase == .active
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        if phase == .active {
            let wasStorageReady = storageReady
            loadComputers()
            guard !active || (!wasStorageReady && storageReady) else { return }; active = true
            guard storageReady else { return }
            activationConnection = Task { await reconnectAll() }
        } else if phase == .background {
            cancelDetailReload()
            retries.values.forEach { $0.cancel() }; retries.removeAll(); retryAttempts.removeAll(); retryingSince.removeAll()
            active = false; pairGeneration = UUID(); if working { working = false }
            modelsByHost.removeAll(); catalogRevisions.removeAll(); shellCatalogVersion.removeAll()
            holdDetail()
            for (hostID, connection) in connections { generations[hostID] = UUID(); connection.disconnect() }
            connecting.removeAll(); watches.removeAll(); watcherWatches.removeAll()
            // A computer that gave up stays given up: coming back connects only the others.
            let nextLive = live.mapValues { (state: Live) -> Live in
                var next = state; next.mayAnswer = false
                if next.status != .unreachable { next.status = .connecting }
                return next
            }
            if nextLive != live { live = nextLive }
        }
    }
    /// Wait for the connection work scheduled by activation, including delivery checks.
    func waitForActivation() async { await activationConnection?.value }
    /// Wait until every photo chosen so far has been prepared and staged, or has left its reply box.
    func waitForPhotos() async {
        await photoWork?.value
        for task in Array(stagingTasks.values) { _ = await task.value }
        await fileWork?.value
        await videoWork?.value
        for task in Array(fileStagingTasks.values) { _ = await task.value }
    }
    /// Connects every computer that hasn't given up. One that gave up waits for its Try again or Reconnect.
    func reconnectAll() async {
        let ids = computers.map(\.hostID).filter { status($0) != .unreachable }
        await withTaskGroup(of: Void.self) { group in
            for hostID in ids { group.addTask { await self.connect(hostID) } }
        }
    }
    /// Pull to refresh: reconnects every computer that hasn't given up, but returns once the ones that were
    /// reachable are back, rather than waiting out one still connecting. With none reachable, it waits for all.
    func refresh() async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        let started = computers.filter { status($0.hostID) != .unreachable }.map { computer in
            (reachable: online(computer.hostID), task: Task { await connect(computer.hostID) })
        }
        let awaited = started.contains { $0.reachable } ? started.filter { $0.reachable } : started
        for item in awaited { await item.task.value }
    }
    /// A fresh session, shell and open-thread detail from one computer. Only that computer's state changes.
    /// While the computer is already connecting, this waits for that attempt, delivery check included,
    /// rather than starting another, so a refresh or reconnect never returns before the computer is ready.
    func connect(_ hostID: String) async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard storageReady, active, let saved = computer(hostID) else { return }
        if connecting.contains(hostID) {
            await withCheckedContinuation { connectWaiters[hostID, default: []].append($0) }
            return
        }
        retries.removeValue(forKey: hostID)?.cancel()
        let current = UUID(); generations[hostID] = current; connecting.insert(hostID)
        shellSequences[hostID] = 0; watches[hostID] = nil; watcherWatches[hostID] = nil
        modelsByHost[hostID] = nil; catalogRevisions[hostID] = nil; shellCatalogVersion[hostID] = nil
        defer { if generations[hostID] == current { connecting.remove(hostID) } }
        update(hostID, sameCatalog: true) { $0.status = .connecting; $0.mayAnswer = false; $0.problem = nil; $0.connectProblem = nil }
        if selected?.hostID == hostID { cancelDetailReload(); holdDetail(); if detailProblem != nil { detailProblem = nil } }
        var helloCarriedWatcher = false
        // Hello's page is made after every send over an earlier connection ended: it says where their drafts stand.
        let proof = watcherDrafts[hostID]?.endedSends ?? [:]
        do {
            guard let endpoint = saved.endpoint else { throw ClientError.invalidHost }
            let greeting = try await connection(hostID).connect(endpoint: endpoint, pairing: saved.pairing, connectPath: saved.connect)
            guard generations[hostID] == current else { return }
            // The thread open here, as this iPhone last held it. One settled while the last connection lasted stayed
            // in that list but is left out of the new one, and it stays open as one read from the shelf does.
            let openHere = selected?.hostID == hostID ? selected.flatMap(thread) : nil
            try applyShell(greeting.value.shell, from: hostID, sequence: greeting.sequence, reconcileAnswers: false)
            update(hostID) {
                $0.status = .online
                // An older host can push a newer shell before hello finishes, without this field.
                if $0.shell?.clientCapabilities == nil { $0.mayAnswer = greeting.value.capabilities.mayAnswer }
                $0.features = greeting.value.features ?? []
            }
            // The shelf reads settled threads afresh on a new connection, keeping a settled one open here so it stays open.
            let listed = Set(greeting.value.shell.host.threads.map(\.id))
            olderSettled[hostID] = OlderSettled(keeping: openHere.flatMap { (kept: ThreadSummary) -> ThreadSummary? in
                let project = greeting.value.shell.host.projects.first { $0.id == kept.projectId }
                return !listed.contains(kept.id) && offersOlderSettled(hostID) && ThreadGroups.isSettled(kept, project: project) ? kept : nil })
            // Hello's shell was read before its features said whether this computer runs Watcher.
            if let page = greeting.value.shell.watcher { applyWatcher(page, from: hostID, proof: proof); helloCarriedWatcher = true }
            wasOnline.insert(hostID)
            if let selected, selected.hostID == hostID, thread(selected) == nil, selected != openedUnlisted { clearSelected() }
        } catch {
            guard generations[hostID] == current else { return }
            connections[hostID]?.disconnect()
            if let problem = error as? ConnectProblem {
                connectionEnded(hostID, problem: problem.localizedDescription, retrying: problem == .missingComputer, connectProblem: problem)
                return
            }
            var retrying = true
            if let error = error as? ClientError {
                switch error {
                case .invalidIdentity, .invalidProtocol, .invalidHost, .rejected: retrying = false
                default: break
                }
            }
            connectionEnded(hostID, problem: problemWords(error, hostID: hostID), retrying: retrying)
            return
        }
        retries.removeValue(forKey: hostID)?.cancel()
        // A video's upload that stopped carries on, from the parts this computer holds, without waiting for Send.
        carryOnVideos(hostID)
        // A refused or slow thread read does not mean the computer's connection was lost.
        do { try await observeAndRead(hostID) }
        catch { if generations[hostID] == current { detailProblem = String(localized: "This thread could not be loaded. Nothing was lost. Try again.") } }
        if generations[hostID] == current, !helloCarriedWatcher { await readWatcher(hostID) }
        await checkDelivery(hostID)
        // A Stop all whose outcome is still unknown is read once this attempt is over: a computer still carrying it out
        // can keep its receipt pending for minutes, and connecting must not wait on that.
        if generations[hostID] == current, watcherStops[hostID] != nil {
            Task { [weak self] in await self?.recoverWatcherStop(hostID) }
        }
    }
    /// A connection that failed or was lost. A computer that has been online is tried again quietly, reading
    /// Connecting, until its quiet retries run out; any other gives up: it reads Can't reach it, with the problem on its
    /// own page, and nothing connects it until the user presses Try again or Reconnect.
    private func connectionEnded(_ hostID: String, problem: String, retrying: Bool, connectProblem: ConnectProblem? = nil) {
        let since = retryingSince[hostID] ?? Date()
        if retrying, active, wasOnline.contains(hostID), (retryAttempts[hostID] ?? 0) < Self.quietRetries,
           Date().timeIntervalSince(since) < Self.quietRetryWindow {
            retryingSince[hostID] = since
            update(hostID) { $0.status = .connecting; $0.mayAnswer = false; $0.problem = problem }
            scheduleRetry(hostID)
            return
        }
        retries.removeValue(forKey: hostID)?.cancel(); retryAttempts[hostID] = nil; retryingSince[hostID] = nil; wasOnline.remove(hostID)
        update(hostID) { $0.status = .unreachable; $0.mayAnswer = false; $0.problem = problem; $0.connectProblem = connectProblem }
    }
    /// Why a connection failed, naming the computer as this iPhone does. A computer that didn't answer reads the same
    /// on either of phone access's ports.
    private func problemWords(_ error: Error, hostID: String) -> String {
        if error is URLError { return ClientError.hostUnreachable(name(hostID)).localizedDescription }
        if let error = error as? ClientError, case .hostUnreachable = error { return ClientError.hostUnreachable(name(hostID)).localizedDescription }
        return error.localizedDescription
    }
    private func scheduleRetry(_ hostID: String) {
        guard active, computer(hostID) != nil, retries[hostID] == nil else { return }
        let attempt = retryAttempts[hostID] ?? 0
        retryAttempts[hostID] = attempt + 1
        let delay = UInt64(min(30, Double(1 << min(attempt, 5)) * retryJitter()) * 1_000_000_000)
        let sleep = retrySleep
        retries[hostID] = Task { [weak self] in
            do { try await sleep(delay) } catch { return }
            guard !Task.isCancelled, let self, self.active, self.computer(hostID) != nil else { return }
            self.retries[hostID] = nil
            await self.connect(hostID)
        }
    }
    /// An attempt ends when its computer leaves `connecting`: it finished, or a disconnect, removal or
    /// the app going to the background ended it early.
    private func releaseConnectWaiters() {
        for hostID in Array(connectWaiters.keys) where !connecting.contains(hostID) {
            connectWaiters.removeValue(forKey: hostID)?.forEach { $0.resume() }
        }
    }
    private func connection(_ hostID: String) -> HostConnection {
        if let existing = connections[hostID] { return existing }
        let made = HostConnection()
        made.onTailnetAvailable = { [weak self] in Task { await self?.connect(hostID) } }
        made.onLiveness = { [weak self] in self?.retryAttempts[hostID] = nil; self?.retryingSince[hostID] = nil }
        made.onPush = { [weak self] frame, sequence in self?.push(frame, from: hostID, sequence: sequence) }
        made.onDisconnect = { [weak self] in
            guard let self else { return }
            generations[hostID] = UUID(); connecting.remove(hostID); watches[hostID] = nil; watcherWatches[hostID] = nil
            modelsByHost[hostID] = nil; catalogRevisions[hostID] = nil; shellCatalogVersion[hostID] = nil
            if selected?.hostID == hostID { cancelDetailReload(); holdDetail() }
            connectionEnded(hostID, problem: ClientError.disconnected.localizedDescription, retrying: true)
        }
        connections[hostID] = made
        return made
    }
    @discardableResult private func update(_ hostID: String, sameCatalog: Bool = false, _ change: (inout Live) -> Void) -> Bool {
        guard computer(hostID) != nil else { return false }
        let before = live[hostID]
        var state = before ?? Live(); change(&state)
        // Setting `live` publishes on the whole model, so a state that changed nothing is left as it was.
        if let before, state.equals(before, sameCatalog: sameCatalog) && !Self.publishesEverything { return false }
        // A push that moved only thread records, as each working thread's does, leaves `pageRevision` where it was: the
        // open thread's page and Watcher's page watch the records they show (`OpenPageWatch`), not every one.
        publishingRecordsOnly = before.map { state.equalsBesideThreadRecords($0, sameCatalog: sameCatalog) } ?? false
        live[hostID] = state
        publishingRecordsOnly = false
        return true
    }

    // MARK: Adding a computer

    func showAddStep(_ step: AddStep, feedback: String? = nil) {
        addStep = step; found = nil; pairFeedback = feedback
    }
    func startAdding() { showAddStep(.choose); adding = true }
    /// The sheet closed. A code already spent still finishes pairing; anything else is dropped.
    func closeAdding() { adding = false; pairGeneration = UUID(); working = false; showAddStep(.choose) }

    /// Both entry points stop at confirmation. A new pairing spends the link at the first handshake.
    func readConnectLink(_ text: String) {
        guard !working else { return }
        if !computers.isEmpty { adding = true }
        do {
            let link = try ConnectLink(reading: text)
            showAddStep(.confirm(link))
            // The link has no name. Only a saved computer with the same key can be named before Pair.
            if let known = pairedComputer(for: link), known.connect?.relayAddress == link.relayAddress {
                pairFeedback = alreadyPaired(known)
            }
        } catch { showAddStep(.choose, feedback: Self.invalidLink) }
    }
    private static let invalidLink = String(localized: "This isn’t a valid Connect link. Nothing changed. Open Pair a phone on the computer and scan the new code.", comment: "A QR code or a link opened in Sotto could not be read as a Connect link.")

    private func pairedComputer(for link: ConnectLink) -> SavedComputer? {
        computers.first { $0.connect?.matches(link) == true }
    }

    private func alreadyPaired(_ existing: SavedComputer) -> String {
        String(localized: "This iPhone is already paired with \(existing.name). To pair it again, remove it in Computers first.", comment: "%@ is the computer's name. Computers is the name of a tab")
    }
    /// Step 1: find the computer from its machine name (or full address) and confirm Sotto answers there:
    /// on 8443, where phone access serves it, then on 10000, where it serves it when another app holds
    /// 8443, then on 443.
    func find(_ typed: String) async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard !working, storageReady else { return }; working = true; pairFeedback = nil
        let current = pairGeneration
        defer { if current == pairGeneration { working = false } }
        do {
            let candidates = try await HostFinder.candidates(typed)
            let finder = self.finder
            let hit = try await HostFinder.probe(candidates) { endpoint in try await finder.health(endpoint: endpoint) }
            guard current == pairGeneration else { return }
            if let existing = computer(hit.found.hostId) {
                pairFeedback = alreadyPaired(existing)
                return
            }
            found = FoundHost(endpoint: hit.endpoint, health: hit.found)
        } catch { if current == pairGeneration { pairFeedback = error.localizedDescription } }
    }
    /// Step 2: spend the code on the computer step 1 found.
    func pair(code typed: String) async {
        guard let found else { return }
        await pair {
            let code = try PairingCode.normalized(typed)
            let pairing = try await finder.pair(endpoint: found.endpoint, expectedHostID: found.health.hostId, code: code)
            return SavedComputer(address: found.endpoint.url.absoluteString, pairing: pairing, reportedName: found.health.computerName)
        }
    }

    func pair(link: ConnectLink) async {
        guard case .confirm(let current) = addStep, current == link, pairFeedback == nil else { return }
        let saved = pairedComputer(for: link)
        if let saved {
            guard !working, storageReady, saved.connect?.relayAddress != link.relayAddress else { return }
            let generation = pairGeneration
            working = true
            do {
                let updated = try await saved.updatingRelay(from: link, verify: finder.verifyRelay)
                guard generation == pairGeneration else { return }
                guard let index = computers.firstIndex(of: saved) else { throw ClientError.invalidIdentity }
                try keychain.write(updated, account: ComputerStore.account(saved.hostID))
                computers[index] = updated
                closeAdding()
                await connect(saved.hostID)
                return
            } catch ConnectProblem.refused {
                // The computer forgot this phone. Verification left the link unused, so it can pair us afresh.
                guard generation == pairGeneration else { return }
                working = false
            } catch {
                guard generation == pairGeneration else { return }
                pairFeedback = error.localizedDescription; working = false
                return
            }
        }
        await pair(replacing: saved) {
            do { return try await finder.pair(link: link) }
            catch ConnectProblem.refused {
                throw ClientError.rejected(String(localized: "This Connect link may have expired or been used. Nothing changed. Make a new link on the computer and scan it again.", comment: "The computer refused a one-use Connect link."))
            } catch ConnectProblem.missingComputer {
                throw ClientError.rejected(String(localized: "The Connect relay can’t find this computer. Nothing changed. Check that the computer is on and scan a new Connect link.", comment: "The computer is absent from the Connect relay while pairing."))
            } catch ConnectProblem.keyChanged {
                throw ClientError.rejected(Self.invalidLink)
            } catch {
                throw ClientError.rejected(String(localized: "Sotto couldn’t finish pairing. Check the connection and try a new Connect link.", comment: "The connection failed while pairing, so the result on the computer is unknown."))
            }
        }
    }

    /// Check storage before spending either kind of code. Once spent, keep the pairing even after Cancel.
    private func pair(replacing saved: SavedComputer? = nil, _ redeem: () async throws -> SavedComputer) async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard !working, storageReady else { return }; working = true; pairFeedback = nil
        let current = pairGeneration
        do {
            try keychain.checkWritable()
            var computer = try await redeem()
            // Markers from an earlier pairing with this computer must never attach to the new client.
            let markers = pending.filter { $0.hostID != computer.hostID }
            var updated = computers
            var savedCredential = false
            do {
                // Only the saved pairing refused at the new address may be replaced.
                if let saved {
                    guard computer.hostID == saved.hostID, let index = updated.firstIndex(of: saved) else { throw ClientError.invalidIdentity }
                    computer.localName = saved.localName
                    updated[index] = computer
                } else {
                    if let existing = self.computer(computer.hostID) { throw ClientError.rejected(alreadyPaired(existing)) }
                    updated.append(computer)
                }
                try keychain.write(computer, account: ComputerStore.account(computer.hostID))
                savedCredential = true
                if saved == nil, let computerIndexAccount { try keychain.write(updated.map(\.hostID), account: computerIndexAccount) }
                try keychain.write(markers, account: ComputerStore.pendingAccount)
            } catch {
                // Roll back before the network wait: Cancel can open another Add flow while
                // revocation waits, and that flow may save a newer pairing for this computer.
                if savedCredential, let saved {
                    try? keychain.write(saved, account: ComputerStore.account(saved.hostID))
                } else if savedCredential {
                    try? keychain.remove(account: ComputerStore.account(computer.hostID))
                    if let computerIndexAccount { try? keychain.write(computers.map(\.hostID), account: computerIndexAccount) }
                }
                if let endpoint = computer.endpoint {
                    try? await finder.revoke(endpoint: endpoint, pairing: computer.pairing, connectPath: computer.connect)
                }
                throw error
            }
            pending = markers
            computers = updated
            live[computer.hostID] = Live()
            // Sheet state belongs to whichever Add computer is open now; a pairing that finishes after
            // Cancel is saved but leaves a newer sheet alone.
            if current == pairGeneration { showAddStep(.choose); working = false; adding = false }
            await connect(computer.hostID)
        } catch {
            guard current == pairGeneration else { return }
            pairFeedback = error.localizedDescription; working = false
        }
    }

    // MARK: Looking after a computer

    func rename(_ hostID: String, to typed: String) {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard var computer = self.computer(hostID) else { return }
        computer.localName = ComputerName.cleaned(typed)
        do {
            try keychain.write(computer, account: ComputerStore.account(hostID))
            computers = computers.map { $0.hostID == hostID ? computer : $0 }
        } catch { feedback = error.localizedDescription }
    }
    /// Revokes this iPhone on the computer where it can be reached, then forgets the computer here either way.
    func remove(_ hostID: String) async {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        guard storageReady, removing == nil, let saved = computer(hostID) else { return }
        removing = hostID
        defer { removing = nil }
        var outcome = Revocation.confirmed
        if let endpoint = saved.endpoint {
            do { try await connection(hostID).revoke(endpoint: endpoint, pairing: saved.pairing, connectPath: saved.connect) }
            catch is URLError { outcome = .unreachable }
            catch ClientError.hostUnreachable(_) { outcome = .unreachable }
            catch { outcome = .unconfirmed }
        } else { outcome = .unconfirmed }
        // The item goes first: an index entry without its item is skipped at launch, and markers for a
        // computer that isn't there are dropped then too, so the later writes can fail without harm.
        do { try keychain.remove(account: ComputerStore.account(hostID)) } catch { feedback = error.localizedDescription; return }
        let rest = computers.filter { $0.hostID != hostID }
        let markers = pending.filter { $0.hostID != hostID }
        if let computerIndexAccount { try? keychain.write(rest.map(\.hostID), account: computerIndexAccount) }
        try? keychain.write(markers, account: ComputerStore.pendingAccount)
        retries.removeValue(forKey: hostID)?.cancel(); retryAttempts[hostID] = nil; retryingSince[hostID] = nil; wasOnline.remove(hostID)
        generations[hostID] = UUID(); connecting.remove(hostID)
        connections[hostID]?.close(); connections[hostID] = nil
        let gone = Set(pending.filter { $0.hostID == hostID }.map(\.id))
        computers = rest; live[hostID] = nil; if pending != markers { pending = markers }
        watches[hostID] = nil; watcherWatches[hostID] = nil; watcherStore.setPage(nil, for: hostID)
        watcherMetaStore.set(nil, for: hostID)
        modelsByHost[hostID] = nil; catalogRevisions[hostID] = nil; shellCatalogVersion[hostID] = nil
        if chosenWatcherHost == hostID { chosenWatcherHost = nil }
        watcherDrafts[hostID] = nil; watcherSending[hostID] = nil; watcherSendingPhotos[hostID] = nil; watcherSendingFiles[hostID] = nil
        watcherPermissionPicks[hostID] = nil; watcherSettingPicks[hostID] = nil
        watcherSetAside[hostID] = nil; watcherStops[hostID] = nil; watcherReadProblems[hostID] = nil
        if selected?.hostID == hostID {
            clearSelected()
        }
        if detailStore.held?.ref.hostID == hostID { detailStore.held = nil; syncDetailMeta() }
        if show == .only(hostID) { show = .all }
        let prefix = hostID + "/"
        if drafts.keys.contains(where: { $0.hasPrefix(prefix) }) { drafts = drafts.filter { !$0.key.hasPrefix(prefix) } }
        if failedReplies.keys.contains(where: { $0.hasPrefix(prefix) }) { failedReplies = failedReplies.filter { !$0.key.hasPrefix(prefix) } }
        if draftPhotos.keys.contains(where: { $0.hasPrefix(prefix) }) { draftPhotos = draftPhotos.filter { !$0.key.hasPrefix(prefix) } }
        if failedPhotos.keys.contains(where: { $0.hasPrefix(prefix) }) { failedPhotos = failedPhotos.filter { !$0.key.hasPrefix(prefix) } }
        if draftFiles.keys.contains(where: { $0.hasPrefix(prefix) }) { draftFiles = draftFiles.filter { !$0.key.hasPrefix(prefix) } }
        if failedFiles.keys.contains(where: { $0.hasPrefix(prefix) }) { failedFiles = failedFiles.filter { !$0.key.hasPrefix(prefix) } }
        if photoNotices.keys.contains(where: { $0.hasPrefix(prefix) }) { photoNotices = photoNotices.filter { !$0.key.hasPrefix(prefix) } }
        if !gone.isEmpty {
            if submitted.keys.contains(where: { gone.contains($0) }) { submitted = submitted.filter { !gone.contains($0.key) } }
            if submittedPhotos.keys.contains(where: { gone.contains($0) }) { submittedPhotos = submittedPhotos.filter { !gone.contains($0.key) } }
            if submittedFiles.keys.contains(where: { gone.contains($0) }) { submittedFiles = submittedFiles.filter { !gone.contains($0.key) } }
            for id in gone {
                if dispatchingOperations[id] != nil { dispatchingOperations[id] = nil }
                if receiptFollowers[id] != nil { receiptFollowers[id] = nil }
            }
        }
        largeRequests[hostID] = nil
        uploads[hostID] = nil
        sweepVideoCopies()
        let words = outcome.words(name: saved.name, clientID: saved.pairing.clientId)
        if case .confirmed = outcome { confirm(words) } else { feedback = words }
        // With nothing left paired the app goes back to the pairing steps, which show this instead.
        if rest.isEmpty { pairFeedback = words }
    }
    private enum Revocation {
        case confirmed, unreachable, unconfirmed
        func words(name: String, clientID: String) -> String {
            let command = Interface.isolated("--revoke-client \(clientID)")
            let there = String(localized: "Remove it there too: in Settings › Hosts & phones on \(name). For a computer without a screen, use Phones on its row in Settings › Hosts & phones on your main computer, or its \(command) command.", comment: "Settings › Hosts & phones and Phones name places in Sotto on the desktop. The first placeholder is the computer's name; the second is a command line, such as --revoke-client followed by an ID")
            switch self {
            case .confirmed: return String(localized: "Removed \(name).", comment: "%@ is the computer's name")
            case .unreachable:
                return String(localized: "Removed \(name) from this iPhone. It couldn’t be reached, so it still lists this iPhone.", comment: "%@ is the computer's name") + " " + there
            case .unconfirmed:
                return String(localized: "Removed \(name) from this iPhone, but couldn’t confirm removal there, so it may still list this iPhone.", comment: "%@ is the computer's name") + " " + there
            }
        }
    }

    // MARK: The open thread

    func select(_ ref: ThreadRef?) async {
        cancelDetailReload()
        let previous = selected
        // Only the thread just left is held on screen if opened again, until a fresh copy is read; another thread
        // starts empty (ADR-0033).
        holdDetail()
        if let ref, detailStore.held?.ref != ref { detailStore.held = nil }
        if selected != ref { selected = ref }
        if detailProblem != nil { detailProblem = nil }
        detailVersion += 1
        openedUnlisted = ref.flatMap { thread($0) == nil && offersOlderSettled($0.hostID) ? $0 : nil }
        syncDetailMeta()
        let selection = UUID()
        threadSelectionGeneration = selection
        guard threadSelectionGeneration == selection, !Task.isCancelled else { return }
        #if DEBUG && os(iOS)
        if isUIFixture, let ref, ref.hostID == benchLaptop, ref.threadID == BenchWire.longThreadID, let frame = benchLongFrame {
            // The benchmarks' long thread is read as a computer's `detail` push, through the frame reader and `push`.
            let data = await frame.value
            guard selected == ref else { return }
            await benchDeliver(data, kind: "detail")
            BenchDriver.detailApplied()
            return
        }
        if isUIFixture {
            let detail = ref.flatMap { fixtureDetails[$0.id] }
            if fixtureSlowDetail, let ref {
                try? await Task.sleep(nanoseconds: 800_000_000)
                guard !fixtureStopped, selected == ref else { return }
            }
            guard !fixtureStopped else { return }
            openDetail = detail
            if fixtureReconnecting, let ref, detail != nil {
                try? await Task.sleep(nanoseconds: 500_000_000)
                guard !fixtureStopped, selected == ref else { return }
                // As `connect` does when a computer that was online is tried again: the thread as last read stays.
                holdDetail()
                update(ref.hostID) { $0.status = .connecting; $0.mayAnswer = false }
            }
            return
        }
        #endif
        if let previous, previous.hostID != ref?.hostID, online(previous.hostID), let before = connections[previous.hostID] {
            // Unsubscribe the previous computer without blocking opening the newly chosen thread on another computer.
            Task { _ = try? await before.call(["op": .string("observe"), "threadIds": .array([])]) }
        }
        // Another thread may have been opened, or its computer reconnected, while the last one was let go.
        guard let ref, selected == ref, threadSelectionGeneration == selection, !Task.isCancelled, online(ref.hostID) else { return }
        let current = generations[ref.hostID]
        do { try await observeAndRead(ref.hostID) }
        catch { if generations[ref.hostID] == current, selected == ref { detailProblem = String(localized: "This thread could not be loaded. Nothing was lost. Try again.") } }
    }
    /// Tells one computer which of its threads is open here, and reads that thread.
    private func observeAndRead(_ hostID: String) async throws {
        guard let connection = connections[hostID], let current = generations[hostID] else { return }
        let ref = selected?.hostID == hostID ? selected : nil
        _ = try await connection.call(["op": .string("observe"), "threadIds": .array(ref.map { [.string($0.threadID)] } ?? [])])
        guard generations[hostID] == current, let ref, ref == selected else { return }
        // observe sends the initial detail before acknowledging. Do not download it twice.
        if openDetail?.threadId == ref.threadID { return }
        let version = detailVersion
        let next = try await connection.call(["op": .string("detail"), "threadId": .string(ref.threadID)], as: Optional<ThreadDetail>.self)
        try applyDetail(next, ref: ref, epoch: current, versionAtRead: version)
    }
    private func cancelDetailReload() {
        detailReload?.cancel(); detailReload = nil; detailReloadID = nil; detailWantedRevision = 0
    }
    /// Several deltas can arrive after a gap. One full read repairs the base for all of them.
    private func reloadDetail(_ ref: ThreadRef) {
        guard detailReload == nil, selected == ref, let connection = connections[ref.hostID], let epoch = generations[ref.hostID] else { return }
        let id = UUID(); detailReloadID = id
        let version = detailVersion
        detailReload = Task { [weak self] in
            guard let self else { return }
            var repeatRead = false
            defer {
                if detailReloadID == id {
                    detailReload = nil; detailReloadID = nil
                    if repeatRead { reloadDetail(ref) }
                }
            }
            do {
                let next = try await connection.call(["op": .string("detail"), "threadId": .string(ref.threadID)], as: Optional<ThreadDetail>.self)
                guard !Task.isCancelled else { return }
                try applyDetail(next, ref: ref, epoch: epoch, versionAtRead: version)
                // A newer delta may have arrived during the read/decode. Do not lose the final
                // update just because a repair was already in flight when it arrived.
                repeatRead = next != nil && selected == ref && generations[ref.hostID] == epoch
                    && (openDetail?.revision ?? 0) < detailWantedRevision
            } catch {
                if !Task.isCancelled, selected == ref, generations[ref.hostID] == epoch {
                    detailProblem = String(localized: "This thread could not be refreshed. Nothing was lost. Try again.")
                }
            }
        }
    }
    /// `widened`: a step window moved back (ADR-0194) answers with the revision the phone may already hold, and still
    /// takes its place. Whether it was taken.
    @discardableResult
    private func applyDetail(_ next: ThreadDetail?, ref: ThreadRef, epoch: UUID, versionAtRead: Int? = nil,
                             widened: Bool = false, changeKind: DetailChangeKind = .full, activityChanged: Bool = true) throws -> Bool {
        guard let now = generations[ref.hostID], epoch == now, ref == selected else { return false }
        if let next, next.threadId != ref.threadID { throw ClientError.invalidIdentity }
        guard SnapshotGuard.accepts(requestGeneration: epoch, currentGeneration: now,
                                    requestedThread: ref.id, selectedThread: selected?.id,
                                    incomingRevision: next?.revision, currentRevision: openDetail?.revision,
                                    changedSinceRead: versionAtRead.map { $0 != detailVersion } ?? false) else { return false }
        if let next, next.revision == openDetail?.revision, !widened { return true }
        if detailStore.held != nil { detailStore.held = nil }
        setOpenDetail(next, change: changeKind, activityChanged: activityChanged)
        detailVersion += 1
        if detailProblem != nil { detailProblem = nil }
        return true
    }
    func earlier(_ ref: ThreadRef) async {
        #if DEBUG && os(iOS)
        if isUIFixture {
            // As `applyDetail` takes a widened answer: in place of the copy held, at the same revision.
            guard selected == ref, let wider = fixtureEarlierDetails[ref.id] else { return }
            try? await Task.sleep(nanoseconds: 300_000_000)
            guard selected == ref else { return }
            openDetail = wider; detailVersion += 1
            return
        }
        #endif
        guard online(ref.hostID), selected == ref, let connection = connections[ref.hostID] else { return }
        let current = generations[ref.hostID]
        do {
            // A computer that cuts threads to a step window moves this phone's window back by 200 steps (ADR-0194);
            // one that doesn't widens the thread's own window by twenty turns, as a desktop's press does.
            // The answer is the thread from the window's new start, at the revision the phone may already hold, so it takes
            // that copy's place; one a delta overtook on the way is read again, from the same start.
            if live[ref.hostID]?.features.contains(StepWindow.feature) == true, let current {
                var version = detailVersion
                let wider = try await connection.call(StepWindow.earlier(threadID: ref.threadID), as: Optional<ThreadDetail>.self)
                var applied = try applyDetail(wider, ref: ref, epoch: current, versionAtRead: version, widened: true)
                // An update taken in while the answer was on its way leaves it older than the copy here. The thread is read
                // again, from the same start, and that copy is widened too: it comes at the revision the phone now holds,
                // which a plain read would take for nothing new, and the earlier messages would never show.
                var reads = 0
                while !applied, reads < 3, generations[ref.hostID] == current, selected == ref {
                    reads += 1; version = detailVersion
                    let again = try await connection.call(["op": .string("detail"), "threadId": .string(ref.threadID)], as: Optional<ThreadDetail>.self)
                    applied = try applyDetail(again, ref: ref, epoch: current, versionAtRead: version, widened: true)
                }
                return
            } else {
                let command = try Commands.loadEarlier(threadID: ref.threadID)
                _ = try await connection.call(["op": .string("command"), "command": command])
            }
            guard generations[ref.hostID] == current, selected == ref else { return }
            try await observeAndRead(ref.hostID)
        } catch { if generations[ref.hostID] == current { feedback = error.localizedDescription } }
    }

    // MARK: Replies, answers and stops, each to its thread's own computer

    /// Sends the reply box: its words, its photos, or both. The reply is marked before it goes, and from the
    /// first press until then a second press finds nothing to send, so one reply is never sent twice.
    func send(_ ref: ThreadRef) async {
        guard canSendReply(ref), computer(ref.hostID) != nil else { return }
        // The words as pressed. The reply box is locked while its photos are staged, so nothing typed
        // after the press joins a reply already on its way.
        let text = drafts[ref.id] ?? ""
        var images: [StagedImage] = [], stagedFiles: [StagedFile] = []
        if !photos(ref).isEmpty || !files(ref).isEmpty {
            preparingSends.insert(ref.id)
            var ready: [StagedImage]? = []
            if !photos(ref).isEmpty { ready = await readyPhotos(.thread(ref)) }
            var readyFiles: [StagedFile]? = []
            if ready != nil, !files(ref).isEmpty { readyFiles = await self.readyFiles(.thread(ref)) }
            preparingSends.remove(ref.id)
            guard let ready, let readyFiles else { return }
            images = ready; stagedFiles = readyFiles
        }
        // Nothing below waits until the marker is kept, so the checks hold when it is.
        guard canSend(ref), images.isEmpty || photoSupport(ref) == .available, stagedFiles.isEmpty || fileSupport(ref) == .available,
              let computer = self.computer(ref.hostID) else {
            if !images.isEmpty || !stagedFiles.isEmpty { photoNotices[ref.id] = String(localized: "Your reply wasn’t sent. It’s still in the reply box.") }
            return
        }
        let draft = UUID().uuidString
        // Read at the last moment: a turn that ended while the photos were staged takes the reply now, unqueued.
        let queuing = queuesReply(ref)
        do {
            let command = try queuing ? Commands.queue(threadID: ref.threadID, text: text, draftID: draft, images: images, files: stagedFiles)
                : Commands.prompt(threadID: ref.threadID, text: text, draftID: draft, images: images, files: stagedFiles)
            let operation = PendingOperation(hostID: ref.hostID, clientID: computer.pairing.clientId, threadID: ref.threadID,
                                             draftID: draft, kind: queuing ? "queue" : "reply")
            try remember(operation); submitted[operation.id] = text; drafts[ref.id] = ""
            if !queuing { sentFrom[operation.id] = replySentFrom(ref) }
            if !images.isEmpty { submittedPhotos[operation.id] = photos(ref); photosSent?(photos(ref), ref); draftPhotos[ref.id] = nil }
            if !stagedFiles.isEmpty { submittedFiles[operation.id] = files(ref); draftFiles[ref.id] = nil }
            if photoNotices[ref.id] != nil { photoNotices[ref.id] = nil }
            #if DEBUG && os(iOS)
            if isUIFixture { await deliverFixtureReply(text, operation: operation); return }
            #endif
            await dispatch(command, operation: operation)
        } catch { feedback = error.localizedDescription }
    }

    // MARK: Shared to Sotto (ADR-0157)

    private static var takenSharesFolder: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("Shared", isDirectory: true)
    }
    #if DEBUG && os(iOS)
    private static var fixtureShareGroupFolder: URL {
        FileManager.default.temporaryDirectory.appendingPathComponent("ui-share-group", isDirectory: true)
    }
    #endif
    /// Takes what the share extension left in the App Group's inbox, when Sotto opens or comes forward, and puts it in
    /// Watcher's box: its words in the text field, its photos and files attached, the caret in the field. Several shares
    /// waiting go in together. Where no computer shows this iPhone Watcher, they go in the next new thread instead.
    func takeShares() {
        #if DEBUG && os(iOS)
        guard !fixtureStopped else { return }
        #endif
        guard shareDelivery == nil, heldShare == nil, let container = shareContainer else { return }
        let shares = ShareInbox.pending(in: container)
        guard !shares.isEmpty else { return }
        // Moved into this app's own temporary folder, so the extension never writes over a share being read. Anything there
        // from before this launch is what a crash left mid-read, and goes.
        let taken = Self.takenSharesFolder
        if !sharesSwept { sharesSwept = true; try? FileManager.default.removeItem(at: taken) }
        try? FileManager.default.createDirectory(at: taken, withIntermediateDirectories: true)
        var arrival = SharedArrival()
        for share in shares {
            let moved = taken.appendingPathComponent(share.folder.lastPathComponent, isDirectory: true)
            guard (try? FileManager.default.moveItem(at: share.folder, to: moved)) != nil else { continue }
            arrival.folders.append(moved)
            if !share.manifest.words.isEmpty { arrival.words.append(share.manifest.words) }
            arrival.files += share.manifest.files.prefix(ShareInbox.itemsMax).map { moved.appendingPathComponent($0) }
        }
        guard !arrival.folders.isEmpty else { return }
        shareDelivery = Task { [weak self] in
            await self?.deliver(arrival)
            guard !Task.isCancelled else { return }
            self?.shareDelivery = nil
            // One that came while this one was on its way.
            self?.takeShares()
        }
    }
    private var shareContainer: URL? {
        #if DEBUG && os(iOS)
        // The journeys build unsigned, with no App Group, so their shares wait in a folder of the app's own.
        if isUIFixture { return Self.fixtureShareGroupFolder }
        #endif
        return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: ShareInbox.appGroup)
    }
    /// Waits, a few seconds at most, for a computer still being reached to show Watcher before sending a share elsewhere.
    private func deliver(_ arrival: SharedArrival) async {
        for _ in 0..<60 {
            guard !Task.isCancelled else { return }
            if let hostID = watcherHostID, online(hostID), let page = watcherPage(hostID) {
                // A message on its way holds the box; the share waits for it.
                if page.current != nil, !preparingSends.contains(PhotoBox.watcher(hostID: hostID).id) {
                    put(arrival, in: .watcher(hostID: hostID))
                    shareOpened = .watcher
                    return
                }
                // Watcher's computer is here but runs no Watcher now: it can't take a message.
                if page.current == nil { break }
            } else if !computers.contains(where: { (live[$0.hostID]?.status ?? .connecting) == .connecting }) { break }
            try? await Task.sleep(for: .milliseconds(250))
            guard !Task.isCancelled else { return }
        }
        guard !Task.isCancelled else { return }
        heldShare = arrival
        shareOpened = .newThread
    }
    /// A new thread opened from the sheet a share opened takes the share.
    func newThreadOpened(_ ref: ThreadRef) {
        guard let held = heldShare else { return }
        heldShare = nil
        put(held, in: .thread(ref))
        // A share that came while this one waited for its thread is taken now.
        takeShares()
    }
    /// The new thread's sheet closed without a thread: the share it held goes.
    func newThreadClosed() {
        guard let held = heldShare else { return }
        heldShare = nil
        held.folders.forEach { try? FileManager.default.removeItem(at: $0) }
        takeShares()
    }
    /// The one line the new thread's sheet shows while it holds a share.
    var shareNotice: String? {
        heldShare == nil ? nil : String(localized: "Watcher can’t take messages on this iPhone now, so what you shared goes in a new thread.")
    }
    private func put(_ arrival: SharedArrival, in box: PhotoBox) {
        let words = arrival.words.joined(separator: "\n"), draft = drafts[box.id] ?? ""
        if !words.isEmpty { drafts[box.id] = draft.isEmpty ? words : draft + "\n" + words }
        // Any image goes as a photo, made ready as one from the library is, HEIC included; the rest go as files.
        let photos = arrival.files.filter { UTType(filenameExtension: $0.pathExtension)?.conforms(to: .image) == true }
        attach(box, photos: photos.map { url in
            PhotoSource(name: url.deletingPathExtension().lastPathComponent) { try await Task.detached { try Data(contentsOf: url) }.value }
        }, files: arrival.files.filter { !photos.contains($0) }.map { url in
            FileSource(name: url.lastPathComponent, sizeBytes: try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) {
                try await Task.detached { try Data(contentsOf: url) }.value
            }
        })
        focusRequest = box.id
        // The box holds the bytes once they are read; the copies go then.
        let work = (photoWork, fileWork), folders = arrival.folders
        Task.detached {
            await work.0?.value; await work.1?.value
            folders.forEach { try? FileManager.default.removeItem(at: $0) }
        }
    }

    // MARK: Photos in the reply box

    func attachPhotos(_ ref: ThreadRef, from sources: [PhotoSource]) { attachPhotos(.thread(ref), from: sources) }
    func removePhoto(_ id: UUID, from ref: ThreadRef) { removePhoto(id, from: .thread(ref)) }
    /// Adds photos to a reply box. Each is prepared off the main actor and staged on the box's computer in the
    /// order chosen, one at a time, so several large photos are never held decoded at once.
    func attachPhotos(_ box: PhotoBox, from sources: [PhotoSource]) {
        guard !sources.isEmpty, photoSupport(box) == .available, !preparingSends.contains(box.id) else { return }
        // Files count toward the eight (ADR-0131).
        let room = PhotoLimits.count - photos(box).count - files(box).count
        guard room > 0 else { photoNotices[box.id] = files(box).isEmpty ? box.photoLimitWords : FileWords.full; return }
        let added = sources.prefix(room).map { (photo: DraftPhoto(), source: $0) }
        draftPhotos[box.id, default: []] += added.map { $0.photo }
        attachHaptics[box.id, default: 0] += 1
        let others = files(box).isEmpty ? box.photoLimitOthersWords : FileWords.othersNotAdded
        photoNotices[box.id] = sources.count > room ? others : nil
        let previous = photoWork
        photoWork = Task { [weak self] in
            await previous?.value
            for item in added { await self?.prepare(item.photo.id, in: box, from: item.source) }
        }
    }
    /// Why a marked copy can't go into this reply box now, or nil (ADR-0170, part 5): the box's own rules for a photo.
    func markedCopyRefusal(_ box: PhotoBox) -> String? {
        if let reason = photoSupport(box).reason(computer: name(box.hostID), watcher: box.isWatcher) { return reason }
        if preparingSends.contains(box.id) {
            return box.isWatcher ? String(localized: "Your message is being sent.", comment: "A message to Watcher is on its way, so its photos can't change")
                : String(localized: "Your reply is being sent.")
        }
        if PhotoLimits.count - photos(box).count - files(box).count > 0 { return nil }
        return files(box).isEmpty ? box.photoLimitWords : FileWords.full
    }
    /// Puts a marked copy into a reply box (ADR-0170, part 5), prepared and checked against the box's limits before it
    /// goes in, so a refusal comes back to the editor, which keeps the marks. Nil once it is in; staging then follows as
    /// for any photo.
    func attachMarkedCopy(_ box: PhotoBox, name: String, data: Data) async -> String? {
        if let refusal = markedCopyRefusal(box) { return refusal }
        do {
            let prepared = try await preparePhoto(data, name)
            // The box may have changed while the copy was prepared.
            if let refusal = markedCopyRefusal(box) { return refusal }
            if let refusal = sizeRefusal(prepared.byteCount, in: box) { return refusal }
            var photo = DraftPhoto()
            photo.prepared = prepared
            draftPhotos[box.id, default: []].append(photo)
            attachHaptics[box.id, default: 0] += 1
            photoNotices[box.id] = nil
            _ = staging(photo.id, in: box)
            return nil
        } catch {
            return (error as? PhotoPipelineError)?.errorDescription ?? (error as? ClientError)?.errorDescription ?? PhotoPipelineError.unreadable.errorDescription!
        }
    }
    /// Why a prepared photo of this many bytes can't join the box's other photos and files, or nil when it fits.
    /// `besides` is the photo itself, when it is already in the box. A computer that lists `video-staging` counts the box's
    /// videos on their own, apart from the 50 MB.
    private func sizeRefusal(_ byteCount: Int, in box: PhotoBox, besides id: UUID? = nil) -> String? {
        let others = photos(box).filter { $0.id != id }.compactMap { $0.prepared?.byteCount }
        guard Photos.fits(byteCount, with: others) else { return box.photosTooLargeWords }
        let staging = stagesVideos(box.hostID)
        let fileBytes = files(box).filter { !(staging && Videos.isVideo($0.mimeType)) }.map(\.sizeBytes).reduce(0, +)
        guard others.reduce(byteCount, +) + fileBytes <= FileLimits.bytesTogether else { return FileWords.tooLargeInTotal }
        return nil
    }
    func removePhoto(_ id: UUID, from box: PhotoBox) {
        guard !preparingSends.contains(box.id) else { return }
        dropPhoto(id, in: box, reason: nil)
    }
    private func prepare(_ id: UUID, in box: PhotoBox, from source: PhotoSource) async {
        // Removed while it waited its turn: nothing is read.
        guard photo(id, in: box) != nil else { return }
        do {
            let prepared = try await preparePhoto(try await loaded(source.load, for: id), source.name)
            guard photo(id, in: box) != nil else { return }
            if let refusal = sizeRefusal(prepared.byteCount, in: box, besides: id) { throw ClientError.rejected(refusal) }
            change(id, in: box) { $0.prepared = prepared }
            // Staged on its own, so a slow computer never holds up preparing photos for any other reply.
            _ = staging(id, in: box)
        } catch {
            // A photo the library couldn't hand over reads as one that couldn't be read.
            let reason = (error as? PhotoPipelineError)?.errorDescription ?? (error as? ClientError)?.errorDescription
            dropPhoto(id, in: box, reason: reason ?? PhotoPipelineError.unreadable.errorDescription!)
        }
    }
    /// A photo's original bytes, or `tooSlow` once the limit passes, so one that never arrives can't hold up the
    /// photos chosen after it, and removing the photo ends the wait at once. A load that ignores cancellation is
    /// left to finish on its own.
    private func loaded(_ load: @escaping @Sendable () async throws -> Data, for id: UUID) async throws -> Data {
        let waiting = PhotoLoad()
        photoLoads[id] = waiting
        defer { photoLoads[id] = nil }
        let limit = photoLoadLimit
        return try await withCheckedThrowingContinuation { continuation in
            waiting.continuation = continuation
            waiting.tasks = [
                Task { do { waiting.finish(.success(try await load())) } catch { waiting.finish(.failure(error)) } },
                Task { do { try await limit(); waiting.finish(.failure(PhotoPipelineError.tooSlow)) } catch {} },
            ]
        }
    }
    /// A photo's staging, started now unless it is already under way: a photo is never staged twice at once.
    private func staging(_ id: UUID, in box: PhotoBox) -> Task<Bool, Never>? {
        if let running = stagingTasks[id] { return running }
        guard let prepared = photo(id, in: box)?.prepared else { return nil }
        change(id, in: box) { $0.staging = true }
        let task = Task { [weak self] () -> Bool in
            let staged = await self?.requestStaging(prepared, as: id, in: box) ?? false
            self?.stagingTasks[id] = nil
            self?.change(id, in: box) { $0.staging = false }
            return staged
        }
        stagingTasks[id] = task
        return task
    }
    private func stage(_ id: UUID, in box: PhotoBox) async -> Bool { await staging(id, in: box)?.value ?? false }
    /// Stages one prepared photo on its thread's computer. A photo that couldn't reach it stays in the box and
    /// is staged when the reply is sent; one the computer refused for what it is leaves the box, with its reason.
    private func requestStaging(_ prepared: PreparedPhoto, as id: UUID, in box: PhotoBox) async -> Bool {
        let over = generations[box.hostID]
        do {
            let operation = try Photos.stage(name: prepared.name, mimeType: prepared.mimeType, base64: prepared.base64, dimensions: prepared.dimensions)
            let handle = try await largeRequest(on: box.hostID) { connection -> StagedImage in
                let handle = try await connection.call(operation, as: StagedImage.self)
                guard handle.valid else { throw ClientError.invalidProtocol }
                return handle
            }
            change(id, in: box) { $0.staged = handle; $0.stagedAt = Date(); $0.stagedGeneration = over }
            return true
        } catch let refusal as HostRefusal where refusal.failure.code == "invalid_request" {
            dropPhoto(id, in: box, reason: refusal.failure.message)
        } catch {}
        return false
    }
    /// Every photo in the reply box with a handle its computer still keeps: staged now if it never got there,
    /// or again if it has been there long enough to be let go. Nil, with the reason, when one can't be.
    private func readyPhotos(_ box: PhotoBox) async -> [StagedImage]? {
        // Only this reply's own photos are waited for: one still on its way is joined, not sent again.
        // Each photo is read as it is now, not as it was when the loop began: one staged meanwhile is not staged again.
        for id in photos(box).map(\.id) {
            // One that left the box while the reply waited, refused by the computer, makes it a reply the user
            // didn't press: nothing is sent, and the box says why.
            guard let photo = photo(id, in: box) else { return nil }
            guard stagingTasks[id] != nil || photo.needsStaging(generation: generations[box.hostID]) else { continue }
            guard await stage(id, in: box) else {
                if photoNotices[box.id] == nil {
                    photoNotices[box.id] = String(localized: "A photo couldn’t reach \(name(box.hostID)), so nothing was sent. Try again when it’s connected.", comment: "%@ is the computer's name")
                }
                return nil
            }
        }
        let current = photos(box)
        let staged = current.compactMap(\.staged)
        return !staged.isEmpty && staged.count == current.count ? staged : nil
    }
    private func photo(_ id: UUID, in box: PhotoBox) -> DraftPhoto? { draftPhotos[box.id]?.first { $0.id == id } }
    private func change(_ id: UUID, in box: PhotoBox, _ edit: (inout DraftPhoto) -> Void) {
        guard let index = draftPhotos[box.id]?.firstIndex(where: { $0.id == id }) else { return }
        edit(&draftPhotos[box.id]![index])
    }
    /// Takes a photo out of its reply box, saying why when it wasn't the user's choice.
    private func dropPhoto(_ id: UUID, in box: PhotoBox, reason: String?) {
        guard photo(id, in: box) != nil else { return }
        photoLoads[id]?.finish(.failure(CancellationError()))
        draftPhotos[box.id]?.removeAll { $0.id == id }
        if draftPhotos[box.id]?.isEmpty == true { draftPhotos[box.id] = nil }
        photoNotices[box.id] = reason
    }
    /// One large request at a time on each computer: it refuses a second image, either way, while one is on
    /// its way. Each waits for the one before it, whether that one worked or not.
    private func largeRequest<T: Sendable>(on hostID: String, _ work: @escaping @MainActor (HostConnection) async throws -> T) async throws -> T {
        let previous = largeRequests[hostID]
        let task = Task<T, Error> { [weak self] in
            await previous?.value
            guard let self, self.online(hostID), let connection = self.connections[hostID] else { throw ClientError.disconnected }
            return try await work(connection)
        }
        largeRequests[hostID] = Task { _ = try? await task.value }
        return try await task.value
    }
    // MARK: Files in the reply box (ADR-0131)

    func attachFiles(_ ref: ThreadRef, from sources: [FileSource]) { attachFiles(.thread(ref), from: sources) }
    func removeFile(_ id: UUID, from ref: ThreadRef) { removeFile(id, from: .thread(ref)) }
    /// Adds files to a reply box, a thread's or Watcher's. As on the desktop, nothing is attached when one is past the host's
    /// limits, and that is decided by the sizes the Files app gives, before any is read. Each is then read into memory and
    /// staged on the box's computer in the order chosen, one at a time.
    func attachFiles(_ box: PhotoBox, from sources: [FileSource]) {
        guard !sources.isEmpty, fileSupport(box) == .available, !preparingSends.contains(box.id) else { return }
        if let refusal = fileRefusal(adding: sources.map { (name: $0.name, bytes: $0.sizeBytes ?? 0) }, to: attachmentSizes(in: box), in: box) {
            photoNotices[box.id] = refusal; return
        }
        let added = sources.map { (file: DraftFile(name: $0.name, mimeType: Files.mimeType(forName: $0.name), sizeBytes: $0.sizeBytes ?? 0), source: $0) }
        draftFiles[box.id, default: []] += added.map { $0.file }
        photoNotices[box.id] = nil
        attachHaptics[box.id, default: 0] += 1
        let previous = fileWork
        fileWork = Task { [weak self] in
            await previous?.value
            for item in added { await self?.readFile(item.file.id, in: box, from: item.source) }
        }
    }
    func removeFile(_ id: UUID, from box: PhotoBox) {
        guard !preparingSends.contains(box.id) else { return }
        dropFile(id, in: box, reason: nil)
    }
    /// Photos, files and videos chosen together, from the photo library, Files, a paste or the share sheet. A photo goes as a
    /// photo, made ready as one from the library is, and is refused in the photos' own words where the box's model can't take
    /// photos. A video from the library or Files goes as a video (ADR-0131, November 9 amendment); everything else goes as a
    /// file. The whole choice is checked first: when its files and videos are past the limits, counting the photos chosen with
    /// them, nothing of it is attached.
    func attach(_ box: PhotoBox, photos: [PhotoSource], files: [FileSource], videos: [VideoSource] = []) {
        let photoRefusal = photos.isEmpty ? nil : photoSupport(box).reason(computer: name(box.hostID), watcher: box.isWatcher)
        // A box that takes no files still takes the photos chosen with them, and says why the files stayed out.
        if !files.isEmpty || !videos.isEmpty, let reason = fileSupport(box).reason(computer: name(box.hostID)) {
            if photoRefusal == nil { attachPhotos(box, from: photos) }
            photoNotices[box.id] = reason
            return
        }
        let chosenPhotos = photoRefusal == nil ? photos.count : 0
        let others = attachmentSizes(in: box) + Array(repeating: AttachmentSize(bytes: 0), count: chosenPhotos)
        if !files.isEmpty || !videos.isEmpty {
            // Files first, each held to a file's 25 MB, then all of it together.
            let fileSizes: [(name: String, bytes: Int)] = files.map { (name: $0.name, bytes: $0.sizeBytes ?? 0) }
            var added: [AttachmentSize] = fileSizes.map { AttachmentSize(bytes: $0.bytes, video: Videos.isVideo(Files.mimeType(forName: $0.name))) }
            added += videos.map { AttachmentSize(bytes: $0.sizeBytes ?? 0, video: true) }
            let refusal = fileRefusal(adding: fileSizes, to: [], in: box, eachOnly: true)
                ?? Videos.refusal(adding: added, to: others, computer: name(box.hostID), staging: stagesVideos(box.hostID))
            if let refusal { photoNotices[box.id] = refusal; return }
        }
        attachFiles(box, from: files)
        attachVideos(box, from: videos)
        if let photoRefusal { photoNotices[box.id] = photoRefusal } else { attachPhotos(box, from: photos) }
    }
    /// What a box holds, as its limits count it; `besides` leaves one of its files out.
    private func attachmentSizes(in box: PhotoBox, besides id: UUID? = nil) -> [AttachmentSize] {
        photos(box).map { AttachmentSize(bytes: $0.prepared?.byteCount ?? 0) }
            + files(box).filter { $0.id != id }.map { AttachmentSize(bytes: $0.sizeBytes, video: Videos.isVideo($0.mimeType)) }
    }
    /// Why files held in memory can't join a box holding `existing`, or nil. Each keeps a file's 25 MB, a pasted or shared
    /// video too, since only one chosen from the library or Files goes from a copy on disk; then the box's limits, where a
    /// computer that lists `video-staging` counts a video with the videos. With `eachOnly`, only the first.
    private func fileRefusal(adding files: [(name: String, bytes: Int)], to existing: [AttachmentSize], in box: PhotoBox, eachOnly: Bool = false) -> String? {
        if files.contains(where: { $0.bytes > FileLimits.bytesEach }) { return FileWords.tooLarge }
        guard !eachOnly else { return nil }
        let added = files.map { AttachmentSize(bytes: $0.bytes, video: Videos.isVideo(Files.mimeType(forName: $0.name))) }
        return Videos.refusal(adding: added, to: existing, computer: name(box.hostID), staging: stagesVideos(box.hostID))
    }
    private func readFile(_ id: UUID, in box: PhotoBox, from source: FileSource) async {
        // Removed while it waited its turn: nothing is read.
        guard file(id, in: box) != nil else { return }
        do {
            let bytes = try await loaded(source.load, for: id)
            guard file(id, in: box) != nil else { return }
            guard !bytes.isEmpty, let name = file(id, in: box)?.name else { throw ClientError.rejected(FileWords.empty) }
            // The size the Files app gave may not have been the file's own.
            if let refusal = fileRefusal(adding: [(name: name, bytes: bytes.count)], to: attachmentSizes(in: box, besides: id), in: box) {
                throw ClientError.rejected(refusal)
            }
            let digest = await Task.detached { Files.digest(bytes) }.value
            changeFile(id, in: box) { $0.bytes = bytes; $0.sizeBytes = bytes.count; $0.digest = digest }
            // Staged on its own, so a slow computer never holds up reading the files chosen after it.
            _ = fileStaging(id, in: box)
        } catch {
            let reason = (error as? PhotoPipelineError) == .tooSlow ? FileWords.tooSlow : (error as? ClientError)?.errorDescription
            dropFile(id, in: box, reason: reason ?? FileWords.unreadable)
        }
    }
    /// A file's staging, started now unless it is already under way: a file is never staged twice at once. A video's is
    /// `videoStaging`.
    private func fileStaging(_ id: UUID, in box: PhotoBox) -> Task<Bool, Never>? {
        if let running = fileStagingTasks[id] { return running }
        if file(id, in: box)?.video != nil { return videoStaging(id, in: box) }
        guard let file = file(id, in: box), let bytes = file.bytes, let digest = file.digest else { return nil }
        changeFile(id, in: box) { $0.progress = 0 }
        let task = Task { [weak self] () -> Bool in
            let staged = await self?.requestFileStaging(file.name, mimeType: file.mimeType, bytes: bytes, digest: digest, as: id, in: box) ?? false
            self?.fileStagingTasks[id] = nil
            self?.changeFile(id, in: box) { $0.progress = nil }
            return staged
        }
        fileStagingTasks[id] = task
        return task
    }
    /// Stages one file on its thread's computer with `stage-file-part`, its parts in order as one large request, so no other
    /// request on this iPhone comes between them, and as the computer's one upload for this client, so no video's parts do
    /// either: the computer keeps one upload a client. The last part's answer is the handle. A file that couldn't reach the
    /// computer stays in the box and is staged when the reply is sent; one the computer refused for what it is leaves the
    /// box, with its reason.
    private func requestFileStaging(_ name: String, mimeType: String, bytes: Data, digest: String, as id: UUID, in box: PhotoBox) async -> Bool {
        let over = generations[box.hostID]
        let ranges = Files.partRanges(bytes.count), upload = UUID()
        do {
            let handle = try await self.upload(on: box.hostID) { [weak self] () -> StagedFile in
                guard let self else { throw CancellationError() }
                return try await self.largeRequest(on: box.hostID) { [weak self] connection -> StagedFile in
                    for (index, range) in ranges.enumerated() {
                        // A file removed while it goes stops going; the computer lets the parts it has go.
                        guard self?.file(id, in: box) != nil else { throw CancellationError() }
                        let operation = try await Task.detached {
                            try Files.stagePart(uploadID: upload, index: index, count: ranges.count, name: name, mimeType: mimeType,
                                                sizeBytes: bytes.count, digest: digest, data: bytes.subdata(in: range))
                        }.value
                        let answer = try await connection.call(operation, as: Optional<StagedFile>.self)
                        self?.changeFile(id, in: box) { $0.progress = Double(index + 1) / Double(ranges.count) }
                        guard index == ranges.count - 1 else { if answer != nil { throw ClientError.invalidProtocol }; continue }
                        guard let answer, answer.valid, answer.digest == digest, answer.sizeBytes == bytes.count else { throw ClientError.invalidProtocol }
                        return answer
                    }
                    throw ClientError.invalidProtocol
                }
            }
            changeFile(id, in: box) { $0.staged = handle; $0.stagedAt = Date(); $0.stagedGeneration = over }
            return true
        } catch let refusal as HostRefusal where refusal.failure.code == "invalid_request" {
            dropFile(id, in: box, reason: refusal.failure.message)
        } catch {}
        return false
    }
    /// Every file in the reply box with a handle its computer still keeps, as `readyPhotos` does for photos.
    private func readyFiles(_ box: PhotoBox) async -> [StagedFile]? {
        for id in files(box).map(\.id) {
            guard let file = file(id, in: box) else { return nil }
            guard fileStagingTasks[id] != nil || file.needsStaging(generation: generations[box.hostID]) else { continue }
            guard await fileStaging(id, in: box)?.value ?? false else {
                if photoNotices[box.id] == nil {
                    photoNotices[box.id] = String(localized: "A file couldn’t reach \(name(box.hostID)), so nothing was sent. Try again when it’s connected.", comment: "%@ is the computer's name")
                }
                return nil
            }
        }
        let current = files(box)
        let staged = current.compactMap(\.staged)
        return !staged.isEmpty && staged.count == current.count ? staged : nil
    }
    private func file(_ id: UUID, in box: PhotoBox) -> DraftFile? { draftFiles[box.id]?.first { $0.id == id } }
    private func changeFile(_ id: UUID, in box: PhotoBox, _ edit: (inout DraftFile) -> Void) {
        guard let index = draftFiles[box.id]?.firstIndex(where: { $0.id == id }) else { return }
        edit(&draftFiles[box.id]![index])
    }
    /// Takes a file out of its reply box, saying why when it wasn't the user's choice. A video's temporary copy goes with it.
    private func dropFile(_ id: UUID, in box: PhotoBox, reason: String?) {
        guard file(id, in: box) != nil else { return }
        photoLoads[id]?.finish(.failure(CancellationError()))
        videoLoads[id]?.finish(.failure(CancellationError()))
        draftFiles[box.id]?.removeAll { $0.id == id }
        if draftFiles[box.id]?.isEmpty == true { draftFiles[box.id] = nil }
        photoNotices[box.id] = reason
        sweepVideoCopies()
    }
    /// One upload at a time to each computer: it keeps one upload for this client, and a first part replaces any other. A
    /// video's parts each go as a large request of their own, so a file waits for the whole video, not just its next part.
    private func upload<T: Sendable>(on hostID: String, _ work: @escaping @MainActor () async throws -> T) async throws -> T {
        let previous = uploads[hostID]
        let task = Task<T, Error> {
            await previous?.value
            return try await work()
        }
        uploads[hostID] = Task { _ = try? await task.value }
        return try await task.value
    }

    // MARK: Videos in the reply box (ADR-0131, November 9 amendment)

    /// Adds videos to a reply box, a thread's or Watcher's, where it takes files. Nothing is attached when one is past the
    /// limits, by the sizes known before any arrives: Files gives one, the photo library none. Each then arrives as its
    /// temporary copy, is checked again by its own size, hashed and has its frame read, one at a time, and starts uploading
    /// on its own. A computer without `video-staging` takes one of 25 MB or less, as a file.
    func attachVideos(_ box: PhotoBox, from sources: [VideoSource]) {
        guard !sources.isEmpty, fileSupport(box) == .available, !preparingSends.contains(box.id) else { return }
        if let refusal = Videos.refusal(adding: sources.map { AttachmentSize(bytes: $0.sizeBytes ?? 0, video: true) }, to: attachmentSizes(in: box),
                                        computer: name(box.hostID), staging: stagesVideos(box.hostID)) {
            photoNotices[box.id] = refusal
            return
        }
        let added = sources.map { source in
            (file: DraftFile(name: source.name, mimeType: Videos.mimeType(forName: source.name), sizeBytes: source.sizeBytes ?? 0, video: DraftVideo()),
             source: source)
        }
        draftFiles[box.id, default: []] += added.map { $0.file }
        for item in added { videoBoxes[item.file.id] = box }
        photoNotices[box.id] = nil
        attachHaptics[box.id, default: 0] += 1
        let previous = videoWork
        videoWork = Task { [weak self] in
            await previous?.value
            for item in added { await self?.readVideo(item.file.id, in: box, from: item.source) }
        }
    }
    private func readVideo(_ id: UUID, in box: PhotoBox, from source: VideoSource) async {
        // Removed while it waited its turn: nothing is fetched.
        guard file(id, in: box) != nil else { return }
        videosArriving += 1
        defer { videosArriving -= 1; sweepVideoCopies() }
        var copy: VideoCopy?
        do {
            let arrived = try await arrivedVideo(source, for: id, in: box)
            copy = arrived
            guard file(id, in: box) != nil else { throw CancellationError() }
            let url = arrived.url
            let size = try await Task.detached { try url.resourceValues(forKeys: [.fileSizeKey]).fileSize ?? 0 }.value
            guard size > 0 else { throw ClientError.rejected(FileWords.empty) }
            // The size Files gave, or none from the photo library, may not have been the video's own.
            if let refusal = Videos.refusal(adding: [AttachmentSize(bytes: size, video: true)], to: attachmentSizes(in: box, besides: id),
                                            computer: name(box.hostID), staging: stagesVideos(box.hostID)) {
                throw ClientError.rejected(refusal)
            }
            changeFile(id, in: box) {
                $0.name = arrived.name; $0.mimeType = Videos.mimeType(forName: arrived.name); $0.sizeBytes = size
                $0.video?.url = url; $0.video?.arriving = nil
            }
            heldVideoCopies.insert(url)
            // The box holds the copy now: it goes when the video leaves the box or its reply is taken.
            copy = nil
            let digest = try await Task.detached { try Videos.digest(of: url) }.value
            let frame = await readVideoFrame(url)
            guard file(id, in: box) != nil else { return }
            videoFrames.keep(frame, digest: digest)
            changeFile(id, in: box) {
                $0.digest = digest; $0.video?.poster = frame.poster; $0.video?.duration = frame.duration; $0.video?.phase = .paused
            }
            // Uploaded on its own, so a slow computer never holds up the videos chosen after it.
            _ = fileStaging(id, in: box)
        } catch {
            if let copy { videoCopies.remove(copy.url) }
            let reason: String?
            if (error as? PhotoPipelineError) == .tooSlow { reason = VideoWords.tooSlow }
            else if Videos.isOutOfSpace(error) { reason = VideoWords.noRoom }
            else { reason = (error as? ClientError)?.errorDescription }
            dropFile(id, in: box, reason: reason ?? FileWords.unreadable)
        }
    }
    /// A video's temporary copy, or `tooSlow` once ten minutes pass, so one that never arrives can't hold up the videos
    /// chosen after it, and removing the video ends the wait at once. How much has come from iCloud shows on its line.
    private func arrivedVideo(_ source: VideoSource, for id: UUID, in box: PhotoBox) async throws -> VideoCopy {
        let waiting = VideoLoad()
        videoLoads[id] = waiting
        defer { videoLoads[id] = nil }
        let limit = videoArrivalLimit, copies = videoCopies
        let arriving: @Sendable (Double) -> Void = { [weak self] value in
            Task { @MainActor in self?.changeFile(id, in: box) { $0.video?.arriving = value } }
        }
        return try await withCheckedThrowingContinuation { continuation in
            waiting.continuation = continuation
            waiting.tasks = [
                Task {
                    do {
                        let copy = try await source.copy(arriving)
                        // One that arrives after the wait was over is nobody's.
                        if !waiting.finish(.success(copy)) { copies.remove(copy.url) }
                    } catch { waiting.finish(.failure(error)) }
                },
                Task { do { try await limit(); waiting.finish(.failure(PhotoPipelineError.tooSlow)) } catch {} },
            ]
        }
    }
    /// A video's upload, started now unless it is already under way. It starts on its own once the video is ready, and
    /// carries on by itself when its computer is back, without waiting for Send.
    private func videoStaging(_ id: UUID, in box: PhotoBox) -> Task<Bool, Never>? {
        if let running = fileStagingTasks[id] { return running }
        guard let file = file(id, in: box), file.video?.url != nil, file.digest != nil else { return nil }
        let started = generations[box.hostID]
        changeFile(id, in: box) { $0.video?.phase = .uploading }
        let task = Task { [weak self] () -> Bool in
            let staged = await self?.requestVideoStaging(id, in: box) ?? false
            guard let self else { return staged }
            self.fileStagingTasks[id] = nil
            self.changeFile(id, in: box) { $0.video?.phase = staged ? .ready : .paused }
            // The connection was replaced while a part was on its way: carry on over the new one.
            if !staged, self.online(box.hostID), self.generations[box.hostID] != started, self.file(id, in: box) != nil {
                _ = self.fileStaging(id, in: box)
            }
            return staged
        }
        fileStagingTasks[id] = task
        return task
    }
    /// Stages one video on its box's computer from its temporary copy with `stage-file-part`. Each part is read from the
    /// copy when its turn comes and goes as a large request of its own, so photos and reads to that computer go between
    /// them, while the whole upload keeps the computer's one upload for this client, so no file's first part replaces it.
    /// Where the computer lists `video-staging`, an upload that stopped asks `file-upload-progress` and carries on from the
    /// parts the computer holds, or starts again under a new ID when it holds none; elsewhere the video goes as a file, from
    /// its first part. A video that couldn't reach its computer stays in the box, paused; one the computer refused for what
    /// it is leaves the box, with its reason.
    private func requestVideoStaging(_ id: UUID, in box: PhotoBox) async -> Bool {
        guard let file = file(id, in: box), let url = file.video?.url, let digest = file.digest else { return false }
        let hostID = box.hostID, name = file.name, mimeType = file.mimeType, sizeBytes = file.sizeBytes
        let ranges = Files.partRanges(sizeBytes), over = generations[hostID], resumable = stagesVideos(hostID)
        do {
            let handle = try await upload(on: hostID) { [weak self] () -> StagedFile in
                guard let self else { throw CancellationError() }
                var next = 0, restarted = false
                if resumable, let video = self.file(id, in: box)?.video, let uploadID = video.uploadID, video.partsDone > 0 {
                    let held = try await self.largeRequest(on: hostID) { connection in
                        try await connection.call(Videos.uploadProgress(uploadID: uploadID), as: Optional<FileUploadProgress>.self)
                    }
                    next = Videos.carryOn(from: held, count: ranges.count) ?? 0
                }
                let start = Videos.bytes(inParts: next, of: sizeBytes)
                self.changeFile(id, in: box) {
                    if next == 0 { $0.video?.restart(); $0.video?.uploadID = UUID() }
                    $0.video?.partsDone = next; $0.video?.bytesSent = start
                    $0.video?.stretchBytes = start; $0.video?.stretchStart = Date()
                    $0.progress = Double(start) / Double(sizeBytes)
                }
                var index = next
                while index < ranges.count {
                    // A video removed while it goes stops going; the computer lets the parts it has go.
                    guard let uploadID = self.file(id, in: box)?.video?.uploadID else { throw CancellationError() }
                    let range = ranges[index], count = ranges.count, part = index
                    let operation = try await Task.detached { () -> [String: JSONValue] in
                        let data = try Videos.part(of: url, range: range)
                        // A computer without `video-staging` takes the video as a file, within a file's limits.
                        if resumable {
                            return try Videos.stagePart(uploadID: uploadID, index: part, count: count, name: name, mimeType: mimeType,
                                                        sizeBytes: sizeBytes, digest: digest, data: data)
                        }
                        return try Files.stagePart(uploadID: uploadID, index: part, count: count, name: name, mimeType: mimeType,
                                                   sizeBytes: sizeBytes, digest: digest, data: data)
                    }.value
                    let answer: StagedFile?
                    do {
                        answer = try await self.largeRequest(on: hostID) { connection in
                            try await connection.call(operation, as: Optional<StagedFile>.self)
                        }
                    } catch let refusal as HostRefusal where refusal.failure.code == "invalid_request" && part > 0 && !restarted {
                        // The computer no longer holds this upload: it starts again from the first part, once.
                        restarted = true; index = 0
                        self.changeFile(id, in: box) {
                            $0.video?.restart(); $0.video?.uploadID = UUID(); $0.video?.stretchStart = Date(); $0.progress = 0
                        }
                        continue
                    }
                    self.changeFile(id, in: box) {
                        $0.video?.partsDone = part + 1; $0.video?.bytesSent = range.upperBound
                        $0.progress = Double(range.upperBound) / Double(sizeBytes)
                    }
                    guard part == count - 1 else {
                        if answer != nil { throw ClientError.invalidProtocol }
                        index += 1
                        continue
                    }
                    guard let answer, answer.valid, answer.digest == digest, answer.sizeBytes == sizeBytes else { throw ClientError.invalidProtocol }
                    return answer
                }
                throw ClientError.invalidProtocol
            }
            changeFile(id, in: box) {
                $0.staged = handle; $0.stagedAt = Date(); $0.stagedGeneration = over; $0.progress = nil
                $0.video?.stagedAsVideo = resumable; $0.video?.uploadID = nil
            }
            videoFrames.staged(handle.id, digest: digest)
            return true
        } catch let refusal as HostRefusal where refusal.failure.code == "invalid_request" {
            dropFile(id, in: box, reason: refusal.failure.message)
        } catch {}
        return false
    }
    /// Carries on every stopped video upload to this computer, now that it is back.
    private func carryOnVideos(_ hostID: String) {
        for (id, box) in videoBoxes where box.hostID == hostID {
            guard let file = file(id, in: box), file.staged == nil, fileStagingTasks[id] == nil else { continue }
            _ = fileStaging(id, in: box)
        }
    }
    /// Removes every video's temporary copy that no box, reply on its way or reply that didn't go still holds. While a copy
    /// is still arriving it waits, so a copy is never removed before its box holds it.
    private func sweepVideoCopies() {
        let held = [draftFiles, submittedFiles, failedFiles, watcherSendingFiles].flatMap { $0.values.flatMap { $0 } }
        let ids = Set(held.map(\.id)), kept = Set(held.compactMap { $0.video?.url })
        videoBoxes = videoBoxes.filter { ids.contains($0.key) }
        // A copy a box held and no longer holds goes now. Everything else waits while a copy is still arriving, since
        // that one has no box yet to hold it.
        for url in heldVideoCopies.subtracting(kept) { videoCopies.remove(url) }
        heldVideoCopies.formIntersection(kept)
        guard videosArriving == 0 else { return }
        videoCopies.removeAll(keeping: Array(kept))
    }
    /// A sent file's bytes from the computer that keeps it, for Quick Look (`attachment-file`): part by part, each waiting
    /// its turn behind other large requests to that computer, and none asked for once nothing `wanted` it. The parts must
    /// make the file their first one named, its size and digest, or none of it is kept.
    func sentFile(_ ref: ThreadRef, messageID: String, attachmentID: String, progress: @escaping @MainActor (Double) -> Void,
                  wanted: @escaping @MainActor () -> Bool) async -> SentFileOutcome {
        guard opensSentFiles(ref.hostID) else { return .failed }
        var assembly: SentFileAssembly?
        repeat {
            let operation = Files.open(threadID: ref.threadID, messageID: messageID, attachmentID: attachmentID, part: assembly?.received ?? 0)
            let part: SentFilePart?
            do {
                part = try await largeRequest(on: ref.hostID) { connection -> SentFilePart? in
                    guard wanted() else { throw CancellationError() }
                    return try await connection.call(operation, as: Optional<SentFilePart>.self)
                }
            } catch { return .failed }
            guard let part else { return assembly == nil ? .notKept : .failed }
            let before = assembly
            let next = await Task.detached { () -> SentFileAssembly? in
                guard var whole = before else { return SentFileAssembly(first: part) }
                return whole.add(part) ? whole : nil
            }.value
            guard let next else { return .failed }
            assembly = next
            progress(next.progress)
        } while assembly?.complete == false
        guard let assembly, let data = await Task.detached(operation: { assembly.finish() }).value else { return .failed }
        return .file(name: assembly.name, data: data)
    }
    /// A sent photo's bytes from the computer that keeps it. It waits its turn behind other large requests to
    /// that computer, and is never made if nothing on screen still `wanted` it by then.
    /// A photo's bytes, or an agent's picture's (ADR-0170): a sent photo by its message and attachment, an agent's picture
    /// by its step (`activityID`) and its handle (`attachmentID`). Nil when the computer has none to give, or does not keep
    /// its agents' pictures. It takes the key's parts, not the view's key type, since the model compiles without the views.
    /// `edge`, for a thumbnail, asks a computer that lists `thread-media-edge` for a copy no larger than that on its longest
    /// side (ADR-0170, November 10 amendment); any other computer, and a request without it, sends the whole picture.
    func photoBytes(_ ref: ThreadRef, messageID: String, attachmentID: String, activityID: String?, edge: Int? = nil, digest: String? = nil, wanted: @escaping @MainActor () -> Bool) async -> Data? {
        #if DEBUG && os(iOS)
        if isUIFixture { return await fixturePicture(photo: activityID == nil, wanted: wanted) }
        #endif
        let diskDigest: String? = edge != nil
            ? (digest ?? ThumbnailDiskCache.fallbackDigest(hostID: ref.hostID, threadID: ref.threadID, messageID: messageID, activityID: activityID, attachmentID: attachmentID))
            : nil
        if let edge, let diskDigest, let cached = await thumbnailCache.read(digest: diskDigest, edge: edge) {
            return cached
        }
        let pictureEdge = live[ref.hostID]?.features.contains(Photos.edgeFeature) == true ? edge : nil
        let bytes: Data?
        if let activityID {
            guard live[ref.hostID]?.features.contains(Photos.threadMediaFeature) == true else { return nil }
            let operation = Photos.threadMedia(threadID: ref.threadID, activityID: activityID, mediaID: attachmentID, edge: pictureEdge)
            guard let url = try? await largeRequest(on: ref.hostID, { connection -> String? in
                guard wanted() else { return nil }
                return try await connection.call(operation, as: Optional<PhotoPreview>.self)?.dataUrl
            }) else { return nil }
            bytes = await Photos.bytes(fromDataURL: url)
        } else {
            bytes = await sentPhoto(ref, messageID: messageID, attachmentID: attachmentID, edge: pictureEdge, wanted: wanted)
        }
        if let edge, let diskDigest, let bytes, let compact = await PhotoPipeline.thumbnailData(bytes, edge: edge) {
            await thumbnailCache.write(compact, digest: diskDigest, edge: edge)
        }
        return bytes
    }
    /// A video an agent wrote, from the computer that runs its thread (ADR-0170, part 4): part by part, each waiting its
    /// turn behind other large requests to that computer and none asked for once nothing `wanted` it, written to a file
    /// as it comes. The parts must make the video their first one named, its size and digest, or none of it is kept.
    func agentVideo(_ ref: ThreadRef, activityID: String, mediaID: String, progress: @escaping @MainActor (Double) -> Void,
                    wanted: @escaping @MainActor () -> Bool) async -> AgentVideoOutcome {
        guard live[ref.hostID]?.features.contains(AgentVideos.feature) == true else { return .failed }
        let folder = FileManager.default.temporaryDirectory.appendingPathComponent("agent-videos", isDirectory: true)
        try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
        var download: AgentVideoDownload?
        repeat {
            let operation = AgentVideos.part(threadID: ref.threadID, activityID: activityID, mediaID: mediaID, part: download?.received ?? 0)
            let part: AgentVideoPart?
            do {
                part = try await largeRequest(on: ref.hostID) { connection -> AgentVideoPart? in
                    guard wanted() else { throw CancellationError() }
                    return try await connection.call(operation, as: Optional<AgentVideoPart>.self)
                }
            } catch { return .failed }
            guard let part else { return download == nil ? .notKept : .failed }
            let before = download
            // Decoded and written off the main actor: a part is 8 MiB.
            let next = await Task.detached { () -> AgentVideoDownload? in
                guard let before else { return AgentVideoDownload(first: part, url: folder.appendingPathComponent(AgentVideos.fileName(digest: part.digest, mimeType: part.mimeType))) }
                return before.add(part) ? before : nil
            }.value
            guard let next else { return .failed }
            download = next
            progress(next.progress)
        } while download?.complete == false
        guard let download, await Task.detached(operation: { download.finish() }).value else { return .failed }
        return .file(download.url)
    }
    /// Whether this thread's computer shows its agents' pictures (ADR-0170).
    func showsAgentPictures(_ hostID: String) -> Bool { live[hostID]?.features.contains(Photos.threadMediaFeature) == true }
    /// `edge` as `photoBytes` takes it, for a thread's photos; Watcher's page always sends a photo whole.
    func sentPhoto(_ ref: ThreadRef, messageID: String, attachmentID: String, edge: Int? = nil, wanted: @escaping @MainActor () -> Bool) async -> Data? {
        // Watcher's thread is never one of this iPhone's own to read: its photos come through Watcher's page.
        let operation: [String: JSONValue]
        if let watcher = watcherPage(ref.hostID)?.current?.target, watcher.threadId == ref.threadID,
           live[ref.hostID]?.features.contains(WatcherWire.photosFeature) == true {
            operation = WatcherWire.preview(target: watcher, messageID: messageID, attachmentID: attachmentID)
        } else {
            operation = Photos.preview(threadID: ref.threadID, messageID: messageID, attachmentID: attachmentID, edge: edge)
        }
        guard let url = try? await largeRequest(on: ref.hostID, { connection -> String? in
            guard wanted() else { return nil }
            return try await connection.call(operation, as: Optional<PhotoPreview>.self)?.dataUrl
        }) else { return nil }
        return await Photos.bytes(fromDataURL: url)
    }
    /// Answers a request from the open thread's sheet, after rechecking the computer's authority.
    func answer(_ request: AgentRequest, in ref: ThreadRef, choice: String? = nil, text: String = "", answers: [String: QuestionAnswer] = [:]) async {
        guard let thread = self.thread(ref), canAnswer(request, in: ref), let computer = self.computer(ref.hostID) else { return }
        do {
            let command = try Commands.answer(threadID: ref.threadID, request: request, currentRequests: thread.requests, choice: choice, text: text, answers: answers)
            #if DEBUG && os(iOS)
            if isUIFixture { try settleFixtureAnswer(request, in: ref); return }
            #endif
            let operation = PendingOperation(hostID: ref.hostID, clientID: computer.pairing.clientId, threadID: ref.threadID, requestID: request.id, kind: "answer")
            try remember(operation)
            await dispatch(command, operation: operation)
        } catch { feedback = error.localizedDescription }
    }
    func interrupt(_ ref: ThreadRef) async {
        guard canInterrupt(ref), let computer = self.computer(ref.hostID) else { return }
        do {
            let command = try Commands.interrupt(threadID: ref.threadID)
            let operation = PendingOperation(hostID: ref.hostID, clientID: computer.pairing.clientId, threadID: ref.threadID, kind: "interrupt")
            try remember(operation)
            await dispatch(command, operation: operation)
        } catch { feedback = error.localizedDescription }
    }
    /// Sends a queued message now instead of after the running turn. Like a stop, it is marked before it goes and never resent.
    func steer(_ item: Followup, in ref: ThreadRef) async {
        guard canSteer(item, in: ref) else { return }
        await act(on: ref, kind: "steer") { try Commands.steerFollowup(threadID: ref.threadID, itemID: item.id) }
    }
    /// Takes a queued message out of the queue unsent.
    func removeFollowup(_ item: Followup, in ref: ThreadRef) async {
        guard canRemove(item, in: ref) else { return }
        await act(on: ref, kind: "remove") { try Commands.removeFollowup(threadID: ref.threadID, itemID: item.id) }
    }
    /// Asks the thread's provider to compact its context.
    func compact(_ ref: ThreadRef) async {
        guard canAct(on: ref), compactionOffered(ref), compactionHeld(ref) == nil else { return }
        await act(on: ref, kind: "compact") { try Commands.compact(threadID: ref.threadID) }
    }
    /// Moves the thread on or off the Settled shelf. The thread, its history and its working copy all stay, and a running
    /// thread settles as it does on the desktop: settling stops nothing.
    /// The action is the one the press showed, so a thread moved on the desktop meanwhile is left as it now stands.
    func shelve(_ ref: ThreadRef, _ action: ShelfAction) async {
        guard canAct(on: ref), shelfAction(ref) == action, actionHeld(ref) == nil else { return }
        await act(on: ref, kind: action == .settle ? "settle" : "restore") { try Commands.settle(threadID: ref.threadID, settled: action == .settle) }
    }
    /// One of the thread's own commands, marked by its kind and thread alone before it goes.
    private func act(on ref: ThreadRef, kind: String, _ build: () throws -> JSONValue) async {
        guard let computer = self.computer(ref.hostID) else { return }
        do {
            let command = try build()
            let operation = PendingOperation(hostID: ref.hostID, clientID: computer.pairing.clientId, threadID: ref.threadID, kind: kind)
            try remember(operation)
            await dispatch(command, operation: operation)
        } catch { feedback = error.localizedDescription }
    }
    private func remember(_ operation: PendingOperation) throws {
        guard pending.count < 100 else { throw ClientError.rejected(String(localized: "Check the unconfirmed actions before sending more.")) }
        let next = pending + [operation]
        #if DEBUG && os(iOS)
        if isUIFixture { pending = next; return }
        #endif
        try keychain.write(next, account: ComputerStore.pendingAccount); pending = next
    }
    private func forgetMarker(_ id: String) throws {
        let next = pending.filter { $0.id != id }
        #if DEBUG && os(iOS)
        if isUIFixture { pending = next; submitted.removeValue(forKey: id); sentFrom[id] = nil; return }
        #endif
        try keychain.write(next, account: ComputerStore.pendingAccount); pending = next
        submitted.removeValue(forKey: id); submittedPhotos.removeValue(forKey: id)
        // A reply taken, or one dismissed, lets its videos' temporary copies go; a refused one keeps them in `failedFiles`.
        if submittedFiles.removeValue(forKey: id) != nil { sweepVideoCopies() }
        sentFrom[id] = nil
    }
    @discardableResult private func dispatch(_ command: JSONValue, operation: PendingOperation) async -> Shell? {
        let hostID = operation.hostID, current = generations[hostID]
        let earlierError = live[hostID]?.shell?.error
        // From here, which follows its marker without a wait, until this returns, it reads as sending;
        // a marker still kept after that is unconfirmed.
        dispatchingOperations[operation.id] = .some(current)
        defer { dispatchingOperations[operation.id] = nil }
        guard let connection = connections[hostID] else { operationFeedback(ClientError.uncertain.localizedDescription, operations: [operation.id]); return nil }
        do {
            let result = try await connection.callReceived(["op": .string("command"), "command": command], as: Shell.self, id: operation.id)
            guard generations[hostID] == current else { return nil }
            let next = result.value
            try applyShell(next, from: hostID, sequence: result.sequence, reconcileAnswers: false)
            // This reply is the shell after the command, so the receipt is all that is left to read.
            await readReceipts(hostID)
            guard generations[hostID] == current else { return nil }
            if let error = next.error {
                if operation.kind.hasPrefix("create-") { creationFeedback = error }
                // The shell's error is the computer's last one; only one that is new is this command's.
                if Self.queueActionKinds.contains(operation.kind), error != earlierError { feedback = error }
                return nil
            }
            return next
        } catch let error as HostRefusal {
            guard generations[hostID] == current else { return nil }
            // Revocation can replace an acknowledgement AFTER the action ran.
            // Generic unavailable failures may also follow provider side effects.
            if ["invalid_request", "stale_request", "forbidden", "busy"].contains(error.failure.code) {
                do { try rejectOperation(operation) } catch { feedback = error.localizedDescription; return nil }
            }
            if error.failure.code == "forbidden" { update(hostID) { $0.mayAnswer = false } }
            if error.failure.code == "unauthenticated" { update(hostID) { $0.status = .unreachable; $0.problem = error.localizedDescription } }
            feedback = error.localizedDescription
        } catch {
            guard generations[hostID] == current else { return nil }
            // A slow provider can outlast the acknowledgement's deadline. While the computer says it is still
            // carrying the command out, it is still sending; either way it is never sent again.
            if Self.sendingKinds.contains(operation.kind), let token = claimReceipt(operation.id, over: current) {
                await followReceipt(operation, on: connection, epoch: current, token: token)
            }
            if generations[hostID] == current, pending.contains(where: { $0.id == operation.id }) {
                operationFeedback(String(localized: "Delivery is unconfirmed. Reconnect and check the thread before sending again."), operations: [operation.id])
            }
        }
        return nil
    }
    /// Reads a command's receipt every two seconds while its computer says it is still carrying it out, and
    /// settles it once it has finished. A computer that doesn't know the command, a changed connection or the last
    /// read, about ten minutes on, leave it as it is: unconfirmed.
    private func followReceipt(_ operation: PendingOperation, on connection: HostConnection, epoch: UUID?, token: UUID) async {
        defer { if receiptFollowers[operation.id]?.token == token { receiptFollowers[operation.id] = nil } }
        let hostID = operation.hostID
        for _ in 0..<Self.receiptReads {
            guard receiptFollowers[operation.id]?.token == token, generations[hostID] == epoch, online(hostID),
                  pending.contains(where: { $0.id == operation.id }),
                  let receipt = try? await connection.call(["op": .string("receipt"), "commandId": .string(operation.id)], as: Receipt.self),
                  generations[hostID] == epoch else { return }
            guard receipt.stillWorking else {
                if receipt.status == "completed" { await checkDelivery(hostID) }
                return
            }
            do { try await receiptSleep(Self.receiptInterval) } catch { return }
        }
    }
    /// Claims a command's receipt for this connection generation, unless it is already followed over it.
    private func claimReceipt(_ id: String, over generation: UUID?) -> UUID? {
        guard receiptFollowers[id].map({ $0.generation != generation }) ?? true else { return nil }
        let token = UUID()
        receiptFollowers[id] = ReceiptFollower(token: token, generation: generation)
        return token
    }
    /// Reads the computer's state, then the receipt of everything still on its way there: after a reconnect, or when
    /// the user asks to check again.
    func checkDelivery(_ hostID: String) async { await readDelivery(hostID, readingShell: true) }
    /// Reads receipts only, right after an answer. A shell read would send this iPhone the whole shell again on the one
    /// socket every other message waits behind, for what the answer just told it or the next push will.
    private func readReceipts(_ hostID: String) async { await readDelivery(hostID, readingShell: false) }
    private func readDelivery(_ hostID: String, readingShell: Bool) async {
        guard online(hostID), !scoped(hostID).isEmpty, let connection = connections[hostID] else { return }
        let current = generations[hostID]
        deliveryChecks[hostID, default: 0] += 1
        defer { deliveryChecks[hostID, default: 0] -= 1 }
        do {
            if readingShell {
                let fresh = try await connection.callReceived(["op": .string("shell")], as: Shell.self)
                guard generations[hostID] == current else { return }
                try applyShell(fresh.value, from: hostID, sequence: fresh.sequence, reconcileAnswers: false)
            }
            for item in scoped(hostID) {
                let receipt = try await connection.call(["op": .string("receipt"), "commandId": .string(item.id)], as: Receipt.self)
                guard generations[hostID] == current else { return }
                guard scoped(hostID).contains(where: { $0.id == item.id }) else { continue }
                try settle(item, receipt: receipt, shell: live[hostID]?.shell)
                // Still being carried out after a reconnect: claimed now, so it reads as sending from here
                // until its receipt settles it.
                // A dispatch on an older connection doesn't hold it: its own follower stops once the connection changes.
                if receipt.stillWorking, Self.sendingKinds.contains(item.kind), dispatchingOperations[item.id] != .some(current),
                   scoped(hostID).contains(where: { $0.id == item.id }),
                   let token = claimReceipt(item.id, over: current) {
                    Task { [weak self] in await self?.followReceipt(item, on: connection, epoch: current, token: token) }
                }
            }
        } catch {
            if generations[hostID] == current {
                operationFeedback(String(localized: "Delivery to \(name(hostID)) could not be checked. Nothing was resent. Reconnect to try again.", comment: "%@ is the computer's name"),
                                  operations: Set(scoped(hostID).map(\.id)))
            }
        }
    }
    private func operationFeedback(_ words: String, operations: Set<String>) {
        feedback = words; feedbackOperations = operations
    }
    /// Says a thing worked, as the desktop's toasts do: for five seconds once a page shows it (`confirmationShown`), or
    /// until the user leaves the page or a newer message replaces it. One that offers Undo stays eight.
    private func confirm(_ words: String, seconds: UInt64 = 5) {
        feedback = words; passing = UUID(); passingFor = seconds * 1_000_000_000
    }
    /// A banner shows confirmation `id`: the first one starts its time and is told to announce it.
    func confirmationShown(_ id: UUID) -> Bool {
        guard passing == id, passingShown != id else { return false }
        passingShown = id
        feedbackExpiry = Task { [weak self] in
            try? await Task.sleep(nanoseconds: self?.passingFor ?? 5_000_000_000)
            guard !Task.isCancelled, self?.passing == id else { return }
            withAnimation(.easeOut(duration: 0.25)) { self?.feedback = nil }
        }
        return true
    }
    /// The user moved to another tab or page: a confirmation does not follow them there.
    func pageLeft() { if passing != nil { feedback = nil } }
    /// What Stop all did: a confirmation when every thread stopped, otherwise what still needs a look.
    private func sayStopped(_ results: [WatcherStopResult.StoppedTarget], titles: [String: String]) {
        let words = WatcherWords.stopped(results, titles: titles)
        if !results.isEmpty, results.allSatisfy({ $0.status == "stopped" || $0.status == "requested" }) { confirm(words) } else { feedback = words }
    }
    private func settle(_ item: PendingOperation, receipt: Receipt? = nil, shell: Shell?) throws {
        // An answer from a card in Watcher's page: its own receipt confirms it, and a card that left Watcher's page is no
        // longer waiting. The thread may not be in this iPhone's list at all, Watcher's own included.
        if item.kind == "watcher-answer" {
            let confirmed = receipt?.confirmsAnswer == true
            let page = watcherStore.pages[item.hostID]
            let gone = page.map { page in !page.needsYou.contains { $0.target.threadId == item.threadID && $0.request.id == item.requestID } } ?? false
            guard confirmed || gone else { return }
            if confirmed, let request = item.requestID { confirmedAnswers.insert(item.hostID + "/" + item.threadID + "/" + request) }
            try forgetMarker(item.id)
            if feedback == nil || feedbackOperations.contains(item.id) {
                if confirmed { confirm(Self.answerSent) } else { feedback = Self.requestNoLongerWaiting }
            }
            return
        }
        // A phone-minted Sotto ID identifies this exact creation even after its receipt expired; an owlet's too.
        if item.kind == "create-thread" || item.kind == "create-owlet", shell?.host.threads.contains(where: { $0.id == item.threadID }) == true {
            try forgetMarker(item.id)
            return
        }
        // Settle and Restore are confirmed by the thread standing where they put it, even once the receipt has expired.
        if item.kind == "settle" || item.kind == "restore", let thread = shell?.host.threads.first(where: { $0.id == item.threadID }),
           (thread.workspaceSettledAt?.isEmpty == false) == (item.kind == "settle") {
            try forgetMarker(item.id)
            if feedback == nil || feedbackOperations.contains(item.id) {
                confirm(item.kind == "settle" ? String(localized: "Moved to Settled.", comment: "Said once the computer confirms the user settled a thread")
                    : String(localized: "Restored.", comment: "Said once the computer confirms the user took a thread off the Settled shelf"), seconds: 8)
                // After `confirm`, whose new words clear the last Undo.
                shelfUndo = ShelfUndo(ref: ThreadRef(hostID: item.hostID, threadID: item.threadID), action: item.kind == "settle" ? .restore : .settle)
            }
            return
        }
        let delivery = shell?.deliveries?.first { $0.threadId == item.threadID && $0.draftId == item.draftID }
        let delivered = shell?.deliveredDrafts?.contains { $0.threadId == item.threadID && $0.draftId == item.draftID } == true
        let accepted = delivered || delivery?.status == "accepted"
        let thread = shell?.host.threads.first { $0.id == item.threadID }
        // A queued reply is confirmed by the queue holding it, whatever became of it after.
        if item.kind == "queue", let shell, let draft = item.draftID, FollowupQueue.holds(shell, threadID: item.threadID, draftID: draft) {
            try forgetMarker(item.id)
            if feedbackOperations.remove(item.id) != nil, feedbackOperations.isEmpty { feedback = nil }
            return
        }
        // Only this command's own receipt confirms the phone's answer. A request can also leave
        // after a desktop answer, a stopped turn or provider cancellation.
        let noLongerWaiting = item.kind == "answer" && item.requestID != nil && shell != nil
            && (thread == nil || thread?.requests.contains(where: { $0.id == item.requestID }) == false)
        if item.kind == "answer" {
            let confirmed = receipt?.confirmsAnswer == true
            guard confirmed || noLongerWaiting else { return }
            if confirmed, let request = item.requestID { confirmedAnswers.insert(item.hostID + "/" + item.threadID + "/" + request) }
            try forgetMarker(item.id)
            if feedback == nil || feedbackOperations.contains(item.id) {
                if confirmed { confirm(Self.answerSent) } else { feedback = Self.requestNoLongerWaiting }
            }
        } else if delivery?.status == "failed" {
            try rejectOperation(item)
            // Named, because the thread open now may be another one, on another computer.
            let queued = item.kind == "queue"
            if let title = thread?.title {
                feedback = queued
                    ? String(localized: "Your reply to “\(title)” on \(name(item.hostID)) wasn’t queued. Its text is back in that thread.", comment: "The first placeholder is the thread's title; the second is the computer's name")
                    : String(localized: "Your reply to “\(title)” on \(name(item.hostID)) wasn’t sent. Its text is back in that thread.", comment: "The first placeholder is the thread's title; the second is the computer's name")
            } else {
                feedback = queued
                    ? String(localized: "Your reply to a thread on \(name(item.hostID)) wasn’t queued. Its text is back in that thread.", comment: "%@ is the computer's name")
                    : String(localized: "Your reply to a thread on \(name(item.hostID)) wasn’t sent. Its text is back in that thread.", comment: "%@ is the computer's name")
            }
        } else if accepted || receipt.map({ item.reconciled(receipt: $0, deliveries: shell?.deliveries ?? []) }) == true {
            try forgetDelivered(item)
            if feedbackOperations.remove(item.id) != nil, feedbackOperations.isEmpty { feedback = nil }
        }
    }
    /// Lets go of a reply the computer took. Its row stays until the page shows its words, in the same step (`arriving`).
    private func forgetDelivered(_ item: PendingOperation) throws {
        let now = Date()
        let from = sentFrom[item.id]
        let messages = shown(for: ThreadRef(hostID: item.hostID, threadID: item.threadID))?.messages ?? []
        var next = arriving.filter { now.timeIntervalSince($0.value.at) < Self.arrivingLimit }
        if item.kind == "reply", let from, !from.joined(messages) {
            next[item.id] = ArrivingReply(item: item, text: submitted[item.id], photos: submittedPhotos[item.id] ?? [],
                                          files: submittedFiles[item.id] ?? [], from: from, at: now)
            // A quiet page may not redraw again; let the row go when its time is up.
            Task { [weak self] in
                try? await Task.sleep(nanoseconds: UInt64(Self.arrivingLimit * 1_000_000_000))
                self?.forgetArriving(item.id)
            }
        }
        // The marker goes first: were both kept, the page would draw two rows of one ID.
        try forgetMarker(item.id)
        if Set(next.keys) != Set(arriving.keys) { arriving = next }
    }
    private func forgetArriving(_ id: String) { if arriving[id] != nil { arriving[id] = nil } }
    /// The user's messages the thread's page shows now, and how many of this iPhone's replies are ahead of one sent now.
    /// Nothing while the page hasn't loaded its messages, as every message it loads would look new: the row then goes
    /// when the computer confirms the reply, as before.
    private func replySentFrom(_ ref: ThreadRef) -> ReplySentFrom? {
        guard let messages = shown(for: ref)?.messages else { return nil }
        let now = Date()
        let ahead = arriving.values.filter {
            $0.item.hostID == ref.hostID && $0.item.threadID == ref.threadID && now.timeIntervalSince($0.at) < Self.arrivingLimit
                && !$0.from.joined(messages)
        }.count
        return ReplySentFrom(before: Set(messages.lazy.filter { $0.role == "user" }.map(\.id)), last: messages.last?.id, ahead: ahead)
    }
    private func rejectOperation(_ operation: PendingOperation) throws {
        if let text = submitted[operation.id], operation.kind == "reply" || operation.kind == "queue" {
            let ref = ThreadRef(hostID: operation.hostID, threadID: operation.threadID)
            failedReplies[ref.id] = text
            failedPhotos[ref.id] = submittedPhotos[operation.id]
            failedFiles[ref.id] = submittedFiles[operation.id]
        }
        try forgetMarker(operation.id)
    }
    func restoreReply(_ ref: ThreadRef) {
        guard (drafts[ref.id] ?? "").isEmpty, photos(ref).isEmpty, files(ref).isEmpty, let text = failedReplies[ref.id] else { return }
        drafts[ref.id] = text; failedReplies.removeValue(forKey: ref.id)
        // Its photos come back too; any the computer may have let go are staged again when it is sent.
        // Staged again when sent: the computer may have refused it because it no longer kept a photo.
        if let photos = failedPhotos.removeValue(forKey: ref.id), !photos.isEmpty {
            draftPhotos[ref.id] = photos.map { var photo = $0; photo.staged = nil; photo.stagedAt = nil; return photo }
        }
        if let files = failedFiles.removeValue(forKey: ref.id), !files.isEmpty {
            draftFiles[ref.id] = files.map { $0.unstaged() }
            carryOnVideos(ref.hostID)
        }
    }
    func acknowledgeUnknown(_ id: String) {
        do { try forgetMarker(id); confirm(String(localized: "Unconfirmed action dismissed. Nothing was resent.")) }
        catch { feedback = error.localizedDescription }
    }

    // MARK: New threads on one computer

    var pendingCreations: [PendingOperation] {
        pending.filter { item in
            item.kind.hasPrefix("create-") && computer(item.hostID).map { item.matches(hostID: $0.hostID, clientID: $0.pairing.clientId) } == true
        }
    }
    func creationModels(_ hostID: String) -> [ThreadModel] {
        guard let host = live[hostID]?.shell?.host else { return [] }
        return NewThreads.availableModels(host)
    }
    /// The new-thread defaults kept on this iPhone (ADR-0051).
    var newThreadDefaults: NewThreadDefaults {
        NewThreadDefaults(modelID: preferences.newThreadModel, effort: preferences.newThreadEffort,
                          permissionID: preferences.newThreadPermission,
                          workingCopy: preferences.newThreadWorkingCopy.flatMap { WorkingCopy(rawValue: $0.rawValue) })
    }
    func initialCreationModelID(_ hostID: String) -> String {
        live[hostID]?.shell.map { NewThreads.startingModelID($0, defaults: newThreadDefaults) } ?? ""
    }
    func initialCreationEffort(_ hostID: String, model: ThreadModel) -> String {
        live[hostID]?.shell.map { NewThreads.startingEffort(model, shell: $0, defaults: newThreadDefaults) } ?? model.startingEffort
    }
    /// The permission New thread starts on. A default that would let the thread act without asking waits for
    /// this iPhone's answers grant on that computer, which pairing writes (ADR-0033); a computer from before that may not
    /// have it, and there the thread starts by asking.
    func initialCreationPermission(_ hostID: String, model: ThreadModel) -> StartingPermission {
        NewThreads.startingPermission(model, defaults: newThreadDefaults, mayAnswer: mayAnswer(hostID))
    }
    var initialCreationWorkingCopy: WorkingCopy { NewThreads.startingWorkingCopy(newThreadDefaults) }
    /// The ready models of every computer this iPhone can reach, each once, for the new-thread defaults.
    var defaultModelChoices: [ThreadModel] {
        NewThreads.catalogUnion(computers.compactMap { online($0.hostID) ? live[$0.hostID]?.shell?.host : nil })
    }
    func projects(_ hostID: String) -> [Project] {
        guard let host = live[hostID]?.shell?.host else { return [] }
        // An owlet's folder is its own, so New thread never offers it (ADR-0213); a project another thread works in stays.
        var owletFolders = Set(host.threads.filter { $0.owlet != nil }.map(\.projectId))
        owletFolders.subtract(host.threads.filter { $0.owlet == nil }.map(\.projectId))
        return host.projects.filter { $0.workspaceSettledAt == nil && !owletFolders.contains($0.id) }
    }
    func canBrowseFolders(_ hostID: String) -> Bool { online(hostID) && live[hostID]?.features.contains("host-folders") == true }
    func folders(_ hostID: String, path: JSONValue? = nil) async throws -> FolderResult {
        #if DEBUG && os(iOS)
        if isUIFixture {
            if DebugFlags.arguments.contains("--ui-folder-timeout") { throw ClientError.readTimedOut }
            let target = path?.string ?? "D:\\Engineering"
            let top = path == .null
            let children: [[String: Any]] = top ? [["name": "D:", "path": "D:\\", "git": false]]
                : target == "D:\\New project" ? [] : [["name": "New project", "path": "D:\\New project", "git": true], ["name": "Panel tools", "path": "D:\\Engineering\\Panel tools", "git": false]]
            let json: [String: Any] = ["status": "listed", "path": top ? NSNull() : target as Any, "home": "D:\\Engineering", "separator": "\\",
                "crumbs": top ? [["name": "Drives", "path": NSNull()]] : [["name": "Drives", "path": NSNull()], ["name": target == "D:\\New project" ? "New project" : "Engineering", "path": target]],
                "folders": children, "truncated": false]
            return try JSONDecoder().decode(FolderResult.self, from: JSONSerialization.data(withJSONObject: json))
        }
        #endif
        guard canBrowseFolders(hostID), let connection = connections[hostID], let epoch = generations[hostID] else {
            throw ClientError.rejected(String(localized: "Folder browsing is unavailable. Reconnect or update Sotto on this computer."))
        }
        let result = try await connection.call(NewThreads.folderRequest(path: path), as: FolderResult.self)
        guard generations[hostID] == epoch, online(hostID) else { throw ClientError.disconnected }
        return result
    }
    /// Registration and creation are separate commands. Neither is replayed after a lost acknowledgement.
    func createThread(on hostID: String, projectID: String?, folder: FolderListing?, modelID: String,
                      effort: String, permissionID: String, workingCopy: WorkingCopy = .shared, speed: String? = nil) async -> ThreadRef? {
        #if DEBUG && os(iOS)
        if isUIFixture {
            guard online(hostID), var root = fixtureShells[hostID], var host = root["host"] as? [String: Any],
                  let chosen = creationModels(hostID).first(where: { $0.id == modelID }) else { return nil }
            let threadID = UUID().uuidString, chosenProject = projectID ?? "new-project"
            do {
                let command = try Commands.createThread(projectID: chosenProject, threadID: threadID, model: chosen,
                                                        effort: effort, permissionID: permissionID, mayAnswer: mayAnswer(hostID),
                                                        workingCopy: workingCopy, speed: speed)
                // Only this debug simulator fixture can mutate in-memory display data without a host.
                var rows = host["threads"] as? [[String: Any]] ?? []
                var row: [String: Any] = ["id": threadID, "projectId": chosenProject, "title": "New thread", "status": "idle", "requests": []]
                row["providerId"] = chosen.providerId
                row["modelId"] = chosen.id
                row["speed"] = command["speed"].string
                rows.append(row)
                var projects = host["projects"] as? [[String: Any]] ?? []
                if let folder { projects.append(["id": chosenProject, "title": folder.projectName, "path": folder.path ?? ""]) }
                host["threads"] = rows; host["projects"] = projects; root["host"] = host
                let next = try JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: root))
                fixtureShells[hostID] = root
                update(hostID) { $0.shell = next }
                fixtureDetails[hostID + "/" + threadID] = try JSONDecoder().decode(ThreadDetail.self, from: JSONSerialization.data(withJSONObject: ["threadId": threadID, "revision": 1, "messages": []]))
                return ThreadRef(hostID: hostID, threadID: threadID)
            } catch { creationFeedback = error.localizedDescription; return nil }
        }
        #endif
        guard creatingHostID == nil, storageReady, online(hostID),
              !pendingCreations.contains(where: { $0.hostID == hostID }), let computer = computer(hostID),
              let epoch = generations[hostID] else { return nil }
        creatingHostID = hostID; creationFeedback = nil
        defer { creatingHostID = nil }
        let threadID = UUID().uuidString
        do {
            guard (projectID != nil) != (folder != nil),
                  let model = creationModels(hostID).first(where: { $0.id == modelID }) else {
                throw ClientError.rejected(String(localized: "The project or model changed. Choose it again before opening a thread."))
            }
            // Validate the visible options before registering anything on the computer.
            _ = try Commands.createThread(projectID: projectID ?? "new-project", threadID: threadID, model: model,
                                          effort: effort, permissionID: permissionID, mayAnswer: mayAnswer(hostID),
                                          workingCopy: workingCopy, speed: speed)
            var chosenProject = projectID
            if let folder, let path = folder.path {
                guard case .listed(let fresh) = try await folders(hostID, path: .string(path)), fresh.path != nil else {
                    throw ClientError.rejected(String(localized: "This folder can no longer be opened. Nothing was added. Choose another folder."))
                }
                guard generations[hostID] == epoch, online(hostID) else { throw ClientError.disconnected }
                let confirmedPath = fresh.path!
                chosenProject = live[hostID]?.shell?.host.projects.first { NewThreads.sameFolder($0.path, confirmedPath, separator: fresh.separator) }?.id
                if chosenProject == nil {
                    guard let providerID = model.providerId,
                          live[hostID]?.shell?.host.providers?.first(where: { $0.id == providerID })?.capabilities.projects == true else {
                        throw ClientError.rejected(String(localized: "This provider cannot add a project folder. Choose another model."))
                    }
                    let command = try Commands.createProject(providerID: providerID, title: fresh.projectName, path: confirmedPath)
                    let marker = PendingOperation(hostID: hostID, clientID: computer.pairing.clientId, threadID: threadID, kind: "create-project")
                    try remember(marker)
                    guard let result = await dispatch(command, operation: marker), generations[hostID] == epoch,
                          !pending.contains(where: { $0.id == marker.id }) else {
                        creationFeedback = creationResultWords(hostID, project: true)
                        return nil
                    }
                    chosenProject = result.host.projects.first { NewThreads.sameFolder($0.path, confirmedPath, separator: fresh.separator) && ($0.providerId == nil || $0.providerId == providerID) }?.id
                }
            }
            guard generations[hostID] == epoch, online(hostID), let chosenProject,
                  live[hostID]?.shell?.host.projects.contains(where: { $0.id == chosenProject }) == true,
                  let currentModel = creationModels(hostID).first(where: { $0.id == modelID }) else {
                throw ClientError.rejected(String(localized: "The project or model is no longer available. Reconnect and choose it again."))
            }
            let command = try Commands.createThread(projectID: chosenProject, threadID: threadID, model: currentModel,
                                                   effort: effort, permissionID: permissionID, mayAnswer: mayAnswer(hostID),
                                                   workingCopy: workingCopy, speed: speed)
            let marker = PendingOperation(hostID: hostID, clientID: computer.pairing.clientId, threadID: threadID, kind: "create-thread")
            try remember(marker)
            _ = await dispatch(command, operation: marker)
            let ref = ThreadRef(hostID: hostID, threadID: threadID)
            guard generations[hostID] == epoch, online(hostID), thread(ref) != nil,
                  !pending.contains(where: { $0.id == marker.id }) else {
                creationFeedback = creationResultWords(hostID, project: false)
                return nil
            }
            return ref
        } catch { creationFeedback = error.localizedDescription; return nil }
    }
    /// A new owlet on its home computer (ADR-0213): the computer makes its folder, the project there and its one thread,
    /// whose ID this iPhone mints, so a lost acknowledgement is never sent again and the list says whether it was made.
    func createOwlet(on hostID: String, name: String, role: String, modelID: String, effort: String, permissionID: String) async -> ThreadRef? {
        #if DEBUG && os(iOS)
        if isUIFixture {
            guard let model = owletModels(hostID).first(where: { $0.id == modelID }) else { return nil }
            let threadID = UUID().uuidString.lowercased()
            do {
                _ = try Commands.createOwlet(threadID: threadID, name: name, role: role, model: model, effort: effort,
                                             permissionID: permissionID, mayAnswer: mayAnswer(hostID))
                let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
                changeFixtureHost(hostID) { host in
                    // Only this debug simulator fixture changes its records without a computer.
                    host["threads"] = (host["threads"] as? [[String: Any]] ?? []) + [["id": threadID, "projectId": threadID + "-folder", "title": trimmed,
                        "providerId": model.providerId ?? "codex", "modelId": model.id, "status": "idle", "requests": [[String: Any]](),
                        "owlet": ["name": trimmed, "role": role.trimmingCharacters(in: .whitespacesAndNewlines)], "nativeSessionStarted": false]]
                    host["projects"] = (host["projects"] as? [[String: Any]] ?? []) + [["id": threadID + "-folder", "title": trimmed, "path": "owlets/" + trimmed]]
                }
                fixtureDetails[hostID + "/" + threadID] = try JSONDecoder().decode(ThreadDetail.self, from: JSONSerialization.data(withJSONObject: ["threadId": threadID, "revision": 1, "messages": [[String: Any]]()] as [String: Any]))
                return ThreadRef(hostID: hostID, threadID: threadID)
            } catch { creationFeedback = error.localizedDescription; return nil }
        }
        #endif
        guard creatingHostID == nil, storageReady, online(hostID), offersOwlets(hostID),
              !pendingCreations.contains(where: { $0.hostID == hostID }), let computer = computer(hostID),
              let epoch = generations[hostID] else { return nil }
        creatingHostID = hostID; creationFeedback = nil
        defer { creatingHostID = nil }
        let threadID = UUID().uuidString.lowercased()
        do {
            guard let model = owletModels(hostID).first(where: { $0.id == modelID }) else {
                throw ClientError.rejected(String(localized: "That model is no longer ready on this computer. Choose another.", comment: "Said in New owlet when the chosen model went away"))
            }
            let command = try Commands.createOwlet(threadID: threadID, name: name, role: role, model: model, effort: effort,
                                                   permissionID: permissionID, mayAnswer: mayAnswer(hostID))
            let marker = PendingOperation(hostID: hostID, clientID: computer.pairing.clientId, threadID: threadID, kind: "create-owlet")
            try remember(marker)
            _ = await dispatch(command, operation: marker)
            let ref = ThreadRef(hostID: hostID, threadID: threadID)
            guard generations[hostID] == epoch, online(hostID), thread(ref) != nil,
                  !pending.contains(where: { $0.id == marker.id }) else {
                creationFeedback = owletResultWords(hostID)
                return nil
            }
            return ref
        } catch { creationFeedback = error.localizedDescription; return nil }
    }
    #if DEBUG && os(iOS)
    /// Changes one of the fixture's computers' records and shows them, as its computer's update would.
    private func changeFixtureHost(_ hostID: String, _ change: (inout [String: Any]) -> Void) {
        guard var root = fixtureShells[hostID], var host = root["host"] as? [String: Any] else { return }
        change(&host)
        root["host"] = host
        guard let next = try? JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: root)) else { return }
        fixtureShells[hostID] = root
        update(hostID) { $0.shell = next }
    }
    #endif
    /// What became of an owlet that wasn't made.
    private func owletResultWords(_ hostID: String) -> String {
        if pendingCreations.contains(where: { $0.hostID == hostID }) {
            return (creationFeedback.map { $0 + " " } ?? "") + String(localized: "Sotto did not hear back from \(name(hostID)), so the owlet may or may not have been made. Nothing was resent. Check the list before trying again.", comment: "%@ is the computer's name")
        }
        return creationFeedback ?? feedback ?? String(localized: "The owlet was not made. Try again.")
    }
    /// An owlet's new name, role or both. Its folder keeps the name it was made with. Nil when its computer took it, or
    /// what to tell the user.
    func setOwlet(_ ref: ThreadRef, name: String?, role: String?) async -> String? {
        #if DEBUG && os(iOS)
        if isUIFixture {
            guard (try? Commands.setOwlet(threadID: ref.threadID, name: name, role: role)) != nil else {
                return String(localized: "Use letters, numbers, spaces and hyphens in the name. Nothing was changed.")
            }
            changeFixtureHost(ref.hostID) { host in
                guard var rows = host["threads"] as? [[String: Any]], let index = rows.firstIndex(where: { ($0["id"] as? String) == ref.threadID }),
                      var owlet = rows[index]["owlet"] as? [String: Any] else { return }
                if let name { owlet["name"] = name.trimmingCharacters(in: .whitespacesAndNewlines) }
                if let role { owlet["role"] = role.trimmingCharacters(in: .whitespacesAndNewlines) }
                rows[index]["owlet"] = owlet
                host["threads"] = rows
            }
            return nil
        }
        #endif
        guard online(ref.hostID), offersOwlets(ref.hostID), let connection = connections[ref.hostID], let epoch = generations[ref.hostID] else {
            return String(localized: "This owlet’s computer can’t be reached. Nothing was changed.")
        }
        do {
            let command = try Commands.setOwlet(threadID: ref.threadID, name: name, role: role)
            let result = try await connection.callReceived(["op": .string("command"), "command": command], as: Shell.self, id: UUID().uuidString.lowercased())
            guard generations[ref.hostID] == epoch else { return String(localized: "Sotto did not hear back, so the owlet may or may not have changed. Check it before trying again.") }
            try applyShell(result.value, from: ref.hostID, sequence: result.sequence, reconcileAnswers: false)
            // A computer that makes owlets answers set-owlet with its own refusal or none, so a refusal said twice is still one.
            return result.value.error
        } catch let refusal as HostRefusal {
            return refusal.localizedDescription
        } catch ClientError.invalidRequest {
            return String(localized: "Use letters, numbers, spaces and hyphens in the name. Nothing was changed.")
        } catch {
            return String(localized: "Sotto did not hear back, so the owlet may or may not have changed. Check it before trying again.")
        }
    }
    /// What became of a project's registration (`project`) or a thread's creation that didn't finish.
    private func creationResultWords(_ hostID: String, project: Bool) -> String {
        let explanation = creationFeedback.map { $0 + " " } ?? ""
        if pendingCreations.contains(where: { $0.hostID == hostID }) {
            let unconfirmed = project
                ? String(localized: "Project registration on \(name(hostID)) is unconfirmed. Nothing was resent. Close this sheet and check Threads before trying again.", comment: "%@ is the computer's name. Threads is the name of a tab")
                : String(localized: "Thread creation on \(name(hostID)) is unconfirmed. Nothing was resent. Close this sheet and check Threads before trying again.", comment: "%@ is the computer's name. Threads is the name of a tab")
            return explanation + unconfirmed
        }
        let unfinished = project
            ? String(localized: "Project registration did not finish. Choose the project and model again.")
            : String(localized: "Thread creation did not finish. Choose the project and model again.")
        return creationFeedback ?? feedback ?? unfinished
    }

    // MARK: Alerts on this iPhone

    /// Whether iOS lets Sotto alert, asking the first time (ADR-0051). Settings calls this as a switch turns on.
    func allowAlerts() async -> Bool {
        #if DEBUG && os(iOS)
        // The simulator journeys never meet iOS's question, and nothing is posted from the fixture.
        if isUIFixture { return true }
        #endif
        guard let alerts else { return false }
        switch await alerts.permission() {
        case .allowed: return true
        case .denied: return false
        case .undecided: return await alerts.requestPermission()
        }
    }
    /// Whether iOS lets Sotto alert, without asking.
    func alertPermission() async -> AlertPermission {
        #if DEBUG && os(iOS)
        if isUIFixture { return .allowed }
        #endif
        guard let alerts else { return .undecided }
        return await alerts.permission()
    }
    /// A tapped alert opens its thread, on a computer this iPhone still holds. Watcher's own alert opens the Watcher tab.
    func openFromAlert(_ ref: ThreadRef, watcher: Bool = false) {
        guard computer(ref.hostID) != nil else { return }
        // Watcher's alert opens the Watcher tab on the computer it came from.
        if watcher { chooseWatcher(ref.hostID); watcherAlertOpened = ref.hostID } else { alertOpened = ref }
    }
    /// Alerts for what is new in a computer's thread list: never for the first list after connecting, the thread
    /// on screen, a switch that is off, or the UI fixture. Nothing about a thread but its title reaches an alert.
    private func noticeChanges(_ shell: Shell, from hostID: String) {
        #if DEBUG && os(iOS)
        if isUIFixture { return }
        #endif
        var watch = watches[hostID] ?? ThreadWatch()
        let switches = AlertSwitches(needsYou: preferences.notifyNeedsYou, finished: preferences.notifyFinished,
                                     failed: preferences.notifyFailed)
        let news = watch.observe(shell.host.threads, hostID: hostID, computer: name(hostID), onScreen: threadOnScreen, switches: switches)
        watches[hostID] = watch
        guard let alerts, !news.isEmpty else { return }
        let sound = preferences.notifySound
        for alert in news { alerts.post(alert, sound: sound) }
    }

    // MARK: Updates from a computer

    private func applyShell(_ next: Shell, from hostID: String, sequence: Int, reconcileAnswers: Bool = true) throws {
        guard computer(hostID) != nil else { throw ClientError.invalidIdentity }
        try next.validate(hostID: hostID)
        guard sequence > (shellSequences[hostID] ?? 0) else { return }
        shellSequences[hostID] = sequence
        // Watcher's page is taken from `next` below, into its own store. The shell kept here leaves it out, so Watcher's
        // conversation growing doesn't change the computer's state, which nearly every view watches.
        var kept = next
        kept.watcher = nil
        let generation = generations[hostID]
        let sameCatalog: Bool
        if let revision = kept.host.modelsRevision {
            let prior = catalogRevisions[hostID]
            sameCatalog = prior?.generation == generation && prior?.revision == revision
                && live[hostID]?.shell?.host.models?.count == kept.host.models?.count
            if !sameCatalog {
                catalogRevisions[hostID] = (generation: generation, revision: revision)
                nextCatalogVersion &+= 1
                shellCatalogVersion[hostID] = nextCatalogVersion
                modelsByHost[hostID] = nil
            }
        } else {
            sameCatalog = false
            shellCatalogVersion[hostID] = nil
            modelsByHost[hostID] = nil
        }
        let changed = update(hostID, sameCatalog: sameCatalog) {
            $0.shell = kept
            if let allowed = next.clientCapabilities?.mayAnswer { $0.mayAnswer = allowed }
        }
        if changed || watches[hostID] == nil {
            noticeChanges(next, from: hostID)
        }
        observeThreadSettings(next, from: hostID)
        // Live evidence can arrive after the acknowledgement timed out. Never resend to settle it.
        // A Keychain write failure is local feedback, not a lost connection to the computer.
        if !pending.isEmpty {
            for item in scoped(hostID) {
                // A connect, dispatch or solicited shell is followed by a receipt check. Keep its
                // answer markers through intervening pushes until their own receipts are read.
                if ["answer", "watcher-answer"].contains(item.kind), !reconcileAnswers || connecting.contains(hostID) || dispatchingOperations.keys.contains(item.id) || (deliveryChecks[hostID] ?? 0) > 0 { continue }
                do { try settle(item, shell: next) }
                catch { feedback = error.localizedDescription }
            }
        }
        // Watcher's page comes with each shell from a computer that runs Watcher.
        if let page = next.watcher { applyWatcher(page, from: hostID) }
        // An older settled thread opened from the shelf or a search is not in the list until the computer hears it is open.
        if let opened = openedUnlisted, opened.hostID == hostID, liveThread(opened) != nil { openedUnlisted = nil }
        if let selected, selected.hostID == hostID, liveThread(selected) == nil, readSettled(selected) == nil,
           selected != openedUnlisted {
            clearSelected()
        }
    }
    private func push(_ frame: IncomingFrame, from hostID: String, sequence: Int) {
        do {
            switch frame {
            case .shell(let shell): try applyShell(shell, from: hostID, sequence: sequence)
            case .detail(let id, let detail):
                if let epoch = generations[hostID] { try applyDetail(detail, ref: ThreadRef(hostID: hostID, threadID: id), epoch: epoch) }
            case .delta(let id, let delta):
                guard delta.threadId == id else { throw ClientError.invalidIdentity }
                let ref = ThreadRef(hostID: hostID, threadID: id)
                guard selected == ref else { return }
                if let openDetail, delta.revision <= openDetail.revision { return }
                let lastID = openDetail?.messages.last?.id
                let pureTailAppend = delta.activityDeltas.isEmpty && lastID != nil && !delta.messageDeltas.isEmpty
                    && delta.messageDeltas.allSatisfy {
                        if case .append(let targetID, _) = $0 { return targetID == lastID }
                        return false
                    }
                let changeKind: DetailChangeKind = pureTailAppend ? .appendedLastMessage(threadID: id, messageID: lastID!) : .full
                if let epoch = generations[hostID],
                   SnapshotGuard.accepts(requestGeneration: epoch, currentGeneration: epoch,
                                         requestedThread: ref.id, selectedThread: selected?.id,
                                         incomingRevision: delta.revision, currentRevision: openDetail?.revision,
                                         changedSinceRead: false),
                   detailStore.applyDelta(delta, change: changeKind) {
                    if detailStore.held != nil { detailStore.held = nil }
                    publishOnModelIfComparing()
                    syncDetailMeta(activityChanged: !delta.activityDeltas.isEmpty)
                    detailVersion += 1
                    if detailProblem != nil { detailProblem = nil }
                } else { detailWantedRevision = max(detailWantedRevision, delta.revision); reloadDetail(ref) }
            case .models3d(let news): apply3dModelNews(news, from: hostID)
            case .failure(let failure):
                // The host sends this in place of an update too large for one frame; the connection stays open.
                feedback = failure.message
            default: throw ClientError.invalidProtocol
            }
        } catch {
            let words = String(localized: "The update from \(name(hostID)) could not be read. Reconnect to refresh it.", comment: "%@ is the computer's name")
            if selected?.hostID == hostID { cancelDetailReload(); holdDetail() }
            connectionEnded(hostID, problem: words, retrying: false)
            watches[hostID] = nil; watcherWatches[hostID] = nil
            connections[hostID]?.disconnect(); feedback = words
        }
    }
}

// MARK: - A thread's pull request (ADR-0102)

extension AppModel {
    static let pullRequestViewFeature = "pull-request-view"
    static let babysitFeature = "pull-request-babysit"
    /// Whether this computer offers the pull request sheet: one whose Owl answer turns it on lists `pull-request-view`.
    /// Without it the chip stays as it was, with no dot and no sheet.
    func offersPullRequestSheet(_ hostID: String) -> Bool { live[hostID]?.features.contains(Self.pullRequestViewFeature) == true }
    /// Whether the sheet offers Babysit pull request and Stop babysitting on this computer (ADR-0061).
    func offersBabysitting(_ hostID: String) -> Bool {
        offersPullRequestSheet(hostID) && live[hostID]?.features.contains(Self.babysitFeature) == true
    }
    private static func pullRequestReadKey(_ hostID: String, _ url: String) -> String? { PullRequests.key(url).map { hostID + "/" + $0 } }
    /// The pull request as this iPhone last read it, or nil before its sheet has opened since the app started.
    func lastPullRequest(_ ref: ThreadRef, url: String) -> PullRequestDetail? {
        Self.pullRequestReadKey(ref.hostID, url).flatMap { pullRequestReads[$0] }
    }
    /// Reads the pull request from GitHub through the thread's computer: when its sheet opens, and when it is refreshed.
    /// GitHub is never read ahead of time.
    func readPullRequest(_ ref: ThreadRef, url: String) async throws -> PullRequestRead {
        #if DEBUG && os(iOS)
        if isUIFixture {
            try? await Task.sleep(nanoseconds: 300_000_000)
            let detail = try JSONDecoder().decode(PullRequestDetail.self, from: JSONSerialization.data(withJSONObject: Self.fixturePullRequest(url: url)))
            keepPullRequest(detail, on: ref.hostID)
            return .detail(detail)
        }
        #endif
        guard offersPullRequestSheet(ref.hostID), online(ref.hostID), let connection = connections[ref.hostID], let epoch = generations[ref.hostID] else {
            throw ClientError.rejected(String(localized: "\(name(ref.hostID)) can’t be reached, so the pull request wasn’t read. Reconnect and try again.", comment: "%@ is the computer's name"))
        }
        let read = try await connection.call(try PullRequests.request(threadID: ref.threadID, url: url), as: PullRequestRead.self)
        guard generations[ref.hostID] == epoch else { throw ClientError.disconnected }
        if case .detail(let detail) = read { keepPullRequest(detail, on: ref.hostID) }
        return read
    }
    private func keepPullRequest(_ detail: PullRequestDetail, on hostID: String) {
        guard let key = Self.pullRequestReadKey(hostID, detail.url), pullRequestReads[key] != detail else { return }
        pullRequestReads[key] = detail
    }
    /// The pull requests the thread babysits and why babysitting each last ended, as its computer says.
    func babysitting(_ ref: ThreadRef) -> (current: [ThreadBabysitting], ended: [ThreadBabysitEnded]) {
        let summary = self.thread(ref)
        return (summary?.babysitting?.items ?? [], summary?.babysitEnded?.items ?? [])
    }
    /// A babysitting press on the thread still on its way to its computer, or not yet confirmed.
    func babysitPress(_ ref: ThreadRef) -> PendingOperation? {
        pending(for: ref).first { $0.kind == "babysit" || $0.kind == "stop-babysitting" }
    }
    func canChangeBabysitting(_ ref: ThreadRef) -> Bool { offersBabysitting(ref.hostID) && canAct(on: ref) }
    /// The user's own Babysit pull request or Stop babysitting (ADR-0061). It grants nothing, and like any thread command
    /// it is marked before it goes and never sent twice.
    func setBabysitting(_ on: Bool, url: String, in ref: ThreadRef) async {
        guard canChangeBabysitting(ref) else { return }
        #if DEBUG && os(iOS)
        if isUIFixture { babysitFixture(on, url: url, in: ref); return }
        #endif
        await act(on: ref, kind: on ? "babysit" : "stop-babysitting") { try Commands.babysit(threadID: ref.threadID, url: url, on: on) }
    }

    #if DEBUG && os(iOS)
    /// The working thread's draft pull request in the pull request journey, as a host on the Owl track reads it.
    private static func fixturePullRequest(url: String) -> [String: Any] {
        let stamp = ISO8601DateFormatter()
        // Every time is counted back from one moment, so a check's length comes out whole however the seconds fall.
        let now = Date()
        func at(_ secondsAgo: Double) -> String { stamp.string(from: now.addingTimeInterval(-secondsAgo)) }
        func check(_ name: String, _ status: String, started: Double, took: Double?) -> [String: Any] {
            ["name": name, "status": status, "url": "https://github.com/millZach/Sotto/actions/runs/1", "description": NSNull(),
             "startedAt": at(started), "completedAt": took.map { at(started - $0) as Any } ?? NSNull()]
        }
        return ["number": 721, "url": url, "title": "Let the window frost and put a terminal in the bottom third",
                "body": "## What this does\nFrosts the window and puts a **terminal** in the bottom third.\n\n- Tooltips read the theme\n- The drawer opens with `Ctrl+J`",
                "state": "open", "draft": true, "baseBranch": "main", "headBranch": "feat/frosted-window-and-pane-terminal", "crossRepository": false,
                "reviewDecision": "changes_requested", "mergeable": "mergeable", "checksUnknown": false, "mergedAt": NSNull(), "behindBy": 3,
                "reviews": [["author": "ollie-dev", "state": "approved", "url": NSNull()], ["author": "chloe-r", "state": "changes_requested", "url": NSNull()]],
                "checks": [check("Gates (Windows)", "failure", started: 30 * 60, took: 14 * 60 + 2), check("Package (macOS)", "pending", started: 6 * 60 + 10, took: nil),
                           check("Lint", "success", started: 30 * 60, took: 112), check("Typecheck", "success", started: 30 * 60, took: 67)],
                "files": [["path": "src/renderer/src/agents/TerminalDrawer.tsx", "additions": 120, "deletions": 30],
                          ["path": "src/renderer/src/agents/terminalTooltips.ts", "additions": 40, "deletions": 12], ["path": "CONTEXT.md", "additions": 2, "deletions": 0]],
                "changedFiles": 3, "mergeMethods": ["squash"], "autoMergeAllowed": false, "autoMerge": NSNull(), "canUpdateBranch": true, "linked": NSNull(), "branch": true]
    }
    /// Babysitting starts or stops on the fixture's computer, which sends the thread back with it.
    private func babysitFixture(_ on: Bool, url: String, in ref: ThreadRef) {
        guard var object = fixtureShells[ref.hostID], var host = object["host"] as? [String: Any], var threads = host["threads"] as? [[String: Any]],
              let index = threads.firstIndex(where: { $0["id"] as? String == ref.threadID }), let number = PullRequests.address(url)?.number else { return }
        if on {
            threads[index]["babysitting"] = [["url": url, "number": number, "startedBy": "user", "startedAt": ISO8601DateFormatter().string(from: Date())]]
        } else {
            threads[index].removeValue(forKey: "babysitting")
        }
        host["threads"] = threads; object["host"] = host; fixtureShells[ref.hostID] = object
        guard let shell = try? JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: object)) else { return }
        update(ref.hostID) { $0.shell = shell }
    }
    #endif
}

// The Agents view (ADR-0103, an Owl feature): a thread's top bar counts its delegated threads and its provider's own
// sub-agents, and opens a sheet that lists them. Only a computer that lists `agents-view` offers it; a stable one
// doesn't, and nothing of it shows. Every read is the sheet opening or the user's own press; nothing here answers or
// changes anything on the computer.
extension AppModel {
    /// Whether this thread's computer offers the Agents view to this iPhone.
    func offersAgentsView(_ hostID: String) -> Bool { live[hostID]?.features.contains(AgentsRoster.feature) == true }
    /// What the thread's top bar says of its delegated threads and agents, from the thread list alone; nil when there is
    /// no Agents control. Worked out once until a computer's list changes: the top bar asks on every redraw.
    func agentsCount(_ ref: ThreadRef) -> AgentsCount? {
        if let kept = listed.agents[ref] { return kept }
        let count = countAgents(ref)
        listed.agents[ref] = .some(count)
        return count
    }
    private func countAgents(_ ref: ThreadRef) -> AgentsCount? {
        guard offersAgentsView(ref.hostID), let owner = liveThread(ref) else { return nil }
        return AgentsRoster.count(owner, on: ref.hostID, in: agentComputers(first: ref.hostID))
    }
    /// Every computer's threads as it last shared them, the thread's own computer first, so a thread that delegated to
    /// another computer finds its delegated threads there (#2750).
    func agentComputers(first hostID: String) -> [AgentsRoster.ComputerThreads] {
        let shared = live.compactMap { id, computer in
            computer.shell.map { AgentsRoster.ComputerThreads(hostID: id, threads: $0.host.threads, failuresSeen: computer.features.contains("failure-seen"),
                                                              reachable: computer.status == .online) }
        }
        return shared.sorted { one, other in one.hostID == hostID ? other.hostID != hostID : other.hostID == hostID ? false : one.hostID < other.hostID }
    }
    /// Whether the phone can reach a computer now, so its delegated threads are current rather than as it last shared them.
    func reachable(_ hostID: String) -> Bool { live[hostID]?.status == .online }
    /// A computer's model catalog as it last shared it, for a delegated thread's model on that computer.
    func threadModels(_ hostID: String) -> [ThreadModel] { live[hostID]?.shell?.host.models ?? [] }
    /// Whether the thread's computer says which failures a client has shown (`failure-seen`), so an unseen one can say
    /// Needs attention.
    func offersFailuresSeen(_ hostID: String) -> Bool { live[hostID]?.features.contains("failure-seen") == true }
    /// The thread, its computer's threads and its model catalog as the computer last shared them, for the sheet's rows.
    func agentsSource(_ ref: ThreadRef) -> AgentsSource? {
        guard offersAgentsView(ref.hostID), let host = live[ref.hostID]?.shell?.host,
              let owner = liveThread(ref) else { return nil }
        return AgentsSource(owner: owner, threads: host.threads, models: host.models ?? [], failuresSeen: offersFailuresSeen(ref.hostID),
                            computers: agentComputers(first: ref.hostID))
    }
    /// What delegation's record on the thread's computer says of its delegated threads. A thread with none isn't asked.
    func readDelegations(_ ref: ThreadRef) async throws -> ThreadDelegations {
        guard let source = agentsSource(ref), !AgentsRoster.delegated(below: ref.threadID, in: source.threads).isEmpty else {
            return ThreadDelegations(threadId: ref.threadID, threads: [])
        }
        #if DEBUG && os(iOS)
        if isUIFixture { return try Self.fixtureAgentsRead(ThreadDelegations.self, Self.fixtureDelegations(ref.threadID)) }
        #endif
        return try await agentsRead(ref, ["op": .string("thread-delegations"), "threadId": .string(ref.threadID)], as: ThreadDelegations.self)
    }
    /// Whether the thread's computer answers the sub-agent reads (`subagents`).
    func offersSubagents(_ hostID: String) -> Bool { live[hostID]?.features.contains("subagents") == true }
    /// The newest page of the thread's sub-agents. A thread whose provider reports none, or whose computer doesn't read
    /// them, isn't asked.
    func readSubagents(_ ref: ThreadRef) async throws -> SubagentPage {
        guard offersSubagents(ref.hostID), let source = agentsSource(ref), (source.owner.subagentSummary?.total ?? 0) > 0 else {
            return SubagentPage(threadId: ref.threadID, rows: [], summary: SubagentSummary())
        }
        #if DEBUG && os(iOS)
        if isUIFixture { return try Self.fixtureAgentsRead(SubagentPage.self, Self.fixtureSubagents(ref.threadID)) }
        #endif
        return try await agentsRead(ref, ["op": .string("subagent-page"), "request": .object(["threadId": .string(ref.threadID)])], as: SubagentPage.self)
    }
    /// One sub-agent's runs, newest first, for its row's task and result.
    func readAssignments(_ ref: ThreadRef, agentID: String) async throws -> SubagentAssignmentsPage {
        #if DEBUG && os(iOS)
        if isUIFixture { return try Self.fixtureAgentsRead(SubagentAssignmentsPage.self, Self.fixtureAssignments(ref.threadID, agentID: agentID)) }
        #endif
        guard offersSubagents(ref.hostID) else { throw ClientError.invalidRequest }
        return try await agentsRead(ref, ["op": .string("subagent-assignments"),
            "request": .object(["threadId": .string(ref.threadID), "agentId": .string(agentID)])], as: SubagentAssignmentsPage.self)
    }
    private func agentsRead<T: Decodable & Sendable>(_ ref: ThreadRef, _ operation: [String: JSONValue], as type: T.Type) async throws -> T {
        guard offersAgentsView(ref.hostID), online(ref.hostID), let connection = connections[ref.hostID], let epoch = generations[ref.hostID] else {
            throw ClientError.rejected(String(localized: "Can\u{2019}t reach \(name(ref.hostID)) to read its agents. Nothing was changed. Reconnect, then try again.", comment: "%@ is the computer's name"))
        }
        let result = try await connection.call(operation, as: type)
        guard generations[ref.hostID] == epoch, online(ref.hostID) else { throw ClientError.disconnected }
        return result
    }

    #if DEBUG && os(iOS)
    /// The Agents journey (`--ui-agents`): the working thread delegated a review, which waits on the user's approval, and
    /// a look at the drawer's docs, which has answered; its provider runs two agents of its own.
    fileprivate func addFixtureAgents(to threads: inout [String: [[String: Any]]], laptop: String, at: (Double) -> String) {
        guard var rows = threads[laptop], let index = rows.firstIndex(where: { $0["id"] as? String == "iphone" }) else { return }
        rows[index]["subagentSummary"] = ["total": 2, "working": 1, "completed": 1, "failed": 0, "interrupted": 0, "unknown": 0]
        rows.append(["id": "review-fix", "hostId": laptop, "projectId": "sotto", "title": "Review the drawer fix", "providerId": "claude",
            "status": "running", "delegatedBy": "iphone", "summary": ["lastMessageAt": at(60), "runningTurnStartedAt": at(4 * 60)],
            "requests": [["id": "review-permission", "kind": "permission", "text": "Run npm test -- terminalDrawer?", "options": []]]])
        rows.append(["id": "drawer-docs", "hostId": laptop, "projectId": "sotto", "title": "Check the drawer docs", "providerId": "codex",
            "status": "idle", "delegatedBy": "iphone", "requests": [], "summary": ["lastMessageAt": at(9 * 60)]])
        threads[laptop] = rows
        let replies = ["review-fix": "The wait on the chord is sound. I would like to run the drawer tests to be sure.",
                       "drawer-docs": "The docs promise the drawer opens within 300 ms."]
        for (id, brief) in [("review-fix", Self.fixtureReviewBrief), ("drawer-docs", Self.fixtureDocsBrief)] {
            let detail: [String: Any] = ["threadId": id, "revision": 1, "messages": [["id": "brief", "role": "user", "text": brief, "createdAt": at(12 * 60)],
                ["id": "reply", "role": "assistant", "text": replies[id] ?? "", "createdAt": at(9 * 60)]]]
            fixtureDetails[laptop + "/" + id] = try! Self.fixtureAgentsRead(ThreadDetail.self, detail)
        }
    }
    private static let fixtureReviewBrief = "Review the change to TerminalDrawer.tsx on feat/frosted-window. Say whether the chord can still fire twice, and run its tests."
    private static let fixtureDocsBrief = "Read docs/terminal.md and say what it promises about how long the drawer may take to open."
    private static func fixtureStamp(_ minutesAgo: Double) -> String { ISO8601DateFormatter().string(from: Date().addingTimeInterval(-minutesAgo * 60)) }
    private static func fixtureDelegations(_ threadID: String) -> [String: Any] {
        ["threadId": threadID, "threads": [
            ["thread": "review-fix", "by": threadID, "work": "code-review", "outcome": "working", "startedAt": fixtureStamp(4), "waiting": false, "brief": fixtureReviewBrief],
            ["thread": "drawer-docs", "by": threadID, "work": "research", "outcome": "answered", "startedAt": fixtureStamp(12), "outcomeAt": fixtureStamp(9),
             "waiting": false, "brief": fixtureDocsBrief]]]
    }
    private static func fixtureSubagents(_ threadID: String) -> [String: Any] {
        let summary: [String: Any] = ["total": 2, "working": 1, "completed": 1, "failed": 0, "interrupted": 0, "unknown": 0]
        let suite: [String: Any] = ["id": "suite", "sequence": 2, "revision": 1, "assignmentId": "suite-1", "assignmentCount": 1,
            "title": "Run the drawer tests twenty times", "description": "Run the drawer tests twenty times", "model": "fixture-model",
            "status": "running", "startedAt": fixtureStamp(1), "lastObservedAt": fixtureStamp(0)]
        let waits: [String: Any] = ["id": "waits", "sequence": 1, "revision": 1, "assignmentId": "waits-1", "assignmentCount": 1,
            "title": "Find fixed waits in the drawer tests", "description": "Find fixed waits in the drawer tests", "model": "fixture-model",
            "status": "completed", "startedAt": fixtureStamp(14), "completedAt": fixtureStamp(13), "lastObservedAt": fixtureStamp(13), "durationMs": 48_000]
        return ["threadId": threadID, "revision": 2, "summary": summary, "rows": [suite, waits]]
    }
    private static func fixtureAssignments(_ threadID: String, agentID: String) -> [String: Any] {
        let running = agentID == "suite"
        let assignment: [String: Any] = ["id": agentID + "-1", "sequence": 1, "status": running ? "running" : "completed",
            "title": running ? "Run the drawer tests twenty times" : "Find fixed waits in the drawer tests",
            "prompt": running ? "Run the drawer tests twenty times and count the failures." : "Find every setTimeout and fixed wait under tests/unit/renderer.",
            "result": running ? "Run 11 of 20. No failures so far." : "Three fixed waits. Only terminalDrawer.test.ts waits on the chord."]
        return ["threadId": threadID, "agentId": agentID, "assignments": [assignment]]
    }
    private static func fixtureAgentsRead<T: Decodable>(_ type: T.Type, _ object: [String: Any]) throws -> T {
        try JSONDecoder().decode(type, from: JSONSerialization.data(withJSONObject: object))
    }
    #endif
}

/// A thread with its computer's threads and model catalog, as the Agents sheet reads them.
struct AgentsSource {
    let owner: ThreadSummary
    let threads: [ThreadSummary]
    let models: [ThreadModel]
    /// Whether the computer says which failures a client has shown (`failure-seen`).
    let failuresSeen: Bool
    /// Every computer's threads, the owner's own first, for the delegated threads that run on another computer (#2750).
    let computers: [AgentsRoster.ComputerThreads]
}

// MARK: - A thread's settings from its reply box (ADR-0166)

extension AppModel {
    /// How long a confirmed change is held for the thread to show it, as the desktop holds one (`CONFIRMED_HOLD_MS`).
    static let settingHold: UInt64 = 4_000_000_000

    /// What the thread's chips draw, or nil where they stay off its box.
    func threadSettings(_ ref: ThreadRef) -> ThreadSettingsPanel? {
        guard let thread = self.thread(ref), let shell = live[ref.hostID]?.shell else { return nil }
        let source = provider(for: ref)
        return ThreadSettingsPanel.make(thread: thread, catalog: shell.host.models ?? [], capabilities: capabilities(for: ref),
                                        providerConnected: source == nil || source?.connection == "connected", online: online(ref.hostID),
                                        mayAnswer: mayAnswer(ref.hostID), unconfirmed: ThreadSettings.unconfirmed(shell, threadID: ref.threadID),
                                        promptOnItsWay: ThreadSettings.promptOnItsWay(shell, threadID: ref.threadID) || preparingSends.contains(ref.id),
                                        pending: threadSettingsPending[ref.id] ?? PendingThreadSettings())
    }
    /// Chooses a model, effort, speed or permission mode for the thread. The chip shows it at once; the computer passes it
    /// to the agent, and a refusal puts the chip back and says why. A press made while the last one is on its way waits,
    /// and only the newest is sent once that one answers.
    func chooseSetting(_ kind: ThreadSettingKind, _ value: String, in ref: ThreadRef) {
        guard let panel = threadSettings(ref), panel.pressable(kind), let thread = self.thread(ref) else { return }
        if kind == .permissions {
            guard let mode = panel.permissions.first(where: { $0.id == value }), panel.mayChoose(mode) else { return }
        }
        let value = kind == .model ? ThreadSettings.modelChoice(value, thread: thread, catalog: panel.models) : value
        var pending = threadSettingsPending[ref.id] ?? PendingThreadSettings()
        let press = pending.press(kind, value: value, patch: ThreadSettings.patch(kind, value: value, model: panel.model),
                                  showing: panel.unpressed[kind], drawn: panel.drawn)
        threadSettingsPending[ref.id] = pending.isEmpty ? nil : pending
        if let press { Task { await saveSetting(press, kind, in: ref, carrying: panel.drawn.speed) } }
    }
    /// Sends a refused change once more, where it could be chosen now.
    func retrySetting(_ kind: ThreadSettingKind, in ref: ThreadRef) {
        guard let panel = threadSettings(ref), var pending = threadSettingsPending[ref.id], let wanted = pending.refusals[kind]?.wanted,
              panel.canRetry(kind, wanted: wanted) else { return }
        let press = pending.retry(kind, drawn: panel.drawn)
        threadSettingsPending[ref.id] = pending.isEmpty ? nil : pending
        if let press { Task { await saveSetting(press, kind, in: ref, carrying: panel.drawn.speed) } }
    }
    /// Sends a press and, while newer presses of the same setting wait behind it, the newest of them in turn. Each answer
    /// is recorded, then the thread as it now stands is read again, so a change the computer kept and let go of before
    /// the answer was recorded never stays on the chip. A model change the agent took without the speed the thread had
    /// chosen (`carrying`) is said on the bolt's line, as the desktop says it.
    private func saveSetting(_ first: PendingThreadSettings.Press, _ kind: ThreadSettingKind, in ref: ThreadRef, carrying speed: String) async {
        var press = first
        while true {
            let outcome = await configureThread(press, kind, in: ref)
            guard var pending = threadSettingsPending[ref.id] else { return }
            let next = pending.answered(kind, sent: press.value, outcome: outcome)
            if kind == .model, case .confirmed = outcome, speed != ThreadSettings.standard, let shell = live[ref.hostID]?.shell,
               let thread = shell.host.threads.first(where: { $0.id == ref.threadID }), ThreadSettings.speed(of: thread) == ThreadSettings.standard {
                let model = CatalogEntry.model(shell.host.models ?? [], id: thread.modelId)
                pending.refuse(.speed, wanted: speed, patch: ThreadSettings.patch(.speed, value: speed, model: model), error: ThreadSettingWords.speedNotCarriedError)
            }
            threadSettingsPending[ref.id] = pending.isEmpty ? nil : pending
            if let shell = live[ref.hostID]?.shell { observeThreadSettings(shell, from: ref.hostID) }
            if let hold = pending.holdToken(kind) {
                Task { [weak self] in
                    try? await Task.sleep(nanoseconds: Self.settingHold)
                    guard let self, var held = self.threadSettingsPending[ref.id] else { return }
                    held.expire(kind, hold: hold)
                    self.threadSettingsPending[ref.id] = held.isEmpty ? nil : held
                }
            }
            guard let next else { return }
            press = next
        }
    }
    /// Sends one change and reads what became of it from the thread the computer answers with. A change is never sent
    /// again on its own: a lost answer leaves the chip on what the thread last reported, with Try again.
    private func configureThread(_ press: PendingThreadSettings.Press, _ kind: ThreadSettingKind, in ref: ThreadRef) async -> PendingThreadSettings.Outcome {
        #if DEBUG && os(iOS)
        if isUIFixture { return await configureFixtureThread(press, kind, in: ref) }
        #endif
        guard let connection = connections[ref.hostID], let epoch = generations[ref.hostID] else { return .refused(nil) }
        do {
            let command = try Commands.configureThread(threadID: ref.threadID, patch: press.patch)
            let result = try await connection.callReceived(["op": .string("command"), "command": command], as: Shell.self, id: UUID().uuidString.lowercased())
            guard generations[ref.hostID] == epoch else { return .refused(nil) }
            try applyShell(result.value, from: ref.hostID, sequence: result.sequence, reconcileAnswers: false)
            return PendingThreadSettings.outcome(of: result.value, kind, sent: press.value, threadID: ref.threadID)
        } catch let refusal as HostRefusal {
            return .refused(refusal.localizedDescription)
        } catch {
            return .refused(nil)
        }
    }
    /// Lets go of what each thread on this computer now shows, and of every thread it no longer lists.
    private func observeThreadSettings(_ shell: Shell, from hostID: String) {
        guard !threadSettingsPending.isEmpty else { return }
        let prefix = hostID + "/"
        for (key, held) in threadSettingsPending where key.hasPrefix(prefix) {
            let threadID = String(key.dropFirst(prefix.count))
            guard let thread = shell.host.threads.first(where: { $0.id == threadID }) else { threadSettingsPending[key] = nil; continue }
            var next = held
            next.observe(ThreadSettings.values(thread, model: CatalogEntry.model(shell.host.models ?? [], id: thread.modelId)),
                         unconfirmed: ThreadSettings.unconfirmed(shell, threadID: threadID))
            if next != held { threadSettingsPending[key] = next.isEmpty ? nil : next }
        }
    }

    #if DEBUG && os(iOS)
    /// The fixture's agent takes a change a moment after it goes, and a permission change only after eight seconds, so the
    /// journey sees the chip marked and the line saying what is still in force.
    private func configureFixtureThread(_ press: PendingThreadSettings.Press, _ kind: ThreadSettingKind, in ref: ThreadRef) async -> PendingThreadSettings.Outcome {
        try? await Task.sleep(nanoseconds: kind == .permissions ? 8_000_000_000 : 300_000_000)
        guard var root = fixtureShells[ref.hostID], var host = root["host"] as? [String: Any], var rows = host["threads"] as? [[String: Any]],
              let index = rows.firstIndex(where: { ($0["id"] as? String) == ref.threadID }) else { return .refused(nil) }
        for (key, value) in press.patch {
            switch value {
            case .string(let text): rows[index][key] = text
            case .bool(let flag): rows[index][key] = flag
            case .null: rows[index][key] = NSNull()
            default: break
            }
        }
        host["threads"] = rows; root["host"] = host; fixtureShells[ref.hostID] = root
        guard let shell = try? JSONDecoder().decode(Shell.self, from: JSONSerialization.data(withJSONObject: root)) else { return .refused(nil) }
        update(ref.hostID) { $0.shell = shell }
        observeThreadSettings(shell, from: ref.hostID)
        return PendingThreadSettings.outcome(of: shell, kind, sent: press.value, threadID: ref.threadID)
    }
    #endif
}

// MARK: - 3D models (the Meshy plan's ticket 7)

/// The views of the 3D models this iPhone's threads show, by computer and ID, in a store of their own: Meshy's progress
/// changes one every few seconds, and only the lines and the sheet read them. A view is kept while its computer is away,
/// so the line can still say what it cost, and read again once on each new connection, so one that finished or went
/// while the phone was away is not left as it was.
@MainActor final class Models3dStore: ObservableObject {
    @Published private(set) var views: [String: Model3dView] = [:]
    /// The 3D models whose records went on their computer: their lines and sheets say Sotto no longer holds them.
    @Published private(set) var gone: Set<String> = []
    /// The connection each view was last read on, so it is read again on the next one (Sol's review).
    var readOn: [String: UUID] = [:]
    nonisolated static func key(_ hostID: String, _ id: String) -> String { hostID + "\n" + id }
    func view(_ hostID: String, _ id: String) -> Model3dView? { views[Self.key(hostID, id)] }
    func isGone(_ hostID: String, _ id: String) -> Bool { gone.contains(Self.key(hostID, id)) }
    func keep(_ view: Model3dView, from hostID: String) {
        let key = Self.key(hostID, view.id)
        if views[key] != view { views[key] = view }
        if gone.contains(key) { gone.remove(key) }
    }
    func went(_ ids: [String], from hostID: String) {
        for id in ids {
            let key = Self.key(hostID, id)
            views[key] = nil
            gone.insert(key)
        }
    }
}

/// How opening a 3D model went: its USDZ in the app's cache, too large to fetch, or not fetched.
enum Model3dOpening: Equatable { case file(URL), tooLarge, failed }

extension AppModel {
    /// Whether this computer shows its threads' 3D models to this iPhone (`plugin-meshy-phone`).
    func shows3dModels(_ hostID: String) -> Bool { live[hostID]?.features.contains(Models3d.feature) == true }

    /// Reads a 3D model's view when its line shows, once on each connection to its computer: one already read on this
    /// connection is kept up to date by the computer's news.
    func load3dModel(_ hostID: String, _ id: String) async {
        let key = Models3dStore.key(hostID, id)
        guard shows3dModels(hostID), online(hostID), !models3dStore.isGone(hostID, id), let generation = generations[hostID],
              models3dStore.readOn[key] != generation, let connection = connections[hostID] else { return }
        let read: Model3dView?
        do { read = try await connection.call(Models3d.view(id: id), as: Optional<Model3dView>.self) } catch { return }
        models3dStore.readOn[key] = generation
        if let read { if read.id == id { models3dStore.keep(read, from: hostID) } } else { went3dModels([id], from: hostID) }
    }

    /// One of a thread's 3D models as its computer lists it, for the words and time its sheet shows; nil when it can't say.
    func listed3dModel(_ ref: ThreadRef, _ id: String) async -> Model3dListed? {
        guard shows3dModels(ref.hostID), online(ref.hostID), let connection = connections[ref.hostID] else { return nil }
        let listed = try? await connection.call(Models3d.thread(threadID: ref.threadID), as: [Model3dListed].self)
        guard let found = listed?.first(where: { $0.view.id == id }) else { return nil }
        models3dStore.keep(found.view, from: ref.hostID)
        return found
    }

    /// A 3D model's still picture, from the app's cache or its computer, which keeps it there for the next time. It is
    /// kept under the file's name and size, so a still picture that changed on the computer is fetched again.
    func still3dModel(_ hostID: String, _ view: Model3dView, wanted: @escaping @MainActor () -> Bool) async -> Data? {
        guard let still = view.still, let bytes = view.files.first(where: { $0.name == still })?.bytes,
              bytes > 0, bytes <= Models3d.bytesMax else { return nil }
        let url = Self.models3dFolder(hostID, view.id).appendingPathComponent(Models3d.cacheFile(part: .still, name: still, bytes: bytes))
        if let kept = try? Data(contentsOf: url) { return kept }
        guard shows3dModels(hostID), await fetch3dModel(hostID, id: view.id, part: .still, to: url, progress: nil, wanted: wanted) else { return nil }
        return try? Data(contentsOf: url)
    }

    /// A 3D model's USDZ to turn: from the app's cache, or fetched from its computer when it is opened, in parts, kept
    /// only once its bytes are the size and digest the computer named (Zach's pick: the app's cache only). A copy is used
    /// only while the view still names that file at that size, under the cap, so one replaced on the computer is fetched
    /// again and one grown past 64 MB is not turned (Sol's review).
    func open3dModel(_ hostID: String, _ view: Model3dView, progress: @escaping @MainActor (Double) -> Void,
                     wanted: @escaping @MainActor () -> Bool) async -> Model3dOpening {
        guard let usdz = view.usdz, let bytes = usdz.bytes else { return .failed }
        guard view.turnsHere else { return .tooLarge }
        let url = Self.models3dFolder(hostID, view.id).appendingPathComponent(Models3d.cacheFile(part: .usdz, name: usdz.name, bytes: bytes))
        if FileManager.default.fileExists(atPath: url.path) { return .file(url) }
        guard shows3dModels(hostID) else { return .failed }
        return await fetch3dModel(hostID, id: view.id, part: .usdz, to: url, progress: progress, wanted: wanted) ? .file(url) : .failed
    }

    /// The news of a computer's 3D models: a view as it changes, and records that went.
    func apply3dModelNews(_ news: Model3dNews, from hostID: String) {
        if let changed = news.changed { models3dStore.keep(changed.view, from: hostID) }
        if let removed = news.removed, !removed.isEmpty { went3dModels(removed, from: hostID) }
    }

    /// Records that went on their computer: their lines say so, and their cached copies go too, being no longer the
    /// computer's to hand over.
    private func went3dModels(_ ids: [String], from hostID: String) {
        models3dStore.went(ids, from: hostID)
        for id in ids { try? FileManager.default.removeItem(at: Self.models3dFolder(hostID, id, making: false)) }
    }

    /// The app's cache of one 3D model's still picture and USDZ, which iOS may clear when the phone needs the space.
    nonisolated static func models3dFolder(_ hostID: String, _ id: String, making: Bool = true) -> URL {
        let folder = (FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first ?? FileManager.default.temporaryDirectory)
            .appendingPathComponent("models-3d", isDirectory: true).appendingPathComponent(Models3d.cacheFolder(hostID: hostID, id: id), isDirectory: true)
        if making { try? FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true) }
        return folder
    }

    /// Fetches a still picture or a USDZ part by part, each waiting its turn behind other large requests to that computer
    /// and none asked for once nothing `wanted` it. The parts go to a file of this fetch's own beside `url`, which takes
    /// its place only once they make the file the first part named, while something still wants it and the record is
    /// still there: a fetch cut short, overlapping another or outlived by its record never leaves a file the cache would
    /// open (Sol's review).
    private func fetch3dModel(_ hostID: String, id: String, part: Models3d.Part, to url: URL, progress: (@MainActor (Double) -> Void)?,
                              wanted: @escaping @MainActor () -> Bool) async -> Bool {
        let partial = url.deletingLastPathComponent().appendingPathComponent(UUID().uuidString + ".part")
        var download: Model3dDownload?
        defer { try? FileManager.default.removeItem(at: partial) }
        repeat {
            let operation = Models3d.bytes(id: id, part: part, offset: download?.received ?? 0, digest: download?.digest)
            let bytes: Model3dBytes?
            do {
                bytes = try await largeRequest(on: hostID) { connection -> Model3dBytes? in
                    guard wanted() else { throw CancellationError() }
                    return try await connection.call(operation, as: Optional<Model3dBytes>.self)
                }
            } catch { return false }
            guard let bytes, wanted() else { return false }
            let before = download
            // Decoded and written off the main actor: a part is 8 MiB.
            let next = await Task.detached { () -> Model3dDownload? in
                guard let before else { return Model3dDownload(first: bytes, url: partial) }
                return before.add(bytes) ? before : nil
            }.value
            guard let next, wanted() else { return false }
            download = next
            progress?(next.progress)
        } while download?.complete == false
        guard let download, await Task.detached(operation: { download.finish() }).value, wanted(), !models3dStore.isGone(hostID, id) else { return false }
        try? FileManager.default.removeItem(at: url)
        return (try? FileManager.default.moveItem(at: partial, to: url)) != nil
    }
}
