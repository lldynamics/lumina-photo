import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { parseAllowedRoots } from '../src/services/allowedRoots.mjs';
import { runChild } from '../../scripts/run-child.mjs';
import { prepareBundledRuntime } from '../../scripts/bundled-runtime.mjs';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  buildLinuxAutostartDesktop, buildMacosPlist, desktopExecEscape, refreshAutostartLauncher, setAutostartEnabled,
} from '../../scripts/autostart.mjs';
import { buildLinuxLauncherDesktop } from '../../scripts/build-desktop.mjs';

function sandbox(t: TestContext) {
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(),'lumina-v8-package-'));
  t.after(()=>fs.rmSync(homeDir,{recursive:true,force:true}));
  return homeDir;
}

test('autostart preserves snapshot, log and receiver settings without embedding credentials', t => {
  const home = sandbox(t);
  const settings = {
    LUMINA_AUTO_SNAPSHOT_INTERVAL_HOURS: '720', LUMINA_AUTO_SNAPSHOT_KEEP: '12',
    LUMINA_LOG_LEVEL: 'warn', LUMINA_LOG_FORMAT: 'json',
    LUMINA_TRANSFER_ENDPOINT: 'https://nas.example.test/phone%20backup',
    LUMINA_PUBLIC_ORIGIN: 'https://gallery.example.test',
    LUMINA_TRUSTED_GALLERY_ORIGINS: 'https://gallery.local:8443,https://[::1]',
  };
  const secret = 'synthetic-only-do-not-store-in-launchers';
  const env = { ...settings, LUMINA_TRANSFER_INBOX_KEY: secret, LUMINA_TRANSFER_PAIRING_KEY: secret, LUMINA_TRANSFER_TOKEN: secret, LUMINA_ADMIN_PASSCODE: secret };
  const previous = new Map(Object.keys(env).map(key => [key, process.env[key]]));
  t.after(() => {
    for (const [key, value] of previous) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  Object.assign(process.env, env);
  const options = { projectDir: home, dataDir: home };
  const mac = buildMacosPlist(options);
  const linux = buildLinuxAutostartDesktop(options);
  for (const [key, value] of Object.entries(settings)) {
    assert.ok(mac.includes(`<key>${key}</key>\n    <string>${value}</string>`), key);
    assert.ok(linux.includes(desktopExecEscape(`${key}=${value}`)), key);
  }
  for (const launcher of [mac, linux]) assert.ok(!launcher.includes(secret));
  for (const bad of ['https://user:password@nas.example.test', 'https://nas.example.test/?token=private', 'http://nas.example.test']) {
    process.env.LUMINA_TRANSFER_ENDPOINT = bad;
    for (const build of [buildMacosPlist, buildLinuxAutostartDesktop]) assert.throws(() => build(options), /LUMINA_TRANSFER_ENDPOINT/);
  }
  delete process.env.LUMINA_TRANSFER_ENDPOINT;
  assert.ok(!buildMacosPlist(options).includes('LUMINA_TRANSFER_ENDPOINT'));
  assert.ok(!buildLinuxAutostartDesktop(options).includes('LUMINA_TRANSFER_ENDPOINT'));
  for (const key of ['LUMINA_TRUSTED_GALLERY_ORIGINS', 'LUMINA_PUBLIC_ORIGIN'] as const) {
    process.env[key] = `https://guest:${secret}@photos.local`;
    for (const build of [buildMacosPlist, buildLinuxAutostartDesktop]) assert.throws(() => build(options), new RegExp(key));
    process.env[key] = settings[key];
  }
});

test('desktop keys reject line breaks and NUL instead of modifying paths', () => {
  for (const bad of ['\n','\r','\0']) {
    for (const build of [buildLinuxAutostartDesktop,buildLinuxLauncherDesktop]) {
      for (const field of ['projectDir','iconPath','nodePath']) {
        assert.throws(()=>build({[field]:'/one'+bad+'two'}));
      }
    }
    assert.throws(()=>desktopExecEscape('abc'+bad+'def'));
  }
});

test('launcher preserves directory boundaries in comma-containing paths and existing path lists', t => {
  const base = sandbox(t);
  const roots = ['family,friends', 'trip 2026'];
  const resolved = roots.map(root => path.join(base,root));
  const previous = process.env.LUMINA_ALLOWED_ROOTS;
  try {
    process.env.LUMINA_ALLOWED_ROOTS = JSON.stringify(roots);
    const desktop = buildLinuxAutostartDesktop({projectDir:base});
    const command = /^Exec=(.+)$/m.exec(desktop)![1].replace(/\\\\/g,'\\');
    const value = /"LUMINA_ALLOWED_ROOTS=((?:\\.|[^"\\])*)"/.exec(command)![1].replace(/\\(.)/g,'$1');
    assert.deepEqual(parseAllowedRoots(value),resolved);
  } finally {
    if (previous === undefined) delete process.env.LUMINA_ALLOWED_ROOTS;
    else process.env.LUMINA_ALLOWED_ROOTS = previous;
  }
  assert.deepEqual(parseAllowedRoots('one,two'+path.delimiter+'three',base),['one','two','three'].map(s=>path.join(base,s)));
  assert.throws(()=>parseAllowedRoots('[""]'));
  assert.throws(()=>parseAllowedRoots('[]'));
});

