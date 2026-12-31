import SwiftUI

struct FamilyPage: View {
  @Environment(GalleryStore.self) var store
  @State private var data: FamilyCatalog?
  @State private var title = ""
  @State private var busy = false
  @State private var error: String?
  var body: some View {
    List {
      TripDraftSection { await load() }
      if store.api == nil {
        ConnectPrompt()
      } else {
        if let error {
          Text(error).foregroundStyle(.secondary)
          Button("重试") { Task { await load() } }
        }
        if data?.canCreate == true {
          Section("新建家庭相册") {
            TextField("相册名称", text: $title)
            Button("创建相册") { Task { await load(create: true) } }.disabled(
              title.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
          }
        }
        Section {
          if busy { ProgressView() }
          ForEach(data?.albums ?? []) { album in
            NavigationLink {
              FamilyDetail(album: album)
            } label: {
              HStack(spacing: 12) {
                if let cover = store.familyCovers[album.id] ?? album.coverId {
                  NASArtwork(path: "media/\(cover)/thumb/sm")
                    .frame(width: 54, height: 54).clipShape(.rect(cornerRadius: 10))
                } else {
                  Image(systemName: "person.2.fill").frame(width: 54, height: 54)
                    .background(.teal.opacity(0.12), in: .rect(cornerRadius: 10))
                }
                VStack(alignment: .leading, spacing: 5) {
                  Text(album.name).font(.headline)
                  HStack {
                    Text("\(album.count) 项 · " + (album.role == "owner" ? "创建者" : album.role == "add" ? "可添加" : "只读"))
                      .font(.caption).foregroundStyle(.secondary)
                    if store.familyNews[album.id] != nil {
                      Text(store.familyLabels[album.id] ?? "有新动态").font(.caption2.bold()).foregroundStyle(.tint)
                        .padding(.horizontal, 7).padding(.vertical, 3).background(.teal.opacity(0.12), in: Capsule())
                    }
                  }
                }
              }
            }
          }
          if data?.albums.isEmpty == true { Text("还没有加入家庭相册").foregroundStyle(.secondary) }
        } header: {
          Text("共同收藏")
        } footer: {
          Text("成员需有同一台 NAS 的账号。共享仅整理已有照片，各自只能查看已获授权的图库内容。")
        }
      }
    }.disabled(busy).navigationTitle("家庭共享").task { await load() }.refreshable { await load() }
  }
  func load(create: Bool = false) async {
    guard let api = store.api, !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      if create {
        _ = try await api.mutate("family", ["name": title])
        title = ""
      }
      async let refresh: Void = store.refreshFamilyNews()
      let next = try await FamilyCatalog.list(api)
      await refresh
      guard !Task.isCancelled, store.visibleScope == api.session.scope else { return }
      data = next
      store.familyCovers = [:]
      for album in next.albums { store.familyCovers[album.id] = album.coverId }
    } catch GalleryError.unavailable(404) { error = "当前 NAS 尚未安装家庭相册接口。" }
    catch GalleryError.mismatch { error = "家庭相册列表已变化，请重新加载。" }
    catch {
      self.error = error.localizedDescription
      await store.handle(error, scope: api.session.scope)
    }
  }
}

