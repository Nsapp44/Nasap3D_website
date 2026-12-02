// Echelle du devis : fonctions pures partagees navigateur / serveur / tests.

/** Copie les positions multipliees par `factor` (jamais en place : le tableau est partage avec l'apercu). */
export function scalePositions(positions: Float32Array, factor: number): Float32Array {
  if (!Number.isFinite(factor) || factor <= 0 || factor === 1) return positions;
  const out = new Float32Array(positions.length);
  for (let i = 0; i < positions.length; i++) out[i] = positions[i] * factor;
  return out;
}

/**
 * Le tranchage envoye par le client n'est accepte que s'il declare avoir ete
 * fait a la MEME echelle que celle du devis. A l'echelle 1, un champ absent
 * reste accepte. Sinon (ancien client en cache, valeur forgee) : repli serveur.
 */
export function isClaimedScaleConsistent(clientSliceScale: number | null, scale: number): boolean {
  if (!Number.isFinite(scale) || scale <= 0) return false;
  if (Math.abs(scale - 1) < 1e-6) {
    return clientSliceScale === null || (Number.isFinite(clientSliceScale) && Math.abs(clientSliceScale - 1) < 1e-3);
  }
  return clientSliceScale !== null && Number.isFinite(clientSliceScale) && Math.abs(clientSliceScale - scale) <= 1e-3 * scale;
}