test('key file decoding precedes launcher quoting and refresh keeps environment arguments',{skip:process.platform==='win32'}, t => {
  const homeDir = sandbox(t);
  const projectDir = path.join(homeDir,'path "quoted" $var \\ foo');
  const dataDir = path.join(homeDir,'saved \\ "data" $ %1');
  const nodePath = path.join(projectDir,'node');
  const options = {platform:'linux',homeDir,runLaunchctl:false};
  const file = setAutostartEnabled(true,{...options,projectDir,nodePath,dataDir}).path!;
  const decode = (value:string) => value.replace(/\\([\\ts])/g,(_,ch)=>ch==='t'?'\t':ch==='s'?' ':ch);
  const check = (project:string) => {
    const body = fs.readFileSync(file,'utf8');
    const exec = decode(/^Exec=(.+)$/m.exec(body)![1]);
    const args = [...exec.matchAll(/"(?:\\.|[^"\\])*"|[^\s"]+/g)].map(m=>m[0]
      .replace(/^"|"$/g,'').replace(/\\(.)/g,'$1').replace(/%%/g,'%'));
    assert.ok(args.includes('LUMINA_DATA_DIR='+dataDir),exec);
    assert.ok(args.includes(path.join(project,'scripts','start.mjs')),exec);
    assert.equal(decode(/^Path=(.+)$/m.exec(body)![1]),project);
    assert.equal(decode(/^Icon=(.+)$/m.exec(body)![1]),path.join(project,'desktop','assets','app-icon.png'));
  };
  check(projectDir);
  const updated = path.join(homeDir,'new path \\ $ "quoted"');
  refreshAutostartLauncher({...options,projectDir:updated,nodePath});
  check(updated);
});

test('enabling macOS login in an isolated home creates private data and log directories',{skip:process.platform==='win32'}, t => {
  const homeDir = sandbox(t);
  const dataDir = path.join(homeDir,'new-data');
  setAutostartEnabled(true,{platform:'darwin',homeDir,dataDir,runLaunchctl:false});
  for (const dir of [dataDir,path.join(dataDir,'logs')]) assert.equal(fs.statSync(dir).mode & 0o777,0o700);
});

