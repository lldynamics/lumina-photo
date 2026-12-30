import Foundation

/// The local file retains the exact ordered set visible when picking began.
/// Keep the large immutable reference list separate from the swipe journal.
struct TriagePosition: Codable, Sendable {
    let id: UUID
    let title: String
    let count: Int
    let changed: Date
    let marks: String
    let excluded: Set<Int>
    let preferred: Int?
    let applied: Int
    let batchSize: Int
    let batchStart: Int
    let review: Bool

    init(id: UUID, title: String, deck: TriageDeck, excluded: Set<String>, preferred: Int?,
         batchSize: Int, batchStart: Int, review: Bool) {
        self.id = id
        self.title = title
        count = deck.items.count
        changed = Date()
        var decisions = "", unchecked = Set<Int>()
        for index in 0..<deck.cursor {
            let mark = deck.savedDecision(at: index)
            decisions += mark.rawValue
            if mark == .trash && excluded.contains(deck.items[index].id) { unchecked.insert(index) }
        }
        marks = decisions
        self.excluded = unchecked
        self.preferred = preferred
        applied = deck.appliedThrough
        self.batchSize = batchSize
        self.batchStart = min(batchStart, deck.cursor)
        self.review = review
    }

    func restore(_ items: [GalleryItem?]) throws -> ResumedTriage {
        guard count == items.count else { throw GalleryError.invalid }
        return try ResumedTriage(items, marks: marks, excluded: excluded, preferred: preferred, applied: applied,
                                  batchSize: batchSize, batchStart: batchStart, review: review)
    }
}

struct ResumedTriage: Sendable {
    var deck: TriageDeck
    var excluded = Set<String>()
    var preferred: Int?
    let batchSize: Int
    var batchStart = 0
    let review: Bool
    let removed: Int

    init(_ items: [GalleryItem?], marks: String, excluded: Set<Int>, preferred: Int?, applied: Int,
         batchSize: Int, batchStart: Int, review: Bool) throws {
        let choices = marks.compactMap { TriageDeck.Decision(rawValue: String($0)) }
        guard choices.count == marks.count, choices.count <= items.count,
              (0...choices.count).contains(applied), (0...choices.count).contains(batchStart),
              batchSize == 0 || batchSize == 20 else { throw GalleryError.invalid }
        let active = items.compactMap { $0 }
        removed = items.count - active.count
        self.batchSize = batchSize
        self.review = review
        deck = TriageDeck(items: active)
        var index = 0
        for (offset, item) in items.enumerated() {
            if offset == applied { deck.freezePreviousActions() }
            guard let item else { continue }
            if offset == preferred { self.preferred = index }
            if offset < batchStart { self.batchStart += 1 }
            index += 1
            if offset < choices.count {
                deck.decide(choices[offset])
                if choices[offset] == .trash {
                    if excluded.contains(offset) { self.excluded.insert(item.id) }
                    else if offset == preferred { self.preferred = nil }
                }
            }
        }
        if applied == items.count { deck.freezePreviousActions() }
    }
}

extension PickShelf {
    private func positionURL(_ scope: UUID?) -> URL { folder(scope).appending(path: "position.json") }
    private func selectionURL(_ id: UUID, _ scope: UUID?) -> URL {
        folder(scope).appending(path: id.uuidString + ".cards")
    }

    func position(_ scope: UUID?) throws -> TriagePosition? {
        try read(TriagePosition.self, at: positionURL(scope))
    }

    func selection(_ position: TriagePosition, scope: UUID?) throws -> [PickReference] {
        guard let refs = try read([PickReference].self, at: selectionURL(position.id, scope)),
              refs.count == position.count else { throw GalleryError.invalid }
        return refs
    }

