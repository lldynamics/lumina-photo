import SwiftUI

extension View {
    func removalSheet(_ plan: Binding<RemovalPlan?>, onRemoved: ((Set<String>) -> Void)? = nil, onChange: @escaping () -> Void) -> some View {
        modifier(RemovalPresenter(plan: plan, onRemoved: onRemoved, onChange: onChange))
    }
}

private struct RemovalPresenter: ViewModifier {
    @Binding var plan: RemovalPlan?
    let onRemoved: ((Set<String>) -> Void)?
    let onChange: () -> Void
    @State private var changed = false

    func body(content: Content) -> some View {
        content.sheet(item: $plan, onDismiss: {
            if changed { changed = false; onChange() }
        }) { value in
            DeletionSheet(plan: value) { removed in
                changed = true
                onRemoved?(removed)
            }
        }
    }
}

private struct DeletionSheet: View {
    @Environment(GalleryStore.self) private var store
    @EnvironmentObject private var work: UploadModel
    @Environment(\.dismiss) private var dismiss
    let plan: RemovalPlan
    let onChange: (Set<String>) -> Void
    @State private var prepared: RemovalPlan?
    @State private var preparing: RemovalScope?
    @State private var preparationError: String?
    @State private var pending: RemovalScope?
    @State private var running: RemovalScope?
    @State private var result: RemovalResult?

    private var deviceProblem: String? {
        if !store.canRead { return RemovalFailure.unavailable.localizedDescription }
        if plan.device.contains(where: { work.libraryQueue[$0.id] == .active || work.workers[$0.id] != nil }) {
            return RemovalFailure.uploading.localizedDescription
        }
        return nil
    }

    private var nasProblem: String? {
        guard let session = plan.session, store.api?.session == session,
              session.expires > Date() else { return RemovalFailure.account.localizedDescription }
        if !session.canManageTrash { return RemovalFailure.readOnly.localizedDescription }
        if store.offline { return RemovalFailure.offline.localizedDescription }
        return nil
    }

    private func unavailable(_ choice: RemovalScope) -> Bool {
        preparing != nil || store.changingPhotos || (choice.includesDevice && deviceProblem != nil) || (choice.includesNAS && nasProblem != nil)
    }

