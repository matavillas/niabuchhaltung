// Kontobezeichnung für Anzeige: Originalname (z. B. Indonesisch aus Budis GL) plus deutsche Bezeichnung.
export function kontoLabel(k) {
  if (!k) return '';
  const name = (k.name || '').trim();
  const de = (k.name_de || '').trim();
  if (!de || de.toLowerCase() === name.toLowerCase()) return name;
  if (de.toLowerCase().includes(name.toLowerCase())) return de;
  return `${name} · ${de}`;
}
