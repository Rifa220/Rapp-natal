# App Natal — Portal de Encomendas com Links Efêmeros

Sistema enxuto com apenas **duas áreas**:
1. **Painel Admin (`/admin`)** — protegido pela sua chave única (`ADMIN_KEY` na nuvem ou chave pessoal `scrypt` local), sem tempo limite na sessão admin. Gera links de encomenda com prazo configurável (`1` a `30` min) e **mensagem de convite personalizada com o nome do cliente**.
2. **Página de Encomenda (`/pedido/<token>`)** — funciona em qualquer celular, tablet ou PC sem JavaScript; exibe o catálogo em grade, quantidade e campo único de endereço de entrega, e se apaga automaticamente ao confirmar ou expirar (**410 · Link Expirado**).

A rota raiz `/` retorna **404** (sem página pública), e `/health` retorna `200 ok` para checagens de hospedagem.

---

## Como usar localmente no Windows
- Dê dois cliques no atalho **App Natal** na Área de Trabalho (ou rode `node server/app.mjs`).
- O serviço independente `AppNatalServer` inicia automaticamente com o Windows em `http://127.0.0.1:8080/admin`.
- Para encerrar o serviço local: execute `parar-app-natal.bat`.

---

## Como publicar na internet com HTTPS (para abrir em qualquer celular/dispositivo)

### Opção 1: Render.com (mais simples — já tem `render.yaml` pronto)
1. Suba esta pasta para um repositório privado no GitHub (o `.gitignore` já protege `server/.admin-key.json` e `dist/`).
2. No [Render](https://render.com), clique em **New → Web Service** (ou **Blueprint**), conecte o repositório e configure:
   - **Build Command:** `node scripts/build.mjs`
   - **Start Command:** `node server/app.mjs`
   - **Health Check Path:** `/health`
   - **Environment Variables:**
     - `HOST` = `0.0.0.0`
     - `ADMIN_KEY` = *a sua chave única secreta*
     - `PUBLIC_URL` = `https://seu-app.onrender.com` *(opcional — se deixar em branco, o app detecta automaticamente o `https://` pelo proxy)*
3. Depois do deploy, acesse `https://seu-app.onrender.com/admin` de qualquer celular ou PC.
   - Os links e convites gerados já sairão com **`https://seu-app.onrender.com/pedido/...`** e abrirão em qualquer celular no 4G/5G ou Wi-Fi.

### Opção 2: Railway ou Fly.io (usando `Dockerfile` ou Node direto)
- O projeto inclui `Dockerfile` pronto (`HOST=0.0.0.0`, `PORT=8080`, usuário não-root `node`).
- Defina a variável secreta `ADMIN_KEY` com a sua chave pessoal.

### Instalar como app na tela inicial do celular (iPhone e Android)
Depois de publicado em HTTPS:
- **iPhone (Safari):** abra `https://seu-dominio/admin` → botão **Compartilhar** → **Adicionar à Tela de Início**.
- **Android (Chrome):** abra `https://seu-dominio/admin` → menu **⋮** → **Instalar aplicativo** / **Adicionar à tela inicial**.
O ícone do **gorro de Natal verde** e o nome **App Natal** já estão configurados no `manifest.webmanifest` e no `apple-touch-icon.png`.

---

## Personalização e Auditoria
- **Produtos e preços:** edite `server/catalog.json`.
- **Auditoria Anti-Erros:** execute `node scripts/build.mjs` após alterações.
