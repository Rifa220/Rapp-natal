/* Natal Chat — Service Worker Independente (Privacy-by-Design)
 * - Faz cache APENAS dos assets estáticos do Natal Chat.
 * - NUNCA armazena mensagens, sessões ou respostas da API em cache.
 */
"use strict";

const CACHE_NAME = "natal-chat-shell-v1";
const SHELL_ASSETS = [
  "/assets/messenger.css",
  "/assets/messenger.js",
  "/assets/logo.svg",
  "/assets/icon-192.png",
  "/assets/icon-512.png",
  "/assets/apple-touch-icon.png",
  "/manifest.webmanifest",
];

function buildOfflineHtml() {
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#0b141a">
  <meta http-equiv="refresh" content="6">
  <title>Natal Chat · Conectando...</title>
  <link rel="stylesheet" href="/assets/messenger.css">
</head>
<body class="wa-body">
  <section class="wa-auth-screen">
    <div class="wa-auth-card wa-center">
      <img src="/assets/logo.svg" alt="" width="56" height="56">
      <h1>Conectando ao Natal Chat</h1>
      <p class="wa-muted">Sem internet ou o servidor está acordando. Reconectando automaticamente...</p>
      <a class="wa-btn wa-btn-primary wa-btn-full" href="/">Tentar agora</a>
    </div>
  </section>
</body>
</html>`;
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_ASSETS))
      .then(() => self.skipWaiting())
      .catch(() => self.skipWaiting())
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  if (url.pathname.startsWith("/assets/") || url.pathname === "/manifest.webmanifest") {
    event.respondWith(
      fetch(req)
        .then((res) => {
          if (res && res.ok) {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match(req))
    );
    return;
  }

  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(buildOfflineHtml(), {
            status: 503,
            headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
          })
      )
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = { title: "Natal Chat", body: "Nova mensagem ou ligação.", url: "/", tag: "natal-chat" };
  try {
    if (event.data) {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = { ...payload, ...parsed };
      }
    }
  } catch {
    const txt = event.data ? event.data.text() : "";
    if (txt) payload.body = txt;
  }

  event.waitUntil(
    self.registration.showNotification(payload.title || "Natal Chat", {
      body: payload.body || "Nova atualização no Natal Chat.",
      icon: "/assets/icon-192.png",
      badge: "/assets/icon-192.png",
      tag: payload.tag || "natal-chat",
      renotify: true,
      data: { url: "/" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if ("focus" in client) return client.focus();
      }
      if (self.clients.openWindow) return self.clients.openWindow("/");
    })
  );
});