struct FamilyDetail: View {
  @Environment(GalleryStore.self) var store
  @State var album: FamilyCatalog.Album
  @State private var account = ""
  @State private var role = "read"
  @State private var error: String?
  @State private var adding = false
  @State private var busy = false
  @State private var available = false
  var body: some View {
    List {
      if let error {
        Text(error).foregroundStyle(.secondary)
        Button("重新加载相册") { Task { await reload() } }
      }
      if busy { ProgressView() }
      if available {
        NavigationLink("查看照片（\(album.ids.count)）") {
          AlbumPhotos(
            link: AlbumLink(
              id: "family\(album.id)", title: album.name, count: album.ids.count,
              symbol: "person.2", ids: album.ids))
        }
        if album.annual == true {
          NavigationLink {
            FamilyYearAlbums(album: album)
          } label: { Label("家庭年度相册", systemImage: "calendar") }
          .accessibilityIdentifier("family.years")
        }
        if album.picks == true {
          NavigationLink {
            FamilyPicks(album: album)
          } label: { Label("共同选片与制作", systemImage: "checkmark.rectangle.stack") }
          .accessibilityIdentifier("family.picks")
        } else if !album.ids.isEmpty {
          Text("更新 NAS 相册服务后可使用共同选片与制作。").font(.footnote).foregroundStyle(.secondary)
        }
        if album.activity == true, !album.ids.isEmpty {
          NavigationLink {
            FamilyActivity(album: album)
          } label: { Label("成员动态", systemImage: "bubble.left.and.bubble.right") }
          NavigationLink {
            FamilyMoments(album: album)
          } label: { Label("照片互动与封面", systemImage: "heart.text.square") }
        }
        if album.role != "read" {
          Button("从 NAS 添加照片", systemImage: "plus") { adding = true }
        }
        if album.role == "owner" {
          Section("邀请成员") {
            TextField("NAS 用户名", text: $account).textInputAutocapitalization(.never)
              .autocorrectionDisabled()
            Picker("权限", selection: $role) {
              Text("只读").tag("read")
              Text("可添加").tag("add")
            }.pickerStyle(.segmented)
            Button("加入家庭相册") { update(account, role) }.disabled(
              account.trimmingCharacters(in: .whitespaces).isEmpty)
          }
          Section("成员") {
            ForEach(album.members) { m in
              Menu {
                Button("只读") { update(m.username, "read") }
                Button("可添加") { update(m.username, "add") }
                Button("移出相册", role: .destructive) { update(m.username, "remove") }
              } label: {
                LabeledContent(m.username, value: m.role == "read" ? "只读" : "可添加")
              }
            }
          }
        }
      }
    }.disabled(busy).navigationTitle(album.name)
      .task { await reload() }.refreshable { await reload() }
      .sheet(isPresented: $adding) {
        NASSelection(exclude: Set(album.ids)) { ids in Task { await reload(add: ids) } }
      }
  }
  func update(_ name: String, _ value: String) {
    Task { await reload(member: .init(username: name, role: value)) }
  }
  func reload(member: FamilyCatalog.Member? = nil, add: [Int] = []) async {
    guard let api = store.api, !busy else { return }
    busy = true
    error = nil
    defer { busy = false }
    do {
      if let member {
        _ = try await api.mutate("family/\(album.id)/member", member)
        account = ""
      }
      if !add.isEmpty { _ = try await api.mutate("family/\(album.id)/items", ["ids": add]) }
      let result = try await FamilyCatalog.list(api)
      guard store.visibleScope == api.session.scope else { return }
      guard let updated = result.albums.first(where: { $0.id == album.id }) else {
        available = false
        throw GalleryError.access
      }
      let detail = try await updated.detailed(api)
      guard !Task.isCancelled, store.visibleScope == api.session.scope else { return }
      album = detail
      store.familyCovers[album.id] = detail.coverId
      available = true
      store.acknowledgeFamily(album.id, scope: api.session.scope)
    } catch {
      guard !Task.isCancelled, store.visibleScope == api.session.scope else { return }
      if case GalleryError.access = error { available = false }
      if case GalleryError.mismatch = error { self.error = "相册内容已变化，请重新加载。" }
      else { self.error = error.localizedDescription }
      await store.handle(error, scope: api.session.scope)
    }
  }
}

