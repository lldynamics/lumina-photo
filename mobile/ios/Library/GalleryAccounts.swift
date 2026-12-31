import Foundation
import Observation
import UIKit

// Profile writes and the single-flight renewal task belong to this file.
// Other parts of the app only observe the account list and sign-in state.
@MainActor @Observable
final class GalleryAccountState {
    fileprivate var profiles = NASProfiles()
    fileprivate var signingIn = false
    fileprivate var keychainPending = true
    fileprivate var renewingScope: UUID?
    @ObservationIgnored fileprivate var renewal: (session: GallerySession, task: Task<Void, Never>)?
}

extension GalleryStore {
    var profiles: NASProfiles { accounts.profiles }
    var signingIn: Bool { accounts.signingIn }

    private func readProfiles() throws -> NASProfiles {
        var book = try GalleryKeychain.read()
        for index in book.sessions.indices {
            let session = book.sessions[index]
            if UserDefaults.standard.bool(forKey: "gallery.locked." + session.scope.uuidString) {
                book.sessions[index] = session.locked
            } else if let live = profiles.sessions.first(where: { $0.matchesStoredVersion(session) }) {
                book.sessions[index] = live
            }
        }
        return book
    }

    func restoreProfilesIfNeeded() {
        guard accounts.keychainPending else { return }
        do {
            accounts.profiles = try readProfiles()
            accounts.keychainPending = false
            if let saved = profiles.active, !saved.isLocked { connect(saved) }
            message = nil
        } catch {
            accounts.keychainPending = true
            message = "钥匙串暂不可用，请解锁设备后重试。"
        }
    }

    private func connect(_ session: GallerySession) {
        let prefs = UserDefaults.standard
        let enabled = prefs.string(forKey: "gallery.offline") == session.scope.uuidString ||
            prefs.bool(forKey: "gallery.offline." + session.scope.uuidString)
        cache = GalleryCache(scope: session.scope, enabled: enabled && OfflineFiles.privacyReview(session.scope) == nil)
        cacheEnabled = enabled
        api = GalleryAPI(session: session)
        sync.attach(session.scope)
        favorites.attach(session.scope)
        for entry in profiles.sessions {
            lastLibraryUpdate[entry.scope] = prefs.object(forKey: "library.update." + entry.scope.uuidString) as? Date
        }
        message = nil
    }

    func removeExpiredProfiles() async {
        retentionDate = Date()
        restoreProfilesIfNeeded()
        for session in profiles.sessions where !session.cookie.isEmpty && session.expires <= Date() {
            await forget(session, expired: true)
        }
        if !accounts.keychainPending {
            for raw in UserDefaults.standard.stringArray(forKey: "studio.pendingErasure") ?? [] {
                guard let scope = UUID(uuidString: raw), !profiles.sessions.contains(where: { $0.scope == scope }) else { continue }
                await eraseStudioData(scope)
            }
        }
    }

    private func eraseStudioData(_ scope: UUID) async {
        let key = "studio.pendingErasure"
        let prefs = UserDefaults.standard
        var failed = false
        do { try await Task.detached(priority: .utility) { try EditHistory.erase(scope: scope) }.value }
        catch { failed = true }
        do { try await StudioArchive.shared.erase(scope) }
        catch { failed = true }
        var pending = Set(prefs.stringArray(forKey: key) ?? [])
        if failed {
            pending.insert(scope.uuidString)
            message = String(localized: "部分编辑记录或草稿暂时无法清除，解锁设备后将重试。")
        } else { pending.remove(scope.uuidString) }
        prefs.set(Array(pending), forKey: key)
    }

    func login(address: String, username: String, passcode: String) async {
        guard !signingIn else { return }
        accounts.signingIn = true
        defer { accounts.signingIn = false }
        message = nil
        do {
            let account = username.trimmingCharacters(in: .whitespacesAndNewlines)
            let origin = try GallerySession.origin(address)
            if let existing = profiles.sessions.first(where: {
                $0.origin == origin && $0.username == (account.isEmpty ? "admin" : account)
            }) {
                try await renewCredentials(existing, passcode: passcode)
                guard let updated = profiles.sessions.first(where: { $0.scope == existing.scope }) else { throw GalleryError.expired }
                if visibleScope != updated.scope { try await switchTo(updated) }
                return
            }
            let session = try await GalleryAPI.login(address: address, username: account, passcode: passcode)
            do { try await switchTo(session) }
            catch { await GalleryAPI(session: session).logout(); throw error }
        } catch {
            if let origin = try? GallerySession.origin(address),
               let hint = await TransferRules.connectionHint(for: error, url: origin,
                   general: TransferAutomation.shared.networkPermissionHint) {
                message = hint
            } else {
                message = TransferRules.connectionError(error)
            }
        }
    }

