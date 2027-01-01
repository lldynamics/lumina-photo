# Changelog

All notable changes to **自己用的一个相册 (Lumina Photo)** will be documented in this file.

## [Unreleased]

### Fixed
- Made session revocation transactional and declared the minimum role of every gallery API route.
- Restored the transfer container build context and reported failures from all independent test suites.
- Desktop autostart on macOS and Linux now preserves database snapshot intervals and retention, log settings, and the HTTPS receiver address. Pairing secrets stay out of launcher files.
- Reserved encoding capacity for signed-in users, isolated catalog progress updates, and moved share storage checks away from the main event loop.
- **HLS Cache Safety, Concurrency & Windows I/O**: Protected active HLS `.ts`/`.tmp.ts` files and source leases during `POST /api/system/clear-cache`; switched shared HLS segment jobs to reference-counted cancellation so one client disconnecting never aborts another viewer; added a bounded FIFO wait queue before HTTP 503; and added revision-keyed reusable input leases on Windows to avoid copying full source videos per 4-second segment.
- **iOS `HLSLocalProxy` Background Recovery & `LuminaCore` Auto-Excludes**: Detected post-startup `NWListener` interruption in `HLSLocalProxy` and seamlessly rebuilt the loopback proxy from the saved playback timestamp when returning from background; replaced manual 80-line `exclude` lists in `mobile/Package.swift` with automatic derivation.

### Changed
- New optional share passcodes require eight characters. Existing links still accept their original passcodes.
- New directory selections default to ordinary subdirectories of the home directory. Configure `LUMINA_ALLOWED_ROOTS` for other mounts.
- Custom trash now records the original location. Permanent expiry requires an explicit `LUMINA_TRASH_RETENTION_DAYS` setting.
- The web gallery and public viewer use Simplified Chinese. The partial language switch was removed.

### Added
- NAS administrators can protect incomplete uploads in a separate vault and approve a 24-hour resume window after verifying the original file. The original pairing must still be valid. iOS shows pairing deadlines and explains when a protected upload needs administrator approval.
- **Brand Icons, Maskable PWA & Desktop Tray Assets**:
  - Redesigned the Lumina brand emblem across `web/public/icon.svg`, small-size `web/public/favicon.svg`, and full-bleed safe-zone `web/public/icon-maskable.svg` (with `/api/system/pwa-icon/:size?maskable=1` and Apple Touch Icon maskable rendering).
  - Updated macOS `.icns` generation with HIG-compliant inset and drop shadow, added a custom monochrome template menu bar icon in `desktop/macos/LuminaTray.swift`, added a crisp `desktop/assets/tray-icon.svg` for Linux trays, and packed a 6-resolution Windows `desktop/assets/app-icon.ico` wired into `desktop/windows/lumina-tray.ps1`.
- **Unified Web Gallery Theme, OLED/Paper Modes, Ambient Lightbox & Illustrations**:
  - Aligned Web accent tokens (`--lumina-accent`) with the iOS optical-teal gallery palette across primary/secondary views, floating chrome, modals, and public share pages.
  - Added Warm Paper (`paper`) and Pure OLED (`oled`) theme modes alongside Light/Dark/System, an instant thumbnail corner style toggle (`rounded` / `sharp`), toggleable Lightbox ambient backlight glow with Ken Burns slideshow motion, refreshed editorial `MemoriesStrip` cards, shimmer timeline skeletons, and 5 adaptive dual-tone SVG empty-state illustrations (`Illustrations.tsx`).
- **iOS AppIcon & Widget Visual Polish**:
  - Refreshed 1024px Light, Dark, and Tinted `AppIcon` assets in `mobile/ios/Assets.xcassets/AppIcon.appiconset`.
  - Upgraded `UploadWidget`, `TransferLiveWidget`, `DownloadLiveWidget`, and `MemoryWidget` with a circular medium progress ring, ambient corner tinting, `.widgetAccentable()` StandBy/Tinted support, dark twilight Lock Screen Live Activity styling, balanced Dynamic Island layouts, and frosted memory category pills.
