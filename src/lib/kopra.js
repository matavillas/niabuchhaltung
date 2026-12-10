// Kopra by Mandiri – Dateien für "Multiple Transfer by File Upload (Consolidated)"
// und für die Empfängerliste (Payment Destination List → File Upload).
// Format: TXT mit Semikolon, Zeilenende CRLF (CSV lehnt Kopra wegen Excel-Endung ab).
// Erkenntnisse aus dem Zahllauf 10.12.2026:
// - Remark (Feld 8) max. 20 Zeichen → nur "Bayar 2 nota"; Einzelheiten in Feld 41 (Extended Payment Detail)
// - Empfänger müssen in der Payment Destination List stehen
// - BI-FAST-Zeilen (BAU) wurden im Datei-Upload abgelehnt → standardmäßig einzeln überweisen

const sauber = (s) => String(s ?? '').replace(/[;\r\n]+/g, ', ').trim();
const rp = (n) => 'Rp' + Number(n || 0).toLocaleString('de-DE');
const pad2 = (n) => String(n).padStart(2, '0');

export function zahlbetragVon(row, empfaenger) {
  if (row.zahlbetrag != null && row.zahlbetrag !== '') return Number(row.zahlbetrag);
  if (empfaenger?.fester_betrag) return Number(empfaenger.fester_betrag);
  return Number(row.betrag || 0);
}

// rows: ausgewählte offene Zahlungen; empfaengerById: Map id → Empfänger
// Ergebnis: { gruppen, ohneEmpfaenger, einzeln, inDatei }
export function gruppieren(rows, empfaengerById, { biFastInDatei = false } = {}) {
  const ohneEmpfaenger = [];
  const map = new Map();
  for (const r of rows) {
    const e = r.empfaenger_id ? empfaengerById.get(r.empfaenger_id) : null;
    if (!e) { ohneEmpfaenger.push(r); continue; }
    if (!map.has(e.id)) map.set(e.id, { empfaenger: e, rows: [], summe: 0 });
    const g = map.get(e.id);
    g.rows.push(r);
    g.summe += zahlbetragVon(r, e);
  }
  const gruppen = [...map.values()].filter((g) => g.summe > 0)
    .sort((a, b) => a.empfaenger.name.localeCompare(b.empfaenger.name));
  const einzeln = biFastInDatei ? [] : gruppen.filter((g) => g.empfaenger.ft_service === 'BAU');
  const inDatei = gruppen.filter((g) => !einzeln.includes(g));
  return { gruppen, ohneEmpfaenger, einzeln, inDatei };
}

function istErstattung(g) {
  return g.rows.every((r) => r.erstattung_rainer);
}

export function remarkFuer(g) {
  const n = g.rows.length;
  if (n === 1 && g.rows[0].kopra_remark) return String(g.rows[0].kopra_remark).slice(0, 20);
  if (istErstattung(g)) return `${n} Belege Erstattung`.slice(0, 20);
  return `Bayar ${n} ${g.empfaenger.belegart || 'nota'}`.slice(0, 20);
}

export function detailFuer(g) {
  const e = g.empfaenger;
  const n = g.rows.length;
  const teile = g.rows.map((r, i) => {
    const betrag = zahlbetragVon(r, e);
    const datum = r.beleg_datum || '';
    if (istErstattung(g)) return `(${i + 1}) ${sauber(r.empfaenger)} ${datum} ${rp(betrag)}`.replace(/\s+/g, ' ');
    return `(${i + 1}) ${datum} ${rp(betrag)}`.replace(/\s+/g, ' ');
  });
  const kopf = istErstattung(g)
    ? `Erstattung ${n} Belege:`
    : `Pembayaran ${n} ${e.belegart || 'nota'}:`;
  const fuss = istErstattung(g) ? `Summe ${rp(g.summe)}.` : `Total ${rp(g.summe)}.`;
  return sauber(`${kopf} ${teile.join(', ')}. ${fuss}`).slice(0, 10000);
}

