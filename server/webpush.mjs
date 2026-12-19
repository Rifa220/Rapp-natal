/**
 * Web Push nativo zero-dependências (RFC 8291 aes128gcm + RFC 8292 VAPID ES256).
 * Compatível com iPhone/iPad (Safari PWA iOS 16.4+), Android (Chrome/Edge/Samsung),
 * Windows, macOS e Linux sem nenhum serviço pago de terceiros.
 */
import crypto from "node:crypto";

const ALLOWED_PUSH_HOST_SUFFIXES = [
  ".push.apple.com",
  "fcm.googleapis.com",
  "android.googleapis.com",
  ".notify.windows.com",
  ".push.services.mozilla.com",
  ".push.samsungosp.com",
];

function b64urlToBuf(str) {
  const clean = String(str || "").trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  return Buffer.from(clean + pad, "base64");
}

function bufToB64url(buf) {
  return Buffer.from(buf).toString("base64url");
}

export function generateVapidKeys() {
  const ecdh = crypto.createECDH("prime256v1");
  ecdh.generateKeys();
  return {
    publicKey: bufToB64url(ecdh.getPublicKey()),
    privateKey: bufToB64url(ecdh.getPrivateKey()),
  };
}

export function isValidVapidKeys(keys) {
  if (!keys || typeof keys.publicKey !== "string" || typeof keys.privateKey !== "string") return false;
  try {
    const pub = b64urlToBuf(keys.publicKey);
    const priv = b64urlToBuf(keys.privateKey);
    return pub.length === 65 && pub[0] === 0x04 && priv.length === 32;
  } catch {
    return false;
  }
}

export function isAllowedPushEndpoint(endpoint, allowLocalhost = false) {
  try {
    const parsed = new URL(String(endpoint || "").trim());
    if (allowLocalhost && parsed.hostname === "127.0.0.1") {
      return parsed.protocol === "http:" || parsed.protocol === "https:";
    }
    if (parsed.protocol !== "https:") return false;
    const host = parsed.hostname.toLowerCase();
    return ALLOWED_PUSH_HOST_SUFFIXES.some((suffix) =>
      suffix.startsWith(".") ? host.endsWith(suffix) : host === suffix
    );
  } catch {
    return false;
  }
}

export function sanitizePushSubscription(raw, allowLocalhost = false) {
  if (!raw || typeof raw !== "object") return null;
  const endpoint = String(raw.endpoint || "").trim();
  const p256dh = String(raw.keys?.p256dh || "").trim();
  const auth = String(raw.keys?.auth || "").trim();
  if (!isAllowedPushEndpoint(endpoint, allowLocalhost)) return null;
  try {
    const pubBuf = b64urlToBuf(p256dh);
    const authBuf = b64urlToBuf(auth);
    if (pubBuf.length !== 65 || pubBuf[0] !== 0x04 || authBuf.length !== 16) return null;
  } catch {
    return null;
  }
  return {
    endpoint,
    keys: { p256dh, auth },
    createdAt: Number(raw.createdAt || Date.now()),
  };
}

function buildVapidAuthHeader(endpoint, vapidKeys, subject) {
  const origin = new URL(endpoint).origin;
  const pubBuf = b64urlToBuf(vapidKeys.publicKey);
  const privBuf = b64urlToBuf(vapidKeys.privateKey);
  const x = bufToB64url(pubBuf.subarray(1, 33));
  const y = bufToB64url(pubBuf.subarray(33, 65));
  const d = bufToB64url(privBuf);

  const privateKeyObj = crypto.createPrivateKey({
    key: { kty: "EC", crv: "P-256", x, y, d },
    format: "jwk",
  });

  const headerB64 = bufToB64url(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const exp = Math.floor(Date.now() / 1000) + 12 * 60 * 60;
  const sub = subject && (subject.startsWith("https://") || subject.startsWith("mailto:"))
    ? subject
    : "mailto:admin@appnatal.local";
  const payloadB64 = bufToB64url(Buffer.from(JSON.stringify({ aud: origin, exp, sub })));
  const unsigned = `${headerB64}.${payloadB64}`;

  const sigBuf = crypto.sign("sha256", Buffer.from(unsigned, "ascii"), {
    key: privateKeyObj,
    dsaEncoding: "ieee-p1363",
  });
  const jwt = `${unsigned}.${bufToB64url(sigBuf)}`;
  return `vapid t=${jwt}, k=${vapidKeys.publicKey}`;
}

export function encryptWebPushPayload(plaintext, uaPublicKeyB64, authSecretB64) {
  const uaPub = b64urlToBuf(uaPublicKeyB64);
  const authSecret = b64urlToBuf(authSecretB64);
  const salt = crypto.randomBytes(16);

  const asEcdh = crypto.createECDH("prime256v1");
  asEcdh.generateKeys();
  const asPub = asEcdh.getPublicKey();
  const ecdhSecret = asEcdh.computeSecret(uaPub);

  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "ascii"), uaPub, asPub]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", ecdhSecret, authSecret, keyInfo, 32));

  const cek = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0", "ascii"), 16)
  );
  const nonce = Buffer.from(
    crypto.hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0", "ascii"), 12)
  );

  const padded = Buffer.concat([Buffer.from(String(plaintext || ""), "utf8"), Buffer.from([0x02])]);
  const cipher = crypto.createCipheriv("aes-128-gcm", cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(padded), cipher.final(), cipher.getAuthTag()]);

  const rsBuf = Buffer.alloc(4);
  rsBuf.writeUInt32BE(4096, 0);
  const header = Buffer.concat([salt, rsBuf, Buffer.from([asPub.length]), asPub]);
  return Buffer.concat([header, ciphertext]);
}

export async function sendWebPush(subscription, payloadObj, vapidKeys, options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (!subscription || !isValidVapidKeys(vapidKeys) || typeof fetchImpl !== "function") {
    return { ok: false, expired: false, status: 0 };
  }
  try {
    const jsonPayload = JSON.stringify(payloadObj || {});
    const body = encryptWebPushPayload(jsonPayload, subscription.keys.p256dh, subscription.keys.auth);
    const authHeader = buildVapidAuthHeader(subscription.endpoint, vapidKeys, options.subject || "");

    const res = await fetchImpl(subscription.endpoint, {
      method: "POST",
      headers: {
        Authorization: authHeader,
        "Content-Type": "application/octet-stream",
        "Content-Encoding": "aes128gcm",
        TTL: "86400",
        Urgency: "high",
      },
      body,
    });
    const expired = res.status === 404 || res.status === 410;
    return { ok: res.ok, expired, status: res.status };
  } catch {
    return { ok: false, expired: false, status: 0 };
  }
}
