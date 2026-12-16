import Foundation

@main
struct DesktopUpdateTests {
  static func main() throws {
    let macOS14 = OperatingSystemVersion(majorVersion: 14, minorVersion: 0, patchVersion: 0)

    func assess(
      _ tag: String,
      current: String = "1.2.1",
      assets: [DesktopRelease.Asset] = [],
      architecture: String = "arm64",
      prerelease: Bool = false
    ) throws -> DesktopUpdateResult {
      try DesktopUpdate.assess(
        DesktopRelease(tag_name: tag, draft: false, prerelease: prerelease, body: "Release notes", assets: assets),
        currentVersion: current, architecture: architecture, operatingSystem: macOS14
      )
    }

    guard case .current(let latest) = try assess("v1.2.0"), latest == "v1.2.0",
          case .current = try assess("v1.2.1") else {
      fatalError("A matching or older stable release should never be offered as an update")
    }

    let asset = DesktopRelease.Asset(name: "LuminaPhoto-v1.2.10-macos-arm64-min14.0.dmg", state: "uploaded")
    guard case .available(let tag, let minimumOS, let notes, let page) = try assess("v1.2.10", assets: [asset]),
          tag == "v1.2.10", minimumOS == "14.0", notes == "Release notes",
          page.absoluteString == "https://github.com/lldynamics/lumina-photo/releases/tag/v1.2.10" else {
      fatalError("A compatible stable release should show notes and its official release page")
    }

    let futureAsset = DesktopRelease.Asset(name: "LuminaPhoto-v1.2.10-macos-arm64-min15.0.dmg", state: "uploaded")
    let pendingAsset = DesktopRelease.Asset(name: asset.name, state: "new")
    guard case .incompatible = try assess("v1.2.10", assets: [futureAsset, pendingAsset]),
          case .incompatible = try assess("v1.2.10", assets: [asset], architecture: "x86_64"),
          case .incompatible = try assess("v1.2.10") else {
      fatalError("Unavailable assets and incompatible Macs should not be offered a download")
    }

    let oldZip = DesktopRelease.Asset(name: "LuminaPhoto-v1.2.0-macos-arm64.zip", state: "uploaded")
    guard case .available = try assess("v1.2.0", current: "1.1.0", assets: [oldZip]) else {
      fatalError("Recognize the published v1.2.0 ZIP")
    }

    for (tag, prerelease) in [("v1.3.0", true), ("v1.3.0-rc1", false), ("v1.2", false), ("v1.02.1", false)] {
      do {
        _ = try assess(tag, prerelease: prerelease)
        fatalError("Unrecognized or prerelease tag accepted: \(tag)")
      } catch let error as URLError where error.code == .cannotParseResponse {
        continue
      }
    }
    print("Desktop update selection passed")
  }
}
