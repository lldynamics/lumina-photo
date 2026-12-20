import Foundation
import Observation

/// User decisions are distinct from the derived photo index. Restrict the
/// active queue to readable, unchanged assets without erasing the saved book.
@MainActor @Observable final class ReviewBook {
    private let file: URL
    private(set) var choices = ReviewDecisions()
    private var history = [ReviewDecisions]()
    private var suspended = true
    private var limited = false
    private var unavailable = [String: TimeInterval]()
    var canUndo: Bool { !history.isEmpty }
    private(set) var revision = 0
    private(set) var issue: String?

    init(directory: URL = .applicationSupportDirectory) {
        file = directory.appending(path: "LocalReviewChoices.json")
    }

    func suspend() {
        guard !suspended else { return }
        suspended = true
        choices = ReviewDecisions()
        unavailable = [:]
        history.removeAll()
        revision += 1
    }

    func updateAccess(_ photos: [LocalPhoto], limited: Bool) {
        let reload = suspended || limited != self.limited
        if reload {
            suspend()
            do {
                choices = try JSONDecoder().decode(ReviewDecisions.self, from: Data(contentsOf: file))
            } catch CocoaError.fileReadNoSuchFile {
                choices = ReviewDecisions()
            } catch {
                issue = "无法读取上次的复核列表，原文件已保留。"
                return
            }
            self.limited = limited
            suspended = false
            revision += 1
            issue = nil
        }
        guard !choices.pending.isEmpty || !unavailable.isEmpty else { return }
        var candidates = choices.pending.merging(unavailable) { active, _ in active }
        var visible = [String: TimeInterval]()
        for photo in photos {
            if let stamp = candidates.removeValue(forKey: photo.id), stamp == photo.modified {
                visible[photo.id] = stamp
            }
        }
        // Under limited access a missing identifier can simply be outside the
        // selected subset. Preserve it when an unrelated visible item is edited.
        unavailable = limited ? candidates : [:]
        if choices.pending != visible {
            choices.pending = visible
            history.removeAll()
            revision += 1
        }
    }

    private func persist(_ next: ReviewDecisions) -> Bool {
        guard !suspended else { return false }
        do {
            try FileManager.default.createDirectory(at: file.deletingLastPathComponent(), withIntermediateDirectories: true)
            var saved = next
            saved.pending.merge(unavailable) { active, _ in active }
            try JSONEncoder().encode(saved).write(to: file, options: [.atomic, .completeFileProtection])
            choices = next
            revision += 1
            issue = nil
            return true
        } catch {
            issue = "复核选择未写入设备，请检查存储空间。"
            return false
        }
    }

    func edit(_ update: (inout ReviewDecisions) -> Void) {
        guard !suspended else { return }
        let prior = choices
        var next = prior
        update(&next)
        if persist(next) {
            history.append(prior)
            if history.count > 10 { history.removeFirst() }
        }
    }

    func undo(_ photos: [LocalPhoto]) {
        guard var previous = history.last else { return }
        previous.prune(photos)
        if persist(previous) { history.removeLast() }
    }
}