test('NAS archive and every regular file are readable by a different container uid',{skip:process.platform==='win32'}, t => {
  const root = sandbox(t);
  fs.mkdirSync(path.join(root,'scripts'));
  const script = path.join(root,'scripts','package-nas.py');
  fs.copyFileSync(new URL('../../scripts/package-nas.py',import.meta.url),script);
  for (const file of ['server/dist/index.js','web/dist/index.html','web/dist/.private','server/dist/skip.map']) {
    fs.mkdirSync(path.dirname(path.join(root,file)),{recursive:true});
    fs.writeFileSync(path.join(root,file),'data');
  }
  const command = 'scripts/database-snapshot.mjs';
  const format = 'server/dist/server/src/db/snapshotFormat.mjs';
  fs.mkdirSync(path.dirname(path.join(root,format)),{recursive:true});
  fs.copyFileSync(new URL('../../scripts/database-snapshot.mjs',import.meta.url),path.join(root,command));
  fs.copyFileSync(new URL('../src/db/snapshotFormat.mjs',import.meta.url),path.join(root,format));
  const native = ['server','devices','receipts','transferSigning','sealedUploads','httpsServer','recoverChunks','deferredUploads','legacyReceiptAudit']
    .map(module => 'mobile/nas/'+module+'.mjs');
  fs.mkdirSync(path.join(root,'mobile/nas'),{recursive:true});
  for (const file of native) fs.copyFileSync(new URL('../../'+file,import.meta.url),path.join(root,file));
  fs.writeFileSync(path.join(root,'mobile/nas/private.key'),'do not package');
  const archive = execFileSync('python3',[script],{encoding:'utf8'}).trim();
  assert.equal(fs.statSync(archive).mode & 0o777,0o644);
  const check = [
    'import sys, zipfile, hashlib, pathlib',
    'z=zipfile.ZipFile(sys.argv[1])',
    'assert len(z.infolist())==3+len(sys.argv[3:])',
    'assert {f.filename.split("/",1)[1] for f in z.infolist()}=={"server/dist/index.js","web/dist/index.html","SHA256SUMS.txt",*sys.argv[3:]}',
    'assert all((f.external_attr>>16)==0o100644 and f.compress_type==zipfile.ZIP_DEFLATED for f in z.infolist())',
    'name=next(n for n in z.namelist() if n.endswith("/SHA256SUMS.txt"))',
    'for line in z.read(name).decode().splitlines():',
    '    digest, key = line.split("  ",1)',
    '    assert hashlib.sha256(z.read(name.split("/")[0]+"/"+key)).hexdigest()==digest',
    'for key in sys.argv[3:]:',
    '    target=pathlib.Path(sys.argv[2],key)',
    '    target.parent.mkdir(parents=True,exist_ok=True)',
    '    target.write_bytes(z.read(name.split("/")[0]+"/"+key))',
  ].join('\n');
  const offline = path.join(root,'offline');
  execFileSync('python3',['-c',check,archive,offline,command,format,...native]);
  execFileSync(process.execPath,['--input-type=module','-e',
    'await Promise.all(process.argv.slice(2).map(name=>import("./"+name)))','offline-import',...native],{cwd:offline});
  // The archive-only restore tool must not need a checkout, application server or installed dependencies.
  const source = path.join(root, 'source');
  fs.mkdirSync(source);
  const db = new DatabaseSync(path.join(source,'lumina.db'));
  try { db.exec("CREATE TABLE media (id INTEGER PRIMARY KEY); INSERT INTO media VALUES(72)"); }
  finally { db.close(); }
  const run = (...args:string[]) => execFileSync(process.execPath,[command,...args],{cwd:offline,encoding:'utf8'});
  const copy = path.join(root,'copy');
  const output = path.join(root,'recovered');
  run('create',source,copy);
  assert.match(run('verify',copy),/核验通过/);
  run('restore',copy,output);
  const restored = new DatabaseSync(path.join(output,'lumina.db'),{readOnly:true});
  try { assert.equal(restored.prepare('SELECT id FROM media').get()?.id,72); }
  finally { restored.close(); }
});

test('bundled runtime rejects linked resources before publishing', {skip:process.platform==='win32'}, async t => {
  const root = sandbox(t);
  const project = path.join(root, 'app');
  fs.mkdirSync(path.join(project,'server'),{recursive:true});
  fs.mkdirSync(path.join(project,'web'));
  fs.writeFileSync(path.join(project,'BUILD_COMMIT'),'c'.repeat(40));
  fs.symlinkSync(path.join(project,'BUILD_COMMIT'),path.join(project,'web','link'));
  const data = path.join(root,'data');
  await assert.rejects(prepareBundledRuntime(project,data,{
    signal:new AbortController().signal,onOutput:()=>{},
  }),/链接或特殊文件/);
  assert.deepEqual(fs.readdirSync(path.join(data,'runtime')),[]);
});

