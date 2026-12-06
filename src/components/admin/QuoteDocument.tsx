import { Document, Page, View, Text, StyleSheet } from "@react-pdf/renderer";
import { sharedPdfStyles, INK, MUTED, BORDER, eur, PdfHeader, PdfIssuerBlock, PdfInclusionsBlock, PdfPageFooter } from "../../lib/pdf/pdfShared";
import { isVatApplicable, toTtc, VAT_NUMBER } from "../../lib/vat";

// Devis (quote) builder — same visual template as the invoice
// (src/lib/server/InvoicePdf.tsx, shares its chrome via pdfShared.tsx), but
// rendered entirely in the admin's browser, not the server: nothing here is
// ever persisted (no DB row, no Order/Invoice, no file saved anywhere) — the
// admin composes a list of prestations on screen, clicks "Créer le devis",
// and this renders straight to a Blob download in their own browser. No
// photos (unlike a real order, there's no printed piece yet to show).
const styles = StyleSheet.create({
  table: { borderTopWidth: 1, borderTopColor: INK, borderBottomWidth: 1, borderBottomColor: BORDER },
  tHeadRow: { flexDirection: "row", borderBottomWidth: 1, borderBottomColor: INK, paddingVertical: 6 },
  tRow: { flexDirection: "row", paddingVertical: 9, borderBottomWidth: 1, borderBottomColor: BORDER },
  tHeadCell: { fontSize: 7.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.4, color: MUTED },
  colDesc: { width: "50%" },
  colSpec: { width: "30%" },
  colPrice: { width: "20%", textAlign: "right" },

  itemName: { fontSize: 10, fontWeight: 600, lineHeight: 1.4 },
  itemMaterial: { fontSize: 8.5, color: MUTED, marginTop: 2 },
  specLine: { fontSize: 8.5, color: MUTED, lineHeight: 1.5 },
  colorDot: { width: 6, height: 6, borderRadius: 3, marginRight: 4, borderWidth: 0.5, borderColor: BORDER },
  colorRow: { flexDirection: "row", alignItems: "center", marginTop: 2 },
  priceValue: { fontSize: 10, fontWeight: 600 },
  priceBefore: { fontSize: 8, color: MUTED, textDecoration: "line-through", marginBottom: 1 },
  discountLine: { fontSize: 8, color: MUTED, marginTop: 2 },
});

export interface QuotePdfItem {
  label: string;
  material?: string | null;
  detail?: string | null;
  // Free text typed by the admin (piece / machine name), shown under the label.
  note?: string | null;
  colorHex?: string | null;
  colorName?: string | null;
  priceCents: number;
  isPrint?: boolean;
  // Purely informational (see QuoteBuilderTab.tsx) — printed as "×N" next
  // to the label, doesn't affect priceCents (already the line's real total).
  quantity?: number;
  // Quantity-tier discount auto-applied on print lines (see
  // QuoteBuilderTab.tsx) — priceCents is already the post-discount amount;
  // these two are only here so the devis shows the reduction transparently
  // (struck-through pre-discount price + "-X%"), same spirit as the real
  // cart/order always showing its own discount openly rather than just a
  // final number.
  discountPct?: number;
  preDiscountCents?: number;
  // Free lines only: shown as "N × unit price" under the line total.
  unitPriceCents?: number;
}

export interface QuotePdfData {
  ref: string;
  issuedAt: Date;
  clientName?: string | null;
  // "facture" reuses the same layout with invoice wording (no validity line).
  docType?: "devis" | "facture";
  // Free multi-line text (contact + address), printed under "Livraison".
  deliveryAddress?: string | null;
  // Facture only: free multi-line billing address, printed under "Facturé à".
  billingAddress?: string | null;
  items: QuotePdfItem[];
  // Avant la TVA : total affiché. Après : ignoré pour l'affichage (recalculé HT / TVA / TTC depuis les lignes HT).
  totalCents: number;
}

