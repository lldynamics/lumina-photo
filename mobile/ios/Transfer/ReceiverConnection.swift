import SwiftUI
import PhotosUI
import Photos
import CryptoKit
import ImageIO
import UniformTypeIdentifiers
import UIKit
import Security
@preconcurrency import AVFoundation

extension TransferView {
    func refreshCounts() {
        work.preflight = nil
        Task { await work.refreshLibrary(requestAccess: false) }
    }

    func useClient(_ action: (NASClient) -> Void) {
        do {
            guard pairingIsCurrent else { throw TransferError.changedTarget }
            let primary = try NASClient(endpoint: endpoint, token: token)
            let alt = manager.rules.verifiedAlternates[endpoint]?.endpoint
            let target: String
            if let active = work.activeEndpoint, active == primary.canonicalEndpoint || active == alt {
                target = active
            } else {
                target = primary.canonicalEndpoint
            }
            let client = try NASClient(endpoint: target, token: token, canonicalEndpoint: primary.canonicalEndpoint)
            action(client)
        }
        catch { work.message = error.localizedDescription; navigate(.settings) }
    }

    func unlinkReceiver(generation: UUID) {
        guard !busy, !work.checkingStatus, !endpoint.isEmpty else { return }
        guard generation == work.queueGeneration, pairingIsCurrent else {
            connectionFailed(TransferError.changedTarget.localizedDescription)
            return
        }
        if let scope = manager.rules.expectedScope(for: endpoint), AssetPart.hasDigestFormat(scope) {
            work.disableBackgroundSession(scope: scope)
            guard CredentialStore.deleteBackgroundPin(scope: scope) else {
                manager.diagnostics = String(localized: "钥匙串移除未完成，请解锁后重试。")
                return
            }
        }
        guard CredentialStore.deleteToken(account: endpoint), CredentialStore.deleteToken() else {
            manager.diagnostics = String(localized: "钥匙串移除未完成，请解锁后重试。")
            return
        }
        manager.rules.automatic = BackupPlanSettings()
        manager.rules.endpoints.removeAll { $0 == endpoint }
        manager.rules.webLinks[endpoint] = nil
        manager.rules.alternateEndpoints[endpoint] = nil
        manager.rules.verifiedAlternates[endpoint] = nil
        manager.rules.receiverScopes[endpoint] = nil
        CredentialStore.saveEndpoint("")
        draft = ReceiverDraft()
        work.activeEndpoint = nil
        devices = nil; deviceMessage = ""
        connectionSaveIssue = nil
        connectionExpanded = true
        work.restore(endpoint: "")
        manager.publish(force: true)
    }

    func connect(_ payload: PairingPayload) {
        draft = payload.receiverDraft
        navigate(.home)
        saveConnection()
    }

    private func connectionFailed(_ message: String) {
        manager.diagnostics = message
        connectionSaveIssue = message
        connectionExpanded = true
    }

    func saveConnection(enrolledScope: String? = nil) {
        guard !busy && !work.checkingStatus else {
            connectionFailed("当前任务尚未结束，配对信息未保存。请稍后在连接设置中重试。")
            return
        }
        do {
            let client = try NASClient(endpoint: draft.primary, token: draft.token)
            let key = client.canonicalEndpoint
            let cleanAlt = draft.alternate.trimmingCharacters(in: .whitespacesAndNewlines)
            var normalizedAlt: String?
            if !cleanAlt.isEmpty {
                do {
                    let altClient = try NASClient(endpoint: cleanAlt, token: draft.token)
                    if altClient.base.absoluteString != key {
                        normalizedAlt = altClient.base.absoluteString
                    }
                } catch {
                    connectionFailed("请填写有效的备用接收端 HTTPS 地址（不能包含路径查询参数或凭据）。")
                    return
                }
            }
            if !draft.web.isEmpty && TransferRules.webURL(draft.web) == nil {
                connectionFailed("请填写有效的 HTTPS 网页相册地址。")
                return
            }
            let previousToken = CredentialStore.loadToken(account: key)
            let saved = manager.rules.verifiedAlternates[key]
            let verified = saved?.endpoint == normalizedAlt && previousToken == client.token ? saved : nil
            let submitted = draft
            let generation = work.queueGeneration
            let expected = manager.rules.expectedScope(for: key)
            if let enrolledScope, normalizedAlt == nil {
                guard expected == nil || expected == enrolledScope else { throw TransferError.changedTarget }
                persistConnection(client, alternate: nil, scope: enrolledScope)
                return
            }
            // An unchanged, already bound account can still be selected while
            // offline for inspecting its queue or unlinking it. Never repin it.
            if let expected, !expected.isEmpty, previousToken == client.token,
               saved == verified, saved?.endpoint == normalizedAlt, verified == nil || verified?.scope == expected {
                persistConnection(client, alternate: verified, scope: expected)
                return
            }
            pairing = true
            Task {
                defer { pairing = false }
                do {
                    let route: VerifiedAlternate?
                    let scope: String
                    if let normalizedAlt, verified == nil {
                        let checked = try await client.verifyAlternate(normalizedAlt)
                        route = checked
                        scope = checked.scope
                    } else {
                        let (_, status) = try await NASClient.resolve(primary: key, alternate: verified,
                            token: client.token, expectedScope: expected ?? enrolledScope)
                        let target = client.scope(for: status)
                        guard target.stable else { throw TransferError.changedTarget }
                        route = verified
                        scope = target.key
                    }
                    guard !Task.isCancelled, submitted == draft, generation == work.queueGeneration else { return }
                    guard expected == manager.rules.expectedScope(for: key),
                          expected == nil || expected == scope, enrolledScope == nil || enrolledScope == scope,
                          route == nil || route?.scope == scope else { throw TransferError.changedTarget }
                    pairing = false
                    persistConnection(client, alternate: route, scope: scope)
                } catch {
                    guard !Task.isCancelled, submitted == draft, generation == work.queueGeneration else { return }
                    connectionFailed(TransferRules.connectionError(error))
                }
            }
        } catch { connectionFailed(error.localizedDescription) }
    }

