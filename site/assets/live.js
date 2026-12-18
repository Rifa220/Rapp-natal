(function () {
  "use strict";

  const body = document.body;
  if (!body) return;

  const mode = body.dataset.liveMode || "";
  const endpoint = body.dataset.liveEndpoint || "";
  if (!mode || !endpoint) return;

  const tab = body.dataset.liveTab || "";
  const chatToken = body.dataset.liveChatToken || "";
  const initialOrdersCount = Number.parseInt(body.dataset.liveOrdersCount || "0", 10) || 0;

  const messagesEl = document.querySelector("[data-chat-messages]");
  const remainingEl = document.querySelector("[data-chat-remaining]");
  const sidebarEl = document.querySelector("[data-chat-sidebar]");
  const sidebarCountEl = document.querySelector("[data-chat-sidebar-count]");
  const linksListEl = document.querySelector("[data-active-links-list]");
  const linksCountEl = document.querySelector("[data-active-links-count]");
  const newOrdersBanner = document.getElementById("live-new-orders-banner");
  const chatForm = document.querySelector("[data-live-chat-form]");

  let lastMessagesHtml = messagesEl ? messagesEl.innerHTML : "";
  let lastSidebarHtml = sidebarEl ? sidebarEl.innerHTML : "";
  let lastLinksHtml = linksListEl ? linksListEl.innerHTML : "";
  let inFlight = false;

  function scrollChatToBottom(force) {
    if (!messagesEl) return;
    const nearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
    if (force || nearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function hasSelectionInside(el) {
    if (!el || !window.getSelection) return false;
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || !sel.anchorNode) return false;
    return el.contains(sel.anchorNode);
  }

  function updateChatMessages(html, forceScroll) {
    if (!messagesEl || typeof html !== "string") return;
    if (html === lastMessagesHtml) return;
    if (!forceScroll && hasSelectionInside(messagesEl)) return;
    const wasNearBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 100;
    messagesEl.innerHTML = html;
    lastMessagesHtml = html;
    if (forceScroll || wasNearBottom) {
      messagesEl.scrollTop = messagesEl.scrollHeight;
    }
  }

  function updateTabCounts(counts) {
    if (!counts) return;
    const map = {
      links: counts.links,
      encomendas: counts.orders,
      produtos: counts.products,
      cupons: counts.coupons,
    };
    for (const [key, val] of Object.entries(map)) {
      const el = document.querySelector('[data-tab-count="' + key + '"]');
      if (el && val !== undefined) {
        el.textContent = String(val);
      }
    }
    const chatBadge = document.querySelector('[data-tab-count="chat"]');
    if (chatBadge) {
      if (counts.unreadChats > 0) {
        chatBadge.textContent = counts.unreadChats + " nova";
        chatBadge.classList.add("tab-count-alert");
      } else {
        chatBadge.textContent = String(counts.chats ?? 0);
        chatBadge.classList.remove("tab-count-alert");
      }
    }
  }

  function updateStats(stats) {
    if (!stats) return;
    for (const [key, val] of Object.entries(stats)) {
      const el = document.querySelector('[data-stat="' + key + '"]');
      if (el && val !== undefined) {
        el.textContent = String(val);
      }
    }
  }

  function renderExpiredChatNotice() {
    if (messagesEl) {
      messagesEl.innerHTML =
        '<div class="chat-system"><span>Esta conversa expirou ou foi encerrada.</span></div>';
    }
    if (chatForm) {
      const input = chatForm.querySelector('input[name="message"]');
      const btn = chatForm.querySelector('button[type="submit"]');
      if (input) {
        input.disabled = true;
        input.placeholder = "Conversa encerrada";
      }
      if (btn) btn.disabled = true;
    }
  }

  // Envio instantâneo no chat sem recarregar a página (mantém foco no campo)
  if (chatForm) {
    const input = chatForm.querySelector('input[name="message"]');
    const submitBtn = chatForm.querySelector('button[type="submit"]');
    let sending = false;

    chatForm.addEventListener("submit", async function (event) {
      event.preventDefault();
      if (sending || !input) return;
      const text = input.value.trim();
      if (!text) return;

      sending = true;
      if (submitBtn) submitBtn.disabled = true;

      try {
        const formData = new FormData(chatForm);
        const bodyParams = new URLSearchParams();
        for (const [k, v] of formData.entries()) {
          bodyParams.append(k, String(v));
        }

        const res = await fetch(chatForm.action, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
            "X-Live": "1",
          },
          body: bodyParams.toString(),
          cache: "no-store",
        });

        if (res.status === 410) {
          renderExpiredChatNotice();
          return;
        }

        if (res.ok) {
          const data = await res.json();
          input.value = "";
          if (data.messagesHtml) {
            updateChatMessages(data.messagesHtml, true);
          }
          if (data.remainingText && remainingEl) {
            remainingEl.textContent = data.remainingText;
          }
          if (data.sidebarHtml && sidebarEl && data.sidebarHtml !== lastSidebarHtml) {
            sidebarEl.innerHTML = data.sidebarHtml;
            lastSidebarHtml = data.sidebarHtml;
          }
          if (data.sidebarCount !== undefined && sidebarCountEl) {
            sidebarCountEl.textContent = String(data.sidebarCount);
          }
          if (data.counts) {
            updateTabCounts(data.counts);
          }
        }
      } catch {
        // Em caso de falha momentânea, mantém o texto no campo para reenviar
      } finally {
        sending = false;
        if (submitBtn) submitBtn.disabled = false;
        if (input && !input.disabled) input.focus();
      }
    });
  }

  async function pollOnce() {
    if (document.hidden || inFlight) return;
    inFlight = true;
    try {
      let url = endpoint;
      if (mode === "admin") {
        const qs = new URLSearchParams({ tab });
        if (chatToken) qs.set("chat", chatToken);
        url = endpoint + "?" + qs.toString();
      }

      const res = await fetch(url, { cache: "no-store" });
      if (res.status === 410 && mode === "client-chat") {
        renderExpiredChatNotice();
        return;
      }
      if (!res.ok) return;

      const data = await res.json();

      if (mode === "client-chat") {
        if (data.expired) {
          renderExpiredChatNotice();
          return;
        }
        if (data.remainingText && remainingEl) {
          remainingEl.textContent = data.remainingText;
        }
        if (data.messagesHtml) {
          updateChatMessages(data.messagesHtml, false);
        }
        return;
      }

      if (mode === "admin") {
        updateTabCounts(data.counts);
        updateStats(data.stats);

        if (tab === "chat") {
          if (data.sidebarHtml !== undefined && sidebarEl && data.sidebarHtml !== lastSidebarHtml) {
            sidebarEl.innerHTML = data.sidebarHtml;
            lastSidebarHtml = data.sidebarHtml;
          }
          if (data.sidebarCount !== undefined && sidebarCountEl) {
            sidebarCountEl.textContent = String(data.sidebarCount);
          }
          if (data.chat) {
            if (data.chat.exists === false) {
              renderExpiredChatNotice();
            } else {
              if (data.chat.remainingText && remainingEl) {
                remainingEl.textContent = data.chat.remainingText;
              }
              if (data.chat.messagesHtml) {
                updateChatMessages(data.chat.messagesHtml, false);
              }
            }
          }
        } else if (tab === "links") {
          if (data.activeLinksCount !== undefined && linksCountEl) {
            linksCountEl.textContent = String(data.activeLinksCount);
          }
          if (
            data.activeLinksHtml !== undefined &&
            linksListEl &&
            data.activeLinksHtml !== lastLinksHtml &&
            !hasSelectionInside(linksListEl)
          ) {
            linksListEl.innerHTML = data.activeLinksHtml;
            lastLinksHtml = data.activeLinksHtml;
          }
        } else if (tab === "encomendas") {
          if (newOrdersBanner && data.stats && data.stats.orders > initialOrdersCount) {
            newOrdersBanner.hidden = false;
          }
        }
      }
    } catch {
      // Ignora oscilações de rede e tenta novamente no próximo ciclo
    } finally {
      inFlight = false;
    }
  }

  scrollChatToBottom(true);

  const intervalMs = mode === "client-chat" || tab === "chat" ? 1500 : 3000;
  setInterval(pollOnce, intervalMs);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) pollOnce();
  });
})();