    func savePosition(_ progress: TriagePosition, items: [GalleryItem], scope: UUID?, replacing: UUID?) throws {
        let previous = try position(scope)
        let firstWrite = previous?.id != progress.id
        if firstWrite {
            guard previous?.id == replacing, items.count == progress.count else { throw GalleryError.mismatch }
            try write(items.map(PickReference.init), to: selectionURL(progress.id, scope))
        } else if let previous, previous.changed > progress.changed { return }
        do { try write(progress, to: positionURL(scope)) }
        catch {
            if firstWrite { try? remove(selectionURL(progress.id, scope)) }
            throw error
        }
        if firstWrite, let previous { try remove(selectionURL(previous.id, scope)) }
    }

    func discardPosition(_ scope: UUID?, id: UUID) throws {
        guard try position(scope)?.id == id else { return }
        try remove(positionURL(scope))
        try remove(selectionURL(id, scope))
    }
}

/// Same small vocabulary as the web picker. Only NAS scan versions travel.
/// Pending decisions never perform edits while decoding or restoring.
struct TriageSnapshot: Codable, Sendable {
    var ids = [Int]()
    var versions = [Int: String]()
    var marks = ""
    var preferred: Int?
    var batchSize: Int
    var batchStart = 0
    var review: Bool

    init(deck: TriageDeck, position: TriagePosition) throws {
        batchSize = position.batchSize
        review = position.review
        for (i, item) in deck.items.enumerated() {
            guard let photo = item.remote else { continue }
            guard let version = photo.sourceVersion, version.count == 64, versions[photo.id] == nil,
                  photo.deletedAt == nil, photo.isMissing != true else { throw GalleryError.mismatch }
            ids.append(photo.id)
            versions[photo.id] = version
            if position.preferred == i { preferred = photo.id }
            if i < position.batchStart { batchStart += 1 }
            if i < deck.cursor {
                let mark = position.excluded.contains(i) ? TriageDeck.Decision.skip : deck.savedDecision(at: i)
                marks += mark.rawValue
            }
        }
        guard !ids.isEmpty && ids.count <= 100_000 else { throw GalleryError.invalid }
    }

    func restore(_ photos: [RemotePhoto]) throws -> ResumedTriage {
        guard Set(ids).count == ids.count, ids.count == versions.count, ids.count <= 100_000 else {
            throw GalleryError.invalid
        }
        var byID = [Int: RemotePhoto]()
        for photo in photos where photo.sourceVersion != nil && photo.sourceVersion == versions[photo.id]
            && photo.isMissing != true && photo.deletedAt == nil {
            byID[photo.id] = photo
        }
        let rows = ids.map { id in byID[id].map { GalleryItem(local: nil, remote: $0) } }
        return try ResumedTriage(rows, marks: marks, excluded: [], preferred: preferred.flatMap { ids.firstIndex(of: $0) },
                                  applied: marks.count, batchSize: batchSize, batchStart: batchStart, review: review)
    }
}

struct TriageExchange: Codable, Sendable {
    struct Summary: Codable, Sendable {
        let count: Int
        let viewed: Int
    }
    let summary: Summary?
    let revision: String?
    let savedAt: Double?
    let removed: Int
    let draft: TriageSnapshot?
}

extension GalleryAPI {
    func readTriage(summaryOnly: Bool = false) async throws -> TriageExchange {
        try await get("mobile/pick-draft", summaryOnly ? ["summary":"1"] : [:])
    }

    func saveTriage(_ draft: TriageSnapshot?, replacing revision: String?) async throws -> TriageExchange {
        struct Update: Encodable {
            let revision: String?
            let draft: TriageSnapshot?
            enum Key: CodingKey { case revision, draft, summary }
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: Key.self)
                try container.encode(revision, forKey: .revision)
                try container.encode(draft, forKey: .draft)
                try container.encode(true, forKey: .summary)
            }
        }
        let data = try await mutate("mobile/pick-draft", Update(revision: revision, draft: draft))
        return try JSONDecoder().decode(TriageExchange.self, from: data)
    }
}
