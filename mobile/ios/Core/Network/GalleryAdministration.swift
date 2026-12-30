import Foundation

extension GalleryAPI {
    func fetchLibraries() async throws -> [NASLibraryInfo] {
        struct Response: Decodable { let libraries: [NASLibraryInfo] }
        let res: Response = try await get("libraries")
        return res.libraries
    }

    func fetchSystemInfo() async throws -> NASSystemInfoSnapshot {
        try await get("system/info")
    }

    func scanLibrary(id: Int, verifyIndex: Bool = false, forcePrune: Bool = false) async throws {
        var query = [String: String]()
        if verifyIndex { query["verifyIndex"] = "1" }
        if forcePrune { query["forcePrune"] = "1" }
        var req = try authorizedRequest("libraries/\(id)/scan", query: query)
        req.httpMethod = "POST"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
    }

    func scanAllLibraries() async throws {
        var req = try authorizedRequest("libraries/scan-all")
        req.httpMethod = "POST"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
    }

    func fetchAiStatus() async throws -> NASAiStatus {
        try await get("ai/status")
    }

    func startAiTask(_ task: NASAiTaskKey, reindex: Bool = false) async throws -> NASAiStatus {
        struct Body: Encodable { let task: String; let reindex: Bool }
        let data = try await mutate("ai/start", Body(task: task.rawValue, reindex: reindex))
        return try JSONDecoder().decode(NASAiStatus.self, from: data)
    }

    func stopAiTask(_ task: NASAiTaskKey) async throws -> NASAiStatus {
        struct Body: Encodable { let task: String }
        let data = try await mutate("ai/stop", Body(task: task.rawValue))
        return try JSONDecoder().decode(NASAiStatus.self, from: data)
    }

    func fetchDiagnostics(refresh: Bool = false) async throws -> NASSystemDiagnostics {
        var req = try authorizedRequest("system/diagnostics", query: refresh ? ["refresh": "1"] : [:])
        req.httpMethod = "GET"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return try JSONDecoder().decode(NASSystemDiagnostics.self, from: data)
    }

    func clearServerCache(targets: [NASClearCacheTarget]) async throws -> NASClearCacheResult {
        struct Body: Encodable { let targets: [String] }
        let data = try await mutate("system/clear-cache", Body(targets: targets.map(\.rawValue)))
        return try JSONDecoder().decode(NASClearCacheResult.self, from: data)
    }

    func previewPurge(_ target: NASPurgeTarget) async throws -> NASPurgePlan {
        guard session.isGlobalAdmin else { throw RemovalFailure.readOnly }
        struct Body: Encodable { let mediaIds: NASPurgeTarget }
        struct Preview: Decodable { let planId: String; let count: Int; let bytes: Int64 }
        let data: Data
        do { data = try await mutate("media/purge/preview", Body(mediaIds: target)) }
        catch GalleryError.unavailable(404) { throw RemovalFailure.incompatible }
        catch let error as NSError where error.domain == "LuminaAPI" && error.code == 404 {
            throw RemovalFailure.incompatible
        }
        let plan = try JSONDecoder().decode(Preview.self, from: data)
        guard !plan.planId.isEmpty, plan.count > 0, plan.bytes >= 0 else { throw RemovalFailure.changed }
        if case .selected(let ids) = target, ids.count != plan.count { throw RemovalFailure.changed }
        return NASPurgePlan(target: target, scope: session.scope, planId: plan.planId, count: plan.count, bytes: plan.bytes)
    }

    func purgeTrash(_ plan: NASPurgePlan) async throws -> NASPurgeResult {
        guard session.isGlobalAdmin else { throw RemovalFailure.readOnly }
        guard session.scope == plan.scope else { throw RemovalFailure.account }
        struct Body: Encodable { let mediaIds: NASPurgeTarget; let planId: String; let confirm: Bool }
        let data = try await mutate("media/purge", Body(mediaIds: plan.target, planId: plan.planId, confirm: true))
        return try JSONDecoder().decode(NASPurgeResult.self, from: data)
    }

    func moveFolder(libraryId: Int, folderPath: String, targetLibraryId: Int, targetParentPath: String) async throws -> String? {
        struct Body: Encodable {
            let libraryId: Int
            let folderPath: String
            let targetLibraryId: Int
            let targetParentPath: String
        }
        var req = try authorizedRequest("folder-albums/move-folder")
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(
            Body(libraryId: libraryId, folderPath: folderPath, targetLibraryId: targetLibraryId, targetParentPath: targetParentPath)
        )
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        guard let http = response as? HTTPURLResponse else { return nil }
        return Self.extractFolderUnlockCookie(from: http, url: session.origin)
    }

