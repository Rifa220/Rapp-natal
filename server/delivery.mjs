/**
 * Módulo de regras de entrega, retirada, zonas/CEP, distância (km),
 * adicionais pagos de produto e horário automático de funcionamento.
 */

export function normalizeTextKey(raw) {
  return String(raw || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/\s+/g, " ")
    .trim();
}

export function parseDeliveryZones(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 60);
  const zones = [];
  for (const line of lines) {
    const sepMatch = /^(.+?)\s*(?:=|:|-)\s*(?:R\$\s*)?([0-9]+(?:[.,][0-9]{1,2})?)\s*$/i.exec(line);
    if (!sepMatch) continue;
    const rawNames = sepMatch[1].trim();
    const fee = Math.round(Number.parseFloat(sepMatch[2].replace(",", ".")) * 100) / 100;
    if (!rawNames || !Number.isFinite(fee) || fee < 0) continue;
    const parts = rawNames
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    const label = parts[0].slice(0, 48);
    const keywords = parts
      .map((p) => normalizeTextKey(p))
      .filter((k) => k.length >= 2);
    if (label && keywords.length > 0) {
      zones.push({ label, keywords, fee });
    }
  }
  return zones;
}

export function parseProductAddons(rawText) {
  const lines = String(rawText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 20);
  const addons = [];
  for (const line of lines) {
    const sepMatch = /^(.+?)\s*(?:=|:)\s*(?:R\$\s*)?([0-9]+(?:[.,][0-9]{1,2})?)\s*$/i.exec(line);
    if (!sepMatch) continue;
    const name = sepMatch[1].trim().slice(0, 48);
    const price = Math.round(Number.parseFloat(sepMatch[2].replace(",", ".")) * 100) / 100;
    if (!name || !Number.isFinite(price) || price < 0) continue;
    addons.push({ name, price });
  }
  return addons;
}

export function formatProductAddonsText(addons) {
  if (!Array.isArray(addons) || addons.length === 0) return "";
  return addons
    .map((a) => `${a.name} = ${Number(a.price || 0).toFixed(2).replace(".", ",")}`)
    .join("\n");
}

export function getEnabledFulfillmentModes(settingsObj) {
  const allowDelivery = settingsObj?.allowDelivery !== false;
  const allowPickup = settingsObj?.allowPickup !== false;
  const out = [];
  if (allowDelivery) out.push("delivery");
  if (allowPickup) out.push("pickup");
  return out.length > 0 ? out : ["delivery"];
}

export function computeDeliveryDetails({
  subtotal = 0,
  fulfillmentType = "delivery",
  deliveryZone = "",
  deliveryAddress = "",
  deliveryKm = 0,
  settingsObj = {},
}) {
  const enabledModes = getEnabledFulfillmentModes(settingsObj);
  const modeType = enabledModes.includes(fulfillmentType) ? fulfillmentType : enabledModes[0];
  if (modeType === "pickup") {
    return {
      fulfillmentType: "pickup",
      fee: 0,
      baseFeeBeforeFree: 0,
      freeShippingApplied: false,
      matchedZone: "",
      km: 0,
      summaryLabel: "Retirada no local (sem taxa)",
      error: "",
    };
  }

  const calcMode = ["fixed", "zones", "distance"].includes(settingsObj?.deliveryCalcMode)
    ? settingsObj.deliveryCalcMode
    : "fixed";
  const fallbackFee = Math.max(0, Number(settingsObj?.deliveryFee || 0));
  const freeMin = Math.max(0, Number(settingsObj?.freeShippingMin || 0));

  let computedBase = fallbackFee;
  let matchedZone = "";
  let kmNum = 0;

  if (calcMode === "zones") {
    const zones = parseDeliveryZones(settingsObj?.deliveryZonesText || "");
    const selKey = normalizeTextKey(deliveryZone);
    let found = selKey ? zones.find((z) => normalizeTextKey(z.label) === selKey) : null;
    if (!found && deliveryAddress) {
      const addrNorm = normalizeTextKey(deliveryAddress);
      const addrDigits = addrNorm.replace(/[^0-9]/g, "");
      found =
        zones.find((z) =>
          z.keywords.some((kw) => {
            const kwDigits = kw.replace(/[^0-9]/g, "");
            if (kwDigits.length >= 5 && kwDigits === kw.replace(/[-.\s]/g, "")) {
              return addrDigits.includes(kwDigits);
            }
            return addrNorm.includes(kw);
          })
        ) || null;
    }
    if (found) {
      matchedZone = found.label;
      computedBase = found.fee;
    } else {
      computedBase = fallbackFee;
    }
  } else if (calcMode === "distance") {
    const rawKm = String(deliveryKm ?? "").trim().replace(",", ".");
    kmNum = rawKm === "" ? Number.NaN : Number.parseFloat(rawKm);
    if (!Number.isFinite(kmNum) || kmNum < 0 || kmNum > 500) {
      return {
        fulfillmentType: "delivery",
        fee: 0,
        baseFeeBeforeFree: 0,
        freeShippingApplied: false,
        matchedZone: "",
        km: 0,
        summaryLabel: "Entrega",
        error: "Informe a distância estimada em km (ex.: 3,5) para calcular automaticamente a taxa de entrega.",
      };
    }
    kmNum = Math.round(kmNum * 10) / 10;
    const maxKm = Math.max(0, Number(settingsObj?.deliveryMaxKm || 0));
    if (maxKm > 0 && kmNum > maxKm) {
      return {
        fulfillmentType: "delivery",
        fee: 0,
        baseFeeBeforeFree: 0,
        freeShippingApplied: false,
        matchedZone: "",
        km: kmNum,
        summaryLabel: "Entrega",
        error: `A distância de ${kmNum} km ultrapassa o limite máximo de entrega (${maxKm} km).${enabledModes.includes("pickup") ? " Você pode escolher Retirada no local sem taxa." : ""}`,
      };
    }
    const baseFee = Math.max(0, Number(settingsObj?.deliveryBaseFee || 0));
    const freeKm = Math.max(0, Number(settingsObj?.deliveryFreeKm || 0));
    const perKm = Math.max(0, Number(settingsObj?.deliveryPerKm || 0));
    const extraKm = Math.max(0, kmNum - freeKm);
    computedBase = Math.round((baseFee + extraKm * perKm) * 100) / 100;
  }

  const freeShippingApplied = computedBase > 0 && freeMin > 0 && subtotal >= freeMin;
  const fee = freeShippingApplied ? 0 : Math.round(Math.max(0, computedBase) * 100) / 100;

  let summaryLabel = "Entrega";
  if (matchedZone) summaryLabel = `Entrega · ${matchedZone}`;
  else if (calcMode === "distance") summaryLabel = `Entrega · ${String(kmNum).replace(".", ",")} km`;
  if (freeShippingApplied) summaryLabel += " (Frete grátis)";

  return {
    fulfillmentType: "delivery",
    fee,
    baseFeeBeforeFree: computedBase,
    freeShippingApplied,
    matchedZone,
    km: kmNum,
    summaryLabel,
    error: "",
  };
}

