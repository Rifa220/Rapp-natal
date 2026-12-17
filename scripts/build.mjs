#!/usr/bin/env node
/**
 * Build reprodutível e higienizado:
 * - Copia site/ para dist/ ignorando arquivos ocultos
 * - Remove comentários HTML e CSS
 * - Normaliza quebras de linha para LF (\n)
 * - Padroniza timestamps dos arquivos para uma data fixa em UTC (2025-01-01T00:00:00Z)
 * - Executa automaticamente a auditoria Anti-Erros sobre dist/ e config/nginx.conf
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { auditDirectory, auditNginxConfig, auditServerCode } from "./audit.mjs";

const FIXED_UTC_DATE = new Date("2025-01-01T00:00:00.000Z");
const TEXT_STRIP_EXTS = new Set([".html", ".htm", ".css", ".svg", ".txt", ".xml"]);
const HTML_COMMENT_RE = /<!--[\s\S]*?-->/g;
const CSS_COMMENT_RE = /\/\*[\s\S]*?\*\//g;

function cleanText(ext, content) {
  let out = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  if (ext === ".html" || ext === ".htm" || ext === ".svg" || ext === ".xml") {
    out = out.replace(HTML_COMMENT_RE, "");
  } else if (ext === ".css") {
    out = out.replace(CSS_COMMENT_RE, "");
  }
  return out;
}

function build() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const projectRoot = path.resolve(__dirname, "..");
  const srcDir = path.join(projectRoot, "site");
  const distDir = path.join(projectRoot, "dist");
  const nginxPath = path.join(projectRoot, "config", "nginx.conf");
  const serverPath = path.join(projectRoot, "server", "app.mjs");

  if (!fs.existsSync(srcDir)) {
    console.error(`[ERRO] Diretório fonte não encontrado: ${srcDir}`);
    process.exit(1);
  }

  fs.rmSync(distDir, { recursive: true, force: true });
  fs.mkdirSync(distDir, { recursive: true });

  let copied = 0;
  const createdDirs = [distDir];

  function copyClean(currentSrc, currentDst) {
    const entries = fs.readdirSync(currentSrc, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.name.startsWith(".")) continue;
      const srcPath = path.join(currentSrc, entry.name);
      const dstPath = path.join(currentDst, entry.name);

      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        createdDirs.push(dstPath);
        copyClean(srcPath, dstPath);
        continue;
      }

      const ext = path.extname(entry.name).toLowerCase();
      if (TEXT_STRIP_EXTS.has(ext)) {
        const raw = fs.readFileSync(srcPath, "utf8");
        const cleaned = cleanText(ext, raw);
        fs.writeFileSync(dstPath, cleaned, "utf8");
      } else {
        fs.copyFileSync(srcPath, dstPath);
      }
      fs.utimesSync(dstPath, FIXED_UTC_DATE, FIXED_UTC_DATE);
      copied++;
    }
  }

  copyClean(srcDir, distDir);

  // Normaliza timestamps dos diretórios em ordem reversa (de baixo para cima)
  for (const dir of createdDirs.reverse()) {
    fs.utimesSync(dir, FIXED_UTC_DATE, FIXED_UTC_DATE);
  }

  console.log(`==> Build concluído: ${copied} arquivo(s) gerado(s) em ${distDir} (timestamps normalizados em UTC).`);

  console.log(`==> Auditando site em: ${distDir}`);
  const siteErrors = auditDirectory(distDir, true);

  console.log(`==> Auditando Nginx em: ${nginxPath}`);
  const nginxErrors = auditNginxConfig(nginxPath);

  console.log(`==> Auditando servidor efêmero em: ${serverPath}`);
  const serverErrors = auditServerCode(serverPath);

  const allErrors = [...siteErrors, ...nginxErrors, ...serverErrors];
  if (allErrors.length > 0) {
    console.error("\n[FALHA] Build reprovado na auditoria Anti-Erros:");
    allErrors.forEach((err, idx) => console.error(`  ${idx + 1}. ${err}`));
    process.exit(1);
  }

  console.log("\n[OK] Build e auditoria Anti-Erros aprovados com sucesso!");
}

build();
