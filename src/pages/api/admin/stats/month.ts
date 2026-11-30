import { apiHandler, json } from "../../../../lib/api/handler";
import { requireAdmin } from "../../../../lib/api/auth";
import { prisma } from "../../../../lib/server/prisma";
import { isVatApplicable, splitVat } from "../../../../lib/vat";

// « Ce mois-ci » : commandes payées du mois civil en cours (fuseau Europe/Paris)
// et chiffre d'affaires. Une commande est « payée » quand sa facture existe
// (créée par le webhook Stripe au passage AWAITING_PAYMENT -> PENDING) ; le mois
// est celui de la facture (Invoice.issuedAt). Montant = Invoice.amountCents =
// Order.totalCents (port inclus). CA en HT (revenueCents) : les factures émises à partir
// de VAT_START_ISO sont TTC (HT = splitVat(montant).ht) ; avant, TVA non applicable
// (art. 293 B), HT = TTC. revenueTtcCents = encaissé TTC ; vatCents = différence.
// Les statuts REJECTED / EXPERTISE / AWAITING_PAYMENT n'ont pas de facture.
export const GET = apiHandler(async (context) => {
  await requireAdmin(context);
  const parts = new Intl.DateTimeFormat("fr-FR", { timeZone: "Europe/Paris", year: "numeric", month: "2-digit" }).formatToParts(new Date());
  const y = Number(parts.find((p) => p.type === "year")!.value);
  const m = Number(parts.find((p) => p.type === "month")!.value);
  // Bornes du mois en heure de Paris (décalage été/hiver pris au 1er du mois suivant).
  const bound = (yy: number, mm: number) => {
    const guess = new Date(Date.UTC(yy, mm - 1, 1));
    const off = new Date(guess.toLocaleString("en-US", { timeZone: "Europe/Paris" })).getTime() - new Date(guess.toLocaleString("en-US", { timeZone: "UTC" })).getTime();
    return new Date(guess.getTime() - off);
  };
  const from = bound(y, m);
  const to = m === 12 ? bound(y + 1, 1) : bound(y, m + 1);
  const invoices = await prisma.invoice.findMany({ where: { issuedAt: { gte: from, lt: to } }, select: { amountCents: true, issuedAt: true } });
  let revenueCents = 0;
  let revenueTtcCents = 0;
  for (const inv of invoices) {
    revenueTtcCents += inv.amountCents;
    revenueCents += isVatApplicable(inv.issuedAt) ? splitVat(inv.amountCents).ht : inv.amountCents;
  }
  return json({ month: `${y}-${String(m).padStart(2, "0")}`, orders: invoices.length, revenueCents, revenueTtcCents, vatCents: revenueTtcCents - revenueCents });
});
