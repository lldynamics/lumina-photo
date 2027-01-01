import {createHash, createHmac, timingSafeEqual} from 'node:crypto';
import {join} from 'node:path';
import {lstat,open} from 'node:fs/promises';
import {constants,lstatSync,realpathSync} from 'node:fs';
import {debuglog} from 'node:util';
import {pathToFileURL} from 'node:url';

const debugFallback = debuglog('lumina');
const DAY = 86_400_000;

export function pairingLifetime(days = 365) {
  if (!/^\d{1,4}$/.test(String(days)) || +days < 1 || +days > 3650)
    throw new Error('Invalid LUMINA_TRANSFER_PAIRING_TTL_DAYS');
  return Number(days) * DAY;
}

// A shared SQLite lock lives until the last request finishes. Only the first
// receiver may reap staging files, including after a crash or a container restart.
// No PID or wall-clock assumptions are needed across container namespaces.
export async function stagingLease(root,dev,sweep) {
  const {DatabaseSync}=await import('node:sqlite');
  const file=join(root,'.lumina-staging.sqlite');
  // Never open/close a second file descriptor for an existing SQLite lock.
  // A plain close(2) could release another receiver's POSIX locks in-process.
  const handle=await open(file,constants.O_RDWR|constants.O_CREAT|constants.O_EXCL|constants.O_NOFOLLOW,0o600)
    .catch(err=>{if (err.code!=='EEXIST') throw err;});
  await handle?.close();
  let db;
  try {
    const stat=await lstat(file);
    if (!stat.isFile() || stat.nlink!==1 || stat.dev!==dev || realpathSync(file)!==file)
      throw new Error('Unexpected staging lock');
    db=new DatabaseSync(file);
    const current=lstatSync(file);
    if (current.ino!==stat.ino || current.dev!==stat.dev || current.nlink!==1)
      throw new Error('Staging lock changed');
    let exclusive=false;
    try { db.exec('BEGIN EXCLUSIVE'); exclusive=true; }
    catch (err) { if (err.errcode!==5) throw err; }
    if (exclusive) { await sweep(); db.exec('ROLLBACK'); }
    db.exec('BEGIN; SELECT * FROM sqlite_schema');
    return db;
  } catch (err) {
    db?.close();
    throw err;
  }
}

// Keep the key outside the release and off the command line.
export async function pairingKeyFromFile(root) {
  if (!process.getuid) return undefined;
  const file=await open(join(root,'.pairing-key'),constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK)
    .catch(error=>{ if (error.code!=='ENOENT') throw error; });
  if (!file) return undefined;
  try {
    const info=await file.stat();
    if (!info.isFile() || info.nlink!==1 || info.uid!==process.getuid() || (info.mode & 0o077) || info.size>512)
      throw new Error('Invalid pairing key permissions');
    const value=(await file.readFile('utf8')).trim();
    if (!/^[!-~]{32,256}$/.test(value)) throw new Error('Invalid pairing key file');
    return value;
  } finally { await file.close(); }
}

// A fresh registry would silently authorize previously revoked credentials.
// Allow new devices and additional revocations since the offline inventory.
function verifyDevicePins(db,pins) {
  db.exec('PRAGMA trusted_schema=OFF');
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='devices'").get()) {
    throw new Error('Missing device registry table');
  }
  const devices=new Map();
  for (const {id,revoked} of db.prepare('SELECT id,revoked,model,seen,commits FROM devices').iterate()) {
    if (typeof id!=='string' || !/^[a-f0-9]{32}$/.test(id) || ![0,1].includes(revoked)) {
      throw new Error('Invalid device registry entry');
    }
    devices.set(createHash('sha256').update(JSON.stringify(id)).digest('hex'),revoked);
  }
  for (const pin of pins) {
    const status=devices.get(pin.slice(1));
    if (status===undefined || (pin[0]==='r' && !status)) throw new Error('Device registry history changed');
  }
}

export async function checkDeviceRegistry(root,dev,pins) {
  const {DatabaseSync}=await import('node:sqlite');
  const file=join(root,'.lumina-devices.sqlite');
  try {
    const info=await lstat(file);
    if (!info.isFile() || info.nlink!==1 || info.dev!==dev || !info.size || realpathSync(file)!==file) {
      throw new Error('Invalid device registry');
    }
    // --check must not create journal files. Recheck with normal SQLite
    // locking and recovery on the same file before serving any requests.
    const db=new DatabaseSync(pathToFileURL(file).href+'?immutable=1',{readOnly:true});
    try { verifyDevicePins(db,pins); } finally { db.close(); }
    const after=await lstat(file);
    if (after.dev!==dev || after.ino!==info.ino || after.nlink!==1 || after.ctimeMs!==info.ctimeMs) {
      throw new Error('Device registry changed');
    }
    return {dev,ino:info.ino,pins};
  } catch { throw new Error('Cannot verify device registry for continuity'); }
}

