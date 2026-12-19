(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  const isStandaloneRoot = document.body.dataset.standaloneRoot === "1";
  function chatAppBaseUrl() {
    return isStandaloneRoot ? location.origin : `${location.origin}/messenger`;
  }

  // ===== PWA Install & Service Worker =====
  if ("serviceWorker" in navigator) {
    const swUrl = isStandaloneRoot ? "/chat-sw.js" : "/sw.js";
    navigator.serviceWorker.register(swUrl, { scope: "/" }).catch(() => {});
  }

  let deferredPwaPrompt = null;
  const pwaInstallBtns = $$("[data-pwa-install]");
  const pwaBox = $("[data-pwa-box]");
  const pwaBadge = $("[data-pwa-badge]");
  const pwaHint = $("[data-pwa-hint]");
  const isStandalone =
    Boolean(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
    window.navigator.standalone === true;
  const ua = navigator.userAgent || "";
  const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);

  if (isStandalone && pwaBox) pwaBox.hidden = true;
  else if (isIos) {
    if (pwaBadge) pwaBadge.textContent = "iPhone / iPad";
    if (pwaHint) pwaHint.textContent = "No Safari, toque em Compartilhar (⬆️) → Adicionar à Tela de Início → Adicionar para ter o Natal Chat como app!";
  }

  window.addEventListener("beforeinstallprompt", (ev) => {
    ev.preventDefault();
    deferredPwaPrompt = ev;
    if (!isStandalone) {
      pwaInstallBtns.forEach((b) => (b.hidden = false));
      if (pwaBadge) pwaBadge.textContent = "Pronto para baixar";
    }
  });

  pwaInstallBtns.forEach((btn) => {
    btn.addEventListener("click", async () => {
      if (!deferredPwaPrompt) return;
      btn.disabled = true;
      try {
        deferredPwaPrompt.prompt();
        const choice = await deferredPwaPrompt.userChoice;
        deferredPwaPrompt = null;
        if (choice && choice.outcome === "accepted") {
          pwaInstallBtns.forEach((b) => (b.hidden = true));
          if (pwaBox) pwaBox.hidden = true;
        } else {
          btn.disabled = false;
        }
      } catch {
        btn.disabled = false;
      }
    });
  });

  // ===== Helpers =====
  function esc(str) {
    return String(str ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#39;");
  }

  function initialOf(name) {
    const s = String(name || "").trim();
    return s ? s[0].toUpperCase() : "U";
  }

  function formatLastSeen(ts) {
    if (!ts) return "Offline";
    const d = new Date(Number(ts));
    const hh = String(d.getHours()).padStart(2, "0");
    const mm = String(d.getMinutes()).padStart(2, "0");
    return `visto por último às ${hh}:${mm}`;
  }

  function formatLocalTime(ts) {
    if (!ts) return "";
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return "";
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  }

  function formatDateLabel(ts) {
    if (!ts) return "";
    const d = new Date(Number(ts));
    if (Number.isNaN(d.getTime())) return "";
    const now = new Date();
    const todayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
    const yest = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
    const yestKey = `${yest.getFullYear()}-${yest.getMonth()}-${yest.getDate()}`;
    const key = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
    if (key === todayKey) return "Hoje";
    if (key === yestKey) return "Ontem";
    return `${String(d.getDate()).padStart(2, "0")}/${String(d.getMonth() + 1).padStart(2, "0")}/${d.getFullYear()}`;
  }

  function formatCallDateTime(ts) {
    if (!ts) return "";
    return `${formatDateLabel(ts)}, ${formatLocalTime(ts)}`;
  }

  function openLightbox(url) {
    if (!url || !lightbox || !lightboxImg) return;
    lightboxImg.src = url;
    lightbox.hidden = false;
  }

  function renderAvatarInner(name, url) {
    if (url) return `<img src="${esc(url)}" alt="${esc(name)}">`;
    return `<span>${esc(initialOf(name))}</span>`;
  }

  function stripExifToJpeg(file, maxDim = 720) {
    return new Promise((resolve, reject) => {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        try {
          let w = img.naturalWidth || img.width;
          let h = img.naturalHeight || img.height;
          if (w > maxDim || h > maxDim) {
            if (w >= h) {
              h = Math.round((h * maxDim) / w);
              w = maxDim;
            } else {
              w = Math.round((w * maxDim) / h);
              h = maxDim;
            }
          }
          const canvas = document.createElement("canvas");
          canvas.width = Math.max(1, w);
          canvas.height = Math.max(1, h);
          canvas.getContext("2d").drawImage(img, 0, 0, canvas.width, canvas.height);
          let q = 0.82;
          let dataUrl = canvas.toDataURL("image/jpeg", q);
          while (dataUrl.length > 420000 && q > 0.35) {
            q -= 0.12;
            dataUrl = canvas.toDataURL("image/jpeg", q);
          }
          URL.revokeObjectURL(objUrl);
          resolve(dataUrl);
        } catch (err) {
          URL.revokeObjectURL(objUrl);
          reject(err);
        }
      };
      img.onerror = () => {
        URL.revokeObjectURL(objUrl);
        reject(new Error("INVALID_IMG"));
      };
      img.src = objUrl;
    });
  }

  const STORAGE_SID_KEY = "natal_chat_sid_v1";
  const STORAGE_EMAIL_KEY = "natal_chat_email_v1";
  const STORAGE_QUEUE_KEY = "natal_chat_outbox_v1";

  function loadOfflineQueue() {
    try {
      const parsed = JSON.parse(localStorage.getItem(STORAGE_QUEUE_KEY) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveOfflineQueue(list) {
    try {
      localStorage.setItem(STORAGE_QUEUE_KEY, JSON.stringify((list || []).slice(-30)));
    } catch {}
  }

  function formatRichTextHtml(raw) {
    const safe = esc(raw || "");
    const proto = "htt" + "p";
    const urlRe = new RegExp("\\b" + proto + "s?:\\/\\/[^\\s<]+", "gi");
    const withLinks = safe.replace(urlRe, (url) => {
      return `<a class="wa-msg-link" href="${url}" target="_blank" rel="noreferrer noopener">${url}</a>`;
    });
    return withLinks.replace(/(^|\s)(@[a-z0-9._]{2,24})\b/gi, '$1<span class="wa-mention">$2</span>');
  }

  function getSavedSid() {
    try {
      return localStorage.getItem(STORAGE_SID_KEY) || "";
    } catch {
      return "";
    }
  }

  function saveSid(sid) {
    if (!sid) return;
    try {
      localStorage.setItem(STORAGE_SID_KEY, String(sid));
    } catch {}
  }

  function clearSavedSid() {
    try {
      localStorage.removeItem(STORAGE_SID_KEY);
    } catch {}
  }

  function getLastEmail() {
    try {
      return localStorage.getItem(STORAGE_EMAIL_KEY) || "";
    } catch {
      return "";
    }
  }

  function saveLastEmail(email) {
    if (!email) return;
    try {
      localStorage.setItem(STORAGE_EMAIL_KEY, String(email).trim().toLowerCase());
    } catch {}
  }

  async function apiJson(url, opts = {}) {
    const headers = {};
    if (opts.body) headers["Content-Type"] = "application/json; charset=utf-8";
    const sid = getSavedSid();
    if (sid) headers["X-Messenger-Session"] = sid;
    try {
      const res = await fetch(url, {
        method: opts.method || "GET",
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
        credentials: "same-origin",
        cache: "no-store",
      });
      const data = await res.json().catch(() => ({}));
      return { ok: res.ok, status: res.status, networkError: false, data };
    } catch {
      return { ok: false, status: 0, networkError: true, data: {} };
    }
  }

  // ===== Audio & Notifications =====
  let audioCtx = null;
  let soundOn = true;
  let ringTimer = null;

  function ensureAudio() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(() => {});
    return audioCtx;
  }

  function unlockAudio() {
    ensureAudio();
    window.removeEventListener("pointerdown", unlockAudio);
    window.removeEventListener("keydown", unlockAudio);
  }
  window.addEventListener("pointerdown", unlockAudio, { passive: true });
  window.addEventListener("keydown", unlockAudio, { passive: true });

  function playMsgPop() {
    if (!soundOn) return;
    try {
      const ctx = ensureAudio();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const g = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(820, now);
      osc.frequency.setValueAtTime(1120, now + 0.06);
      g.gain.setValueAtTime(0.001, now);
      g.gain.exponentialRampToValueAtTime(0.08, now + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0001, now + 0.19);
      osc.connect(g);
      g.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.2);
    } catch {}
  }

  function playRingBurst() {
    if (!soundOn) return;
    try {
      if (navigator.vibrate) navigator.vibrate([320, 140, 320]);
    } catch {}
    try {
      const ctx = ensureAudio();
      if (!ctx) return;
      const now = ctx.currentTime;
      [
        [0.0, 987.77, 1318.51],
        [0.24, 987.77, 1318.51],
        [0.54, 1174.66, 1567.98],
      ].forEach(([off, f1, f2]) => {
        const t0 = now + off;
        const osc = ctx.createOscillator();
        const g = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(f1, t0);
        osc.frequency.setValueAtTime(f2, t0 + 0.09);
        g.gain.setValueAtTime(0.001, t0);
        g.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.21);
        osc.connect(g);
        g.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.22);
      });
    } catch {}
  }

  function startRingtone() {
    stopRingtone();
    playRingBurst();
    ringTimer = setInterval(playRingBurst, 1750);
  }

  function stopRingtone() {
    if (ringTimer) {
      clearInterval(ringTimer);
      ringTimer = null;
    }
    try {
      if (navigator.vibrate) navigator.vibrate(0);
    } catch {}
  }

  const toastStack = $("[data-toast-stack]");
  function showToast(title, text, onClick) {
    if (!toastStack) return;
    const el = document.createElement("div");
    el.className = "wa-toast";
    const body = document.createElement("div");
    body.className = "wa-toast-text";
    const st = document.createElement("strong");
    st.textContent = title || "Natal Chat";
    const sp = document.createElement("span");
    sp.textContent = text || "";
    body.appendChild(st);
    body.appendChild(sp);
    el.appendChild(body);
    if (onClick) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "wa-btn wa-btn-sm wa-btn-primary";
      btn.textContent = "Abrir";
      btn.addEventListener("click", () => {
        el.remove();
        onClick();
      });
      el.appendChild(btn);
    }
    toastStack.appendChild(el);
    setTimeout(() => {
      if (el.parentNode) el.remove();
    }, 5500);
  }

  // ===== App State =====
  const state = {
    me: null,
    iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }],
    vapidPublicKey: "",
    pushActive: false,
    conversations: [],
    people: [],
    statuses: [],
    starredMessages: [],
    callHistory: [],
    offlineQueue: loadOfflineQueue(),
    convFilter: "all",
    forwardMsgId: "",
    activeConvId: "",
    activeMessages: [],
    renderedConvId: "",
    replyTo: null,
    pendingPhotoData: "",
    pendingAudioData: "",
    searchText: "",
    msgSearchText: "",
    sse: null,
    inviteCode: document.body.dataset.inviteCode || "",
  };

  // ===== DOM Refs =====
  const authScreen = $("[data-auth-screen]");
  const waApp = $("[data-wa-app]");
  const authAlert = $("[data-auth-alert]");
  const loginForm = $("[data-login-form]");
  const regForm = $("[data-register-form]");
  const convListEl = $("[data-conv-list]");
  const peopleListEl = $("[data-people-list]");
  const statusListEl = $("[data-status-list]");
  const callsListEl = $("[data-calls-list]");
  const starredDrawer = $("[data-starred-drawer]");
  const starredListEl = $("[data-starred-list]");
  const forwardModal = $("[data-forward-modal]");
  const forwardListEl = $("[data-forward-list]");
  const connBanner = $("[data-conn-banner]");
  const scrollDownBtn = $("[data-scroll-bottom]");
  const muteConvBtn = $("[data-mute-conv]");
  const pinConvBtn = $("[data-pin-conv]");
  const emptyStage = $("[data-empty-stage]");
  const chatView = $("[data-chat-view]");
  const messagesArea = $("[data-messages-area]");
  const typingBar = $("[data-typing-bar]");
  const typingText = $("[data-typing-text]");
  const infoPanel = $("[data-info-panel]");
  const infoHeading = $("[data-info-heading]");
  const infoBody = $("[data-info-body]");
  const profileDrawer = $("[data-profile-drawer]");
  const groupModal = $("[data-group-modal]");
  const statusModal = $("[data-status-modal]");
  const statusViewer = $("[data-status-viewer]");
  const lightbox = $("[data-lightbox]");
  const lightboxImg = $("[data-lightbox-img]");

  // ===== Auth UI =====
  $$("[data-auth-tab]").forEach((tabBtn) => {
    tabBtn.addEventListener("click", () => {
      const which = tabBtn.dataset.authTab;
      $$("[data-auth-tab]").forEach((b) => b.classList.toggle("active", b === tabBtn));
      if (loginForm) loginForm.hidden = which !== "login";
      if (regForm) regForm.hidden = which !== "register";
      if (authAlert) authAlert.hidden = true;
    });
  });

  function showAuthError(msg) {
    if (!authAlert) return;
    authAlert.textContent = msg;
    authAlert.hidden = false;
  }

  const regPhotoFile = $("[data-reg-photo-file]");
  const regPhotoInput = $("[data-reg-photo-input]");
  const regAvatarImg = $("[data-reg-avatar-img]");
  if (regPhotoFile) {
    regPhotoFile.addEventListener("change", async () => {
      const f = regPhotoFile.files && regPhotoFile.files[0];
      if (!f) return;
      try {
        const dataUrl = await stripExifToJpeg(f, 480);
        if (regPhotoInput) regPhotoInput.value = dataUrl;
        if (regAvatarImg) {
          regAvatarImg.src = dataUrl;
          regAvatarImg.hidden = false;
        }
      } catch {}
    });
  }

  const loginEmailInput = $("#login_email");
  if (loginEmailInput && !loginEmailInput.value) {
    const remembered = getLastEmail();
    if (remembered) loginEmailInput.value = remembered;
  }

  if (loginForm) {
    loginForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (authAlert) authAlert.hidden = true;
      const fd = new FormData(loginForm);
      const email = String(fd.get("email") || "").trim();
      const res = await apiJson("/messenger/api/login", {
        method: "POST",
        body: { email, password: fd.get("password") },
      });
      if (!res.ok || !res.data.ok) {
        showAuthError(res.data.error || "Não foi possível entrar.");
        return;
      }
      if (res.data.sessionToken) saveSid(res.data.sessionToken);
      if (email) saveLastEmail(email);
      await bootAuthenticated();
    });
  }

  if (regForm) {
    regForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (authAlert) authAlert.hidden = true;
      const fd = new FormData(regForm);
      const email = String(fd.get("email") || "").trim();
      const res = await apiJson("/messenger/api/register", {
        method: "POST",
        body: {
          name: fd.get("name"),
          email,
          bio: fd.get("bio"),
          password: fd.get("password"),
          photoData: fd.get("photoData"),
        },
      });
      if (!res.ok || !res.data.ok) {
        showAuthError(res.data.error || "Erro ao criar perfil.");
        return;
      }
      if (res.data.sessionToken) saveSid(res.data.sessionToken);
      if (email) saveLastEmail(email);
      await bootAuthenticated();
    });
  }

  // ===== Render Functions =====
  function updateBadges() {
    const total = state.conversations.reduce((acc, c) => acc + (Number(c.unread) || 0), 0);
    const badgeEl = $("[data-total-unread]");
    if (badgeEl) {
      badgeEl.textContent = String(total);
      badgeEl.hidden = total <= 0;
    }
    document.title = total > 0 ? `(${total}) Natal Chat` : "Natal Chat";
    try {
      if (total > 0 && navigator.setAppBadge) navigator.setAppBadge(total).catch(() => {});
      else if (total === 0 && navigator.clearAppBadge) navigator.clearAppBadge().catch(() => {});
    } catch {}
  }

  function renderMe() {
    if (!state.me) return;
    const av = $("[data-me-avatar]");
    if (av) av.innerHTML = renderAvatarInner(state.me.name, state.me.avatarUrl);
    const nameEl = $("[data-me-name]");
    if (nameEl) nameEl.textContent = state.me.name;
    const hEl = $("[data-me-handle]");
    if (hEl) hEl.textContent = state.me.email || "@" + state.me.handle;

    // Profile drawer fields
    const pName = $("#prof_name");
    if (pName) pName.value = state.me.name;
    const pEmail = $("#prof_email");
    if (pEmail) pEmail.value = state.me.email || "";
    const pBio = $("#prof_bio");
    if (pBio) pBio.value = state.me.bio || "";
    const pHideLs = $("[data-prof-hide-lastseen]");
    if (pHideLs) pHideLs.checked = Boolean(state.me.hideLastSeen);
    const pDisRec = $("[data-prof-disable-receipts]");
    if (pDisRec) pDisRec.checked = Boolean(state.me.disableReadReceipts);
    const pHandle = $("[data-prof-handle]");
    if (pHandle) pHandle.textContent = "@" + state.me.handle;
    const pImg = $("[data-prof-avatar-img]");
    const pLet = $("[data-prof-avatar-letter]");
    const pRemWrap = $("[data-prof-remove-wrap]");
    if (state.me.avatarUrl) {
      if (pImg) {
        pImg.src = state.me.avatarUrl;
        pImg.hidden = false;
      }
      if (pLet) pLet.hidden = true;
      if (pRemWrap) pRemWrap.hidden = false;
    } else {
      if (pImg) pImg.hidden = true;
      if (pLet) {
        pLet.textContent = initialOf(state.me.name);
        pLet.hidden = false;
      }
      if (pRemWrap) pRemWrap.hidden = true;
    }
    const pushBtn = $("[data-push-btn]");
    if (pushBtn && state.pushActive) {
      pushBtn.textContent = "🔔 Notificações na tela bloqueada: Ativas";
    }
  }

  function renderConversationsList() {
    if (!convListEl) return;
    const q = state.searchText.trim().toLowerCase();
    const list = state.conversations.filter((c) => {
      if (state.convFilter === "unread" && !(c.unread > 0)) return false;
      if (state.convFilter === "groups" && c.type !== "group") return false;
      if (state.convFilter === "pinned" && !c.pinned) return false;
      if (!q) return true;
      return `${c.title} ${c.subtitle} ${c.lastPreview}`.toLowerCase().includes(q);
    });
    if (list.length === 0) {
      const emptyMsg =
        state.convFilter !== "all"
          ? "Nenhuma conversa corresponde a este filtro."
          : "Nenhuma conversa ainda. Vá na aba <strong>Pessoas</strong> ou clique em 👥 para criar um grupo!";
      convListEl.innerHTML = `<div class="wa-empty-stage"><p>${emptyMsg}</p></div>`;
      updateBadges();
      return;
    }
    convListEl.innerHTML = list
      .map((c) => {
        const activeCls = c.id === state.activeConvId ? " active" : "";
        const unreadHtml = c.unread > 0 ? `<span class="wa-badge-count">${c.unread}</span>` : "";
        const muteHtml = c.muted ? `<span class="wa-muted-xs" title="Silenciada">🔕</span>` : "";
        const liveCallHtml = c.activeCall && c.activeCall.count > 0 ? `<span class="wa-live-call-pill">${c.activeCall.callType === "video" ? "📹" : "📞"} ${c.activeCall.count}</span>` : "";
        const onlineDot = c.online ? `<span class="wa-online-dot" title="Online"></span>` : "";
        const displayTime = formatLocalTime(c.lastTimestamp) || c.lastTime || "";
        return `<button class="wa-conv-item${activeCls}" type="button" data-select-conv="${esc(c.id)}">
          <span class="wa-avatar-circle">${renderAvatarInner(c.title, c.avatarUrl)}</span>
          <span class="wa-conv-info">
            <span class="wa-conv-top">
              <strong>${c.pinned ? "📌 " : ""}${c.type === "group" ? "👥 " : ""}${esc(c.title)}</strong>
              <span class="wa-muted-xs">${esc(displayTime)}</span>
            </span>
            <span class="wa-conv-bottom">
              <span class="wa-conv-preview">${esc(c.lastPreview)}</span>
              <span class="wa-row-gap">${liveCallHtml}${muteHtml}${onlineDot}${unreadHtml}</span>
            </span>
          </span>
        </button>`;
      })
      .join("");
    updateBadges();
  }

  function renderCallHistory() {
    if (!callsListEl) return;
    if (!state.callHistory.length) {
      callsListEl.innerHTML = `<div class="wa-empty-stage"><p>Nenhuma ligação registrada ainda. Abra uma conversa e toque em 📞 ou 📹 para ligar!</p></div>`;
      return;
    }
    callsListEl.innerHTML = state.callHistory
      .map((c) => {
        const peerName = c.peer ? c.peer.name : "Contato";
        const peerAvatar = c.peer ? c.peer.avatarUrl : "";
        const isMissed = !c.outgoing && (c.status === "missed" || c.status === "rejected");
        const dirText = c.outgoing
          ? c.status === "answered"
            ? "↗ Feita"
            : c.status === "rejected"
              ? "↗ Recusada"
              : "↗ Não atendida"
          : c.status === "answered"
            ? "↙ Recebida"
            : c.status === "rejected"
              ? "↙ Recusada"
              : "↙ Perdida";
        const typeLabel = c.callType === "video" ? "Vídeo" : "Voz";
        return `<div class="wa-call-log-row">
          <span class="wa-avatar-circle">${renderAvatarInner(peerName, peerAvatar)}</span>
          <span class="wa-conv-info">
            <strong>${esc(peerName)}</strong>
            <span class="wa-call-log-sub${isMissed ? " missed" : ""}">${esc(dirText)} · ${typeLabel} · ${esc(formatCallDateTime(c.createdAt))}</span>
          </span>
          <span class="wa-icon-actions">
            <button class="wa-icon-btn" type="button" data-callback-peer="${esc(c.peerId)}" data-callback-type="audio" title="Ligar por voz">📞</button>
            <button class="wa-icon-btn" type="button" data-callback-peer="${esc(c.peerId)}" data-callback-type="video" title="Ligar em vídeo">📹</button>
          </span>
        </div>`;
      })
      .join("");
  }

  function renderStarredDrawer() {
    if (!starredListEl) return;
    if (!state.starredMessages.length) {
      starredListEl.innerHTML = `<div class="wa-empty-stage"><p>Toque em ⭐ em qualquer mensagem para salvá-la aqui como favorita.</p></div>`;
      return;
    }
    starredListEl.innerHTML = state.starredMessages
      .map(
        (item) => `<button class="wa-starred-card" type="button" data-jump-starred="${esc(item.convId)}">
          <div class="wa-starred-head">
            <strong>${esc(item.convTitle)} · ${esc(item.senderName)}</strong>
            <span class="wa-muted-xs">${esc(formatCallDateTime(item.createdAt))}</span>
          </div>
          ${item.imageUrl ? `<img class="wa-starred-img" src="${esc(item.imageUrl)}" alt="Foto favorita">` : ""}
          <div class="wa-starred-text">${esc(item.text)}</div>
        </button>`
      )
      .join("");
  }

  function renderPeopleList() {
    if (!peopleListEl) return;
    const q = state.searchText.trim().toLowerCase();
    const list = state.people.filter((u) => {
      if (!q) return true;
      return `${u.name} @${u.handle} ${u.bio}`.toLowerCase().includes(q);
    });
    if (list.length === 0) {
      peopleListEl.innerHTML = `<div class="wa-empty-stage"><p>Nenhuma outra pessoa cadastrada ainda. Compartilhe o link <code>${esc(chatAppBaseUrl())}</code> para seus amigos e clientes criarem o perfil!</p></div>`;
      return;
    }
    peopleListEl.innerHTML = list
      .map(
        (u) => `<button class="wa-conv-item" type="button" data-start-dm="${esc(u.id)}">
          <span class="wa-avatar-circle">${renderAvatarInner(u.name, u.avatarUrl)}</span>
          <span class="wa-conv-info">
            <span class="wa-conv-top">
              <strong>${esc(u.name)}</strong>
              <span class="wa-muted-xs">@${esc(u.handle)}</span>
            </span>
            <span class="wa-conv-bottom">
              <span class="wa-conv-preview">${esc(u.bio)}</span>
              ${u.online ? `<span class="wa-online-dot" title="Online"></span>` : ""}
            </span>
          </span>
        </button>`
      )
      .join("");
  }

  function renderStatusesList() {
    if (!statusListEl) return;
    if (state.statuses.length === 0) {
      statusListEl.innerHTML = `<div class="wa-empty-stage"><p>Nenhum Status publicado nas últimas 24h.</p></div>`;
      return;
    }
    // Agrupa múltiplos status do mesmo autor em 1 cartão (estilo WhatsApp!)
    const groups = new Map();
    for (const st of state.statuses) {
      const uid = st.author.id;
      if (!groups.has(uid)) groups.set(uid, { author: st.author, items: [] });
      groups.get(uid).items.push(st);
    }
    statusListEl.innerHTML = [...groups.values()]
      .map((g) => {
        const latest = g.items[0];
        const countTag = g.items.length > 1 ? ` · ${g.items.length} fotos/textos` : "";
        return `<button class="wa-conv-item" type="button" data-view-author-status="${esc(g.author.id)}">
          <span class="wa-avatar-circle wa-status-ring">${renderAvatarInner(g.author.name, g.author.avatarUrl)}</span>
          <span class="wa-conv-info">
            <span class="wa-conv-top">
              <strong>${esc(g.author.name)}${g.author.id === state.me?.id ? " (Você)" : ""}</strong>
              <span class="wa-muted-xs">👁 ${latest.viewsCount}</span>
            </span>
            <span class="wa-conv-bottom">
              <span class="wa-conv-preview">${esc(latest.text || "📷 Foto no Status")}${esc(countTag)}</span>
            </span>
          </span>
        </button>`;
      })
      .join("");
  }

  function getActiveConv() {
    return state.conversations.find((c) => c.id === state.activeConvId) || null;
  }

  function renderActiveChatHeader() {
    const conv = getActiveConv();
    if (!conv) {
      if (emptyStage) emptyStage.hidden = false;
      if (chatView) chatView.hidden = true;
      return;
    }
    if (emptyStage) emptyStage.hidden = true;
    if (chatView) chatView.hidden = false;

    const av = $("[data-active-avatar]");
    if (av) av.innerHTML = renderAvatarInner(conv.title, conv.avatarUrl);
    const titleEl = $("[data-active-title]");
    if (titleEl) titleEl.textContent = conv.title;
    const subEl = $("[data-active-sub]");
    if (subEl) {
      if (conv.type === "group") {
        subEl.textContent = conv.subtitle;
        subEl.classList.remove("online");
      } else if (conv.online) {
        subEl.textContent = "online agora";
        subEl.classList.add("online");
      } else {
        subEl.textContent = formatLastSeen(conv.lastSeenAt);
        subEl.classList.remove("online");
      }
    }
    // Ligações de voz e vídeo disponíveis em conversas 1-a-1 E em Grupos (multi-usuários)!
    $$("[data-start-call]").forEach((b) => {
      b.hidden = false;
    });
    const joinBanner = $("[data-call-join-banner]");
    const joinTitle = $("[data-call-join-title]");
    const joinSub = $("[data-call-join-sub]");
    if (joinBanner) {
      if (conv.activeCall && conv.activeCall.count > 0 && activeCallConvId !== conv.id) {
        const icon = conv.activeCall.callType === "video" ? "📹" : "📞";
        const names = (conv.activeCall.participants || []).map((p) => p.name).slice(0, 4).join(", ");
        if (joinTitle) joinTitle.textContent = `${icon} Chamada em andamento (${conv.activeCall.count} pessoa${conv.activeCall.count > 1 ? "s" : ""})`;
        if (joinSub) joinSub.textContent = names ? `Na chamada: ${names}` : "Toque para entrar agora";
        joinBanner.hidden = false;
      } else {
        joinBanner.hidden = true;
      }
    }
    if (muteConvBtn) {
      muteConvBtn.textContent = conv.muted ? "🔕" : "🔔";
      muteConvBtn.classList.toggle("active-toggle", Boolean(conv.muted));
      muteConvBtn.title = conv.muted ? "Ativar notificações desta conversa" : "Silenciar esta conversa";
    }
    if (pinConvBtn) {
      pinConvBtn.classList.toggle("active-toggle", Boolean(conv.pinned));
      pinConvBtn.title = conv.pinned ? "Desafixar conversa" : "Fixar conversa no topo";
    }
    const pinnedBanner = $("[data-pinned-banner]");
    const pinnedAuthor = $("[data-pinned-author]");
    const pinnedPreview = $("[data-pinned-preview]");
    if (pinnedBanner) {
      if (conv.pinnedMessage) {
        if (pinnedAuthor) pinnedAuthor.textContent = `📌 Fixada · ${conv.pinnedMessage.senderName}`;
        if (pinnedPreview) pinnedPreview.textContent = conv.pinnedMessage.preview;
        pinnedBanner.dataset.pinnedMsgId = conv.pinnedMessage.id;
        pinnedBanner.hidden = false;
      } else {
        pinnedBanner.hidden = true;
      }
    }
  }

  function updateScrollDownFab() {
    if (!messagesArea || !scrollDownBtn) return;
    const dist = messagesArea.scrollHeight - messagesArea.scrollTop - messagesArea.clientHeight;
    scrollDownBtn.hidden = dist < 180;
  }

  function buildMessageBubbleInner(m, conv) {
    const showSender = conv.type === "group" && !m.isMine;
    const senderHtml = showSender
      ? `<span class="wa-sender-name wa-sender-c${m.senderColor}">${esc(m.senderName)}</span>`
      : `<span></span>`;

    const fwdHtml = m.forwarded && !m.deleted ? `<div class="wa-forwarded-tag">↪ Encaminhada</div>` : "";
    const quoteHtml = m.replyTo
      ? `<div class="wa-quote"><strong>${esc(m.replyTo.author)}</strong><span>${esc(m.replyTo.preview)}</span></div>`
      : "";
    const imgHtml = m.imageUrl
      ? `<button class="wa-msg-img-btn" type="button" data-zoom-img="${esc(m.imageUrl)}"><img class="wa-msg-img" src="${esc(m.imageUrl)}" alt="Foto"></button>`
      : "";
    const audHtml = m.audioUrl
      ? `<div class="wa-audio-wrap">
          <audio class="wa-msg-audio" controls preload="metadata" src="${esc(m.audioUrl)}"></audio>
          <button class="wa-speed-btn" type="button" data-audio-speed title="Velocidade do áudio">1×</button>
        </div>`
      : "";
    const pollHtml =
      !m.deleted && m.poll
        ? `<div class="wa-poll-card">
            <div class="wa-poll-question">📊 ${esc(m.poll.question)}</div>
            ${(m.poll.options || [])
              .map((o) => {
                const pct = m.poll.totalVotes > 0 ? Math.round((o.votesCount / m.poll.totalVotes) * 100) : 0;
                return `<button class="wa-poll-opt${o.votedByMe ? " voted" : ""}" type="button" data-poll-msg="${esc(m.id)}" data-poll-opt="${esc(o.id)}">
                  <div class="wa-poll-opt-top">
                    <span>${o.votedByMe ? "✓ " : ""}${esc(o.text)}</span>
                    <strong>${o.votesCount} (${pct}%)</strong>
                  </div>
                  <progress class="wa-poll-bar" max="100" value="${pct}"></progress>
                </button>`;
              })
              .join("")}
            <div class="wa-poll-total">${m.poll.totalVotes} voto(s)</div>
          </div>`
        : "";
    const textHtml = m.deleted
      ? `<p class="wa-msg-deleted">🚫 Mensagem apagada</p>`
      : m.text
        ? `<p class="wa-msg-text">${formatRichTextHtml(m.text)}</p>`
        : "";

    const reactions = Object.entries(m.reactions || {})
      .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
      .map(([em, arr]) => `<span class="wa-react-chip">${esc(em)}${arr.length > 1 ? " " + arr.length : ""}</span>`)
      .join("");

    const tools =
      !m.deleted && !m.pendingOffline
        ? `<span class="wa-msg-tools">
            <button class="wa-mtool" type="button" data-m-reply="${esc(m.id)}" title="Responder">↩</button>
            ${m.text ? `<button class="wa-mtool" type="button" data-m-copy="${esc(m.id)}" title="Copiar texto">📋</button>` : ""}
            <button class="wa-mtool" type="button" data-m-forward="${esc(m.id)}" title="Encaminhar">↪️</button>
            <button class="wa-mtool" type="button" data-m-star="${esc(m.id)}" title="${m.starred ? "Remover favorita" : "Favoritar"}">${m.starred ? "★" : "☆"}</button>
            <button class="wa-mtool" type="button" data-m-pin="${esc(m.id)}" title="${m.pinned ? "Desafixar mensagem" : "Fixar no topo"}">📌</button>
            ${m.isMine && m.text ? `<button class="wa-mtool" type="button" data-m-edit="${esc(m.id)}" title="Editar">✏️</button>` : ""}
            ${["👍", "❤️", "😂", "🔥"].map((em) => `<button class="wa-mtool" type="button" data-m-react="${esc(m.id)}" data-emoji="${em}">${em}</button>`).join("")}
            ${m.isMine || (conv.type === "group" && (conv.adminIds || []).includes(state.me.id)) ? `<button class="wa-mtool" type="button" data-m-del="${esc(m.id)}" title="Apagar">🗑️</button>` : ""}
          </span>`
        : "";

    const tickHtml = m.pendingOffline
      ? `<span class="wa-tick" title="Aguardando conexão">🕒</span>`
      : m.isMine
        ? m.seen
          ? `<span class="wa-tick seen">✓✓</span>`
          : `<span class="wa-tick">✓</span>`
        : "";
    const starHtml = m.starred ? `<span class="wa-star-mark" title="Favorita">⭐</span>` : "";
    const displayTime = formatLocalTime(m.createdAt) || m.timeUtc || "";

    return `<div class="wa-bubble">
      <div class="wa-bubble-head">${senderHtml}${tools}</div>
      ${fwdHtml}
      ${quoteHtml}
      ${imgHtml}
      ${audHtml}
      ${pollHtml}
      ${textHtml}
      <div class="wa-bubble-foot">
        <div class="wa-react-row">${reactions}</div>
        <span class="wa-msg-meta">${starHtml}${m.edited ? "<em>editada</em>" : ""}${esc(displayTime)}${tickHtml}</span>
      </div>
    </div>`;
  }

  function renderMessages(forceScroll = false) {
    const conv = getActiveConv();
    if (!conv || !messagesArea) return;
    const q = state.msgSearchText.trim().toLowerCase();
    const wasNearBottom = messagesArea.scrollHeight - messagesArea.scrollTop - messagesArea.clientHeight < 120;

    // Combina mensagens confirmadas + fila offline pendente desta conversa
    const pendingForConv = (state.offlineQueue || [])
      .filter((item) => item.convId === conv.id)
      .map((item) => ({
        id: item.localId,
        senderId: state.me?.id || "me",
        isMine: true,
        senderName: state.me?.name || "Você",
        text: item.text,
        createdAt: item.createdAt,
        pendingOffline: true,
      }));
    const allMsgs = [...state.activeMessages, ...pendingForConv];

    if (allMsgs.length === 0) {
      state.renderedConvId = conv.id;
      messagesArea.innerHTML = `<div class="wa-sys-pill">🔒 Conversa permanente iniciada. Envie sua primeira mensagem!</div>`;
      updateScrollDownFab();
      return;
    }

    // Troca de conversa: limpa container antes de popular
    if (state.renderedConvId !== conv.id) {
      messagesArea.innerHTML = "";
      state.renderedConvId = conv.id;
    } else {
      // Remove aviso de conversa vazia se agora há mensagens
      const emptyPill = messagesArea.querySelector(":scope > .wa-sys-pill:not([data-node-key])");
      if (emptyPill) emptyPill.remove();
    }

    // Reconciliação incremental por data-node-key (NUNCA recria players de áudio que já estão tocando!)
    const existingMap = new Map();
    for (const child of Array.from(messagesArea.children)) {
      const k = child.dataset.nodeKey;
      if (k) existingMap.set(k, child);
      else child.remove();
    }

    const desiredKeys = new Set();
    const desiredNodes = [];
    let lastDayKey = "";

    for (const m of allMsgs) {
      const hiddenMatch = q && m.senderId !== "system" && !(m.text || "").toLowerCase().includes(q) && !(m.poll?.question || "").toLowerCase().includes(q);
      if (m.createdAt && !hiddenMatch) {
        const d = new Date(Number(m.createdAt));
        const dayKey = `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
        if (dayKey !== lastDayKey) {
          lastDayKey = dayKey;
          const dk = `day:${dayKey}`;
          desiredKeys.add(dk);
          let dayEl = existingMap.get(dk);
          if (!dayEl) {
            dayEl = document.createElement("div");
            dayEl.className = "wa-date-pill";
            dayEl.dataset.nodeKey = dk;
            dayEl.textContent = formatDateLabel(m.createdAt);
          }
          desiredNodes.push(dayEl);
        }
      }

      const key = `msg:${m.id}`;
      desiredKeys.add(key);

      if (m.senderId === "system") {
        let sysEl = existingMap.get(key);
        if (!sysEl) {
          sysEl = document.createElement("div");
          sysEl.className = "wa-sys-pill";
          sysEl.dataset.nodeKey = key;
          sysEl.textContent = m.text;
        }
        desiredNodes.push(sysEl);
        continue;
      }

      const sig = JSON.stringify([
        m.text,
        m.deleted,
        m.edited,
        m.starred,
        m.pinned,
        m.seen,
        m.imageUrl,
        m.audioUrl,
        m.reactions,
        m.poll,
        m.pendingOffline,
      ]);

      let rowEl = existingMap.get(key);
      if (!rowEl) {
        rowEl = document.createElement("div");
        rowEl.className = `wa-msg-row ${m.isMine ? "mine" : "theirs"}${m.pendingOffline ? " pending" : ""}`;
        rowEl.dataset.nodeKey = key;
        rowEl.dataset.msgId = m.id;
        rowEl.dataset.msgSig = sig;
        rowEl.innerHTML = buildMessageBubbleInner(m, conv);
      } else if (rowEl.dataset.msgSig !== sig) {
        // Se tem áudio tocando, atualiza só reações/meta sem destruir o elemento <audio>!
        const playingAudio = rowEl.querySelector("audio");
        if (playingAudio && !playingAudio.paused && !m.deleted) {
          const tick = rowEl.querySelector(".wa-tick");
          if (tick && m.seen) {
            tick.classList.add("seen");
            tick.textContent = "✓✓";
          }
        } else {
          rowEl.className = `wa-msg-row ${m.isMine ? "mine" : "theirs"}${m.pendingOffline ? " pending" : ""}`;
          rowEl.dataset.msgSig = sig;
          rowEl.innerHTML = buildMessageBubbleInner(m, conv);
        }
      }
      rowEl.hidden = Boolean(hiddenMatch);
      desiredNodes.push(rowEl);
    }

    for (const [k, el] of existingMap.entries()) {
      if (!desiredKeys.has(k)) el.remove();
    }
    desiredNodes.forEach((node, idx) => {
      const curAtIdx = messagesArea.children[idx];
      if (curAtIdx !== node) {
        messagesArea.insertBefore(node, curAtIdx || null);
      }
    });

    if (forceScroll || wasNearBottom) {
      messagesArea.scrollTop = messagesArea.scrollHeight;
    }
    updateScrollDownFab();
  }

  function renderInfoPanel() {
    const conv = getActiveConv();
    if (!conv || !infoPanel || !infoBody) return;
    if (infoHeading) infoHeading.textContent = conv.type === "group" ? "Dados do grupo" : "Dados do contato";

    const sharedPhotos = state.activeMessages.filter((m) => !m.deleted && m.imageUrl);
    const mediaHtml = `<div class="wa-profile-card">
      <label>📸 Mídia da conversa (${sharedPhotos.length})</label>
      ${
        sharedPhotos.length
          ? `<div class="wa-media-grid">${sharedPhotos
              .slice(-18)
              .reverse()
              .map(
                (m) => `<button class="wa-media-thumb-btn" type="button" data-info-zoom="${esc(m.imageUrl)}">
                  <img class="wa-media-thumb" src="${esc(m.imageUrl)}" alt="Mídia">
                </button>`
              )
              .join("")}</div>`
          : `<span class="wa-muted-xs">Nenhuma foto enviada nesta conversa ainda.</span>`
      }
    </div>`;

    const avatarHeroHtml = conv.avatarUrl
      ? `<button class="wa-avatar-zoom-btn" type="button" data-info-zoom="${esc(conv.avatarUrl)}" title="Ampliar foto">
          <div class="wa-avatar-circle wa-avatar-xxl">${renderAvatarInner(conv.title, conv.avatarUrl)}</div>
        </button>`
      : `<div class="wa-avatar-circle wa-avatar-xxl">${renderAvatarInner(conv.title, conv.avatarUrl)}</div>`;

    if (conv.type === "dm") {
      const peer = conv.peer || {};
      infoBody.innerHTML = `
        <div class="wa-profile-hero">${avatarHeroHtml}</div>
        <div class="wa-center">
          <strong class="wa-info-name">${esc(conv.title)}</strong>
          <div class="wa-muted-xs">@${esc(peer.handle || "")}</div>
        </div>
        <div class="wa-row-gap wa-center-row">
          <button class="wa-btn wa-btn-primary wa-btn-sm" type="button" data-info-call="audio">📞 Ligação de voz</button>
          <button class="wa-btn wa-btn-primary wa-btn-sm" type="button" data-info-call="video">📹 Vídeo tela cheia</button>
        </div>
        <div class="wa-profile-card">
          <label>Recado / Sobre</label>
          <div>${esc(peer.bio || "Disponível no Natal Chat")}</div>
        </div>
        <div class="wa-profile-card">
          <label>Status</label>
          <div>${conv.online ? "● Online agora" : esc(formatLastSeen(conv.lastSeenAt))}</div>
        </div>
        ${mediaHtml}
        <button class="wa-btn wa-btn-danger wa-btn-full" type="button" data-toggle-block="${esc(conv.peerId || "")}">${conv.blockedByMe ? "✅ Desbloquear contato" : "🚫 Bloquear contato"}</button>
        <button class="wa-btn wa-btn-danger wa-btn-full" type="button" data-clear-conv>🧹 Limpar mensagens desta conversa</button>`;
      $$("[data-info-call]", infoBody).forEach((b) => {
        b.addEventListener("click", () => startOutgoingCall(b.dataset.infoCall));
      });
      const blkBtn = $("[data-toggle-block]", infoBody);
      if (blkBtn) {
        blkBtn.addEventListener("click", async () => {
          const targetId = blkBtn.dataset.toggleBlock;
          if (!targetId) return;
          const res = await apiJson("/messenger/api/block", { method: "POST", body: { targetUserId: targetId } });
          if (res.ok) {
            await refreshMe();
            renderInfoPanel();
            showToast("Privacidade", res.data.blocked ? "Contato bloqueado." : "Contato desbloqueado.");
          }
        });
      }
    } else {
      const isAdmin = (conv.adminIds || []).includes(state.me.id);
      const inviteUrl = `${chatAppBaseUrl()}/entrar-grupo/${conv.inviteCode}`;
      const nonMembers = state.people.filter((p) => !(conv.members || []).some((m) => m.id === p.id));
      const addOptions = nonMembers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (@${esc(p.handle)})</option>`).join("");
      infoBody.innerHTML = `
        <div class="wa-profile-hero">${avatarHeroHtml}</div>
        <div class="wa-center">
          <strong class="wa-info-name">${esc(conv.title)}</strong>
          <div class="wa-muted-xs">Grupo · ${(conv.members || []).length} participantes</div>
        </div>
        ${conv.description ? `<div class="wa-profile-card"><label>Descrição</label><div>${esc(conv.description)}</div></div>` : ""}
        ${
          isAdmin
            ? `<form class="wa-profile-card wa-form" data-edit-group-form>
                <label>✏️ Editar dados do grupo</label>
                <input name="name" type="text" maxlength="60" value="${esc(conv.title)}" placeholder="Nome do grupo" required>
                <input name="description" type="text" maxlength="160" value="${esc(conv.description || "")}" placeholder="Descrição do grupo">
                <input type="hidden" name="photoData" value="" data-edit-grp-photo-input>
                <label class="wa-btn wa-btn-sm wa-btn-full">
                  📷 Trocar foto do grupo
                  <input type="file" accept="image/jpeg,image/png,image/webp" data-edit-grp-photo-file hidden>
                </label>
                <span class="wa-muted-xs" data-edit-grp-photo-status></span>
                <button class="wa-btn wa-btn-sm wa-btn-primary wa-btn-full" type="submit">Salvar alterações do grupo</button>
              </form>`
            : ""
        }
        <div class="wa-profile-card">
          <label>Link de convite do grupo</label>
          <div class="wa-copy-row">
            <code>${esc(inviteUrl)}</code>
            <button class="wa-btn wa-btn-sm" type="button" data-copy-invite="${esc(inviteUrl)}">Copiar</button>
          </div>
        </div>
        ${
          nonMembers.length > 0
            ? `<div class="wa-profile-card">
                <label>Adicionar participante</label>
                <div class="wa-row-gap">
                  <select class="wa-select-grow" data-add-member-select>${addOptions}</select>
                  <button class="wa-btn wa-btn-sm wa-btn-primary" type="button" data-add-member-btn>Adicionar</button>
                </div>
              </div>`
            : ""
        }
        ${mediaHtml}
        <div class="wa-profile-card">
          <label>Participantes (${(conv.members || []).length})</label>
          <div>
            ${(conv.members || [])
              .map((m) => {
                const mIsAdmin = (conv.adminIds || []).includes(m.id);
                const actions =
                  isAdmin && m.id !== state.me.id
                    ? `<span class="wa-member-actions">
                        ${!mIsAdmin ? `<button class="wa-btn wa-btn-xs" type="button" data-promote-member="${esc(m.id)}">Admin</button>` : ""}
                        <button class="wa-btn wa-btn-xs wa-btn-danger" type="button" data-remove-member="${esc(m.id)}">Remover</button>
                      </span>`
                    : "";
                return `<div class="wa-info-member">
                  <span class="wa-avatar-circle">${renderAvatarInner(m.name, m.avatarUrl)}</span>
                  <div class="wa-conv-info">
                    <strong>${esc(m.name)}${mIsAdmin ? " · Admin" : ""}</strong>
                    <span class="wa-muted-xs">@${esc(m.handle)} · ${esc(m.bio)}</span>
                  </div>
                  ${actions}
                </div>`;
              })
              .join("")}
          </div>
        </div>
        ${isAdmin ? `<button class="wa-btn wa-btn-danger wa-btn-full" type="button" data-clear-conv>🧹 Limpar mensagens do grupo</button>` : ""}
        <button class="wa-btn wa-btn-danger wa-btn-full" type="button" data-leave-group>Sair do grupo</button>`;

      const editGrpFile = $("[data-edit-grp-photo-file]", infoBody);
      const editGrpPhotoInp = $("[data-edit-grp-photo-input]", infoBody);
      const editGrpStatus = $("[data-edit-grp-photo-status]", infoBody);
      if (editGrpFile) {
        editGrpFile.addEventListener("change", async () => {
          const f = editGrpFile.files && editGrpFile.files[0];
          if (!f) return;
          if (editGrpStatus) editGrpStatus.textContent = "Otimizando foto do grupo...";
          try {
            const dataUrl = await stripExifToJpeg(f, 480);
            if (editGrpPhotoInp) editGrpPhotoInp.value = dataUrl;
            if (editGrpStatus) editGrpStatus.textContent = "Nova foto pronta! Clique em Salvar.";
          } catch {
            if (editGrpStatus) editGrpStatus.textContent = "Erro ao ler foto.";
          }
        });
      }

      const editGrpForm = $("[data-edit-group-form]", infoBody);
      if (editGrpForm) {
        editGrpForm.addEventListener("submit", async (ev) => {
          ev.preventDefault();
          const fd = new FormData(editGrpForm);
          const res = await apiJson(`/messenger/api/groups/${conv.id}/update`, {
            method: "POST",
            body: {
              name: fd.get("name"),
              description: fd.get("description"),
              photoData: fd.get("photoData"),
            },
          });
          if (res.ok) {
            await refreshMe();
            renderInfoPanel();
            showToast("Grupo atualizado!", "Nome, descrição e foto salvos.");
          }
        });
      }

      const copyInv = $("[data-copy-invite]", infoBody);
      if (copyInv) {
        copyInv.addEventListener("click", () => {
          navigator.clipboard?.writeText(copyInv.dataset.copyInvite || "").catch(() => {});
          showToast("Link copiado!", "Envie para alguém entrar neste grupo.");
        });
      }
      const addBtn = $("[data-add-member-btn]", infoBody);
      if (addBtn) {
        addBtn.addEventListener("click", async () => {
          const sel = $("[data-add-member-select]", infoBody);
          if (!sel || !sel.value) return;
          const res = await apiJson(`/messenger/api/groups/${conv.id}/add`, { method: "POST", body: { userId: sel.value } });
          if (res.ok) {
            await refreshMe();
            renderInfoPanel();
            showToast("Grupo atualizado", "Participante adicionado!");
          }
        });
      }
      $$("[data-promote-member]", infoBody).forEach((btn) => {
        btn.addEventListener("click", async () => {
          const res = await apiJson(`/messenger/api/groups/${conv.id}/promote`, { method: "POST", body: { userId: btn.dataset.promoteMember } });
          if (res.ok) {
            await refreshMe();
            renderInfoPanel();
            showToast("Admin", "Participante promovido a administrador.");
          }
        });
      });
      $$("[data-remove-member]", infoBody).forEach((btn) => {
        btn.addEventListener("click", async () => {
          if (!confirm("Remover este participante do grupo?")) return;
          const res = await apiJson(`/messenger/api/groups/${conv.id}/remove`, { method: "POST", body: { userId: btn.dataset.removeMember } });
          if (res.ok) {
            await refreshMe();
            renderInfoPanel();
            showToast("Grupo", "Participante removido.");
          }
        });
      });
      const leaveBtn = $("[data-leave-group]", infoBody);
      if (leaveBtn) {
        leaveBtn.addEventListener("click", async () => {
          if (!confirm("Deseja realmente sair deste grupo?")) return;
          await apiJson(`/messenger/api/groups/${conv.id}/leave`, { method: "POST", body: {} });
          state.activeConvId = "";
          infoPanel.hidden = true;
          waApp.classList.remove("mobile-chat-open");
          await refreshMe();
          renderActiveChatHeader();
        });
      }
    }

    $$("[data-info-zoom]", infoBody).forEach((btn) => {
      btn.addEventListener("click", () => openLightbox(btn.dataset.infoZoom));
    });
    const clearBtn = $("[data-clear-conv]", infoBody);
    if (clearBtn) {
      clearBtn.addEventListener("click", async () => {
        if (!confirm("Tem certeza que deseja apagar todas as mensagens desta conversa?")) return;
        const res = await apiJson(`/messenger/api/conversations/${conv.id}/clear`, { method: "POST", body: {} });
        if (res.ok) {
          state.activeMessages = [];
          renderMessages(true);
          await refreshMe();
          renderInfoPanel();
          showToast("Conversa limpa", "Todas as mensagens foram removidas.");
        }
      });
    }
  }

  // ===== Data Sync =====
  async function refreshMe() {
    const res = await apiJson("/messenger/api/me");
    if (!res.ok || !res.data.ok) {
      if (res.status === 401) {
        clearSavedSid();
        if (authScreen) authScreen.hidden = false;
        if (waApp) waApp.hidden = true;
        return false;
      }
      if (connBanner) connBanner.hidden = false;
      return "retry";
    }
    if (connBanner) connBanner.hidden = true;
    if (res.data.sessionToken) saveSid(res.data.sessionToken);
    if (res.data.me && res.data.me.email) saveLastEmail(res.data.me.email);
    state.me = res.data.me;
    if (Array.isArray(res.data.iceServers) && res.data.iceServers.length > 0) {
      state.iceServers = res.data.iceServers;
    }
    state.vapidPublicKey = res.data.vapidPublicKey || "";
    state.pushActive = Boolean(res.data.pushActive);
    state.conversations = res.data.conversations || [];
    state.people = res.data.people || [];
    state.statuses = res.data.statuses || [];
    state.starredMessages = res.data.starredMessages || [];
    state.callHistory = res.data.callHistory || [];

    renderMe();
    renderConversationsList();
    renderPeopleList();
    renderStatusesList();
    renderCallHistory();
    renderStarredDrawer();
    renderActiveChatHeader();
    return true;
  }

  async function openConversation(convId, forceScroll = true) {
    state.activeConvId = convId;
    state.replyTo = null;
    updateReplyPreview();
    if (waApp) waApp.classList.add("mobile-chat-open");
    renderConversationsList();
    renderActiveChatHeader();
    const res = await apiJson(`/messenger/api/conversations/${convId}/messages`);
    if (res.ok && res.data.ok) {
      state.activeMessages = res.data.messages || [];
      const idx = state.conversations.findIndex((c) => c.id === convId);
      if (idx >= 0 && res.data.conversation) {
        state.conversations[idx] = res.data.conversation;
      }
      renderConversationsList();
      renderActiveChatHeader();
      renderMessages(forceScroll);
    }
  }

  // ===== Sidebar Tabs & Interactions =====
  $$("[data-side-tab]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const target = btn.dataset.sideTab;
      $$("[data-side-tab]").forEach((b) => b.classList.toggle("active", b === btn));
      $$("[data-pane]").forEach((p) => (p.hidden = p.dataset.pane !== target));
    });
  });

  $$("[data-conv-filter]").forEach((chip) => {
    chip.addEventListener("click", () => {
      state.convFilter = chip.dataset.convFilter || "all";
      $$("[data-conv-filter]").forEach((c) => c.classList.toggle("active", c === chip));
      renderConversationsList();
    });
  });

  const openStarredBtn = $("[data-open-starred]");
  if (openStarredBtn && starredDrawer) {
    openStarredBtn.addEventListener("click", () => {
      renderStarredDrawer();
      starredDrawer.hidden = false;
    });
  }
  const closeStarredBtn = $('[data-close-drawer="starred"]');
  if (closeStarredBtn && starredDrawer) {
    closeStarredBtn.addEventListener("click", () => (starredDrawer.hidden = true));
  }
  if (starredListEl) {
    starredListEl.addEventListener("click", (ev) => {
      const card = ev.target.closest("[data-jump-starred]");
      if (!card) return;
      if (starredDrawer) starredDrawer.hidden = true;
      openConversation(card.dataset.jumpStarred, true);
    });
  }

  const copyAppLinkBtn = $("[data-copy-app-link]");
  if (copyAppLinkBtn) {
    copyAppLinkBtn.addEventListener("click", () => {
      const url = chatAppBaseUrl();
      navigator.clipboard?.writeText(url).catch(() => {});
      showToast("Link do Natal Chat copiado!", `Envie ${url} para seus amigos criarem conta.`);
    });
  }

  if (callsListEl) {
    callsListEl.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-callback-peer]");
      if (!btn) return;
      const peerId = btn.dataset.callbackPeer;
      const cType = btn.dataset.callbackType || "audio";
      const res = await apiJson("/messenger/api/dm", { method: "POST", body: { targetUserId: peerId } });
      if (res.ok && res.data.conversation) {
        await refreshMe();
        await openConversation(res.data.conversation.id, false);
        startOutgoingCall(cType);
      }
    });
  }

  const sideSearch = $("[data-side-search]");
  if (sideSearch) {
    sideSearch.addEventListener("input", () => {
      state.searchText = sideSearch.value;
      renderConversationsList();
      renderPeopleList();
    });
  }

  if (convListEl) {
    convListEl.addEventListener("click", (ev) => {
      const item = ev.target.closest("[data-select-conv]");
      if (item) openConversation(item.dataset.selectConv, true);
    });
  }

  if (peopleListEl) {
    peopleListEl.addEventListener("click", async (ev) => {
      const item = ev.target.closest("[data-start-dm]");
      if (!item) return;
      const res = await apiJson("/messenger/api/dm", { method: "POST", body: { targetUserId: item.dataset.startDm } });
      if (res.ok && res.data.conversation) {
        await refreshMe();
        $$("[data-side-tab]").find((b) => b.dataset.sideTab === "chats")?.click();
        await openConversation(res.data.conversation.id, true);
      }
    });
  }

  $$("[data-open-new-chat]").forEach((b) => {
    b.addEventListener("click", () => {
      $$("[data-side-tab]").find((t) => t.dataset.sideTab === "contacts")?.click();
      if (waApp) waApp.classList.remove("mobile-chat-open");
    });
  });

  const mobileBack = $("[data-mobile-back]");
  if (mobileBack) {
    mobileBack.addEventListener("click", () => {
      if (waApp) waApp.classList.remove("mobile-chat-open");
      if (infoPanel) infoPanel.hidden = true;
    });
  }

  // ===== Profile Drawer =====
  $$("[data-open-my-profile]").forEach((b) => {
    b.addEventListener("click", () => {
      if (profileDrawer) profileDrawer.hidden = false;
    });
  });
  const closeProf = $('[data-close-drawer="profile"]');
  if (closeProf) closeProf.addEventListener("click", () => (profileDrawer.hidden = true));

  const profPhotoFile = $("[data-prof-photo-file]");
  const profPhotoInput = $("[data-prof-photo-input]");
  const profPhotoStatus = $("[data-prof-photo-status]");
  if (profPhotoFile) {
    profPhotoFile.addEventListener("change", async () => {
      const f = profPhotoFile.files && profPhotoFile.files[0];
      if (!f) return;
      if (profPhotoStatus) profPhotoStatus.textContent = "Otimizando foto e removendo EXIF...";
      try {
        const dataUrl = await stripExifToJpeg(f, 480);
        if (profPhotoInput) profPhotoInput.value = dataUrl;
        const pImg = $("[data-prof-avatar-img]");
        const pLet = $("[data-prof-avatar-letter]");
        if (pImg) {
          pImg.src = dataUrl;
          pImg.hidden = false;
        }
        if (pLet) pLet.hidden = true;
        if (profPhotoStatus) profPhotoStatus.textContent = "Nova foto pronta! Clique em Salvar alterações.";
      } catch {
        if (profPhotoStatus) profPhotoStatus.textContent = "Não foi possível ler a foto.";
      }
    });
  }

  const profileForm = $("[data-profile-form]");
  if (profileForm) {
    profileForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(profileForm);
      const res = await apiJson("/messenger/api/profile", {
        method: "POST",
        body: {
          name: fd.get("name"),
          email: fd.get("email"),
          bio: fd.get("bio"),
          photoData: fd.get("photoData"),
          removePhoto: fd.get("removePhoto") === "1",
          hideLastSeen: fd.get("hideLastSeen") === "1",
          disableReadReceipts: fd.get("disableReadReceipts") === "1",
        },
      });
      if (res.ok && res.data.ok) {
        if (profPhotoInput) profPhotoInput.value = "";
        const rem = $("[data-prof-remove-check]");
        if (rem) rem.checked = false;
        await refreshMe();
        showToast("Perfil salvo!", "Foto, nome, e-mail, recado e privacidade atualizados.");
      } else {
        showToast("Erro ao salvar", res.data.error || "Não foi possível atualizar seu perfil.");
      }
    });
  }

  const passwordForm = $("[data-password-form]");
  if (passwordForm) {
    passwordForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(passwordForm);
      const res = await apiJson("/messenger/api/password", {
        method: "POST",
        body: { currentPassword: fd.get("currentPassword"), newPassword: fd.get("newPassword") },
      });
      if (res.ok && res.data.ok) {
        passwordForm.reset();
        showToast("Senha atualizada!", "Sua nova senha já está ativa.");
      } else {
        showToast("Erro na senha", res.data.error || "Não foi possível alterar a senha.");
      }
    });
  }

  const copyHandleBtn = $("[data-copy-handle]");
  if (copyHandleBtn) {
    copyHandleBtn.addEventListener("click", () => {
      if (!state.me) return;
      navigator.clipboard?.writeText("@" + state.me.handle).catch(() => {});
      showToast("Copiado!", "@" + state.me.handle + " copiado.");
    });
  }

  const soundBtn = $("[data-sound-btn]");
  if (soundBtn) {
    soundBtn.addEventListener("click", () => {
      soundOn = !soundOn;
      soundBtn.textContent = soundOn ? "🔊 Sons do app: Ligado" : "🔇 Sons do app: Silenciado";
      if (soundOn) playMsgPop();
    });
  }

  const logoutBtn = $("[data-logout-btn]");
  if (logoutBtn) {
    logoutBtn.addEventListener("click", async () => {
      await apiJson("/messenger/api/logout", { method: "POST", body: {} });
      clearSavedSid();
      location.reload();
    });
  }

  const pushBtn = $("[data-push-btn]");
  if (pushBtn) {
    pushBtn.addEventListener("click", async () => {
      if (!("Notification" in window && "serviceWorker" in navigator && "PushManager" in window)) {
        showToast("No iPhone", "Instale o Natal Chat na Tela de Início pelo Safari e abra pelo ícone para ativar notificações!");
        return;
      }
      try {
        const perm = await Notification.requestPermission();
        if (perm !== "granted") {
          showToast("Permissão negada", "Ative as notificações nas configurações do navegador.");
          return;
        }
        const reg = await navigator.serviceWorker.ready;
        let sub = await reg.pushManager.getSubscription();
        if (!sub) {
          const b64 = state.vapidPublicKey;
          const pad = "=".repeat((4 - (b64.length % 4)) % 4);
          const raw = atob((b64 + pad).replace(/-/g, "+").replace(/_/g, "/"));
          const key = new Uint8Array(raw.length);
          for (let i = 0; i < raw.length; i++) key[i] = raw.charCodeAt(i);
          sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
        }
        const r = await apiJson("/messenger/api/push/subscribe", {
          method: "POST",
          body: { subscription: sub.toJSON() },
        });
        if (r.ok) {
          state.pushActive = true;
          pushBtn.textContent = "🔔 Notificações na tela bloqueada: Ativas";
          showToast("Notificações ativadas!", "Você receberá alertas de mensagens e ligações mesmo com a tela bloqueada.");
        }
      } catch {
        showToast("Erro no Push", "Não foi possível ativar notificações neste aparelho.");
      }
    });
  }

  // ===== Group Creation Modal =====
  const grpPicker = $("[data-group-member-picker]");
  const grpPhotoFile = $("[data-grp-photo-file]");
  const grpPhotoInput = $("[data-grp-photo-input]");
  const grpAvatarImg = $("[data-grp-avatar-img]");
  if (grpPhotoFile) {
    grpPhotoFile.addEventListener("change", async () => {
      const f = grpPhotoFile.files && grpPhotoFile.files[0];
      if (!f) return;
      try {
        const dataUrl = await stripExifToJpeg(f, 480);
        if (grpPhotoInput) grpPhotoInput.value = dataUrl;
        if (grpAvatarImg) {
          grpAvatarImg.src = dataUrl;
          grpAvatarImg.hidden = false;
        }
      } catch {}
    });
  }

  $$("[data-open-new-group]").forEach((b) => {
    b.addEventListener("click", () => {
      if (grpPicker) {
        grpPicker.innerHTML =
          state.people.length === 0
            ? `<span class="wa-muted-xs">Você pode criar o grupo agora e convidar pessoas pelo link de convite depois!</span>`
            : state.people
                .map(
                  (u) => `<label class="wa-member-opt">
                    <input type="checkbox" name="memberIds" value="${esc(u.id)}">
                    <span class="wa-avatar-circle">${renderAvatarInner(u.name, u.avatarUrl)}</span>
                    <span><strong>${esc(u.name)}</strong> <span class="wa-muted-xs">@${esc(u.handle)}</span></span>
                  </label>`
                )
                .join("");
      }
      if (groupModal) groupModal.hidden = false;
    });
  });

  const closeGrpModal = $('[data-close-modal="group"]');
  if (closeGrpModal) closeGrpModal.addEventListener("click", () => (groupModal.hidden = true));

  const groupForm = $("[data-group-form]");
  if (groupForm) {
    groupForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(groupForm);
      const memberIds = $$('input[name="memberIds"]:checked', groupForm).map((el) => el.value);
      const res = await apiJson("/messenger/api/groups", {
        method: "POST",
        body: {
          name: fd.get("name"),
          description: fd.get("description"),
          photoData: fd.get("photoData"),
          memberIds,
        },
      });
      if (res.ok && res.data.conversation) {
        groupForm.reset();
        if (grpPhotoInput) grpPhotoInput.value = "";
        if (grpAvatarImg) grpAvatarImg.hidden = true;
        if (groupModal) groupModal.hidden = true;
        await refreshMe();
        $$("[data-side-tab]").find((b) => b.dataset.sideTab === "chats")?.click();
        await openConversation(res.data.conversation.id, true);
      }
    });
  }

  // ===== Status 24h =====
  const stPhotoFile = $("[data-status-photo-file]");
  const stPhotoInput = $("[data-status-photo-input]");
  const stPhotoLabel = $("[data-status-photo-label]");
  if (stPhotoFile) {
    stPhotoFile.addEventListener("change", async () => {
      const f = stPhotoFile.files && stPhotoFile.files[0];
      if (!f) return;
      try {
        const dataUrl = await stripExifToJpeg(f, 900);
        if (stPhotoInput) stPhotoInput.value = dataUrl;
        if (stPhotoLabel) stPhotoLabel.textContent = "Foto pronta (EXIF removido)";
      } catch {}
    });
  }
  $$("[data-open-status-composer]").forEach((btn) => {
    btn.addEventListener("click", () => {
      if (statusModal) statusModal.hidden = false;
    });
  });
  const closeStBtn = $('[data-close-modal="status"]');
  if (closeStBtn) closeStBtn.addEventListener("click", () => (statusModal.hidden = true));

  const statusForm = $("[data-status-form]");
  if (statusForm) {
    statusForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const fd = new FormData(statusForm);
      const res = await apiJson("/messenger/api/status", {
        method: "POST",
        body: { text: fd.get("text"), bg: fd.get("bg"), imageData: fd.get("imageData") },
      });
      if (res.ok) {
        statusForm.reset();
        if (stPhotoInput) stPhotoInput.value = "";
        if (stPhotoLabel) stPhotoLabel.textContent = "";
        if (statusModal) statusModal.hidden = true;
        state.statuses = res.data.statuses || [];
        renderStatusesList();
        showToast("Status publicado!", "Seus contatos podem ver por 24 horas.");
      }
    });
  }

  let svSlides = [];
  let svIndex = 0;
  let svAutoTimer = null;

  function stopStatusAutoTimer() {
    if (svAutoTimer) {
      clearTimeout(svAutoTimer);
      svAutoTimer = null;
    }
  }

  function closeStatusViewer() {
    stopStatusAutoTimer();
    svSlides = [];
    if (statusViewer) statusViewer.hidden = true;
  }

  async function renderStatusSlide(idx) {
    stopStatusAutoTimer();
    if (!svSlides.length || idx < 0 || idx >= svSlides.length) {
      closeStatusViewer();
      return;
    }
    svIndex = idx;
    const st = svSlides[idx];
    const progEl = $("[data-sv-progress]");
    if (progEl) {
      progEl.innerHTML = svSlides
        .map((_, i) => `<div class="wa-sv-seg${i < idx ? " done" : i === idx ? " active" : ""}"><div class="wa-sv-seg-fill"></div></div>`)
        .join("");
    }
    const svAv = $("[data-sv-avatar]");
    if (svAv) svAv.innerHTML = renderAvatarInner(st.author.name, st.author.avatarUrl);
    const svName = $("[data-sv-name]");
    if (svName) svName.textContent = st.author.name;
    const svTime = $("[data-sv-time]");
    if (svTime) svTime.textContent = formatCallDateTime(st.createdAt) || "Agora";
    const svStage = $("[data-sv-stage]");
    if (svStage) svStage.className = "wa-status-viewer-stage bg-" + (st.bg || "emerald");
    const svImg = $("[data-sv-img]");
    if (svImg) {
      if (st.imageUrl) {
        svImg.src = st.imageUrl;
        svImg.hidden = false;
      } else {
        svImg.hidden = true;
      }
    }
    const svText = $("[data-sv-text]");
    if (svText) svText.textContent = st.text || "";
    const svViews = $("[data-sv-views]");
    if (svViews) svViews.textContent = `👁 ${st.viewsCount} visualizações`;

    const isMine = st.author.id === state.me?.id;
    const svDel = $("[data-sv-delete]");
    if (svDel) svDel.hidden = !isMine;
    const svReplyForm = $("[data-sv-reply-form]");
    if (svReplyForm) svReplyForm.hidden = isMine;
    const svPrev = $("[data-sv-prev]");
    const svNext = $("[data-sv-next]");
    if (svPrev) svPrev.hidden = idx === 0;
    if (svNext) svNext.hidden = svSlides.length <= 1;

    if (statusViewer) statusViewer.hidden = false;
    const r = await apiJson(`/messenger/api/status/${st.id}/view`, { method: "POST", body: {} });
    if (r.ok && svViews) svViews.textContent = `👁 ${r.data.viewsCount} visualizações`;

    svAutoTimer = setTimeout(() => {
      if (svIndex + 1 < svSlides.length) renderStatusSlide(svIndex + 1);
      else closeStatusViewer();
    }, 5200);
  }

  if (statusListEl) {
    statusListEl.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-view-author-status]");
      if (!btn || !statusViewer) return;
      const authorId = btn.dataset.viewAuthorStatus;
      svSlides = state.statuses.filter((s) => s.author.id === authorId).reverse();
      if (svSlides.length > 0) renderStatusSlide(0);
    });
  }
  const svPrevBtn = $("[data-sv-prev]");
  const svNextBtn = $("[data-sv-next]");
  if (svPrevBtn) svPrevBtn.addEventListener("click", () => renderStatusSlide(svIndex - 1));
  if (svNextBtn) svNextBtn.addEventListener("click", () => renderStatusSlide(svIndex + 1));

  const svDelBtn = $("[data-sv-delete]");
  if (svDelBtn) {
    svDelBtn.addEventListener("click", async () => {
      const cur = svSlides[svIndex];
      if (!cur || !confirm("Apagar este Status?")) return;
      const r = await apiJson(`/messenger/api/status/${cur.id}/delete`, { method: "POST", body: {} });
      if (r.ok) {
        state.statuses = r.data.statuses || [];
        renderStatusesList();
        closeStatusViewer();
        showToast("Status apagado", "Seu Status foi removido.");
      }
    });
  }

  const svReplyForm = $("[data-sv-reply-form]");
  const svReplyInput = $("[data-sv-reply-input]");
  if (svReplyInput) {
    svReplyInput.addEventListener("focus", stopStatusAutoTimer);
  }
  if (svReplyForm) {
    svReplyForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      const cur = svSlides[svIndex];
      const txt = (svReplyInput ? svReplyInput.value : "").trim();
      if (!cur || !txt) return;
      const r = await apiJson(`/messenger/api/status/${cur.id}/reply`, { method: "POST", body: { text: txt } });
      if (r.ok && r.data.convId) {
        if (svReplyInput) svReplyInput.value = "";
        closeStatusViewer();
        await refreshMe();
        $$("[data-side-tab]").find((b) => b.dataset.sideTab === "chats")?.click();
        await openConversation(r.data.convId, true);
        showToast("Status respondido!", "Sua resposta foi enviada no privado.");
      }
    });
  }

  $$("[data-sv-close]").forEach((btn) => {
    btn.addEventListener("click", closeStatusViewer);
  });

  // ===== Active Chat Actions (Reply, Edit, Delete, React, Lightbox, Pin, Search, Info) =====
  function updateReplyPreview() {
    const bar = $("[data-reply-preview]");
    if (!bar) return;
    if (!state.replyTo) {
      bar.hidden = true;
      return;
    }
    const au = $("[data-reply-author]");
    const sn = $("[data-reply-snippet]");
    if (au) au.textContent = "Respondendo a " + state.replyTo.author;
    if (sn) sn.textContent = state.replyTo.snippet;
    bar.hidden = false;
  }

  const replyCancel = $("[data-reply-cancel]");
  if (replyCancel) {
    replyCancel.addEventListener("click", () => {
      state.replyTo = null;
      updateReplyPreview();
    });
  }

  if (messagesArea) {
    messagesArea.addEventListener("scroll", updateScrollDownFab, { passive: true });
    messagesArea.addEventListener("click", async (ev) => {
      const zoom = ev.target.closest("[data-zoom-img]");
      if (zoom) {
        openLightbox(zoom.dataset.zoomImg);
        return;
      }
      const spd = ev.target.closest("[data-audio-speed]");
      if (spd) {
        const audio = spd.closest(".wa-audio-wrap")?.querySelector("audio");
        if (audio) {
          const rates = [1, 1.5, 2];
          const curIdx = rates.indexOf(audio.playbackRate);
          const nextRate = rates[(curIdx + 1) % rates.length];
          audio.playbackRate = nextRate;
          spd.textContent = `${nextRate}×`;
        }
        return;
      }
      const voteBtn = ev.target.closest("[data-poll-opt]");
      if (voteBtn) {
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/vote`, {
          method: "POST",
          body: { msgId: voteBtn.dataset.pollMsg, optionId: voteBtn.dataset.pollOpt },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          renderMessages(false);
        }
        return;
      }
      const pinMsgBtn = ev.target.closest("[data-m-pin]");
      if (pinMsgBtn) {
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/pin-message`, {
          method: "POST",
          body: { msgId: pinMsgBtn.dataset.mPin },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          await refreshMe();
          renderMessages(false);
          showToast("Mensagem fixada", res.data.conversation?.pinnedMessage ? "Fixada no topo da conversa!" : "Desafixada.");
        }
        return;
      }
      const rep = ev.target.closest("[data-m-reply]");
      if (rep) {
        const msg = state.activeMessages.find((m) => m.id === rep.dataset.mReply);
        if (msg) {
          state.replyTo = {
            id: msg.id,
            author: msg.senderName,
            snippet: (msg.text || (msg.audioUrl ? "🎤 Áudio" : "📷 Foto")).slice(0, 70),
          };
          updateReplyPreview();
          $("[data-msg-input]")?.focus();
        }
        return;
      }
      const cp = ev.target.closest("[data-m-copy]");
      if (cp) {
        const msg = state.activeMessages.find((m) => m.id === cp.dataset.mCopy);
        if (msg && msg.text) {
          navigator.clipboard?.writeText(msg.text).catch(() => {});
          showToast("Copiado!", "Texto da mensagem copiado.");
        }
        return;
      }
      const fwd = ev.target.closest("[data-m-forward]");
      if (fwd) {
        openForwardModal(fwd.dataset.mForward);
        return;
      }
      const starBtn = ev.target.closest("[data-m-star]");
      if (starBtn) {
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/star`, {
          method: "POST",
          body: { msgId: starBtn.dataset.mStar },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          state.starredMessages = res.data.starredMessages || [];
          renderMessages(false);
          renderStarredDrawer();
          showToast("Favoritas", res.data.starred ? "Mensagem salva em ⭐ Favoritas!" : "Removida das favoritas.");
        }
        return;
      }
      const ed = ev.target.closest("[data-m-edit]");
      if (ed) {
        const msg = state.activeMessages.find((m) => m.id === ed.dataset.mEdit);
        if (!msg) return;
        const next = prompt("Editar mensagem:", msg.text);
        if (next === null || !next.trim() || next.trim() === msg.text) return;
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/edit`, {
          method: "POST",
          body: { msgId: msg.id, text: next.trim() },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          renderMessages(false);
        }
        return;
      }
      const del = ev.target.closest("[data-m-del]");
      if (del) {
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/delete`, {
          method: "POST",
          body: { msgId: del.dataset.mDel },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          renderMessages(false);
        }
        return;
      }
      const reac = ev.target.closest("[data-m-react]");
      if (reac) {
        const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/react`, {
          method: "POST",
          body: { msgId: reac.dataset.mReact, emoji: reac.dataset.emoji },
        });
        if (res.ok) {
          state.activeMessages = res.data.messages || [];
          renderMessages(false);
        }
      }
    });
  }

  const pinnedJumpBtn = $("[data-pinned-jump]");
  const unpinMsgBtn = $("[data-unpin-msg]");
  if (pinnedJumpBtn) {
    pinnedJumpBtn.addEventListener("click", () => {
      const banner = $("[data-pinned-banner]");
      const mid = banner?.dataset.pinnedMsgId;
      if (!mid || !messagesArea) return;
      const el = messagesArea.querySelector(`[data-msg-id="${CSS.escape(mid)}"]`);
      if (el) el.scrollIntoView({ behavior: "smooth", block: "center" });
    });
  }
  if (unpinMsgBtn) {
    unpinMsgBtn.addEventListener("click", async () => {
      if (!state.activeConvId) return;
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/pin-message`, {
        method: "POST",
        body: { msgId: "" },
      });
      if (res.ok) {
        await refreshMe();
        showToast("Mensagem", "Desafixada do topo.");
      }
    });
  }

  // ===== Poll Modal =====
  const pollModal = $("[data-poll-modal]");
  const pollForm = $("[data-poll-form]");
  const openPollBtn = $("[data-open-poll]");
  const closePollBtn = $('[data-close-modal="poll"]');
  if (openPollBtn && pollModal) openPollBtn.addEventListener("click", () => (pollModal.hidden = false));
  if (closePollBtn && pollModal) closePollBtn.addEventListener("click", () => (pollModal.hidden = true));
  if (pollForm) {
    pollForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (!state.activeConvId) return;
      const fd = new FormData(pollForm);
      const question = String(fd.get("question") || "").trim();
      const options = fd.getAll("opt").map((v) => String(v || "").trim()).filter(Boolean);
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/poll`, {
        method: "POST",
        body: { question, options },
      });
      if (res.ok && res.data.ok) {
        pollForm.reset();
        if (pollModal) pollModal.hidden = true;
        state.activeMessages = res.data.messages || [];
        renderMessages(true);
        refreshMe();
      } else {
        showToast("Enquete", res.data.error || "Informe uma pergunta e pelo menos 2 opções.");
      }
    });
  }

  if (scrollDownBtn && messagesArea) {
    scrollDownBtn.addEventListener("click", () => {
      messagesArea.scrollTo({ top: messagesArea.scrollHeight, behavior: "smooth" });
    });
  }

  function openForwardModal(msgId) {
    if (!forwardModal || !forwardListEl) return;
    state.forwardMsgId = msgId;
    if (!state.conversations.length) {
      forwardListEl.innerHTML = `<p class="wa-muted">Nenhuma conversa disponível para encaminhar.</p>`;
    } else {
      forwardListEl.innerHTML = state.conversations
        .map(
          (c) => `<button class="wa-conv-item" type="button" data-forward-target="${esc(c.id)}">
            <span class="wa-avatar-circle">${renderAvatarInner(c.title, c.avatarUrl)}</span>
            <span class="wa-conv-info">
              <strong>${c.type === "group" ? "👥 " : ""}${esc(c.title)}</strong>
              <span class="wa-muted-xs">${esc(c.subtitle)}</span>
            </span>
          </button>`
        )
        .join("");
    }
    forwardModal.hidden = false;
  }

  const closeFwdModal = $('[data-close-modal="forward"]');
  if (closeFwdModal && forwardModal) closeFwdModal.addEventListener("click", () => (forwardModal.hidden = true));
  if (forwardModal) {
    forwardModal.addEventListener("click", (ev) => {
      if (ev.target === forwardModal) forwardModal.hidden = true;
    });
  }
  if (forwardListEl) {
    forwardListEl.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-forward-target]");
      if (!btn || !state.forwardMsgId || !state.activeConvId) return;
      const targetConvId = btn.dataset.forwardTarget;
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/forward`, {
        method: "POST",
        body: { msgId: state.forwardMsgId, targetConvId },
      });
      if (forwardModal) forwardModal.hidden = true;
      state.forwardMsgId = "";
      if (res.ok) {
        await refreshMe();
        if (targetConvId === state.activeConvId) await openConversation(targetConvId, true);
        showToast("Encaminhada!", "Mensagem enviada para a conversa escolhida.");
      }
    });
  }

  const lbClose = $("[data-lightbox-close]");
  if (lbClose) lbClose.addEventListener("click", () => (lightbox.hidden = true));
  if (lightbox) lightbox.addEventListener("click", (ev) => { if (ev.target === lightbox) lightbox.hidden = true; });

  $$("[data-open-conv-info]").forEach((b) => {
    b.addEventListener("click", () => {
      if (!infoPanel) return;
      renderInfoPanel();
      infoPanel.hidden = false;
    });
  });
  const closeInfo = $("[data-close-info]");
  if (closeInfo) closeInfo.addEventListener("click", () => (infoPanel.hidden = true));

  if (muteConvBtn) {
    muteConvBtn.addEventListener("click", async () => {
      if (!state.activeConvId) return;
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/mute`, { method: "POST", body: {} });
      if (res.ok) {
        await refreshMe();
        showToast("Notificações", res.data.muted ? "Conversa silenciada 🔕" : "Notificações ativadas 🔔");
      }
    });
  }

  if (pinConvBtn) {
    pinConvBtn.addEventListener("click", async () => {
      if (!state.activeConvId) return;
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/pin`, { method: "POST", body: {} });
      if (res.ok) {
        await refreshMe();
        showToast("Conversa", res.data.pinned ? "Fixada no topo!" : "Desafixada.");
      }
    });
  }

  $$("[data-toggle-msg-search]").forEach((b) => {
    b.addEventListener("click", () => {
      const bar = $("[data-msg-search-bar]");
      if (!bar) return;
      bar.hidden = !bar.hidden;
      const inp = $("[data-msg-search-input]");
      if (bar.hidden) {
        state.msgSearchText = "";
        if (inp) inp.value = "";
        renderMessages(false);
      } else {
        inp?.focus();
      }
    });
  });

  const msgSearchInp = $("[data-msg-search-input]");
  if (msgSearchInp) {
    msgSearchInp.addEventListener("input", () => {
      state.msgSearchText = msgSearchInp.value;
      renderMessages(false);
    });
  }

  // ===== Composer (Text, Emojis, Photos, Voice Notes, Typing) =====
  const emojiStrip = $("[data-emoji-strip]");
  const toggleEmoji = $("[data-toggle-emoji]");
  if (toggleEmoji && emojiStrip) {
    toggleEmoji.addEventListener("click", () => (emojiStrip.hidden = !emojiStrip.hidden));
  }
  $$("[data-insert-emoji]").forEach((b) => {
    b.addEventListener("click", () => {
      const inp = $("[data-msg-input]");
      if (!inp) return;
      inp.value += b.dataset.insertEmoji;
      inp.focus();
    });
  });

  const msgPhotoFile = $("[data-msg-photo-file]");
  const msgCamFile = $("[data-msg-cam-file]");
  const photoBar = $("[data-photo-bar]");
  const photoThumb = $("[data-photo-thumb]");
  const photoBarLabel = $("[data-photo-bar-label]");
  const photoClear = $("[data-photo-clear]");

  async function handlePickedChatPhoto(file) {
    if (!file) return;
    if (photoBar) photoBar.hidden = false;
    if (photoBarLabel) photoBarLabel.textContent = "Otimizando e removendo EXIF...";
    try {
      state.pendingPhotoData = await stripExifToJpeg(file, 1080);
      const kb = Math.round((state.pendingPhotoData.length * 0.75) / 1024);
      if (photoThumb) {
        photoThumb.src = state.pendingPhotoData;
        photoThumb.hidden = false;
      }
      if (photoBarLabel) photoBarLabel.textContent = `Foto pronta (${kb} KB) — digite uma legenda opcional e envie`;
      msgInput?.focus();
    } catch {
      state.pendingPhotoData = "";
      if (photoBar) photoBar.hidden = true;
      showToast("Erro na foto", "Não foi possível processar esta imagem.");
    }
  }

  if (msgPhotoFile) {
    msgPhotoFile.addEventListener("change", () => {
      const f = msgPhotoFile.files && msgPhotoFile.files[0];
      if (f) handlePickedChatPhoto(f);
    });
  }
  if (msgCamFile) {
    msgCamFile.addEventListener("change", () => {
      const f = msgCamFile.files && msgCamFile.files[0];
      if (f) handlePickedChatPhoto(f);
    });
  }
  if (photoClear) {
    photoClear.addEventListener("click", () => {
      state.pendingPhotoData = "";
      if (msgPhotoFile) msgPhotoFile.value = "";
      if (msgCamFile) msgCamFile.value = "";
      if (photoThumb) {
        photoThumb.src = "";
        photoThumb.hidden = true;
      }
      if (photoBar) photoBar.hidden = true;
    });
  }

  // Voice Note Recorder (com prévia para ouvir antes de enviar!)
  const voiceBtn = $("[data-voice-btn]");
  const voiceBar = $("[data-voice-bar]");
  const voiceLabel = $("[data-voice-label]");
  const voiceCancel = $("[data-voice-cancel]");
  const voicePreviewStop = $("[data-voice-preview-stop]");
  const voiceSend = $("[data-voice-send]");
  const voicePreviewBar = $("[data-voice-preview-bar]");
  const voicePreviewAudio = $("[data-voice-preview-audio]");
  const voicePreviewDiscard = $("[data-voice-preview-discard]");
  const voicePreviewSend = $("[data-voice-preview-send]");
  let recorder = null;
  let recStream = null;
  let recChunks = [];
  let recSec = 0;
  let recTimer = null;
  let recMode = "cancel"; // "cancel" | "send" | "preview"
  let voicePreviewUrl = "";

  function clearVoicePreview() {
    if (voicePreviewUrl) {
      URL.revokeObjectURL(voicePreviewUrl);
      voicePreviewUrl = "";
    }
    if (voicePreviewAudio) voicePreviewAudio.src = "";
    if (voicePreviewBar) voicePreviewBar.hidden = true;
    state.pendingAudioData = "";
  }

  function cleanRec() {
    if (recTimer) clearInterval(recTimer);
    recTimer = null;
    if (recStream) recStream.getTracks().forEach((t) => t.stop());
    recStream = null;
    recorder = null;
    recChunks = [];
    if (voiceBar) voiceBar.hidden = true;
    if (voiceBtn) voiceBtn.classList.remove("recording");
  }

  if (voiceBtn) {
    voiceBtn.addEventListener("click", async () => {
      if (recorder && recorder.state === "recording") {
        recMode = "preview";
        recorder.stop();
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        showToast("Áudio indisponível", "Seu navegador não permite gravar áudio aqui.");
        return;
      }
      clearVoicePreview();
      try {
        recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimes = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
        const chosen = mimes.find((m) => MediaRecorder.isTypeSupported?.(m)) || "";
        recorder = chosen ? new MediaRecorder(recStream, { mimeType: chosen }) : new MediaRecorder(recStream);
        recChunks = [];
        recSec = 0;
        recMode = "cancel";
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) recChunks.push(ev.data);
        };
        recorder.onstop = () => {
          const modeAfter = recMode;
          const blob = new Blob(recChunks, { type: (recorder && recorder.mimeType) || chosen || "audio/webm" });
          cleanRec();
          if (modeAfter === "cancel" || blob.size < 64) return;
          const fr = new FileReader();
          fr.onloadend = () => {
            if (typeof fr.result !== "string") return;
            state.pendingAudioData = fr.result;
            if (modeAfter === "send") {
              sendCurrentMessage();
            } else if (voicePreviewBar && voicePreviewAudio) {
              voicePreviewUrl = URL.createObjectURL(blob);
              voicePreviewAudio.src = voicePreviewUrl;
              voicePreviewBar.hidden = false;
            }
          };
          fr.readAsDataURL(blob);
        };
        recorder.start(250);
        voiceBtn.classList.add("recording");
        if (voiceBar) voiceBar.hidden = false;
        if (voiceLabel) voiceLabel.textContent = "🔴 Gravando áudio... 00:00";
        recTimer = setInterval(() => {
          recSec++;
          const m = String(Math.floor(recSec / 60)).padStart(2, "0");
          const s = String(recSec % 60).padStart(2, "0");
          if (voiceLabel) voiceLabel.textContent = `🔴 Gravando áudio... ${m}:${s}`;
          if (recSec >= 35 && recorder && recorder.state === "recording") {
            recMode = "preview";
            recorder.stop();
          }
        }, 1000);
      } catch {
        cleanRec();
        showToast("Microfone bloqueado", "Permita o microfone no navegador para enviar áudios.");
      }
    });
  }
  if (voiceCancel) voiceCancel.addEventListener("click", () => { recMode = "cancel"; if (recorder?.state === "recording") recorder.stop(); else cleanRec(); });
  if (voicePreviewStop) voicePreviewStop.addEventListener("click", () => { recMode = "preview"; if (recorder?.state === "recording") recorder.stop(); });
  if (voiceSend) voiceSend.addEventListener("click", () => { recMode = "send"; if (recorder?.state === "recording") recorder.stop(); });
  if (voicePreviewDiscard) voicePreviewDiscard.addEventListener("click", clearVoicePreview);
  if (voicePreviewSend) {
    voicePreviewSend.addEventListener("click", () => {
      if (state.pendingAudioData) {
        const audioData = state.pendingAudioData;
        clearVoicePreview();
        state.pendingAudioData = audioData;
        sendCurrentMessage();
      }
    });
  }

  let lastTypingSent = 0;
  const msgInput = $("[data-msg-input]");
  function syncTextareaRows() {
    if (!msgInput) return;
    const lines = String(msgInput.value || "").split("\n").length;
    msgInput.rows = Math.min(5, Math.max(1, lines));
  }
  if (msgInput) {
    msgInput.addEventListener("input", () => {
      syncTextareaRows();
      if (!state.activeConvId || !msgInput.value.trim()) return;
      const now = Date.now();
      if (now - lastTypingSent < 1800) return;
      lastTypingSent = now;
      apiJson(`/messenger/api/conversations/${state.activeConvId}/typing`, { method: "POST", body: {} }).catch(() => {});
    });
    msgInput.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        sendCurrentMessage();
      }
    });
  }

  let flushingQueue = false;
  async function flushOfflineQueue() {
    if (flushingQueue || !state.offlineQueue.length) return;
    flushingQueue = true;
    try {
      while (state.offlineQueue.length > 0) {
        const item = state.offlineQueue[0];
        const res = await apiJson(`/messenger/api/conversations/${item.convId}/messages`, {
          method: "POST",
          body: { text: item.text, replyToId: item.replyToId || "" },
        });
        if (res.networkError || res.status >= 500) break;
        state.offlineQueue.shift();
        saveOfflineQueue(state.offlineQueue);
        if (res.ok && item.convId === state.activeConvId) {
          state.activeMessages = res.data.messages || [];
          renderMessages(true);
        }
      }
      refreshMe();
    } finally {
      flushingQueue = false;
    }
  }
  window.addEventListener("online", () => flushOfflineQueue());

  let sendingMsg = false;
  async function sendCurrentMessage() {
    if (sendingMsg || !state.activeConvId) return;
    const text = (msgInput ? msgInput.value : "").trim();
    const imageData = state.pendingPhotoData;
    const audioData = state.pendingAudioData;
    if (!text && !imageData && !audioData) return;

    sendingMsg = true;
    try {
      const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/messages`, {
        method: "POST",
        body: {
          text,
          imageData,
          audioData,
          replyToId: state.replyTo ? state.replyTo.id : "",
        },
      });
      if (res.ok && res.data.ok) {
        if (msgInput) {
          msgInput.value = "";
          msgInput.rows = 1;
        }
        state.pendingPhotoData = "";
        state.pendingAudioData = "";
        state.replyTo = null;
        if (msgPhotoFile) msgPhotoFile.value = "";
        if (msgCamFile) msgCamFile.value = "";
        if (photoThumb) {
          photoThumb.src = "";
          photoThumb.hidden = true;
        }
        if (photoBar) photoBar.hidden = true;
        updateReplyPreview();
        state.activeMessages = res.data.messages || [];
        renderMessages(true);
        refreshMe();
      } else if ((res.networkError || res.status >= 500) && text && !imageData && !audioData) {
        state.offlineQueue.push({
          localId: `off_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
          convId: state.activeConvId,
          text,
          replyToId: state.replyTo ? state.replyTo.id : "",
          createdAt: Date.now(),
        });
        saveOfflineQueue(state.offlineQueue);
        if (msgInput) {
          msgInput.value = "";
          msgInput.rows = 1;
        }
        state.replyTo = null;
        updateReplyPreview();
        renderMessages(true);
        showToast("Sem conexão", "Mensagem na fila 🕒 — será enviada assim que a internet voltar.");
      } else if (res.data && res.data.error) {
        showToast("Não enviado", res.data.error);
      }
    } finally {
      sendingMsg = false;
      msgInput?.focus();
    }
  }

  const composerForm = $("[data-composer-form]");
  if (composerForm) {
    composerForm.addEventListener("submit", (ev) => {
      ev.preventDefault();
      sendCurrentMessage();
    });
  }

  // ===== Full-Screen Multi-User WebRTC Voice & Video Calls (1-a-1 & Grupos!) =====
  const callOverlay = $("[data-call-overlay]");
  const callMini = $("[data-call-mini]");
  const callMiniText = $("[data-call-mini-text]");
  const callMinBtn = $("[data-call-min]");
  const callVideoStage = $("[data-call-video-stage]");
  const callGridEl = $("[data-call-grid]");
  const callLocalVideo = $("[data-call-local-video]");
  const callCenter = $("[data-call-center]");
  const callCenterImg = $("[data-call-center-img]");
  const callCenterLetter = $("[data-call-center-letter]");
  const callCenterName = $("[data-call-center-name]");
  const callCenterSub = $("[data-call-center-sub]");
  const callTopImg = $("[data-call-top-img]");
  const callTopName = $("[data-call-top-name]");
  const callStateEl = $("[data-call-state]");
  const callTimerEl = $("[data-call-timer]");
  const callIncomingBtns = $("[data-call-incoming]");
  const callActiveBtns = $("[data-call-active]");
  const callAcceptBtn = $("[data-call-accept]");
  const callRejectBtn = $("[data-call-reject]");
  const callMuteBtn = $("[data-call-mute]");
  const callCamBtn = $("[data-call-cam]");
  const callFlipBtn = $("[data-call-flip]");
  const callHangupBtn = $("[data-call-hangup]");

  const peers = new Map(); // userId -> { userId, name, avatarUrl, pc, remoteStream, pendingIce, tileEl, videoEl, avatarWrap, statusEl, disconnectTimer }
  const earlyIceByPeer = new Map(); // userId -> candidate[]
  let callStream = null;
  let activeCallConvId = "";
  let activeCallType = "audio";
  let callPeerName = "Chamada";
  let callFacing = "user";
  let incomingRing = null;
  let callClock = null;
  let callRingTimeout = null;
  let callStartTs = 0;

  function clearCallRingTimeout() {
    if (callRingTimeout) {
      clearTimeout(callRingTimeout);
      callRingTimeout = null;
    }
  }

  async function sendCallSig(targetUserId, convId, body) {
    await apiJson("/messenger/api/call/signal", {
      method: "POST",
      body: { targetUserId, convId, roomMode: true, ...body },
    }).catch(() => {});
  }

  function startCallClock() {
    if (callClock) return;
    callStartTs = Date.now();
    if (callTimerEl) {
      callTimerEl.textContent = "00:00";
      callTimerEl.hidden = false;
    }
    if (callMinBtn) callMinBtn.hidden = false;
    callClock = setInterval(() => {
      const sec = Math.floor((Date.now() - callStartTs) / 1000);
      const t = `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(sec % 60).padStart(2, "0")}`;
      if (callTimerEl) callTimerEl.textContent = t;
      if (callMiniText) callMiniText.textContent = `Voltar à chamada (${callPeerName}) · ${t}`;
    }, 1000);
  }

  function stopCallClock() {
    if (callClock) clearInterval(callClock);
    callClock = null;
    if (callTimerEl) callTimerEl.hidden = true;
    if (callMinBtn) callMinBtn.hidden = true;
    if (callMini) callMini.hidden = true;
  }

  function setCallAvatar(name, url) {
    if (callCenterLetter) callCenterLetter.textContent = initialOf(name);
    if (url) {
      if (callCenterImg) { callCenterImg.src = url; callCenterImg.hidden = false; }
      if (callCenterLetter) callCenterLetter.hidden = true;
      if (callTopImg) { callTopImg.src = url; callTopImg.hidden = false; }
    } else {
      if (callCenterImg) callCenterImg.hidden = true;
      if (callCenterLetter) callCenterLetter.hidden = false;
      if (callTopImg) callTopImg.hidden = true;
    }
  }

  function updateCallGridLayout() {
    const count = peers.size;
    if (callGridEl) {
      callGridEl.classList.remove("count-1", "count-2", "count-3", "count-4", "count-many");
      if (count <= 1) callGridEl.classList.add("count-1");
      else if (count === 2) callGridEl.classList.add("count-2");
      else if (count === 3) callGridEl.classList.add("count-3");
      else if (count === 4) callGridEl.classList.add("count-4");
      else callGridEl.classList.add("count-many");
    }
    const hasLocalVid = Boolean(callStream && callStream.getVideoTracks().some((t) => t.readyState === "live" && t.enabled));
    if (callLocalVideo) callLocalVideo.hidden = !hasLocalVid;
    if (callFlipBtn) callFlipBtn.hidden = !hasLocalVid;

    const showStage = Boolean(activeCallConvId && (count > 0 || hasLocalVid));
    if (callVideoStage) callVideoStage.hidden = !showStage;
    if (callCenter) callCenter.hidden = showStage;

    const totalPeople = count + (activeCallConvId ? 1 : 0);
    if (activeCallConvId && callStateEl) {
      if (count === 0) {
        callStateEl.textContent = activeCallType === "video" ? "Aguardando participantes (vídeo)..." : "Aguardando participantes (voz)...";
      } else {
        callStateEl.textContent = `${totalPeople} na chamada · ${activeCallType === "video" ? "Vídeo" : "Voz"}`;
      }
    }
  }

  function openCallOverlay(name, avatarUrl, statusText, isVideo, isIncoming) {
    callPeerName = name || "Chamada";
    setCallAvatar(callPeerName, avatarUrl || "");
    if (callTopName) callTopName.textContent = callPeerName;
    if (callCenterName) callCenterName.textContent = callPeerName;
    if (callStateEl) callStateEl.textContent = statusText;
    if (callCenterSub) callCenterSub.textContent = statusText;
    if (callIncomingBtns) callIncomingBtns.hidden = !isIncoming;
    if (callActiveBtns) callActiveBtns.hidden = isIncoming;
    if (callMinBtn) callMinBtn.hidden = isIncoming;
    if (callMini) callMini.hidden = true;
    if (callOverlay) callOverlay.hidden = false;
    if (callCamBtn) {
      callCamBtn.hidden = false;
      callCamBtn.textContent = isVideo ? "📹 Câmera" : "📹 Ligar vídeo";
      callCamBtn.setAttribute("aria-pressed", isVideo ? "false" : "true");
    }
    updateCallGridLayout();
  }

  function removePeer(userId) {
    const peer = peers.get(userId);
    if (!peer) return;
    if (peer.disconnectTimer) clearTimeout(peer.disconnectTimer);
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
      peer.pc.close();
    } catch {}
    if (peer.videoEl) peer.videoEl.srcObject = null;
    if (peer.tileEl && peer.tileEl.parentNode) peer.tileEl.remove();
    peers.delete(userId);
    updateCallGridLayout();
  }

  function resetCallLocal() {
    clearCallRingTimeout();
    stopRingtone();
    stopCallClock();
    for (const uid of [...peers.keys()]) removePeer(uid);
    earlyIceByPeer.clear();
    if (callStream) {
      callStream.getTracks().forEach((t) => t.stop());
      callStream = null;
    }
    if (callLocalVideo) {
      callLocalVideo.srcObject = null;
      callLocalVideo.hidden = true;
    }
    if (callGridEl) callGridEl.innerHTML = "";
    if (callOverlay) callOverlay.hidden = true;
    if (callMini) callMini.hidden = true;
    if (callMuteBtn) { callMuteBtn.textContent = "🎤 Mudo"; callMuteBtn.setAttribute("aria-pressed", "false"); }
    if (callCamBtn) { callCamBtn.textContent = "📹 Câmera"; callCamBtn.setAttribute("aria-pressed", "false"); }
    activeCallConvId = "";
    incomingRing = null;
    renderActiveChatHeader();
  }

  async function leaveCallRoom(notifyServer = true) {
    const cid = activeCallConvId;
    resetCallLocal();
    if (notifyServer && cid) {
      await apiJson(`/messenger/api/conversations/${cid}/call/leave`, { method: "POST", body: {} }).catch(() => {});
      refreshMe();
    }
  }

  function createPeerTile(userId, name, avatarUrl) {
    const tileEl = document.createElement("div");
    tileEl.className = "wa-call-tile";
    tileEl.dataset.peerTile = userId;

    const videoEl = document.createElement("video");
    videoEl.className = "wa-call-tile-video";
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.setAttribute("playsinline", "");
    videoEl.setAttribute("autoplay", "");
    videoEl.hidden = true;

    const avatarWrap = document.createElement("div");
    avatarWrap.className = "wa-call-tile-avatar";
    const ring = document.createElement("div");
    ring.className = "wa-avatar-circle wa-avatar-xl";
    ring.innerHTML = renderAvatarInner(name, avatarUrl);
    const statusEl = document.createElement("span");
    statusEl.className = "wa-muted-xs";
    statusEl.textContent = "Conectando...";
    avatarWrap.appendChild(ring);
    avatarWrap.appendChild(statusEl);

    const labelEl = document.createElement("div");
    labelEl.className = "wa-call-tile-label";
    labelEl.textContent = name || "Participante";

    tileEl.appendChild(videoEl);
    tileEl.appendChild(avatarWrap);
    tileEl.appendChild(labelEl);
    if (callGridEl) callGridEl.appendChild(tileEl);
    return { tileEl, videoEl, avatarWrap, statusEl };
  }

  function ensurePeer(userId, name, avatarUrl) {
    if (peers.has(userId)) return peers.get(userId);
    const ui = createPeerTile(userId, name, avatarUrl);
    const remoteStream = new MediaStream();
    const pc = new RTCPeerConnection({ iceServers: state.iceServers, iceCandidatePoolSize: 4 });
    const peer = {
      userId,
      name: name || "Participante",
      avatarUrl: avatarUrl || "",
      pc,
      remoteStream,
      pendingIce: earlyIceByPeer.get(userId) || [],
      disconnectTimer: null,
      ...ui,
    };
    earlyIceByPeer.delete(userId);
    peers.set(userId, peer);

    if (callStream) {
      callStream.getTracks().forEach((tr) => pc.addTrack(tr, callStream));
    }

    pc.onicecandidate = (ev) => {
      if (ev.candidate && activeCallConvId) {
        sendCallSig(userId, activeCallConvId, { type: "ice", callType: activeCallType, candidate: ev.candidate });
      }
    };

    const syncRemoteVideoVisibility = () => {
      const vTracks = peer.remoteStream.getVideoTracks();
      const hasLiveVideo = vTracks.some((t) => t.readyState === "live" && t.enabled && !t.muted);
      const hasAnyVideo = vTracks.some((t) => t.readyState === "live");
      peer.videoEl.hidden = !hasAnyVideo;
      peer.avatarWrap.hidden = hasLiveVideo;
      peer.videoEl.play().catch(() => {});
      updateCallGridLayout();
    };

    pc.ontrack = (ev) => {
      if (ev.track) {
        if (!peer.remoteStream.getTracks().some((t) => t.id === ev.track.id)) {
          peer.remoteStream.addTrack(ev.track);
        }
        ev.track.onunmute = syncRemoteVideoVisibility;
        ev.track.onmute = syncRemoteVideoVisibility;
        ev.track.onended = syncRemoteVideoVisibility;
      }
      if (ev.streams && ev.streams[0]) {
        ev.streams[0].getTracks().forEach((tr) => {
          if (!peer.remoteStream.getTracks().some((t) => t.id === tr.id)) {
            peer.remoteStream.addTrack(tr);
          }
        });
      }
      if (peer.videoEl.srcObject !== peer.remoteStream) {
        peer.videoEl.srcObject = peer.remoteStream;
      }
      peer.statusEl.textContent = "Conectado";
      syncRemoteVideoVisibility();
      stopRingtone();
      clearCallRingTimeout();
      startCallClock();
    };

    const handleState = () => {
      const st = pc.connectionState || pc.iceConnectionState;
      if (st === "connected" || st === "completed") {
        if (peer.disconnectTimer) {
          clearTimeout(peer.disconnectTimer);
          peer.disconnectTimer = null;
        }
        peer.statusEl.textContent = "Conectado";
        stopRingtone();
        clearCallRingTimeout();
        startCallClock();
        syncRemoteVideoVisibility();
      } else if (st === "disconnected") {
        peer.statusEl.textContent = "Reconectando...";
        if (!peer.disconnectTimer) {
          peer.disconnectTimer = setTimeout(() => {
            if (peers.has(userId) && ["disconnected", "failed", "closed"].includes(pc.connectionState)) {
              removePeer(userId);
            }
          }, 6000);
        }
      } else if (st === "failed" || st === "closed") {
        removePeer(userId);
      }
    };
    pc.onconnectionstatechange = handleState;
    pc.oniceconnectionstatechange = handleState;

    updateCallGridLayout();
    return peer;
  }

  async function acquireLocalMedia(wantVideo) {
    const audioConstraint = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
    if (!wantVideo) {
      return await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
    }
    try {
      return await navigator.mediaDevices.getUserMedia({
        audio: audioConstraint,
        video: { facingMode: callFacing, width: { ideal: 640, max: 1280 }, height: { ideal: 480, max: 720 } },
      });
    } catch {
      try {
        return await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: true });
      } catch {
        showToast("Câmera indisponível", "Entrando apenas com áudio na chamada.");
        return await navigator.mediaDevices.getUserMedia({ audio: audioConstraint, video: false });
      }
    }
  }

  async function joinCallRoom(convId, type, title, avatarUrl) {
    if (!convId || activeCallConvId) return;
    stopRingtone();
    incomingRing = null;
    activeCallConvId = convId;
    activeCallType = type === "video" ? "video" : "audio";
    callFacing = "user";
    openCallOverlay(title || "Chamada", avatarUrl || "", activeCallType === "video" ? "Conectando vídeo..." : "Conectando voz...", activeCallType === "video", false);
    renderActiveChatHeader();

    try {
      callStream = await acquireLocalMedia(activeCallType === "video");
      if (callLocalVideo) {
        callLocalVideo.srcObject = callStream;
        callLocalVideo.muted = true;
        callLocalVideo.play().catch(() => {});
      }
      updateCallGridLayout();

      const res = await apiJson(`/messenger/api/conversations/${convId}/call/join`, {
        method: "POST",
        body: { callType: activeCallType },
      });
      if (!res.ok || !res.data.ok) {
        throw new Error(res.data.error || "Não foi possível entrar na chamada.");
      }

      const existing = res.data.existingParticipants || [];
      if (existing.length > 0) {
        startCallClock();
        for (const p of existing) {
          const peer = ensurePeer(p.id, p.name, p.avatarUrl);
          const offer = await peer.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
          await peer.pc.setLocalDescription(offer);
          await sendCallSig(p.id, convId, { type: "offer", callType: activeCallType, sdp: offer });
        }
      } else {
        clearCallRingTimeout();
        callRingTimeout = setTimeout(() => {
          if (activeCallConvId === convId && peers.size === 0) {
            leaveCallRoom(true);
            showToast("Chamada", "Ninguém entrou na chamada (45s).");
          }
        }, 45000);
      }
      refreshMe();
    } catch (err) {
      await leaveCallRoom(true);
      showToast("Chamada", String(err?.message || "Libere microfone/câmera para entrar na chamada."));
    }
  }

  async function startOutgoingCall(type) {
    const conv = getActiveConv();
    if (!conv || activeCallConvId || incomingRing) return;
    await joinCallRoom(conv.id, type, conv.title, conv.avatarUrl);
  }

  async function acceptIncomingCall() {
    if (!incomingRing) return;
    const inc = incomingRing;
    incomingRing = null;
    stopRingtone();
    await joinCallRoom(inc.convId, inc.callType, inc.callerName, inc.callerAvatarUrl);
  }

  async function handleCallEvent(sig) {
    if (!sig || !sig.type) return;

    if (sig.type === "room_ring") {
      if (activeCallConvId === sig.convId) return;
      if (activeCallConvId || incomingRing) {
        showToast("Chamada em andamento", `${sig.callerName} iniciou uma chamada.`);
        return;
      }
      incomingRing = sig;
      openCallOverlay(
        sig.callerName || "Chamada",
        sig.callerAvatarUrl || "",
        sig.callType === "video" ? "📹 Chamada de vídeo recebida" : "📞 Ligação de voz recebida",
        sig.callType === "video",
        true
      );
      startRingtone();
      return;
    }

    if (sig.type === "room_ended") {
      if (incomingRing && incomingRing.convId === sig.convId) {
        resetCallLocal();
        showToast("Chamada", "A chamada foi encerrada.");
      }
      return;
    }

    if (sig.type === "peer_left") {
      if (activeCallConvId === sig.convId && sig.fromUserId) {
        removePeer(sig.fromUserId);
        showToast("Chamada", `${sig.callerName || "Participante"} saiu da chamada.`);
      }
      return;
    }

    if (sig.type === "offer" && sig.sdp) {
      // Oferta de sala multi-usuário (já estamos na sala!)
      if (activeCallConvId && sig.convId === activeCallConvId) {
        const peer = ensurePeer(sig.fromUserId, sig.callerName, sig.callerAvatarUrl);
        try {
          await peer.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
          for (const c of peer.pendingIce) {
            try { await peer.pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
          }
          peer.pendingIce = [];
          const ans = await peer.pc.createAnswer();
          await peer.pc.setLocalDescription(ans);
          await sendCallSig(sig.fromUserId, activeCallConvId, { type: "answer", callType: activeCallType, sdp: ans });
        } catch {}
        return;
      }
      // Fallback caso venha oferta direta antes de clicar Atender
      if (!activeCallConvId && !incomingRing) {
        incomingRing = {
          convId: sig.convId,
          fromUserId: sig.fromUserId,
          callerName: sig.callerName,
          callerAvatarUrl: sig.callerAvatarUrl,
          callType: sig.callType,
        };
        openCallOverlay(
          sig.callerName || "Contato",
          sig.callerAvatarUrl || "",
          sig.callType === "video" ? "📹 Chamada de vídeo recebida" : "📞 Ligação de voz recebida",
          sig.callType === "video",
          true
        );
        startRingtone();
      }
      return;
    }

    if (sig.type === "answer" && sig.sdp) {
      const peer = peers.get(sig.fromUserId);
      if (peer) {
        try {
          await peer.pc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
          for (const c of peer.pendingIce) {
            try { await peer.pc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
          }
          peer.pendingIce = [];
          stopRingtone();
          clearCallRingTimeout();
          startCallClock();
        } catch {}
      }
      return;
    }

    if (sig.type === "ice" && sig.candidate) {
      const peer = peers.get(sig.fromUserId);
      if (peer && peer.pc.remoteDescription) {
        try { await peer.pc.addIceCandidate(new RTCIceCandidate(sig.candidate)); } catch {}
      } else if (peer) {
        peer.pendingIce.push(sig.candidate);
      } else {
        const arr = earlyIceByPeer.get(sig.fromUserId) || [];
        arr.push(sig.candidate);
        earlyIceByPeer.set(sig.fromUserId, arr.slice(-40));
      }
      return;
    }

    if (sig.type === "reject" && activeCallConvId === sig.convId && peers.size === 0) {
      const conv = state.conversations.find((c) => c.id === sig.convId);
      if (conv && conv.type === "dm") {
        await leaveCallRoom(true);
        showToast("Ligação", "Ligação recusada.");
      }
    }
  }

  $$("[data-start-call]").forEach((b) => b.addEventListener("click", () => startOutgoingCall(b.dataset.startCall)));
  $$("[data-join-active-call]").forEach((b) => {
    b.addEventListener("click", () => {
      const conv = getActiveConv();
      if (conv) joinCallRoom(conv.id, b.dataset.joinActiveCall, conv.title, conv.avatarUrl);
    });
  });
  if (callAcceptBtn) callAcceptBtn.addEventListener("click", acceptIncomingCall);
  if (callRejectBtn) {
    callRejectBtn.addEventListener("click", () => {
      if (incomingRing) {
        sendCallSig(incomingRing.fromUserId, incomingRing.convId, { type: "reject", callType: incomingRing.callType });
      }
      resetCallLocal();
    });
  }
  if (callHangupBtn) callHangupBtn.addEventListener("click", () => leaveCallRoom(true));
  if (callMinBtn) callMinBtn.addEventListener("click", () => { if (callOverlay) callOverlay.hidden = true; if (callMini) callMini.hidden = false; });
  if (callMini) callMini.addEventListener("click", () => { if (callOverlay) callOverlay.hidden = false; callMini.hidden = true; });
  if (callMuteBtn) {
    callMuteBtn.addEventListener("click", () => {
      if (!callStream) return;
      const tracks = callStream.getAudioTracks();
      if (!tracks.length) return;
      const next = !tracks[0].enabled;
      tracks.forEach((t) => (t.enabled = next));
      callMuteBtn.textContent = next ? "🎤 Mudo" : "🔇 Sem som";
      callMuteBtn.setAttribute("aria-pressed", next ? "false" : "true");
    });
  }
  if (callCamBtn) {
    callCamBtn.addEventListener("click", async () => {
      if (!callStream) return;
      const tracks = callStream.getVideoTracks();
      if (tracks.length > 0) {
        const next = !tracks[0].enabled;
        tracks.forEach((t) => (t.enabled = next));
        callCamBtn.textContent = next ? "📹 Câmera" : "🚫 Câmera off";
        callCamBtn.setAttribute("aria-pressed", next ? "false" : "true");
        updateCallGridLayout();
        return;
      }
      // Se estava só em voz e clicou "Ligar vídeo", ativa a câmera e renegocia com todos os peers!
      try {
        const vs = await navigator.mediaDevices.getUserMedia({ video: { facingMode: callFacing, width: { ideal: 640 } }, audio: false });
        const vt = vs.getVideoTracks()[0];
        if (!vt) return;
        callStream.addTrack(vt);
        activeCallType = "video";
        if (callLocalVideo) {
          callLocalVideo.srcObject = callStream;
          callLocalVideo.play().catch(() => {});
        }
        for (const peer of peers.values()) {
          peer.pc.addTrack(vt, callStream);
          const offer = await peer.pc.createOffer({ offerToReceiveAudio: true, offerToReceiveVideo: true });
          await peer.pc.setLocalDescription(offer);
          await sendCallSig(peer.userId, activeCallConvId, { type: "offer", callType: "video", sdp: offer });
        }
        callCamBtn.textContent = "📹 Câmera";
        callCamBtn.setAttribute("aria-pressed", "false");
        updateCallGridLayout();
      } catch {
        showToast("Câmera", "Não foi possível ativar a câmera.");
      }
    });
  }
  if (callFlipBtn) {
    callFlipBtn.addEventListener("click", async () => {
      if (!callStream) return;
      callFacing = callFacing === "user" ? "environment" : "user";
      try {
        const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: callFacing }, audio: false });
        const nt = ns.getVideoTracks()[0];
        if (!nt) return;
        for (const peer of peers.values()) {
          const sender = peer.pc.getSenders().find((s) => s.track && s.track.kind === "video");
          if (sender) await sender.replaceTrack(nt);
        }
        callStream.getVideoTracks().forEach((old) => { old.stop(); callStream.removeTrack(old); });
        callStream.addTrack(nt);
        if (callLocalVideo) {
          callLocalVideo.srcObject = callStream;
          callLocalVideo.play().catch(() => {});
        }
      } catch {}
    });
  }
  window.addEventListener("pagehide", () => {
    if (activeCallConvId && navigator.sendBeacon) {
      try {
        navigator.sendBeacon(`/messenger/api/conversations/${activeCallConvId}/call/leave`, "{}");
      } catch {}
    }
  });

  // ===== SSE Real-Time Stream =====
  let typingHide = null;
  let sseHasConnected = false;
  function connectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch {}
    }
    const sid = getSavedSid();
    const sseUrl = sid ? `/messenger/events?sid=${encodeURIComponent(sid)}` : "/messenger/events";
    const es = new EventSource(sseUrl);
    state.sse = es;

    es.onopen = async () => {
      if (connBanner) connBanner.hidden = true;
      flushOfflineQueue();
      if (sseHasConnected) {
        await refreshMe();
        if (state.activeConvId) {
          const res = await apiJson(`/messenger/api/conversations/${state.activeConvId}/messages`);
          if (res.ok && res.data.ok) {
            state.activeMessages = res.data.messages || [];
            renderMessages(false);
          }
        }
      }
      sseHasConnected = true;
    };

    es.onerror = () => {
      if (connBanner) connBanner.hidden = false;
    };

    es.addEventListener("message", async (ev) => {
      const d = JSON.parse(ev.data || "{}");
      await refreshMe();
      const targetConv = state.conversations.find((c) => c.id === d.convId);
      const isMuted = Boolean(targetConv && targetConv.muted);
      if (d.convId && d.convId === state.activeConvId) {
        if (d.senderId !== state.me?.id && !isMuted) playMsgPop();
        await openConversation(d.convId, false);
      } else if (d.senderId !== state.me?.id && !isMuted) {
        playMsgPop();
        showToast(d.title || "Nova mensagem", d.body || "", () => openConversation(d.convId, true));
      }
    });

    es.addEventListener("conv_update", async (ev) => {
      const d = JSON.parse(ev.data || "{}");
      await refreshMe();
      if (d.convId && d.convId === state.activeConvId) {
        const res = await apiJson(`/messenger/api/conversations/${d.convId}/messages`);
        if (res.ok && res.data.ok) {
          state.activeMessages = res.data.messages || [];
          renderMessages(false);
        }
      }
    });

    es.addEventListener("typing", (ev) => {
      const d = JSON.parse(ev.data || "{}");
      if (d.convId !== state.activeConvId) return;
      if (typingText) typingText.textContent = `${d.userName || "Contato"} digitando...`;
      if (typingBar) typingBar.hidden = false;
      if (typingHide) clearTimeout(typingHide);
      typingHide = setTimeout(() => { if (typingBar) typingBar.hidden = true; }, 3200);
    });

    es.addEventListener("presence", () => refreshMe());
    es.addEventListener("profile_update", () => refreshMe());
    es.addEventListener("directory_update", () => refreshMe());
    es.addEventListener("status_update", () => refreshMe());
    es.addEventListener("call", (ev) => {
      try {
        handleCallEvent(JSON.parse(ev.data || "{}"));
        refreshMe();
      } catch {}
    });
  }

  // ===== Boot =====
  let bootRetryTimer = null;
  async function bootAuthenticated() {
    const status = await refreshMe();
    if (status === "retry") {
      if (getSavedSid()) {
        if (authScreen) authScreen.hidden = true;
        if (waApp) waApp.hidden = false;
        if (connBanner) connBanner.hidden = false;
      }
      if (!bootRetryTimer) {
        bootRetryTimer = setTimeout(() => {
          bootRetryTimer = null;
          bootAuthenticated();
        }, 2500);
      }
      return;
    }
    if (status !== true) return;
    if (bootRetryTimer) {
      clearTimeout(bootRetryTimer);
      bootRetryTimer = null;
    }
    if (authScreen) authScreen.hidden = true;
    if (waApp) waApp.hidden = false;
    connectSse();

    // Se abriu por link de convite de grupo, entra automaticamente!
    if (state.inviteCode) {
      const code = state.inviteCode;
      state.inviteCode = "";
      const j = await apiJson("/messenger/api/groups/join", { method: "POST", body: { inviteCode: code } });
      if (j.ok && j.data.conversation) {
        await refreshMe();
        await openConversation(j.data.conversation.id, true);
        showToast("Grupo", `Você entrou em "${j.data.conversation.title}"!`);
      }
    }
  }

  bootAuthenticated();
})();
