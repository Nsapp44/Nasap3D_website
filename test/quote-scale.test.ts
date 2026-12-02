import { describe, it, expect } from "vitest";
import { scalePositions, isClaimedScaleConsistent } from "../src/lib/quoteScale";
import { applyTransform, computeMeshVolumeMm3, computeBoundingBox } from "../src/lib/server/orientation";
import { validateClaimedSlice, type ModelInfo } from "../src/lib/server/kiriSlicer";
import { computePrice } from "../src/lib/server/pricing";

// Cube de cote `size` mm : 12 triangles, positions Float32Array (9 floats/triangle), faces vers l'exterieur.
function cube(size: number): Float32Array {
  const L = size;
  const v: [number, number, number][] = [
    [0, 0, 0], [L, 0, 0], [L, L, 0], [0, L, 0],
    [0, 0, L], [L, 0, L], [L, L, L], [0, L, L],
  ];
  const tris = [
    [0, 3, 2], [0, 2, 1], // bas
    [4, 5, 6], [4, 6, 7], // haut
    [0, 1, 5], [0, 5, 4], // avant
    [3, 7, 6], [3, 6, 2], // arriere
    [0, 4, 7], [0, 7, 3], // gauche
    [1, 2, 6], [1, 6, 5], // droite
  ];
  const out = new Float32Array(tris.length * 9);
  tris.forEach((t, i) => t.forEach((idx, j) => out.set(v[idx], i * 9 + j * 3)));
  return out;
}

const rel = (a: number, b: number) => Math.abs(a - b) / Math.abs(b);

describe("scalePositions", () => {
  const pos = cube(20);
  const vol100 = computeMeshVolumeMm3(pos);

  it("le cube 20 mm vaut 8000 mm3 (controle du helper)", () => {
    expect(pos.length).toBe(12 * 9);
    expect(vol100).toBeCloseTo(8000, 3);
  });

  it.each([0.5, 1, 1.3])("echelle %s : volume = volume100 x s^3", (s) => {
    const scaled = scalePositions(pos, s);
    expect(rel(computeMeshVolumeMm3(scaled), vol100 * s ** 3)).toBeLessThan(1e-3);
  });

  it("ne mute pas l'entree", () => {
    const input = cube(20);
    const snapshot = Float32Array.from(input);
    const out = scalePositions(input, 1.3);
    expect(out).not.toBe(input);
    expect(Array.from(input)).toEqual(Array.from(snapshot));
  });

  it("s = 1 renvoie l'entree telle quelle", () => {
    expect(scalePositions(pos, 1)).toBe(pos);
  });
});

describe("navigateur = serveur", () => {
  const pos = cube(20);
  it.each([0.5, 1, 1.3])("volume scalePositions == applyTransform pour s = %s", (s) => {
    const browser = computeMeshVolumeMm3(scalePositions(pos, s));
    const server = computeMeshVolumeMm3(applyTransform(pos, { scale: s, rotateXDeg: 0, rotateYDeg: 0 }));
    expect(rel(browser, server)).toBeLessThan(1e-6);
  });
});

describe("le prix suit l'echelle", () => {
  const DENSITY = 1.26; // PLA g/cm3
  const INFILL = 40;
  const TIME_MIN_PER_CM3 = 0.3; // temps proportionnel au volume
  const rates = { pricePerKgCents: 2200, hourlyRateCents: 500, minUnitPriceCents: 890, quantity: 1, discountTiers: [] };

  function priceAt(positions: Float32Array, s: number) {
    const vol = computeMeshVolumeMm3(scalePositions(positions, s));
    const weightG = (vol / 1000) * DENSITY * Math.min(1, INFILL / 100 + 0.15);
    const estimatedTimeMin = (vol / 1000) * TIME_MIN_PER_CM3;
    return { weightG, estimatedTimeMin, ...computePrice({ weightG, estimatedTimeMin, ...rates }) };
  }

  const big = cube(100);

  it("poids et temps proportionnels au volume (s^3)", () => {
    const p1 = priceAt(big, 1);
    const p13 = priceAt(big, 1.3);
    expect(rel(p13.weightG, p1.weightG * 1.3 ** 3)).toBeLessThan(1e-3);
    expect(rel(p13.estimatedTimeMin, p1.estimatedTimeMin * 1.3 ** 3)).toBeLessThan(1e-3);
  });

  it("prix(1.3) > prix(1) > prix(0.5)", () => {
    const a = priceAt(big, 0.5).unitPriceCents;
    const b = priceAt(big, 1).unitPriceCents;
    const c = priceAt(big, 1.3).unitPriceCents;
    expect(c).toBeGreaterThan(b);
    expect(b).toBeGreaterThan(a);
  });

  it("prix(1.3)/prix(1) hors plancher est entre 1.69 et 2.2", () => {
    const b = priceAt(big, 1).unitPriceCents;
    const c = priceAt(big, 1.3).unitPriceCents;
    expect(b).toBeGreaterThan(rates.minUnitPriceCents);
    const ratio = c / b;
    expect(ratio).toBeGreaterThan(1.69);
    expect(ratio).toBeLessThan(2.2);
  });
});