    func renew(_ session: GallerySession, passcode: String) async throws {
        guard !signingIn, profiles.sessions.contains(where: { $0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
        accounts.signingIn = true
        defer { accounts.signingIn = false }
        try await renewCredentials(session, passcode: passcode)
        if session.isLocked, let updated = profiles.sessions.first(where: { $0.scope == session.scope }) {
            try await switchTo(updated)
        }
    }

    func updateAlternateOrigin(_ rawAddress: String, for session: GallerySession) async throws {
        let trimmed = rawAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        let target: URL? = trimmed.isEmpty ? nil : try GallerySession.origin(trimmed)
        guard !signingIn, !session.isLocked, profiles.sessions.contains(session) else { throw GalleryError.expired }
        let primary: NASAccess?
        if let target, target != session.origin {
            // Never use a candidate or previously selected alternate to decide
            // where the primary gallery's credentials may be sent.
            primary = try await GalleryAPI(session: session.withActiveOrigin(nil)).get("auth/status")
        } else {
            primary = nil
        }
        try Task.checkCancellation()
        var book = try readProfiles()
        guard !signingIn, !session.isLocked, book.sessions.contains(where: { $0.matchesStoredVersion(session) })
        else { throw GalleryError.expired }
        let updated = try book.updateAlternateOrigin(target, for: session.scope, approvedBy: primary)
        try GalleryKeychain.save(book)
        accounts.profiles = book
        accounts.keychainPending = false
        if visibleScope == session.scope, let current = api {
            api = current.replacingSession(updated)
            _ = await resolveActiveOriginIfNeeded()
            await refreshRemote()
        }
    }

    /// Probes LAN/WAN origins for the active profile and switches `activeOrigin` in place
    /// without altering `scope`, offline albums, caches, or local drafts.
    @discardableResult
    func resolveActiveOriginIfNeeded() async -> Bool {
        guard let current = api, !current.session.isLocked, current.session.alternateOrigin != nil else { return false }
        let session = current.session
        guard let chosen = await GalleryAPI.resolveReachableOrigin(for: session),
              !Task.isCancelled, let latest = api, current.matchesAccess(latest) else { return false }
        guard chosen != latest.session.effectiveOrigin else { return false }
        let updated = latest.session.withActiveOrigin(chosen)
        _ = accounts.profiles.setActiveOrigin(chosen, for: session.scope)
        api = latest.replacingSession(updated)
        return true
    }

    private var dueForRenewal: GalleryAPI? {
        guard let api, !api.session.isLocked, api.session.account != nil,
              api.session.expires.timeIntervalSinceNow <= 86400 else { return nil }
        return api
    }

    func renewIfNeeded() async {
        guard let source = dueForRenewal else { return }
        if let renewal = accounts.renewal, renewal.session == source.session {
            await renewal.task.value
            return
        }
        guard !signingIn, !Task.isCancelled else { return }
        accounts.signingIn = true
        // The expiry timer and foreground handler may fire together. Once the
        // server rotates the cookie the replacement must outlive either caller.
        let task = Task { @MainActor in
            defer { self.accounts.renewal = nil; self.accounts.signingIn = false }
            guard source.matchesAccess(self.api) else { return }
            await self.renewCurrentProfileIfNeeded()
        }
        accounts.renewal = (source.session, task)
        await task.value
    }

    private func renewCurrentProfileIfNeeded() async {
        guard let current = dueForRenewal else { return }
        let session = current.session
        accounts.renewingScope = session.scope
        defer { if accounts.renewingScope == session.scope { accounts.renewingScope = nil } }
        do {
            let fresh = try await current.renewSession()
            // The server has retired the old cookie, even if local validation or storage fails.
            do { try await installCredentials(session, confirmed: session.account, fresh: fresh) }
            catch { await forget(session, expired: true) }
        } catch {
            // Older servers, an offline NAS and the hard renewal limit leave the deadline intact.
            if session.invalidated(by: error) { await forget(session, expired: true) }
        }
    }

    private func renewCredentials(_ session: GallerySession, passcode: String) async throws {
        accounts.renewingScope = session.scope
        defer { if accounts.renewingScope == session.scope { accounts.renewingScope = nil } }
        var old = session
        var confirmed = session.account
        if !session.isLocked {
            if session.alternateOrigin != nil, let route = await GalleryAPI.resolveReachableOrigin(for: session) {
                old = session.withActiveOrigin(route)
            }
            try Task.checkCancellation()
            guard profiles.sessions.contains(where: { $0.matchesStoredVersion(old) }) else { throw GalleryError.expired }
            do {
                let access: NASAccess = try await GalleryAPI(session: old).get("auth/status")
                guard access.authenticated else { throw GalleryError.loginRejected(session.scope, session.expires) }
                confirmed = access.currentUser
            } catch where session.invalidated(by: error) {
                await forget(session, expired: true)
                old = session.locked
            }
        } else if !session.cookie.isEmpty {
            await forget(session, expired: true)
            old = session.locked
        }
        old = await GalleryAPI.loginRoute(for: old)
        try Task.checkCancellation()
        guard profiles.sessions.contains(where: { $0.matchesStoredVersion(old) }), let account = confirmed, let username = account.username,
              username == old.username, account.role == old.role,
              old.account?.corresponds(to: account) != false else { throw GalleryError.differentAccount }
        let fresh = try await GalleryAPI.login(address: old.effectiveOrigin.absoluteString, username: username,
                                               passcode: passcode, renewing: old)
        try await installCredentials(old, confirmed: account, fresh: fresh)
        if !old.isLocked && old.cookie != fresh.cookie { await GalleryAPI(session: old).logout() }
    }

    private func installCredentials(_ session: GallerySession, confirmed: NASAccount?, fresh: GallerySession) async throws {
        do {
            try Task.checkCancellation()
            var probeBook = try readProfiles()
            guard profiles.sessions.contains(where: { $0.matchesStoredVersion(session) }),
                  let account = confirmed else { throw GalleryError.expired }
            _ = try session.cookie.isEmpty ? probeBook.unlock(session, fresh: fresh)
                : probeBook.renew(session, confirmed: account, fresh: fresh)
            let albums = try await OfflineFiles.shared.list(session.scope)
            let ids = Set(albums.flatMap { $0.entries.map(\.id) })
            var inaccessibleOffline = Set<Int>()
            if !ids.isEmpty {
                let allowed = try await GalleryAPI(session: fresh).selection()
                inaccessibleOffline = ids.subtracting(Set(allowed.ids))
            }
            try Task.checkCancellation()
            if !inaccessibleOffline.isEmpty {
                guard profiles.sessions.contains(where: { $0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
                try await OfflineFiles.shared.prune(inaccessible: inaccessibleOffline, scope: session.scope)
            }
            var book = try readProfiles()
            guard profiles.sessions.contains(where: { $0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
            let updated = try session.cookie.isEmpty ? book.unlock(session, fresh: fresh)
                : book.renew(session, confirmed: account, fresh: fresh)
            try GalleryKeychain.save(book)
            accounts.profiles = book
            accounts.keychainPending = false
            if session.cookie.isEmpty {
                UserDefaults.standard.removeObject(forKey: "gallery.locked." + session.scope.uuidString)
                await OfflineFiles.shared.unlock(session.scope)
            }
            if visibleScope == session.scope {
                if let current = api { applyFolderUnlockCookie(nil, from: current) }
                api = GalleryAPI(session: updated)
                message = nil
                if !inaccessibleOffline.isEmpty { await reloadOffline() }
                // A renewal may finish after the scene has locked. Keep the
                // rotated credential and let the next foreground load its wall.
                if UIApplication.shared.applicationState != .background { await refreshRemote() }
            }
        } catch {
            if fresh.cookie != session.cookie { await GalleryAPI(session: fresh).logout() }
            throw error
        }
    }

    func selectProfile(_ session: GallerySession) async {
        guard !signingIn, profiles.sessions.contains(session) else { return }
        accounts.signingIn = true
        defer { accounts.signingIn = false }
        do {
            try await switchTo(session, checkExpiry: true)
        } catch { message = TransferRules.connectionError(error) }
    }

    private func switchTo(_ session: GallerySession, checkExpiry: Bool = false) async throws {
        guard !session.isLocked else { throw GalleryError.expired }
        var book = try readProfiles()
        guard !book.sessions.contains(where: { $0.scope == session.scope && !$0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
        book.activate(session)
        try GalleryKeychain.save(book)
        accounts.profiles = book
        accounts.keychainPending = false
        if visibleScope != session.scope {
            resetRemoteForProfileChange()
            connect(session)
        }
        if checkExpiry, session.alternateOrigin != nil { _ = await resolveActiveOriginIfNeeded() }
        if checkExpiry, let source = api, source.session.matchesStoredVersion(session) {
            let before = version
            await renewCurrentProfileIfNeeded()
            guard before == version, source.matchesAccess(api) else { return }
        }
        await refreshRemote()
    }

    func forget(_ session: GallerySession, expired: Bool = false) async {
        guard let index = profiles.sessions.firstIndex(where: { $0.matchesStoredVersion(session) }) else { return }
        let scope = session.scope
        let active = scope == visibleScope
        if expired {
            guard !session.cookie.isEmpty else { return }
            if active { resetRemoteForProfileChange() }
            else if DailyCards.filter.scope == scope { DailyCards.clearNAS() }
            // Keep the identity and storage scope, never a usable credential.
            accounts.profiles.sessions[index] = session.locked
            UserDefaults.standard.set(true, forKey: "gallery.locked." + scope.uuidString)
            if active { message = GalleryError.expired.localizedDescription }
            do {
                var book = try GalleryKeychain.read()
                guard let i = book.sessions.firstIndex(where: { $0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
                book.sessions[i] = session.locked
                try GalleryKeychain.save(book)
            } catch { message = "NAS 已锁定，无法更新钥匙串，请解锁设备后重试。" }
            await OfflineFiles.shared.lock(scope)
            return
        }
        let oldCache = active ? cache : GalleryCache(scope: scope, enabled: false)
        do {
            var next = try readProfiles()
            guard next.sessions.contains(where: { $0.matchesStoredVersion(session) }) else { throw GalleryError.expired }
            next.remove(scope)
            try GalleryKeychain.save(next)
            accounts.profiles = next
            accounts.keychainPending = false
        } catch {
            message = "无法更新钥匙串，请解锁设备后重试。"
            return
        }
        if active {
            resetRemoteForProfileChange()
            message = nil
        } else if DailyCards.filter.scope == scope {
            DailyCards.clearNAS()
        }
        let prefs = UserDefaults.standard
        if DailyCards.filter.scope == scope {
            prefs.removeObject(forKey: "widget.source")
        }
        if prefs.string(forKey: "gallery.address") == session.origin.absoluteString {
            prefs.removeObject(forKey: "gallery.address")
        }
        prefs.removeObject(forKey: "gallery.locked." + scope.uuidString)
        SearchJournal.erase(scope)
        do { try await PickShelf.shared.erase(scope) }
        catch { message = "该账号的挑片和旅行草稿清除失败，请检查设备存储。" }
        do { try RuleBook.erase(scope) }
        catch { message = "当前账号的动态搜索清除失败，请检查本机存储。" }
        await eraseStudioData(scope)
        favorites.forget(scope)
        for suffix in ["", ".start", ".end"] {
            prefs.removeObject(forKey: "travelPack." + scope.uuidString + suffix)
        }
        if prefs.string(forKey: "gallery.offline") == scope.uuidString { prefs.removeObject(forKey: "gallery.offline") }
        for prefix in ["gallery.offline.", "gallery.pins.", "library.update.", "sync.enabled.", "sync.picks.", "sync.last.", "sync.edited.", "sync.wall."] {
            prefs.removeObject(forKey: prefix + scope.uuidString)
        }
        for key in prefs.dictionaryRepresentation().keys
        where key.hasPrefix("family.read." + scope.uuidString + ".") || key.hasPrefix("wall." + scope.uuidString + ".")
            || key.hasPrefix("gallery." + scope.uuidString + ".") {
            prefs.removeObject(forKey: key)
        }
        lastLibraryUpdate[scope] = nil
        await ReplicaDisk.shared.erase(scope)
        await oldCache?.setEnabled(false)
        do { try DownloadCenter.erase(scope) }
        catch { message = "下载记录清除失败，请检查设备存储。" }
        do { try await OfflineFiles.shared.erase(scope) }
        catch { message = "离线副本清除失败，请检查设备存储。" }
        if !session.isLocked { await GalleryAPI(session: session).logout() }
    }

    func handle(_ error: Error, scope: UUID) async {
        guard accounts.renewingScope != scope else { return }
        guard let session = api?.session, session.scope == scope, session.invalidated(by: error) else { return }
        await forget(session, expired: true)
    }
}
