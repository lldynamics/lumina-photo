import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { macRootDevices, rootIdentity, workerRootAvailable } from '../src/media/libraryRoots.js';
import { sharedFolderIdentity } from '../src/media/osTrash.js';
import { ShareStorage } from '../src/media/shareStorage.js';

test(
  'a worker uses the same verified device attachment even when diskutil gives another answer on a second probe',
  { skip: process.platform !== 'darwin' },
  async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'lumina-attachment-'));
    const storage = new ShareStorage();
    t.after(async () => {
      await storage.close();
      await rm(root, { recursive: true, force: true });
    });
    await mkdir(path.join(root, 'trips'));
    // Make the initial UUID deterministic. A separate diskutil process would
    // see the actual UUID (or time out and fall back to the devfs inode).
    const exec = childProcess.execFileSync;
    t.mock.method(childProcess, 'execFileSync', (...args: Parameters<typeof exec>) =>
      args[0] === '/usr/sbin/diskutil'
        ? '<key>VolumeUUID</key><string>0000-aaaa</string>'
        : exec(...args),
    );
    syncBuiltinESMExports();
    let identity;
    try {
      identity = rootIdentity(root);
    } finally {
      t.mock.restoreAll();
      syncBuiltinESMExports();
    }
    assert.match(identity ?? '', /^uuid-0000-aaaa:/);
    const check = {
      root,
      rootIdentity: identity,
      folder: 'trips',
      folderIdentity: sharedFolderIdentity(root, 'trips'),
    };
    assert.equal(await storage.verify(check), true);
    assert.equal(await storage.verify({ ...check, rootIdentity: 'uuid-0000-aaaa:0' }), false);
    const devices = structuredClone(macRootDevices(identity));
    assert.ok(devices);
    for (const device of devices.values()) device.inode++;
    assert.equal(workerRootAvailable(root, identity, devices), false);
  },
);
