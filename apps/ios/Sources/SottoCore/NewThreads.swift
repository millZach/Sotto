import Foundation

public struct ThreadStartPreferences: Decodable, Equatable, Sendable {
    public let newThreadModelId: String?; public let newThreadReasoningEffort: String?
    public let newThreadSpeed: String?
}

/// Display data from this computer's own model catalog. IDs are opaque Sotto IDs.
public struct ThreadModel: Decodable, Identifiable, Equatable, Sendable {
    public let id: String; public let name: String; public let provider: String; public let providerId: String?
    public let ready: Bool; public let recommended: Bool?
    public let reasoningEfforts: [String]?; public let defaultReasoningEffort: String?
    /// `providerModes` is a `var` only so the connection can put back the list a catalog named by its place
    /// (`providerModeList`, `provider-mode-lists`); once a shell leaves `HostConnection` that place is nil.
    public let runtimeModes: [String]?; public var providerModes: [ProviderMode]?
    public var providerModeList: Int? = nil
    /// Whether the model reads images. Only a model that says so is sent photos.
    public let supportsImages: Bool?
    /// Where the model comes from: OpenCode's model source, such as OpenCode Zen or Anthropic (ADR-0087), Cursor's model
    /// maker, the company that made it, such as Anthropic (ADR-0128), or the own server a DeepSeek Harness model runs on
    /// (ADR-0138). Other providers' models say nothing.
    public let source: String?
    /// The speeds the model offers besides Standard, in the provider's names (ADR-0143), read item by item; or, from an
    /// older computer, `fastMode` alone for Fast.
    public var speeds: ThreadList<ModelSpeed>? = nil
    public var fastMode: ModelFastMode? = nil
    /// A Claude Code or Codex model with a newer model of its line in the same catalog (ADR-0171). Menus list it under a
    /// closed Legacy submenu. Older computers never send it, and their models all list together.
    public var legacy: Bool? = nil
    public struct ProviderMode: Decodable, Equatable, Sendable {
        public let id: String; public let name: String; public let allows: String?; public let asks: String?
    }
    /// The model as a row reads it: "Codex · GPT-6.1 Sol", or "OpenCode · Anthropic · Claude Sonnet 4.5" with a source, and
    /// "Cursor · Anthropic · Claude Sonnet 5.5" with a maker, so a Cursor thread on Claude never reads as Claude Code.
    public var label: String { Self.label(providerID: providerId, source: source, name: name) }
    /// A source that only repeats the agent's name, as Cursor's own models' maker does, is left out: "Cursor · Auto". A
    /// DeepSeek Harness model's source is the user's own server, which keeps its name even when it is "DeepSeek" (ADR-0138).
    public static func label(providerID: String?, source: String?, name: String) -> String {
        let agent = AgentNames.name(providerID)
        let named: String? = source?.isEmpty == false && (source != agent || providerID == "deepseek") ? source : nil
        return [agent, named, name].compactMap { $0 }.joined(separator: " · ")
    }
    /// Computers that report only the older fastMode can change an open thread's speed, but cannot set it at creation.
    public var creationSpeeds: [ModelSpeed] {
        speeds == nil ? [] : ThreadSettings.offeredSpeeds(self, providerID: providerId)
    }
    public var startingEffort: String {
        if let value = defaultReasoningEffort, reasoningEfforts?.contains(value) == true { return value }
        return reasoningEfforts?.first ?? ""
    }
    public var permissions: [ThreadPermission] {
        if let modes = providerModes, !modes.isEmpty {
            return modes.map { ThreadPermission(id: $0.id, name: $0.name, asks: $0.asks,
                                               grants: $0.allows != "nothing", providerOwned: true) }
        }
        return (runtimeModes ?? []).compactMap { id in
            let label: String
            switch id {
            case "approval-required":
                label = String(localized: "Ask before actions", bundle: .module, comment: "A new thread's permission: the agent asks before it acts")
            case "auto-accept-edits":
                label = String(localized: "Allow edits", bundle: .module, comment: "A new thread's permission: the agent may edit files without asking")
            case "auto":
                label = String(localized: "Allow actions", bundle: .module, comment: "A new thread's permission: the agent may act without asking")
            case "full-access":
                label = String(localized: "Full access", bundle: .module, comment: "A new thread's permission: the agent may do anything without asking")
            default:
                return nil
            }
            return ThreadPermission(id: id, name: label, asks: nil, grants: id != "approval-required", providerOwned: false)
        }
    }
    /// Prefer an asking mode. A grant is never selected just because this iPhone may answer.
    public var startingPermission: String { permissions.first { !$0.grants }?.id ?? "" }
}
/// A model menu's two parts (ADR-0171): the models it leads with, and the legacy ones under a closed Legacy submenu, each in
/// the computer's order. The computer marks which are legacy, so the iPhone and the desktop list the same models the same way.
public enum ModelLineup {
    public static func split(_ models: [ThreadModel]) -> (latest: [ThreadModel], legacy: [ThreadModel]) {
        (models.filter { $0.legacy != true }, models.filter { $0.legacy == true })
    }
}
public struct ThreadPermission: Identifiable, Equatable, Sendable {
    public let id: String; public let name: String; public let asks: String?
    public let grants: Bool; public let providerOwned: Bool
}

