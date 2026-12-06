import { formatPhone } from "../../lib/formatPhone";
import { useRef, useState } from "react";
import { api, type ShippingBoxStock } from "../../lib/api-client";
import type { AdminOrder } from "../../hooks/useAdminOrders";
import Loader from "../Loader";

const STATUS_DEFS = [
  { key: "PENDING", label: "Payée" },
  { key: "PRINTING", label: "En impression" },
  { key: "READY", label: "Expédié / Prêt" },
  { key: "DELIVERED", label: "Livré" },
];

// Real incident: the Stripe webhook can fail to record a real payment (see
// webhooks/stripe.ts), leaving an order stuck in AWAITING_PAYMENT with no
// normal way to advance it — statusOptions below doesn't even show chips
// for that status at all. Scoped to ONLY that one transition on purpose
// (not PENDING/PRINTING/READY too) — those already have working, visible
// status chips with no known bug, so an extra "force" button next to them
// would just be redundant clutter, not a real safety net for anything.
const EMERGENCY_NEXT: Record<string, string> = {
  AWAITING_PAYMENT: "PENDING",
};

// Requested: picking the right one out of 4 status chips (which let you
// jump to ANY of them, including skipping steps — nothing actually stops
// clicking straight from "Payée" to "Livré") wasn't a clear, guided
// workflow. A dedicated "Suivant" button computing the actual next step and
// going through the exact same setOrderStatus() as the chips (so it still
// respects tracking_number_required etc. — unlike EMERGENCY_NEXT above,
// this is not a bypass) sits alongside them rather than replacing them, so
// the chips remain available for the rare case of jumping/correcting.
const NORMAL_NEXT: Record<string, string> = {
  PENDING: "PRINTING",
  PRINTING: "READY",
  READY: "DELIVERED",
};

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString("fr-FR", { day: "2-digit", month: "short", year: "numeric" });
}

