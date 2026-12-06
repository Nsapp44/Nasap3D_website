/**
 * Affichage lisible d'un numero de telephone (admin) : "+33661234567" ->
 * "+33 6 61 23 45 67", "0661234567" -> "06 61 23 45 67". Numeros francais
 * regroupes par 2 ; autres indicatifs : indicatif puis blocs de 3. Si le format
 * n'est pas reconnu, la valeur d'origine est renvoyee telle quelle.
 */
export function formatPhone(raw: string | null | undefined): string {
  if (!raw) return "";
  const v = raw.trim();
  const compact = v.replace(/[\s.\-()]/g, "");
  if (!/^\+?\d{6,15}$/.test(compact)) return v;
  const pairs = (d: string) => d.replace(/(\d{2})(?=\d)/g, "$1 ");
  if (/^0\d{9}$/.test(compact)) return pairs(compact);
  const fr = compact.match(/^(?:\+|00)33(\d)(\d{8})$/);
  if (fr) return `+33 ${fr[1]} ${pairs(fr[2])}`;
  const intl = compact.match(/^(?:\+|00)(\d{2})(\d{6,13})$/);
  if (intl) return `+${intl[1]} ${intl[2].replace(/(\d{3})(?=\d)/g, "$1 ")}`;
  return v;
}
