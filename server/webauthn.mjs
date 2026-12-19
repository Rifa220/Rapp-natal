/**
 * WebAuthn / Passkeys (Face ID, Touch ID, Windows Hello, Biometria Android)
 * 100% nativo em Node.js (node:crypto), zero dependências externas.
 * - Suporta ES256 (P-256 — padrão Apple Face ID / Touch ID / Android / Windows Hello) e RS256.
 * - Decodificador CBOR mínimo embutido para extrair a chave pública COSE do attestationObject
 *   mesmo em navegadores sem getPublicKey().
 */
import crypto from "node:crypto";

// Prefixo SPKI DER fixo para chave pública EC P-256 (prime256v1) não comprimida (65 bytes)
const P256_SPKI_PREFIX = Buffer.from(
  "3059301306072a8648ce3d020106082a8648ce3d030107034200",
  "hex"
);

export function toBase64Url(buf) {
  return Buffer.from(buf).toString("base64url");
}

export function fromBase64Url(str) {
  return Buffer.from(String(str || "").trim(), "base64url");
}

/**
 * Decodificador CBOR compacto (RFC 8949) suficiente para attestationObject e chaves COSE.
 */
export function decodeCbor(buf, offset = 0) {
  const data = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  let pos = offset;

  function readUint(ai) {
    if (ai < 24) return ai;
    if (ai === 24) return data[pos++];
    if (ai === 25) {
      const v = data.readUInt16BE(pos);
      pos += 2;
      return v;
    }
    if (ai === 26) {
      const v = data.readUInt32BE(pos);
      pos += 4;
      return v;
    }
    if (ai === 27) {
      const hi = data.readUInt32BE(pos);
      const lo = data.readUInt32BE(pos + 4);
      pos += 8;
      return hi * 4294967296 + lo;
    }
    throw new Error("CBOR_UNSUPPORTED_LEN");
  }

  function readItem() {
    if (pos >= data.length) throw new Error("CBOR_EOF");
    const first = data[pos++];
    const major = first >> 5;
    const ai = first & 0x1f;

    if (major === 0) return readUint(ai);
    if (major === 1) return -1 - readUint(ai);
    if (major === 2) {
      const len = readUint(ai);
      const out = data.subarray(pos, pos + len);
      pos += len;
      return Buffer.from(out);
    }
    if (major === 3) {
      const len = readUint(ai);
      const out = data.subarray(pos, pos + len).toString("utf8");
      pos += len;
      return out;
    }
    if (major === 4) {
      const len = readUint(ai);
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(readItem());
      return arr;
    }
    if (major === 5) {
      const len = readUint(ai);
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const k = readItem();
        const v = readItem();
        map.set(k, v);
      }
      return map;
    }
    if (major === 6) {
      readUint(ai); // tag
      return readItem();
    }
    if (major === 7) {
      if (ai === 20) return false;
      if (ai === 21) return true;
      if (ai === 22 || ai === 23) return null;
      throw new Error("CBOR_UNSUPPORTED_SIMPLE");
    }
    throw new Error("CBOR_INVALID");
  }

  const value = readItem();
  return { value, nextOffset: pos };
}

function coseMapToSpkiDer(coseMap) {
  if (!(coseMap instanceof Map)) return null;
  const kty = coseMap.get(1);
  const alg = coseMap.get(3);
  // EC2 (kty=2), P-256 (crv=1), ES256 (alg=-7)
  if (kty === 2 && coseMap.get(-1) === 1) {
    const x = coseMap.get(-2);
    const y = coseMap.get(-3);
    if (Buffer.isBuffer(x) && Buffer.isBuffer(y) && x.length === 32 && y.length === 32) {
      const uncompressed = Buffer.concat([Buffer.from([0x04]), x, y]);
      return { spkiDer: Buffer.concat([P256_SPKI_PREFIX, uncompressed]), alg: alg || -7 };
    }
  }
  // RSA (kty=3), RS256 (alg=-257)
  if (kty === 3) {
    const n = coseMap.get(-1);
    const e = coseMap.get(-2);
    if (Buffer.isBuffer(n) && Buffer.isBuffer(e)) {
      const jwk = { kty: "RSA", n: toBase64Url(n), e: toBase64Url(e) };
      const keyObj = crypto.createPublicKey({ key: jwk, format: "jwk" });
      return { spkiDer: keyObj.export({ format: "der", type: "spki" }), alg: alg || -257 };
    }
  }
  return null;
}

export function extractRpIdFromOrigin(originStr) {
  try {
    const u = new URL(originStr);
    return u.hostname.toLowerCase();
  } catch {
    return "localhost";
  }
}

export function parseAuthData(authDataBuf) {
  if (!Buffer.isBuffer(authDataBuf) || authDataBuf.length < 37) {
    throw new Error("INVALID_AUTH_DATA");
  }
  const rpIdHash = authDataBuf.subarray(0, 32);
  const flags = authDataBuf[32];
  const signCount = authDataBuf.readUInt32BE(33);
  const userPresent = Boolean(flags & 0x01);
  const userVerified = Boolean(flags & 0x04);
  const attestedCredentialData = Boolean(flags & 0x40);

  let credId = null;
  let coseKey = null;
  if (attestedCredentialData && authDataBuf.length > 55) {
    const credIdLen = authDataBuf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (authDataBuf.length > credEnd) {
      credId = authDataBuf.subarray(credStart, credEnd);
      try {
        coseKey = decodeCbor(authDataBuf, credEnd).value;
      } catch {
        coseKey = null;
      }
    }
  }

  return { rpIdHash, flags, userPresent, userVerified, signCount, credId, coseKey };
}

/**
 * Valida o cadastro de uma nova credencial Face ID / Passkey.
 */
