import Foundation

struct EditVersion: Identifiable, Equatable, Codable, Sendable {
    enum Origin: String, Codable, Sendable {
        case original = "未调整", current = "当前预览", legacy = "先前调整", manual = "手动调整"
        case batch = "批量调整", undo = "撤销批量", synced = "同步调整", bookmark = "命名版本", preset = "个人预设"

        var canonicalID: String {
            switch self {
            case .original: "original"
            case .current: "current"
            case .legacy: "legacy"
            case .manual: "manual"
            case .batch: "batch"
            case .undo: "undo"
            case .synced: "synced"
            case .bookmark: "bookmark"
            case .preset: "preset"
            }
        }

        var displayTitle: String {
            switch self {
            case .original: String(localized: "未调整")
            case .current: String(localized: "当前预览")
            case .legacy: String(localized: "先前调整")
            case .manual: String(localized: "手动调整")
            case .batch: String(localized: "批量调整")
            case .undo: String(localized: "撤销批量")
            case .synced: String(localized: "同步调整")
            case .bookmark: String(localized: "命名版本")
            case .preset: String(localized: "个人预设")
            }
        }

        init?(anyValue: String) {
            if let direct = Self(rawValue: anyValue) {
                self = direct
                return
            }
            switch anyValue {
            case "original": self = .original
            case "current": self = .current
            case "legacy": self = .legacy
            case "manual": self = .manual
            case "batch": self = .batch
            case "undo": self = .undo
            case "synced": self = .synced
            case "bookmark": self = .bookmark
            case "preset": self = .preset
            default: return nil
            }
        }

        init(from decoder: Decoder) throws {
            let container = try decoder.singleValueContainer()
            let raw = try container.decode(String.self)
            guard let parsed = Self(anyValue: raw) else {
                throw DecodingError.dataCorruptedError(in: container, debugDescription: "Unknown EditVersion.Origin: \(raw)")
            }
            self = parsed
        }
    }
    var id = UUID()
    let edit: Adjustments
    let origin: Origin
    var name: String?
    var date = Date()
    var title: String { name ?? origin.displayTitle }
    var detail: String {
        let tone = "\(edit.filterPreset.displayTitle) · \(String(localized: "曝光")) \(edit.exposure.formatted(.number.precision(.fractionLength(2))))"
        guard origin != .preset else { return tone }
        return tone + " · \(edit.cropRatio.displayTitle)" + (edit.turn == 0 ? "" : " · \(edit.turn * 90)°")
    }
}

// A single writer per device protects the read/modify/write cycle across iPad windows.
// Current adjustments keep their existing keys for sync. Histories never contain pixels.
enum EditHistory {
    private static let lock = NSLock()
    private static let presetKey = "color-presets"
    // Protected by `lock`: caches existing "adjust.*" keys in UserDefaults.standard so
    // scrolling photo walls skip SHA-256 hashing and UserDefaults reads on unedited tiles.
    private nonisolated(unsafe) static var standardAdjustKeys: Set<String>?

    private static func ensureStandardIndexLocked() -> Set<String> {
        if let existing = standardAdjustKeys { return existing }
        let keys = Set(UserDefaults.standard.dictionaryRepresentation().keys.filter { $0.hasPrefix("adjust.") })
        standardAdjustKeys = keys
        return keys
    }

    static func hasAnyStandardEdits() -> Bool {
        lock.withLock { !ensureStandardIndexLocked().isEmpty }
    }

    static func standardContainsAny(_ keys: [String]) -> Bool {
        lock.withLock {
            let index = ensureStandardIndexLocked()
            return keys.contains { index.contains($0) }
        }
    }

    static func noteStandardKey(_ key: String) {
        guard key.hasPrefix("adjust.") else { return }
        lock.withLock {
            if standardAdjustKeys != nil { standardAdjustKeys?.insert(key) }
        }
    }
    private static func file(_ key: String) -> URL {
        URL.applicationSupportDirectory.appending(path: "LuminaEdits", directoryHint: .isDirectory)
            .appending(path: ReplicaState.digest(key) + ".json")
    }

    private static func load(_ key: String, _ defaults: UserDefaults) throws -> [EditVersion] {
        var data: Data?
        if defaults === UserDefaults.standard {
            do { data = try Data(contentsOf: file(key)) }
            catch let error as CocoaError where error.code == .fileReadNoSuchFile { return [] }
        } else { data = defaults.data(forKey: "history." + key) }
        guard let data else { return [] }
        return try JSONDecoder().decode([EditVersion].self, from: data)
    }

