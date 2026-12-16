import assert from 'node:assert/strict';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { UpdateResult } from '../src/components/SoftwareUpdatePanel';
import { parsePwaLaunchAction } from '../src/lib/mobileOrganize';
import type { SoftwareUpdateStatus } from '../src/lib/types';

const local = {
  version: '1.0.0', platform: 'linux', arch: 'x64', installation: 'container' as const,
  commit: null, committedAt: null,
};
const release = {
  version: '1.1.0', publishedAt: '2026-01-01T00:00:00Z', checkedAt: '2026-01-01T00:00:00Z',
  url: 'https://github.com/lldynamics/lumina-photo/releases/tag/v1.1.0',
  notes: '<img src="https://example.com/">', comparison: 'available' as const, download: null,
};

function render(status: SoftwareUpdateStatus) {
  return renderToStaticMarkup(createElement(UpdateResult, { status, onBackup() {} }));
}

test('tray action opens software updates and the panel renders release notes as plain text', () => {
  assert.deepEqual(parsePwaLaunchAction('?action=updates'), { section: null, action: 'updates' });
  const text = render({ ...local, release });
  assert.match(text, /发现新版本/);
  assert.match(text, /没有匹配的安装包/);
  assert.match(text, /数据卷/);
  assert.doesNotMatch(text, /<img|下载 Mac 安装包/);
  assert.match(text, /&lt;img/);
});

test('presents matching download instructions only for an applicable upgrade', () => {
  const download = { name: 'LuminaPhoto-v1.1.0-macos-arm64.zip', url: 'https://github.com/example', sha256: 'a'.repeat(64) };
  const text = render({ ...local, installation: 'macos', platform: 'darwin', arch: 'arm64', release: { ...release, download } });
  assert.match(text, /下载 Mac 安装包/);
  assert.match(text, /前往备份与合并/);
  assert.ok(text.includes(download.sha256));
  for (const comparison of ['laterCommit', 'current', 'ahead', 'unknown'] as const) {
    const result = render({ ...local, release: { ...release, comparison, download } });
    assert.doesNotMatch(result, /<a |发现新版本/);
    if (comparison === 'laterCommit') assert.match(result, /先核对代码差异/);
  }
});
