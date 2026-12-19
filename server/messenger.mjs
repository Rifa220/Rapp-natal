/**
 * Natal Chat (/messenger) — Aplicativo completo estilo WhatsApp separado do painel Admin:
 * - Instalável como PWA próprio em qualquer sistema (iPhone, Android, Windows, macOS, Linux)
 * - Contas individuais com @usuario + senha (scrypt salted) e perfis completos (foto, nome, recado, visto por último)
 * - Conversas 1-a-1 permanentes + Grupos completos (foto, descrição, participantes, link de convite, admin)
 * - Status 24h (texto colorido ou foto com visualizações)
 * - Mensagens em tempo real via SSE (<20ms): texto, fotos sem EXIF, áudios gravados, reply, editar, apagar, reações, ticks azuis
 * - Chamadas de voz e vídeo em TELA INTEIRA (WebRTC P2P + sinalização SSE + replay de chamada pendente + Web Push)
 * - Zero dependências externas; persistência local + Upstash Redis REST
 */
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { sanitizePushSubscription, sendWebPush, isValidVapidKeys } from "./webpush.mjs";
import { createRateLimiter, getClientIp } from "./rate-limit.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_MESSENGER_FILE = path.join(__dirname, ".messenger-state.json");
const SESSION_COOKIE_NAME = "natal_msg_sid";
const MAX_MEDIA_BYTES = 450 * 1024;
const MAX_MSGS_PER_CONV = 200;
const STATUS_TTL_MS = 24 * 60 * 60 * 1000;
const ALLOWED_REACTIONS = new Set(["👍", "❤️", "😂", "🔥", "✅", "🙏", "😍"]);
const SENDER_COLOR_COUNT = 6;

function escapeHtml(raw) {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function normalizeHandle(raw) {
  return String(raw || "")
    .trim()
    .toLowerCase()
    .replace(/^@+/, "")
    .replace(/[^a-z0-9._]/g, "")
    .slice(0, 24);
}

function normalizeEmail(raw) {
  const clean = String(raw || "").trim().toLowerCase().slice(0, 120);
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(clean)) return "";
  return clean;
}

function generateUniqueHandle(emailOrName, existingMap) {
  const baseRaw = String(emailOrName || "usuario").split("@")[0];
  let base = normalizeHandle(baseRaw);
  if (base.length < 3) base = `user${base}`;
  base = base.slice(0, 18);
  if (!existingMap.has(base)) return base;
  for (let i = 1; i <= 999; i++) {
    const cand = `${base}${i}`.slice(0, 24);
    if (!existingMap.has(cand)) return cand;
  }
  return `${base.slice(0, 14)}${crypto.randomBytes(3).toString("hex")}`;
}

function hashPassword(plain) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(plain, salt, 32).toString("hex");
  return { salt, hash };
}

function verifyPassword(plain, record) {
  if (!record || !record.salt || !record.hash) return false;
  try {
    const derived = crypto.scryptSync(plain, record.salt, 32);
    const stored = Buffer.from(record.hash, "hex");
    if (derived.length !== stored.length) return false;
    return crypto.timingSafeEqual(derived, stored);
  } catch {
    return false;
  }
}

function parseCookies(req) {
  const out = {};
  const header = String(req.headers.cookie || "");
  for (const part of header.split(";")) {
    const idx = part.indexOf("=");
    if (idx > 0) {
      out[part.slice(0, idx).trim()] = decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return out;
}

function readJsonBody(req, maxBytes = 700 * 1024) {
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
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("INVALID_JSON"));
      }
    });
    req.on("error", reject);
  });
}

function decodeValidatedImage(dataUrl) {
  const raw = String(dataUrl || "").trim();
  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return null;
  const sub = match[1];
  const buf = Buffer.from(match[2], "base64");
  if (buf.length < 16 || buf.length > MAX_MEDIA_BYTES) return null;
  const isJpeg = buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
  const isPng = buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47;
  const isWebp = buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WEBP";
  if ((sub === "jpeg" && !isJpeg) || (sub === "png" && !isPng) || (sub === "webp" && !isWebp)) return null;
  return { contentType: `image/${sub}`, buffer: buf, dataUrl: raw };
}

function decodeValidatedAudio(dataUrl) {
  const raw = String(dataUrl || "").trim();
  const match = /^data:audio\/(webm|mp4|ogg|mpeg|wav|x-m4a|aac)(?:;codecs=[^;,]+)?;base64,([A-Za-z0-9+/=]+)$/.exec(raw);
  if (!match) return null;
  const sub = match[1];
  const buf = Buffer.from(match[2], "base64");
  if (buf.length < 32 || buf.length > MAX_MEDIA_BYTES) return null;
  const isWebm = buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3;
  const isOgg = buf.subarray(0, 4).toString("ascii") === "OggS";
  const isWav = buf.subarray(0, 4).toString("ascii") === "RIFF";
  const isMp4 = buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp";
  const isMp3 = buf.subarray(0, 3).toString("ascii") === "ID3" || (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0);
  if (!isWebm && !isOgg && !isWav && !isMp4 && !isMp3) return null;
  return { contentType: sub === "x-m4a" ? "audio/mp4" : `audio/${sub}`, buffer: buf, dataUrl: raw };
}

function buildIceServers() {
  const servers = [
    {
      urls: [
        "stun:stun.cloudflare.com:3478",
        "stun:stun.l.google.com:19302",
        "stun:stun1.l.google.com:19302",
        "stun:stun2.l.google.com:19302",
      ],
    },
  ];
  const turnUrl = String(process.env.TURN_URL || "").trim();
  if (turnUrl) {
    const turnEntry = { urls: turnUrl.split(",").map((s) => s.trim()).filter(Boolean) };
    const u = String(process.env.TURN_USERNAME || "").trim();
    const p = String(process.env.TURN_CREDENTIAL || "").trim();
    if (u) turnEntry.username = u;
    if (p) turnEntry.credential = p;
    servers.push(turnEntry);
  }
  return servers;
}

function colorIndexForId(id) {
  let h = 0;
  const s = String(id || "");
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
  return h % SENDER_COLOR_COUNT;
}

