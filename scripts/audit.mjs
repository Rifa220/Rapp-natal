#!/usr/bin/env node
/**
 * Auditor automatizado "Anti-Erros" para site estático endurecido (Privacy-by-Design).
 * Verifica vazamentos comuns de aplicação, conteúdo, metadados e configuração Nginx.
 * Usa apenas módulos nativos do Node.js (zero dependências).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ALLOWED_LOCAL_SCRIPTS = new Set([
  "assets/live.js",
  "assets\\live.js",
  "assets/messenger.js",
  "assets\\messenger.js",
  "sw.js",
  "chat-sw.js",
]);

const FORBIDDEN_EXTENSIONS = new Set([
  ".php", ".phtml", ".py", ".rb", ".pl", ".sh", ".bash", ".bat", ".cmd", ".ps1",
  ".exe", ".dll", ".so", ".sql", ".sqlite", ".sqlite3", ".db",
  ".bak", ".backup", ".old", ".orig", ".swp", ".swo", ".tmp",
  ".log", ".map", ".env", ".key", ".pem", ".crt", ".pfx", ".p12",
  ".js", ".mjs", ".cjs",
]);

const FORBIDDEN_FILENAMES = new Set([
  "thumbs.db", "desktop.ini", ".ds_store", ".env", ".htaccess", ".htpasswd",
]);

const TEXT_EXTENSIONS = new Set([".html", ".htm", ".css", ".svg", ".txt", ".xml"]);

const EXTERNAL_PATTERNS = [
  ["URL HTTP/HTTPS externa", /https?:\/\//i],
  ["WebSocket externo", /wss?:\/\//i],
  ["URL FTP externa", /ftp:\/\//i],
  ["Link mailto:", /mailto:/i],
  ["URL relativa de protocolo em atributo", /(?:src|href|action|poster|data)\s*=\s*["']\s*\/\//i],
  ["URL relativa de protocolo em CSS", /url\(\s*["']?\s*\/\//i],
];

const DANGEROUS_HTML_PATTERNS = [
  ["Tag <script> detectada", /<\s*script\b/i],
  ["Tag <iframe> detectada", /<\s*iframe\b/i],
  ["Tag <object>, <embed> ou <applet> detectada", /<\s*(?:object|embed|applet)\b/i],
  ["Tag <form> detectada (site estático não deve enviar formulários)", /<\s*form\b/i],
  ["Handler inline JavaScript (on*=)", /\bon(?:click|dblclick|load|unload|error|mouseover|mouseout|submit|focus|blur|change|input|keydown|keyup)\s*=/i],
  ["Esquema javascript: detectado", /javascript\s*:/i],
];

const LEAK_PATTERNS = [
  ["Caminho local Windows (C:\\Users\\)", /[A-Za-z]:\\Users\\/i],
  ["Caminho local Linux/macOS (/home/ ou /Users/)", /(?:\/home\/|\/Users\/)[A-Za-z0-9._-]+/],
  ["Endereço de e-mail detectado", /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/],
];

const IPV4_REGEX = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const SAFE_IPS = new Set(["127.0.0.1", "0.0.0.0"]);

const HTML_COMMENT_REGEX = /<!--[\s\S]*?-->/;
const CSS_COMMENT_REGEX = /\/\*[\s\S]*?\*\//;

function checkJpegMetadata(filePath) {
  const issues = [];
  const data = fs.readFileSync(filePath);
  if (data.length < 4 || data[0] !== 0xff || data[1] !== 0xd8) {
    return issues;
  }
  let pos = 2;
  while (pos + 4 <= data.length) {
    if (data[pos] !== 0xff) break;
    while (pos < data.length && data[pos] === 0xff) pos++;
    if (pos >= data.length) break;
    const marker = data[pos++];
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (marker === 0xda) break; // Start of Scan
    if (pos + 2 > data.length) break;
    const segLen = data.readUInt16BE(pos);
    if (marker === 0xe1) {
      issues.push("JPEG contém segmento APP1 (EXIF/XMP) — remova metadados com exiftool ou mat2");
    } else if (marker === 0xed) {
      issues.push("JPEG contém segmento APP13 (IPTC/Photoshop) — remova metadados");
    } else if (marker === 0xfe) {
      issues.push("JPEG contém segmento COM (comentário embutido) — remova metadados");
    }
    pos += segLen;
  }
  return issues;
}

function checkPngMetadata(filePath) {
  const issues = [];
  const data = fs.readFileSync(filePath);
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (data.length < 8 || !data.subarray(0, 8).equals(sig)) {
    return issues;
  }
  const riskyChunks = new Set(["tEXt", "zTXt", "iTXt", "eXIf", "tIME"]);
  const found = new Set();
  let pos = 8;
  while (pos + 12 <= data.length) {
    const length = data.readUInt32BE(pos);
    const chunkType = data.subarray(pos + 4, pos + 8).toString("ascii");
    if (riskyChunks.has(chunkType)) {
      found.add(chunkType);
    }
    pos += 12 + length;
    if (chunkType === "IEND") break;
  }
  if (found.size > 0) {
    issues.push(`PNG contém chunks de metadados (${[...found].sort().join(", ")}) — remova com mat2 ou exiftool`);
  }
  return issues;
}

function checkPdfMetadata(filePath) {
  const issues = [];
  const data = fs.readFileSync(filePath);
  const markers = ["/Author", "/Creator", "/Producer", "/CreationDate", "/ModDate", "x:xmpmeta"];
  const found = markers.filter((m) => data.includes(Buffer.from(m, "ascii")));
  if (found.length > 0) {
    issues.push(`PDF contém campos de metadados (${found.join(", ")}) — limpe antes de publicar`);
  }
  return issues;
}

export function auditDirectory(targetDir, strictComments = true) {
  const errors = [];
  if (!fs.existsSync(targetDir) || !fs.statSync(targetDir).isDirectory()) {
    return [`Diretório alvo não encontrado: ${targetDir}`];
  }

  let fileCount = 0;

  function walk(currentDir) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = path.relative(targetDir, fullPath);

      if (entry.isDirectory()) {
        if (entry.name.startsWith(".")) {
          errors.push(`[ARQUIVO OCULTO] Diretório proibido encontrado: ${relPath}`);
          continue;
        }
        walk(fullPath);
        continue;
      }

      fileCount++;
      const lowerName = entry.name.toLowerCase();
      const ext = path.extname(entry.name).toLowerCase();

      if (entry.name.startsWith(".") || FORBIDDEN_FILENAMES.has(lowerName)) {
        errors.push(`[ARQUIVO PROIBIDO] ${relPath}`);
        continue;
      }

      if (FORBIDDEN_EXTENSIONS.has(ext) && !ALLOWED_LOCAL_SCRIPTS.has(relPath)) {
        errors.push(`[EXTENSÃO PROIBIDA] ${relPath} (extensão '${ext}' não permitida em site estático endurecido)`);
        continue;
      }

      if (ALLOWED_LOCAL_SCRIPTS.has(relPath)) {
        const jsContent = fs.readFileSync(fullPath, "utf8");
        for (const [label, regex] of EXTERNAL_PATTERNS) {
          if (regex.test(jsContent)) {
            errors.push(`[RECURSO EXTERNO] ${relPath}: ${label}`);
          }
        }
        continue;
      }

      if (TEXT_EXTENSIONS.has(ext)) {
        const content = fs.readFileSync(fullPath, "utf8");
        const contentForUrlCheck =
          ext === ".svg"
            ? content.replaceAll('xmlns="http://www.w3.org/2000/svg"', "")
            : content;

        for (const [label, regex] of EXTERNAL_PATTERNS) {
          if (regex.test(contentForUrlCheck)) {
            errors.push(`[RECURSO EXTERNO] ${relPath}: ${label}`);
          }
        }

        if (ext === ".html" || ext === ".htm" || ext === ".svg") {
          for (const [label, regex] of DANGEROUS_HTML_PATTERNS) {
            if (regex.test(content)) {
              errors.push(`[HTML RESTRITO] ${relPath}: ${label}`);
            }
          }
        }

        for (const [label, regex] of LEAK_PATTERNS) {
          if (regex.test(content)) {
            errors.push(`[VAZAMENTO] ${relPath}: ${label}`);
          }
        }

        const ips = content.match(IPV4_REGEX) ?? [];
        for (const ip of ips) {
          const octets = ip.split(".").map(Number);
          if (octets.every((o) => o >= 0 && o <= 255) && !SAFE_IPS.has(ip)) {
            errors.push(`[IP EXPOSTO] ${relPath}: endereço IPv4 '${ip}' encontrado no texto`);
          }
        }

        if (strictComments) {
          if ((ext === ".html" || ext === ".htm" || ext === ".svg" || ext === ".xml") && HTML_COMMENT_REGEX.test(content)) {
            errors.push(`[COMENTÁRIO] ${relPath}: comentário HTML residual encontrado em dist/`);
          }
          if (ext === ".css" && CSS_COMMENT_REGEX.test(content)) {
            errors.push(`[COMENTÁRIO] ${relPath}: comentário CSS residual encontrado em dist/`);
          }
        }
      } else if (ext === ".jpg" || ext === ".jpeg") {
        for (const msg of checkJpegMetadata(fullPath)) {
          errors.push(`[METADADO] ${relPath}: ${msg}`);
        }
      } else if (ext === ".png") {
        for (const msg of checkPngMetadata(fullPath)) {
          errors.push(`[METADADO] ${relPath}: ${msg}`);
        }
      } else if (ext === ".pdf") {
        for (const msg of checkPdfMetadata(fullPath)) {
          errors.push(`[METADADO] ${relPath}: ${msg}`);
        }
      }
    }
  }

  walk(targetDir);

  if (fileCount === 0) {
    errors.push(`Nenhum arquivo encontrado em ${targetDir}`);
  }
  return errors;
}

export function auditNginxConfig(nginxPath) {
  const errors = [];
  if (!fs.existsSync(nginxPath)) {
    return [`[NGINX] Arquivo de configuração não encontrado: ${nginxPath}`];
  }

  const text = fs.readFileSync(nginxPath, "utf8");
  const activeLines = text
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
  const joined = activeLines.join("\n");

  const listenMatches = [...joined.matchAll(/\blisten\s+([^;]+);/g)];
  if (listenMatches.length === 0) {
    errors.push("[NGINX] Nenhuma diretiva 'listen' encontrada");
  } else {
    for (const match of listenMatches) {
      const target = match[1].trim();
      if (!/^(?:127\.0\.0\.1:|unix:)/.test(target)) {
        errors.push(`[NGINX] Diretiva 'listen' não restrita a loopback/socket local: listen ${target};`);
      }
    }
  }

  const requiredDirectives = [
    ["server_tokens off;", "Ocultar versão do Nginx (server_tokens off;)"],
    ["autoindex off;", "Desativar listagem de diretórios (autoindex off;)"],
    ["access_log off;", "Desativar logs de acesso (access_log off;)"],
    ["default-src 'none'", "CSP restritiva (default-src 'none')"],
    ['Referrer-Policy "no-referrer"', "Política Referrer-Policy no-referrer"],
    ['X-Content-Type-Options "nosniff"', "Cabeçalho X-Content-Type-Options nosniff"],
    ["location ~ /\\.", "Bloqueio de arquivos ocultos (location ~ /\\.)"],
  ];

  for (const [snippet, desc] of requiredDirectives) {
    if (!joined.includes(snippet)) {
      errors.push(`[NGINX] Diretiva obrigatória ausente: ${desc}`);
    }
  }

  if (joined.includes("stub_status") || joined.includes("server-status")) {
    errors.push("[NGINX] Endpoint de status/diagnóstico habilitado (stub_status/server-status)");
  }

  return errors;
}

export function auditServerCode(serverPath) {
  const errors = [];
  if (!fs.existsSync(serverPath)) {
    return errors;
  }

  const code = fs.readFileSync(serverPath, "utf8");

  if (!/const\s+HOST\s*=\s*(?:process\.env\.HOST\s*\|\|\s*)?["']127\.0\.0\.1["']/.test(code)) {
    errors.push("[SERVER] HOST deve ter padrão seguro '127.0.0.1' em server/app.mjs");
  }

  if (/["']0\.0\.0\.0["']/.test(code)) {
    errors.push("[SERVER] Endereço '0.0.0.0' encontrado em server/app.mjs — use apenas loopback local");
  }

  if (/https\.request|http\.request|net\.connect|tls\.connect/.test(code)) {
    errors.push("[SERVER] Chamada de socket/rede não autorizada detectada em server/app.mjs");
  }

  const externalUrlsInServer = [...code.matchAll(/https?:\/\/[a-zA-Z0-9._-]+/g)].map((m) => m[0].toLowerCase());
  const allowedServerHosts = new Set([
    "https://api.mercadopago.com",
    "https://wa.me",
    "http://127.0.0.1",
  ]);
  for (const url of externalUrlsInServer) {
    if (!allowedServerHosts.has(url)) {
      errors.push(`[SERVER] URL externa não autorizada em server/app.mjs: ${url}`);
    }
  }

  const codeWithoutAllowedScriptTag = code.replaceAll('<script src="/assets/live.js" defer></script>', "");
  if (/<\s*script\b/i.test(codeWithoutAllowedScriptTag)) {
    errors.push("[SERVER] Tag <script> não autorizada detectada nos templates de server/app.mjs");
  }

  if (/\bstyle\s*=\s*["']/i.test(code)) {
    errors.push("[SERVER] Atributo inline style= detectado em server/app.mjs (bloqueado por CSP style-src 'self')");
  }

  if (!code.includes("no-store")) {
    errors.push("[SERVER] Cabeçalho Cache-Control: no-store ausente em server/app.mjs");
  }

  return errors;
}

function parseArgs(argv) {
  const opts = { target: "dist", nginx: "config/nginx.conf", server: "server/app.mjs", allowComments: false };
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === "--target" && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (argv[i] === "--nginx" && argv[i + 1]) {
      opts.nginx = argv[++i];
    } else if (argv[i] === "--server" && argv[i + 1]) {
      opts.server = argv[++i];
    } else if (argv[i] === "--allow-comments") {
      opts.allowComments = true;
    }
  }
  return opts;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(__dirname, "..");
  const opts = parseArgs(process.argv.slice(2));

  const targetDir = path.resolve(projectRoot, opts.target);
  const nginxPath = path.resolve(projectRoot, opts.nginx);
  const serverPath = path.resolve(projectRoot, opts.server);

  console.log(`==> Auditando site em: ${targetDir}`);
  const siteErrors = auditDirectory(targetDir, !opts.allowComments);

  console.log(`==> Auditando Nginx em: ${nginxPath}`);
  const nginxErrors = auditNginxConfig(nginxPath);

  console.log(`==> Auditando servidor efêmero em: ${serverPath}`);
  const serverErrors = auditServerCode(serverPath);

  const allErrors = [...siteErrors, ...nginxErrors, ...serverErrors];
  if (allErrors.length > 0) {
    console.error("\n[FALHA] Problemas encontrados na auditoria Anti-Erros:");
    allErrors.forEach((err, idx) => console.error(`  ${idx + 1}. ${err}`));
    process.exit(1);
  }

  console.log("\n[OK] Auditoria Anti-Erros aprovada: nenhum vazamento ou falha detectada.");
}
