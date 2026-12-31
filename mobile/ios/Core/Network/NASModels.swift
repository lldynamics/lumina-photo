import Foundation
import os
import CryptoKit
import Security

// MARK: - Round 6: NAS Control Center, Trash Purge & Folder Lifecycle / Privacy Rules

struct NASLibraryInfo: Decodable, Identifiable, Equatable, Sendable {
    let id: Int
    let name: String
    let rootPath: String
    let isOnline: Bool?
    let missingCount: Int?
    let originalCount: Int?
    let lastScanAt: String?
    let itemCount: Int
    let totalBytes: Int64
}

struct NASScanProgress: Decodable, Equatable, Sendable {
    let status: String
    let libraryId: Int?
    let libraryName: String?
    let scannedFiles: Int
    let newFiles: Int
    let updatedFiles: Int
    let removedFiles: Int
    let thumbnailsDone: Int
    let thumbnailsTotal: Int
    let currentFile: String?
    let message: String?

    var isActive: Bool { status != "idle" }
}

struct NASSystemInfoSnapshot: Decodable, Equatable, Sendable {
    struct Stats: Decodable, Equatable, Sendable {
        let totalMedia: Int
        let photoCount: Int
        let videoCount: Int
        let favoriteCount: Int
        let trashCount: Int
        let trashBytes: Int64
        let totalBytes: Int64
    }
    let diskLevel: String
    let version: String
    let platform: String
    let arch: String
    let hostname: String?
    let stats: Stats
    let scan: NASScanProgress
}

enum NASAiTaskKey: String, CaseIterable, Codable, Identifiable, Sendable {
    case clip, face, ocr, all
    var id: String { rawValue }
    var title: String {
        switch self {
        case .clip: return "语义搜索（CLIP）"
        case .face: return "人脸检测与聚类"
        case .ocr: return "图文识别（OCR）"
        case .all: return "全部 AI 索引"
        }
    }
}

struct NASAiTaskStatus: Decodable, Equatable, Sendable {
    let key: String
    let running: Bool
    let paused: Bool
    let modelLoaded: Bool
    let processed: Int
    let total: Int
    let pending: Int
    let currentFile: String?
    let lastError: String?
    let downloadProgress: Double?
    let downloadMessage: String?

    var fraction: Double {
        guard total > 0 else { return 0 }
        return min(1, max(0, Double(processed) / Double(total)))
    }
}

struct NASAiClipModelStatus: Decodable, Equatable, Sendable {
    let modelId: String
    let visionCached: Bool
    let textCached: Bool
    let cached: Bool
    let sizeBytes: Int64
    let downloading: Bool
    let downloadProgress: Double?
    let downloadMessage: String?
    let lastError: String?
}

struct NASAiStatus: Decodable, Equatable, Sendable {
    struct Tasks: Decodable, Equatable, Sendable {
        let clip: NASAiTaskStatus
        let face: NASAiTaskStatus
        let ocr: NASAiTaskStatus
    }
    let enabled: Bool
    let modelId: String
    let clipModel: NASAiClipModelStatus
    let totalPhotos: Int
    let tasks: Tasks
    let peopleCount: Int
    let facesCount: Int
    let ocrWithTextCount: Int

    var anyRunning: Bool { tasks.clip.running || tasks.face.running || tasks.ocr.running || clipModel.downloading }
}

enum NASClearCacheTarget: String, CaseIterable, Codable, Identifiable, Sendable {
    case thumbsLg
    case videoPreviews
    var id: String { rawValue }
    var title: String {
        switch self {
        case .thumbsLg: return "大图缩略图缓存（thumbsLg）"
        case .videoPreviews: return "视频悬浮预览缓存（videoPreviews）"
        }
    }
}

struct NASSystemDiagnostics: Decodable, Equatable, Sendable {
    struct CacheBytes: Decodable, Equatable, Sendable {
        let thumbsSm: Int64
        let thumbsLg: Int64
        let videoPreviews: Int64
    }
    struct MediaTools: Decodable, Equatable, Sendable {
        let ffmpeg: Bool
        let ffprobe: Bool
        let heifConvert: Bool
        let dcrawEmu: Bool
        let sips: Bool
        let hwEncoder: String?
    }
    let version: String
    let commit: String?
    let platform: String
    let arch: String
    let nodeVersion: String
    let inContainer: Bool
    let uptimeSec: Int
    let memoryRssMb: Int
    let trashMode: String
    let cacheBytes: CacheBytes
    let mediaTools: MediaTools
}

