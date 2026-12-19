import http from 'node:http';
import https from 'node:https';

const bind = (process.env.HOST || '0.0.0.0').trim().replace(/^\[|\]$/g, '');
const host = bind === '0.0.0.0' ? '127.0.0.1' : bind === '::' ? '::1' : bind;
const transport = process.env.LUMINA_TLS_CERT?.trim() ? https : http;
const timeout = 4000;
const req = transport.get({
  host, port: Number(process.env.PORT || 3840), path: '/api/health',
  timeout, rejectUnauthorized: false,
}, response => process.exit(response.statusCode === 200 ? 0 : 1));
const fail = () => { req.destroy(); process.exit(1); };
req.on('timeout', fail);
req.on('error', fail);
// Also cover DNS and the initial handshake.
setTimeout(fail, timeout).unref();