/**
 * Avalia se a loja está aberta considerando o botão manual + horário automático (fuso America/Sao_Paulo).
 */
export function isStoreCurrentlyOpen(settingsObj, nowDate = new Date()) {
  if (settingsObj?.storeOpen === false) {
    return { open: false, reason: "manual" };
  }
  if (!settingsObj?.scheduleEnabled) {
    return { open: true, reason: "always" };
  }
  const openStr = String(settingsObj.openTime || "08:00").trim();
  const closeStr = String(settingsObj.closeTime || "22:00").trim();
  const mOpen = /^(\d{2}):(\d{2})$/.exec(openStr);
  const mClose = /^(\d{2}):(\d{2})$/.exec(closeStr);
  if (!mOpen || !mClose) return { open: true, reason: "invalid_schedule" };

  // Converte para horário de Brasília (America/Sao_Paulo)
  let dayIdx = nowDate.getDay();
  let curMinutes = nowDate.getHours() * 60 + nowDate.getMinutes();
  try {
    const parts = new Intl.DateTimeFormat("en-US", {
      timeZone: "America/Sao_Paulo",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).formatToParts(nowDate);
    const wdMap = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
    const wd = parts.find((p) => p.type === "weekday")?.value;
    const hh = Number(parts.find((p) => p.type === "hour")?.value || 0);
    const mm = Number(parts.find((p) => p.type === "minute")?.value || 0);
    if (wd in wdMap) dayIdx = wdMap[wd];
    curMinutes = (hh === 24 ? 0 : hh) * 60 + mm;
  } catch {}

  const allowedDays = Array.isArray(settingsObj.openDays) && settingsObj.openDays.length > 0
    ? settingsObj.openDays.map(Number)
    : [0, 1, 2, 3, 4, 5, 6];
  if (!allowedDays.includes(dayIdx)) {
    return { open: false, reason: "day", hoursLabel: `${openStr} às ${closeStr}` };
  }

  const openMin = Number(mOpen[1]) * 60 + Number(mOpen[2]);
  const closeMin = Number(mClose[1]) * 60 + Number(mClose[2]);
  let inWindow = false;
  if (closeMin >= openMin) {
    inWindow = curMinutes >= openMin && curMinutes <= closeMin;
  } else {
    // Passa da meia-noite (ex.: 18:00 às 02:00)
    inWindow = curMinutes >= openMin || curMinutes <= closeMin;
  }
  return { open: inWindow, reason: inWindow ? "schedule_open" : "schedule_closed", hoursLabel: `${openStr} às ${closeStr}` };
}
