import Foundation

/// How the phone words and sorts a thread. Pure, so the list, the tabs and the tests read one answer.
public enum ThreadState: String, Sendable {
    case needsAnswer, asked, working, waiting, compacting, failed, done

    public init(_ thread: ThreadSummary) {
        if let request = thread.requests.first { self = request.kind == "permission" ? .needsAnswer : .asked }
        else if thread.status == "error" { self = .failed }
        else if thread.compaction?.status == "running" { self = .compacting }
        else if thread.status == "running" { self = .working }
        else if let work = thread.backgroundWork, !work.isEmpty {
            self = work.allSatisfy { $0.type == "command" } ? .waiting : .working
        } else { self = .done }
    }
    public var words: String {
        switch self {
        case .needsAnswer: return String(localized: "Needs your answer", bundle: .module)
        case .asked: return String(localized: "Asked you a question", bundle: .module)
        case .working: return String(localized: "Working", bundle: .module, comment: "A thread's state: its agent is at work")
        case .waiting: return String(localized: "Waiting", bundle: .module, comment: "A thread's state: only background commands are running")
        case .compacting: return String(localized: "Compacting context", bundle: .module, comment: "A thread's state: the agent is shortening the conversation it remembers")
        case .failed: return String(localized: "Turn failed", bundle: .module, comment: "A thread's state: its last turn ended with an error")
        case .done: return String(localized: "Done", bundle: .module, comment: "A thread's state: nothing is running or asked")
        }
    }
    public var workInProgress: Bool { self == .working || self == .waiting || self == .compacting }
    public var waitsOnYou: Bool { self == .needsAnswer || self == .asked }
}

public enum ThreadFilter: String, CaseIterable, Identifiable, Sendable {
    case all = "All", working = "Working", done = "Done"
    public var id: String { rawValue }
    public func admits(_ thread: ThreadSummary) -> Bool {
        switch self {
        case .all: return true
        case .working: return ThreadState(thread) != .done
        case .done: return ThreadState(thread) == .done
        }
    }
}

/// A thread as the phone names it. Two computers can hold the same thread ID, so the computer's
/// host ID is part of every thread's identity: routes, drafts, markers and answers all carry both.
public struct ThreadRef: Hashable, Codable, Sendable {
    public let hostID: String; public let threadID: String
    public init(hostID: String, threadID: String) { self.hostID = hostID; self.threadID = threadID }
    public var id: String { hostID + "/" + threadID }
}

/// Whether this iPhone is talking to a paired computer right now.
public enum ComputerStatus: String, Sendable {
    case connecting, online, unreachable
    public var words: String {
        switch self {
        case .connecting: return String(localized: "Connecting…", bundle: .module, comment: "A computer's status")
        case .online: return String(localized: "Online", bundle: .module, comment: "A computer's status")
        case .unreachable: return String(localized: "Can’t reach it", bundle: .module, comment: "A computer's status: this iPhone can't reach it")
        }
    }
}

/// One paired computer as the lists read it: its name, whether it can be reached, and the threads
/// it last shared. A computer shares only its own threads.
public struct ComputerThreads: Sendable {
    public let hostID: String; public let name: String; public let status: ComputerStatus
    public let threads: [ThreadSummary]; public let projects: [Project]
    public init(hostID: String, name: String, status: ComputerStatus, threads: [ThreadSummary], projects: [Project] = []) {
        self.hostID = hostID; self.name = name; self.status = status; self.threads = threads; self.projects = projects
    }
}

/// A thread with the computer it lives on, used by Focus rows and request counts.
public struct HostedThread: Identifiable, Sendable {
    public let ref: ThreadRef; public let computer: String; public let status: ComputerStatus
    public let project: String?; public let thread: ThreadSummary
    public let settled: Bool
    public var id: String { ref.id }
    public var reachable: Bool { status == .online }
    /// Finished while nothing showed it, and not opened since on either device, by its computer's word (ADR-0046).
    /// Only a computer this iPhone can reach says it now, and only of a thread with nothing left running or asked.
    /// Settled is quiet: a settled thread never says Just finished.
    public var finishedUnread: Bool { reachable && !settled && thread.finishedUnread == true && ThreadState(thread) == .done }
    /// Its last turn failed and it asks nothing: its row says Turn failed. Settled is quiet, so a settled thread never does.
    public var failed: Bool { reachable && !settled && ThreadState(thread) == .failed }
}

/// One request waiting on the user, with the thread and computer it belongs to.
public struct Waiting: Identifiable, Sendable {
    public let thread: HostedThread; public let request: AgentRequest
    public var id: String { thread.id + "/" + request.id }
}

