import AppKit
import Foundation

struct LanAddressPayload: Codable, Sendable {
  let url: String
  let interfaceName: String?
}

struct TrayMessage: Codable, Sendable {
  let type: String?
  let status: String?
  let port: Int?
  let url: String?
  let openUrl: String?
  let localUrl: String?
  let lanUrl: String?
  let mdnsUrl: String?
  let publicUrl: String?
  let tailscaleUrl: String?
  let lanAddresses: [LanAddressPayload]?
  let dataDir: String?
  let logFile: String?
  let autostart: Bool?
  let error: String?
}

struct BundleConfig: Codable {
  let projectDir: String?
  let nodePath: String?
}

final class ActionBox: NSObject {
  let handler: () -> Void
  init(_ handler: @escaping () -> Void) {
    self.handler = handler
    super.init()
  }
  @objc func invoke(_ sender: Any?) {
    handler()
  }
}

final class LuminaTrayController: NSObject, NSApplicationDelegate {
  private let displayName = Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String ?? "自己用的一个相册"
  private let isIpcMode: Bool
  private let openOnReady: Bool

  private var statusItem: NSStatusItem!
  private let menu = NSMenu()
  private var actionBoxes: [ActionBox] = []

  private var currentStatus = "starting"
  private var currentPort: Int?
  private var currentOpenUrl: String?
  private var currentLocalUrl: String?
  private var currentLanUrl: String?
  private var currentMdnsUrl: String?
  private var currentPublicUrl: String?
  private var currentTailscaleUrl: String?
  private var currentLanAddresses: [LanAddressPayload] = []
  private var currentDataDir: String?
  private var currentLogFile: String?
  private var currentAutostart = false
  private var currentError: String?
  private var copiedFeedback: String?
  private var checkingForUpdates = false

  private var supervisorProcess: Process?
  private var supervisorWriteHandle: FileHandle?
  private var stderrTail = ""
  private var isQuitting = false
  private var receivedAlreadyRunning = false

  private var sigintSource: DispatchSourceSignal?
  private var sigtermSource: DispatchSourceSignal?

  init(isIpcMode: Bool, openOnReady: Bool) {
    self.isIpcMode = isIpcMode
    self.openOnReady = openOnReady
    super.init()
  }

  func applicationDidFinishLaunching(_ notification: Notification) {
    NSApp.setActivationPolicy(.accessory)

    menu.autoenablesItems = false
    statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    statusItem.menu = menu

    installSignalHandlers()
    updateStatusIcon()
    rebuildMenu()

    if isIpcMode {
      startReadingHandle(FileHandle.standardInput)
    } else {
      launchStandaloneSupervisor()
    }
  }

  func applicationWillTerminate(_ notification: Notification) {
    if !isIpcMode && !receivedAlreadyRunning, let proc = supervisorProcess, proc.isRunning {
      sendAction(["action": "quit"])
      proc.terminate()
    }
  }

