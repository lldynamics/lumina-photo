import MapKit
import Photos
import SwiftUI

struct BatchLocationSheet: View {
    @Environment(GalleryStore.self) private var store
    @Environment(\.dismiss) private var dismiss
    let items: [GalleryItem]
    let done: (String) -> Void
    @State private var place = ""
    @State private var latitude = ""
    @State private var longitude = ""
    @State private var device = false
    @State private var nas = false
    @State private var clear = false
    @State private var confirm = false
    @State private var busy = false
    @State private var issue: String?
    @State private var completedNAS = false
    @State private var owner: UUID?
    @State private var access: UUID?

    private var point: LocationPoint? { LocationPoint(latitude, longitude) }
    private var name: String { place.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var locals: [LocalPhoto] { items.compactMap(\.local) }
    private var remotes: [RemotePhoto] { items.compactMap(\.remote) }
    private var online: Bool { store.api?.session.isReadOnly == false && store.api?.session.isLocked == false && !store.offline }
    private var valid: Bool {
        guard !busy && !completedNAS && (nas || device) else { return false }
        if nas && (!online || remotes.isEmpty || (!clear && (name.isEmpty || name.utf16.count > 256))) { return false }
        return !device || (!locals.isEmpty && store.canRead && (clear || point != nil))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section("应用范围 · \(items.count) 项") {
                    if !locals.isEmpty { Toggle("系统相册坐标 · \(locals.count) 项", isOn: $device).disabled(!store.canRead) }
                    if !remotes.isEmpty {
                        Toggle("NAS 地点名称 · \(remotes.count) 项", isOn: $nas).disabled(!online)
                        if !online { Text("连接有写入权限的 NAS 后可编辑地点名称。").font(.footnote) }
                    }
                    Toggle("移除所选地点信息", isOn: $clear)
                }
                if !clear {
                    if device {
                        Section {
                            MapReader { proxy in
                                Map {
                                    if let point {
                                        Marker("新地点", coordinate: CLLocationCoordinate2D(latitude: point.latitude, longitude: point.longitude))
                                    }
                                }.frame(height: 204)
                                .accessibilityElement()
                                .accessibilityLabel("选择拍摄地点地图")
                                .accessibilityValue(point.map { String(format: "纬度 %.4f，经度 %.4f", $0.latitude, $0.longitude) } ?? "未选择坐标")
                                .accessibilityHint("轻点地图设置坐标，或在下方文本框直接输入经纬度")
                                .onTapGesture { position in
                                    guard let c = proxy.convert(position, from: .local) else { return }
                                    latitude = String(format: "%.6f", c.latitude)
                                    longitude = String(format: "%.6f", c.longitude)
                                    if nas && name.isEmpty { place = CityIndex.lookup(c.latitude, c.longitude) ?? "" }
                                }
                            }
                            TextField("纬度 −90 至 90", text: $latitude).keyboardType(.numbersAndPunctuation)
                            TextField("经度 −180 至 180", text: $longitude).keyboardType(.numbersAndPunctuation)
                        } header: { Text("轻点地图或输入坐标") }
                    }
                    if nas { TextField("NAS 地点名称，如 杭州 · 西湖", text: $place) }
                }
                Section {
                    Text("本机更新系统照片库的位置。NAS 仅更改相册地点名称，保留原始文件和原有 GPS 坐标。")
                    if let issue { Text(issue).foregroundStyle(.red) }
                    if busy { ProgressView("正在核对并更新地点…") }
                }.font(.footnote)
            }
            .disabled(busy || completedNAS)
            .navigationTitle("批量编辑地点").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button(completedNAS ? "关闭" : "取消") { dismiss() }.disabled(busy) }
                ToolbarItem(placement: .confirmationAction) { Button("预览") { confirm = true }.disabled(!valid) }
            }
            .confirmationDialog(clear ? "确认移除地点信息？" : "确认更新地点？", isPresented: $confirm, titleVisibility: .visible) {
                Button(clear ? "移除地点" : "应用更改", role: clear ? .destructive : nil) { Task { await save() } }
                Button("取消", role: .cancel) {}
            } message: {
                Text([device ? "本机 \(locals.count) 项" + (clear ? "清除坐标" : "设为 \(latitude), \(longitude)") : "",
                      nas ? "NAS \(remotes.count) 项" + (clear ? "清除地点名称" : "设为「\(name)」") : ""]
                    .filter { !$0.isEmpty }.joined(separator: "\n"))
            }
            .onAppear {
                owner = store.visibleScope
                access = store.api?.unlockEpoch
                nas = !remotes.isEmpty && online
                device = !nas && !locals.isEmpty && store.canRead
            }
            .onChange(of: store.visibleScope) { _, _ in dismiss() }
            .onChange(of: store.api?.unlockEpoch) { dismiss() }
            .interactiveDismissDisabled(busy)
        }
    }

    private func save() async {
        guard valid, owner == store.visibleScope, access == store.api?.unlockEpoch else { return }
        busy = true; issue = nil
        defer { busy = false }
        let api = store.api
        let local = device ? locals : [], remote = nas ? remotes : []
        let position = clear ? nil : point
        let location = clear ? nil : name
        do {
            if !remote.isEmpty {
                if !local.isEmpty { _ = try BatchAssets.checked(local) }
                guard let api, owner == api.session.scope, online else { throw GalleryError.expired }
                let pages = try await api.checkMetadataTargets(remote)
                guard api.matchesAccess(store.api), online else { throw GalleryError.expired }
                try await api.batchDate(BatchDatePayload(mediaIds: remote.map(\.id), mode: "keep", locationName: .some(location),
                                                        expectedEditPages: pages))
                completedNAS = true
            }
            if !local.isEmpty {
                guard owner == store.visibleScope, api?.matchesAccess(store.api) != false,
                      !completedNAS || online else { throw GalleryError.expired }
                try Task.checkCancellation()
                let assets = try BatchAssets.checked(local)
                try await PHPhotoLibrary.shared().performChanges {
                    let target = position.map { CLLocation(latitude: $0.latitude, longitude: $0.longitude) }
                    assets.enumerateObjects { asset, _, _ in PHAssetChangeRequest(for: asset).location = target }
                }
                store.scheduleRefresh(work: TransferAutomation.shared.work)
            }
            guard owner == store.visibleScope, api?.matchesAccess(store.api) != false else { return }
            if completedNAS { await store.refreshRemote() }
            guard owner == store.visibleScope, api?.matchesAccess(store.api) != false else { return }
            done("已更新地点 · 本机 \(local.count) 项，NAS \(remote.count) 项")
            dismiss()
        } catch {
            issue = (completedNAS ? "NAS 地点已保存，本机未更新。请关闭后只选择本机重试。" : "") + error.localizedDescription
            if completedNAS, api?.matchesAccess(store.api) == true { await store.refreshRemote() }
            if let api { await store.handle(error, scope: api.session.scope) }
        }
    }
}

enum BatchAssets {
    static func checked(_ photos: [LocalPhoto]) throws -> PHFetchResult<PHAsset> {
        let ids = photos.map(\.id)
        guard !ids.isEmpty, Set(ids).count == ids.count else { throw GalleryError.mismatch }
        let fetched = PHAsset.fetchAssets(withLocalIdentifiers: ids, options: nil)
        guard fetched.count == ids.count else { throw TransferError.permission }
        let lookup = Dictionary(uniqueKeysWithValues: photos.map { ($0.id,$0) })
        for index in 0..<fetched.count {
            let asset = fetched.object(at: index)
            guard let photo = lookup[asset.localIdentifier], let stamp = photo.modified,
                  asset.canPerform(.properties), !asset.isHidden,
                  asset.modificationDate?.timeIntervalSince1970 == stamp else { throw GalleryError.mismatch }
        }
        return fetched
    }
}
