import SwiftUI
import PhotosUI
import Photos

struct UploadSelectionSection: View {
    @Environment(\.openURL) private var openURL
    @ObservedObject var work: UploadModel
    @Binding var mode: SelectionMode
    @Binding var exclusions: BackupPlanSettings
    @Binding var selection: [PhotosPickerItem]
    let automaticSetup: Bool
    let selectionSummary: String?
    let chooseAlbums: () -> Void

    var body: some View {
        let selectedCount = selection.count
        return Section("上传范围") {
            Picker("选择方式", selection: $mode) {
                ForEach(SelectionMode.allCases.filter { !automaticSetup || $0 != .manual }) { item in
                    Text(item.displayTitle).tag(item)
                }
            }.pickerStyle(.segmented).disabled(work.running)

            if mode == .allLibrary {
                HStack {
                    Label("整个照片图库（全部相册）", systemImage: "photo.stack")
                    Spacer()
                    if work.refreshingCounts {
                        ProgressView()
                    } else if work.authStatus == .notDetermined {
                        Text("待授权").foregroundStyle(.secondary)
                    } else {
                        Text("\(work.allLibraryCount) 项").foregroundStyle(.secondary)
                    }
                }
                Button {
                    Task { await work.refreshLibrary(requestAccess: true) }
                } label: {
                    if work.authStatus == .notDetermined {
                        Label("允许访问照片并统计数量", systemImage: "photo.badge.checkmark")
                    } else {
                        Label("刷新图库统计", systemImage: "arrow.clockwise")
                    }
                }.disabled(work.running || work.loadingLibrary)
            } else if mode == .albums {
                Button {
                    chooseAlbums()
                    Task { await work.refreshLibrary(requestAccess: true) }
                } label: {
                    HStack {
                        Label("选择相册", systemImage: "rectangle.stack")
                        Spacer()
                        if work.refreshingCounts || work.countingAlbums {
                            ProgressView()
                        } else {
                            Text(work.authStatus == .notDetermined
                                 ? "点击授权并选择"
                                 : work.selectedAlbumIDs.isEmpty
                                 ? "未选择（共 \(work.albums.count) 个相册）"
                                 : "已选 \(work.selectedAlbumIDs.count) 个 · \(work.selectedAlbumsAssetCount) 项")
                                .foregroundStyle(Color(uiColor: .secondaryLabel))
                        }
                    }
                }.disabled(work.running)
                HStack {
                    Button(work.albums.isEmpty || work.selectedAlbumIDs.count < work.albums.count ? "一键全选所有相册" : "取消全选相册") {
                        if work.albums.isEmpty {
                            Task { await work.refreshLibrary(requestAccess: true, selectAll: true) }
                        } else if work.selectedAlbumIDs.count < work.albums.count {
                            work.selectAllAlbums()
                        } else {
                            work.clearAlbumSelection()
                        }
                    }.disabled(work.running || work.refreshingCounts)
                    Spacer()
                    if !work.selectedAlbumIDs.isEmpty {
                        Text("自动去重").font(.footnote).foregroundStyle(.secondary)
                    }
                }
            } else {
                PhotosPicker(selection: $selection, maxSelectionCount: nil, matching: .any(of: [.images, .videos]), photoLibrary: .shared()) {
                    Label("选择照片或视频（\(selectedCount)）", systemImage: "photo.on.rectangle")
                }.disabled(work.running)
                if let selectionSummary { Text(selectionSummary).font(.footnote) }
            }

            if mode != .manual {
                Picker("媒体类型", selection: $work.mediaKindFilter) {
                    ForEach(MediaKindFilter.allCases) { k in Text(k.displayTitle).tag(k) }
                }
                Picker("拍摄时间", selection: $work.dateRangeFilter) {
                    ForEach(DateRangeFilter.allCases) { r in Text(r.displayTitle).tag(r) }
                }
            }

            if !automaticSetup { Toggle("仅传增量（跳过本机已同步项）", isOn: $work.incrementalOnly) }
            Toggle("允许从 iCloud 拉取原件（仅 Wi-Fi）", isOn: $work.allowICloudDownload)

            Toggle("排除实况照片", isOn: Binding(get: { exclusions.omitLive == true }, set: { exclusions.omitLive = $0 }))
            Toggle("排除截图", isOn: $exclusions.omitScreenshots).accessibilityIdentifier("backup.screenshots")
            Toggle("排除录屏", isOn: $exclusions.omitRecordings)
            Toggle("排除隐藏照片", isOn: $exclusions.omitHidden)
            if work.authStatus == .denied || work.authStatus == .restricted {
                VStack(alignment: .leading, spacing: 6) {
                    Text("未授予照片图库权限，无法读取所选原件。").font(.footnote).foregroundStyle(.red)
                    Button("前往系统设置开启权限") {
                        if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                    }.font(.footnote)
                }
            } else if work.authStatus == .limited {
                VStack(alignment: .leading, spacing: 6) {
                    Text("当前为受限访问，只能读取已授权的照片。可直接增选可访问照片或在系统设置中放开全部权限。").font(.footnote).foregroundStyle(.secondary)
                    HStack(spacing: 16) {
                        Button("选择更多可访问照片") {
                            if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first(where: { $0.activationState == .foregroundActive }),
                               let root = scene.keyWindow?.rootViewController {
                                var presenter = root
                                while let presented = presenter.presentedViewController { presenter = presented }
                                guard !presenter.isBeingDismissed else { return }
                                PHPhotoLibrary.shared().presentLimitedLibraryPicker(from: presenter) { @Sendable [work] _ in
                                    Task { @MainActor in
                                        work.preflight = nil
                                        await work.refreshLibrary(requestAccess: false)
                                    }
                                }
                            }
                        }.font(.footnote)
                        Button("前往系统设置") {
                            if let url = URL(string: UIApplication.openSettingsURLString) { openURL(url) }
                        }.font(.footnote)
                    }
                }
            }
        }
    }
}
