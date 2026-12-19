#!/usr/bin/env node
/**
 * App Natal — Portal minimalista de encomendas com geração exclusiva pelo Admin:
 * - Apenas duas áreas: /admin (painel do administrador) e /pedido/<token> (encomenda do cliente)
 * - Rota / retorna 404 (nenhuma página pública de entrada)
 * - Chave única criada pelo próprio usuário (armazenada com hash criptográfico scrypt em server/.admin-key.json)
 * - Sessão do painel admin sem tempo limite (encerra apenas ao clicar em Sair ou fechar o servidor)
 * - Links de encomenda com tempo limite escolhido no painel (padrão: 2 min) e autodestruição automática
 * - Zero dependências externas, zero cookies, zero JavaScript no navegador, sem logs em disco
 * - Escuta exclusivamente em 127.0.0.1
 */

import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudStore } from "./store.mjs";
import { createMessengerModule } from "./messenger.mjs";
import { createRateLimiter, getClientIp } from "./rate-limit.mjs";
import {
  parseDeliveryZones,
  parseProductAddons,
  formatProductAddonsText,
  getEnabledFulfillmentModes,
  computeDeliveryDetails,
  isStoreCurrentlyOpen,
} from "./delivery.mjs";
import { renderPrintableTicketHtml } from "./receipt-print.mjs";
import {
  extractRpIdFromOrigin,
  verifyRegistrationResponse,
  verifyAuthenticationResponse,
} from "./webauthn.mjs";
import {
  generateVapidKeys,
  isValidVapidKeys,
  sanitizePushSubscription,
  sendWebPush,
} from "./webpush.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SITE_DIR = path.join(PROJECT_ROOT, "site");
const CATALOG_PATH = path.join(__dirname, "catalog.json");
const SETTINGS_PATH = path.join(__dirname, "settings.json");
const COUPONS_PATH = path.join(__dirname, "coupons.json");
const DEFAULT_KEY_FILE = path.join(__dirname, ".admin-key.json");
const DEFAULT_VAPID_FILE = path.join(__dirname, ".vapid-keys.json");
const DEFAULT_PUSH_SUBS_FILE = path.join(__dirname, ".push-subs.json");
const DEFAULT_CHATS_FILE = path.join(__dirname, ".chats-state.json");
const DEFAULT_PASSKEYS_FILE = path.join(__dirname, ".admin-passkeys.json");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8080);
const ENV_PUBLIC_URL = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");
const ENV_MP_ACCESS_TOKEN = (process.env.MP_ACCESS_TOKEN || "").trim();
const ENV_MP_WEBHOOK_SECRET = (process.env.MP_WEBHOOK_SECRET || "").trim();
const ENV_MP_PAYER_EMAIL = (process.env.MP_PAYER_EMAIL || "").trim();
const MP_API_BASE = "https://api.mercadopago.com";
const DEFAULT_TTL_MINUTES = 2;
const ALLOWED_TTL_MINUTES = new Set([1, 2, 5, 10, 15, 30]);
const ORDER_STATUSES = ["Novo", "Em preparo", "Saiu para entrega", "Concluído"];
const PAYMENT_METHODS = {
  pix: "Pix",
  card: "Cartão na entrega",
  cash: "Dinheiro na entrega",
};
const ORDER_TTL_MS = Number(process.env.ORDER_TTL_MS || 24 * 60 * 60 * 1000);
const CHAT_DEFAULT_TTL_MINUTES = 60;
const MAX_ACTIVE_LINKS = 500;
const MAX_STORED_ORDERS = 500;
const MAX_ACTIVE_CHATS = 200;
const MAX_CHAT_MESSAGES = 120;
const MAX_CHAT_IMAGES = 25;
const MAX_IMAGE_BYTES = 400 * 1024; // 400 KB por foto comprimida em RAM
const TYPING_TTL_MS = 4500;
const MAX_BODY_BYTES = 32768;
const MAX_CHAT_BODY_BYTES = 650 * 1024;
const QUICK_REPLIES = [
  "Pedido recebido!",
  "Já está em preparo.",
  "Saiu para entrega!",
  "Qual ponto de referência?",
  "Obrigado pela preferência!",
];

const ALLOWED_REACTIONS = new Set(["👍", "❤️", "😂", "🔥", "✅"]);
const MAX_CHAT_AUDIOS = 20;
const MAX_AUDIO_BYTES = 450 * 1024;

const PRIVACY_HEADERS = {
  "Content-Security-Policy":
    "default-src 'none'; style-src 'self'; script-src 'self'; worker-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; font-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none';",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "Permissions-Policy":
    "accelerometer=(), camera=(self), geolocation=(), gyroscope=(), magnetometer=(), microphone=(self), payment=(), usb=()",
  "Cache-Control": "no-store, no-cache, must-revalidate, private",
  Pragma: "no-cache",
};

