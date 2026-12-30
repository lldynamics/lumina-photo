// swift-tools-version: 6.0
import Foundation
import PackageDescription

// Share host-compatible domain sources with the iOS app. The macOS
// resource-policy fixtures also compile the app's scheduling files directly.
let coreIncluded: Set<String> = ["Core", "Localizable.xcstrings"]
let iosDir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("ios")
let autoExcludes: [String] = ((try? FileManager.default.contentsOfDirectory(atPath: iosDir.path)) ?? [])
    .filter { !coreIncluded.contains($0) && !$0.hasPrefix(".") }
    .sorted()

let package = Package(
    name: "LuminaCore",
    defaultLocalization: "zh-Hans",
    platforms: [
        .iOS(.v17),
        .macOS(.v14),
    ],
    products: [
        .library(name: "LuminaCore", targets: ["LuminaCore"]),
    ],
    targets: [
        .target(
            name: "LuminaCore",
            path: "ios",
            exclude: autoExcludes,
            sources: ["Core"],
            resources: [
                .process("Localizable.xcstrings"),
            ],
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
        .testTarget(
            name: "LuminaCoreTests",
            dependencies: ["LuminaCore"],
            path: "Tests/LuminaCoreTests",
            swiftSettings: [
                .swiftLanguageMode(.v6),
            ]
        ),
    ]
)