export function QuoteDocument({ data }: { data: QuotePdfData }) {
  const hasPrintItem = data.items.some((it) => it.isPrint);
  // Après VAT_START_ISO : lignes saisies HT ; TTC = somme des toTtc par ligne, TVA = TTC - HT.
  // Avant : ancien rendu (data.totalCents tel quel, mention art. 293 B).
  const withVat = isVatApplicable(data.issuedAt);
  const totalHt = data.items.reduce((s, it) => s + it.priceCents, 0);
  const totalTtc = data.items.reduce((s, it) => s + toTtc(it.priceCents), 0);
  const totalVat = totalTtc - totalHt;
  const isInvoice = data.docType === "facture";
  const deliveryLines = (data.deliveryAddress ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const billingLines = isInvoice ? (data.billingAddress ?? "").split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : [];
  return (
    <Document>
      <Page size="A4" style={sharedPdfStyles.page}>
        <PdfHeader title={isInvoice ? "FACTURE" : "DEVIS"} refLabel={`N° ${data.ref}`} date={data.issuedAt} />

        <View style={sharedPdfStyles.partiesRow}>
          <PdfIssuerBlock />
          {(data.clientName || billingLines.length > 0) && (
            <View style={sharedPdfStyles.partyBlock}>
              <Text style={sharedPdfStyles.partyLabel}>{isInvoice ? "Facturé à" : "Devis pour"}</Text>
              {data.clientName && <Text style={[sharedPdfStyles.partyLine, { fontWeight: 600 }]}>{data.clientName}</Text>}
              {billingLines.map((line, i) => (
                <Text key={i} style={sharedPdfStyles.partyLineMuted}>
                  {line}
                </Text>
              ))}
            </View>
          )}
          {deliveryLines.length > 0 && (
            <View style={sharedPdfStyles.partyBlock}>
              <Text style={sharedPdfStyles.partyLabel}>Livraison</Text>
              {deliveryLines.map((line, i) => (
                <Text key={i} style={i === 0 ? sharedPdfStyles.partyLine : sharedPdfStyles.partyLineMuted}>
                  {line}
                </Text>
              ))}
            </View>
          )}
        </View>

        <View style={styles.table}>
          <View style={styles.tHeadRow}>
            <Text style={[styles.tHeadCell, styles.colDesc]}>Prestation</Text>
            <Text style={[styles.tHeadCell, styles.colSpec]}>Détails</Text>
            <Text style={[styles.tHeadCell, styles.colPrice]}>{withVat ? "Prix HT" : "Prix"}</Text>
          </View>
          {data.items.map((item, i) => (
            <View key={i} style={styles.tRow} wrap={false}>
              <View style={styles.colDesc}>
                <Text style={styles.itemName}>
                  {item.label}
                  {item.quantity && item.quantity > 1 ? ` ×${item.quantity}` : ""}
                </Text>
                {item.note && <Text style={styles.itemMaterial}>{item.note}</Text>}
                {item.material && <Text style={styles.itemMaterial}>{item.material}</Text>}
              </View>
              <View style={styles.colSpec}>
                {item.detail && <Text style={styles.specLine}>{item.detail}</Text>}
                {item.colorName && (
                  <View style={styles.colorRow}>
                    <View style={[styles.colorDot, { backgroundColor: item.colorHex || "#ffffff" }]} />
                    <Text style={styles.specLine}>{item.colorName}</Text>
                  </View>
                )}
                {item.discountPct && <Text style={styles.discountLine}>Remise quantité : -{item.discountPct}%</Text>}
              </View>
              <View style={styles.colPrice}>
                {item.discountPct && item.preDiscountCents ? (
                  <Text style={styles.priceBefore}>{eur(item.preDiscountCents)}</Text>
                ) : null}
                <Text style={styles.priceValue}>{eur(item.priceCents)}</Text>
                {item.unitPriceCents !== undefined && item.quantity && item.quantity > 1 ? (
                  <Text style={styles.discountLine}>
                    Prix unitaire {eur(item.unitPriceCents)}{withVat ? " HT" : ""} × {item.quantity} · total ci-dessus
                  </Text>
                ) : null}
              </View>
            </View>
          ))}
        </View>

        <View style={sharedPdfStyles.totalsRow}>
          {hasPrintItem ? <PdfInclusionsBlock /> : <View />}
          <View style={sharedPdfStyles.totalsInner}>
            {withVat && (
              <>
                <View style={sharedPdfStyles.totalRow}>
                  <Text style={sharedPdfStyles.totalLabel}>Total HT</Text>
                  <Text style={sharedPdfStyles.totalValue}>{eur(totalHt)}</Text>
                </View>
                <View style={sharedPdfStyles.totalRow}>
                  <Text style={sharedPdfStyles.totalLabel}>TVA 20 %</Text>
                  <Text style={sharedPdfStyles.totalValue}>{eur(totalVat)}</Text>
                </View>
              </>
            )}
            <View style={sharedPdfStyles.grandRow}>
              <Text style={sharedPdfStyles.grandLabel}>TOTAL TTC</Text>
              <Text style={sharedPdfStyles.grandValue}>{eur(withVat ? totalTtc : data.totalCents)}</Text>
            </View>
          </View>
        </View>

        <View style={sharedPdfStyles.footerBlock}>
          <Text style={sharedPdfStyles.footerTitle}>{isInvoice ? "Modalités" : "Validité et modalités"}</Text>
          <Text style={sharedPdfStyles.footerLine}>
            {isInvoice ? "Paiement à réception de facture." : "Devis valable 30 jours à compter de la date d'émission. Paiement après acceptation de la commande."}
          </Text>
          {isInvoice && (
            <Text style={sharedPdfStyles.footerLine}>
              Règlement par virement : NASAP3D E.I. — IBAN FR76 1333 5004 0108 0036 9744 345 — BIC CEPAFRPP333.
            </Text>
          )}
          {isInvoice && (
            <Text style={sharedPdfStyles.footerLine}>
              En cas de retard de paiement : pénalités au taux de 3 fois le taux d'intérêt légal, ainsi qu'une indemnité forfaitaire de recouvrement de 40 € (art. L441-10 du Code de commerce). Pas d'escompte pour paiement anticipé.
            </Text>
          )}
          {isInvoice && (
            <Text style={sharedPdfStyles.legalMention}>Nasap3D — Micro-entrepreneur (entreprise individuelle)</Text>
          )}
          {withVat ? (
            <>
              <Text style={sharedPdfStyles.legalMention}>TVA 20 %</Text>
              {VAT_NUMBER ? <Text style={sharedPdfStyles.footerLine}>N° TVA : {VAT_NUMBER}</Text> : null}
            </>
          ) : (
            <Text style={sharedPdfStyles.legalMention}>TVA non applicable, art. 293 B du CGI</Text>
          )}
        </View>

        <PdfPageFooter />
      </Page>
    </Document>
  );
}
