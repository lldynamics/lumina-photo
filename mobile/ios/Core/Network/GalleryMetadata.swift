import Foundation
import os
import CryptoKit
import Security

struct MediaTag: Codable, Identifiable, Equatable, Sendable {
    let id: Int
    let path: String
    var color: String?
    var itemCount: Int?

    static func normalizedPath(_ raw: String) -> String {
        raw.trimmingCharacters(in: .whitespacesAndNewlines).split(separator: "/").joined(separator: "/")
    }
}

struct HistoricalEstimatePayload: Codable, Equatable, Sendable {
    var startYear: Int?
    var endYear: Int?
    var season: String?
    var basis: String?

    enum CodingKeys: String, CodingKey { case startYear, endYear, season, basis }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let startYear { try c.encode(startYear, forKey: .startYear) } else { try c.encodeNil(forKey: .startYear) }
        if let endYear { try c.encode(endYear, forKey: .endYear) } else { try c.encodeNil(forKey: .endYear) }
        if let season, !season.isEmpty { try c.encode(season, forKey: .season) } else { try c.encodeNil(forKey: .season) }
        if let basis, !basis.isEmpty { try c.encode(basis, forKey: .basis) } else { try c.encodeNil(forKey: .basis) }
    }

    static func validated(startText: String, endText: String, season: String?, basis: String) throws -> HistoricalEstimatePayload {
        let cleanStart = startText.trimmingCharacters(in: .whitespacesAndNewlines)
        let cleanEnd = endText.trimmingCharacters(in: .whitespacesAndNewlines)
        var startYear: Int? = nil
        var endYear: Int? = nil
        if !cleanStart.isEmpty {
            guard let parsed = Int(cleanStart), (1...9999).contains(parsed) else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "起始年份需为 1–9999 之间的整数。"])
            }
            startYear = parsed
        }
        if !cleanEnd.isEmpty {
            guard let parsed = Int(cleanEnd), (1...9999).contains(parsed) else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "结束年份需为 1–9999 之间的整数。"])
            }
            endYear = parsed
        }
        if startYear == nil && endYear != nil {
            throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "填写结束年份时请同时填写起始年份。"])
        }
        if let s = startYear {
            let e = endYear ?? s
            guard e >= s else {
                throw NSError(domain: "LuminaDate", code: 2, userInfo: [NSLocalizedDescriptionKey: "结束年份不能早于起始年份。"])
            }
            endYear = e
        }
        let cleanSeason = (season?.isEmpty == false) ? season : nil
        if startYear == nil && cleanSeason == nil {
            throw NSError(domain: "LuminaDate", code: 1, userInfo: [NSLocalizedDescriptionKey: "请至少填写年份或选择一个季节。"])
        }
        let cleanBasis = basis.trimmingCharacters(in: .whitespacesAndNewlines)
        if cleanBasis.count > 1000 {
            throw NSError(domain: "LuminaDate", code: 3, userInfo: [NSLocalizedDescriptionKey: "判断依据最多可填写 1000 字。"])
        }
        return HistoricalEstimatePayload(startYear: startYear, endYear: endYear, season: cleanSeason, basis: cleanBasis.isEmpty ? nil : cleanBasis)
    }
}

struct MediaMetadataPatch: Encodable, Sendable, Equatable {
    var notes: String??
    var rating: Int?
    var takenAt: String?
    var estimatedDate: HistoricalEstimatePayload??
    var scanDate: String??

    var expectedSourceVersion: String?
    enum CodingKeys: String, CodingKey { case notes, rating, takenAt, timeZone, estimatedDate, scanDate, expectedSourceVersion }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        if let notes {
            if let value = notes { try c.encode(value, forKey: .notes) } else { try c.encodeNil(forKey: .notes) }
        }
        if let rating { try c.encode(rating, forKey: .rating) }
        try c.encodeIfPresent(expectedSourceVersion, forKey: .expectedSourceVersion)
        if let takenAt {
            try c.encode(takenAt, forKey: .takenAt)
            try c.encode(TimeZone.current.identifier, forKey: .timeZone)
        }
        if let estimatedDate {
            if let value = estimatedDate { try c.encode(value, forKey: .estimatedDate) } else { try c.encodeNil(forKey: .estimatedDate) }
        }
        if let scanDate {
            if let value = scanDate { try c.encode(value, forKey: .scanDate) } else { try c.encodeNil(forKey: .scanDate) }
        }
    }
}