export function referenzFuer(g, nr, datum = new Date()) {
  const n = g.rows.length;
  const kurz = { kwitansi: 'kwit', invoice: 'inv', tagihan: 'tag' };
  const ba = g.empfaenger.belegart || 'nota';
  const art = istErstattung(g) ? 'Bel' : (kurz[ba] || ba);
  return `NIA${pad2(datum.getMonth() + 1)}${pad2(datum.getDate())}-${pad2(nr)} ${n} ${art}`.slice(0, 19);
}

export function transferDatei(gruppen, debitKonto, datum = new Date()) {
  const ymd = `${datum.getFullYear()}${pad2(datum.getMonth() + 1)}${pad2(datum.getDate())}`;
  const summe = gruppen.reduce((s, g) => s + g.summe, 0);
  const zeilen = [['P', ymd, debitKonto, gruppen.length, Math.round(summe)].join(';')];
  gruppen.forEach((g, i) => {
    const e = g.empfaenger;
    const f = new Array(44).fill('');
    f[0] = sauber(e.konto_nr).replace(/\s/g, '');
    f[1] = sauber(e.kopra_name).slice(0, 70);
    f[2] = 'Lombok Utara';
    f[4] = 'NTB';
    f[5] = 'IDR';
    f[6] = String(Math.round(g.summe));
    f[7] = remarkFuer(g);
    f[8] = referenzFuer(g, i + 1, datum);
    f[9] = e.ft_service || 'IBU';
    f[10] = e.ft_service === 'BAU' ? sauber(e.bank_code) : '';
    if (e.email) { f[16] = 'Y'; f[17] = sauber(e.email); } else f[16] = 'N';
    f[40] = detailFuer(g);
    zeilen.push(f.join(';'));
  });
  return { inhalt: zeilen.join('\r\n') + '\r\n', summe, anzahl: gruppen.length };
}

// Empfängerliste (Payment Destination List → File Upload), 19 Felder
export function empfaengerDatei(liste, datum = new Date()) {
  const ts = `${datum.getFullYear()}${pad2(datum.getMonth() + 1)}${pad2(datum.getDate())}${pad2(datum.getHours())}${pad2(datum.getMinutes())}${pad2(datum.getSeconds())}`;
  const zeilen = [`${ts};${liste.length}`];
  for (const e of liste) {
    const f = new Array(19).fill('');
    f[0] = sauber(e.konto_nr).replace(/\s/g, '');
    f[1] = sauber(e.kopra_name).slice(0, 40);
    f[2] = sauber(e.name).slice(0, 40);
    f[3] = sauber(e.email);
    f[5] = e.ft_service === 'BAU' ? 'BFA' : 'MYB';
    f[6] = 'IDR';
    f[9] = 'ID';
    f[16] = e.ft_service === 'BAU' ? sauber(e.bank_code) : '';
    f[18] = 'ADD';
    zeilen.push(f.join(';'));
  }
  return zeilen.join('\r\n') + '\r\n';
}

export function herunterladen(name, inhalt) {
  const blob = new Blob([inhalt], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 2000);
}

// Drive: Belege über das Apps-Script (läuft als nusindasr@gmail.com) verschieben.
// ziel: 'bank' | 'payment'. Gibt Map id → {ok, fehler} zurück.
export async function belegeVerschieben(einstellungen, ids, ziel) {
  const url = einstellungen?.drive_skript_url;
  const token = einstellungen?.drive_skript_token;
  if (!url || !token) throw new Error('Drive-Skript ist noch nicht eingerichtet');
  if (!ids.length) return new Map();
  const res = await fetch(url, { method: 'POST', body: JSON.stringify({ token, ziel, ids }) });
  const data = await res.json();
  if (!data.ok) throw new Error(data.fehler || 'Drive-Skript meldet einen Fehler');
  return new Map((data.ergebnisse || []).map((e) => [e.id, e]));
}
