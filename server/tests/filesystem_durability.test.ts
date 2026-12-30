import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import sharp from 'sharp';
import { ImportSource } from '../src/media/importSource.js';
import { fileIdentity, withWritableWindowsFile } from '../src/media/hash.js';
import { revertPhotoToOriginal, rotatePhotoFile } from '../src/media/photoEditor.js';
import { atomicFileOps } from '../src/media/atomicFile.js';

async function fixture(t: TestContext) {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'lumina-platform-v8-')));
  const photo = path.join(root,'photo.jpg');
  await sharp({create:{width:30,height:20,channels:3,background:'green'}}).jpeg().toFile(photo);
  const original = await fileIdentity(photo);
  t.after(() => fs.rm(root,{recursive:true,force:true}));
  return {root,photo,original};
}

test('a missing Darwin volume alias can use a held file and rejects a later replacement', {skip:process.platform!=='darwin'}, async t => {
  const {root,photo,original} = await fixture(t);
  await using source = new ImportSource(root);
  const stat = fs.stat;
  t.mock.method(fs,'stat',(name:string,opts: object) => {
    if (name.startsWith('/.vol/')) throw Object.assign(new Error('no volfs'), {code:'ENOTSUP'});
    return stat(name,opts);
  });
  syncBuiltinESMExports();
  try {
    const pin = await source.pin(photo,original.stat);
    try {
      assert.equal((await fileIdentity(pin.path)).hash,original.hash);
      await fs.rename(photo,photo+'.saved');
      await fs.writeFile(photo,'replacement');
      assert.throws(() => pin.path,/来源/);
    } finally { await pin.close(); }
  } finally { t.mock.restoreAll(); syncBuiltinESMExports(); }
});

test('a failed stage pin removes the empty directory but keeps any new files', {skip:process.platform==='win32'},async t => {
  const {root} = await fixture(t);
  await using source = new ImportSource(root);
  let keep = false;
  t.mock.method(source,'pin',async (dir:string) => {
    if (keep) await fs.writeFile(path.join(dir,'original.jpg'),'keep');
    throw new Error('inaccessible');
  });
  await assert.rejects(source.createStage(root),/inaccessible/);
  assert.deepEqual(await fs.readdir(root),['photo.jpg']);
  keep = true;
  await assert.rejects(source.createStage(root),/inaccessible/);
  const dir = (await fs.readdir(root)).find(f => f.startsWith('.lumina-retained-original-'));
  assert.ok(dir);
  assert.equal(await fs.readFile(path.join(root,dir,'original.jpg'),'utf8'),'keep');
});

test('revert rejects a redirected originals directory before changing the active file',{skip:process.platform==='win32'},async t=>{
  const {root,photo,original} = await fixture(t);
  const backupFile = photo+'.saved';
  await fs.copyFile(photo,backupFile);
  await sharp({create:{width:15,height:10,channels:3,background:'red'}}).jpeg().toFile(photo);
  const edited = await fileIdentity(photo);
  const other = path.join(root,'unrelated');
  await fs.mkdir(other);
  await fs.symlink(other,path.join(root,'.lumina-originals'));
  await assert.rejects(revertPhotoToOriginal(photo,'jpg',{backupFile,originalHash:original.hash,editedHash:edited.hash}));
  assert.equal((await fileIdentity(photo)).hash,edited.hash);
  assert.deepEqual(await fs.readdir(other),[]);
});

test('both rotate and revert flush the completed output before atomic exchange',{skip:process.platform==='win32'},async t=>{
  const {root,photo,original} = await fixture(t);
  const sample = await fs.open(photo,'r');
  const proto = Object.getPrototypeOf(sample);
  await sample.close();
  const sync = proto.sync;
  const flushed = new Set<bigint>();
  t.mock.method(proto,'sync',async function(this: import('node:fs/promises').FileHandle) {
    await sync.call(this);
    flushed.add((await this.stat({bigint:true})).ino);
  });
  const exchange = atomicFileOps.exchangeFiles;
  const checks: boolean[] = [];
  t.mock.method(atomicFileOps,'exchangeFiles',async (first:string,second:string) => {
    checks.push(flushed.has((await fs.stat(first,{bigint:true})).ino));
    flushed.clear();
    return exchange(first,second);
  });
  const edit = await rotatePhotoFile(photo,'jpg',90);
  const reverted = await revertPhotoToOriginal(photo,'jpg',{
    backupFile:path.join(root,edit.originalBackup), originalHash:edit.inputHash, editedHash:edit.outputHash,
  });
  assert.deepEqual(checks,[true,true]);
  assert.equal((await fileIdentity(photo)).hash,original.hash);
  assert.ok(reverted.displacedRelDir);
});

test('temporary write access is restored on failure and follows only the displaced file', async t => {
  const {photo} = await fixture(t);
  await fs.chmod(photo,0o444);
  const before = await fs.lstat(photo,{bigint:true});
  await assert.rejects(withWritableWindowsFile(photo,before,async writable=>{
    assert.ok(writable.mode & 0o200n);
    throw new Error('write failed');
  }),/write failed/);
  const current = await fs.lstat(photo,{bigint:true});
  assert.equal(current.mode,before.mode);
  const displaced = photo + '.original';
  await withWritableWindowsFile(photo,current,async () => {
    await fs.rename(photo,displaced);
    await fs.writeFile(photo,'new');
  },displaced);
  assert.equal((await fs.lstat(displaced,{bigint:true})).mode,before.mode);
  assert.ok((await fs.lstat(photo,{bigint:true})).mode & 0o200n);
});

test('a failed write and failed mode restoration report both causes without chmod on a replacement', async t => {
  const { photo } = await fixture(t);
  await fs.chmod(photo, 0o444);
  const before = await fs.lstat(photo, { bigint: true });
  const failedWrite = new Error('write failed');
  await assert.rejects(withWritableWindowsFile(photo, before, async () => {
    await fs.rename(photo, photo + '.moved');
    await fs.writeFile(photo, 'replacement');
    throw failedWrite;
  }), error => {
    assert.ok(error instanceof AggregateError);
    assert.equal(error.errors[0], failedWrite);
    assert.match(error.errors[1].message, /无法恢复只读属性/);
    return true;
  });
  assert.ok((await fs.lstat(photo, { bigint: true })).mode & 0o200n);
});

test('Windows read-only edits and revert keep read-only originals and track both revisions', {skip:process.platform!=='win32'},async t=>{
  const {photo,root,original} = await fixture(t);
  const {execFileSync} = await import('node:child_process');
  execFileSync(path.join(process.env.SystemRoot || 'C:\\Windows','System32','attrib.exe'),['-A','+R',photo],{windowsHide:true});
  const edit = await rotatePhotoFile(photo,'jpg',90);
  assert.equal((await fs.stat(photo,{bigint:true})).mode & 0o200n,0n);
  const backupFile = path.join(root,edit.originalBackup);
  assert.equal((await fileIdentity(backupFile,true)).hash,original.hash);
  const restored = await revertPhotoToOriginal(photo,'jpg',{backupFile,originalHash:original.hash,editedHash:edit.outputHash});
  assert.ok(restored.displacedRelDir);
  assert.equal((await fileIdentity(path.join(root,restored.displacedRelDir,'photo.jpg'))).hash,edit.outputHash);
  assert.equal((await fileIdentity(photo,true)).hash,original.hash);
  assert.equal((await fs.stat(photo,{bigint:true})).mode & 0o200n,0n);
});