function loadCatalog(catalogPath = CATALOG_PATH) {
  try {
    const raw = fs.readFileSync(catalogPath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCatalogFile(items, catalogPath = CATALOG_PATH) {
  fs.writeFileSync(catalogPath, JSON.stringify(items, null, 2) + "\n", "utf8");
}

function loadSettings(settingsPath = SETTINGS_PATH) {
  const defaults = {
    appName: "App Natal",
    adminProfileName: "Atendimento · App Natal",
    adminProfileBio: "Disponível para pedidos, dúvidas e ligações.",
    adminProfilePhoto: "",
    storeOpen: true,
    closedMessage: "Estamos temporariamente fechados no momento. Voltamos em breve!",
    scheduleEnabled: false,
    openTime: "08:00",
    closeTime: "22:00",
    openDays: [0, 1, 2, 3, 4, 5, 6],
    prepTimeText: "30–45 min",
    allowScheduling: true,
    allowDelivery: true,
    allowPickup: true,
    pickupAddress: "Retirada no local — combine o endereço e horário pelo chat do pedido.",
    deliveryCalcMode: "fixed",
    deliveryZonesText: "",
    deliveryBaseFee: 5,
    deliveryPerKm: 2,
    deliveryFreeKm: 2,
    deliveryMaxKm: 0,
    minOrderValue: 0,
    freeShippingMin: 0,
    deliveryFee: 0,
    deliveryFeeLabel: "Taxa de entrega",
    whatsappNumber: "",
    pixKey: "",
    pixMerchantName: "APP NATAL",
    pixMerchantCity: "SAO PAULO",
    acceptPix: true,
    acceptCardOnDelivery: true,
    acceptCashOnDelivery: true,
    defaultInviteTemplate:
      "Olá, {nome}!\n\nSeu link exclusivo para fazer a encomenda já está disponível:\n{link}\n\nEste convite é pessoal, de uso único e válido por {tempo}.",
  };
  if (!fs.existsSync(settingsPath)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(settingsPath, "utf8")) };
  } catch {
    return defaults;
  }
}

export function crc16Ccitt(str) {
  let crc = 0xffff;
  const bytes = Buffer.from(str, "utf8");
  for (const byte of bytes) {
    crc ^= byte << 8;
    for (let i = 0; i < 8; i++) {
      if (crc & 0x8000) {
        crc = ((crc << 1) ^ 0x1021) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function formatTlv(id, value) {
  const str = String(value);
  const len = String(Buffer.byteLength(str, "utf8")).padStart(2, "0");
  return `${id}${len}${str}`;
}

function sanitizePixAscii(raw, maxLen, fallback) {
  const clean = String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^A-Za-z0-9 ]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toUpperCase()
    .slice(0, maxLen);
  return clean || fallback;
}

export function buildPixBrCode({ pixKey, merchantName, merchantCity, amount, txid }) {
  const key = String(pixKey || "").trim().slice(0, 77);
  if (!key) return "";

  const name = sanitizePixAscii(merchantName, 25, "APP NATAL");
  const city = sanitizePixAscii(merchantCity, 15, "SAO PAULO");
  const cleanTxid =
    String(txid || "")
      .replace(/[^A-Za-z0-9]/g, "")
      .slice(0, 25) || "***";

  const merchantAccountInfo = formatTlv("00", "br.gov.bcb.pix") + formatTlv("01", key);
  const additionalData = formatTlv("05", cleanTxid);

  let payload =
    formatTlv("00", "01") +
    formatTlv("26", merchantAccountInfo) +
    formatTlv("52", "0000") +
    formatTlv("53", "986");

  if (typeof amount === "number" && Number.isFinite(amount) && amount > 0) {
    payload += formatTlv("54", amount.toFixed(2));
  }

  payload +=
    formatTlv("58", "BR") +
    formatTlv("59", name) +
    formatTlv("60", city) +
    formatTlv("62", additionalData) +
    "6304";

  return payload + crc16Ccitt(payload);
}

function cleanEnvSecret(raw) {
  return String(raw || "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

function diagnoseMpTokenFormat(token) {
  const t = cleanEnvSecret(token);
  if (!t) return null;
  if (/^(APP_USR|TEST)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(t)) {
    return "Você colou a Public Key (chave pública) em vez do Access Token! No Mercado Pago Developers → Credenciais de produção, copie o campo Access Token (mais longo, com números e letras).";
  }
  if (/^TEST-/i.test(t)) {
    return "Você está usando um Access Token de TESTE (TEST-...). Para receber Pix real, copie o Access Token de PRODUÇÃO (APP_USR-...).";
  }
  if (!/^APP_USR-/i.test(t)) {
    return "O valor em MP_ACCESS_TOKEN não parece um Access Token de Produção do Mercado Pago (deve começar com APP_USR-...).";
  }
  return null;
}

function formatMercadoPagoError(status, bodyJson, fallbackText = "") {
  const cause0 = Array.isArray(bodyJson?.cause) && bodyJson.cause[0] ? bodyJson.cause[0] : null;
  const code = String(cause0?.code ?? bodyJson?.status ?? status ?? "");
  const rawMsg = String(cause0?.description || bodyJson?.message || bodyJson?.error || fallbackText || "").trim();
  const low = rawMsg.toLowerCase();

  if (status === 401 || low.includes("invalid_token") || low.includes("unauthorized")) {
    return `Access Token inválido ou revogado (HTTP 401). Confira no Render se copiou o Access Token de Produção completo (não a Public Key). Detalhe: ${rawMsg || "unauthorized"}`;
  }
  if (code === "13253" || low.includes("key enabled") || low.includes("qr render") || low.includes("financial identity")) {
    return `Sua conta Mercado Pago ainda não tem uma Chave Pix ativa cadastrada (código ${code || "13253"}). Cadastre uma chave Pix no app do Mercado Pago (Área Pix), aguarde ativar e teste novamente.`;
  }
  if (status === 403 || low.includes("policy") || low.includes("forbidden")) {
    return `Permissão negada pelo Mercado Pago (HTTP 403). Verifique se as Credenciais de Produção foram ativadas na aplicação. Detalhe: ${rawMsg || "forbidden"}`;
  }
  if (low.includes("payer") && (low.includes("email") || low.includes("same") || low.includes("collector"))) {
    return `E-mail do pagador rejeitado pelo Mercado Pago (${rawMsg}).`;
  }
  return `Erro do Mercado Pago (HTTP ${status || "?"}${code ? ` · cód. ${code}` : ""}): ${rawMsg || "resposta inválida"}`;
}

function verifyMercadoPagoSignature(req, dataId, webhookSecret) {
  if (!webhookSecret) return true;
  const xSig = String(req.headers["x-signature"] || "");
  const xReqId = String(req.headers["x-request-id"] || "");
  const parts = Object.fromEntries(
    xSig.split(",").map((kv) => {
      const idx = kv.indexOf("=");
      return idx > 0 ? [kv.slice(0, idx).trim(), kv.slice(idx + 1).trim()] : ["", ""];
    })
  );
  const ts = parts.ts || "";
  const v1 = parts.v1 || "";
  if (!ts || !v1 || !dataId) return false;
  const manifest = `id:${dataId};request-id:${xReqId};ts:${ts};`;
  const expected = crypto.createHmac("sha256", webhookSecret).update(manifest).digest("hex");
  return safeEqual(expected, v1);
}

function readJsonBody(req, maxBytes = 16384) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function getEnabledPaymentMethods(settings) {
  const list = [];
  if (settings.acceptPix !== false) list.push("pix");
  if (settings.acceptCardOnDelivery !== false) list.push("card");
  if (settings.acceptCashOnDelivery !== false) list.push("cash");
  return list.length > 0 ? list : ["pix"];
}

function sanitizePhoneDigits(raw) {
  const digits = String(raw || "").replace(/\D/g, "").slice(0, 15);
  if (!digits) return "";
  // Se informar DDD + número brasileiro (10 ou 11 dígitos), prefixa 55 automaticamente
  if (digits.length === 10 || digits.length === 11) {
    return `55${digits}`;
  }
  return digits.length >= 8 ? digits : "";
}

function saveSettingsFile(settings, settingsPath = SETTINGS_PATH) {
  fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n", "utf8");
}

function loadCoupons(couponsPath = COUPONS_PATH) {
  if (!fs.existsSync(couponsPath)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(couponsPath, "utf8"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveCouponsFile(coupons, couponsPath = COUPONS_PATH) {
  fs.writeFileSync(couponsPath, JSON.stringify(coupons, null, 2) + "\n", "utf8");
}

function normalizeCouponCode(raw) {
  return String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9_-]/g, "")
    .slice(0, 24);
}

function parseMoneyInput(raw) {
  const cleaned = String(raw || "").trim().replace(/[^\d,.-]/g, "");
  if (!cleaned) return Number.NaN;
  const normalized = cleaned.includes(",")
    ? cleaned.replace(/\./g, "").replace(",", ".")
    : cleaned;
  const val = Number.parseFloat(normalized);
  return Number.isFinite(val) && val >= 0 && val <= 999999 ? Math.round(val * 100) / 100 : Number.NaN;
}

function parseVariantsInput(raw) {
  return [...new Set(
    String(raw || "")
      .split(",")
      .map((s) => s.trim().slice(0, 30))
      .filter(Boolean)
  )].slice(0, 12);
}

function parsePriceNumber(item) {
  if (typeof item.priceValue === "number" && Number.isFinite(item.priceValue)) {
    return item.priceValue;
  }
  const normalized = String(item.price || "0").replace(/[^\d,.-]/g, "").replace(/\./g, "").replace(",", ".");
  const parsed = Number.parseFloat(normalized);
  return Number.isFinite(parsed) ? parsed : 0;
}

function formatBrl(value) {
  return `R$ ${Number(value).toFixed(2).replace(".", ",")}`;
}

function formatDecimalInput(value) {
  return Number(value || 0).toFixed(2).replace(".", ",");
}

function escapeHtml(value) {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function formatRemaining(ms) {
  const totalSec = Math.max(0, Math.ceil(ms / 1000));
  const mins = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const secs = String(totalSec % 60).padStart(2, "0");
  return `${mins}:${secs}`;
}

function safeEqual(a, b) {
  const bufA = Buffer.from(String(a), "utf8");
  const bufB = Buffer.from(String(b), "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function hashAdminKey(plainKey) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(plainKey, salt, 64).toString("hex");
  return { salt, hash };
}

function verifyAdminKeyHash(plainKey, record) {
  if (!record || !record.salt || !record.hash) return false;
  const derived = crypto.scryptSync(plainKey, record.salt, 64);
  const stored = Buffer.from(record.hash, "hex");
  if (derived.length !== stored.length) return false;
  return crypto.timingSafeEqual(derived, stored);
}

function isHttpsRequest(req, publicUrl) {
  if (publicUrl && publicUrl.startsWith("https://")) return true;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim().toLowerCase();
  return proto === "https";
}

function getPublicOrigin(req, fallbackPort, publicUrlOverride = "") {
  if (publicUrlOverride && /^https?:\/\/[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(publicUrlOverride)) {
    return publicUrlOverride;
  }
  const forwardedHost = String(req.headers["x-forwarded-host"] || "").split(",")[0].trim();
  const rawHost = forwardedHost || String(req.headers.host || "").trim();
  const safeHost = /^[a-zA-Z0-9._-]+(?::\d{1,5})?$/.test(rawHost) ? rawHost : `127.0.0.1:${fallbackPort}`;
  const proto = isHttpsRequest(req, "") ? "https" : "http";
  return `${proto}://${safeHost}`;
}

function getResponseHeaders(req, publicUrl) {
  if (isHttpsRequest(req, publicUrl)) {
    return {
      ...PRIVACY_HEADERS,
      "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
    };
  }
  return PRIVACY_HEADERS;
}

function renderLayout(title, bodyHtml, options = {}) {
  const {
    headerLabel = "",
    headerRightHtml = "",
    wide = false,
    centered = false,
    liveConfig = null,
  } = options;

  const headerHtml = headerLabel
    ? `<header class="site-header">
        <div class="container${wide ? " container-wide" : ""} header-inner">
          <span class="brand"><img class="brand-logo" src="/assets/logo.svg" alt="" width="28" height="28">${escapeHtml(headerLabel)}</span>
          ${headerRightHtml ? `<div class="header-controls">${headerRightHtml}</div>` : ""}
        </div>
      </header>`
    : "";

  const mainClass = centered
    ? "page-centered"
    : `page-main container${wide ? " container-wide" : ""}`;

  const bodyAttrs = liveConfig
    ? Object.entries(liveConfig)
        .filter(([, val]) => val !== undefined && val !== null && val !== "")
        .map(([k, v]) => ` data-${k}="${escapeHtml(v)}"`)
        .join("")
    : "";

  const scriptTag = liveConfig ? '\n  <script src="/assets/live.js" defer></script>' : "";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#090b0f">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="App Natal">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>${escapeHtml(title)}</title>
  <link rel="icon" type="image/svg+xml" href="/assets/logo.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">
  <link rel="manifest" href="/assets/manifest.webmanifest">
  <link rel="stylesheet" href="/assets/style.css">${scriptTag}
</head>
<body${bodyAttrs}>
  ${headerHtml}
  <main class="${mainClass}">
    ${bodyHtml}
  </main>
</body>
</html>`;
}

function renderAdminSetupPage(errorMsg = "") {
  const errorBanner = errorMsg
    ? `<div class="alert alert-error" role="alert">${escapeHtml(errorMsg)}</div>`
    : "";

  return renderLayout(
    "App Natal · Criar Chave",
    `<section class="panel panel-narrow">
      <span class="badge"><span class="status-dot" aria-hidden="true"></span>Configuração Inicial</span>
      <h1>Crie sua chave única</h1>
      <p class="lead-small">
        Escolha a sua chave pessoal para acessar o App Natal. Ela será salva localmente apenas como hash criptográfico e não terá limite de tempo de uso.
      </p>
      ${errorBanner}
      <form class="order-form" method="POST" action="/admin/configurar">
        <div class="form-row">
          <label for="new_key">Nova chave (mín. 4 caracteres)</label>
          <input id="new_key" name="new_key" type="password" minlength="4" maxlength="128" autocomplete="new-password" placeholder="Digite sua chave" required>
        </div>
        <div class="form-row">
          <label for="confirm_key">Confirmar chave</label>
          <input id="confirm_key" name="confirm_key" type="password" minlength="4" maxlength="128" autocomplete="new-password" placeholder="Repita sua chave" required>
        </div>
        <button class="button primary full" type="submit">Salvar chave e entrar</button>
      </form>
    </section>`,
    { headerLabel: "App Natal", centered: true }
  );
}

function renderAdminLoginPage(errorMsg = "", showLoader = false, hasFaceId = false) {
  const errorBanner = errorMsg
    ? `<div class="alert alert-error" role="alert">${escapeHtml(errorMsg)}</div>`
    : "";

  const faceIdBox = hasFaceId
    ? `<div class="faceid-login-box" data-webauthn-login-box>
        <button class="button primary full faceid-btn" type="button" data-webauthn-login>🔓 Entrar com Face ID / Biometria</button>
        <p class="muted-small faceid-msg" data-webauthn-login-msg hidden></p>
        <div class="faceid-divider"><span>ou entre com sua chave</span></div>
      </div>`
    : "";

  const loaderHtml =
    showLoader && !errorMsg
      ? `<div class="intro-loader" aria-hidden="true">
          <div class="intro-loader-inner">
            <div class="intro-logo-ring">
              <div class="intro-spinner"></div>
              <img class="intro-logo" src="/assets/logo.svg" alt="" width="44" height="44">
            </div>
            <span>Carregando...</span>
          </div>
        </div>`
      : "";

  return renderLayout(
    "App Natal · Acesso",
    `${loaderHtml}
    <section class="panel panel-narrow">
      <span class="badge"><span class="status-dot" aria-hidden="true"></span>Acesso Restrito</span>
      <h1>App Natal</h1>
      <p class="lead-small">
        ${
          hasFaceId
            ? "Use o Face ID / Biometria do seu aparelho ou digite sua chave única para entrar no painel."
            : "Digite a sua chave única para entrar no painel. A sessão permanece ativa sem limite de tempo até você sair."
        }
      </p>
      ${errorBanner}
      ${faceIdBox}
      <form class="order-form" method="POST" action="/admin">
        <div class="form-row">
          <label for="admin_key">Sua chave de acesso</label>
          <input id="admin_key" name="admin_key" type="password" autocomplete="current-password" placeholder="Digite sua chave" required>
        </div>
        <button class="button primary full" type="submit">Entrar no painel</button>
      </form>
      <div class="pwa-login-box" data-pwa-card data-pwa-hide-installed hidden>
        <div class="pwa-card-head">
          <strong>Instalar App Natal</strong>
          <span class="badge" data-pwa-status>App Universal</span>
        </div>
        <p class="muted-small" data-pwa-guide>
          Instale como aplicativo no Android, iPhone, Windows, Mac ou Linux para abrir direto sem barra do navegador.
        </p>
        <button class="button sm primary full" type="button" data-pwa-install hidden>Instalar App Natal agora</button>
      </div>
    </section>`,
    { headerLabel: "App Natal", centered: true, liveConfig: { "live-mode": "pwa" } }
  );
}

function formatDurationLabel(minutes) {
  return minutes === 1 ? "1 minuto" : `${minutes} minutos`;
}

function buildInviteMessage(clientName, fullUrl, ttlMinutes, customTemplate = "", settingsObj = null) {
  const settings = settingsObj || loadSettings();
  const durationText = formatDurationLabel(ttlMinutes);
  const template = (customTemplate || settings.defaultInviteTemplate || "").trim();

  if (template) {
    let text = template
      .replaceAll("{link}", fullUrl)
      .replaceAll("{tempo}", durationText);
    if (clientName) {
      text = text.replaceAll("{nome}", clientName);
    } else {
      text = text.replace(/,\s*\{nome\}/g, "").replaceAll("{nome}", "").replace(/ {2,}/g, " ");
    }
    if (!text.includes(fullUrl)) {
      text = `${text}\n\n${fullUrl}`;
    }
    return text.trim();
  }

  const greeting = clientName ? `Olá, ${clientName}!` : "Olá!";
  return [
    greeting,
    "",
    "Seu link exclusivo para fazer a encomenda já está disponível:",
    fullUrl,
    "",
    `Este convite é pessoal, de uso único e válido por ${durationText}.`,
  ].join("\n");
}

function statusBadgeClass(status) {
  if (status === "Em preparo") return "badge-amber";
  if (status === "Saiu para entrega") return "badge-blue";
  if (status === "Concluído") return "badge-neutral";
  return "";
}

function buildWhatsAppUrl(text, phoneDigits = "") {
  const cleanPhone = sanitizePhoneDigits(phoneDigits);
  const base = cleanPhone ? `https://wa.me/${cleanPhone}` : "https://wa.me/";
  return `${base}?text=${encodeURIComponent(text)}`;
}

function formatOrderItemsInline(order) {
  if (Array.isArray(order.items) && order.items.length > 0) {
    return order.items
      .map((it) => `${it.name}${it.variant ? ` (${it.variant})` : ""} × ${it.quantity}`)
      .join(" | ");
  }
  return `${order.itemName || ""}${order.variant ? ` (${order.variant})` : ""} × ${order.quantity || 1}`;
}

function buildOrderWhatsAppMessage(order) {
  const itemLines =
    Array.isArray(order.items) && order.items.length > 0
      ? order.items.map((it) => {
          const addonsTxt =
            Array.isArray(it.addons) && it.addons.length > 0
              ? ` [+ ${it.addons.map((a) => a.name).join(", ")}]`
              : "";
          return `• ${it.name}${it.variant ? ` (${it.variant})` : ""}${addonsTxt} × ${it.quantity} — ${it.lineTotalFormatted}`;
        })
      : [`• ${order.itemName}${order.variant ? ` (${order.variant})` : ""} × ${order.quantity}`];

  const lines = [
    `*Encomenda ${order.code}*`,
    order.linkLabel ? `Cliente: ${order.linkLabel}` : null,
    order.scheduledFor ? `Agendado para: ${order.scheduledFor}` : null,
    "Itens:",
    ...itemLines,
    order.discount > 0
      ? `Cupom (${order.couponCode}): -${order.discountFormatted}`
      : null,
    order.fulfillmentType === "pickup"
      ? `Recebimento: Retirada no local (sem taxa)`
      : order.deliveryFee > 0
        ? `${order.deliveryFeeLabel}${order.deliveryZone ? ` (${order.deliveryZone})` : order.deliveryKm > 0 ? ` (${order.deliveryKm} km)` : ""}: ${order.deliveryFeeFormatted}`
        : order.freeShippingApplied
          ? `${order.deliveryFeeLabel}: Grátis!`
          : null,
    `*Total: ${order.totalFormatted}*`,
    `Pagamento: ${order.paymentMethodLabel || "Pix"}${order.cashChangeFor ? ` (troco para ${order.cashChangeFor})` : ""} — ${order.paymentStatus || "Pendente"}`,
    order.fulfillmentType === "pickup"
      ? `Local de retirada: ${order.deliveryAddress}`
      : `Endereço de entrega: ${order.deliveryAddress}`,
    order.notes ? `Observações: ${order.notes}` : null,
  ].filter(Boolean);
  return lines.join("\n");
}

function buildOrdersTxtReport(ordersList) {
  const totalRevenue = ordersList.reduce((acc, o) => acc + Number(o.total || 0), 0);
  const paidRevenue = ordersList
    .filter((o) => o.paymentStatus === "Pago")
    .reduce((acc, o) => acc + Number(o.total || 0), 0);
  const totalDiscount = ordersList.reduce((acc, o) => acc + Number(o.discount || 0), 0);
  const generatedUtc = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";

  const lines = [
    "========================================",
    "RELATÓRIO DE ENCOMENDAS — APP NATAL",
    `Gerado em: ${generatedUtc}`,
    `Total de encomendas: ${ordersList.length}`,
    `Descontos aplicados: ${formatBrl(totalDiscount)}`,
    `Faturamento total: ${formatBrl(totalRevenue)}`,
    `Já recebido (Pago): ${formatBrl(paidRevenue)}`,
    "========================================",
    "",
  ];

  if (ordersList.length === 0) {
    lines.push("Nenhuma encomenda registrada em memória.");
    return lines.join("\n") + "\n";
  }

  for (const order of ordersList) {
    lines.push(`[${order.code}] (${order.status} · Pgto: ${order.paymentStatus || "Pendente"}) — ${order.createdUtc}`);
    if (order.linkLabel) lines.push(`Cliente: ${order.linkLabel}`);
    for (const it of order.items || []) {
      lines.push(`  - ${it.name}${it.variant ? ` (${it.variant})` : ""} × ${it.quantity} = ${it.lineTotalFormatted}`);
    }
    if (order.discount > 0) lines.push(`  Cupom ${order.couponCode}: -${order.discountFormatted}`);
    if (order.fulfillmentType === "pickup") {
      lines.push(`  Recebimento: Retirada no local (sem taxa)`);
    } else if (order.deliveryFee > 0) {
      lines.push(`  ${order.deliveryFeeLabel}: ${order.deliveryFeeFormatted}${order.deliverySummary ? ` (${order.deliverySummary})` : ""}`);
    }
    lines.push(`  TOTAL: ${order.totalFormatted} (${order.paymentMethodLabel || "Pix"}${order.cashChangeFor ? `, troco p/ ${order.cashChangeFor}` : ""})`);
    lines.push(`  ${order.fulfillmentType === "pickup" ? "Retirada" : "Endereço"}: ${order.deliveryAddress}`);
    if (order.notes) lines.push(`  Obs.: ${order.notes}`);
    lines.push("----------------------------------------");
  }

  return lines.join("\n") + "\n";
}

function escapeCsvCell(raw) {
  let str = String(raw ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@\t\r]/.test(str)) {
    str = "'" + str;
  }
  if (/[;"\n\r]/.test(str)) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

function buildOrdersCsvReport(ordersList) {
  const headers = [
    "Código",
    "Data UTC",
    "Cliente",
    "Status",
    "Forma de Pagamento",
    "Status Pagamento",
    "Itens",
    "Subtotal",
    "Cupom",
    "Desconto",
    "Modalidade",
    "Entrega",
    "Total",
    "Endereço / Retirada",
    "Observações",
  ];
  const rows = [headers.map(escapeCsvCell).join(";")];
  for (const o of ordersList) {
    rows.push(
      [
        o.code,
        o.createdUtc,
        o.linkLabel || "",
        o.status,
        o.paymentMethodLabel || "Pix",
        o.paymentStatus || "Pendente",
        formatOrderItemsInline(o),
        formatDecimalInput(o.subtotal || 0),
        o.couponCode || "",
        formatDecimalInput(o.discount || 0),
        o.fulfillmentType === "pickup" ? "Retirada no local" : o.deliverySummary || "Entrega",
        formatDecimalInput(o.deliveryFee || 0),
        formatDecimalInput(o.total || 0),
        o.deliveryAddress || "",
        o.notes || "",
      ]
        .map(escapeCsvCell)
        .join(";")
    );
  }
  return "\uFEFF" + rows.join("\r\n") + "\r\n";
}

function computeDeliveryFee(subtotal, settingsObj) {
  return computeDeliveryDetails({ subtotal, fulfillmentType: "delivery", settingsObj }).fee;
}

function renderOrderTrackingStepper(status) {
  const currentIdx = Math.max(0, ORDER_STATUSES.indexOf(status));
  return `<ol class="track-stepper" data-track-stepper aria-label="Andamento da encomenda">
    ${ORDER_STATUSES.map((st, idx) => {
      const cls = idx < currentIdx ? "done" : idx === currentIdx ? "active" : "pending";
      return `<li class="track-step ${cls}" data-step-index="${idx}">
        <span class="track-dot" aria-hidden="true">${idx < currentIdx ? "✓" : idx + 1}</span>
        <span class="track-label">${escapeHtml(st)}</span>
      </li>`;
    }).join("")}
  </ol>`;
}

function renderOrdersFinancialDashboardHtml(ordersList) {
  if (!ordersList || ordersList.length === 0) return "";
  const totalRevenue = ordersList.reduce((acc, o) => acc + Number(o.total || 0), 0);
  const methods = [
    { key: "pix", label: "Pix", cls: "bar-emerald" },
    { key: "card", label: "Cartão na entrega", cls: "bar-blue" },
    { key: "cash", label: "Dinheiro na entrega", cls: "bar-amber" },
  ];
  const paymentRows = methods
    .map((m) => {
      const subset = ordersList.filter((o) => (o.paymentMethod || "pix") === m.key);
      const sum = subset.reduce((acc, o) => acc + Number(o.total || 0), 0);
      const pct = totalRevenue > 0 ? Math.round((sum / totalRevenue) * 100) : 0;
      return `<div class="chart-row">
        <div class="chart-row-head">
          <strong>${escapeHtml(m.label)}</strong>
          <span class="muted-small">${subset.length} ped. · <strong>${escapeHtml(formatBrl(sum))}</strong> (${pct}%)</span>
        </div>
        <progress class="chart-progress ${m.cls}" value="${pct}" max="100"></progress>
      </div>`;
    })
    .join("");

  const statusRows = ORDER_STATUSES.map((st) => {
    const count = ordersList.filter((o) => o.status === st).length;
    const pct = ordersList.length > 0 ? Math.round((count / ordersList.length) * 100) : 0;
    return `<div class="chart-row">
      <div class="chart-row-head">
        <span>${escapeHtml(st)}</span>
        <span class="muted-small"><strong>${count}</strong> (${pct}%)</span>
      </div>
      <progress class="chart-progress bar-neutral" value="${pct}" max="100"></progress>
    </div>`;
  }).join("");

  return `<section class="panel" data-orders-dashboard>
    <div class="panel-head">
      <h2>Dashboard financeiro</h2>
      <span class="badge badge-neutral">Tempo real</span>
    </div>
    <div class="dashboard-grid">
      <div class="dashboard-block">
        <h3>Faturamento por pagamento</h3>
        <div class="chart-list">${paymentRows}</div>
      </div>
      <div class="dashboard-block">
        <h3>Distribuição por status</h3>
        <div class="chart-list">${statusRows}</div>
      </div>
    </div>
  </section>`;
}

function renderOrdersCardsHtml(adminToken, adminSession, filteredOrders, hasFilter = false) {
  const basePath = `/admin/${adminToken}`;
  if (filteredOrders.length === 0) {
    return `<div class="empty-state">${
      hasFilter
        ? "Nenhuma encomenda encontrada para esse filtro ou busca."
        : "Nenhuma encomenda recebida ainda. Assim que um cliente confirmar, ela aparece aqui."
    }</div>`;
  }
  const clientOrderCounts = new Map();
  for (const o of filteredOrders) {
    const k = String(o.linkLabel || "").trim().toLowerCase();
    if (k) clientOrderCounts.set(k, (clientOrderCounts.get(k) || 0) + 1);
  }
  return filteredOrders
    .map((order) => {
      const orderMsg = buildOrderWhatsAppMessage(order);
      const orderWaUrl = buildWhatsAppUrl(orderMsg);
      const itemsSummary = formatOrderItemsInline(order);
      const clientKey = String(order.linkLabel || "").trim().toLowerCase();
      const clientVisits = clientKey ? clientOrderCounts.get(clientKey) || 0 : 0;
      const isPaid = order.paymentStatus === "Pago";
      const payBadge = isPaid
        ? `<span class="badge">Pago</span>`
        : `<span class="badge badge-amber">Pgto Pendente</span>`;
      const nextPayStatus = isPaid ? "Pendente" : "Pago";
      const nextPayLabel = isPaid ? "Marcar Pendente" : "Marcar como Pago";
      return `
        <article class="item-card">
          <div class="item-card-head">
            <div class="section-heading">
              <code>${escapeHtml(order.code)}</code>
              <span class="badge ${statusBadgeClass(order.status)}">${escapeHtml(order.status)}</span>
              ${payBadge}
              ${order.linkLabel ? `<span class="badge badge-neutral">${escapeHtml(order.linkLabel)}${clientVisits > 1 ? ` · ⭐ ${clientVisits} pedidos` : ""}</span>` : ""}
              ${order.fulfillmentType === "pickup" ? `<span class="badge badge-blue">Retirada</span>` : ""}
              ${order.scheduledFor ? `<span class="badge badge-amber">📅 ${escapeHtml(order.scheduledFor)}</span>` : ""}
              ${order.couponCode ? `<span class="badge badge-blue">Cupom ${escapeHtml(order.couponCode)}</span>` : ""}
            </div>
            <span class="muted-small">${escapeHtml(order.createdUtc)}</span>
          </div>
          <dl class="summary-list compact">
            <div>
              <dt>Itens</dt>
              <dd>${escapeHtml(itemsSummary)}</dd>
            </div>
            ${
              order.discount > 0
                ? `<div><dt>Desconto</dt><dd>-${escapeHtml(order.discountFormatted)} (${escapeHtml(order.couponCode)})</dd></div>`
                : ""
            }
            <div>
              <dt>Total</dt>
              <dd class="price">${escapeHtml(order.totalFormatted)}${
                order.fulfillmentType === "pickup"
                  ? " (Retirada · sem taxa)"
                  : order.deliveryFee > 0
                    ? ` (entrega ${escapeHtml(order.deliveryFeeFormatted)}${order.deliveryZone ? ` · ${escapeHtml(order.deliveryZone)}` : order.deliveryKm > 0 ? ` · ${escapeHtml(String(order.deliveryKm).replace(".", ","))} km` : ""})`
                    : order.freeShippingApplied
                      ? " (Frete grátis)"
                      : ""
              }</dd>
            </div>
            <div>
              <dt>Pagamento</dt>
              <dd>${escapeHtml(order.paymentMethodLabel || "Pix")}${order.cashChangeFor ? ` (troco p/ ${escapeHtml(order.cashChangeFor)})` : ""}</dd>
            </div>
            <div>
              <dt>${order.fulfillmentType === "pickup" ? "Retirada" : "Entrega"}</dt>
              <dd>${escapeHtml(order.deliveryAddress)}</dd>
            </div>
            ${
              order.notes
                ? `<div><dt>Obs.</dt><dd>${escapeHtml(order.notes)}</dd></div>`
                : ""
            }
          </dl>
          <details class="inline-editor">
            <summary>Ver / copiar mensagem do pedido</summary>
            <pre class="invite-box">${escapeHtml(orderMsg)}</pre>
          </details>
          <div class="order-controls">
            <form class="status-form" method="POST" action="${escapeHtml(basePath)}/status-pedido">
              <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
              <input type="hidden" name="order_code" value="${escapeHtml(order.code)}">
              <select name="status" aria-label="Status da encomenda">
                ${ORDER_STATUSES.map(
                  (st) => `<option value="${escapeHtml(st)}" ${st === order.status ? "selected" : ""}>${escapeHtml(st)}</option>`
                ).join("")}
              </select>
              <button class="button sm" type="submit">Atualizar status</button>
            </form>
            <div class="card-actions-inline">
              ${
                !isPaid && order.mpPaymentId
                  ? `<form method="POST" action="${escapeHtml(basePath)}/verificar-pix">
                      <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                      <input type="hidden" name="order_code" value="${escapeHtml(order.code)}">
                      <button class="button sm primary" type="submit">Verificar Pix</button>
                    </form>`
                  : ""
              }
              <form method="POST" action="${escapeHtml(basePath)}/pagamento-pedido">
                <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                <input type="hidden" name="order_code" value="${escapeHtml(order.code)}">
                <input type="hidden" name="payment_status" value="${nextPayStatus}">
                <button class="button sm ${isPaid || order.mpPaymentId ? "" : "primary"}" type="submit">${nextPayLabel}</button>
              </form>
              ${order.chatToken ? `<a class="button sm" href="${escapeHtml(basePath)}/chat/${escapeHtml(order.chatToken)}">Abrir Chat</a>` : ""}
              <a class="button sm" href="${escapeHtml(basePath)}/imprimir/${escapeHtml(order.code)}" target="_blank" rel="noreferrer noopener">🖨️ Comanda</a>
              <a class="button sm" href="${escapeHtml(orderWaUrl)}" target="_blank" rel="noreferrer noopener">WhatsApp</a>
              <form method="POST" action="${escapeHtml(basePath)}/apagar-pedido">
                <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                <input type="hidden" name="order_code" value="${escapeHtml(order.code)}">
                <button class="button sm danger" type="submit">Apagar</button>
              </form>
            </div>
          </div>
        </article>`;
    })
    .join("");
}

function formatLastSeenUtc(ts) {
  if (!ts) return "Offline";
  const d = new Date(Number(ts));
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `Visto por último às ${hh}:${mm} UTC`;
}

function renderAvatarHtml(name, avatarUrl = "", sizeClass = "") {
  const extra = sizeClass ? ` ${sizeClass}` : "";
  if (avatarUrl) {
    return `<img class="chat-avatar-img${extra}" src="${escapeHtml(avatarUrl)}" alt="${escapeHtml(name || "Perfil")}">`;
  }
  return `<span class="chat-avatar${extra}" aria-hidden="true">${escapeHtml(getAvatarInitial(name))}</span>`;
}

function renderCallOverlayHtml() {
  return `
  <div class="toast-stack" data-toast-stack aria-live="polite"></div>

  <button class="call-mini-bar" type="button" data-call-mini-bar hidden>
    <span class="status-dot" aria-hidden="true"></span>
    <span data-call-mini-text>Voltar à ligação · 00:00</span>
  </button>

  <div class="photo-lightbox" data-photo-lightbox hidden role="dialog" aria-modal="true" aria-label="Visualizar foto">
    <button class="lightbox-close" type="button" data-lightbox-close aria-label="Fechar foto">×</button>
    <img class="lightbox-img" data-lightbox-img src="" alt="Foto ampliada">
  </div>

  <div class="call-overlay" data-call-overlay hidden role="dialog" aria-modal="true" aria-label="Ligação de voz ou vídeo">
    <div class="call-fullscreen">
      <div class="call-video-stage" data-call-video-stage hidden>
        <video class="call-remote-video" data-call-remote-video autoplay playsinline></video>
        <video class="call-local-video" data-call-local-video autoplay muted playsinline></video>
      </div>
      <audio data-call-remote-audio autoplay playsinline></audio>

      <div class="call-top-bar">
        <div class="call-top-peer">
          <img class="call-top-avatar" data-call-top-avatar src="" alt="" hidden>
          <div>
            <strong class="call-peer-name" data-call-peer-name>Cliente</strong>
            <div class="call-sub-row">
              <span class="call-state-text" data-call-state>Chamando...</span>
              <span class="call-timer" data-call-timer hidden>00:00</span>
            </div>
          </div>
        </div>
        <button class="call-min-btn" type="button" data-call-minimize hidden title="Minimizar para ver o chat">💬 Chat</button>
      </div>

      <div class="call-center-stage" data-call-center-stage>
        <div class="call-avatar-ring" data-call-avatar-ring>
          <img class="call-avatar-photo" data-call-avatar-img src="" alt="" hidden>
          <span class="call-avatar-letter" data-call-avatar>C</span>
        </div>
        <strong class="call-center-name" data-call-center-name>Cliente</strong>
        <span class="call-center-status" data-call-center-status>Ligação recebida...</span>
      </div>

      <div class="call-dock">
        <div class="call-actions call-actions-incoming" data-call-incoming-actions hidden>
          <button class="call-btn call-btn-reject call-btn-big" type="button" data-call-reject>✕ Recusar</button>
          <button class="call-btn call-btn-accept call-btn-big" type="button" data-call-accept>📞 Atender</button>
        </div>

        <div class="call-actions call-actions-active" data-call-active-actions hidden>
          <button class="call-btn call-btn-tool" type="button" data-call-mute aria-pressed="false" title="Mutar microfone">🎤 Mudo</button>
          <button class="call-btn call-btn-tool" type="button" data-call-cam aria-pressed="false" title="Ligar/Desligar câmera" hidden>📹 Câmera</button>
          <button class="call-btn call-btn-tool" type="button" data-call-flip title="Trocar câmera" hidden>🔄 Virar</button>
          <button class="call-btn call-btn-reject" type="button" data-call-hangup>📞 Desligar</button>
        </div>
      </div>
    </div>
  </div>`;
}

function renderAdminShell(adminToken, adminSession, activeTab, counts, contentHtml, flash = null, extraLive = {}) {
  const basePath = `/admin/${adminToken}`;
  const currentHref = activeTab === "links" ? basePath : `${basePath}/${activeTab}`;

  const isStoreOpen = counts.storeOpen !== false;
  const headerRight = `
    <form class="inline-form" method="POST" action="${escapeHtml(basePath)}/toggle-loja">
      <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
      <input type="hidden" name="return_to" value="${escapeHtml(currentHref)}">
      <button class="store-toggle-btn ${isStoreOpen ? "open" : "closed"}" type="submit" title="Clique para abrir ou fechar a loja">
        <span class="status-dot" aria-hidden="true"></span>${isStoreOpen ? "Loja Aberta" : "Loja Fechada"}
      </button>
    </form>
    <button class="button sm primary pwa-install-btn" type="button" data-pwa-install hidden>Instalar App</button>
    <a class="button sm" href="${escapeHtml(currentHref)}">Atualizar</a>
    <form method="POST" action="${escapeHtml(basePath)}/sair">
      <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
      <button class="button sm" type="submit">Sair</button>
    </form>`;

  const navItems = [
    { id: "links", label: "Links", href: basePath, count: counts.links },
    { id: "encomendas", label: "Encomendas", href: `${basePath}/encomendas`, count: counts.orders },
    { id: "chat", label: "Chat", href: `${basePath}/chat`, count: counts.unreadChats > 0 ? `${counts.unreadChats} nova` : counts.chats, highlight: counts.unreadChats > 0 },
    { id: "produtos", label: "Produtos", href: `${basePath}/produtos`, count: counts.products },
    { id: "cupons", label: "Cupons", href: `${basePath}/cupons`, count: counts.coupons },
    { id: "config", label: "Configurações", href: `${basePath}/config`, count: null },
  ];

  const navHtml = `
    <nav class="admin-tabs" aria-label="Seções do painel">
      ${navItems
        .map((tab) => {
          const isActive = tab.id === activeTab;
          const badgeClass = tab.highlight ? "tab-count tab-count-alert" : "tab-count";
          const badge = tab.count !== null ? `<span class="${badgeClass}" data-tab-count="${escapeHtml(tab.id)}">${escapeHtml(tab.count)}</span>` : "";
          return `<a class="admin-tab${isActive ? " active" : ""}" href="${escapeHtml(tab.href)}"${isActive ? ' aria-current="page"' : ""}>${escapeHtml(tab.label)}${badge}</a>`;
        })
        .join("")}
    </nav>`;

  const flashBanner =
    flash && flash.message
      ? `<div class="alert ${flash.type === "error" ? "alert-error" : "alert-success"}" role="status">${escapeHtml(flash.message)}</div>`
      : "";

  const pageTitleMap = {
    links: "App Natal · Links",
    encomendas: "App Natal · Encomendas",
    chat: "App Natal · Chat",
    produtos: "App Natal · Produtos",
    cupons: "App Natal · Cupons",
    config: "App Natal · Configurações",
  };

  return renderLayout(
    pageTitleMap[activeTab] || "App Natal · Painel",
    `${navHtml}${flashBanner}${contentHtml}${renderCallOverlayHtml()}`,
    {
      headerLabel: "App Natal",
      headerRightHtml: headerRight,
      wide: true,
      liveConfig: {
        "live-mode": "admin",
        "live-endpoint": `${basePath}/api/live`,
        "live-sse": `${basePath}/events`,
        "live-call-signal": `${basePath}/call-signal`,
        "live-csrf": adminSession.csrf,
        "live-base": basePath,
        "live-tab": activeTab,
        ...extraLive,
      },
    }
  );
}

function getAvatarInitial(name) {
  const clean = String(name || "").trim();
  return clean ? clean[0].toUpperCase() : "C";
}

function renderChatMessagesHtml(
  messages,
  viewerRole,
  roomToken = "",
  adminContext = null,
  clientCsrf = "",
  adminDisplayName = "Atendimento"
) {
  if (!messages || messages.length === 0) {
    return `<div class="chat-empty">Nenhuma mensagem ainda. Envie a primeira mensagem abaixo ou inicie uma ligação.</div>`;
  }
  const reactAction = adminContext
    ? `${adminContext.basePath}/chat-reagir`
    : roomToken
      ? `/chat/${roomToken}/react`
      : "";
  const editAction = adminContext
    ? `${adminContext.basePath}/chat-editar-msg`
    : roomToken
      ? `/chat/${roomToken}/edit`
      : "";
  const reactCsrf = adminContext ? adminContext.csrf : clientCsrf;

  return messages
    .map((msg) => {
      if (msg.sender === "system") {
        return `<div class="chat-system"><span>${escapeHtml(msg.text)}</span></div>`;
      }
      const isMine = msg.sender === viewerRole;
      const sideClass = isMine ? "chat-row mine" : "chat-row theirs";
      const authorLabel = msg.sender === "admin" ? msg.author || adminDisplayName : msg.author || "Cliente";
      const editedTag = msg.edited ? `<span class="chat-edited">(editada)</span>` : "";
      const ticks = isMine
        ? msg.seen
          ? `<span class="chat-ticks seen" title="Visualizada" aria-label="Visualizada">✓✓</span>`
          : `<span class="chat-ticks" title="Enviada" aria-label="Enviada">✓</span>`
        : "";

      const replyQuoteHtml =
        msg.replyTo && msg.replyTo.preview
          ? `<div class="chat-quote">
              <strong>${escapeHtml(msg.replyTo.author || "Mensagem")}</strong>
              <span>${escapeHtml(msg.replyTo.preview)}</span>
            </div>`
          : "";

      const imageHtml =
        msg.imageId && roomToken
          ? `<button class="chat-img-btn" type="button" data-lightbox-src="/chat/${escapeHtml(roomToken)}/img/${escapeHtml(msg.imageId)}"><img class="chat-img" src="/chat/${escapeHtml(roomToken)}/img/${escapeHtml(msg.imageId)}" alt="Foto enviada"></button>`
          : "";

      const audioHtml =
        msg.audioId && roomToken
          ? `<div class="chat-audio-wrap"><audio class="chat-audio" controls preload="metadata" src="/chat/${escapeHtml(roomToken)}/audio/${escapeHtml(msg.audioId)}"></audio></div>`
          : "";

      const actionHtml =
        msg.actionUrl && msg.actionLabel
          ? `<a class="button sm primary chat-action-btn" href="${escapeHtml(msg.actionUrl)}" target="_blank" rel="noreferrer">${escapeHtml(msg.actionLabel)}</a>`
          : "";

      const previewForReply = (msg.text || (msg.audioId ? "🎤 Mensagem de áudio" : msg.imageId ? "📷 Foto" : "Mensagem")).slice(0, 70);

      const editBtnHtml =
        isMine && msg.text && msg.id && editAction
          ? `<button class="chat-mini-act" type="button" data-edit-btn data-edit-url="${escapeHtml(editAction)}" data-edit-csrf="${escapeHtml(reactCsrf)}" data-edit-token="${escapeHtml(roomToken)}" data-edit-msg="${escapeHtml(msg.id)}" data-edit-text="${escapeHtml(msg.text)}" title="Editar mensagem">✏️</button>`
          : "";

      const deleteBtnHtml =
        adminContext && msg.id
          ? `<form class="chat-del-form" data-live-del-msg method="POST" action="${escapeHtml(adminContext.basePath)}/chat-apagar-msg">
              <input type="hidden" name="csrf" value="${escapeHtml(adminContext.csrf)}">
              <input type="hidden" name="chat_token" value="${escapeHtml(roomToken)}">
              <input type="hidden" name="msg_id" value="${escapeHtml(msg.id)}">
              <button class="chat-del-btn" type="submit" title="Apagar mensagem" aria-label="Apagar mensagem">×</button>
            </form>`
          : "";

      const reactionEntries = msg.reactions && typeof msg.reactions === "object" ? Object.entries(msg.reactions) : [];
      const reactionsHtml =
        reactionEntries.length > 0
          ? `<div class="chat-reactions">${reactionEntries
              .filter(([, users]) => Array.isArray(users) && users.length > 0)
              .map(([emoji, users]) => `<span class="chat-react-pill">${escapeHtml(emoji)}${users.length > 1 ? ` ${users.length}` : ""}</span>`)
              .join("")}</div>`
          : "";

      const quickReactBtns =
        reactAction && msg.id
          ? ["👍", "❤️", "😂", "🔥", "✅"]
              .map(
                (em) =>
                  `<button class="chat-mini-act" type="button" data-react-btn data-react-url="${escapeHtml(reactAction)}" data-react-csrf="${escapeHtml(reactCsrf)}" data-react-token="${escapeHtml(roomToken)}" data-react-msg="${escapeHtml(msg.id)}" data-react-emoji="${em}" title="Reagir ${em}">${em}</button>`
              )
              .join("")
          : "";

      const replyBtn = msg.id
        ? `<button class="chat-mini-act" type="button" data-reply-btn data-reply-id="${escapeHtml(msg.id)}" data-reply-author="${escapeHtml(authorLabel)}" data-reply-preview="${escapeHtml(previewForReply)}" title="Responder">↩</button>`
        : "";

      return `
      <div class="${sideClass}" data-msg-id="${escapeHtml(msg.id || "")}" data-msg-search-text="${escapeHtml((msg.text || "").toLowerCase())}">
        <div class="chat-bubble">
          <div class="chat-bubble-top">
            ${!isMine ? `<span class="chat-author">${escapeHtml(authorLabel)}</span>` : "<span></span>"}
            <div class="chat-bubble-tools">
              ${replyBtn}
              ${editBtnHtml}
              ${quickReactBtns}
              ${deleteBtnHtml}
            </div>
          </div>
          ${replyQuoteHtml}
          ${imageHtml}
          ${audioHtml}
          ${msg.text ? `<p class="chat-text">${escapeHtml(msg.text)}</p>` : ""}
          ${actionHtml}
          <div class="chat-bubble-foot">
            ${reactionsHtml}
            <span class="chat-meta">${editedTag}${escapeHtml(msg.timeUtc)}${ticks}</span>
          </div>
        </div>
      </div>`;
    })
    .join("");
}

function renderChatSidebarHtml(adminToken, chatsList, selectedToken = "") {
  const chatBase = `/admin/${adminToken}/chat`;
  if (chatsList.length === 0) {
    return `<div class="empty-state">Nenhuma conversa ativa. Crie uma conversa acima ou receba uma encomenda.</div>`;
  }
  return chatsList
    .map((room) => {
      const isSelected = selectedToken && selectedToken === room.token;
      const lastMsg = room.messages[room.messages.length - 1];
      const preview = lastMsg
        ? (lastMsg.text || (lastMsg.audioId ? "🎤 Áudio" : lastMsg.imageId ? "📷 Foto" : "Mensagem")).slice(0, 48)
        : "Conversa iniciada";
      const unreadPill =
        room.unreadByAdmin > 0
          ? `<span class="chat-unread">${escapeHtml(room.unreadByAdmin)}</span>`
          : "";
      const title = room.clientName || (room.orderCode ? `Pedido ${room.orderCode}` : "Cliente");
      const avatarUrl = room.clientPhotoObj ? `/img/profile/chat/${room.token}` : "";
      const timeLabel = room.expiresAt === null ? (room.pinned ? "📌 Fixada" : "Sempre") : formatRemaining(room.expiresAt - Date.now());
      return `
      <a class="chat-thread${isSelected ? " active" : ""}" href="${escapeHtml(chatBase)}/${escapeHtml(room.token)}" data-thread-search="${escapeHtml((title + " " + preview + " " + (room.orderCode || "")).toLowerCase())}">
        ${renderAvatarHtml(title, avatarUrl)}
        <span class="chat-thread-body">
          <span class="chat-thread-top">
            <strong>${room.pinned ? "📌 " : ""}${escapeHtml(title)}</strong>
            <span class="muted-small">${escapeHtml(timeLabel)}</span>
          </span>
          <span class="chat-thread-bottom">
            <span class="chat-preview">${escapeHtml(preview)}</span>
            ${unreadPill}
          </span>
        </span>
      </a>`;
    })
    .join("");
}

function renderActiveLinksCardsHtml(adminToken, adminSession, activeLinksList, settingsObj, publicOrigin) {
  const basePath = `/admin/${adminToken}`;
  if (activeLinksList.length === 0) {
    return `<div class="empty-state">Nenhum link ativo no momento. Gere um link acima para enviar ao cliente.</div>`;
  }
  return activeLinksList
    .map((link) => {
      const fullUrl = `${publicOrigin}/pedido/${link.token}`;
      const inviteText = buildInviteMessage(link.label, fullUrl, link.ttlMinutes, link.inviteTemplate, settingsObj);
      const waUrl = buildWhatsAppUrl(inviteText, link.phone);
      const labelBadge = link.label
        ? `<span class="badge badge-neutral">${escapeHtml(link.label)}</span>`
        : "";
      const viewBadge =
        link.views > 0
          ? `<span class="badge badge-amber">Aberto (${escapeHtml(link.views)}x)</span>`
          : `<span class="badge badge-neutral">Aguardando acesso</span>`;
      return `
      <article class="item-card">
        <div class="item-card-head">
          <div class="section-heading">
            <span class="badge"><span class="status-dot" aria-hidden="true"></span>${formatRemaining(link.expiresAt - Date.now())}</span>
            ${labelBadge}
            ${viewBadge}
          </div>
          <span class="muted-small">${escapeHtml(formatDurationLabel(link.ttlMinutes))}</span>
        </div>
        <span class="invite-caption">Mensagem de convite (clique para selecionar tudo):</span>
        <pre class="invite-box">${escapeHtml(inviteText)}</pre>
        <div class="copy-line">
          <code>${escapeHtml(fullUrl)}</code>
        </div>
        <div class="card-actions">
          <a class="button sm primary" href="${escapeHtml(waUrl)}" target="_blank" rel="noreferrer noopener">WhatsApp</a>
          <a class="button sm" href="/pedido/${escapeHtml(link.token)}" target="_blank" rel="noreferrer">Abrir</a>
          <form method="POST" action="${escapeHtml(basePath)}/revogar-link">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <input type="hidden" name="token" value="${escapeHtml(link.token)}">
            <button class="button sm danger" type="submit">Apagar link</button>
          </form>
        </div>
      </article>`;
    })
    .join("");
}

function renderAdminChatPage(
  adminToken,
  adminSession,
  counts,
  chatsList,
  selectedChat,
  publicOrigin,
  flash = null,
  settingsObj = null,
  adminAvatarUrl = ""
) {
  const basePath = `/admin/${adminToken}`;
  const adminName = (settingsObj && settingsObj.adminProfileName) || "Atendimento · App Natal";
  const adminBio = (settingsObj && settingsObj.adminProfileBio) || "Disponível para pedidos, dúvidas e ligações.";
  const sidebarHtml = renderChatSidebarHtml(adminToken, chatsList, selectedChat ? selectedChat.token : "");

  const emojiStripHtml = ["😀", "😂", "😍", "🔥", "🙏", "❤️", "👍", "🎉", "✅", "🎄"]
    .map((em) => `<button class="emoji-chip" type="button" data-emoji-insert="${em}">${em}</button>`)
    .join("");

  let mainChatHtml = `
    <div class="chat-placeholder">
      <div class="status-icon neutral" aria-hidden="true">💬</div>
      <h2>Selecione ou crie uma conversa</h2>
      <p class="muted-small">As conversas ficam sempre disponíveis para mensagens, fotos, áudios e ligações de voz ou vídeo.</p>
    </div>`;

  if (selectedChat) {
    const roomTitle = selectedChat.clientName || (selectedChat.orderCode ? `Pedido ${selectedChat.orderCode}` : "Cliente");
    const peerAvatarUrl = selectedChat.clientPhotoObj ? `/img/profile/chat/${selectedChat.token}` : "";
    const peerBio = selectedChat.clientBio || "Olá! Estou usando o App Natal";
    const roomUrl = `${publicOrigin}/chat/${selectedChat.token}`;
    const waShareUrl = buildWhatsAppUrl(
      `Olá${selectedChat.clientName ? `, ${selectedChat.clientName}` : ""}! Acesse nosso chat direto (com voz e vídeo) aqui:\n${roomUrl}`
    );
    const adminCtx = { basePath, csrf: adminSession.csrf };

    const quickRepliesHtml = QUICK_REPLIES.map(
      (txt) => `<button class="quick-chip" type="button" data-quick-reply="${escapeHtml(txt)}">${escapeHtml(txt)}</button>`
    ).join("");

    const peerOnline = Date.now() - (selectedChat.lastClientSeenAt || 0) < 20000;
    const presenceText = peerOnline ? "● Online agora" : formatLastSeenUtc(selectedChat.lastClientSeenAt);
    const expiryLabel = selectedChat.expiresAt === null ? "Sempre disponível" : `Expira em ${formatRemaining(selectedChat.expiresAt - Date.now())}`;

    mainChatHtml = `
      <div class="chat-window">
        <div class="chat-window-head">
          <div class="chat-peer">
            ${renderAvatarHtml(roomTitle, peerAvatarUrl)}
            <div>
              <strong>${escapeHtml(roomTitle)}</strong>
              <div class="chat-peer-sub">
                <span class="peer-presence${peerOnline ? " online" : ""}" data-peer-presence>${escapeHtml(presenceText)}</span> ·
                ${selectedChat.orderCode ? `<code>${escapeHtml(selectedChat.orderCode)}</code> · ` : ""}
                <span class="muted-small" data-chat-remaining>${escapeHtml(expiryLabel)}</span>
              </div>
            </div>
          </div>
          <div class="card-actions-inline">
            <button class="button sm primary" type="button" data-call-start="audio" data-call-token="${escapeHtml(selectedChat.token)}" data-call-peer="${escapeHtml(roomTitle)}" data-call-avatar="${escapeHtml(peerAvatarUrl)}" title="Iniciar ligação de voz">📞 Voz</button>
            <button class="button sm primary" type="button" data-call-start="video" data-call-token="${escapeHtml(selectedChat.token)}" data-call-peer="${escapeHtml(roomTitle)}" data-call-avatar="${escapeHtml(peerAvatarUrl)}" title="Iniciar chamada de vídeo em tela cheia">📹 Vídeo</button>
            <button class="button sm" type="button" data-sound-toggle aria-pressed="true" title="Ligar ou silenciar alerta sonoro">Som: ON</button>
            <form method="POST" action="${escapeHtml(basePath)}/chat-fixar">
              <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
              <input type="hidden" name="chat_token" value="${escapeHtml(selectedChat.token)}">
              <button class="button sm" type="submit" title="Fixar ou desafixar conversa">${selectedChat.pinned ? "📌 Fixada" : "📌 Fixar"}</button>
            </form>
            <a class="button sm" href="${escapeHtml(waShareUrl)}" target="_blank" rel="noreferrer noopener">Enviar link</a>
            <form method="POST" action="${escapeHtml(basePath)}/chat-limpar">
              <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
              <input type="hidden" name="chat_token" value="${escapeHtml(selectedChat.token)}">
              <button class="button sm" type="submit" title="Limpar histórico de mensagens">Limpar</button>
            </form>
            <form method="POST" action="${escapeHtml(basePath)}/encerrar-chat">
              <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
              <input type="hidden" name="chat_token" value="${escapeHtml(selectedChat.token)}">
              <button class="button sm danger" type="submit">Apagar</button>
            </form>
          </div>
        </div>

        <div class="chat-subbar">
          <details class="chat-info-drawer">
            <summary>👤 Perfil do contato & link direto</summary>
            <div class="contact-profile-card">
              ${renderAvatarHtml(roomTitle, peerAvatarUrl, "avatar-lg")}
              <div class="contact-profile-meta">
                <strong>${escapeHtml(roomTitle)}</strong>
                <span class="muted-small">${escapeHtml(peerBio)}</span>
                <span class="muted-small">${escapeHtml(presenceText)}</span>
                <div class="copy-line"><code>${escapeHtml(roomUrl)}</code></div>
              </div>
            </div>
          </details>
          <input class="chat-msg-search" type="search" placeholder="🔍 Buscar mensagens..." data-msg-search>
        </div>

        <div class="chat-messages" data-chat-messages data-msg-count="${selectedChat.messages.length}">
          ${renderChatMessagesHtml(selectedChat.messages, "admin", selectedChat.token, adminCtx, "", adminName)}
        </div>

        <div class="typing-indicator" data-typing-indicator hidden>
          <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>${escapeHtml(roomTitle)} digitando...</span>
        </div>

        <div class="quick-bar">
          ${quickRepliesHtml}
          <form class="inline-form" method="POST" action="${escapeHtml(basePath)}/chat-enviar-link">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <input type="hidden" name="chat_token" value="${escapeHtml(selectedChat.token)}">
            <button class="quick-chip quick-chip-accent" type="submit">+ Link pedido (2 min)</button>
          </form>
        </div>

        <div class="emoji-bar" aria-label="Emojis rápidos">
          ${emojiStripHtml}
        </div>

        <div class="reply-bar" data-reply-bar hidden>
          <div class="reply-bar-body">
            <strong data-reply-bar-author></strong>
            <span class="muted-small" data-reply-bar-preview></span>
          </div>
          <button class="button sm" type="button" data-reply-clear>× Cancelar</button>
        </div>

        <div class="photo-status" data-photo-status hidden>
          <span data-photo-label>Foto pronta (metadados removidos)</span>
          <button class="button sm" type="button" data-photo-clear>Remover foto</button>
        </div>

        <div class="photo-status voice-status" data-voice-status hidden>
          <span data-voice-label>Gravando áudio... 00:00</span>
          <div class="card-actions-inline">
            <button class="button sm" type="button" data-voice-cancel>Cancelar</button>
            <button class="button sm primary" type="button" data-voice-send>Enviar áudio</button>
          </div>
        </div>

        <form class="chat-composer" data-live-chat-form data-typing-endpoint="${escapeHtml(basePath)}/api/chat-typing" method="POST" action="${escapeHtml(basePath)}/chat-enviar">
          <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
          <input type="hidden" name="chat_token" value="${escapeHtml(selectedChat.token)}">
          <input type="hidden" name="image_data" value="" data-photo-input>
          <input type="hidden" name="audio_data" value="" data-audio-input>
          <input type="hidden" name="reply_to" value="" data-reply-input>
          <label class="photo-pick-btn" title="Enviar foto (metadados removidos automaticamente)">
            📷
            <input type="file" accept="image/png,image/jpeg,image/webp" data-photo-file hidden>
          </label>
          <button class="photo-pick-btn" type="button" data-voice-btn title="Gravar mensagem de voz">🎤</button>
          <input name="message" type="text" maxlength="500" autocomplete="off" placeholder="Digite uma mensagem...">
          <button class="button primary" type="submit">Enviar</button>
        </form>
      </div>`;
  }

  const body = `
    <div class="chat-shell">
      <aside class="chat-sidebar">
        <div class="chat-sidebar-head">
          <div class="chat-self-bar">
            ${renderAvatarHtml(adminName, adminAvatarUrl)}
            <div class="chat-self-info">
              <strong>${escapeHtml(adminName)}</strong>
              <span class="muted-small">${escapeHtml(adminBio)}</span>
            </div>
            <span class="count-pill" data-chat-sidebar-count>${chatsList.length}</span>
          </div>
        </div>

        ${
          process.env.CHAT_APP_URL
            ? `<div class="chat-search-wrap">
                <a class="button sm primary full" href="${escapeHtml(process.env.CHAT_APP_URL)}" target="_blank" rel="noreferrer noopener">💬 Abrir App Natal Chat (Independente)</a>
                <div class="copy-line mp-diag-line"><code>${escapeHtml(process.env.CHAT_APP_URL)}</code></div>
              </div>`
            : String(process.env.APP_MODE || "both").toLowerCase() !== "store"
              ? `<div class="chat-search-wrap">
                  <a class="button sm primary full" href="/messenger" target="_blank" rel="noreferrer">💬 Abrir App Natal Chat (Grupos & Perfis)</a>
                  <div class="copy-line mp-diag-line"><code>${escapeHtml(publicOrigin)}/messenger</code></div>
                </div>`
              : ""
        }

        <details class="chat-new-drawer">
          <summary>👤 Editar meu perfil (foto, nome e recado)</summary>
          <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/perfil-admin">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <input type="hidden" name="profile_photo" value="" data-prod-photo-input>
            <div class="form-row">
              <label for="adm_prof_name">Seu nome no chat e nas ligações</label>
              <input id="adm_prof_name" name="admin_profile_name" type="text" maxlength="60" value="${escapeHtml(adminName)}" required>
            </div>
            <div class="form-row">
              <label for="adm_prof_bio">Recado / Bio</label>
              <input id="adm_prof_bio" name="admin_profile_bio" type="text" maxlength="140" value="${escapeHtml(adminBio)}">
            </div>
            <div class="form-row">
              <label for="adm_prof_photo">Sua foto de perfil (sem EXIF)</label>
              <input id="adm_prof_photo" type="file" accept="image/jpeg,image/png,image/webp" data-prod-photo-file>
              <span class="muted-small" data-prod-photo-status></span>
            </div>
            ${adminAvatarUrl ? `<label class="check-pill"><input type="checkbox" name="remove_photo" value="1"><span>Remover foto atual</span></label>` : ""}
            <button class="button sm primary full" type="submit">Salvar meu perfil</button>
          </form>
        </details>

        <details class="chat-new-drawer">
          <summary>+ Nova conversa</summary>
          <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/criar-chat">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <div class="form-row">
              <label for="chat_client">Nome do contato</label>
              <input id="chat_client" name="client_name" type="text" maxlength="60" placeholder="Ex.: Lucas" required>
            </div>
            <div class="form-row">
              <label for="chat_ttl">Disponibilidade</label>
              <select id="chat_ttl" name="ttl_minutes">
                <option value="0" selected>Permanente (sempre disponível)</option>
                <option value="60">1 hora</option>
                <option value="360">6 horas</option>
                <option value="1440">24 horas</option>
              </select>
            </div>
            <button class="button sm primary full" type="submit">Criar conversa</button>
          </form>
        </details>

        <div class="chat-search-wrap">
          <input class="chat-sidebar-search" type="search" placeholder="🔍 Buscar conversa..." data-chat-search>
        </div>

        <div class="chat-thread-list" data-chat-sidebar>
          ${sidebarHtml}
        </div>
      </aside>

      <section class="chat-main">
        ${mainChatHtml}
      </section>
    </div>`;

  return renderAdminShell(adminToken, adminSession, "chat", counts, body, flash, {
    "live-chat-token": selectedChat ? selectedChat.token : "",
  });
}

function renderCustomerChatPage(room, errorMsg = "", settingsObj = null, adminAvatarUrl = "") {
  const roomPath = `/chat/${room.token}`;
  const adminName = (settingsObj && settingsObj.adminProfileName) || "Atendimento · App Natal";
  const adminBio = (settingsObj && settingsObj.adminProfileBio) || "Disponível para pedidos, dúvidas e ligações.";
  const clientName = room.clientName || "Cliente";
  const clientBio = room.clientBio || "Olá! Estou usando o App Natal";
  const clientAvatarUrl = room.clientPhotoObj ? `/img/profile/chat/${room.token}` : "";
  const errorBanner = errorMsg
    ? `<div class="alert alert-error" role="alert">${escapeHtml(errorMsg)}</div>`
    : "";
  const adminOnline = Date.now() - (room.lastAdminSeenAt || 0) < 20000;
  const adminPresenceText = adminOnline ? "● Online agora" : formatLastSeenUtc(room.lastAdminSeenAt);
  const availText = room.expiresAt === null ? "Sempre disponível" : formatRemaining(room.expiresAt - Date.now());
  const emojiStripHtml = ["😀", "😂", "😍", "🔥", "🙏", "❤️", "👍", "🎉", "✅", "🎄"]
    .map((em) => `<button class="emoji-chip" type="button" data-emoji-insert="${em}">${em}</button>`)
    .join("");

  return renderLayout(
    `Chat · ${adminName}`,
    `<section class="panel chat-customer-panel">
      <div class="chat-window">
        <div class="chat-window-head">
          <div class="chat-peer">
            ${renderAvatarHtml(adminName, adminAvatarUrl)}
            <div>
              <strong>${escapeHtml(adminName)}</strong>
              <div class="chat-peer-sub">
                <span class="peer-presence${adminOnline ? " online" : ""}" data-peer-presence>${escapeHtml(adminPresenceText)}</span> ·
                ${room.orderCode ? `<code>${escapeHtml(room.orderCode)}</code> · ` : ""}
                <span class="muted-small" data-chat-remaining>${escapeHtml(availText)}</span>
              </div>
            </div>
          </div>
          <div class="card-actions-inline">
            <button class="button sm primary" type="button" data-call-start="audio" data-call-token="${escapeHtml(room.token)}" data-call-peer="${escapeHtml(adminName)}" data-call-avatar="${escapeHtml(adminAvatarUrl)}" title="Ligação de voz">📞 Voz</button>
            <button class="button sm primary" type="button" data-call-start="video" data-call-token="${escapeHtml(room.token)}" data-call-peer="${escapeHtml(adminName)}" data-call-avatar="${escapeHtml(adminAvatarUrl)}" title="Chamada de vídeo em tela cheia">📹 Vídeo</button>
            <button class="button sm" type="button" data-sound-toggle aria-pressed="true">Som: ON</button>
          </div>
        </div>

        <div class="chat-subbar">
          <details class="chat-info-drawer">
            <summary>👤 Meu perfil (${escapeHtml(clientName)}) & Info</summary>
            <div class="profile-split">
              <div class="contact-profile-card">
                ${renderAvatarHtml(adminName, adminAvatarUrl, "avatar-lg")}
                <div class="contact-profile-meta">
                  <strong>${escapeHtml(adminName)}</strong>
                  <span class="muted-small">${escapeHtml(adminBio)}</span>
                </div>
              </div>
              <form class="order-form compact-form" method="POST" action="${escapeHtml(roomPath)}/perfil">
                <input type="hidden" name="csrf" value="${escapeHtml(room.clientCsrf)}">
                <input type="hidden" name="profile_photo" value="" data-prod-photo-input>
                <div class="inline-pair">
                  <div class="form-row">
                    <label for="cli_prof_name">Seu nome</label>
                    <input id="cli_prof_name" name="profile_name" type="text" maxlength="60" value="${escapeHtml(clientName)}" required>
                  </div>
                  <div class="form-row">
                    <label for="cli_prof_bio">Seu recado</label>
                    <input id="cli_prof_bio" name="profile_bio" type="text" maxlength="140" value="${escapeHtml(clientBio)}">
                  </div>
                </div>
                <div class="form-row">
                  <label for="cli_prof_photo">Sua foto de perfil (aparece quando você mandar mensagem ou ligar)</label>
                  <input id="cli_prof_photo" type="file" accept="image/jpeg,image/png,image/webp" data-prod-photo-file>
                  <span class="muted-small" data-prod-photo-status></span>
                </div>
                ${clientAvatarUrl ? `<label class="check-pill"><input type="checkbox" name="remove_photo" value="1"><span>Remover minha foto atual</span></label>` : ""}
                <button class="button sm primary" type="submit">Salvar meu perfil</button>
              </form>
            </div>
          </details>
          <input class="chat-msg-search" type="search" placeholder="🔍 Buscar mensagens..." data-msg-search>
        </div>

        ${errorBanner}

        <div class="chat-messages" data-chat-messages data-msg-count="${room.messages.length}">
          ${renderChatMessagesHtml(room.messages, "client", room.token, null, room.clientCsrf, adminName)}
        </div>

        <div class="typing-indicator" data-typing-indicator hidden>
          <span class="typing-dots" aria-hidden="true"><span></span><span></span><span></span></span>
          <span>${escapeHtml(adminName)} digitando...</span>
        </div>

        <div class="emoji-bar" aria-label="Emojis rápidos">
          ${emojiStripHtml}
        </div>

        <div class="reply-bar" data-reply-bar hidden>
          <div class="reply-bar-body">
            <strong data-reply-bar-author></strong>
            <span class="muted-small" data-reply-bar-preview></span>
          </div>
          <button class="button sm" type="button" data-reply-clear>× Cancelar</button>
        </div>

        <div class="photo-status" data-photo-status hidden>
          <span data-photo-label>Foto pronta (metadados removidos)</span>
          <button class="button sm" type="button" data-photo-clear>Remover foto</button>
        </div>

        <div class="photo-status voice-status" data-voice-status hidden>
          <span data-voice-label>Gravando áudio... 00:00</span>
          <div class="card-actions-inline">
            <button class="button sm" type="button" data-voice-cancel>Cancelar</button>
            <button class="button sm primary" type="button" data-voice-send>Enviar áudio</button>
          </div>
        </div>

        <form class="chat-composer" data-live-chat-form data-typing-endpoint="${escapeHtml(roomPath)}/api/typing" method="POST" action="${escapeHtml(roomPath)}">
          <input type="hidden" name="csrf" value="${escapeHtml(room.clientCsrf)}">
          <input type="hidden" name="image_data" value="" data-photo-input>
          <input type="hidden" name="audio_data" value="" data-audio-input>
          <input type="hidden" name="reply_to" value="" data-reply-input>
          <label class="photo-pick-btn" title="Enviar foto (metadados removidos automaticamente)">
            📷
            <input type="file" accept="image/png,image/jpeg,image/webp" data-photo-file hidden>
          </label>
          <button class="photo-pick-btn" type="button" data-voice-btn title="Gravar mensagem de voz">🎤</button>
          <input name="message" type="text" maxlength="500" autocomplete="off" placeholder="Escreva sua mensagem...">
          <button class="button primary" type="submit">Enviar</button>
        </form>
      </div>
    </section>${renderCallOverlayHtml()}`,
    {
      liveConfig: {
        "live-mode": "client-chat",
        "live-endpoint": `${roomPath}/api/messages`,
        "live-sse": `${roomPath}/events`,
        "live-call-signal": `${roomPath}/call/signal`,
        "live-csrf": room.clientCsrf,
        "live-chat-token": room.token,
      },
    }
  );
}

function renderChatExpiredPage() {
  return renderLayout(
    "Conversa Encerrada",
    `<section class="panel panel-narrow status-card">
      <div class="status-icon expired" aria-hidden="true">×</div>
      <h1>Conversa encerrada</h1>
      <p>
        Esta sala de chat expirou ou foi encerrada e todas as mensagens foram apagadas da memória.
      </p>
    </section>`,
    { centered: true }
  );
}

function renderAdminLinksPage(
  adminToken,
  adminSession,
  counts,
  activeLinksList,
  ordersList,
  settingsObj,
  publicOrigin,
  lastCreatedToken = "",
  flash = null
) {
  const basePath = `/admin/${adminToken}`;
  const totalRevenue = ordersList.reduce((acc, o) => acc + Number(o.total || 0), 0);

  const newestLink = lastCreatedToken
    ? activeLinksList.find((item) => item.token === lastCreatedToken)
    : null;

  const newLinkBanner = newestLink
    ? (() => {
        const newestUrl = `${publicOrigin}/pedido/${newestLink.token}`;
        const inviteText = buildInviteMessage(
          newestLink.label,
          newestUrl,
          newestLink.ttlMinutes,
          newestLink.inviteTemplate,
          settingsObj
        );
        const waUrl = buildWhatsAppUrl(inviteText, newestLink.phone);
        const waBtnLabel = newestLink.phone ? "Enviar direto no WhatsApp" : "Escolher contato no WhatsApp";
        return `<div class="alert alert-success">
        <strong>Convite pronto para copiar e enviar (expira em ${formatRemaining(newestLink.expiresAt - Date.now())}):</strong>
        <pre class="invite-box">${escapeHtml(inviteText)}</pre>
        <div class="copy-line">
          <code>${escapeHtml(newestUrl)}</code>
        </div>
        <div class="card-actions">
          <a class="button sm primary" href="${escapeHtml(waUrl)}" target="_blank" rel="noreferrer noopener">${waBtnLabel}</a>
          <a class="button sm" href="/pedido/${escapeHtml(newestLink.token)}" target="_blank" rel="noreferrer">Testar link</a>
        </div>
      </div>`;
      })()
    : "";

  const linksHtml = renderActiveLinksCardsHtml(adminToken, adminSession, activeLinksList, settingsObj, publicOrigin);

  const body = `
    <section class="stats-grid" aria-label="Resumo">
      <div class="stat-card">
        <span class="stat-label">Links ativos</span>
        <span class="stat-value accent" data-stat="links">${activeLinksList.length}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Encomendas em RAM</span>
        <span class="stat-value" data-stat="orders">${ordersList.length}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Faturamento em RAM</span>
        <span class="stat-value accent" data-stat="revenue">${escapeHtml(formatBrl(totalRevenue))}</span>
      </div>
    </section>

    <section class="panel">
      <h1>Gerar link de encomenda</h1>
      <p class="lead-small">
        Defina o prazo e gere um link exclusivo de uso único. Ele se apaga sozinho ao vencer o tempo ou após o envio.
      </p>

      ${newLinkBanner}

      <form class="generator-form-wrap" method="POST" action="${escapeHtml(basePath)}/gerar-link">
        <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
        <div class="generator-form generator-form-custom">
          <div class="form-row">
            <label for="ttl_minutes">Tempo rápido</label>
            <select id="ttl_minutes" name="ttl_minutes">
              <option value="1">1 minuto</option>
              <option value="2" selected>2 minutos</option>
              <option value="5">5 minutos</option>
              <option value="10">10 minutos</option>
              <option value="15">15 minutos</option>
              <option value="30">30 minutos</option>
            </select>
          </div>
          <div class="form-row">
            <label for="custom_minutes">Ou min. (1–180)</label>
            <input id="custom_minutes" name="custom_minutes" type="number" min="1" max="180" placeholder="Opcional">
          </div>
          <div class="form-row">
            <label for="link_label">Nome do cliente (para o convite)</label>
            <input id="link_label" name="link_label" type="text" maxlength="60" placeholder="Ex.: João">
          </div>
          <button class="button primary" type="submit">Gerar convite e link</button>
        </div>

        <details class="invite-editor">
          <summary>Opções do convite (número WhatsApp ou texto personalizado)</summary>
          <div class="order-form compact-form">
            <div class="form-row">
              <label for="client_phone">WhatsApp do cliente (opcional — deixe em branco para escolher o contato)</label>
              <input id="client_phone" name="client_phone" type="text" maxlength="20" placeholder="Ex.: 11999999999">
            </div>
            <div class="form-row">
              <label for="invite_template">Texto do convite — use <code>{nome}</code>, <code>{link}</code> e <code>{tempo}</code></label>
              <textarea id="invite_template" name="invite_template" rows="4" maxlength="500">${escapeHtml(settingsObj.defaultInviteTemplate)}</textarea>
            </div>
          </div>
        </details>
      </form>
    </section>

    <section class="panel">
      <div class="panel-head">
        <div class="section-heading">
          <h2>Links ativos</h2>
          <span class="count-pill" data-active-links-count>${activeLinksList.length}</span>
        </div>
      </div>
      <div class="stack-list" data-active-links-list>
        ${linksHtml}
      </div>
    </section>`;

  return renderAdminShell(
    adminToken,
    adminSession,
    "links",
    counts,
    body,
    flash
  );
}

function renderAdminOrdersPage(
  adminToken,
  adminSession,
  counts,
  ordersList,
  flash = null,
  statusFilter = "",
  searchQuery = ""
) {
  const basePath = `/admin/${adminToken}`;
  const ordersHref = `${basePath}/encomendas`;
  const totalRevenue = ordersList.reduce((acc, o) => acc + Number(o.total || 0), 0);
  const paidRevenue = ordersList
    .filter((o) => o.paymentStatus === "Pago")
    .reduce((acc, o) => acc + Number(o.total || 0), 0);
  const newCount = ordersList.filter((o) => o.status === "Novo").length;
  const qNorm = searchQuery.toLowerCase();

  const filteredOrders = ordersList.filter((o) => {
    if (statusFilter && o.status !== statusFilter) return false;
    if (!qNorm) return true;
    const haystack = [
      o.code,
      o.linkLabel,
      o.deliveryAddress,
      o.notes,
      o.couponCode,
      formatOrderItemsInline(o),
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return haystack.includes(qNorm);
  });

  // Ranking de produtos mais pedidos em RAM
  const rankingMap = new Map();
  for (const order of ordersList) {
    for (const it of order.items || []) {
      const prev = rankingMap.get(it.name) || { name: it.name, qty: 0, revenue: 0 };
      prev.qty += Number(it.quantity || 0);
      prev.revenue += Number(it.lineTotal || 0);
      rankingMap.set(it.name, prev);
    }
  }
  const topItems = [...rankingMap.values()].sort((a, b) => b.qty - a.qty || b.revenue - a.revenue).slice(0, 5);

  const rankingHtml =
    topItems.length > 0
      ? `<section class="panel">
          <div class="panel-head">
            <h2>Mais pedidos (em RAM)</h2>
          </div>
          <div class="ranking-list">
            ${topItems
              .map(
                (item, idx) => `
              <div class="ranking-row">
                <span class="ranking-pos">#${idx + 1}</span>
                <strong class="ranking-name">${escapeHtml(item.name)}</strong>
                <span class="badge badge-neutral">${escapeHtml(item.qty)} un.</span>
                <span class="price">${escapeHtml(formatBrl(item.revenue))}</span>
              </div>`
              )
              .join("")}
          </div>
        </section>`
      : "";

  const qSuffix = searchQuery ? `&q=${encodeURIComponent(searchQuery)}` : "";
  const allHref = searchQuery ? `${ordersHref}?q=${encodeURIComponent(searchQuery)}` : ordersHref;

  const statusFilterHtml = `
    <div class="filter-bar" role="navigation" aria-label="Filtrar encomendas por status">
      <a class="filter-pill${!statusFilter ? " active" : ""}" href="${escapeHtml(allHref)}">Todos (${ordersList.length})</a>
      ${ORDER_STATUSES.map((st) => {
        const count = ordersList.filter((o) => o.status === st).length;
        const activeClass = statusFilter === st ? " active" : "";
        return `<a class="filter-pill${activeClass}" href="${escapeHtml(ordersHref)}?status=${encodeURIComponent(st)}${qSuffix}">${escapeHtml(st)} (${count})</a>`;
      }).join("")}
    </div>`;

  const searchFormHtml = `
    <form class="search-form" method="GET" action="${escapeHtml(ordersHref)}">
      ${statusFilter ? `<input type="hidden" name="status" value="${escapeHtml(statusFilter)}">` : ""}
      <input name="q" type="search" maxlength="80" value="${escapeHtml(searchQuery)}" placeholder="Buscar por código, cliente, produto ou endereço...">
      <button class="button sm" type="submit">Buscar</button>
      ${searchQuery ? `<a class="button sm" href="${escapeHtml(statusFilter ? `${ordersHref}?status=${encodeURIComponent(statusFilter)}` : ordersHref)}">Limpar</a>` : ""}
    </form>`;

  const avgTicket = ordersList.length > 0 ? totalRevenue / ordersList.length : 0;
  const dashboardHtml = renderOrdersFinancialDashboardHtml(ordersList);
  const ordersHtml = renderOrdersCardsHtml(adminToken, adminSession, filteredOrders, Boolean(statusFilter || searchQuery));

  const orderHeaderActions = `
    <div class="card-actions-inline">
      ${ordersList.length > 0 ? `<a class="button sm primary" href="${escapeHtml(basePath)}/exportar-csv">Exportar Excel (.csv)</a>` : ""}
      ${ordersList.length > 0 ? `<a class="button sm" href="${escapeHtml(basePath)}/exportar-pedidos">Relatório (.txt)</a>` : ""}
      ${
        ordersList.length > 0
          ? `<form method="POST" action="${escapeHtml(basePath)}/limpar-pedidos">
              <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
              <button class="button sm danger" type="submit">Limpar todas</button>
            </form>`
          : ""
      }
    </div>`;

  const body = `
    <section class="stats-grid stats-grid-5" aria-label="Resumo das encomendas">
      <div class="stat-card">
        <span class="stat-label">Total de encomendas</span>
        <span class="stat-value" data-stat="orders">${ordersList.length}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Novas pendentes</span>
        <span class="stat-value accent" data-stat="newOrders">${newCount}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Ticket médio</span>
        <span class="stat-value" data-stat="avgTicket">${escapeHtml(formatBrl(avgTicket))}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Já recebido (Pago)</span>
        <span class="stat-value accent" data-stat="paidRevenue">${escapeHtml(formatBrl(paidRevenue))}</span>
      </div>
      <div class="stat-card">
        <span class="stat-label">Faturamento total</span>
        <span class="stat-value" data-stat="revenue">${escapeHtml(formatBrl(totalRevenue))}</span>
      </div>
    </section>

    <div data-orders-dashboard-wrap>${dashboardHtml}</div>

    ${rankingHtml}

    <section class="panel">
      <div class="panel-head">
        <div class="section-heading">
          <h1>Encomendas recebidas</h1>
          <span class="count-pill" data-orders-filtered-count>${filteredOrders.length}</span>
        </div>
        ${orderHeaderActions}
      </div>
      ${searchFormHtml}
      ${statusFilterHtml}
      <div class="stack-list" data-orders-list>
        ${ordersHtml}
      </div>
    </section>`;

  return renderAdminShell(
    adminToken,
    adminSession,
    "encomendas",
    counts,
    body,
    flash,
    {
      "live-orders-count": String(ordersList.length),
      "live-status-filter": statusFilter,
      "live-search-query": searchQuery,
    }
  );
}

function renderAdminProductsPage(
  adminToken,
  adminSession,
  counts,
  catalogList,
  flash = null
) {
  const basePath = `/admin/${adminToken}`;

  const catalogAdminHtml =
    catalogList.length === 0
      ? `<div class="empty-state">Nenhum produto cadastrado. Adicione pelo menos 1 produto ao lado.</div>`
      : catalogList
          .map((item) => {
            const variantsText = Array.isArray(item.variants) ? item.variants.join(", ") : "";
            const addonsText = formatProductAddonsText(item.addons || []);
            const hasStock = typeof item.stock === "number" && item.stock >= 0;
            const stockBadge = hasStock
              ? item.stock === 0
                ? `<span class="badge badge-amber">Estoque: 0</span>`
                : `<span class="badge badge-neutral">Estoque: ${item.stock}</span>`
              : "";
            const catBadge = item.category ? `<span class="badge badge-blue">${escapeHtml(item.category)}</span>` : "";
            const variantsPills =
              Array.isArray(item.variants) && item.variants.length > 0
                ? `<div class="variant-tags inline-tags">${item.variants.map((v) => `<span class="variant-tag">${escapeHtml(v)}</span>`).join("")}</div>`
                : "";
            const isPaused = Boolean(item.paused || (hasStock && item.stock === 0));
            const thumbHtml = item.imageData
              ? `<img class="prod-thumb" src="/img/prod/${escapeHtml(item.id)}" alt="${escapeHtml(item.name)}" width="56" height="56">`
              : "";
            return `
            <article class="item-card${isPaused ? " item-card-paused" : ""}">
              <div class="item-card-head">
                <div class="prod-head-left">
                  ${thumbHtml}
                  <div>
                    <strong>${escapeHtml(item.name)}</strong>
                    ${catBadge}
                    ${stockBadge}
                    ${isPaused ? `<span class="badge badge-amber">Esgotado / Pausado</span>` : `<span class="badge">Ativo</span>`}
                  </div>
                </div>
                <span class="price">${escapeHtml(item.price)}</span>
              </div>
              <p class="muted-small">${escapeHtml(item.description || "Sem descrição")}</p>
              ${variantsPills}
              <details class="inline-editor">
                <summary>Editar produto, estoque, adicionais e foto</summary>
                <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/editar-produto">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <input type="hidden" name="product_id" value="${escapeHtml(item.id)}">
                  <input type="hidden" name="image_data" value="" data-prod-photo-input>
                  <div class="inline-pair">
                    <div class="form-row">
                      <label>Nome</label>
                      <input name="name" type="text" maxlength="80" value="${escapeHtml(item.name)}" required>
                    </div>
                    <div class="form-row">
                      <label>Preço (R$)</label>
                      <input name="price" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(parsePriceNumber(item)))}" required>
                    </div>
                  </div>
                  <div class="inline-pair">
                    <div class="form-row">
                      <label>Categoria (ex.: Doces, Bebidas)</label>
                      <input name="category" type="text" maxlength="32" value="${escapeHtml(item.category || "")}" placeholder="Ex.: Destaque">
                    </div>
                    <div class="form-row">
                      <label>Estoque (vazio = ilimitado)</label>
                      <input name="stock" type="number" min="0" max="9999" value="${hasStock ? escapeHtml(String(item.stock)) : ""}" placeholder="Ilimitado">
                    </div>
                  </div>
                  <div class="form-row">
                    <label>Descrição</label>
                    <input name="description" type="text" maxlength="180" value="${escapeHtml(item.description || "")}">
                  </div>
                  <div class="form-row">
                    <label>Variações (separadas por vírgula)</label>
                    <input name="variants" type="text" maxlength="180" value="${escapeHtml(variantsText)}" placeholder="Ex.: P, M, G">
                  </div>
                  <div class="form-row">
                    <label>Adicionais pagos (1 por linha: <code>Nome = valor</code>)</label>
                    <textarea name="addons_text" rows="3" maxlength="800" placeholder="Embalagem presente = 5,00&#10;Extra recheio = 4,00">${escapeHtml(addonsText)}</textarea>
                  </div>
                  <div class="form-row">
                    <label>Foto do produto (opcional · metadados EXIF removidos automaticamente)</label>
                    <input type="file" accept="image/jpeg,image/png,image/webp" data-prod-photo-file>
                    <span class="muted-small" data-prod-photo-status></span>
                  </div>
                  ${
                    item.imageData
                      ? `<label class="check-pill"><input type="checkbox" name="remove_photo" value="1"><span>Remover foto atual</span></label>`
                      : ""
                  }
                  <button class="button sm primary" type="submit">Salvar alterações</button>
                </form>
              </details>
              <div class="card-actions-inline">
                <form method="POST" action="${escapeHtml(basePath)}/pausar-produto">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <input type="hidden" name="product_id" value="${escapeHtml(item.id)}">
                  <button class="button sm ${isPaused ? "primary" : ""}" type="submit">${isPaused ? "Reativar produto" : "Pausar (Esgotado)"}</button>
                </form>
                <form method="POST" action="${escapeHtml(basePath)}/remover-produto">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <input type="hidden" name="product_id" value="${escapeHtml(item.id)}">
                  <button class="button sm danger" type="submit">Remover</button>
                </form>
              </div>
            </article>`;
          })
          .join("");

  const body = `
    <div class="admin-columns admin-columns-top">
      <section class="panel">
        <div class="panel-head">
          <div class="section-heading">
            <h1>Catálogo de produtos</h1>
            <span class="count-pill">${catalogList.length}</span>
          </div>
          <a class="button sm" href="${escapeHtml(basePath)}/exportar-catalogo">Baixar backup (.json)</a>
        </div>
        <div class="stack-list">
          ${catalogAdminHtml}
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>Adicionar produto</h2>
        </div>
        <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/adicionar-produto">
          <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
          <input type="hidden" name="image_data" value="" data-prod-photo-input>
          <div class="inline-pair">
            <div class="form-row">
              <label for="prod_name">Nome do produto</label>
              <input id="prod_name" name="name" type="text" maxlength="80" placeholder="Ex.: Kit Especial" required>
            </div>
            <div class="form-row">
              <label for="prod_price">Preço (R$)</label>
              <input id="prod_price" name="price" type="text" maxlength="15" placeholder="49,90" required>
            </div>
          </div>
          <div class="inline-pair">
            <div class="form-row">
              <label for="prod_cat">Categoria (opcional)</label>
              <input id="prod_cat" name="category" type="text" maxlength="32" placeholder="Ex.: Doces, Bebidas, Combos">
            </div>
            <div class="form-row">
              <label for="prod_stock">Estoque (vazio = ilimitado)</label>
              <input id="prod_stock" name="stock" type="number" min="0" max="9999" placeholder="Ilimitado">
            </div>
          </div>
          <div class="form-row">
            <label for="prod_desc">Descrição curta</label>
            <input id="prod_desc" name="description" type="text" maxlength="180" placeholder="Detalhes rápidos do produto...">
          </div>
          <div class="form-row">
            <label for="prod_variants">Variações (opcional, separadas por vírgula)</label>
            <input id="prod_variants" name="variants" type="text" maxlength="180" placeholder="Ex.: P, M, G">
          </div>
          <div class="form-row">
            <label for="prod_addons">Adicionais pagos (opcional · 1 por linha: <code>Nome = valor</code>)</label>
            <textarea id="prod_addons" name="addons_text" rows="3" maxlength="800" placeholder="Embalagem presente = 5,00&#10;Extra recheio = 4,00"></textarea>
          </div>
          <div class="form-row">
            <label for="prod_photo">Foto do produto (opcional · sem EXIF)</label>
            <input id="prod_photo" type="file" accept="image/jpeg,image/png,image/webp" data-prod-photo-file>
            <span class="muted-small" data-prod-photo-status></span>
          </div>
          <button class="button primary" type="submit">Adicionar ao catálogo</button>
        </form>

        <hr class="panel-divider">

        <details class="invite-editor">
          <summary>Restaurar catálogo de um backup (.json)</summary>
          <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/importar-catalogo">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <div class="form-row">
              <label for="catalog_json">Cole o conteúdo do arquivo <code>catalog-backup.json</code></label>
              <textarea id="catalog_json" name="catalog_json" rows="6" maxlength="24000" placeholder='[{"name":"Item","price":"R$ 50,00","priceValue":50,"description":"...","variants":["P","M"]}]' required></textarea>
            </div>
            <button class="button sm primary" type="submit">Restaurar catálogo</button>
          </form>
        </details>
      </section>
    </div>`;

  return renderAdminShell(
    adminToken,
    adminSession,
    "produtos",
    counts,
    body,
    flash
  );
}

function renderAdminCouponsPage(
  adminToken,
  adminSession,
  counts,
  couponsList,
  flash = null
) {
  const basePath = `/admin/${adminToken}`;

  const couponsHtml =
    couponsList.length === 0
      ? `<div class="empty-state">Nenhum cupom cadastrado. Crie um cupom ao lado (ex.: NATAL10).</div>`
      : couponsList
          .map((c) => {
            const valueLabel = c.type === "fixed" ? formatBrl(c.value) : `${c.value}%`;
            const limitLabel = c.maxUses > 0 ? `${c.usedCount || 0} / ${c.maxUses} usos` : `${c.usedCount || 0} usos (ilimitado)`;
            const exhausted = c.maxUses > 0 && (c.usedCount || 0) >= c.maxUses;
            return `
            <article class="item-card">
              <div class="item-card-head">
                <div class="section-heading">
                  <code>${escapeHtml(c.code)}</code>
                  <span class="badge ${exhausted ? "badge-neutral" : ""}">${exhausted ? "Esgotado" : `-${escapeHtml(valueLabel)}`}</span>
                </div>
                <span class="muted-small">${escapeHtml(limitLabel)}</span>
              </div>
              <div class="card-actions">
                <form method="POST" action="${escapeHtml(basePath)}/remover-cupom">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <input type="hidden" name="coupon_code" value="${escapeHtml(c.code)}">
                  <button class="button sm danger" type="submit">Remover cupom</button>
                </form>
              </div>
            </article>`;
          })
          .join("");

  const body = `
    <div class="admin-columns admin-columns-top">
      <section class="panel">
        <div class="panel-head">
          <div class="section-heading">
            <h1>Cupons de desconto</h1>
            <span class="count-pill">${couponsList.length}</span>
          </div>
        </div>
        <div class="stack-list">
          ${couponsHtml}
        </div>
      </section>

      <section class="panel">
        <div class="panel-head">
          <h2>Criar novo cupom</h2>
        </div>
        <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/adicionar-cupom">
          <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
          <div class="form-row">
            <label for="coupon_code">Código do cupom (letras e números)</label>
            <input id="coupon_code" name="code" type="text" maxlength="24" placeholder="Ex.: VIP15" required>
          </div>
          <div class="inline-pair">
            <div class="form-row">
              <label for="coupon_type">Tipo de desconto</label>
              <select id="coupon_type" name="type">
                <option value="percent">Porcentagem (%)</option>
                <option value="fixed">Valor fixo (R$)</option>
              </select>
            </div>
            <div class="form-row">
              <label for="coupon_value">Valor</label>
              <input id="coupon_value" name="value" type="text" maxlength="10" placeholder="10 ou 20,00" required>
            </div>
          </div>
          <div class="form-row">
            <label for="coupon_max">Limite de usos (0 = ilimitado)</label>
            <input id="coupon_max" name="max_uses" type="number" min="0" max="10000" value="0">
          </div>
          <button class="button primary" type="submit">Criar cupom</button>
        </form>
      </section>
    </div>`;

  return renderAdminShell(
    adminToken,
    adminSession,
    "cupons",
    counts,
    body,
    flash
  );
}

function renderAdminConfigPage(
  adminToken,
  adminSession,
  counts,
  settingsObj,
  mpEnabled = false,
  publicOrigin = "",
  flash = null,
  mpDiagnostic = null,
  extraMeta = {}
) {
  const basePath = `/admin/${adminToken}`;
  const webhookUrl = publicOrigin ? `${publicOrigin}/webhook/mercadopago` : "/webhook/mercadopago";
  const tokenWarn = mpDiagnostic?.tokenWarning || "";
  const lastErr = mpDiagnostic?.lastError || "";
  const lastOk = mpDiagnostic?.lastOkText || "";
  const vapidPublicKey = extraMeta.vapidPublicKey || "";
  const pushCount = Number(extraMeta.pushCount || 0);
  const dbStatus = extraMeta.dbStatus || { enabled: false, lastError: "", lastSyncUtc: "" };

  const mpStatusCard = mpEnabled
    ? `<div class="alert ${tokenWarn || lastErr ? "alert-error" : "alert-success"}">
        <strong>Mercado Pago Pix Automático: ${tokenWarn ? "ATENÇÃO NO TOKEN" : lastErr ? "ATIVO COM ALERTA" : "ATIVO"}</strong>
        <div class="muted-small">Pagamentos aprovados liberam a encomenda automaticamente. URL do Webhook:</div>
        <div class="copy-line"><code>${escapeHtml(webhookUrl)}</code></div>
        ${tokenWarn ? `<div class="muted-small mp-diag-line"><strong>Problema detectado no token:</strong> ${escapeHtml(tokenWarn)}</div>` : ""}
        ${lastErr ? `<div class="muted-small mp-diag-line"><strong>Último erro do Mercado Pago:</strong> ${escapeHtml(lastErr)}</div>` : ""}
        ${lastOk && !lastErr ? `<div class="muted-small mp-diag-line">${escapeHtml(lastOk)}</div>` : ""}
        <form method="POST" action="${escapeHtml(basePath)}/testar-mp" class="mp-test-form">
          <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
          <button class="button sm primary" type="submit">Testar conexão e Pix agora</button>
        </form>
      </div>`
    : `<div class="alert alert-info">
        <strong>Mercado Pago Pix Automático: não configurado</strong>
        <div class="muted-small">Para liberação automática de pedidos no Pix, adicione a variável <code>MP_ACCESS_TOKEN</code> no Render e configure o Webhook em:</div>
        <div class="copy-line"><code>${escapeHtml(webhookUrl)}</code></div>
      </div>`;

  const pushCard = `
      <div class="pwa-card" data-push-card data-vapid-key="${escapeHtml(vapidPublicKey)}" data-push-subscribe-url="${escapeHtml(basePath)}/push-inscrever" data-push-csrf="${escapeHtml(adminSession.csrf)}">
        <div class="pwa-card-head">
          <div>
            <strong>Notificações Push na tela bloqueada (iPhone, Android e PC)</strong>
            <div class="muted-small">Receba alerta imediato quando chegar novo pedido, Pix pago ou mensagem no chat, mesmo com o app fechado.</div>
          </div>
          <span class="badge" data-push-status>${pushCount > 0 ? `${pushCount} aparelho(s) ativo(s)` : "Inativo"}</span>
        </div>
        <p class="muted-small pwa-guide-text" data-push-guide>
          No iPhone, abra o App Natal pelo ícone da Tela de Início (Safari PWA) e toque em Ativar notificações abaixo.
        </p>
        <div class="pwa-actions">
          <button class="button sm primary" type="button" data-push-enable>Ativar notificações neste aparelho</button>
          ${
            pushCount > 0
              ? `<form class="inline-form" method="POST" action="${escapeHtml(basePath)}/push-testar">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <button class="button sm" type="submit">Enviar notificação de teste</button>
                </form>`
              : ""
          }
        </div>
      </div>`;

  const dbCard = dbStatus.enabled
    ? `<div class="alert ${dbStatus.lastError ? "alert-error" : "alert-success"}">
        <strong>Banco de Dados Permanente (Upstash): ATIVO</strong>
        <div class="muted-small">Catálogo, configurações, cupons, encomendas e notificações Push são salvos na nuvem automaticamente e sobrevivem a reinícios do Render.${dbStatus.lastSyncUtc ? ` Última sincronização: ${escapeHtml(dbStatus.lastSyncUtc)}.` : ""}</div>
        ${dbStatus.lastError ? `<div class="muted-small mp-diag-line"><strong>Alerta do banco:</strong> ${escapeHtml(dbStatus.lastError)}</div>` : ""}
        <div class="pwa-actions mp-test-form">
          <form class="inline-form" method="POST" action="${escapeHtml(basePath)}/testar-banco">
            <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
            <button class="button sm primary" type="submit">Testar banco agora</button>
          </form>
          <a class="button sm" href="${escapeHtml(basePath)}/exportar-backup">Baixar backup completo (.json)</a>
        </div>
      </div>`
    : `<div class="alert alert-info">
        <strong>Banco de Dados Permanente: modo local/RAM</strong>
        <div class="muted-small">Para nunca perder catálogo, configurações, cupons ou pedidos quando o Render gratuito reiniciar, crie um banco grátis em <code>upstash.com</code> e adicione no Render as variáveis <code>UPSTASH_REDIS_REST_URL</code> e <code>UPSTASH_REDIS_REST_TOKEN</code>.</div>
        ${dbStatus.lastError ? `<div class="muted-small mp-diag-line"><strong>Atenção:</strong> ${escapeHtml(dbStatus.lastError)}</div>` : ""}
        <div class="pwa-actions mp-test-form">
          <a class="button sm primary" href="${escapeHtml(basePath)}/exportar-backup">Baixar backup completo (.json)</a>
        </div>
      </div>`;

  const passkeysList = Array.isArray(extraMeta.passkeys) ? extraMeta.passkeys : [];
  const passkeysHtml =
    passkeysList.length > 0
      ? `<div class="stack-list faceid-list">
          ${passkeysList
            .map(
              (pk) => `<div class="faceid-device-row">
                <div>
                  <strong>📱 ${escapeHtml(pk.deviceName || "Aparelho cadastrado")}</strong>
                  <div class="muted-small">Ativado em ${escapeHtml(pk.createdUtc || "")}${pk.lastUsedUtc ? ` · Último uso: ${escapeHtml(pk.lastUsedUtc)}` : ""}</div>
                </div>
                <form method="POST" action="${escapeHtml(basePath)}/remover-faceid">
                  <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
                  <input type="hidden" name="cred_id" value="${escapeHtml(pk.id)}">
                  <button class="button sm danger" type="submit">Remover</button>
                </form>
              </div>`
            )
            .join("")}
        </div>`
      : `<p class="muted-small">Nenhum aparelho cadastrado ainda. Toque no botão abaixo no seu iPhone, Android, Mac ou Windows para entrar sem digitar senha.</p>`;

  const faceIdCard = `
    <div class="pwa-card" data-webauthn-card>
      <div class="pwa-card-head">
        <div>
          <strong>🔐 Login com Face ID / Biometria</strong>
          <div class="muted-small">Entre no painel Admin em 1 toque usando Face ID (iPhone/iPad), Touch ID, Digital ou Windows Hello (criptografia FIDO2/Passkey).</div>
        </div>
        <span class="badge ${passkeysList.length > 0 ? "" : "badge-neutral"}">${passkeysList.length > 0 ? `${passkeysList.length} ativo(s)` : "Inativo"}</span>
      </div>
      <div class="inline-pair faceid-reg-row">
        <input type="text" maxlength="40" placeholder="Nome deste aparelho (ex.: Meu iPhone)" data-webauthn-device-name>
        <button class="button sm primary" type="button" data-webauthn-register>🔓 Ativar Face ID neste aparelho</button>
      </div>
      <p class="muted-small faceid-msg" data-webauthn-register-msg hidden></p>
      ${passkeysHtml}
    </div>`;

  const body = `
    <section class="panel panel-medium">
      <h1>Configurações</h1>
      <p class="lead-small">
        Ajuste a taxa de entrega, o recebimento via Pix automático (Mercado Pago) e o modelo padrão das mensagens de convite.
      </p>

      ${faceIdCard}

      ${mpStatusCard}

      ${dbCard}

      ${pushCard}

      <div class="pwa-card" data-pwa-card>
        <div class="pwa-card-head">
          <div>
            <strong>Instalar App Natal em qualquer sistema</strong>
            <div class="muted-small">Funciona como aplicativo nativo no Android, iPhone/iPad, Windows, macOS e Linux — sempre atualizado automaticamente.</div>
          </div>
          <span class="badge" data-pwa-status>Verificando aparelho...</span>
        </div>
        <p class="muted-small pwa-guide-text" data-pwa-guide>
          No Android, Windows, Mac ou Linux (Chrome/Edge), clique no botão abaixo para instalar com 1 clique. No iPhone/iPad (Safari), toque em Compartilhar → Adicionar à Tela de Início.
        </p>
        <div class="pwa-actions">
          <button class="button sm primary" type="button" data-pwa-install hidden>Instalar App Natal agora</button>
        </div>
        <details class="pwa-details">
          <summary>Ver passo a passo por sistema operacional</summary>
          <ul class="pwa-os-list">
            <li><strong>Android (Chrome / Edge / Samsung Internet):</strong> clique em <em>Instalar App Natal agora</em> ou abra o menu <code>⋮</code> → <em>Instalar aplicativo</em>.</li>
            <li><strong>iPhone / iPad (Safari):</strong> abra <code>/admin</code> no Safari, toque em <strong>Compartilhar</strong> (ícone da seta para cima) → <strong>Adicionar à Tela de Início</strong> → <strong>Adicionar</strong>.</li>
            <li><strong>Windows / Linux (Chrome / Edge / Brave):</strong> clique em <em>Instalar App Natal agora</em> ou no ícone de instalar na barra de endereço.</li>
            <li><strong>macOS (Chrome / Edge / Safari):</strong> clique em <em>Instalar App Natal agora</em> (Chrome/Edge) ou no Safari em <strong>Arquivo → Adicionar ao Dock</strong>.</li>
          </ul>
        </details>
      </div>

      <form class="order-form" method="POST" action="${escapeHtml(basePath)}/salvar-config">
        <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">

        <h2>Funcionamento da Loja, Retirada e Cálculo Automático de Entrega</h2>
        <div class="checkbox-row">
          <label class="check-pill">
            <input type="checkbox" name="store_open" value="1" ${settingsObj.storeOpen !== false ? "checked" : ""}>
            <span>Loja aberta para receber encomendas</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" name="allow_delivery" value="1" ${settingsObj.allowDelivery !== false ? "checked" : ""}>
            <span>Aceitar Entrega</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" name="allow_pickup" value="1" ${settingsObj.allowPickup !== false ? "checked" : ""}>
            <span>Aceitar Retirada no local (taxa R$ 0,00)</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" name="allow_scheduling" value="1" ${settingsObj.allowScheduling !== false ? "checked" : ""}>
            <span>Permitir agendamento de horário</span>
          </label>
          <label class="check-pill">
            <input type="checkbox" name="schedule_enabled" value="1" ${settingsObj.scheduleEnabled ? "checked" : ""}>
            <span>Abrir/fechar automaticamente por horário</span>
          </label>
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_prep_time">Tempo estimado de preparo/entrega</label>
            <input id="cfg_prep_time" name="prep_time_text" type="text" maxlength="40" value="${escapeHtml(settingsObj.prepTimeText || "30–45 min")}" placeholder="Ex.: 30–45 min">
          </div>
          <div class="form-row">
            <label>Horário automático (Brasília)</label>
            <div class="inline-pair">
              <input name="open_time" type="time" value="${escapeHtml(settingsObj.openTime || "08:00")}" aria-label="Abre às">
              <input name="close_time" type="time" value="${escapeHtml(settingsObj.closeTime || "22:00")}" aria-label="Fecha às">
            </div>
          </div>
        </div>

        <div class="form-row">
          <label for="cfg_closed_msg">Mensagem exibida quando a loja estiver fechada</label>
          <input id="cfg_closed_msg" name="closed_message" type="text" maxlength="200" value="${escapeHtml(settingsObj.closedMessage || "Estamos temporariamente fechados no momento. Voltamos em breve!")}">
        </div>

        <div class="form-row">
          <label for="cfg_pickup_addr">Endereço / instruções para Retirada no local (exibido quando o cliente escolher Retirada)</label>
          <input id="cfg_pickup_addr" name="pickup_address" type="text" maxlength="220" value="${escapeHtml(settingsObj.pickupAddress || "Retirada no local — combine o endereço e horário pelo chat do pedido.")}" placeholder="Ex.: Rua das Flores, 123 - Centro · Horário: 09h às 20h">
        </div>

        <div class="form-row">
          <label for="cfg_calc_mode">Modo de cálculo automático da taxa de entrega</label>
          <select id="cfg_calc_mode" name="delivery_calc_mode">
            <option value="fixed" ${(settingsObj.deliveryCalcMode || "fixed") === "fixed" ? "selected" : ""}>Taxa fixa (valor único para todas as entregas)</option>
            <option value="zones" ${settingsObj.deliveryCalcMode === "zones" ? "selected" : ""}>Automático por Bairro / Região / CEP (tabela abaixo)</option>
            <option value="distance" ${settingsObj.deliveryCalcMode === "distance" ? "selected" : ""}>Automático por Distância (km — taxa base + valor por km)</option>
          </select>
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_fee_label">Rótulo da taxa</label>
            <input id="cfg_fee_label" name="delivery_fee_label" type="text" maxlength="40" value="${escapeHtml(settingsObj.deliveryFeeLabel)}" required>
          </div>
          <div class="form-row">
            <label for="cfg_fee">Taxa fixa / padrão (R$, 0 = grátis)</label>
            <input id="cfg_fee" name="delivery_fee" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(settingsObj.deliveryFee))}" required>
          </div>
        </div>

        <div class="form-row">
          <label for="cfg_zones">Tabela automática por Bairro / Região / CEP (usada no modo Bairro/CEP — 1 por linha: <code>Nome = valor</code>)</label>
          <textarea id="cfg_zones" name="delivery_zones_text" rows="5" maxlength="3000" placeholder="Centro = 5,00&#10;Vila Nova, Jardim = 8,50&#10;Zona Sul = 12,00&#10;01000 = 6,00">${escapeHtml(settingsObj.deliveryZonesText || "")}</textarea>
          <span class="muted-small">O cliente pode escolher na lista ou o sistema detecta automaticamente o bairro/CEP digitado no endereço. Se não estiver na tabela, aplica a taxa padrão acima.</span>
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_base_fee">Modo por km · Taxa base / saída (R$)</label>
            <input id="cfg_base_fee" name="delivery_base_fee" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(settingsObj.deliveryBaseFee ?? 5))}">
          </div>
          <div class="form-row">
            <label for="cfg_per_km">Modo por km · Valor por km adicional (R$)</label>
            <input id="cfg_per_km" name="delivery_per_km" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(settingsObj.deliveryPerKm ?? 2))}">
          </div>
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_free_km">Modo por km · Km inclusos na taxa base</label>
            <input id="cfg_free_km" name="delivery_free_km" type="text" maxlength="10" value="${escapeHtml(String(settingsObj.deliveryFreeKm ?? 2).replace(".", ","))}">
          </div>
          <div class="form-row">
            <label for="cfg_max_km">Modo por km · Limite máximo de km (0 = sem limite)</label>
            <input id="cfg_max_km" name="delivery_max_km" type="text" maxlength="10" value="${escapeHtml(String(settingsObj.deliveryMaxKm ?? 0).replace(".", ","))}">
          </div>
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_min_order">Pedido mínimo (R$, 0 = sem mínimo)</label>
            <input id="cfg_min_order" name="min_order_value" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(settingsObj.minOrderValue || 0))}" required>
          </div>
          <div class="form-row">
            <label for="cfg_free_ship">Frete grátis acima de (R$, 0 = desativado)</label>
            <input id="cfg_free_ship" name="free_shipping_min" type="text" maxlength="15" value="${escapeHtml(formatDecimalInput(settingsObj.freeShippingMin || 0))}" required>
          </div>
        </div>

        <hr class="panel-divider">
        <h2>Recebimento de Pagamentos (Pix e Entrega)</h2>
        <p class="muted-small">
          Preencha sua chave Pix para gerar automaticamente o código Copia e Cola com o valor exato de cada pedido.
        </p>

        <div class="form-row">
          <label for="cfg_pix_key">Chave Pix (CPF, CNPJ, e-mail, telefone +55... ou chave aleatória)</label>
          <input id="cfg_pix_key" name="pix_key" type="text" maxlength="77" value="${escapeHtml(settingsObj.pixKey || "")}" placeholder="Ex.: sua-chave-pix@email.com ou chave aleatória">
        </div>

        <div class="inline-pair">
          <div class="form-row">
            <label for="cfg_pix_name">Nome do recebedor no Pix (até 25 letras)</label>
            <input id="cfg_pix_name" name="pix_merchant_name" type="text" maxlength="25" value="${escapeHtml(settingsObj.pixMerchantName || "APP NATAL")}">
          </div>
          <div class="form-row">
            <label for="cfg_pix_city">Cidade no Pix (até 15 letras)</label>
            <input id="cfg_pix_city" name="pix_merchant_city" type="text" maxlength="15" value="${escapeHtml(settingsObj.pixMerchantCity || "SAO PAULO")}">
          </div>
        </div>

        <fieldset class="field-group">
          <legend>Formas de pagamento aceitas no pedido</legend>
          <div class="checkbox-row">
            <label class="check-pill">
              <input type="checkbox" name="accept_pix" value="1" ${settingsObj.acceptPix !== false ? "checked" : ""}>
              <span>Pix</span>
            </label>
            <label class="check-pill">
              <input type="checkbox" name="accept_card" value="1" ${settingsObj.acceptCardOnDelivery !== false ? "checked" : ""}>
              <span>Cartão na entrega</span>
            </label>
            <label class="check-pill">
              <input type="checkbox" name="accept_cash" value="1" ${settingsObj.acceptCashOnDelivery !== false ? "checked" : ""}>
              <span>Dinheiro na entrega</span>
            </label>
          </div>
        </fieldset>

        <hr class="panel-divider">

        <div class="form-row">
          <label for="cfg_wa">WhatsApp padrão para receber pedidos (opcional — vazio = escolher contato)</label>
          <input id="cfg_wa" name="whatsapp_number" type="text" maxlength="20" value="${escapeHtml(settingsObj.whatsappNumber || "")}" placeholder="Deixe vazio para escolher o contato no WhatsApp">
        </div>
        <div class="form-row">
          <label for="cfg_invite">Texto padrão do convite (<code>{nome}</code>, <code>{link}</code>, <code>{tempo}</code>)</label>
          <textarea id="cfg_invite" name="default_invite_template" rows="5" maxlength="500" required>${escapeHtml(settingsObj.defaultInviteTemplate)}</textarea>
        </div>
        <button class="button primary" type="submit">Salvar configurações</button>
      </form>

      <hr class="panel-divider">
      <details class="invite-editor">
        <summary>Restaurar backup completo (.json)</summary>
        <form class="order-form compact-form" method="POST" action="${escapeHtml(basePath)}/importar-backup">
          <input type="hidden" name="csrf" value="${escapeHtml(adminSession.csrf)}">
          <div class="form-row">
            <label for="full_backup_json">Cole o conteúdo de <code>app-natal-backup.json</code> (catálogo, configurações e cupons)</label>
            <textarea id="full_backup_json" name="backup_json" rows="5" maxlength="500000" placeholder='{"catalog":[...],"settings":{...},"coupons":[...]}' required></textarea>
          </div>
          <button class="button sm primary" type="submit">Restaurar backup completo</button>
        </form>
      </details>
    </section>`;

  return renderAdminShell(
    adminToken,
    adminSession,
    "config",
    counts,
    body,
    flash
  );
}

function renderStoreClosedPage(settingsObj, scheduleInfo = null) {
  const msg =
    (settingsObj && settingsObj.closedMessage) ||
    "Estamos temporariamente fechados no momento. Voltamos em breve!";
  const schedNote =
    scheduleInfo && scheduleInfo.hoursLabel
      ? `<p class="muted-small">Horário de funcionamento: <strong>${escapeHtml(scheduleInfo.hoursLabel)}</strong> (Brasília).</p>`
      : "";
  return renderLayout(
    "Loja Temporariamente Fechada",
    `<section class="panel panel-narrow status-card">
      <div class="status-icon expired" aria-hidden="true">!</div>
      <h1>Loja temporariamente fechada</h1>
      <p>${escapeHtml(msg)}</p>
      ${schedNote}
      <p class="muted-small">Seu link não foi consumido. Assim que reabrirmos dentro do prazo do link, basta recarregar esta página.</p>
    </section>`,
    { centered: true }
  );
}

function renderOrderPage(token, session, catalog, settings, hasActiveCoupons, errorMsg = "", previous = {}) {
  const remainingMs = Math.max(0, session.expiresAt - Date.now());
  const entryPath = `/pedido/${token}`;
  const activeCatalog = catalog.filter((item) => !item.paused && !(typeof item.stock === "number" && item.stock === 0));
  const addressVal = previous.deliveryAddress || "";
  const notesVal = previous.notes || "";
  const scheduledVal = previous.scheduledFor || "";
  const couponVal = previous.couponCode || "";
  const enabledPayments = getEnabledPaymentMethods(settings);
  const selectedPayment =
    previous.paymentMethod && enabledPayments.includes(previous.paymentMethod)
      ? previous.paymentMethod
      : enabledPayments[0];
  const cashChangeVal = previous.cashChangeFor || "";
  const prevQtys = previous.quantities || {};
  const prevVars = previous.variants || {};
  const ttlClass = ALLOWED_TTL_MINUTES.has(session.ttlMinutes) ? `ttl-${session.ttlMinutes}m` : "ttl-2m";
  const deliveryFeeNum = Number(settings.deliveryFee || 0);
  const freeShipMinNum = Number(settings.freeShippingMin || 0);
  const minOrderNum = Number(settings.minOrderValue || 0);
  const enabledFulfillment = getEnabledFulfillmentModes(settings);
  const selectedFulfillment =
    previous.fulfillmentType && enabledFulfillment.includes(previous.fulfillmentType)
      ? previous.fulfillmentType
      : enabledFulfillment[0];
  const calcMode = ["fixed", "zones", "distance"].includes(settings.deliveryCalcMode)
    ? settings.deliveryCalcMode
    : "fixed";
  const parsedZones = calcMode === "zones" ? parseDeliveryZones(settings.deliveryZonesText || "") : [];
  const selectedZoneVal = previous.deliveryZone || "";
  const deliveryKmVal = previous.deliveryKm ?? "";
  const deliveryBaseFeeNum = Math.max(0, Number(settings.deliveryBaseFee ?? 5));
  const deliveryPerKmNum = Math.max(0, Number(settings.deliveryPerKm ?? 2));
  const deliveryFreeKmNum = Math.max(0, Number(settings.deliveryFreeKm ?? 2));
  const deliveryMaxKmNum = Math.max(0, Number(settings.deliveryMaxKm ?? 0));
  const pickupAddrText = settings.pickupAddress || "Retirada no local — combine o endereço e horário pelo chat do pedido.";

  const fulfillmentOptionsHtml = enabledFulfillment
    .map((key) => {
      if (key === "pickup") {
        return `<label class="payment-option">
          <input type="radio" name="fulfillment_type" value="pickup" data-fulfillment-radio ${selectedFulfillment === "pickup" ? "checked" : ""} required>
          <span>
            <strong>🏪 Retirada no local</strong>
            <span class="muted-small">Grátis · Sem taxa de entrega</span>
          </span>
        </label>`;
      }
      const deliveryDesc =
        calcMode === "zones"
          ? "Taxa calculada automaticamente por bairro / CEP"
          : calcMode === "distance"
            ? `Cálculo automático por km (base ${formatBrl(deliveryBaseFeeNum)} + ${formatBrl(deliveryPerKmNum)}/km)`
            : deliveryFeeNum > 0
              ? `${settings.deliveryFeeLabel || "Taxa de entrega"}: ${formatBrl(deliveryFeeNum)}`
              : "Entrega grátis";
      return `<label class="payment-option">
        <input type="radio" name="fulfillment_type" value="delivery" data-fulfillment-radio ${selectedFulfillment === "delivery" ? "checked" : ""} required>
        <span>
          <strong>🚚 Entrega no endereço</strong>
          <span class="muted-small">${escapeHtml(deliveryDesc)}</span>
        </span>
      </label>`;
    })
    .join("");

  const zoneFieldHtml =
    calcMode === "zones" && parsedZones.length > 0
      ? `<div class="form-row">
          <label for="delivery_zone">Bairro / Região (ou digite no endereço para detectar automático)</label>
          <select id="delivery_zone" name="delivery_zone" data-delivery-zone>
            <option value="">Detectar automaticamente pelo endereço (${deliveryFeeNum > 0 ? `padrão ${escapeHtml(formatBrl(deliveryFeeNum))}` : "grátis"})</option>
            ${parsedZones
              .map(
                (z) =>
                  `<option value="${escapeHtml(z.label)}" ${z.label === selectedZoneVal ? "selected" : ""}>${escapeHtml(z.label)} — ${escapeHtml(formatBrl(z.fee))}</option>`
              )
              .join("")}
          </select>
        </div>`
      : "";

  const kmFieldHtml =
    calcMode === "distance"
      ? `<div class="form-row">
          <label for="delivery_km">Distância aproximada até seu endereço (em km)${deliveryMaxKmNum > 0 ? ` · máx. ${escapeHtml(String(deliveryMaxKmNum).replace(".", ","))} km` : ""}</label>
          <input id="delivery_km" name="delivery_km" type="number" step="0.5" min="0" ${deliveryMaxKmNum > 0 ? `max="${escapeHtml(String(deliveryMaxKmNum))}"` : ""} value="${escapeHtml(String(deliveryKmVal))}" placeholder="Ex.: 3.5" data-delivery-km ${selectedFulfillment === "delivery" ? "required" : ""}>
          <span class="muted-small">Taxa base ${escapeHtml(formatBrl(deliveryBaseFeeNum))}${deliveryFreeKmNum > 0 ? ` (inclui até ${escapeHtml(String(deliveryFreeKmNum).replace(".", ","))} km)` : ""} + ${escapeHtml(formatBrl(deliveryPerKmNum))} por km adicional.</span>
        </div>`
      : "";

  const paymentOptionsHtml = enabledPayments
    .map((key) => {
      const descMap = {
        pix: "QR Code e Copia e Cola gerados na hora",
        card: "Pague na maquininha ao receber",
        cash: "Pague em espécie ao receber",
      };
      return `
      <label class="payment-option">
        <input type="radio" name="payment_method" value="${key}" ${key === selectedPayment ? "checked" : ""} required>
        <span>
          <strong>${escapeHtml(PAYMENT_METHODS[key])}</strong>
          <span class="muted-small">${escapeHtml(descMap[key])}</span>
        </span>
      </label>`;
    })
    .join("");

  const cashChangeFieldHtml = enabledPayments.includes("cash")
    ? `<div class="form-row">
        <label for="cash_change_for">Se for em dinheiro, precisa de troco para quanto? (opcional)</label>
        <input id="cash_change_for" name="cash_change_for" type="text" maxlength="20" value="${escapeHtml(cashChangeVal)}" placeholder="Ex.: R$ 100,00 ou Não precisa">
      </div>`
    : "";

  const categories = [...new Set(activeCatalog.map((i) => String(i.category || "").trim()).filter(Boolean))];
  const categoryBarHtml =
    categories.length > 0 || activeCatalog.length > 3
      ? `<div class="store-filter-bar">
          ${
            activeCatalog.length > 2
              ? `<input class="store-search-input" type="search" placeholder="🔍 Buscar produto..." data-store-search>`
              : ""
          }
          ${
            categories.length > 0
              ? `<div class="store-cat-chips" role="tablist">
                  <button class="filter-pill active" type="button" data-store-cat="all">Todos</button>
                  ${categories
                    .map((cat) => `<button class="filter-pill" type="button" data-store-cat="${escapeHtml(cat)}">${escapeHtml(cat)}</button>`)
                    .join("")}
                </div>`
              : ""
          }
        </div>`
      : "";

  const prevAddons = previous.addons || {};
  const optionsHtml =
    activeCatalog.length === 0
      ? `<div class="empty-state">Todos os produtos estão temporariamente esgotados.</div>`
      : activeCatalog
          .map((item) => {
            const unitPrice = parsePriceNumber(item);
            const maxStock = typeof item.stock === "number" && item.stock > 0 ? Math.min(20, item.stock) : 20;
            const rawPrevQty = Number.parseInt(prevQtys[item.id] ?? (activeCatalog.length === 1 ? "1" : "0"), 10) || 0;
            const selectedQty = Math.min(maxStock, Math.max(0, rawPrevQty));
            const selectedVar = prevVars[item.id] || (Array.isArray(item.variants) && item.variants[0] ? item.variants[0] : "");
            const imgHtml = item.imageData
              ? `<img class="product-card-img" src="/img/prod/${escapeHtml(item.id)}" alt="${escapeHtml(item.name)}" loading="lazy">`
              : "";
            const stockTag =
              typeof item.stock === "number" && item.stock > 0
                ? `<span class="badge badge-neutral">Restam ${item.stock}</span>`
                : "";
            const catTag = item.category ? `<span class="badge badge-blue">${escapeHtml(item.category)}</span>` : "";

            const variantSelect =
              Array.isArray(item.variants) && item.variants.length > 0
                ? `<div class="mini-field">
                    <label for="var_${escapeHtml(item.id)}">Opção</label>
                    <select id="var_${escapeHtml(item.id)}" name="var_${escapeHtml(item.id)}">
                      ${item.variants
                        .map(
                          (v) =>
                            `<option value="${escapeHtml(v)}" ${v === selectedVar ? "selected" : ""}>${escapeHtml(v)}</option>`
                        )
                        .join("")}
                    </select>
                  </div>`
                : "";

            const itemAddons = Array.isArray(item.addons) ? item.addons : [];
            const chosenAddons = Array.isArray(prevAddons[item.id]) ? prevAddons[item.id] : [];
            const addonsHtml =
              itemAddons.length > 0
                ? `<div class="addons-box">
                    <span class="addons-title">Adicionais (opcional)</span>
                    ${itemAddons
                      .map((ad, idx) => {
                        const checked = chosenAddons.includes(ad.name) ? "checked" : "";
                        return `<label class="addon-check">
                          <input type="checkbox" name="addon_${escapeHtml(item.id)}_${idx}" value="1" data-cart-addon data-addon-price="${escapeHtml(Number(ad.price || 0).toFixed(2))}" ${checked}>
                          <span>${escapeHtml(ad.name)} <strong>+${escapeHtml(formatBrl(ad.price))}</strong></span>
                        </label>`;
                      })
                      .join("")}
                  </div>`
                : "";

            return `
            <div class="product-card product-card-multi" data-cart-item data-item-price="${escapeHtml(unitPrice.toFixed(2))}" data-item-name="${escapeHtml(item.name)}" data-item-category="${escapeHtml(item.category || "")}" data-item-max="${maxStock}">
              ${imgHtml}
              <div class="product-card-top">
                <span class="product-name">${escapeHtml(item.name)}</span>
                <span class="price">${escapeHtml(item.price)}</span>
              </div>
              ${catTag || stockTag ? `<div class="card-actions-inline">${catTag}${stockTag}</div>` : ""}
              <p class="product-desc product-desc-flush">${escapeHtml(item.description || "")}</p>
              ${addonsHtml}
              <div class="product-card-controls">
                <div class="mini-field">
                  <label>Quantidade</label>
                  <div class="qty-stepper">
                    <button class="qty-step-btn" type="button" data-qty-dec aria-label="Diminuir">−</button>
                    <span class="qty-step-val" data-qty-display>${selectedQty}</span>
                    <button class="qty-step-btn primary" type="button" data-qty-inc aria-label="Aumentar">+</button>
                    <input type="hidden" id="qty_${escapeHtml(item.id)}" name="qty_${escapeHtml(item.id)}" value="${selectedQty}" data-cart-qty>
                  </div>
                </div>
                ${variantSelect}
              </div>
            </div>`;
          })
          .join("");

  const scheduleFieldHtml =
    settings.allowScheduling !== false
      ? `<div class="form-row">
          <label for="scheduled_for">Horário desejado (opcional — deixe vazio para o quanto antes)</label>
          <input id="scheduled_for" name="scheduled_for" type="text" maxlength="60" value="${escapeHtml(scheduledVal)}" placeholder="Ex.: Hoje às 19:30 ou Amanhã às 14h">
        </div>`
      : "";

  const couponFieldHtml = hasActiveCoupons
    ? `<div class="form-row">
        <label for="coupon_code">Cupom de desconto (opcional)</label>
        <div class="coupon-input-row">
          <input id="coupon_code" name="coupon_code" type="text" maxlength="24" value="${escapeHtml(couponVal)}" placeholder="Ex.: NATAL10" data-cart-coupon-input>
          <button class="button sm" type="button" data-cart-coupon-apply>Aplicar</button>
        </div>
        <span class="muted-small" data-cart-coupon-msg></span>
      </div>`
    : "";

  const rulesNotes = [];
  if (minOrderNum > 0) rulesNotes.push(`Pedido mínimo: <strong>${escapeHtml(formatBrl(minOrderNum))}</strong>`);
  if (enabledFulfillment.includes("pickup")) rulesNotes.push(`Retirada no local: <strong>Grátis (R$ 0,00)</strong>`);
  if (enabledFulfillment.includes("delivery")) {
    if (calcMode === "zones") {
      rulesNotes.push(`Entrega: <strong>cálculo automático por bairro/CEP</strong>${freeShipMinNum > 0 ? ` (grátis acima de <strong>${escapeHtml(formatBrl(freeShipMinNum))}</strong>)` : ""}`);
    } else if (calcMode === "distance") {
      rulesNotes.push(`Entrega: <strong>cálculo automático por km</strong>${freeShipMinNum > 0 ? ` (grátis acima de <strong>${escapeHtml(formatBrl(freeShipMinNum))}</strong>)` : ""}`);
    } else if (deliveryFeeNum > 0) {
      if (freeShipMinNum > 0) {
        rulesNotes.push(`${escapeHtml(settings.deliveryFeeLabel)}: <strong>${escapeHtml(formatBrl(deliveryFeeNum))}</strong> (grátis acima de <strong>${escapeHtml(formatBrl(freeShipMinNum))}</strong>)`);
      } else {
        rulesNotes.push(`${escapeHtml(settings.deliveryFeeLabel)}: <strong>${escapeHtml(formatBrl(deliveryFeeNum))}</strong>`);
      }
    }
  }
  const deliveryNote = rulesNotes.length > 0 ? `<p class="fee-note">${rulesNotes.join(" · ")}</p>` : "";

  const errorBanner = errorMsg
    ? `<div class="alert alert-error" role="alert">${escapeHtml(errorMsg)}</div>`
    : "";

  return renderLayout(
    "Fazer Encomenda",
    `<section class="panel">
      <div class="panel-head">
        <span class="badge"><span class="status-dot" aria-hidden="true"></span>Tempo restante: ${formatRemaining(remainingMs)}</span>
        ${settings.prepTimeText ? `<span class="badge badge-blue">⏱️ ${escapeHtml(settings.prepTimeText)}</span>` : ""}
        <span class="badge badge-neutral">Uso único</span>
      </div>

      <div class="timer-bar" aria-hidden="true">
        <div class="timer-bar-fill ${ttlClass}"></div>
      </div>

      <h1>${session.label ? `Olá, ${escapeHtml(session.label)}` : "Fazer Encomenda"}</h1>
      <p class="lead-small">
        Escolha a quantidade de um ou mais produtos e informe o endereço de entrega dentro do prazo.
      </p>

      ${errorBanner}

      <form class="order-form" method="POST" action="${escapeHtml(entryPath)}" data-order-form data-delivery-mode="${escapeHtml(calcMode)}" data-delivery-fee="${escapeHtml(deliveryFeeNum.toFixed(2))}" data-delivery-label="${escapeHtml(settings.deliveryFeeLabel || "Taxa de entrega")}" data-delivery-base-fee="${escapeHtml(deliveryBaseFeeNum.toFixed(2))}" data-delivery-per-km="${escapeHtml(deliveryPerKmNum.toFixed(2))}" data-delivery-free-km="${escapeHtml(String(deliveryFreeKmNum))}" data-delivery-max-km="${escapeHtml(String(deliveryMaxKmNum))}" data-delivery-zones="${escapeHtml(JSON.stringify(parsedZones))}" data-free-ship-min="${escapeHtml(freeShipMinNum.toFixed(2))}" data-min-order="${escapeHtml(minOrderNum.toFixed(2))}" data-coupon-url="/pedido/${escapeHtml(token)}/cupom">
        <input type="hidden" name="csrf" value="${escapeHtml(session.csrf)}">

        <fieldset class="field-group">
          <legend>Escolha seus produtos (pode combinar vários itens)</legend>
          ${categoryBarHtml}
          <div class="product-grid">
            ${optionsHtml}
          </div>
        </fieldset>

        ${couponFieldHtml}

        <fieldset class="field-group">
          <legend>Como deseja receber seu pedido?</legend>
          <div class="payment-grid">
            ${fulfillmentOptionsHtml}
          </div>
        </fieldset>

        <div class="pickup-info-box" data-pickup-box ${selectedFulfillment === "pickup" ? "" : "hidden"}>
          <strong>🏪 Retirada no local — Taxa R$ 0,00</strong>
          <span>${escapeHtml(pickupAddrText)}</span>
        </div>

        <div class="stack-list" data-delivery-fields ${selectedFulfillment === "pickup" ? "hidden" : ""}>
          ${zoneFieldHtml}
          ${kmFieldHtml}
          <div class="form-row">
            <label for="delivery_address">Endereço completo de entrega</label>
            <textarea id="delivery_address" name="delivery_address" rows="3" minlength="5" maxlength="300" ${selectedFulfillment === "pickup" ? "" : "required"} placeholder="Rua, número, complemento, bairro, cidade, estado e CEP..." data-delivery-address>${escapeHtml(addressVal)}</textarea>
          </div>
          <div class="delivery-calc-preview" data-delivery-preview hidden></div>
        </div>

        <fieldset class="field-group">
          <legend>Forma de pagamento</legend>
          <div class="payment-grid">
            ${paymentOptionsHtml}
          </div>
        </fieldset>

        ${cashChangeFieldHtml}
        ${scheduleFieldHtml}

        <div class="form-row">
          <label for="notes">Observações (opcional)</label>
          <textarea id="notes" name="notes" rows="2" maxlength="200" placeholder="Ponto de referência ou instruções extras...">${escapeHtml(notesVal)}</textarea>
        </div>

        ${deliveryNote}

        <div class="live-cart-bar" data-live-cart>
          <div class="live-cart-rows">
            <div class="live-cart-meta">
              <span data-cart-items-count>0 item(ns)</span>
              <span class="muted-small" data-cart-breakdown>Selecione os produtos acima</span>
            </div>
            <div class="live-cart-total-wrap">
              <span class="muted-small">Total</span>
              <strong class="price live-cart-total" data-cart-total>R$ 0,00</strong>
            </div>
          </div>
          <div class="muted-small live-cart-hint" data-cart-hint hidden></div>
          <button class="button primary full" type="submit" data-cart-submit${activeCatalog.length === 0 ? " disabled" : ""}>Confirmar encomenda</button>
        </div>
      </form>
    </section>`,
    { liveConfig: { "live-mode": "order-form" } }
  );
}

function renderOrderConfirmedPage(order, settingsObj = null) {
  const orderMsg = buildOrderWhatsAppMessage(order);
  const targetPhone = settingsObj ? settingsObj.whatsappNumber : "";
  const waUrl = buildWhatsAppUrl(orderMsg, targetPhone);
  const waLabel = sanitizePhoneDigits(targetPhone)
    ? "Enviar pedido no WhatsApp"
    : "Enviar pedido no WhatsApp (escolher contato)";

  const itemRowsHtml = (order.items || [])
    .map((it) => {
      const adTxt =
        Array.isArray(it.addons) && it.addons.length > 0
          ? ` (+ ${it.addons.map((a) => a.name).join(", ")})`
          : "";
      return `
      <div>
        <dt>${escapeHtml(it.name)}${it.variant ? ` (${escapeHtml(it.variant)})` : ""}${escapeHtml(adTxt)}</dt>
        <dd>${escapeHtml(it.quantity)} × ${escapeHtml(it.unitPriceFormatted)} = ${escapeHtml(it.lineTotalFormatted)}</dd>
      </div>`;
    })
    .join("");

  let pixBlockHtml = "";
  const isPaid = order.paymentStatus === "Pago";
  if (order.paymentMethod === "pix") {
    if (isPaid) {
      pixBlockHtml = `
      <div class="pix-box pix-paid" data-pix-paid-box>
        <strong>Pagamento Pix confirmado!</strong>
        <p class="muted-small">Sua encomenda foi liberada automaticamente e já está em preparo.</p>
      </div>`;
    } else if (order.pixBrCode) {
      const qrImgHtml = order.pixQrBuffer
        ? `<div class="pix-qr-wrap"><img class="pix-qr-img" src="/pedido-status/${escapeHtml(order.statusToken)}/qr.png" alt="QR Code Pix" width="210" height="210"></div>`
        : "";
      const liveStatusLine = order.mpPaymentId
        ? `<div class="pix-live-status" data-pix-live-status><span class="status-dot" aria-hidden="true"></span><span>Aguardando pagamento Pix... (liberação automática)</span></div>`
        : "";
      pixBlockHtml = `
      <div class="pix-box" data-pix-pending-box>
        <div class="pix-box-head">
          <strong>Pague via Pix · ${escapeHtml(order.totalFormatted)}</strong>
          <span class="badge">${order.mpPaymentId ? "Automático" : "Copia e Cola"}</span>
        </div>
        ${liveStatusLine}
        ${qrImgHtml}
        <p class="muted-small">${
          order.mpPaymentId
            ? "Escaneie o QR Code ou copie o código abaixo no app do seu banco. Assim que pagar, o pedido é liberado automaticamente nesta tela!"
            : "Copie o código abaixo, cole no app do seu banco (Pix → Copia e Cola) e envie o comprovante no chat do pedido."
        }</p>
        <pre class="invite-box" data-pix-code>${escapeHtml(order.pixBrCode)}</pre>
        <button class="button sm primary full" type="button" data-copy-pix>Copiar código Pix</button>
      </div>
      <div class="pix-box pix-paid" data-pix-paid-box hidden>
        <strong>Pagamento Pix confirmado!</strong>
        <p class="muted-small">Sua encomenda foi liberada automaticamente e já está em preparo.</p>
      </div>`;
    } else {
      pixBlockHtml = `
      <div class="pix-box">
        <strong>Pagamento via Pix · ${escapeHtml(order.totalFormatted)}</strong>
        <p class="muted-small">Clique em <strong>Abrir chat do pedido</strong> abaixo para receber a chave Pix e enviar o comprovante.</p>
      </div>`;
    }
  }

  const receiptLiveConfig = {
    "live-mode": "pix-status",
    "live-endpoint": `/pedido-status/${order.statusToken}/api`,
  };

  const trackLinkHtml = order.statusToken
    ? `<a class="button full" href="/pedido-status/${escapeHtml(order.statusToken)}">Link de acompanhamento ao vivo</a>`
    : "";

  return renderLayout(
    "Encomenda Confirmada",
    `<section class="panel panel-narrow status-card">
      <div class="status-icon ok" aria-hidden="true">✓</div>
      <h1 data-receipt-title>${isPaid ? "Pagamento confirmado!" : "Encomenda recebida"}</h1>
      <p data-receipt-subtitle>
        ${
          isPaid
            ? "Seu pagamento via Pix foi confirmado e a encomenda já foi liberada automaticamente."
            : "Acompanhe abaixo o andamento da sua encomenda em tempo real."
        }
      </p>

      ${renderOrderTrackingStepper(order.status)}

      <div class="receipt-wrap">
        <dl class="summary-list">
          <div>
            <dt>Código</dt>
            <dd><code>${escapeHtml(order.code)}</code></dd>
          </div>
          <div>
            <dt>Status</dt>
            <dd data-receipt-status><strong>${escapeHtml(order.status)}</strong></dd>
          </div>
          ${itemRowsHtml}
          ${
            order.discount > 0
              ? `<div><dt>Cupom (${escapeHtml(order.couponCode)})</dt><dd>-${escapeHtml(order.discountFormatted)}</dd></div>`
              : ""
          }
          ${
            order.fulfillmentType === "pickup"
              ? `<div><dt>Recebimento</dt><dd><strong>Retirada no local (sem taxa)</strong></dd></div>`
              : order.deliveryFee > 0
                ? `<div><dt>${escapeHtml(order.deliveryFeeLabel)}${order.deliveryZone ? ` (${escapeHtml(order.deliveryZone)})` : order.deliveryKm > 0 ? ` (${escapeHtml(String(order.deliveryKm).replace(".", ","))} km)` : ""}</dt><dd>${escapeHtml(order.deliveryFeeFormatted)}</dd></div>`
                : order.freeShippingApplied
                  ? `<div><dt>${escapeHtml(order.deliveryFeeLabel)}</dt><dd><strong>Grátis!</strong></dd></div>`
                  : ""
          }
          <div>
            <dt>Total</dt>
            <dd class="price">${escapeHtml(order.totalFormatted)}</dd>
          </div>
          <div>
            <dt>Pagamento</dt>
            <dd data-receipt-payment>${escapeHtml(order.paymentMethodLabel || "Pix")}${order.cashChangeFor ? ` (troco p/ ${escapeHtml(order.cashChangeFor)})` : ""} · <strong>${escapeHtml(order.paymentStatus || "Pendente")}</strong></dd>
          </div>
          <div>
            <dt>${order.fulfillmentType === "pickup" ? "Local de retirada" : "Entrega"}</dt>
            <dd>${escapeHtml(order.deliveryAddress)}</dd>
          </div>
          ${
            order.scheduledFor
              ? `<div><dt>Agendamento</dt><dd><strong>${escapeHtml(order.scheduledFor)}</strong></dd></div>`
              : ""
          }
          ${
            order.notes
              ? `<div><dt>Obs.</dt><dd>${escapeHtml(order.notes)}</dd></div>`
              : ""
          }
        </dl>

        ${pixBlockHtml}

        <div class="receipt-actions">
          ${order.chatToken ? `<a class="button primary full" href="/chat/${escapeHtml(order.chatToken)}">Abrir chat do pedido</a>` : ""}
          ${trackLinkHtml}
          <a class="button full" href="${escapeHtml(waUrl)}" target="_blank" rel="noreferrer noopener">${waLabel}</a>
        </div>
      </div>
    </section>`,
    {
      centered: true,
      liveConfig: receiptLiveConfig,
    }
  );
}

function renderExpiredPage() {
  return renderLayout(
    "Link Expirado",
    `<section class="panel panel-narrow status-card">
      <div class="status-icon expired" aria-hidden="true">×</div>
      <h1>Link expirado</h1>
      <p>
        Este link de encomenda ultrapassou o tempo limite ou já foi utilizado e foi apagado automaticamente.
      </p>
    </section>`,
    { centered: true }
  );
}

function renderNotFoundPage() {
  return renderLayout(
    "404",
    `<section class="panel panel-narrow status-card">
      <div class="status-icon neutral" aria-hidden="true">404</div>
      <h1>Não encontrado</h1>
      <p>O recurso solicitado não está disponível.</p>
    </section>`,
    { centered: true }
  );
}

function sendJson(res, statusCode, payload, baseHeaders = PRIVACY_HEADERS) {
  const body = Buffer.from(JSON.stringify(payload), "utf8");
  res.writeHead(statusCode, {
    ...baseHeaders,
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(body);
}

function sendHtml(res, statusCode, html, method = "GET", baseHeaders = PRIVACY_HEADERS) {
  const body = Buffer.from(html, "utf8");
  res.writeHead(statusCode, {
    ...baseHeaders,
    "Content-Type": "text/html; charset=utf-8",
    "Content-Length": String(body.length),
  });
  res.end(method === "HEAD" ? undefined : body);
}

function readFormBody(req, maxBytes = MAX_BODY_BYTES) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("BODY_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      resolve(new URLSearchParams(raw));
    });
    req.on("error", reject);
  });
}

function decodeValidatedImageDataUrl(dataUrl) {
  const raw = String(dataUrl || "").trim();
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return null;
  const mimeSubtype = match[1];
  const buf = Buffer.from(match[2], "base64");
  if (buf.length < 16 || buf.length > MAX_IMAGE_BYTES) return null;

  // Valida assinatura binária (magic bytes) para impedir payload forjado
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";

  if (mimeSubtype === "jpeg" && !isJpeg) return null;
  if (mimeSubtype === "png" && !isPng) return null;
  if (mimeSubtype === "webp" && !isWebp) return null;

  return { contentType: `image/${mimeSubtype}`, buffer: buf };
}

function decodeValidatedAudioDataUrl(dataUrl) {
  const raw = String(dataUrl || "").trim();
  const match = /^data:audio\/(webm|mp4|ogg|mpeg|wav|x-m4a|aac)(?:;codecs=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return null;
  const sub = match[1];
  const buf = Buffer.from(match[2], "base64");
  if (buf.length < 32 || buf.length > MAX_AUDIO_BYTES) return null;

  const isWebm = buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  const isOgg = buf.subarray(0, 4).toString("ascii") === "OggS";
  const isWav = buf.subarray(0, 4).toString("ascii") === "RIFF";
  const isMp4 = buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp";
  const isMp3OrAac = buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);

  if (!isWebm && !isOgg && !isWav && !isMp4 && !isMp3OrAac) return null;

  const contentType =
    sub === "x-m4a" ? "audio/mp4" : `audio/${sub}`;
  return { contentType, buffer: buf };
}

function serveStaticAsset(req, res, pathname, baseHeaders = PRIVACY_HEADERS) {
  const rel = pathname.replace(/^\/+/, "");
  if (rel.split(/[\\/]/).some((seg) => seg.startsWith(".") || seg === "..")) {
    sendHtml(res, 404, renderNotFoundPage(), req.method, baseHeaders);
    return;
  }

  const filePath = path.resolve(SITE_DIR, rel);
  if (!filePath.startsWith(SITE_DIR) || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    sendHtml(res, 404, renderNotFoundPage(), req.method, baseHeaders);
    return;
  }

  const ext = path.extname(filePath).toLowerCase();
  const mimeMap = {
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".svg": "image/svg+xml",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".webp": "image/webp",
    ".ico": "image/x-icon",
    ".webmanifest": "application/manifest+json; charset=utf-8",
  };
  const contentType = mimeMap[ext];
  if (!contentType) {
    sendHtml(res, 404, renderNotFoundPage(), req.method, baseHeaders);
    return;
  }

  const body = fs.readFileSync(filePath);
  res.writeHead(200, {
    ...baseHeaders,
    "Content-Type": contentType,
    "Content-Length": String(body.length),
  });
  res.end(req.method === "HEAD" ? undefined : body);
}

export function createAppServer(options = {}) {
  const keyFilePath = options.keyFilePath || DEFAULT_KEY_FILE;
  const catalogPath = options.catalogPath || CATALOG_PATH;
  const settingsPath = options.settingsPath || SETTINGS_PATH;
  const couponsPath = options.couponsPath || COUPONS_PATH;
  const fixedPlainKey = options.adminKey || process.env.ADMIN_KEY || null;
  const publicUrlOverride = (options.publicUrl ?? ENV_PUBLIC_URL).trim().replace(/\/+$/, "");
  const mpAccessToken = cleanEnvSecret(options.mpAccessToken ?? ENV_MP_ACCESS_TOKEN);
  const mpWebhookSecret = cleanEnvSecret(options.mpWebhookSecret ?? ENV_MP_WEBHOOK_SECRET);
  const mpPayerEmail = (options.mpPayerEmail ?? ENV_MP_PAYER_EMAIL).trim();
  const mpFetch = options.mpFetch || globalThis.fetch;
  const pushFetch = options.pushFetch || globalThis.fetch;
  const allowLocalPush = Boolean(options.allowLocalPush);
  const vapidPath = options.vapidPath || DEFAULT_VAPID_FILE;
  const pushSubsPath = options.pushSubsPath || DEFAULT_PUSH_SUBS_FILE;
  const chatsPath = options.chatsPath || DEFAULT_CHATS_FILE;
  const passkeysPath = options.passkeysPath || DEFAULT_PASSKEYS_FILE;
  const cloudStore = createCloudStore({
    upstashUrl: options.upstashUrl,
    upstashToken: options.upstashToken,
    fetchImpl: options.storeFetch,
  });
  const mpTokenWarning = diagnoseMpTokenFormat(mpAccessToken);
  let lastMpError = "";
  let lastMpOkText = "";
  const overrideTtlMs = options.overrideTtlMs ? Number(options.overrideTtlMs) : null;
  const orderTtlMs = Number(options.orderTtlMs ?? ORDER_TTL_MS);

  let catalogItems = loadCatalog(catalogPath);
  let appSettings = loadSettings(settingsPath);
  let couponsList = loadCoupons(couponsPath);
  const productImages = new Map();
  let adminProfileImage = null;

  function rebuildAdminProfileImage() {
    adminProfileImage = appSettings.adminProfilePhoto ? decodeValidatedImageDataUrl(appSettings.adminProfilePhoto) : null;
  }
  rebuildAdminProfileImage();

  function rebuildProductImageCache() {
    productImages.clear();
    for (const item of catalogItems) {
      if (item && item.id && item.imageData) {
        const decoded = decodeValidatedImageDataUrl(item.imageData);
        if (decoded) {
          productImages.set(item.id, decoded);
        }
      }
    }
  }
  rebuildProductImageCache();

  // Carrega ou gera chaves VAPID (Web Push 100% próprio)
  const envVapidPub = cleanEnvSecret(options.vapidPublicKey ?? process.env.VAPID_PUBLIC_KEY);
  const envVapidPriv = cleanEnvSecret(options.vapidPrivateKey ?? process.env.VAPID_PRIVATE_KEY);
  let vapidKeys =
    isValidVapidKeys({ publicKey: envVapidPub, privateKey: envVapidPriv })
      ? { publicKey: envVapidPub, privateKey: envVapidPriv }
      : cloudStore.loadLocalJson(vapidPath, null);
  if (!isValidVapidKeys(vapidKeys)) {
    vapidKeys = generateVapidKeys();
    cloudStore.saveLocalJson(vapidPath, vapidKeys);
  }

  let pushSubs = [];
  const localSubs = cloudStore.loadLocalJson(pushSubsPath, []);
  if (Array.isArray(localSubs)) {
    for (const raw of localSubs) {
      const clean = sanitizePushSubscription(raw, allowLocalPush);
      if (clean && !pushSubs.some((s) => s.endpoint === clean.endpoint)) {
        pushSubs.push(clean);
      }
    }
  }

  async function createMercadoPagoPixCharge(orderCode, amount, clientName, publicOrigin) {
    if (!mpAccessToken || typeof mpFetch !== "function") return null;
    try {
      const cleanCode = String(orderCode || "pedido").toLowerCase().replace(/[^a-z0-9]/g, "") || "pedido";
      const email =
        mpPayerEmail ||
        (/^TEST-/i.test(mpAccessToken) ? `test_user_${cleanCode}@testuser.com` : `pagador.${cleanCode}@appnatal.com`);
      const nameParts = String(clientName || "Cliente AppNatal").trim().split(/\s+/).filter(Boolean);
      const firstName = (nameParts[0] || "Cliente").slice(0, 40);
      const lastName = (nameParts.slice(1).join(" ") || "AppNatal").slice(0, 40);
      const bodyObj = {
        transaction_amount: Number(amount.toFixed(2)),
        description: `Encomenda ${orderCode} - App Natal`,
        payment_method_id: "pix",
        external_reference: orderCode,
        payer: {
          email,
          first_name: firstName,
          last_name: lastName,
        },
      };
      if (publicOrigin && publicOrigin.startsWith("https://")) {
        bodyObj.notification_url = `${publicOrigin}/webhook/mercadopago`;
      }

      const res = await mpFetch(`${MP_API_BASE}/v1/payments`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${mpAccessToken}`,
          "Content-Type": "application/json",
          "X-Idempotency-Key": crypto.randomUUID(),
        },
        body: JSON.stringify(bodyObj),
      });
      const rawText = await res.text();
      let data = null;
      try {
        data = rawText ? JSON.parse(rawText) : null;
      } catch {
        data = null;
      }
      if (!res.ok) {
        lastMpError = formatMercadoPagoError(res.status, data, rawText.slice(0, 200));
        process.stderr.write(`[MP Pix erro] ${lastMpError}\n`);
        return null;
      }
      const tx = data?.point_of_interaction?.transaction_data;
      if (!data?.id || !tx?.qr_code) {
        lastMpError = "Mercado Pago respondeu 200 mas não retornou QR Code Pix (verifique se a chave Pix está ativa na conta).";
        process.stderr.write(`[MP Pix erro] ${lastMpError}\n`);
        return null;
      }

      let qrBuffer = null;
      if (typeof tx.qr_code_base64 === "string" && tx.qr_code_base64.length > 32) {
        const buf = Buffer.from(tx.qr_code_base64, "base64");
        if (buf.length > 16 && buf[0] === 0x89 && buf[1] === 0x50) {
          qrBuffer = buf;
        }
      }
      lastMpError = "";
      return {
        mpPaymentId: String(data.id),
        pixBrCode: String(tx.qr_code),
        pixQrBuffer: qrBuffer,
      };
    } catch (err) {
      lastMpError = `Falha de conexão com o Mercado Pago: ${String(err?.message || "erro de rede").slice(0, 140)}`;
      process.stderr.write(`[MP Pix erro] ${lastMpError}\n`);
      return null;
    }
  }

  async function testMercadoPagoConnection(publicOrigin) {
    if (!mpAccessToken) {
      return { ok: false, message: "Variável MP_ACCESS_TOKEN não configurada no servidor." };
    }
    if (mpTokenWarning) {
      lastMpError = mpTokenWarning;
      return { ok: false, message: mpTokenWarning };
    }
    try {
      const meRes = await mpFetch(`${MP_API_BASE}/users/me`, {
        method: "GET",
        headers: { Authorization: `Bearer ${mpAccessToken}` },
      });
      const meText = await meRes.text();
      let meJson = null;
      try {
        meJson = meText ? JSON.parse(meText) : null;
      } catch {
        meJson = null;
      }
      if (!meRes.ok) {
        const msg = formatMercadoPagoError(meRes.status, meJson, meText.slice(0, 200));
        lastMpError = msg;
        return { ok: false, message: msg };
      }

      const testCode = `TST-${crypto.randomBytes(3).toString("hex").toUpperCase()}`;
      const charge = await createMercadoPagoPixCharge(testCode, 0.01, "Teste Conexao", publicOrigin);
      if (!charge) {
        return { ok: false, message: lastMpError || "Não foi possível gerar um Pix de teste no Mercado Pago." };
      }
      // Cancela imediatamente o Pix de teste (R$ 0,01) para não deixar cobrança aberta
      try {
        await mpFetch(`${MP_API_BASE}/v1/payments/${charge.mpPaymentId}`, {
          method: "PUT",
          headers: {
            Authorization: `Bearer ${mpAccessToken}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ status: "cancelled" }),
        });
      } catch {
        // Ignora falha ao cancelar cobrança de teste
      }
      const nickname = meJson?.nickname ? ` (${meJson.nickname})` : "";
      lastMpError = "";
      lastMpOkText = `Teste OK! Conta conectada${nickname} e geração de QR Code Pix validada com sucesso.`;
      return { ok: true, message: lastMpOkText };
    } catch (err) {
      const msg = `Erro de rede ao testar Mercado Pago: ${String(err?.message || "falha").slice(0, 140)}`;
      lastMpError = msg;
      return { ok: false, message: msg };
    }
  }

  async function fetchMercadoPagoPayment(mpPaymentId) {
    if (!mpAccessToken || !mpPaymentId || typeof mpFetch !== "function") return null;
    try {
      const cleanId = String(mpPaymentId).replace(/[^0-9]/g, "");
      if (!cleanId) return null;
      const res = await mpFetch(`${MP_API_BASE}/v1/payments/${cleanId}`, {
        method: "GET",
        headers: { Authorization: `Bearer ${mpAccessToken}` },
      });
      if (!res.ok) return null;
      return await res.json();
    } catch {
      return null;
    }
  }

  function persistCatalog() {
    rebuildProductImageCache();
    try {
      saveCatalogFile(catalogItems, catalogPath);
    } catch {
      // Mantém em memória caso o ambiente seja somente leitura
    }
    if (cloudStore.enabled) {
      cloudStore.setJson("catalog", catalogItems).catch(() => {});
    }
  }

  function persistSettings() {
    rebuildAdminProfileImage();
    try {
      saveSettingsFile(appSettings, settingsPath);
    } catch {
      // Mantém em memória caso o ambiente seja somente leitura
    }
    if (cloudStore.enabled) {
      cloudStore.setJson("settings", appSettings).catch(() => {});
    }
  }

  function persistCoupons() {
    try {
      saveCouponsFile(couponsList, couponsPath);
    } catch {
      // Mantém em memória caso o ambiente seja somente leitura
    }
    if (cloudStore.enabled) {
      cloudStore.setJson("coupons", couponsList).catch(() => {});
    }
  }

  function persistPushSubs() {
    cloudStore.saveLocalJson(pushSubsPath, pushSubs);
    if (cloudStore.enabled) {
      cloudStore.setJson("push_subs", pushSubs).catch(() => {});
    }
  }

  let adminPasskeys = (() => {
    const saved = cloudStore.loadLocalJson(passkeysPath, []);
    return Array.isArray(saved) ? saved.filter((p) => p && p.id && p.publicKeySpkiB64).slice(-12) : [];
  })();
  const webauthnChallenges = new Map(); // challenge -> { type, expiresAt }

  function persistPasskeys() {
    cloudStore.saveLocalJson(passkeysPath, adminPasskeys);
    if (cloudStore.enabled) {
      cloudStore.setJson("passkeys", adminPasskeys).catch(() => {});
    }
  }

  function issueWebauthnChallenge(type) {
    const now = Date.now();
    for (const [k, v] of webauthnChallenges.entries()) {
      if (now >= v.expiresAt) webauthnChallenges.delete(k);
    }
    const challenge = crypto.randomBytes(32).toString("base64url");
    webauthnChallenges.set(challenge, { type, expiresAt: now + 2 * 60 * 1000 });
    return challenge;
  }

  function consumeWebauthnChallenge(challenge, expectedType) {
    const rec = webauthnChallenges.get(challenge);
    if (!rec) return false;
    webauthnChallenges.delete(challenge);
    return rec.type === expectedType && Date.now() < rec.expiresAt;
  }

  function serializeOrdersForCloud() {
    const now = Date.now();
    const out = [];
    for (const o of storedOrders.values()) {
      if (now >= o.expiresAt) continue;
      const { timer: _t, pixQrBuffer: _q, ...plain } = o;
      out.push(plain);
    }
    return out;
  }

  function persistOrders() {
    if (cloudStore.enabled) {
      cloudStore.setJson("orders", serializeOrdersForCloud()).catch(() => {});
    }
  }

  function serializeChatsForStorage() {
    const now = Date.now();
    const out = [];
    for (const room of activeChats.values()) {
      if (room.expiresAt !== null && now >= room.expiresAt) continue;
      out.push({
        token: room.token,
        clientCsrf: room.clientCsrf,
        clientName: room.clientName || "",
        clientBio: room.clientBio || "",
        clientPhoto: room.clientPhoto || "",
        orderCode: room.orderCode || "",
        pinned: Boolean(room.pinned),
        permanent: room.expiresAt === null,
        expiresAt: room.expiresAt,
        unreadByAdmin: room.unreadByAdmin || 0,
        lastAdminSeenAt: room.lastAdminSeenAt || 0,
        lastClientSeenAt: room.lastClientSeenAt || 0,
        createdAt: room.createdAt || now,
        updatedAt: room.updatedAt || now,
        messages: (room.messages || []).slice(-MAX_CHAT_MESSAGES).map((m) => ({
          id: m.id,
          sender: m.sender,
          author: m.author,
          text: m.text || "",
          replyTo: m.replyTo || null,
          reactions: m.reactions || {},
          seen: Boolean(m.seen),
          edited: Boolean(m.edited),
          actionUrl: m.actionUrl || "",
          actionLabel: m.actionLabel || "",
          timeUtc: m.timeUtc || "",
        })),
      });
    }
    return out;
  }

  function persistChats() {
    const data = serializeChatsForStorage();
    cloudStore.saveLocalJson(chatsPath, data);
    if (cloudStore.enabled) {
      cloudStore.setJson("chats", data).catch(() => {});
    }
  }

  function restoreChatRecord(raw) {
    if (!raw || !raw.token || activeChats.has(raw.token)) return;
    const now = Date.now();
    const isPerm = raw.permanent === true || raw.expiresAt === null || raw.expiresAt === undefined;
    const expiresAt = isPerm ? null : Number(raw.expiresAt);
    if (!isPerm && now >= expiresAt) return;
    let timer = null;
    if (!isPerm) {
      const delay = Math.max(1000, expiresAt - now);
      timer = setTimeout(() => deleteChatRoom(raw.token), delay);
      if (typeof timer.unref === "function") timer.unref();
    }
    const clientPhoto = raw.clientPhoto && decodeValidatedImageDataUrl(raw.clientPhoto) ? raw.clientPhoto : "";
    const clientPhotoObj = clientPhoto ? decodeValidatedImageDataUrl(clientPhoto) : null;
    const room = {
      token: String(raw.token),
      clientCsrf: String(raw.clientCsrf || crypto.randomBytes(16).toString("base64url")),
      clientName: String(raw.clientName || "").trim().slice(0, 60),
      clientBio: String(raw.clientBio || "Olá! Estou usando o App Natal").trim().slice(0, 140),
      clientPhoto,
      clientPhotoObj,
      orderCode: String(raw.orderCode || "").trim().slice(0, 24),
      pinned: Boolean(raw.pinned),
      permanent: isPerm,
      messages: Array.isArray(raw.messages) ? raw.messages.slice(-MAX_CHAT_MESSAGES) : [],
      images: new Map(),
      audios: new Map(),
      activeCall: null,
      typingAdminUntil: 0,
      typingClientUntil: 0,
      lastAdminSeenAt: Number(raw.lastAdminSeenAt || 0),
      lastClientSeenAt: Number(raw.lastClientSeenAt || 0),
      unreadByAdmin: Number(raw.unreadByAdmin || 0),
      createdAt: Number(raw.createdAt || now),
      updatedAt: Number(raw.updatedAt || now),
      expiresAt,
      timer,
    };
    activeChats.set(room.token, room);
  }

  async function notifyAdminPush(title, body, tag = "app-natal", url = "/admin") {
    if (pushSubs.length === 0 || !isValidVapidKeys(vapidKeys)) return { sent: 0, total: 0 };
    const subject = publicUrlOverride && publicUrlOverride.startsWith("https://") ? publicUrlOverride : "";
    let sent = 0;
    let changed = false;
    const active = [];
    for (const sub of [...pushSubs]) {
      const result = await sendWebPush(sub, { title, body, tag, url }, vapidKeys, {
        fetchImpl: pushFetch,
        subject,
      });
      if (result.ok) {
        sent++;
        active.push(sub);
      } else if (result.expired) {
        changed = true;
      } else {
        active.push(sub);
      }
    }
    if (changed) {
      pushSubs = active;
      persistPushSubs();
    }
    return { sent, total: active.length };
  }

  let hydrationPromise = null;
  function ensureHydrated() {
    if (!cloudStore.enabled || cloudStore.status.hydrated) return Promise.resolve();
    if (hydrationPromise) return hydrationPromise;
    hydrationPromise = (async () => {
      try {
        const [remoteCatalog, remoteSettings, remoteCoupons, remoteOrders, remoteVapid, remoteSubs, remoteChats, remotePasskeys] = await Promise.all([
          cloudStore.getJson("catalog"),
          cloudStore.getJson("settings"),
          cloudStore.getJson("coupons"),
          cloudStore.getJson("orders"),
          cloudStore.getJson("vapid"),
          cloudStore.getJson("push_subs"),
          cloudStore.getJson("chats"),
          cloudStore.getJson("passkeys"),
        ]);

        if (Array.isArray(remoteCatalog) && remoteCatalog.length > 0) {
          catalogItems = remoteCatalog;
          rebuildProductImageCache();
        }
        if (remoteSettings && typeof remoteSettings === "object" && !Array.isArray(remoteSettings)) {
          appSettings = { ...appSettings, ...remoteSettings };
          rebuildAdminProfileImage();
        }
        if (Array.isArray(remoteChats)) {
          for (const raw of remoteChats) restoreChatRecord(raw);
        }
        if (Array.isArray(remoteCoupons)) {
          couponsList = remoteCoupons;
        }
        if (Array.isArray(remotePasskeys) && remotePasskeys.length > 0) {
          const mergedPk = [];
          for (const pk of [...remotePasskeys, ...adminPasskeys]) {
            if (pk && pk.id && pk.publicKeySpkiB64 && !mergedPk.some((x) => x.id === pk.id)) {
              mergedPk.push(pk);
            }
          }
          adminPasskeys = mergedPk.slice(-12);
          cloudStore.saveLocalJson(passkeysPath, adminPasskeys);
        }
        if (!isValidVapidKeys({ publicKey: envVapidPub, privateKey: envVapidPriv })) {
          if (isValidVapidKeys(remoteVapid)) {
            vapidKeys = remoteVapid;
            cloudStore.saveLocalJson(vapidPath, vapidKeys);
          } else {
            await cloudStore.setJson("vapid", vapidKeys);
          }
        }
        if (Array.isArray(remoteSubs)) {
          const merged = [];
          for (const raw of [...remoteSubs, ...pushSubs]) {
            const clean = sanitizePushSubscription(raw, allowLocalPush);
            if (clean && !merged.some((s) => s.endpoint === clean.endpoint)) {
              merged.push(clean);
            }
          }
          pushSubs = merged.slice(-20);
        }
        if (Array.isArray(remoteOrders)) {
          const now = Date.now();
          for (const raw of remoteOrders) {
            if (!raw || !raw.code || storedOrders.has(raw.code)) continue;
            const exp = Number(raw.expiresAt || now + orderTtlMs);
            if (now >= exp) continue;
            const delay = Math.max(1000, exp - now);
            const timer = setTimeout(() => deleteOrder(raw.code), delay);
            if (typeof timer.unref === "function") timer.unref();
            const restored = { ...raw, pixQrBuffer: null, timer };
            storedOrders.set(restored.code, restored);
            if (restored.statusToken) ordersByStatusToken.set(restored.statusToken, restored);
            if (restored.mpPaymentId) ordersByMpPaymentId.set(restored.mpPaymentId, restored);
          }
        }
      } catch {
        // Segue com dados locais caso o banco esteja indisponível momentaneamente
      } finally {
        cloudStore.markHydrated();
      }
    })();
    return hydrationPromise;
  }
  if (cloudStore.enabled) {
    ensureHydrated().catch(() => {});
  }

  function hasAnyAvailableCoupon() {
    return couponsList.some((c) => !c.maxUses || (c.usedCount || 0) < c.maxUses);
  }

  const appMode = String(options.appMode ?? process.env.APP_MODE ?? "both").trim().toLowerCase();
  const enableEmbeddedMessenger = appMode !== "store";
  const activeLinks = new Map();
  const messenger = enableEmbeddedMessenger
    ? createMessengerModule({
        cloudStore,
        messengerPath: options.messengerPath,
        getVapidKeys: () => vapidKeys,
        pushFetch,
        allowLocalPush,
        getPublicOrigin: (req) => getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride),
      })
    : null;
  const storedOrders = new Map();
  const ordersByStatusToken = new Map();
  const ordersByMpPaymentId = new Map();
  const activeChats = new Map();
  const adminSessions = new Map();

  // Restaura conversas permanentes salvas localmente logo na inicialização
  const localChats = cloudStore.loadLocalJson(chatsPath, []);
  if (Array.isArray(localChats)) {
    for (const raw of localChats) restoreChatRecord(raw);
  }

  // Hub SSE de latência ultrabaixa (<20ms) para chat, pedidos, Pix e ligações WebRTC
  const adminSseClients = new Set();
  const chatSseClients = new Map();

  function writeSseEvent(res, eventName, dataObj) {
    try {
      res.write(`event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`);
    } catch {
      // Conexão encerrada
    }
  }

  function broadcastAdminEvent(eventName, dataObj) {
    for (const entry of [...adminSseClients]) {
      writeSseEvent(entry.res, eventName, dataObj);
    }
  }

  function broadcastChatEvent(roomToken, eventName, dataObj) {
    const set = chatSseClients.get(roomToken);
    if (!set) return;
    for (const res of [...set]) {
      writeSseEvent(res, eventName, dataObj);
    }
  }

  function markRoomMessagesSeen(room, viewerRole) {
    if (!room) return false;
    const now = Date.now();
    if (viewerRole === "admin") room.lastAdminSeenAt = now;
    else if (viewerRole === "client") room.lastClientSeenAt = now;

    let changed = false;
    for (const m of room.messages) {
      if (m.sender !== "system" && m.sender !== viewerRole && !m.seen) {
        m.seen = true;
        changed = true;
      }
    }
    if (viewerRole === "admin" && room.unreadByAdmin > 0) {
      room.unreadByAdmin = 0;
      changed = true;
    }
    if (changed) {
      broadcastChatEvent(room.token, "chat_update", { reason: "seen", roomToken: room.token });
      broadcastAdminEvent("chat_update", { reason: "seen", roomToken: room.token });
    }
    return changed;
  }

  function editChatMessage(room, msgId, newText, actorRole) {
    if (!room) return false;
    const clean = String(newText || "").trim().slice(0, 500);
    if (!clean) return false;
    const msg = room.messages.find((m) => m.id === msgId);
    if (!msg || msg.sender !== actorRole) return false;
    msg.text = clean;
    msg.edited = true;
    room.updatedAt = Date.now();
    persistChats();
    broadcastChatEvent(room.token, "chat_update", { reason: "edited", roomToken: room.token });
    broadcastAdminEvent("chat_update", { reason: "edited", roomToken: room.token });
    return true;
  }

  function sortChatsList() {
    return [...activeChats.values()].sort((a, b) => {
      if (Boolean(a.pinned) !== Boolean(b.pinned)) return a.pinned ? -1 : 1;
      return (b.updatedAt || 0) - (a.updatedAt || 0);
    });
  }

  function getAdminDisplayName() {
    return (appSettings.adminProfileName || "Atendimento · App Natal").trim();
  }

  function getAdminAvatarUrl() {
    return adminProfileImage ? "/img/profile/admin" : "";
  }

  function getClientAvatarUrl(room) {
    return room && room.clientPhotoObj ? `/img/profile/chat/${room.token}` : "";
  }

  function toggleChatReaction(room, msgId, emoji, actorRole) {
    if (!room || !ALLOWED_REACTIONS.has(emoji)) return false;
    const msg = room.messages.find((m) => m.id === msgId);
    if (!msg || msg.sender === "system") return false;
    if (!msg.reactions || typeof msg.reactions !== "object") msg.reactions = {};
    const list = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
    const idx = list.indexOf(actorRole);
    if (idx >= 0) {
      list.splice(idx, 1);
      if (list.length === 0) delete msg.reactions[emoji];
      else msg.reactions[emoji] = list;
    } else {
      msg.reactions[emoji] = [...list, actorRole];
    }
    room.updatedAt = Date.now();
    persistChats();
    broadcastChatEvent(room.token, "chat_update", { reason: "reaction", roomToken: room.token });
    broadcastAdminEvent("chat_update", { reason: "reaction", roomToken: room.token });
    return true;
  }

  const sseHeartbeat = setInterval(() => {
    for (const entry of [...adminSseClients]) {
      try {
        entry.res.write(": ping\n\n");
      } catch {
        adminSseClients.delete(entry);
      }
    }
    for (const [rt, set] of chatSseClients.entries()) {
      for (const res of [...set]) {
        try {
          res.write(": ping\n\n");
        } catch {
          set.delete(res);
        }
      }
      if (set.size === 0) chatSseClients.delete(rt);
    }
  }, 20_000);
  if (typeof sseHeartbeat.unref === "function") sseHeartbeat.unref();

  function loadStoredKeyRecord() {
    if (!fs.existsSync(keyFilePath)) return null;
    try {
      return JSON.parse(fs.readFileSync(keyFilePath, "utf8"));
    } catch {
      return null;
    }
  }

  function hasConfiguredAdminKey() {
    return Boolean(fixedPlainKey || loadStoredKeyRecord());
  }

  function verifyAdminLoginKey(providedKey) {
    if (fixedPlainKey) {
      return safeEqual(fixedPlainKey, providedKey);
    }
    const record = loadStoredKeyRecord();
    return verifyAdminKeyHash(providedKey, record);
  }

  function savePersonalAdminKey(plainKey) {
    const record = hashAdminKey(plainKey);
    fs.writeFileSync(keyFilePath, JSON.stringify(record, null, 2), { encoding: "utf8", mode: 0o600 });
  }

  function deleteLink(token) {
    const session = activeLinks.get(token);
    if (session) {
      clearTimeout(session.timer);
      activeLinks.delete(token);
    }
  }

  function deleteOrder(code) {
    const order = storedOrders.get(code);
    if (order) {
      clearTimeout(order.timer);
      if (order.statusToken) ordersByStatusToken.delete(order.statusToken);
      if (order.mpPaymentId) ordersByMpPaymentId.delete(order.mpPaymentId);
      order.pixQrBuffer = null;
      storedOrders.delete(code);
    }
  }

  function approveOrderPaymentAutomatically(order) {
    if (!order || order.paymentStatus === "Pago") return false;
    order.paymentStatus = "Pago";
    if (order.status === "Novo") {
      order.status = "Em preparo";
    }
    const room = order.chatToken ? getValidChatRoom(order.chatToken) : null;
    if (room) {
      appendChatMessage(
        room,
        "system",
        "Sistema",
        `Pagamento Pix confirmado automaticamente! Encomenda ${order.code} liberada para preparo.`
      );
    }
    persistOrders();
    broadcastAdminEvent("pix_paid", {
      code: order.code,
      totalFormatted: order.totalFormatted,
      clientName: order.linkLabel || "Cliente",
      title: `Pix confirmado · ${order.totalFormatted}`,
      body: `Encomenda ${order.code}${order.linkLabel ? ` (${order.linkLabel})` : ""} liberada automaticamente!`,
    });
    notifyAdminPush(
      `Pix confirmado · ${order.totalFormatted}`,
      `Encomenda ${order.code}${order.linkLabel ? ` (${order.linkLabel})` : ""} liberada automaticamente!`,
      `pix-${order.code}`,
      "/admin"
    ).catch(() => {});
    return true;
  }

  async function syncOrderPaymentWithMercadoPago(order, force = false) {
    if (!order || !order.mpPaymentId || order.paymentStatus === "Pago") {
      return order?.paymentStatus === "Pago";
    }
    const now = Date.now();
    if (!force && now - (order.lastMpCheckAt || 0) < 8000) {
      return false;
    }
    order.lastMpCheckAt = now;
    const mpData = await fetchMercadoPagoPayment(order.mpPaymentId);
    if (!mpData) return false;

    const amountOk = Number(mpData.transaction_amount || 0) >= Number(order.total || 0) - 0.01;
    const refOk = !mpData.external_reference || mpData.external_reference === order.code;
    if (mpData.status === "approved" && amountOk && refOk) {
      approveOrderPaymentAutomatically(order);
      return true;
    }
    return false;
  }

  function deleteChatRoom(token) {
    const room = activeChats.get(token);
    if (room) {
      if (room.timer) clearTimeout(room.timer);
      if (room.images) room.images.clear();
      if (room.audios) room.audios.clear();
      activeChats.delete(token);
      persistChats();
      broadcastChatEvent(token, "expired", { expired: true });
      const set = chatSseClients.get(token);
      if (set) {
        for (const res of [...set]) {
          try {
            res.end();
          } catch {}
        }
        chatSseClients.delete(token);
      }
      broadcastAdminEvent("chat_update", { reason: "closed", roomToken: token });
    }
  }

  function extendChatRoom(room, addMinutes = 60) {
    if (!room) return;
    if (addMinutes === 0 || room.expiresAt === null) {
      if (room.timer) clearTimeout(room.timer);
      room.timer = null;
      room.expiresAt = null;
      room.permanent = true;
      persistChats();
      return;
    }
    const now = Date.now();
    const base = Math.max(now, room.expiresAt);
    const maxAllowed = now + 48 * 60 * 60 * 1000;
    room.expiresAt = Math.min(maxAllowed, base + addMinutes * 60 * 1000);
    if (room.timer) clearTimeout(room.timer);
    const delay = Math.max(1000, room.expiresAt - now);
    room.timer = setTimeout(() => deleteChatRoom(room.token), delay);
    if (typeof room.timer.unref === "function") room.timer.unref();
    persistChats();
  }

  function createChatRoom({ clientName = "", clientBio = "", orderCode = "", ttlMinutes = 0, systemMessage = "" }) {
    purgeAllExpired();
    if (activeChats.size >= MAX_ACTIVE_CHATS) {
      const oldestKey = activeChats.keys().next().value;
      if (oldestKey) deleteChatRoom(oldestKey);
    }

    const token = crypto.randomBytes(24).toString("base64url");
    const clientCsrf = crypto.randomBytes(16).toString("base64url");
    const now = Date.now();

    const isPermanent = !options.overrideChatTtlMs && (!Number.isInteger(ttlMinutes) || ttlMinutes <= 0);
    let expiresAt = null;
    let timer = null;
    if (!isPermanent) {
      const parsedMin = Number.isInteger(ttlMinutes) && ttlMinutes >= 1 && ttlMinutes <= 1440 ? ttlMinutes : CHAT_DEFAULT_TTL_MINUTES;
      const ttlMs = options.overrideChatTtlMs ? Number(options.overrideChatTtlMs) : parsedMin * 60 * 1000;
      expiresAt = now + ttlMs;
      timer = setTimeout(() => deleteChatRoom(token), ttlMs);
      if (typeof timer.unref === "function") timer.unref();
    }

    const messages = [];
    if (systemMessage) {
      messages.push({
        id: crypto.randomBytes(6).toString("hex"),
        sender: "system",
        author: "Sistema",
        text: systemMessage,
        timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
      });
    }

    const room = {
      token,
      clientCsrf,
      clientName: String(clientName || "").trim().slice(0, 60),
      clientBio: String(clientBio || "Olá! Estou usando o App Natal").trim().slice(0, 140),
      clientPhoto: "",
      clientPhotoObj: null,
      orderCode: String(orderCode || "").trim().slice(0, 24),
      pinned: false,
      permanent: isPermanent,
      messages,
      images: new Map(),
      audios: new Map(),
      activeCall: null,
      typingAdminUntil: 0,
      typingClientUntil: 0,
      lastAdminSeenAt: 0,
      lastClientSeenAt: 0,
      unreadByAdmin: 0,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      timer,
    };
    activeChats.set(token, room);
    persistChats();
    return room;
  }

  function getValidChatRoom(token) {
    const room = activeChats.get(token);
    if (!room) return null;
    if (room.expiresAt !== null && Date.now() >= room.expiresAt) {
      deleteChatRoom(token);
      return null;
    }
    return room;
  }

  function appendChatMessage(room, sender, author, text, extra = {}) {
    const clean = String(text || "").trim().slice(0, 500);
    let imageId = "";
    let audioId = "";

    if (extra.imageData) {
      const decoded = decodeValidatedImageDataUrl(extra.imageData);
      if (decoded) {
        if (room.images.size >= MAX_CHAT_IMAGES) {
          const oldestImg = room.images.keys().next().value;
          if (oldestImg) room.images.delete(oldestImg);
        }
        imageId = crypto.randomBytes(8).toString("hex");
        room.images.set(imageId, decoded);
      }
    }

    if (extra.audioData) {
      const decodedAudio = decodeValidatedAudioDataUrl(extra.audioData);
      if (decodedAudio) {
        if (!room.audios) room.audios = new Map();
        if (room.audios.size >= MAX_CHAT_AUDIOS) {
          const oldestAud = room.audios.keys().next().value;
          if (oldestAud) room.audios.delete(oldestAud);
        }
        audioId = crypto.randomBytes(8).toString("hex");
        room.audios.set(audioId, decodedAudio);
      }
    }

    if (!clean && !imageId && !audioId && !extra.actionUrl) return false;

    let replyTo = null;
    if (extra.replyToId) {
      const target = room.messages.find((m) => m.id === extra.replyToId);
      if (target && target.sender !== "system") {
        replyTo = {
          id: target.id,
          author: target.sender === "admin" ? "Atendimento" : target.author || "Cliente",
          preview: (target.text || (target.audioId ? "🎤 Áudio" : target.imageId ? "📷 Foto" : "Mensagem")).slice(0, 70),
        };
      }
    }

    const now = Date.now();
    if (room.messages.length >= MAX_CHAT_MESSAGES) {
      const removed = room.messages.shift();
      if (removed && removed.imageId) room.images.delete(removed.imageId);
      if (removed && removed.audioId && room.audios) room.audios.delete(removed.audioId);
    }

    const newMsg = {
      id: crypto.randomBytes(6).toString("hex"),
      sender,
      author: String(author || "").trim().slice(0, 60),
      text: clean,
      imageId,
      audioId,
      replyTo,
      reactions: {},
      seen: false,
      actionUrl: extra.actionUrl || "",
      actionLabel: extra.actionLabel || "",
      timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
    };
    room.messages.push(newMsg);
    room.updatedAt = now;
    if (sender === "client") {
      room.typingClientUntil = 0;
      room.lastClientSeenAt = now;
      room.unreadByAdmin = (room.unreadByAdmin || 0) + 1;
      const preview = clean ? clean.slice(0, 90) : audioId ? "🎤 Mensagem de áudio" : "📷 Enviou uma foto";
      broadcastAdminEvent("chat_message", {
        roomToken: room.token,
        sender: "client",
        title: `Chat · ${room.clientName || "Cliente"}`,
        body: preview,
      });
      notifyAdminPush(
        `Chat · ${room.clientName || "Cliente"}`,
        preview,
        `chat-${room.token}`,
        "/admin"
      ).catch(() => {});
    } else if (sender === "admin") {
      room.typingAdminUntil = 0;
      room.lastAdminSeenAt = now;
      broadcastAdminEvent("chat_update", { reason: "admin_msg", roomToken: room.token });
    } else {
      broadcastAdminEvent("chat_update", { reason: "system_msg", roomToken: room.token });
    }
    broadcastChatEvent(room.token, "chat_update", {
      reason: "message",
      sender,
      roomToken: room.token,
      msgId: newMsg.id,
    });
    persistChats();
    return true;
  }

  function deleteSingleChatMessage(room, msgId) {
    const idx = room.messages.findIndex((m) => m.id === msgId);
    if (idx === -1) return false;
    const [removed] = room.messages.splice(idx, 1);
    if (removed && removed.imageId) {
      room.images.delete(removed.imageId);
    }
    if (removed && removed.audioId && room.audios) {
      room.audios.delete(removed.audioId);
    }
    persistChats();
    broadcastChatEvent(room.token, "chat_update", { reason: "deleted", roomToken: room.token });
    broadcastAdminEvent("chat_update", { reason: "deleted", roomToken: room.token });
    return true;
  }

  function clearChatMessages(room) {
    room.messages = [];
    room.images.clear();
    if (room.audios) room.audios.clear();
    room.unreadByAdmin = 0;
    persistChats();
    broadcastChatEvent(room.token, "chat_update", { reason: "cleared", roomToken: room.token });
    broadcastAdminEvent("chat_update", { reason: "cleared", roomToken: room.token });
  }

  function getAdminCounts() {
    let unreadChats = 0;
    for (const room of activeChats.values()) {
      unreadChats += room.unreadByAdmin || 0;
    }
    return {
      links: activeLinks.size,
      orders: storedOrders.size,
      chats: activeChats.size,
      unreadChats,
      products: catalogItems.length,
      coupons: couponsList.length,
      storeOpen: appSettings.storeOpen !== false,
    };
  }

  function purgeAllExpired() {
    const now = Date.now();
    for (const [token, s] of activeLinks.entries()) {
      if (now >= s.expiresAt) deleteLink(token);
    }
    for (const [code, o] of storedOrders.entries()) {
      if (now >= o.expiresAt) deleteOrder(code);
    }
    for (const [token, c] of activeChats.entries()) {
      if (c.expiresAt !== null && now >= c.expiresAt) deleteChatRoom(token);
    }
  }

  function createEphemeralLink(ttlMinutesInput, labelInput = "", inviteTemplateInput = "", phoneInput = "") {
    purgeAllExpired();
    if (activeLinks.size >= MAX_ACTIVE_LINKS) return null;

    const parsedMin = Number.isInteger(ttlMinutesInput) && ttlMinutesInput >= 1 && ttlMinutesInput <= 180
      ? ttlMinutesInput
      : DEFAULT_TTL_MINUTES;
    const ttlMinutes = parsedMin;
    const ttlMs = overrideTtlMs ?? ttlMinutes * 60 * 1000;
    const label = String(labelInput || "").trim().slice(0, 60);
    const inviteTemplate = String(inviteTemplateInput || "").trim().slice(0, 500);
    const phone = sanitizePhoneDigits(phoneInput);

    const token = crypto.randomBytes(24).toString("base64url");
    const csrf = crypto.randomBytes(16).toString("base64url");
    const createdAt = Date.now();
    const expiresAt = createdAt + ttlMs;

    const timer = setTimeout(() => activeLinks.delete(token), ttlMs);
    if (typeof timer.unref === "function") timer.unref();

    const record = { token, csrf, ttlMinutes, label, phone, inviteTemplate, views: 0, createdAt, expiresAt, timer };
    activeLinks.set(token, record);
    return record;
  }

  function getValidLink(token) {
    const session = activeLinks.get(token);
    if (!session) return null;
    if (Date.now() >= session.expiresAt) {
      deleteLink(token);
      return null;
    }
    return session;
  }

  async function saveOrderInRam(
    orderItems,
    couponRecord,
    paymentMethod,
    cashChangeFor,
    deliveryAddress,
    notes,
    linkLabel,
    publicOrigin,
    deliveryInfo = {}
  ) {
    purgeAllExpired();
    if (storedOrders.size >= MAX_STORED_ORDERS) {
      const oldestKey = storedOrders.keys().next().value;
      if (oldestKey) deleteOrder(oldestKey);
    }

    const settings = appSettings;
    const subtotal = Math.round(orderItems.reduce((acc, it) => acc + it.lineTotal, 0) * 100) / 100;
    let discount = 0;
    let couponCode = "";

    if (couponRecord) {
      couponCode = couponRecord.code;
      if (couponRecord.type === "fixed") {
        discount = Math.min(subtotal, Number(couponRecord.value || 0));
      } else {
        discount = (subtotal * Number(couponRecord.value || 0)) / 100;
      }
      discount = Math.round(Math.max(0, discount) * 100) / 100;
      couponRecord.usedCount = (couponRecord.usedCount || 0) + 1;
      persistCoupons();
    }

    const calc = computeDeliveryDetails({
      subtotal,
      fulfillmentType: deliveryInfo.fulfillmentType || "delivery",
      deliveryZone: deliveryInfo.deliveryZone || "",
      deliveryAddress,
      deliveryKm: deliveryInfo.deliveryKm ?? 0,
      settingsObj: settings,
    });
    const deliveryFee = calc.fee;
    const freeShippingApplied = calc.freeShippingApplied;
    const total = Math.round(Math.max(0, subtotal - discount + deliveryFee) * 100) / 100;

    const code = `PED-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
    const statusToken = crypto.randomBytes(20).toString("base64url");
    const now = Date.now();
    const expiresAt = now + orderTtlMs;
    const createdUtc = new Date(now).toISOString().replace("T", " ").slice(0, 19) + " UTC";

    const timer = setTimeout(() => deleteOrder(code), orderTtlMs);
    if (typeof timer.unref === "function") timer.unref();

    const first = orderItems[0] || { id: "", name: "", unitPriceFormatted: "R$ 0,00", variant: "", quantity: 0 };
    const paymentMethodLabel = PAYMENT_METHODS[paymentMethod] || PAYMENT_METHODS.pix;

    let mpPaymentId = "";
    let pixQrBuffer = null;
    let pixBrCode = "";

    if (paymentMethod === "pix" && total > 0) {
      const mpCharge = await createMercadoPagoPixCharge(code, total, linkLabel, publicOrigin);
      if (mpCharge) {
        mpPaymentId = mpCharge.mpPaymentId;
        pixBrCode = mpCharge.pixBrCode;
        pixQrBuffer = mpCharge.pixQrBuffer;
      } else if (settings.pixKey) {
        pixBrCode = buildPixBrCode({
          pixKey: settings.pixKey,
          merchantName: settings.pixMerchantName,
          merchantCity: settings.pixMerchantCity,
          amount: total,
          txid: code,
        });
      }
    }

    const chatRoom = createChatRoom({
      clientName: linkLabel,
      orderCode: code,
      ttlMinutes: 0,
      systemMessage: `Encomenda ${code} confirmada — ${formatOrderItemsInline({ items: orderItems })} · Total: ${formatBrl(total)} (${paymentMethodLabel})`,
    });

    const order = {
      code,
      statusToken,
      status: ORDER_STATUSES[0],
      paymentStatus: "Pendente",
      paymentMethod,
      paymentMethodLabel,
      cashChangeFor: paymentMethod === "cash" ? String(cashChangeFor || "").trim().slice(0, 20) : "",
      mpPaymentId,
      lastMpCheckAt: 0,
      pixBrCode,
      pixQrBuffer,
      chatToken: chatRoom.token,
      linkLabel,
      items: orderItems,
      itemId: first.id,
      itemName: first.name,
      itemPrice: first.unitPriceFormatted,
      variant: first.variant,
      quantity: first.quantity,
      subtotal,
      subtotalFormatted: formatBrl(subtotal),
      couponCode,
      discount,
      discountFormatted: formatBrl(discount),
      deliveryFee,
      freeShippingApplied,
      fulfillmentType: calc.fulfillmentType,
      deliveryZone: calc.matchedZone || "",
      deliveryKm: calc.km || 0,
      deliverySummary: calc.summaryLabel,
      deliveryFeeLabel: settings.deliveryFeeLabel || "Taxa de entrega",
      deliveryFeeFormatted: formatBrl(deliveryFee),
      total,
      totalFormatted: formatBrl(total),
      deliveryAddress,
      scheduledFor: String(deliveryInfo.scheduledFor || "").trim().slice(0, 60),
      notes,
      createdUtc,
      expiresAt,
      timer,
    };
    storedOrders.set(code, order);
    ordersByStatusToken.set(statusToken, order);
    if (mpPaymentId) {
      ordersByMpPaymentId.set(mpPaymentId, order);
    }
    persistOrders();
    broadcastAdminEvent("new_order", {
      code: order.code,
      totalFormatted: order.totalFormatted,
      clientName: order.linkLabel || "Cliente",
      title: `Nova encomenda · ${order.totalFormatted}`,
      body: `${order.code}${order.linkLabel ? ` (${order.linkLabel})` : ""} · ${order.paymentMethodLabel}`,
    });
    notifyAdminPush(
      `Nova encomenda · ${order.totalFormatted}`,
      `${order.code}${order.linkLabel ? ` (${order.linkLabel})` : ""} · ${order.paymentMethodLabel}`,
      `order-${order.code}`,
      "/admin"
    ).catch(() => {});
    return order;
  }

  // Sessão do painel admin SEM tempo limite (permanece ativa até clicar em Sair ou encerrar o servidor)
  const ADMIN_COOKIE_NAME = "natal_admin_sid";
  const adminLoginLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000, blockMs: 10 * 60 * 1000 });

  function parseAdminCookie(req) {
    const hdr = String(req.headers.cookie || "");
    for (const part of hdr.split(";")) {
      const idx = part.indexOf("=");
      if (idx > 0 && part.slice(0, idx).trim() === ADMIN_COOKIE_NAME) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return "";
  }

  function buildAdminCookie(token, req) {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket && req.socket.encrypted);
    return `${ADMIN_COOKIE_NAME}=${encodeURIComponent(token)}; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=${90 * 24 * 3600}${isHttps ? "; Secure" : ""}`;
  }

  function buildClearAdminCookie(req) {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket && req.socket.encrypted);
    return `${ADMIN_COOKIE_NAME}=; Path=/admin; HttpOnly; SameSite=Lax; Max-Age=0${isHttps ? "; Secure" : ""}`;
  }

  function createAdminSession() {
    const token = crypto.randomBytes(24).toString("base64url");
    const csrf = crypto.randomBytes(16).toString("base64url");
    adminSessions.set(token, { csrf, lastCreatedToken: "", flash: null });
    return token;
  }

  const sweep = setInterval(purgeAllExpired, 30_000);
  if (typeof sweep.unref === "function") sweep.unref();

  const server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const respHeaders = getResponseHeaders(req, publicUrlOverride);

    if (!["GET", "HEAD", "POST"].includes(method)) {
      res.writeHead(405, respHeaders);
      res.end();
      return;
    }

    const pathname = (req.url || "/").split("?")[0];

    // Healthcheck leve para hospedagens em nuvem e tela de carregamento local
    if ((method === "GET" || method === "HEAD") && pathname === "/health") {
      res.writeHead(200, {
        ...respHeaders,
        "Cross-Origin-Resource-Policy": "cross-origin",
        "Access-Control-Allow-Origin": "*",
        "Content-Type": "text/plain; charset=utf-8",
        "Content-Length": "2",
      });
      res.end(method === "HEAD" ? undefined : "ok");
      return;
    }

    // Service Worker PWA na raiz (escopo /): GET /sw.js
    if ((method === "GET" || method === "HEAD") && pathname === "/sw.js") {
      const swPath = path.join(SITE_DIR, "sw.js");
      if (!fs.existsSync(swPath)) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      const swBody = fs.readFileSync(swPath);
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "application/javascript; charset=utf-8",
        "Service-Worker-Allowed": "/",
        "Cache-Control": "no-cache, must-revalidate",
        "Content-Length": String(swBody.length),
      });
      res.end(method === "HEAD" ? undefined : swBody);
      return;
    }

    if ((method === "GET" || method === "HEAD") && (pathname.startsWith("/assets/") || pathname === "/robots.txt")) {
      serveStaticAsset(req, res, pathname, respHeaders);
      return;
    }

    await ensureHydrated();

    if (messenger && pathname.startsWith("/messenger")) {
      const handled = await messenger.handleRequest(req, res, pathname, method, respHeaders);
      if (handled) return;
    }

    // Foto de perfil do Admin: GET /img/profile/admin
    if (pathname === "/img/profile/admin" && (method === "GET" || method === "HEAD")) {
      if (!adminProfileImage) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": adminProfileImage.contentType,
        "Content-Length": String(adminProfileImage.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : adminProfileImage.buffer);
      return;
    }

    // Foto de perfil de um contato/cliente do chat: GET /img/profile/chat/<token>
    const profChatImgMatch = /^\/img\/profile\/chat\/([A-Za-z0-9_-]{20,64})$/.exec(pathname);
    if (profChatImgMatch && (method === "GET" || method === "HEAD")) {
      const room = getValidChatRoom(profChatImgMatch[1]);
      if (!room || !room.clientPhotoObj) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": room.clientPhotoObj.contentType,
        "Content-Length": String(room.clientPhotoObj.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : room.clientPhotoObj.buffer);
      return;
    }

    // Foto de produto servida de forma segura pela mesma origem (CSP img-src 'self'): GET /img/prod/<id>
    const prodImgMatch = /^\/img\/prod\/([A-Za-z0-9_-]{2,40})$/.exec(pathname);
    if (prodImgMatch && (method === "GET" || method === "HEAD")) {
      const imgObj = productImages.get(prodImgMatch[1]);
      if (!imgObj) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": imgObj.contentType,
        "Content-Length": String(imgObj.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : imgObj.buffer);
      return;
    }

    // Webhook oficial do Mercado Pago: POST /webhook/mercadopago
    if (pathname === "/webhook/mercadopago" && method === "POST") {
      if (!mpAccessToken) {
        sendJson(res, 200, { ok: true, ignored: true }, respHeaders);
        return;
      }
      let payload = {};
      try {
        payload = await readJsonBody(req, 16384);
      } catch {
        sendJson(res, 400, { error: "invalid_json" }, respHeaders);
        return;
      }
      const qIdx = (req.url || "").indexOf("?");
      const qParams = qIdx >= 0 ? new URLSearchParams((req.url || "").slice(qIdx + 1)) : new URLSearchParams();
      const paymentId = String(payload?.data?.id || qParams.get("data.id") || qParams.get("id") || "").replace(/[^0-9]/g, "");

      if (paymentId && !verifyMercadoPagoSignature(req, paymentId, mpWebhookSecret)) {
        sendJson(res, 401, { error: "invalid_signature" }, respHeaders);
        return;
      }

      if (paymentId) {
        const mpData = await fetchMercadoPagoPayment(paymentId);
        if (mpData && mpData.status === "approved") {
          const order =
            ordersByMpPaymentId.get(paymentId) ||
            (mpData.external_reference ? storedOrders.get(String(mpData.external_reference)) : null);
          if (order && Number(mpData.transaction_amount || 0) >= Number(order.total || 0) - 0.01) {
            approveOrderPaymentAutomatically(order);
          }
        }
      }
      sendJson(res, 200, { ok: true }, respHeaders);
      return;
    }

    // QR Code oficial Pix em RAM: GET /pedido-status/<statusToken>/qr.png
    const pixQrMatch = /^\/pedido-status\/([A-Za-z0-9_-]{20,64})\/qr\.png$/.exec(pathname);
    if (pixQrMatch && (method === "GET" || method === "HEAD")) {
      const order = ordersByStatusToken.get(pixQrMatch[1]);
      if (!order || !order.pixQrBuffer) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "image/png",
        "Content-Length": String(order.pixQrBuffer.length),
      });
      res.end(method === "HEAD" ? undefined : order.pixQrBuffer);
      return;
    }

    // Status de pagamento e rastreamento em tempo real para a tela do cliente: GET /pedido-status/<statusToken>/api
    const pixStatusMatch = /^\/pedido-status\/([A-Za-z0-9_-]{20,64})\/api$/.exec(pathname);
    if (pixStatusMatch && method === "GET") {
      const order = ordersByStatusToken.get(pixStatusMatch[1]);
      if (!order) {
        sendJson(res, 404, { found: false }, respHeaders);
        return;
      }
      if (order.paymentStatus !== "Pago" && order.mpPaymentId) {
        await syncOrderPaymentWithMercadoPago(order, false);
      }
      sendJson(
        res,
        200,
        {
          found: true,
          code: order.code,
          status: order.status,
          statusIndex: Math.max(0, ORDER_STATUSES.indexOf(order.status)),
          paymentStatus: order.paymentStatus,
          paymentMethodLabel: order.paymentMethodLabel || "Pix",
          paid: order.paymentStatus === "Pago",
        },
        respHeaders
      );
      return;
    }

    // Página de acompanhamento ao vivo da encomenda: GET /pedido-status/<statusToken>
    const trackPageMatch = /^\/pedido-status\/([A-Za-z0-9_-]{20,64})$/.exec(pathname);
    if (trackPageMatch && (method === "GET" || method === "HEAD")) {
      const order = ordersByStatusToken.get(trackPageMatch[1]);
      if (!order) {
        sendHtml(res, 404, renderNotFoundPage(), method, respHeaders);
        return;
      }
      if (order.paymentStatus !== "Pago" && order.mpPaymentId && method === "GET") {
        await syncOrderPaymentWithMercadoPago(order, false);
      }
      sendHtml(res, 200, renderOrderConfirmedPage(order, appSettings), method, respHeaders);
      return;
    }

    // Validação de cupom ao vivo no carrinho do cliente: GET /pedido/<token>/cupom?code=XXX
    const couponCheckMatch = /^\/pedido\/([A-Za-z0-9_-]{20,64})\/cupom$/.exec(pathname);
    if (couponCheckMatch && method === "GET") {
      const session = getValidLink(couponCheckMatch[1]);
      if (!session) {
        sendJson(res, 410, { valid: false, message: "Link expirado." }, respHeaders);
        return;
      }
      const qIdx = (req.url || "").indexOf("?");
      const qParams = qIdx >= 0 ? new URLSearchParams((req.url || "").slice(qIdx + 1)) : new URLSearchParams();
      const code = normalizeCouponCode(qParams.get("code") || "");
      if (!code) {
        sendJson(res, 200, { valid: false, empty: true, message: "" }, respHeaders);
        return;
      }
      const found = couponsList.find((c) => c.code === code);
      if (!found || (found.maxUses > 0 && (found.usedCount || 0) >= found.maxUses)) {
        sendJson(res, 200, { valid: false, message: `Cupom "${code}" inválido ou esgotado.` }, respHeaders);
        return;
      }
      const label = found.type === "fixed" ? `-${formatBrl(found.value)}` : `-${found.value}%`;
      sendJson(
        res,
        200,
        {
          valid: true,
          code: found.code,
          type: found.type,
          value: Number(found.value || 0),
          message: `Cupom ${found.code} aplicado (${label})!`,
        },
        respHeaders
      );
      return;
    }

    // Áudio em RAM de uma sala de chat: GET /chat/<token>/audio/<audioId>
    const chatAudioMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/audio\/([a-f0-9]{16})$/.exec(pathname);
    if (chatAudioMatch && (method === "GET" || method === "HEAD")) {
      const room = getValidChatRoom(chatAudioMatch[1]);
      if (!room) {
        res.writeHead(410, respHeaders);
        res.end();
        return;
      }
      const audObj = room.audios ? room.audios.get(chatAudioMatch[2]) : null;
      if (!audObj) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": audObj.contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(audObj.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : audObj.buffer);
      return;
    }

    // Stream SSE instantâneo da Sala de Chat do Cliente: GET /chat/<token>/events
    const chatSseMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/events$/.exec(pathname);
    if (chatSseMatch && method === "GET") {
      const room = getValidChatRoom(chatSseMatch[1]);
      if (!room) {
        res.writeHead(410, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(": connected\n\n");
      let set = chatSseClients.get(room.token);
      if (!set) {
        set = new Set();
        chatSseClients.set(room.token, set);
      }
      set.add(res);
      markRoomMessagesSeen(room, "client");
      broadcastAdminEvent("presence", { roomToken: room.token, role: "client", online: true });
      // Se o atendimento já estiver ligando há <45s, entrega a chamada na tela imediatamente!
      if (room.activeCall && room.activeCall.from === "admin" && Date.now() - room.activeCall.createdAt < 45000) {
        writeSseEvent(res, "call", room.activeCall);
      }
      req.on("close", () => {
        const cur = chatSseClients.get(room.token);
        if (cur) {
          cur.delete(res);
          if (cur.size === 0) {
            chatSseClients.delete(room.token);
            broadcastAdminEvent("presence", { roomToken: room.token, role: "client", online: false });
          }
        }
      });
      return;
    }

    // Sinalização WebRTC (voz/vídeo) enviada pelo Cliente: POST /chat/<token>/call/signal
    const chatCallMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/call\/signal$/.exec(pathname);
    if (chatCallMatch && method === "POST") {
      const room = getValidChatRoom(chatCallMatch[1]);
      if (!room) {
        sendJson(res, 410, { expired: true }, respHeaders);
        return;
      }
      let sig = null;
      try {
        sig = await readJsonBody(req, 65536);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return;
      }
      if (!safeEqual(room.clientCsrf, String(sig?.csrf || ""))) {
        sendJson(res, 403, { ok: false }, respHeaders);
        return;
      }
      const sigType = String(sig?.type || "").trim();
      const callType = sig?.callType === "video" ? "video" : "audio";
      if (!["offer", "answer", "ice", "reject", "hangup", "busy"].includes(sigType)) {
        sendJson(res, 400, { ok: false }, respHeaders);
        return;
      }
      const peerName = room.clientName || (room.orderCode ? `Pedido ${room.orderCode}` : "Cliente");
      const callEventPayload = {
        roomToken: room.token,
        from: "client",
        peerName,
        peerAvatarUrl: getClientAvatarUrl(room),
        type: sigType,
        callType,
        sdp: sig?.sdp || null,
        candidate: sig?.candidate || null,
        createdAt: Date.now(),
      };
      if (sigType === "offer") {
        room.activeCall = callEventPayload;
      } else if (["answer", "reject", "hangup", "busy"].includes(sigType)) {
        room.activeCall = null;
      }
      broadcastAdminEvent("call", callEventPayload);
      if (sigType === "offer") {
        appendChatMessage(
          room,
          "system",
          "Sistema",
          `${callType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} iniciada por ${peerName}.`
        );
        notifyAdminPush(
          `${callType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} · ${peerName}`,
          "Abra o App Natal agora para atender!",
          `call-${room.token}`,
          "/admin"
        ).catch(() => {});
      } else if (sigType === "hangup") {
        appendChatMessage(room, "system", "Sistema", "Ligação encerrada.");
      } else if (sigType === "reject") {
        appendChatMessage(room, "system", "Sistema", "📵 Ligação recusada.");
      }
      sendJson(res, 200, { ok: true }, respHeaders);
      return;
    }

    // Atualizar perfil do Cliente no chat: POST /chat/<token>/perfil
    const chatProfileMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/perfil$/.exec(pathname);
    if (chatProfileMatch && method === "POST") {
      const room = getValidChatRoom(chatProfileMatch[1]);
      if (!room) {
        sendHtml(res, 410, renderChatExpiredPage(), "GET", respHeaders);
        return;
      }
      let params;
      try {
        params = await readFormBody(req, MAX_CHAT_BODY_BYTES);
      } catch {
        sendHtml(res, 413, renderCustomerChatPage(room, "Foto de perfil muito grande.", appSettings, getAdminAvatarUrl()), "GET", respHeaders);
        return;
      }
      if (!safeEqual(room.clientCsrf, params.get("csrf") || "")) {
        sendHtml(res, 403, renderCustomerChatPage(room, "Sessão inválida.", appSettings, getAdminAvatarUrl()), "GET", respHeaders);
        return;
      }
      const nextName = (params.get("profile_name") || "").trim().slice(0, 60);
      const nextBio = (params.get("profile_bio") || "").trim().slice(0, 140);
      const rawPhoto = (params.get("profile_photo") || "").trim();
      const removePhoto = params.get("remove_photo") === "1";
      if (nextName.length >= 1) room.clientName = nextName;
      room.clientBio = nextBio || "Olá! Estou usando o App Natal";
      if (removePhoto) {
        room.clientPhoto = "";
        room.clientPhotoObj = null;
      } else if (rawPhoto) {
        const decoded = decodeValidatedImageDataUrl(rawPhoto);
        if (decoded) {
          room.clientPhoto = rawPhoto;
          room.clientPhotoObj = decoded;
        }
      }
      room.updatedAt = Date.now();
      persistChats();
      broadcastAdminEvent("chat_update", { reason: "profile", roomToken: room.token });
      res.writeHead(303, { ...respHeaders, Location: `/chat/${room.token}` });
      res.end();
      return;
    }

    // Editar própria mensagem pelo Cliente: POST /chat/<token>/edit
    const chatEditMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/edit$/.exec(pathname);
    if (chatEditMatch && method === "POST") {
      const room = getValidChatRoom(chatEditMatch[1]);
      if (!room) {
        sendJson(res, 410, { expired: true }, respHeaders);
        return;
      }
      try {
        const params = await readFormBody(req, 4096);
        if (!safeEqual(room.clientCsrf, params.get("csrf") || "")) {
          sendJson(res, 403, { ok: false }, respHeaders);
          return;
        }
        editChatMessage(room, (params.get("msg_id") || "").trim(), (params.get("text") || "").trim(), "client");
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          messagesHtml: renderChatMessagesHtml(room.messages, "client", room.token, null, room.clientCsrf, getAdminDisplayName()),
        },
        respHeaders
      );
      return;
    }

    // Reação rápida com emoji pelo Cliente: POST /chat/<token>/react
    const chatReactMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/react$/.exec(pathname);
    if (chatReactMatch && method === "POST") {
      const room = getValidChatRoom(chatReactMatch[1]);
      if (!room) {
        sendJson(res, 410, { expired: true }, respHeaders);
        return;
      }
      try {
        const params = await readFormBody(req, 2048);
        if (!safeEqual(room.clientCsrf, params.get("csrf") || "")) {
          sendJson(res, 403, { ok: false }, respHeaders);
          return;
        }
        toggleChatReaction(room, (params.get("msg_id") || "").trim(), (params.get("emoji") || "").trim(), "client");
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return;
      }
      sendJson(
        res,
        200,
        {
          ok: true,
          messagesHtml: renderChatMessagesHtml(room.messages, "client", room.token, null, room.clientCsrf),
        },
        respHeaders
      );
      return;
    }

    // Imagem em RAM de uma sala de chat: GET /chat/<token>/img/<imgId>
    const chatImgMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/img\/([a-f0-9]{16})$/.exec(pathname);
    if (chatImgMatch && (method === "GET" || method === "HEAD")) {
      const room = getValidChatRoom(chatImgMatch[1]);
      if (!room) {
        res.writeHead(410, respHeaders);
        res.end();
        return;
      }
      const imgObj = room.images.get(chatImgMatch[2]);
      if (!imgObj) {
        res.writeHead(404, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": imgObj.contentType,
        "Content-Length": String(imgObj.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : imgObj.buffer);
      return;
    }

    // Ping "Digitando..." do Cliente: POST /chat/<token>/api/typing
    const chatTypingMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/api\/typing$/.exec(pathname);
    if (chatTypingMatch && method === "POST") {
      const room = getValidChatRoom(chatTypingMatch[1]);
      if (!room) {
        sendJson(res, 410, { expired: true }, respHeaders);
        return;
      }
      try {
        const params = await readFormBody(req, 1024);
        if (safeEqual(room.clientCsrf, params.get("csrf") || "")) {
          room.typingClientUntil = Date.now() + TYPING_TTL_MS;
          room.lastClientSeenAt = Date.now();
          broadcastAdminEvent("typing", { roomToken: room.token, role: "client", typing: true });
        }
      } catch {
        // Ignora ping inválido
      }
      sendJson(res, 200, { ok: true }, respHeaders);
      return;
    }

    // API tempo real da Sala de Chat do Cliente: GET /chat/<token>/api/messages
    const chatApiMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})\/api\/messages$/.exec(pathname);
    if (chatApiMatch && method === "GET") {
      const room = getValidChatRoom(chatApiMatch[1]);
      if (!room) {
        sendJson(res, 410, { expired: true }, respHeaders);
        return;
      }
      markRoomMessagesSeen(room, "client");
      const last = room.messages[room.messages.length - 1];
      sendJson(
        res,
        200,
        {
          expired: false,
          remainingText: room.expiresAt === null ? "Sempre disponível" : formatRemaining(room.expiresAt - Date.now()),
          otherTyping: Date.now() < (room.typingAdminUntil || 0),
          peerOnline: adminSseClients.size > 0 || Date.now() - (room.lastAdminSeenAt || 0) < 20000,
          peerLastSeen: formatLastSeenUtc(room.lastAdminSeenAt),
          messageCount: room.messages.length,
          lastMsgId: last ? last.id : "",
          lastSender: last ? last.sender : "",
          messagesHtml: renderChatMessagesHtml(room.messages, "client", room.token, null, room.clientCsrf, getAdminDisplayName()),
        },
        respHeaders
      );
      return;
    }

    // Sala de Chat do Cliente: /chat/<token>
    const chatMatch = /^\/chat\/([A-Za-z0-9_-]{20,64})$/.exec(pathname);
    if (chatMatch) {
      const chatToken = chatMatch[1];
      const isLiveAjax = req.headers["x-live"] === "1";
      const room = getValidChatRoom(chatToken);
      if (!room) {
        if (isLiveAjax) {
          sendJson(res, 410, { expired: true }, respHeaders);
        } else {
          sendHtml(res, 410, renderChatExpiredPage(), method, respHeaders);
        }
        return;
      }

      if (method === "GET" || method === "HEAD") {
        sendHtml(res, 200, renderCustomerChatPage(room, "", appSettings, getAdminAvatarUrl()), method, respHeaders);
        return;
      }

      if (method === "POST") {
        let params;
        try {
          params = await readFormBody(req, MAX_CHAT_BODY_BYTES);
        } catch {
          if (isLiveAjax) sendJson(res, 413, { error: "Mensagem ou foto muito grande." }, respHeaders);
          else sendHtml(res, 413, renderCustomerChatPage(room, "Mensagem ou foto muito grande."), "GET", respHeaders);
          return;
        }

        const freshRoom = getValidChatRoom(chatToken);
        if (!freshRoom) {
          if (isLiveAjax) sendJson(res, 410, { expired: true }, respHeaders);
          else sendHtml(res, 410, renderChatExpiredPage(), "GET", respHeaders);
          return;
        }

        if (!safeEqual(freshRoom.clientCsrf, params.get("csrf") || "")) {
          if (isLiveAjax) sendJson(res, 403, { error: "Sessão inválida." }, respHeaders);
          else sendHtml(res, 403, renderCustomerChatPage(freshRoom, "Sessão inválida. Atualize a página."), "GET", respHeaders);
          return;
        }

        const msgText = (params.get("message") || "").trim();
        const imageData = (params.get("image_data") || "").trim();
        const audioData = (params.get("audio_data") || "").trim();
        const replyToId = (params.get("reply_to") || "").trim();
        const appended = appendChatMessage(freshRoom, "client", freshRoom.clientName || "Cliente", msgText, {
          imageData,
          audioData,
          replyToId,
        });
        if (!appended) {
          if (isLiveAjax) sendJson(res, 400, { error: "Digite uma mensagem, grave um áudio ou anexe uma foto." }, respHeaders);
          else sendHtml(res, 400, renderCustomerChatPage(freshRoom, "Digite uma mensagem ou anexe uma foto."), "GET", respHeaders);
          return;
        }
        if (isLiveAjax) {
          const last = freshRoom.messages[freshRoom.messages.length - 1];
          sendJson(
            res,
            200,
            {
              ok: true,
              remainingText: freshRoom.expiresAt === null ? "Sempre disponível" : formatRemaining(freshRoom.expiresAt - Date.now()),
              otherTyping: Date.now() < (freshRoom.typingAdminUntil || 0),
              peerOnline: adminSseClients.size > 0 || Date.now() - (freshRoom.lastAdminSeenAt || 0) < 20000,
              peerLastSeen: formatLastSeenUtc(freshRoom.lastAdminSeenAt),
              messageCount: freshRoom.messages.length,
              lastMsgId: last ? last.id : "",
              lastSender: last ? last.sender : "",
              messagesHtml: renderChatMessagesHtml(freshRoom.messages, "client", freshRoom.token, null, freshRoom.clientCsrf, getAdminDisplayName()),
            },
            respHeaders
          );
          return;
        }
        res.writeHead(303, { ...respHeaders, Location: `/chat/${chatToken}` });
        res.end();
        return;
      }
    }

    // Página de encomenda do cliente (somente com link válido gerado pelo admin)
    const orderMatch = /^\/pedido\/([A-Za-z0-9_-]{20,64})$/.exec(pathname);
    if (orderMatch) {
      const token = orderMatch[1];
      const session = getValidLink(token);
      if (!session) {
        sendHtml(res, 410, renderExpiredPage(), method);
        return;
      }

      if (method === "GET" || method === "HEAD") {
        const openState = isStoreCurrentlyOpen(appSettings);
        if (!openState.open) {
          sendHtml(res, 503, renderStoreClosedPage(appSettings, openState), method, respHeaders);
          return;
        }
        if (method === "GET") {
          session.views = (session.views || 0) + 1;
        }
        sendHtml(
          res,
          200,
          renderOrderPage(token, session, catalogItems, appSettings, hasAnyAvailableCoupon()),
          method,
          respHeaders
        );
        return;
      }

      if (method === "POST") {
        const openState = isStoreCurrentlyOpen(appSettings);
        if (!openState.open) {
          sendHtml(res, 503, renderStoreClosedPage(appSettings, openState), "GET", respHeaders);
          return;
        }
        let params;
        try {
          params = await readFormBody(req);
        } catch {
          sendHtml(
            res,
            413,
            renderOrderPage(
              token,
              session,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              "Dados enviados excedem o tamanho permitido."
            ),
            "GET",
            respHeaders
          );
          return;
        }

        const freshSession = getValidLink(token);
        if (!freshSession) {
          sendHtml(res, 410, renderExpiredPage(), "GET", respHeaders);
          return;
        }

        const csrf = params.get("csrf") || "";
        if (!safeEqual(freshSession.csrf, csrf)) {
          sendHtml(
            res,
            403,
            renderOrderPage(
              token,
              freshSession,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              "Token de verificação inválido. Recarregue a página."
            ),
            "GET",
            respHeaders
          );
          return;
        }

        const enabledFulfillment = getEnabledFulfillmentModes(appSettings);
        const rawFulfillment = (params.get("fulfillment_type") || "").trim();
        const fulfillmentType = enabledFulfillment.includes(rawFulfillment) ? rawFulfillment : enabledFulfillment[0];
        const deliveryZone = (params.get("delivery_zone") || "").trim().slice(0, 60);
        const deliveryKmRaw = (params.get("delivery_km") || "").trim().slice(0, 12);
        const deliveryAddress = (params.get("delivery_address") || "").trim();
        const scheduledFor = appSettings.allowScheduling !== false ? (params.get("scheduled_for") || "").trim().slice(0, 60) : "";
        const notes = (params.get("notes") || "").trim().slice(0, 200);
        const couponInput = normalizeCouponCode(params.get("coupon_code") || "");
        const enabledPayments = getEnabledPaymentMethods(appSettings);
        const rawPayment = (params.get("payment_method") || "").trim();
        const paymentMethod = enabledPayments.includes(rawPayment) ? rawPayment : enabledPayments[0];
        const cashChangeFor = (params.get("cash_change_for") || "").trim().slice(0, 20);

        const quantities = {};
        const variants = {};
        const selectedAddonsMap = {};
        const selectedOrderItems = [];
        let stockErrorMsg = "";

        // Suporte a múltiplos itens (qty_<id> + var_<id> + addon_<id>_<idx>), verificando estoque
        for (const item of catalogItems) {
          if (item.paused) continue;
          const hasStock = typeof item.stock === "number" && item.stock >= 0;
          if (hasStock && item.stock === 0) continue;
          const qtyRaw = params.get(`qty_${item.id}`);
          if (qtyRaw !== null) {
            const qty = Number.parseInt(qtyRaw, 10);
            quantities[item.id] = qtyRaw;
            const vRaw = (params.get(`var_${item.id}`) || "").trim().slice(0, 40);
            variants[item.id] = vRaw;
            const itemAddons = Array.isArray(item.addons) ? item.addons : [];
            const chosenAddons = [];
            itemAddons.forEach((ad, idx) => {
              if (params.get(`addon_${item.id}_${idx}`) === "1") {
                chosenAddons.push({ name: ad.name, price: Number(ad.price || 0) });
              }
            });
            selectedAddonsMap[item.id] = chosenAddons.map((a) => a.name);
            if (Number.isInteger(qty) && qty >= 1 && qty <= 20) {
              if (hasStock && qty > item.stock) {
                stockErrorMsg = `Estoque insuficiente para "${item.name}" (disponível: ${item.stock} un.).`;
              }
              const addonsUnit = chosenAddons.reduce((acc, a) => acc + Number(a.price || 0), 0);
              const unitPrice = Math.round((parsePriceNumber(item) + addonsUnit) * 100) / 100;
              const chosenVar =
                vRaw && Array.isArray(item.variants) && item.variants.includes(vRaw)
                  ? vRaw
                  : Array.isArray(item.variants) && item.variants.length > 0
                    ? item.variants[0]
                    : "";
              const lineTotal = Math.round(unitPrice * qty * 100) / 100;
              selectedOrderItems.push({
                id: item.id,
                name: item.name,
                variant: chosenVar,
                addons: chosenAddons,
                quantity: qty,
                unitPrice,
                unitPriceFormatted: formatBrl(unitPrice),
                lineTotal,
                lineTotalFormatted: formatBrl(lineTotal),
              });
            }
          }
        }

        // Compatibilidade com formato antigo de item único (product_id + quantity)
        if (selectedOrderItems.length === 0 && params.get("product_id")) {
          const productId = (params.get("product_id") || "").trim();
          const qty = Number.parseInt(params.get("quantity") || "0", 10);
          const vRaw = (params.get("variant") || "").trim().slice(0, 40);
          const item = catalogItems.find((i) => i.id === productId);
          if (item && Number.isInteger(qty) && qty >= 1 && qty <= 20) {
            const unitPrice = parsePriceNumber(item);
            const chosenVar =
              vRaw && Array.isArray(item.variants) && item.variants.includes(vRaw)
                ? vRaw
                : Array.isArray(item.variants) && item.variants.length > 0
                  ? item.variants[0]
                  : "";
            const lineTotal = Math.round(unitPrice * qty * 100) / 100;
            selectedOrderItems.push({
              id: item.id,
              name: item.name,
              variant: chosenVar,
              quantity: qty,
              unitPrice,
              unitPriceFormatted: item.price,
              lineTotal,
              lineTotalFormatted: formatBrl(lineTotal),
            });
          }
        }

        const previous = {
          quantities,
          variants,
          addons: selectedAddonsMap,
          fulfillmentType,
          deliveryZone,
          deliveryKm: deliveryKmRaw,
          deliveryAddress,
          scheduledFor,
          notes,
          couponCode: couponInput,
          paymentMethod,
          cashChangeFor,
        };

        if (stockErrorMsg) {
          sendHtml(
            res,
            400,
            renderOrderPage(token, freshSession, catalogItems, appSettings, hasAnyAvailableCoupon(), stockErrorMsg, previous),
            "GET",
            respHeaders
          );
          return;
        }

        if (selectedOrderItems.length === 0) {
          sendHtml(
            res,
            400,
            renderOrderPage(
              token,
              freshSession,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              "Escolha a quantidade (pelo menos 1) de um ou mais produtos.",
              previous
            ),
            "GET",
            respHeaders
          );
          return;
        }

        const minOrderVal = Number(appSettings.minOrderValue || 0);
        const subtotalCheck = Math.round(selectedOrderItems.reduce((acc, it) => acc + it.lineTotal, 0) * 100) / 100;
        if (minOrderVal > 0 && subtotalCheck < minOrderVal) {
          sendHtml(
            res,
            400,
            renderOrderPage(
              token,
              freshSession,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              `O pedido mínimo é de ${formatBrl(minOrderVal)} (subtotal atual: ${formatBrl(subtotalCheck)}).`,
              previous
            ),
            "GET",
            respHeaders
          );
          return;
        }

        let matchedCoupon = null;
        if (couponInput) {
          const found = couponsList.find((c) => c.code === couponInput);
          if (!found || (found.maxUses > 0 && (found.usedCount || 0) >= found.maxUses)) {
            sendHtml(
              res,
              400,
              renderOrderPage(
                token,
                freshSession,
                catalogItems,
                appSettings,
                hasAnyAvailableCoupon(),
                `Cupom "${couponInput}" inválido ou esgotado.`,
                previous
              ),
              "GET",
              respHeaders
            );
            return;
          }
          matchedCoupon = found;
        }

        if (fulfillmentType === "delivery" && (deliveryAddress.length < 5 || deliveryAddress.length > 300)) {
          sendHtml(
            res,
            400,
            renderOrderPage(
              token,
              freshSession,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              "Informe um endereço de entrega válido (entre 5 e 300 caracteres).",
              previous
            ),
            "GET",
            respHeaders
          );
          return;
        }

        const deliveryValidation = computeDeliveryDetails({
          subtotal: subtotalCheck,
          fulfillmentType,
          deliveryZone,
          deliveryAddress,
          deliveryKm: deliveryKmRaw,
          settingsObj: appSettings,
        });
        if (deliveryValidation.error) {
          sendHtml(
            res,
            400,
            renderOrderPage(
              token,
              freshSession,
              catalogItems,
              appSettings,
              hasAnyAvailableCoupon(),
              deliveryValidation.error,
              previous
            ),
            "GET",
            respHeaders
          );
          return;
        }

        const finalDeliveryAddress =
          fulfillmentType === "pickup"
            ? appSettings.pickupAddress || "Retirada no local"
            : deliveryAddress;

        const linkLabel = freshSession.label;
        const publicOrigin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
        deleteLink(token);

        // Desconta estoque automaticamente dos produtos com estoque controlado
        let stockMutated = false;
        for (const ordered of selectedOrderItems) {
          const catItem = catalogItems.find((i) => i.id === ordered.id);
          if (catItem && typeof catItem.stock === "number" && catItem.stock >= 0) {
            catItem.stock = Math.max(0, catItem.stock - ordered.quantity);
            if (catItem.stock === 0) catItem.paused = true;
            stockMutated = true;
          }
        }
        if (stockMutated) persistCatalog();

        const order = await saveOrderInRam(
          selectedOrderItems,
          matchedCoupon,
          paymentMethod,
          cashChangeFor,
          finalDeliveryAddress,
          notes,
          linkLabel,
          publicOrigin,
          {
            fulfillmentType,
            deliveryZone,
            deliveryKm: deliveryKmRaw,
            scheduledFor,
          }
        );
        sendHtml(res, 200, renderOrderConfirmedPage(order, appSettings), "GET", respHeaders);
        return;
      }
    }

    // Configuração inicial da chave pessoal (apenas quando ainda não existe chave salva)
    if (pathname === "/admin/configurar" && method === "POST") {
      if (hasConfiguredAdminKey()) {
        res.writeHead(303, { ...PRIVACY_HEADERS, Location: "/admin" });
        res.end();
        return;
      }

      let params;
      try {
        params = await readFormBody(req);
      } catch {
        sendHtml(res, 413, renderAdminSetupPage("Requisição muito grande."));
        return;
      }

      const newKey = (params.get("new_key") || "").trim();
      const confirmKey = (params.get("confirm_key") || "").trim();
      if (newKey.length < 4 || newKey.length > 128) {
        sendHtml(res, 400, renderAdminSetupPage("A chave deve ter entre 4 e 128 caracteres."));
        return;
      }
      if (!safeEqual(newKey, confirmKey)) {
        sendHtml(res, 400, renderAdminSetupPage("As duas chaves digitadas não conferem."));
        return;
      }

      savePersonalAdminKey(newKey);
      const adminToken = createAdminSession();
      res.writeHead(303, {
        ...PRIVACY_HEADERS,
        "Set-Cookie": buildAdminCookie(adminToken, req),
        Location: `/admin/${adminToken}`,
      });
      res.end();
      return;
    }

    // WebAuthn / Face ID: opções de login (público, com rate limit)
    if (pathname === "/admin/webauthn/login-options" && method === "POST") {
      const ip = getClientIp(req);
      const rl = adminLoginLimiter.check(ip);
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: `Muitas tentativas. Aguarde ${Math.ceil(rl.retryAfterSec / 60)} min.` }, respHeaders);
        return;
      }
      if (!hasConfiguredAdminKey() || adminPasskeys.length === 0) {
        sendJson(res, 404, { ok: false, error: "Nenhum Face ID / Biometria cadastrado ainda." }, respHeaders);
        return;
      }
      const origin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
      const rpId = extractRpIdFromOrigin(origin);
      const challenge = issueWebauthnChallenge("login");
      sendJson(
        res,
        200,
        {
          ok: true,
          challenge,
          rpId,
          timeout: 60000,
          userVerification: "required",
          allowCredentials: adminPasskeys.map((pk) => ({
            id: pk.id,
            type: "public-key",
          })),
        },
        respHeaders
      );
      return;
    }

    // WebAuthn / Face ID: verificação criptográfica do login
    if (pathname === "/admin/webauthn/login-verify" && method === "POST") {
      const ip = getClientIp(req);
      const rl = adminLoginLimiter.check(ip);
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: `Muitas tentativas. Aguarde ${Math.ceil(rl.retryAfterSec / 60)} min.` }, respHeaders);
        return;
      }
      let body;
      try {
        body = await readJsonBody(req, 32768);
      } catch {
        sendJson(res, 400, { ok: false, error: "Dados inválidos." }, respHeaders);
        return;
      }
      const credId = String(body?.id || "").trim();
      const challenge = String(body?.challenge || "").trim();
      const stored = adminPasskeys.find((pk) => pk.id === credId);
      if (!stored || !consumeWebauthnChallenge(challenge, "login")) {
        adminLoginLimiter.recordFailure(ip);
        sendJson(res, 401, { ok: false, error: "Desafio expirado ou credencial não reconhecida." }, respHeaders);
        return;
      }
      const origin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
      const rpId = extractRpIdFromOrigin(origin);
      const check = verifyAuthenticationResponse({
        storedCredential: stored,
        clientDataJSONB64: body?.response?.clientDataJSON || "",
        authenticatorDataB64: body?.response?.authenticatorData || "",
        signatureB64: body?.response?.signature || "",
        expectedChallenge: challenge,
        expectedOrigin: origin,
        expectedRpId: rpId,
      });
      if (!check.ok) {
        adminLoginLimiter.recordFailure(ip);
        sendJson(res, 401, { ok: false, error: check.error || "Falha na verificação do Face ID." }, respHeaders);
        return;
      }
      adminLoginLimiter.reset(ip);
      stored.signCount = check.newSignCount || stored.signCount || 0;
      stored.lastUsedUtc = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
      persistPasskeys();
      const adminToken = createAdminSession();
      const bodyBuf = Buffer.from(JSON.stringify({ ok: true, redirectUrl: `/admin/${adminToken}` }), "utf8");
      res.writeHead(200, {
        ...respHeaders,
        "Set-Cookie": buildAdminCookie(adminToken, req),
        "Content-Type": "application/json; charset=utf-8",
        "Content-Length": String(bodyBuf.length),
      });
      res.end(bodyBuf);
      return;
    }

    // Entrada do Admin: /admin (configuração inicial ou login com chave pessoal + cookie HttpOnly + rate limit)
    if (pathname === "/admin") {
      if (!hasConfiguredAdminKey()) {
        sendHtml(res, 200, renderAdminSetupPage(), method, respHeaders);
        return;
      }

      if (method === "GET" || method === "HEAD") {
        const savedCookieToken = parseAdminCookie(req);
        if (savedCookieToken && adminSessions.has(savedCookieToken)) {
          res.writeHead(303, { ...respHeaders, Location: `/admin/${savedCookieToken}` });
          res.end();
          return;
        }
        const skipLoader = (req.url || "").includes("ready=1");
        sendHtml(res, 200, renderAdminLoginPage("", !skipLoader, adminPasskeys.length > 0), method, respHeaders);
        return;
      }

      if (method === "POST") {
        const ip = getClientIp(req);
        const rl = adminLoginLimiter.check(ip);
        if (!rl.allowed) {
          sendHtml(
            res,
            429,
            renderAdminLoginPage(`Muitas tentativas incorretas. Aguarde ${Math.ceil(rl.retryAfterSec / 60)} min e tente novamente.`, false, adminPasskeys.length > 0)
          );
          return;
        }
        let params;
        try {
          params = await readFormBody(req);
        } catch {
          sendHtml(res, 413, renderAdminLoginPage("Requisição muito grande.", false, adminPasskeys.length > 0));
          return;
        }
        const providedKey = (params.get("admin_key") || "").trim();
        if (!verifyAdminLoginKey(providedKey)) {
          adminLoginLimiter.recordFailure(ip);
          sendHtml(res, 403, renderAdminLoginPage("Chave de acesso inválida.", false, adminPasskeys.length > 0));
          return;
        }
        adminLoginLimiter.reset(ip);
        const adminToken = createAdminSession();
        res.writeHead(303, {
          ...PRIVACY_HEADERS,
          "Set-Cookie": buildAdminCookie(adminToken, req),
          Location: `/admin/${adminToken}`,
        });
        res.end();
        return;
      }
    }

    // Stream SSE instantâneo do Painel Admin: GET /admin/<token>/events
    const adminSseMatch = /^\/admin\/([A-Za-z0-9_-]{20,64})\/events$/.exec(pathname);
    if (adminSseMatch && method === "GET") {
      const adminToken = adminSseMatch[1];
      const adminSession = adminSessions.get(adminToken);
      if (!adminSession) {
        res.writeHead(403, respHeaders);
        res.end();
        return;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(": connected\n\n");
      const entry = { res, adminToken };
      adminSseClients.add(entry);
      for (const room of activeChats.values()) {
        room.lastAdminSeenAt = Date.now();
        broadcastChatEvent(room.token, "presence", { role: "admin", online: true });
        // Se algum cliente estiver chamando há <45s, entrega a ligação recebida na tela imediatamente!
        if (room.activeCall && room.activeCall.from === "client" && Date.now() - room.activeCall.createdAt < 45000) {
          writeSseEvent(res, "call", room.activeCall);
        }
      }
      req.on("close", () => {
        adminSseClients.delete(entry);
        if (adminSseClients.size === 0) {
          for (const room of activeChats.values()) {
            broadcastChatEvent(room.token, "presence", { role: "admin", online: false });
          }
        }
      });
      return;
    }

    // Ping "Digitando..." do Admin: POST /admin/<token>/api/chat-typing
    const adminTypingMatch = /^\/admin\/([A-Za-z0-9_-]{20,64})\/api\/chat-typing$/.exec(pathname);
    if (adminTypingMatch && method === "POST") {
      const adminSession = adminSessions.get(adminTypingMatch[1]);
      if (!adminSession) {
        sendJson(res, 403, { expired: true }, respHeaders);
        return;
      }
      try {
        const params = await readFormBody(req, 1024);
        if (safeEqual(adminSession.csrf, params.get("csrf") || "")) {
          const room = getValidChatRoom((params.get("chat_token") || "").trim());
          if (room) {
            room.typingAdminUntil = Date.now() + TYPING_TTL_MS;
            room.lastAdminSeenAt = Date.now();
            broadcastChatEvent(room.token, "typing", { role: "admin", typing: true });
          }
        }
      } catch {
        // Ignora ping inválido
      }
      sendJson(res, 200, { ok: true }, respHeaders);
      return;
    }

    // API tempo real do Painel Admin: GET /admin/<token>/api/live
    const adminLiveMatch = /^\/admin\/([A-Za-z0-9_-]{20,64})\/api\/live$/.exec(pathname);
    if (adminLiveMatch && method === "GET") {
      const adminToken = adminLiveMatch[1];
      const adminSession = adminSessions.get(adminToken);
      if (!adminSession) {
        sendJson(res, 403, { expired: true }, respHeaders);
        return;
      }
      purgeAllExpired();
      const queryIdx = (req.url || "").indexOf("?");
      const q = queryIdx >= 0 ? new URLSearchParams((req.url || "").slice(queryIdx + 1)) : new URLSearchParams();
      const tab = q.get("tab") || "links";
      const selectedChatToken = q.get("chat") || "";

      const ordersList = [...storedOrders.values()].reverse();
      const totalRevenue = ordersList.reduce((acc, o) => acc + Number(o.total || 0), 0);
      const paidRevenue = ordersList
        .filter((o) => o.paymentStatus === "Pago")
        .reduce((acc, o) => acc + Number(o.total || 0), 0);
      const newOrders = ordersList.filter((o) => o.status === "Novo").length;
      const avgTicket = ordersList.length > 0 ? totalRevenue / ordersList.length : 0;
      const publicOrigin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);

      const payload = {
        counts: getAdminCounts(),
        stats: {
          links: activeLinks.size,
          orders: ordersList.length,
          newOrders,
          avgTicket: formatBrl(avgTicket),
          revenue: formatBrl(totalRevenue),
          paidRevenue: formatBrl(paidRevenue),
        },
      };

      if (tab === "chat") {
        const chatsSorted = sortChatsList();
        const room = selectedChatToken ? getValidChatRoom(selectedChatToken) : null;
        if (room) {
          markRoomMessagesSeen(room, "admin");
          payload.counts = getAdminCounts();
          const last = room.messages[room.messages.length - 1];
          const adminCtx = { basePath: `/admin/${adminToken}`, csrf: adminSession.csrf };
          const clientOnline =
            (chatSseClients.get(room.token)?.size || 0) > 0 || Date.now() - (room.lastClientSeenAt || 0) < 20000;
          payload.chat = {
            exists: true,
            remainingText: room.expiresAt === null ? "Sempre disponível" : `Expira em ${formatRemaining(room.expiresAt - Date.now())}`,
            otherTyping: Date.now() < (room.typingClientUntil || 0),
            peerOnline: clientOnline,
            peerLastSeen: formatLastSeenUtc(room.lastClientSeenAt),
            messageCount: room.messages.length,
            lastMsgId: last ? last.id : "",
            lastSender: last ? last.sender : "",
            messagesHtml: renderChatMessagesHtml(room.messages, "admin", room.token, adminCtx, "", getAdminDisplayName()),
          };
        } else if (selectedChatToken) {
          payload.chat = { exists: false };
        }
        payload.sidebarCount = chatsSorted.length;
        payload.sidebarHtml = renderChatSidebarHtml(adminToken, chatsSorted, selectedChatToken);
      } else if (tab === "links") {
        const linksList = [...activeLinks.values()].reverse();
        payload.activeLinksCount = linksList.length;
        payload.activeLinksHtml = renderActiveLinksCardsHtml(adminToken, adminSession, linksList, appSettings, publicOrigin);
      } else if (tab === "encomendas") {
        const rawStatusFilter = (q.get("status") || "").trim();
        const statusFilter = ORDER_STATUSES.includes(rawStatusFilter) ? rawStatusFilter : "";
        const searchQuery = (q.get("q") || "").trim().slice(0, 80);
        const qNorm = searchQuery.toLowerCase();
        const filteredOrders = ordersList.filter((o) => {
          if (statusFilter && o.status !== statusFilter) return false;
          if (!qNorm) return true;
          const haystack = [
            o.code,
            o.linkLabel,
            o.deliveryAddress,
            o.notes,
            o.couponCode,
            formatOrderItemsInline(o),
          ]
            .filter(Boolean)
            .join(" ")
            .toLowerCase();
          return haystack.includes(qNorm);
        });
        payload.ordersFilteredCount = filteredOrders.length;
        payload.ordersSignature = ordersList.map((o) => `${o.code}:${o.status}:${o.paymentStatus}`).join("|");
        payload.ordersHtml = renderOrdersCardsHtml(adminToken, adminSession, filteredOrders, Boolean(statusFilter || searchQuery));
        payload.ordersDashboardHtml = renderOrdersFinancialDashboardHtml(ordersList);
      }

      sendJson(res, 200, payload, respHeaders);
      return;
    }

    // Painel autenticado do Admin (6 páginas separadas, sem limite de tempo)
    const adminMatch =
      /^\/admin\/([A-Za-z0-9_-]{20,64})(?:\/(links|encomendas|chat|produtos|cupons|config|imprimir|exportar-pedidos|exportar-csv|exportar-catalogo|exportar-backup|gerar-link|revogar-link|status-pedido|pagamento-pedido|verificar-pix|apagar-pedido|limpar-pedidos|criar-chat|chat-enviar|chat-enviar-link|chat-apagar-msg|chat-editar-msg|chat-reagir|chat-fixar|chat-limpar|chat-estender|encerrar-chat|perfil-admin|call-signal|adicionar-produto|editar-produto|pausar-produto|remover-produto|importar-catalogo|importar-backup|adicionar-cupom|remover-cupom|salvar-config|toggle-loja|testar-mp|testar-banco|push-inscrever|push-testar|webauthn-register-options|webauthn-register-verify|remover-faceid|sair))?(?:\/([A-Za-z0-9_-]{8,64}))?$/.exec(
        pathname
      );
    if (adminMatch) {
      const adminToken = adminMatch[1];
      const segment = adminMatch[2] || "";
      const subToken = adminMatch[3] || "";
      const adminSession = adminSessions.get(adminToken);
      if (!adminSession) {
        sendHtml(res, 403, renderAdminLoginPage("Sessão encerrada. Entre novamente com sua chave.", false, adminPasskeys.length > 0), method, respHeaders);
        return;
      }

      if (segment === "imprimir" && subToken && (method === "GET" || method === "HEAD")) {
        const order = storedOrders.get(subToken.toUpperCase());
        if (!order) {
          sendHtml(res, 404, renderNotFoundPage(), method, respHeaders);
          return;
        }
        sendHtml(res, 200, renderPrintableTicketHtml(order, appSettings.appName || "App Natal"), method, respHeaders);
        return;
      }

      if (segment === "exportar-pedidos" && (method === "GET" || method === "HEAD")) {
        purgeAllExpired();
        const reportText = buildOrdersTxtReport([...storedOrders.values()].reverse());
        const body = Buffer.from(reportText, "utf8");
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": "text/plain; charset=utf-8",
          "Content-Disposition": 'attachment; filename="encomendas-app-natal.txt"',
          "Content-Length": String(body.length),
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }

      if (segment === "exportar-csv" && (method === "GET" || method === "HEAD")) {
        purgeAllExpired();
        const csvText = buildOrdersCsvReport([...storedOrders.values()].reverse());
        const body = Buffer.from(csvText, "utf8");
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": "text/csv; charset=utf-8",
          "Content-Disposition": 'attachment; filename="encomendas-app-natal.csv"',
          "Content-Length": String(body.length),
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }

      if (segment === "exportar-backup" && (method === "GET" || method === "HEAD")) {
        const snapshot = {
          version: 1,
          exportedUtc: new Date().toISOString(),
          catalog: catalogItems,
          settings: appSettings,
          coupons: couponsList,
        };
        const body = Buffer.from(JSON.stringify(snapshot, null, 2) + "\n", "utf8");
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="app-natal-backup.json"',
          "Content-Length": String(body.length),
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }

      if (segment === "exportar-catalogo" && (method === "GET" || method === "HEAD")) {
        const body = Buffer.from(JSON.stringify(catalogItems, null, 2) + "\n", "utf8");
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": "application/json; charset=utf-8",
          "Content-Disposition": 'attachment; filename="catalog-backup.json"',
          "Content-Length": String(body.length),
        });
        res.end(method === "HEAD" ? undefined : body);
        return;
      }

      const pageSegments = new Set(["", "links", "encomendas", "chat", "produtos", "cupons", "config"]);
      if (pageSegments.has(segment) && (method === "GET" || method === "HEAD")) {
        purgeAllExpired();
        const linksList = [...activeLinks.values()].reverse();
        const ordersList = [...storedOrders.values()].reverse();
        const chatsSorted = sortChatsList();
        const publicOrigin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
        const lastToken = adminSession.lastCreatedToken;
        const flash = adminSession.flash;
        adminSession.lastCreatedToken = "";
        adminSession.flash = null;

        if (segment === "chat") {
          const selectedChat = (subToken ? getValidChatRoom(subToken) : null) || chatsSorted[0] || null;
          if (selectedChat) {
            markRoomMessagesSeen(selectedChat, "admin");
          }
          const counts = getAdminCounts();
          sendHtml(
            res,
            200,
            renderAdminChatPage(
              adminToken,
              adminSession,
              counts,
              chatsSorted,
              selectedChat,
              publicOrigin,
              flash,
              appSettings,
              getAdminAvatarUrl()
            ),
            method,
            respHeaders
          );
          return;
        }

        const counts = getAdminCounts();

        if (segment === "encomendas") {
          const queryIdx = (req.url || "").indexOf("?");
          const queryParams = queryIdx >= 0 ? new URLSearchParams((req.url || "").slice(queryIdx + 1)) : null;
          const rawStatusFilter = queryParams ? (queryParams.get("status") || "").trim() : "";
          const statusFilter = ORDER_STATUSES.includes(rawStatusFilter) ? rawStatusFilter : "";
          const searchQuery = queryParams ? (queryParams.get("q") || "").trim().slice(0, 80) : "";
          sendHtml(
            res,
            200,
            renderAdminOrdersPage(adminToken, adminSession, counts, ordersList, flash, statusFilter, searchQuery),
            method,
            respHeaders
          );
          return;
        }

        if (segment === "produtos") {
          sendHtml(
            res,
            200,
            renderAdminProductsPage(adminToken, adminSession, counts, catalogItems, flash),
            method,
            respHeaders
          );
          return;
        }

        if (segment === "cupons") {
          sendHtml(
            res,
            200,
            renderAdminCouponsPage(adminToken, adminSession, counts, couponsList, flash),
            method,
            respHeaders
          );
          return;
        }

        if (segment === "config") {
          sendHtml(
            res,
            200,
            renderAdminConfigPage(
              adminToken,
              adminSession,
              counts,
              appSettings,
              Boolean(mpAccessToken),
              publicOrigin,
              flash,
              {
                tokenWarning: mpTokenWarning,
                lastError: lastMpError,
                lastOkText: lastMpOkText,
              },
              {
                vapidPublicKey: vapidKeys.publicKey,
                pushCount: pushSubs.length,
                dbStatus: cloudStore.status,
                passkeys: adminPasskeys,
              }
            ),
            method,
            respHeaders
          );
          return;
        }

        sendHtml(
          res,
          200,
          renderAdminLinksPage(
            adminToken,
            adminSession,
            counts,
            linksList,
            ordersList,
            appSettings,
            publicOrigin,
            lastToken,
            flash
          ),
          method,
          respHeaders
        );
        return;
      }

      const action = segment;
      if (!pageSegments.has(action) && method === "POST") {
        // WebAuthn / Face ID: gerar opções de cadastro no aparelho do Admin
        if (action === "webauthn-register-options") {
          let body = null;
          try {
            body = await readJsonBody(req, 4096);
          } catch {
            sendJson(res, 400, { ok: false, error: "Requisição inválida." }, respHeaders);
            return;
          }
          if (!safeEqual(adminSession.csrf, String(body?.csrf || ""))) {
            sendJson(res, 403, { ok: false, error: "Sessão expirada." }, respHeaders);
            return;
          }
          const origin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
          const rpId = extractRpIdFromOrigin(origin);
          const challenge = issueWebauthnChallenge("register");
          sendJson(
            res,
            200,
            {
              ok: true,
              challenge,
              rp: { name: appSettings.appName || "App Natal", id: rpId },
              user: {
                id: Buffer.from("app-natal-admin").toString("base64url"),
                name: "admin",
                displayName: "Administrador · App Natal",
              },
              pubKeyCredParams: [
                { type: "public-key", alg: -7 },
                { type: "public-key", alg: -257 },
              ],
              timeout: 60000,
              attestation: "none",
              authenticatorSelection: {
                authenticatorAttachment: "platform",
                userVerification: "required",
                residentKey: "preferred",
              },
              excludeCredentials: adminPasskeys.map((pk) => ({ id: pk.id, type: "public-key" })),
            },
            respHeaders
          );
          return;
        }

        // WebAuthn / Face ID: validar e salvar nova credencial biométrica
        if (action === "webauthn-register-verify") {
          let body = null;
          try {
            body = await readJsonBody(req, 32768);
          } catch {
            sendJson(res, 400, { ok: false, error: "Dados inválidos." }, respHeaders);
            return;
          }
          if (!safeEqual(adminSession.csrf, String(body?.csrf || ""))) {
            sendJson(res, 403, { ok: false, error: "Sessão expirada." }, respHeaders);
            return;
          }
          const challenge = String(body?.challenge || "").trim();
          if (!consumeWebauthnChallenge(challenge, "register")) {
            sendJson(res, 400, { ok: false, error: "Desafio expirado. Tente novamente." }, respHeaders);
            return;
          }
          const origin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
          const rpId = extractRpIdFromOrigin(origin);
          const check = verifyRegistrationResponse({
            credentialId: body?.id || "",
            clientDataJSONB64: body?.response?.clientDataJSON || "",
            attestationObjectB64: body?.response?.attestationObject || "",
            publicKeySpkiB64: body?.response?.publicKey || "",
            expectedChallenge: challenge,
            expectedOrigin: origin,
            expectedRpId: rpId,
          });
          if (!check.ok) {
            sendJson(res, 400, { ok: false, error: check.error || "Não foi possível ativar o Face ID." }, respHeaders);
            return;
          }
          const deviceName = String(body?.deviceName || "").trim().slice(0, 40) || "Meu Aparelho";
          const createdUtc = new Date().toISOString().replace("T", " ").slice(0, 16) + " UTC";
          adminPasskeys = adminPasskeys.filter((pk) => pk.id !== check.credential.id);
          adminPasskeys.push({
            ...check.credential,
            deviceName,
            createdUtc,
            lastUsedUtc: "",
          });
          adminPasskeys = adminPasskeys.slice(-12);
          persistPasskeys();
          sendJson(res, 200, { ok: true, count: adminPasskeys.length }, respHeaders);
          return;
        }

        // Endpoint JSON para sinalização WebRTC (voz/vídeo) pelo Admin: POST /admin/<token>/call-signal
        if (action === "call-signal") {
          let sig = null;
          try {
            sig = await readJsonBody(req, 65536);
          } catch {
            sendJson(res, 400, { ok: false }, respHeaders);
            return;
          }
          if (!safeEqual(adminSession.csrf, String(sig?.csrf || ""))) {
            sendJson(res, 403, { ok: false }, respHeaders);
            return;
          }
          const chatToken = String(sig?.chat_token || "").trim();
          const room = getValidChatRoom(chatToken);
          if (!room) {
            sendJson(res, 410, { expired: true }, respHeaders);
            return;
          }
          const sigType = String(sig?.type || "").trim();
          const callType = sig?.callType === "video" ? "video" : "audio";
          if (!["offer", "answer", "ice", "reject", "hangup", "busy"].includes(sigType)) {
            sendJson(res, 400, { ok: false }, respHeaders);
            return;
          }
          const adminCallPayload = {
            roomToken: room.token,
            from: "admin",
            peerName: getAdminDisplayName(),
            peerAvatarUrl: getAdminAvatarUrl(),
            type: sigType,
            callType,
            sdp: sig?.sdp || null,
            candidate: sig?.candidate || null,
            createdAt: Date.now(),
          };
          if (sigType === "offer") {
            room.activeCall = adminCallPayload;
          } else if (["answer", "reject", "hangup", "busy"].includes(sigType)) {
            room.activeCall = null;
          }
          broadcastChatEvent(room.token, "call", adminCallPayload);
          if (sigType === "offer") {
            appendChatMessage(
              room,
              "system",
              "Sistema",
              `${callType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} iniciada por ${getAdminDisplayName()}.`
            );
          } else if (sigType === "hangup") {
            appendChatMessage(room, "system", "Sistema", "Ligação encerrada.");
          } else if (sigType === "reject") {
            appendChatMessage(room, "system", "Sistema", "📵 Ligação recusada.");
          }
          sendJson(res, 200, { ok: true }, respHeaders);
          return;
        }

        // Endpoint JSON para inscrição Web Push: POST /admin/<token>/push-inscrever
        if (action === "push-inscrever") {
          let bodyJson = null;
          try {
            bodyJson = await readJsonBody(req, 8192);
          } catch {
            sendJson(res, 400, { ok: false, error: "Payload inválido." }, respHeaders);
            return;
          }
          if (!safeEqual(adminSession.csrf, String(bodyJson?.csrf || ""))) {
            sendJson(res, 403, { ok: false, error: "Token CSRF inválido." }, respHeaders);
            return;
          }
          const sub = sanitizePushSubscription(bodyJson?.subscription, allowLocalPush);
          if (!sub) {
            sendJson(res, 400, { ok: false, error: "Inscrição Push inválida ou provedor não suportado." }, respHeaders);
            return;
          }
          pushSubs = pushSubs.filter((s) => s.endpoint !== sub.endpoint);
          pushSubs.push(sub);
          if (pushSubs.length > 20) pushSubs = pushSubs.slice(-20);
          persistPushSubs();
          sendJson(res, 200, { ok: true, count: pushSubs.length }, respHeaders);
          return;
        }

        let params;
        try {
          const largeActions = new Set(["chat-enviar", "adicionar-produto", "editar-produto", "importar-backup", "perfil-admin"]);
          const limit = largeActions.has(action) ? MAX_CHAT_BODY_BYTES : MAX_BODY_BYTES;
          params = await readFormBody(req, limit);
        } catch {
          res.writeHead(413, respHeaders);
          res.end();
          return;
        }
        if (!safeEqual(adminSession.csrf, params.get("csrf") || "")) {
          sendHtml(res, 403, renderAdminLoginPage("Token CSRF inválido."), "GET", respHeaders);
          return;
        }

        if (action === "toggle-loja") {
          appSettings = {
            ...appSettings,
            storeOpen: appSettings.storeOpen === false,
          };
          persistSettings();
          adminSession.flash = {
            type: "ok",
            message: appSettings.storeOpen ? "Loja ABERTA para novas encomendas!" : "Loja FECHADA temporariamente.",
          };
          const rawRet = (params.get("return_to") || "").trim();
          const safeRet = rawRet.startsWith(`/admin/${adminToken}`) ? rawRet : `/admin/${adminToken}`;
          res.writeHead(303, { ...respHeaders, Location: safeRet });
          res.end();
          return;
        }

        if (action === "gerar-link") {
          const customMinRaw = (params.get("custom_minutes") || "").trim();
          const presetMin = Number.parseInt(params.get("ttl_minutes") || String(DEFAULT_TTL_MINUTES), 10);
          const customMin = customMinRaw ? Number.parseInt(customMinRaw, 10) : Number.NaN;
          const ttlMin = Number.isInteger(customMin) && customMin >= 1 && customMin <= 180 ? customMin : presetMin;
          const label = params.get("link_label") || "";
          const inviteTemplate = params.get("invite_template") || "";
          const clientPhone = params.get("client_phone") || "";
          const created = createEphemeralLink(ttlMin, label, inviteTemplate, clientPhone);
          if (created) {
            adminSession.lastCreatedToken = created.token;
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}` });
          res.end();
          return;
        }

        if (action === "revogar-link") {
          const tokenToRevoke = (params.get("token") || "").trim();
          deleteLink(tokenToRevoke);
          adminSession.flash = { type: "ok", message: "Link removido imediatamente." };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}` });
          res.end();
          return;
        }

        if (action === "status-pedido") {
          const code = (params.get("order_code") || "").trim();
          const nextStatus = (params.get("status") || "").trim();
          const order = storedOrders.get(code);
          if (order && ORDER_STATUSES.includes(nextStatus)) {
            order.status = nextStatus;
            persistOrders();
            adminSession.flash = { type: "ok", message: `Encomenda ${code} atualizada para "${nextStatus}".` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/encomendas` });
          res.end();
          return;
        }

        if (action === "verificar-pix") {
          const code = (params.get("order_code") || "").trim();
          const order = storedOrders.get(code);
          if (order && order.mpPaymentId) {
            const approved = await syncOrderPaymentWithMercadoPago(order, true);
            adminSession.flash = approved
              ? { type: "ok", message: `Pix da encomenda ${code} confirmado e pedido liberado!` }
              : { type: "error", message: `Pix de ${code} ainda consta como pendente no Mercado Pago.` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/encomendas` });
          res.end();
          return;
        }

        if (action === "pagamento-pedido") {
          const code = (params.get("order_code") || "").trim();
          const nextPay = params.get("payment_status") === "Pago" ? "Pago" : "Pendente";
          const order = storedOrders.get(code);
          if (order) {
            order.paymentStatus = nextPay;
            persistOrders();
            const room = order.chatToken ? getValidChatRoom(order.chatToken) : null;
            if (room && nextPay === "Pago") {
              appendChatMessage(room, "system", "Sistema", `Pagamento da encomenda ${code} confirmado!`);
            }
            adminSession.flash = { type: "ok", message: `Pagamento de ${code} marcado como "${nextPay}".` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/encomendas` });
          res.end();
          return;
        }

        if (action === "apagar-pedido") {
          const code = (params.get("order_code") || "").trim();
          deleteOrder(code);
          persistOrders();
          adminSession.flash = { type: "ok", message: `Encomenda ${code} apagada.` };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/encomendas` });
          res.end();
          return;
        }

        if (action === "criar-chat") {
          const clientName = (params.get("client_name") || "").trim().slice(0, 60);
          const ttlRaw = params.get("ttl_minutes");
          const ttlMin = ttlRaw === null || ttlRaw === "" ? 0 : Number.parseInt(ttlRaw, 10);
          const room = createChatRoom({
            clientName: clientName || "Cliente",
            ttlMinutes: Number.isInteger(ttlMin) ? ttlMin : 0,
            systemMessage: "Conversa permanente iniciada! Você pode enviar mensagens, fotos, áudios e fazer ligações de voz ou vídeo a qualquer momento.",
          });
          adminSession.flash = { type: "ok", message: `Conversa com "${room.clientName}" criada.` };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/chat/${room.token}` });
          res.end();
          return;
        }

        if (action === "perfil-admin") {
          const nextName = (params.get("admin_profile_name") || "").trim().slice(0, 60) || "Atendimento · App Natal";
          const nextBio = (params.get("admin_profile_bio") || "").trim().slice(0, 140) || "Disponível para pedidos e atendimento.";
          const rawPhoto = (params.get("profile_photo") || "").trim();
          const removePhoto = params.get("remove_photo") === "1";
          let nextPhoto = appSettings.adminProfilePhoto || "";
          if (removePhoto) nextPhoto = "";
          if (rawPhoto && decodeValidatedImageDataUrl(rawPhoto)) nextPhoto = rawPhoto;
          appSettings = {
            ...appSettings,
            adminProfileName: nextName,
            adminProfileBio: nextBio,
            adminProfilePhoto: nextPhoto,
          };
          persistSettings();
          for (const room of activeChats.values()) {
            broadcastChatEvent(room.token, "chat_update", { reason: "admin_profile", roomToken: room.token });
          }
          adminSession.flash = { type: "ok", message: "Seu perfil do WhatsApp/Chat foi atualizado!" };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-fixar") {
          const chatToken = (params.get("chat_token") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            room.pinned = !Boolean(room.pinned);
            persistChats();
            adminSession.flash = {
              type: "ok",
              message: room.pinned ? "Conversa fixada no topo!" : "Conversa desafixada.",
            };
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-editar-msg") {
          const chatToken = (params.get("chat_token") || "").trim();
          const msgId = (params.get("msg_id") || "").trim();
          const text = (params.get("text") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            editChatMessage(room, msgId, text, "admin");
            const adminCtx = { basePath: `/admin/${adminToken}`, csrf: adminSession.csrf };
            sendJson(
              res,
              200,
              {
                ok: true,
                messagesHtml: renderChatMessagesHtml(room.messages, "admin", room.token, adminCtx, "", getAdminDisplayName()),
              },
              respHeaders
            );
            return;
          }
          sendJson(res, 410, { expired: true }, respHeaders);
          return;
        }

        if (action === "chat-enviar") {
          const isLiveAjax = req.headers["x-live"] === "1";
          const chatToken = (params.get("chat_token") || "").trim();
          const msgText = (params.get("message") || "").trim();
          const imageData = (params.get("image_data") || "").trim();
          const audioData = (params.get("audio_data") || "").trim();
          const replyToId = (params.get("reply_to") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            appendChatMessage(room, "admin", getAdminDisplayName(), msgText, { imageData, audioData, replyToId });
            room.unreadByAdmin = 0;
          }
          if (isLiveAjax) {
            if (!room) {
              sendJson(res, 410, { expired: true }, respHeaders);
              return;
            }
            const chatsSorted = sortChatsList();
            const last = room.messages[room.messages.length - 1];
            const adminCtx = { basePath: `/admin/${adminToken}`, csrf: adminSession.csrf };
            sendJson(
              res,
              200,
              {
                ok: true,
                remainingText: room.expiresAt === null ? "Sempre disponível" : `Expira em ${formatRemaining(room.expiresAt - Date.now())}`,
                otherTyping: Date.now() < (room.typingClientUntil || 0),
                peerOnline: (chatSseClients.get(room.token)?.size || 0) > 0 || Date.now() - (room.lastClientSeenAt || 0) < 20000,
                peerLastSeen: formatLastSeenUtc(room.lastClientSeenAt),
                messageCount: room.messages.length,
                lastMsgId: last ? last.id : "",
                lastSender: last ? last.sender : "",
                messagesHtml: renderChatMessagesHtml(room.messages, "admin", room.token, adminCtx, "", getAdminDisplayName()),
                sidebarCount: chatsSorted.length,
                sidebarHtml: renderChatSidebarHtml(adminToken, chatsSorted, chatToken),
                counts: getAdminCounts(),
              },
              respHeaders
            );
            return;
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-reagir") {
          const chatToken = (params.get("chat_token") || "").trim();
          const msgId = (params.get("msg_id") || "").trim();
          const emoji = (params.get("emoji") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            toggleChatReaction(room, msgId, emoji, "admin");
            const adminCtx = { basePath: `/admin/${adminToken}`, csrf: adminSession.csrf };
            sendJson(
              res,
              200,
              {
                ok: true,
                messagesHtml: renderChatMessagesHtml(room.messages, "admin", room.token, adminCtx),
              },
              respHeaders
            );
            return;
          }
          sendJson(res, 410, { expired: true }, respHeaders);
          return;
        }

        if (action === "chat-enviar-link") {
          const chatToken = (params.get("chat_token") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            const created = createEphemeralLink(DEFAULT_TTL_MINUTES, room.clientName);
            if (created) {
              appendChatMessage(
                room,
                "admin",
                "Atendimento",
                "Enviei seu link exclusivo de encomenda (válido por 2 minutos):",
                {
                  actionUrl: `/pedido/${created.token}`,
                  actionLabel: "Abrir link de encomenda (2 min)",
                }
              );
              adminSession.flash = { type: "ok", message: "Link de encomenda (2 min) enviado direto no chat." };
            }
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-apagar-msg") {
          const isLiveAjax = req.headers["x-live"] === "1";
          const chatToken = (params.get("chat_token") || "").trim();
          const msgId = (params.get("msg_id") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            deleteSingleChatMessage(room, msgId);
          }
          if (isLiveAjax) {
            if (!room) {
              sendJson(res, 410, { expired: true }, respHeaders);
              return;
            }
            const chatsSorted = [...activeChats.values()].sort((a, b) => b.updatedAt - a.updatedAt);
            const adminCtx = { basePath: `/admin/${adminToken}`, csrf: adminSession.csrf };
            sendJson(
              res,
              200,
              {
                ok: true,
                messageCount: room.messages.length,
                messagesHtml: renderChatMessagesHtml(room.messages, "admin", room.token, adminCtx),
                sidebarHtml: renderChatSidebarHtml(adminToken, chatsSorted, chatToken),
              },
              respHeaders
            );
            return;
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-limpar") {
          const chatToken = (params.get("chat_token") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            clearChatMessages(room);
            adminSession.flash = { type: "ok", message: "Histórico desta conversa limpo da RAM." };
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "chat-estender") {
          const chatToken = (params.get("chat_token") || "").trim();
          const room = getValidChatRoom(chatToken);
          if (room) {
            extendChatRoom(room, 60);
            adminSession.flash = { type: "ok", message: "Tempo da sala estendido em +1 hora." };
          }
          res.writeHead(303, { ...respHeaders, Location: room ? `/admin/${adminToken}/chat/${chatToken}` : `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "encerrar-chat") {
          const chatToken = (params.get("chat_token") || "").trim();
          deleteChatRoom(chatToken);
          adminSession.flash = { type: "ok", message: "Conversa encerrada e apagada da memória RAM." };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/chat` });
          res.end();
          return;
        }

        if (action === "limpar-pedidos") {
          for (const code of [...storedOrders.keys()]) {
            deleteOrder(code);
          }
          persistOrders();
          adminSession.flash = { type: "ok", message: "Todas as encomendas foram apagadas." };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/encomendas` });
          res.end();
          return;
        }

        if (action === "adicionar-produto") {
          const name = (params.get("name") || "").trim().slice(0, 80);
          const priceValue = parseMoneyInput(params.get("price"));
          const description = (params.get("description") || "").trim().slice(0, 180);
          const category = (params.get("category") || "").trim().slice(0, 32);
          const rawStock = (params.get("stock") || "").trim();
          const stockNum = rawStock === "" ? -1 : Number.parseInt(rawStock, 10);
          const stock = Number.isInteger(stockNum) && stockNum >= 0 ? Math.min(9999, stockNum) : -1;
          const variants = parseVariantsInput(params.get("variants"));
          const addons = parseProductAddons(params.get("addons_text") || "");
          const rawPhoto = (params.get("image_data") || "").trim();
          const validPhoto = rawPhoto && decodeValidatedImageDataUrl(rawPhoto) ? rawPhoto : "";

          if (name.length < 2 || Number.isNaN(priceValue)) {
            adminSession.flash = { type: "error", message: "Informe um nome válido e um preço numérico (ex.: 49,90)." };
          } else if (catalogItems.length >= 100) {
            adminSession.flash = { type: "error", message: "Limite máximo de 100 produtos atingido." };
          } else {
            const newItem = {
              id: `item-${crypto.randomBytes(4).toString("hex")}`,
              name,
              category,
              stock,
              description,
              priceValue,
              price: formatBrl(priceValue),
              variants,
              addons,
              paused: stock === 0,
              imageData: validPhoto,
            };
            catalogItems = [...catalogItems, newItem];
            persistCatalog();
            adminSession.flash = { type: "ok", message: `Produto "${name}" adicionado ao catálogo.` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/produtos` });
          res.end();
          return;
        }

        if (action === "editar-produto") {
          const productId = (params.get("product_id") || "").trim();
          const name = (params.get("name") || "").trim().slice(0, 80);
          const priceValue = parseMoneyInput(params.get("price"));
          const description = (params.get("description") || "").trim().slice(0, 180);
          const category = (params.get("category") || "").trim().slice(0, 32);
          const rawStock = (params.get("stock") || "").trim();
          const stockNum = rawStock === "" ? -1 : Number.parseInt(rawStock, 10);
          const stock = Number.isInteger(stockNum) && stockNum >= 0 ? Math.min(9999, stockNum) : -1;
          const variants = parseVariantsInput(params.get("variants"));
          const addons = parseProductAddons(params.get("addons_text") || "");
          const rawPhoto = (params.get("image_data") || "").trim();
          const removePhoto = params.get("remove_photo") === "1";

          const idx = catalogItems.findIndex((item) => item.id === productId);
          if (idx === -1) {
            adminSession.flash = { type: "error", message: "Produto não encontrado." };
          } else if (name.length < 2 || Number.isNaN(priceValue)) {
            adminSession.flash = { type: "error", message: "Nome ou preço inválido ao editar produto." };
          } else {
            let nextPhoto = catalogItems[idx].imageData || "";
            if (removePhoto) nextPhoto = "";
            if (rawPhoto && decodeValidatedImageDataUrl(rawPhoto)) nextPhoto = rawPhoto;
            catalogItems[idx] = {
              ...catalogItems[idx],
              name,
              category,
              stock,
              description,
              priceValue,
              price: formatBrl(priceValue),
              variants,
              addons,
              paused: stock === 0 ? true : catalogItems[idx].paused && stock < 0 ? true : stock > 0 ? false : catalogItems[idx].paused,
              imageData: nextPhoto,
            };
            persistCatalog();
            adminSession.flash = { type: "ok", message: `Produto "${name}" atualizado.` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/produtos` });
          res.end();
          return;
        }

        if (action === "pausar-produto") {
          const productId = (params.get("product_id") || "").trim();
          const idx = catalogItems.findIndex((item) => item.id === productId);
          if (idx !== -1) {
            const nextPaused = !Boolean(catalogItems[idx].paused);
            catalogItems[idx] = { ...catalogItems[idx], paused: nextPaused };
            persistCatalog();
            adminSession.flash = {
              type: "ok",
              message: nextPaused
                ? `Produto "${catalogItems[idx].name}" pausado (marcado como Esgotado).`
                : `Produto "${catalogItems[idx].name}" reativado no catálogo.`,
            };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/produtos` });
          res.end();
          return;
        }

        if (action === "remover-produto") {
          const productId = (params.get("product_id") || "").trim();
          const before = catalogItems.length;
          catalogItems = catalogItems.filter((item) => item.id !== productId);
          if (catalogItems.length < before) {
            persistCatalog();
            adminSession.flash = { type: "ok", message: "Produto removido do catálogo." };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/produtos` });
          res.end();
          return;
        }

        if (action === "importar-catalogo") {
          const rawJson = (params.get("catalog_json") || "").trim();
          try {
            const parsed = JSON.parse(rawJson);
            if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 100) {
              throw new Error("INVALID_ARRAY");
            }
            const sanitized = parsed
              .map((entry) => {
                const name = String(entry?.name || "").trim().slice(0, 80);
                const priceValue =
                  typeof entry?.priceValue === "number" && Number.isFinite(entry.priceValue)
                    ? Math.round(Math.max(0, entry.priceValue) * 100) / 100
                    : parseMoneyInput(entry?.price);
                if (name.length < 2 || Number.isNaN(priceValue)) return null;
                const idRaw = String(entry?.id || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
                const variants = Array.isArray(entry?.variants)
                  ? parseVariantsInput(entry.variants.join(","))
                  : [];
                return {
                  id: idRaw || `item-${crypto.randomBytes(4).toString("hex")}`,
                  name,
                  description: String(entry?.description || "").trim().slice(0, 180),
                  priceValue,
                  price: formatBrl(priceValue),
                  variants,
                };
              })
              .filter(Boolean);
            if (sanitized.length === 0) throw new Error("EMPTY");
            catalogItems = sanitized;
            persistCatalog();
            adminSession.flash = { type: "ok", message: `Catálogo restaurado com ${sanitized.length} produto(s).` };
          } catch {
            adminSession.flash = { type: "error", message: "JSON inválido. Cole um backup válido de catálogo." };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/produtos` });
          res.end();
          return;
        }

        if (action === "adicionar-cupom") {
          const code = normalizeCouponCode(params.get("code") || "");
          const type = params.get("type") === "fixed" ? "fixed" : "percent";
          const value = parseMoneyInput(params.get("value"));
          const maxUsesRaw = Number.parseInt(params.get("max_uses") || "0", 10);
          const maxUses = Number.isInteger(maxUsesRaw) && maxUsesRaw >= 0 && maxUsesRaw <= 10000 ? maxUsesRaw : 0;

          if (code.length < 2 || Number.isNaN(value) || value <= 0 || (type === "percent" && value > 100)) {
            adminSession.flash = {
              type: "error",
              message: "Informe código válido e valor maior que 0 (porcentagem até 100%).",
            };
          } else if (couponsList.some((c) => c.code === code)) {
            adminSession.flash = { type: "error", message: `O cupom "${code}" já existe.` };
          } else if (couponsList.length >= 100) {
            adminSession.flash = { type: "error", message: "Limite máximo de 100 cupons atingido." };
          } else {
            couponsList = [...couponsList, { code, type, value, maxUses, usedCount: 0 }];
            persistCoupons();
            adminSession.flash = { type: "ok", message: `Cupom "${code}" criado com sucesso.` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/cupons` });
          res.end();
          return;
        }

        if (action === "remover-cupom") {
          const code = normalizeCouponCode(params.get("coupon_code") || "");
          const before = couponsList.length;
          couponsList = couponsList.filter((c) => c.code !== code);
          if (couponsList.length < before) {
            persistCoupons();
            adminSession.flash = { type: "ok", message: `Cupom "${code}" removido.` };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/cupons` });
          res.end();
          return;
        }

        if (action === "salvar-config") {
          const storeOpen = params.get("store_open") === "1";
          const allowDelivery = params.get("allow_delivery") === "1";
          const allowPickup = params.get("allow_pickup") === "1";
          const allowScheduling = params.get("allow_scheduling") === "1";
          const scheduleEnabled = params.get("schedule_enabled") === "1";
          const openTimeRaw = (params.get("open_time") || "08:00").trim();
          const closeTimeRaw = (params.get("close_time") || "22:00").trim();
          const openTime = /^\d{2}:\d{2}$/.test(openTimeRaw) ? openTimeRaw : "08:00";
          const closeTime = /^\d{2}:\d{2}$/.test(closeTimeRaw) ? closeTimeRaw : "22:00";
          const prepTimeText = (params.get("prep_time_text") || "").trim().slice(0, 40);
          const pickupAddress =
            (params.get("pickup_address") || "").trim().slice(0, 220) ||
            "Retirada no local — combine o endereço e horário pelo chat do pedido.";
          const rawCalcMode = (params.get("delivery_calc_mode") || "fixed").trim();
          const deliveryCalcMode = ["fixed", "zones", "distance"].includes(rawCalcMode) ? rawCalcMode : "fixed";
          const deliveryZonesText = (params.get("delivery_zones_text") || "").trim().slice(0, 3000);
          const deliveryBaseFee = parseMoneyInput(params.get("delivery_base_fee") ?? "0");
          const deliveryPerKm = parseMoneyInput(params.get("delivery_per_km") ?? "0");
          const deliveryFreeKmRaw = String(params.get("delivery_free_km") ?? "0").trim().replace(",", ".");
          const deliveryMaxKmRaw = String(params.get("delivery_max_km") ?? "0").trim().replace(",", ".");
          const deliveryFreeKm = deliveryFreeKmRaw === "" ? 0 : Number.parseFloat(deliveryFreeKmRaw);
          const deliveryMaxKm = deliveryMaxKmRaw === "" ? 0 : Number.parseFloat(deliveryMaxKmRaw);
          const closedMessage =
            (params.get("closed_message") || "").trim().slice(0, 200) ||
            "Estamos temporariamente fechados no momento. Voltamos em breve!";
          const feeLabel = (params.get("delivery_fee_label") || "").trim().slice(0, 40) || "Taxa de entrega";
          const deliveryFee = parseMoneyInput(params.get("delivery_fee"));
          const minOrderValue = parseMoneyInput(params.get("min_order_value") ?? "0");
          const freeShippingMin = parseMoneyInput(params.get("free_shipping_min") ?? "0");
          const whatsappNumber = sanitizePhoneDigits(params.get("whatsapp_number") || "");
          const pixKey = (params.get("pix_key") || "").trim().slice(0, 77);
          const pixMerchantName = sanitizePixAscii(params.get("pix_merchant_name") || "APP NATAL", 25, "APP NATAL");
          const pixMerchantCity = sanitizePixAscii(params.get("pix_merchant_city") || "SAO PAULO", 15, "SAO PAULO");
          const acceptPix = params.get("accept_pix") === "1";
          const acceptCardOnDelivery = params.get("accept_card") === "1";
          const acceptCashOnDelivery = params.get("accept_cash") === "1";
          const defaultInviteTemplate = (params.get("default_invite_template") || "").trim().slice(0, 500);

          if (
            Number.isNaN(deliveryFee) ||
            Number.isNaN(minOrderValue) ||
            Number.isNaN(freeShippingMin) ||
            Number.isNaN(deliveryBaseFee) ||
            Number.isNaN(deliveryPerKm) ||
            !Number.isFinite(deliveryFreeKm) ||
            deliveryFreeKm < 0 ||
            !Number.isFinite(deliveryMaxKm) ||
            deliveryMaxKm < 0 ||
            defaultInviteTemplate.length < 5
          ) {
            adminSession.flash = {
              type: "error",
              message: "Informe valores numéricos válidos (0 ou maior) para taxas, distância (km), pedido mínimo e frete grátis.",
            };
          } else if (!allowDelivery && !allowPickup) {
            adminSession.flash = {
              type: "error",
              message: "Mantenha pelo menos uma modalidade ativada (Entrega ou Retirada no local).",
            };
          } else if (!acceptPix && !acceptCardOnDelivery && !acceptCashOnDelivery) {
            adminSession.flash = { type: "error", message: "Mantenha pelo menos uma forma de pagamento ativada." };
          } else {
            appSettings = {
              ...appSettings,
              storeOpen,
              allowDelivery,
              allowPickup,
              allowScheduling,
              scheduleEnabled,
              openTime,
              closeTime,
              prepTimeText,
              pickupAddress,
              deliveryCalcMode,
              deliveryZonesText,
              deliveryBaseFee,
              deliveryPerKm,
              deliveryFreeKm: Math.round(deliveryFreeKm * 10) / 10,
              deliveryMaxKm: Math.round(deliveryMaxKm * 10) / 10,
              closedMessage,
              deliveryFee,
              deliveryFeeLabel: feeLabel,
              minOrderValue,
              freeShippingMin,
              whatsappNumber,
              pixKey,
              pixMerchantName,
              pixMerchantCity,
              acceptPix,
              acceptCardOnDelivery,
              acceptCashOnDelivery,
              defaultInviteTemplate,
            };
            persistSettings();
            adminSession.flash = { type: "ok", message: "Configurações de loja, retirada, cálculo automático de entrega e pagamento salvas!" };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "importar-backup") {
          const rawJson = (params.get("backup_json") || "").trim();
          try {
            const parsed = JSON.parse(rawJson);
            if (!parsed || typeof parsed !== "object") throw new Error("INVALID");
            if (Array.isArray(parsed.catalog) && parsed.catalog.length > 0 && parsed.catalog.length <= 100) {
              const sanitized = parsed.catalog
                .map((entry) => {
                  const name = String(entry?.name || "").trim().slice(0, 80);
                  const priceValue =
                    typeof entry?.priceValue === "number" && Number.isFinite(entry.priceValue)
                      ? Math.round(Math.max(0, entry.priceValue) * 100) / 100
                      : parseMoneyInput(entry?.price);
                  if (name.length < 2 || Number.isNaN(priceValue)) return null;
                  const idRaw = String(entry?.id || "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
                  const variants = Array.isArray(entry?.variants) ? parseVariantsInput(entry.variants.join(",")) : [];
                  const photo = entry?.imageData && decodeValidatedImageDataUrl(entry.imageData) ? entry.imageData : "";
                  return {
                    id: idRaw || `item-${crypto.randomBytes(4).toString("hex")}`,
                    name,
                    description: String(entry?.description || "").trim().slice(0, 180),
                    priceValue,
                    price: formatBrl(priceValue),
                    variants,
                    paused: Boolean(entry?.paused),
                    imageData: photo,
                  };
                })
                .filter(Boolean);
              if (sanitized.length > 0) {
                catalogItems = sanitized;
                persistCatalog();
              }
            }
            if (parsed.settings && typeof parsed.settings === "object" && !Array.isArray(parsed.settings)) {
              appSettings = { ...appSettings, ...parsed.settings };
              persistSettings();
            }
            if (Array.isArray(parsed.coupons)) {
              couponsList = parsed.coupons
                .filter((c) => c && typeof c.code === "string" && c.code.length >= 2)
                .slice(0, 100);
              persistCoupons();
            }
            adminSession.flash = { type: "ok", message: "Backup completo restaurado com sucesso!" };
          } catch {
            adminSession.flash = { type: "error", message: "JSON de backup inválido." };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "testar-mp") {
          const publicOrigin = getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride);
          const result = await testMercadoPagoConnection(publicOrigin);
          adminSession.flash = {
            type: result.ok ? "ok" : "error",
            message: result.message,
          };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "testar-banco") {
          const result = await cloudStore.testConnection();
          adminSession.flash = {
            type: result.ok ? "ok" : "error",
            message: result.message,
          };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "push-testar") {
          const resPush = await notifyAdminPush(
            "App Natal · Teste OK!",
            "As notificações Push na tela bloqueada estão funcionando perfeitamente!",
            "app-natal-test",
            "/admin"
          );
          adminSession.flash =
            resPush.sent > 0
              ? { type: "ok", message: `Notificação de teste enviada para ${resPush.sent} aparelho(s)!` }
              : { type: "error", message: "Nenhum aparelho recebeu o teste. Ative as notificações neste aparelho novamente." };
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "remover-faceid") {
          const credId = (params.get("cred_id") || "").trim();
          const before = adminPasskeys.length;
          adminPasskeys = adminPasskeys.filter((pk) => pk.id !== credId);
          if (adminPasskeys.length < before) {
            persistPasskeys();
            adminSession.flash = { type: "ok", message: "Aparelho de Face ID / Biometria removido." };
          }
          res.writeHead(303, { ...respHeaders, Location: `/admin/${adminToken}/config` });
          res.end();
          return;
        }

        if (action === "sair") {
          adminSessions.delete(adminToken);
          res.writeHead(303, {
            ...respHeaders,
            "Set-Cookie": buildClearAdminCookie(req),
            Location: "/admin",
          });
          res.end();
          return;
        }
      }
    }

    sendHtml(res, 404, renderNotFoundPage(), method);
  });

  server.hasConfiguredAdminKey = hasConfiguredAdminKey;
  server.on("close", () => {
    clearInterval(sweep);
    clearInterval(sseHeartbeat);
    if (messenger) messenger.shutdown();
    for (const entry of [...adminSseClients]) {
      try {
        entry.res.end();
      } catch {}
    }
    adminSseClients.clear();
    for (const [, set] of chatSseClients.entries()) {
      for (const res of [...set]) {
        try {
          res.end();
        } catch {}
      }
    }
    chatSseClients.clear();
    for (const token of [...activeLinks.keys()]) deleteLink(token);
    for (const code of [...storedOrders.keys()]) deleteOrder(code);
    for (const token of [...activeChats.keys()]) deleteChatRoom(token);
    adminSessions.clear();
  });

  return server;
}

const isDirectRun =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase();
if (isDirectRun) {
  const server = createAppServer();
  server.listen(PORT, HOST, () => {
    console.log(`App Natal ativo em http://${HOST}:${PORT}/admin (somente loopback).`);
    if (server.hasConfiguredAdminKey()) {
      console.log("Use a sua chave pessoal criada para entrar (sessao admin sem limite de tempo).");
    } else {
      console.log("Primeira execucao: abra o App Natal e crie a sua chave pessoal na tela inicial.");
    }
  });
}