- **Cross-Browser HLS, ABR Master Playlists, HDR Tone Mapping & Share HLS**:
  - Added `GET /api/media/:id/hls/master.m3u8` adaptive-bitrate playlists (`1080p` / `720p`) and authenticated public-share HLS endpoints (`/api/public/shares/:token/media/:mediaId/hls/{master.m3u8,index.m3u8,:segment}`) with `stripMetadata`-isolated `hls-v2` cache keys.
  - Added automatic 10-bit HDR (HLG / PQ) to SDR Hable tone-mapping (`zscale` + `tonemap=hable` with safe fallback) across streaming and HLS transcodes, plus `-c:v copy` remux fast-path for compatible H.264/AAC originals.
  - Added lazy-loaded `hls.js` (`hls-vendor` chunk) playback in Web `Lightbox` and `MobileTriageModal` so Chrome, Edge, and Firefox use cached HLS playback alongside Safari.
- **Video Keyframe Local AI Indexing**: Extended SigLIP2 semantic search, visual similarity, and Human WASM face detection/thumbnails to cover videos via decoded poster frames while keeping OCR scoped to photos/screenshots.
- **Active Session Management, Security Audit Log, OpenAPI 3.1 & Full Database Snapshots**:
  - Added explicit `PRAGMA user_version` SQLite schema migrations (`v2` adding `user_sessions` and `audit_logs`) with zero-DDL startup fast-path and downgrade protection.
  - Added per-user active session listing and remote device revocation (`GET /api/auth/sessions`, `DELETE /api/auth/sessions/:tokenHash`, `POST /api/auth/sessions/revoke-others`) and admin security audit logs (`GET /api/system/audit-logs`), surfaced as tabs in `AdminSecurityModal`.
  - Added verified full SQLite database snapshot management (`GET/POST/DELETE /api/backup/snapshots`, optional `LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS` rotation) inside `BackupRestoreModal`.
  - Added structured logging (`LUMINA_LOG_LEVEL`, `LUMINA_LOG_FORMAT`) and admin-only live OpenAPI 3.1 contract introspection (`GET /api/system/openapi.json`).
- Web deep links now synchronize the current view with the URL (`/?view=...`) and omit locked or private folder paths.
- **Ops, Desktop & CI Parity**: Added optional `lumina-transfer` Docker sidecar (`Dockerfile.transfer`, `docker compose --profile backup up -d`), zero-dependency Windows system tray launcher (`desktop/windows/lumina-tray.ps1`), and wired `swift test --package-path mobile`, `test_lumina_tray.py`, and `bridge-check.mjs` into GitHub Actions CI.

## [1.2.3] - 2026-12-19

- Aligned the app, server, web, desktop and NAS version metadata. Desktop builds read the project version directly.
- Preserved inbox originals, phone backup pairings and album assignments across retries. Rechecked backup merges and retained originals before applying changes.
- Kept photo adjustments across moves, scoped undo to the current deletion and fixed selection across pages and smart album filters.

## [1.2.2] - 2026-12-16

- Added a manual software update panel in Settings for global administrators, including stable release notes, installation guidance and download links for applicable packages.
- Added an update shortcut in the Linux tray and macOS development launcher. The Mac distribution retains its native update checker, offline runtime and snapshot before database migration.

