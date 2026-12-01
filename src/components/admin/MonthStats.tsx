import { useEffect, useState } from "react";
import { api } from "../../lib/api-client";

// Bandeau « Ce mois-ci » : commandes payées + chiffre d'affaires du mois civil
// (calcul côté serveur : /api/admin/stats/month, factures émises dans le mois ; CA affiché en HT).
// Composant autonome : il porte son propre conteneur centré (1000 px + 24 px de marge,
// identique à .quote-bar-wrap / .orders-tab) et des classes préfixées « mstat- ».
type MonthStatsData = {
  month: string;
  orders: number;
  revenueCents: number;
  revenueTtcCents?: number;
  vatCents?: number;
};

const eur = (cents: number) => (cents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });

function monthLabel(month: string) {
  const [y, m] = month.split("-").map(Number);
  const s = new Date(y, (m || 1) - 1, 15).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export default function MonthStats() {
  const [s, setS] = useState<MonthStatsData | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    api.adminGetMonthStats().then((r) => {
      if (r.ok && r.data) setS(r.data as MonthStatsData);
      else setFailed(true);
    });
  }, []);
  if (failed) return null;

  const hasTtc = !!s && typeof s.revenueTtcCents === "number" && typeof s.vatCents === "number";
  return (
    <section className="mstat-wrap" aria-label="Chiffres du mois en cours">
      <div className={`mstat-card${s ? "" : " is-loading"}`} aria-busy={!s}>
        <div className="mstat-head">
          <span className="mstat-eyebrow">Ce mois-ci</span>
          <span className="mstat-month">{s ? monthLabel(s.month) : " "}</span>
        </div>
        <div className="mstat-tile">
          <span className="mstat-label">Commandes payées</span>
          <span className="mstat-value">{s ? s.orders.toLocaleString("fr-FR") : "–"}</span>
        </div>
        <div className="mstat-tile">
          <span className="mstat-label">Chiffre d'affaires <abbr title="hors taxes">HT</abbr></span>
          <span className="mstat-value">{s ? eur(s.revenueCents) : "–"}</span>
          {hasTtc && (
            <span className="mstat-sub">
              {eur(s!.revenueTtcCents!)} TTC · dont TVA {eur(s!.vatCents!)}
            </span>
          )}
        </div>
      </div>
      <style>{`
        .mstat-wrap { box-sizing: content-box; max-width: 1000px; margin: 0 auto; padding: 12px 24px 0; }
        .mstat-card { box-sizing: border-box; display: grid; grid-template-columns: minmax(150px, 1fr) minmax(0, 1fr) minmax(0, 1.4fr); align-items: stretch; background: #1a1917; color: #f3f1ec; border: 1px solid rgba(255,255,255,.1); border-radius: 12px; animation: mstat-in .5s ease both; }
        .mstat-head, .mstat-tile { display: flex; flex-direction: column; justify-content: center; gap: 6px; padding: 18px 22px; min-width: 0; }
        .mstat-tile { border-left: 1px solid rgba(255,255,255,.08); }
        .mstat-eyebrow, .mstat-label { font: 600 10.5px 'Inter',sans-serif; letter-spacing: 1.2px; text-transform: uppercase; }
        .mstat-eyebrow { color: #ff5a3c; }
        .mstat-label { color: rgba(255,255,255,.5); }
        .mstat-label abbr { text-decoration: none; border: 0; }
        .mstat-month { font: 600 17px 'Space Grotesk',sans-serif; color: #f3f1ec; white-space: nowrap; }
        .mstat-value { font: 700 28px/1.1 'Space Grotesk',sans-serif; color: #f3f1ec; font-variant-numeric: tabular-nums; white-space: nowrap; letter-spacing: -.3px; }
        .mstat-sub { font: 400 11px 'Inter',sans-serif; color: rgba(255,255,255,.45); font-variant-numeric: tabular-nums; }
        .mstat-card.is-loading .mstat-value { color: rgba(255,255,255,.25); }
        @keyframes mstat-in { from { opacity: 0; transform: translateY(6px); } }
        @media (prefers-reduced-motion: reduce) { .mstat-card { animation: none; } }
        @media (max-width: 760px) {
          .mstat-card { grid-template-columns: 1fr 1fr; }
          .mstat-head { grid-column: 1 / -1; flex-direction: row; align-items: baseline; justify-content: space-between; padding: 14px 18px 12px; border-bottom: 1px solid rgba(255,255,255,.08); }
          .mstat-tile { padding: 14px 18px 16px; }
          .mstat-head + .mstat-tile { border-left: 0; }
          .mstat-value { font-size: 24px; }
        }
        @media (max-width: 480px) {
          .mstat-card { grid-template-columns: 1fr; }
          .mstat-head { padding: 12px 16px; }
          .mstat-month { font-size: 15px; }
          .mstat-tile { border-left: 0; padding: 12px 16px; display: grid; grid-template-columns: 1fr auto; align-items: baseline; column-gap: 12px; row-gap: 2px; }
          .mstat-tile + .mstat-tile { border-top: 1px solid rgba(255,255,255,.08); }
          .mstat-value { font-size: 22px; text-align: right; }
          .mstat-sub { grid-column: 1 / -1; text-align: right; }
        }
      `}</style>
    </section>
  );
}
