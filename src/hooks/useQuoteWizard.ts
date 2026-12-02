import { useCallback, useEffect, useRef, useState } from "react";
import { api, apiBase } from "../lib/api-client";
import { dynamicImport } from "../lib/dynamic-import";
import { trackEvent } from "../lib/analytics";
import { scalePositions } from "../lib/quoteScale";
import { buildKiriDevice, buildKiriProcess, filamentLengthToWeightG, CLIENT_QUALITY_LAYER_HEIGHT } from "../lib/kiriProfiles";

const ALLOWED_EXT = [".stl", ".obj", ".3mf"];
const UNIT_TO_MM: Record<string, number> = { mm: 1, cm: 10, in: 25.4, m: 1000 };

export interface QuoteColor {
  id: string;
  colorName: string;
  colorHex: string;
  inStock: boolean;
}
export interface QuoteMaterial {
  key: string;
  label: string;
  densityGCm3: number;
  colors: QuoteColor[];
}
export interface DiscountTier {
  minQty: number;
  pct: number;
}
export interface QuoteResult {
  id: string;
  volumeCm3: number;
  weightG: number;
  unitPriceCents: number;
  discountPct: number;
  totalPriceCents: number;
  quantity: number;
}

const DEFAULT_TIERS: DiscountTier[] = [
  { minQty: 5, pct: 5 },
  { minQty: 15, pct: 10 },
  { minQty: 50, pct: 15 },
  { minQty: 100, pct: 20 },
  { minQty: 500, pct: 30 },
];

interface PreviewHandle {
  getSizeMm(): { x: number; y: number; z: number };
  setScale(factor: number): void;
  dispose(): void;
  zoomIn?(): void;
  zoomOut?(): void;
}

interface OrientedModel {
  positions: Float32Array;
  manifold: boolean;
  consistentWinding: boolean;
}

function extOk(name: string) {
  const lower = name.toLowerCase();
  return ALLOWED_EXT.some((ext) => lower.endsWith(ext));
}

