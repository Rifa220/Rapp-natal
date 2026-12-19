/**
 * Persistência permanente zero-dependências para o App Natal.
 * - Quando UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN estão configurados,
 *   sincroniza catálogo, configurações, cupons, encomendas, inscrições Push e chaves VAPID
 *   via HTTPS REST (sobrevive a reinícios e deploys no plano gratuito do Render).
 * - Caso não esteja configurado, opera de forma transparente com arquivos locais/RAM.
 */
import fs from "node:fs";
import path from "node:path";

function cleanSecret(raw) {
  return String(raw || "")
    .trim()
    .replace(/^["']+|["']+$/g, "")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

function validateUpstashUrl(rawUrl) {
  const cleaned = cleanSecret(rawUrl).replace(/\/+$/, "");
  if (!cleaned) return { url: "", error: "" };
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol !== "https:") {
      return { url: "", error: "UPSTASH_REDIS_REST_URL precisa começar com https://." };
    }
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith(".upstash.io") && host !== "127.0.0.1" && host !== "localhost") {
      return { url: "", error: "Host inválido em UPSTASH_REDIS_REST_URL (use a URL REST oficial *.upstash.io)." };
    }
    return { url: parsed.origin, error: "" };
  } catch {
    return { url: "", error: "Formato inválido em UPSTASH_REDIS_REST_URL." };
  }
}

export function createCloudStore(options = {}) {
  const rawUrl = options.upstashUrl ?? process.env.UPSTASH_REDIS_REST_URL ?? "";
  const token = cleanSecret(options.upstashToken ?? process.env.UPSTASH_REDIS_REST_TOKEN ?? "");
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const prefix = String(options.prefix || "appnatal:v1:");
  const { url: baseUrl, error: urlError } = validateUpstashUrl(rawUrl);

  const enabled = Boolean(baseUrl && token && typeof fetchImpl === "function");
  let lastError = urlError || (rawUrl && !token ? "UPSTASH_REDIS_REST_TOKEN não informado." : "");
  let lastSyncUtc = "";
  let hydrated = false;

  async function runCommand(cmdArray) {
    if (!enabled) return null;
    try {
      const res = await fetchImpl(baseUrl, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(cmdArray),
      });
      const text = await res.text();
      let data = null;
      try {
        data = text ? JSON.parse(text) : null;
      } catch {
        data = null;
      }
      if (!res.ok || data?.error) {
        lastError = `Erro no banco remoto (HTTP ${res.status}): ${String(data?.error || text || "falha").slice(0, 140)}`;
        return null;
      }
      lastError = "";
      lastSyncUtc = new Date().toISOString().replace("T", " ").slice(0, 19) + " UTC";
      return data?.result ?? null;
    } catch (err) {
      lastError = `Falha de rede no banco remoto: ${String(err?.message || "erro").slice(0, 120)}`;
      return null;
    }
  }

  async function getJson(key) {
    if (!enabled) return null;
    const raw = await runCommand(["GET", `${prefix}${key}`]);
    if (typeof raw !== "string" || !raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  }

  async function setJson(key, value) {
    if (!enabled) return false;
    const serialized = JSON.stringify(value);
    const res = await runCommand(["SET", `${prefix}${key}`, serialized]);
    return res === "OK";
  }

  async function testConnection() {
    if (!enabled) {
      return {
        ok: false,
        message:
          lastError ||
          "Banco permanente não configurado. Adicione UPSTASH_REDIS_REST_URL e UPSTASH_REDIS_REST_TOKEN no Render.",
      };
    }
    const pong = await runCommand(["PING"]);
    if (pong === "PONG") {
      return { ok: true, message: "Conexão com o banco permanente (Upstash) validada com sucesso! Seus dados sobrevivem a reinícios." };
    }
    return { ok: false, message: lastError || "Não foi possível validar a conexão com o banco remoto." };
  }

  function saveLocalJson(filePath, value) {
    if (!filePath) return;
    try {
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(filePath, JSON.stringify(value, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
    } catch {
      // Ambiente somente leitura
    }
  }

  function loadLocalJson(filePath, fallback = null) {
    if (!filePath || !fs.existsSync(filePath)) return fallback;
    try {
      return JSON.parse(fs.readFileSync(filePath, "utf8"));
    } catch {
      return fallback;
    }
  }

  return {
    enabled,
    get status() {
      return {
        enabled,
        hydrated,
        lastError,
        lastSyncUtc,
      };
    },
    markHydrated() {
      hydrated = true;
    },
    getJson,
    setJson,
    testConnection,
    saveLocalJson,
    loadLocalJson,
  };
}
