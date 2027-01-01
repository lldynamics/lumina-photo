import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import childProcess,{execFile} from 'node:child_process';
import {syncBuiltinESMExports} from 'node:module';
import {promisify} from 'node:util';
import {link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, unlink, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {dirname,join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {fileURLToPath} from 'node:url';
import {auditLegacyReceipts} from './legacyReceiptAudit.mjs';
import {checkContinuity} from './receipts.mjs';
import {checkDeviceRegistry} from './devices.mjs';
import {validTransfer} from './transferSigning.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const digest = value => sha(JSON.stringify(value));
const part = (role, data) => ({sha256:sha(data),bytes:data.length,role});
const write = (path, value) => writeFile(path, JSON.stringify(value));
const owner = 'a'.repeat(32);
const cli = fileURLToPath(new URL('./legacyReceiptAudit.mjs', import.meta.url));

function sql(path, action) {
  const db = new DatabaseSync(path);
  try { action(db); } finally { db.close(); }
}

async function fixture(t, withRaw = false, sameDestination = false) {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'lumina-legacy-'));
  t.after(() => rm(root,{recursive:true,force:true}));
  const [primary,backup,inbox,privateDir,dbDir] = ['source','replica','exports','reports','catalog'].map(n => join(root,n));
  const acks = join(inbox,'.lumina-transfer','acks');
  for (const p of [join(primary,'manifests'),join(primary,'objects'),join(backup,'objects'),acks,privateDir,dbDir]) {
    await mkdir(p, {recursive:true,mode:0o700});
  }
  const id = randomUUID();
  await write(join(primary,'.transfer-server.json'),{id});
  const args = {primary,backup,inbox,legacyPath:sameDestination ? inbox : '/inbox',
    legacyInode:sameDestination ? (await lstat(inbox)).ino : 746245,legacyLabel:'original phone',
    catalog:join(dbDir,'lumina.db'),watcher:7,expected:1};
  const targetId = digest([id,args.legacyLabel,args.legacyPath,args.legacyInode]);
  const resources = [part('live-photo','still'),part('live-video','movie')];
  if (withRaw) resources.push(part('raw-photo','raw'));
  const projectRoot = join(root,'isolated');
  const library = join(projectRoot,'Photos','archive');
  await mkdir(library,{recursive:true});
  await writeFile(join(library,'secret.heic'),'still');
  await writeFile(join(library,'secret.mov'),'movie');
  if (withRaw) await writeFile(join(library,'secret.dng'),'raw');
  for (const p of [primary, backup]) {
    await writeFile(join(p,'objects',resources[0].sha256),'still');
    await writeFile(join(p,'objects',resources[1].sha256),'movie');
    if (withRaw) await writeFile(join(p,'objects',resources[2].sha256),'raw');
  }
  const deviceId = 'private-client-id';
  const receiptId = digest([targetId, deviceId, resources.map(r => r.role + ':' + r.sha256).sort()]);
  const attrs = {receiptId,targetId,deviceId,deviceName:'Secret phone',albumPaths:['private album'],favorite:false,
    filename:'secret.heic',albumName:null,createdAt:null,resources,cleanupEligibleRoleSet:!withRaw,syntheticOnly:false,
    backupVerified:false};
  const requestId = randomUUID();
  const requestFile = receiptId + '-' + requestId + '.json';
  const payload = {...attrs,fingerprint:digest(attrs),requestId,requestFile,committedAt:new Date().toISOString(),
    exportedPaths:['2026/secret.heic','2026/secret.mov'],restoreOwner:owner};
  if (withRaw) payload.exportedPaths.push('2026/secret.dng');
  const manifest = join(primary,'manifests',receiptId+'.json');
  const ack = join(acks,requestFile);
  await write(manifest,payload);
  await write(ack,{receiptId,requestId,ingestStatus:'imported'});
  const registry = join(primary,'.lumina-devices.sqlite');
  sql(registry, db => {
    db.exec('CREATE TABLE devices(id TEXT PRIMARY KEY,model TEXT,seen INTEGER,commits INTEGER,revoked INTEGER)');
    db.prepare("INSERT INTO devices VALUES (?,'iPhone',1,1,0)").run(owner);
  });
  sql(args.catalog, db => {
    db.exec(`PRAGMA journal_mode=WAL;
      CREATE TABLE ingest_watchers(id INTEGER,target_library_id INTEGER);
      CREATE TABLE transfer_ingest_bindings(watcher_id INTEGER,receipt TEXT,content_key TEXT,request_id TEXT,media_id INTEGER);
      CREATE TABLE media(id INTEGER, library_id INTEGER, file_size INTEGER, full_hash TEXT,
        live_photo_rel_path TEXT, live_photo_size INTEGER, deleted_at TEXT, missing_since TEXT, rel_path TEXT);
      CREATE TABLE live_fingerprints(media_id INTEGER,motion_hash TEXT);
      CREATE TABLE libraries(id INTEGER,root_path TEXT);
      INSERT INTO libraries VALUES(11,'/project/Photos/archive');
      CREATE TABLE trash_fingerprints(media_id INTEGER,primary_hash TEXT,motion_hash TEXT,detached INTEGER,had_motion INTEGER);
      INSERT INTO ingest_watchers VALUES(7,11)`);
    db.prepare('INSERT INTO transfer_ingest_bindings VALUES(7,?,?,?,2)').run(
      receiptId,resources.slice(0,2).map(r => r.sha256).join(':'),requestId);
    db.prepare("INSERT INTO media VALUES(2,11,5,?,'secret.mov',5,NULL,NULL,'secret.heic')").run(resources[0].sha256);
    db.prepare('INSERT INTO live_fingerprints VALUES(2,?)').run(resources[1].sha256);
    if (withRaw) {
      db.prepare('INSERT INTO transfer_ingest_bindings VALUES(7,?,?,?,3)').run(receiptId,resources[2].sha256,requestId);
      db.prepare("INSERT INTO media VALUES(3,11,3,?,NULL,NULL,NULL,NULL,'secret.dng')").run(resources[2].sha256);
    }
  });
  return {args,registry,manifest,ack,payload,projectRoot,library,details:join(privateDir,'report.json'),
    replica:join(backup,'objects',resources[1].sha256),original:join(primary,'objects',resources[1].sha256)};
}