  func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
    if currentStatus == "running" && !isQuitting {
      if let raw = currentOpenUrl, let url = safeHttpUrl(raw), NSWorkspace.shared.open(url) {
        return true
      }
      sendAction(["action": "open"])
    }
    return true
  }

  private func safeHttpUrl(_ raw: String) -> URL? {
    guard let url = URL(string: raw),
          url.host != nil,
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https" else {
      return nil
    }
    return url
  }

  private func installSignalHandlers() {
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    signal(SIGPIPE, SIG_IGN)

    let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    sigint.setEventHandler { [weak self] in
      self?.handleSignalTermination()
    }
    sigint.resume()
    sigintSource = sigint

    let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    sigterm.setEventHandler { [weak self] in
      self?.handleSignalTermination()
    }
    sigterm.resume()
    sigtermSource = sigterm
  }

  private func handleSignalTermination() {
    if isIpcMode {
      NSApp.terminate(nil)
      return
    }
    triggerQuit()
  }

  private func startReadingHandle(_ handle: FileHandle, supervisor: Process? = nil) {
    DispatchQueue.global(qos: .userInitiated).async { [weak self] in
      defer { try? handle.close() }
      var buffer = Data()
      while true {
        guard let chunk = try? handle.read(upToCount: 4096), !chunk.isEmpty else {
          DispatchQueue.main.async {
            self?.handleInputEof()
          }
          break
        }
        buffer.append(chunk)
        while let newlineIndex = buffer.firstIndex(of: 0x0A) {
          let lineData = buffer.subdata(in: 0..<newlineIndex)
          buffer.removeSubrange(0...newlineIndex)
          guard !lineData.isEmpty else { continue }
          if let msg = try? JSONDecoder().decode(TrayMessage.self, from: lineData) {
            DispatchQueue.main.async {
              guard let self, supervisor == nil || self.supervisorProcess === supervisor else { return }
              self.handleMessage(msg)
            }
          }
        }
        if buffer.count > 262_144 {
          buffer.removeAll(keepingCapacity: false)
        }
      }
    }
  }

  private func startReadingStderr(_ handle: FileHandle, supervisor: Process) {
    DispatchQueue.global(qos: .utility).async { [weak self] in
      defer { try? handle.close() }
      var rawBuffer = Data()
      while true {
        guard let chunk = try? handle.read(upToCount: 4096), !chunk.isEmpty else { break }
        rawBuffer.append(chunk)
        if rawBuffer.count > 8192 {
          rawBuffer = Data(rawBuffer.suffix(8192))
        }
        let snapshot = String(String(decoding: rawBuffer, as: UTF8.self).suffix(4000))
        DispatchQueue.main.async {
          guard let self, self.supervisorProcess === supervisor else { return }
          self.stderrTail = snapshot
        }
      }
    }
  }

  private func handleInputEof() {
    if isIpcMode {
      NSApp.terminate(nil)
    }
  }

  private func handleMessage(_ msg: TrayMessage) {
    if msg.type == "shutdown" {
      NSApp.terminate(nil)
      return
    }
    if msg.type == "alreadyRunning" {
      receivedAlreadyRunning = true
      NSApp.terminate(nil)
      return
    }

    if let status = msg.status { currentStatus = status }
    if let port = msg.port { currentPort = port }
    currentOpenUrl = msg.openUrl ?? msg.url
    currentLocalUrl = msg.localUrl
    currentLanUrl = msg.lanUrl
    currentMdnsUrl = msg.mdnsUrl
    currentPublicUrl = msg.publicUrl
    currentTailscaleUrl = msg.tailscaleUrl
    if let addrs = msg.lanAddresses {
      currentLanAddresses = addrs
    }
    if let dir = msg.dataDir { currentDataDir = dir }
    if let logFile = msg.logFile { currentLogFile = logFile }
    if let autostart = msg.autostart { currentAutostart = autostart }
    currentError = msg.error

    updateStatusIcon()
    rebuildMenu()
  }

  private func sendAction(_ payload: [String: String]) {
    guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []) else {
      return
    }
    var line = data
    line.append(0x0A)

    if isIpcMode {
      try? FileHandle.standardOutput.write(contentsOf: line)
      return
    }

    if let handle = supervisorWriteHandle {
      do {
        try handle.write(contentsOf: line)
      } catch {
        // Pipe closed
      }
    }
  }

  private func makeFallbackIcon() -> NSImage {
    let size = NSSize(width: 18, height: 18)
    let img = NSImage(size: size, flipped: false) { _ in
      let rect = NSRect(x: 2.5, y: 3.5, width: 13, height: 11)
      let outer = NSBezierPath(roundedRect: rect, xRadius: 2.2, yRadius: 2.2)
      outer.lineWidth = 1.4
      NSColor.black.setStroke()
      outer.stroke()

      let sun = NSBezierPath(ovalIn: NSRect(x: 5.0, y: 9.8, width: 2.4, height: 2.4))
      NSColor.black.setFill()
      sun.fill()

      let mountain = NSBezierPath()
      mountain.move(to: NSPoint(x: 4.0, y: 5.0))
      mountain.line(to: NSPoint(x: 7.4, y: 8.8))
      mountain.line(to: NSPoint(x: 10.0, y: 6.4))
      mountain.line(to: NSPoint(x: 12.2, y: 9.2))
      mountain.line(to: NSPoint(x: 14.3, y: 5.0))
      mountain.close()
      mountain.fill()
      return true
    }
    img.isTemplate = true
    return img
  }

  private func symbolImage(named name: String, accessibility: String) -> NSImage {
    if let img = NSImage(systemSymbolName: name, accessibilityDescription: accessibility) {
      let config = NSImage.SymbolConfiguration(pointSize: 15, weight: .regular)
      let configured = img.withSymbolConfiguration(config) ?? img
      configured.isTemplate = true
      return configured
    }
    return makeFallbackIcon()
  }

  private func updateStatusIcon() {
    guard let button = statusItem.button else { return }
    let img: NSImage
    switch currentStatus {
    case "error":
      img = symbolImage(named: "exclamationmark.triangle", accessibility: "相册服务异常")
    case "building", "starting", "restarting":
      img = symbolImage(named: "arrow.triangle.2.circlepath", accessibility: "相册正在启动")
    default:
      img = symbolImage(named: "photo.on.rectangle.angled", accessibility: displayName)
    }
    button.image = img
    button.imagePosition = .imageOnly

    switch currentStatus {
    case "running":
      if let port = currentPort {
        button.toolTip = "\(displayName) · 运行中 (端口 \(port))"
      } else {
        button.toolTip = "\(displayName) · 运行中"
      }
    case "building":
      button.toolTip = "\(displayName) · 正在准备运行环境..."
    case "restarting":
      button.toolTip = "\(displayName) · 正在重启..."
    case "error":
      button.toolTip = "\(displayName) · 启动失败"
    default:
      button.toolTip = "\(displayName) · 正在启动..."
    }
  }

  private func addDisabledLabel(_ title: String) {
    let item = NSMenuItem(title: title, action: nil, keyEquivalent: "")
    item.isEnabled = false
    menu.addItem(item)
  }

  private func addActionItem(
    _ title: String,
    keyEquivalent: String = "",
    enabled: Bool = true,
    checked: Bool = false,
    handler: @escaping () -> Void
  ) {
    let box = ActionBox(handler)
    actionBoxes.append(box)
    let item = NSMenuItem(
      title: title,
      action: #selector(ActionBox.invoke(_:)),
      keyEquivalent: keyEquivalent
    )
    item.target = box
    item.isEnabled = enabled
    item.state = checked ? .on : .off
    menu.addItem(item)
  }

  private func copyToPasteboard(_ url: String, feedbackLabel: String) {
    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(url, forType: .string)
    copiedFeedback = feedbackLabel
    rebuildMenu()
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
      guard let self, self.copiedFeedback == feedbackLabel else { return }
      self.copiedFeedback = nil
      self.rebuildMenu()
    }
  }

  private func rebuildMenu() {
    menu.removeAllItems()
    actionBoxes.removeAll()

    let statusText: String
    if isQuitting {
      statusText = "◐ \(displayName) · 正在安全关闭..."
    } else {
      switch currentStatus {
      case "running":
        if let port = currentPort {
          statusText = "● \(displayName) · 运行中 (端口 \(port))"
        } else {
          statusText = "● \(displayName) · 运行中"
        }
      case "building":
        statusText = "◐ 正在检查并构建前端资源..."
      case "restarting":
        statusText = "◐ 正在重启相册服务..."
      case "error":
        statusText = "▲ 服务启动失败"
      default:
        statusText = "◐ 正在启动相册服务..."
      }
    }
    addDisabledLabel(statusText)

    if currentStatus == "error", let err = currentError, !err.isEmpty {
      let compact = err.count > 68 ? String(err.prefix(65)) + "..." : err
      addDisabledLabel("  原因: \(compact)")
    } else if let openUrl = currentOpenUrl, currentStatus == "running" {
      addDisabledLabel("  地址: \(openUrl)")
    }

    if let feedback = copiedFeedback {
      addDisabledLabel("✓ \(feedback)")
    }

    menu.addItem(.separator())

    addActionItem(
      "打开相册",
      keyEquivalent: "o",
      enabled: currentStatus == "running" && currentOpenUrl != nil && !isQuitting
    ) { [weak self] in
      guard let self else { return }
      if let raw = self.currentOpenUrl,
         let url = self.safeHttpUrl(raw),
         NSWorkspace.shared.open(url) {
        return
      }
      self.sendAction(["action": "open"])
    }

    if Bundle.main.bundleIdentifier == "com.lumina.photo",
       let version = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String {
      addActionItem(
        checkingForUpdates ? "正在检查更新…" : "检查更新…",
        enabled: !isQuitting && !checkingForUpdates
      ) { [weak self] in
        self?.checkForUpdates(version: version)
      }
    } else {
      addActionItem(
        "软件更新…",
        enabled: currentStatus == "running" && currentOpenUrl != nil && !isQuitting
      ) { [weak self] in
        self?.sendAction(["action": "updates"])
      }
    }

    if let localUrl = currentLocalUrl {
      addActionItem("复制本机地址 (\(localUrl))", enabled: !isQuitting) { [weak self] in
        self?.copyToPasteboard(localUrl, feedbackLabel: "已复制本机地址")
      }
    }

    var remoteAdded = false
    if let publicUrl = currentPublicUrl {
      remoteAdded = true
      addActionItem("复制公网地址 (\(publicUrl))", enabled: !isQuitting) { [weak self] in
        self?.copyToPasteboard(publicUrl, feedbackLabel: "已复制公网地址")
      }
    }

    if let lanUrl = currentLanUrl {
      remoteAdded = true
      let iface = currentLanAddresses.first?.interfaceName
      let suffix = (iface != nil && !iface!.isEmpty) ? " · \(iface!)" : ""
      addActionItem("复制局域网地址 (\(lanUrl)\(suffix))", enabled: !isQuitting) { [weak self] in
        self?.copyToPasteboard(lanUrl, feedbackLabel: "已复制局域网地址")
      }
    } else if let mdnsUrl = currentMdnsUrl {
      remoteAdded = true
      addActionItem("复制局域网域名 (\(mdnsUrl))", enabled: !isQuitting) { [weak self] in
        self?.copyToPasteboard(mdnsUrl, feedbackLabel: "已复制局域网域名")
      }
    }

    if let tailscaleUrl = currentTailscaleUrl {
      remoteAdded = true
      addActionItem("复制 Tailscale 地址 (\(tailscaleUrl))", enabled: !isQuitting) { [weak self] in
        self?.copyToPasteboard(tailscaleUrl, feedbackLabel: "已复制 Tailscale 地址")
      }
    }

    if currentStatus == "running" && !remoteAdded {
      addDisabledLabel("  局域网未开放（当前仅限本机访问）")
    }

    menu.addItem(.separator())

    addActionItem(
      "开机自动启动",
      enabled: !isQuitting,
      checked: currentAutostart
    ) { [weak self] in
      self?.sendAction(["action": "toggleAutostart"])
    }

    addActionItem(
      "打开数据目录",
      enabled: !isQuitting && currentDataDir != nil
    ) { [weak self] in
      self?.sendAction(["action": "openDataDir"])
    }

    addActionItem(
      "查看运行日志",
      enabled: !isQuitting
    ) { [weak self] in
      self?.sendAction(["action": "openLogs"])
    }

    menu.addItem(.separator())

    addActionItem("重启服务", enabled: !isQuitting) { [weak self] in
      guard let self else { return }
      self.currentStatus = "restarting"
      self.currentError = nil
      self.updateStatusIcon()
      self.rebuildMenu()
      if !self.isIpcMode && (self.supervisorProcess == nil || self.supervisorProcess?.isRunning != true) {
        self.launchStandaloneSupervisor()
        return
      }
      self.sendAction(["action": "restart"])
    }

    addActionItem("退出相册", keyEquivalent: "q", enabled: !isQuitting) { [weak self] in
      self?.triggerQuit()
    }
  }

  private func triggerQuit() {
    if isQuitting { return }
    isQuitting = true
    rebuildMenu()

    if isIpcMode {
      sendAction(["action": "quit"])
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) {
        NSApp.terminate(nil)
      }
      return
    }

    guard let proc = supervisorProcess, proc.isRunning else {
      NSApp.terminate(nil)
      return
    }

    sendAction(["action": "quit"])
    DispatchQueue.main.asyncAfter(deadline: .now() + 6.0) { [weak self] in
      guard let self else { return }
      if let p = self.supervisorProcess, p.isRunning {
        p.terminate()
      }
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) {
        NSApp.terminate(nil)
      }
    }
  }

  private func checkForUpdates(version: String) {
    guard !checkingForUpdates, !isQuitting else { return }
    checkingForUpdates = true
    rebuildMenu()

    #if arch(arm64)
    let architecture = "arm64"
    #else
    let architecture = "x86_64"
    #endif

    Task { @MainActor [weak self] in
      let result: Result<DesktopUpdateResult, Error>
      do {
        result = .success(try await DesktopUpdate.check(currentVersion: version, architecture: architecture))
      } catch {
        result = .failure(error)
      }
      guard let self, !self.isQuitting else { return }
      self.checkingForUpdates = false
      self.rebuildMenu()
      self.showUpdateResult(result, currentVersion: version)
    }
  }

  private func showUpdateResult(_ result: Result<DesktopUpdateResult, Error>, currentVersion: String) {
    let alert = NSAlert()
    var releasePage: URL?
    switch result {
    case .success(.current(let latest)):
      alert.messageText = latest == "v\(currentVersion)" ? "已是最新稳定版" : "没有更新的稳定版"
      alert.informativeText = "当前版本 v\(currentVersion)\n公开稳定版 \(latest)"
    case .success(.available(let tag, let minimumOS, let notes, let page)):
      alert.messageText = "发现新版本 \(tag)"
      let excerpt = notes.isEmpty ? "" : "\n\n" + String(notes.prefix(500)) + (notes.count > 500 ? "…" : "")
      alert.informativeText = "当前版本 v\(currentVersion)\n适用于 Apple Silicon · macOS \(minimumOS) 及以上" + excerpt
      alert.addButton(withTitle: "打开下载页")
      releasePage = page
    case .success(.incompatible(let tag, let page)):
      alert.messageText = "发现新版 \(tag)"
      alert.informativeText = "当前版本 v\(currentVersion)\n暂无适用于这台 Mac 的安装包。"
      alert.addButton(withTitle: "查看发布说明")
      releasePage = page
    case .failure:
      alert.messageText = "暂时无法检查更新"
      alert.informativeText = "当前版本 v\(currentVersion)\n请检查网络连接，稍后重试。"
    }
    alert.addButton(withTitle: releasePage == nil ? "好" : "稍后")
    NSApp.activate(ignoringOtherApps: true)
    if alert.runModal() == .alertFirstButtonReturn, let releasePage {
      NSWorkspace.shared.open(releasePage)
    }
  }

  private func loadBundleConfig() -> BundleConfig? {
    guard let resUrl = Bundle.main.resourceURL else { return nil }
    let cfgUrl = resUrl.appendingPathComponent("config.json")
    guard let data = try? Data(contentsOf: cfgUrl) else { return nil }
    return try? JSONDecoder().decode(BundleConfig.self, from: data)
  }

  private func hasStartScript(_ dir: String) -> Bool {
    let candidate = URL(fileURLWithPath: dir).appendingPathComponent("scripts/start.mjs").path
    return FileManager.default.isReadableFile(atPath: candidate)
  }

  private func resolveProjectDir(config: BundleConfig?) -> String? {
    if let dir = config?.projectDir, (dir as NSString).isAbsolutePath, hasStartScript(dir) {
      return dir
    }
    return nil
  }

  private func findNodeCandidatesInGlobDir(_ baseDir: String) -> [String] {
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(atPath: baseDir) else { return [] }
    return entries
      .sorted { $0.localizedStandardCompare($1) == .orderedDescending }
      .map { entry in
        URL(fileURLWithPath: baseDir).appendingPathComponent(entry).appendingPathComponent("bin/node").path
      }
  }

  private func resolveNodePath(config: BundleConfig?, projectDir: String) -> String? {
    let fm = FileManager.default
    let home = NSHomeDirectory()
    var candidates: [String] = []

    if let envNode = ProcessInfo.processInfo.environment["LUMINA_NODE_PATH"] {
      candidates.append(envNode)
    }
    if let cfgNode = config?.nodePath {
      candidates.append(cfgNode)
    }
    candidates.append(contentsOf: findNodeCandidatesInGlobDir("\(home)/.local/opt"))
    candidates.append(contentsOf: findNodeCandidatesInGlobDir("\(home)/.nvm/versions/node"))
    candidates.append(contentsOf: [
      "/opt/homebrew/bin/node",
      "/usr/local/bin/node",
      "\(home)/.local/bin/node",
      "/usr/bin/node",
    ])
    if let pathEnv = ProcessInfo.processInfo.environment["PATH"] {
      for dir in pathEnv.split(separator: ":") {
        candidates.append("\(dir)/node")
      }
    }

    let checkScript = URL(fileURLWithPath: projectDir).appendingPathComponent("scripts/check-runtime.mjs").path
    var checked = Set<String>()
    for candidate in candidates where !candidate.isEmpty && checked.insert(candidate).inserted {
      guard fm.isExecutableFile(atPath: candidate) else { continue }
      let check = Process()
      check.executableURL = URL(fileURLWithPath: candidate)
      check.arguments = [checkScript]
      check.standardInput = FileHandle.nullDevice
      check.standardOutput = FileHandle.nullDevice
      check.standardError = FileHandle.nullDevice
      do {
        try check.run()
        check.waitUntilExit()
        if check.terminationStatus == 0 { return candidate }
      } catch { continue }
    }
    return nil
  }

  private func showFatalAlert(title: String, message: String) {
    NSApp.activate(ignoringOtherApps: true)
    let alert = NSAlert()
    alert.alertStyle = .critical
    alert.messageText = title
    alert.informativeText = message
    alert.addButton(withTitle: "好")
    alert.runModal()
    NSApp.terminate(nil)
  }

  private func launchStandaloneSupervisor() {
    let bundledProjectDir = Bundle.main.resourceURL?.appendingPathComponent("app").path
    let embeddedProject = bundledProjectDir.flatMap { hasStartScript($0) ? $0 : nil }
    let config = embeddedProject == nil ? loadBundleConfig() : nil
    guard let projectDir = embeddedProject ?? resolveProjectDir(config: config) else {
      showFatalAlert(
        title: "找不到相册项目目录",
        message: "未能定位包含 scripts/start.mjs 的项目文件夹。请回到项目目录重新运行 npm run desktop:install。"
      )
      return
    }
    let bundledNode = Bundle.main.bundleURL.appendingPathComponent("Contents/Helpers/node").path
    let runtime = embeddedProject == nil ? resolveNodePath(config: config, projectDir: projectDir) : bundledNode
    guard let nodePath = runtime, FileManager.default.isExecutableFile(atPath: nodePath) else {
      showFatalAlert(
        title: "未找到兼容的 Node.js",
        message: "请重新解压下载包，或为源码版安装启用 SQLite FTS5 的 Node.js 22.16+（22.x）或 24+。"
      )
      return
    }

    let startScript = URL(fileURLWithPath: projectDir)
      .appendingPathComponent("scripts/start.mjs").path
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: nodePath)
    proc.currentDirectoryURL = URL(fileURLWithPath: projectDir)
    proc.arguments = [
      startScript,
      "--managed-by-tray",
      openOnReady ? "--open-on-ready" : "--no-open",
      "--app-bundle-path",
      Bundle.main.bundlePath,
    ]

    if embeddedProject != nil {
      proc.arguments?.append("--bundled-runtime")
    }
    var env = ProcessInfo.processInfo.environment
    let home = NSHomeDirectory()
    let extraPaths = [
      URL(fileURLWithPath: nodePath).deletingLastPathComponent().path,
      "\(home)/.local/bin",
      "/opt/homebrew/bin",
      "/usr/local/bin",
      "/usr/bin",
      "/bin",
      "/usr/sbin",
      "/sbin",
    ]
    let currentPath = env["PATH"] ?? ""
    var seen = Set<String>()
    let mergedPath = (extraPaths + currentPath.split(separator: ":").map(String.init))
      .filter { !$0.isEmpty && seen.insert($0).inserted }
      .joined(separator: ":")
    env["PATH"] = mergedPath
    proc.environment = env

    let inPipe = Pipe()
    let outPipe = Pipe()
    let errPipe = Pipe()
    proc.standardInput = inPipe
    proc.standardOutput = outPipe
    proc.standardError = errPipe

    stderrTail = ""
    supervisorProcess = proc
    supervisorWriteHandle = inPipe.fileHandleForWriting

    proc.terminationHandler = { [weak self] finishedProc in
      DispatchQueue.main.async {
        guard let self, self.supervisorProcess === finishedProc else { return }
        self.supervisorProcess = nil
        try? self.supervisorWriteHandle?.close()
        self.supervisorWriteHandle = nil
        if self.isQuitting || finishedProc.terminationStatus == 0 {
          NSApp.terminate(nil)
          return
        }
        self.currentStatus = "error"
        if self.currentError == nil || self.currentError?.isEmpty == true {
          let tail = self.stderrTail.trimmingCharacters(in: .whitespacesAndNewlines)
          self.currentError = tail.isEmpty
            ? "后台进程意外退出 (退出码 \(finishedProc.terminationStatus))"
            : tail.components(separatedBy: .newlines).last
        }
        self.updateStatusIcon()
        self.rebuildMenu()
      }
    }

    do {
      try proc.run()
    } catch {
      try? inPipe.fileHandleForWriting.close()
      try? outPipe.fileHandleForReading.close()
      try? errPipe.fileHandleForReading.close()
      supervisorProcess = nil
      supervisorWriteHandle = nil
      showFatalAlert(
        title: "无法启动相册后台进程",
        message: error.localizedDescription
      )
      return
    }

    startReadingHandle(outPipe.fileHandleForReading, supervisor: proc)
    startReadingStderr(errPipe.fileHandleForReading, supervisor: proc)
  }
}

@main
struct LuminaTrayApp {
  static func main() {
    let args = CommandLine.arguments
    let ipcMode = args.contains("--ipc")
    let noOpen = args.contains("--no-open") || args.contains("--autostart")
    let app = NSApplication.shared
    let controller = LuminaTrayController(isIpcMode: ipcMode, openOnReady: !noOpen)
    app.delegate = controller
    withExtendedLifetime(controller) { app.run() }
  }
}