// Only global administrators can enroll. Store public IDs, never credentials.
export async function openDevices(root, secret, ttlDays, existing) {
  if (!secret) return null;
  const lifetime = pairingLifetime(ttlDays);
  if (!/^[!-~]{32,256}$/.test(secret)) throw new Error('Invalid receiver pairing key');
  const parent=await lstat(root);
  const file=join(root,'.lumina-devices.sqlite');
  const info=await lstat(file).catch(e=>{if (e.code!=='ENOENT') throw e;});
  if (info && (!info.isFile() || info.nlink!==1)) throw new Error('Invalid device registry');
  const {DatabaseSync}=await import('node:sqlite');
  const handle=await open(file,constants.O_RDWR|(existing ? 0 : constants.O_CREAT)|constants.O_NOFOLLOW,0o600);
  let db;
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.nlink!==1 ||
        (existing && (stat.dev!==existing.dev || stat.ino!==existing.ino || !stat.size))) {
      throw new Error('Invalid device registry');
    }
    const checkRegistry=()=>{
      const dir=lstatSync(root);
      const current=lstatSync(file);
      if (!dir.isDirectory() || dir.dev!==parent.dev || dir.ino!==parent.ino || realpathSync(file)!==file ||
          !current.isFile() || current.nlink!==1 || current.dev!==stat.dev || current.ino!==stat.ino) {
        throw new Error('Device registry changed');
      }
    };
    checkRegistry();
    // mode=rw prevents SQLite itself from recreating a missing registry.
    db=new DatabaseSync(existing ? pathToFileURL(file).href+'?mode=rw' : file);
    checkRegistry();
    if (existing) verifyDevicePins(db,existing.pins);
    await handle.chmod(0o600);
    checkRegistry();
    return registry(db,secret,lifetime,checkRegistry,existing);
  } catch (error) {
    db?.close();
    throw error;
  } finally { await handle.close(); }
}

function registry(db,secret,lifetime,checkRegistry,existing) {
  db.exec('PRAGMA busy_timeout=100');
  if (!existing) db.exec('CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, model TEXT NOT NULL, seen INTEGER NOT NULL, commits INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0)');
  db.exec('CREATE TABLE IF NOT EXISTS uploaded(device TEXT NOT NULL, sha256 TEXT NOT NULL, bytes INTEGER NOT NULL, PRIMARY KEY(device,sha256,bytes)) WITHOUT ROWID');
  // lb1 tokens lack an issue date. Give all of them a single, persistent upgrade
  // window, never extended by a restart or by presenting a previously unused ID.
  db.exec('CREATE TABLE IF NOT EXISTS pairing_epoch(id INTEGER PRIMARY KEY, started INTEGER NOT NULL)');
  const epoch=db.prepare('SELECT started FROM pairing_epoch WHERE id=1');
  if (!epoch.get()) db.prepare('INSERT OR IGNORE INTO pairing_epoch VALUES(1,?)').run(Date.now());
  const legacyStart=epoch.get().started;
  const lookup=db.prepare('SELECT revoked,seen FROM devices WHERE id=?');
  const add=db.prepare('INSERT OR IGNORE INTO devices(id,model,seen) VALUES(?,?,?)');
  const touch=db.prepare('UPDATE devices SET seen=? WHERE id=? AND revoked=0');
  const commit=db.prepare('UPDATE devices SET commits=commits+1, seen=? WHERE id=? AND revoked=0');
  const revoke=db.prepare("INSERT INTO devices(id,model,seen,revoked) VALUES(?,'',0,1) ON CONFLICT(id) DO UPDATE SET revoked=1");
  const list=db.prepare('SELECT id,model,seen,commits FROM devices WHERE revoked=0 ORDER BY seen DESC');
  const has=db.prepare('SELECT 1 FROM uploaded JOIN devices ON id=device WHERE device=? AND sha256=? AND bytes=? AND revoked=0');
  const record=db.prepare('INSERT OR IGNORE INTO uploaded SELECT id,?,? FROM devices WHERE id=? AND revoked=0');
  const informational=(statement,id)=>{
    try { checkRegistry(); statement.run(Date.now(),id); }
    catch { debugFallback('devices.updateStatistics'); }
  };
  return {
    authenticate(header,context) {
      const m=/^Bearer ((lb[12])\.([a-f0-9]{32})\.(iPhone|iPad)(?:\.(\d{13}))?)\.([a-f0-9]{64})$/.exec(header);
      if (!m || (m[2]==='lb2')!==Boolean(m[5]) ||
          !timingSafeEqual(createHmac('sha256',secret).update(m[1]).digest(),Buffer.from(m[6],'hex'))) return null;
      const now=Date.now(), issued=m[5] ? Number(m[5]) : legacyStart;
      if (issued>now+60_000 || now-issued>=lifetime) return null;
      checkRegistry();
      const id=m[3],row=lookup.get(id);
      if (row?.revoked) return null;
      if (!row) {
        add.run(id,m[4],now);
        if (lookup.get(id)?.revoked!==0) return null;
      } else if (now-row.seen>60000) informational(touch,id);
      if (context) context.expiresAt=issued+lifetime;
      return id;
    },
    active(id) { checkRegistry(); return lookup.get(id)?.revoked===0; },
    revoked(id) { checkRegistry(); return lookup.get(id)?.revoked===1; },
    owns(id,hash,bytes) { return Boolean(has.get(id,hash,bytes)); },
    uploaded(id,hash,bytes) {
      checkRegistry();
      record.run(hash,bytes,id);
      if (!this.active(id)) throw Object.assign(new Error('Pairing revoked'),{status:401});
    },
    list() { checkRegistry(); return list.all(); },
    revoke(id) { checkRegistry(); revoke.run(id); },
    committed:id=>informational(commit,id),
    close:()=>db.close(),
  };
}
