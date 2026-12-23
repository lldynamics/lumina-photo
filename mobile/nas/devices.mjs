import {createHmac, timingSafeEqual} from 'node:crypto';
import {join} from 'node:path';
import {lstat,open} from 'node:fs/promises';
import {constants} from 'node:fs';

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

// Only global administrators can enroll. Store public IDs, never credentials.
export async function openDevices(root, secret) {
  if (!secret) return null;
  if (!/^[!-~]{32,256}$/.test(secret)) throw new Error('Invalid receiver pairing key');
  const file=join(root,'.lumina-devices.sqlite');
  const info=await lstat(file).catch(e=>{if (e.code!=='ENOENT') throw e;});
  if (info && (!info.isFile() || info.nlink!==1)) throw new Error('Invalid device registry');
  const {DatabaseSync}=await import('node:sqlite');
  const handle=await open(file,constants.O_RDWR|constants.O_CREAT|constants.O_NOFOLLOW,0o600);
  let db;
  try {
    const stat=await handle.stat();
    if (!stat.isFile() || stat.nlink!==1) throw new Error('Invalid device registry');
    await handle.chmod(0o600);
    const checkRegistry=async()=>{
      const current=await lstat(file);
      if (!current.isFile() || current.nlink!==1 || current.dev!==stat.dev || current.ino!==stat.ino) {
        throw new Error('Device registry changed during open');
      }
    };
    await checkRegistry();
    db=new DatabaseSync(file);
    await checkRegistry();
  } catch (error) {
    db?.close();
    throw error;
  } finally { await handle.close(); }
  db.exec('PRAGMA busy_timeout=5000');
  db.exec('CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, model TEXT NOT NULL, seen INTEGER NOT NULL, commits INTEGER DEFAULT 0, revoked INTEGER DEFAULT 0)');
  const lookup=db.prepare('SELECT revoked,seen FROM devices WHERE id=?');
  const add=db.prepare('INSERT INTO devices(id,model,seen) VALUES(?,?,?) ON CONFLICT(id) DO UPDATE SET seen=excluded.seen');
  const commit=db.prepare('UPDATE devices SET commits=commits+1, seen=? WHERE id=?');
  const revoke=db.prepare('UPDATE devices SET revoked=1 WHERE id=? AND revoked=0');
  const list=db.prepare('SELECT id,model,seen,commits FROM devices WHERE revoked=0 ORDER BY seen DESC');
  return {
    authenticate(header) {
      const m=/^Bearer (lb1\.([a-f0-9]{32})\.(iPhone|iPad))\.([a-f0-9]{64})$/.exec(header);
      if (!m || !timingSafeEqual(createHmac('sha256',secret).update(m[1]).digest(),Buffer.from(m[4],'hex'))) return null;
      const row=lookup.get(m[2]);
      if (row?.revoked) return null;
      if (!row || Date.now()-row.seen>60000) add.run(m[2],m[3],Date.now());
      return m[2];
    },
    list:()=>list.all(),
    revoke:id=>revoke.run(id).changes===1,
    committed:id=>commit.run(Date.now(),id),
    close:()=>db.close(),
  };
}