struct NASSelection: View {
  @Environment(GalleryStore.self) var store
  @Environment(\.dismiss) var dismiss
  let exclude: Set<Int>
  let apply: ([Int]) -> Void
  @State private var photos = [RemotePhoto]()
  @State private var picked = Set<Int>()
  @State private var page: GalleryPage?
  @State private var busy = false
  @State private var issue: String?
  var body: some View {
    NavigationStack {
      ScrollView {
        LazyVGrid(columns: [GridItem(.adaptive(minimum: 98), spacing: 3)], spacing: 3) {
          ForEach(photos) { p in
            Button {
              if picked.contains(p.id) {
                picked.remove(p.id)
              } else if picked.count < 1000 {
                picked.insert(p.id)
              }
            } label: {
              Color.clear.aspectRatio(1, contentMode: .fit)
                .overlay { GalleryImage(item: GalleryItem(local: nil, remote: p)) }
                .clipped()
                .overlay(alignment: .bottomTrailing) {
                  Image(systemName: picked.contains(p.id) ? "checkmark.circle.fill" : "circle")
                    .foregroundStyle(.white, .teal).font(.title2).shadow(radius: 2).padding(5)
                }
            }.accessibilityLabel(p.filename)
          }
        }
        if let issue { Text(issue) }
        if busy {
          ProgressView()
        } else if page?.remaining ?? 1 > 0 {
          Button("继续加载") { Task { await more() } }
        } else if photos.isEmpty {
          Text("没有可添加的项目")
        }
      }.navigationTitle("选择照片").navigationBarTitleDisplayMode(.inline)
        .toolbar {
          ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
          ToolbarItem(placement: .confirmationAction) {
            Button("添加 \(picked.count)") {
              dismiss()
              apply(Array(picked))
            }.disabled(picked.isEmpty)
          }
        }.task { await more() }
    }
  }
  func more() async {
    guard let api = store.api, !busy else { return }
    busy = true
    issue = nil
    defer { busy = false }
    do {
      var next: GalleryPage
      if let page { next = page } else { next = try await api.selection() }
      guard api.matchesAccess(store.api), !Task.isCancelled else { return }
      let rows = try await api.items(next)
      guard api.matchesAccess(store.api), !Task.isCancelled else { return }
      photos += rows.filter { !exclude.contains($0.id) }
      next.cursor += next.next.count
      page = next
    } catch {
      guard api.matchesAccess(store.api), !Task.isCancelled else { return }
      issue = error.localizedDescription
      await store.handle(error, scope: api.session.scope)
    }
  }
}