export function verifyRegistrationResponse({
  credentialId,
  clientDataJSONB64,
  attestationObjectB64,
  publicKeySpkiB64,
  expectedChallenge,
  expectedOrigin,
  expectedRpId,
}) {
  const clientDataBuf = fromBase64Url(clientDataJSONB64);
  let clientData;
  try {
    clientData = JSON.parse(clientDataBuf.toString("utf8"));
  } catch {
    return { ok: false, error: "Dados do cliente inválidos." };
  }

  if (clientData.type !== "webauthn.create") {
    return { ok: false, error: "Tipo de resposta WebAuthn inválido." };
  }
  if (clientData.challenge !== expectedChallenge) {
    return { ok: false, error: "Desafio de segurança expirado ou inválido. Tente novamente." };
  }
  if (clientData.origin !== expectedOrigin) {
    return { ok: false, error: `Origem inválida (${clientData.origin}).` };
  }

  let authDataBuf = null;
  if (attestationObjectB64) {
    try {
      const attMap = decodeCbor(fromBase64Url(attestationObjectB64)).value;
      if (attMap instanceof Map && Buffer.isBuffer(attMap.get("authData"))) {
        authDataBuf = attMap.get("authData");
      }
    } catch {
      return { ok: false, error: "Objeto de atestação inválido." };
    }
  }
  if (!authDataBuf) {
    return { ok: false, error: "Dados do autenticador ausentes." };
  }

  const parsed = parseAuthData(authDataBuf);
  const expectedRpHash = crypto.createHash("sha256").update(expectedRpId).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpHash)) {
    return { ok: false, error: "Domínio (RP ID) não corresponde." };
  }
  if (!parsed.userPresent) {
    return { ok: false, error: "Confirmação biométrica não detectada." };
  }

  let spkiDer = null;
  let alg = -7;
  if (parsed.coseKey) {
    const conv = coseMapToSpkiDer(parsed.coseKey);
    if (conv) {
      spkiDer = conv.spkiDer;
      alg = conv.alg;
    }
  }
  if (!spkiDer && publicKeySpkiB64) {
    try {
      const candidate = fromBase64Url(publicKeySpkiB64);
      crypto.createPublicKey({ key: candidate, format: "der", type: "spki" });
      spkiDer = candidate;
    } catch {
      spkiDer = null;
    }
  }
  if (!spkiDer) {
    return { ok: false, error: "Não foi possível ler a chave pública biométrica deste aparelho." };
  }

  // Confirma que a chave é utilizável pelo Node crypto
  try {
    crypto.createPublicKey({ key: spkiDer, format: "der", type: "spki" });
  } catch {
    return { ok: false, error: "Chave pública biométrica inválida." };
  }

  const finalCredId = parsed.credId ? toBase64Url(parsed.credId) : String(credentialId || "").trim();
  if (!finalCredId) {
    return { ok: false, error: "Identificador da credencial ausente." };
  }

  return {
    ok: true,
    credential: {
      id: finalCredId,
      publicKeySpkiB64: toBase64Url(spkiDer),
      alg,
      signCount: parsed.signCount || 0,
    },
  };
}

/**
 * Valida a assinatura criptográfica de um login com Face ID / Biometria.
 */
export function verifyAuthenticationResponse({
  storedCredential,
  clientDataJSONB64,
  authenticatorDataB64,
  signatureB64,
  expectedChallenge,
  expectedOrigin,
  expectedRpId,
}) {
  if (!storedCredential || !storedCredential.publicKeySpkiB64) {
    return { ok: false, error: "Credencial biométrica não encontrada." };
  }

  const clientDataBuf = fromBase64Url(clientDataJSONB64);
  let clientData;
  try {
    clientData = JSON.parse(clientDataBuf.toString("utf8"));
  } catch {
    return { ok: false, error: "Dados do cliente inválidos." };
  }

  if (clientData.type !== "webauthn.get") {
    return { ok: false, error: "Tipo de autenticação inválido." };
  }
  if (clientData.challenge !== expectedChallenge) {
    return { ok: false, error: "Desafio expirado. Toque novamente em Entrar com Face ID." };
  }
  if (clientData.origin !== expectedOrigin) {
    return { ok: false, error: "Origem de login inválida." };
  }

  const authDataBuf = fromBase64Url(authenticatorDataB64);
  let parsed;
  try {
    parsed = parseAuthData(authDataBuf);
  } catch {
    return { ok: false, error: "Dados do autenticador inválidos." };
  }

  const expectedRpHash = crypto.createHash("sha256").update(expectedRpId).digest();
  if (!crypto.timingSafeEqual(parsed.rpIdHash, expectedRpHash)) {
    return { ok: false, error: "Domínio (RP ID) inválido." };
  }
  if (!parsed.userPresent) {
    return { ok: false, error: "Presença do usuário não confirmada." };
  }

  // Proteção anti-clonagem (signCount)
  if (storedCredential.signCount > 0 && parsed.signCount > 0 && parsed.signCount <= storedCredential.signCount) {
    return { ok: false, error: "Contador de segurança inconsistente." };
  }

  const clientDataHash = crypto.createHash("sha256").update(clientDataBuf).digest();
  const signedPayload = Buffer.concat([authDataBuf, clientDataHash]);
  const signatureBuf = fromBase64Url(signatureB64);

  let valid = false;
  try {
    const pubKeyObj = crypto.createPublicKey({
      key: fromBase64Url(storedCredential.publicKeySpkiB64),
      format: "der",
      type: "spki",
    });
    valid = crypto.verify("sha256", signedPayload, pubKeyObj, signatureBuf);
  } catch {
    valid = false;
  }

  if (!valid) {
    return { ok: false, error: "Assinatura biométrica inválida." };
  }

  return { ok: true, newSignCount: parsed.signCount };
}
