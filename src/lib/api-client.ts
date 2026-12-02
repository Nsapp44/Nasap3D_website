// Shared front-end client for the API — now the same Astro SSR app as the
// front-end itself (src/pages/api/), not a separate backend process.
// Same-origin as of the SSR migration: every call below is a relative
// /api/... path, no cross-origin request, no CORS layer needed for the
// site's own front-end. Auth is a single httpOnly session cookie, never a
// token in JS, so every call sends credentials.

export interface ApiResult<T = unknown> {
  ok: boolean;
  status: number;
  data: T | null;
}

// Forme de GET /api/admin/shipping-boxes (BoxDef + stock saisi à la main).
export interface ShippingBoxStock {
  code: string;
  label: string;
  innerMm: [number, number, number];
  outerCm: [number, number, number];
  maxWeightG: number;
  relayOk: boolean;
  lockerOk: boolean;
  karton: { article: string; url: string; flute: "simple" | "double" };
  qty: number;
}

declare global {
  interface Window {
    NASAP3D_API_BASE?: string;
  }
}

// Kept as a function (not a plain constant) so window.NASAP3D_API_BASE can
// still override it — used for local diagnostic scripts that point a page
// at a different running instance without editing this file (see this
// session's hCaptcha-dev-bypass testing pattern).
export function apiBase(): string {
  if (typeof window !== "undefined" && window.NASAP3D_API_BASE) return window.NASAP3D_API_BASE;
  return "/api";
}

