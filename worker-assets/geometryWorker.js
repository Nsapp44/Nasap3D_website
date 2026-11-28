// Runs the upload-time file→triangles→orientation→manifold-check pipeline
// off the main thread — this used to run inline in useQuoteWizard.ts's
// prepareOrientedModel, blocking page interaction/scrolling for the whole
// duration on a large file (confirmed live: ~700ms-5s depending on format
// and triangle count). A module worker (see the `{ type: 'module' }` at its
// construction in useQuoteWizard.ts) so plain `import` works here the same
// as everywhere else in this project.
//
// Only ever posts back the flat positions array, never the oriented
// Triangle[] itself: every consumer downstream (preview render, thin-wall
// check, slice) already converts Triangle[] into exactly this flat shape
// before using it (see trianglesToPositions) — sending the nested
// Triangle[] across postMessage would structured-clone millions of small
// objects/arrays for a large mesh, genuinely slower than just deriving the
// flat array once here and transferring it (Transferable, no copy, close to
// free even for a large buffer).
import { loadTriangles, orientTriangles, trianglesToPositions } from "/kiri-slicer.js";
import { checkManifoldAndParts, checkWindingConsistent } from "/orientationSuggest.js";
// Import d'espace de noms en plus : un /orientationSuggest.js plus ancien (sans
// analyzeBinaryStl) ne doit pas empêcher ce worker de se charger.
import * as orientationModule from "/orientationSuggest.js";

self.onmessage = async (event) => {
  const { id, fileBuffer, ext } = event.data;
  // Progression pour la barre du devis : fraction faite (0..1) et plafond de
  // l'étape en cours (la barre avance doucement vers ce plafond sans jamais le
  // dépasser). Clé `progressId`, jamais `id` : `id` désigne la réponse finale
  // (voir runInGeometryWorker, qui résout sa promesse sur ce champ).
  const report = (progress, progressCap) => self.postMessage({ progressId: id, progress, progressCap });
  try {
    // STL binaire : chemin rapide à tableaux plats (même résultat, voir
    // analyzeBinaryStl). STL ASCII, OBJ et 3MF gardent le chemin ci-dessous.
    const fast = ext === ".stl" && orientationModule.analyzeBinaryStl ? orientationModule.analyzeBinaryStl(fileBuffer, report) : null;
    if (fast) {
      self.postMessage({ id, positions: fast.positions, manifold: fast.manifold, consistentWinding: fast.consistentWinding }, [fast.positions.buffer]);
      return;
    }
    report(0, 0.4);
    const rawTriangles = await loadTriangles(fileBuffer, ext, (f) => report(0.4 * f, 0.4));
    report(0.4, 0.6);
    const triangles = await orientTriangles(rawTriangles);
    report(0.6, 0.9);
    const { manifold } = checkManifoldAndParts(triangles);
    report(0.9, 0.95);
    const consistentWinding = checkWindingConsistent(triangles);
    report(0.95, 0.99);
    const positions = trianglesToPositions(triangles);
    self.postMessage({ id, positions, manifold, consistentWinding }, [positions.buffer]);
  } catch (e) {
    self.postMessage({ id, error: e && e.message ? e.message : String(e) });
  }
};