public struct HostFolder: Decodable, Identifiable, Sendable {
    public let name: String; public let path: String; public let git: Bool
    public var id: String { path }
}
public struct FolderCrumb: Decodable, Sendable { public let name: String; public let path: String? }
public struct FolderListing: Decodable, Sendable {
    public let path: String?; public let home: String; public let separator: String
    public let crumbs: [FolderCrumb]; public let folders: [HostFolder]; public let truncated: Bool
    /// Use the host's spelling, including drive roots; never apply iPhone URL/path rules. This is the title a new
    /// project is registered under, which the computer keeps and shows, so it stays English (ADR-0123).
    public var projectName: String {
        let name = crumbs.last?.name ?? "Project"
        return name.hasSuffix(":") ? String(name.dropLast()) + " drive" : name == "/" ? "Root" : name
    }
    /// The same name as New thread shows it before the project exists, in the interface language: "C drive", "Root".
    public var shownName: String {
        guard let name = crumbs.last?.name else {
            return String(localized: "Project", bundle: .module, comment: "Stands in for a folder's name when the computer gave none")
        }
        if name.hasSuffix(":") {
            let letter = String(name.dropLast())
            return String(localized: "\(letter) drive", bundle: .module, comment: "A Windows drive as a project's name; %@ is its letter, such as C")
        }
        if name == "/" { return String(localized: "Root", bundle: .module, comment: "The top folder of a Mac or Linux computer, /, as a project's name") }
        return name
    }
}
public enum FolderResult: Decodable, Sendable {
    case listed(FolderListing), missing, unreadable
    private enum Keys: String, CodingKey { case status }
    public init(from decoder: Decoder) throws {
        switch try decoder.container(keyedBy: Keys.self).decode(String.self, forKey: .status) {
        case "listed":
            let value = try FolderListing(from: decoder)
            guard ["/", "\\"].contains(value.separator), !value.crumbs.isEmpty,
                  value.crumbs.count <= 256, value.folders.count <= 1000,
                  value.path == nil || !(value.path ?? "").isEmpty else { throw ClientError.invalidProtocol }
            self = .listed(value)
        case "missing": self = .missing
        case "unreadable": self = .unreadable
        default: throw ClientError.invalidProtocol
        }
    }
}

/// Where a new thread works: the project's shared folder, or its own folder on a new branch (`independent`, the
/// host's word for a new worktree).
public enum WorkingCopy: String, CaseIterable, Sendable {
    case shared, independent
}