// Ported from Admin.dc.html's per-order renderVals() mapping + template —
// one order's full card: status chips, file downloads, shipping/pickup
// details, label purchase, tracking number. Kept as a single component
// (not split further) since the original's own structure is already one
// cohesive unit per order, not several independently-reusable pieces.
export default function OrderCard({ order, onChanged, boxStock }: { order: AdminOrder; onChanged: () => void; boxStock?: ShippingBoxStock[] }) {
  const [labelBusy, setLabelBusy] = useState(false);
  const [trackingBusy, setTrackingBusy] = useState(false);
  const [deleteBusy, setDeleteBusy] = useState(false);
  const [invoiceUploadBusy, setInvoiceUploadBusy] = useState(false);
  const [invoiceGenerateBusy, setInvoiceGenerateBusy] = useState(false);
  // Covers both the chips and the Forcer/Suivant button — a real bug this
  // session: force-paying several orders in quick succession (or spamming
  // one click while a request is in flight) could pile up concurrent
  // invoice-generation subprocesses and make them all time out. Disabling
  // the whole status-change surface while one request is in flight doesn't
  // fix that root cause on its own (already fixed separately, see
  // invoicePdfSubprocess.ts), but it does stop an admin from ever being able
  // to trigger the pile-up by spam-clicking in the first place.
  const [statusBusy, setStatusBusy] = useState(false);
  const [trackingDraft, setTrackingDraft] = useState(order.trackingNumber || "");
  const invoiceFileInputRef = useRef<HTMLInputElement>(null);

  const needsAcceptance = order.status === "EXPERTISE";
  const isAwaitingPayment = order.status === "AWAITING_PAYMENT";
  const isRejected = order.status === "REJECTED";
  // A paid order (anything past AWAITING_PAYMENT/EXPERTISE/REJECTED) should
  // always end up with an invoice — normally automatic (the webhook, or
  // "Forcer → Payée"'s own auto-generation, see invoiceGenerator.ts), but
  // either can still fail (a transient error, unexpected order data). Without
  // a manual fallback here, that specific order would be stuck with no
  // invoice and no way to fix it short of a direct DB/storage edit.
  const needsInvoiceFallback = !order.hasInvoice && !["EXPERTISE", "AWAITING_PAYMENT", "REJECTED"].includes(order.status);
  // Files are auto-purged from storage the moment an order reaches
  // DELIVERED (see purgeOrderFiles, orderTracking.ts) — hidden here too
  // rather than showing a card full of "Fichier supprimé" rows for every
  // past order forever. Same reasoning/pattern as showPrintSpecs above.
  const hasFiles = order.status !== "DELIVERED" && order.items.some((i) => i.fileName);
  // Useful for the workshop while actually printing the parts (picking
  // material/quality/infill/color on the printer) — no longer needed once
  // shipped/delivered, per explicit request, so hidden past that point
  // rather than cluttering the card for every order forever.
  const showPrintSpecs = !["READY", "DELIVERED"].includes(order.status);
  // A small-order-fee line (see computePrice/pricing.ts) is a real
  // OrderItem row but not an actual printed part — confirmed live on a real
  // order: its material/quality/color snapshots are all empty strings,
  // which rendered as an empty, confusing row here before this filter.
  const printableItems = order.items.filter((i) => i.qualitySnapshot);
  const canBuyLabel = order.status === "PRINTING" && order.canBuyLabel && !order.shippingLabelUrl;
  const parcels = order.shippingParcels;
  const hasLabel = !!order.shippingLabelUrl;

  // Impression de l'étiquette 100×150 : le PDF Boxtal est chargé dans un iframe caché
  // (format 100×150 déjà défini par le PDF), puis print() ouvre la boîte d'impression du PC.
  // Repli : si l'impression directe échoue, on ouvre le PDF dans un onglet.
  const printLabel = () => {
    const url = api.adminOrderLabelInlineUrl(order.id);
    const frame = document.createElement("iframe");
    frame.setAttribute("aria-hidden", "true");
    frame.title = `Étiquette ${order.ref}`;
    frame.style.cssText = "position:fixed;right:0;bottom:0;width:0;height:0;border:0;visibility:hidden";
    const cleanup = () => window.setTimeout(() => frame.remove(), 60000);
    frame.onload = () => {
      try {
        frame.contentWindow?.focus();
        frame.contentWindow?.print();
      } catch {
        window.open(url, "_blank", "noopener");
      }
      cleanup();
    };
    frame.src = url;
    document.body.appendChild(frame);
  };
  const labelPending = !!order.boxtalOrderRef && !order.shippingLabelUrl;
  const isPickup = order.shippingMode === "PICKUP" && order.status !== "DELIVERED";
  const hasShipping = !!order.shippingMode && order.shippingMode !== "PICKUP" && order.status !== "DELIVERED";
  const hasParcelDims = !!order.shippingParcelLengthCm && !!order.shippingParcelWidthCm && !!order.shippingParcelHeightCm;
  const hasRelayPoint = order.shippingMode === "RELAY" && !!order.relayPointName;
  const showTracking = !!order.shippingMode && order.shippingMode !== "PICKUP" && ["PRINTING", "READY"].includes(order.status);
  const hasTrackingNumber = !!order.trackingNumber;
  const noTrackingNumber = order.status === "PRINTING" && !order.trackingNumber;
  const canCheckTracking = !!order.boxtalOrderRef;
  const statusOptions = ["PENDING", "PRINTING", "READY", "DELIVERED"].includes(order.status) ? STATUS_DEFS : [];
  // One button, not two: same slot, same computed "next" step either way —
  // just the AWAITING_PAYMENT case needs the force+confirm treatment
  // (EMERGENCY_NEXT), everything else advances normally through the exact
  // same setOrderStatus() the chips use (NORMAL_NEXT), guards and all.
  const emergencyNextStatus = EMERGENCY_NEXT[order.status];
  const nextStatus = emergencyNextStatus ?? NORMAL_NEXT[order.status];
  const nextLabel = nextStatus ? (STATUS_DEFS.find((d) => d.key === nextStatus)?.label ?? nextStatus) : "";

  async function advanceStatus() {
    if (!nextStatus || statusBusy) return;
    if (emergencyNextStatus) {
      if (
        !window.confirm(
          `Forcer cette commande à l'étape "${nextLabel}" sans passer par les vérifications normales (paiement confirmé, numéro de suivi) ?\n\nÀ utiliser uniquement en cas de bug confirmé (ex: le webhook Stripe n'a pas marché malgré un paiement réel) — vérifiez d'abord vous-même que c'est bien le cas.`,
        )
      )
        return;
      setStatusBusy(true);
      await api.adminUpdateOrderStatus(order.id, nextStatus, true);
      setStatusBusy(false);
      onChanged();
      return;
    }
    await setOrderStatus(nextStatus);
  }

  async function setOrderStatus(status: string) {
    if (statusBusy) return;
    setStatusBusy(true);
    const res = await api.adminUpdateOrderStatus(order.id, status);
    setStatusBusy(false);
    if (!res.ok) {
      const messages: Record<string, string> = {
        tracking_number_required: "Ajoutez d'abord un numéro de suivi avant de passer cette commande à l'étape Expédié.",
        order_already_delivered: "Cette commande est déjà marquée livrée — impossible de revenir en arrière.",
      };
      const errKey = (res.data as { error?: string } | null)?.error;
      if (errKey && messages[errKey]) window.alert(messages[errKey]);
      return;
    }
    onChanged();
  }

  async function generateInvoice() {
    if (invoiceGenerateBusy) return;
    setInvoiceGenerateBusy(true);
    const res = await api.adminGenerateOrderInvoice(order.id);
    setInvoiceGenerateBusy(false);
    if (res.ok) onChanged();
    else {
      const data = res.data as { error?: string; reason?: string } | null;
      window.alert(data?.reason ? `Échec de la génération : ${data.reason}` : "Échec de la génération de la facture.");
    }
  }

  async function acceptOrder() {
    await api.adminAcceptOrder(order.id);
    onChanged();
  }
  async function rejectOrder() {
    await api.adminRejectOrder(order.id);
    onChanged();
  }
  async function deleteFile(itemId: string) {
    const res = await api.adminDeleteOrderFile(order.id, itemId);
    if (res.ok) onChanged();
  }
  async function buyShippingLabel() {
    if (labelBusy) return;
    if (!window.confirm("Ceci achète réellement une étiquette d'expédition auprès de Boxtal (facturé au compte). Confirmer ?")) return;
    setLabelBusy(true);
    const res = await api.adminBuyShippingLabel(order.id);
    setLabelBusy(false);
    if (!res.ok) {
      const messages: Record<string, string> = {
        label_already_purchased: "Une étiquette a déjà été achetée pour cette commande.",
        missing_shipping_info: "Informations de livraison incomplètes pour cette commande.",
        missing_relay_point: "Aucun point relais enregistré pour cette commande.",
        boxtal_not_configured: "Boxtal non configuré côté serveur.",
      };
      const data = res.data as { error?: string; reason?: string } | null;
      const msg = data?.error === "boxtal_order_failed" ? "Échec de l'achat auprès de Boxtal : " + (data.reason || "raison inconnue") : (data?.error && messages[data.error]) || "Échec de l'achat de l'étiquette.";
      window.alert(msg);
      return;
    }
    onChanged();
  }
  async function checkShippingLabel() {
    if (labelBusy) return;
    setLabelBusy(true);
    const res = await api.adminCheckShippingLabel(order.id);
    setLabelBusy(false);
    const data = res.data as { autoDelivered?: boolean; shippingLabelUrl?: string; trackingNumber?: string } | null;
    if (res.ok && data?.autoDelivered) {
      onChanged();
      window.alert('Boxtal indique cette commande comme livrée — passée automatiquement à "Livré".');
    } else if (res.ok && data && (data.shippingLabelUrl || data.trackingNumber)) {
      onChanged();
    } else if (res.ok) {
      window.alert("Rien de nouveau chez Boxtal pour l'instant, réessayez plus tard.");
    } else {
      window.alert("Échec de la vérification du statut auprès de Boxtal.");
    }
  }
  async function saveTrackingNumber() {
    const draft = trackingDraft.trim();
    if (!draft || trackingBusy) return;
    setTrackingBusy(true);
    const res = await api.adminSetTrackingNumber(order.id, draft);
    setTrackingBusy(false);
    if (res.ok) onChanged();
    else window.alert("Échec de l'enregistrement du numéro de suivi.");
  }
  async function deleteOrder() {
    if (deleteBusy) return;
    if (
      !window.confirm(
        `Supprimer définitivement la commande ${order.ref} ? Action irréversible.${
          order.hasInvoice ? "\n\nUne facture existe pour cette commande — seul l'enregistrement sera supprimé, pas le PDF déjà généré." : ""
        }`,
      )
    )
      return;
    setDeleteBusy(true);
    const res = await api.adminDeleteOrder(order.id);
    setDeleteBusy(false);
    if (res.ok) onChanged();
    else window.alert("Échec de la suppression de la commande.");
  }
  async function uploadInvoice(file: File) {
    if (invoiceUploadBusy) return;
    setInvoiceUploadBusy(true);
    const res = await api.adminUploadOrderInvoice(order.id, file);
    setInvoiceUploadBusy(false);
    if (invoiceFileInputRef.current) invoiceFileInputRef.current.value = "";
    if (res.ok) onChanged();
    else {
      const errKey = (res.data as { error?: string } | null)?.error;
      const messages: Record<string, string> = {
        invalid_file_type: "Le fichier doit être un PDF.",
        file_too_large: "Fichier trop volumineux (10 Mo max).",
        invoice_already_exists: "Cette commande a déjà une facture.",
      };
      window.alert((errKey && messages[errKey]) || "Échec de l'envoi de la facture.");
    }
  }

  return (
    <div className="order-card">
      <div className="order-head">
        <div>
          {/* Email + n° client now shown once per group in OrdersTab.tsx's
              client-group-header, not repeated on every order card. */}
          <div className="order-title">{order.ref}</div>
          <div className="order-desc">
            {order.items.map((i) => `${i.nameSnapshot} · ${i.materialSnapshot} · x${i.qty}`).join(" + ")} · reçu le {fmtDate(order.createdAt)}
          </div>
        </div>
        <div className="order-head-right">
          <span className="order-price">{(order.totalCents / 100).toFixed(2)} €</span>
          <span onClick={deleteOrder} className="btn-close" title="Supprimer cette commande">
            <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M18 6 6 18" />
              <path d="m6 6 12 12" />
            </svg>
          </span>
        </div>
      </div>

      <div className="order-status-row">
        <div className="status-chips">
          {statusOptions.map((def) => {
            const active = order.status === def.key;
            const locked = order.status === "DELIVERED";
            const blockedByTracking = def.key === "READY" && !!order.shippingMode && order.shippingMode !== "PICKUP" && !order.trackingNumber;
            const dim = locked || blockedByTracking || statusBusy;
            return (
              <span
                key={def.key}
                onClick={statusBusy ? undefined : () => setOrderStatus(def.key)}
                className={`status-chip${active ? " active" : ""}${dim ? " dim" : ""}`}
              >
                {def.label}
              </span>
            );
          })}
          {isAwaitingPayment && <span className="hint-text">En attente de paiement du client</span>}
          {isRejected && <span className="hint-text rejected">Refusée — suppression automatique sous 72h</span>}
        </div>
        {needsAcceptance && (
          <div style={{ display: "flex", gap: "8px" }}>
            <span onClick={acceptOrder} className="btn-accept">
              Accepter
            </span>
            <span onClick={rejectOrder} className="btn-reject">
              Refuser
            </span>
          </div>
        )}
        {!needsAcceptance && nextStatus && (
          <span onClick={statusBusy ? undefined : advanceStatus} className={`${emergencyNextStatus ? "btn-emergency" : "btn-next"}${statusBusy ? " is-busy" : ""}`}>
            {statusBusy ? (
              <Loader size={12} />
            ) : (
              <>
                {emergencyNextStatus ? "🚨 Forcer" : "Suivant"} → {nextLabel}
              </>
            )}
          </span>
        )}
      </div>

      {order.hasInvoice && (
        <div className="order-section">
          <a href={api.adminOrderInvoiceDownloadUrl(order.id)} target="_blank" rel="noreferrer" className="btn-label">
            Télécharger la facture
          </a>
        </div>
      )}

      {needsInvoiceFallback && (
        <div className="order-section">
          <span className="hint-text" style={{ display: "block", marginBottom: "6px" }}>⚠ Aucune facture pour cette commande</span>
          <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
            <span onClick={invoiceGenerateBusy ? undefined : generateInvoice} className={`btn-emergency${invoiceGenerateBusy ? " is-busy" : ""}`}>
              {invoiceGenerateBusy ? <Loader size={12} /> : "Générez la facture"}
            </span>
            <span onClick={() => invoiceFileInputRef.current?.click()} className="btn-emergency">
              {invoiceUploadBusy ? <Loader size={12} /> : "Uploader une facture (PDF)"}
            </span>
          </div>
          {/* display:none can silently break programmatic .click() on a file
              input in some browsers (confirmed live) — visually hidden via
              near-zero size + clipping instead, same standard pattern as a
              "sr-only" utility class, keeps the element genuinely clickable. */}
          <input
            ref={invoiceFileInputRef}
            type="file"
            accept="application/pdf"
            style={{ position: "absolute", width: "1px", height: "1px", padding: 0, margin: "-1px", overflow: "hidden", clip: "rect(0,0,0,0)", border: 0 }}
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) uploadInvoice(file);
            }}
          />
        </div>
      )}

      {showPrintSpecs && printableItems.length > 0 && (
        <div className="order-section">
          <div className="section-label">Réglages d'impression</div>
          {printableItems.map((i) => (
            <div key={i.id} className="section-text">
              {i.nameSnapshot} · {i.materialSnapshot} · {i.layerHeightMm !== null ? `${i.layerHeightMm.toFixed(2).replace(".", ",")}mm` : i.qualitySnapshot} · {i.infillSnapshot}% remplissage · {i.scaleSnapshot != null ? `échelle ${Math.round(i.scaleSnapshot * 10000) / 100} %` : "échelle inconnue"} ·{" "}
              <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <span
                  style={{
                    display: "inline-block",
                    width: "10px",
                    height: "10px",
                    borderRadius: "50%",
                    background: i.colorHexSnapshot,
                    border: "1px solid rgba(255,255,255,.3)",
                  }}
                />
                {i.colorNameSnapshot}
              </span>{" "}
              · x{i.qty}
            </div>
          ))}
        </div>
      )}

      {hasFiles && (
        <div className="order-section">
          {order.items
            .filter((i) => i.fileName)
            .map((file) => (
              <div key={file.id} className="file-row">
                <span className="file-label">{file.fileName}</span>
                <div style={{ display: "flex", gap: "6px", flex: "none" }}>
                  {file.fileAvailable ? (
                    <>
                      <a href={api.adminOrderFileUrl(order.id, file.id)} className="btn-outline">
                        Télécharger
                      </a>
                      <span onClick={() => deleteFile(file.id)} className="btn-delete">
                        Supprimer
                      </span>
                    </>
                  ) : (
                    <span className="file-gone">Fichier supprimé</span>
                  )}
                </div>
              </div>
            ))}
        </div>
      )}

      {isPickup && (
        <div className="order-section">
          <div className="section-label">Retrait à l'atelier</div>
          <div className="section-text">
            {order.recipientName} · {formatPhone(order.recipientPhone)}
          </div>
        </div>
      )}

      {hasShipping && (
        <div className="order-section">
          <div className="section-label">Livraison — {order.shippingLabel}</div>
          <div className="section-text">
            {order.recipientName} · {formatPhone(order.recipientPhone)}
            <br />
            {order.recipientAddress}, {order.recipientZipcode} {order.recipientCity}, {order.recipientCountry}
          </div>
          {hasRelayPoint && (
            <div className="section-text" style={{ color: "rgba(255,255,255,.6)", marginTop: "4px" }}>
              Point relais : {order.relayPointName} — {order.relayPointAddress}, {order.relayPointZipcode} {order.relayPointCity}
            </div>
          )}
          {parcels && parcels.length > 0 ? (
            <div className="parcel-block">
              <div className="parcel-block-title">
                {parcels.length} colis
              </div>
              {parcels.map((p, i) => {
                const box = boxStock?.find((b) => b.code === p.box);
                const outOfStock = !!box && box.qty <= 0;
                return (
                  <div key={i} className="parcel-item">
                    <div className="parcel-item-head">
                      Colis {i + 1} — Carton {p.box} {p.outerCm.join("×")} cm, format maximum
                    </div>
                    <div className="parcel-item-pieces">{p.pieces.join(", ")}</div>
                    <div className="parcel-item-weight">Poids estimé : {(p.weightG / 1000).toFixed(1)} kg</div>
                    {outOfStock && box && (
                      <a className="parcel-buy-link" href={box.karton.url} target="_blank" rel="noopener noreferrer">
                        Stock à 0 : acheter ce carton
                      </a>
                    )}
                  </div>
                );
              })}
              <div className="parcel-note">Format maximum : un carton plus petit convient si les pièces y rentrent.</div>
            </div>
          ) : (
            hasParcelDims && (
              <div className="parcel-dims">
                Carton : {order.shippingParcelLengthCm} × {order.shippingParcelWidthCm} × {order.shippingParcelHeightCm} cm
                {order.shippingWeightG ? ` · ${(order.shippingWeightG / 1000).toFixed(2)} kg` : ""}
              </div>
            )
          )}
        </div>
      )}

      {canBuyLabel && (
        <div className="order-section">
          <span onClick={buyShippingLabel} className="btn-outline">
            {labelBusy ? "Achat en cours…" : "Créer l'étiquette"}
          </span>
        </div>
      )}

      {order.labelManualAt && (
        <div className="order-section">
          <span className="hint-text">
            Étiquette faite à la main{order.trackingNumber ? ` · suivi ${order.trackingNumber}` : ""}
          </span>
        </div>
      )}

      {hasLabel && (
        <div className="order-section">
          <a href={api.adminOrderLabelDownloadUrl(order.id)} target="_blank" rel="noreferrer" className="btn-label">
            Télécharger l'étiquette
          </a>{" "}
          <button type="button" className="btn-label" onClick={printLabel} title={`Imprimer l'étiquette ${order.ref} (100×150 mm)`}>
            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><path d="M7 9V3.5h10V9" /><path d="M7 17.5H5a1.5 1.5 0 0 1-1.5-1.5v-5A1.5 1.5 0 0 1 5 9.5h14a1.5 1.5 0 0 1 1.5 1.5v5a1.5 1.5 0 0 1-1.5 1.5h-2" /><rect x="7" y="14" width="10" height="6.5" rx="1" /></svg>
            Imprimer l'étiquette · {order.ref}
          </button>
        </div>
      )}

      {labelPending && (
        <div className="order-section" style={{ display: "flex", alignItems: "center", gap: "10px" }}>
          <span className="hint-text">Étiquette en cours de génération…</span>
          <span onClick={checkShippingLabel} className="btn-outline">
            {labelBusy ? "Vérification…" : "Vérifier"}
          </span>
        </div>
      )}

      {showTracking && (
        <div className="order-section" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {hasTrackingNumber && <span className="tracking-number">Suivi : {order.trackingNumber}</span>}
          {noTrackingNumber && (
            <>
              <input value={trackingDraft} onChange={(e) => setTrackingDraft(e.target.value)} type="text" placeholder="Numéro de suivi" className="tracking-input" />
              <span onClick={saveTrackingNumber} className="btn-outline">
                {trackingBusy ? "…" : "Enregistrer"}
              </span>
            </>
          )}
          {canCheckTracking && (
            <span onClick={checkShippingLabel} className="btn-outline muted">
              {labelBusy ? "Vérification en cours…" : "Vérifier auprès de Boxtal"}
            </span>
          )}
        </div>
      )}
    </div>
  );
}
