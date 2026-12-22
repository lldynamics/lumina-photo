#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lumina-policy.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
cp ios/tests/resource-policy-fixtures.swift "$scratch/main.swift"
xcrun swiftc -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/ResourcePolicy.swift "$scratch/main.swift" -o "$scratch/resource"
"$scratch/resource"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/CoreQueue.swift ios/BackupSample.swift ios/tests/backup-sample-fixtures.swift -o "$scratch/sample"
"$scratch/sample" "$scratch" ../server/tests/fixtures/synthetic.heic
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/SharedInbox.swift ios/tests/share-inbox-fixtures.swift -o "$scratch/share-inbox"
"$scratch/share-inbox"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/TransferShared.swift ios/tests/widget-fixtures.swift -o "$scratch/widget"
"$scratch/widget"
# Exercise the same observation bridge used by chunk progress, without
# constructing a Photos library or activating any real upload worker.
{
    printf 'import Foundation\nimport Combine\nimport Observation\n'
    awk '/^\/\/ MARK: - Upload Model/{on=1} /^    \/\/ Mutation of @Published arrays/{on=0} on' ios/LuminaTransfer.swift
    awk '/^    var uploadedBytes: Int64 \{/{on=1} /^    @Published var uploadedItemCount/{on=0} on' ios/LuminaTransfer.swift
    printf '}\n'
} > "$scratch/meter.swift"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    "$scratch/meter.swift" ios/tests/meter-fixtures.swift -o "$scratch/meter"
"$scratch/meter"
# Exercise the production selection, scheduler and queue code against controlled
# PhotoKit visibility and a synthetic worker. Keep this host-only and offline.
{
    printf 'import Foundation\n'
    awk '/^struct AssetReadCheck:/{on=1} /^struct NASClient:/{on=0} on' ios/LuminaTransfer.swift
    printf 'extension UploadModel {\n'
    awk '/^    nonisolated static func asset\(/{on=1} on{print} on&&/^    }$/{exit}' ios/LuminaTransfer.swift
    awk '/^    private func connectedStatus\(/{on=1} /^    private var width:/{on=0} on' ios/CoreEngine.swift
    printf '}\n'
    awk '/^final class ChunkUploadActivity /{print "@MainActor";on=1} on{print} on&&/^}$/{exit}' ios/LuminaTransfer.swift
    printf 'extension TransferAutomation {\n'
    awk '/^    private func retryLater\(/{on=1} on{print} on&&/^    }$/{exit}' ios/TransferAutomation.swift
    awk '/^    func enqueueAutomatic\(/{on=1} on{print} on&&/^    }$/{exit}' ios/TransferAutomation.swift
    awk '/^    func runAutomatic\(/{on=1} /^    func publish\(/{on=0} on' ios/TransferAutomation.swift
    printf '}\n'
} > "$scratch/transfer.swift"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/CoreQueue.swift ios/TransferPolicy.swift ios/tests/transfer-fixtures.swift "$scratch/transfer.swift" -o "$scratch/transfer"
"$scratch/transfer" "$scratch"
for check in queue automation; do
    case "$check" in
        queue) module=CoreQueue ;;
        automation) module=TransferPolicy ;;
    esac
    xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
        "ios/$module.swift" "ios/tests/$check-fixtures.swift" -o "$scratch/$check"
    "$scratch/$check" "$@"
done
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/CoreQueue.swift ios/GalleryCore.swift ios/PickDraft.swift ios/TriageDraft.swift ios/TripCompletion.swift ios/SearchConditions.swift ios/ReviewBook.swift ios/SpaceAdvice.swift ios/TravelPack.swift ios/FamilyBallot.swift ios/EditHistory.swift ios/PhotoRemoval.swift ios/StudioArchive.swift ios/GalleryOrganization.swift ios/WallTimeline.swift ios/tests/timeline-fixtures.swift ios/GalleryPlus.swift ios/Replica.swift ios/CityIndex.swift ios/GalleryIntelligence.swift ios/GalleryAPI.swift ios/OfflineStorage.swift ios/PhotoAdjustments.swift ios/PhotoHistogram.swift ios/VaultArchive.swift ios/tests/plus-fixtures.swift ios/tests/offline-fixtures.swift ios/tests/gallery-workflow-fixtures.swift ios/tests/photo-removal-fixtures.swift ios/tests/round4-fixtures.swift ios/tests/http-fixtures.swift ios/tests/draft-fixtures.swift ios/tests/gallery-fixtures.swift -o "$scratch/gallery"
"$scratch/gallery" "$@"
for option in "$@"; do
    if [[ "$option" == --gallery-http ]]; then
        node ios/tests/backup-sample-http.mjs "$scratch/sample" "$scratch" ../server/tests/fixtures/synthetic.heic
        node ios/tests/gallery-http.mjs "$scratch/gallery" "$@"
    fi
done
sdk=$(xcrun --sdk iphoneos --show-sdk-path)
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-ios" -sdk "$sdk" -target arm64-apple-ios17.0 -typecheck ios/*.swift
for target in Widget Share; do
    xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-ios" \
        -sdk "$sdk" -target arm64-apple-ios17.0 -typecheck -application-extension ios/TransferShared.swift "ios/$target/"*.swift
done