describe("isClaimedScaleConsistent (echelle declaree par le client)", () => {
  it.each<[number | null, number, boolean]>([
    [null, 1.3, false],
    [1, 1.3, false],
    [1.3, 1.3, true],
    [1.3000001, 1.3, true],
    [null, 1, true],
    [1, 1, true],
    [1.3, 1, false],
    [NaN, 1.3, false],
    [1.3, NaN, false],
    [null, 0.5, false],
    [0.5, 0.5, true],
  ])("(%s, %s) -> %s", (claimed, scale, expected) => {
    expect(isClaimedScaleConsistent(claimed, scale)).toBe(expected);
  });
});

describe("validateClaimedSlice", () => {
  const DENSITY = 1.26;
  const scaled = scalePositions(cube(100), 1.3);
  const bbox = computeBoundingBox(scaled);
  const info: ModelInfo = {
    sizeXMm: bbox.sizeXMm,
    sizeYMm: bbox.sizeYMm,
    sizeZMm: bbox.sizeZMm,
    volumeMm3: computeMeshVolumeMm3(scaled),
    manifold: true,
    parts: 1,
    consistentWinding: true,
  };
  const solidWeightG = (info.volumeMm3 / 1000) * DENSITY;
  // Temps plausible : 2x le minimum de l'enveloppe pour un taux de remplissage effectif donne.
  const timeFor = (fill: number) => (2 * info.volumeMm3 * fill) / 30 / 60;

  it("accepte une valeur plausible (infill 40)", () => {
    const fill = 0.55;
    expect(
      validateClaimedSlice(info, { infillPct: 40, densityGCm3: DENSITY }, { weightG: solidWeightG * fill, estimatedTimeMin: timeFor(fill) }),
    ).toBe(true);
  });

  it("rejette un poids < 15 % du poids attendu", () => {
    const fill = 0.55;
    const expected = solidWeightG * fill;
    expect(
      validateClaimedSlice(info, { infillPct: 40, densityGCm3: DENSITY }, { weightG: expected * 0.14, estimatedTimeMin: timeFor(fill) }),
    ).toBe(false);
  });

  it("infillPct = -50 est borne a 0 : le plancher n'est pas nul", () => {
    // infill borne a 0 -> fill 0.15 -> poids min = 0.15 x 0.15 x solide = 2.25 % du solide.
    const t = timeFor(0.15);
    // 0.5 % du solide est sous le plancher borne : rejete (avec un plancher negatif/nul il serait accepte).
    expect(validateClaimedSlice(info, { infillPct: -50, densityGCm3: DENSITY }, { weightG: solidWeightG * 0.005, estimatedTimeMin: t })).toBe(false);
    expect(validateClaimedSlice(info, { infillPct: -50, densityGCm3: DENSITY }, { weightG: solidWeightG * 0.15, estimatedTimeMin: t })).toBe(true);
  });

  it("infillPct = 500 est borne a 100 : un poids trop bas reste rejete, un poids plausible accepte", () => {
    const t = timeFor(1);
    expect(validateClaimedSlice(info, { infillPct: 500, densityGCm3: DENSITY }, { weightG: solidWeightG * 0.05, estimatedTimeMin: t })).toBe(false);
    expect(validateClaimedSlice(info, { infillPct: 500, densityGCm3: DENSITY }, { weightG: solidWeightG * 0.9, estimatedTimeMin: t })).toBe(true);
  });
});
