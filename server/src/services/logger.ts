export type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
  silent: 99,
};

function configuredLevel(): LogLevel {
  const raw = process.env.LUMINA_LOG_LEVEL?.trim().toLowerCase();
  if (raw === 'debug' || raw === 'info' || raw === 'warn' || raw === 'error' || raw === 'silent') {
    return raw;
  }
  return process.env.NODE_ENV === 'test' ? 'error' : 'info';
}

// Best-effort paths may run once per file. Report each static operation at
// most once per process and never pass exception text, paths or request data.
const reportedFallbacks = new Set<string>();

export function debugFallback(operation: `${string}.${string}`): void {
  if (configuredLevel() !== 'debug' || reportedFallbacks.has(operation)) return;
  reportedFallbacks.add(operation);
  emitLog('debug', 'fallback', operation);
}

function useJsonFormat(): boolean {
  const fmt = process.env.LUMINA_LOG_FORMAT?.trim().toLowerCase();
  if (fmt === 'json') return true;
  if (fmt === 'text') return false;
  return process.env.NODE_ENV === 'production' && !process.stdout.isTTY;
}

function formatError(err: unknown): Record<string, unknown> | string {
  if (err instanceof Error) {
    return {
      name: err.name,
      message: err.message,
      ...(err.cause instanceof Error ? { cause: err.cause.message } : {}),
    };
  }
  return String(err);
}

export function emitLog(
  level: Exclude<LogLevel, 'silent'>,
  scope: string,
  message: string,
  meta?: Record<string, unknown>,
): void {
  if (LEVEL_RANK[level] < LEVEL_RANK[configuredLevel()]) return;
  const serializedMeta = meta
    ? Object.fromEntries(
        Object.entries(meta).map(([k, v]) => [k, k === 'err' || v instanceof Error ? formatError(v) : v]),
      )
    : undefined;

  if (useJsonFormat()) {
    const line = JSON.stringify({
      ts: new Date().toISOString(),
      level,
      scope,
      msg: message,
      ...(serializedMeta && Object.keys(serializedMeta).length > 0 ? serializedMeta : {}),
    });
    if (level === 'error' || level === 'warn') process.stderr.write(line + '\n');
    else process.stdout.write(line + '\n');
    return;
  }

  const suffix =
    serializedMeta && Object.keys(serializedMeta).length > 0 ? ` ${JSON.stringify(serializedMeta)}` : '';
  const text = `[${scope}] ${message}${suffix}`;
  if (level === 'error') console.error(text);
  else if (level === 'warn') console.warn(text);
  else console.log(text);
}

export function createLogger(scope: string) {
  return {
    debug: (message: string, meta?: Record<string, unknown>) => emitLog('debug', scope, message, meta),
    info: (message: string, meta?: Record<string, unknown>) => emitLog('info', scope, message, meta),
    warn: (message: string, meta?: Record<string, unknown>) => emitLog('warn', scope, message, meta),
    error: (message: string, meta?: Record<string, unknown>) => emitLog('error', scope, message, meta),
  };
}
