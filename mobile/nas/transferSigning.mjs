import {createHmac, timingSafeEqual} from 'node:crypto';

export const MAX_PROOF_MS = 1_740_000;
export const CLOCK_SKEW_MS = 15_000;

// The inbox may be writable by other NAS users. The key must never be
// exported into that directory, pairing links, diagnostics or receipts.
export function inboxKey() {
  const key = process.env.LUMINA_TRANSFER_INBOX_KEY;
  if (!key || !/^[!-~]{32,256}$/.test(key) ||
      key === process.env.LUMINA_TRANSFER_PAIRING_KEY || key === process.env.LUMINA_TRANSFER_TOKEN) {
    throw new Error('Automatic ingest requires an independent LUMINA_TRANSFER_INBOX_KEY (32–256 printable ASCII characters)');
  }
  return key;
}

// Both services serialize JSON with the same field order. Separate message
// types so, for example, a signed request can never serve as a signed reply.
function tag(kind, payload) {
  return createHmac('sha256', inboxKey()).update(JSON.stringify(['lumina-inbox-v1',kind,payload])).digest();
}

export function signTransfer(kind, payload) {
  return {...payload, mac:tag(kind,payload).toString('hex')};
}

export function validTransfer(kind, message) {
  if (!message || typeof message.mac !== 'string' || !/^[0-9a-f]{64}$/.test(message.mac)) return false;
  const {mac, ...payload} = message;
  return timingSafeEqual(tag(kind,payload),Buffer.from(mac,'hex'));
}
