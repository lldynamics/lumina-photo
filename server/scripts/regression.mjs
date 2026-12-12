import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';

// Keep the existing wall-clock thresholds, but don't time SQLite against
// concurrent decoder, upload and application startup tests.
const scale = 'catalog_scale.test.ts';
const others = readdirSync('tests').filter(name => name.endsWith('.test.ts') && name !== scale).sort();
for (const suite of [[scale], others]) {
  if (!suite.length) continue;
  const result = spawnSync(process.execPath, [
    '--import', 'tsx', '--test', ...process.argv.slice(2), ...suite.map(file => 'tests/' + file),
  ], { stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}