    func setFolderCover(libraryId: Int, folderPath: String, coverMediaId: Int?) async throws {
        struct Body: Encodable {
            let libraryId: Int
            let folderPath: String
            let coverMediaId: Int?
            enum CodingKeys: String, CodingKey { case libraryId, folderPath, coverMediaId }
            func encode(to encoder: Encoder) throws {
                var container = encoder.container(keyedBy: CodingKeys.self)
                try container.encode(libraryId, forKey: .libraryId)
                try container.encode(folderPath, forKey: .folderPath)
                if let coverMediaId { try container.encode(coverMediaId, forKey: .coverMediaId) }
                else { try container.encodeNil(forKey: .coverMediaId) }
            }
        }
        _ = try await mutate("folder-albums/cover", Body(libraryId: libraryId, folderPath: folderPath, coverMediaId: coverMediaId))
    }

    // Both requests use distinct paths so an older server can never ignore the precondition.
    private func folderDeletionRequest<Body: Encodable & Sendable>(_ action: String, _ body: Body) async throws -> Data {
        guard !session.isReadOnly else { throw RemovalFailure.readOnly }
        do { return try await mutate("folder-albums/delete/" + action, body) }
        catch GalleryError.unavailable(404) { throw RemovalFailure.incompatible }
        catch let error as NSError where error.domain == "LuminaAPI" && error.code == 404 {
            throw RemovalFailure.incompatible
        }
    }

    func previewFolderDeletion(libraryId: Int, folderPath: String) async throws -> NASFolderDeletionPlan {
        struct Body: Encodable { let libraryId: Int; let folderPath: String }
        struct Preview: Decodable { let planId: String; let count: Int }
        guard libraryId > 0, !folderPath.isEmpty else { throw RemovalFailure.changed }
        let data = try await folderDeletionRequest("preview", Body(libraryId: libraryId, folderPath: folderPath))
        guard let preview = try? JSONDecoder().decode(Preview.self, from: data),
              !preview.planId.isEmpty, preview.count >= 0 else { throw RemovalFailure.incompatible }
        return NASFolderDeletionPlan(libraryId: libraryId, folderPath: folderPath, scope: session.scope,
                                     planId: preview.planId, count: preview.count)
    }

    func deleteFolder(_ plan: NASFolderDeletionPlan, trashContents: Bool) async throws -> NASFolderDeleteResult {
        guard session.scope == plan.scope else { throw RemovalFailure.account }
        guard trashContents == (plan.count > 0), !plan.planId.isEmpty else { throw RemovalFailure.changed }
        struct Body: Encodable { let libraryId: Int; let folderPath: String; let mode: String; let planId: String }
        let body = Body(libraryId: plan.libraryId, folderPath: plan.folderPath,
                        mode: trashContents ? "trash_contents" : "empty_only", planId: plan.planId)
        let data = try await folderDeletionRequest("checked", body)
        guard let result = try? JSONDecoder().decode(NASFolderDeleteResult.self, from: data),
              plan.accepts(result) else { throw RemovalFailure.receipt }
        return result
    }

    func fetchFolderPrivacyRules() async throws -> [NASFolderPrivacyRule] {
        struct Response: Decodable { let rules: [NASFolderPrivacyRule] }
        var req = try authorizedRequest("folder-privacy/rules")
        req.httpMethod = "GET"
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        try checkMutation(response, data: data)
        return try JSONDecoder().decode(Response.self, from: data).rules
    }

    func updateFolderPrivacyRule(_ patch: NASFolderPrivacyPatch) async throws -> NASFolderPrivacyUpdateResult {
        struct Response: Decodable {
            let rules: [NASFolderPrivacyRule]
            let unlockedCount: Int?
        }
        struct ErrorBody: Decodable { let error: String? }
        var req = try authorizedRequest("folder-privacy/rule")
        req.httpMethod = "PUT"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(patch)
        let (data, response) = try await GalleryTransport.shared.galleryData(for: req)
        if let http = response as? HTTPURLResponse, http.statusCode == 401 {
            if let msg = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error,
               msg.contains("密码") {
                throw NSError(domain: "LuminaPrivacy", code: 401, userInfo: [NSLocalizedDescriptionKey: msg])
            }
        }
        try checkMutation(response, data: data)
        let decoded = try JSONDecoder().decode(Response.self, from: data)
        let extracted = (response as? HTTPURLResponse).flatMap { Self.extractFolderUnlockCookie(from: $0, url: session.origin) }
        let resolvedCookie: String? = extracted == "" ? nil : (extracted ?? unlockCookie)
        return NASFolderPrivacyUpdateResult(
            rules: decoded.rules,
            unlockedCount: decoded.unlockedCount ?? decoded.rules.filter(\.isUnlocked).count,
            unlockCookie: resolvedCookie
        )
    }
}