struct PeoplePage: View {
  typealias Person = Discovery.People.Person
  @Environment(GalleryStore.self) var store
  @State private var people = [Person]()
  @State private var busy = false
  @State private var issue: String?
  @State private var managing: Person?
  @State private var rename: Person?
  @State private var name = ""
  @State private var pair: [Person] = []
  @State private var confirm = false
  @State private var confirmRecluster = false
  @State private var toast: String?
  var body: some View {
    List {
      if store.api == nil {
        ConnectPrompt()
      } else {
        if busy { ProgressView() }
        if let issue {
          Text(issue)
          Button("重试") { Task { await load() } }
        } else if people.isEmpty && !busy {
          ContentUnavailableView(
            "尚未识别人物", systemImage: "person.2", description: Text("在 NAS 上启用人物识别后下拉刷新。"))
        }
        if people.filter({ !$0.isHidden }).count > 1 {
          NavigationLink { GroupPortraits(people: people.filter { !$0.isHidden }) } label: {
            Label("查找多人合照", systemImage: "person.2.crop.square.stack")
          }
        }
        ForEach([false, true], id: \.self) { hidden in
          let group = people.filter { $0.isHidden == hidden }
          if !group.isEmpty {
            Section(hidden ? "已隐藏" : "人物时间线") {
              ForEach(group, id: \.id) { p in
                HStack {
                  NavigationLink {
                    AlbumPhotos(
                      link: AlbumLink(
                        id: "person\(p.id)", title: p.displayName, count: p.mediaCount,
                        symbol: "person", filter: ["personId": String(p.id)]))
                  } label: {
                    HStack(spacing: 12) {
                      PersonAvatar(person: p)
                      VStack(alignment: .leading, spacing: 3) {
                        Text(p.displayName).font(.headline)
                        Text("\(p.mediaCount) 项").font(.caption).foregroundStyle(.secondary)
                      }
                    }
                  }
                  if store.api?.session.isReadOnly != true {
                    Menu {
                      Button("选头像与纠错", systemImage: "person.crop.circle.badge.checkmark") {
                        managing = p
                      }
                      Button("命名") {
                        rename = p
                        name = p.displayName
                      }
                      Button(hidden ? "恢复显示" : "隐藏人物") {
                        Task { await load(change: p, hide: !hidden) }
                      }
                      Menu("合并到") {
                        ForEach(people.filter { $0.id != p.id }, id: \.id) { target in
                          Button(target.displayName) {
                            pair = [p, target]
                            confirm = true
                          }
                        }
                      }
                    } label: {
                      Image(systemName: "ellipsis.circle").frame(width: 44, height: 44)
                        .accessibilityLabel("管理\(p.displayName)")
                    }.buttonStyle(.borderless)
                  }
                }
              }
            }
          }
        }
        Text("隐藏只影响人物列表，照片仍会出现在图库。修改将同步到 NAS。").font(.footnote).foregroundStyle(.secondary)
      }
    }.disabled(busy).navigationTitle("人物管理").task { await load() }.refreshable { await load() }
      .toolbar {
        if store.api?.session.isGlobalAdmin == true && !store.offline {
          ToolbarItem(placement: .topBarTrailing) {
            Button("重新聚类", systemImage: "person.2.gobackward") { confirmRecluster = true }
              .disabled(busy)
          }
        }
      }
      .confirmationDialog("重新聚类 NAS 人脸？", isPresented: $confirmRecluster, titleVisibility: .visible) {
        Button("开始重新聚类") { Task { await recluster() } }
        Button("取消", role: .cancel) {}
      } message: {
        Text("将根据现有向量重新合并相似人脸，已手动命名与隐藏的人物会保留。")
      }
      .galleryToast($toast)
      .sheet(item: $managing, onDismiss: { Task { await load() } }) { person in
        NavigationStack { FaceEditor(person: person, people: people) }
      }
      .alert(
        "人物命名", isPresented: Binding(get: { rename != nil }, set: { if !$0 { rename = nil } }),
        presenting: rename
      ) { p in
        TextField("姓名", text: $name)
        Button("取消", role: .cancel) {}
        Button("保存") {
          let value = name
          Task { await load(change: p, title: value) }
        }.disabled(name.trimmingCharacters(in: .whitespaces).isEmpty)
      }
      .confirmationDialog(
        pair.count == 2 ? "将「\(pair[0].displayName)」合并到「\(pair[1].displayName)」？此操作无法撤销。" : "合并人物",
        isPresented: $confirm, titleVisibility: .visible
      ) {
        Button("合并人物", role: .destructive) { Task { await load(merge: true) } }
      }
  }
  private func recluster() async {
    guard let api = store.api, !busy else { return }
    busy = true
    issue = nil
    defer { busy = false }
    do {
      _ = try await api.mutate("people/recluster", [String: String]())
      guard api.matchesAccess(store.api) else { return }
      let list: Discovery.People = try await api.get("people", ["includeHidden": "1"])
      guard api.matchesAccess(store.api) else { return }
      people = list.people
      pair = []
      toast = "已完成人脸重新聚类"
      await store.refreshRemote()
    } catch {
      guard api.matchesAccess(store.api) else { return }
      issue = error.localizedDescription
      await store.handle(error, scope: api.session.scope)
    }
  }
  private func load(
    change: Person? = nil, hide: Bool? = nil, title: String? = nil, merge: Bool = false
  ) async {
    struct Merge: Encodable {
      var sourcePersonIds: [Int]
      var targetPersonId: Int
    }
    guard let api = store.api, !busy else { return }
    busy = true
    issue = nil
    defer { busy = false }
    do {
      if let change {
        let path = "people/\(change.id)"
        if let hide { _ = try await api.mutate(path, ["isHidden": hide], method: "PATCH") }
        if let title { _ = try await api.mutate(path, ["name": title], method: "PATCH") }
      }
      if merge, pair.count == 2 {
        _ = try await api.mutate(
          "people/merge", Merge(sourcePersonIds: [pair[0].id], targetPersonId: pair[1].id))
      }
      let list: Discovery.People = try await api.get("people", ["includeHidden": "1"])
      people = list.people
      if change != nil || merge { await store.refreshRemote() }
    } catch {
      issue = error.localizedDescription
      await store.handle(error, scope: api.session.scope)
    }
  }
}