### Security
- **Remote HTTPS Enforcement & Certificate Validation**: Remote access requires HTTPS (`LUMINA_TLS_CERT` / `LUMINA_TLS_KEY` with SAN host/IP verification) by default; plain HTTP stays available on loopback, with explicit opt-in (`LUMINA_ALLOW_INSECURE_LAN=1`) for trusted private tunnels.
- **Spoof-Resistant Proxy Rate Limiting**: Unified `extractClientIp` across `/api/auth/login`, `/api/folder-privacy/unlock`, and `/api/public/shares/:token/unlock`, selecting the rightmost non-loopback `X-Forwarded-For` hop behind trusted/loopback proxies to prevent leftmost header spoofing and shared tunnel lockouts.
- **End-to-End Folder Privacy Hardening**:
  - Bound `lumina_folder_unlocks` cookies to the authenticated user identity, cleared unlock cookies on account switch, and automatically remapped unlock cookies when renaming or moving unlocked encrypted folders.
  - Enforced folder lock checks across subfolder creation, early pre-write multipart/chunked/local imports, and virtual curated album mutations.
  - Eliminated duplicate-import path leaks, AI/scanner SSE `currentFile` leaks, and `missingPhashCount` side-channels on locked/excluded folders.
  - Stripped `folder_privacy.lock_passcode_hash` from metadata backup archives while preserving and restoring `is_excluded` folder rules.
  - Added self-lockout protection preventing sole/logged-in admins from deleting, deactivating, or demoting the last global admin credential.
  - Canonicalized case-insensitive filesystem folder paths (macOS APFS / Windows NTFS) across folder privacy rules, mutations, and SQL predicates, and supported atomic two-step case-only folder renames (`travel` → `Travel`).
  - Enforced global excluded-folder rules (`is_excluded = 1`) on public folder/album shares, expiring `share-v2` unlock cookies, registered-library overlap blocks on local import/export, bounded `SlidingWindowRateLimiter` key capacity with per-IP login limiting, active staging locks during `clean-retained`, and thorough frontend state/Service Worker cache cleanup on relock and logout.
- **Client Upload Privacy, Viewer Parity & Single-Pass Share Stripping**: Cleared persisted chunked-upload receipts (`lumina.upload.v2.*`) on logout, account switch, and folder relock; cleared `lumina-share-target-v1` on explicit logout without disrupting logged-out Share Target handoff; paused persistent IndexedDB thumbnail writes whenever any locked folder is unlocked; filtered locked/excluded folders out of background AI queues; restricted viewers from `/api/import/local/*`; and performed single-pass FFmpeg metadata stripping (`-map_metadata -1`) on transcoded public share streams.

### Added
- **Lightbox Interactive Crop, Flip & Revert-to-Original Studio**: Added `LightboxCropOverlay` (`C` shortcut), `POST /api/media/:id/transform`, and `POST /api/media/:id/revert-original` with free/aspect-locked cropping (`1:1`, `4:3`, `3:2`, `16:9`, `9:16`), 90°/270° rotation, horizontal/vertical mirroring, lossless multi-stage Sharp encoding (`mozjpeg` Q95 `4:4:4`), geometric `media_faces` coordinate remapping, permanent earliest-original backup protection in `.lumina-originals`, and non-destructive `saveMode: 'copy'` across `HEIC`, `RAW`, and Live Photos.
- **Full Live Photo Paired Export & Cross-Browser Playback**: Added streaming paired `.zip` bundle download (`GET /api/media/:id/live-bundle` & `/api/public/shares/:token/media/:mediaId/live-bundle`) preserving matching Apple Live Photo stems, standalone `.mov` download (`?download=1`), Lightbox & context-menu Live Photo download options, and automatic fMP4 `?transcode=1` overlay fallback for Chrome/Edge/Firefox/Android.
- **Desktop Launchers & Menu Bar / Tray Helpers**: Native macOS `自己用的一个相册.app` (`LuminaTray.swift` with natural semantic Node version sorting) and Linux system tray helper (`lumina-tray.py`) with launch-at-login controls (`LaunchAgent` / XDG autostart) and single-instance IPC supervision.
- **Folder Passcodes & Global Exclusion**: Per-folder passcode locks (`LockedFolderGate`, `FolderPrivacyModal`, `FolderPrivacySettingsPanel`), unified `SettingsModal`, and locked-folder disabling across drag-and-drop, context menus, and target folder pickers.
- **Retained Originals Space Breakdown & One-Click OS-Trash Cleanup**: Surfaced `.lumina-retained-*` and `.lumina-originals` backup footprint in `StorageView` with one-click OS Trash cleanup (`POST /api/timeline/storage/clean-retained`).
- **Docker / NAS Deployment, Hardware Video Transcoding & Unattended Ops**: Added multi-stage `Dockerfile` and `docker-compose.yml` with `/api/health`, admin diagnostics & cache clearing (`GET /api/system/diagnostics`, `POST /api/system/clear-cache`, container bridge IP detection), hardware-accelerated video transcoding (`VideoToolbox` / `VA-API` / `QSV` / `NVENC` with automatic `libx264` fallback and `1080p` / `720p` quality tiers), OpenZFS volume identity support, configurable scan concurrency & periodic incremental rescans (`LUMINA_SCAN_CONCURRENCY`, `LUMINA_SCAN_INTERVAL_MIN`), AI throttling & quiet hours (`LUMINA_AI_THROTTLE_MS`, `LUMINA_AI_QUIET_HOURS`), scheduled rotating metadata auto-backups (`LUMINA_AUTO_BACKUP_INTERVAL_HOURS`, `LUMINA_AUTO_BACKUP_KEEP`), and SMB/NFS polling intervals (`pollIntervalSec`) for auto-ingest watchers.
- **Upload Assistant, Background Queue, Global Drag-and-Drop & PWA Share Target**: Added `UploadQueueContext`, `UploadFloatingBar`, global page/folder drag-and-drop (`AlbumFileDrop`, `fileDrop.ts`), clipboard paste upload, Web Worker off-thread hashing (`hashWorker.ts`) for zero-bandwidth client duplicate pre-checks (`POST /api/import/check-duplicates`) and intra-batch dedup, `preserve` folder structure mode, post-import album/tag assignment & admin AI auto-index triggers, pause/resume/cancel chunk session cleanup (`DELETE /api/import/chunked/:uploadId`), cancellable async local import jobs (`/api/import/local/start|jobs`), and PWA Web Share Target (`/?action=share-target`).
- **Persistent Thumbnail Cache, Mobile UX Overhaul & Viewport Map Clustering**: Added 2-store IndexedDB `persistentThumbStore` for instant cold-start timeline rendering, PWA app shortcuts, focal-point pinch zoom, swipe gestures, bottom-sheet dialogs integrated with browser Back navigation, batch Web Share file export, offline reconnect screen, and zoom-adaptive map clustering (`GET /api/timeline/locations/clusters`).
- **Disk Pressure Protection & Long-Run Performance Monitor**: Added server disk-space guard (`diskSpace.ts`) pausing writes below 1 GiB (HTTP 507) with automatic recovery at 1.25 GiB, and opt-in `LUMINA_PERF_INTERVAL_MS` JSON telemetry (`performanceMonitor.ts`) with optional macOS I/O sampler (`server/benchmarks/macos-io.{c,mjs}`).

