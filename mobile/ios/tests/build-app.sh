#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
python3 -B ios/tests/check-targets.py

# The application embeds both extensions. A generic device build never installs
# the application, starts a simulator, or needs a signing team.
set --
if [[ -n "${LUMINA_IOS_DERIVED_DATA:-}" ]]; then
    set -- -derivedDataPath "$LUMINA_IOS_DERIVED_DATA"
fi
xcodebuild -project LuminaTransfer.xcodeproj -scheme LuminaTransfer \
    -configuration Debug -destination 'generic/platform=iOS' \
    -disableAutomaticPackageResolution -skipPackageUpdates -jobs 2 \
    "$@" CODE_SIGNING_ALLOWED=NO build