    private func persistConnection(_ client: NASClient, alternate verified: VerifiedAlternate?, scope: String) {
        guard pairingIsCurrent else { connectionFailed(TransferError.changedTarget.localizedDescription); return }
        guard !busy && !work.checkingStatus else {
            connectionFailed("当前任务尚未结束，配对信息未保存。请稍后在连接设置中重试。")
            return
        }
        let key = client.canonicalEndpoint
        let tokenChanged = CredentialStore.loadToken(account: key) != client.token
        if !endpoint.isEmpty && !token.isEmpty {
            guard CredentialStore.saveToken(token, account: endpoint) else {
                connectionFailed("无法保留原账户的钥匙串记录，请解锁后重试。")
                return
            }
            if !manager.rules.endpoints.contains(endpoint) { manager.rules.endpoints.append(endpoint) }
        }
        if tokenChanged { manager.rules.verifiedAlternates[key] = nil }
        guard CredentialStore.saveToken(client.token, account: key),
              CredentialStore.loadToken(account: key) == client.token else {
            connectionFailed("无法保存到钥匙串，请解锁后重试。")
            return
        }
        guard CredentialStore.saveToken(client.token), CredentialStore.loadToken() == client.token else {
            connectionFailed("无法切换钥匙串账户。")
            return
        }
        if tokenChanged { work.disableBackgroundSession(scope: scope) }
        if !manager.rules.endpoints.contains(key) { manager.rules.endpoints.append(key) }
        manager.rules.receiverScopes[key] = scope
        if endpoint != key || token != client.token {
            manager.rules.automatic = BackupPlanSettings()
            manager.rules.useMobile = false
            devices = nil
            deviceMessage = ""
        }
        CredentialStore.saveEndpoint(key)
        draft = ReceiverDraft(primary: key, token: client.token, web: draft.web, alternate: verified?.endpoint ?? "")
        manager.rules.verifiedAlternates[key] = verified
        if verified != nil || tokenChanged { manager.rules.alternateEndpoints[key] = nil }
        manager.rules.webLinks[key] = draft.web
        if let url = TransferRules.webURL(draft.web),
           var parts = URLComponents(url: url, resolvingAgainstBaseURL: false) {
            parts.path = ""
            parts.query = nil
            parts.fragment = nil
            UserDefaults.standard.set(parts.string, forKey: "gallery.address")
        }
        manager.diagnostics = ""
        connectionSaveIssue = nil
        pairMessage = ""
        work.restore(endpoint: key)
        Task { await work.testConnection(endpoint: key, token: client.token) }
    }

    private struct Offer: Decodable { let endpoint: String? }
    private struct Enrollment: Decodable { let endpoint: String; let token: String }