test('offline continuity pins one enabled historical source and rule without granting receipt authority',async t=>{
  const {args,projectRoot,payload,details} = await fixture(t);
  const previous = process.env.LUMINA_TRANSFER_INBOX_KEY;
  process.env.LUMINA_TRANSFER_INBOX_KEY = 'offline-test-only-'.repeat(3);
  t.after(()=>{
    if (previous === undefined) delete process.env.LUMINA_TRANSFER_INBOX_KEY;
    else process.env.LUMINA_TRANSFER_INBOX_KEY = previous;
  });
  sql(args.catalog,db=>db.exec(`
    ALTER TABLE ingest_watchers ADD COLUMN source_identity TEXT DEFAULT 'fsid-ef53-1234abcd:746245';
    ALTER TABLE ingest_watchers ADD COLUMN enabled INTEGER DEFAULT 1;
    ALTER TABLE ingest_watchers ADD COLUMN target_folder_path TEXT DEFAULT 'phone';`));
  const options = {...args,projectRoot,continuityOut:details,
    expectedSourceIdentity:'fsid-ef53-1234abcd:746245',expectedTargetLabel:digest([7,11,'phone'])};
  await assert.rejects(auditLegacyReceipts({...options,expected:undefined}));
  await assert.rejects(auditLegacyReceipts({...options,legacyInode:123}));
  await assert.rejects(auditLegacyReceipts({...options,expectedSourceIdentity:undefined}));
  await assert.rejects(auditLegacyReceipts({...options,expectedTargetLabel:undefined}));
  for (const change of ["source_identity='fsid-ef53-9876:746245'","target_folder_path='other'","enabled=0"]) {
    sql(args.catalog,db=>db.exec('UPDATE ingest_watchers SET '+change));
    await assert.rejects(auditLegacyReceipts(options));
    await assert.rejects(lstat(details),{code:'ENOENT'});
    sql(args.catalog,db=>db.exec("UPDATE ingest_watchers SET source_identity='fsid-ef53-1234abcd:746245',target_folder_path='phone',enabled=1"));
  }
  assert.equal((await auditLegacyReceipts({...options,expected:2})).continuityCreated,undefined);
  const result = await auditLegacyReceipts(options);
  assert.equal(result.cleanupAuthorized,false);
  assert.equal(result.continuityCreated,true);
  const pin = JSON.parse(await readFile(details,'utf8'));
  assert.equal(pin.targetLabel,digest([7,11,'phone']));
  assert.equal(pin.legacyTargetId,payload.targetId);
  assert.equal(pin.currentTargetId,digest([pin.serverId,pin.targetLabel,args.legacyPath,args.legacyInode]));
  assert.equal(pin.sourceIdentity,options.expectedSourceIdentity);
  assert.equal(pin.manifestDigest,digest([[payload.receiptId,digest(payload)]]));
  assert.deepEqual(pin.devicePins,['a'+digest(owner)]);
  assert.equal(validTransfer('target-continuity-v2',pin),true);
  assert.equal(validTransfer('ack',pin),false);
  assert.equal((await lstat(details)).mode & 0o777,0o600);
  await assert.rejects(auditLegacyReceipts(options));
  sql(args.catalog,db=>db.exec("INSERT INTO transfer_ingest_bindings VALUES(7,'orphan','key',NULL,2)"));
  const blocked = await auditLegacyReceipts({...options,continuityOut:details+'.orphan'});
  assert.equal(blocked.problems.orphanBinding,1);
  await assert.rejects(lstat(details+'.orphan'),{code:'ENOENT'});
});

