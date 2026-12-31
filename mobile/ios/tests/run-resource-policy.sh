#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lumina-policy.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
cp ios/tests/resource-policy-fixtures.swift "$scratch/main.swift"
xcrun swiftc -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Core/Transfer/ResourcePolicy.swift ios/Core/Transfer/TransferPolicy.swift "$scratch/main.swift" -o "$scratch/resource"
"$scratch/resource"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Core/Transfer/CoreQueue.swift ios/Core/Transfer/TransferStore.swift ios/Core/Transfer/TransferPolicy.swift \
    ios/Backup/BackupSample.swift ios/tests/backup-sample-fixtures.swift -o "$scratch/sample"
"$scratch/sample" "$scratch" ../server/tests/fixtures/synthetic.heic
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Transfer/SharedInbox.swift ios/tests/share-inbox-fixtures.swift -o "$scratch/share-inbox"
"$scratch/share-inbox"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Core/Transfer/TransferShared.swift ios/tests/widget-fixtures.swift -o "$scratch/widget"
"$scratch/widget"
# Build the production meter and coordinator directly. The fixture supplies
# synthetic PhotoKit, network and background-task dependencies on macOS.
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Transfer/UploadModel.swift ios/tests/meter-fixtures.swift -o "$scratch/meter"
"$scratch/meter"
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    ios/Core/Transfer/CoreQueue.swift ios/Core/Transfer/TransferStore.swift ios/Core/Transfer/TransferPolicy.swift ios/Transfer/UploadScheduling.swift \
    ios/Transfer/AutomaticBackup.swift ios/tests/transfer-fixtures.swift -o "$scratch/transfer"
"$scratch/transfer" "$scratch"
for check in queue automation; do
    case "$check" in
        queue) sources=(ios/Core/Transfer/CoreQueue.swift ios/Core/Transfer/TransferStore.swift) ;;
        automation) sources=(ios/Core/Transfer/TransferPolicy.swift) ;;
    esac
    xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
        "${sources[@]}" "ios/tests/$check-fixtures.swift" -o "$scratch/$check"
    "$scratch/$check" "$@"
done
gallery_sources=(
    ios/Core/*/*.swift
    ios/tests/timeline-fixtures.swift ios/tests/plus-fixtures.swift ios/tests/offline-fixtures.swift
    ios/tests/gallery-workflow-fixtures.swift ios/tests/photo-removal-fixtures.swift ios/tests/round4-fixtures.swift
    ios/tests/http-fixtures.swift ios/tests/draft-fixtures.swift ios/tests/playback-fixtures.swift
    ios/tests/gallery-fixtures.swift
)
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-mac" \
    "${gallery_sources[@]}" -o "$scratch/gallery"
"$scratch/gallery" "$@"
for option in "$@"; do
    if [[ "$option" == --gallery-http ]]; then
        node ios/tests/backup-sample-http.mjs "$scratch/sample" "$scratch" ../server/tests/fixtures/synthetic.heic
        node ios/tests/playback-http.mjs "$scratch/gallery"
        node ios/tests/gallery-http.mjs "$scratch/gallery" "$@"
    fi
done
# These globs include every app module and leave the two extensions separate.
app_sources=(ios/Core/*/*.swift)
for folder in ios/*/; do
    case "$folder" in
        ios/Core/|ios/Widget/|ios/Share/|ios/tests/) continue ;;
    esac
    for source in "$folder"*.swift; do
        if [[ -f "$source" ]]; then app_sources+=("$source"); fi
    done
done
sdk=$(xcrun --sdk iphoneos --show-sdk-path)
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-ios" -sdk "$sdk" -target arm64-apple-ios17.0 -typecheck "${app_sources[@]}"
for target in Widget Share; do
    xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache-ios" \
        -sdk "$sdk" -target arm64-apple-ios17.0 -typecheck -application-extension ios/Core/Transfer/TransferShared.swift "ios/$target/"*.swift
done