struct NASClearCacheResult: Decodable, Equatable, Sendable {
    let freedBytes: Int64
    let removedFiles: Int
    let targets: [String]
}

enum NASPurgeTarget: Encodable, Equatable, Sendable {
    case all
    case selected([Int])

    func encode(to encoder: Encoder) throws {
        var value = encoder.singleValueContainer()
        switch self {
        case .all: try value.encode("all_trashed")
        case .selected(let ids):
            guard !ids.isEmpty, ids.allSatisfy({ $0 > 0 }), Set(ids).count == ids.count else { throw RemovalFailure.changed }
            try value.encode(ids)
        }
    }
}

struct NASPurgePlan: Sendable {
    let target: NASPurgeTarget
    let scope: UUID
    let planId: String
    let count: Int
    let bytes: Int64
}

struct NASPurgeResult: Decodable, Equatable, Sendable {
    let purgedCount: Int
    let freedBytes: Int64
    let retainedBytes: Int64?
    let errors: [String]
}

struct NASFolderDeletionPlan: Sendable {
    let libraryId: Int
    let folderPath: String
    let scope: UUID
    let planId: String
    let count: Int

    func accepts(_ result: NASFolderDeleteResult) -> Bool {
        result.removedDir != nil && result.trashedMediaCount == count && count >= 0
    }
}

struct NASFolderDeleteResult: Decodable, Equatable, Sendable {
    var deletedFolder: String? = nil
    var trashedCount: Int? = nil
    var trashedMediaCount: Int? = nil
    var removedDir: Bool? = nil

    var effectiveTrashedCount: Int { trashedMediaCount ?? trashedCount ?? 0 }
}

enum NASFolderExclusionScope: String, CaseIterable, Codable, Identifiable, Sendable {
    case none
    case allPhotos
    case global
    var id: String { rawValue }
    var title: String {
        switch self {
        case .none: return "正常显示"
        case .allPhotos: return "仅隐藏于「全部照片」"
        case .global: return "全局隐藏"
        }
    }
    var detail: String {
        switch self {
        case .none: return "在全部照片、搜索与文件夹中均正常可见。"
        case .allPhotos: return "不出现在主照片墙中，仅在进入该文件夹时可见。"
        case .global: return "在全站列表、搜索、回忆与目录中默认隐藏。"
        }
    }
}

enum NASFolderLockAction: String, Codable, Sendable {
    case set, change, remove
}

struct NASFolderPrivacyRule: Decodable, Identifiable, Equatable, Sendable {
    let libraryId: Int
    let libraryName: String
    let folderPath: String
    let exclusionScope: NASFolderExclusionScope
    let isExcluded: Bool
    let isLocked: Bool
    let isUnlocked: Bool
    let lockUpdatedAt: String?
    let updatedAt: String
    var id: String { "\(libraryId)::\(folderPath)" }
    var displayName: String { folderPath.isEmpty ? "\(libraryName)（根目录）" : folderPath }
}

struct NASFolderPrivacyPatch: Encodable, Equatable, Sendable {
    let libraryId: Int
    let folderPath: String
    let exclusionScope: NASFolderExclusionScope?
    let lockAction: NASFolderLockAction?
    let currentPasscode: String?
    let newPasscode: String?
    let forceAdminReset: Bool?
}

struct NASFolderPrivacyUpdateResult: Equatable, Sendable {
    let rules: [NASFolderPrivacyRule]
    let unlockedCount: Int
    let unlockCookie: String?
}

enum NASFolderPathRules {
    static func parentPath(of folderPath: String) -> String {
        guard let slash = folderPath.lastIndex(of: "/") else { return "" }
        return String(folderPath[..<slash])
    }

    static func canMoveFolder(sourceLibraryId: Int, sourcePath: String, targetLibraryId: Int, targetParentPath: String) -> Bool {
        let src = sourcePath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let dst = targetParentPath.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        guard !src.isEmpty else { return false }
        if sourceLibraryId == targetLibraryId {
            if dst == src { return false }
            if dst.hasPrefix(src + "/") { return false }
            if dst == parentPath(of: src) { return false }
        }
        return true
    }
}