test('CLI grant and receiver agree on the audited manifests, registry and mounted filesystem',async t=>{
  const {args,projectRoot,details,payload}=await fixture(t,false,true);
  const {primary,backup,inbox,legacyInode}=args;
  const source='fsid-ef53-1234abcd:'+legacyInode;
  const label=digest([7,11,'phone']);
  sql(args.catalog,db=>db.exec(`
    ALTER TABLE ingest_watchers ADD COLUMN source_identity TEXT DEFAULT '${source}';
    ALTER TABLE ingest_watchers ADD COLUMN enabled INTEGER DEFAULT 1;
    ALTER TABLE ingest_watchers ADD COLUMN target_folder_path TEXT DEFAULT 'phone';`));
  const previous=process.env.LUMINA_TRANSFER_INBOX_KEY;
  process.env.LUMINA_TRANSFER_INBOX_KEY='offline-test-only-'.repeat(3);
  const platform=Object.getOwnPropertyDescriptor(process,'platform');
  t.after(()=>{
    Object.defineProperty(process,'platform',platform);
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if (previous === undefined) delete process.env.LUMINA_TRANSFER_INBOX_KEY;
    else process.env.LUMINA_TRANSFER_INBOX_KEY=previous;
  });
  const result=await promisify(execFile)(process.execPath,[cli,'--primary',primary,'--backup',backup,
    '--inbox',inbox,'--legacy-path',inbox,'--legacy-inode',String(legacyInode),'--legacy-label',args.legacyLabel,
    '--project-root',projectRoot,'--catalog',args.catalog,'--watcher','7','--expected','1',
    '--expected-source-identity',source,'--expected-target-label',label,'--continuity-out',details]);
  assert.equal(JSON.parse(result.stdout).continuityCreated,true);
  const {dev,ino}=await lstat(inbox);
  // Only the Linux stat response is simulated. The grant, directory handle,
  // old manifest and SQLite registry all come from the real offline command.
  let volume='ef53 1234abcd';
  Object.defineProperty(process,'platform',{value:'linux'});
  t.mock.method(childProcess,'execFileSync',(file,cmd,options)=>{
    assert.ok(['/usr/bin/stat','/bin/stat'].includes(file));
    assert.deepEqual(cmd,['-f','-c','%t %i','/proc/self/fd/3']);
    assert.ok(Number.isInteger(options.stdio[3]));
    return volume;
  });
  syncBuiltinESMExports();
  const check=()=>checkContinuity(details,primary,backup,{dir:inbox,dev,ino},label,false);
  const grant=await check();
  assert.equal(grant.legacyIndex.get(payload.receiptId),digest(payload));
  await checkDeviceRegistry(primary,(await lstat(primary)).dev,grant.devicePins);
  for (volume of ['ef53 1234abce','ef53 0000','794c7630 1234abcd']) await assert.rejects(check(),/continuity/);
});

