/* App Natal — Service Worker (Privacy-by-Design)
 * - Faz cache APENAS dos arquivos estáticos públicos (CSS, JS, ícones e manifest).
 * - NUNCA armazena em cache páginas autenticadas (/admin/*), pedidos (/pedido/*),
 *   chat (/chat/*), webhooks ou respostas POST.
 */
"use strict";

const CACHE_NAME = "app-natal-shell-v11";
const SHELL_ASSETS = [
  "/assets/style.css",
  "/assets/live.js",
  "/assets/messenger.css",
  "/assets/messenger.js",
  "/assets/logo.svg",
  "/assets/icon-192.png",
  "/assets/icon-512.png",
  "/assets/apple-touch-icon.png",
  "/assets/manifest.webmanifest",
  "/assets/chat-manifest.webmanifest",
];

function buildOfflineHtml(retryUrl) {
  const safeHref = retryUrl && retryUrl.startsWith("/") ? retryUrl.replace(/"/g, "") : "/admin";
  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="theme-color" content="#090b0f">
  <meta http-equiv="refresh" content="6">
  <title>App Natal · Conectando...</title>
  <link rel="stylesheet" href="/assets/style.css">
</head>
<body class="centered-page">
  <main class="container">
    <section class="panel panel-narrow status-card">
      <div class="intro-logo-ring" aria-hidden="true">
        <div class="intro-spinner"></div>
        <img class="intro-logo" src="/assets/logo.svg" alt="" width="44" height="44">
      </div>
      <h1>Conectando ao App Natal</h1>
      <p class="lead-small">
        Sem conexão com a internet ou o servidor está acordando. A página tentará reconectar automaticamente em alguns segundos.
      </p>
      <a class="button primary full" href="${safeHref}">Tentar agora</a>
    </section>
  </main>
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
      .then((keys) =>
        Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;

  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // Apenas assets estáticos públicos entram em cache (network-first com fallback offline)
  if (url.pathname.startsWith("/assets/")) {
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

  // Navegações nunca ficam em cache; apenas exibem tela escura de reconexão se offline
  if (req.mode === "navigate") {
    event.respondWith(
      fetch(req).catch(
        () =>
          new Response(buildOfflineHtml(url.pathname), {
            status: 503,
            headers: {
              "Content-Type": "text/html; charset=utf-8",
              "Cache-Control": "no-store",
            },
          })
      )
    );
  }
});

self.addEventListener("push", (event) => {
  let payload = {
    title: "App Natal",
    body: "Nova atualização no seu painel.",
    tag: "app-natal",
    url: "/admin",
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      if (parsed && typeof parsed === "object") {
        payload = { ...payload, ...parsed };
      }
    } catch {
      const txt = event.data.text();
      if (txt) payload.body = txt;
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title || "App Natal", {
      body: payload.body || "",
      icon: "/assets/icon-192.png",
      badge: "/assets/icon-192.png",
      tag: payload.tag || "app-natal",
      renotify: true,
      vibrate: [180, 80, 180],
      data: { url: payload.url || "/admin" },
    })
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const targetUrl = (event.notification && event.notification.data && event.notification.data.url) || "/admin";
  const matchPrefix = targetUrl.startsWith("/messenger") ? "/messenger" : "/admin";
  event.waitUntil(
    self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clientsList) => {
      for (const client of clientsList) {
        if (client.url.includes(matchPrefix) && "focus" in client) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