test('bundled runtime installs without lifecycle scripts or inherited npm options and stages media helpers', async t => {
  const root = sandbox(t);
  const project = path.join(root,'Resources','app');
  for (const [name,text] of [
    ['Resources/app/BUILD_COMMIT','b'.repeat(40)],
    ['Resources/app/server/dist/index.js','export {};'],
    ['Resources/app/web/dist/index.html','ok'],
    ['Helpers/ffmpeg','fixture'],
    ['Resources/npm/bin/npm-cli.js', [
      "const fs=require('node:fs'),assert=require('node:assert/strict');",
      "assert.equal(process.argv[2],'ci');assert.ok(process.argv.includes('--ignore-scripts'));",
      "assert.equal(process.env.npm_config_script_shell,undefined);",
      "for(const dir of ['fastify','ffmpeg-static','@ffprobe-installer/darwin-arm64'])fs.mkdirSync('node_modules/'+dir,{recursive:true});",
      "fs.writeFileSync('node_modules/fastify/package.json','{}');",
      "fs.writeFileSync('node_modules/@ffprobe-installer/darwin-arm64/ffprobe','probe',{mode:0o600});",
    ].join('\n')],
  ]) {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text);
  }
  const previous = process.env.npm_config_script_shell;
  try {
    process.env.npm_config_script_shell = 'test-unused';
    const install = await prepareBundledRuntime(project,path.join(root,'data'),{
      signal:new AbortController().signal,onOutput:()=>{},
    });
    const modules = path.join(install,'server','node_modules');
    assert.equal(fs.readFileSync(path.join(modules,'ffmpeg-static','ffmpeg'),'utf8'),'fixture');
    for (const tool of ['ffmpeg-static/ffmpeg','@ffprobe-installer/darwin-arm64/ffprobe']) {
      fs.accessSync(path.join(modules,tool),fs.constants.X_OK);
    }
  } finally {
    if (previous === undefined) delete process.env.npm_config_script_shell;
    else process.env.npm_config_script_shell = previous;
  }
});

test('a partial bundled runtime can be repaired without discarding unexpected files',async t => {
  const root = sandbox(t);
  const project = path.join(root,'app'), data = path.join(root,'data');
  const commit = 'a'.repeat(40);
  const install = path.join(data,'runtime',commit+'-'+process.version+'-'+process.arch);
  for (const [name,text] of [
    ['app/BUILD_COMMIT',commit],['app/server/dist/index.js','export {};'],['app/web/dist/index.html','ready'],
    ['npm/bin/npm-cli.js',"const fs = require('node:fs'); fs.mkdirSync('node_modules/fastify',{recursive:true}); fs.writeFileSync('node_modules/fastify/package.json','{}');"],
    [path.relative(root,path.join(install,'keep-me.txt')),'untouched'],
  ]) {
    const file = path.join(root,name);
    fs.mkdirSync(path.dirname(file),{recursive:true});
    fs.writeFileSync(file,text);
  }
  const opts = {signal:new AbortController().signal,onOutput:()=>{}};
  const installed = await prepareBundledRuntime(project,data,opts);
  assert.equal(installed,install);
  assert.ok(fs.existsSync(path.join(install,'.ready')));
  assert.equal(await prepareBundledRuntime(project,data,opts),install);
  assert.ok(fs.readdirSync(path.dirname(install)).some(name=>fs.existsSync(path.join(path.dirname(install),name,'keep-me.txt'))));
});

