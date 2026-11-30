import { useEffect, useState } from "react";
import { api } from "../../lib/api-client";

// Bandeau « Ce mois-ci » : commandes payées + chiffre d'affaires du mois civil
// (calcul côté serveur : /api/admin/stats/month, factures émises dans le mois ; CA affiché en HT).
export default function MonthStats() {
  const [s, setS] = useState<{ month: string; orders: number; revenueCents: number } | null>(null);
  useEffect(() => {
    api.adminGetMonthStats().then((r) => r.ok && r.data && setS(r.data));
  }, []);
  if (!s) return null;
  const label = new Date(`${s.month}-15`).toLocaleDateString("fr-FR", { month: "long", year: "numeric" });
  const eur = (s.revenueCents / 100).toLocaleString("fr-FR", { style: "currency", currency: "EUR" });
  return (
    <div className="month-stats" aria-label="Ce mois-ci">
      <span className="month-stats-title">Ce mois-ci <small>{label}</small></span>
      <span className="month-stats-item"><b>{s.orders}</b> commande{s.orders > 1 ? "s" : ""} payée{s.orders > 1 ? "s" : ""}</span>
      <span className="month-stats-item"><b>{eur}</b> de chiffre d'affaires HT</span>
      <style>{`
        .month-stats { display: flex; flex-wrap: wrap; align-items: baseline; gap: 6px 28px; margin: 0 0 20px; padding: 14px 18px; background: #1a1917; border: 1px solid rgba(255,255,255,0.1); border-radius: 14px; color: rgba(255,255,255,.62); font: 400 13px 'Inter',sans-serif; animation: ms-in .5s both; }
        .month-stats-title { font: 700 15px 'Space Grotesk',sans-serif; color: #fff; }
        .month-stats-title small { margin-left: 8px; font: 500 12px 'Inter',sans-serif; color: #ff5a3c; text-transform: capitalize; }
        .month-stats-item b { font: 700 18px 'Space Grotesk',sans-serif; color: #fff; margin-right: 4px; font-variant-numeric: tabular-nums; }
        @keyframes ms-in { from { opacity: 0; transform: translateY(6px); } }
        @media (prefers-reduced-motion: reduce) { .month-stats { animation: none; } }
      `}</style>
    </div>
  );
}