struct LibraryShortcuts: View {
  @Environment(GalleryStore.self) private var store
  enum SectionLink: String, CaseIterable, Identifiable {
    case ledger = "空间明细"
    case travel = "旅行足迹"
    case year = "年度照片报告"
    case smart = "智能相册"
    case insights = "整理工作台"
    case offline = "下载与离线"
    case privateAlbum = "私密相册"
    case family = "家庭共享"
    case people = "人物管理"
    case space = "空间与释放"
    case trash = "回收站"
    var id: String { rawValue }
    var icon: String {
      switch self {
      case .ledger: "chart.bar"
      case .travel: "map"
      case .year: "calendar"
      case .smart: "wand.and.stars"
      case .insights: "sparkles.rectangle.stack"
      case .offline: "arrow.down.circle"
      case .privateAlbum: "lock.shield"
      case .family: "person.2"
      case .people: "person.crop.circle"
      case .space: "internaldrive"
      case .trash: "trash"
      }
    }
    @MainActor @ViewBuilder var destination: some View {
      switch self {
      case .ledger: StorageLedger(nas: false)
      case .travel: TravelAlbum(nas: false)
      case .year: YearInPhotos()
      case .smart: SmartAlbums()
      case .insights: OrganizationCenter()
      case .offline: OfflinePage()
      case .privateAlbum: PrivatePhotos()
      case .family: FamilyPage()
      case .people: PeoplePage()
      case .space: SpacePanel()
      case .trash: TrashView()
      }
    }
  }
  @Environment(\.dynamicTypeSize) private var textSize
  var links: [SectionLink] = SectionLink.allCases
  /// Grouped rows read as a quiet tool list (like 实用工具 in the system Photos app);
  /// the grid suits a few prominent entries.
  var list = false
  var body: some View {
    if list {
      VStack(spacing: 0) {
        ForEach(links) { link in
          NavigationLink { link.destination } label: {
            HStack(spacing: 12) {
              Image(systemName: link.icon).font(.body).foregroundStyle(.tint).frame(width: 26)
              Text(link.rawValue).foregroundStyle(.primary)
              if link == .family, !store.familyNews.isEmpty {
                Circle().fill(.orange).frame(width: 8, height: 8).accessibilityLabel("有新照片或互动")
              }
              Spacer(minLength: 4)
              Image(systemName: "chevron.right").font(.caption.weight(.semibold)).foregroundStyle(.tertiary)
            }
            .padding(.horizontal, GalleryStyle.inset).frame(minHeight: 48).contentShape(Rectangle())
          }.buttonStyle(.plain)
          if link != links.last { Divider().padding(.leading, GalleryStyle.inset + 38) }
        }
      }
      .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: GalleryStyle.corner))
    } else {
      grid
    }
  }
  private var grid: some View {
    LazyVGrid(columns: [GridItem(.adaptive(minimum: textSize.isAccessibilitySize ? 260 : 145), spacing: GalleryStyle.gutter)], spacing: GalleryStyle.gutter) {
      ForEach(links) { link in
        NavigationLink {
          link.destination
        } label: {
          HStack(spacing: 8) {
            Image(systemName: link.icon).font(.title3).frame(width: 26)
            Text(link.rawValue).font(.subheadline.weight(.medium)).foregroundStyle(.primary)
            if link == .family, !store.familyNews.isEmpty {
              Circle().fill(.orange).frame(width: 8, height: 8).accessibilityLabel("有新照片或互动")
            }
            Spacer(minLength: 1)
          }.padding(.horizontal, GalleryStyle.gutter).padding(.vertical, 9).frame(minHeight: 50)
            .background(Color(uiColor: .secondarySystemBackground), in: .rect(cornerRadius: GalleryStyle.corner))
        }.buttonStyle(.plain)
      }
    }
  }
}
