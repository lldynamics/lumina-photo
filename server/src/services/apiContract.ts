import type { FastifyInstance, RouteOptions } from 'fastify';
import { isRouteRole, type RouteRole } from './routePolicy.js';

export interface RecordedRoute {
  method: string;
  url: string;
  minRole: RouteRole;
  schema?: Record<string, unknown>;
}

const routeRegistry = new WeakMap<FastifyInstance, RecordedRoute[]>();

export function attachRouteRecorder(app: FastifyInstance): void {
  if (routeRegistry.has(app)) return;
  const recorded: RecordedRoute[] = [];
  routeRegistry.set(app, recorded);
  app.addHook('onRoute', (opts: RouteOptions) => {
    if (!opts.url.startsWith('/api/')) return;
    const minRole = opts.config?.minRole;
    if (!isRouteRole(minRole)) throw new Error(`Missing config.minRole on ${opts.method} ${opts.url}`);
    const methods = Array.isArray(opts.method) ? opts.method : [opts.method];
    for (const m of methods) {
      const upper = String(m).toUpperCase();
      if (upper === 'HEAD' || upper === 'OPTIONS') continue;
      recorded.push({
        method: upper,
        url: opts.url,
        minRole,
        schema: opts.schema as Record<string, unknown> | undefined,
      });
    }
  });
}

function toOpenApiPath(fastifyUrl: string): { path: string; params: string[] } {
  const params: string[] = [];
  const path = fastifyUrl.replace(/:([A-Za-z0-9_]+)/g, (_match, name: string) => {
    params.push(name);
    return `{${name}}`;
  });
  return { path, params };
}

function inferTag(url: string): string {
  const seg = url.replace(/^\/api\//, '').split('/')[0] || 'general';
  if (seg === 'public') return 'public-shares';
  return seg;
}

export function buildOpenApiDocument(app: FastifyInstance, version: string): Record<string, unknown> {
  const routes = routeRegistry.get(app) ?? [];
  const paths: Record<string, Record<string, unknown>> = {};

  for (const r of routes) {
    const { path, params } = toOpenApiPath(r.url);
    paths[path] ??= {};
    const methodKey = r.method.toLowerCase();
    const isPublic = r.minRole === 'public';

    const op: Record<string, unknown> = {
      tags: [inferTag(r.url)],
      'x-min-role': r.minRole,
      security: isPublic ? [] : [{ luminaSessionCookie: [], luminaSessionProof: [] }],
      responses: {
        '200': { description: 'OK' },
        ...(isPublic ? {} : { '401': { description: 'Unauthorized' }, '403': { description: 'Forbidden' } }),
      },
    };

    const parameters: Array<Record<string, unknown>> = params.map((name) => ({
      name,
      in: 'path',
      required: true,
      schema: { type: 'string' },
    }));

    const qsSchema = r.schema?.querystring as { properties?: Record<string, Record<string, unknown>>; required?: string[] } | undefined;
    if (qsSchema?.properties) {
      const reqSet = new Set(qsSchema.required ?? []);
      for (const [name, propSchema] of Object.entries(qsSchema.properties)) {
        parameters.push({
          name,
          in: 'query',
          required: reqSet.has(name),
          schema: propSchema,
        });
      }
    }
    if (parameters.length > 0) op.parameters = parameters;

    if (r.schema?.body) {
      op.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: r.schema.body,
          },
        },
      };
    }

    paths[path][methodKey] = op;
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'Lumina Photo API',
      version,
      description: 'Self-hosted photo & video library HTTP API contract generated directly from registered Fastify routes.',
    },
    components: {
      securitySchemes: {
        luminaSessionCookie: {
          type: 'apiKey',
          in: 'cookie',
          name: 'lumina_user_session',
        },
        luminaSessionProof: {
          type: 'apiKey',
          in: 'header',
          name: 'x-lumina-session-proof',
        },
      },
    },
    paths,
  };
}

// Reusable Fastify JSON Schemas for security-critical & management endpoints.
export const AUDIT_LOG_QUERY_SCHEMA = {
  querystring: {
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 200 },
      beforeId: { type: 'integer', minimum: 1 },
      action: { type: 'string', maxLength: 64 },
    },
  },
} as const;

export const SESSION_REVOKE_PARAMS_SCHEMA = {
  params: {
    type: 'object',
    required: ['tokenHash'],
    properties: {
      tokenHash: { type: 'string', pattern: '^[a-f0-9]{64}$' },
    },
  },
} as const;

export const SNAPSHOT_CREATE_SCHEMA = {
  body: {
    type: 'object',
    additionalProperties: false,
    properties: {
      label: { type: 'string', maxLength: 48 },
    },
  },
} as const;

export const SNAPSHOT_REVIEW_SCHEMA = {
  body: {
    type: 'object',
    required: ['revision'],
    additionalProperties: false,
    properties: { revision: { type: 'string', pattern: '^[a-f0-9]{64}$' } },
  },
  params: {
    type: 'object',
    required: ['name'],
    properties: {
      name: { type: 'string', pattern: '^snapshot-[A-Za-z0-9._-]{1,80}$' },
    },
  },
} as const;