test('restart waits for a slow write and a concurrent tray launch cannot start a second service', {timeout:30000},async t=>{
  const root = sandbox(t);
  const data = path.join(root,'data');
  const scripts = path.join(root,'scripts');
  fs.cpSync(new URL('../../scripts/',import.meta.url),scripts,{recursive:true});
  const services = path.join(root,'server','src','services');
  fs.mkdirSync(services,{recursive:true});
  for (const name of ['listenerAddress.mjs','windowsDataDirectory.mjs','allowedRoots.mjs']) {
    fs.copyFileSync(new URL('../src/services/'+name,import.meta.url),path.join(services,name));
  }
  fs.mkdirSync(path.join(root,'server','dist'),{recursive:true});
  fs.writeFileSync(path.join(scripts,'build.mjs'),[
    "import fs from 'node:fs';",
    "fs.appendFileSync('started-build',process.pid+'\\n');",
    "const timer=setInterval(()=>{if(fs.existsSync('release-build'))clearInterval(timer);},10);",
    "setTimeout(()=>process.exit(2),6000).unref();",
  ].join('\n'));
  fs.writeFileSync(path.join(root,'server','dist','index.js'),[
    "require('node:fs').appendFileSync('started-server',process.pid+'\\n');",
    "const fs=require('node:fs');",
    "const stop=()=>{if(fs.existsSync('drained'))process.exit(0);setTimeout(()=>{fs.writeFileSync('drained','done');process.exit(0)},6400)};",
    "process.once('SIGTERM',stop);process.once('disconnect',stop);",
    "process.send({type:'ready',host:'127.0.0.1',port:3840});",
    "setTimeout(()=>process.exit(0),20000);",
  ].join('\n'));
  const launch = () => {
    const proc = spawn(process.execPath,[path.join(scripts,'start.mjs'),'--managed-by-tray','--no-open'],{
      cwd:root,env:{...process.env,HOME:root,LUMINA_DATA_DIR:data,LUMINA_SKIP_BUILD:'0',NODE_ENV:'test'},
      stdio:['pipe','pipe','pipe'],
    });
    proc.stdin.on('error',()=>{});
    let output='';
    proc.stdout.on('data',chunk=>{output+=chunk;});
    proc.stderr.on('data',chunk=>{output+=chunk;});
    return {proc,output:()=>output};
  };
  const count = (name:string) => {
    const file = path.join(root,name);
    return fs.existsSync(file) ? fs.readFileSync(file,'utf8').trim().split('\n').length : 0;
  };
  async function waitFor(condition:()=>boolean, attempts=250) {
    for (let i=0;i<attempts;i++) { if(condition()) return; await delay(20); }
    assert.fail('timed out waiting for isolated launcher');
  }
  const first=launch();
  const children=[first];
  try {
    await waitFor(()=>count('started-build')===1);
    first.proc.stdin.write('{"action":"restart"}\n{"action":"restart"}\n');
    const second=launch();
    children.push(second);
    await waitFor(()=>second.output().includes('alreadyRunning')||second.output().includes('"building"')||second.proc.exitCode!==null);
    fs.writeFileSync(path.join(root,'release-build'),'1');
    await waitFor(()=>first.output().includes('"running"'));
    await delay(100);
    assert.equal(count('started-build'),1);
    assert.equal(count('started-server'),1);
    assert.match(second.output(),/alreadyRunning/);
    const state=JSON.parse(fs.readFileSync(path.join(data,'tray-runtime.json'),'utf8'));
    assert.equal(state.supervisorPid,first.proc.pid);
    first.proc.stdin.write('{"action":"restart"}\n');
    await waitFor(()=>count('started-server')===2,600);
    assert.equal(fs.readFileSync(path.join(root,'drained'),'utf8'),'done');
    assert.equal(count('started-build'),1);
  } finally {
    fs.writeFileSync(path.join(root,'release-build'),'1');
    for(const {proc} of children) proc.stdin.end();
    await waitFor(()=>children.every(({proc})=>proc.exitCode!==null||proc.signalCode!==null));
  }
});

test('bounded child execution cancels an unresponsive compiler and accepts a later run',{timeout:8000},async t=>{
  const root=sandbox(t);
  const output = (chunk:Buffer) => fs.appendFileSync(path.join(root,'out'),chunk);
  const child = "process.on('SIGTERM',()=>{});console.log('started');setInterval(()=>{},1000)";
  await assert.rejects(runChild(process.execPath,['-e',child],{cwd:root,onOutput:output,timeoutMs:800}), /超时/);
  await runChild(process.execPath,['-e',"console.log('next')"],{cwd:root,onOutput:output,timeoutMs:3000});
  assert.equal(fs.readFileSync(path.join(root,'out'),'utf8').trim().split(/\s+/).at(-1),'next');
});

test('mDNS publishes the advertised .local host and handles late transport errors',async t=>{
  const {EventEmitter} = await import('node:events');
  const {LanDiscoveryService} = await import('../src/services/lanDiscovery.js');
  t.mock.method(os,'hostname',()=> 'lumina-fixture');
  const sockets: InstanceType<typeof EventEmitter>[] = [];
  const callbacks: Array<() => void> = [];
  let published: string | undefined;
  let destroyed = 0;
  const service = new LanDiscoveryService(callback => {
    callbacks.push(callback);
    const socket = new EventEmitter();
    sockets.push(socket);
    return {
      server:{mdns:socket},
      publish: (options:{host:string}) => {
        published=options.host;
        return Object.assign(new EventEmitter(),{stop:()=>{}});
      },
      destroy:()=>{ destroyed++; },
    } as unknown as import('bonjour-service').Bonjour;
  });
  service.startMdns(3000,'0.0.0.0');
  assert.equal(published,'lumina-fixture.local');
  sockets[0].emit('error',new Error('socket closed'));
  assert.equal(destroyed,1);
  service.startMdns(3000,'0.0.0.0');
  callbacks[0]();
  assert.equal(destroyed,1);
  callbacks[1]();
  assert.equal(destroyed,2);
  assert.equal((await service.getNetworkInfo(3000,'0.0.0.0',{includeQr:false})).mdnsUrl,null);
});