    var body: some View {
        NavigationStack {
            List {
                if let result {
                    outcome(result)
                } else if let running {
                    Section {
                        ProgressView(running.includesNAS ? String(localized: "正在核对 NAS 和处理所选原件…") : String(localized: "正在核对系统照片图库…"))
                        if running.includesDevice {
                            Text("请在系统提示中确认或取消删除。").font(.footnote).foregroundStyle(.secondary)
                        }
                    }
                } else {
                    selection
                    choices
                    recovery
                }
            }
            .navigationTitle(result == nil ? String(localized: "删除所选项目") : String(localized: "处理结果"))
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button(result == nil ? String(localized: "取消") : String(localized: "完成")) { dismiss() }
                        .disabled(running != nil || store.changingPhotos)
                }
            }
            .alert("确认删除？", isPresented: Binding(get: { pending != nil }, set: { if !$0 { pending = nil } }),
                   presenting: pending) { choice in
                Button("取消", role: .cancel) {}
                Button(choice.title, role: .destructive) { start(choice) }
                    .accessibilityIdentifier("removal.confirm")
            } message: { choice in
                Text(plan.warning(choice))
            }
        }
        .task(id: preparing) {
            guard let choice = preparing else { return }
            do {
                let bound = try await store.prepareNASRemoval(plan)
                try Task.checkCancellation()
                prepared = bound
                pending = choice
            } catch {
                guard !Task.isCancelled else { return }
                preparationError = error.localizedDescription
            }
            preparing = nil
        }
        .interactiveDismissDisabled(running != nil || store.changingPhotos)
    }

    private var selection: some View {
        Section {
            HStack(spacing: 6) {
                ForEach(Array(plan.items.prefix(4).enumerated()), id: \.offset) { _, item in
                    GalleryImage(item: item, cover: true)
                        .frame(width: 46, height: 46).clipShape(.rect(cornerRadius: 7))
                        .accessibilityHidden(true)
                }
                if plan.items.count > 4 { Text("+\(plan.items.count - 4)").font(.caption).foregroundStyle(.secondary) }
            }
            .accessibilityElement(children: .ignore).accessibilityLabel("已选 \(plan.items.count) 项")
            VStack(alignment: .leading, spacing: 6) {
                Text("本机 \(plan.device.count) 项 · NAS \(plan.nas.count) 项").font(.headline)
                if !plan.nas.isEmpty, let session = plan.session {
                    Text("\(session.displayName) · \(session.origin.host ?? "")").font(.subheadline).foregroundStyle(.secondary)
                }
                if plan.choices.contains(.both) {
                    Text("其中 \(plan.matches) 项已匹配两端。其余项目只处理所选来源中的原件。")
                        .font(.footnote).foregroundStyle(.secondary)
                }
            }
            if plan.unverified > 0 {
                Label {
                    Text("\(plan.unverified) 项本机原件未确认有独立备份，可能是唯一副本。")
                        .fixedSize(horizontal: false, vertical: true)
                } icon: {
                    Image(systemName: "exclamationmark.triangle.fill").foregroundStyle(.orange)
                }
                .font(.subheadline.weight(.medium))
            }
            if plan.queued > 0 {
                Text("\(plan.queued) 项仍在上传队列中。删除本机原件会影响后续上传。").font(.footnote)
            }
            if plan.missing > 0 {
                Text("\(plan.missing) 项 NAS 原文件不可用，请先恢复原件或重新选择。").font(.footnote)
            }
        } header: { Text("已选 \(plan.items.count) 项") }
    }

    private var choices: some View {
        Section {
            ForEach(plan.choices) { choice in
                Button(role: .destructive) {
                    prepared = nil
                    preparationError = nil
                    if choice.includesNAS { preparing = choice } else { pending = choice }
                } label: {
                    HStack(spacing: 12) {
                        Image(systemName: choice.icon).font(.title3).frame(width: 26)
                        VStack(alignment: .leading, spacing: 4) {
                            Text(choice.title).font(.headline)
                            Text(plan.summary(choice))
                                .font(.subheadline)
                                .foregroundStyle(Color.primary.opacity(0.80))
                        }
                        .multilineTextAlignment(.leading)
                        .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 0)
                    }.padding(.vertical, 4).contentShape(Rectangle())
                }
                .accessibilityIdentifier("removal." + choice.rawValue)
                .disabled(unavailable(choice))
            }
        } header: {
            Text("选择删除范围")
        } footer: {
            VStack(alignment: .leading, spacing: 6) {
                if preparing != nil { ProgressView("确认前正在核验 NAS 原件…") }
                if let preparationError { Text(preparationError).foregroundStyle(.red) }
                if !plan.device.isEmpty, let deviceProblem { Text(deviceProblem) }
                if !plan.nas.isEmpty, let nasProblem { Text(nasProblem) }
                if store.changingPhotos { Text(RemovalFailure.busy.localizedDescription) }
            }
        }
    }

    private var recovery: some View {
        Section("删除后如何恢复") {
            if !plan.device.isEmpty {
                Label("前往系统「照片」的「最近删除」。启用 iCloud 照片时，删除也会同步到其他设备。", systemImage: "photo.stack")
            }
            if !plan.nas.isEmpty {
                Label("前往「我的」中的「回收站」恢复。变更会影响共享图库，独立保存的离线副本会保留。", systemImage: "arrow.uturn.backward.circle")
            }
        }.font(.footnote).foregroundStyle(.secondary)
    }

    @ViewBuilder private func outcome(_ result: RemovalResult) -> some View {
        Section {
            Label(result.problems.isEmpty ? String(localized: "删除已完成") : result.changed ? String(localized: "部分完成") : String(localized: "删除未完成"),
                  systemImage: result.problems.isEmpty ? "checkmark.circle.fill" : "exclamationmark.circle")
                .font(.headline).foregroundStyle(result.problems.isEmpty ? Color.green : .orange)
            Text(result.message)
            if result.sentNASRequest && plan.session == store.api?.session {
                NavigationLink { TrashView() } label: { Label("查看 NAS 回收站", systemImage: "trash") }
            }
            if !result.removedDevice.isEmpty {
                Text("如需恢复本机原件，请前往系统「照片」的「最近删除」。").font(.footnote)
            }
        }
    }

    private func start(_ choice: RemovalScope) {
        guard running == nil, result == nil, !unavailable(choice) else { return }
        guard let selection = choice.includesNAS ? prepared : plan else { return }
        running = choice
        Task {
            let report = await store.removePhotos(selection, scope: choice, work: work)
            if report.needsRefresh { onChange(report.removedDevice) }
            result = report
            running = nil
        }
    }
}
