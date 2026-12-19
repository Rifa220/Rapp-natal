/**
 * Comanda térmica / 80mm e A4 para impressão rápida no painel Admin.
 * Sem inline <script> e sem inline style= (100% compatível com CSP estrita).
 */

function esc(raw) {
  return String(raw ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderPrintableTicketHtml(order, appName = "App Natal") {
  const itemsRows = (order.items || [])
    .map((it) => {
      const addonLine =
        Array.isArray(it.addons) && it.addons.length > 0
          ? `<div class="ticket-sub">+ ${esc(it.addons.map((a) => a.name).join(", "))}</div>`
          : "";
      return `<div class="ticket-item">
        <div class="ticket-item-row">
          <span><strong>${esc(it.quantity)}×</strong> ${esc(it.name)}${it.variant ? ` (${esc(it.variant)})` : ""}</span>
          <span>${esc(it.lineTotalFormatted)}</span>
        </div>
        ${addonLine}
      </div>`;
    })
    .join("");

  const isPickup = order.fulfillmentType === "pickup";

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="referrer" content="no-referrer">
  <meta name="robots" content="noindex, nofollow">
  <title>Comanda ${esc(order.code)} · ${esc(appName)}</title>
  <link rel="stylesheet" href="/assets/style.css">
  <script src="/assets/live.js" defer></script>
</head>
<body class="ticket-page" data-live-mode="print-ticket">
  <main class="ticket-sheet">
    <div class="ticket-actions no-print">
      <button class="button primary" type="button" data-print-now>🖨️ Imprimir comanda</button>
      <button class="button" type="button" data-print-close>Fechar</button>
    </div>

    <header class="ticket-head">
      <h1>${esc(appName)}</h1>
      <div class="ticket-code">PEDIDO ${esc(order.code)}</div>
      <div class="ticket-meta">${esc(order.createdUtc)}</div>
      <div class="ticket-badge-line">
        <strong>${isPickup ? "🏪 RETIRADA NO LOCAL" : "🚚 ENTREGA"}</strong>
        ${order.scheduledFor ? ` · AGENDADO: ${esc(order.scheduledFor)}` : ""}
      </div>
    </header>

    <hr class="ticket-sep">

    <section class="ticket-section">
      ${order.linkLabel ? `<div><strong>Cliente:</strong> ${esc(order.linkLabel)}</div>` : ""}
      <div><strong>Status:</strong> ${esc(order.status)}</div>
      <div><strong>Pagamento:</strong> ${esc(order.paymentMethodLabel || "Pix")}${order.cashChangeFor ? ` (Troco p/ ${esc(order.cashChangeFor)})` : ""} · <strong>${esc(order.paymentStatus || "Pendente")}</strong></div>
    </section>

    <hr class="ticket-sep">

    <section class="ticket-section">
      <div class="ticket-sec-title">ITENS</div>
      ${itemsRows}
    </section>

    <hr class="ticket-sep">

    <section class="ticket-section ticket-totals">
      <div class="ticket-item-row"><span>Subtotal</span><span>${esc(order.subtotalFormatted)}</span></div>
      ${order.discount > 0 ? `<div class="ticket-item-row"><span>Cupom (${esc(order.couponCode)})</span><span>-${esc(order.discountFormatted)}</span></div>` : ""}
      <div class="ticket-item-row">
        <span>${isPickup ? "Retirada" : esc(order.deliverySummary || order.deliveryFeeLabel || "Entrega")}</span>
        <span>${order.deliveryFee > 0 ? esc(order.deliveryFeeFormatted) : "R$ 0,00"}</span>
      </div>
      <div class="ticket-item-row ticket-grand-total"><span>TOTAL</span><span>${esc(order.totalFormatted)}</span></div>
    </section>

    <hr class="ticket-sep">

    <section class="ticket-section">
      <div class="ticket-sec-title">${isPickup ? "LOCAL DE RETIRADA" : "ENDEREÇO DE ENTREGA"}</div>
      <div>${esc(order.deliveryAddress)}</div>
      ${order.notes ? `<div class="ticket-notes"><strong>Obs.:</strong> ${esc(order.notes)}</div>` : ""}
    </section>
  </main>
</body>
</html>`;
}
