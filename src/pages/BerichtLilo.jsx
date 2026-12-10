import { useEffect, useState } from 'react';
import { erstelleBericht } from '../lib/liloBericht';
import { supabase } from '../lib/supabaseClient';
import { useAuth } from '../context/AuthContext';
import { MONATE } from './Lohn';

const fmt = (n) => Number(n || 0).toLocaleString('de-DE');

function vormonat() {
  const d = new Date();
  d.setDate(1);
  d.setMonth(d.getMonth() - 1);
  return { jahr: d.getFullYear(), monat: d.getMonth() + 1 };
}

export default function BerichtLilo() {
  const start = vormonat();
  const [jahr, setJahr] = useState(start.jahr);
  const [monat, setMonat] = useState(start.monat);
  const [bericht, setBericht] = useState(null);
  const [laedt, setLaedt] = useState(false);
  const [error, setError] = useState('');
  const [msg, setMsg] = useState('');
  const [fest, setFest] = useState(null); // festgeschrieben bis (yyyy-mm-dd)
  const [sperrt, setSperrt] = useState(false);
  const { profile } = useAuth();
  const istGM = profile?.role === 'generalmanager';

  useEffect(() => {
    supabase.from('festschreibung').select('bis').eq('id', 1).maybeSingle().then(({ data }) => setFest(data?.bis || null));
  }, []);

  useEffect(() => {
    let aktiv = true;
    setLaedt(true); setError(''); setMsg(''); setBericht(null);
    erstelleBericht(jahr, monat)
      .then((b) => { if (aktiv) setBericht(b); })
      .catch((e) => { if (aktiv) setError(e.message); })
      .finally(() => { if (aktiv) setLaedt(false); });
    return () => { aktiv = false; };
  }, [jahr, monat]);

  function herunterladen() {
    bericht.files.forEach((f, i) => {
      setTimeout(() => {
        const url = URL.createObjectURL(f);
        const a = document.createElement('a');
        a.href = url; a.download = f.name; document.body.appendChild(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 2000);
      }, i * 400);
    });
  }

  async function festschreiben() {
    if (!bericht || sperrt) return;
    const ende = bericht.bis;
    if (!window.confirm(`Bericht ${bericht.label} an Lilo gesendet?\n\nDanach ist der Zeitraum bis ${ende.slice(8, 10)}.${ende.slice(5, 7)}.${ende.slice(0, 4)} festgeschrieben: Datum, Betrag und Konto sowie Anlegen und Löschen sind in Kasse, Petit Cash, Kasse Serangan und Bank gesperrt. Korrekturen nur noch per Umbuchung.`)) return;
    setSperrt(true); setError(''); setMsg('');
    const { data, error: e } = await supabase.rpc('monat_festschreiben', { p_bis: ende, p_hinweis: `${bericht.label} an Lilo gemeldet – in der App festgeschrieben` });
    if (e) setError(e.message);
    else { setFest(data?.bis || ende); setMsg(`${bericht.label} ist jetzt festgeschrieben.`); }
    setSperrt(false);
  }

  const i = bericht?.info;
  const schonFest = bericht && fest && bericht.bis <= fest;
  const warnungen = [];
  if (i) {
    if (!i.lohn.anzahl) warnungen.push('Für diesen Monat sind keine Löhne erfasst (Seite „Löhne“).');
    if (i.hotel.offen) warnungen.push(`${i.hotel.offen} Zimmerbuchung(en) sind im Zahlungsabgleich noch offen.`);
    const pb = i.pembukuan;
    if (pb.warnung) warnungen.push(`${pb.warnung} Buchung(en) mit ⚠️ oder ohne Konto.`);
    if (pb.ohneId.kas + pb.ohneId.bank) warnungen.push(`${pb.ohneId.kas + pb.ohneId.bank} Buchungstexte noch ohne indonesische Übersetzung (erscheinen auf Deutsch).`);
    pb.bankBis.forEach(([k, bis]) => { if (bis < bericht.bis) warnungen.push(`Bank ...${k}: Buchungen nur bis ${bis.slice(8, 10)}.${bis.slice(5, 7)}. erfasst.`); });
  }

  return (
    <div style={{ maxWidth: 760 }}>
      <h2 style={{ color: 'var(--color-primary)' }}>Monatsbericht an Lilo</h2>
      <p style={{ fontSize: 12.5, color: 'var(--color-muted)', marginTop: -6 }}>
        Fällig am 5. jedes Monats für den Vormonat: komplette Buchhaltung (Kasse, Petit Cash Manager, Kasse Serangan, Bank), Lohntabelle, Income Hotel und Income Bar — auf Indonesisch.
      </p>

      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginBottom: 14 }}>
        <select value={monat} onChange={(e) => setMonat(Number(e.target.value))}>
          {MONATE.map((n, idx) => <option key={n} value={idx + 1}>{n}</option>)}
        </select>
        <select value={jahr} onChange={(e) => setJahr(Number(e.target.value))}>
          {[2025, 2026, 2027].map((j) => <option key={j} value={j}>{j}</option>)}
        </select>
        {laedt && <span style={{ fontSize: 12.5, color: 'var(--color-muted)' }}>Bericht wird erstellt…</span>}
      </div>

      {error && <div style={{ color: 'var(--color-danger)', marginBottom: 10 }}>{error}</div>}
      {msg && <div style={{ color: 'var(--color-success)', marginBottom: 10 }}>{msg}</div>}

      {bericht && (
        <>
          <div style={card}>
            <table style={{ fontSize: 13 }}>
              <tbody>
                <tr><td>📄 {bericht.files[0].name}</td><td colSpan={2}>Kasse {i.pembukuan.kas} · Petit Cash {i.pembukuan.pc} · Kasse Serangan {i.pembukuan.ks} · Bank {i.pembukuan.bank} Buchungen</td></tr>
                <tr><td>📄 {bericht.files[1].name}</td><td>{i.lohn.anzahl} Mitarbeiter</td><td style={r}>{fmt(i.lohn.summe)}</td></tr>
                <tr><td>📄 {bericht.files[2].name}</td><td>{i.hotel.anzahl} Buchungen</td><td style={r}>{fmt(i.hotel.summe)}</td></tr>
                <tr><td>📄 {bericht.files[3].name}</td><td>{i.bar.anzahl} Rechnungen</td><td style={r}>{fmt(i.bar.summe)}</td></tr>
              </tbody>
            </table>
          </div>

          {warnungen.length > 0 && (
            <div style={{ ...card, borderLeft: '4px solid var(--color-warning)' }}>
              {warnungen.map((w) => <div key={w} style={{ fontSize: 12.5, color: 'var(--color-warning)' }}>⚠️ {w}</div>)}
            </div>
          )}

          <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
            <button onClick={herunterladen} style={{ ...btn, background: 'var(--color-primary)', borderColor: 'var(--color-primary)', fontSize: 15, padding: '12px 22px' }}>Berichte herunterladen</button>
            {schonFest
              ? <span style={{ alignSelf: 'center', fontSize: 13, color: 'var(--color-success)' }}>🔒 Festgeschrieben</span>
              : istGM && <button onClick={festschreiben} disabled={sperrt} style={{ ...btn, background: 'var(--color-warning)', borderColor: 'var(--color-warning)', fontSize: 15, padding: '12px 22px' }}>{sperrt ? 'Wird festgeschrieben…' : 'An Lilo gesendet – Monat festschreiben'}</button>}
          </div>
          <p style={{ fontSize: 11.5, color: 'var(--color-muted)', marginTop: 10 }}>
            Lädt alle vier Dateien in den Download-Ordner. Danach in WhatsApp den Chat mit Lilo öffnen und die Dateien anhängen. Sobald der Bericht verschickt ist, „An Lilo gesendet – Monat festschreiben“ drücken.
          </p>
        </>
      )}
    </div>
  );
}

const card = { background: 'var(--color-surface)', borderRadius: 8, boxShadow: 'var(--shadow)', padding: 12, marginBottom: 14 };
const r = { textAlign: 'right', fontWeight: 600 };
const btn = { padding: '8px 16px', borderRadius: 8, fontSize: 13.5, border: '1px solid var(--color-border)', color: 'white', fontWeight: 600 };
