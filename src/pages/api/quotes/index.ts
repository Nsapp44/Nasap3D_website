import { mkdtemp, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { apiHandler, json, jsonError } from "../../../lib/api/handler";
import { getSessionUser } from "../../../lib/api/auth";
import { getOrCreateGuestSessionId } from "../../../lib/api/cookies";
import { prisma } from "../../../lib/server/prisma";
import { newFileKey, saveFile } from "../../../lib/server/storage";
import {
  getModelInfo,
  pickPrinter,
  sliceModel,
  loadTrianglesFromFile,
  exportTransformedStl,
  validateClaimedSlice,
  MAX_FALLBACK_SLICE_TRIANGLES,
} from "../../../lib/server/kiriSlicer";
import { computePrice } from "../../../lib/server/pricing";
import { toTtc } from "../../../lib/vat";
import { isClaimedScaleConsistent } from "../../../lib/quoteScale";
import { applyTransform, suggestOrientation } from "../../../lib/server/orientation";
import { enforceRateLimit, checkRateLimit, clientIp } from "../../../lib/api/rateLimit";
import { acquireUploadSlot, acquireFallbackSliceSlot, estimateUploadWeightMB } from "../../../lib/server/concurrencyGuard";

const ALLOWED_EXT = new Set([".stl", ".obj", ".3mf"]);
// 150MB, not the 500MB this was briefly raised to — reconsidered once
// MAX_QUOTE_TRIANGLES (below) became the real, tested protection: at that
// guard's 1.5M-triangle ceiling, a binary STL (50 bytes/triangle) tops out
// around 75MB anyway, so anything between 150MB and 500MB was already
// guaranteed to get rejected downstream regardless of this check. This
// still earns its place as a cheap FIRST line of defense, though — it
// runs on the raw upload size before any parsing/buffering happens at
// all, unlike the triangle-count guard which necessarily runs after.
const MAX_FILE_BYTES = 150 * 1024 * 1024;
// Real, reproduced OOM crash (this session, `docker events`: a genuine
// `container oom` -> `die (exitCode=137)` on prod's actual ~512MB RAM) from
// a ~1.1M-triangle STL (57MB) — and NOT only through kiriSlicer.ts's own
// full-slice fallback (which already has its own, later, narrower guard):
// the SAME crash reproduced on the ordinary path too, client-side slice
// succeeding normally, no fallback ever attempted. The parse-into-our-own
// Triangle[]-then-applyTransform-then-getModelInfo pipeline just below runs
// unconditionally for every submission (it's how the server independently
// re-derives bbox/volume/manifold to sanity-check whatever the client
// claims — see validateClaimedSlice below) — for a mesh this large, that
// alone is apparently enough to exhaust a 512MB container, well before
// sliceModel() ever gets a chance to run or reject anything. MAX_FILE_BYTES
// above wasn't tight enough to catch this on its own even before this
// comment's own reconsideration — a 57MB file that crashes the container
// was already only 11-38% of either cap. Rejecting by triangle count
// (exact, format-agnostic, known right after parsing)
// here, before any of that downstream work runs, protects the one thing
// that matters most: the shared container survives even when this specific
// visitor's part can't be quoted through this pipeline.
//
// History: 500k (then 600k) was reached by guessing/bisecting around the
// OLD nested-object Triangle[] representation, which cost ~400+ bytes per
// triangle in V8 (a real object plus 4 nested arrays per triangle, on top
// of the 9 actual numbers) — confirmed via docker events (`container oom`
// -> `die (exitCode=137)`) at both 512MB (100,943 triangles safe, 354,534
// fatal) and 1.5GB (354,534 safe, ~1.1M still fatal) hosts. That
// representation has since been replaced (see orientation.ts's own header
// comment) with a flat Float32Array — 36 bytes/triangle, no per-triangle
// allocation at all, roughly a 10x reduction, which is what makes a value
// this much higher than the old one reasonable at all.
//
// 1.5M (deliberately below the 3M the bytes/triangle math alone would
// suggest) is a real, tested value at 1.5GB — comfortable margin above the
// ~1.1M-triangle file that motivated this rewrite in the first place (the
// same file the visitor's own browser already sliced successfully client-
// side in ~40s, but that never priced *at all* server-side before this
// fix, since even the cheap verification step crashed the container).
// Re-verify under a real memory cap (see this session's own docker-events
// method) before raising this further, or if the host's actual RAM changes.
const MAX_QUOTE_TRIANGLES = 1_500_000;
// Scale is a raw multiplication factor, not a percentage (client sends
// unitMultiplier × pct/100 already combined). Bounds cover the realistic
// unit-mistake range (mm↔inch ≈25.4×, mm↔m ≈1000×) with margin either way,
// while still rejecting garbage input outright.
const MIN_SCALE = 0.001;
const MAX_SCALE = 2000;
// Last-resort release for the concurrency-guard slot below, independent of
// this handler's own try/finally. Deliberately set just ABOVE
// server-entry.mjs's own `server.server.requestTimeout = 480_000` (Node's
// hard kill on the whole request, headers+body, confirmed live to destroy
// the raw socket with zero application-level log output when it fires) —
// so this timer can only ever fire *after* Node has already guaranteed the
// underlying connection (and its memory) is gone. Without this, a request
// killed that way — if its own promise chain never settles, which the
// requestTimeout comment in server-entry.mjs flags as the observed
// behavior — would leak its slot forever instead of just until the next
// deploy. The gate's release closure is idempotent, so this racing the
// handler's own normal finally is safe either way.
const UPLOAD_GATE_HOLD_CEILING_MS = 500_000;

function quotePublicView(
  q: {
    id: string;
    fileName: string;
    volumeCm3: number | null;
    weightG: number | null;
    estimatedTimeMin: number | null;
    unitPriceCents: number | null;
    totalPriceCents: number | null;
    quantity: number;
    infillPct: number;
    status: string;
    material: { key: string; label: string };
    color: { colorName: string; colorHex: string };
    quality: { key: string; label: string };
  },
  discountPct: number,
) {
  return {
    id: q.id,
    fileName: q.fileName,
    material: q.material.key,
    materialLabel: q.material.label,
    colorName: q.color.colorName,
    colorHex: q.color.colorHex,
    quality: q.quality.key,
    qualityLabel: q.quality.label,
    infillPct: q.infillPct,
    quantity: q.quantity,
    volumeCm3: q.volumeCm3,
    weightG: q.weightG,
    estimatedTimeMin: q.estimatedTimeMin,
    // Stocké HT en base ; le client voit du TTC (converti une seule fois ici).
    unitPriceCents: q.unitPriceCents == null ? null : toTtc(q.unitPriceCents),
    totalPriceCents: q.totalPriceCents == null ? null : toTtc(q.totalPriceCents),
    discountPct,
    status: q.status,
  };
}

// Direct port of POST /quotes — the real quote engine: uploads a 3D model,
// trusts the client's own Kiri:Moto slice once validated (or falls back to
// a real server-side slice, rare), computes the price. Sans limite, un
// script qui boucle dessus peut déclencher le filet de secours serveur (le
// plus coûteux du site en CPU) et remplir le stockage/la base à volonté.
export const POST = apiHandler(async (context) => {
  enforceRateLimit(`quotes:post:${clientIp(context)}`, 15, 60_000);
  if (!checkRateLimit(`quotes:${clientIp(context)}`, 100, 60 * 60 * 1000)) {
    return jsonError(429, "too_many_requests");
  }

  const settings = await prisma.settings.findUnique({ where: { id: 1 } });
  if (!settings?.quoteEnabled) {
    return jsonError(403, "quote_disabled");
  }

  // Acquired *before* reading the body on purpose: Node/undici only buffers
  // the incoming request into memory once something reads the stream (i.e.
  // formData() just below), so a request queued on this gate before that
  // point costs almost nothing while it waits — see concurrencyGuard.ts for
  // the full reasoning and the plan doc for the measurements behind the
  // numbers. Weighed off the raw Content-Length header, the only file-size
  // signal available this early (the parsed File's own .size isn't known
  // until after formData() has already buffered everything).
  const contentLengthHeader = context.request.headers.get("content-length");
  // Reject before any slot/body read: missing/invalid length -> 411, too big -> 413.
  const contentLength = contentLengthHeader !== null && /^\d+$/.test(contentLengthHeader.trim()) ? Number(contentLengthHeader) : NaN;
  if (!Number.isFinite(contentLength)) return jsonError(411, "length_required");
  if (contentLength > MAX_FILE_BYTES) return jsonError(413, "file_too_large");
  const weightMB = estimateUploadWeightMB(contentLength);
  const releaseUploadSlot = await acquireUploadSlot(weightMB);
  const uploadSlotSafetyTimer = setTimeout(releaseUploadSlot, UPLOAD_GATE_HOLD_CEILING_MS);

  try {
    const form = await context.request.formData().catch(() => null);
    if (!form) return jsonError(400, "invalid_body");
    const file = form.get("file");
    if (!(file instanceof File)) return jsonError(400, "missing_file");
    if (file.size > MAX_FILE_BYTES) return jsonError(413, "file_too_large");

    const fileName = file.name;
    const ext = path.extname(fileName).toLowerCase();
    if (!ALLOWED_EXT.has(ext)) return jsonError(400, "unsupported_file_type");

    const materialKey = String(form.get("material") ?? "");
    const colorId = String(form.get("colorId") ?? "");
    const qualityKey = String(form.get("quality") ?? "");
    const infillPct = parseInt(String(form.get("infillPct") ?? ""), 10);
    const quantity = Math.min(2000, Math.max(1, parseInt(String(form.get("quantity") ?? ""), 10) || 1));
    const scaleRaw = form.get("scale");
    const scale = scaleRaw !== null ? parseFloat(String(scaleRaw)) : 1;

    // Optional real slice result from the visitor's own browser (Kiri:Moto,
    // see public/kiri-slicer.js + useQuoteWizard.ts) — the primary path.
    // Absent entirely (older client, WASM unavailable, weak device, timeout)
    // or rejected by validateClaimedSlice() below both fall back to the rare
    // server-side full slice (role 3, see kiriSlicer.ts).
    const clientWeightRaw = form.get("clientWeightG");
    const clientTimeRaw = form.get("clientEstimatedTimeMin");
    const clientSliceScaleRaw = form.get("clientSliceScale");
    const clientSliceScale = clientSliceScaleRaw !== null ? parseFloat(String(clientSliceScaleRaw)) : null;
    // Un tranchage fait a une autre echelle que le devis (ancien client en cache,
    // valeur forgee) est ignore : repli serveur, qui tranche le maillage a l'echelle.
    const claimedSlice =
      clientWeightRaw !== null && clientTimeRaw !== null && isClaimedScaleConsistent(clientSliceScale, scale)
        ? { weightG: parseFloat(String(clientWeightRaw)), estimatedTimeMin: parseFloat(String(clientTimeRaw)) }
        : null;

    if (!materialKey || !colorId || !qualityKey || !Number.isFinite(infillPct)) {
      return jsonError(400, "invalid_body");
    }
    if (infillPct < 0 || infillPct > 100) return jsonError(400, "invalid_infill");
    if (!Number.isFinite(scale) || scale < MIN_SCALE || scale > MAX_SCALE) {
      return jsonError(400, "invalid_scale");
    }

    const [material, quality] = await Promise.all([
      prisma.material.findUnique({ where: { key: materialKey }, include: { colors: true } }),
      prisma.qualityProfile.findUnique({ where: { key: qualityKey } }),
    ]);
    if (!material || !material.active) return jsonError(400, "unknown_material");
    if (!quality || !quality.active) return jsonError(400, "unknown_quality");
    const color = material.colors.find((c) => c.id === colorId);
    if (!color) return jsonError(400, "unknown_color");
    if (!color.inStock) return jsonError(409, "color_out_of_stock");

    const fileBuffer = Buffer.from(await file.arrayBuffer());
    const dir = await mkdtemp(path.join(tmpdir(), "nasap3d-upload-"));
    // Fixed name + whitelisted extension: the client filename never touches
    // the filesystem (path traversal). Parsers only use the buffer and ext.
    const tmpPath = path.join(dir, `upload${ext}`);
    try {
      await writeFile(tmpPath, fileBuffer);

      // Everything downstream (orientation, bbox/volume/manifold check,
      // server-side slice fallback, final stored file) works off one common
      // triangle list — STL/OBJ parsed directly, 3MF unzipped+parsed once
      // here (threeMfParse.ts). No PrusaSlicer subprocess involved at any
      // point anymore.
      let rawTriangles;
      try {
        rawTriangles = await loadTrianglesFromFile(tmpPath, ext);
      } catch (e) {
        // Binary STL's own pre-parse guard (orientation.ts's
        // parseStlTriangles, MAX_STL_TRIANGLES) throws with this prefix
        // *before* building the triangle array — the only format where the
        // header hands us the count for free ahead of the expensive work.
        // Everything else still only gets the coarser post-parse check right
        // below, since OBJ/3MF have no equivalent cheap up-front count.
        if (e instanceof Error && e.message.startsWith("part_too_complex")) {
          return jsonError(422, "part_too_complex");
        }
        console.warn("loadTrianglesFromFile failed", e);
        return jsonError(400, "unreadable_file");
      }
      // See MAX_QUOTE_TRIANGLES's own comment — before any of the expensive
      // transform/analysis work below runs, not after. The only safety net
      // left for OBJ/3MF (text/XML formats with no cheap up-front triangle
      // count) and ASCII STL — binary STL never reaches here with an
      // oversized count, it's already rejected inside loadTrianglesFromFile.
      // rawTriangles is a flat Positions array (9 numbers/triangle, see
      // orientation.ts) — .length alone is the float count, not the triangle
      // count.
      if (rawTriangles.length / 9 > MAX_QUOTE_TRIANGLES) {
        return jsonError(422, "part_too_complex");
      }

      // Best-effort print-orientation suggestion — scored on the raw,
      // unscaled geometry (rotation is scale-independent) before anything
      // else runs. Never fails the quote on its own: an unusual/degenerate
      // mesh just falls back to no rotation (0, 0), same as before this
      // feature existed.
      let rotateXDeg = 0,
        rotateYDeg = 0;
      try {
        const suggestion = suggestOrientation(rawTriangles);
        if (suggestion) {
          rotateXDeg = suggestion.rotateXDeg;
          rotateYDeg = suggestion.rotateYDeg;
          console.info("suggestOrientation", suggestion);
        }
      } catch (e) {
        console.warn("suggestOrientation failed, printing as-uploaded", e);
      }
      const transform = { scale, rotateXDeg, rotateYDeg };
      const triangles = applyTransform(rawTriangles, transform);

      const info = await getModelInfo(triangles);
      // Blocks right away, at upload — matches the client's own identical
      // check (orientationSuggest.js's checkManifoldAndParts) so a genuinely
      // broken file never even reaches a slice attempt, client or server, and
      // a flood of them never costs the server a real sliceModel() subprocess.
      // Bad-edge-fraction heuristic with a 1% tolerance — confirmed live that
      // the stricter Manifold-library check (elalish/manifold, a real CSG-
      // grade geometry kernel — tried first, then dropped for this gate)
      // rejects two real, genuinely printable customer files outright
      // (NotManifold, no tolerance) while this heuristic correctly accepts
      // both (0.007% and 0.26% bad edges, both well under 1%) and still flags
      // real breakage (a genuine hole pushes this into the tens of percent).
      if (!info.manifold) return jsonError(400, "non_manifold_model");
      // Real, reproduced bug: a customer file (a cylinder) was topologically
      // closed/manifold (passes the check above fine) but had roughly half
      // its triangles wound the wrong way — computeMeshVolumeMm3's volume
      // sum needs consistent winding to mean anything, so it silently came
      // out ~0 for an obviously real, non-empty part, and the same broken
      // mesh would go on to confuse the real slicing engine too (it also
      // needs consistent outward normals to tell solid from void). See
      // checkWindingConsistent's own comment (orientation.ts) for the exact
      // threshold and how it was calibrated against every real test file
      // available this session, not just this one repro.
      if (!info.consistentWinding) return jsonError(400, "inconsistent_normals");
      // Real, reproduced bug: a genuinely flat/near-2D part (confirmed on a
      // real customer file — bounding box exactly 0mm on one axis, a plate
      // with zero real thickness) passes the manifold check fine (it's a
      // closed, watertight-by-construction shell, just a degenerate one) but
      // then hangs/errors deep inside the real slicing engine (client AND
      // server fallback both use the same engine) — a solid with ~0 usable
      // thickness has no meaningful shells/perimeters to generate. Checked
      // on info.sizeXMm/Y/Z, i.e. AFTER scale + the suggested rotation are
      // baked in (see applyTransform above) — this is the part's actual
      // final printable footprint, not just however it happened to be
      // oriented in the uploaded file, so a normally-thick part rotated flat
      // by mistake isn't wrongly caught here (suggestOrientation already
      // steers away from that), only a part that's genuinely too thin on
      // every axis it could stand on. 0.4mm is a real physical floor, not
      // just a degenerate-geometry catch: it's a typical FDM nozzle's own
      // minimum line width, so anything thinner than that on ANY axis has
      // no wall a real nozzle could even extrude, regardless of whether the
      // slicing engine itself would hang on it.
      const MIN_DIMENSION_MM = 0.4;
      if (Math.min(info.sizeXMm, info.sizeYMm, info.sizeZMm) < MIN_DIMENSION_MM) {
        return jsonError(400, "part_too_thin");
      }
      const printer = pickPrinter(info);
      if (!printer) return jsonError(400, "part_too_large");

      // Trust the client's own real slice (role 1) only if it passes the
      // cheap plausibility check (role 2, pure JS, no engine) — otherwise
      // fall back to a real server-side Kiri:Moto slice (role 3, rare: no
      // client result at all, or the client's numbers look fabricated).
      let sliced: { weightG: number; estimatedTimeMin: number; volumeCm3: number } | null = null;
      if (claimedSlice && validateClaimedSlice(info, { infillPct, densityGCm3: material.densityGCm3 }, claimedSlice)) {
        sliced = {
          weightG: claimedSlice.weightG,
          estimatedTimeMin: claimedSlice.estimatedTimeMin,
          volumeCm3: claimedSlice.weightG / material.densityGCm3,
        };
      } else if (triangles.length / 9 > MAX_FALLBACK_SLICE_TRIANGLES) {
        // Known in advance to be over sliceModel()'s own ceiling — skip the
        // scarce fallback-slice lock entirely rather than occupying it (and
        // its short queue) for a request that's guaranteed to fail anyway,
        // which would otherwise crowd out a smaller file that could
        // actually use that slot. Same outcome (slicing_failed below) as
        // letting sliceModel() throw its own kiri_fallback_too_complex.
        if (claimedSlice) console.warn("client-submitted slice rejected by validateClaimedSlice, too complex for fallback", claimedSlice);
        sliced = null;
      } else {
        if (claimedSlice) console.warn("client-submitted slice rejected by validateClaimedSlice, falling back", claimedSlice);
        // Separate, stricter, near-exclusive lock (capacity 1, container-
        // wide) around this specific real child-process slice — the
        // highest, least-bounded memory risk on this whole route (see
        // kiriSlicer.ts's own comment on a real, reproduced OOM from this
        // exact subprocess), and rare (only reached when the visitor's own
        // browser slice is missing or fails validateClaimedSlice above).
        const releaseFallbackSlot = await acquireFallbackSliceSlot();
        try {
          sliced = await sliceModel(triangles, {
            printer,
            materialKey: material.key,
            qualityKey: quality.key,
            layerHeightMm: quality.layerHeightMm,
            densityGCm3: material.densityGCm3,
            infillPct,
          }).catch((e) => {
            console.warn("sliceModel failed", e);
            return null;
          });
        } finally {
          releaseFallbackSlot();
        }
      }
      if (!sliced) return jsonError(422, "slicing_failed");

      const tiers = await prisma.discountTier.findMany({ orderBy: { minQty: "asc" } });
      const price = computePrice({
        weightG: sliced.weightG,
        estimatedTimeMin: sliced.estimatedTimeMin,
        pricePerKgCents: material.pricePerKgCents,
        hourlyRateCents: settings.hourlyRateCents,
        minUnitPriceCents: settings.minUnitPriceCents,
        quantity,
        discountTiers: tiers,
      });

      // The file kept in storage (re-downloaded later for real production,
      // and re-used for every later preview — cart, "Analyse terminée",
      // admin) always has scale AND the suggested orientation actually baked
      // into its geometry, so it never again needs any client-side transform
      // to match what was priced/sliced. Always .stl output regardless of
      // the original format (.obj/.3mf get normalized too — fileName keeps
      // its original extension for display purposes only, the stored bytes
      // are the real, final mesh). Cheap now (pure JS, no subprocess), unlike
      // the old PrusaSlicer version, so no need to skip it when transform is
      // a no-op.
      const storedBuffer = exportTransformedStl(rawTriangles, transform);

      const fileKey = newFileKey(fileName);
      await saveFile(fileKey, storedBuffer);

      const user = await getSessionUser(context);
      const sessionId = user ? null : getOrCreateGuestSessionId(context.cookies);

      const quoteJob = await prisma.quoteJob.create({
        data: {
          userId: user?.id,
          sessionId: sessionId ?? undefined,
          fileKey,
          fileName,
          fileSizeBytes: storedBuffer.length,
          materialId: material.id,
          colorId: color.id,
          qualityId: quality.id,
          infillPct,
          scale,
          quantity,
          volumeCm3: sliced.volumeCm3,
          bboxXMm: info.sizeXMm,
          bboxYMm: info.sizeYMm,
          bboxZMm: info.sizeZMm,
          weightG: sliced.weightG,
          estimatedTimeMin: sliced.estimatedTimeMin,
          unitPriceCents: price.unitPriceCents,
          totalPriceCents: price.totalCents,
          status: "ANALYZED",
        },
        include: { material: true, color: true, quality: true },
      });

      return json({ quote: quotePublicView(quoteJob, price.discountPct) }, { status: 201 });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  } finally {
    clearTimeout(uploadSlotSafetyTimer);
    releaseUploadSlot();
  }
});
