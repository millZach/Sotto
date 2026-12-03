import Foundation

/// The existing v1 detail-delta extension, requested in hello. Old hosts still send full details.
public struct ThreadDetailDelta: Decodable, Sendable {
    public let threadId: String; public let baseRevision: Int; public let revision: Int
    public let messageDeltas: [MessageDelta]; public let activityDeltas: [ActivityDelta]

    public enum MessageDelta: Decodable, Sendable {
        case message(Message), append(id: String, text: String)
        private enum Keys: String, CodingKey { case message, id, appendText }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            if c.contains(.message) { self = .message(try c.decode(Message.self, forKey: .message)) }
            else { self = .append(id: try c.decode(String.self, forKey: .id), text: try c.decode(String.self, forKey: .appendText)) }
        }
    }
    public enum ActivityDelta: Decodable, Sendable {
        case record(Activity), remove(String)
        private enum Keys: String, CodingKey { case record, id, removed }
        public init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: Keys.self)
            if c.contains(.record) { self = .record(try c.decode(Activity.self, forKey: .record)) }
            else {
                guard try c.decode(Bool.self, forKey: .removed) else { throw ClientError.invalidProtocol }
                self = .remove(try c.decode(String.self, forKey: .id))
            }
        }
    }
}

public extension ThreadDetail {
    /// Refuse gaps and unknown append targets atomically: the caller reads one full snapshot.
    func applying(_ delta: ThreadDetailDelta) -> ThreadDetail? {
        var copy = self
        return copy.apply(delta) ? copy : nil
    }

    /// In-place variant of `applying(_:)` that mutates uniquely-referenced buffers directly (O(chunk) for streaming
    /// tail appends and O(1) when activity order does not change), while still failing atomically on gaps or unknown targets.
    @discardableResult
    mutating func apply(_ delta: ThreadDetailDelta) -> Bool {
        guard delta.threadId == threadId, delta.baseRevision == revision, delta.revision > revision else { return false }

        // Fast path: single streaming append to the tail message (most frames while an agent writes).
        if delta.messageDeltas.count == 1, delta.activityDeltas.isEmpty {
            switch delta.messageDeltas[0] {
            case .append(let id, let text):
                guard let index = Self.messageIndex(for: id, in: messages) else { return false }
                messages[index].text.append(text)
                revision = delta.revision
                return true
            case .message(let message):
                if let index = Self.messageIndex(for: message.id, in: messages) { messages[index] = message }
                else { messages.append(message) }
                revision = delta.revision
                return true
            }
        }

        // Verify all append targets exist before mutating so a failed delta leaves `self` untouched.
        if !delta.messageDeltas.isEmpty {
            var addedIDs: Set<String> = []
            for change in delta.messageDeltas {
                switch change {
                case .message(let message):
                    addedIDs.insert(message.id)
                case .append(let id, _):
                    guard addedIDs.contains(id) || Self.messageIndex(for: id, in: messages) != nil else { return false }
                }
            }
        }

        for change in delta.messageDeltas {
            switch change {
            case .message(let message):
                if let index = Self.messageIndex(for: message.id, in: messages) { messages[index] = message }
                else { messages.append(message) }
            case .append(let id, let text):
                guard let index = Self.messageIndex(for: id, in: messages) else { return false }
                messages[index].text.append(text)
            }
        }

        if !delta.activityDeltas.isEmpty {
            var list = activities ?? []
            var needsSort = false
            for change in delta.activityDeltas {
                switch change {
                case .record(let record):
                    if let index = Self.activityIndex(for: record.id, in: list) {
                        if list[index].sequence != record.sequence { needsSort = true }
                        list[index] = record
                    } else {
                        if let last = list.last, record.sequence < last.sequence { needsSort = true }
                        list.append(record)
                    }
                case .remove(let id):
                    list.removeAll { $0.id == id }
                }
            }
            if needsSort { list.sort { $0.sequence < $1.sequence } }
            activities = list
        }
        revision = delta.revision
        return true
    }

    private static func messageIndex(for id: String, in messages: [Message]) -> Int? {
        guard !messages.isEmpty else { return nil }
        if messages[messages.count - 1].id == id { return messages.count - 1 }
        return messages.lastIndex { $0.id == id }
    }

    private static func activityIndex(for id: String, in activities: [Activity]) -> Int? {
        guard !activities.isEmpty else { return nil }
        if activities[activities.count - 1].id == id { return activities.count - 1 }
        return activities.lastIndex { $0.id == id }
    }
}
