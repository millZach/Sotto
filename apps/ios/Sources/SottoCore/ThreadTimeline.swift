import Foundation

/// One thing in a thread's conversation: a message, or one step the agent took.
public enum TimelineEntry: Sendable {
    case message(Message)
    case step(Activity)
    public var id: String {
        switch self {
        case .message(let message): return "message-" + message.id
        case .step(let step): return "step-" + step.id
        }
    }
}

/// A message, or the run of steps that sit together between two messages.
public enum TimelineItem: Identifiable, Equatable, Sendable {
    case message(Message)
    case steps([Activity])
    public var id: String {
        switch self {
        case .message(let message): return "message-" + message.id
        case .steps(let steps): return "steps-" + (steps.first?.id ?? "")
        }
    }
}

/// A thread's messages and the agent's steps as one conversation in time order (ADR-0051). Messages keep their own
/// order. A step that names a message the page holds sits after it; otherwise a message is placed by `createdAt` and a
/// step by `startedAt`, never above the step before it. Steps after one message keep their order by sequence. A step the
/// host gave no time follows the step before it, and one that came before any timed step takes the time of the first.
/// With no times to compare, steps sit after the last message from the user. Turn records are not steps.
public enum ThreadTimeline {
    public static func items(messages: [Message], activities: [Activity], earlierAvailable: Bool = false,
                             date: (String) -> Date? = Stamp.date) -> [TimelineItem] {
        guard !activities.isEmpty else { return messages.map { .message($0) } }
        let placed = placeSteps(messages: messages, activities: activities, earlierAvailable: earlierAvailable, date: date)
        guard !placed.isEmpty else { return messages.map { .message($0) } }

        var items: [TimelineItem] = []
        items.reserveCapacity(messages.count + min(placed.count, messages.count + 1))
        var next = 0
        for (index, message) in messages.enumerated() {
            if next < placed.count && placed[next].slot <= index {
                var run: [Activity] = []
                while next < placed.count && placed[next].slot <= index {
                    run.append(placed[next].step)
                    next += 1
                }
                items.append(.steps(run))
            }
            items.append(.message(message))
        }
        if next < placed.count {
            var run: [Activity] = []
            run.reserveCapacity(placed.count - next)
            while next < placed.count {
                run.append(placed[next].step)
                next += 1
            }
            items.append(.steps(run))
        }
        return items
    }

    /// `earlierAvailable`: the page holds only the latest messages, so a step from before the first of them belongs to
    /// a message it hasn't loaded and is left out until it is.
    public static func merge(messages: [Message], activities: [Activity], earlierAvailable: Bool = false,
                             date: (String) -> Date? = Stamp.date) -> [TimelineEntry] {
        guard !activities.isEmpty else { return messages.map { .message($0) } }
        let placed = placeSteps(messages: messages, activities: activities, earlierAvailable: earlierAvailable, date: date)
        guard !placed.isEmpty else { return messages.map { .message($0) } }

        var entries: [TimelineEntry] = []
        entries.reserveCapacity(messages.count + placed.count)
        var next = 0
        for (index, message) in messages.enumerated() {
            while next < placed.count && placed[next].slot <= index {
                entries.append(.step(placed[next].step))
                next += 1
            }
            entries.append(.message(message))
        }
        while next < placed.count {
            entries.append(.step(placed[next].step))
            next += 1
        }
        return entries
    }

