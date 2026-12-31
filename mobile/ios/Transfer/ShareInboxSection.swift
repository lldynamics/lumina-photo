import SwiftUI
import UniformTypeIdentifiers

// Kept by TransferView so navigating away during a check never loses the
// selected subset, a pending confirmation or the running upload's progress.
struct ShareInboxReview {
    var feedback: String?
    var shareUpload: ShareUpload?
    var shareDiscard: ShareCopy?
    var shareBatchDiscard: [ShareCopy]?
    var shareProgress: (done: Int, total: Int, name: String)?
    var excludedShares = Set<URL>()
}

struct ShareInboxSection: View {
    @ObservedObject var manager: TransferAutomation
    @ObservedObject var work: UploadModel
    @Binding var review: ShareInboxReview
    let clientTitle: String
    let hasEndpoint: Bool
    let busy: Bool
    let useClient: ((NASClient) -> Void) -> Void

    var body: some View {
        let files = manager.pendingShares
        let selected = files.filter { !review.excludedShares.contains($0) }
        let selectedBytes = selected.reduce(Int64(0)) { sum, url in
            let size = (try? url.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0
            return sum + Int64(max(0, size))
        }
        return Section {
            if manager.shareBusy {
                VStack(alignment: .leading, spacing: 6) {
                    if let progress = review.shareProgress, progress.total > 0 {
                        ProgressView(value: Double(progress.done), total: Double(progress.total)) {
                            HStack {
                                Text("正在上传分享副本 \(progress.done)/\(progress.total)").monospacedDigit()
                                Spacer()
                                Text(Double(progress.done) / Double(progress.total), format: .percent.precision(.fractionLength(0)))
                                    .font(.caption).foregroundStyle(.secondary).monospacedDigit()
                            }
                        }.tint(.teal)
                        if !progress.name.isEmpty {
                            Text(progress.name).font(.caption).foregroundStyle(.secondary).lineLimit(1)
                        }
                    } else {
                        ProgressView("正在核验分享副本…")
                    }
                }
                .padding(.vertical, 4)
            }
            ForEach(files, id: \.self) { file in
                let isSelected = !review.excludedShares.contains(file)
                let fileBytes = Int64((try? file.resourceValues(forKeys: [.fileSizeKey]).fileSize) ?? 0)
                let isMovie = UTType(filenameExtension: file.pathExtension)?.conforms(to: .movie) == true
                HStack(spacing: 10) {
                    Button {
                        if !review.excludedShares.insert(file).inserted { review.excludedShares.remove(file) }
                    } label: {
                        HStack(spacing: 10) {
                            Image(systemName: isSelected ? "checkmark.circle.fill" : "circle")
                                .font(.title3)
                                .foregroundStyle(isSelected ? Color.teal : Color.secondary)
                            ShareCopyThumbnail(url: file)
                            VStack(alignment: .leading, spacing: 3) {
                                Text(file.lastPathComponent)
                                    .font(.subheadline.weight(.medium))
                                    .foregroundStyle(.primary)
                                    .lineLimit(1)
                                HStack(spacing: 6) {
                                    Text(isMovie ? "视频" : "照片")
                                    if fileBytes > 0 {
                                        Text("· " + formatByteSize(fileBytes)).monospacedDigit()
                                    }
                                }
                                .font(.caption)
                                .foregroundStyle(.secondary)
                            }
                        }
                        .contentShape(Rectangle())
                    }
                    .accessibilityValue(isSelected ? "已选择" : "未选择")
                    Spacer(minLength: 4)
                    Button(role: .destructive) {
                        do { review.shareDiscard = try ShareCopy(file) }
                        catch { manager.refreshShares(); review.feedback = error.localizedDescription }
                    } label: {
                        Image(systemName: "trash").frame(width: 44, height: 44).contentShape(Rectangle())
                    }
                    .accessibilityLabel("丢弃暂存副本 " + file.lastPathComponent)
                }.buttonStyle(.borderless).disabled(busy)
            }
            HStack(spacing: 12) {
                Button(selected.isEmpty ? "全选" : "取消全选") {
                    review.excludedShares = selected.isEmpty ? [] : Set(files)
                }.disabled(busy)
                Spacer()
                if !selected.isEmpty {
                    Button("丢弃已选", role: .destructive) {
                        let copies = selected.compactMap { try? ShareCopy($0) }
                        if copies.count != selected.count {
                            manager.refreshShares()
                            review.feedback = String(localized: "暂存副本已变化，请重新选择。")
                        }
                        else { review.shareBatchDiscard = copies }
                    }.disabled(busy)
                }
            }.buttonStyle(.borderless)
            Button {
                review.feedback = nil
                useClient { client in
                    Task {
                        do { review.shareUpload = try await manager.prepareShares(selected, client: client) }
                        catch { manager.refreshShares(); review.feedback = TransferRules.connectionError(error) }
                    }
                }
            } label: {
                HStack {
                    Label("核对并上传 \(selected.count) 项到 \(clientTitle)", systemImage: "icloud.and.arrow.up")
                    Spacer()
                    if selectedBytes > 0 {
                        Text(formatByteSize(selectedBytes)).font(.caption).monospacedDigit().foregroundStyle(.secondary)
                    }
                }
            }.disabled(busy || !hasEndpoint || selected.isEmpty)
        } header: {
            Text("系统分享待确认 · \(files.count) 项")
        } footer: {
            Text("失败的副本会留在这里，可重新选择上传。丢弃副本不影响系统照片原件，分享副本不授予清理资格。")
        }
        .onChange(of: files) { _, current in review.excludedShares.formIntersection(current) }
        .confirmationDialog("丢弃暂存副本？", isPresented: Binding(get: { review.shareDiscard != nil },
            set: { if !$0 { review.shareDiscard = nil } }), titleVisibility: .visible, presenting: review.shareDiscard) { copy in
            Button("丢弃副本", role: .destructive) {
                manager.discardShares([copy])
                review.feedback = work.message
            }
        } message: { copy in Text("仅移除「\(copy.id.lastPathComponent)」的暂存副本，保留系统原件。") }
        .confirmationDialog("丢弃已选的 \(review.shareBatchDiscard?.count ?? 0) 项暂存副本？",
            isPresented: Binding(get: { review.shareBatchDiscard != nil }, set: { if !$0 { review.shareBatchDiscard = nil } }),
            titleVisibility: .visible, presenting: review.shareBatchDiscard) { copies in
            Button("丢弃 \(copies.count) 项副本", role: .destructive) {
                _ = manager.discardShares(copies)
                review.feedback = work.message
                review.shareBatchDiscard = nil
            }
        } message: { _ in Text("仅移除共享收件箱中的暂存副本，系统照片原件保持不变。") }
        .sheet(item: $review.shareUpload) { batch in
            let totalBytes = batch.copies.reduce(Int64(0)) { $0 + Int64($1.bytes) }
            NavigationStack {
                List {
                    Section("接收端") {
                        LabeledContent("目标", value: URL(string: batch.client.canonicalEndpoint)?.host ?? batch.client.canonicalEndpoint)
                        if batch.client.base.absoluteString != batch.client.canonicalEndpoint {
                            LabeledContent("当前线路", value: batch.client.base.absoluteString)
                        }
                        LabeledContent("总计", value: "\(batch.copies.count) 项 · \(formatByteSize(totalBytes))")
                    }
                    Section("将上传 \(batch.copies.count) 项 · 保留系统原件") {
                        ForEach(batch.copies) { copy in
                            HStack(spacing: 10) {
                                ShareCopyThumbnail(url: copy.id)
                                VStack(alignment: .leading, spacing: 3) {
                                    Text(copy.id.lastPathComponent).lineLimit(1)
                                    Text(Int64(copy.bytes), format: .byteCount(style: .file))
                                        .font(.caption).foregroundStyle(.secondary)
                                }
                            }
                        }
                    }
                }.navigationTitle("确认分享副本").navigationBarTitleDisplayMode(.inline)
                .toolbar {
                    ToolbarItem(placement: .cancellationAction) { Button("取消") { review.shareUpload = nil } }
                    ToolbarItem(placement: .confirmationAction) {
                        Button("确认上传") {
                            review.shareUpload = nil
                            review.shareProgress = (0, batch.copies.count, "")
                            Task {
                                await manager.sendShares(batch) { done, total, name in
                                    review.shareProgress = (done, total, name)
                                }
                                review.shareProgress = nil
                                review.feedback = work.message
                            }
                        }.disabled(busy)
                    }
                }
            }
        }
    }
}