### Fixed
- **Deleted Folder Lifecycle (`deleted_folders`)**: Prevented folders deleted with `trash_contents` from reappearing after emptying the Recycle Bin, and allowed deleting empty folders containing internal `.lumina-*` backup subdirectories while preserving non-media sidecar files.
- **People Cover & Integrity Reconciliation**: Preserved manual `cover_face_id` selections outside a person's top-4 confidence samples when privacy rules exist; added `reconcilePeopleIntegrity` across purge, library removal, photo rotation, scanner updates, and backup restore; fixed `is_organized` recomputation on `all_trashed` restore.
- **Backup/Restore Concurrency & Tag Navigation**: Added mutual exclusion and multipart truncation validation to `/api/backup/restore`, refreshed folder tree cache and AI vectors after restore, surfaced partial errors in batch media move/copy, and fixed sidebar tag rename/delete navigation jumps.
- **Zero-Data-Loss File & Metadata Verification**: Windows/macOS/Linux photo moves, rotations, and cross-volume folder moves verify extended attributes, Finder metadata, and alternate data streams before retiring sources.
- **Audit v7 Data Integrity, Export, Dedup & Frontend Fixes**:
  - Allowed previews of trashed items and cleanly purged orphaned trashed rows whose files were already removed on online volumes; tolerated `stat.dev`-only changes across remounts/container restarts without discarding AI/face indexes.
  - Made backup restores cancellable with progress reporting, cleaned orphaned `pre-restore-*.zip` archives on failed/aborted merges, aborted in-flight manual backup/restore jobs unconditionally on server `onClose`, isolated soft-deleted faces from reclustering, and prevented duplicate-person fragmentation during restore.
  - Preserved EXIF, `mtime`, and ICC profiles across JPEG/ZIP/local exports, disambiguated same-batch flat export collisions, recorded `revert-original` superseded backup directories for cleanable storage tracking, upgraded near-duplicate MIH search to exact 7-chunk matching up to Hamming distance 13, and backfilled `full_hash` during exact dedup verification.
  - Fixed day-bucket timeline inversion sorting (`b.takenAtTs - a.takenAtTs`), counted `live_photo_size` consistently across both `minFileSizeBytes` and `maxFileSizeBytes`, stabilized `ImportModal` drop/paste `useEffect` dependencies during active uploads, preserved `authRequired`/`folderLocked` flags on XHR upload errors, and reset mobile selection sheet drag state on external close.

