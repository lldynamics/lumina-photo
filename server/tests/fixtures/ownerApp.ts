import fs from 'node:fs';
import path from 'node:path';
import type { FastifyInstance, InjectOptions } from 'fastify';
import { buildApp as buildGallery } from '../../src/app.js';

type ResponseHeaders = Record<string, string | string[] | number | undefined>;
type CookieMatch = string | { prefix: string };

export function findCookieHeader(headers: ResponseHeaders, match: CookieMatch): string | null {
  const prefix = typeof match === 'string' ? `${match}=` : match.prefix;
  const raw = headers['set-cookie'];
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  for (const header of list) {
    const first = header.split(';')[0];
    if (first.startsWith(prefix)) return first;
  }
  return null;
}

export function extractCookieHeader(headers: ResponseHeaders, match: CookieMatch): string {
  const cookie = findCookieHeader(headers, match);
  if (!cookie) throw new Error(`Missing Set-Cookie for ${typeof match === 'string' ? match : match.prefix}`);
  return cookie;
}

export async function backupPlan(app: FastifyInstance, filename: string) {
  const preview = await app.inject({method:'POST',url:'/api/backup/restore',payload:{filename,preview:true}});
  if (preview.statusCode !== 200 || !preview.json().planId) throw new Error('Failed to preview backup: '+preview.body);
  return preview.json().planId as string;
}

// Integration suites exercising private gallery operations act as the owner of
// their temporary data directory. Member requests retain their own credentials.
export async function buildApp(...args: Parameters<typeof buildGallery>): Promise<FastifyInstance> {
  const app = await buildGallery(...args);
  const owner = fs.readFileSync(path.join(args[0].dataDir, '.owner-access'), 'utf8').trim();
  const inject = app.inject.bind(app);
  const proofs = new Map<string, string>();
  app.inject = (async (input: string | InjectOptions) => {
    const options = typeof input === 'string' ? { url: input } : input;
    const headers: NonNullable<InjectOptions['headers']> = { ...options.headers };
    const cookies = String(headers.cookie ?? '').split(/;\s*/);
    const session = cookies.find(cookie => /^lumina_(user|admin)_session=/.test(cookie));
    if (session) {
      const proof = proofs.get(session);
      if (proof) headers['x-lumina-session-proof'] ??= proof;
    } else if (!options.remoteAddress || options.remoteAddress === '127.0.0.1') {
      headers['x-lumina-local-owner'] ??= owner;
    }
    const result = await inject({ ...options, headers });
    const proof = result.headers['x-lumina-session-proof'];
    if (typeof proof === 'string') {
      for (const cookie of result.cookies) {
        if (cookie.value && /^lumina_(admin|user)_session$/.test(cookie.name)) proofs.set(cookie.name + '=' + cookie.value, proof);
      }
    }
    return result;
  }) as typeof app.inject;
  return app;
}
