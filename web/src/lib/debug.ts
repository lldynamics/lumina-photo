// Only static operation names are accepted. IndexedDB, network and file errors
// can contain personal data and can recur on every thumbnail request.
const reportedFallbacks = new Set<string>();

export function debugFallback(operation: `${string}.${string}`): void {
  if (!import.meta.env?.DEV || reportedFallbacks.has(operation)) return;
  reportedFallbacks.add(operation);
  console.debug('[fallback]', operation);
}
