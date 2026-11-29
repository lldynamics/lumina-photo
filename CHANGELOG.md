# Changelog

All notable changes to **自己用的一个相册 (Lumina Photo)** will be documented in this file.

## [Unreleased]

### macOS desktop

- Apple Silicon DMG includes the media processing dependencies for offline first launch.
- The menu bar can check the stable GitHub release and open the download page for a compatible version.
- Desktop database upgrades retain a complete local snapshot before applying schema changes.

### Security
- **Remote HTTPS Enforcement & Certificate Validation**: Remote access requires HTTPS (`LUMINA_TLS_CERT` / `LUMINA_TLS_KEY` with SAN host/IP verification) by default; plain HTTP stays available on loopback, with explicit opt-in (`LUMINA_ALLOW_INSECURE_LAN=1`) for trusted private tunnels.
- **Spoof-Resistant Proxy Rate Limiting**: Unified `extractClientIp` across `/api/auth/login`, `/api/folder-privacy/unlock`, and `/api/public/shares/:token/unlock`, selecting the rightmost non-loopback `X-Forwarded-For` hop behind trusted/loopback proxies to prevent leftmost header spoofing and shared tunnel lockouts.
- **End-to-End Folder Privacy Hardening**:
  - Bound `lumina_folder_unlocks` cookies to the authenticated user identity, cleared unlock cookies on account switch, and automatically remapped unlock cookies when renaming or moving unlocked encrypted folders.
  - Enforced folder lock checks across subfolder creation, early pre-write multipart/chunked/local imports, and virtual curated album mutations.
  - Eliminated duplicate-import path leaks, AI/scanner SSE `currentFile` leaks, and `missingPhashCount` side-channels on locked/excluded folders.
  - Stripped `folder_privacy.lock_passcode_hash` from metadata backup archives while preserving and restoring `is_excluded` folder rules.
  - Added self-lockout protection preventing sole/logged-in admins from deleting, deactivating, or demoting the last global admin credential.

### Added
- **Desktop Launchers & Menu Bar / Tray Helpers**: Native macOS `自己用的一个相册.app` (`LuminaTray.swift` with natural semantic Node version sorting) and Linux system tray helper (`lumina-tray.py`) with launch-at-login controls (`LaunchAgent` / XDG autostart) and single-instance IPC supervision.
- **Folder Passcodes & Global Exclusion**: Per-folder passcode locks (`LockedFolderGate`, `FolderPrivacyModal`, `FolderPrivacySettingsPanel`), unified `SettingsModal`, and locked-folder disabling across drag-and-drop, context menus, and target folder pickers.
- **Retained Originals Space Breakdown & One-Click OS-Trash Cleanup**: Surfaced `.lumina-retained-*` and `.lumina-originals` backup footprint in `StorageView` with one-click OS Trash cleanup (`POST /api/timeline/storage/clean-retained`).

### Fixed
- **Deleted Folder Lifecycle (`deleted_folders`)**: Prevented folders deleted with `trash_contents` from reappearing after emptying the Recycle Bin, and allowed deleting empty folders containing internal `.lumina-*` backup subdirectories while preserving non-media sidecar files.
- **People Cover & Integrity Reconciliation**: Preserved manual `cover_face_id` selections outside a person's top-4 confidence samples when privacy rules exist; added `reconcilePeopleIntegrity` across purge, library removal, photo rotation, scanner updates, and backup restore; fixed `is_organized` recomputation on `all_trashed` restore.
- **Backup/Restore Concurrency & Tag Navigation**: Added mutual exclusion and multipart truncation validation to `/api/backup/restore`, refreshed folder tree cache and AI vectors after restore, surfaced partial errors in batch media move/copy, and fixed sidebar tag rename/delete navigation jumps.
- **Zero-Data-Loss File & Metadata Verification**: Windows/macOS/Linux photo moves, rotations, and cross-volume folder moves verify extended attributes, Finder metadata, and alternate data streams before retiring sources.

### Performance
- **Smart Album Count Cache & Async Media Checks**: Cached `getSmartAlbumsWithCounts` keyed by SQLite `pragma_data_version` + `total_changes()`, switched media/share streaming checks to async `stat`, avoided redundant temporary staging retention copies on browser uploads, and added 48-hour orphan cleanup for `tmp/chunks`.
- **Runtime Requirement**: Node.js runtime must provide SQLite FTS5 (minimum supported 22.x release is 22.16.0).

## [1.2.0] - 2026-11-23