function renderMessengerHtml(inviteCode = "", options = {}) {
  const standaloneRoot = Boolean(options.standaloneRoot);
  const inviteAttr = inviteCode ? ` data-invite-code="${escapeHtml(inviteCode)}"` : "";
  const rootAttr = standaloneRoot ? ` data-standalone-root="1"` : "";
  const manifestHref = standaloneRoot ? "/manifest.webmanifest" : "/assets/chat-manifest.webmanifest";
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <meta name="color-scheme" content="dark">
  <meta name="theme-color" content="#0b141a">
  <meta name="mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <meta name="apple-mobile-web-app-title" content="Natal Chat">
  <meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>Natal Chat</title>
  <link rel="icon" type="image/svg+xml" href="/assets/logo.svg">
  <link rel="apple-touch-icon" sizes="180x180" href="/assets/apple-touch-icon.png">
  <link rel="manifest" href="${manifestHref}">
  <link rel="stylesheet" href="/assets/messenger.css">
  <script src="/assets/messenger.js" defer></script>
</head>
<body class="wa-body"${inviteAttr}${rootAttr}>
  <!-- Tela de Login / Criar Perfil -->
  <section class="wa-auth-screen" data-auth-screen>
    <div class="wa-auth-card">
      <div class="wa-auth-brand">
        <img src="/assets/logo.svg" alt="" width="48" height="48">
        <div>
          <h1>Natal Chat</h1>
          <p>Mensagens, grupos, status, áudios e chamadas de voz e vídeo.</p>
        </div>
      </div>

      <div class="wa-auth-tabs" role="tablist">
        <button class="wa-auth-tab active" type="button" data-auth-tab="login">Entrar</button>
        <button class="wa-auth-tab" type="button" data-auth-tab="register">Criar meu perfil</button>
      </div>

      <div class="wa-alert" data-auth-alert hidden></div>

      <form class="wa-form" data-login-form>
        <div class="wa-field">
          <label for="login_email">Seu e-mail</label>
          <input id="login_email" name="email" type="email" maxlength="120" autocomplete="email" inputmode="email" placeholder="seuemail@exemplo.com" required>
        </div>
        <div class="wa-field">
          <label for="login_pass">Sua senha</label>
          <input id="login_pass" name="password" type="password" minlength="4" maxlength="64" autocomplete="current-password" placeholder="Digite sua senha" required>
        </div>
        <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Entrar no Natal Chat</button>
        <p class="wa-muted-xs wa-center">🔒 Seu login fica salvo automaticamente neste aparelho.</p>
      </form>

      <form class="wa-form" data-register-form hidden>
        <div class="wa-reg-avatar-pick">
          <div class="wa-avatar-circle wa-avatar-xl" data-reg-avatar-preview>
            <span>👤</span>
            <img src="" alt="" data-reg-avatar-img hidden>
          </div>
          <label class="wa-cam-badge" title="Escolher foto de perfil">
            📷
            <input type="file" accept="image/jpeg,image/png,image/webp" data-reg-photo-file hidden>
          </label>
          <input type="hidden" name="photoData" value="" data-reg-photo-input>
        </div>
        <div class="wa-field">
          <label for="reg_name">Seu nome (como aparece para os contatos)</label>
          <input id="reg_name" name="name" type="text" maxlength="50" placeholder="Ex.: Maria Silva" required>
        </div>
        <div class="wa-field">
          <label for="reg_email">Seu e-mail (para entrar sempre que precisar)</label>
          <input id="reg_email" name="email" type="email" maxlength="120" autocomplete="email" inputmode="email" placeholder="seuemail@exemplo.com" required>
        </div>
        <div class="wa-field">
          <label for="reg_bio">Recado / Sobre (opcional)</label>
          <input id="reg_bio" name="bio" type="text" maxlength="120" value="Disponível no Natal Chat">
        </div>
        <div class="wa-field">
          <label for="reg_pass">Crie uma senha (mín. 4 caracteres)</label>
          <input id="reg_pass" name="password" type="password" minlength="4" maxlength="64" autocomplete="new-password" placeholder="Crie sua senha" required>
        </div>
        <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Criar perfil e entrar</button>
        <p class="wa-muted-xs wa-center">🔒 Sua conta fica conectada automaticamente neste aparelho.</p>
      </form>

      <div class="wa-install-box" data-pwa-box>
        <div class="wa-install-head">
          <strong>Baixar Natal Chat no celular ou PC</strong>
          <span class="wa-pill" data-pwa-badge>App Universal</span>
        </div>
        <p class="wa-muted" data-pwa-hint>Instale como aplicativo na tela inicial do iPhone (Safari → Compartilhar → Adicionar à Tela de Início), Android, Windows ou Mac.</p>
        <button class="wa-btn wa-btn-primary wa-btn-sm wa-btn-full" type="button" data-pwa-install hidden>Instalar Natal Chat agora</button>
      </div>
    </div>
  </section>

  <!-- Aplicativo WhatsApp Principal -->
  <div class="wa-app" data-wa-app hidden>
    <!-- Coluna Esquerda (Sidebar) -->
    <aside class="wa-sidebar" data-wa-sidebar>
      <header class="wa-sidebar-header">
        <button class="wa-self-btn" type="button" data-open-my-profile title="Abrir meu perfil">
          <span class="wa-avatar-circle" data-me-avatar><span>U</span></span>
          <span class="wa-self-meta">
            <strong data-me-name>Carregando...</strong>
            <span class="wa-muted-xs" data-me-handle>@usuario</span>
          </span>
        </button>
        <div class="wa-icon-actions">
          <button class="wa-icon-btn" type="button" data-open-starred title="Mensagens favoritas">⭐</button>
          <button class="wa-icon-btn" type="button" data-open-new-chat title="Nova conversa / Contatos">💬</button>
          <button class="wa-icon-btn" type="button" data-open-new-group title="Novo grupo">👥</button>
          <button class="wa-icon-btn" type="button" data-open-my-profile title="Configurações e Perfil">⚙️</button>
        </div>
      </header>

      <div class="wa-conn-banner" data-conn-banner hidden>Reconectando em tempo real...</div>

      <nav class="wa-nav-tabs wa-nav-tabs-4" aria-label="Navegação principal">
        <button class="wa-nav-tab active" type="button" data-side-tab="chats">Conversas <span class="wa-badge-count" data-total-unread hidden>0</span></button>
        <button class="wa-nav-tab" type="button" data-side-tab="status">Status</button>
        <button class="wa-nav-tab" type="button" data-side-tab="calls">Ligações</button>
        <button class="wa-nav-tab" type="button" data-side-tab="contacts">Pessoas</button>
      </nav>

      <div class="wa-search-bar">
        <input type="search" placeholder="🔍 Pesquisar conversas ou @usuário..." data-side-search>
      </div>

      <!-- Lista de Conversas + Filtros WhatsApp -->
      <div class="wa-side-pane" data-pane="chats">
        <div class="wa-filter-chips" role="tablist" aria-label="Filtrar conversas">
          <button class="wa-chip active" type="button" data-conv-filter="all">Todas</button>
          <button class="wa-chip" type="button" data-conv-filter="unread">Não lidas</button>
          <button class="wa-chip" type="button" data-conv-filter="groups">Grupos</button>
          <button class="wa-chip" type="button" data-conv-filter="pinned">Fixadas</button>
        </div>
        <div class="wa-conv-list" data-conv-list></div>
      </div>

      <!-- Aba Status 24h -->
      <div class="wa-side-pane" data-pane="status" hidden>
        <div class="wa-status-pane">
          <div class="wa-status-hero-bar">
            <button class="wa-btn wa-btn-primary wa-btn-lg wa-btn-full" type="button" data-open-status-composer>➕ Publicar novo Status (24h)</button>
          </div>
          <button class="wa-status-add-row" type="button" data-open-status-composer>
            <span class="wa-avatar-circle wa-status-ring-add"><span>+</span></span>
            <span class="wa-conv-info">
              <strong>Meu status</strong>
              <span class="wa-muted-xs">Toque para publicar foto ou texto (dura 24h)</span>
            </span>
          </button>
          <div class="wa-section-label">Atualizações recentes</div>
          <div class="wa-status-list" data-status-list></div>
        </div>
      </div>

      <!-- Aba Ligações (Histórico de Voz e Vídeo) -->
      <div class="wa-side-pane" data-pane="calls" hidden>
        <div class="wa-section-label">Histórico de chamadas</div>
        <div class="wa-calls-list" data-calls-list></div>
      </div>

      <!-- Aba Pessoas / Diretório -->
      <div class="wa-side-pane" data-pane="contacts" hidden>
        <div class="wa-contacts-actions">
          <button class="wa-btn wa-btn-primary wa-btn-sm wa-btn-full" type="button" data-open-new-group>+ Criar novo grupo</button>
          <button class="wa-btn wa-btn-sm wa-btn-full" type="button" data-copy-app-link>🔗 Copiar link para convidar amigos</button>
        </div>
        <div class="wa-people-list" data-people-list></div>
      </div>

      <!-- Painel Deslizável: Mensagens Favoritas -->
      <div class="wa-drawer" data-starred-drawer hidden>
        <header class="wa-drawer-head">
          <button class="wa-icon-btn" type="button" data-close-drawer="starred">←</button>
          <h2>⭐ Mensagens favoritas</h2>
        </header>
        <div class="wa-drawer-body" data-starred-list></div>
      </div>

      <!-- Painel Deslizável: Meu Perfil (Estilo WhatsApp real!) -->
      <div class="wa-drawer" data-profile-drawer hidden>
        <header class="wa-drawer-head">
          <button class="wa-icon-btn" type="button" data-close-drawer="profile">←</button>
          <h2>Perfil</h2>
        </header>
        <div class="wa-drawer-body">
          <div class="wa-profile-hero">
            <div class="wa-avatar-circle wa-avatar-xxl" data-prof-avatar-wrap>
              <span data-prof-avatar-letter>U</span>
              <img src="" alt="" data-prof-avatar-img hidden>
            </div>
            <label class="wa-cam-badge wa-cam-badge-lg" title="Alterar foto do perfil">
              📷
              <input type="file" accept="image/jpeg,image/png,image/webp" data-prof-photo-file hidden>
            </label>
          </div>
          <p class="wa-muted-xs wa-center" data-prof-photo-status>Toque na câmera para trocar sua foto de perfil</p>

          <form class="wa-form" data-profile-form>
            <input type="hidden" name="photoData" value="" data-prof-photo-input>
            <div class="wa-profile-card">
              <label for="prof_name">Seu nome</label>
              <input id="prof_name" name="name" type="text" maxlength="50" required>
              <span class="wa-muted-xs">Este nome aparece nos chats, grupos e na tela quando você liga para alguém.</span>
            </div>
            <div class="wa-profile-card">
              <label for="prof_email">Seu e-mail de login</label>
              <input id="prof_email" name="email" type="email" maxlength="120" autocomplete="email" placeholder="seuemail@exemplo.com">
              <span class="wa-muted-xs">Usado apenas para entrar na sua conta (não aparece para outras pessoas).</span>
            </div>
            <div class="wa-profile-card">
              <label for="prof_bio">Recado / Sobre</label>
              <input id="prof_bio" name="bio" type="text" maxlength="120" placeholder="Disponível">
            </div>
            <div class="wa-profile-card">
              <label>Seu @usuário (compartilhe para te adicionarem)</label>
              <div class="wa-copy-row">
                <code data-prof-handle>@usuario</code>
                <button class="wa-btn wa-btn-sm" type="button" data-copy-handle>Copiar</button>
              </div>
            </div>
            <label class="wa-check-line">
              <input type="checkbox" name="hideLastSeen" value="1" data-prof-hide-lastseen>
              <span>Ocultar "online" e "visto por último"</span>
            </label>
            <label class="wa-check-line">
              <input type="checkbox" name="disableReadReceipts" value="1" data-prof-disable-receipts>
              <span>Desativar confirmação de leitura azul (✓✓)</span>
            </label>
            <label class="wa-check-line" data-prof-remove-wrap hidden>
              <input type="checkbox" name="removePhoto" value="1" data-prof-remove-check>
              <span>Remover foto de perfil atual</span>
            </label>
            <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Salvar alterações do perfil</button>
          </form>

          <form class="wa-profile-card wa-form" data-password-form>
            <strong>🔒 Trocar minha senha</strong>
            <input name="currentPassword" type="password" minlength="4" maxlength="64" autocomplete="current-password" placeholder="Senha atual" required>
            <input name="newPassword" type="password" minlength="4" maxlength="64" autocomplete="new-password" placeholder="Nova senha (mín. 4 caracteres)" required>
            <button class="wa-btn wa-btn-sm wa-btn-full" type="submit">Atualizar senha</button>
          </form>

          <div class="wa-profile-card">
            <strong>Notificações & Aplicativo</strong>
            <div class="wa-stack-sm">
              <button class="wa-btn wa-btn-sm wa-btn-primary wa-btn-full" type="button" data-push-btn>🔔 Ativar notificações na tela bloqueada</button>
              <button class="wa-btn wa-btn-sm wa-btn-full" type="button" data-pwa-install hidden>📲 Instalar Natal Chat no aparelho</button>
              <button class="wa-btn wa-btn-sm wa-btn-full" type="button" data-sound-btn>🔊 Sons do app: Ligado</button>
              <button class="wa-btn wa-btn-sm wa-btn-danger wa-btn-full" type="button" data-logout-btn>Sair da conta</button>
            </div>
          </div>
        </div>
      </div>
    </aside>

    <!-- Coluna Direita (Conversa Ativa) -->
    <main class="wa-main" data-wa-main>
      <div class="wa-empty-stage" data-empty-stage>
        <img src="/assets/logo.svg" alt="" width="64" height="64">
        <h2>Natal Chat</h2>
        <p>Envie mensagens, fotos, áudios, crie grupos e faça ligações de voz e vídeo em tela cheia.</p>
        <div class="wa-empty-actions">
          <button class="wa-btn wa-btn-primary" type="button" data-open-new-chat>Iniciar conversa</button>
          <button class="wa-btn" type="button" data-open-new-group>Criar grupo</button>
        </div>
      </div>

      <div class="wa-chat-view" data-chat-view hidden>
        <header class="wa-chat-header">
          <div class="wa-chat-header-left">
            <button class="wa-icon-btn wa-back-btn" type="button" data-mobile-back aria-label="Voltar">←</button>
            <button class="wa-peer-trigger" type="button" data-open-conv-info>
              <span class="wa-avatar-circle" data-active-avatar><span>C</span></span>
              <span class="wa-peer-text">
                <strong data-active-title>Contato</strong>
                <span class="wa-peer-sub" data-active-sub>Online</span>
              </span>
            </button>
          </div>
          <div class="wa-icon-actions">
            <button class="wa-icon-btn wa-call-trigger" type="button" data-start-call="audio" title="Ligação de voz">📞</button>
            <button class="wa-icon-btn wa-call-trigger" type="button" data-start-call="video" title="Chamada de vídeo em tela cheia">📹</button>
            <button class="wa-icon-btn" type="button" data-toggle-msg-search title="Buscar na conversa">🔍</button>
            <button class="wa-icon-btn" type="button" data-mute-conv title="Silenciar ou ativar notificações desta conversa">🔔</button>
            <button class="wa-icon-btn" type="button" data-pin-conv title="Fixar conversa">📌</button>
            <button class="wa-icon-btn" type="button" data-open-conv-info title="Dados do contato / grupo">ℹ️</button>
          </div>
        </header>

        <div class="wa-msg-search-bar" data-msg-search-bar hidden>
          <input type="search" placeholder="Buscar mensagens nesta conversa..." data-msg-search-input>
          <button class="wa-icon-btn" type="button" data-toggle-msg-search>×</button>
        </div>

        <div class="wa-pinned-banner" data-pinned-banner hidden>
          <button class="wa-pinned-jump" type="button" data-pinned-jump>
            <strong data-pinned-author>📌 Mensagem fixada</strong>
            <span data-pinned-preview></span>
          </button>
          <button class="wa-icon-btn" type="button" data-unpin-msg title="Desafixar mensagem">×</button>
        </div>

        <div class="wa-call-join-banner" data-call-join-banner hidden>
          <div class="wa-call-join-info">
            <strong data-call-join-title>📞 Chamada em andamento</strong>
            <span class="wa-muted-xs" data-call-join-sub>Toque para entrar na chamada</span>
          </div>
          <div class="wa-row-gap">
            <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-join-active-call="audio">📞 Entrar Voz</button>
            <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-join-active-call="video">📹 Entrar Vídeo</button>
          </div>
        </div>

        <div class="wa-messages-wrap">
          <div class="wa-messages-area" data-messages-area></div>
          <button class="wa-scroll-down" type="button" data-scroll-bottom hidden title="Ir para o final">↓</button>
        </div>

        <div class="wa-typing-bar" data-typing-bar hidden>
          <span class="wa-typing-dots"><span></span><span></span><span></span></span>
          <span data-typing-text>digitando...</span>
        </div>

        <div class="wa-emoji-strip" data-emoji-strip hidden>
          <button type="button" data-insert-emoji="😀">😀</button>
          <button type="button" data-insert-emoji="😂">😂</button>
          <button type="button" data-insert-emoji="🤣">🤣</button>
          <button type="button" data-insert-emoji="😍">😍</button>
          <button type="button" data-insert-emoji="😘">😘</button>
          <button type="button" data-insert-emoji="😎">😎</button>
          <button type="button" data-insert-emoji="🥳">🥳</button>
          <button type="button" data-insert-emoji="🔥">🔥</button>
          <button type="button" data-insert-emoji="🙏">🙏</button>
          <button type="button" data-insert-emoji="👏">👏</button>
          <button type="button" data-insert-emoji="❤️">❤️</button>
          <button type="button" data-insert-emoji="👍">👍</button>
          <button type="button" data-insert-emoji="💯">💯</button>
          <button type="button" data-insert-emoji="🎉">🎉</button>
          <button type="button" data-insert-emoji="✅">✅</button>
          <button type="button" data-insert-emoji="🙌">🙌</button>
          <button type="button" data-insert-emoji="👀">👀</button>
          <button type="button" data-insert-emoji="🎄">🎄</button>
        </div>

        <div class="wa-reply-preview" data-reply-preview hidden>
          <div class="wa-reply-preview-text">
            <strong data-reply-author></strong>
            <span data-reply-snippet></span>
          </div>
          <button class="wa-icon-btn" type="button" data-reply-cancel>×</button>
        </div>

        <div class="wa-attach-bar" data-photo-bar hidden>
          <div class="wa-photo-bar-left">
            <img class="wa-photo-thumb" data-photo-thumb src="" alt="Prévia">
            <span data-photo-bar-label>Foto pronta — digite uma legenda opcional e envie</span>
          </div>
          <button class="wa-btn wa-btn-sm" type="button" data-photo-clear>Remover</button>
        </div>

        <div class="wa-attach-bar wa-voice-bar" data-voice-bar hidden>
          <span data-voice-label>🔴 Gravando áudio... 00:00</span>
          <div class="wa-row-gap">
            <button class="wa-btn wa-btn-sm" type="button" data-voice-cancel>Cancelar</button>
            <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-voice-preview-stop>Ouvir antes</button>
            <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-voice-send>Enviar</button>
          </div>
        </div>

        <div class="wa-attach-bar wa-voice-preview-bar" data-voice-preview-bar hidden>
          <audio class="wa-voice-preview-audio" controls data-voice-preview-audio></audio>
          <div class="wa-row-gap">
            <button class="wa-btn wa-btn-sm wa-btn-danger" type="button" data-voice-preview-discard>Descartar</button>
            <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-voice-preview-send>Enviar áudio</button>
          </div>
        </div>

        <form class="wa-composer" data-composer-form>
          <button class="wa-icon-btn" type="button" data-toggle-emoji title="Emojis">😊</button>
          <button class="wa-icon-btn" type="button" data-open-poll title="Criar enquete">📊</button>
          <label class="wa-icon-btn" title="Escolher foto da galeria">
            🖼️
            <input type="file" accept="image/jpeg,image/png,image/webp" data-msg-photo-file hidden>
          </label>
          <label class="wa-icon-btn" title="Tirar foto com a câmera">
            📸
            <input type="file" accept="image/*" capture="environment" data-msg-cam-file hidden>
          </label>
          <textarea class="wa-composer-input wa-composer-textarea" rows="1" maxlength="800" placeholder="Mensagem" data-msg-input></textarea>
          <button class="wa-icon-btn wa-mic-btn" type="button" data-voice-btn title="Gravar mensagem de voz">🎤</button>
          <button class="wa-send-btn" type="submit" title="Enviar">➤</button>
        </form>
      </div>

      <!-- Painel Lateral Direito: Info do Contato / Info do Grupo -->
      <aside class="wa-info-panel" data-info-panel hidden>
        <header class="wa-drawer-head">
          <button class="wa-icon-btn" type="button" data-close-info>×</button>
          <h2 data-info-heading>Dados do contato</h2>
        </header>
        <div class="wa-drawer-body" data-info-body></div>
      </aside>
    </main>
  </div>

  <!-- Modal: Encaminhar Mensagem -->
  <div class="wa-modal-backdrop" data-forward-modal hidden>
    <div class="wa-modal-card">
      <header class="wa-modal-head">
        <h3>↪️ Encaminhar mensagem</h3>
        <button class="wa-btn wa-btn-close-pill" type="button" data-close-modal="forward">✕ Fechar</button>
      </header>
      <div class="wa-forward-list" data-forward-list></div>
    </div>
  </div>

  <!-- Modal: Novo Grupo -->
  <div class="wa-modal-backdrop" data-group-modal hidden>
    <div class="wa-modal-card">
      <header class="wa-modal-head">
        <h3>Criar novo grupo</h3>
        <button class="wa-btn wa-btn-close-pill" type="button" data-close-modal="group">✕ Fechar</button>
      </header>
      <form class="wa-form" data-group-form>
        <div class="wa-reg-avatar-pick">
          <div class="wa-avatar-circle wa-avatar-lg" data-grp-avatar-preview>
            <span>👥</span>
            <img src="" alt="" data-grp-avatar-img hidden>
          </div>
          <label class="wa-cam-badge" title="Foto do grupo">
            📷
            <input type="file" accept="image/jpeg,image/png,image/webp" data-grp-photo-file hidden>
          </label>
          <input type="hidden" name="photoData" value="" data-grp-photo-input>
        </div>
        <div class="wa-field">
          <label for="grp_name">Nome do grupo</label>
          <input id="grp_name" name="name" type="text" maxlength="60" placeholder="Ex.: Família, Equipe, Amigos..." required>
        </div>
        <div class="wa-field">
          <label for="grp_desc">Descrição do grupo (opcional)</label>
          <input id="grp_desc" name="description" type="text" maxlength="160" placeholder="Sobre o que é este grupo...">
        </div>
        <div class="wa-field">
          <label>Escolha os participantes</label>
          <div class="wa-member-picker" data-group-member-picker></div>
        </div>
        <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Criar grupo</button>
      </form>
    </div>
  </div>

  <!-- Modal: Publicar Status 24h -->
  <div class="wa-modal-backdrop" data-status-modal hidden>
    <div class="wa-modal-card">
      <header class="wa-modal-head">
        <h3>Novo Status (24h)</h3>
        <button class="wa-btn wa-btn-close-pill" type="button" data-close-modal="status">✕ Fechar</button>
      </header>
      <form class="wa-form" data-status-form>
        <input type="hidden" name="imageData" value="" data-status-photo-input>
        <div class="wa-field">
          <label for="st_text">Texto ou legenda do status</label>
          <textarea id="st_text" name="text" rows="3" maxlength="220" placeholder="Escreva algo para seus contatos verem por 24 horas..."></textarea>
        </div>
        <div class="wa-field">
          <label for="st_photo">Foto (opcional · sem EXIF)</label>
          <input id="st_photo" type="file" accept="image/jpeg,image/png,image/webp" data-status-photo-file>
          <span class="wa-muted-xs" data-status-photo-label></span>
        </div>
        <div class="wa-field">
          <label for="st_bg">Cor de fundo (para status de texto)</label>
          <select id="st_bg" name="bg">
            <option value="emerald">Verde WhatsApp</option>
            <option value="ocean">Azul Oceano</option>
            <option value="sunset">Laranja Pôr do Sol</option>
            <option value="purple">Roxo Noite</option>
          </select>
        </div>
        <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Publicar Status</button>
      </form>
    </div>
  </div>

  <!-- Modal: Criar Enquete -->
  <div class="wa-modal-backdrop" data-poll-modal hidden>
    <div class="wa-modal-card">
      <header class="wa-modal-head">
        <h3>📊 Criar Enquete</h3>
        <button class="wa-btn wa-btn-close-pill" type="button" data-close-modal="poll">✕ Fechar</button>
      </header>
      <form class="wa-form" data-poll-form>
        <div class="wa-field">
          <label for="poll_q">Pergunta da enquete</label>
          <input id="poll_q" name="question" type="text" maxlength="160" placeholder="Ex.: Qual horário fica melhor?" required>
        </div>
        <div class="wa-field">
          <label for="poll_o1">Opção 1</label>
          <input id="poll_o1" name="opt" type="text" maxlength="80" placeholder="Opção 1" required>
        </div>
        <div class="wa-field">
          <label for="poll_o2">Opção 2</label>
          <input id="poll_o2" name="opt" type="text" maxlength="80" placeholder="Opção 2" required>
        </div>
        <div class="wa-field">
          <label for="poll_o3">Opção 3 (opcional)</label>
          <input id="poll_o3" name="opt" type="text" maxlength="80" placeholder="Opção 3">
        </div>
        <div class="wa-field">
          <label for="poll_o4">Opção 4 (opcional)</label>
          <input id="poll_o4" name="opt" type="text" maxlength="80" placeholder="Opção 4">
        </div>
        <button class="wa-btn wa-btn-primary wa-btn-full" type="submit">Publicar Enquete</button>
      </form>
    </div>
  </div>

  <!-- Visualizador de Status 24h em Tela Cheia -->
  <div class="wa-status-viewer" data-status-viewer hidden>
    <div class="wa-sv-progress" data-sv-progress></div>
    <div class="wa-status-viewer-head">
      <div class="wa-status-viewer-author">
        <span class="wa-avatar-circle" data-sv-avatar><span>U</span></span>
        <div>
          <strong data-sv-name>Usuário</strong>
          <span class="wa-muted-xs" data-sv-time>Agora</span>
        </div>
      </div>
      <div class="wa-row-gap">
        <button class="wa-btn wa-btn-danger wa-btn-sm" type="button" data-sv-delete hidden>🗑️ Apagar</button>
        <button class="wa-btn wa-btn-close-pill" type="button" data-sv-close>✕ Fechar</button>
      </div>
    </div>
    <div class="wa-status-viewer-stage" data-sv-stage>
      <button class="wa-sv-nav wa-sv-prev" type="button" data-sv-prev aria-label="Anterior">‹</button>
      <img class="wa-sv-img" data-sv-img src="" alt="" hidden>
      <p class="wa-sv-text" data-sv-text></p>
      <button class="wa-sv-nav wa-sv-next" type="button" data-sv-next aria-label="Próximo">›</button>
    </div>
    <div class="wa-status-viewer-foot">
      <form class="wa-sv-reply-form" data-sv-reply-form hidden>
        <input class="wa-composer-input" type="text" maxlength="300" placeholder="Responder este status no privado..." data-sv-reply-input required>
        <button class="wa-btn wa-btn-primary wa-btn-sm" type="submit">Enviar</button>
      </form>
      <div class="wa-sv-foot-row">
        <span class="wa-sv-views-pill" data-sv-views>👁 0 visualizações</span>
        <button class="wa-btn wa-btn-primary wa-btn-lg" type="button" data-sv-close>✕ Fechar Status</button>
      </div>
    </div>
  </div>

  <!-- Lightbox de Foto em Tela Cheia -->
  <div class="wa-lightbox" data-lightbox hidden>
    <button class="wa-lightbox-close" type="button" data-lightbox-close>✕ Fechar</button>
    <img class="wa-lightbox-img" data-lightbox-img src="" alt="Foto ampliada">
  </div>

  <!-- Toast Stack -->
  <div class="wa-toast-stack" data-toast-stack aria-live="polite"></div>

  <!-- Barrinha Verde Flutuante de Ligação Minimizada -->
  <button class="wa-call-mini" type="button" data-call-mini hidden>
    <span class="wa-online-dot"></span>
    <span data-call-mini-text>Voltar à ligação · 00:00</span>
  </button>

  <!-- Chamada de Voz e Vídeo em TELA INTEIRA (1-a-1 e em Grupo!) -->
  <div class="wa-call-overlay" data-call-overlay hidden role="dialog" aria-modal="true" aria-label="Chamada de voz ou vídeo">
    <div class="wa-call-screen">
      <div class="wa-call-video-stage" data-call-video-stage hidden>
        <div class="wa-call-grid" data-call-grid></div>
        <video class="wa-local-video" data-call-local-video autoplay muted playsinline></video>
      </div>

      <div class="wa-call-top">
        <div class="wa-call-top-peer">
          <img class="wa-call-top-img" data-call-top-img src="" alt="" hidden>
          <div>
            <strong data-call-top-name>Contato</strong>
            <div class="wa-call-top-sub">
              <span data-call-state>Chamando...</span>
              <span class="wa-call-timer" data-call-timer hidden>00:00</span>
            </div>
          </div>
        </div>
        <button class="wa-call-min-btn" type="button" data-call-min hidden>💬 Chat</button>
      </div>

      <div class="wa-call-center" data-call-center>
        <div class="wa-call-ring">
          <img class="wa-call-ring-img" data-call-center-img src="" alt="" hidden>
          <span class="wa-call-ring-letter" data-call-center-letter>C</span>
        </div>
        <strong class="wa-call-center-name" data-call-center-name>Contato</strong>
        <span class="wa-call-center-sub" data-call-center-sub>Ligação recebida...</span>
      </div>

      <div class="wa-call-dock">
        <div class="wa-call-btns" data-call-incoming hidden>
          <button class="wa-cbtn wa-cbtn-reject wa-cbtn-lg" type="button" data-call-reject>✕ Recusar</button>
          <button class="wa-cbtn wa-cbtn-accept wa-cbtn-lg" type="button" data-call-accept>📞 Atender</button>
        </div>
        <div class="wa-call-btns" data-call-active hidden>
          <button class="wa-cbtn wa-cbtn-tool" type="button" data-call-mute aria-pressed="false">🎤 Mudo</button>
          <button class="wa-cbtn wa-cbtn-tool" type="button" data-call-cam aria-pressed="false">📹 Câmera</button>
          <button class="wa-cbtn wa-cbtn-tool" type="button" data-call-flip hidden>🔄 Virar</button>
          <button class="wa-cbtn wa-cbtn-reject" type="button" data-call-hangup>📞 Sair</button>
        </div>
      </div>
    </div>
  </div>
</body>
</html>`;
}

export function createMessengerModule(options = {}) {
  const cloudStore = options.cloudStore;
  const messengerPath = options.messengerPath || DEFAULT_MESSENGER_FILE;
  const standaloneRoot = Boolean(options.standaloneRoot);
  const getVapidKeys = options.getVapidKeys || (() => null);
  const pushFetch = options.pushFetch || globalThis.fetch;
  const allowLocalPush = Boolean(options.allowLocalPush);
  const getPublicOrigin = options.getPublicOrigin || (() => "");

  const users = new Map(); // userId -> user
  const userIdByHandle = new Map(); // handle -> userId
  const userIdByEmail = new Map(); // email -> userId
  const sessions = new Map(); // sid -> userId
  const conversations = new Map(); // convId -> conv
  const convIdByInvite = new Map(); // inviteCode -> convId
  const statuses = new Map(); // statusId -> status
  const mediaCache = new Map(); // mediaKey -> { contentType, buffer, dataUrl }
  const syncedCloudMedia = new Set(); // mediaKeys já salvos em chaves individuais no Redis
  const userSseClients = new Map(); // userId -> Set<res>
  const pendingCalls = new Map(); // targetUserId -> callPayload (1-a-1 ou convite de sala)
  const pendingCallIce = new Map(); // targetUserId -> [{ payload, ts }]
  const activeCallRooms = new Map(); // convId -> { convId, callType, startedBy, startedAt, participants: Map<userId, {...}> }

  function formatCallRoom(room) {
    if (!room || room.participants.size === 0) return null;
    const list = [...room.participants.values()].map((p) => ({
      id: p.userId,
      name: p.name,
      avatarUrl: p.avatarUrl,
      callType: p.callType || room.callType,
    }));
    return {
      convId: room.convId,
      callType: room.callType,
      startedAt: room.startedAt,
      count: list.length,
      participants: list,
    };
  }
  const loginLimiter = createRateLimiter({ maxAttempts: 10, windowMs: 15 * 60 * 1000, blockMs: 10 * 60 * 1000 });
  const registerLimiter = createRateLimiter({ maxAttempts: 12, windowMs: 15 * 60 * 1000, blockMs: 10 * 60 * 1000 });
  const iceServers = buildIceServers();
  let callHistory = []; // últimos 120 registros de chamadas
  let persistTimer = null;

  function saveMediaBlob(mediaKey, decoded) {
    if (!mediaKey || !decoded) return;
    mediaCache.set(mediaKey, decoded);
    if (cloudStore && cloudStore.enabled && decoded.dataUrl) {
      syncedCloudMedia.add(mediaKey);
      cloudStore.setJson(`messenger:m:${mediaKey}`, { d: decoded.dataUrl }).catch(() => {});
    }
  }

  async function ensureMediaLoaded(mediaKey, kind = "image") {
    if (mediaCache.has(mediaKey)) return mediaCache.get(mediaKey);
    if (cloudStore && cloudStore.enabled) {
      try {
        const rec = await cloudStore.getJson(`messenger:m:${mediaKey}`);
        if (rec && typeof rec.d === "string") {
          const dec = kind === "audio" ? decodeValidatedAudio(rec.d) : decodeValidatedImage(rec.d);
          if (dec) {
            mediaCache.set(mediaKey, dec);
            syncedCloudMedia.add(mediaKey);
            return dec;
          }
        }
      } catch {}
    }
    return null;
  }

  function buildStateSnapshot(includeHeavyMedia = true) {
    const now = Date.now();
    return {
      users: [...users.values()].map((u) => ({
        id: u.id,
        email: u.email || "",
        handle: u.handle,
        name: u.name,
        bio: u.bio,
        photoData: includeHeavyMedia ? u.photoData || "" : "",
        hasPhoto: Boolean(u.hasPhoto),
        lastPhotoAt: u.lastPhotoAt || 1,
        passHash: u.passHash,
        hideLastSeen: Boolean(u.hideLastSeen),
        disableReadReceipts: Boolean(u.disableReadReceipts),
        blockedIds: Array.isArray(u.blockedIds) ? u.blockedIds.slice(-200) : [],
        pinnedConvs: u.pinnedConvs || [],
        mutedConvs: u.mutedConvs || [],
        starredMsgs: (u.starredMsgs || []).slice(-100),
        pushSubs: u.pushSubs || [],
        lastSeenAt: u.lastSeenAt || now,
        createdAt: u.createdAt || now,
      })),
      sessions: [...sessions.entries()].slice(-2000),
      callHistory: callHistory.slice(-120),
      conversations: [...conversations.values()].map((c) => {
        const recentMsgs = (c.messages || []).slice(-MAX_MSGS_PER_CONV);
        let keptPhotos = 0;
        let keptAudios = 0;
        const revKeptImg = new Set();
        const revKeptAud = new Set();
        if (includeHeavyMedia) {
          for (let i = recentMsgs.length - 1; i >= 0; i--) {
            if (keptPhotos < 25 && recentMsgs[i].imageData && !recentMsgs[i].deleted) {
              revKeptImg.add(recentMsgs[i].id);
              keptPhotos++;
            }
            if (keptAudios < 15 && recentMsgs[i].audioData && !recentMsgs[i].deleted) {
              revKeptAud.add(recentMsgs[i].id);
              keptAudios++;
            }
          }
        }
        return {
          id: c.id,
          type: c.type,
          name: c.name || "",
          description: c.description || "",
          photoData: includeHeavyMedia ? c.photoData || "" : "",
          hasPhoto: Boolean(c.hasPhoto),
          lastPhotoAt: c.lastPhotoAt || 1,
          pinnedMessageId: c.pinnedMessageId || "",
          inviteCode: c.inviteCode || "",
          adminIds: c.adminIds || [],
          memberIds: c.memberIds || [],
          createdAt: c.createdAt || now,
          updatedAt: c.updatedAt || now,
          messages: recentMsgs.map((m) => ({
            id: m.id,
            senderId: m.senderId,
            text: m.text || "",
            deleted: Boolean(m.deleted),
            edited: Boolean(m.edited),
            forwarded: Boolean(m.forwarded),
            poll: m.poll || null,
            replyTo: m.replyTo || null,
            reactions: m.reactions || {},
            seenBy: m.seenBy || [],
            imageId: m.imageId || "",
            imageData: revKeptImg.has(m.id) ? m.imageData || "" : "",
            audioId: m.audioId || "",
            audioData: revKeptAud.has(m.id) ? m.audioData || "" : "",
            createdAt: m.createdAt || now,
            timeUtc: m.timeUtc || "",
          })),
        };
      }),
      statuses: [...statuses.values()]
        .filter((s) => now < s.expiresAt)
        .map((s) => ({
          id: s.id,
          userId: s.userId,
          text: s.text || "",
          bg: s.bg || "emerald",
          imageData: includeHeavyMedia ? s.imageData || "" : "",
          hasImage: Boolean(s.hasImage),
          viewedBy: s.viewedBy || [],
          createdAt: s.createdAt,
          expiresAt: s.expiresAt,
        })),
    };
  }

  function flushPersistSync() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (!cloudStore) return;
    cloudStore.saveLocalJson(messengerPath, buildStateSnapshot(true));
    if (cloudStore.enabled) {
      // Salva metadados enxutos na chave principal (nunca estoura limite de 1MB do Upstash!)
      cloudStore.setJson("messenger", buildStateSnapshot(false)).catch(() => {});
    }
  }

  function persistState() {
    if (!cloudStore) return;
    if (cloudStore.enabled) {
      // Salva metadados enxutos na chave principal (nunca estoura limite de 1MB do Upstash!)
      cloudStore.setJson("messenger", buildStateSnapshot(false)).catch(() => {});
    }
    try {
      const dir = path.dirname(messengerPath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(messengerPath, JSON.stringify(buildStateSnapshot(true)) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      // Ambiente somente leitura
    }
  }

  function hydrateFromState(state) {
    if (!state || typeof state !== "object") return;
    const now = Date.now();
    if (Array.isArray(state.callHistory) && callHistory.length === 0) {
      callHistory = state.callHistory.slice(-120);
    }
    if (Array.isArray(state.users)) {
      for (const raw of state.users) {
        if (!raw || !raw.id || !raw.handle || users.has(raw.id)) continue;
        const decoded = raw.photoData ? decodeValidatedImage(raw.photoData) : null;
        if (decoded) mediaCache.set(`user:${raw.id}`, decoded);
        users.set(raw.id, {
          id: raw.id,
          email: normalizeEmail(raw.email || ""),
          handle: raw.handle,
          name: raw.name || raw.handle,
          bio: raw.bio || "Disponível no Natal Chat",
          photoData: decoded ? raw.photoData : "",
          hasPhoto: Boolean(decoded || raw.hasPhoto),
          lastPhotoAt: Number(raw.lastPhotoAt || 1),
          passHash: raw.passHash,
          hideLastSeen: Boolean(raw.hideLastSeen),
          disableReadReceipts: Boolean(raw.disableReadReceipts),
          blockedIds: Array.isArray(raw.blockedIds) ? raw.blockedIds : [],
          pinnedConvs: Array.isArray(raw.pinnedConvs) ? raw.pinnedConvs : [],
          mutedConvs: Array.isArray(raw.mutedConvs) ? raw.mutedConvs : [],
          starredMsgs: Array.isArray(raw.starredMsgs) ? raw.starredMsgs : [],
          pushSubs: Array.isArray(raw.pushSubs) ? raw.pushSubs : [],
          lastSeenAt: Number(raw.lastSeenAt || now),
          createdAt: Number(raw.createdAt || now),
        });
        userIdByHandle.set(raw.handle, raw.id);
        const normMail = normalizeEmail(raw.email || "");
        if (normMail) userIdByEmail.set(normMail, raw.id);
      }
    }
    if (Array.isArray(state.sessions)) {
      for (const [sid, uid] of state.sessions) {
        if (sid && uid && users.has(uid) && !sessions.has(sid)) {
          sessions.set(sid, uid);
        }
      }
    }
    if (Array.isArray(state.conversations)) {
      for (const raw of state.conversations) {
        if (!raw || !raw.id || conversations.has(raw.id)) continue;
        const decoded = raw.photoData ? decodeValidatedImage(raw.photoData) : null;
        if (decoded) mediaCache.set(`group:${raw.id}`, decoded);
        const restoredMsgs = (Array.isArray(raw.messages) ? raw.messages.slice(-MAX_MSGS_PER_CONV) : []).map((m) => {
          if (m && m.imageId && m.imageData && !m.deleted) {
            const imgDec = decodeValidatedImage(m.imageData);
            if (imgDec) mediaCache.set(`msg:${raw.id}:${m.imageId}`, imgDec);
          }
          if (m && m.audioId && m.audioData && !m.deleted) {
            const audDec = decodeValidatedAudio(m.audioData);
            if (audDec) mediaCache.set(`msg:${raw.id}:${m.audioId}`, audDec);
          }
          return m;
        });
        conversations.set(raw.id, {
          id: raw.id,
          type: raw.type === "group" ? "group" : "dm",
          name: raw.name || "",
          description: raw.description || "",
          photoData: decoded ? raw.photoData : "",
          hasPhoto: Boolean(decoded || raw.hasPhoto),
          lastPhotoAt: Number(raw.lastPhotoAt || 1),
          pinnedMessageId: raw.pinnedMessageId || "",
          inviteCode: raw.inviteCode || "",
          adminIds: Array.isArray(raw.adminIds) ? raw.adminIds : [],
          memberIds: Array.isArray(raw.memberIds) ? raw.memberIds : [],
          messages: restoredMsgs,
          createdAt: Number(raw.createdAt || now),
          updatedAt: Number(raw.updatedAt || now),
        });
        if (raw.inviteCode) convIdByInvite.set(raw.inviteCode, raw.id);
      }
    }
    if (Array.isArray(state.statuses)) {
      for (const raw of state.statuses) {
        if (!raw || !raw.id || now >= Number(raw.expiresAt || 0) || statuses.has(raw.id)) continue;
        const decoded = raw.imageData ? decodeValidatedImage(raw.imageData) : null;
        if (decoded) mediaCache.set(`status:${raw.id}`, decoded);
        statuses.set(raw.id, {
          id: raw.id,
          userId: raw.userId,
          text: raw.text || "",
          bg: raw.bg || "emerald",
          imageData: decoded ? raw.imageData : "",
          hasImage: Boolean(decoded || raw.hasImage),
          viewedBy: Array.isArray(raw.viewedBy) ? raw.viewedBy : [],
          createdAt: Number(raw.createdAt || now),
          expiresAt: Number(raw.expiresAt),
        });
      }
    }
  }

  // Restaura estado local na inicialização
  if (cloudStore) {
    hydrateFromState(cloudStore.loadLocalJson(messengerPath, null));
  }

  let cloudHydrated = false;
  async function ensureMessengerHydrated() {
    if (!cloudStore || !cloudStore.enabled || cloudHydrated) return;
    cloudHydrated = true;
    try {
      const remote = await cloudStore.getJson("messenger");
      if (remote) hydrateFromState(remote);
    } catch {}
  }

  function isUserOnline(userId) {
    const set = userSseClients.get(userId);
    if (set && set.size > 0) return true;
    const u = users.get(userId);
    return Boolean(u && Date.now() - (u.lastSeenAt || 0) < 20000);
  }

  function formatPublicUser(u) {
    if (!u) return null;
    const hidePresence = Boolean(u.hideLastSeen);
    return {
      id: u.id,
      handle: u.handle,
      name: u.name,
      bio: u.bio || "Disponível no Natal Chat",
      avatarUrl: u.hasPhoto ? `/messenger/img/user/${u.id}?v=${u.lastPhotoAt || 1}` : "",
      online: hidePresence ? false : isUserOnline(u.id),
      lastSeenAt: hidePresence ? 0 : u.lastSeenAt || 0,
      hideLastSeen: hidePresence,
      colorIdx: colorIndexForId(u.id),
    };
  }

  function formatSelfUser(u) {
    const pub = formatPublicUser(u);
    if (!pub) return null;
    return {
      ...pub,
      email: u.email || "",
      hideLastSeen: Boolean(u.hideLastSeen),
      disableReadReceipts: Boolean(u.disableReadReceipts),
      blockedIds: Array.isArray(u.blockedIds) ? u.blockedIds : [],
    };
  }

  function isBlockedBetween(uidA, uidB) {
    const a = users.get(uidA);
    const b = users.get(uidB);
    return Boolean(
      (a && Array.isArray(a.blockedIds) && a.blockedIds.includes(uidB)) ||
        (b && Array.isArray(b.blockedIds) && b.blockedIds.includes(uidA))
    );
  }

  function sendUserSse(userId, eventName, dataObj) {
    const set = userSseClients.get(userId);
    if (!set) return;
    const frame = `event: ${eventName}\ndata: ${JSON.stringify(dataObj)}\n\n`;
    for (const res of [...set]) {
      try {
        res.write(frame);
      } catch {
        set.delete(res);
      }
    }
  }

  function broadcastToUsers(userIds, eventName, dataObj) {
    for (const uid of userIds) sendUserSse(uid, eventName, dataObj);
  }

  function broadcastToAllOnline(eventName, dataObj) {
    for (const uid of userSseClients.keys()) sendUserSse(uid, eventName, dataObj);
  }

  async function pushToUser(userId, title, body, tag, req) {
    const u = users.get(userId);
    const vapidKeys = getVapidKeys();
    if (!u || !Array.isArray(u.pushSubs) || u.pushSubs.length === 0 || !isValidVapidKeys(vapidKeys)) return;
    const origin = getPublicOrigin(req);
    const subject = origin && origin.startsWith("https://") ? origin : "";
    let changed = false;
    const active = [];
    for (const sub of [...u.pushSubs]) {
      const r = await sendWebPush(sub, { title, body, tag, url: "/messenger" }, vapidKeys, {
        fetchImpl: pushFetch,
        subject,
      });
      if (r.expired) changed = true;
      else active.push(sub);
    }
    if (changed) {
      u.pushSubs = active;
      persistState();
    }
  }

  function formatConversationSummary(conv, viewerId) {
    const me = users.get(viewerId);
    const pinned = Boolean(me && Array.isArray(me.pinnedConvs) && me.pinnedConvs.includes(conv.id));
    const muted = Boolean(me && Array.isArray(me.mutedConvs) && me.mutedConvs.includes(conv.id));
    const lastMsg = conv.messages[conv.messages.length - 1] || null;
    let unread = 0;
    for (const m of conv.messages) {
      if (m.senderId !== "system" && m.senderId !== viewerId && !(m.seenBy || []).includes(viewerId)) {
        unread++;
      }
    }
    let lastPreview = "Conversa iniciada";
    if (lastMsg) {
      if (lastMsg.deleted) lastPreview = "🚫 Mensagem apagada";
      else if (lastMsg.poll) lastPreview = `📊 Enquete: ${String(lastMsg.poll.question || "").slice(0, 50)}`;
      else if (lastMsg.text) lastPreview = lastMsg.text.slice(0, 60);
      else if (lastMsg.audioId) lastPreview = "🎤 Mensagem de áudio";
      else if (lastMsg.imageId) lastPreview = "📷 Foto";
    }

    let pinnedMessage = null;
    if (conv.pinnedMessageId) {
      const pm = conv.messages.find((m) => m.id === conv.pinnedMessageId && !m.deleted);
      if (pm) {
        const pmSender = users.get(pm.senderId);
        pinnedMessage = {
          id: pm.id,
          senderName: pmSender ? pmSender.name : "Mensagem",
          preview: (pm.poll ? `📊 ${pm.poll.question}` : pm.text || (pm.audioId ? "🎤 Áudio" : "📷 Foto")).slice(0, 80),
        };
      }
    }

    const activeCall = formatCallRoom(activeCallRooms.get(conv.id));
    if (conv.type === "group") {
      return {
        id: conv.id,
        type: "group",
        title: conv.name || "Grupo",
        subtitle: `${conv.memberIds.length} participantes`,
        description: conv.description || "",
        avatarUrl: conv.hasPhoto ? `/messenger/img/group/${conv.id}?v=${conv.lastPhotoAt || 1}` : "",
        inviteCode: conv.inviteCode,
        adminIds: conv.adminIds,
        members: conv.memberIds.map((id) => formatPublicUser(users.get(id))).filter(Boolean),
        pinned,
        muted,
        pinnedMessage,
        activeCall,
        unread,
        online: conv.memberIds.some((id) => id !== viewerId && isUserOnline(id)),
        lastPreview,
        lastTime: lastMsg ? lastMsg.timeUtc : "",
        lastTimestamp: lastMsg ? lastMsg.createdAt || conv.updatedAt : conv.updatedAt,
        updatedAt: conv.updatedAt,
      };
    }

    const peerId = conv.memberIds.find((id) => id !== viewerId) || viewerId;
    const peer = formatPublicUser(users.get(peerId));
    return {
      id: conv.id,
      type: "dm",
      peerId,
      peer,
      title: peer ? peer.name : "Contato",
      subtitle: peer ? `@${peer.handle}` : "",
      description: peer ? peer.bio : "",
      avatarUrl: peer ? peer.avatarUrl : "",
      pinned,
      muted,
      pinnedMessage,
      activeCall,
      blockedByMe: Boolean(me && Array.isArray(me.blockedIds) && me.blockedIds.includes(peerId)),
      unread,
      online: Boolean(peer && peer.online),
      lastSeenAt: peer ? peer.lastSeenAt : 0,
      lastPreview,
      lastTime: lastMsg ? lastMsg.timeUtc : "",
      lastTimestamp: lastMsg ? lastMsg.createdAt || conv.updatedAt : conv.updatedAt,
      updatedAt: conv.updatedAt,
    };
  }

  function formatMessagesForViewer(conv, viewerId) {
    const me = users.get(viewerId);
    const starSet = new Set((me?.starredMsgs || []).map((s) => `${s.convId}:${s.msgId}`));
    return conv.messages.map((m) => {
      const senderUser = m.senderId !== "system" ? users.get(m.senderId) : null;
      const otherMembers = conv.memberIds.filter((id) => id !== m.senderId);
      const seenCount = (m.seenBy || []).filter((id) => id !== m.senderId).length;
      const seenByAll = otherMembers.length > 0 && seenCount >= otherMembers.length;
      const pollFormatted =
        !m.deleted && m.poll
          ? {
              question: m.poll.question,
              totalVotes: (m.poll.options || []).reduce((acc, o) => acc + (o.votes || []).length, 0),
              options: (m.poll.options || []).map((o) => ({
                id: o.id,
                text: o.text,
                votesCount: (o.votes || []).length,
                votedByMe: (o.votes || []).includes(viewerId),
              })),
            }
          : null;
      return {
        id: m.id,
        senderId: m.senderId,
        isMine: m.senderId === viewerId,
        senderName: m.senderId === "system" ? "Sistema" : senderUser ? senderUser.name : "Usuário",
        senderHandle: senderUser ? senderUser.handle : "",
        senderColor: colorIndexForId(m.senderId),
        text: m.deleted ? "" : m.text || "",
        deleted: Boolean(m.deleted),
        edited: Boolean(m.edited),
        forwarded: Boolean(m.forwarded),
        starred: starSet.has(`${conv.id}:${m.id}`),
        pinned: conv.pinnedMessageId === m.id,
        poll: pollFormatted,
        replyTo: m.replyTo || null,
        reactions: m.reactions || {},
        seen: seenByAll || seenCount > 0,
        imageUrl: !m.deleted && m.imageId && (mediaCache.has(`msg:${conv.id}:${m.imageId}`) || (cloudStore && cloudStore.enabled)) ? `/messenger/media/${conv.id}/${m.imageId}` : "",
        audioUrl: !m.deleted && m.audioId && (mediaCache.has(`msg:${conv.id}:${m.audioId}`) || (cloudStore && cloudStore.enabled)) ? `/messenger/media/${conv.id}/${m.audioId}` : "",
        timeUtc: m.timeUtc || "",
        createdAt: m.createdAt || 0,
      };
    });
  }

  function buildStarredListForUser(viewer) {
    const out = [];
    for (const entry of viewer.starredMsgs || []) {
      const conv = conversations.get(entry.convId);
      if (!conv || !conv.memberIds.includes(viewer.id)) continue;
      const msg = conv.messages.find((m) => m.id === entry.msgId && !m.deleted);
      if (!msg) continue;
      const senderUser = users.get(msg.senderId);
      const summary = formatConversationSummary(conv, viewer.id);
      out.push({
        convId: conv.id,
        convTitle: summary.title,
        msgId: msg.id,
        senderName: senderUser ? senderUser.name : "Usuário",
        text: msg.text || (msg.audioId ? "🎤 Mensagem de áudio" : "📷 Foto"),
        imageUrl: msg.imageId && mediaCache.has(`msg:${conv.id}:${msg.imageId}`) ? `/messenger/media/${conv.id}/${msg.imageId}` : "",
        createdAt: msg.createdAt || 0,
      });
    }
    return out.reverse();
  }

  function buildCallHistoryForUser(viewerId) {
    return callHistory
      .filter((c) => c.fromUserId === viewerId || c.toUserId === viewerId)
      .slice(-50)
      .reverse()
      .map((c) => {
        const outgoing = c.fromUserId === viewerId;
        const peerId = outgoing ? c.toUserId : c.fromUserId;
        const peer = formatPublicUser(users.get(peerId));
        return {
          id: c.id,
          convId: c.convId || "",
          peerId,
          peer,
          outgoing,
          callType: c.callType,
          status: c.status,
          createdAt: c.createdAt,
        };
      });
  }

  function markConvSeen(conv, viewerId) {
    const viewer = users.get(viewerId);
    if (viewer && viewer.disableReadReceipts) return;
    let changed = false;
    for (const m of conv.messages) {
      if (m.senderId !== "system" && m.senderId !== viewerId) {
        if (!Array.isArray(m.seenBy)) m.seenBy = [];
        if (!m.seenBy.includes(viewerId)) {
          m.seenBy.push(viewerId);
          changed = true;
        }
      }
    }
    if (changed) {
      persistState();
      broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "seen" });
    }
  }

  function listActiveStatuses() {
    const now = Date.now();
    const out = [];
    for (const [sid, st] of statuses.entries()) {
      if (now >= st.expiresAt) {
        statuses.delete(sid);
        mediaCache.delete(`status:${sid}`);
        continue;
      }
      const author = formatPublicUser(users.get(st.userId));
      if (!author) continue;
      out.push({
        id: st.id,
        author,
        text: st.text,
        bg: st.bg,
        imageUrl: st.hasImage ? `/messenger/img/status/${st.id}` : "",
        viewsCount: (st.viewedBy || []).length,
        createdAt: st.createdAt,
      });
    }
    return out.sort((a, b) => b.createdAt - a.createdAt);
  }

  function getSessionIdFromReq(req) {
    const cookies = parseCookies(req);
    if (cookies[SESSION_COOKIE_NAME]) return cookies[SESSION_COOKIE_NAME];
    const hdr = String(req.headers["x-messenger-session"] || "").trim();
    if (hdr) return hdr;
    try {
      const u = new URL(req.url || "/", "http://localhost");
      const q = (u.searchParams.get("sid") || "").trim();
      if (q) return q;
    } catch {}
    return "";
  }

  function getAuthUser(req) {
    const sid = getSessionIdFromReq(req);
    if (!sid) return null;
    const uid = sessions.get(sid);
    if (!uid) return null;
    const u = users.get(uid) || null;
    if (u) u.lastSeenAt = Date.now();
    return u;
  }

  function buildSessionCookie(sid, req) {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket && req.socket.encrypted);
    const maxAgeSec = 400 * 24 * 3600;
    const expiresUtc = new Date(Date.now() + maxAgeSec * 1000).toUTCString();
    const cookiePath = standaloneRoot ? "/" : "/messenger";
    return `${SESSION_COOKIE_NAME}=${encodeURIComponent(sid)}; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}; Expires=${expiresUtc}${isHttps ? "; Secure" : ""}`;
  }

  function buildClearCookie(req) {
    const isHttps = req.headers["x-forwarded-proto"] === "https" || Boolean(req.socket && req.socket.encrypted);
    const cookiePath = standaloneRoot ? "/" : "/messenger";
    return `${SESSION_COOKIE_NAME}=; Path=${cookiePath}; HttpOnly; SameSite=Lax; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT${isHttps ? "; Secure" : ""}`;
  }

  function sendJson(res, status, obj, headers, extraHeaders = {}) {
    const body = Buffer.from(JSON.stringify(obj), "utf8");
    res.writeHead(status, {
      ...headers,
      ...extraHeaders,
      "Content-Type": "application/json; charset=utf-8",
      "Content-Length": String(body.length),
    });
    res.end(body);
  }

  function sendHtml(res, status, html, method, headers) {
    const body = Buffer.from(html, "utf8");
    res.writeHead(status, {
      ...headers,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Length": String(body.length),
    });
    res.end(method === "HEAD" ? undefined : body);
  }

  const ssePingTimer = setInterval(() => {
    for (const [uid, set] of userSseClients.entries()) {
      for (const res of [...set]) {
        try {
          res.write(": ping\n\n");
        } catch {
          set.delete(res);
        }
      }
      if (set.size === 0) userSseClients.delete(uid);
    }
  }, 20_000);
  if (typeof ssePingTimer.unref === "function") ssePingTimer.unref();

  function shutdown() {
    flushPersistSync();
    clearInterval(ssePingTimer);
    for (const [, set] of userSseClients.entries()) {
      for (const res of [...set]) {
        try {
          res.end();
        } catch {}
      }
    }
    userSseClients.clear();
  }

  async function handleRequest(req, res, pathname, method, respHeaders) {
    const isRootPage = standaloneRoot && pathname === "/";
    const rootInviteMatch = standaloneRoot ? /^\/entrar-grupo\/([A-Za-z0-9_-]{6,24})$/.exec(pathname) : null;
    if (!isRootPage && !rootInviteMatch && !pathname.startsWith("/messenger")) return false;
    await ensureMessengerHydrated();

    // Página principal do Natal Chat (raiz "/" quando independente, ou "/messenger")
    if ((isRootPage || pathname === "/messenger" || pathname === "/messenger/") && (method === "GET" || method === "HEAD")) {
      sendHtml(res, 200, renderMessengerHtml("", { standaloneRoot }), method, respHeaders);
      return true;
    }

    const inviteMatch = rootInviteMatch || /^\/messenger\/entrar-grupo\/([A-Za-z0-9_-]{6,24})$/.exec(pathname);
    if (inviteMatch && (method === "GET" || method === "HEAD")) {
      sendHtml(res, 200, renderMessengerHtml(inviteMatch[1], { standaloneRoot }), method, respHeaders);
      return true;
    }

    // Servir fotos de perfil / grupo / status / mídias (com fallback sob demanda do Redis)
    const userImgMatch = /^\/messenger\/img\/user\/([A-Za-z0-9_-]{4,32})$/.exec(pathname);
    if (userImgMatch && (method === "GET" || method === "HEAD")) {
      const obj = await ensureMediaLoaded(`user:${userImgMatch[1]}`, "image");
      if (!obj) {
        res.writeHead(404, respHeaders);
        res.end();
        return true;
      }
      res.writeHead(200, { ...respHeaders, "Content-Type": obj.contentType, "Content-Length": String(obj.buffer.length) });
      res.end(method === "HEAD" ? undefined : obj.buffer);
      return true;
    }

    const grpImgMatch = /^\/messenger\/img\/group\/([A-Za-z0-9_-]{4,32})$/.exec(pathname);
    if (grpImgMatch && (method === "GET" || method === "HEAD")) {
      const obj = await ensureMediaLoaded(`group:${grpImgMatch[1]}`, "image");
      if (!obj) {
        res.writeHead(404, respHeaders);
        res.end();
        return true;
      }
      res.writeHead(200, { ...respHeaders, "Content-Type": obj.contentType, "Content-Length": String(obj.buffer.length) });
      res.end(method === "HEAD" ? undefined : obj.buffer);
      return true;
    }

    const stImgMatch = /^\/messenger\/img\/status\/([A-Za-z0-9_-]{4,32})$/.exec(pathname);
    if (stImgMatch && (method === "GET" || method === "HEAD")) {
      const obj = await ensureMediaLoaded(`status:${stImgMatch[1]}`, "image");
      if (!obj) {
        res.writeHead(404, respHeaders);
        res.end();
        return true;
      }
      res.writeHead(200, { ...respHeaders, "Content-Type": obj.contentType, "Content-Length": String(obj.buffer.length) });
      res.end(method === "HEAD" ? undefined : obj.buffer);
      return true;
    }

    const mediaMatch = /^\/messenger\/media\/([A-Za-z0-9_-]{4,32})\/([a-f0-9]{16})$/.exec(pathname);
    if (mediaMatch && (method === "GET" || method === "HEAD")) {
      const me = getAuthUser(req);
      const conv = conversations.get(mediaMatch[1]);
      if (!me || !conv || !conv.memberIds.includes(me.id)) {
        res.writeHead(403, respHeaders);
        res.end();
        return true;
      }
      const mediaKey = `msg:${conv.id}:${mediaMatch[2]}`;
      const refMsg = conv.messages.find((m) => m.audioId === mediaMatch[2] || m.imageId === mediaMatch[2]);
      const kind = refMsg && refMsg.audioId === mediaMatch[2] ? "audio" : "image";
      const obj = await ensureMediaLoaded(mediaKey, kind);
      if (!obj) {
        res.writeHead(404, respHeaders);
        res.end();
        return true;
      }
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": obj.contentType,
        "Accept-Ranges": "bytes",
        "Content-Length": String(obj.buffer.length),
      });
      res.end(method === "HEAD" ? undefined : obj.buffer);
      return true;
    }

    // Auth API: Cadastro (por e-mail, com @usuario automático ou personalizado + rate limit)
    if (pathname === "/messenger/api/register" && method === "POST") {
      const ip = getClientIp(req);
      const rl = registerLimiter.check(ip);
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: `Muitas tentativas de cadastro. Aguarde ${Math.ceil(rl.retryAfterSec / 60)} min.` }, respHeaders);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { ok: false, error: "Dados inválidos ou foto muito grande." }, respHeaders);
        return true;
      }
      const email = normalizeEmail(body.email);
      const name = String(body.name || "").trim().slice(0, 50);
      const bio = String(body.bio || "Disponível no Natal Chat").trim().slice(0, 120);
      const password = String(body.password || "");

      if (!email) {
        sendJson(res, 400, { ok: false, error: "Informe um endereço de e-mail válido." }, respHeaders);
        return true;
      }
      if (userIdByEmail.has(email)) {
        sendJson(res, 409, { ok: false, error: "Este e-mail já está cadastrado. Toque em Entrar." }, respHeaders);
        return true;
      }
      if (name.length < 2) {
        sendJson(res, 400, { ok: false, error: "Informe seu nome (mínimo 2 letras)." }, respHeaders);
        return true;
      }
      if (password.length < 4 || password.length > 64) {
        sendJson(res, 400, { ok: false, error: "A senha deve ter entre 4 e 64 caracteres." }, respHeaders);
        return true;
      }

      const requestedHandle = normalizeHandle(body.handle);
      let handle = requestedHandle;
      if (handle.length >= 3) {
        if (userIdByHandle.has(handle)) {
          sendJson(res, 409, { ok: false, error: `O usuário @${handle} já está em uso. Escolha outro.` }, respHeaders);
          return true;
        }
      } else {
        handle = generateUniqueHandle(email || name, userIdByHandle);
      }

      const id = `u_${crypto.randomBytes(6).toString("hex")}`;
      const decodedPhoto = body.photoData ? decodeValidatedImage(body.photoData) : null;
      if (decodedPhoto) saveMediaBlob(`user:${id}`, decodedPhoto);

      const user = {
        id,
        email,
        handle,
        name,
        bio: bio || "Disponível no Natal Chat",
        photoData: decodedPhoto ? decodedPhoto.dataUrl : "",
        hasPhoto: Boolean(decodedPhoto),
        lastPhotoAt: Date.now(),
        passHash: hashPassword(password),
        hideLastSeen: false,
        disableReadReceipts: false,
        blockedIds: [],
        pinnedConvs: [],
        mutedConvs: [],
        starredMsgs: [],
        pushSubs: [],
        lastSeenAt: Date.now(),
        createdAt: Date.now(),
      };
      users.set(id, user);
      userIdByHandle.set(handle, id);
      userIdByEmail.set(email, id);
      registerLimiter.recordFailure(ip);

      const sid = crypto.randomBytes(24).toString("base64url");
      sessions.set(sid, id);
      persistState();
      broadcastToAllOnline("directory_update", { userId: id });
      sendJson(res, 200, { ok: true, user: formatSelfUser(user), sessionToken: sid }, respHeaders, {
        "Set-Cookie": buildSessionCookie(sid, req),
      });
      return true;
    }

    // Auth API: Login (por e-mail, mantendo compatibilidade com @usuario antigo + rate limit)
    if (pathname === "/messenger/api/login" && method === "POST") {
      const ip = getClientIp(req);
      const rl = loginLimiter.check(ip);
      if (!rl.allowed) {
        sendJson(res, 429, { ok: false, error: `Muitas tentativas incorretas. Aguarde ${Math.ceil(rl.retryAfterSec / 60)} min.` }, respHeaders);
        return true;
      }
      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        sendJson(res, 400, { ok: false, error: "Dados inválidos." }, respHeaders);
        return true;
      }
      const rawId = String(body.email || body.handle || "").trim();
      const password = String(body.password || "");
      const email = normalizeEmail(rawId);
      let uid = email ? userIdByEmail.get(email) : null;
      if (!uid) {
        uid = userIdByHandle.get(normalizeHandle(rawId)) || null;
      }
      const user = uid ? users.get(uid) : null;
      if (!user || !verifyPassword(password, user.passHash)) {
        loginLimiter.recordFailure(ip);
        sendJson(res, 401, { ok: false, error: "E-mail ou senha incorretos." }, respHeaders);
        return true;
      }
      loginLimiter.reset(ip);
      user.lastSeenAt = Date.now();
      const sid = crypto.randomBytes(24).toString("base64url");
      sessions.set(sid, user.id);
      persistState();
      sendJson(res, 200, { ok: true, user: formatSelfUser(user), sessionToken: sid }, respHeaders, {
        "Set-Cookie": buildSessionCookie(sid, req),
      });
      return true;
    }

    // Auth API: Logout
    if (pathname === "/messenger/api/logout" && method === "POST") {
      const sid = getSessionIdFromReq(req);
      if (sid && sessions.has(sid)) {
        sessions.delete(sid);
        persistState();
      }
      sendJson(res, 200, { ok: true }, respHeaders, { "Set-Cookie": buildClearCookie(req) });
      return true;
    }

    // Todas as rotas abaixo exigem usuário autenticado no Messenger
    const me = getAuthUser(req);
    if (!me) {
      sendJson(res, 401, { ok: false, unauthenticated: true }, respHeaders);
      return true;
    }

    // Stream SSE instantâneo do usuário: GET /messenger/events
    if (pathname === "/messenger/events" && method === "GET") {
      res.writeHead(200, {
        ...respHeaders,
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-cache, no-store, no-transform",
        Connection: "keep-alive",
        "X-Accel-Buffering": "no",
      });
      res.write(": connected\n\n");
      let set = userSseClients.get(me.id);
      if (!set) {
        set = new Set();
        userSseClients.set(me.id, set);
      }
      set.add(res);
      me.lastSeenAt = Date.now();
      broadcastToAllOnline("presence", { userId: me.id, online: true });

      // Se alguém estiver ligando para este usuário há <45s, entrega convite + candidatos ICE pendentes!
      const pending = pendingCalls.get(me.id);
      if (pending && Date.now() - pending.createdAt < 45000) {
        res.write(`event: call\ndata: ${JSON.stringify(pending)}\n\n`);
        const iceList = pendingCallIce.get(me.id) || [];
        for (const item of iceList) {
          if (Date.now() - item.ts < 45000) {
            res.write(`event: call\ndata: ${JSON.stringify(item.payload)}\n\n`);
          }
        }
      }

      req.on("close", () => {
        const cur = userSseClients.get(me.id);
        if (cur) {
          cur.delete(res);
          if (cur.size === 0) {
            userSseClients.delete(me.id);
            me.lastSeenAt = Date.now();
            broadcastToAllOnline("presence", { userId: me.id, online: false, lastSeenAt: me.lastSeenAt });
          }
        }
      });
      return true;
    }

    // Bootstrap completo: GET /messenger/api/me
    if (pathname === "/messenger/api/me" && method === "GET") {
      const myConvs = [...conversations.values()]
        .filter((c) => c.memberIds.includes(me.id))
        .map((c) => formatConversationSummary(c, me.id))
        .sort((a, b) => {
          if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
          return (b.updatedAt || 0) - (a.updatedAt || 0);
        });
      const people = [...users.values()]
        .filter((u) => u.id !== me.id)
        .map(formatPublicUser)
        .sort((a, b) => (b.online ? 1 : 0) - (a.online ? 1 : 0) || a.name.localeCompare(b.name));
      const activeSid = getSessionIdFromReq(req);
      const vapid = getVapidKeys();
      sendJson(
        res,
        200,
        {
          ok: true,
          me: formatSelfUser(me),
          sessionToken: activeSid,
          iceServers,
          vapidPublicKey: vapid ? vapid.publicKey : "",
          pushActive: (me.pushSubs || []).length > 0,
          conversations: myConvs,
          people,
          statuses: listActiveStatuses(),
          starredMessages: buildStarredListForUser(me),
          callHistory: buildCallHistoryForUser(me.id),
        },
        respHeaders,
        activeSid ? { "Set-Cookie": buildSessionCookie(activeSid, req) } : {}
      );
      return true;
    }

    // Atualizar meu perfil: POST /messenger/api/profile
    if (pathname === "/messenger/api/profile" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { ok: false, error: "Imagem muito grande ou dados inválidos." }, respHeaders);
        return true;
      }
      const nextName = String(body.name || "").trim().slice(0, 50);
      const nextBio = String(body.bio || "").trim().slice(0, 120);
      const rawEmail = String(body.email || "").trim();
      if (rawEmail) {
        const nextEmail = normalizeEmail(rawEmail);
        if (!nextEmail) {
          sendJson(res, 400, { ok: false, error: "Informe um e-mail válido." }, respHeaders);
          return true;
        }
        const owner = userIdByEmail.get(nextEmail);
        if (owner && owner !== me.id) {
          sendJson(res, 409, { ok: false, error: "Este e-mail já está em uso por outra conta." }, respHeaders);
          return true;
        }
        if (me.email && me.email !== nextEmail) userIdByEmail.delete(me.email);
        me.email = nextEmail;
        userIdByEmail.set(nextEmail, me.id);
      }
      if (nextName.length >= 2) me.name = nextName;
      me.bio = nextBio || "Disponível no Natal Chat";
      if (typeof body.hideLastSeen === "boolean") me.hideLastSeen = body.hideLastSeen;
      if (typeof body.disableReadReceipts === "boolean") me.disableReadReceipts = body.disableReadReceipts;
      if (body.removePhoto) {
        me.photoData = "";
        me.hasPhoto = false;
        mediaCache.delete(`user:${me.id}`);
        me.lastPhotoAt = Date.now();
      } else if (body.photoData) {
        const decoded = decodeValidatedImage(body.photoData);
        if (decoded) {
          me.photoData = decoded.dataUrl;
          me.hasPhoto = true;
          saveMediaBlob(`user:${me.id}`, decoded);
          me.lastPhotoAt = Date.now();
        }
      }
      persistState();
      broadcastToAllOnline("profile_update", { user: formatPublicUser(me) });
      sendJson(res, 200, { ok: true, me: formatSelfUser(me) }, respHeaders);
      return true;
    }

    // Trocar senha do próprio usuário: POST /messenger/api/password
    if (pathname === "/messenger/api/password" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        sendJson(res, 400, { ok: false, error: "Dados inválidos." }, respHeaders);
        return true;
      }
      const cur = String(body.currentPassword || "");
      const next = String(body.newPassword || "");
      if (!verifyPassword(cur, me.passHash)) {
        sendJson(res, 403, { ok: false, error: "Senha atual incorreta." }, respHeaders);
        return true;
      }
      if (next.length < 4 || next.length > 64) {
        sendJson(res, 400, { ok: false, error: "A nova senha deve ter entre 4 e 64 caracteres." }, respHeaders);
        return true;
      }
      me.passHash = hashPassword(next);
      persistState();
      sendJson(res, 200, { ok: true }, respHeaders);
      return true;
    }

    // Bloquear / Desbloquear contato: POST /messenger/api/block
    if (pathname === "/messenger/api/block" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      const targetId = String(body.targetUserId || "").trim();
      if (!targetId || targetId === me.id || !users.has(targetId)) {
        sendJson(res, 404, { ok: false, error: "Contato inválido." }, respHeaders);
        return true;
      }
      const set = new Set(me.blockedIds || []);
      if (set.has(targetId)) set.delete(targetId);
      else set.add(targetId);
      me.blockedIds = [...set];
      persistState();
      sendJson(res, 200, { ok: true, blocked: set.has(targetId), blockedIds: me.blockedIds }, respHeaders);
      return true;
    }

    // Inscrever Push por usuário: POST /messenger/api/push/subscribe
    if (pathname === "/messenger/api/push/subscribe" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      const sub = sanitizePushSubscription(body.subscription, allowLocalPush);
      if (!sub) {
        sendJson(res, 400, { ok: false, error: "Inscrição Push inválida." }, respHeaders);
        return true;
      }
      me.pushSubs = (me.pushSubs || []).filter((s) => s.endpoint !== sub.endpoint);
      me.pushSubs.push(sub);
      if (me.pushSubs.length > 8) me.pushSubs = me.pushSubs.slice(-8);
      persistState();
      sendJson(res, 200, { ok: true }, respHeaders);
      return true;
    }

    // Abrir ou criar conversa 1-a-1: POST /messenger/api/dm
    if (pathname === "/messenger/api/dm" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      const targetId = body.targetUserId || userIdByHandle.get(normalizeHandle(body.handle));
      if (!targetId || targetId === me.id || !users.has(targetId)) {
        sendJson(res, 404, { ok: false, error: "Contato não encontrado." }, respHeaders);
        return true;
      }
      let existing = null;
      for (const c of conversations.values()) {
        if (c.type === "dm" && c.memberIds.length === 2 && c.memberIds.includes(me.id) && c.memberIds.includes(targetId)) {
          existing = c;
          break;
        }
      }
      if (!existing) {
        const now = Date.now();
        existing = {
          id: `dm_${crypto.randomBytes(6).toString("hex")}`,
          type: "dm",
          name: "",
          description: "",
          photoData: "",
          hasPhoto: false,
          inviteCode: "",
          adminIds: [],
          memberIds: [me.id, targetId],
          messages: [],
          createdAt: now,
          updatedAt: now,
        };
        conversations.set(existing.id, existing);
        persistState();
        broadcastToUsers(existing.memberIds, "conv_update", { convId: existing.id, reason: "created" });
      }
      sendJson(res, 200, { ok: true, conversation: formatConversationSummary(existing, me.id) }, respHeaders);
      return true;
    }

    // Criar novo Grupo: POST /messenger/api/groups
    if (pathname === "/messenger/api/groups" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { ok: false, error: "Dados inválidos ou foto muito grande." }, respHeaders);
        return true;
      }
      const name = String(body.name || "").trim().slice(0, 60);
      const description = String(body.description || "").trim().slice(0, 160);
      if (name.length < 2) {
        sendJson(res, 400, { ok: false, error: "Informe um nome para o grupo." }, respHeaders);
        return true;
      }
      const rawMembers = Array.isArray(body.memberIds) ? body.memberIds : [];
      const memberSet = new Set([me.id]);
      for (const uid of rawMembers) {
        if (users.has(uid)) memberSet.add(uid);
      }
      const id = `grp_${crypto.randomBytes(6).toString("hex")}`;
      const inviteCode = crypto.randomBytes(5).toString("hex");
      const decodedPhoto = body.photoData ? decodeValidatedImage(body.photoData) : null;
      if (decodedPhoto) saveMediaBlob(`group:${id}`, decodedPhoto);
      const now = Date.now();
      const conv = {
        id,
        type: "group",
        name,
        description,
        photoData: decodedPhoto ? decodedPhoto.dataUrl : "",
        hasPhoto: Boolean(decodedPhoto),
        lastPhotoAt: now,
        inviteCode,
        adminIds: [me.id],
        memberIds: [...memberSet],
        messages: [
          {
            id: crypto.randomBytes(6).toString("hex"),
            senderId: "system",
            text: `${me.name} criou o grupo "${name}"`,
            createdAt: now,
            timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
            seenBy: [me.id],
            reactions: {},
          },
        ],
        createdAt: now,
        updatedAt: now,
      };
      conversations.set(id, conv);
      convIdByInvite.set(inviteCode, id);
      persistState();
      broadcastToUsers(conv.memberIds, "conv_update", { convId: id, reason: "group_created" });
      sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
      return true;
    }

    // Entrar em grupo via convite: POST /messenger/api/groups/join
    if (pathname === "/messenger/api/groups/join" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      const code = String(body.inviteCode || "").trim();
      const convId = convIdByInvite.get(code);
      const conv = convId ? conversations.get(convId) : null;
      if (!conv || conv.type !== "group") {
        sendJson(res, 404, { ok: false, error: "Convite de grupo não encontrado." }, respHeaders);
        return true;
      }
      if (!conv.memberIds.includes(me.id)) {
        conv.memberIds.push(me.id);
        const now = Date.now();
        conv.messages.push({
          id: crypto.randomBytes(6).toString("hex"),
          senderId: "system",
          text: `${me.name} entrou pelo link de convite`,
          createdAt: now,
          timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
          seenBy: [me.id],
          reactions: {},
        });
        conv.updatedAt = now;
        persistState();
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "member_joined" });
      }
      sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
      return true;
    }

    // Ações de grupo: atualizar, adicionar membro, remover membro, promover admin, sair
    const grpActionMatch = /^\/messenger\/api\/groups\/([A-Za-z0-9_-]{4,32})\/(update|add|remove|promote|leave)$/.exec(pathname);
    if (grpActionMatch && method === "POST") {
      const conv = conversations.get(grpActionMatch[1]);
      const act = grpActionMatch[2];
      if (!conv || conv.type !== "group" || !conv.memberIds.includes(me.id)) {
        sendJson(res, 404, { ok: false, error: "Grupo não encontrado." }, respHeaders);
        return true;
      }
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      if (act === "update") {
        const nextName = String(body.name || "").trim().slice(0, 60);
        const nextDesc = String(body.description || "").trim().slice(0, 160);
        if (nextName.length >= 2) conv.name = nextName;
        conv.description = nextDesc;
        if (body.photoData) {
          const decoded = decodeValidatedImage(body.photoData);
          if (decoded) {
            conv.photoData = decoded.dataUrl;
            conv.hasPhoto = true;
            saveMediaBlob(`group:${conv.id}`, decoded);
            conv.lastPhotoAt = Date.now();
          }
        }
        conv.updatedAt = Date.now();
        persistState();
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "group_updated" });
        sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
        return true;
      }
      if (act === "add") {
        const targetUid = body.userId || userIdByHandle.get(normalizeHandle(body.handle));
        const target = targetUid ? users.get(targetUid) : null;
        if (!target) {
          sendJson(res, 404, { ok: false, error: "Usuário não encontrado." }, respHeaders);
          return true;
        }
        if (!conv.memberIds.includes(target.id)) {
          conv.memberIds.push(target.id);
          const now = Date.now();
          conv.messages.push({
            id: crypto.randomBytes(6).toString("hex"),
            senderId: "system",
            text: `${me.name} adicionou ${target.name}`,
            createdAt: now,
            timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
            seenBy: [me.id],
            reactions: {},
          });
          conv.updatedAt = now;
          persistState();
          broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "member_added" });
        }
        sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
        return true;
      }
      if (act === "remove") {
        if (!conv.adminIds.includes(me.id)) {
          sendJson(res, 403, { ok: false, error: "Apenas admins do grupo podem remover participantes." }, respHeaders);
          return true;
        }
        const targetUid = String(body.userId || "").trim();
        if (targetUid && targetUid !== me.id && conv.memberIds.includes(targetUid)) {
          const prevMembers = [...conv.memberIds];
          const targetUser = users.get(targetUid);
          conv.memberIds = conv.memberIds.filter((id) => id !== targetUid);
          conv.adminIds = conv.adminIds.filter((id) => id !== targetUid);
          const now = Date.now();
          conv.messages.push({
            id: crypto.randomBytes(6).toString("hex"),
            senderId: "system",
            text: `${me.name} removeu ${targetUser ? targetUser.name : "um participante"}`,
            createdAt: now,
            timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
            seenBy: [me.id],
            reactions: {},
          });
          conv.updatedAt = now;
          persistState();
          broadcastToUsers(prevMembers, "conv_update", { convId: conv.id, reason: "member_removed" });
        }
        sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
        return true;
      }
      if (act === "promote") {
        if (!conv.adminIds.includes(me.id)) {
          sendJson(res, 403, { ok: false, error: "Apenas admins podem promover." }, respHeaders);
          return true;
        }
        const targetUid = String(body.userId || "").trim();
        if (targetUid && conv.memberIds.includes(targetUid) && !conv.adminIds.includes(targetUid)) {
          conv.adminIds.push(targetUid);
          persistState();
          broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "member_promoted" });
        }
        sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id) }, respHeaders);
        return true;
      }
      if (act === "leave") {
        const prevMembers = [...conv.memberIds];
        conv.memberIds = conv.memberIds.filter((id) => id !== me.id);
        conv.adminIds = conv.adminIds.filter((id) => id !== me.id);
        if (conv.memberIds.length === 0) {
          conversations.delete(conv.id);
          if (conv.inviteCode) convIdByInvite.delete(conv.inviteCode);
        } else {
          if (conv.adminIds.length === 0) conv.adminIds = [conv.memberIds[0]];
          const now = Date.now();
          conv.messages.push({
            id: crypto.randomBytes(6).toString("hex"),
            senderId: "system",
            text: `${me.name} saiu do grupo`,
            createdAt: now,
            timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
            seenBy: [],
            reactions: {},
          });
          conv.updatedAt = now;
        }
        persistState();
        broadcastToUsers(prevMembers, "conv_update", { convId: conv.id, reason: "member_left" });
        sendJson(res, 200, { ok: true }, respHeaders);
        return true;
      }
    }

    // Conversa: mensagens, editar, apagar, reagir, fixar, silenciar, limpar, favoritar, encaminhar, fixar-msg, enquete, votar, digitando
    const convApiMatch = /^\/messenger\/api\/conversations\/([A-Za-z0-9_-]{4,32})\/(messages|edit|delete|react|pin|mute|clear|star|forward|pin-message|poll|vote|typing)$/.exec(pathname);
    if (convApiMatch) {
      const conv = conversations.get(convApiMatch[1]);
      const op = convApiMatch[2];
      if (!conv || !conv.memberIds.includes(me.id)) {
        sendJson(res, 404, { ok: false, error: "Conversa não encontrada." }, respHeaders);
        return true;
      }

      if (op === "messages" && method === "GET") {
        markConvSeen(conv, me.id);
        sendJson(
          res,
          200,
          {
            ok: true,
            conversation: formatConversationSummary(conv, me.id),
            messages: formatMessagesForViewer(conv, me.id),
          },
          respHeaders
        );
        return true;
      }

      if (op === "messages" && method === "POST") {
        if (conv.type === "dm") {
          const peerId = conv.memberIds.find((id) => id !== me.id);
          if (peerId && isBlockedBetween(me.id, peerId)) {
            sendJson(res, 403, { ok: false, error: "Não é possível enviar mensagens nesta conversa (contato bloqueado)." }, respHeaders);
            return true;
          }
        }
        let body;
        try {
          body = await readJsonBody(req);
        } catch {
          sendJson(res, 413, { ok: false, error: "Mídia muito grande." }, respHeaders);
          return true;
        }
        const text = String(body.text || "").trim().slice(0, 800);
        let imageId = "";
        let imageData = "";
        let audioId = "";
        let audioData = "";
        if (body.imageData) {
          const dec = decodeValidatedImage(body.imageData);
          if (dec) {
            imageId = crypto.randomBytes(8).toString("hex");
            imageData = dec.dataUrl;
            saveMediaBlob(`msg:${conv.id}:${imageId}`, dec);
          }
        }
        if (body.audioData) {
          const dec = decodeValidatedAudio(body.audioData);
          if (dec) {
            audioId = crypto.randomBytes(8).toString("hex");
            audioData = dec.dataUrl;
            saveMediaBlob(`msg:${conv.id}:${audioId}`, dec);
          }
        }
        if (!text && !imageId && !audioId) {
          sendJson(res, 400, { ok: false, error: "Mensagem vazia." }, respHeaders);
          return true;
        }
        let replyTo = null;
        if (body.replyToId) {
          const ref = conv.messages.find((m) => m.id === body.replyToId);
          if (ref && !ref.deleted) {
            const refUser = users.get(ref.senderId);
            replyTo = {
              id: ref.id,
              author: refUser ? refUser.name : "Mensagem",
              preview: (ref.text || (ref.audioId ? "🎤 Áudio" : ref.imageId ? "📷 Foto" : "Mensagem")).slice(0, 70),
            };
          }
        }
        const now = Date.now();
        const msg = {
          id: crypto.randomBytes(6).toString("hex"),
          senderId: me.id,
          text,
          imageId,
          imageData,
          audioId,
          audioData,
          replyTo,
          reactions: {},
          seenBy: [me.id],
          edited: false,
          forwarded: false,
          deleted: false,
          createdAt: now,
          timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
        };
        conv.messages.push(msg);
        if (conv.messages.length > MAX_MSGS_PER_CONV) conv.messages.shift();
        conv.updatedAt = now;
        persistState();

        const preview = text ? text.slice(0, 90) : audioId ? "🎤 Mensagem de áudio" : "📷 Foto";
        const pushTitle = conv.type === "group" ? `${conv.name} · ${me.name}` : me.name;
        for (const uid of conv.memberIds) {
          sendUserSse(uid, "message", {
            convId: conv.id,
            senderId: me.id,
            title: pushTitle,
            body: preview,
          });
          const targetU = users.get(uid);
          const isMuted = Boolean(targetU && Array.isArray(targetU.mutedConvs) && targetU.mutedConvs.includes(conv.id));
          if (uid !== me.id && !isMuted) {
            pushToUser(uid, pushTitle, preview, `msg-${conv.id}`, req).catch(() => {});
          }
        }
        sendJson(
          res,
          200,
          { ok: true, msgId: msg.id, messages: formatMessagesForViewer(conv, me.id) },
          respHeaders
        );
        return true;
      }

      let body = {};
      try {
        body = await readJsonBody(req, 8192);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }

      if (op === "edit" && method === "POST") {
        const msg = conv.messages.find((m) => m.id === body.msgId);
        const nextText = String(body.text || "").trim().slice(0, 800);
        if (msg && msg.senderId === me.id && !msg.deleted && nextText) {
          msg.text = nextText;
          msg.edited = true;
          conv.updatedAt = Date.now();
          persistState();
          broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "edited" });
        }
        sendJson(res, 200, { ok: true, messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "delete" && method === "POST") {
        const msg = conv.messages.find((m) => m.id === body.msgId);
        const canDel = msg && (msg.senderId === me.id || (conv.type === "group" && conv.adminIds.includes(me.id)));
        if (canDel) {
          msg.deleted = true;
          msg.text = "";
          if (msg.imageId) mediaCache.delete(`msg:${conv.id}:${msg.imageId}`);
          if (msg.audioId) mediaCache.delete(`msg:${conv.id}:${msg.audioId}`);
          msg.imageId = "";
          msg.imageData = "";
          msg.audioId = "";
          persistState();
          broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "deleted" });
        }
        sendJson(res, 200, { ok: true, messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "react" && method === "POST") {
        const msg = conv.messages.find((m) => m.id === body.msgId);
        const emoji = String(body.emoji || "").trim();
        if (msg && !msg.deleted && ALLOWED_REACTIONS.has(emoji)) {
          if (!msg.reactions) msg.reactions = {};
          const list = Array.isArray(msg.reactions[emoji]) ? msg.reactions[emoji] : [];
          const idx = list.indexOf(me.id);
          if (idx >= 0) {
            list.splice(idx, 1);
            if (list.length === 0) delete msg.reactions[emoji];
            else msg.reactions[emoji] = list;
          } else {
            msg.reactions[emoji] = [...list, me.id];
          }
          persistState();
          broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "reaction" });
        }
        sendJson(res, 200, { ok: true, messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "pin" && method === "POST") {
        const set = new Set(me.pinnedConvs || []);
        if (set.has(conv.id)) set.delete(conv.id);
        else set.add(conv.id);
        me.pinnedConvs = [...set];
        persistState();
        sendJson(res, 200, { ok: true, pinned: set.has(conv.id) }, respHeaders);
        return true;
      }

      if (op === "mute" && method === "POST") {
        const set = new Set(me.mutedConvs || []);
        if (set.has(conv.id)) set.delete(conv.id);
        else set.add(conv.id);
        me.mutedConvs = [...set];
        persistState();
        sendJson(res, 200, { ok: true, muted: set.has(conv.id) }, respHeaders);
        return true;
      }

      if (op === "clear" && method === "POST") {
        if (conv.type === "group" && !conv.adminIds.includes(me.id)) {
          sendJson(res, 403, { ok: false, error: "Apenas admins podem limpar mensagens do grupo." }, respHeaders);
          return true;
        }
        for (const m of conv.messages) {
          if (m.imageId) mediaCache.delete(`msg:${conv.id}:${m.imageId}`);
          if (m.audioId) mediaCache.delete(`msg:${conv.id}:${m.audioId}`);
        }
        conv.messages = [];
        conv.updatedAt = Date.now();
        persistState();
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "cleared" });
        sendJson(res, 200, { ok: true, messages: [] }, respHeaders);
        return true;
      }

      if (op === "star" && method === "POST") {
        const msgId = String(body.msgId || "").trim();
        const exists = conv.messages.some((m) => m.id === msgId && !m.deleted);
        if (!exists) {
          sendJson(res, 404, { ok: false }, respHeaders);
          return true;
        }
        if (!Array.isArray(me.starredMsgs)) me.starredMsgs = [];
        const idx = me.starredMsgs.findIndex((s) => s.convId === conv.id && s.msgId === msgId);
        let starred = false;
        if (idx >= 0) {
          me.starredMsgs.splice(idx, 1);
        } else {
          me.starredMsgs.push({ convId: conv.id, msgId });
          starred = true;
        }
        persistState();
        sendJson(
          res,
          200,
          { ok: true, starred, messages: formatMessagesForViewer(conv, me.id), starredMessages: buildStarredListForUser(me) },
          respHeaders
        );
        return true;
      }

      if (op === "forward" && method === "POST") {
        const msgId = String(body.msgId || "").trim();
        const targetConv = conversations.get(String(body.targetConvId || "").trim());
        const orig = conv.messages.find((m) => m.id === msgId && !m.deleted);
        if (!orig || !targetConv || !targetConv.memberIds.includes(me.id)) {
          sendJson(res, 404, { ok: false, error: "Destino ou mensagem inválida." }, respHeaders);
          return true;
        }
        const now = Date.now();
        let newImgId = "";
        let newImgData = "";
        if (orig.imageId && mediaCache.has(`msg:${conv.id}:${orig.imageId}`)) {
          newImgId = crypto.randomBytes(8).toString("hex");
          const origMedia = mediaCache.get(`msg:${conv.id}:${orig.imageId}`);
          mediaCache.set(`msg:${targetConv.id}:${newImgId}`, origMedia);
          newImgData = orig.imageData || origMedia.dataUrl || "";
        }
        const fwdMsg = {
          id: crypto.randomBytes(6).toString("hex"),
          senderId: me.id,
          text: orig.text || "",
          imageId: newImgId,
          imageData: newImgData,
          audioId: "",
          replyTo: null,
          reactions: {},
          seenBy: [me.id],
          edited: false,
          forwarded: true,
          deleted: false,
          createdAt: now,
          timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
        };
        targetConv.messages.push(fwdMsg);
        if (targetConv.messages.length > MAX_MSGS_PER_CONV) targetConv.messages.shift();
        targetConv.updatedAt = now;
        persistState();
        const preview = fwdMsg.text ? fwdMsg.text.slice(0, 90) : "📷 Foto encaminhada";
        const pushTitle = targetConv.type === "group" ? `${targetConv.name} · ${me.name}` : me.name;
        for (const uid of targetConv.memberIds) {
          sendUserSse(uid, "message", { convId: targetConv.id, senderId: me.id, title: pushTitle, body: preview });
          const targetU = users.get(uid);
          const isMuted = Boolean(targetU && Array.isArray(targetU.mutedConvs) && targetU.mutedConvs.includes(targetConv.id));
          if (uid !== me.id && !isMuted) pushToUser(uid, pushTitle, preview, `msg-${targetConv.id}`, req).catch(() => {});
        }
        sendJson(res, 200, { ok: true, targetConvId: targetConv.id }, respHeaders);
        return true;
      }

      if (op === "pin-message" && method === "POST") {
        const msgId = String(body.msgId || "").trim();
        if (!msgId || conv.pinnedMessageId === msgId) {
          conv.pinnedMessageId = "";
        } else if (conv.messages.some((m) => m.id === msgId && !m.deleted)) {
          conv.pinnedMessageId = msgId;
        }
        persistState();
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "pin_message" });
        sendJson(res, 200, { ok: true, conversation: formatConversationSummary(conv, me.id), messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "poll" && method === "POST") {
        const question = String(body.question || "").trim().slice(0, 160);
        const rawOpts = Array.isArray(body.options) ? body.options : [];
        const cleanOpts = rawOpts
          .map((o) => String(o || "").trim().slice(0, 80))
          .filter(Boolean)
          .slice(0, 6);
        if (question.length < 2 || cleanOpts.length < 2) {
          sendJson(res, 400, { ok: false, error: "Informe uma pergunta e pelo menos 2 opções." }, respHeaders);
          return true;
        }
        const now = Date.now();
        const msg = {
          id: crypto.randomBytes(6).toString("hex"),
          senderId: me.id,
          text: "",
          imageId: "",
          imageData: "",
          audioId: "",
          audioData: "",
          poll: {
            question,
            options: cleanOpts.map((t, idx) => ({ id: `opt_${idx + 1}`, text: t, votes: [] })),
          },
          replyTo: null,
          reactions: {},
          seenBy: [me.id],
          edited: false,
          forwarded: false,
          deleted: false,
          createdAt: now,
          timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
        };
        conv.messages.push(msg);
        if (conv.messages.length > MAX_MSGS_PER_CONV) conv.messages.shift();
        conv.updatedAt = now;
        persistState();
        const pushTitle = conv.type === "group" ? `${conv.name} · ${me.name}` : me.name;
        for (const uid of conv.memberIds) {
          sendUserSse(uid, "message", { convId: conv.id, senderId: me.id, title: pushTitle, body: `📊 Enquete: ${question}` });
        }
        sendJson(res, 200, { ok: true, msgId: msg.id, messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "vote" && method === "POST") {
        const msg = conv.messages.find((m) => m.id === body.msgId && !m.deleted && m.poll);
        const optId = String(body.optionId || "").trim();
        if (!msg) {
          sendJson(res, 404, { ok: false }, respHeaders);
          return true;
        }
        for (const opt of msg.poll.options || []) {
          if (!Array.isArray(opt.votes)) opt.votes = [];
          const hasMe = opt.votes.includes(me.id);
          if (opt.id === optId) {
            if (hasMe) opt.votes = opt.votes.filter((id) => id !== me.id);
            else opt.votes.push(me.id);
          } else if (hasMe) {
            opt.votes = opt.votes.filter((id) => id !== me.id);
          }
        }
        persistState();
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "poll_vote" });
        sendJson(res, 200, { ok: true, messages: formatMessagesForViewer(conv, me.id) }, respHeaders);
        return true;
      }

      if (op === "typing" && method === "POST") {
        const others = conv.memberIds.filter((id) => id !== me.id);
        broadcastToUsers(others, "typing", { convId: conv.id, userName: me.name });
        sendJson(res, 200, { ok: true }, respHeaders);
        return true;
      }
    }

    // Status 24h: publicar e marcar visualização
    if (pathname === "/messenger/api/status" && method === "POST") {
      let body;
      try {
        body = await readJsonBody(req);
      } catch {
        sendJson(res, 413, { ok: false, error: "Imagem muito grande." }, respHeaders);
        return true;
      }
      const text = String(body.text || "").trim().slice(0, 220);
      const bg = ["emerald", "ocean", "sunset", "purple"].includes(body.bg) ? body.bg : "emerald";
      const decoded = body.imageData ? decodeValidatedImage(body.imageData) : null;
      if (!text && !decoded) {
        sendJson(res, 400, { ok: false, error: "Escreva um texto ou escolha uma foto para seu Status." }, respHeaders);
        return true;
      }
      const id = `st_${crypto.randomBytes(6).toString("hex")}`;
      if (decoded) saveMediaBlob(`status:${id}`, decoded);
      const now = Date.now();
      statuses.set(id, {
        id,
        userId: me.id,
        text,
        bg,
        imageData: decoded ? decoded.dataUrl : "",
        hasImage: Boolean(decoded),
        viewedBy: [me.id],
        createdAt: now,
        expiresAt: now + STATUS_TTL_MS,
      });
      persistState();
      broadcastToAllOnline("status_update", { statusId: id });
      sendJson(res, 200, { ok: true, statuses: listActiveStatuses() }, respHeaders);
      return true;
    }

    const stViewMatch = /^\/messenger\/api\/status\/([A-Za-z0-9_-]{4,32})\/(view|delete|reply)$/.exec(pathname);
    if (stViewMatch && method === "POST") {
      const st = statuses.get(stViewMatch[1]);
      const stOp = stViewMatch[2];
      if (!st) {
        sendJson(res, 404, { ok: false }, respHeaders);
        return true;
      }
      if (stOp === "view") {
        if (!st.viewedBy.includes(me.id)) {
          st.viewedBy.push(me.id);
          persistState();
        }
        sendJson(res, 200, { ok: true, viewsCount: st.viewedBy.length }, respHeaders);
        return true;
      }
      if (stOp === "delete") {
        if (st.userId !== me.id) {
          sendJson(res, 403, { ok: false, error: "Você só pode apagar o seu próprio Status." }, respHeaders);
          return true;
        }
        statuses.delete(st.id);
        mediaCache.delete(`status:${st.id}`);
        persistState();
        broadcastToAllOnline("status_update", { deletedId: st.id });
        sendJson(res, 200, { ok: true, statuses: listActiveStatuses() }, respHeaders);
        return true;
      }
      if (stOp === "reply") {
        let body = {};
        try {
          body = await readJsonBody(req, 4096);
        } catch {
          sendJson(res, 400, { ok: false }, respHeaders);
          return true;
        }
        const replyText = String(body.text || "").trim().slice(0, 400);
        if (!replyText || st.userId === me.id || isBlockedBetween(me.id, st.userId)) {
          sendJson(res, 400, { ok: false, error: "Não foi possível responder a este status." }, respHeaders);
          return true;
        }
        let dm = null;
        for (const c of conversations.values()) {
          if (c.type === "dm" && c.memberIds.length === 2 && c.memberIds.includes(me.id) && c.memberIds.includes(st.userId)) {
            dm = c;
            break;
          }
        }
        const now = Date.now();
        if (!dm) {
          dm = {
            id: `dm_${crypto.randomBytes(6).toString("hex")}`,
            type: "dm",
            name: "",
            description: "",
            photoData: "",
            hasPhoto: false,
            pinnedMessageId: "",
            inviteCode: "",
            adminIds: [],
            memberIds: [me.id, st.userId],
            messages: [],
            createdAt: now,
            updatedAt: now,
          };
          conversations.set(dm.id, dm);
        }
        const author = users.get(st.userId);
        dm.messages.push({
          id: crypto.randomBytes(6).toString("hex"),
          senderId: me.id,
          text: replyText,
          imageId: "",
          imageData: "",
          audioId: "",
          audioData: "",
          replyTo: {
            id: st.id,
            author: `Status de ${author ? author.name : "Contato"}`,
            preview: (st.text || "📷 Foto no Status").slice(0, 70),
          },
          reactions: {},
          seenBy: [me.id],
          edited: false,
          forwarded: false,
          deleted: false,
          createdAt: now,
          timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
        });
        dm.updatedAt = now;
        persistState();
        for (const uid of dm.memberIds) {
          sendUserSse(uid, "message", { convId: dm.id, senderId: me.id, title: me.name, body: replyText.slice(0, 90) });
          if (uid !== me.id) pushToUser(uid, me.name, `Respondeu seu status: ${replyText.slice(0, 70)}`, `msg-${dm.id}`, req).catch(() => {});
        }
        sendJson(res, 200, { ok: true, convId: dm.id }, respHeaders);
        return true;
      }
    }

    // Salas de Chamada Multi-Usuários (Voz e Vídeo em Grupo ou 1-a-1):
    // POST /messenger/api/conversations/<convId>/call/join  e  /call/leave
    const callRoomMatch = /^\/messenger\/api\/conversations\/([A-Za-z0-9_-]{4,32})\/call\/(join|leave)$/.exec(pathname);
    if (callRoomMatch && method === "POST") {
      const conv = conversations.get(callRoomMatch[1]);
      const act = callRoomMatch[2];
      if (!conv || !conv.memberIds.includes(me.id)) {
        sendJson(res, 404, { ok: false, error: "Conversa não encontrada." }, respHeaders);
        return true;
      }
      if (conv.type === "dm") {
        const peerId = conv.memberIds.find((id) => id !== me.id);
        if (peerId && isBlockedBetween(me.id, peerId)) {
          sendJson(res, 403, { ok: false, error: "Contato bloqueado." }, respHeaders);
          return true;
        }
      }
      let body = {};
      try {
        body = await readJsonBody(req, 4096);
      } catch {
        body = {};
      }
      const reqCallType = body.callType === "video" ? "video" : "audio";
      const myAvatar = me.hasPhoto ? `/messenger/img/user/${me.id}?v=${me.lastPhotoAt || 1}` : "";

      if (act === "join") {
        let room = activeCallRooms.get(conv.id);
        const isNewRoom = !room || room.participants.size === 0;
        const now = Date.now();
        if (isNewRoom) {
          room = {
            convId: conv.id,
            callType: reqCallType,
            startedBy: me.id,
            startedAt: now,
            participants: new Map(),
          };
          activeCallRooms.set(conv.id, room);
        } else if (reqCallType === "video") {
          room.callType = "video";
        }

        const existingParticipants = [...room.participants.values()]
          .filter((p) => p.userId !== me.id)
          .map((p) => ({
            id: p.userId,
            name: p.name,
            avatarUrl: p.avatarUrl,
            callType: p.callType || room.callType,
          }));

        room.participants.set(me.id, {
          userId: me.id,
          name: me.name,
          avatarUrl: myAvatar,
          callType: reqCallType,
          joinedAt: now,
        });

        // Se iniciou uma nova chamada, toca em todos os outros membros + envia Push + registra histórico!
        if (isNewRoom) {
          const convTitle = conv.type === "group" ? conv.name : me.name;
          const convAvatar = conv.type === "group" && conv.hasPhoto ? `/messenger/img/group/${conv.id}?v=${conv.lastPhotoAt || 1}` : myAvatar;
          for (const uid of conv.memberIds) {
            if (uid === me.id) continue;
            const ringPayload = {
              type: "room_ring",
              convId: conv.id,
              convType: conv.type,
              fromUserId: me.id,
              callerName: conv.type === "group" ? `${conv.name} (${me.name})` : me.name,
              callerAvatarUrl: convAvatar,
              callType: reqCallType,
              createdAt: now,
            };
            pendingCalls.set(uid, ringPayload);
            sendUserSse(uid, "call", ringPayload);
            pushToUser(
              uid,
              `${reqCallType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} · ${convTitle}`,
              conv.type === "group" ? `${me.name} iniciou uma chamada em grupo — toque para entrar` : `Toque para atender ${me.name} no Natal Chat`,
              `call-${conv.id}`,
              req
            ).catch(() => {});
            if (conv.type === "dm") {
              callHistory.push({
                id: `call_${crypto.randomBytes(5).toString("hex")}`,
                fromUserId: me.id,
                toUserId: uid,
                convId: conv.id,
                callType: reqCallType,
                status: "missed",
                createdAt: now,
              });
              if (callHistory.length > 120) callHistory = callHistory.slice(-120);
            }
          }
          conv.messages.push({
            id: crypto.randomBytes(6).toString("hex"),
            senderId: "system",
            text: `${reqCallType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} iniciada por ${me.name}`,
            createdAt: now,
            timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
            seenBy: [me.id],
            reactions: {},
          });
          conv.updatedAt = now;
          persistState();
        } else {
          // Marca como atendida no histórico DM se o outro entrou!
          pendingCalls.delete(me.id);
          if (conv.type === "dm") {
            const recent = [...callHistory].reverse().find((c) => c.convId === conv.id && Date.now() - c.createdAt < 180000);
            if (recent) {
              recent.status = "answered";
              persistState();
            }
          }
        }

        const roomSummary = formatCallRoom(room);
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "call_room_update", activeCall: roomSummary });
        sendJson(res, 200, { ok: true, room: roomSummary, existingParticipants }, respHeaders);
        return true;
      }

      if (act === "leave") {
        const room = activeCallRooms.get(conv.id);
        pendingCalls.delete(me.id);
        pendingCallIce.delete(me.id);
        if (room) {
          room.participants.delete(me.id);
          for (const otherId of room.participants.keys()) {
            sendUserSse(otherId, "call", { type: "peer_left", convId: conv.id, fromUserId: me.id, callerName: me.name });
          }
          if (room.participants.size === 0) {
            activeCallRooms.delete(conv.id);
            // Limpa ring pendente dos outros membros da conversa
            for (const uid of conv.memberIds) {
              const p = pendingCalls.get(uid);
              if (p && p.convId === conv.id) {
                pendingCalls.delete(uid);
                pendingCallIce.delete(uid);
                sendUserSse(uid, "call", { type: "room_ended", convId: conv.id, fromUserId: me.id });
              }
            }
            const now = Date.now();
            conv.messages.push({
              id: crypto.randomBytes(6).toString("hex"),
              senderId: "system",
              text: "Chamada encerrada",
              createdAt: now,
              timeUtc: new Date(now).toISOString().slice(11, 16) + " UTC",
              seenBy: [me.id],
              reactions: {},
            });
            conv.updatedAt = now;
            persistState();
          }
        }
        broadcastToUsers(conv.memberIds, "conv_update", { convId: conv.id, reason: "call_room_update", activeCall: formatCallRoom(activeCallRooms.get(conv.id)) });
        sendJson(res, 200, { ok: true }, respHeaders);
        return true;
      }
    }

    // Sinalização WebRTC Voz & Vídeo (1-a-1 e Multi-Usuários): POST /messenger/api/call/signal
    if (pathname === "/messenger/api/call/signal" && method === "POST") {
      let sig;
      try {
        sig = await readJsonBody(req, 65536);
      } catch {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      const targetUserId = String(sig.targetUserId || "").trim();
      const convId = String(sig.convId || "").trim();
      const sigType = String(sig.type || "").trim();
      const callType = sig.callType === "video" ? "video" : "audio";
      const roomMode = Boolean(sig.roomMode);
      if (!targetUserId || !users.has(targetUserId) || !["offer", "answer", "ice", "reject", "hangup", "busy"].includes(sigType)) {
        sendJson(res, 400, { ok: false }, respHeaders);
        return true;
      }
      if (sigType === "offer" && isBlockedBetween(me.id, targetUserId)) {
        sendJson(res, 403, { ok: false, error: "Contato bloqueado." }, respHeaders);
        return true;
      }

      const payload = {
        convId,
        roomMode,
        fromUserId: me.id,
        callerName: me.name,
        callerHandle: me.handle,
        callerAvatarUrl: me.hasPhoto ? `/messenger/img/user/${me.id}?v=${me.lastPhotoAt || 1}` : "",
        type: sigType,
        callType,
        sdp: sig.sdp || null,
        candidate: sig.candidate || null,
        createdAt: Date.now(),
      };

      if (sigType === "ice" && payload.candidate) {
        const list = pendingCallIce.get(targetUserId) || [];
        list.push({ payload, ts: Date.now() });
        pendingCallIce.set(targetUserId, list.slice(-40));
      }

      if (!roomMode) {
        if (sigType === "offer") {
          pendingCalls.set(targetUserId, payload);
          pendingCallIce.delete(targetUserId);
          callHistory.push({
            id: `call_${crypto.randomBytes(5).toString("hex")}`,
            fromUserId: me.id,
            toUserId: targetUserId,
            convId,
            callType,
            status: "missed",
            createdAt: Date.now(),
          });
          if (callHistory.length > 120) callHistory = callHistory.slice(-120);
          persistState();
          pushToUser(
            targetUserId,
            `${callType === "video" ? "📹 Chamada de vídeo" : "📞 Ligação de voz"} · ${me.name}`,
            `Toque para atender ${me.name} no Natal Chat`,
            `call-${me.id}`,
            req
          ).catch(() => {});
        } else if (["answer", "reject", "hangup", "busy"].includes(sigType)) {
          pendingCalls.delete(targetUserId);
          pendingCalls.delete(me.id);
          pendingCallIce.delete(targetUserId);
          const recentCall = [...callHistory]
            .reverse()
            .find(
              (c) =>
                ((c.fromUserId === me.id && c.toUserId === targetUserId) ||
                  (c.fromUserId === targetUserId && c.toUserId === me.id)) &&
                Date.now() - c.createdAt < 180000
            );
          if (recentCall && (sigType === "answer" || sigType === "reject")) {
            recentCall.status = sigType === "answer" ? "answered" : "rejected";
            persistState();
          }
        }
      } else if (sigType === "reject") {
        pendingCalls.delete(me.id);
        const recent = [...callHistory].reverse().find((c) => c.convId === convId && Date.now() - c.createdAt < 180000);
        if (recent) {
          recent.status = "rejected";
          persistState();
        }
      }

      sendUserSse(targetUserId, "call", payload);
      sendJson(res, 200, { ok: true }, respHeaders);
      return true;
    }

    sendJson(res, 404, { ok: false, error: "Rota não encontrada." }, respHeaders);
    return true;
  }

  return {
    handleRequest,
    shutdown,
  };
}
