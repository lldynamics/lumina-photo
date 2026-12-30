import SwiftUI

struct SelectionSource {
    let title: String
    let load: @MainActor (SelectionSpan, SelectionProgress) async throws -> [GalleryItem]
}

struct RangeRequest: Identifiable {
    let id = UUID()
    let date: Date
    let unit: SelectionSpan.Unit
    let revision: UUID
}

struct RangeSelectionSheet: View {
    @Environment(\.dismiss) private var dismiss
    let source: SelectionSource
    let select: ([GalleryItem]) -> Void
    @State private var unit: SelectionSpan.Unit
    @State private var start: Date
    @State private var end: Date
    @State private var preview: SelectionPreview?
    @State private var done = 0
    @State private var total = 0
    @State private var request: UUID?
    @State private var issue: String?

    init(source: SelectionSource, request: RangeRequest, select: @escaping ([GalleryItem]) -> Void) {
        self.source = source
        self.select = select
        _unit = State(initialValue: request.unit)
        _start = State(initialValue: request.date)
        _end = State(initialValue: request.date)
    }

    private var span: SelectionSpan { SelectionSpan(unit, start: start, end: end) }

    var body: some View {
        NavigationStack {
            Form {
                Section {
                    Picker("时间范围", selection: $unit) {
                        ForEach(SelectionSpan.Unit.allCases, id: \.self) { Text($0.rawValue).tag($0) }
                    }.pickerStyle(.segmented).accessibilityIdentifier("bulk.unit")
                    if unit != .all {
                        DatePicker(unit == .range ? "起始日期" : "选择日期", selection: $start, displayedComponents: .date)
                    }
                    if unit == .range { DatePicker("结束日期", selection: $end, displayedComponents: .date) }
                    Text(span.label).foregroundStyle(.secondary)
                } header: { Text(source.title) } footer: {
                    Text("按当前筛选范围核对所有分页。日期区间包含首尾两天。确认后替换已有选择，照片和整理信息保持原样。")
                }.disabled(request != nil)
                if let preview {
                    Section("实际选择范围") {
                        LabeledContent("合计", value: "\(preview.items.count) 项")
                        LabeledContent("照片 / 视频", value: "\(preview.items.count - preview.videos) / \(preview.videos)")
                        LabeledContent("本机 / NAS", value: "\(preview.local) / \(preview.nas)")
                        LabeledContent("两端共有（已合并）", value: "\(preview.shared) 项")
                    }
                } else if request != nil {
                    Section {
                        if total > 0 { ProgressView("已核对 \(done) / \(total) 项", value: Double(done), total: Double(total)) }
                        else { ProgressView("正在核对范围…") }
                        Button("停止核对") { request = nil }
                    }
                } else if let issue {
                    Text(issue).foregroundStyle(.red)
                }
            }
            .safeAreaInset(edge: .bottom, spacing: 0) {
                if request == nil {
                    Group {
                        if let preview {
                            Button("选择这 \(preview.items.count) 项") {
                                select(preview.items)
                                dismiss()
                            }.disabled(preview.items.isEmpty).accessibilityIdentifier("bulk.confirm")
                        } else {
                            Button("预览选择范围") {
                                done = 0; total = 0; issue = nil; request = UUID()
                            }
                            .accessibilityIdentifier("bulk.preview")
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .frame(maxWidth: .infinity)
                    .padding()
                    .background(.regularMaterial)
                }
            }
            .navigationTitle("跨页选择").navigationBarTitleDisplayMode(.inline)
            .toolbar { ToolbarItem(placement: .cancellationAction) { Button("取消") { request = nil; dismiss() } } }
            .onChange(of: span) { _, _ in preview = nil; issue = nil; request = nil }
            .task(id: request) {
                guard let token = request else { return }
                defer { if request == token { request = nil } }
                do {
                    let items = try await source.load(span) { completed, count in
                        guard request == token else { return }
                        done = completed; total = count
                    }
                    let result = try await Task.detached(priority: .userInitiated) { try SelectionPreview(items) }.value
                    guard request == token, !Task.isCancelled else { return }
                    preview = result
                } catch {
                    guard request == token, !Task.isCancelled else { return }
                    issue = "未更改选择。请刷新后重试。\(error.localizedDescription)"
                }
            }
        }
    }
}
