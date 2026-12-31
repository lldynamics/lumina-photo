import SwiftUI

// MARK: - 移动 NAS 文件夹（支持跨目录与跨图库，自动同步轮换后的解锁 Cookie）

struct FolderMoveSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let folder: AlbumLink
    var onSuccess: (String) -> Void

    @State private var selectedID: String = ""
    @State private var busy = false
    @State private var errorMsg: String?

    private var sourceLibraryId: Int { folder.filter["libraryId"].flatMap(Int.init) ?? 0 }
    private var sourcePath: String { folder.filter["folderPath"] ?? "" }

    private var destinations: [AlbumLink] {
        store.folders.filter { candidate in
            guard !candidate.locked, let targetLib = candidate.filter["libraryId"].flatMap(Int.init) else { return false }
            let targetPath = candidate.filter["folderPath"] ?? ""
            return NASFolderPathRules.canMoveFolder(
                sourceLibraryId: sourceLibraryId,
                sourcePath: sourcePath,
                targetLibraryId: targetLib,
                targetParentPath: targetPath
            )
        }
    }

    var body: some View {
        NavigationStack {
            List {
                Section("源文件夹") {
                    Label(sourcePath.isEmpty ? folder.title : sourcePath, systemImage: "folder.fill")
                }
                Section("选择目标父目录") {
                    if destinations.isEmpty {
                        Text("暂无可移动的目标目录（不能移动到自身、子目录或当前父目录）。")
                            .font(.footnote).foregroundStyle(.secondary)
                    } else {
                        ForEach(destinations) { target in
                            let path = target.filter["folderPath"] ?? ""
                            Button {
                                selectedID = target.id
                            } label: {
                                HStack(spacing: 10) {
                                    Image(systemName: path.isEmpty ? "externaldrive" : "folder")
                                        .foregroundStyle(selectedID == target.id ? Color.accentColor : .secondary)
                                    VStack(alignment: .leading, spacing: 2) {
                                        Text(target.title).foregroundStyle(.primary)
                                        Text(path.isEmpty ? "图库根目录" : path)
                                            .font(.caption).foregroundStyle(.secondary)
                                    }
                                    Spacer()
                                    if selectedID == target.id {
                                        Image(systemName: "checkmark.circle.fill").foregroundStyle(.tint)
                                    }
                                }
                            }
                            .buttonStyle(.plain)
                        }
                    }
                }
                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("移动文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("移动") { Task { await apply() } }
                        .disabled(busy || selectedID.isEmpty)
                }
            }
            .onAppear {
                if selectedID.isEmpty, let first = destinations.first { selectedID = first.id }
            }
        }
    }

    private func apply() async {
        guard let api = store.api,
              let target = destinations.first(where: { $0.id == selectedID }),
              let targetLib = target.filter["libraryId"].flatMap(Int.init) else { return }
        let targetParent = target.filter["folderPath"] ?? ""
        busy = true; errorMsg = nil
        defer { busy = false }
        do {
            if let rotated = try await api.moveFolder(
                libraryId: sourceLibraryId,
                folderPath: sourcePath,
                targetLibraryId: targetLib,
                targetParentPath: targetParent
            ) {
                guard store.applyFolderUnlockCookie(rotated.isEmpty ? nil : rotated, from: api) else { return }
            } else if !api.matchesAccess(store.api) { return }
            let applied = store.api
            await store.refreshRemote()
            guard applied?.matchesAccess(store.api) == true else { return }
            onSuccess("已将「\(folder.title)」移动到「\(target.title)」")
            dismiss()
        } catch {
            guard api.matchesAccess(store.api) else { return }
            errorMsg = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}

// MARK: - 删除 NAS 文件夹（空目录安全删除 / 连同内容移入回收站后删除）

struct FolderDeleteSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let folder: AlbumLink
    var onSuccess: (String) -> Void

    @State private var trashContents = false
    @State private var confirmDelete = false
    @State private var plan: NASFolderDeletionPlan?
    @State private var originalAPI: GalleryAPI?
    @State private var checking = false
    @State private var busy = false
    @State private var errorMsg: String?

    private var libraryId: Int { folder.filter["libraryId"].flatMap(Int.init) ?? 0 }
    private var folderPath: String { folder.filter["folderPath"] ?? "" }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标文件夹") {
                    LabeledContent("目录名称", value: folder.title)
                    if !folderPath.isEmpty {
                        LabeledContent("目录路径", value: folderPath)
                    }
                    if checking {
                        ProgressView("正在核对目录及子目录…")
                    } else if let plan {
                        LabeledContent("包含项目", value: String(localized: "\(plan.count) 项"))
                    }
                }

                if let plan, plan.count > 0 {
                    Section {
                        Toggle("将目录及子目录内的项目移入 NAS 回收站", isOn: $trashContents)
                            .disabled(busy)
                    } footer: {
                        Text("可以在 NAS 回收站恢复。若文件夹内还有其他文件，目录会保留。")
                    }
                }

                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                        Button("重新核对") { Task { await preview() } }.disabled(checking || busy)
                    }
                }

                Section {
                    Button(role: .destructive) {
                        confirmDelete = true
                    } label: {
                        HStack {
                            Spacer()
                            if busy { ProgressView() } else { Text("删除此文件夹") }
                            Spacer()
                        }
                    }
                    .disabled(busy || checking || plan == nil || (plan?.count ?? 0) > 0 && !trashContents)
                }
            }
            .navigationTitle("删除文件夹")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
            }
            .alert("确认删除「\(folder.title)」？", isPresented: $confirmDelete, presenting: plan) { reviewed in
                Button("取消", role: .cancel) {}
                Button("确认删除", role: .destructive) { Task { await apply(reviewed) } }
            } message: { reviewed in
                if reviewed.count > 0 {
                    Text("目录及子目录内的 \(reviewed.count) 项将移入 NAS 回收站。清单变化时会停止。")
                } else {
                    Text("仅在该目录完全为空时删除。")
                }
            }
            .interactiveDismissDisabled(busy)
            .task {
                if originalAPI == nil { originalAPI = store.api }
                await preview()
            }
        }
    }

    private func preview() async {
        guard !busy, !checking else { return }
        plan = nil
        trashContents = false
        checking = true
        errorMsg = nil
        defer { checking = false }
        do {
            guard let api = originalAPI, api.matchesAccess(store.api) else { throw RemovalFailure.account }
            guard !store.offline else { throw RemovalFailure.offline }
            let result = try await api.previewFolderDeletion(libraryId: libraryId, folderPath: folderPath)
            try Task.checkCancellation()
            guard api.matchesAccess(store.api) else { throw RemovalFailure.account }
            plan = result
        } catch {
            errorMsg = error.localizedDescription
            if let api = originalAPI, api.matchesAccess(store.api) { await store.handle(error, scope: api.session.scope) }
        }
    }

    private func apply(_ reviewed: NASFolderDeletionPlan) async {
        guard !busy, reviewed.planId == plan?.planId else { return }
        plan = nil
        busy = true; errorMsg = nil
        defer { busy = false }
        do {
            guard let api = originalAPI, api.matchesAccess(store.api) else { throw RemovalFailure.account }
            guard !store.offline else { throw RemovalFailure.offline }
            let res = try await api.deleteFolder(reviewed, trashContents: trashContents)
            guard api.matchesAccess(store.api) else { throw RemovalFailure.account }
            let trashed = res.effectiveTrashedCount
            if trashed > 0 {
                store.changeGeneration += 1
                store.studioGeneration += 1
            }
            await store.refreshRemote()
            guard api.matchesAccess(store.api) else { return }
            if res.removedDir == true {
                onSuccess(trashed > 0
                          ? String(localized: "已删除目录「\(folder.title)」，\(trashed) 项已移入回收站")
                          : String(localized: "已删除空目录「\(folder.title)」"))
            } else {
                onSuccess(trashed > 0
                          ? String(localized: "\(trashed) 项已移入回收站，磁盘上的目录已保留")
                          : String(localized: "目录内仍有文件，已保留目录和文件"))
            }
            dismiss()
        } catch {
            errorMsg = error.localizedDescription
            if let api = originalAPI, api.matchesAccess(store.api) { await store.handle(error, scope: api.session.scope) }
        }
    }
}

