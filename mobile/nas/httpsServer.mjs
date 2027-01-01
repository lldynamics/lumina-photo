import {X509Certificate} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import {createServer} from 'node:https';
import {isIP} from 'node:net';
import {isAbsolute,resolve} from 'node:path';
import {createSecureContext} from 'node:tls';
import {pathToFileURL} from 'node:url';
import {runReceiver} from './server.mjs';

const HOUR = 3_600_000;

async function credentials(env) {
  const certPath=env.LUMINA_TRANSFER_TLS_CERT;
  const keyPath=env.LUMINA_TRANSFER_TLS_KEY;
  const host=env.LUMINA_TRANSFER_TLS_HOSTNAME;
  if (!certPath || !keyPath || !isAbsolute(certPath) || !isAbsolute(keyPath)) {
    throw new Error('Use absolute LUMINA_TRANSFER_TLS_CERT and LUMINA_TRANSFER_TLS_KEY paths');
  }
  const [cert,key]=await Promise.all([readFile(certPath),readFile(keyPath)]);
  const leaf=new X509Certificate(cert);
  const now=Date.now();
  if (!(leaf.validFromDate <= now && now < leaf.validToDate)) throw new Error('Certificate outside its validity period');
  if (host && !(isIP(host) ? leaf.checkIP(host) : leaf.checkHost(host,{subject:'never'}))) {
    throw new Error('Certificate does not cover LUMINA_TRANSFER_TLS_HOSTNAME');
  }
  return {cert,key,minVersion:'TLSv1.2'};
}

// The receiver attaches its request, shutdown and close handlers to this
// listener directly. There is no intermediate HTTP hop or URL rewriting.
export async function createHttpsListener(env) {
  const server=createServer({...await credentials(env),requestTimeout:HOUR});
  server.once('listening',()=>{
    let refreshing=false;
    const refresh=async()=>{
      if (refreshing) return;
      refreshing=true;
      try {
        const next=await credentials(env);
        // Validate a matching key and parse the chain before touching the
        // live context. Cert and key may be replaced in separate operations.
        createSecureContext(next);
        if (server.listening) server.setSecureContext(next);
      } catch {
        console.error('HTTPS certificate refresh failed, keeping the previous context');
      } finally { refreshing=false; }
    };
    const timer=setInterval(refresh,HOUR).unref();
    process.on('SIGHUP',refresh);
    server.once('close',()=>{
      clearInterval(timer);
      process.off('SIGHUP',refresh);
    });
  });
  return server;
}

if (process.argv[1] && import.meta.url===pathToFileURL(resolve(process.argv[1])).href) {
  try {
    if (process.argv.length>3 || (process.argv[2] && !['--check','--sealed-fingerprint'].includes(process.argv[2]))) {
      throw new Error('Unknown HTTPS receiver option');
    }
    await runReceiver(createHttpsListener);
  } catch {
    // Filesystem and TLS errors can include paths or credential material.
    console.error('Cannot start or inspect HTTPS receiver. Check options, TLS credentials and storage configuration.');
    process.exitCode=1;
  }
}