struct BatchDatePayload: Encodable, Sendable, Equatable {
    let mediaIds: [Int]
    let mode: String // "offset" | "set" | "keep"
    var offsetMinutes: Int?
    var takenAt: String?
    var incrementSeconds: Int?
    var estimatedDate: HistoricalEstimatePayload??

    var locationName: String??
    var expectedEditPages: [String]?
    enum CodingKeys: String, CodingKey {
        case mediaIds, mode, offsetMinutes, takenAt, timeZone, incrementSeconds, estimatedDate, locationName, requireAll, expectedEditPages
    }
    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: CodingKeys.self)
        try c.encode(mediaIds, forKey: .mediaIds)
        try c.encode(mode, forKey: .mode)
        if mode == "set" || mode == "offset" { try c.encode(TimeZone.current.identifier, forKey: .timeZone) }
        try c.encode(true, forKey: .requireAll)
        try c.encodeIfPresent(expectedEditPages, forKey: .expectedEditPages)
        if let locationName {
            if let name = locationName { try c.encode(name, forKey: .locationName) }
            else { try c.encodeNil(forKey: .locationName) }
        }
        if let offsetMinutes { try c.encode(offsetMinutes, forKey: .offsetMinutes) }
        if let takenAt { try c.encode(takenAt, forKey: .takenAt) }
        if let incrementSeconds { try c.encode(incrementSeconds, forKey: .incrementSeconds) }
        if let estimatedDate {
            if let value = estimatedDate { try c.encode(value, forKey: .estimatedDate) } else { try c.encodeNil(forKey: .estimatedDate) }
        }
    }
}

struct PublicShareRecord: Codable, Identifiable, Equatable, Sendable {
    let id: Int
    let token: String
    let title: String
    let shareType: String
    var albumId: Int?
    var libraryId: Int?
    var folderPath: String?
    var hasPasscode: Bool
    var allowDownload: Bool
    var stripExif: Bool
    var expiresAt: String?
    var createdAt: String
    var itemCount: Int
    var sharePath: String
    var qrBaseUrl: String?

    func resolvedURL(origin: URL) -> URL {
        if let base = qrBaseUrl, let url = URL(string: base),
           url.scheme?.lowercased() == "https", url.host?.lowercased() == origin.host?.lowercased(),
           (url.port ?? 443) == (origin.port ?? 443), url.user == nil, url.password == nil,
           url.query == nil, url.fragment == nil {
            return url.appending(path: sharePath.hasPrefix("/") ? String(sharePath.dropFirst()) : sharePath)
        }
        return origin.appending(path: sharePath.hasPrefix("/") ? String(sharePath.dropFirst()) : sharePath)
    }
}

struct CreateSharePayload: Encodable, Sendable, Equatable {
    // ECMAScript trim includes BOM but not NEL. Match both the web form and the server.
    private static let passcodeWhitespace = CharacterSet(charactersIn:
        "\t\n\u{b}\u{c}\r \u{a0}\u{1680}\u{2000}\u{2001}\u{2002}\u{2003}\u{2004}\u{2005}" +
        "\u{2006}\u{2007}\u{2008}\u{2009}\u{200a}\u{2028}\u{2029}\u{202f}\u{205f}\u{3000}\u{feff}"
    )

    static func normalizedPasscode(_ raw: String) -> String {
        raw.trimmingCharacters(in: passcodeWhitespace)
    }

    // Match JS scalar counting for the minimum and its UTF-16 limit for storage.
    static func passcodeError(_ raw: String) -> String? {
        if raw.isEmpty { return nil }
        let value = normalizedPasscode(raw)
        if value.utf16.count > 256 { return "分享口令太长。" }
        return value.unicodeScalars.count < 8 ? "分享口令至少需要 8 个字符。" : nil
    }

    var title: String
    var shareType: String // "album" | "selection" | "folder"
    var albumId: Int?
    var libraryId: Int?
    var folderPath: String?
    var mediaIds: [Int]?
    var passcode: String?
    var allowDownload = true
    var stripExif = true
    var expiresInHours: Int?
}

struct FolderUnlockResult: Sendable, Equatable {
    let unlocked: Bool
    let nextLockedPath: String?
    let unlockCookie: String?
}

struct ServerCropRect: Encodable, Sendable, Equatable {
    let x: Double
    let y: Double
    let width: Double
    let height: Double
}

struct ServerTransformPayload: Encodable, Sendable, Equatable {
    let rotate: Int
    let flipH: Bool
    let flipV: Bool
    let crop: ServerCropRect?
    let saveMode: String // "replace" | "copy"
    var expectedSourceVersion: String?
}
