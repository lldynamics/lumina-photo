#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lumina-space.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
# Exercise the production review and confirmation code without linking PhotoKit or a real server.
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache" \
    ios/Core/Transfer/CoreQueue.swift ios/Core/Transfer/TransferStore.swift \
    ios/tests/space-release-mocks.swift ios/tests/space-release-fixtures.swift \
    ios/Backup/VerificationModels.swift ios/Backup/SpaceReleaseModels.swift \
    ios/Backup/ReleaseChecks.swift ios/Backup/SpaceRelease.swift -o "$scratch/check"
"$scratch/check" "$scratch"
mkdir "$scratch/alternate"
"$scratch/check" "$scratch/alternate" --alternate