    func discover() async {
        offeredEndpoint = nil
        discoveryScope = nil
        pairMessage = ""
        guard let api = GalleryStore.shared.api else { return }
        do {
            let offer: Offer = try await api.get("ingest/backup-service")
            guard GalleryStore.shared.api?.session.scope == api.session.scope, !Task.isCancelled,
                  let url = offer.endpoint, TransferRules.webURL(url) != nil else { return }
            offeredEndpoint = url
            discoveryScope = api.session.scope
        } catch {
            let hint = await TransferRules.connectionHint(for: error, url: api.session.origin,
                                                         general: manager.networkPermissionHint)
            guard !Task.isCancelled, endpoint.isEmpty,
                  GalleryStore.shared.api?.session.scope == api.session.scope else { return }
            pairMessage = hint ?? TransferRules.connectionError(error, fallback: String(localized: "未找到可用的自动配对服务，可扫码连接。"))
        }
    }

    func enroll(_ url: String) async {
        guard let api = GalleryStore.shared.api, api.session.scope == discoveryScope,
              endpoint.isEmpty, !busy else { return }
        pairing = true
        var destination = api.session.origin
        defer { pairing = false }
        do {
            let payload = ["endpoint": url, "model": UIDevice.current.userInterfaceIdiom == .pad ? "iPad" : "iPhone"]
            let data = try await api.mutate("ingest/backup-device", payload)
            let result = try JSONDecoder().decode(Enrollment.self, from: data)
            guard result.endpoint == url, GalleryStore.shared.api?.session.scope == discoveryScope else { return }
            let client = try NASClient(endpoint: url, token: result.token)
            destination = client.base
            let status = try await client.fetchStatus()
            guard client.scope(for: status).stable, GalleryStore.shared.api?.session.scope == discoveryScope,
                  CredentialStore.loadEndpoint().isEmpty, !Task.isCancelled else { throw TransferError.changedTarget }
            draft = ReceiverDraft(primary: url, token: result.token, web: api.session.origin.absoluteString)
            pairing = false
            saveConnection(enrolledScope: client.scope(for: status).key)
        } catch GalleryError.unavailable(507) {
            pairMessage = "相册服务器空间不足，写入已暂停。请释放空间后重试配对。"
        } catch TransferError.insufficientStorage {
            pairMessage = TransferError.insufficientStorage.localizedDescription
        } catch {
            let hint = await TransferRules.connectionHint(for: error, url: destination,
                                                         general: manager.networkPermissionHint)
            guard !Task.isCancelled, GalleryStore.shared.api?.session.scope == discoveryScope else { return }
            pairMessage = hint ?? TransferRules.connectionError(error, fallback: String(localized: "配对失败，请检查权限和接收端，或使用扫码配对。"))
        }
    }

    private func loadDevices(revoke pending: (device: BackupDeviceList.Device, scope: String)? = nil) async {
        let target = endpoint
        let generation = work.queueGeneration
        do {
            let (client, status) = try await manager.resolveReceiver(endpoint: target, token: token, scope: pending?.scope)
            guard status.devicesSupported == true else { throw TransferError.changedTarget }
            let bound = try client.boundForWriting(status)
            if let pending {
                try await bound.revokeDevice(pending.device.id)
                guard generation == work.queueGeneration, !Task.isCancelled else { return }
            }
            let list = try await bound.registeredDevices()
            guard target == endpoint, generation == work.queueGeneration, !Task.isCancelled else { return }
            devices = (list, client.scope(for: status).key)
            deviceMessage = pending == nil ? "" : String(localized: "已撤销设备，NAS 中的照片予以保留。")
        } catch {
            guard target == endpoint, generation == work.queueGeneration, !Task.isCancelled else { return }
            devices = nil
            deviceMessage = TransferRules.connectionError(error)
        }
    }