async function request<T = unknown>(method: string, path: string, body?: unknown): Promise<ApiResult<T>> {
  let res: Response;
  try {
    res = await fetch(apiBase() + path, {
      method,
      credentials: "include",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    return { ok: false, status: 0, data: null };
  }
  let data: T | null = null;
  try {
    data = await res.json();
  } catch {
    // no/invalid JSON body — data stays null
  }
  return { ok: res.ok, status: res.status, data };
}

// timeoutMs: optional — without it, a request just waits as long as fetch
// itself is willing to (effectively forever if the connection stays open).
// Real gap this closes: the quote analysis step could sit on "Analyse en
// cours..." indefinitely if the server's own slice took a very long time or
// genuinely hung, with no feedback and no way out short of reloading the
// page. On abort, `data` carries a distinguishable {error:"timeout"} (not
// just the generic network-error null) so the caller can show a specific,
// actionable message instead of the generic "check your connection" one.
async function requestForm<T = unknown>(path: string, form: FormData, timeoutMs?: number): Promise<ApiResult<T>> {
  const controller = timeoutMs ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  let res: Response;
  try {
    res = await fetch(apiBase() + path, { method: "POST", credentials: "include", body: form, signal: controller?.signal });
  } catch {
    if (controller?.signal.aborted) return { ok: false, status: 0, data: { error: "timeout" } as T };
    return { ok: false, status: 0, data: null };
  } finally {
    if (timer) clearTimeout(timer);
  }
  let data: T | null = null;
  try {
    data = await res.json();
  } catch {
    // no/invalid JSON body — data stays null
  }
  return { ok: res.ok, status: res.status, data };
}

// hCaptcha requires a real, visible, user-solved widget — unlike reCAPTCHA
// v3 there is no invisible auto-minted token. Pages render the widget
// themselves and pass the resulting token into these calls.
export const HCAPTCHA_SITE_KEY = "8874894e-8ac6-4344-bb7e-67541fec27b8";

// Factures libres (créées depuis l'admin, sans commande) — /api/admin/manual-invoices.
export interface ManualInvoiceItem {
  title: string;
  description?: string;
  quantity: number;
  unitPriceCents: number;
}
export interface ManualInvoiceInput {
  clientName: string;
  billingAddress: string;
  deliveryAddress?: string;
  clientEmail?: string;
  items: ManualInvoiceItem[];
  note?: string;
  paid?: boolean;
}
export interface ManualInvoiceCreated {
  id: string;
  ref: string;
  issuedAt: string;
  totalCents: number;
  dailySeq: number;
  clientName: string;
  billingAddress: string;
  deliveryAddress: string | null;
  clientEmail: string | null;
  items: ManualInvoiceItem[];
  note: string | null;
}
export interface ManualInvoiceListItem {
  id: string;
  ref: string;
  clientName: string;
  totalCents: number;
  issuedAt: string;
  sentAt: string | null;
  paidAt: string | null;
  downloadedAt: string | null;
  hasPdf: boolean;
  clientEmail: string | null;
}
// Détail complet (GET /admin/manual-invoices/:id), pour recharger une facture non envoyée dans le formulaire.
export type ManualInvoiceDetail = ManualInvoiceCreated & { sentAt: string | null; paidAt: string | null; downloadedAt: string | null; hasPdf: boolean };

export const api = {
  async signup(email: string, password: string, captchaToken?: string) {
    return request("POST", "/auth/signup", { email, password, captchaToken });
  },
  async login(email: string, password: string, captchaToken?: string, rememberMe?: boolean) {
    return request("POST", "/auth/login", { email, password, captchaToken, rememberMe: !!rememberMe });
  },
  async logout() {
    return request("POST", "/auth/logout");
  },
  async me() {
    return request<{ user: { id: string; email: string; role: string } | null }>("GET", "/auth/me");
  },
  async forgotPassword(email: string, captchaToken?: string) {
    return request("POST", "/auth/forgot-password", { email, captchaToken });
  },
  async resetPassword(token: string, newPassword: string) {
    return request("POST", "/auth/reset-password", { token, newPassword });
  },
  async confirmSignup(pendingId: string, code: string) {
    return request("POST", "/auth/signup/confirm", { pendingId, code });
  },
  async resendSignupCode(pendingId: string) {
    return request("POST", "/auth/signup/resend", { pendingId });
  },
  async requestEmailChange(newEmail: string, currentPassword: string) {
    return request("POST", "/account/email/request-change", { newEmail, currentPassword });
  },
  async confirmEmailChange(code: string) {
    return request("POST", "/account/email/confirm-change", { code });
  },
  // No email confirmation step — the current password already proves
  // account ownership, unlike an email change (which proves ownership of an
  // inbox not yet linked to the account). See the server route's own
  // comment for the full reasoning.
  async changePassword(currentPassword: string, newPassword: string) {
    return request("POST", "/account/password/change", { currentPassword, newPassword });
  },
  async deleteAccount(currentPassword: string) {
    return request("DELETE", "/account", { currentPassword });
  },
  async submitContact(input: {
    name: string;
    email: string;
    subject: string;
    message?: string;
    files?: { fileKey: string; fileName: string }[];
    captchaToken?: string;
  }) {
    return request("POST", "/contact", input);
  },
  async uploadContactFile(file: File) {
    const form = new FormData();
    form.append("file", file, file.name);
    return requestForm<{ fileKey: string; fileName: string }>("/contact/upload", form);
  },
  async getMaterials() {
    return request("GET", "/materials");
  },
  async submitQuote(input: {
    file: File;
    material: string;
    colorId: string;
    quality: string;
    infillPct: number;
    quantity: number;
    scale?: number;
    clientWeightG?: number;
    clientEstimatedTimeMin?: number;
    clientSliceScale?: number;
  }) {
    const form = new FormData();
    form.append("file", input.file, input.file.name);
    form.append("material", input.material);
    form.append("colorId", input.colorId);
    form.append("quality", input.quality);
    form.append("infillPct", String(input.infillPct));
    form.append("quantity", String(input.quantity));
    // Unit-mistake correction from the Unité/Échelle panel — a raw
    // multiplication factor, 1 = file as-is. Server re-derives the real
    // bounding box/volume from the transformed mesh directly, never trusted
    // as a price input on its own (see src/pages/api/quotes/index.ts).
    if (input.scale !== undefined) form.append("scale", String(input.scale));
    // Real client-side Kiri:Moto slice result, if one was computed (see
    // useQuoteWizard.ts's tryClientSlice) — the server independently
    // sanity-checks these before ever trusting them for pricing
    // (validateClaimedSlice in kiriSlicer.ts), so this is never a direct
    // price input either.
    if (input.clientWeightG !== undefined) form.append("clientWeightG", String(input.clientWeightG));
    if (input.clientEstimatedTimeMin !== undefined) form.append("clientEstimatedTimeMin", String(input.clientEstimatedTimeMin));
    // Echelle a laquelle le tranchage navigateur a ete fait (le serveur rejette le tranchage si elle differe de `scale`).
    if (input.clientSliceScale !== undefined) form.append("clientSliceScale", String(input.clientSliceScale));
    // 6min: comfortably past the server's own subprocess ceiling for the
    // rare full-slice fallback (300s, see kiriSlicer.ts's sliceModel), with
    // margin left over for the upload itself and the cheap checks around
    // it — long enough to never cut off a request the server would have
    // answered on its own, short enough that a visitor still gets a real
    // answer instead of an indefinite "Analyse en cours...".
    return requestForm("/quotes", form, 6 * 60_000);
  },
  async getQuote(id: string) {
    return request("GET", "/quotes/" + id);
  },
  quoteFileUrl(id: string) {
    return apiBase() + "/quotes/" + id + "/file";
  },
  async getDiscountTiers() {
    return request<{ tiers: { minQty: number; pct: number }[] }>("GET", "/discount-tiers");
  },
  async getQuoteEnabled() {
    return request<{ quoteEnabled: boolean }>("GET", "/quote-enabled");
  },
  async getQualityProfiles() {
    return request<{ qualities: { key: string; label: string; layerHeightMm: number }[] }>("GET", "/quality-profiles");
  },
  // ---- Admin ----
  async adminGetMaterials() {
    return request("GET", "/admin/materials");
  },
  async adminUpdateMaterialPrice(materialId: string, pricePerKgCents: number) {
    return request("PATCH", "/admin/materials/" + materialId, { pricePerKgCents });
  },
  async adminUpdateColorStock(materialId: string, colorId: string, inStock: boolean) {
    return request("PATCH", "/admin/materials/" + materialId + "/colors/" + colorId, { inStock });
  },
  async adminGetOrders(status?: string, q?: string) {
    const params = new URLSearchParams();
    if (status) params.set("status", status);
    if (q) params.set("q", q);
    const qs = params.toString();
    return request("GET", "/admin/orders" + (qs ? "?" + qs : ""));
  },
  async adminUpdateOrderStatus(orderId: string, status: string, force?: boolean) {
    return request("PATCH", "/admin/orders/" + orderId, force ? { status, force: true } : { status });
  },
  async adminDeleteOrder(orderId: string) {
    return request("DELETE", "/admin/orders/" + orderId);
  },
  async adminAcceptOrder(orderId: string) {
    return request("POST", "/admin/orders/" + orderId + "/accept");
  },
  async adminRejectOrder(orderId: string) {
    return request("POST", "/admin/orders/" + orderId + "/reject");
  },
  adminOrderFileUrl(orderId: string, itemId: string) {
    return apiBase() + "/admin/orders/" + orderId + "/items/" + itemId + "/file";
  },
  adminOrderLabelDownloadUrl(orderId: string) {
    return apiBase() + "/admin/orders/" + orderId + "/shipping-label/download";
  },
  adminOrderLabelInlineUrl(orderId: string) {
    return apiBase() + "/admin/orders/" + orderId + "/shipping-label/download?inline=1";
  },
  adminOrderInvoiceDownloadUrl(orderId: string) {
    return apiBase() + "/admin/orders/" + orderId + "/invoice/download";
  },
  async adminUploadOrderInvoice(orderId: string, file: File) {
    const form = new FormData();
    form.append("file", file, file.name);
    return requestForm<{ ok: boolean; ref: string }>("/admin/orders/" + orderId + "/invoice/upload", form);
  },
  async adminGenerateOrderInvoice(orderId: string) {
    return request("POST", "/admin/orders/" + orderId + "/invoice/generate");
  },
  async adminDeleteOrderFile(orderId: string, itemId: string) {
    return request("DELETE", "/admin/orders/" + orderId + "/items/" + itemId + "/file");
  },
  async adminBuyShippingLabel(orderId: string) {
    return request("POST", "/admin/orders/" + orderId + "/shipping-label");
  },
  async adminCheckShippingLabel(orderId: string) {
    return request("GET", "/admin/orders/" + orderId + "/shipping-label");
  },
  async adminSetTrackingNumber(orderId: string, trackingNumber: string) {
    return request("PATCH", "/admin/orders/" + orderId, { trackingNumber });
  },
  // Counter-only — no devis content ever reaches the server (see
  // src/pages/api/admin/quote-ref.ts). Just hands back the next daily
  // sequence number so the devis ref can look like "DEV_010_..." for real
  // instead of guessing from a timestamp.
  async adminNextQuoteRef(kind: "devis" | "facture" = "devis") {
    return request<{ dailySeq: number }>("POST", kind === "facture" ? "/admin/quote-ref?kind=facture" : "/admin/quote-ref");
  },
  async adminListManualInvoices() {
    return request<ManualInvoiceListItem[]>("GET", "/admin/manual-invoices");
  },
  async adminCreateManualInvoice(payload: ManualInvoiceInput) {
    return request<ManualInvoiceCreated>("POST", "/admin/manual-invoices", payload);
  },
  async adminGetManualInvoice(id: string) {
    return request<ManualInvoiceDetail>("GET", "/admin/manual-invoices/" + id);
  },
  // Modifie une facture NON envoyée : même ref / dailySeq / issuedAt, total recalculé, pdfKey remis à null
  // (le client doit ensuite regénérer et redéposer le PDF via adminUploadManualInvoicePdf). 409 si déjà envoyée.
  async adminUpdateManualInvoice(id: string, payload: ManualInvoiceInput) {
    return request<ManualInvoiceCreated>("PUT", "/admin/manual-invoices/" + id, payload);
  },
  // Supprime une facture NON envoyée (409 si envoyée). Le compteur journalier ne redescend pas.
  async adminDeleteManualInvoice(id: string) {
    return request<{ ok: boolean }>("DELETE", "/admin/manual-invoices/" + id);
  },
  adminManualInvoiceCsvUrl(id: string) {
    return apiBase() + "/admin/manual-invoices/" + id + "/csv";
  },
  async adminUploadManualInvoicePdf(id: string, blob: Blob) {
    const form = new FormData();
    form.append("file", blob, "facture.pdf");
    return requestForm<{ ok: boolean; ref: string }>("/admin/manual-invoices/" + id + "/pdf", form);
  },
  async adminSendManualInvoice(id: string, to: string) {
    return request<{ ok: boolean; sentAt: string }>("POST", "/admin/manual-invoices/" + id + "/send", { to });
  },
  adminManualInvoicePdfUrl(id: string) {
    return apiBase() + "/admin/manual-invoices/" + id + "/pdf";
  },
  async adminGetSettings() {
    return request("GET", "/admin/settings");
  },
  async adminUpdateSettings(patch: Record<string, unknown>) {
    return request("PATCH", "/admin/settings", patch);
  },
  async adminGetMonthStats() {
    return request<{ month: string; orders: number; revenueCents: number }>("GET", "/admin/stats/month");
  },
  async adminGetShippingBoxes() {
    return request<ShippingBoxStock[]>("GET", "/admin/shipping-boxes");
  },
  async adminSetShippingBoxQty(code: string, qty: number) {
    return request("PUT", "/admin/shipping-boxes", { code, qty });
  },
  async adminGetAlerts() {
    return request<{ alerts: unknown[] }>("GET", "/admin/alerts");
  },
  async adminResolveAlert(id: string) {
    return request("PATCH", "/admin/alerts/" + encodeURIComponent(id), { resolve: true });
  },
  async adminManualLabel(orderId: string, trackingNumber: string) {
    return request("POST", "/admin/orders/" + orderId + "/manual-label", { trackingNumber });
  },
  // ---- Cart / checkout ----
  async getCart() {
    return request("GET", "/cart");
  },
  async addCartItem(quoteJobId: string, qty: number) {
    return request("POST", "/cart", { quoteJobId, qty });
  },
  async updateCartItem(id: string, qty: number) {
    return request("PATCH", "/cart/" + id, { qty });
  },
  async removeCartItem(id: string) {
    return request("DELETE", "/cart/" + id);
  },
  async getShippingRates(recipient: unknown) {
    return request("POST", "/shipping/rates", recipient);
  },
  async getBoxtalMapToken() {
    return request("GET", "/shipping/map-token");
  },
  async checkout(shipping: unknown) {
    return request("POST", "/checkout", { shipping });
  },
  async payOrder(orderId: string) {
    return request("POST", "/orders/" + orderId + "/pay");
  },
  async cancelOrder(orderId: string) {
    return request("DELETE", "/orders/" + orderId);
  },
  async getOrders() {
    return request("GET", "/orders");
  },
  async getInvoices() {
    return request("GET", "/invoices");
  },
  invoicePdfUrl(id: string) {
    return apiBase() + "/invoices/" + id + "/pdf";
  },
};
