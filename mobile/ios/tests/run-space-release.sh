#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
scratch=$(mktemp -d "${TMPDIR:-/tmp}/lumina-space.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
# Exercise the production review and confirmation code without linking PhotoKit or a real server.
xcrun swiftc -parse-as-library -swift-version 6 -warnings-as-errors -module-cache-path "$scratch/cache" \
    ios/CoreQueue.swift ios/tests/space-release-fixtures.swift ios/VerificationModels.swift ios/SpaceRelease.swift -o "$scratch/check"
"$scratch/check" "$scratch"
