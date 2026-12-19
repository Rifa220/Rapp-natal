(function () {
  "use strict";

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

  // ===== PWA Install & Service Worker =====
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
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

  async function apiJson(url, opts = {}) {
    const res = await fetch(url, {
      method: opts.method || "GET",
      headers: opts.body ? { "Content-Type": "application/json; charset=utf-8" } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
      cache: "no-store",
    });
    const data = await res.json().catch(() => ({}));
    return { ok: res.ok, status: res.status, data };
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
    vapidPublicKey: "",
    pushActive: false,
    conversations: [],
    people: [],
    statuses: [],
    activeConvId: "",
    activeMessages: [],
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

  if (loginForm) {
    loginForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (authAlert) authAlert.hidden = true;
      const fd = new FormData(loginForm);
      const res = await apiJson("/messenger/api/login", {
        method: "POST",
        body: { handle: fd.get("handle"), password: fd.get("password") },
      });
      if (!res.ok || !res.data.ok) {
        showAuthError(res.data.error || "Não foi possível entrar.");
        return;
      }
      await bootAuthenticated();
    });
  }

  if (regForm) {
    regForm.addEventListener("submit", async (ev) => {
      ev.preventDefault();
      if (authAlert) authAlert.hidden = true;
      const fd = new FormData(regForm);
      const res = await apiJson("/messenger/api/register", {
        method: "POST",
        body: {
          name: fd.get("name"),
          handle: fd.get("handle"),
          bio: fd.get("bio"),
          password: fd.get("password"),
          photoData: fd.get("photoData"),
        },
      });
      if (!res.ok || !res.data.ok) {
        showAuthError(res.data.error || "Erro ao criar perfil.");
        return;
      }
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
    if (hEl) hEl.textContent = "@" + state.me.handle;

    // Profile drawer fields
    const pName = $("#prof_name");
    if (pName) pName.value = state.me.name;
    const pBio = $("#prof_bio");
    if (pBio) pBio.value = state.me.bio || "";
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
      if (!q) return true;
      return `${c.title} ${c.subtitle} ${c.lastPreview}`.toLowerCase().includes(q);
    });
    if (list.length === 0) {
      convListEl.innerHTML = `<div class="wa-empty-stage"><p>Nenhuma conversa ainda. Vá na aba <strong>Pessoas</strong> ou clique em 👥 para criar um grupo!</p></div>`;
      return;
    }
    convListEl.innerHTML = list
      .map((c) => {
        const activeCls = c.id === state.activeConvId ? " active" : "";
        const unreadHtml = c.unread > 0 ? `<span class="wa-badge-count">${c.unread}</span>` : "";
        const onlineDot = c.online ? `<span class="wa-online-dot" title="Online"></span>` : "";
        return `<button class="wa-conv-item${activeCls}" type="button" data-select-conv="${esc(c.id)}">
          <span class="wa-avatar-circle">${renderAvatarInner(c.title, c.avatarUrl)}</span>
          <span class="wa-conv-info">
            <span class="wa-conv-top">
              <strong>${c.pinned ? "📌 " : ""}${c.type === "group" ? "👥 " : ""}${esc(c.title)}</strong>
              <span class="wa-muted-xs">${esc(c.lastTime || "")}</span>
            </span>
            <span class="wa-conv-bottom">
              <span class="wa-conv-preview">${esc(c.lastPreview)}</span>
              <span class="wa-row-gap">${onlineDot}${unreadHtml}</span>
            </span>
          </span>
        </button>`;
      })
      .join("");
    updateBadges();
  }

  function renderPeopleList() {
    if (!peopleListEl) return;
    const q = state.searchText.trim().toLowerCase();
    const list = state.people.filter((u) => {
      if (!q) return true;
      return `${u.name} @${u.handle} ${u.bio}`.toLowerCase().includes(q);
    });
    if (list.length === 0) {
      peopleListEl.innerHTML = `<div class="wa-empty-stage"><p>Nenhuma outra pessoa cadastrada ainda. Compartilhe o link <code>${esc(location.origin)}/messenger</code> para seus amigos e clientes criarem o perfil!</p></div>`;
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
    statusListEl.innerHTML = state.statuses
      .map(
        (st) => `<button class="wa-conv-item" type="button" data-view-status="${esc(st.id)}">
          <span class="wa-avatar-circle wa-status-ring">${renderAvatarInner(st.author.name, st.author.avatarUrl)}</span>
          <span class="wa-conv-info">
            <span class="wa-conv-top">
              <strong>${esc(st.author.name)}</strong>
              <span class="wa-muted-xs">👁 ${st.viewsCount}</span>
            </span>
            <span class="wa-conv-bottom">
              <span class="wa-conv-preview">${esc(st.text || "📷 Foto no Status")}</span>
            </span>
          </span>
        </button>`
      )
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
    // Ligações 1-a-1 disponíveis em conversas diretas
    $$("[data-start-call]").forEach((b) => {
      b.hidden = conv.type !== "dm";
    });
  }

  function renderMessages(forceScroll = false) {
    const conv = getActiveConv();
    if (!conv || !messagesArea) return;
    const q = state.msgSearchText.trim().toLowerCase();
    const wasNearBottom = messagesArea.scrollHeight - messagesArea.scrollTop - messagesArea.clientHeight < 120;

    if (state.activeMessages.length === 0) {
      messagesArea.innerHTML = `<div class="wa-sys-pill">🔒 Conversa permanente iniciada. Envie sua primeira mensagem!</div>`;
      return;
    }

    messagesArea.innerHTML = state.activeMessages
      .map((m) => {
        if (m.senderId === "system") {
          return `<div class="wa-sys-pill">${esc(m.text)}</div>`;
        }
        const hiddenAttr = q && !(m.text || "").toLowerCase().includes(q) ? " hidden" : "";
        const side = m.isMine ? "mine" : "theirs";
        const showSender = conv.type === "group" && !m.isMine;
        const senderHtml = showSender
          ? `<span class="wa-sender-name wa-sender-c${m.senderColor}">${esc(m.senderName)}</span>`
          : `<span></span>`;

        const quoteHtml = m.replyTo
          ? `<div class="wa-quote"><strong>${esc(m.replyTo.author)}</strong><span>${esc(m.replyTo.preview)}</span></div>`
          : "";
        const imgHtml = m.imageUrl
          ? `<button class="wa-msg-img-btn" type="button" data-zoom-img="${esc(m.imageUrl)}"><img class="wa-msg-img" src="${esc(m.imageUrl)}" alt="Foto"></button>`
          : "";
        const audHtml = m.audioUrl
          ? `<audio class="wa-msg-audio" controls preload="metadata" src="${esc(m.audioUrl)}"></audio>`
          : "";
        const textHtml = m.deleted
          ? `<p class="wa-msg-deleted">🚫 Mensagem apagada</p>`
          : m.text
            ? `<p class="wa-msg-text">${esc(m.text)}</p>`
            : "";

        const reactions = Object.entries(m.reactions || {})
          .filter(([, arr]) => Array.isArray(arr) && arr.length > 0)
          .map(([em, arr]) => `<span class="wa-react-chip">${esc(em)}${arr.length > 1 ? " " + arr.length : ""}</span>`)
          .join("");

        const tools = !m.deleted
          ? `<span class="wa-msg-tools">
              <button class="wa-mtool" type="button" data-m-reply="${esc(m.id)}" title="Responder">↩</button>
              ${m.isMine && m.text ? `<button class="wa-mtool" type="button" data-m-edit="${esc(m.id)}" title="Editar">✏️</button>` : ""}
              ${["👍", "❤️", "😂", "🔥"].map((em) => `<button class="wa-mtool" type="button" data-m-react="${esc(m.id)}" data-emoji="${em}">${em}</button>`).join("")}
              ${m.isMine || (conv.type === "group" && (conv.adminIds || []).includes(state.me.id)) ? `<button class="wa-mtool" type="button" data-m-del="${esc(m.id)}" title="Apagar">🗑️</button>` : ""}
            </span>`
          : "";

        const tickHtml = m.isMine
          ? m.seen
            ? `<span class="wa-tick seen">✓✓</span>`
            : `<span class="wa-tick">✓</span>`
          : "";

        return `<div class="wa-msg-row ${side}"${hiddenAttr}>
          <div class="wa-bubble">
            <div class="wa-bubble-head">${senderHtml}${tools}</div>
            ${quoteHtml}
            ${imgHtml}
            ${audHtml}
            ${textHtml}
            <div class="wa-bubble-foot">
              <div class="wa-react-row">${reactions}</div>
              <span class="wa-msg-meta">${m.edited ? "<em>editada</em>" : ""}${esc(m.timeUtc)}${tickHtml}</span>
            </div>
          </div>
        </div>`;
      })
      .join("");

    if (forceScroll || wasNearBottom) {
      messagesArea.scrollTop = messagesArea.scrollHeight;
    }
  }

  function renderInfoPanel() {
    const conv = getActiveConv();
    if (!conv || !infoPanel || !infoBody) return;
    if (infoHeading) infoHeading.textContent = conv.type === "group" ? "Dados do grupo" : "Dados do contato";

    if (conv.type === "dm") {
      const peer = conv.peer || {};
      infoBody.innerHTML = `
        <div class="wa-profile-hero">
          <div class="wa-avatar-circle wa-avatar-xxl">${renderAvatarInner(conv.title, conv.avatarUrl)}</div>
        </div>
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
        </div>`;
      $$("[data-info-call]", infoBody).forEach((b) => {
        b.addEventListener("click", () => startOutgoingCall(b.dataset.infoCall));
      });
    } else {
      const inviteUrl = `${location.origin}/messenger/entrar-grupo/${conv.inviteCode}`;
      const nonMembers = state.people.filter((p) => !(conv.members || []).some((m) => m.id === p.id));
      const addOptions = nonMembers.map((p) => `<option value="${esc(p.id)}">${esc(p.name)} (@${esc(p.handle)})</option>`).join("");
      infoBody.innerHTML = `
        <div class="wa-profile-hero">
          <div class="wa-avatar-circle wa-avatar-xxl">${renderAvatarInner(conv.title, conv.avatarUrl)}</div>
        </div>
        <div class="wa-center">
          <strong>${esc(conv.title)}</strong>
          <div class="wa-muted-xs">Grupo · ${(conv.members || []).length} participantes</div>
        </div>
        ${conv.description ? `<div class="wa-profile-card"><label>Descrição</label><div>${esc(conv.description)}</div></div>` : ""}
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
        <div class="wa-profile-card">
          <label>Participantes (${(conv.members || []).length})</label>
          <div>
            ${(conv.members || [])
              .map(
                (m) => `<div class="wa-info-member">
                  <span class="wa-avatar-circle">${renderAvatarInner(m.name, m.avatarUrl)}</span>
                  <div class="wa-conv-info">
                    <strong>${esc(m.name)}${(conv.adminIds || []).includes(m.id) ? " · Admin" : ""}</strong>
                    <span class="wa-muted-xs">@${esc(m.handle)} · ${esc(m.bio)}</span>
                  </div>
                </div>`
              )
              .join("")}
          </div>
        </div>
        <button class="wa-btn wa-btn-danger wa-btn-full" type="button" data-leave-group>Sair do grupo</button>`;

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
  }

  // ===== Data Sync =====
  async function refreshMe() {
    const res = await apiJson("/messenger/api/me");
    if (!res.ok || !res.data.ok) {
      if (res.status === 401) {
        if (authScreen) authScreen.hidden = false;
        if (waApp) waApp.hidden = true;
      }
      return false;
    }
    state.me = res.data.me;
    state.vapidPublicKey = res.data.vapidPublicKey || "";
    state.pushActive = Boolean(res.data.pushActive);
    state.conversations = res.data.conversations || [];
    state.people = res.data.people || [];
    state.statuses = res.data.statuses || [];

    renderMe();
    renderConversationsList();
    renderPeopleList();
    renderStatusesList();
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
          bio: fd.get("bio"),
          photoData: fd.get("photoData"),
          removePhoto: fd.get("removePhoto") === "1",
        },
      });
      if (res.ok && res.data.ok) {
        if (profPhotoInput) profPhotoInput.value = "";
        const rem = $("[data-prof-remove-check]");
        if (rem) rem.checked = false;
        await refreshMe();
        showToast("Perfil salvo!", "Sua foto, nome e recado já foram atualizados.");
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
  const openStBtn = $("[data-open-status-composer]");
  if (openStBtn) openStBtn.addEventListener("click", () => (statusModal.hidden = false));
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

  if (statusListEl) {
    statusListEl.addEventListener("click", async (ev) => {
      const btn = ev.target.closest("[data-view-status]");
      if (!btn) return;
      const st = state.statuses.find((s) => s.id === btn.dataset.viewStatus);
      if (!st || !statusViewer) return;
      const svAv = $("[data-sv-avatar]");
      if (svAv) svAv.innerHTML = renderAvatarInner(st.author.name, st.author.avatarUrl);
      const svName = $("[data-sv-name]");
      if (svName) svName.textContent = st.author.name;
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
      statusViewer.hidden = false;
      const r = await apiJson(`/messenger/api/status/${st.id}/view`, { method: "POST", body: {} });
      if (r.ok && svViews) svViews.textContent = `👁 ${r.data.viewsCount} visualizações`;
    });
  }
  const svClose = $("[data-sv-close]");
  if (svClose) svClose.addEventListener("click", () => (statusViewer.hidden = true));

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
    messagesArea.addEventListener("click", async (ev) => {
      const zoom = ev.target.closest("[data-zoom-img]");
      if (zoom && lightbox && lightboxImg) {
        lightboxImg.src = zoom.dataset.zoomImg;
        lightbox.hidden = false;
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

  const pinBtn = $("[data-pin-conv]");
  if (pinBtn) {
    pinBtn.addEventListener("click", async () => {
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
  const photoBar = $("[data-photo-bar]");
  const photoBarLabel = $("[data-photo-bar-label]");
  const photoClear = $("[data-photo-clear]");
  if (msgPhotoFile) {
    msgPhotoFile.addEventListener("change", async () => {
      const f = msgPhotoFile.files && msgPhotoFile.files[0];
      if (!f) return;
      if (photoBar) photoBar.hidden = false;
      if (photoBarLabel) photoBarLabel.textContent = "Removendo EXIF...";
      try {
        state.pendingPhotoData = await stripExifToJpeg(f, 1080);
        const kb = Math.round((state.pendingPhotoData.length * 0.75) / 1024);
        if (photoBarLabel) photoBarLabel.textContent = `Foto pronta (${kb} KB · sem metadados)`;
      } catch {
        state.pendingPhotoData = "";
        if (photoBar) photoBar.hidden = true;
      }
    });
  }
  if (photoClear) {
    photoClear.addEventListener("click", () => {
      state.pendingPhotoData = "";
      if (msgPhotoFile) msgPhotoFile.value = "";
      if (photoBar) photoBar.hidden = true;
    });
  }

  // Voice Note Recorder
  const voiceBtn = $("[data-voice-btn]");
  const voiceBar = $("[data-voice-bar]");
  const voiceLabel = $("[data-voice-label]");
  const voiceCancel = $("[data-voice-cancel]");
  const voiceSend = $("[data-voice-send]");
  let recorder = null;
  let recStream = null;
  let recChunks = [];
  let recSec = 0;
  let recTimer = null;
  let recSendFlag = false;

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
        recSendFlag = true;
        recorder.stop();
        return;
      }
      if (!navigator.mediaDevices?.getUserMedia || typeof MediaRecorder === "undefined") {
        showToast("Áudio indisponível", "Seu navegador não permite gravar áudio aqui.");
        return;
      }
      try {
        recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
        const mimes = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
        const chosen = mimes.find((m) => MediaRecorder.isTypeSupported?.(m)) || "";
        recorder = chosen ? new MediaRecorder(recStream, { mimeType: chosen }) : new MediaRecorder(recStream);
        recChunks = [];
        recSec = 0;
        recSendFlag = false;
        recorder.ondataavailable = (ev) => {
          if (ev.data && ev.data.size > 0) recChunks.push(ev.data);
        };
        recorder.onstop = () => {
          const doSend = recSendFlag;
          const blob = new Blob(recChunks, { type: (recorder && recorder.mimeType) || chosen || "audio/webm" });
          cleanRec();
          if (!doSend || blob.size < 64) return;
          const fr = new FileReader();
          fr.onloadend = () => {
            if (typeof fr.result === "string") {
              state.pendingAudioData = fr.result;
              sendCurrentMessage();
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
            recSendFlag = true;
            recorder.stop();
          }
        }, 1000);
      } catch {
        cleanRec();
        showToast("Microfone bloqueado", "Permita o microfone no navegador para enviar áudios.");
      }
    });
  }
  if (voiceCancel) voiceCancel.addEventListener("click", () => { recSendFlag = false; if (recorder?.state === "recording") recorder.stop(); else cleanRec(); });
  if (voiceSend) voiceSend.addEventListener("click", () => { recSendFlag = true; if (recorder?.state === "recording") recorder.stop(); });

  let lastTypingSent = 0;
  const msgInput = $("[data-msg-input]");
  if (msgInput) {
    msgInput.addEventListener("input", () => {
      if (!state.activeConvId || !msgInput.value.trim()) return;
      const now = Date.now();
      if (now - lastTypingSent < 1800) return;
      lastTypingSent = now;
      apiJson(`/messenger/api/conversations/${state.activeConvId}/typing`, { method: "POST", body: {} }).catch(() => {});
    });
  }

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
        if (msgInput) msgInput.value = "";
        state.pendingPhotoData = "";
        state.pendingAudioData = "";
        state.replyTo = null;
        if (msgPhotoFile) msgPhotoFile.value = "";
        if (photoBar) photoBar.hidden = true;
        updateReplyPreview();
        state.activeMessages = res.data.messages || [];
        renderMessages(true);
        refreshMe();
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

  // ===== Full-Screen WebRTC Voice & Video Calls =====
  const callOverlay = $("[data-call-overlay]");
  const callMini = $("[data-call-mini]");
  const callMiniText = $("[data-call-mini-text]");
  const callMinBtn = $("[data-call-min]");
  const callVideoStage = $("[data-call-video-stage]");
  const callRemoteVideo = $("[data-call-remote-video]");
  const callLocalVideo = $("[data-call-local-video]");
  const callRemoteAudio = $("[data-call-remote-audio]");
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

  const ICE_CONFIG = { iceServers: [{ urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] }] };
  let callPc = null;
  let callStream = null;
  let callTargetId = "";
  let callConvId = "";
  let callType = "audio";
  let callPeerName = "Contato";
  let callFacing = "user";
  let pendingOffer = null;
  let pendingIce = [];
  let callClock = null;
  let callStartTs = 0;

  async function sendCallSig(targetUserId, convId, body) {
    await apiJson("/messenger/api/call/signal", {
      method: "POST",
      body: { targetUserId, convId, ...body },
    }).catch(() => {});
  }

  function startCallClock() {
    stopCallClock();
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
      if (callMiniText) callMiniText.textContent = `Voltar à ligação (${callPeerName}) · ${t}`;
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

  function openCallOverlay(name, avatarUrl, statusText, isVideo, isIncoming) {
    callPeerName = name || "Contato";
    setCallAvatar(callPeerName, avatarUrl || "");
    if (callTopName) callTopName.textContent = callPeerName;
    if (callCenterName) callCenterName.textContent = callPeerName;
    if (callStateEl) callStateEl.textContent = statusText;
    if (callCenterSub) callCenterSub.textContent = statusText;
    if (callIncomingBtns) callIncomingBtns.hidden = !isIncoming;
    if (callActiveBtns) callActiveBtns.hidden = isIncoming;
    const showVid = Boolean(isVideo && !isIncoming);
    if (callVideoStage) callVideoStage.hidden = !showVid;
    if (callCenter) callCenter.hidden = showVid;
    if (callCamBtn) callCamBtn.hidden = !isVideo;
    if (callFlipBtn) callFlipBtn.hidden = !isVideo;
    if (callMinBtn) callMinBtn.hidden = isIncoming;
    if (callMini) callMini.hidden = true;
    if (callOverlay) callOverlay.hidden = false;
  }

  function resetCall() {
    stopRingtone();
    stopCallClock();
    if (callPc) {
      try {
        callPc.onicecandidate = null;
        callPc.ontrack = null;
        callPc.onconnectionstatechange = null;
        callPc.close();
      } catch {}
      callPc = null;
    }
    if (callStream) {
      callStream.getTracks().forEach((t) => t.stop());
      callStream = null;
    }
    if (callRemoteVideo) callRemoteVideo.srcObject = null;
    if (callLocalVideo) callLocalVideo.srcObject = null;
    if (callRemoteAudio) callRemoteAudio.srcObject = null;
    if (callOverlay) callOverlay.hidden = true;
    if (callMini) callMini.hidden = true;
    if (callMuteBtn) { callMuteBtn.textContent = "🎤 Mudo"; callMuteBtn.setAttribute("aria-pressed", "false"); }
    if (callCamBtn) { callCamBtn.textContent = "📹 Câmera"; callCamBtn.setAttribute("aria-pressed", "false"); }
    callTargetId = "";
    callConvId = "";
    pendingOffer = null;
    pendingIce = [];
  }

  function makePc(targetId, convId) {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    pc.onicecandidate = (ev) => {
      if (ev.candidate) sendCallSig(targetId, convId, { type: "ice", callType, candidate: ev.candidate });
    };
    pc.ontrack = (ev) => {
      const stream = ev.streams && ev.streams[0];
      if (!stream) return;
      if (callType === "video" && callRemoteVideo) {
        callRemoteVideo.srcObject = stream;
        if (callVideoStage) callVideoStage.hidden = false;
        if (callCenter) callCenter.hidden = true;
      } else if (callRemoteAudio) {
        callRemoteAudio.srcObject = stream;
      }
    };
    pc.onconnectionstatechange = () => {
      if (!callPc) return;
      if (pc.connectionState === "connected") {
        stopRingtone();
        const txt = callType === "video" ? "Chamada de vídeo" : "Ligação de voz";
        if (callStateEl) callStateEl.textContent = txt;
        if (callCenterSub) callCenterSub.textContent = txt;
        startCallClock();
      } else if (["failed", "disconnected", "closed"].includes(pc.connectionState)) {
        resetCall();
      }
    };
    return pc;
  }

  async function startOutgoingCall(type) {
    const conv = getActiveConv();
    if (!conv || conv.type !== "dm" || !conv.peerId || callPc || pendingOffer) return;
    callType = type === "video" ? "video" : "audio";
    callTargetId = conv.peerId;
    callConvId = conv.id;
    callFacing = "user";
    openCallOverlay(conv.title, conv.avatarUrl, callType === "video" ? "Chamando em vídeo..." : "Chamando por voz...", callType === "video", false);
    try {
      callStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: callType === "video" ? { facingMode: callFacing, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
      if (callType === "video" && callLocalVideo) callLocalVideo.srcObject = callStream;
      callPc = makePc(callTargetId, callConvId);
      callStream.getTracks().forEach((tr) => callPc.addTrack(tr, callStream));
      const offer = await callPc.createOffer();
      await callPc.setLocalDescription(offer);
      await sendCallSig(callTargetId, callConvId, { type: "offer", callType, sdp: offer });
    } catch {
      resetCall();
      showToast("Permissão necessária", "Libere microfone" + (callType === "video" ? " e câmera" : "") + " para ligar.");
    }
  }

  async function acceptIncomingCall() {
    if (!pendingOffer) return;
    const inc = pendingOffer;
    pendingOffer = null;
    stopRingtone();
    callTargetId = inc.fromUserId;
    callConvId = inc.convId || "";
    callType = inc.callType === "video" ? "video" : "audio";
    openCallOverlay(inc.callerName, inc.callerAvatarUrl, "Conectando...", callType === "video", false);
    try {
      callStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: callType === "video" ? { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } } : false,
      });
      if (callType === "video" && callLocalVideo) callLocalVideo.srcObject = callStream;
      callPc = makePc(callTargetId, callConvId);
      callStream.getTracks().forEach((tr) => callPc.addTrack(tr, callStream));
      await callPc.setRemoteDescription(new RTCSessionDescription(inc.sdp));
      for (const c of pendingIce) {
        try { await callPc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
      }
      pendingIce = [];
      const ans = await callPc.createAnswer();
      await callPc.setLocalDescription(ans);
      await sendCallSig(callTargetId, callConvId, { type: "answer", callType, sdp: ans });
    } catch {
      await sendCallSig(callTargetId, callConvId, { type: "reject", callType });
      resetCall();
      showToast("Erro ao atender", "Permita microfone e câmera no aparelho.");
    }
  }

  async function handleCallEvent(sig) {
    if (!sig || !sig.type) return;
    if (sig.type === "offer") {
      if (callPc || pendingOffer) {
        sendCallSig(sig.fromUserId, sig.convId, { type: "busy", callType: sig.callType });
        return;
      }
      pendingOffer = sig;
      pendingIce = [];
      callTargetId = sig.fromUserId;
      callConvId = sig.convId || "";
      callType = sig.callType === "video" ? "video" : "audio";
      openCallOverlay(
        sig.callerName || "Contato",
        sig.callerAvatarUrl || "",
        callType === "video" ? "📹 Chamada de vídeo recebida" : "📞 Ligação de voz recebida",
        callType === "video",
        true
      );
      startRingtone();
      return;
    }
    if (sig.type === "answer" && callPc && sig.sdp) {
      try {
        await callPc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        for (const c of pendingIce) {
          try { await callPc.addIceCandidate(new RTCIceCandidate(c)); } catch {}
        }
        pendingIce = [];
        stopRingtone();
        startCallClock();
      } catch {}
      return;
    }
    if (sig.type === "ice" && sig.candidate) {
      if (callPc && callPc.remoteDescription) {
        try { await callPc.addIceCandidate(new RTCIceCandidate(sig.candidate)); } catch {}
      } else {
        pendingIce.push(sig.candidate);
      }
      return;
    }
    if (["reject", "busy", "hangup"].includes(sig.type)) {
      const msg = sig.type === "reject" ? "Ligação recusada." : sig.type === "busy" ? "Contato ocupado." : "Ligação encerrada.";
      resetCall();
      showToast("Ligação", msg);
    }
  }

  $$("[data-start-call]").forEach((b) => b.addEventListener("click", () => startOutgoingCall(b.dataset.startCall)));
  if (callAcceptBtn) callAcceptBtn.addEventListener("click", acceptIncomingCall);
  if (callRejectBtn) callRejectBtn.addEventListener("click", () => { if (callTargetId) sendCallSig(callTargetId, callConvId, { type: "reject", callType }); resetCall(); });
  if (callHangupBtn) callHangupBtn.addEventListener("click", () => { if (callTargetId) sendCallSig(callTargetId, callConvId, { type: "hangup", callType }); resetCall(); });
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
    callCamBtn.addEventListener("click", () => {
      if (!callStream) return;
      const tracks = callStream.getVideoTracks();
      if (!tracks.length) return;
      const next = !tracks[0].enabled;
      tracks.forEach((t) => (t.enabled = next));
      callCamBtn.textContent = next ? "📹 Câmera" : "🚫 Câmera off";
      callCamBtn.setAttribute("aria-pressed", next ? "false" : "true");
    });
  }
  if (callFlipBtn) {
    callFlipBtn.addEventListener("click", async () => {
      if (!callPc || !callStream || callType !== "video") return;
      callFacing = callFacing === "user" ? "environment" : "user";
      try {
        const ns = await navigator.mediaDevices.getUserMedia({ video: { facingMode: callFacing }, audio: false });
        const nt = ns.getVideoTracks()[0];
        if (!nt) return;
        const sender = callPc.getSenders().find((s) => s.track && s.track.kind === "video");
        if (sender) await sender.replaceTrack(nt);
        callStream.getVideoTracks().forEach((old) => { old.stop(); callStream.removeTrack(old); });
        callStream.addTrack(nt);
        if (callLocalVideo) callLocalVideo.srcObject = callStream;
      } catch {}
    });
  }

  // ===== SSE Real-Time Stream =====
  let typingHide = null;
  function connectSse() {
    if (state.sse) {
      try { state.sse.close(); } catch {}
    }
    const es = new EventSource("/messenger/events");
    state.sse = es;

    es.addEventListener("message", async (ev) => {
      const d = JSON.parse(ev.data || "{}");
      await refreshMe();
      if (d.convId && d.convId === state.activeConvId) {
        if (d.senderId !== state.me?.id) playMsgPop();
        await openConversation(d.convId, false);
      } else if (d.senderId !== state.me?.id) {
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
      try { handleCallEvent(JSON.parse(ev.data || "{}")); } catch {}
    });
  }

  // ===== Boot =====
  async function bootAuthenticated() {
    const ok = await refreshMe();
    if (!ok) return;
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