/// The computer menu on Threads: every computer, or one.
public enum ComputerFilter: Hashable, Sendable {
    case all, only(String)
    public func admits(_ hostID: String) -> Bool {
        if case .only(let chosen) = self { return chosen == hostID }
        return true
    }
}

public enum ThreadGroups {
    /// Every open thread on the computers the strip admits, as one list: most recent first, and the
    /// threads of a computer that can't be reached after the rest, as it last shared them.
    public static func merged(_ computers: [ComputerThreads], show: ComputerFilter = .all, filter: ThreadFilter = .all) -> [HostedThread] {
        var total = 0
        for computer in computers where show.admits(computer.hostID) { total += computer.threads.count }
        guard total > 0 else { return [] }
        // Sort lightweight value keys (no ARC fields) so sorting never retains/releases large ThreadSummary structs.
        var keys: [(computerIndex: Int, threadIndex: Int, offset: Int, reachable: Bool, date: TimeInterval)] = []
        keys.reserveCapacity(total)
        var projectMaps: [[String: Project]] = Array(repeating: [:], count: computers.count)
        var offset = 0
        for (cIdx, computer) in computers.enumerated() where show.admits(computer.hostID) {
            if !computer.projects.isEmpty {
                var map: [String: Project] = [:]
                map.reserveCapacity(computer.projects.count)
                for project in computer.projects where map[project.id] == nil { map[project.id] = project }
                projectMaps[cIdx] = map
            }
            let reachable = computer.status == .online
            for (tIdx, thread) in computer.threads.enumerated() {
                // An owlet lists on the Owlets tab, not here (ADR-0213).
                guard thread.owlet == nil, filter.admits(thread) else { continue }
                let timestamp = latest(thread)?.timeIntervalSinceReferenceDate ?? -.greatestFiniteMagnitude
                keys.append((computerIndex: cIdx, threadIndex: tIdx, offset: offset, reachable: reachable, date: timestamp))
                offset += 1
            }
        }
        keys.sort { a, b in
            if a.reachable != b.reachable { return a.reachable }
            if a.date != b.date { return a.date > b.date }
            return a.offset < b.offset
        }
        var result: [HostedThread] = []
        result.reserveCapacity(keys.count)
        for key in keys {
            let computer = computers[key.computerIndex]
            let thread = computer.threads[key.threadIndex]
            let project = projectMaps[key.computerIndex][thread.projectId]
            result.append(HostedThread(ref: ThreadRef(hostID: computer.hostID, threadID: thread.id), computer: computer.name,
                                       status: computer.status, project: project?.title, thread: thread,
                                       settled: isSettled(thread, project: project)))
        }
        return result
    }
    /// Each open request with its thread, on computers that can be reached: a request on a computer
    /// that can't be reached can't be answered, so it waits there until the computer is back.
    public static func waiting(_ computers: [ComputerThreads], show: ComputerFilter = .all) -> [Waiting] {
        merged(computers, show: show).filter(\.reachable).flatMap { row in row.thread.requests.map { Waiting(thread: row, request: $0) } }
    }
    /// Foreground, confirmed background and compaction work with nothing asked, on reachable computers.
    public static func working(_ computers: [ComputerThreads], show: ComputerFilter = .all) -> [HostedThread] {
        merged(computers, show: show).filter { $0.reachable && ThreadState($0.thread).workInProgress }
    }
    /// The computers the strip admits that this iPhone can't reach.
    public static func unreachable(_ computers: [ComputerThreads], show: ComputerFilter = .all) -> [ComputerThreads] {
        computers.filter { show.admits($0.hostID) && $0.status == .unreachable }
    }
    static func hosted(_ computer: ComputerThreads) -> [HostedThread] {
        let projects = Dictionary(computer.projects.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return computer.threads.map { thread in
            HostedThread(ref: ThreadRef(hostID: computer.hostID, threadID: thread.id), computer: computer.name,
                         status: computer.status, project: projects[thread.projectId]?.title, thread: thread,
                         settled: isSettled(thread, project: projects[thread.projectId]))
        }
    }
    /// Whether `thread` was delegated by another thread (ADR-0081), whether on the same computer or another.
    public static func isDelegated(_ thread: ThreadSummary) -> Bool {
        thread.delegatedBy?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty == false
    }
    /// Where each delegated thread is reached from, by row ID: the top of its delegation (ADR-0081), across every computer
    /// in `rows`. A `delegatedBy` link names its thread as `AgentsRoster.delegatingRef` reads it: a bare ID on the same
    /// computer, `host:<hostId>:<id>`, or `relay:<client>:<caller>` (including persistent `relay:<client>:host:<hostId>:<id>`).
    /// Settlement does not break the link, so an open delegated thread under a settled parent stays folded under that parent
    /// rather than leaking into the top-level list. Threads with no visible delegating parent, or in a loop of links, are not
    /// in the map.
    public static func delegationTops(_ rows: [HostedThread]) -> [String: String] {
        guard rows.contains(where: { $0.thread.delegatedBy != nil }) else { return [:] }
        var byRef: [ThreadRef: HostedThread] = [:]
        byRef.reserveCapacity(rows.count)
        var holders: [String: [String]] = [:]
        holders.reserveCapacity(rows.count)
        for row in rows {
            if byRef[row.ref] == nil { byRef[row.ref] = row }
            if holders[row.thread.id]?.contains(row.ref.hostID) != true {
                holders[row.thread.id, default: []].append(row.ref.hostID)
            }
        }
        func parent(_ row: HostedThread) -> HostedThread? {
            guard let link = row.thread.delegatedBy,
                  let ref = AgentsRoster.delegatingRef(link, on: row.ref.hostID, holders: holders) else { return nil }
            return byRef[ref]
        }
        var tops: [String: String] = [:]
        for row in rows {
            guard var top = parent(row) else { continue }
            var seen: Set<ThreadRef> = [row.ref]
            var loop = false
            while let up = parent(top) {
                if seen.contains(top.ref) { loop = true; break }
                seen.insert(top.ref)
                top = up
            }
            if !loop && !seen.contains(top.ref) { tops[row.id] = top.id }
        }
        return tops
    }
    /// Whether a thread offers Watch and Stop watching: not a delegated thread, which the thread that delegated it directs,
    /// so that thread is the one to watch (ADR-0081, Zach's pick B of #1217 on November 7, 2026). Its computer refuses a
    /// watch there too; this only keeps the control away, as the desktop does. Nor an owlet, which Watcher neither sees nor
    /// steers (ADR-0213).
    public static func offersWatch(_ thread: ThreadSummary) -> Bool { !isDelegated(thread) && thread.owlet == nil }
    /// A thread opened and never sent to, as the desktop's sidebar reads it (`isUnsentThread` in
    /// src/shared/threadActivity.ts): on its default title, at rest, asking nothing, not delegated, not settled, and with no
    /// messages. A computer that doesn't say how many messages it holds or where its title came from never makes one.
    public static func isUnsent(_ thread: ThreadSummary) -> Bool {
        thread.titleSource == "default" && thread.status == "idle" && thread.requests.isEmpty && !isDelegated(thread)
            && thread.summary?.messageCount == 0 && !isSettled(thread)
    }
    /// Match shared/threadActivity.ts: workspace settlement is inherited, while an explicit active
    /// provider override clears provider settlement but never an archive or workspace grouping.
    public static func isSettled(_ thread: ThreadSummary, project: Project? = nil) -> Bool {
        func present(_ value: String?) -> Bool { value?.isEmpty == false }
        return present(thread.workspaceSettledAt) || present(project?.workspaceSettledAt) || present(thread.archivedAt)
            || (thread.settledOverride != "active" && (thread.settledOverride == "settled" || present(thread.settledAt)))
    }
    /// When the thread last moved: its last message or the start of its running turn, whichever is later.
    static func latest(_ thread: ThreadSummary) -> Date? {
        guard let summary = thread.summary else { return nil }
        let last = summary.lastMessageAt.flatMap(Stamp.date)
        let running = summary.runningTurnStartedAt.flatMap(Stamp.date)
        if let last, let running { return last >= running ? last : running }
        return last ?? running
    }
}

/// ISO 8601 times as the host writes them, with or without fractional seconds.
public enum Stamp {
    private static let lock = NSLock()
    private static let fractional: ISO8601DateFormatter = {
        let f = ISO8601DateFormatter(); f.formatOptions = [.withInternetDateTime, .withFractionalSeconds]; return f
    }()
    private static let plain = ISO8601DateFormatter()

