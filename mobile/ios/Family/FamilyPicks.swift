import SwiftUI

struct FamilyPicks: View {
    @Environment(GalleryStore.self) private var store
    let album: FamilyCatalog.Album
    @State private var data: FamilyBallot?
    @State private var readyAt = Date()
    @State private var closed = true
    @State private var schedule: PollSchedule?
    @State private var project: FamilyBallot.Project?
    @State private var busy = false
    @State private var issue: String?
    @State private var tab = 0
    @State private var scope: UUID?
    private var path: String { "family/\(album.id)/picks" }

    var body: some View {
        List {
            if let issue {
                Section {
                    Text(issue).foregroundStyle(.secondary)
                    Button("刷新选片") { Task { await load() } }
                }
            }
            if let data, scope == store.visibleScope {
                summary(data)
                projects(data)
                candidates(data)
            } else if busy {
                ProgressView("正在汇总选票…")
            }
        }
        .navigationTitle("家庭共同选片").navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .topBarTrailing) {
                if busy { ProgressView() }
                else { Button("刷新", systemImage: "arrow.clockwise") { Task { await load() } } }
            }
        }
        .disabled(busy)
        .task(id: store.visibleScope) {
            guard scope == nil || scope == store.visibleScope else {
                data = nil
                issue = "当前账号已变更，请重新打开家庭相册。"
                return
            }
            scope = store.visibleScope
            await load()
        }
        .refreshable { await load() }
        .task(id: readyAt) {
            guard let ballot = data, let poll = ballot.poll, !closed else { return }
            let delay = poll.end.timeIntervalSince1970 - Double(ballot.now) / 1000 - Date().timeIntervalSince(readyAt)
            do {
                if delay > 0 { try await Task.sleep(for: .seconds(delay)) }
                try Task.checkCancellation()
                closed = true
            } catch {
                // A replacement poll cancels this timer. Leave its closed flag untouched.
                return
            }
        }
        .sheet(item: $schedule) { value in
            DeadlineEditor(schedule: value) { command in
                schedule = nil
                Task { await load(deadline: command) }
            }
        }
        .sheet(item: $project, onDismiss: { Task { await load() } }) { project in
            if let data, let scope, scope == store.visibleScope {
                FamilyProjectEditor(albumID: album.id, scope: scope, ballot: data, project: project)
            }
        }
    }

    private func summary(_ ballot: FamilyBallot) -> some View {
        Section {
            if let poll = ballot.poll {
                Label(closed ? "选片已截止" : "正在选片", systemImage: closed ? "checkmark.seal.fill" : "clock")
                    .font(.headline).foregroundStyle(.tint)
                LabeledContent("截止时间", value: poll.end.formatted(date: .abbreviated, time: .shortened))
                LabeledContent("统计", value: "\(ballot.participants) 人 · \(ballot.votes) 票")
                if let best = ballot.ranked.first {
                    NavigationLink {
                        AlbumPhotos(link: AlbumLink(id: "winners.\(album.id)", title: "最高票", count: ballot.leaders.count,
                                                    symbol: "trophy", ids: ballot.leaders))
                    } label: {
                        Label("最高 \(best.count) 票 · \(ballot.leaders.count) 项", systemImage: "trophy.fill")
                    }
                }
            } else {
                Text(ballot.owner ? "为这次选片设置截止时间，邀请家人一起挑出好照片。" : "等待相册创建者发起选片。")
            }
            if ballot.owner {
                Button(ballot.poll == nil ? "发起选片" : "更改截止时间", systemImage: "calendar.badge.clock") {
                    schedule = PollSchedule(previous: ballot.poll?.closes ?? 0)
                }.accessibilityIdentifier("family.deadline")
            }
        } header: { Text(album.name) } footer: {
            Text((ballot.edit ? "每项限投一票，截止前可撤票。" : "你有只读权限。") + "统计仅包含可见项目，下拉可刷新结果。")
        }
    }

    private func projects(_ ballot: FamilyBallot) -> some View {
        Section {
            ForEach(FamilyBallot.Kind.allCases) { kind in
                let value = ballot.project(kind, album: album.name)
                if ballot.restricted.contains(kind) || (ballot.rebuild?[kind.id] != nil && value.rebuildStamp == nil) {
                    Label(kind.title + "含不可见项目", systemImage: "lock")
                        .foregroundStyle(.secondary)
                } else if ballot.edit || value.version > 0 {
                    Button { project = value } label: {
                        HStack {
                            Label(kind.title, systemImage: kind.icon)
                            Spacer()
                            Text(value.rebuildStamp != nil ? "用可见选片重建" :
                                (value.version > 0 ? "\(value.ids.count) 项 · 第 \(value.version) 版" : "用选片新建"))
                                .font(.subheadline).foregroundStyle(.secondary)
                            Image(systemName: "chevron.right").font(.caption).foregroundStyle(.tertiary)
                        }
                    }.accessibilityIdentifier("family.project." + kind.id)
                } else { Text("尚未制作" + kind.title).foregroundStyle(.secondary) }
            }
        } header: { Text("共同制作") } footer: {
            Text("新作品按票数从高到低选入。可添加成员能在同一份作品上继续编排。")
        }
    }

    private func candidates(_ ballot: FamilyBallot) -> some View {
        Section {
            Picker("候选范围", selection: $tab) {
                Text("全部").tag(0)
                Text("高票榜").tag(1)
                Text("我投的").tag(2)
            }.pickerStyle(.segmented)
            let rows = tab == 0 ? ballot.items : (tab == 1 ? ballot.ranked : ballot.items.filter(\.mine))
            if rows.isEmpty {
                Text(tab == 0 ? "请先向家庭相册添加照片。" : "暂无选票").foregroundStyle(.secondary)
            }
            ForEach(rows) { item in
                HStack {
                    NavigationLink {
                        FamilyActivity(album: album, mediaId: item.id)
                    } label: {
                        HStack {
                            NASArtwork(path: "media/\(item.id)/thumb/sm").frame(width: 72, height: 64)
                                .clipShape(.rect(cornerRadius: 9))
                            VStack(alignment: .leading) {
                                Text("\(item.count) 票").font(.headline.monospacedDigit())
                                Text(item.video ? "视频" : "照片").font(.caption).foregroundStyle(.secondary)
                            }
                        }
                    }.accessibilityLabel("查看项目 \(item.id)，\(item.count) 票")
                    if ballot.edit, let poll = ballot.poll {
                        Button(item.mine ? "撤票" : "投票", systemImage: item.mine ? "checkmark.circle.fill" : "circle") {
                            Task { await load(vote: .init(poll: poll.id, mediaId: item.id, selected: !item.mine)) }
                        }
                        .labelStyle(.titleAndIcon).fixedSize(horizontal: true, vertical: false)
                        .frame(minHeight: 44).buttonStyle(.borderless)
                        .disabled(closed)
                        .accessibilityIdentifier("family.vote.\(item.id)")
                    }
                }
            }
        } header: { Text("选片与结果") }
    }

    private func ended(_ ballot: FamilyBallot, at date: Date) -> Bool {
        guard let poll = ballot.poll else { return true }
        return Double(ballot.now) / 1000 + date.timeIntervalSince(readyAt) >= poll.end.timeIntervalSince1970
    }

    private func load(vote: FamilyBallot.Vote? = nil, deadline: FamilyBallot.Deadline? = nil) async {
        guard !busy, let api = store.api, api.session.scope == scope else { return }
        busy = true
        issue = nil
        defer { busy = false }
        do {
            if let vote { _ = try await api.mutate(path + "/vote", vote) }
            if let deadline { _ = try await api.mutate(path + "/deadline", deadline) }
            let ballot: FamilyBallot = try await api.get(path)
            guard store.visibleScope == api.session.scope, !Task.isCancelled else { return }
            readyAt = Date()
            closed = ended(ballot, at: readyAt)
            data = ballot
        } catch {
            guard store.visibleScope == api.session.scope, !Task.isCancelled else { return }
            data = nil
            if error.luminaStatusCode == 409 { issue = String(localized: "选片已截止或设置发生了变化，请刷新结果。") }
            else { issue = error.localizedDescription }
            await store.handle(error, scope: api.session.scope)
        }
    }
}

