(function () {
  "use strict";

  const body = document.body;
  if (!body) return;

  const mode = body.dataset.liveMode || "";
  const endpoint = body.dataset.liveEndpoint || "";

  // PWA Universal (Service Worker + botão nativo de instalação apenas nas telas Admin)
  if (mode === "pwa" || mode === "admin") {
    if ("serviceWorker" in navigator) {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(function () {});
    }

    const installBtns = Array.from(document.querySelectorAll("[data-pwa-install]"));
    const pwaCards = Array.from(document.querySelectorAll("[data-pwa-card]"));
    const statusEls = Array.from(document.querySelectorAll("[data-pwa-status]"));
    const guideEls = Array.from(document.querySelectorAll("[data-pwa-guide]"));

    const ua = navigator.userAgent || "";
    const isIos = /iPad|iPhone|iPod/i.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    const isAndroid = /Android/i.test(ua);
    const isMacSafari = /Macintosh/i.test(ua) && /Safari/i.test(ua) && !/Chrome|Chromium|Edg|OPR|Firefox/i.test(ua);
    const isStandalone =
      Boolean(window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
      window.navigator.standalone === true;

    let deferredPrompt = null;

    function setPwaTexts(statusText, guideText) {
      statusEls.forEach(function (el) {
        el.textContent = statusText;
      });
      if (guideText) {
        guideEls.forEach(function (el) {
          el.textContent = guideText;
        });
      }
    }

    function setInstallButtonsVisible(visible) {
      installBtns.forEach(function (btn) {
        btn.hidden = !visible;
      });
    }

    function applyInstalledState() {
      setInstallButtonsVisible(false);
      setPwaTexts(
        "App instalado",
        "Você já está usando o App Natal como aplicativo instalado neste dispositivo."
      );
      pwaCards.forEach(function (card) {
        if (card.hasAttribute("data-pwa-hide-installed")) {
          card.hidden = true;
        }
      });
    }

    if (isStandalone) {
      applyInstalledState();
    } else if (isIos) {
      pwaCards.forEach(function (c) {
        c.hidden = false;
      });
      setPwaTexts(
        "iPhone / iPad",
        "No Safari, toque em Compartilhar (seta para cima) → Adicionar à Tela de Início → Adicionar."
      );
    } else if (isMacSafari) {
      pwaCards.forEach(function (c) {
        c.hidden = false;
      });
      setPwaTexts(
        "macOS Safari",
        "No menu superior do Safari, clique em Arquivo → Adicionar ao Dock para instalar o App Natal."
      );
    } else {
      pwaCards.forEach(function (c) {
        c.hidden = false;
      });
      setPwaTexts(
        isAndroid ? "Android" : "Pronto para instalar",
        isAndroid
          ? "Toque em Instalar App Natal agora (ou no menu ⋮ do navegador → Instalar aplicativo)."
          : "Clique em Instalar App Natal agora (ou no ícone de instalar na barra de endereço do navegador)."
      );
    }

    window.addEventListener("beforeinstallprompt", function (event) {
      event.preventDefault();
      deferredPrompt = event;
      if (!isStandalone) {
        pwaCards.forEach(function (c) {
          c.hidden = false;
        });
        setInstallButtonsVisible(true);
        setPwaTexts(
          "Pronto para baixar",
          "Clique no botão abaixo para instalar o App Natal com ícone próprio neste dispositivo."
        );
      }
    });

    installBtns.forEach(function (btn) {
      btn.addEventListener("click", async function () {
        if (!deferredPrompt) return;
        btn.disabled = true;
        try {
          deferredPrompt.prompt();
          const choice = await deferredPrompt.userChoice;
          deferredPrompt = null;
          if (choice && choice.outcome === "accepted") {
            applyInstalledState();
          } else {
            btn.disabled = false;
          }
        } catch {
          btn.disabled = false;
        }
      });
    });

    window.addEventListener("appinstalled", function () {
      deferredPrompt = null;
      applyInstalledState();
    });

    // ===== WebAuthn / Face ID / Biometria (Login no /admin e Cadastro em Configurações) =====
    function b64UrlToBytes(b64url) {
      const pad = "=".repeat((4 - (b64url.length % 4)) % 4);
      const b64 = (b64url + pad).replace(/-/g, "+").replace(/_/g, "/");
      const bin = atob(b64);
      const bytes = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
      return bytes;
    }

    function bytesToB64Url(buf) {
      const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    }

    const faceIdLoginBtn = document.querySelector("[data-webauthn-login]");
    const faceIdLoginMsg = document.querySelector("[data-webauthn-login-msg]");
    if (faceIdLoginBtn) {
      faceIdLoginBtn.addEventListener("click", async function () {
        if (!window.PublicKeyCredential || !navigator.credentials || !navigator.credentials.get) {
          if (faceIdLoginMsg) {
            faceIdLoginMsg.textContent = "Este navegador não suporta Face ID / Biometria. Digite sua chave abaixo.";
            faceIdLoginMsg.hidden = false;
          }
          return;
        }
        faceIdLoginBtn.disabled = true;
        if (faceIdLoginMsg) {
          faceIdLoginMsg.textContent = "Aguardando confirmação do Face ID / Biometria...";
          faceIdLoginMsg.hidden = false;
        }
        try {
          const optRes = await fetch("/admin/webauthn/login-options", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: "{}",
            credentials: "same-origin",
            cache: "no-store",
          });
          const opts = await optRes.json().catch(function () { return {}; });
          if (!optRes.ok || !opts.ok) {
            throw new Error(opts.error || "Não foi possível iniciar o Face ID.");
          }
          const cred = await navigator.credentials.get({
            publicKey: {
              challenge: b64UrlToBytes(opts.challenge),
              rpId: opts.rpId,
              timeout: opts.timeout || 60000,
              userVerification: opts.userVerification || "required",
              allowCredentials: (opts.allowCredentials || []).map(function (c) {
                return { id: b64UrlToBytes(c.id), type: "public-key" };
              }),
            },
          });
          if (!cred || !cred.response) throw new Error("Verificação cancelada.");
          const verRes = await fetch("/admin/webauthn/login-verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            cache: "no-store",
            body: JSON.stringify({
              id: cred.id,
              challenge: opts.challenge,
              response: {
                clientDataJSON: bytesToB64Url(cred.response.clientDataJSON),
                authenticatorData: bytesToB64Url(cred.response.authenticatorData),
                signature: bytesToB64Url(cred.response.signature),
              },
            }),
          });
          const ver = await verRes.json().catch(function () { return {}; });
          if (!verRes.ok || !ver.ok || !ver.redirectUrl) {
            throw new Error(ver.error || "Face ID não autorizado.");
          }
          if (faceIdLoginMsg) faceIdLoginMsg.textContent = "Face ID confirmado! Abrindo painel...";
          window.location.href = ver.redirectUrl;
        } catch (err) {
          faceIdLoginBtn.disabled = false;
          if (faceIdLoginMsg) {
            const msg =
              err && err.name === "NotAllowedError"
                ? "Face ID cancelado ou tempo esgotado. Toque novamente ou use sua chave."
                : String((err && err.message) || "Erro ao validar Face ID.");
            faceIdLoginMsg.textContent = msg;
            faceIdLoginMsg.hidden = false;
          }
        }
      });
    }

    const faceIdRegBtn = document.querySelector("[data-webauthn-register]");
    const faceIdRegMsg = document.querySelector("[data-webauthn-register-msg]");
    const faceIdNameInp = document.querySelector("[data-webauthn-device-name]");
    if (faceIdRegBtn) {
      faceIdRegBtn.addEventListener("click", async function () {
        if (!window.PublicKeyCredential || !navigator.credentials || !navigator.credentials.create) {
          if (faceIdRegMsg) {
            faceIdRegMsg.textContent = "Este navegador/aparelho não suporta cadastro de Face ID / Passkey (requer HTTPS).";
            faceIdRegMsg.hidden = false;
          }
          return;
        }
        const liveBase = body.dataset.liveBase || "";
        const liveCsrf = body.dataset.liveCsrf || "";
        if (!liveBase || !liveCsrf) return;

        faceIdRegBtn.disabled = true;
        if (faceIdRegMsg) {
          faceIdRegMsg.textContent = "Confirme com seu Face ID / Biometria no aparelho...";
          faceIdRegMsg.hidden = false;
        }
        try {
          const optRes = await fetch(liveBase + "/webauthn-register-options", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            cache: "no-store",
            body: JSON.stringify({ csrf: liveCsrf }),
          });
          const opts = await optRes.json().catch(function () { return {}; });
          if (!optRes.ok || !opts.ok) {
            throw new Error(opts.error || "Não foi possível preparar o cadastro do Face ID.");
          }
          const cred = await navigator.credentials.create({
            publicKey: {
              challenge: b64UrlToBytes(opts.challenge),
              rp: opts.rp,
              user: {
                id: b64UrlToBytes(opts.user.id),
                name: opts.user.name,
                displayName: opts.user.displayName,
              },
              pubKeyCredParams: opts.pubKeyCredParams,
              timeout: opts.timeout || 60000,
              attestation: "none",
              authenticatorSelection: opts.authenticatorSelection,
              excludeCredentials: (opts.excludeCredentials || []).map(function (c) {
                return { id: b64UrlToBytes(c.id), type: "public-key" };
              }),
            },
          });
          if (!cred || !cred.response) throw new Error("Cadastro cancelado.");
          let pubKeyB64 = "";
          try {
            if (typeof cred.response.getPublicKey === "function") {
              const pkBuf = cred.response.getPublicKey();
              if (pkBuf) pubKeyB64 = bytesToB64Url(pkBuf);
            }
          } catch {}
          const defaultDev = isIos ? "iPhone / iPad (Face ID)" : isAndroid ? "Android (Biometria)" : "Meu Aparelho";
          const deviceName = (faceIdNameInp && faceIdNameInp.value.trim()) || defaultDev;

          const verRes = await fetch(liveBase + "/webauthn-register-verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            credentials: "same-origin",
            cache: "no-store",
            body: JSON.stringify({
              csrf: liveCsrf,
              challenge: opts.challenge,
              id: cred.id,
              deviceName: deviceName,
              response: {
                clientDataJSON: bytesToB64Url(cred.response.clientDataJSON),
                attestationObject: bytesToB64Url(cred.response.attestationObject),
                publicKey: pubKeyB64,
              },
            }),
          });
          const ver = await verRes.json().catch(function () { return {}; });
          if (!verRes.ok || !ver.ok) {
            throw new Error(ver.error || "Erro ao salvar Face ID.");
          }
          if (faceIdRegMsg) faceIdRegMsg.textContent = "✅ Face ID ativado com sucesso! Atualizando...";
          setTimeout(function () { window.location.reload(); }, 600);
        } catch (err) {
          faceIdRegBtn.disabled = false;
          if (faceIdRegMsg) {
            const msg =
              err && err.name === "InvalidStateError"
                ? "Este aparelho já está cadastrado com Face ID!"
                : err && err.name === "NotAllowedError"
                  ? "Confirmação biométrica cancelada."
                  : String((err && err.message) || "Não foi possível ativar o Face ID neste aparelho.");
            faceIdRegMsg.textContent = msg;
            faceIdRegMsg.hidden = false;
          }
        }
      });
    }

    if (mode === "pwa") return;
  }

  // Botão "Copiar código Pix" na tela de confirmação do pedido
  const copyPixBtn = document.querySelector("[data-copy-pix]");
  const pixCodeEl = document.querySelector("[data-pix-code]");
  if (copyPixBtn && pixCodeEl) {
    copyPixBtn.addEventListener("click", async function () {
      const code = pixCodeEl.textContent || "";
      try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
          await navigator.clipboard.writeText(code);
        } else {
          const range = document.createRange();
          range.selectNodeContents(pixCodeEl);
          const sel = window.getSelection();
          sel.removeAllRanges();
          sel.addRange(range);
          document.execCommand("copy");
        }
        copyPixBtn.textContent = "Código Pix copiado!";
        setTimeout(function () {
          copyPixBtn.textContent = "Copiar código Pix";
        }, 2500);
      } catch {
        // Usuário pode copiar manualmente da caixa
      }
    });
  }

  // Impressão da comanda térmica / 80mm (/admin/<token>/imprimir/<code>)
  if (mode === "print-ticket") {
    const printBtn = document.querySelector("[data-print-now]");
    const closeBtn = document.querySelector("[data-print-close]");
    if (printBtn) printBtn.addEventListener("click", function () { window.print(); });
    if (closeBtn) closeBtn.addEventListener("click", function () { window.close(); });
    return;
  }

  // Carrinho ao vivo no formulário de pedido do cliente (/pedido/<token>)
  if (mode === "order-form") {
    const orderForm = document.querySelector("[data-order-form]");
    if (orderForm) {
      const calcMode = orderForm.dataset.deliveryMode || "fixed";
      const baseDeliveryFee = Number.parseFloat(orderForm.dataset.deliveryFee || "0") || 0;
      const deliveryLabel = orderForm.dataset.deliveryLabel || "Taxa de entrega";
      const deliveryBaseFee = Number.parseFloat(orderForm.dataset.deliveryBaseFee || "0") || 0;
      const deliveryPerKm = Number.parseFloat(orderForm.dataset.deliveryPerKm || "0") || 0;
      const deliveryFreeKm = Number.parseFloat(orderForm.dataset.deliveryFreeKm || "0") || 0;
      const deliveryMaxKm = Number.parseFloat(orderForm.dataset.deliveryMaxKm || "0") || 0;
      let parsedZones = [];
      try {
        parsedZones = JSON.parse(orderForm.dataset.deliveryZones || "[]");
        if (!Array.isArray(parsedZones)) parsedZones = [];
      } catch {
        parsedZones = [];
      }
      const freeShipMin = Number.parseFloat(orderForm.dataset.freeShipMin || "0") || 0;
      const minOrder = Number.parseFloat(orderForm.dataset.minOrder || "0") || 0;
      const couponUrl = orderForm.dataset.couponUrl || "";

      const itemEls = Array.from(orderForm.querySelectorAll("[data-cart-item]"));
      const fulfillmentRadios = Array.from(orderForm.querySelectorAll("[data-fulfillment-radio]"));
      const pickupBox = orderForm.querySelector("[data-pickup-box]");
      const deliveryFields = orderForm.querySelector("[data-delivery-fields]");
      const deliveryAddrEl = orderForm.querySelector("[data-delivery-address]");
      const deliveryZoneEl = orderForm.querySelector("[data-delivery-zone]");
      const deliveryKmEl = orderForm.querySelector("[data-delivery-km]");
      const deliveryPreviewEl = orderForm.querySelector("[data-delivery-preview]");
      const countEl = orderForm.querySelector("[data-cart-items-count]");
      const breakdownEl = orderForm.querySelector("[data-cart-breakdown]");
      const totalEl = orderForm.querySelector("[data-cart-total]");
      const hintEl = orderForm.querySelector("[data-cart-hint]");
      const submitBtn = orderForm.querySelector("[data-cart-submit]");
      const couponInput = orderForm.querySelector("[data-cart-coupon-input]");
      const couponApplyBtn = orderForm.querySelector("[data-cart-coupon-apply]");
      const couponMsgEl = orderForm.querySelector("[data-cart-coupon-msg]");

      let appliedCoupon = null;

      function fmtBrl(val) {
        return "R$ " + Number(val || 0).toFixed(2).replace(".", ",");
      }

      function normKey(str) {
        return String(str || "")
          .normalize("NFD")
          .replace(/[\u0300-\u036f]/g, "")
          .toLowerCase()
          .replace(/\s+/g, " ")
          .trim();
      }

      function getFulfillmentType() {
        const checked = fulfillmentRadios.find(function (r) {
          return r.checked;
        });
        return checked ? checked.value : "delivery";
      }

      function syncFulfillmentVisibility() {
        const fType = getFulfillmentType();
        const isPickup = fType === "pickup";
        if (pickupBox) pickupBox.hidden = !isPickup;
        if (deliveryFields) deliveryFields.hidden = isPickup;
        if (deliveryAddrEl) deliveryAddrEl.required = !isPickup;
        if (deliveryKmEl) deliveryKmEl.required = !isPickup && calcMode === "distance";
      }

      function calcLiveDelivery(subtotal) {
        const fType = getFulfillmentType();
        if (fType === "pickup") {
          return { isPickup: true, fee: 0, baseFee: 0, freeReached: false, previewText: "", previewClass: "", blocked: false };
        }

        let computedBase = baseDeliveryFee;
        let previewText = "";
        let previewClass = "";
        let blocked = false;

        if (calcMode === "zones") {
          const selLabel = deliveryZoneEl ? deliveryZoneEl.value : "";
          let matched = selLabel
            ? parsedZones.find(function (z) {
                return normKey(z.label) === normKey(selLabel);
              })
            : null;
          if (!matched && deliveryAddrEl && deliveryAddrEl.value.trim()) {
            const addrNorm = normKey(deliveryAddrEl.value);
            const addrDigits = addrNorm.replace(/[^0-9]/g, "");
            matched =
              parsedZones.find(function (z) {
                return (z.keywords || []).some(function (kw) {
                  const kwDigits = kw.replace(/[^0-9]/g, "");
                  if (kwDigits.length >= 5 && kwDigits === kw.replace(/[-.\s]/g, "")) {
                    return addrDigits.includes(kwDigits);
                  }
                  return addrNorm.includes(kw);
                });
              }) || null;
          }
          if (matched) {
            computedBase = Number(matched.fee || 0);
            previewText = "Região detectada: " + matched.label + " · " + deliveryLabel + " " + fmtBrl(computedBase);
            previewClass = "ok";
          } else {
            computedBase = baseDeliveryFee;
            previewText = deliveryLabel + " padrão: " + (computedBase > 0 ? fmtBrl(computedBase) : "Grátis");
          }
        } else if (calcMode === "distance") {
          const raw = deliveryKmEl ? String(deliveryKmEl.value || "").trim().replace(",", ".") : "";
          const km = raw === "" ? Number.NaN : Number.parseFloat(raw);
          if (!Number.isFinite(km) || km < 0) {
            computedBase = 0;
            previewText = "Informe a distância em km acima para calcular automaticamente a taxa de entrega.";
          } else if (deliveryMaxKm > 0 && km > deliveryMaxKm) {
            computedBase = 0;
            blocked = true;
            previewText =
              "Distância de " +
              String(km).replace(".", ",") +
              " km excede o limite máximo de " +
              String(deliveryMaxKm).replace(".", ",") +
              " km. Selecione Retirada no local (sem taxa).";
            previewClass = "warn";
          } else {
            const extraKm = Math.max(0, km - deliveryFreeKm);
            computedBase = Math.round((deliveryBaseFee + extraKm * deliveryPerKm) * 100) / 100;
            previewText =
              "Cálculo automático (" +
              String(km).replace(".", ",") +
              " km): " +
              deliveryLabel +
              " " +
              fmtBrl(computedBase);
            previewClass = "ok";
          }
        }

        const freeReached = computedBase > 0 && freeShipMin > 0 && subtotal >= freeShipMin;
        const fee = freeReached ? 0 : Math.round(Math.max(0, computedBase) * 100) / 100;
        if (freeReached && previewText) {
          previewText += " → Frete Grátis aplicado!";
          previewClass = "ok";
        }
        return { isPickup: false, fee: fee, baseFee: computedBase, freeReached: freeReached, previewText: previewText, previewClass: previewClass, blocked: blocked };
      }

      function recalcCart() {
        syncFulfillmentVisibility();
        let totalQty = 0;
        let subtotal = 0;
        itemEls.forEach(function (card) {
          const basePrice = Number.parseFloat(card.dataset.itemPrice || "0") || 0;
          const qtyInp = card.querySelector("[data-cart-qty]");
          const qty = qtyInp ? Number.parseInt(qtyInp.value || "0", 10) || 0 : 0;
          let addonsUnit = 0;
          card.querySelectorAll("[data-cart-addon]").forEach(function (cb) {
            if (cb.checked) addonsUnit += Number.parseFloat(cb.dataset.addonPrice || "0") || 0;
          });
          if (qty > 0) {
            totalQty += qty;
            subtotal += (basePrice + addonsUnit) * qty;
          }
        });
        subtotal = Math.round(subtotal * 100) / 100;

        let discount = 0;
        if (appliedCoupon && subtotal > 0) {
          discount =
            appliedCoupon.type === "fixed"
              ? Math.min(subtotal, Number(appliedCoupon.value || 0))
              : (subtotal * Number(appliedCoupon.value || 0)) / 100;
          discount = Math.round(Math.max(0, discount) * 100) / 100;
        }

        const deliv = calcLiveDelivery(subtotal);
        const deliveryFee = totalQty === 0 ? 0 : deliv.fee;
        const total = Math.round(Math.max(0, subtotal - discount + deliveryFee) * 100) / 100;

        if (deliveryPreviewEl) {
          if (!deliv.isPickup && deliv.previewText) {
            deliveryPreviewEl.textContent = deliv.previewText;
            deliveryPreviewEl.className = "delivery-calc-preview" + (deliv.previewClass ? " " + deliv.previewClass : "");
            deliveryPreviewEl.hidden = false;
          } else {
            deliveryPreviewEl.hidden = true;
          }
        }

        if (countEl) {
          countEl.textContent = totalQty === 1 ? "1 item selecionado" : totalQty + " itens selecionados";
        }
        if (breakdownEl) {
          if (totalQty === 0) {
            breakdownEl.textContent = "Selecione pelo menos 1 produto acima";
          } else {
            const parts = ["Subtotal " + fmtBrl(subtotal)];
            if (discount > 0) parts.push("Cupom -" + fmtBrl(discount));
            if (deliv.isPickup) {
              parts.push("Retirada: Grátis");
            } else if (deliv.baseFee > 0) {
              parts.push(deliv.freeReached ? deliveryLabel + ": Grátis!" : deliveryLabel + " +" + fmtBrl(deliveryFee));
            }
            breakdownEl.textContent = parts.join(" · ");
          }
        }
        if (totalEl) totalEl.textContent = fmtBrl(total);

        if (hintEl) {
          if (minOrder > 0 && subtotal < minOrder) {
            const diff = Math.max(0, minOrder - subtotal);
            hintEl.textContent = "Pedido mínimo: " + fmtBrl(minOrder) + " (faltam " + fmtBrl(diff) + ")";
            hintEl.className = "muted-small live-cart-hint warn";
            hintEl.hidden = false;
          } else if (deliv.isPickup) {
            hintEl.textContent = "Retirada no local selecionada — nenhuma taxa de entrega será cobrada!";
            hintEl.className = "muted-small live-cart-hint ok";
            hintEl.hidden = false;
          } else if (deliv.blocked) {
            hintEl.textContent = deliv.previewText;
            hintEl.className = "muted-small live-cart-hint warn";
            hintEl.hidden = false;
          } else if (deliv.baseFee > 0 && freeShipMin > 0 && subtotal > 0 && subtotal < freeShipMin) {
            const diffShip = Math.max(0, freeShipMin - subtotal);
            hintEl.textContent = "Faltam " + fmtBrl(diffShip) + " para ganhar Frete Grátis!";
            hintEl.className = "muted-small live-cart-hint";
            hintEl.hidden = false;
          } else if (deliv.freeReached) {
            hintEl.textContent = "Frete Grátis liberado neste pedido!";
            hintEl.className = "muted-small live-cart-hint ok";
            hintEl.hidden = false;
          } else {
            hintEl.hidden = true;
          }
        }

        if (submitBtn) {
          submitBtn.disabled = totalQty === 0 || (minOrder > 0 && subtotal < minOrder) || deliv.blocked;
        }
      }

      async function checkCouponLive() {
        if (!couponInput || !couponUrl) return;
        const raw = couponInput.value.trim().toUpperCase();
        if (!raw) {
          appliedCoupon = null;
          if (couponMsgEl) couponMsgEl.textContent = "";
          recalcCart();
          return;
        }
        try {
          const res = await fetch(couponUrl + "?code=" + encodeURIComponent(raw), { cache: "no-store" });
          if (!res.ok) return;
          const data = await res.json();
          if (data.valid) {
            appliedCoupon = { code: data.code, type: data.type, value: data.value };
          } else {
            appliedCoupon = null;
          }
          if (couponMsgEl) couponMsgEl.textContent = data.message || "";
          recalcCart();
        } catch {
          // Mantém cálculo atual
        }
      }

      const storeSearchEl = orderForm.querySelector("[data-store-search]");
      const storeCatBtns = Array.from(orderForm.querySelectorAll("[data-store-cat]"));
      let activeStoreCat = "all";

      function filterStoreItems() {
        const q = storeSearchEl ? normKey(storeSearchEl.value) : "";
        itemEls.forEach(function (card) {
          const name = normKey(card.dataset.itemName || "");
          const cat = card.dataset.itemCategory || "";
          const catOk = activeStoreCat === "all" || cat === activeStoreCat;
          const qOk = !q || name.includes(q) || normKey(cat).includes(q);
          card.hidden = !(catOk && qOk);
        });
      }

      if (storeSearchEl) storeSearchEl.addEventListener("input", filterStoreItems);
      storeCatBtns.forEach(function (btn) {
        btn.addEventListener("click", function () {
          activeStoreCat = btn.dataset.storeCat || "all";
          storeCatBtns.forEach(function (b) {
            b.classList.toggle("active", b === btn);
          });
          filterStoreItems();
        });
      });

      itemEls.forEach(function (card) {
        const qtyInp = card.querySelector("[data-cart-qty]");
        const disp = card.querySelector("[data-qty-display]");
        const decBtn = card.querySelector("[data-qty-dec]");
        const incBtn = card.querySelector("[data-qty-inc]");
        const maxQty = Number.parseInt(card.dataset.itemMax || "20", 10) || 20;

        function setQty(next) {
          const clamped = Math.max(0, Math.min(maxQty, next));
          if (qtyInp) qtyInp.value = String(clamped);
          if (disp) disp.textContent = String(clamped);
          recalcCart();
        }

        if (qtyInp && qtyInp.tagName === "SELECT") {
          qtyInp.addEventListener("change", recalcCart);
        }
        if (decBtn) {
          decBtn.addEventListener("click", function () {
            const cur = qtyInp ? Number.parseInt(qtyInp.value || "0", 10) || 0 : 0;
            setQty(cur - 1);
          });
        }
        if (incBtn) {
          incBtn.addEventListener("click", function () {
            const cur = qtyInp ? Number.parseInt(qtyInp.value || "0", 10) || 0 : 0;
            setQty(cur + 1);
          });
        }
        card.querySelectorAll("[data-cart-addon]").forEach(function (cb) {
          cb.addEventListener("change", recalcCart);
        });
      });
      fulfillmentRadios.forEach(function (r) {
        r.addEventListener("change", recalcCart);
      });
      if (deliveryZoneEl) deliveryZoneEl.addEventListener("change", recalcCart);
      if (deliveryAddrEl) deliveryAddrEl.addEventListener("input", recalcCart);
      if (deliveryKmEl) deliveryKmEl.addEventListener("input", recalcCart);
      if (couponApplyBtn) couponApplyBtn.addEventListener("click", checkCouponLive);
      if (couponInput) {
        couponInput.addEventListener("change", checkCouponLive);
        if (couponInput.value.trim()) checkCouponLive();
      }
      recalcCart();
    }
    return;
  }

  if (mode === "pix-status" && endpoint) {
    const pendingBox = document.querySelector("[data-pix-pending-box]");
    const paidBox = document.querySelector("[data-pix-paid-box]");
    const titleEl = document.querySelector("[data-receipt-title]");
    const subtitleEl = document.querySelector("[data-receipt-subtitle]");
    const payRowEl = document.querySelector("[data-receipt-payment]");
    const statusRowEl = document.querySelector("[data-receipt-status]");
    const stepperEl = document.querySelector("[data-track-stepper]");
    let doneTracking = false;

    function updateStepper(statusIndex) {
      if (!stepperEl || typeof statusIndex !== "number") return;
      const steps = stepperEl.querySelectorAll("[data-step-index]");
      steps.forEach(function (stepEl) {
        const idx = Number.parseInt(stepEl.dataset.stepIndex || "0", 10);
        const dotEl = stepEl.querySelector(".track-dot");
        stepEl.classList.remove("done", "active", "pending");
        if (idx < statusIndex) {
          stepEl.classList.add("done");
          if (dotEl) dotEl.textContent = "✓";
        } else if (idx === statusIndex) {
          stepEl.classList.add("active");
          if (dotEl) dotEl.textContent = String(idx + 1);
        } else {
          stepEl.classList.add("pending");
          if (dotEl) dotEl.textContent = String(idx + 1);
        }
      });
    }

    async function checkPixStatus() {
      if (doneTracking || document.hidden) return;
      try {
        const res = await fetch(endpoint, { cache: "no-store" });
        if (!res.ok) return;
        const data = await res.json();
        if (data.status && statusRowEl) {
          statusRowEl.innerHTML = "<strong>" + data.status + "</strong>";
        }
        if (typeof data.statusIndex === "number") {
          updateStepper(data.statusIndex);
        }
        if (data.paid) {
          if (pendingBox) pendingBox.hidden = true;
          if (paidBox) paidBox.hidden = false;
          if (titleEl && data.status !== "Concluído") {
            titleEl.textContent = "Pagamento confirmado!";
          }
          if (subtitleEl && data.status === "Em preparo") {
            subtitleEl.textContent = "Seu pagamento foi confirmado e sua encomenda já está em preparo.";
          }
          if (payRowEl) {
            payRowEl.innerHTML = (data.paymentMethodLabel || "Pix") + " · <strong>Pago</strong>";
          }
        }
        if (data.status === "Saiu para entrega" && subtitleEl) {
          subtitleEl.textContent = "Sua encomenda saiu para entrega!";
        } else if (data.status === "Concluído") {
          if (titleEl) titleEl.textContent = "Encomenda concluída!";
          if (subtitleEl) subtitleEl.textContent = "Encomenda entregue e concluída. Obrigado pela preferência!";
          doneTracking = true;
        }
      } catch {
        // Tenta novamente no próximo ciclo
      }
    }

    setInterval(checkPixStatus, 3500);
    document.addEventListener("visibilitychange", function () {
      if (!document.hidden) checkPixStatus();
    });
    return;
  }

  if (!mode || !endpoint) return;

  const tab = body.dataset.liveTab || "";
  const chatToken = body.dataset.liveChatToken || "";
  const sseEndpoint = body.dataset.liveSse || "";
  const callSignalEndpoint = body.dataset.liveCallSignal || "";
  const liveCsrf = body.dataset.liveCsrf || "";
  const liveBase = body.dataset.liveBase || "";
  const baseTitle = document.title;
  const statusFilter = body.dataset.liveStatusFilter || "";
  const searchQuery = body.dataset.liveSearchQuery || "";
  const initialOrdersCount = Number.parseInt(body.dataset.liveOrdersCount || "0", 10) || 0;

  const messagesEl = document.querySelector("[data-chat-messages]");
  const remainingEl = document.querySelector("[data-chat-remaining]");
  const typingEl = document.querySelector("[data-typing-indicator]");
  const presenceEl = document.querySelector("[data-peer-presence]");
  const sidebarEl = document.querySelector("[data-chat-sidebar]");
  const sidebarCountEl = document.querySelector("[data-chat-sidebar-count]");
  const linksListEl = document.querySelector("[data-active-links-list]");
  const linksCountEl = document.querySelector("[data-active-links-count]");
  const ordersListEl = document.querySelector("[data-orders-list]");
  const ordersDashboardWrap = document.querySelector("[data-orders-dashboard-wrap]");
  const ordersFilteredCountEl = document.querySelector("[data-orders-filtered-count]");
  const toastStackEl = document.querySelector("[data-toast-stack]");
  const chatForm = document.querySelector("[data-live-chat-form]");
  const soundToggleBtn = document.querySelector("[data-sound-toggle]");
  const photoFileInput = document.querySelector("[data-photo-file]");
  const photoHiddenInput = document.querySelector("[data-photo-input]");
  const audioHiddenInput = document.querySelector("[data-audio-input]");
  const replyHiddenInput = document.querySelector("[data-reply-input]");
  const replyBarEl = document.querySelector("[data-reply-bar]");
  const replyBarAuthorEl = document.querySelector("[data-reply-bar-author]");
  const replyBarPreviewEl = document.querySelector("[data-reply-bar-preview]");
  const replyClearBtn = document.querySelector("[data-reply-clear]");
  const voiceBtn = document.querySelector("[data-voice-btn]");
  const voiceStatusEl = document.querySelector("[data-voice-status]");
  const voiceLabelEl = document.querySelector("[data-voice-label]");
  const voiceCancelBtn = document.querySelector("[data-voice-cancel]");
  const voiceSendBtn = document.querySelector("[data-voice-send]");
  const photoStatusEl = document.querySelector("[data-photo-status]");
  const photoLabelEl = document.querySelector("[data-photo-label]");
  const photoClearBtn = document.querySelector("[data-photo-clear]");

  let lastMessagesHtml = messagesEl ? messagesEl.innerHTML : "";
  let lastSidebarHtml = sidebarEl ? sidebarEl.innerHTML : "";
  let lastLinksHtml = linksListEl ? linksListEl.innerHTML : "";
  let lastOrdersSignature = null;
  let lastOrdersCountSeen = initialOrdersCount;
  let lastSeenMsgId = null;
  let lastSeenUnread = null;
  let soundEnabled = true;
  let audioCtx = null;
  let ringtoneTimer = null;
  let typingHideTimer = null;
  let inFlight = false;
  let sseConnected = false;
  let lastTypingPingAt = 0;

  function ensureAudioCtx() {
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return null;
    if (!audioCtx) audioCtx = new Ctx();
    if (audioCtx.state === "suspended") audioCtx.resume().catch(function () {});
    return audioCtx;
  }

  // Desbloqueia o áudio no primeiro toque/clique para garantir que o toque da ligação sempre toque alto!
  function unlockAudioOnce() {
    ensureAudioCtx();
    window.removeEventListener("pointerdown", unlockAudioOnce);
    window.removeEventListener("keydown", unlockAudioOnce);
  }
  window.addEventListener("pointerdown", unlockAudioOnce, { passive: true });
  window.addEventListener("keydown", unlockAudioOnce, { passive: true });

  function playNotificationChime() {
    if (!soundEnabled) return;
    try {
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(784, now);
      osc.frequency.setValueAtTime(1046.5, now + 0.065);
      gain.gain.setValueAtTime(0.001, now);
      gain.gain.exponentialRampToValueAtTime(0.065, now + 0.018);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.2);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now);
      osc.stop(now + 0.21);
    } catch {
      // Navegador pode bloquear áudio até a primeira interação
    }
  }

  function playOrderChime() {
    if (!soundEnabled) return;
    try {
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      [587.33, 783.99, 1046.5].forEach(function (freq, idx) {
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        const t0 = now + idx * 0.085;
        osc.type = "triangle";
        osc.frequency.setValueAtTime(freq, t0);
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(0.08, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.24);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.25);
      });
    } catch {}
  }

  function playRingBurst() {
    if (!soundEnabled) return;
    try {
      if (navigator.vibrate) navigator.vibrate([320, 140, 320]);
    } catch {}
    try {
      const ctx = ensureAudioCtx();
      if (!ctx) return;
      const now = ctx.currentTime;
      // Toque estilo WhatsApp (duplo trinado nítido e audível)
      [
        [0.0, 987.77, 1318.51],
        [0.24, 987.77, 1318.51],
        [0.54, 1174.66, 1567.98],
      ].forEach(function (step) {
        const t0 = now + step[0];
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.type = "sine";
        osc.frequency.setValueAtTime(step[1], t0);
        osc.frequency.setValueAtTime(step[2], t0 + 0.09);
        gain.gain.setValueAtTime(0.001, t0);
        gain.gain.exponentialRampToValueAtTime(0.18, t0 + 0.02);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.21);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0);
        osc.stop(t0 + 0.22);
      });
    } catch {}
  }

  function startRingtone() {
    stopRingtone();
    playRingBurst();
    ringtoneTimer = setInterval(playRingBurst, 1750);
  }

  function stopRingtone() {
    if (ringtoneTimer) {
      clearInterval(ringtoneTimer);
      ringtoneTimer = null;
    }
    try {
      if (navigator.vibrate) navigator.vibrate(0);
    } catch {}
  }

  function showToast(title, text, href, kind) {
    if (!toastStackEl) return;
    const toast = document.createElement("div");
    toast.className = "live-toast" + (kind ? " toast-" + kind : "");
    const textWrap = document.createElement("div");
    textWrap.className = "live-toast-body";
    const strong = document.createElement("strong");
    strong.textContent = title || "App Natal";
    const span = document.createElement("span");
    span.textContent = text || "";
    textWrap.appendChild(strong);
    textWrap.appendChild(span);
    toast.appendChild(textWrap);

    if (href) {
      const link = document.createElement("a");
      link.className = "button sm primary";
      link.href = href;
      link.textContent = "Abrir";
      toast.appendChild(link);
    }

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "toast-close";
    closeBtn.textContent = "×";
    closeBtn.setAttribute("aria-label", "Fechar aviso");
    closeBtn.addEventListener("click", function () {
      toast.remove();
    });
    toast.appendChild(closeBtn);
    toastStackEl.appendChild(toast);

    setTimeout(function () {
      if (toast.parentNode) toast.remove();
    }, 6500);
  }

  function updateAppBadges(unreadChats, newOrders) {
    const total = (Number(unreadChats) || 0) + (Number(newOrders) || 0);
    document.title = total > 0 ? "(" + total + ") " + baseTitle : baseTitle;
    try {
      if (total > 0 && navigator.setAppBadge) {
        navigator.setAppBadge(total).catch(function () {});
      } else if (total === 0 && navigator.clearAppBadge) {
        navigator.clearAppBadge().catch(function () {});
      }
    } catch {}
  }

  function setPeerPresence(online, lastSeenText) {
    if (!presenceEl) return;
    if (online) {
      presenceEl.textContent = "● Online agora";
      presenceEl.classList.add("online");
    } else {
      presenceEl.textContent = lastSeenText || (mode === "client-chat" ? "Atendimento" : "Offline");
      presenceEl.classList.remove("online");
    }
  }

  if (soundToggleBtn) {
    soundToggleBtn.addEventListener("click", function () {
      soundEnabled = !soundEnabled;
      soundToggleBtn.setAttribute("aria-pressed", soundEnabled ? "true" : "false");
      soundToggleBtn.textContent = soundEnabled ? "Som: ON" : "Som: OFF";
      if (soundEnabled) playNotificationChime();
    });
  }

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

  function setTypingVisible(isTyping) {
    if (!typingEl) return;
    typingEl.hidden = !isTyping;
  }

  function clearSelectedPhoto() {
    if (photoHiddenInput) photoHiddenInput.value = "";
    if (photoFileInput) photoFileInput.value = "";
    if (photoStatusEl) photoStatusEl.hidden = true;
  }

  // Re-codifica a foto via Canvas local para remover 100% dos metadados EXIF/GPS antes do envio
  function stripMetadataAndEncodePhoto(file) {
    return new Promise(function (resolve, reject) {
      const objUrl = URL.createObjectURL(file);
      const img = new Image();
      img.onload = function () {
        try {
          const maxDim = 1080;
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
          const ctx = canvas.getContext("2d");
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

          let quality = 0.82;
          let dataUrl = canvas.toDataURL("image/jpeg", quality);
          while (dataUrl.length > 500000 && quality > 0.35) {
            quality -= 0.12;
            dataUrl = canvas.toDataURL("image/jpeg", quality);
          }
          URL.revokeObjectURL(objUrl);
          resolve(dataUrl);
        } catch (err) {
          URL.revokeObjectURL(objUrl);
          reject(err);
        }
      };
      img.onerror = function () {
        URL.revokeObjectURL(objUrl);
        reject(new Error("INVALID_IMAGE"));
      };
      img.src = objUrl;
    });
  }

  if (photoFileInput && photoHiddenInput) {
    photoFileInput.addEventListener("change", async function () {
      const file = photoFileInput.files && photoFileInput.files[0];
      if (!file) {
        clearSelectedPhoto();
        return;
      }
      if (photoStatusEl) photoStatusEl.hidden = false;
      if (photoLabelEl) photoLabelEl.textContent = "Removendo metadados e comprimindo foto...";
      try {
        const cleanDataUrl = await stripMetadataAndEncodePhoto(file);
        photoHiddenInput.value = cleanDataUrl;
        const approxKb = Math.round((cleanDataUrl.length * 0.75) / 1024);
        if (photoLabelEl) {
          photoLabelEl.textContent = "Foto pronta (" + approxKb + " KB · metadados removidos)";
        }
      } catch {
        clearSelectedPhoto();
      }
    });
  }

  if (photoClearBtn) {
    photoClearBtn.addEventListener("click", clearSelectedPhoto);
  }

  // Upload de foto de produto com remoção automática de EXIF/GPS (Admin -> Produtos)
  const prodPhotoFiles = Array.from(document.querySelectorAll("[data-prod-photo-file]"));
  prodPhotoFiles.forEach(function (fileInput) {
    fileInput.addEventListener("change", async function () {
      const form = fileInput.closest("form");
      const hiddenInput = form ? form.querySelector("[data-prod-photo-input]") : null;
      const statusSpan = fileInput.parentElement ? fileInput.parentElement.querySelector("[data-prod-photo-status]") : null;
      const file = fileInput.files && fileInput.files[0];
      if (!file || !hiddenInput) {
        if (hiddenInput) hiddenInput.value = "";
        if (statusSpan) statusSpan.textContent = "";
        return;
      }
      if (statusSpan) statusSpan.textContent = "Otimizando foto e removendo EXIF...";
      try {
        const cleanDataUrl = await stripMetadataAndEncodePhoto(file);
        hiddenInput.value = cleanDataUrl;
        const approxKb = Math.round((cleanDataUrl.length * 0.75) / 1024);
        if (statusSpan) statusSpan.textContent = "Foto pronta (" + approxKb + " KB · sem metadados)";
      } catch {
        hiddenInput.value = "";
        if (statusSpan) statusSpan.textContent = "Não foi possível ler esta imagem.";
      }
    });
  });

  // Ativação de Notificações Push na tela bloqueada (Admin -> Configurações)
  const pushCard = document.querySelector("[data-push-card]");
  if (pushCard) {
    const pushBtn = pushCard.querySelector("[data-push-enable]");
    const pushStatusEl = pushCard.querySelector("[data-push-status]");
    const pushGuideEl = pushCard.querySelector("[data-push-guide]");
    const vapidKey = pushCard.dataset.vapidKey || "";
    const subscribeUrl = pushCard.dataset.pushSubscribeUrl || "";
    const pushCsrf = pushCard.dataset.pushCsrf || "";

    function urlBase64ToUint8Array(base64String) {
      const padding = "=".repeat((4 - (base64String.length % 4)) % 4);
      const base64 = (base64String + padding).replace(/-/g, "+").replace(/_/g, "/");
      const rawData = window.atob(base64);
      const outputArray = new Uint8Array(rawData.length);
      for (let i = 0; i < rawData.length; ++i) {
        outputArray[i] = rawData.charCodeAt(i);
      }
      return outputArray;
    }

    if (pushBtn) {
      const supported = "Notification" in window && "serviceWorker" in navigator && "PushManager" in window;
      if (!supported) {
        pushBtn.disabled = true;
        if (pushGuideEl) {
          pushGuideEl.textContent =
            "No iPhone/iPad, instale o App Natal na Tela de Início pelo Safari e abra pelo ícone instalado para ativar notificações Push.";
        }
      } else {
        pushBtn.addEventListener("click", async function () {
          pushBtn.disabled = true;
          try {
            const perm = await Notification.requestPermission();
            if (perm !== "granted") {
              if (pushGuideEl) pushGuideEl.textContent = "Permissão de notificação negada nas configurações do aparelho.";
              pushBtn.disabled = false;
              return;
            }
            const reg = await navigator.serviceWorker.ready;
            let sub = await reg.pushManager.getSubscription();
            if (!sub) {
              sub = await reg.pushManager.subscribe({
                userVisibleOnly: true,
                applicationServerKey: urlBase64ToUint8Array(vapidKey),
              });
            }
            const res = await fetch(subscribeUrl, {
              method: "POST",
              headers: { "Content-Type": "application/json; charset=utf-8" },
              body: JSON.stringify({ csrf: pushCsrf, subscription: sub.toJSON() }),
              cache: "no-store",
            });
            const data = await res.json();
            if (res.ok && data.ok) {
              if (pushStatusEl) pushStatusEl.textContent = (data.count || 1) + " aparelho(s) ativo(s)";
              if (pushGuideEl) {
                pushGuideEl.textContent = "Notificações Push ativadas! Atualize a página para liberar o botão de teste.";
              }
              pushBtn.textContent = "Notificações ativas neste aparelho";
            } else {
              if (pushGuideEl) pushGuideEl.textContent = data.error || "Não foi possível salvar a inscrição Push.";
              pushBtn.disabled = false;
            }
          } catch {
            if (pushGuideEl) pushGuideEl.textContent = "Erro ao ativar Push. Confirme se abriu via HTTPS ou pelo ícone instalado.";
            pushBtn.disabled = false;
          }
        });
      }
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
    if (mode === "admin" && tab !== "chat") {
      if (lastSeenUnread !== null && counts.unreadChats > lastSeenUnread) {
        playNotificationChime();
      }
      lastSeenUnread = counts.unreadChats || 0;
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
    setTypingVisible(false);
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

  // Apagar mensagem individual sem recarregar a página (Admin)
  if (messagesEl && mode === "admin") {
    messagesEl.addEventListener("submit", async function (event) {
      const delForm = event.target.closest("[data-live-del-msg]");
      if (!delForm) return;
      event.preventDefault();
      try {
        const fd = new FormData(delForm);
        const bodyParams = new URLSearchParams();
        for (const [k, v] of fd.entries()) bodyParams.append(k, String(v));
        const res = await fetch(delForm.action, {
          method: "POST",
          headers: {
            "Content-Type": "application/x-www-form-urlencoded; charset=utf-8",
            "X-Live": "1",
          },
          body: bodyParams.toString(),
          cache: "no-store",
        });
        if (res.ok) {
          const data = await res.json();
          if (data.messagesHtml) updateChatMessages(data.messagesHtml, false);
          if (data.sidebarHtml && sidebarEl && data.sidebarHtml !== lastSidebarHtml) {
            sidebarEl.innerHTML = data.sidebarHtml;
            lastSidebarHtml = data.sidebarHtml;
          }
        }
      } catch {
        // Ignora erro temporário
      }
    });
  }

  function clearReplyState() {
    if (replyHiddenInput) replyHiddenInput.value = "";
    if (replyBarEl) replyBarEl.hidden = true;
  }

  if (replyClearBtn) {
    replyClearBtn.addEventListener("click", clearReplyState);
  }

  // Lightbox de foto em tela cheia
  const lightboxEl = document.querySelector("[data-photo-lightbox]");
  const lightboxImgEl = document.querySelector("[data-lightbox-img]");
  const lightboxCloseBtn = document.querySelector("[data-lightbox-close]");
  function closeLightbox() {
    if (lightboxEl) lightboxEl.hidden = true;
    if (lightboxImgEl) lightboxImgEl.src = "";
  }
  if (lightboxCloseBtn) lightboxCloseBtn.addEventListener("click", closeLightbox);
  if (lightboxEl) {
    lightboxEl.addEventListener("click", function (ev) {
      if (ev.target === lightboxEl) closeLightbox();
    });
  }
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape") closeLightbox();
  });

  // Busca ao vivo na lista de conversas (Admin) e dentro das mensagens
  const chatSearchInput = document.querySelector("[data-chat-search]");
  if (chatSearchInput && sidebarEl) {
    chatSearchInput.addEventListener("input", function () {
      const q = chatSearchInput.value.trim().toLowerCase();
      sidebarEl.querySelectorAll("[data-thread-search]").forEach(function (el) {
        const hay = el.dataset.threadSearch || "";
        el.hidden = Boolean(q && !hay.includes(q));
      });
    });
  }

  const msgSearchInput = document.querySelector("[data-msg-search]");
  if (msgSearchInput && messagesEl) {
    msgSearchInput.addEventListener("input", function () {
      const q = msgSearchInput.value.trim().toLowerCase();
      messagesEl.querySelectorAll("[data-msg-search-text]").forEach(function (el) {
        const hay = el.dataset.msgSearchText || "";
        el.hidden = Boolean(q && !hay.includes(q));
      });
    });
  }

  // Barra de emojis rápidos no compositor
  document.querySelectorAll("[data-emoji-insert]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const msgInput = chatForm ? chatForm.querySelector('input[name="message"]') : null;
      if (!msgInput || msgInput.disabled) return;
      msgInput.value = (msgInput.value || "") + (btn.dataset.emojiInsert || "");
      msgInput.focus();
    });
  });

  // Cliques em Responder (↩), Editar (✏️), Foto tela cheia e Reagir com emoji direto nas bolhas do chat
  if (messagesEl) {
    messagesEl.addEventListener("click", async function (event) {
      const photoBtn = event.target.closest("[data-lightbox-src]");
      if (photoBtn && lightboxEl && lightboxImgEl) {
        lightboxImgEl.src = photoBtn.dataset.lightboxSrc || "";
        lightboxEl.hidden = false;
        return;
      }

      const editBtn = event.target.closest("[data-edit-btn]");
      if (editBtn) {
        const currentText = editBtn.dataset.editText || "";
        const nextText = window.prompt("Editar mensagem:", currentText);
        if (nextText === null) return;
        const clean = nextText.trim();
        if (!clean || clean === currentText) return;
        try {
          const params = new URLSearchParams();
          params.append("csrf", editBtn.dataset.editCsrf || "");
          params.append("chat_token", editBtn.dataset.editToken || "");
          params.append("msg_id", editBtn.dataset.editMsg || "");
          params.append("text", clean);
          const res = await fetch(editBtn.dataset.editUrl || "", {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8", "X-Live": "1" },
            body: params.toString(),
            cache: "no-store",
          });
          if (res.ok) {
            const data = await res.json();
            if (data.messagesHtml) updateChatMessages(data.messagesHtml, false);
          }
        } catch {}
        return;
      }

      const replyBtn = event.target.closest("[data-reply-btn]");
      if (replyBtn) {
        if (replyHiddenInput) replyHiddenInput.value = replyBtn.dataset.replyId || "";
        if (replyBarAuthorEl) replyBarAuthorEl.textContent = "Respondendo a " + (replyBtn.dataset.replyAuthor || "Mensagem");
        if (replyBarPreviewEl) replyBarPreviewEl.textContent = replyBtn.dataset.replyPreview || "";
        if (replyBarEl) replyBarEl.hidden = false;
        const msgInput = chatForm ? chatForm.querySelector('input[name="message"]') : null;
        if (msgInput && !msgInput.disabled) msgInput.focus();
        return;
      }

      const reactBtn = event.target.closest("[data-react-btn]");
      if (reactBtn) {
        const reactUrl = reactBtn.dataset.reactUrl || "";
        if (!reactUrl) return;
        try {
          const params = new URLSearchParams();
          params.append("csrf", reactBtn.dataset.reactCsrf || "");
          params.append("chat_token", reactBtn.dataset.reactToken || "");
          params.append("msg_id", reactBtn.dataset.reactMsg || "");
          params.append("emoji", reactBtn.dataset.reactEmoji || "");
          const res = await fetch(reactUrl, {
            method: "POST",
            headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8", "X-Live": "1" },
            body: params.toString(),
            cache: "no-store",
          });
          if (res.ok) {
            const data = await res.json();
            if (data.messagesHtml) updateChatMessages(data.messagesHtml, false);
          }
        } catch {}
      }
    });
  }

  // Envio instantâneo no chat + ping "Digitando..." + áudio estilo WhatsApp + respostas rápidas
  if (chatForm) {
    const input = chatForm.querySelector('input[name="message"]');
    const submitBtn = chatForm.querySelector('button[type="submit"]');
    const typingEndpoint = chatForm.dataset.typingEndpoint || "";
    let sending = false;
    let mediaRecorder = null;
    let audioChunks = [];
    let recStream = null;
    let recTimer = null;
    let recSeconds = 0;
    let sendOnStop = false;

    function stopVoiceCleanup() {
      if (recTimer) {
        clearInterval(recTimer);
        recTimer = null;
      }
      if (recStream) {
        recStream.getTracks().forEach(function (t) {
          t.stop();
        });
        recStream = null;
      }
      mediaRecorder = null;
      audioChunks = [];
      if (voiceStatusEl) voiceStatusEl.hidden = true;
      if (voiceBtn) voiceBtn.classList.remove("recording");
    }

    function fmtRecTime(sec) {
      const m = String(Math.floor(sec / 60)).padStart(2, "0");
      const s = String(sec % 60).padStart(2, "0");
      return m + ":" + s;
    }

    if (voiceBtn && audioHiddenInput) {
      voiceBtn.addEventListener("click", async function () {
        if (mediaRecorder && mediaRecorder.state === "recording") {
          sendOnStop = true;
          mediaRecorder.stop();
          return;
        }
        if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia || typeof MediaRecorder === "undefined") {
          showToast("Áudio indisponível", "Seu navegador não suporta gravação de áudio nesta página.", "", "warn");
          return;
        }
        try {
          recStream = await navigator.mediaDevices.getUserMedia({ audio: true });
          const mimeCandidates = ["audio/webm;codecs=opus", "audio/mp4", "audio/webm", "audio/ogg;codecs=opus"];
          let chosenMime = "";
          for (let i = 0; i < mimeCandidates.length; i++) {
            if (MediaRecorder.isTypeSupported && MediaRecorder.isTypeSupported(mimeCandidates[i])) {
              chosenMime = mimeCandidates[i];
              break;
            }
          }
          mediaRecorder = chosenMime ? new MediaRecorder(recStream, { mimeType: chosenMime }) : new MediaRecorder(recStream);
          audioChunks = [];
          recSeconds = 0;
          sendOnStop = false;

          mediaRecorder.ondataavailable = function (ev) {
            if (ev.data && ev.data.size > 0) audioChunks.push(ev.data);
          };

          mediaRecorder.onstop = function () {
            const shouldSend = sendOnStop;
            const blob = new Blob(audioChunks, { type: (mediaRecorder && mediaRecorder.mimeType) || chosenMime || "audio/webm" });
            stopVoiceCleanup();
            if (!shouldSend || blob.size < 64) return;
            const reader = new FileReader();
            reader.onloadend = function () {
              if (typeof reader.result === "string") {
                audioHiddenInput.value = reader.result;
                submitChatMessage();
              }
            };
            reader.readAsDataURL(blob);
          };

          mediaRecorder.start(250);
          if (voiceBtn) voiceBtn.classList.add("recording");
          if (voiceStatusEl) voiceStatusEl.hidden = false;
          if (voiceLabelEl) voiceLabelEl.textContent = "Gravando áudio... 00:00";
          recTimer = setInterval(function () {
            recSeconds++;
            if (voiceLabelEl) voiceLabelEl.textContent = "Gravando áudio... " + fmtRecTime(recSeconds);
            if (recSeconds >= 35 && mediaRecorder && mediaRecorder.state === "recording") {
              sendOnStop = true;
              mediaRecorder.stop();
            }
          }, 1000);
        } catch {
          stopVoiceCleanup();
          showToast("Microfone bloqueado", "Permita o acesso ao microfone no navegador para enviar áudios.", "", "warn");
        }
      });

      if (voiceCancelBtn) {
        voiceCancelBtn.addEventListener("click", function () {
          sendOnStop = false;
          if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
          else stopVoiceCleanup();
        });
      }

      if (voiceSendBtn) {
        voiceSendBtn.addEventListener("click", function () {
          sendOnStop = true;
          if (mediaRecorder && mediaRecorder.state === "recording") mediaRecorder.stop();
        });
      }
    }

    async function sendTypingPing() {
      if (!typingEndpoint) return;
      const now = Date.now();
      if (now - lastTypingPingAt < 1800) return;
      lastTypingPingAt = now;
      try {
        const params = new URLSearchParams();
        const csrfField = chatForm.querySelector('input[name="csrf"]');
        const tokenField = chatForm.querySelector('input[name="chat_token"]');
        if (csrfField) params.append("csrf", csrfField.value);
        if (tokenField) params.append("chat_token", tokenField.value);
        await fetch(typingEndpoint, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded; charset=utf-8" },
          body: params.toString(),
          cache: "no-store",
        });
      } catch {
        // Silencioso
      }
    }

    if (input) {
      input.addEventListener("input", function () {
        if (input.value.trim().length > 0) {
          sendTypingPing();
        }
      });
    }

    async function submitChatMessage() {
      if (sending || !input) return;
      const text = input.value.trim();
      const hasPhoto = Boolean(photoHiddenInput && photoHiddenInput.value);
      const hasAudio = Boolean(audioHiddenInput && audioHiddenInput.value);
      if (!text && !hasPhoto && !hasAudio) return;

      sending = true;
      if (submitBtn) submitBtn.disabled = true;

      try {
        const formData = new FormData(chatForm);
        const bodyParams = new URLSearchParams();
        for (const [k, v] of formData.entries()) {
          if (v instanceof File) continue;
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
          clearSelectedPhoto();
          if (audioHiddenInput) audioHiddenInput.value = "";
          clearReplyState();
          if (data.lastMsgId) lastSeenMsgId = data.lastMsgId;
          if (data.messagesHtml) {
            updateChatMessages(data.messagesHtml, true);
          }
          if (data.remainingText && remainingEl) {
            remainingEl.textContent = data.remainingText;
          }
          if (data.peerOnline !== undefined) {
            setPeerPresence(Boolean(data.peerOnline));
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
        // Mantém o conteúdo no campo para tentar novamente
      } finally {
        sending = false;
        if (submitBtn) submitBtn.disabled = false;
        if (input && !input.disabled) input.focus();
      }
    }

    chatForm.addEventListener("submit", function (event) {
      event.preventDefault();
      submitChatMessage();
    });

    // Botões de resposta rápida com 1 clique
    const quickButtons = document.querySelectorAll("[data-quick-reply]");
    quickButtons.forEach(function (btn) {
      btn.addEventListener("click", function () {
        if (!input || input.disabled) return;
        input.value = btn.dataset.quickReply || "";
        submitChatMessage();
      });
    });
  }

  function handleIncomingSound(lastMsgId, lastSender, expectedOtherSender) {
    if (!lastMsgId) return;
    if (lastSeenMsgId !== null && lastMsgId !== lastSeenMsgId && lastSender === expectedOtherSender) {
      playNotificationChime();
    }
    lastSeenMsgId = lastMsgId;
  }

  async function pollOnce() {
    if (document.hidden || inFlight) return;
    inFlight = true;
    try {
      let url = endpoint;
      if (mode === "admin") {
        const qs = new URLSearchParams({ tab });
        if (chatToken) qs.set("chat", chatToken);
        if (tab === "encomendas") {
          if (statusFilter) qs.set("status", statusFilter);
          if (searchQuery) qs.set("q", searchQuery);
        }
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
        setTypingVisible(Boolean(data.otherTyping));
        if (data.peerOnline !== undefined) setPeerPresence(Boolean(data.peerOnline), data.peerLastSeen);
        if (data.remainingText && remainingEl) {
          remainingEl.textContent = data.remainingText;
        }
        handleIncomingSound(data.lastMsgId, data.lastSender, "admin");
        if (data.messagesHtml) {
          updateChatMessages(data.messagesHtml, false);
        }
        return;
      }

      if (mode === "admin") {
        updateTabCounts(data.counts);
        updateStats(data.stats);
        if (data.counts && data.stats) {
          updateAppBadges(data.counts.unreadChats || 0, data.stats.newOrders || 0);
        }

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
              setTypingVisible(Boolean(data.chat.otherTyping));
              if (data.chat.peerOnline !== undefined) setPeerPresence(Boolean(data.chat.peerOnline), data.chat.peerLastSeen);
              if (data.chat.remainingText && remainingEl) {
                remainingEl.textContent = data.chat.remainingText;
              }
              handleIncomingSound(data.chat.lastMsgId, data.chat.lastSender, "client");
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
          const currentCount = data.stats ? Number(data.stats.orders || 0) : 0;
          if (currentCount > lastOrdersCountSeen) {
            playNotificationChime();
          }
          lastOrdersCountSeen = currentCount;

          if (ordersFilteredCountEl && data.ordersFilteredCount !== undefined) {
            ordersFilteredCountEl.textContent = String(data.ordersFilteredCount);
          }
          if (data.ordersSignature !== undefined && data.ordersSignature !== lastOrdersSignature) {
            const hasOpenDetail = ordersListEl ? Boolean(ordersListEl.querySelector("details[open]")) : false;
            const activeInside = ordersListEl && document.activeElement && ordersListEl.contains(document.activeElement);
            if (ordersDashboardWrap && data.ordersDashboardHtml !== undefined) {
              ordersDashboardWrap.innerHTML = data.ordersDashboardHtml;
            }
            if (ordersListEl && data.ordersHtml !== undefined && !hasSelectionInside(ordersListEl) && !hasOpenDetail && !activeInside) {
              if (lastOrdersSignature !== null && data.ordersSignature.includes(":Pago")) {
                playNotificationChime();
              }
              ordersListEl.innerHTML = data.ordersHtml;
              lastOrdersSignature = data.ordersSignature;
            } else if (lastOrdersSignature === null) {
              lastOrdersSignature = data.ordersSignature;
            }
          }
        }
      }
    } catch {
      // Ignora oscilações temporárias de rede
    } finally {
      inFlight = false;
    }
  }

  // =========================================================================
  // Ligações de Voz e Vídeo em TELA INTEIRA estilo WhatsApp (WebRTC P2P + SSE)
  // =========================================================================
  const callOverlayEl = document.querySelector("[data-call-overlay]");
  const callMiniBarEl = document.querySelector("[data-call-mini-bar]");
  const callMiniTextEl = document.querySelector("[data-call-mini-text]");
  const callMinimizeBtn = document.querySelector("[data-call-minimize]");
  const callVideoStageEl = document.querySelector("[data-call-video-stage]");
  const callRemoteVideoEl = document.querySelector("[data-call-remote-video]");
  const callLocalVideoEl = document.querySelector("[data-call-local-video]");
  const callRemoteAudioEl = document.querySelector("[data-call-remote-audio]");
  const callCenterStageEl = document.querySelector("[data-call-center-stage]");
  const callAvatarEl = document.querySelector("[data-call-avatar]");
  const callAvatarImgEl = document.querySelector("[data-call-avatar-img]");
  const callTopAvatarEl = document.querySelector("[data-call-top-avatar]");
  const callAvatarRingEl = document.querySelector("[data-call-avatar-ring]");
  const callPeerNameEl = document.querySelector("[data-call-peer-name]");
  const callCenterNameEl = document.querySelector("[data-call-center-name]");
  const callCenterStatusEl = document.querySelector("[data-call-center-status]");
  const callStateEl = document.querySelector("[data-call-state]");
  const callTimerEl = document.querySelector("[data-call-timer]");
  const callIncomingActionsEl = document.querySelector("[data-call-incoming-actions]");
  const callActiveActionsEl = document.querySelector("[data-call-active-actions]");
  const callAcceptBtn = document.querySelector("[data-call-accept]");
  const callRejectBtn = document.querySelector("[data-call-reject]");
  const callMuteBtn = document.querySelector("[data-call-mute]");
  const callCamBtn = document.querySelector("[data-call-cam]");
  const callFlipBtn = document.querySelector("[data-call-flip]");
  const callHangupBtn = document.querySelector("[data-call-hangup]");

  const ICE_CONFIG = {
    iceServers: [
      { urls: ["stun:stun.cloudflare.com:3478", "stun:stun.l.google.com:19302"] },
    ],
  };

  let callPc = null;
  let callLocalStream = null;
  let callActiveToken = "";
  let callPeerDisplay = "Cliente";
  let callTypeActive = "audio";
  let callFacingMode = "user";
  let pendingIncomingOffer = null;
  let pendingRemoteIce = [];
  let callTimerInterval = null;
  let callStartMs = 0;

  async function sendCallSignal(targetRoomToken, payload) {
    if (!callSignalEndpoint || !targetRoomToken) return;
    try {
      await fetch(callSignalEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({
          csrf: liveCsrf,
          chat_token: targetRoomToken,
          ...payload,
        }),
        cache: "no-store",
      });
    } catch {}
  }

  function startCallTimer() {
    stopCallTimer();
    callStartMs = Date.now();
    if (callTimerEl) {
      callTimerEl.textContent = "00:00";
      callTimerEl.hidden = false;
    }
    if (callMinimizeBtn) callMinimizeBtn.hidden = false;
    callTimerInterval = setInterval(function () {
      const elapsed = Math.floor((Date.now() - callStartMs) / 1000);
      const m = String(Math.floor(elapsed / 60)).padStart(2, "0");
      const s = String(elapsed % 60).padStart(2, "0");
      const txt = m + ":" + s;
      if (callTimerEl) callTimerEl.textContent = txt;
      if (callMiniTextEl) callMiniTextEl.textContent = "Voltar à ligação (" + callPeerDisplay + ") · " + txt;
    }, 1000);
  }

  function stopCallTimer() {
    if (callTimerInterval) {
      clearInterval(callTimerInterval);
      callTimerInterval = null;
    }
    if (callTimerEl) callTimerEl.hidden = true;
    if (callMinimizeBtn) callMinimizeBtn.hidden = true;
    if (callMiniBarEl) callMiniBarEl.hidden = true;
  }

  function resetCallUi() {
    stopRingtone();
    stopCallTimer();
    if (callPc) {
      try {
        callPc.onicecandidate = null;
        callPc.ontrack = null;
        callPc.onconnectionstatechange = null;
        callPc.close();
      } catch {}
      callPc = null;
    }
    if (callLocalStream) {
      callLocalStream.getTracks().forEach(function (t) {
        t.stop();
      });
      callLocalStream = null;
    }
    if (callRemoteVideoEl) callRemoteVideoEl.srcObject = null;
    if (callLocalVideoEl) callLocalVideoEl.srcObject = null;
    if (callRemoteAudioEl) callRemoteAudioEl.srcObject = null;
    if (callVideoStageEl) callVideoStageEl.hidden = true;
    if (callCenterStageEl) callCenterStageEl.hidden = false;
    if (callAvatarRingEl) callAvatarRingEl.hidden = false;
    if (callIncomingActionsEl) callIncomingActionsEl.hidden = true;
    if (callActiveActionsEl) callActiveActionsEl.hidden = true;
    if (callOverlayEl) callOverlayEl.hidden = true;
    if (callMiniBarEl) callMiniBarEl.hidden = true;
    if (callMuteBtn) {
      callMuteBtn.textContent = "🎤 Mudo";
      callMuteBtn.setAttribute("aria-pressed", "false");
    }
    if (callCamBtn) {
      callCamBtn.textContent = "📹 Câmera";
      callCamBtn.setAttribute("aria-pressed", "false");
      callCamBtn.hidden = true;
    }
    if (callFlipBtn) callFlipBtn.hidden = true;
    callActiveToken = "";
    pendingIncomingOffer = null;
    pendingRemoteIce = [];
  }

  function setCallAvatarVisual(peerName, avatarUrl) {
    const initial = (peerName || "C").trim().slice(0, 1).toUpperCase() || "C";
    if (callAvatarEl) callAvatarEl.textContent = initial;
    if (avatarUrl) {
      if (callAvatarImgEl) {
        callAvatarImgEl.src = avatarUrl;
        callAvatarImgEl.hidden = false;
      }
      if (callAvatarEl) callAvatarEl.hidden = true;
      if (callTopAvatarEl) {
        callTopAvatarEl.src = avatarUrl;
        callTopAvatarEl.hidden = false;
      }
    } else {
      if (callAvatarImgEl) {
        callAvatarImgEl.src = "";
        callAvatarImgEl.hidden = true;
      }
      if (callAvatarEl) callAvatarEl.hidden = false;
      if (callTopAvatarEl) {
        callTopAvatarEl.src = "";
        callTopAvatarEl.hidden = true;
      }
    }
  }

  function openCallUi(peerName, stateText, isVideo, isIncoming, avatarUrl) {
    if (!callOverlayEl) return;
    callPeerDisplay = peerName || "Cliente";
    callOverlayEl.hidden = false;
    if (callMiniBarEl) callMiniBarEl.hidden = true;
    setCallAvatarVisual(callPeerDisplay, avatarUrl || "");
    if (callPeerNameEl) callPeerNameEl.textContent = callPeerDisplay;
    if (callCenterNameEl) callCenterNameEl.textContent = callPeerDisplay;
    if (callStateEl) callStateEl.textContent = stateText;
    if (callCenterStatusEl) callCenterStatusEl.textContent = stateText;
    if (callIncomingActionsEl) callIncomingActionsEl.hidden = !isIncoming;
    if (callActiveActionsEl) callActiveActionsEl.hidden = isIncoming;
    const showVideoNow = Boolean(isVideo && !isIncoming);
    if (callVideoStageEl) callVideoStageEl.hidden = !showVideoNow;
    if (callCenterStageEl) callCenterStageEl.hidden = showVideoNow;
    if (callAvatarRingEl) callAvatarRingEl.hidden = showVideoNow;
    if (callCamBtn) callCamBtn.hidden = !isVideo;
    if (callFlipBtn) callFlipBtn.hidden = !isVideo;
    if (callMinimizeBtn) callMinimizeBtn.hidden = isIncoming;
  }

  if (callMinimizeBtn) {
    callMinimizeBtn.addEventListener("click", function () {
      if (callOverlayEl) callOverlayEl.hidden = true;
      if (callMiniBarEl) callMiniBarEl.hidden = false;
    });
  }

  if (callMiniBarEl) {
    callMiniBarEl.addEventListener("click", function () {
      if (callOverlayEl) callOverlayEl.hidden = false;
      callMiniBarEl.hidden = true;
    });
  }

  function createPeerConnection(targetToken) {
    const pc = new RTCPeerConnection(ICE_CONFIG);
    pc.onicecandidate = function (ev) {
      if (ev.candidate) {
        sendCallSignal(targetToken, { type: "ice", callType: callTypeActive, candidate: ev.candidate });
      }
    };
    pc.ontrack = function (ev) {
      const stream = ev.streams && ev.streams[0];
      if (!stream) return;
      if (callTypeActive === "video" && callRemoteVideoEl) {
        callRemoteVideoEl.srcObject = stream;
        if (callVideoStageEl) callVideoStageEl.hidden = false;
        if (callCenterStageEl) callCenterStageEl.hidden = true;
        if (callAvatarRingEl) callAvatarRingEl.hidden = true;
      } else if (callRemoteAudioEl) {
        callRemoteAudioEl.srcObject = stream;
      }
    };
    pc.onconnectionstatechange = function () {
      if (!callPc) return;
      const st = pc.connectionState;
      if (st === "connected") {
        stopRingtone();
        const label = callTypeActive === "video" ? "Chamada de vídeo" : "Ligação de voz";
        if (callStateEl) callStateEl.textContent = label;
        if (callCenterStatusEl) callCenterStatusEl.textContent = label;
        startCallTimer();
      } else if (st === "failed" || st === "disconnected" || st === "closed") {
        resetCallUi();
      }
    };
    return pc;
  }

  async function acquireMedia(isVideo) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("NO_MEDIA");
    }
    return await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      video: isVideo ? { facingMode: callFacingMode, width: { ideal: 1280 }, height: { ideal: 720 } } : false,
    });
  }

  async function startOutgoingCall(targetToken, peerName, type, avatarUrl) {
    if (!targetToken || callPc || pendingIncomingOffer) return;
    if (typeof RTCPeerConnection === "undefined") {
      showToast("Navegador sem suporte", "Este navegador não suporta ligações WebRTC.", "", "warn");
      return;
    }
    callActiveToken = targetToken;
    callTypeActive = type === "video" ? "video" : "audio";
    callFacingMode = "user";
    openCallUi(
      peerName,
      callTypeActive === "video" ? "Chamando em vídeo..." : "Chamando por voz...",
      callTypeActive === "video",
      false,
      avatarUrl
    );
    try {
      callLocalStream = await acquireMedia(callTypeActive === "video");
      if (callTypeActive === "video" && callLocalVideoEl) {
        callLocalVideoEl.srcObject = callLocalStream;
      }
      callPc = createPeerConnection(targetToken);
      callLocalStream.getTracks().forEach(function (track) {
        callPc.addTrack(track, callLocalStream);
      });
      const offer = await callPc.createOffer();
      await callPc.setLocalDescription(offer);
      await sendCallSignal(targetToken, { type: "offer", callType: callTypeActive, sdp: offer });
    } catch {
      resetCallUi();
      showToast(
        "Permissão necessária",
        "Permita o uso do microfone" + (type === "video" ? " e câmera" : "") + " no navegador para fazer ligações.",
        "",
        "warn"
      );
    }
  }

  async function acceptIncomingCall() {
    if (!pendingIncomingOffer) return;
    const incoming = pendingIncomingOffer;
    pendingIncomingOffer = null;
    stopRingtone();
    callActiveToken = incoming.roomToken;
    callTypeActive = incoming.callType === "video" ? "video" : "audio";
    openCallUi(incoming.peerName, "Conectando...", callTypeActive === "video", false, incoming.peerAvatarUrl || "");
    try {
      callLocalStream = await acquireMedia(callTypeActive === "video");
      if (callTypeActive === "video" && callLocalVideoEl) {
        callLocalVideoEl.srcObject = callLocalStream;
      }
      callPc = createPeerConnection(callActiveToken);
      callLocalStream.getTracks().forEach(function (track) {
        callPc.addTrack(track, callLocalStream);
      });
      await callPc.setRemoteDescription(new RTCSessionDescription(incoming.sdp));
      for (let i = 0; i < pendingRemoteIce.length; i++) {
        try {
          await callPc.addIceCandidate(new RTCIceCandidate(pendingRemoteIce[i]));
        } catch {}
      }
      pendingRemoteIce = [];
      const answer = await callPc.createAnswer();
      await callPc.setLocalDescription(answer);
      await sendCallSignal(callActiveToken, { type: "answer", callType: callTypeActive, sdp: answer });
    } catch {
      await sendCallSignal(callActiveToken, { type: "reject", callType: callTypeActive });
      resetCallUi();
      showToast("Não foi possível atender", "Verifique a permissão de microfone/câmera no aparelho.", "", "warn");
    }
  }

  async function handleIncomingCallSignal(sig) {
    if (!sig || !sig.type) return;
    if (sig.type === "offer") {
      if (callPc || pendingIncomingOffer) {
        sendCallSignal(sig.roomToken, { type: "busy", callType: sig.callType });
        return;
      }
      pendingIncomingOffer = sig;
      pendingRemoteIce = [];
      callActiveToken = sig.roomToken;
      callTypeActive = sig.callType === "video" ? "video" : "audio";
      openCallUi(
        sig.peerName || "Cliente",
        callTypeActive === "video" ? "📹 Chamada de vídeo recebida" : "📞 Ligação de voz recebida",
        callTypeActive === "video",
        true,
        sig.peerAvatarUrl || ""
      );
      startRingtone();
      return;
    }

    if (sig.type === "answer" && callPc && sig.sdp) {
      try {
        await callPc.setRemoteDescription(new RTCSessionDescription(sig.sdp));
        for (let i = 0; i < pendingRemoteIce.length; i++) {
          try {
            await callPc.addIceCandidate(new RTCIceCandidate(pendingRemoteIce[i]));
          } catch {}
        }
        pendingRemoteIce = [];
        stopRingtone();
        if (callStateEl) callStateEl.textContent = callTypeActive === "video" ? "Em chamada de vídeo" : "Em ligação de voz";
        startCallTimer();
      } catch {}
      return;
    }

    if (sig.type === "ice" && sig.candidate) {
      if (callPc && callPc.remoteDescription) {
        try {
          await callPc.addIceCandidate(new RTCIceCandidate(sig.candidate));
        } catch {}
      } else {
        pendingRemoteIce.push(sig.candidate);
      }
      return;
    }

    if (sig.type === "reject" || sig.type === "busy" || sig.type === "hangup") {
      if (sig.roomToken === callActiveToken || (pendingIncomingOffer && sig.roomToken === pendingIncomingOffer.roomToken)) {
        const reasonText =
          sig.type === "reject" ? "Ligação recusada." : sig.type === "busy" ? "Contato ocupado em outra ligação." : "Ligação encerrada.";
        resetCallUi();
        showToast("Ligação", reasonText, "", "info");
      }
    }
  }

  document.querySelectorAll("[data-call-start]").forEach(function (btn) {
    btn.addEventListener("click", function () {
      const cType = btn.dataset.callStart || "audio";
      const targetTok = btn.dataset.callToken || chatToken;
      const peer = btn.dataset.callPeer || (mode === "client-chat" ? "Atendimento" : "Cliente");
      const avatar = btn.dataset.callAvatar || "";
      startOutgoingCall(targetTok, peer, cType, avatar);
    });
  });

  if (callAcceptBtn) callAcceptBtn.addEventListener("click", acceptIncomingCall);
  if (callRejectBtn) {
    callRejectBtn.addEventListener("click", function () {
      const tok = (pendingIncomingOffer && pendingIncomingOffer.roomToken) || callActiveToken;
      if (tok) sendCallSignal(tok, { type: "reject", callType: callTypeActive });
      resetCallUi();
    });
  }
  if (callHangupBtn) {
    callHangupBtn.addEventListener("click", function () {
      const tok = callActiveToken;
      if (tok) sendCallSignal(tok, { type: "hangup", callType: callTypeActive });
      resetCallUi();
    });
  }
  if (callMuteBtn) {
    callMuteBtn.addEventListener("click", function () {
      if (!callLocalStream) return;
      const tracks = callLocalStream.getAudioTracks();
      if (tracks.length === 0) return;
      const nextEnabled = !tracks[0].enabled;
      tracks.forEach(function (t) {
        t.enabled = nextEnabled;
      });
      callMuteBtn.textContent = nextEnabled ? "🎤 Mudo" : "🔇 Sem som";
      callMuteBtn.setAttribute("aria-pressed", nextEnabled ? "false" : "true");
    });
  }
  if (callCamBtn) {
    callCamBtn.addEventListener("click", function () {
      if (!callLocalStream) return;
      const tracks = callLocalStream.getVideoTracks();
      if (tracks.length === 0) return;
      const nextEnabled = !tracks[0].enabled;
      tracks.forEach(function (t) {
        t.enabled = nextEnabled;
      });
      callCamBtn.textContent = nextEnabled ? "📹 Câmera" : "🚫 Câmera off";
      callCamBtn.setAttribute("aria-pressed", nextEnabled ? "false" : "true");
    });
  }
  if (callFlipBtn) {
    callFlipBtn.addEventListener("click", async function () {
      if (!callPc || !callLocalStream || callTypeActive !== "video") return;
      callFacingMode = callFacingMode === "user" ? "environment" : "user";
      try {
        const newStream = await navigator.mediaDevices.getUserMedia({
          video: { facingMode: callFacingMode },
          audio: false,
        });
        const newTrack = newStream.getVideoTracks()[0];
        if (!newTrack) return;
        const sender = callPc.getSenders().find(function (s) {
          return s.track && s.track.kind === "video";
        });
        if (sender) await sender.replaceTrack(newTrack);
        callLocalStream.getVideoTracks().forEach(function (oldT) {
          oldT.stop();
          callLocalStream.removeTrack(oldT);
        });
        callLocalStream.addTrack(newTrack);
        if (callLocalVideoEl) callLocalVideoEl.srcObject = callLocalStream;
      } catch {}
    });
  }

  // =========================================================================
  // Stream SSE em tempo real (<20ms) + fallback inteligente
  // =========================================================================
  function startSseStream() {
    if (!sseEndpoint || typeof EventSource === "undefined") return;
    let es = null;
    try {
      es = new EventSource(sseEndpoint);
    } catch {
      return;
    }

    es.onopen = function () {
      sseConnected = true;
    };

    es.onerror = function () {
      sseConnected = false;
    };

    es.addEventListener("chat_update", function () {
      pollOnce();
    });

    es.addEventListener("chat_message", function (ev) {
      pollOnce();
      try {
        const d = JSON.parse(ev.data || "{}");
        if (mode === "admin" && (tab !== "chat" || (d.roomToken && d.roomToken !== chatToken))) {
          playNotificationChime();
          const href = liveBase && d.roomToken ? liveBase + "/chat/" + d.roomToken : liveBase ? liveBase + "/chat" : "";
          showToast(d.title || "Nova mensagem", d.body || "", href, "chat");
        }
      } catch {}
    });

    es.addEventListener("typing", function (ev) {
      try {
        const d = JSON.parse(ev.data || "{}");
        if (mode === "admin" && d.roomToken && d.roomToken !== chatToken) return;
        setTypingVisible(true);
        if (typingHideTimer) clearTimeout(typingHideTimer);
        typingHideTimer = setTimeout(function () {
          setTypingVisible(false);
        }, 3200);
      } catch {}
    });

    es.addEventListener("presence", function (ev) {
      try {
        const d = JSON.parse(ev.data || "{}");
        if (mode === "admin" && d.roomToken && d.roomToken !== chatToken) return;
        setPeerPresence(Boolean(d.online));
      } catch {}
    });

    es.addEventListener("new_order", function (ev) {
      pollOnce();
      playOrderChime();
      try {
        const d = JSON.parse(ev.data || "{}");
        showToast(d.title || "Nova encomenda!", d.body || "", liveBase ? liveBase + "/encomendas" : "", "order");
      } catch {}
    });

    es.addEventListener("pix_paid", function (ev) {
      pollOnce();
      playOrderChime();
      try {
        const d = JSON.parse(ev.data || "{}");
        showToast(d.title || "Pix confirmado!", d.body || "", liveBase ? liveBase + "/encomendas" : "", "ok");
      } catch {}
    });

    es.addEventListener("call", function (ev) {
      try {
        const sig = JSON.parse(ev.data || "{}");
        handleIncomingCallSignal(sig);
      } catch {}
    });

    es.addEventListener("expired", function () {
      if (mode === "client-chat") {
        renderExpiredChatNotice();
        try {
          es.close();
        } catch {}
      }
    });
  }

  scrollChatToBottom(true);
  startSseStream();

  // Polling de respaldo: quando SSE está ativo só faz sync leve a cada 10s; se SSE cair, sincroniza a cada 2s
  setInterval(function () {
    if (!sseConnected) pollOnce();
  }, 2000);
  setInterval(function () {
    if (sseConnected) pollOnce();
  }, 10000);
  document.addEventListener("visibilitychange", function () {
    if (!document.hidden) pollOnce();
  });
})();