test('reject structurally sound snapshots with broken foreign keys',async t=>{
  const {args} = await fixture(t);
  sql(args.catalog,db=>db.exec(`PRAGMA foreign_keys=OFF;
    CREATE TABLE parent(id INTEGER PRIMARY KEY);
    CREATE TABLE child(ref INTEGER REFERENCES parent(id));
    INSERT INTO child VALUES(123);`));
  await assert.rejects(auditLegacyReceipts(args),/Invalid offline inventory/);
});

test('audit the receiver-visible target, request, device, Live pair and bytes without touching cold inputs',async t => {
  const {args,manifest,ack,registry,payload,details} = await fixture(t);
  const files = [manifest,ack,registry,args.catalog];
  const before = await Promise.all(files.map(p => readFile(p)));
  const result = await auditLegacyReceipts({...args,details});
  assert.deepEqual(result,{legacyUnsigned:true,cleanupAuthorized:false,requiresFreshProof:1,pending:0,exportMarkers:0,
    manifests:1,countMatches:true,consistent:1,owners:{registered:1},acknowledgements:{imported:1},
    contentOnly:0,unverifiedRequestBindings:0,galleryBindingsVerified:0,
    catalog:{linked:1},problems:{},uniqueObjects:2,matchingPairs:2});
  assert.deepEqual(await Promise.all(files.map(p => readFile(p))),before);
  assert.deepEqual(await readdir(dirname(args.catalog)),['lumina.db']);
  const output = await readFile(details,'utf8');
  assert.equal((await lstat(details)).mode & 0o777,0o600);
  assert.equal(JSON.parse(output).entries[0].receiptId,payload.receiptId);
  assert.doesNotMatch(output,/private-client-id|secret\.heic|private album/);
  await assert.rejects(auditLegacyReceipts({...args,details}));
  await assert.rejects(auditLegacyReceipts({...args,details:join(args.primary,'blocked.json')}));
  assert.equal(await readFile(details,'utf8'),output);
});

test('explicit offline mode classifies complete NULL groups after checking gallery files, with no cleanup proof',async t => {
  const {args,projectRoot,payload,details,ack} = await fixture(t,true);
  sql(args.catalog,db => {
    db.exec("UPDATE transfer_ingest_bindings SET request_id=NULL; UPDATE media SET deleted_at='old' WHERE id=2");
    db.prepare('INSERT INTO trash_fingerprints VALUES(2,?,?,0,1)').run(payload.resources[0].sha256,payload.resources[1].sha256);
  });
  const run = flags => promisify(execFile)(process.execPath,[cli,'--primary',args.primary,'--backup',args.backup,
    '--inbox',args.inbox,'--legacy-label',args.legacyLabel,'--legacy-path',args.legacyPath,
    '--legacy-inode',String(args.legacyInode),'--catalog',args.catalog,'--watcher',String(args.watcher),...flags]);
  await assert.rejects(run([]),e => e.code === 1 && JSON.parse(e.stdout).problems.catalog === 1);
  await assert.rejects(run(['--allow-pre-request-id']),e => e.code === 2);
  const flags = ['--allow-pre-request-id','--project-root',projectRoot];
  const result = JSON.parse((await run([...flags,'--details',details])).stdout);
  assert.equal(result.consistent,0);
  assert.equal(result.contentOnly,1);
  assert.equal(result.unverifiedRequestBindings,2);
  assert.equal(result.galleryBindingsVerified,2);
  assert.equal(result.cleanupAuthorized,false);
  assert.equal(result.requiresFreshProof,1);
  assert.deepEqual(result.catalog,{trashed:1});
  const entry = JSON.parse(await readFile(details,'utf8')).entries[0];
  assert.equal(entry.requestIdentity,'unavailable');
  assert.equal(entry.contentOnly,true);
  await write(ack,{requestId:randomUUID(),receiptId:payload.receiptId,ingestStatus:'imported'});
  await assert.rejects(run(flags),e => e.code === 1 && JSON.parse(e.stdout).problems.ack === 1 &&
    JSON.parse(e.stdout).contentOnly === 0);
});

