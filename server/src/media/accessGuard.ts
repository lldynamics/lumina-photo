import { Transform } from 'node:stream';

/** Opening or changing a file still requires a synchronous authorization check.
 * Long-running streams may also validate storage off the HTTP thread. */
export interface MediaAccessGuard {
  (): void;
  checkStream?: () => Promise<void>;
}

export function checkStreamAccess(guard?: MediaAccessGuard) {
  return guard?.checkStream ? guard.checkStream() : guard?.();
}

export function createAccessGuardTransform(
  check?: MediaAccessGuard,
  onError?: () => void,
  onChunk?: () => void,
): Transform {
  let lastCheck = -Infinity;
  let lastWallTime = -Infinity;
  return new Transform({
    transform(chunk, _encoding, callback) {
      const fail = (error: unknown) => {
        onError?.();
        callback(error instanceof Error ? error : new Error('媒体访问已失效'));
      };
      try {
        onChunk?.();
        const now = performance.now();
        // A grant can expire on a wall-clock jump. A clock adjustment must
        // also never postpone a check beyond 250 ms of elapsed time.
        const wallTime = Date.now();
        if (now - lastCheck >= 250 || wallTime < lastWallTime || wallTime - lastWallTime >= 250) {
          lastCheck = now;
          lastWallTime = wallTime;
          const pending = checkStreamAccess(check);
          if (pending) {
            // The transform applies backpressure until both disk and permission
            // checks finish. Never emit an unchecked chunk on a slow mount.
            pending.then(() => callback(null, chunk), fail);
            return;
          }
        }
        callback(null, chunk);
      } catch (error) {
        fail(error);
      }
    },
  });
}