### Performance
- **Smart Album Count Cache & Async Media Checks**: Cached `getSmartAlbumsWithCounts` keyed by SQLite `pragma_data_version` + `total_changes()`, switched media/share streaming checks to async `stat`, avoided redundant temporary staging retention copies on browser uploads, and added 48-hour orphan cleanup for `tmp/chunks`.
- **Large-Catalog Worker Cache, Cooperative Scans & B-Tree Share Queries**: Added an 8-entry `PRAGMA data_version`-validated binary summary cache in `skeletonWorker.mjs`, indexed timeline match reuse with dense range representation and adjacent page seek, cooperative async face reclustering and disconnect-abortable duplicate/similar scans, decoupled background thumbnail generation, B-tree range prefix predicates for folder shares, and `skipRetained=1` fast storage queries.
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
- **Testing, CI & Repo Hygiene** added backend regression suites (`repair.test.ts` and the suite now named `gallery_access_and_processing.test.ts`), frontend tests (`web/tests/frontend.test.ts`), root `typecheck`/`test:server`/`test:web` scripts, GitHub Actions CI (`.github/workflows/ci.yml`), `.editorconfig`, and `.prettierrc.json`.

### Fixed
- **Passcode Change Self-Lockout**: Fixed `POST /api/auth/passcode` returning stale `authenticated: false` when updating the admin passcode or enabling `requireOnLoopback`.
- **AI Pipeline Compatibility**: Fixed missing shard subdirectory in `lgThumb` lookup; routed HEIC/RAW photos through unified `decodeToSharpSource`; forced `.toColourspace('srgb')` for grayscale images in face/CLIP engines; deferred offline-volume photos instead of permanently marking them complete.
- **Image, Video, Export & Geocoder Fixes**: Prevented single corrupt HEIC files from poisoning global Sharp HEIC support; made `generateFaceThumb` single-pass, bounds-safe, concurrency-deduped, and atomic; fixed odd-width video hover preview encoding (`libx264`/`yuv420p`) with LRU cache pruning; eliminated transcode concurrency slot TOCTOU race and added explicit stream mapping + even-dimension padding; canonicalized symlinked library roots; added disconnect cancellation and `_export_warnings.txt` reporting to streaming ZIP exports; fixed high-latitude bounding-box pre-filter in offline reverse geocoding.
- **Frontend & PWA Fixes**: Unified `isGlobalAdmin` / `canShareAlbum` permission gating across all components; fixed `DuplicatesView` React key collisions; added async error handling across modals; upgraded Service Worker (`lumina-shell-v2`) to cache only HTTP 200 navigations, return safe offline responses, and bound `/assets/` cache size.

### Performance
- **100k-Scale Optimizations**: Added short TTL caching for Linux non-block mounts (`SMB`/`NFS`/`FUSE`/`tmpfs`) to avoid synchronous `stat` event-loop stalls; throttled AI SSE status broadcasts to 600ms; introduced incremental in-memory `FaceCentroidCache` clustering; paginated pending thumbnail generation and cursor-based `phash` / offline-geocode backfills; restricted `VirtualTimeline` `Shift+Click` to fetch only the closed range of months between anchor and target and smoothed intermediate page seam rows and year scrubber markers.

## [1.1.0] - Initial Tagged Release
- Local privacy photo/video album for 100k+ media with SQLite FTS5, offline AI (OCR, Human WASM face clustering, SigLIP2 semantic search), folder-backed and virtual albums, family roles, resumable chunked uploads, LAN/Tailscale sharing, and metadata backup/restore.