/// The choices this iPhone keeps for new threads (ADR-0051). Nil where the computer's own choice applies.
public struct NewThreadDefaults: Equatable, Sendable {
    public var modelID: String?; public var effort: String?; public var permissionID: String?; public var workingCopy: WorkingCopy?
    public init(modelID: String? = nil, effort: String? = nil, permissionID: String? = nil, workingCopy: WorkingCopy? = nil) {
        self.modelID = modelID; self.effort = effort; self.permissionID = permissionID; self.workingCopy = workingCopy
    }
}

/// The permission New thread starts on, and whether a default that grants was held back because the computer
/// doesn't let this iPhone answer.
public struct StartingPermission: Equatable, Sendable {
    public let id: String; public let heldBack: Bool
    public init(id: String, heldBack: Bool) { self.id = id; self.heldBack = heldBack }
}

public enum NewThreads {
    public static func startingModelID(_ shell: Shell) -> String {
        if let selected = shell.configuration?.newThreadModelId, !selected.isEmpty { return selected }
        let available = availableModels(shell.host)
        return (available.first { $0.recommended == true } ?? available.first)?.id ?? ""
    }
    public static func startingEffort(_ model: ThreadModel, shell: Shell) -> String {
        guard let desired = shell.configuration?.newThreadReasoningEffort, !desired.isEmpty,
              let offered = model.reasoningEfforts, !offered.isEmpty else { return model.startingEffort }
        if offered.contains(desired) { return desired }
        let reference = shell.host.models?.first { $0.id == shell.configuration?.newThreadModelId }?.reasoningEfforts ?? offered
        guard let position = reference.firstIndex(of: desired), reference.count >= 2 else { return model.startingEffort }
        return offered[Int((Double(position) / Double(reference.count - 1) * Double(offered.count - 1)).rounded())]
    }
    /// The model New thread starts on: this iPhone's default where the computer offers it ready, otherwise the
    /// computer's own saved choice (ADR-0051).
    public static func startingModelID(_ shell: Shell, defaults: NewThreadDefaults) -> String {
        if let preferred = defaults.modelID, availableModels(shell.host).contains(where: { $0.id == preferred }) { return preferred }
        return startingModelID(shell)
    }
    /// The effort New thread starts on: this iPhone's default where the model offers it, otherwise the computer's.
    public static func startingEffort(_ model: ThreadModel, shell: Shell, defaults: NewThreadDefaults) -> String {
        if let preferred = defaults.effort, model.reasoningEfforts?.contains(preferred) == true { return preferred }
        return startingEffort(model, shell: shell)
    }
    /// The permission New thread starts on. This iPhone's default applies where the model offers it, but one that
    /// lets the thread act without asking applies only while the computer lets this iPhone answer (ADR-0033);
    /// otherwise the thread starts by asking, and `heldBack` says why the default didn't apply.
    public static func startingPermission(_ model: ThreadModel, defaults: NewThreadDefaults, mayAnswer: Bool) -> StartingPermission {
        let asking = model.startingPermission
        guard let preferred = defaults.permissionID,
              let permission = model.permissions.first(where: { $0.id == preferred }) else { return StartingPermission(id: asking, heldBack: false) }
        if permission.grants && !mayAnswer { return StartingPermission(id: asking, heldBack: true) }
        return StartingPermission(id: permission.id, heldBack: false)
    }
    /// Every computer offers both working copies; without a default a thread shares the project's folder.
    public static func startingWorkingCopy(_ defaults: NewThreadDefaults) -> WorkingCopy { defaults.workingCopy ?? .shared }
    /// The ready models of several computers as one list, each model once, in the order the computers list them.
    public static func catalogUnion(_ hosts: [HostSnapshot]) -> [ThreadModel] {
        var seen = Set<String>()
        var models: [ThreadModel] = []
        for host in hosts {
            for model in availableModels(host) where seen.insert(model.id).inserted { models.append(model) }
        }
        return models
    }
    public static func availableModels(_ host: HostSnapshot) -> [ThreadModel] {
        guard let models = host.models, !models.isEmpty else { return [] }
        if let providers = host.providers {
            var eligible = Set<String>(minimumCapacity: providers.count)
            for provider in providers where provider.connection == "connected" && provider.capabilities.threads == true {
                eligible.insert(provider.id)
            }
            guard !eligible.isEmpty else { return [] }
            return models.filter { model in
                guard model.ready, AntigravityCatalog.allows(model), let providerID = model.providerId else { return false }
                return eligible.contains(providerID)
            }
        }
        guard host.capabilities.threads == true else { return [] }
        return models.filter { $0.ready && AntigravityCatalog.allows($0) }
    }
    /// The host declares its path format. Windows compares without case; POSIX preserves it.
    public static func sameFolder(_ lhs: String?, _ rhs: String, separator: String) -> Bool {
        guard let lhs else { return false }
        func key(_ value: String) -> String {
            let normalized = separator == "\\" ? value.replacingOccurrences(of: "\\", with: "/").lowercased() : value
            var result = normalized
            while result.count > 1 && result.hasSuffix("/") { result.removeLast() }
            return result
        }
        return key(lhs) == key(rhs)
    }
    public static func folderRequest(path: JSONValue? = nil) throws -> [String: JSONValue] {
        if let path, path != .null {
            guard let value = path.string, !value.isEmpty, value.utf16.count <= 4096 else { throw ClientError.invalidRequest }
        }
        return ["op": .string("host-folders"), "request": .object(path.map { ["path": $0] } ?? [:])]
    }
}
extension Commands {
    public static func createProject(providerID: String, title: String, path: String) throws -> JSONValue {
        guard ["codex", "claude", "grok", "devin", "muse", "opencode", "cursor", "deepseek", "antigravity"].contains(providerID),
              !title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, title.utf16.count <= 512,
              !path.isEmpty, path.utf16.count <= 4096 else { throw ClientError.invalidRequest }
        return try RemoteCommands.checked(.object(["type": .string("create-project"), "provider": .string(providerID),
            "title": .string(title), "path": .string(path), "useExisting": .bool(true)]))
    }
    /// A manual thread in the project. `workingCopy` is the project's shared folder or a new worktree; the host
    /// chooses the new worktree's base branch, as it does for the desktop's own default.
    public static func createThread(projectID: String, threadID: String, model: ThreadModel,
                                    effort: String, permissionID: String, mayAnswer: Bool,
                                    workingCopy: WorkingCopy = .shared, speed: String? = nil) throws -> JSONValue {
        guard !projectID.isEmpty, projectID.utf16.count <= 6144, UUID(uuidString: threadID) != nil,
              model.ready, !model.id.isEmpty, model.id.utf16.count <= 6144,
              let permission = model.permissions.first(where: { $0.id == permissionID }),
              !permission.grants || mayAnswer,
              effort.isEmpty || (model.reasoningEfforts?.contains(effort) == true && effort.utf16.count <= 64) else { throw ClientError.invalidRequest }
        var fields: [String: JSONValue] = ["type": .string("create-thread"), "projectId": .string(projectID),
            "threadId": .string(threadID), "title": .string("New thread"), "titleSource": .string("default"),
            "modelId": .string(model.id), "workingCopy": .string(workingCopy.rawValue), "managed": .bool(false)]
        fields[permission.providerOwned ? "providerMode" : "runtimeMode"] = .string(permission.id)
        if !effort.isEmpty { fields["reasoningEffort"] = .string(effort) }
        if let speed {
            let offered = model.creationSpeeds
            guard !offered.isEmpty, speed == ThreadSettings.standard || offered.contains(where: { $0.id == speed }) else {
                throw ClientError.invalidRequest
            }
            fields["speed"] = speed == ThreadSettings.standard ? .null : .string(speed)
        }
        return try RemoteCommands.checked(.object(fields))
    }
}