    private static func placeSteps(messages: [Message], activities: [Activity], earlierAvailable: Bool,
                                   date: (String) -> Date?) -> [(step: Activity, slot: Int)] {
        var steps: [Activity] = []
        steps.reserveCapacity(activities.count)
        var sorted = true
        var lastSequence = Int.min
        var anyAfterMessageId = false
        var anyWithoutAfterMessageId = false
        for activity in activities where activity.kind != "turn" {
            if activity.sequence < lastSequence { sorted = false }
            lastSequence = activity.sequence
            if activity.afterMessageId != nil { anyAfterMessageId = true } else { anyWithoutAfterMessageId = true }
            steps.append(activity)
        }
        guard !steps.isEmpty else { return [] }

        if !sorted {
            steps = steps.enumerated().sorted { a, b in
                if a.element.sequence != b.element.sequence { return a.element.sequence < b.element.sequence }
                return a.offset < b.offset
            }.map(\.element)
        }

        var positions: [String: Int] = [:]
        if anyAfterMessageId {
            positions.reserveCapacity(messages.count)
            for (offset, message) in messages.enumerated() where positions[message.id] == nil { positions[message.id] = offset }
        }

        // Only parse timestamps when at least one step actually falls back to time-based placement.
        var needsTime = anyWithoutAfterMessageId
        if !needsTime && !earlierAvailable {
            for step in steps {
                if let after = step.afterMessageId, positions[after] == nil { needsTime = true; break }
            }
        }

        var messageTimes: [Date?] = []
        var firstMessageTime: Date? = nil
        var stepTimes: [Date?] = []
        var afterLastUser = messages.count
        var byTime = false

        if needsTime {
            messageTimes.reserveCapacity(messages.count)
            var latest: Date?
            for message in messages {
                if let stamp = message.createdAt, let own = date(stamp) {
                    latest = latest.map { max($0, own) } ?? own
                    if firstMessageTime == nil { firstMessageTime = latest }
                }
                messageTimes.append(latest)
            }
            byTime = firstMessageTime != nil
            if byTime {
                stepTimes.reserveCapacity(steps.count)
                var carried: Date?
                var firstStepTime: Date?
                for step in steps {
                    if let stamp = step.startedAt, let own = date(stamp) {
                        carried = carried.map { max($0, own) } ?? own
                        if firstStepTime == nil { firstStepTime = carried }
                    }
                    stepTimes.append(carried)
                }
                if let firstStepTime {
                    for index in stepTimes.indices where stepTimes[index] == nil { stepTimes[index] = firstStepTime }
                }
            }
            afterLastUser = messages.lastIndex(where: { $0.role == "user" }).map { $0 + 1 } ?? messages.count
        }

        // A step's slot is how many messages come before it. A step that names a message the page holds sits after
        // it wherever its sequence puts it, as the desktop places it: a thread at the step cap can give old steps
        // sequences past newer ones (#2330). A step placed by time never goes above the step before it, so those keep
        // their order.
        var placed: [(step: Activity, slot: Int)] = []
        placed.reserveCapacity(steps.count)
        var previous = 0
        var cursor = 0
        var outOfOrder = false
        for (index, step) in steps.enumerated() {
            var slot: Int
            if let after = step.afterMessageId, let position = positions[after] {
                slot = position + 1
            } else if step.afterMessageId != nil && earlierAvailable {
                continue
            } else if byTime, let time = stepTimes[index] {
                if earlierAvailable, let first = firstMessageTime, time < first { continue }
                // After every message written no later than the step started: a message and a step at the same
                // moment read message first.
                while cursor < messages.count && (messageTimes[cursor].map({ $0 <= time }) ?? true) { cursor += 1 }
                slot = max(cursor, previous)
            } else {
                slot = max(afterLastUser, previous)
            }
            if let last = placed.last, slot < last.slot { outOfOrder = true }
            previous = slot
            placed.append((step: step, slot: slot))
        }
        // By slot, and by sequence within one. Steps that came in order are already.
        if outOfOrder {
            placed = placed.enumerated()
                .sorted { a, b in a.element.slot != b.element.slot ? a.element.slot < b.element.slot : a.offset < b.offset }
                .map { $0.element }
        }
        return placed
    }

    /// The turns a computer sends when a thread opens (`FIRST_WINDOW_TURNS` in the desktop's `threadStore.ts`): the
    /// thread page lays out this many of the latest turns whole.
    public static let openingTurns = 10

    /// Where the latest `turns` turns begin: the index of the `turns`-th message from the user, counted from the end.
    /// Zero when the items hold no more turns than that.
    public static func latestTurnsStart(_ items: [TimelineItem], turns: Int = openingTurns) -> Int {
        guard turns > 0 else { return items.count }
        var seen = 0
        for index in items.indices.reversed() {
            guard case .message(let message) = items[index], message.role == "user" else { continue }
            seen += 1
            if seen == turns { return index }
        }
        return 0
    }

    /// Consecutive steps as one run.
    public static func grouped(_ entries: [TimelineEntry]) -> [TimelineItem] {
        var items: [TimelineItem] = []
        var run: [Activity] = []
        for entry in entries {
            switch entry {
            case .message(let message):
                if !run.isEmpty {
                    items.append(.steps(run))
                    run = []
                }
                items.append(.message(message))
            case .step(let step):
                run.append(step)
            }
        }
        if !run.isEmpty { items.append(.steps(run)) }
        return items
    }
}
