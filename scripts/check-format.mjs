import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Adopt Prettier module by module without reformatting unrelated legacy files.
const files = [
  'eslint.config.mjs',
  'scripts/{check-format,run-tests,test-suites}.mjs',
  'server/scripts/regression.mjs',
  'server/src/media/scan/*.ts',
  'server/src/media/{accessGuard,customTrash,encodeSlots,shareStorage}.ts',
  'server/src/media/shareStorageWorker.mjs',
  'server/src/routes/mediaBatch.ts',
  'server/src/services/routePolicy.ts',
  'shared/sharePasscode.ts',
  'server/tests/{database_contention,encode_slots,fallback_logging,folder_stream,regression_runner,route_policy,share_volume,storage_policy}.test.ts',
  'web/src/components/lightbox/{LightboxDownloads,LightboxShortcutsOverlay,LightboxVideo}.tsx',
  'web/src/components/lightbox/{capabilities,useLightboxDetail,useLightboxEdits}.ts',
  'web/src/hooks/useSignalStore.ts',
  'web/src/lib/debug.ts',
  'web/tests/fixtures/*.ts',
  'web/tests/{import_interaction,lightbox_interaction,realtime_render,share_passcode,timeline_interaction}.test.ts',
];
const cli = fileURLToPath(
  new URL('../server/node_modules/prettier/bin/prettier.cjs', import.meta.url),
);
const mode = process.argv[2] === '--write' ? '--write' : '--check';
const result = spawnSync(process.execPath, [cli, mode, ...files], {
  cwd: fileURLToPath(new URL('../', import.meta.url)),
  stdio: 'inherit',
});
if (result.error) throw result.error;
process.exitCode = result.status ?? 1;