    var health: some View {
        List {
            Section("当前设备") {
                LabeledContent("接收端", value: clientTitle)
                if let active = work.activeEndpoint, active != endpoint {
                    LabeledContent("当前线路", value: active)
                }
                LabeledContent("上次成功上传", value: work.lastSuccess?.formatted() ?? "暂无记录")
                LabeledContent("已核验独立备份", value: "\(work.confirmedCount) / \(work.results.count) 项")
                LabeledContent("待处理任务", value: "\(work.queue.count) 项")
                if let reason = manager.problem ?? work.statusError ?? manager.holdReason { Text(reason).foregroundStyle(.orange) }
                if let status = work.serverStatus {
                    if let deadline = status.pairingExpiresAt {
                        PairingDeadline(milliseconds: deadline, subject: .current)
                    }
                    LabeledContent("自动入库", value: status.ingestDescription)
                    LabeledContent("独立备份卷", value: status.syntheticOnly ? "测试环境" : status.backupMounted ? "已挂载" : "未挂载")
                    if let free = status.primaryFreeBytes { LabeledContent("主盘可用", value: formatByteSize(free)) }
                    if let free = status.backupFreeBytes { LabeledContent("备份卷可用", value: formatByteSize(free)) }
                    if let floor = status.minFreeBytes, [status.primaryFreeBytes, status.backupFreeBytes].compactMap({ $0 }).contains(where: { $0 <= floor }) {
                        Label("可用空间不足，请检查存储卷", systemImage: "exclamationmark.triangle").foregroundStyle(.orange)
                    }
                }
                Button("重新检查连接和回执") {
                    Task {
                        await work.testConnection(endpoint: endpoint, token: token)
                        useClient { client in Task {
                            if !work.results.isEmpty && work.statusError == nil { await work.refreshReceipts(client: client) }
                            if work.serverStatus?.devicesSupported == true { await loadDevices() }
                        } }
                    }
                }.disabled(busy || work.checkingStatus)
                Text("仅统计本机已载入的回执。核验会读取 NAS，不会上传或删除照片。").font(.footnote)
            }
            Section("独立副本抽样") {
                if let status = work.serverStatus, !status.syntheticOnly {
                    let scope = TransferScope(endpoint: endpoint, serverId: status.serverId, targetId: status.targetId)
                    if scope.stable, let sample = BackupSampleSummary.last(scope: scope.key) {
                        LabeledContent("上次抽样", value: sample.date.formatted(date: .abbreviated, time: .shortened))
                        Label("通过 \(sample.passed) 项 · 失败 \(sample.completed - sample.passed) 项 · 未完成 \(sample.selected - sample.completed) 项",
                              systemImage: sample.complete ? "checkmark.circle" : "exclamationmark.triangle")
                            .foregroundStyle(sample.complete ? Color.green : .orange)
                    } else { Text("当前目标暂无抽样记录。") }
                } else { Text("请连接正式接收端后查看此目标的抽样记录。") }
                Button("查看回执与抽样恢复") { navigate(.receipts) }
                Text("抽样只反映所选文件当次读回结果。备份卷挂载和抽样通过都不能代替清理前复核。")
                    .font(.footnote).foregroundStyle(.secondary)
            }
            Section("已配对设备") {
                if work.serverStatus?.devicesSupported == true {
                    if let saved = devices {
                        let devices = saved.list
                        if let deadline = devices.legacyPairingExpiresAt {
                            PairingDeadline(milliseconds: deadline, subject: .legacy)
                            Text("迁移期限仅适用于旧版凭据。撤销设备前请保全未完成的分片。")
                                .font(.footnote).foregroundStyle(.secondary)
                        }
                        if devices.devices.isEmpty { Text("尚无独立配对设备") }
                        ForEach(devices.devices) { device in
                            VStack(alignment: .leading, spacing: 6) {
                                Text(device.model + " · " + String(device.id.suffix(6)) + (devices.current == device.id ? "（本机）" : ""))
                                Text("最近连接 " + Date(timeIntervalSince1970: Double(device.seen) / 1000).formatted() + " · 提交 \(device.commits) 次").font(.caption)
                                if let deadline = device.expiresAt {
                                    PairingDeadline(milliseconds: deadline, subject: .device)
                                } else if devices.legacyPairingExpiresAt != nil {
                                    Text("该设备的配对期限尚未确认。").font(.footnote).foregroundStyle(.secondary)
                                }
                                if device.id != devices.current {
                                    Button("撤销访问", role: .destructive) { revoking = (device, saved.scope) }.buttonStyle(.borderless)
                                }
                            }
                        }
                    }
                    Button("刷新设备列表") { Task { await loadDevices() } }
                } else { Text("需在接收端启用独立设备配对。共用令牌的设备不会单独列出。").font(.footnote) }
                if !deviceMessage.isEmpty { Text(deviceMessage).font(.footnote) }
            }
            if !work.history.isEmpty { RecentTransferHistory(work: work) }
        }
        .navigationTitle("备份健康报告")
        .galleryOLEDBackground()
        .task {
            if !busy && work.serverStatus == nil { await work.testConnection(endpoint: endpoint, token: token) }
            if work.serverStatus?.devicesSupported == true { await loadDevices() }
        }
        .confirmationDialog("撤销这台设备的备份权限？", isPresented: Binding(get: { revoking != nil }, set: { if !$0 { revoking = nil } }), presenting: revoking) { pending in
            Button("撤销 \(pending.device.model) · \(pending.device.id.suffix(6))", role: .destructive) {
                Task { await loadDevices(revoke: pending) }
            }
        } message: { _ in
            Text("撤销后无法用原配对续传，未完成的在线分片可能被清理。已备份的照片会保留。")
        }
    }
}