test('reject mixed, conflicting, empty and textual NULL request IDs even in explicitly selected mode',async t => {
  const {args,projectRoot} = await fixture(t,true);
  const inspect = () => auditLegacyReceipts({...args,projectRoot,allowPreRequestId:true});
  const full = await inspect();
  assert.equal(full.consistent,1);
  assert.equal(full.galleryBindingsVerified,2);
  sql(args.catalog, db => db.exec('UPDATE transfer_ingest_bindings SET request_id=NULL WHERE media_id=3'));
  assert.deepEqual((await inspect()).problems,{catalog:1});
  for (const value of [randomUUID(),'','NULL']) {
    sql(args.catalog,db => db.prepare('UPDATE transfer_ingest_bindings SET request_id=?').run(value));
    assert.deepEqual((await inspect()).problems,{catalog:1});
  }
});

test('NULL groups cannot use a different library, reported but missing files, symlinks or same-size corrupt Live parts',async t => {
  const {args,projectRoot,library,original} = await fixture(t);
  const inspect = () => auditLegacyReceipts({...args,projectRoot,allowPreRequestId:true});
  sql(args.catalog,db => db.exec("UPDATE transfer_ingest_bindings SET request_id=NULL; UPDATE libraries SET root_path='/other'"));
  assert.deepEqual((await inspect()).problems,{gallery:1});
  sql(args.catalog,db => db.exec("UPDATE libraries SET root_path='/project/Photos/archive'; UPDATE media SET rel_path='../secret.heic'"));
  assert.deepEqual((await inspect()).problems,{gallery:1});
  sql(args.catalog,db => db.exec("UPDATE media SET rel_path='secret.heic'"));
  const motion = join(library,'secret.mov');
  await writeFile(motion,'wrong');
  assert.deepEqual((await inspect()).problems,{gallery:1});
  await unlink(motion);
  assert.deepEqual((await inspect()).problems,{gallery:1});
  await symlink(original,motion);
  assert.deepEqual((await inspect()).problems,{gallery:1});
  await unlink(motion);
  await writeFile(motion,'movie');
  sql(args.catalog,db => db.exec("UPDATE media SET deleted_at='old'; INSERT INTO trash_fingerprints VALUES(2,NULL,NULL,1,1)"));
  assert.deepEqual((await inspect()).problems,{gallery:1});
});

test('CLI prints anonymous aggregates, detects a missing manifest count and pending admissions', async t => {
  const {args,payload,ack} = await fixture(t);
  const run = expected => promisify(execFile)(process.execPath, [cli,'--primary',args.primary,'--backup',args.backup,
    '--inbox',args.inbox,'--legacy-label',args.legacyLabel,'--legacy-path',args.legacyPath,
    '--legacy-inode',String(args.legacyInode),'--expected',String(expected)]);
  const {stdout,stderr} = await run(1);
  assert.equal(JSON.parse(stdout).consistent,1);
  for (const secret of [payload.deviceId,payload.requestId,payload.receiptId,args.primary,args.legacyLabel,owner]) {
    assert.ok(!(stdout+stderr).includes(secret));
  }
  await assert.rejects(run(2),e => e.code === 1 && JSON.parse(e.stdout).countMatches === false);
  await writeFile(join(args.inbox,'.lumina-export-'+payload.requestId),payload.receiptId);
  await assert.rejects(run(1),e => e.code === 1 && JSON.parse(e.stdout).exportMarkers === 1);
  await unlink(join(args.inbox,'.lumina-export-'+payload.requestId));
  await write(join(dirname(dirname(ack)),payload.requestFile),payload);
  await assert.rejects(run(1),e => e.code === 1 && JSON.parse(e.stdout).pending === 1);
});