// Ported 1:1 from Devis Instantane.dc.html's Component — the shared
// configurator, also embedded on Home (Phase 8). One big hook rather than
// several small ones: the original state machine is a single tightly
// coupled unit (nearly every field feeds into _submitQuote/renderVals), and
// splitting it up would just move the coupling around without reducing it.
export function useQuoteWizard() {
  const [step, setStep] = useState(1);
  const [file, setFileState] = useState<File | null>(null);
  const [fileError, setFileError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [previewUnavailable, setPreviewUnavailable] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [unit, setUnit] = useState("mm");
  // scalePct: the raw, live text of the input — updates on every keystroke,
  // needed for the field to behave like a normal controlled input while
  // typing. committedScalePct: what's actually used for the 3D preview, the
  // real-size display, and the printer-fit check — only updates once the
  // visitor finishes (blur or Enter), not on every digit. Real report:
  // typing "200" used to run the scale through 2%, then 20%, then 200% in
  // succession, each one re-scaling the preview and re-evaluating the
  // too-large warning — a real, visible jump each keystroke, not just a
  // cosmetic flicker (the "Suivant" block in next() reads scaleFitsPrinter,
  // which read the live value too).
  const [scalePct, setScalePct] = useState<string | number>(100);
  const [committedScalePct, setCommittedScalePct] = useState<number>(100);
  const [sizeMm, setSizeMm] = useState<{ x: number; y: number; z: number } | null>(null);
  const [thinWallWarning, setThinWallWarning] = useState(false);
  const [manifoldWarning, setManifoldWarning] = useState(false);
  // See checkWindingConsistent (orientation.ts / orientationSuggest.js) —
  // a topologically-fine mesh (passes manifoldWarning above) whose
  // triangles don't all wind the same way, so its computed volume is
  // silently wrong (near 0 for a real, non-empty part) and the real
  // slicing engine would get confused by it too. Same hard-block treatment
  // as manifoldWarning, not just a heads-up (see next() below).
  const [windingWarning, setWindingWarning] = useState(false);
  // See parseStlTriangles's own comment (orientationSuggest.js) — set only
  // when the client's OWN pre-parse triangle-count check rejects the file
  // before attempting the (potentially machine-crashing) full parse; the
  // server's own identical, authoritative check still runs regardless (see
  // quotes/index.ts) as the fallback for anything that somehow gets past
  // this one (OBJ/3MF have no equivalent cheap up-front count, same
  // limitation as the server side).
  const [tooComplexWarning, setTooComplexWarning] = useState(false);
  // True while prepareOrientedModel (orientation + manifold check) is
  // in-flight for the currently-uploaded file — real user report: without
  // this, "Suivant" only checked manifoldWarning, which still holds its
  // default `false` until that async check actually resolves, so clicking
  // fast enough (or on a big/slow file) skipped straight past a check that
  // hadn't run yet, manifold and all. See next() below.
  const [orientationLoading, setOrientationLoading] = useState(false);
  const [infillDropdownOpen, setInfillDropdownOpen] = useState(false);
  const [materialDropdownOpen, setMaterialDropdownOpen] = useState(false);
  const [qualityDropdownOpen, setQualityDropdownOpen] = useState(false);
  const [material, setMaterial] = useState("PLA");
  const [colorId, setColorId] = useState<string | null>(null);
  const [infill, setInfill] = useState(40);
  const [quality, setQuality] = useState("Standard");
  const [qty, setQty] = useState(1);
  const [showDiscountInfo, setShowDiscountInfo] = useState(false);
  const [analyzing, setAnalyzing] = useState(false);
  const [analysisReady, setAnalysisReady] = useState(false);
  const [analysisError, setAnalysisError] = useState<string | null>(null);
  // true = le tranchage dans le navigateur a echoue : on propose le formulaire de contact (pas de repli serveur).
  const [analysisContact, setAnalysisContact] = useState(false);
  const [quote, setQuote] = useState<QuoteResult | null>(null);
  const [showAddedToast, setShowAddedToast] = useState(false);
  // Add-to-cart failure, shown on step 4 next to the button. Kept apart from
  // analysisError, which only step 3 renders (and whose "Réessayer" would
  // re-run the whole analysis instead of retrying the cart).
  const [cartError, setCartError] = useState<string | null>(null);
  const [materials, setMaterials] = useState<QuoteMaterial[]>([]);
  const [discountTiers, setDiscountTiers] = useState<DiscountTier[]>(DEFAULT_TIERS);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const previewRef = useRef<HTMLDivElement>(null);
  const analysisPreviewRef = useRef<HTMLDivElement>(null);
  const previewHandleRef = useRef<PreviewHandle | null>(null);
  const analysisPreviewHandleRef = useRef<PreviewHandle | null>(null);
  const previewLoaderTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const addedToCartRef = useRef(false);
  // Identifiant de l'analyse en cours : toute réponse d'une analyse dépassée
  // (fichier retiré / remplacé pendant l'envoi d'un gros fichier) est ignorée,
  // sinon elle écrasait le devis du nouveau fichier avec le nom de l'ancien.
  const analysisRunRef = useRef(0);
  // Progression affichée (0 à 100) de la vérification du fichier (étape 1) puis
  // de l'analyse (étape 3). Chaque étape a un plafond : sans mesure réelle, la
  // valeur s'en approche doucement sans jamais le dépasser, et ne recule
  // jamais. `progressRunRef` identifie le travail propriétaire de la barre :
  // toute mise à jour d'un travail dépassé (fichier retiré ou remplacé,
  // nouvelle analyse) est ignorée.
  const [progress, setProgress] = useState<{ pct: number; stage: number }>({ pct: 0, stage: 0 });
  const progressRef = useRef({ pct: 0, cap: 0, stage: 0 });
  const progressRunRef = useRef(0);
  const progressTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  function stopProgressTimer() {
    if (progressTimerRef.current) clearInterval(progressTimerRef.current);
    progressTimerRef.current = null;
  }
  function publishProgress() {
    const pct = Math.floor(progressRef.current.pct);
    const stage = progressRef.current.stage;
    setProgress((prev) => (prev.pct === pct && prev.stage === stage ? prev : { pct, stage }));
  }
  function beginProgress(): number {
    stopProgressTimer();
    progressRef.current = { pct: 0, cap: 0, stage: 0 };
    publishProgress();
    return ++progressRunRef.current;
  }
  function advanceProgress(token: number, pct: number, cap: number, stage = 0) {
    if (token !== progressRunRef.current) return; // travail dépassé
    const p = progressRef.current;
    p.pct = Math.max(p.pct, Math.min(100, pct));
    p.cap = Math.max(p.pct, Math.min(100, cap));
    p.stage = Math.max(p.stage, stage);
    publishProgress();
    if (p.pct >= 100) stopProgressTimer();
    else if (!progressTimerRef.current) {
      progressTimerRef.current = setInterval(() => {
        const q = progressRef.current;
        if (q.cap - q.pct < 0.05) return;
        q.pct += (q.cap - q.pct) * 0.02;
        publishProgress();
      }, 500);
    }
  }
  useEffect(() => stopProgressTimer, []);
  const apiBaseRef = useRef<string | null>(null);

  // Kept as refs mirroring the latest state so the pagehide listener (added
  // once on mount) always sees current values without re-subscribing on
  // every keystroke — same effect as the original reading `this.state`
  // directly from a listener attached once in componentDidMount.
  const quoteRef = useRef<QuoteResult | null>(null);
  quoteRef.current = quote;
  const fileRef = useRef<File | null>(null);
  fileRef.current = file;
  // The best-of-6-rotations orientation suggestion (see orientationSuggest.js),
  // computed exactly once per upload — right away, not deferred to the
  // analysis step — so every consumer (preview, thin-wall check, manifold
  // check, slice) agrees on the same oriented geometry the server will
  // eventually bake into the stored/produced file. Previously each of those
  // ran its own independent orient-from-scratch, and neither preview ever
  // did it at all — the viewer always showed the raw as-uploaded rotation,
  // never what actually got sliced/priced/printed.
  const orientedModelPromiseRef = useRef<Promise<OrientedModel | null> | null>(null);
  // One persistent geometryWorker.js instance, created lazily on first
  // upload and reused for every file afterward (a fresh Worker per upload
  // would mean re-fetching/re-parsing its module graph each time) — see
  // getGeometryWorker below. Real report: the upload-time parse+orient+
  // manifold-check pipeline used to run inline on the main thread, so a big
  // file froze the page (no scrolling, no other clicks registering) for as
  // long as it took — moving it here doesn't make any single step faster,
  // but it stops blocking everything else while it runs.
  const geometryWorkerRef = useRef<Worker | null>(null);
  const geometryRequestIdRef = useRef(0);

  function getGeometryWorker(): Worker {
    if (!geometryWorkerRef.current) {
      geometryWorkerRef.current = new Worker(new URL("/geometryWorker.js", window.location.origin), { type: "module" });
    }
    return geometryWorkerRef.current;
  }

  // Wraps one request/response round-trip with the worker in a Promise,
  // keyed by an incrementing id so overlapping requests (a second file
  // dropped before the first one's worker response arrives) never get
  // crossed — matches a plain HTTP request/response pattern, just over
  // postMessage instead of fetch.
  function runInGeometryWorker(
    fileBuffer: ArrayBuffer,
    ext: string,
    onProgress?: (done: number, cap: number) => void,
  ): Promise<{ positions: Float32Array; manifold: boolean; consistentWinding: boolean }> {
    const worker = getGeometryWorker();
    const id = ++geometryRequestIdRef.current;
    return new Promise((resolve, reject) => {
      function cleanup() {
        worker.removeEventListener("message", onMessage);
        worker.removeEventListener("error", onError);
      }
      function onMessage(event: MessageEvent) {
        // Message de progression (clé distincte de `id`, absente d'un ancien
        // worker encore en cache : la barre avance alors par interpolation).
        if (event.data.progressId === id) {
          if (onProgress) onProgress(Number(event.data.progress) || 0, Number(event.data.progressCap) || 0);
          return;
        }
        if (event.data.id !== id) return; // a different, still-in-flight request
        cleanup();
        if (event.data.error) reject(new Error(event.data.error));
        else resolve({ positions: event.data.positions, manifold: event.data.manifold, consistentWinding: event.data.consistentWinding });
      }
      // Without this, a worker that fails to even load (a 404 on the
      // script, a syntax error, a browser refusing module workers) never
      // sends a 'message' at all — onMessage above would then never fire,
      // and this promise would hang forever instead of rejecting. That
      // only ever hangs the one visitor's own upload (this Promise lives
      // in their browser tab, not the server), but it's still a real gap:
      // prepareOrientedModel's caller would wait on it indefinitely instead
      // of falling back to the as-uploaded file the way every other failure
      // path here already does.
      function onError(event: ErrorEvent) {
        cleanup();
        reject(new Error(event.message || "geometry worker failed to load"));
      }
      worker.addEventListener("message", onMessage);
      worker.addEventListener("error", onError);
      worker.postMessage({ id, fileBuffer, ext }, [fileBuffer]);
    });
  }

  const effectiveScale = useCallback(() => {
    return (UNIT_TO_MM[unit] || 1) * (committedScalePct / 100);
  }, [unit, committedScalePct]);

  const scaleFitsPrinter = useCallback(() => {
    if (!sizeMm) return true;
    const f = effectiveScale();
    const dims = [sizeMm.x * f, sizeMm.y * f, sizeMm.z * f].sort((a, b) => a - b);
    const bed = [330, 320].sort((a, b) => a - b);
    return dims[0] <= bed[0] && dims[1] <= bed[1] && dims[2] <= 325;
  }, [sizeMm, effectiveScale]);

  // Real, reproduced bug: a genuinely flat/near-2D upload (bounding box
  // exactly 0mm on one axis) passes every other check fine but hangs/errors
  // deep inside the real slicing engine (this same check is duplicated
  // server-side in quotes/index.ts, checked there against the FINAL
  // rotated/scaled bbox — this client-side one exists only to catch the
  // problem before ever starting the client-side slice, avoiding the
  // "stuck on Analyse auto forever" symptom). Uses the raw upload's own
  // axes (sizeMm, pre-orientation) since that's all that's known this
  // early — 0.4mm is a real physical floor (a typical FDM nozzle's own
  // minimum line width), not just a degenerate-geometry catch: nothing
  // thinner than that on ANY axis has a wall a real nozzle could extrude.
  const MIN_DIMENSION_MM = 0.4;
  const scalePartTooThin = useCallback(() => {
    if (!sizeMm) return false;
    const f = effectiveScale();
    return Math.min(sizeMm.x * f, sizeMm.y * f, sizeMm.z * f) < MIN_DIMENSION_MM;
  }, [sizeMm, effectiveScale]);

  // Parses + orients a freshly-uploaded file exactly once, caching the
  // in-flight/resolved promise in orientedModelPromiseRef so every consumer
  // (preview, thin-wall check, slice) awaits the same result instead of
  // redoing the work. Also runs the manifold/watertightness check here (at
  // upload, not deferred to the analysis step, on request — separates the
  // two steps' loading time: upload gets orientation+manifold, "Analyse
  // auto" gets slice+thin-wall). manifoldWarning below is a real, hard
  // block on step 1 (see `next()`) — the file has to actually be fixed
  // before continuing, not just a heads-up.
  // Returns null for anything that isn't STL/OBJ/3MF (shouldn't happen
  // given ALLOWED_EXT, defensive) or on a genuine parse failure — callers
  // fall back to the raw as-uploaded file/skip the check silently, same
  // best-effort spirit as the rest of this client-side path (the server
  // always independently re-validates and falls back on its own full slice
  // regardless).
  //
  // The actual parse+orient+manifold-check work happens in geometryWorker.js
  // (see runInGeometryWorker above), not inline here — real report: on a
  // large file this used to block the main thread for the whole duration
  // (confirmed live: up to ~5s on a 1M-triangle 3MF before threeMfLoader.js
  // was also sped up — see its own comment), freezing the page (no
  // scrolling, no other clicks) for as long as it took. Moving it off-thread
  // doesn't make the work itself faster, just stops it from blocking
  // everything else meanwhile.
  function prepareOrientedModel(targetFile: File): Promise<OrientedModel | null> {
    const progressToken = beginProgress();
    advanceProgress(progressToken, 0, 8); // lecture du fichier : 0 à 8 %, le worker : 8 à 99 %
    setTooComplexWarning(false); // fresh per file — not derived from `result` below like the other warnings, since a null result also happens for unrelated reasons
    const promise = (async (): Promise<OrientedModel | null> => {
      try {
        const ext = "." + targetFile.name.split(".").pop()!.toLowerCase();
        const { isKiriSliceable } = await dynamicImport("/kiri-slicer.js");
        if (!isKiriSliceable(ext)) return null;
        const buffer = await targetFile.arrayBuffer();
        if (fileRef.current !== targetFile) return null;
        // Bad-edge-fraction heuristic (orientationSuggest.js's
        // checkManifoldAndParts, ported from orientation.ts's server-side
        // version) — NOT the strict Manifold-library check
        // (manifoldCheck.js): confirmed live that library rejects two real,
        // genuinely printable customer files outright (NotManifold, no
        // tolerance), while this heuristic's existing 1%-bad-edge tolerance
        // correctly accepts both (0.007% and 0.26% bad edges respectively)
        // and still flags real breakage (a genuine hole pushes this into
        // the tens of percent). This one actually BLOCKS — real, upfront
        // rejection right at upload, not just a warning — so a flood of
        // genuinely broken files never even reaches a slice attempt,
        // client or server.
        advanceProgress(progressToken, 8, 12);
        const { positions, manifold, consistentWinding } = await runInGeometryWorker(buffer, ext, (done, cap) => {
          if (fileRef.current !== targetFile) return;
          advanceProgress(progressToken, 8 + 91 * done, 8 + 91 * cap);
        });
        if (fileRef.current !== targetFile) return null;
        return { positions, manifold, consistentWinding };
      } catch (e) {
        // Real, reproduced bug: a 2.5M-triangle STL (way over
        // MAX_STL_TRIANGLES) has no chance of surviving the full parse on a
        // weaker machine (see orientationSuggest.js's own comment) — before
        // its own pre-check existed, this landed here as an opaque JS error
        // (OOM-ish, or just very slow), silently swallowed into "fall back
        // to as-uploaded" like any other unexpected failure, so the visitor
        // either waited a long time for nothing or saw the generic fallback
        // error instead of the specific, fast, clear "too complex" message
        // — while a faster machine survived long enough to upload and let
        // the server's own identical check reject it cleanly, a confusing
        // inconsistency. Caught specifically here (by the same prefix the
        // thrown error and quotes/index.ts's own rejection both use) so
        // every visitor gets the same message, fast, regardless of machine.
        if (e instanceof Error && e.message.startsWith("part_too_complex")) {
          setTooComplexWarning(true);
          return null;
        }
        console.warn("prepareOrientedModel failed, falling back to as-uploaded", e);
        return null;
      }
    })();
    orientedModelPromiseRef.current = promise;
    promise.then((result) => {
      if (fileRef.current !== targetFile) return;
      // Real, reproduced production bug: geometryWorker.js is served with
      // Cache-Control: immutable (see serveWorkerScript.ts) — any visitor
      // whose browser already cached it from BEFORE consistentWinding
      // existed gets a postMessage with that field simply absent
      // (undefined), not false. `!undefined` is also true, so a plain
      // `!result.consistentWinding` wrongly blocked every file for any
      // visitor on a stale cached worker, good files included — nothing to
      // do with the actual check, which was already confirmed correct.
      // Checked against `=== false` explicitly instead, so an old cached
      // worker that never sends this field at all fails OPEN (silently
      // skips the check, same as before this feature existed) rather than
      // wrongly blocking. Same defensive treatment applied to `manifold`
      // below, even though that field is old/stable, so any *future*
      // worker-side check addition doesn't reintroduce this exact bug.
      setManifoldWarning(result ? result.manifold === false : false);
      setWindingWarning(result ? result.consistentWinding === false : false);
      advanceProgress(progressToken, 100, 100);
      setOrientationLoading(false);
    });
    return promise;
  }
  useEffect(() => {
    if (file) {
      setOrientationLoading(true);
      prepareOrientedModel(file);
    } else {
      orientedModelPromiseRef.current = null;
      setManifoldWarning(false);
      setWindingWarning(false);
      setTooComplexWarning(false);
      setOrientationLoading(false);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file]);

  async function renderInto(ref: React.RefObject<HTMLDivElement | null>, handleRef: React.RefObject<PreviewHandle | null>, extraOpts?: Record<string, unknown>) {
    if (handleRef.current) {
      handleRef.current.dispose();
      handleRef.current = null;
    }
    if (!file || !ref.current) return null;
    const targetFile = file;
    const { isRenderableExt, renderModelPreview } = await dynamicImport("/viewer3d.js");

    // Wait for the oriented model (if this file qualifies for one) so the
    // preview always shows the same rotation that gets sliced/priced/
    // produced — never the raw as-uploaded orientation. Rendered from real,
    // already-parsed geometry directly (no STL encode/re-parse round trip,
    // see viewer3d.js's `positions` option). Falls back to parsing the raw
    // file (previous behavior) when orientation isn't available for this
    // file (STEP, or a genuine parse failure).
    const oriented = orientedModelPromiseRef.current ? await orientedModelPromiseRef.current : null;
    if (fileRef.current !== targetFile || !ref.current) return null; // stale by the time this resolved
    const mat = materials.find((m) => m.key === material);
    // Step 1's own preview (see renderPreview below) is shown right at
    // upload, before the visitor has ever seen the material/color picker —
    // colorId is already silently auto-defaulted by then (loadMaterials/
    // selectMaterial below both pick the material's first in-stock color,
    // Black on virtually every material), which made the freshly-uploaded
    // part nearly invisible against the viewer's own dark background.
    // useBrandFallbackColor skips that not-yet-real selection and lets
    // viewer3d.js's own materialFor() fallback (#ff5a3c, the same orange as
    // the site's "Obtenir un devis instantané" CTA — see index.astro's
    // .hero-cta-primary) apply instead — visible, and on-brand rather than
    // an arbitrary white. renderAnalysisPreview (step 3, after the visitor
    // has actually been through Options) never sets this, so it keeps
    // showing their real selection, auto-defaulted or explicitly clicked.
    const color = !extraOpts?.useBrandFallbackColor && mat ? mat.colors.find((c) => c.id === colorId)?.colorHex : null;
    let handle;
    if (oriented) {
      setPreviewUnavailable(false);
      handle = await renderModelPreview(ref.current, { positions: oriented.positions, colorHex: color, ...extraOpts });
    } else {
      const ext = "." + targetFile.name.split(".").pop()!.toLowerCase();
      const buffer = await targetFile.arrayBuffer();
      if (fileRef.current !== targetFile || !ref.current) return null;
      if (!isRenderableExt(ext)) {
        setPreviewUnavailable(true);
        return null;
      }
      setPreviewUnavailable(false);
      handle = await renderModelPreview(ref.current, { fileBuffer: buffer, ext, colorHex: color, ...extraOpts });
    }
    handleRef.current = handle;
    return handle;
  }

  const renderPreview = useCallback(async () => {
    if (previewLoaderTimerRef.current) clearTimeout(previewLoaderTimerRef.current);
    previewLoaderTimerRef.current = setTimeout(() => {
      previewLoaderTimerRef.current = null;
      setPreviewLoading(true);
    }, 500);
    const handle = await renderInto(previewRef, previewHandleRef, { animate: false, showGrid: true, useBrandFallbackColor: true });
    if (previewLoaderTimerRef.current) {
      clearTimeout(previewLoaderTimerRef.current);
      previewLoaderTimerRef.current = null;
    }
    if (!handle) {
      setSizeMm(null);
      setThinWallWarning(false);
      setPreviewLoading(false);
      return;
    }
    const size = handle.getSizeMm();
    setSizeMm(size);
    setThinWallWarning(false);
    setPreviewLoading(false);
    handle.setScale(effectiveScale());
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, material, colorId]);

  useEffect(() => () => cancelThinWallWorkers(), [file]);

  function applyScalePreview() {
    if (!previewHandleRef.current || !sizeMm) return;
    previewHandleRef.current.setScale(effectiveScale());
  }

  function renderAnalysisPreview() {
    return renderInto(analysisPreviewRef, analysisPreviewHandleRef);
  }

  // Contrôle des parois fines hors du fil principal (thinWallWorker.js).
  // Même algorithme et mêmes seuils que checkThinWallsMainThread (ci-dessous,
  // gardé comme repli). N workers (THIN_WALL_WORKERS) se partagent les
  // triangles ; chacun reçoit sa COPIE des positions (l'original sert aussi à
  // Kiri et à l'aperçu : jamais transféré) et renvoie son aire fine ; on
  // additionne ici et on compare au même seuil que l'ancien code.
  const THIN_WALL_WORKERS = 4;
  const THIN_WALL_TIMEOUT_MS = 60000;
  const thinWallCancelRef = useRef<(() => void) | null>(null);

  function cancelThinWallWorkers() {
    const cancel = thinWallCancelRef.current;
    thinWallCancelRef.current = null;
    if (cancel) cancel();
  }

  // "done" = résultat connu (ou abandonné proprement) ; "fallback" = le worker
  // n'a pas pu tourner (chargement, erreur), on refait sur le fil principal.
  function runThinWallWorkers(targetFile: File, positions: Float32Array): Promise<"done" | "fallback"> {
    return new Promise((resolve) => {
      const triCount = positions.length / 9;
      const scale = effectiveScale() || 1;
      let totalAreaMm2 = 0;
      for (let i = 0; i < triCount; i++) {
        const o = i * 9;
        const ux = positions[o + 3] - positions[o], uy = positions[o + 4] - positions[o + 1], uz = positions[o + 5] - positions[o + 2];
        const vx = positions[o + 6] - positions[o], vy = positions[o + 7] - positions[o + 1], vz = positions[o + 8] - positions[o + 2];
        totalAreaMm2 += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      }
      totalAreaMm2 *= scale * scale;
      const minThinAreaMm2 = Math.max(20, totalAreaMm2 * 0.01);

      const cores = typeof navigator !== "undefined" && navigator.hardwareConcurrency ? navigator.hardwareConcurrency : 2;
      const n = Math.max(1, Math.min(THIN_WALL_WORKERS, cores - 1, triCount));
      const workers: Worker[] = [];
      let settled = false;
      let pending = n;
      let thinSum = 0;
      let timer: ReturnType<typeof setTimeout> | null = null;

      const finish = (outcome: "done" | "fallback") => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (thinWallCancelRef.current === cancel) thinWallCancelRef.current = null;
        workers.forEach((w) => w.terminate());
        resolve(outcome);
      };
      const cancel = () => finish("done");
      thinWallCancelRef.current = cancel;
      // Jamais bloquer la barre de progression : au pire, pas d'avertissement.
      timer = setTimeout(() => finish("done"), THIN_WALL_TIMEOUT_MS);

      try {
        for (let k = 0; k < n; k++) {
          const start = Math.floor((triCount * k) / n);
          const end = Math.floor((triCount * (k + 1)) / n);
          const w = new Worker(new URL("/thinWallWorker.js", window.location.origin), { type: "module" });
          workers.push(w);
          w.onmessage = (ev: MessageEvent) => {
            if (settled) return;
            if (fileRef.current !== targetFile) return finish("done"); // superseded by a newer upload
            const data = ev.data as { thinAreaMm2?: number; error?: string };
            if (data.error || typeof data.thinAreaMm2 !== "number") return finish("fallback");
            thinSum += data.thinAreaMm2;
            if (thinSum >= minThinAreaMm2) {
              setThinWallWarning(true);
              return finish("done");
            }
            if (--pending === 0) finish("done");
          };
          w.onerror = () => finish("fallback");
          w.onmessageerror = () => finish("fallback");
          const copy = positions.slice();
          w.postMessage({ id: k, positions: copy, scale, start, end, minThinAreaMm2 }, [copy.buffer]);
        }
      } catch {
        finish("fallback");
      }
    });
  }

  async function checkThinWalls(targetFile: File, positions: Float32Array | null) {
    if (!positions || positions.length === 0) return;
    cancelThinWallWorkers();
    const outcome = await runThinWallWorkers(targetFile, positions);
    if (outcome === "fallback" && fileRef.current === targetFile) {
      await checkThinWallsMainThread(targetFile, positions);
    }
  }

  // Best-effort, approximate. Casts a ray inward from every triangle's
  // center along its inverse normal, same idea a slicer uses for a
  // wall-thickness check. Never blocks the quote, just flags a likely-thin
  // area. Runs on the already-oriented flat positions array (see
  // prepareOrientedModel/geometryWorker.js) — same geometry that gets
  // sliced/priced/produced, and no longer STL-only (that restriction was
  // only ever about the old STLLoader-based parsing this function used to
  // do itself; now that orientation already normalized every accepted
  // format into this same flat shape upstream, OBJ/3MF get checked too, for
  // free).
  //
  // BVH-accelerated (three-mesh-bvh, vendored — see
  // public/vendor/three-mesh-bvh/THIRD_PARTY_NOTICES.md): each raycast used
  // to be a brute-force O(triangle count) scan, which is why this used to
  // cap itself to a sparse sample (MAX_RAY_TRIANGLE_COST) instead of testing
  // the whole mesh. With a real BVH each query is ~O(log n), so the sample
  // cap is gone — every triangle gets tested now, the same accuracy
  // improvement for free.
  async function checkThinWallsMainThread(targetFile: File, positions: Float32Array | null) {
    if (!positions || positions.length === 0) return;
    try {
      const THREE = await dynamicImport("/vendor/three/three.module.min.js");
      const { computeBoundsTree, disposeBoundsTree, acceleratedRaycast } = await dynamicImport(
        "/vendor/three-mesh-bvh/index.module.js",
      );
      // Idempotent prototype patch — cheap to redo on every call, and
      // avoids a module-load-order dependency on doing it exactly once
      // somewhere else.
      THREE.BufferGeometry.prototype.computeBoundsTree = computeBoundsTree;
      THREE.BufferGeometry.prototype.disposeBoundsTree = disposeBoundsTree;
      THREE.Mesh.prototype.raycast = acceleratedRaycast;

      const triCount = positions.length / 9;
      if (triCount === 0) return;
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute("position", new THREE.BufferAttribute(positions, 3));
      const pos = geometry.attributes.position;
      geometry.computeVertexNormals();
      geometry.computeBoundsTree();
      // DoubleSide required: a ray fired from just inside one wall toward
      // the opposite wall always approaches that wall from its back side on
      // a correctly-wound watertight mesh — three.js backface-culls that by
      // default, silently discarding every such hit (confirmed live: a
      // 0.2mm test plate produced zero hits without this).
      const mesh = new THREE.Mesh(geometry, new THREE.MeshBasicMaterial({ side: THREE.DoubleSide }));
      const raycaster = new THREE.Raycaster();
      raycaster.firstHitOnly = true;
      const REAL_THRESHOLD_MM = 0.4;
      const scale = effectiveScale() || 1;
      const THRESHOLD_MM = REAL_THRESHOLD_MM / scale;
      // 4mm² minimum thin area, not 2mm² — a textured/detailed mesh
      // (embossed logo, engraved text, surface texture) has plenty of
      // individual facets whose nearest ray hit is some other
      // nearby-but-unrelated bump, not the true opposite wall; each one only
      // contributes its own tiny triangle area, so a low threshold flagged
      // perfectly printable parts as "thin" just from texture noise. The
      // main defense against that is MIN_HIT_NORMAL_ALIGNMENT below (reject
      // hits that aren't a genuine opposite wall); this area floor only
      // needs to catch the rare single/handful of aligned but still-
      // spurious hits slipping past that filter, not do the heavy lifting
      // itself — a real thin-wall problem still shows up well past 4mm².
      // Also relative to the whole part (1% of its surface, 20mm² floor): on a
      // large part a few mm² of mesh noise is not a thin wall. Hits closer
      // than MIN_HIT_DISTANCE_MM are coincident/duplicated faces (mesh
      // artifacts), not a wall a nozzle could extrude.
      let totalAreaMm2 = 0;
      for (let i = 0; i < triCount; i++) {
        const o = i * 9;
        const ux = positions[o + 3] - positions[o], uy = positions[o + 4] - positions[o + 1], uz = positions[o + 5] - positions[o + 2];
        const vx = positions[o + 6] - positions[o], vy = positions[o + 7] - positions[o + 1], vz = positions[o + 8] - positions[o + 2];
        totalAreaMm2 += Math.hypot(uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx) / 2;
      }
      totalAreaMm2 *= scale * scale;
      const MIN_THIN_AREA_MM2 = Math.max(20, totalAreaMm2 * 0.01);
      const MIN_HIT_DISTANCE_MM = 0.05 / scale;
      // A genuine thin wall's opposite face points roughly the same way the
      // ray travels (two near-parallel surfaces facing away from each
      // other) — texture noise on a detailed mesh tends to hit facets at
      // much more oblique angles, which this filters out. cos(60°) = 0.5:
      // hits more than 60° off the ray direction don't count.
      const MIN_HIT_NORMAL_ALIGNMENT = 0.5;
      const step = 1;
      const a = new THREE.Vector3(),
        b = new THREE.Vector3(),
        c = new THREE.Vector3(),
        centroid = new THREE.Vector3(),
        normal = new THREE.Vector3();
      let thinAreaMm2 = 0;
      const CHUNK_MS = 12;
      let chunkStart = performance.now();
      for (let i = 0; i < triCount; i += step) {
        if (fileRef.current !== targetFile) return; // superseded by a newer upload
        a.fromBufferAttribute(pos, i * 3);
        b.fromBufferAttribute(pos, i * 3 + 1);
        c.fromBufferAttribute(pos, i * 3 + 2);
        centroid.copy(a).add(b).add(c).divideScalar(3);
        normal.subVectors(b, a).cross(c.clone().sub(a)).normalize();
        if (normal.lengthSq() < 1e-8) continue;
        raycaster.set(centroid.clone().addScaledVector(normal, -1e-3), normal.clone().negate());
        raycaster.near = 0;
        raycaster.far = THRESHOLD_MM;
        const hits = raycaster.intersectObject(mesh, false);
        const hit = hits[0];
        const aligned = hit?.face && hit.face.normal.dot(raycaster.ray.direction) >= MIN_HIT_NORMAL_ALIGNMENT;
        if (hit && hit.distance >= MIN_HIT_DISTANCE_MM && hit.distance < THRESHOLD_MM && aligned) {
          const triArea = b.clone().sub(a).cross(c.clone().sub(a)).length() / 2;
          thinAreaMm2 += triArea * step * scale * scale;
          if (thinAreaMm2 >= MIN_THIN_AREA_MM2) {
            setThinWallWarning(true);
            geometry.disposeBoundsTree();
            geometry.dispose();
            mesh.material.dispose();
            return;
          }
        }
        if (performance.now() - chunkStart > CHUNK_MS) {
          await new Promise((r) => setTimeout(r, 0));
          chunkStart = performance.now();
        }
      }
      geometry.disposeBoundsTree();
      geometry.dispose();
      mesh.material.dispose();
    } catch {
      // best-effort — a parse hiccup just means no warning shown
    }
  }

  useEffect(() => {
    apiBaseRef.current = apiBase();

    async function loadMaterials() {
      const res = await api.getMaterials();
      if (!res.ok || !res.data) return;
      const list = (res.data as { materials: QuoteMaterial[] }).materials.filter((m) => m.colors.some((c) => c.inStock));
      setMaterials(list);
      setMaterial((cur) => {
        const found = list.find((m) => m.key === cur) || list[0];
        setColorId(found ? found.colors.find((c) => c.inStock)?.id ?? null : null);
        return found ? found.key : cur;
      });
    }
    async function loadDiscountTiers() {
      const res = await api.getDiscountTiers();
      if (res.ok && res.data && (res.data as { tiers: DiscountTier[] }).tiers.length) {
        setDiscountTiers((res.data as { tiers: DiscountTier[] }).tiers);
      }
    }
    loadMaterials();
    loadDiscountTiers();

    // Best-effort cleanup: if the tab closes (or the user navigates away)
    // with an analyzed quote never added to the cart, tell the server it
    // can delete the uploaded file right away instead of waiting for the
    // periodic sweep (see server/src/lib/quoteCleanup.ts). 'pagehide' not
    // 'beforeunload' — the latter is unreliable on mobile and can block
    // navigation with a confirm dialog in some browsers. sendBeacon never
    // blocks navigation either way.
    const discardListener = () => {
      const q = quoteRef.current;
      if (q && !addedToCartRef.current && apiBaseRef.current) {
        navigator.sendBeacon(apiBaseRef.current + "/quotes/" + q.id + "/discard");
      }
    };
    window.addEventListener("pagehide", discardListener);
    return () => {
      window.removeEventListener("pagehide", discardListener);
      clearTimeout(toastTimerRef.current || undefined);
      if (previewHandleRef.current) previewHandleRef.current.dispose();
      if (analysisPreviewHandleRef.current) analysisPreviewHandleRef.current.dispose();
      if (geometryWorkerRef.current) {
        geometryWorkerRef.current.terminate();
        geometryWorkerRef.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  function selectMaterial(key: string) {
    const mat = materials.find((m) => m.key === key);
    const firstColor = mat ? mat.colors.find((c) => c.inStock) : null;
    setMaterial(key);
    setColorId(firstColor ? firstColor.id : null);
    setAnalysisReady(false);
    setQuote(null);
  }
  // Re-render the preview once the material/color selection that just
  // reset the analysis has actually committed (renderPreview reads them
  // from state via its own closure/deps).
  useEffect(() => {
    if (file) renderPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [material, colorId]);

  function discountFor(q: number) {
    let pct = 0;
    for (const t of discountTiers) if (q >= t.minQty) pct = Math.max(pct, t.pct);
    return pct;
  }

  function setFile(f: File | null | undefined) {
    if (!f) return;
    if (!extOk(f.name)) {
      setFileError("Format non supporté — utilisez .stl, .obj ou .3mf");
      trackEvent("Devis - fichier refusé", { raison: "format" });
      return;
    }
    if (f.size > 150 * 1024 * 1024) {
      setFileError("Fichier trop volumineux (150 Mo max)");
      trackEvent("Devis - fichier refusé", { raison: "taille" });
      return;
    }
    // Real report: dropping a new file kept whatever scale was left over
    // from the previous one — meaningless (and easy to miss) for an
    // unrelated part, so a fresh upload always starts from 100% again.
    setScalePct(100);
    setCommittedScalePct(100);
    analysisRunRef.current++; // une analyse du fichier précédent devient obsolète
    beginProgress();
    setAnalyzing(false);
    setAnalysisReady(false);
    setAnalysisError(null);
    setQuote(null);
    setFileState(f);
    setFileError(null);
    trackEvent("Devis - fichier chargé");
  }
  // Also re-runs on `step`, not just `file`: previewRef's DOM node only
  // exists while step 1 is showing (see QuoteWizard.tsx's JSX), so coming
  // back to step 1 via goStep() needs a fresh render into the newly
  // (re)mounted node too, not just the initial upload. A useEffect — not a
  // setTimeout(fn, 0) — is what actually guarantees the DOM has committed
  // first: a bare setTimeout races the render/commit and can fire before
  // the ref is attached, silently rendering into nothing (confirmed live:
  // this was exactly what made step 3's "Analyse terminée" preview show an
  // empty box before this fix).
  useEffect(() => {
    if (file && step === 1) renderPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, step]);

  // Same reasoning as above, for the step-3 analysis preview: its DOM node
  // only exists once analysisReady is true (see QuoteWizard.tsx), so this
  // must wait for that commit rather than a same-tick setTimeout.
  useEffect(() => {
    if (step === 3 && analysisReady) renderAnalysisPreview();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [step, analysisReady]);

  // Analytics only: one event per step change (back or forward), but not at
  // mount on step 1 — the page view already counts that. The ref also keeps
  // React StrictMode's double effect run from sending it twice.
  const prevStepRef = useRef(1);
  useEffect(() => {
    if (prevStepRef.current === step) return;
    prevStepRef.current = step;
    trackEvent("Devis - étape", { etape: String(step) });
  }, [step]);

  function dropFile() {
    if (file) return;
    trackEvent("Devis - clic zone dépôt");
    fileInputRef.current?.click();
  }
  // Not in the original — added on request, to let someone swap the
  // uploaded file for a different one without reloading the page. Clears
  // everything that file fed into (size/preview/thin-wall flag and any
  // already-run analysis, since a different file invalidates all of it) and
  // disposes the live preview handle, matching what a fresh file selection
  // would already do via the [file, step] effect above.
  function removeFile() {
    if (previewHandleRef.current) {
      previewHandleRef.current.dispose();
      previewHandleRef.current = null;
    }
    if (fileInputRef.current) fileInputRef.current.value = "";
    analysisRunRef.current++; // annule (ignore) l'analyse en cours de l'ancien fichier
    beginProgress();
    setAnalyzing(false);
    setFileState(null);
    setFileError(null);
    setSizeMm(null);
    setThinWallWarning(false);
    setManifoldWarning(false);
    setWindingWarning(false);
    setTooComplexWarning(false);
    setPreviewUnavailable(false);
    setAnalysisReady(false);
    setAnalysisError(null);
    setCartError(null);
    setQuote(null);
  }
  function onFileInputChange(e: React.ChangeEvent<HTMLInputElement>) {
    setFile(e.target.files && e.target.files[0]);
  }
  function onDragOver(e: React.DragEvent) {
    e.preventDefault();
    if (!dragging) setDragging(true);
  }
  function onDragLeave(e: React.DragEvent) {
    e.preventDefault();
    setDragging(false);
  }
  function onDrop(e: React.DragEvent) {
    trackEvent("Devis - fichier déposé");
    e.preventDefault();
    setDragging(false);
    setFile(e.dataTransfer.files && e.dataTransfer.files[0]);
  }

  // Shared by blur/Enter (committing whatever's currently typed) and the
  // unit dropdown (switching units mid-edit implicitly commits the scale
  // too — there's no reason to leave a half-typed value stranded uncommitted
  // once the visitor's moved on to something else). Invalid/empty input
  // commits as 100%, same fallback effectiveScale() always had, and resets
  // the visible text back to a clean value instead of leaving garbage in
  // the field after blur.
  function commitScalePct() {
    const pct = typeof scalePct === "string" ? parseFloat(scalePct) : scalePct;
    const clean = Number.isFinite(pct) && pct > 0 ? Math.round(pct * 100) / 100 : 100;
    setScalePct(clean);
    setCommittedScalePct(clean);
    setTimeout(applyScalePreview, 0);
  }
  function onUnitChange(e: React.ChangeEvent<HTMLSelectElement>) {
    setUnit(e.target.value);
    commitScalePct();
  }
  function onScalePctChange(e: React.ChangeEvent<HTMLInputElement>) {
    setScalePct(e.target.value);
  }
  function onScalePctBlur() {
    commitScalePct();
  }
  function onScalePctKeyDown(e: React.KeyboardEvent<HTMLInputElement>) {
    if (e.key === "Enter") e.currentTarget.blur(); // triggers onScalePctBlur
  }
  function bumpScalePct(delta: number) {
    const cur = typeof scalePct === "string" ? parseFloat(scalePct) : scalePct;
    const next = Math.max(0.01, (Number.isFinite(cur) ? cur : 100) + delta);
    const clean = Math.round(next * 100) / 100;
    setScalePct(clean);
    setCommittedScalePct(clean);
    setTimeout(applyScalePreview, 0);
  }

  // Never lets a slow device (typically a weaker phone on a complex model —
  // real report: "impossible de slicer des pièces complexes" on mobile)
  // leave the visitor stuck indefinitely: past this deadline, treat it the
  // same as a failed/unavailable client slice (return null) and let
  // submitQuote() move on and submit without a claim, which is exactly what
  // makes the server do its own fallback slice instead (see
  // validateClaimedSlice/sliceModel in kiriSlicer.ts). The slow slice itself
  // isn't cancelled — Kiri:Moto's engine has no clean mid-slice abort this
  // project's wrapper exposes — it just keeps running in the background
  // with nobody left awaiting it; harmless, not a leak (the browser tab's
  // own resources, freed on navigation same as any other in-flight work).
  const CLIENT_SLICE_DEADLINE_MS = 3 * 60_000;
  function withDeadline<T>(promise: Promise<T>, ms: number): Promise<T | null> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), ms);
      promise.then(
        (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        () => {
          clearTimeout(timer);
          resolve(null);
        },
      );
    });
  }

  // Real client-side slice via Kiri:Moto (public/kiri-slicer.js) — the
  // primary path (see the Kiri:Moto plan): the visitor's own device
  // computes the real weight/time instead of queuing behind everyone
  // else's on the server. No manifold pre-check here — that already ran
  // and blocked at upload (see prepareOrientedModel), so anything reaching
  // this function has already passed it.
  // `positions`: the already-oriented flat array from prepareOrientedModel
  // (geometryWorker.js) — null means orientation itself failed/unavailable
  // for this file, in which case this returns null immediately and the
  // server's own full slice fallback handles everything (same best-effort
  // spirit as before).
  async function tryClientSlice(
    targetFile: File,
    positions: Float32Array | null,
    scaleFactor: number,
  ): Promise<{ weightG: number; estimatedTimeMin: number } | null> {
    if (!positions) return null;
    try {
      const mat = materials.find((m) => m.key === material);
      if (!mat) return null;

      const { sliceWithKiri } = await dynamicImport("/kiri-slicer.js");
      const layerHeightMm = CLIENT_QUALITY_LAYER_HEIGHT[quality] ?? 0.2;
      // Real bug (lady_dimitrescu, 130%: quoted ~71 EUR vs ~132 EUR real): the
      // oriented positions are at the file's own size, so without baking in the
      // unit/scale factor here the claimed weight/time were those of the 100%
      // part (~1/2.2 at 130%) while the server priced them as-is. Copy only when
      // needed — `positions` is the shared cached model (preview, thin-wall check).
      const slicePositions = scalePositions(positions, scaleFactor);
      const stats = await withDeadline<{ filamentMm: number; estimatedTimeMin: number }>(
        sliceWithKiri({
          orientedPositions: slicePositions,
          deviceJson: buildKiriDevice(),
          processJson: buildKiriProcess(quality, layerHeightMm, infill, material),
        }),
        CLIENT_SLICE_DEADLINE_MS,
      );
      if (!stats) return null; // timed out, or the slice itself failed/rejected
      if (fileRef.current !== targetFile) return null;
      return {
        weightG: filamentLengthToWeightG(stats.filamentMm, mat.densityGCm3),
        estimatedTimeMin: stats.estimatedTimeMin,
      };
    } catch (e) {
      console.warn("client-side kiri slice failed, server will fall back", e);
      return null;
    }
  }

  async function submitQuote() {
    if (!file || !colorId) {
      setAnalysisError("Options incomplètes — retournez à l'étape précédente.");
      return;
    }
    trackEvent("Devis - analyse lancée");
    setAnalyzing(true);
    setAnalysisError(null);
    setAnalysisContact(false);
    const targetFile = file;
    const run = ++analysisRunRef.current;
    const stale = () => analysisRunRef.current !== run || fileRef.current !== targetFile;
    // Étapes affichées : 0 = lecture du fichier (0 à 5 %), 1 = analyse de la
    // géométrie (5 à 70 %), 2 = calcul du prix (70 à 99 %), puis 100 %.
    const progressToken = beginProgress();
    const reportProgress = (pct: number, cap: number, stage: number) => {
      if (!stale()) advanceProgress(progressToken, pct, cap, stage);
    };
    reportProgress(0, 5, 0);
    const oriented = orientedModelPromiseRef.current ? await orientedModelPromiseRef.current : null;
    if (stale()) return; // superseded while awaiting orientation
    const positions = oriented ? oriented.positions : null;
    reportProgress(5, 70, 1);
    const thinWallPromise = checkThinWalls(targetFile, positions);
    const quoteScale = effectiveScale() || 1;
    const clientSlice = await tryClientSlice(targetFile, positions, quoteScale);
    if (stale()) return;
    reportProgress(70, 99, 2);
    if (!clientSlice) {
      // Pas de repli serveur : trop lourd pour l'hebergement. On oriente vers le contact.
      setAnalysisError(
        "Erreur de slice : l'analyse de ce fichier n'a pas abouti (fichier volumineux, appareil aux ressources limitées, connexion instable, ou incident de notre outil de découpe). Contactez-nous via le formulaire de contact avec votre fichier : nous établirons votre devis manuellement, rapidement.",
      );
      setAnalysisContact(true);
      setAnalyzing(false);
      return;
    }
    const res = await api.submitQuote({
      file: targetFile,
      material,
      colorId,
      quality,
      infillPct: infill,
      quantity: qty,
      scale: quoteScale,
      clientWeightG: clientSlice?.weightG,
      clientEstimatedTimeMin: clientSlice?.estimatedTimeMin,
      clientSliceScale: clientSlice ? quoteScale : undefined,
    });
    if (stale()) {
      // Fichier retiré/remplacé pendant l'envoi : on jette ce devis orphelin.
      const orphan = (res.data as { quote?: { id?: string } } | null)?.quote?.id;
      if (res.ok && orphan && apiBaseRef.current) navigator.sendBeacon(apiBaseRef.current + "/quotes/" + orphan + "/discard");
      return;
    }
    if (!res.ok) {
      const messages: Record<string, string> = {
        quote_disabled: "Le devis instantané est momentanément indisponible.",
        part_too_large: "Cette pièce dépasse le volume imprimable de toutes nos machines (max 330×320×325mm). Possibilité d'imprimer vos pièces en plusieurs morceaux, utilisez le formulaire de contact.",
        non_manifold_model: "Le modèle contient des erreurs de géométrie (maillage non étanche) — vérifiez le fichier dans votre logiciel de CAO.",
        inconsistent_normals: "Le maillage a des normales incohérentes (faces retournées) — réparez le fichier dans votre logiciel de CAO (fonction \"recalculer les normales\") puis réessayez.",
        part_too_thin: "Cette pièce est trop fine sur un axe (quasi plate) pour être imprimée telle quelle — vérifiez l'échelle ou le fichier.",
        part_too_complex: "Cette pièce est trop complexe (trop de triangles) pour être analysée par nos serveurs. Essayez de simplifier le maillage, ou contactez-nous directement avec votre fichier.",
        unreadable_file: "Fichier illisible — vérifiez qu'il s'agit bien d'un .stl, .obj ou .3mf valide.",
        slicing_failed: "L'analyse a échoué pour ce fichier. Contactez-nous si le problème persiste.",
        server_busy: "Nos serveurs sont momentanément très sollicités (beaucoup de devis en même temps). Réessayez dans quelques instants.",
        timeout: "L'analyse prend trop de temps pour ce fichier. Réessayez, ou contactez-nous directement si le problème persiste.",
        color_out_of_stock: "Cette couleur vient de passer en rupture de stock — choisissez-en une autre.",
        invalid_scale: "Échelle invalide — vérifiez l'unité et le pourcentage saisis à l'étape précédente.",
      };
      const errKey = (res.data as { error?: string } | null)?.error;
      trackEvent("Devis - erreur analyse", { code: errKey || "inconnu" });
      stopProgressTimer();
      setAnalyzing(false);
      setAnalysisError((errKey && messages[errKey]) || "Une erreur est survenue pendant l'analyse, réessayez.");
      return;
    }
    await thinWallPromise;
    if (stale()) return;
    reportProgress(100, 100, 3);
    // Laisse la barre afficher 100 % un court instant avant de passer au prix.
    await new Promise((r) => setTimeout(r, 600));
    if (stale()) return;
    setAnalyzing(false);
    setAnalysisReady(true);
    trackEvent("Devis - prix affiché");
    setQuote((res.data as { quote: QuoteResult }).quote);
    // Preview render is handled by the [step, analysisReady] effect above —
    // it needs the step-3 DOM node to exist first, which this setState
    // batch hasn't committed yet at this point in the function.
  }

  function next() {
    if (step === 1 && (!scaleFitsPrinter() || scalePartTooThin() || manifoldWarning || windingWarning || tooComplexWarning || orientationLoading)) {
      // Same conditions as the guard above, same priority order; analytics only.
      const raison = !scaleFitsPrinter()
        ? "echelle"
        : scalePartTooThin()
          ? "trop_fin"
          : manifoldWarning
            ? "maillage"
            : windingWarning
              ? "normales"
              : tooComplexWarning
                ? "trop_complexe"
                : "chargement";
      trackEvent("Devis - blocage étape 1", { raison });
      return;
    }
    const nextStep = Math.min(4, step + 1);
    setStep(nextStep);
    if (nextStep === 3 && !analysisReady && !analyzing) submitQuote();
    // Re-entering step 3 with analysisReady already true is handled by the
    // [step, analysisReady] effect above (step changing is enough to
    // re-trigger it here, since analysisReady doesn't change in that case).
  }
  function goStep(n: number) {
    if (n >= step) return;
    setStep(n);
    setCartError(null);
    // Re-rendering into step 1's remounted previewRef node is handled by
    // the [file, step] effect above.
    // Going back to step 2 (material/quality/infill/qty) invalidates the
    // analysis done for the settings the visitor is about to change —
    // without this, next() at line ~455 sees analysisReady still true from
    // the previous run and skips submitQuote() entirely, showing stale
    // price/weight for options that were never actually re-sliced.
    if (n < 3 && analysisReady) {
      setAnalysisReady(false);
      setQuote(null);
    }
  }
  function retryAnalysis() {
    setAnalysisError(null);
    submitQuote();
  }

  async function addToCart() {
    if (!quote) return;
    setCartError(null);
    const res = await api.addCartItem(quote.id, quote.quantity);
    if (!res.ok) {
      trackEvent("Devis - erreur panier");
      setCartError("Impossible d'ajouter au panier, réessayez.");
      return;
    }
    addedToCartRef.current = true;
    trackEvent("Devis - ajout panier");
    window.dispatchEvent(new Event("nasap3d-cart-changed"));
    setShowAddedToast(true);
    clearTimeout(toastTimerRef.current || undefined);
    toastTimerRef.current = setTimeout(() => setShowAddedToast(false), 4000);
  }

  return {
    step,
    file,
    fileError,
    dragging,
    previewUnavailable: previewUnavailable && !previewLoading,
    previewLoading,
    unit,
    scalePct,
    sizeMm,
    thinWallWarning,
    manifoldWarning,
    windingWarning,
    tooComplexWarning,
    orientationLoading,
    infillDropdownOpen,
    setInfillDropdownOpen,
    materialDropdownOpen,
    setMaterialDropdownOpen,
    qualityDropdownOpen,
    setQualityDropdownOpen,
    material,
    colorId,
    setColorId,
    infill,
    setInfill,
    quality,
    setQuality,
    qty,
    setQty,
    showDiscountInfo,
    setShowDiscountInfo,
    analyzing,
    progress,
    analysisReady,
    analysisError,
    analysisContact,
    cartError,
    quote,
    showAddedToast,
    materials,
    discountTiers,
    fileInputRef,
    previewRef,
    analysisPreviewRef,
    effectiveScale,
    scaleFitsPrinter,
    scalePartTooThin,
    selectMaterial,
    discountFor,
    dropFile,
    removeFile,
    onFileInputChange,
    onDragOver,
    onDragLeave,
    onDrop,
    onUnitChange,
    onScalePctChange,
    onScalePctBlur,
    onScalePctKeyDown,
    bumpScalePct,
    next,
    goStep,
    retryAnalysis,
    addToCart,
    zoomIn: () => previewHandleRef.current?.zoomIn?.(),
    zoomOut: () => previewHandleRef.current?.zoomOut?.(),
    setAnalysisReady,
    setQuote,
  };
}
