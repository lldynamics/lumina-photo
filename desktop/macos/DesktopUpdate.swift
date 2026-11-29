import Foundation

struct DesktopVersion: Comparable {
  let parts: [Int]

  init?(_ text: String, components: Int = 3) {
    let fields = text.split(separator: ".", omittingEmptySubsequences: false)
    guard fields.count == components else { return nil }
    let numbers = fields.compactMap { Int($0) }
    guard numbers.count == components, numbers.allSatisfy({ $0 >= 0 }),
          numbers.map(String.init).joined(separator: ".") == text else { return nil }
    parts = numbers
  }

  static func < (lhs: DesktopVersion, rhs: DesktopVersion) -> Bool {
    lhs.parts.lexicographicallyPrecedes(rhs.parts)
  }
}

struct DesktopRelease: Decodable {
  struct Asset: Decodable {
    let name: String
    let state: String
  }

  let tag_name: String
  let draft: Bool
  let prerelease: Bool
  let body: String?
  let assets: [Asset]
}

enum DesktopUpdateResult {
  case current(latest: String)
  case available(tag: String, minimumOS: String, notes: String, releasePage: URL)
  case incompatible(tag: String, releasePage: URL)
}

enum DesktopUpdate {
  private static let repository = "lldynamics/lumina-photo"
  static let endpoint = URL(string: "https://api.github.com/repos/\(repository)/releases/latest")!

  static func assess(
    _ release: DesktopRelease,
    currentVersion: String,
    architecture: String,
    operatingSystem: OperatingSystemVersion
  ) throws -> DesktopUpdateResult {
    let tag = release.tag_name
    guard !release.draft, !release.prerelease, tag.hasPrefix("v"),
          let latest = DesktopVersion(String(tag.dropFirst())),
          let current = DesktopVersion(currentVersion) else {
      throw URLError(.cannotParseResponse)
    }
    guard current < latest else { return .current(latest: tag) }

    let releasePage = URL(string: "https://github.com/\(repository)/releases/tag/\(tag)")!
    guard architecture == "arm64" else { return .incompatible(tag: tag, releasePage: releasePage) }
    let system = DesktopVersion("\(operatingSystem.majorVersion).\(operatingSystem.minorVersion)", components: 2)
    let prefix = "LuminaPhoto-\(tag)-macos-arm64-min"
    var minimum: (version: DesktopVersion, label: String)?
    for asset in release.assets where asset.state == "uploaded" {
      let label: String
      if asset.name.hasPrefix(prefix), asset.name.hasSuffix(".dmg") {
        label = String(asset.name.dropFirst(prefix.count).dropLast(".dmg".count))
      } else if tag == "v1.2.0", asset.name == "LuminaPhoto-v1.2.0-macos-arm64.zip" {
        label = "14.0"
      } else {
        continue
      }
      guard let required = DesktopVersion(label, components: 2), let system, required <= system else { continue }
      if minimum.map({ $0.version < required }) ?? true {
        minimum = (required, label)
      }
    }
    guard let minimum else { return .incompatible(tag: tag, releasePage: releasePage) }
    let notes = release.body?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    return .available(tag: tag, minimumOS: minimum.label, notes: notes, releasePage: releasePage)
  }

  static func check(
    currentVersion: String,
    architecture: String,
    operatingSystem: OperatingSystemVersion = ProcessInfo.processInfo.operatingSystemVersion,
    session: URLSession? = nil
  ) async throws -> DesktopUpdateResult {
    let client: URLSession
    if let session {
      client = session
    } else {
      let configuration = URLSessionConfiguration.ephemeral
      configuration.timeoutIntervalForResource = 15
      configuration.httpShouldSetCookies = false
      client = URLSession(configuration: configuration)
    }
    defer { if session == nil { client.finishTasksAndInvalidate() } }

    var request = URLRequest(url: endpoint, timeoutInterval: 12)
    request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
    let (data, response) = try await client.data(for: request)
    guard let http = response as? HTTPURLResponse, http.url == endpoint,
          http.statusCode == 200, data.count <= 2 * 1024 * 1024 else {
      throw URLError(.badServerResponse)
    }
    let release = try JSONDecoder().decode(DesktopRelease.self, from: data)
    return try assess(release, currentVersion: currentVersion, architecture: architecture, operatingSystem: operatingSystem)
  }
}
