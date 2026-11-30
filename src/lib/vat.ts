// TVA 20 % (société en cours de création, bascule décidée par Nolann le 30/11/2026).
// RÈGLES : les prix saisis en admin et stockés sur les devis (QuoteJob.unitPriceCents,
// totalPriceCents) sont HT. TOUT ce que le client voit / paie est TTC. On convertit UNE
// seule fois, par ligne, avec toTtc() ; ne jamais re-multiplier un montant déjà TTC
// (Order.*, OrderItem.lineTotalCents, Invoice.amountCents sont TTC pour les commandes
// créées après la bascule). Le port Boxtal est déjà TTC (offer.price["tax-inclusive"]) :
// ne PAS le convertir. Total TTC = somme de lignes TTC arrondies (pas de dérive d'1 centime
// avec Stripe) ; la TVA se déduit : TVA = TTC - HT.
export const VAT_RATE = 0.2;
// Date de début de la TVA : les factures émises avant gardent « TVA non applicable, art. 293 B ».
export const VAT_START_ISO = "2026-11-30T00:00:00+01:00";
// N° de TVA intracommunautaire : à renseigner quand Nolann le fournit (vide = non affiché).
export const VAT_NUMBER = "";

/** HT (centimes) -> TTC (centimes), arrondi au centime. */
export function toTtc(htCents: number): number {
  return Math.round(htCents * (1 + VAT_RATE));
}
/** TTC -> { ht, vat, ttc } (centimes) ; vat = ttc - ht pour que ht + vat = ttc exactement. */
export function splitVat(ttcCents: number): { ht: number; vat: number; ttc: number } {
  const ht = Math.round(ttcCents / (1 + VAT_RATE));
  return { ht, vat: ttcCents - ht, ttc: ttcCents };
}
/** Vrai si une date (émission d'une facture) est postérieure au début de la TVA. */
export function isVatApplicable(at: Date | string | number): boolean {
  return new Date(at).getTime() >= new Date(VAT_START_ISO).getTime();
}