private struct PollSchedule: Identifiable {
    let previous: Int64
    var id: Int64 { previous }
}

// Capture the previous deadline when the editor opens, so a concurrent change
// can never be overwritten by confirming an older selection.
private struct DeadlineEditor: View {
    @Environment(\.dismiss) private var dismiss
    let schedule: PollSchedule
    let save: (FamilyBallot.Deadline) -> Void
    @State private var date: Date

    init(schedule: PollSchedule, save: @escaping (FamilyBallot.Deadline) -> Void) {
        self.schedule = schedule
        self.save = save
        let end = Date(timeIntervalSince1970: Double(schedule.previous) / 1000)
        _date = State(initialValue: end > Date() ? end : Date().addingTimeInterval(86400))
    }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    DatePicker("截止时间", selection: $date, in: Date()..., displayedComponents: [.date, .hourAndMinute])
                        .datePickerStyle(.graphical)
                } footer: { Text("每人可选多项，每项一票，截止前可撤票。更改时间会保留已有选票。") }
            }
            .navigationTitle("设置选片截止时间").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("取消") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) {
                    Button("确定") {
                        save(.init(closes: Int64((date.timeIntervalSince1970 * 1000).rounded()), previous: schedule.previous))
                    }.disabled(date <= Date()).accessibilityIdentifier("family.deadline.apply")
                }
            }
        }
    }
}
