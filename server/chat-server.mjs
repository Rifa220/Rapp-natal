#!/usr/bin/env node
/**
 * Natal Chat — Servidor 100% Independente (Zero dependências externas)
 * - Roda separado do App Natal (Loja/Admin), em URL, porta, PWA e processo próprios.
 * - Serve o Natal Chat direto na raiz "/" (e também aceita "/messenger" por compatibilidade).
 * - ZERO rotas de /admin ou loja.
 */
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createCloudStore } from "./store.mjs";
import { createMessengerModule } from "./messenger.mjs";
import { generateVapidKeys, isValidVapidKeys } from "./webpush.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const SITE_DIR = path.join(PROJECT_ROOT, "site");
const DEFAULT_VAPID_FILE = path.join(__dirname, ".chat-vapid-keys.json");
const DEFAULT_MESSENGER_FILE = path.join(__dirname, ".messenger-state.json");

const HOST = process.env.HOST || "127.0.0.1";
const PORT = Number(process.env.PORT || 8090);
const ENV_PUBLIC_URL = (process.env.PUBLIC_URL || "").trim().replace(/\/+$/, "");

const SECURITY_HEADERS = {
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

const ALLOWED_ASSETS = new Map([
  ["/assets/messenger.css", { file: "assets/messenger.css", type: "text/css; charset=utf-8" }],
  ["/assets/messenger.js", { file: "assets/messenger.js", type: "application/javascript; charset=utf-8" }],
  ["/assets/logo.svg", { file: "assets/logo.svg", type: "image/svg+xml" }],
  ["/assets/icon-192.png", { file: "assets/icon-192.png", type: "image/png" }],
  ["/assets/icon-512.png", { file: "assets/icon-512.png", type: "image/png" }],
  ["/assets/apple-touch-icon.png", { file: "assets/apple-touch-icon.png", type: "image/png" }],
  ["/robots.txt", { file: "robots.txt", type: "text/plain; charset=utf-8" }],
]);

function buildStandaloneManifest() {
  return JSON.stringify(
    {
      id: "/",
      name: "Natal Chat",
      short_name: "Natal Chat",
      description: "Mensagens em tempo real, perfis, grupos, áudios, status 24h e chamadas de voz e vídeo em tela cheia.",
      lang: "pt-BR",
      start_url: "/",
      scope: "/",
      display: "standalone",
      display_override: ["standalone", "minimal-ui"],
      orientation: "any",
      background_color: "#0b141a",
      theme_color: "#0b141a",
      categories: ["social", "communication"],
      prefer_related_applications: false,
      icons: [
        { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png", purpose: "any" },
        { src: "/assets/icon-192.png", sizes: "192x192", type: "image/png", purpose: "maskable" },
        { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "any" },
        { src: "/assets/icon-512.png", sizes: "512x512", type: "image/png", purpose: "maskable" },
        { src: "/assets/logo.svg", sizes: "any", type: "image/svg+xml", purpose: "any" },
      ],
    },
    null,
    2
  );
}

function getPublicOrigin(req, fallbackPort, overrideUrl = "") {
  if (overrideUrl) return overrideUrl;
  const proto = String(req.headers["x-forwarded-proto"] || "").split(",")[0].trim() || (req.socket?.encrypted ? "https" : "http");
  const host = String(req.headers["x-forwarded-host"] || req.headers.host || `127.0.0.1:${fallbackPort}`).split(",")[0].trim();
  return `${proto}://${host}`;
}

export function createChatAppServer(options = {}) {
  const messengerPath = options.messengerPath || DEFAULT_MESSENGER_FILE;
  const vapidPath = options.vapidPath || DEFAULT_VAPID_FILE;
  const publicUrlOverride = options.publicUrl ?? ENV_PUBLIC_URL;
  const cloudStore =
    options.cloudStore ||
    createCloudStore({
      prefix: options.redisPrefix || process.env.CHAT_REDIS_PREFIX || "appnatal:v1:",
    });

  // Chaves VAPID para Web Push independente do Natal Chat
  let vapidKeys = null;
  const envPub = String(process.env.VAPID_PUBLIC_KEY || "").trim();
  const envPriv = String(process.env.VAPID_PRIVATE_KEY || "").trim();
  if (envPub && envPriv && isValidVapidKeys({ publicKey: envPub, privateKey: envPriv })) {
    vapidKeys = { publicKey: envPub, privateKey: envPriv };
  } else {
    const localVapid = cloudStore.loadLocalJson(vapidPath, null);
    if (isValidVapidKeys(localVapid)) {
      vapidKeys = localVapid;
    } else {
      vapidKeys = generateVapidKeys();
      cloudStore.saveLocalJson(vapidPath, vapidKeys);
    }
  }

  let server;
  const messenger = createMessengerModule({
    cloudStore,
    messengerPath,
    standaloneRoot: true,
    getVapidKeys: () => vapidKeys,
    pushFetch: options.pushFetch || globalThis.fetch,
    allowLocalPush: Boolean(options.allowLocalPush),
    getPublicOrigin: (req) => getPublicOrigin(req, server.address()?.port || PORT, publicUrlOverride),
  });

  const manifestBuf = Buffer.from(buildStandaloneManifest(), "utf8");

  server = http.createServer(async (req, res) => {
    const method = req.method || "GET";
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket?.encrypted);
    const respHeaders = isHttps
      ? { ...SECURITY_HEADERS, "Strict-Transport-Security": "max-age=63072000; includeSubDomains" }
      : { ...SECURITY_HEADERS };

    if (!["GET", "HEAD", "POST"].includes(method)) {
      res.writeHead(405, respHeaders);
      res.end();
      return;
    }

    let pathname = "/";
    try {
      pathname = new URL(req.url || "/", "http://localhost").pathname;
    } catch {
      res.writeHead(400, respHeaders);
      res.end();
      return;
    }

    if (pathname === "/health" && (method === "GET" || method === "HEAD")) {
      const body = Buffer.from(JSON.stringify({ status: "ok", app: "natal-chat", standalone: true }), "utf8");
      res.writeHead(200, { ...respHeaders, "Content-Type": "application/json; charset=utf-8", "Content-Length": String(body.length) });
      res.end(method === "HEAD" ? undefined : body);
      return;
    }

    // Manifest PWA próprio na raiz
    if ((pathname === "/manifest.webmanifest" || pathname === "/assets/chat-manifest.webmanifest") && (method === "GET" || method === "HEAD")) {
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "application/manifest+json; charset=utf-8",
        "Cache-Control": "public, max-age=300",
        "Content-Length": String(manifestBuf.length),
      });
      res.end(method === "HEAD" ? undefined : manifestBuf);
      return;
    }

    // Service Worker próprio do Natal Chat (nunca mistura com o App Natal!)
    if ((pathname === "/sw.js" || pathname === "/chat-sw.js") && (method === "GET" || method === "HEAD")) {
      const swPath = path.join(SITE_DIR, "chat-sw.js");
      if (fs.existsSync(swPath)) {
        const buf = fs.readFileSync(swPath);
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": "application/javascript; charset=utf-8",
          "Service-Worker-Allowed": "/",
          "Cache-Control": "no-cache",
          "Content-Length": String(buf.length),
        });
        res.end(method === "HEAD" ? undefined : buf);
        return;
      }
    }

    // Assets estáticos permitidos (SOMENTE arquivos do Natal Chat)
    const asset = ALLOWED_ASSETS.get(pathname);
    if (asset && (method === "GET" || method === "HEAD")) {
      const full = path.join(SITE_DIR, asset.file);
      if (fs.existsSync(full)) {
        const buf = fs.readFileSync(full);
        res.writeHead(200, {
          ...respHeaders,
          "Content-Type": asset.type,
          "Cache-Control": "public, max-age=300",
          "Content-Length": String(buf.length),
        });
        res.end(method === "HEAD" ? undefined : buf);
        return;
      }
    }

    // Delega raiz "/", "/entrar-grupo/..." e "/messenger/*" para o módulo Natal Chat
    if (await messenger.handleRequest(req, res, pathname, method, respHeaders)) {
      return;
    }

    const notFound = Buffer.from("404 — Página não encontrada no Natal Chat.", "utf8");
    res.writeHead(404, { ...respHeaders, "Content-Type": "text/plain; charset=utf-8", "Content-Length": String(notFound.length) });
    res.end(method === "HEAD" ? undefined : notFound);
  });

  server.on("close", () => {
    messenger.shutdown();
  });

  return server;
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const srv = createChatAppServer();
  srv.listen(PORT, HOST, () => {
    console.log(`Natal Chat (Independente) ativo em http://${HOST}:${PORT}/`);
  });
}
