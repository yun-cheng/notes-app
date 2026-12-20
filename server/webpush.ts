/**
 * Web push from the Worker, with WebCrypto alone: the VAPID header that says who sends (RFC 8292), and the payload
 * encrypted for the one browser it's for (RFC 8291, `aes128gcm`). The VAPID key pair is the server's: its public
 * key goes to browsers when they subscribe, and its private key is a secret (`VAPID_PRIVATE_KEY`), set by the owner.
 */

import { b64url, encryptPayload, privateJwk } from '../src/crypto/webPush';
import { isPublicWebUrl } from './unfurl';

export { b64url, encryptPayload, importLocalKeys, type LocalKeys } from '../src/crypto/webPush';

const text = new TextEncoder();
const STRICT_B64URL = /^[A-Za-z0-9_-]+$/;
const MIN_SEALED_BYTES = 103; // RFC 8291 aes128gcm: 86-byte header + 1-byte delimiter + 16-byte tag
const MAX_PUSH_BYTES = 4096;
const MAX_PLAINTEXT_BYTES = MAX_PUSH_BYTES - MIN_SEALED_BYTES; // 3993 bytes

function decodeStrictB64Url(value: unknown): Uint8Array | null {
  if (typeof value !== 'string' || !value || !STRICT_B64URL.test(value) || value.length % 4 === 1) return null;
  try {
    return b64url.decode(value);
  } catch {
    return null;
  }
}

/** Validates that a push endpoint is a public HTTPS origin (prevents SSRF and opaque `null` JWT `aud`). */
export function validPushEndpoint(endpoint: string): boolean {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && url.origin !== 'null' && isPublicWebUrl(endpoint);
}

/** The server's VAPID keys, base64url: the public key as an uncompressed P-256 point, the private key as its 32 bytes. */
export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

/** Whether keys look like a VAPID pair: a 65-byte uncompressed P-256 point (`0x04` prefix) and a 32-byte private key. */
export function validVapidKeys(keys: Partial<VapidKeys>): keys is VapidKeys {
  const pub = decodeStrictB64Url(keys.publicKey);
  const priv = decodeStrictB64Url(keys.privateKey);
  return !!pub && !!priv && pub.length === 65 && pub[0] === 0x04 && priv.length === 32;
}

async function importVapidSigningKey(keys: VapidKeys): Promise<CryptoKey> {
  return crypto.subtle.importKey('jwk', privateJwk(b64url.decode(keys.publicKey), keys.privateKey), { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign']);
}

async function signVapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now: number, signingKey?: CryptoKey): Promise<string> {
  if (!validPushEndpoint(endpoint)) throw new Error('Invalid push endpoint');
  const key = signingKey ?? (await importVapidSigningKey(keys));
  const head = b64url.encode(text.encode(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const claims = b64url.encode(text.encode(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  // WebCrypto signs ECDSA as r and s side by side, which is what a JWT wants.
  const signature = new Uint8Array(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, text.encode(`${head}.${claims}`)));
  return `vapid t=${head}.${claims}.${b64url.encode(signature)}, k=${keys.publicKey}`;
}

/** The Authorization header for a push service: a JWT for its origin, signed with the server's VAPID key. */
export async function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now: number): Promise<string> {
  return signVapidAuthorization(endpoint, keys, subject, now);
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** What a push service said: delivered, or gone for good (the browser unsubscribed), or failed this time. */
export type PushOutcome = 'sent' | 'gone' | 'failed';

/**
 * Sends a message, encrypted here for its browser; or bytes a device already sealed for it, as they are (a reminder in
 * an encrypted vault, which the server can't read).
 */
export type SendPush = (target: PushTarget, message: unknown) => Promise<PushOutcome>;

/** Sends with these keys, kept a day by the push service while the browser is away. */
export function webPushSender(keys: VapidKeys, subject: string, now: () => number, fetcher: typeof fetch = fetch): SendPush {
  let cachedKey: Promise<CryptoKey> | null = null;
  const getSigningKey = () => {
    if (!cachedKey) {
      cachedKey = importVapidSigningKey(keys).catch((err) => {
        cachedKey = null;
        throw err;
      });
    }
    return cachedKey;
  };

  return async (target, message) => {
    // Reject non-HTTPS or private/internal endpoints permanently so stale/bad rows are pruned.
    if (!validPushEndpoint(target.endpoint)) return 'gone';

    let body: Uint8Array<ArrayBuffer>;
    if (message instanceof Uint8Array) {
      if (message.byteLength < MIN_SEALED_BYTES || message.byteLength > MAX_PUSH_BYTES) return 'failed';
      body = new Uint8Array(message);
    } else {
      // Validate subscription crypto keys separately so permanently corrupt subscriptions return 'gone' instead of
      // burning retry budgets forever as transient 'failed' deliveries.
      const p256dh = decodeStrictB64Url(target.p256dh);
      const auth = decodeStrictB64Url(target.auth);
      if (!p256dh || p256dh.length !== 65 || p256dh[0] !== 0x04 || !auth || auth.length !== 16) return 'gone';
      const plain = text.encode(JSON.stringify(message));
      if (plain.byteLength === 0 || plain.byteLength > MAX_PLAINTEXT_BYTES) return 'failed';
      try {
        body = await encryptPayload(plain, target.p256dh, target.auth);
      } catch {
        return 'gone';
      }
    }

    try {
      const signingKey = await getSigningKey();
      const res = await fetcher(target.endpoint, {
        method: 'POST',
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
        headers: {
          authorization: await signVapidAuthorization(target.endpoint, keys, subject, now(), signingKey),
          'content-encoding': 'aes128gcm',
          'content-type': 'application/octet-stream',
          ttl: '86400',
          urgency: 'normal',
        },
        body,
      });
      await res.body?.cancel().catch(() => undefined);
      if (res.status === 404 || res.status === 410) return 'gone';
      return res.ok ? 'sent' : 'failed';
    } catch {
      return 'failed';
    }
  };
}