    public static func date(_ iso: String) -> Date? {
        if iso.isEmpty { return nil }
        if let fast = parseInternetDateTime(iso) { return fast }
        lock.lock(); defer { lock.unlock() }
        return fractional.date(from: iso) ?? plain.date(from: iso)
    }

    /// Fast pure-UTF8 parser for RFC 3339 / ISO 8601 internet timestamps:
    /// `YYYY-MM-DDTHH:MM:SS[.f+][Z|±HH:MM]`. Returns nil for any non-standard shape so
    /// `ISO8601DateFormatter` handles exotic cases identically.
    private static func parseInternetDateTime(_ iso: String) -> Date? {
        // Fast path reads directly from contiguous UTF-8 storage without bridging or allocating.
        var copy = iso
        return copy.withUTF8 { bytes -> Date? in
            let count = bytes.count
            guard count >= 20 else { return nil }
            guard bytes[4] == 0x2D, bytes[7] == 0x2D, bytes[10] == 0x54,
                  bytes[13] == 0x3A, bytes[16] == 0x3A else { return nil }

            @inline(__always) func digit(_ i: Int) -> Int? {
                let b = bytes[i]
                guard b >= 0x30 && b <= 0x39 else { return nil }
                return Int(b &- 0x30)
            }
            @inline(__always) func twoDigits(_ i: Int) -> Int? {
                guard let a = digit(i), let b = digit(i + 1) else { return nil }
                return a * 10 + b
            }
            guard let y0 = digit(0), let y1 = digit(1), let y2 = digit(2), let y3 = digit(3),
                  let month = twoDigits(5), let day = twoDigits(8),
                  let hour = twoDigits(11), let minute = twoDigits(14), let second = twoDigits(17) else { return nil }

            let year = y0 * 1000 + y1 * 100 + y2 * 10 + y3
            guard month >= 1 && month <= 12, hour <= 23, minute <= 59, second <= 59 else { return nil }
            let maxDay: Int
            switch month {
            case 1, 3, 5, 7, 8, 10, 12: maxDay = 31
            case 4, 6, 9, 11: maxDay = 30
            case 2: maxDay = (year % 4 == 0 && (year % 100 != 0 || year % 400 == 0)) ? 29 : 28
            default: return nil
            }
            guard day >= 1 && day <= maxDay else { return nil }

            var idx = 19
            var fraction = 0.0
            if idx < count && bytes[idx] == 0x2E { // '.'
                idx += 1
                var fracDigits = 0
                var fracValue = 0
                var fracScale = 1.0
                while idx < count, let d = digit(idx) {
                    if fracDigits < 9 {
                        fracValue = fracValue * 10 + d
                        fracScale *= 10.0
                    }
                    fracDigits += 1
                    idx += 1
                }
                guard fracDigits > 0 else { return nil }
                fraction = Double(fracValue) / fracScale
            }

            guard idx < count else { return nil }
            let tzOffsetSeconds: Int
            let tz = bytes[idx]
            if tz == 0x5A { // 'Z'
                guard idx + 1 == count else { return nil }
                tzOffsetSeconds = 0
            } else if tz == 0x2B || tz == 0x2D { // '+' or '-'
                guard idx + 6 == count, bytes[idx + 3] == 0x3A,
                      let offH = twoDigits(idx + 1), let offM = twoDigits(idx + 4),
                      offH <= 23, offM <= 59 else { return nil }
                let mag = offH * 3600 + offM * 60
                tzOffsetSeconds = tz == 0x2B ? mag : -mag
            } else {
                return nil
            }

            // Howard Hinnant's civil-from-days algorithm: days since 1970-01-01.
            let y = year - (month <= 2 ? 1 : 0)
            let era = (y >= 0 ? y : y - 399) / 400
            let yoe = y - era * 400
            let doy = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
            let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy
            let days = era * 146097 + doe - 719468
            let wholeSeconds = days * 86400 + hour * 3600 + minute * 60 + second - tzOffsetSeconds
            return Date(timeIntervalSince1970: Double(wholeSeconds) + fraction)
        }
    }
}

public extension AgentRequest {
    /// A question answered by one tap on its card: one single-choice question, or plain options.
    /// Anything else (several questions, several choices, words) opens the full answer sheet.
    var oneTapOptions: [RequestOption]? {
        guard kind == "question", supported else { return nil }
        if let questions, !questions.isEmpty {
            guard questions.count == 1, let q = questions.first, !q.multiSelect, !q.options.isEmpty, q.unavailableReason == nil else { return nil }
            return q.options
        }
        return options.isEmpty ? nil : options
    }
    /// The permission choices a card offers in place: allow once and deny. Others live in the sheet.
    var cardPermissionChoices: [PermissionChoice]? {
        guard kind == "permission", supported, let choices = permissionChoices else { return nil }
        let picked = choices.filter { $0.kind == "allow-once" || $0.kind == "deny" }
        return picked.isEmpty ? nil : picked
    }
}