// MARK: - 管理员配置相册访问锁与显示范围（PUT /api/folder-privacy/rule）

struct FolderPrivacyRuleSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss

    let libraryId: Int
    let folderPath: String
    let title: String
    let existingRule: NASFolderPrivacyRule?
    var onSaved: (String, [NASFolderPrivacyRule]) -> Void

    private enum LockChoice: String, CaseIterable, Identifiable {
        case keep = "保持现状"
        case set = "启用访问锁"
        case change = "修改密码"
        case remove = "移除访问锁"
        var id: String { rawValue }
    }

    @State private var loadedRule: NASFolderPrivacyRule?
    @State private var exclusionScope: NASFolderExclusionScope = .none
    @State private var lockChoice: LockChoice = .keep
    @State private var currentPasscode = ""
    @State private var newPasscode = ""
    @State private var confirmPasscode = ""
    @State private var forceAdminReset = false
    @State private var loadingRule = true
    @State private var loadedAccess: GalleryAPI?
    @State private var loadFailed = false
    @State private var busy = false
    @State private var errorMsg: String?

    private var activeRule: NASFolderPrivacyRule? { loadedAccess == nil ? existingRule : loadedRule }
    private var currentlyLocked: Bool { activeRule?.isLocked == true }

    private var availableLockChoices: [LockChoice] {
        currentlyLocked ? [.keep, .change, .remove] : [.keep, .set]
    }

    private var canSubmit: Bool {
        if busy || loadingRule || loadedAccess?.matchesAccess(store.api) != true { return false }
        switch lockChoice {
        case .keep:
            return exclusionScope != (activeRule?.exclusionScope ?? .none)
        case .set:
            let pw = newPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
            return pw.count >= 4 && pw == confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
        case .change:
            let pw = newPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
            let needCurrent = !forceAdminReset
            return pw.count >= 4
                && pw == confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines)
                && (!needCurrent || !currentPasscode.isEmpty)
        case .remove:
            return forceAdminReset || !currentPasscode.isEmpty
        }
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("目标文件夹") {
                    LabeledContent("目录", value: title)
                    if loadingRule {
                        ProgressView("正在读取当前隐私规则…")
                    } else if loadFailed {
                        Button("重新读取隐私规则") { Task { await loadRule() } }
                    } else {
                        LabeledContent("相册访问锁", value: currentlyLocked ? (activeRule?.isUnlocked == true ? "当前会话已解锁" : "已上锁") : "未启用")
                    }
                }

                Section {
                    Picker("显示范围", selection: $exclusionScope) {
                        ForEach(NASFolderExclusionScope.allCases) { scope in
                            Text(scope.title).tag(scope)
                        }
                    }
                    .pickerStyle(.inline)
                } header: {
                    Text("照片墙与全站可见性")
                } footer: {
                    Text(exclusionScope.detail)
                }

                Section {
                    Picker("密码操作", selection: $lockChoice) {
                        ForEach(availableLockChoices) { choice in
                            Text(choice.rawValue).tag(choice)
                        }
                    }
                    .pickerStyle(.segmented)

                    if lockChoice == .change || lockChoice == .remove {
                        Toggle("管理员免原密码强制重置", isOn: $forceAdminReset)
                        if !forceAdminReset {
                            SecureField("输入原文件夹密码", text: $currentPasscode)
                                .textContentType(.password)
                        }
                    }
                    if lockChoice == .set || lockChoice == .change {
                        SecureField("设置新密码（至少 4 位）", text: $newPasscode)
                            .textContentType(.newPassword)
                        SecureField("再次输入新密码", text: $confirmPasscode)
                            .textContentType(.newPassword)
                        if !confirmPasscode.isEmpty && newPasscode.trimmingCharacters(in: .whitespacesAndNewlines) != confirmPasscode.trimmingCharacters(in: .whitespacesAndNewlines) {
                            Text("两次输入的新密码不一致").font(.caption).foregroundStyle(.red)
                        }
                    }
                } header: {
                    Text("文件夹访问密码")
                } footer: {
                    Text("启用后，在相册内打开此目录需输入口令。NAS 磁盘原文件保持原样，不会被加密。修改或移除访问锁会立即重置解锁状态。")
                }

                if let errorMsg {
                    Section {
                        Text(errorMsg).font(.footnote).foregroundStyle(.red)
                    }
                }
            }
            .navigationTitle("隐私与隐藏设置")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("取消") { dismiss() }.disabled(busy)
                }
                ToolbarItem(placement: .confirmationAction) {
                    Button("保存") { Task { await save() } }
                        .disabled(!canSubmit)
                }
            }
            .task(id: store.api?.unlockEpoch) { if !busy { await loadRule() } }
        }
    }

    private func loadRule() async {
        guard let api = store.api else { return }
        loadedAccess = nil
        loadingRule = true
        loadFailed = false
        errorMsg = nil
        defer { if api.matchesAccess(store.api) { loadingRule = false } }
        do {
            let rules = try await api.fetchFolderPrivacyRules()
            guard api.matchesAccess(store.api), !Task.isCancelled else { return }
            loadedRule = rules.first { $0.libraryId == libraryId && $0.folderPath == folderPath }
            exclusionScope = loadedRule?.exclusionScope ?? .none
            lockChoice = .keep
            currentPasscode = ""; newPasscode = ""; confirmPasscode = ""
            forceAdminReset = false
            loadedAccess = api
        } catch {
            guard api.matchesAccess(store.api), !Task.isCancelled else { return }
            loadFailed = true
            errorMsg = "无法读取隐私规则，请重试。"
            await store.handle(error, scope: api.session.scope)
        }
    }

    private func save() async {
        guard canSubmit, let api = store.api else { return }
        busy = true; errorMsg = nil
        defer { busy = false }

        let action: NASFolderLockAction? = switch lockChoice {
        case .keep: nil
        case .set: .set
        case .change: .change
        case .remove: .remove
        }

        let patch = NASFolderPrivacyPatch(
            libraryId: libraryId,
            folderPath: folderPath,
            exclusionScope: exclusionScope == (activeRule?.exclusionScope ?? .none) ? nil : exclusionScope,
            lockAction: action,
            currentPasscode: (action == .change || action == .remove) && !forceAdminReset ? currentPasscode : nil,
            newPasscode: (action == .set || action == .change) ? newPasscode.trimmingCharacters(in: .whitespacesAndNewlines) : nil,
            forceAdminReset: (action == .change || action == .remove) && forceAdminReset ? true : nil
        )

        do {
            let result = try await api.updateFolderPrivacyRule(patch)
            let restricted = action == .set || action == .change || patch.exclusionScope == .global || patch.exclusionScope == .allPhotos
            guard store.applyFolderUnlockCookie(result.unlockCookie, from: api, privacyChanged: restricted) else { return }
            let applied = store.api
            await store.refreshRemote()
            guard applied?.matchesAccess(store.api) == true else { return }
            let summary: String = switch lockChoice {
            case .set: "已为「\(title)」启用密码保护"
            case .change: "已更新「\(title)」的文件夹密码"
            case .remove: "已解除「\(title)」的密码保护"
            case .keep: "已更新「\(title)」的显示范围设置"
            }
            onSaved(summary, result.rules)
            dismiss()
        } catch {
            guard api.matchesAccess(store.api) else { return }
            errorMsg = error.localizedDescription
            await store.handle(error, scope: api.session.scope)
        }
    }
}