    private static func write(_ list: [EditVersion], _ key: String, _ defaults: UserDefaults) throws {
        let bytes = try JSONEncoder().encode(list)
        if defaults === UserDefaults.standard {
            let url = file(key)
            var dir = url.deletingLastPathComponent()
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            var flags = URLResourceValues()
            flags.isExcludedFromBackup = true
            try? dir.setResourceValues(flags)
            try bytes.write(to: url, options: [.atomic, .completeFileProtection])
        } else { defaults.set(bytes, forKey: "history." + key) }
    }

    /// Keep a legacy key (and its complete history file) in place. Pin it to one version
    /// on first use so a later same-size replacement cannot inherit the association.
    static func resolve(_ keys: [String], defaults: UserDefaults, includeHistory: Bool = false) -> String {
        let current = keys[0]
        guard keys.count > 1 else { return current }
        return lock.withLock {
            if defaults.object(forKey: current) != nil { return current }
            // A digest-specific legacy key can temporarily disappear from the lookup
            // list. The bidirectional binding still identifies this exact scan.
            if let alias = defaults.string(forKey: "alias." + current),
               defaults.string(forKey: "version." + alias) == current { return alias }
            for previous in keys.dropFirst() {
                let binding = "version." + previous
                if let bound = defaults.string(forKey: binding), bound != current { continue }
                let history = includeHistory && (defaults === UserDefaults.standard
                    ? FileManager.default.fileExists(atPath: file(previous).path)
                    : defaults.data(forKey: "history." + previous) != nil)
                guard defaults.object(forKey: previous) != nil || history else { continue }
                defaults.set(current, forKey: binding)
                defaults.set(previous, forKey: "alias." + current)
                return previous
            }
            return current
        }
    }

    static func bindDraft(_ key: String, to version: String, defaults: UserDefaults) -> Bool {
        lock.withLock {
            if let bound = defaults.string(forKey: key) { return bound == version }
            defaults.set(version, forKey: key)
            return true
        }
    }

    static func versions(_ key: String, defaults: UserDefaults = .standard) throws -> [EditVersion] {
        try lock.withLock { try load(key, defaults).reversed() }
    }

    static func presets(defaults: UserDefaults = .standard) throws -> [EditVersion] {
        try versions(presetKey, defaults: defaults)
    }

    static func commit(_ edit: Adjustments, key: String, origin: EditVersion.Origin, defaults: UserDefaults) throws {
        try lock.withLock {
            let old = Adjustments.read(key, defaults: defaults)
            let encoded = try JSONEncoder().encode(edit)
            guard old != edit else {
                if origin == .synced && defaults.object(forKey: key) == nil {
                    defaults.set(encoded, forKey: key)
                    if defaults === UserDefaults.standard && key.hasPrefix("adjust.") {
                        standardAdjustKeys?.insert(key)
                    }
                }
                return
            }
            var entries = try load(key, defaults)
            // Preserve adjustments made before history was introduced, including a first reset.
            if old != Adjustments(), entries.last(where: { $0.name == nil })?.edit != old {
                entries.append(EditVersion(edit: old, origin: .legacy))
            }
            entries.append(EditVersion(edit: edit, origin: origin))
            try write(entries, key, defaults)
            // A deliberate reset is a real value, distinct from never editing this version.
            defaults.set(encoded, forKey: key)
            if defaults === UserDefaults.standard && key.hasPrefix("adjust.") {
                standardAdjustKeys?.insert(key)
            }
        }
    }

    enum NameIssue: LocalizedError {
        case invalid, duplicate
        var errorDescription: String? {
            self == .invalid ? "请填写 1 至 40 个字的名称。" : "已使用该名称，请换一个。"
        }
    }

    static func save(_ edit: Adjustments, named text: String, photoKey: String?, defaults: UserDefaults = .standard) throws {
        let name = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard (1...40).contains(name.count), !name.contains(where: \.isNewline) else { throw NameIssue.invalid }
        let key = photoKey ?? presetKey
        try lock.withLock {
            var list = try load(key, defaults)
            guard !list.contains(where: { $0.name?.localizedCaseInsensitiveCompare(name) == .orderedSame }) else {
                throw NameIssue.duplicate
            }
            let value = photoKey == nil ? Adjustments().colors(from: edit) : edit
            list.append(EditVersion(edit: value, origin: photoKey == nil ? .preset : .bookmark, name: name))
            try write(list, key, defaults)
        }
    }

    static func removePreset(_ id: UUID, defaults: UserDefaults = .standard) throws {
        try lock.withLock {
            let list = try load(presetKey, defaults).filter { $0.id != id }
            try write(list, presetKey, defaults)
        }
    }
}