### Security
- **Full `allowedLibraryIds` Isolation**: Enforced scoped library authorization across people mutations (`/api/people/:id`, `/api/people/merge`, `/api/people/recluster`, `/api/faces/:faceId/reassign`), virtual albums (`PATCH`/`DELETE`, `coverMediaId`, `DELETE /api/albums/:id/media`), tags, smart albums, folder album covers, system info/SSE events, and AI status/semantic search.
- **Session Expiration & Server-Side Revocation**: Added 30-day token expiration (`exp`) and SQLite-backed `revoked_sessions` revocation on logout; automatically sets cookie `Secure` behind HTTPS/trusted proxies.
- **Reverse Proxy Hardening**: Added `LUMINA_TRUST_PROXY` (`trustProxy`) so `X-Forwarded-Host` and `X-Forwarded-For` / `X-Real-IP` are only trusted from loopback or explicitly trusted proxies, preventing remote CSRF Origin spoofing and shared rate-limit bucket lockouts.
- **Backup & Upload Safety**: Stripped user credentials (`users`), active `shares`, `revoked_sessions`, and passcode/secret settings from exported backup snapshots; added 64 MiB central directory and 2 GiB decompressed byte caps against Zip Bomb/OOM attacks; added atomic temp-file archive writes; capped chunked upload size (16 GiB) and total chunks (4096) with `readdir`-based resume inspection.
- **Private Media Caching & Safe QR Rendering**: Switched authenticated thumbnail, preview, and face thumbnail responses from `Cache-Control: public` to `private`; replaced `dangerouslySetInnerHTML` QR SVG injection with `<img>` `data:image/svg+xml` URLs.

### Added
- **Volume Identity & Storage Resilience**: Added macOS (`VolumeUUID`/devfs) and Linux (`mnt_id`/`diskseq`/`f_fsid`) removable-volume identity tracking (`libraryRoots.ts`), cross-volume `EXDEV` rollback-safe file transfers, offline mount protection, and atomic staging builds (`scripts/build.mjs`).
- **Family Member Inline Editor**: Added in-place editing of family member display names, roles, passwords, and allowed library scopes inside `AdminAuthModal`.
- **Lightbox Resilience & Transcode Seek**: Added image/video/Live Photo load-failure fallbacks with retry controls and a seek progress slider (`startSec`) for fMP4 transcoded video streams.
- **Frontend Architecture & Resilience**: Added React `ErrorBoundary` wrapping the app shell, main workspace views, Lightbox, and Public Share view; extracted `useLibraryRealtime`, `useNavHistory`, `buildContextMenu`, `FolderAlbumHeader`, and `permissions` out of `App.tsx`.
- **Testing, CI & Repo Hygiene**: Added backend regression suites (`repair.test.ts`, `audit_v3.test.ts`), frontend unit tests (`web/tests/frontend.test.ts`), root `typecheck`/`test:server`/`test:web` scripts, GitHub Actions CI (`.github/workflows/ci.yml`), `.editorconfig`, and `.prettierrc.json`.

### Fixed
- **Passcode Change Self-Lockout**: Fixed `POST /api/auth/passcode` returning stale `authenticated: false` when updating the admin passcode or enabling `requireOnLoopback`.
- **AI Pipeline Compatibility**: Fixed missing shard subdirectory in `lgThumb` lookup; routed HEIC/RAW photos through unified `decodeToSharpSource`; forced `.toColourspace('srgb')` for grayscale images in face/CLIP engines; deferred offline-volume photos instead of permanently marking them complete.
- **Image, Video, Export & Geocoder Fixes**: Prevented single corrupt HEIC files from poisoning global Sharp HEIC support; made `generateFaceThumb` single-pass, bounds-safe, concurrency-deduped, and atomic; fixed odd-width video hover preview encoding (`libx264`/`yuv420p`) with LRU cache pruning; eliminated transcode concurrency slot TOCTOU race and added explicit stream mapping + even-dimension padding; canonicalized symlinked library roots; added disconnect cancellation and `_export_warnings.txt` reporting to streaming ZIP exports; fixed high-latitude bounding-box pre-filter in offline reverse geocoding.
- **Frontend & PWA Fixes**: Unified `isGlobalAdmin` / `canShareAlbum` permission gating across all components; fixed `DuplicatesView` React key collisions; added async error handling across modals; upgraded Service Worker (`lumina-shell-v2`) to cache only HTTP 200 navigations, return safe offline responses, and bound `/assets/` cache size.

### Performance
- **100k-Scale Optimizations**: Added short TTL caching for Linux non-block mounts (`SMB`/`NFS`/`FUSE`/`tmpfs`) to avoid synchronous `stat` event-loop stalls; throttled AI SSE status broadcasts to 600ms; introduced incremental in-memory `FaceCentroidCache` clustering; paginated pending thumbnail generation and cursor-based `phash` / offline-geocode backfills; restricted `VirtualTimeline` `Shift+Click` to fetch only the closed range of months between anchor and target and smoothed intermediate page seam rows and year scrubber markers.

## [1.1.0] - Initial Tagged Release
- Local privacy photo/video album for 100k+ media with SQLite FTS5, offline AI (OCR, Human WASM face clustering, SigLIP2 semantic search), folder-backed and virtual albums, family roles, resumable chunked uploads, LAN/Tailscale sharing, and metadata backup/restore.