test('reject other targets, mismatched owners, changed attributes, invalid ACKs and unsafe filenames',async t => {
  const {args,payload,manifest,ack} = await fixture(t);
  for (const overrides of [{legacyPath:'/other'}, {legacyInode:123}, {legacyLabel:'other'}]) {
    assert.deepEqual((await auditLegacyReceipts({...args,...overrides})).problems,{manifest:1});
  }
  for (const overrides of [{deviceId:'other'}, {favorite:true}, {requestFile:'../other.json'},
    {exportedPaths:['../bad','other']},{syntheticOnly:true}]) {
    await write(manifest,{...payload,...overrides});
    assert.deepEqual((await auditLegacyReceipts(args)).problems,{manifest:1});
  }
  await write(manifest,{...payload,restoreOwner:'b'.repeat(32)});
  assert.deepEqual((await auditLegacyReceipts(args)).problems,{owner:1});
  await write(manifest,payload);
  const base = {requestId:payload.requestId,receiptId:payload.receiptId,ingestStatus:'duplicate'};
  for (const change of [{ingestStatus:'failed'}, {receiptId:'x'}, {requestId:randomUUID()}, {mac:'anything'}]) {
    await write(ack,{...base,...change});
    assert.deepEqual((await auditLegacyReceipts(args)).problems,{ack:1});
  }
  await write(ack,base);
  assert.deepEqual((await auditLegacyReceipts(args)).acknowledgements,{duplicate:1});
});

test('keep revoked, unbound and trashed records distinct from authorization and detect catalog mismatch',async t => {
  const {args,payload,manifest,registry} = await fixture(t);
  sql(registry,db => db.exec('UPDATE devices SET revoked=1'));
  sql(args.catalog,db => db.exec("UPDATE media SET deleted_at='yesterday'"));
  const old = await auditLegacyReceipts(args);
  assert.deepEqual(old.owners,{revoked:1});
  assert.deepEqual(old.catalog,{trashed:1});
  assert.equal(old.cleanupAuthorized,false);
  await write(manifest,{...payload,restoreOwner:null});
  assert.deepEqual((await auditLegacyReceipts(args)).owners,{unbound:1});
  sql(args.catalog,db => db.exec("UPDATE live_fingerprints SET motion_hash='changed'"));
  assert.deepEqual((await auditLegacyReceipts(args)).problems,{catalog:1});
  sql(args.catalog,db => db.exec('DELETE FROM transfer_ingest_bindings'));
  assert.deepEqual((await auditLegacyReceipts(args)).catalog,{incomplete:1});
});

test('never count corrupt same-size bytes, aliases or missing replicas as a pair; reject active databases',async t => {
  const {args,original,replica,registry} = await fixture(t);
  await writeFile(replica,'other');
  const changed = await auditLegacyReceipts(args);
  assert.equal(changed.matchingPairs,1);
  assert.deepEqual(changed.problems,{backup:1});
  await unlink(replica);
  assert.deepEqual((await auditLegacyReceipts(args)).problems,{backup:1});
  await symlink(original,replica);
  assert.deepEqual((await auditLegacyReceipts(args)).problems,{backup:1});
  await unlink(replica);
  await link(original,replica);
  assert.deepEqual((await auditLegacyReceipts(args)).problems,{primary:1,backup:1});
  await assert.rejects(auditLegacyReceipts({...args,backup:args.primary}));
  await writeFile(registry+'-wal','uncommitted');
  await assert.rejects(auditLegacyReceipts(args));
});
