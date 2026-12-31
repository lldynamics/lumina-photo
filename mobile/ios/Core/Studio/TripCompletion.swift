import Foundation

struct TripCriteria: Codable, Sendable, Equatable {
    var start: Date
    var end: Date
    var places: String
    var includeUnknown = false
    var phone = true
    var nas = true
    var verify = true

    init(seed: [GalleryItem], today: Date = Date()) {
        let dates = seed.compactMap { row -> Date? in
            if row.local == nil, row.remote?.estimatedDate != nil { return nil }
            if row.local == nil, let photo = row.remote, photo.wallOrder == "capture", let stamp = photo.wallDay {
                let day = WallDate.date(stamp)
                return day == .distantPast ? nil : day
            }
            return row.date == .distantPast ? nil : row.date
        }
        end = dates.max() ?? today
        start = dates.min() ?? WallDate.calendar.date(byAdding: .day, value: -6, to: today) ?? today
        let names = Set(seed.flatMap(Self.locations).compactMap { $0.components(separatedBy: " · ").last })
        places = names.count <= 8 ? names.sorted().joined(separator: "、") : ""
    }

    // A year/region is a starting point on the travel map, not a search
    // for presentation-only labels such as “其他地区”.
    static func footprint(year: String, region: String, visits: [LibraryReport.Visit]) -> Self {
        var criteria = Self(seed: [])
        if !year.isEmpty, WallDate.date(year + "-01-01") != .distantPast {
            criteria.start = WallDate.date(year + "-01-01")
            criteria.end = WallDate.date(year + "-12-31")
        }
        guard !region.isEmpty else { return criteria }
        let matches = visits.filter { $0.region == region && (year.isEmpty || $0.includes(year: year)) }
        let days = matches.map(\.day).filter { $0 != WallDate.unknown && !$0.contains("~") }
        if let first = days.min(), let last = days.max(),
           WallDate.date(first) != .distantPast, WallDate.date(last) != .distantPast {
            criteria.start = WallDate.date(first)
            criteria.end = WallDate.date(last)
        }
        let names = Set(matches.filter(\.named).compactMap { $0.city.components(separatedBy: " · ").last })
        if names.count <= 8 { criteria.places = names.sorted().joined(separator: "、") }
        else if region != "其他地区" { criteria.places = region }
        return criteria
    }

    var span: SelectionSpan { SelectionSpan(.range, start: start, end: end) }

    // The catalog reports the primary resource only. A receipt's total bytes
    // also include Live Photo motion and any adjustment resources.
    static func primarySizes(_ photos: [LocalPhoto], keys: [String: LocalFingerprint]) -> Set<Int64> {
        Set(photos.compactMap { photo in
            guard let fingerprint = keys[photo.id], fingerprint.modified == photo.modified,
                  fingerprint.key == photo.identity else { return nil }
            return fingerprint.primaryBytes
        })
    }

    var terms: [String] {
        places.components(separatedBy: CharacterSet(charactersIn: "、,，\n"))
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty }
    }

    static func locations(_ row: GalleryItem) -> [String] {
        var names = [String]()
        if let value = row.remote?.locationName?.trimmingCharacters(in: .whitespacesAndNewlines), !value.isEmpty {
            names.append(value)
        }
        if let y = row.local?.latitude, let x = row.local?.longitude, let name = CityIndex.lookup(y, x) {
            names.append(name)
        }
        return names
    }

    func localCandidates(_ photos: [LocalPhoto]) throws -> [LocalPhoto] {
        guard phone else { return [] }
        let days = span
        return try photos.filter { photo in
            try Task.checkCancellation()
            return days.includes(WallDate.key(photo.date))
        }
    }

    // Only the wall's complete, revision-checked date windows enter here. Apply
    // the place filter after matching so either copy may supply a location.
    func combine(local: [LocalPhoto], remote: [RemotePhoto]) throws -> SelectionPreview {
        let days = span, wanted = terms
        let scoped: [RemotePhoto] = nas ? try remote.filter { photo in
            try Task.checkCancellation()
            guard photo.deletedAt == nil, photo.isMissing != true, photo.estimatedDate == nil else { return false }
            let stamp = photo.wallOrder == "capture" ? photo.wallDay : nil
            return days.includes(stamp ?? WallDate.key(photo.date))
        } : []
        let rows = try GalleryItem.combined(local: phone ? local : [], remote: scoped, sort: true) {
            try Task.checkCancellation()
        }
        return try SelectionPreview(wanted.isEmpty ? rows : rows.filter { row in
            try Task.checkCancellation()
            let names = Self.locations(row)
            return names.isEmpty ? includeUnknown : names.contains { name in
                wanted.contains { name.localizedCaseInsensitiveContains($0) }
            }
        })
    }
}

struct TripDraft: Codable, Identifiable, Sendable {
    var id = UUID()
    var saved = Date()
    let title: String
    let criteria: TripCriteria
    let selection: [PickReference]

    struct Summary: Identifiable, Sendable {
        let id: UUID
        let title: String
        let saved: Date
        let count: Int
    }

    struct FamilyRequest: Encodable, Sendable {
        let name: String
        let ids: [Int]
        let expectedSourceVersions: [Int: String]

        init(name: String, items: [GalleryItem]) throws {
            let photos = items.compactMap(\.remote)
            guard (1...1000).contains(photos.count) else { throw GalleryError.invalid }
            self.name = name.trimmingCharacters(in: .whitespacesAndNewlines)
            ids = photos.map(\.id)
            var versions = [Int: String]()
            for photo in photos {
                guard let version = photo.sourceVersion, !version.isEmpty, photo.deletedAt == nil,
                      photo.isMissing != true, versions[photo.id] == nil else { throw GalleryError.mismatch }
                versions[photo.id] = version
            }
            expectedSourceVersions = versions
        }
    }
}

extension PickShelf {
    private func tripURL(_ id: UUID, scope: UUID?) -> URL {
        folder(scope).appending(path: id.uuidString + ".trip")
    }

    func saveTrip(_ draft: TripDraft, scope: UUID?) throws {
        try write(draft, to: tripURL(draft.id, scope: scope))
    }

    func trips(_ scope: UUID?) throws -> [TripDraft.Summary] {
        let paths: [URL]
        do { paths = try FileManager.default.contentsOfDirectory(at: folder(scope), includingPropertiesForKeys: nil) }
        catch let error as CocoaError where error.code == .fileReadNoSuchFile { return [] }
        return try paths.filter { $0.pathExtension == "trip" }.compactMap { url in
            let candidate: TripDraft?
            do { candidate = try read(TripDraft.self, at: url) }
            catch is DecodingError { return nil }
            guard let draft = candidate else { return nil }
            return TripDraft.Summary(id: draft.id, title: draft.title, saved: draft.saved, count: draft.selection.count)
        }.sorted { $0.saved > $1.saved }
    }

    func trip(_ id: UUID, scope: UUID?) throws -> TripDraft {
        guard let draft = try read(TripDraft.self, at: tripURL(id, scope: scope)), draft.id == id else {
            throw GalleryError.mismatch
        }
        return draft
    }

    func deleteTrip(_ id: UUID, scope: UUID?) throws {
        try remove(tripURL(id, scope: scope))
    }
}
