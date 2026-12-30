import { useEffect, useMemo, useRef, useState } from 'react';
import { supabase } from '../lib/supabaseClient';
import { formatDatum } from '../lib/format';
import { useAuth } from '../context/AuthContext';
import {
  gruppieren, transferDatei, empfaengerDatei, herunterladen, belegeVerschieben, zahlbetragVon, remarkFuer,
} from '../lib/kopra';

// Offene Zahlungen = Rechnungen/Notas aus dem Drive-Ordner "Bills 2026 / Payment".
// Ablauf: offen → (Kopra-Datei erstellen, in Kopra hochladen und freigeben)
//   → (Haken setzen, "Als bezahlt markieren") bestaetigt + Beleg sofort von "Payment" nach "Bank" verschoben
//   → (Morgenlauf: Kontoauszug abgleichen, Überweisungsdatum eintragen, Bankbuch buchen) erledigt.
const STATUS = {
  offen: { label: '⏳ Offen', color: 'var(--color-warning)' },
  bestaetigt: { label: '✔ Bezahlt — wartet auf Kontoauszug', color: 'var(--color-primary)' },
  erledigt: { label: '✅ Erledigt', color: 'var(--color-success)' },
  abgebrochen: { label: '✖ Abgebrochen', color: 'var(--color-muted)' },
};

const fmt = (n) => Number(n || 0).toLocaleString('de-DE');
const jetztName = () => {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
};

export default function OffeneZahlungen() {
  const { profile } = useAuth();
  const wer = profile?.full_name || profile?.email || null;
  const [rows, setRows] = useState([]);
  const [empf, setEmpf] = useState([]);
  const [einst, setEinst] = useState({});
  const [konten, setKonten] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [meldung, setMeldung] = useState(null);
  const [filter, setFilter] = useState('offen');
  const [busy, setBusy] = useState(false);
  const [sel, setSel] = useState(() => new Set());
  const [editId, setEditId] = useState(null);
  const [edit, setEdit] = useState({});
  const [offen, setOffen] = useState(() => new Set());
  const [lauf, setLauf] = useState(null); // Ergebnis des letzten Zahllaufs
  const [biFast, setBiFast] = useState(false);
  const [zeigeEmpf, setZeigeEmpf] = useState(false);
  const [zeigeNeu, setZeigeNeu] = useState(false);
  const [zeigeWk, setZeigeWk] = useState(false);
  const [neuEmpf, setNeuEmpf] = useState(false); // Eingabefenster „+ Empfänger“
  const [empfSel, setEmpfSel] = useState(() => new Set()); // angehakt für die Kopra-Empfängerliste
  const empfRef = useRef(null);
  const umschalten = (id) => setOffen((alt) => { const n = new Set(alt); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const empfById = useMemo(() => new Map(empf.map((e) => [e.id, e])), [empf]);

  async function load() {
    setLoading(true);
    const [z, e, s] = await Promise.all([
      supabase.from('offene_zahlungen').select('*').order('eingang', { ascending: false }).order('created_at', { ascending: false }),
      supabase.from('zahlungsempfaenger').select('*').order('name'),
      supabase.from('app_einstellungen').select('schluessel,wert'),
    ]);
    if (z.error) setError(z.error.message); else { setRows(z.data || []); setError(''); }
    if (!e.error) setEmpf(e.data || []);
    if (!s.error) setEinst(Object.fromEntries((s.data || []).map((x) => [x.schluessel, x.wert])));
    setLoading(false);
  }

  useEffect(() => {
    load();
    supabase.from('kontenplan').select('code,name,name_de').order('code').then(({ data }) => setKonten(data || []));
  }, []);

  // Nur lokale Zeilen aktualisieren – kein Neuaufbau der Seite
  const patchLokal = (ids, patch) => {
    const set = new Set(ids);
    setRows((alt) => alt.map((r) => (set.has(r.id) ? { ...r, ...(typeof patch === 'function' ? patch(r) : patch) } : r)));
  };

  const counts = rows.reduce((acc, r) => { acc[r.status] = (acc[r.status] || 0) + 1; return acc; }, {});
  const summe = (st) => rows.filter((r) => r.status === st).reduce((s, r) => s + zahlbetragVon(r, empfById.get(r.empfaenger_id)), 0);
  const visible = rows.filter((r) => filter === 'all' || r.status === filter);
  const auswahl = rows.filter((r) => sel.has(r.id));
  const auswahlOffen = auswahl.filter((r) => r.status === 'offen');
  const auswahlBezahlt = auswahl.filter((r) => r.status === 'bestaetigt');
  const auswahlbar = visible.filter((r) => r.status === 'offen' || r.status === 'bestaetigt');
  const alleGewaehlt = auswahlbar.length > 0 && auswahlbar.every((r) => sel.has(r.id));

  function waehle(id) { setSel((alt) => { const n = new Set(alt); if (n.has(id)) n.delete(id); else n.add(id); return n; }); }
  function alleWaehlen() {
    setSel((alt) => {
      const n = new Set(alt);
      if (alleGewaehlt) auswahlbar.forEach((r) => n.delete(r.id)); else auswahlbar.forEach((r) => n.add(r.id));
      return n;
    });
  }
  function filterSetzen(k) { setFilter(k); setSel(new Set()); setEditId(null); }

  // ---------- Zahllauf: Kopra-Datei ----------
  async function kopraDatei() {
    const { inDatei, einzeln, ohneEmpfaenger } = gruppieren(auswahlOffen, empfById, { biFastInDatei: biFast });
    if (!inDatei.length && !einzeln.length) {
      setMeldung({ typ: 'fehler', text: 'Keine der ausgewählten Zahlungen hat einen Empfänger mit Kontonummer. Bitte mit ✎ zuordnen.' });
      return;
    }
    setBusy(true);
    const name = `Kopra_Zahllauf_${jetztName()}.TXT`;
    let laufId = null;
    if (inDatei.length) {
      const { inhalt, summe: s, anzahl } = transferDatei(inDatei, einst.kopra_debit_konto || '1610015777415');
      herunterladen(name, inhalt);
      const pos = inDatei.map((g) => ({ empfaenger: g.empfaenger.name, konto: g.empfaenger.konto_nr, betrag: g.summe, belege: g.rows.map((r) => r.id) }));
      const { data, error } = await supabase.from('zahllaeufe')
        .insert({ erstellt_von: wer, datei_name: name, anzahl, summe: s, positionen: pos }).select('id').single();
      if (error) setError(error.message);
      laufId = data?.id || null;
      const ids = inDatei.flatMap((g) => g.rows.map((r) => r.id));
      if (laufId) {
        const { error: e2 } = await supabase.from('offene_zahlungen').update({ zahllauf_id: laufId }).in('id', ids);
        if (e2) setError(e2.message); else patchLokal(ids, { zahllauf_id: laufId });
      }
    }
    setLauf({ name: inDatei.length ? name : null, inDatei, einzeln, ohneEmpfaenger });
    setBusy(false);
  }

  // ---------- Bezahlt markieren (mehrere auf einmal) ----------
  async function alsBezahlt(liste) {
    const ids = liste.filter((r) => r.status === 'offen').map((r) => r.id);
    if (!ids.length) return;
    setBusy(true); setMeldung(null);
    const jetzt = new Date().toISOString();
    const { error } = await supabase.from('offene_zahlungen')
      .update({ status: 'bestaetigt', bestaetigt_am: jetzt, bestaetigt_von: wer })
      .in('id', ids).eq('status', 'offen');
    if (error) { setError(error.message); setBusy(false); return; }
    patchLokal(ids, { status: 'bestaetigt', bestaetigt_am: jetzt, bestaetigt_von: wer });
    setSel(new Set());
    const text = [`${ids.length} Zahlung(en) als bezahlt markiert.`];
    const dateien = liste.filter((r) => r.drive_file_id && !r.verschoben_am).map((r) => r.drive_file_id);
    const fehl = await verschieben(liste, dateien, 'bank', text);
    setMeldung({ typ: fehl ? 'warnung' : 'ok', text: text.join(' ') });
    setBusy(false);
  }

  async function zurueck(liste) {
    const ids = liste.filter((r) => r.status === 'bestaetigt').map((r) => r.id);
    if (!ids.length) return;
    setBusy(true); setMeldung(null);
    const { error } = await supabase.from('offene_zahlungen')
      .update({ status: 'offen', bestaetigt_am: null, bestaetigt_von: null })
      .in('id', ids).eq('status', 'bestaetigt');
    if (error) { setError(error.message); setBusy(false); return; }
    patchLokal(ids, { status: 'offen', bestaetigt_am: null, bestaetigt_von: null });
    setSel(new Set());
    const text = [`${ids.length} Zahlung(en) wieder auf offen gesetzt.`];
    const dateien = liste.filter((r) => r.drive_file_id && r.verschoben_am).map((r) => r.drive_file_id);
    const fehl = await verschieben(liste, dateien, 'payment', text);
    setMeldung({ typ: fehl ? 'warnung' : 'ok', text: text.join(' ') });
    setBusy(false);
  }

  // verschiebt Belege und trägt verschoben_am ein; gibt Anzahl Fehler zurück
  async function verschieben(liste, fileIds, ziel, text) {
    if (!fileIds.length) return 0;
    const zielName = ziel === 'bank' ? '„Bank“' : '„Payment“';
    try {
      const erg = await belegeVerschieben(einst, fileIds, ziel);
      const okRows = liste.filter((r) => erg.get(r.drive_file_id)?.ok);
      const fehlRows = liste.filter((r) => r.drive_file_id && fileIds.includes(r.drive_file_id) && !erg.get(r.drive_file_id)?.ok);
      if (okRows.length) {
        const wert = ziel === 'bank' ? new Date().toISOString() : null;
        const ids = okRows.map((r) => r.id);
        await supabase.from('offene_zahlungen').update({ verschoben_am: wert }).in('id', ids);
        patchLokal(ids, { verschoben_am: wert });
        text.push(`${okRows.length} Beleg(e) nach ${zielName} verschoben.`);
      }
      if (fehlRows.length) text.push(`Nicht verschoben: ${fehlRows.map((r) => r.drive_titel || r.empfaenger).join(', ')} – bitte in Drive von Hand verschieben.`);
      return fehlRows.length;
    } catch (e) {
      text.push(`Belege wurden NICHT verschoben (${e.message}). Bitte in Drive von Hand nach ${zielName} verschieben.`);
      return fileIds.length;
    }
  }

  // ---------- Bearbeiten ----------
  function bearbeiten(r) {
    setEditId(r.id);
    setEdit({
      konto: r.konto_vorschlag || '', hinweis: r.hinweis || '', empfaenger_id: r.empfaenger_id || '',
      erstattung: !!r.erstattung_rainer, zahlbetrag: r.zahlbetrag ?? '',
    });
  }
  async function speichern(r) {
    setBusy(true);
    const rainer = empf.find((e) => e.kopra_name === 'RAINER KERZEL');
    const patch = {
      konto_vorschlag: edit.konto || null,
      hinweis: edit.hinweis.trim() || null,
      erstattung_rainer: edit.erstattung,
      empfaenger_id: edit.erstattung && rainer ? rainer.id : (edit.empfaenger_id || null),
      zahlbetrag: edit.zahlbetrag === '' ? null : Number(String(edit.zahlbetrag).replace(/\./g, '').replace(',', '.')),
    };
    const { error } = await supabase.from('offene_zahlungen').update(patch).eq('id', r.id);
    if (error) setError(error.message); else { patchLokal([r.id], patch); setEditId(null); }
    setBusy(false);
  }

  // ---------- Stornieren (z. B. doppelter Beleg) und wieder öffnen ----------
  async function stornieren(r) {
    if (r.status !== 'offen') return;
    let frage = `Diese offene Zahlung stornieren?\n\n${r.empfaenger || ''} · Rp ${fmt(zahlbetragVon(r, empfById.get(r.empfaenger_id)))} · Eingang ${formatDatum(r.eingang)}\n\n`
      + 'Sie wird nicht bezahlt und nicht gebucht und steht danach unter „✖ Abgebrochen“.';
    if (r.zahllauf_id) frage += '\n\nAchtung: Sie steckt schon in einer Kopra-Datei. Wurde die Datei schon in Kopra hochgeladen, dort die Überweisung ebenfalls herausnehmen.';
    if (!window.confirm(frage)) return;
    setBusy(true); setMeldung(null);
    const vermerk = `Storniert in der App am ${new Date().toLocaleDateString('de-DE')}${wer ? ` von ${wer}` : ''}.`;
    const patch = { status: 'abgebrochen', hinweis: r.hinweis ? `${r.hinweis} · ${vermerk}` : vermerk };
    const { data, error } = await supabase.from('offene_zahlungen').update(patch).eq('id', r.id).eq('status', 'offen').select('id');
    if (error) setError(error.message);
    else if (!data?.length) setMeldung({ typ: 'warnung', text: 'Nicht storniert: Die Zahlung ist nicht mehr offen. Bitte Seite neu laden.' });
    else {
      patchLokal([r.id], patch); setEditId(null);
      setSel((alt) => { const n = new Set(alt); n.delete(r.id); return n; });
      setMeldung({ typ: 'ok', text: `Storniert: ${r.empfaenger || 'Zahlung'} über Rp ${fmt(r.betrag)}. Rückgängig unter „✖ Abgebrochen“ mit ↺.` });
    }
    setBusy(false);
  }
  async function wiederOeffnen(r) {
    if (r.status !== 'abgebrochen') return;
    if (!window.confirm(`Diese Zahlung wieder auf „offen“ setzen?\n\n${r.empfaenger || ''} · Rp ${fmt(r.betrag)}${r.drive_file_id ? '\n\nHinweis: Liegt der Beleg nicht mehr im Drive-Ordner „Payment“, bricht der Morgenlauf sie wieder ab.' : ''}`)) return;
    setBusy(true); setMeldung(null);
    const vermerk = `Wieder geöffnet am ${new Date().toLocaleDateString('de-DE')}${wer ? ` von ${wer}` : ''}.`;
    const patch = { status: 'offen', hinweis: r.hinweis ? `${r.hinweis} · ${vermerk}` : vermerk };
    const { error } = await supabase.from('offene_zahlungen').update(patch).eq('id', r.id).eq('status', 'abgebrochen');
    if (error) setError(error.message); else { patchLokal([r.id], patch); setMeldung({ typ: 'ok', text: 'Zahlung wieder auf offen gesetzt.' }); }
    setBusy(false);
  }

  if (loading) return <div>Lade offene Zahlungen…</div>;

  const driveBereit = !!(einst.drive_skript_url && einst.drive_skript_token);
  const inaktiv = empf.filter((e) => !e.aktiv).length;
  function empfAnzeigen() {
    setZeigeEmpf(true);
    setTimeout(() => empfRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' }), 0);
  }
  const auswahlSumme = auswahl.reduce((s, r) => s + zahlbetragVon(r, empfById.get(r.empfaenger_id)), 0);

  return (
    <div>
      <h2 style={{ color: 'var(--color-primary)' }}>Offene Zahlungen</h2>
      {error && <div style={{ color: 'var(--color-danger)', marginBottom: 10 }}>{error}</div>}
      {!driveBereit && (
        <div style={{ ...styles.box, borderColor: 'var(--color-warning)' }}>
          Das automatische Verschieben der Belege nach „Bank“ ist noch nicht eingerichtet (Drive-Skript fehlt). Bis dahin verschiebt der Morgenlauf die Belege bzw. bitte von Hand.
        </div>
      )}

      <div style={{ display: 'flex', gap: 16, marginBottom: 14, flexWrap: 'wrap', fontSize: 13 }}>
        <div style={styles.kpi}><div style={styles.kpiLabel}>Noch zu zahlen</div><div style={styles.kpiValue}>Rp {fmt(summe('offen'))}</div></div>
        <div style={styles.kpi}><div style={styles.kpiLabel}>Bezahlt, Kontoauszug fehlt noch</div><div style={styles.kpiValue}>Rp {fmt(summe('bestaetigt'))}</div></div>
      </div>

      <div style={{ display: 'flex', gap: 10, marginBottom: 12, flexWrap: 'wrap' }}>
        {[
          { key: 'offen', label: `⏳ Offen (${counts.offen || 0})` },
          { key: 'bestaetigt', label: `✔ Bezahlt (${counts.bestaetigt || 0})` },
          { key: 'erledigt', label: `✅ Erledigt (${counts.erledigt || 0})` },
          { key: 'abgebrochen', label: `✖ Abgebrochen (${counts.abgebrochen || 0})` },
          { key: 'all', label: `Alle (${rows.length})` },
        ].map((f) => (
          <button key={f.key} onClick={() => filterSetzen(f.key)}
            style={{ ...styles.tab, background: filter === f.key ? 'var(--color-primary)' : 'white', color: filter === f.key ? 'white' : 'var(--color-text)' }}>
            {f.label}
          </button>
        ))}
        <button onClick={() => setZeigeNeu((v) => !v)} style={{ ...styles.tab, marginLeft: 'auto' }}>✍ Zahlung eingeben</button>
        <button onClick={() => setZeigeWk((v) => !v)} style={styles.tab}>🔁 Monatlich</button>
        <button onClick={() => setNeuEmpf(true)} style={styles.tab}>+ Empfänger</button>
        <button onClick={empfAnzeigen} style={styles.tab}>👥 Empfänger ({empf.length}) ↓</button>
      </div>
      {zeigeNeu && (
        <ManuelleZahlung empf={empf} konten={konten} wer={wer} setError={setError}
          onNeu={(row) => { setRows((a) => [row, ...a]); setMeldung({ typ: 'ok', text: `Zahlung an ${row.empfaenger} über Rp ${fmt(row.betrag)} eingetragen.` }); filterSetzen('offen'); }} />
      )}
      {zeigeWk && <Wiederkehrend empf={empf} konten={konten} setError={setError} onAngelegt={load} />}

      {/* Aktionsleiste für die Auswahl */}
      <div style={styles.leiste}>
        <span style={{ fontSize: 12.5 }}>
          {sel.size ? <><b>{sel.size}</b> ausgewählt · Rp {fmt(auswahlSumme)}</> : 'Zeilen über die Kästchen auswählen'}
        </span>
        {auswahlOffen.length > 0 && (
          <>
            <button disabled={busy} onClick={kopraDatei} style={styles.btnMain}>⬇ Kopra-Datei erstellen ({auswahlOffen.length})</button>
            <label style={{ fontSize: 12 }} title="Im Dezember 2026 hat Kopra BI-FAST-Zeilen im Datei-Upload abgelehnt">
              <input type="checkbox" checked={biFast} onChange={(e) => setBiFast(e.target.checked)} /> andere Banken (BI-FAST) mit in die Datei
            </label>
            <button disabled={busy} onClick={() => alsBezahlt(auswahlOffen)} style={styles.btnPay}>✔ Als bezahlt markieren ({auswahlOffen.length})</button>
          </>
        )}
        {auswahlBezahlt.length > 0 && (
          <button disabled={busy} onClick={() => zurueck(auswahlBezahlt)} style={styles.btnUndo}>↺ Zurück auf offen ({auswahlBezahlt.length})</button>
        )}
        {busy && <span style={{ fontSize: 12, color: 'var(--color-muted)' }}>Bitte warten…</span>}
      </div>

      {meldung && (
        <div style={{ ...styles.box, borderColor: meldung.typ === 'ok' ? 'var(--color-success)' : meldung.typ === 'fehler' ? 'var(--color-danger)' : 'var(--color-warning)' }}>
          {meldung.text} <button onClick={() => setMeldung(null)} style={styles.x}>×</button>
        </div>
      )}

      {lauf && <ZahllaufErgebnis lauf={lauf} onClose={() => setLauf(null)} />}

      <div style={styles.tabelleWrap}>
        <table style={styles.tabelle}>
          <colgroup>
            <col style={{ width: 34 }} /><col style={{ width: 92 }} /><col style={{ width: 170 }} /><col />
            <col style={{ width: 105 }} /><col style={{ width: 62 }} /><col style={{ width: 62 }} /><col style={{ width: 170 }} />
            <col style={{ width: 150 }} /><col style={{ width: 88 }} /><col style={{ width: 48 }} />
          </colgroup>
          <thead>
            <tr>
              <th><input type="checkbox" checked={alleGewaehlt} onChange={alleWaehlen} disabled={!auswahlbar.length} title="Alle auswählen" /></th>
              <th>Eingang / Beleg</th><th>Empfänger</th><th>Beschreibung</th>
              <th style={{ textAlign: 'right' }}>Betrag</th><th>Konto</th><th>Beleg</th><th>Hinweis</th>
              <th>Status</th><th>Überw.</th><th style={styles.stickyTh}></th>
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const e = empfById.get(r.empfaenger_id);
              const zb = zahlbetragVon(r, e);
              const k = konten.find((x) => x.code === r.konto_vorschlag);
              const waehlbar = r.status === 'offen' || r.status === 'bestaetigt';
              return [
                <tr key={r.id} style={sel.has(r.id) ? { background: 'rgba(0,120,90,0.06)' } : undefined}>
                  <td>{waehlbar && <input type="checkbox" checked={sel.has(r.id)} onChange={() => waehle(r.id)} />}</td>
                  <td style={styles.klein}>{formatDatum(r.eingang)}<div style={{ color: 'var(--color-muted)' }}>{r.beleg_datum || ''}</div></td>
                  <td style={styles.zelle}>
                    <div style={styles.kurz} title={r.empfaenger}>{r.empfaenger}</div>
                    {r.quelle === 'manuell' && <div style={styles.tagMuted}>✍ von Hand</div>}
                    {r.quelle === 'wiederkehrend' && <div style={styles.tagMuted}>🔁 monatlich {r.periode || ''}</div>}
                    {r.erstattung_rainer
                      ? <div style={styles.tag}>↪ Erstattung an Rainer</div>
                      : e ? <div style={styles.tagMuted} title={`${e.bank} ${e.konto_nr}`}>{e.bank} {e.ft_service === 'BAU' ? '· BI-FAST' : ''}</div>
                        : <div style={{ ...styles.tagMuted, color: 'var(--color-warning)' }}>kein Empfängerkonto</div>}
                  </td>
                  <td style={styles.zelle}>
                    <div onClick={() => umschalten(r.id)} title={offen.has(r.id) ? '' : r.beschreibung} style={offen.has(r.id) ? styles.lang : styles.kurz}>{r.beschreibung}</div>
                  </td>
                  <td style={{ textAlign: 'right', whiteSpace: 'nowrap', fontWeight: 600 }}>
                    {fmt(zb)}
                    {zb !== Number(r.betrag || 0) && <div style={{ fontWeight: 400, fontSize: 10.5, color: 'var(--color-muted)' }}>Beleg {fmt(r.betrag)}</div>}
                  </td>
                  <td title={k ? `${k.name}${k.name_de ? ' = ' + k.name_de : ''}` : ''}>
                    {r.konto_vorschlag || <span style={{ color: 'var(--color-warning)', fontWeight: 600 }}>offen</span>}
                  </td>
                  <td>{r.drive_url ? <a href={r.drive_url} target="_blank" rel="noreferrer">📄</a> : '—'}{r.verschoben_am ? <span title={`nach Bank verschoben ${formatDatum(r.verschoben_am)}`}> 🏦</span> : ''}</td>
                  <td style={{ ...styles.zelle, fontSize: 11, color: 'var(--color-muted)' }}>
                    {r.hinweis && <div onClick={() => umschalten(r.id)} title={offen.has(r.id) ? 'Zuklappen' : r.hinweis} style={offen.has(r.id) ? styles.lang : styles.kurz}>{r.hinweis}</div>}
                  </td>
                  <td style={{ color: STATUS[r.status]?.color, fontWeight: 600, fontSize: 11 }}>
                    {STATUS[r.status]?.label || r.status}
                    {r.bestaetigt_am && <div style={{ fontWeight: 400, color: 'var(--color-muted)' }}>{formatDatum(r.bestaetigt_am)}{r.bestaetigt_von ? ` · ${r.bestaetigt_von}` : ''}</div>}
                    {r.zahllauf_id && r.status === 'offen' && <div style={{ fontWeight: 400, color: 'var(--color-muted)' }}>in Kopra-Datei</div>}
                  </td>
                  <td style={styles.klein}>{r.ueberweisung_datum ? formatDatum(r.ueberweisung_datum) : '—'}</td>
                  <td style={styles.stickyTd}>
                    {r.status !== 'abgebrochen' && r.status !== 'erledigt' && (
                      <button onClick={() => (editId === r.id ? setEditId(null) : bearbeiten(r))} style={styles.btnIcon} title="Bearbeiten: Empfänger, Konto, Betrag, Hinweis, Stornieren">✎</button>
                    )}
                    {r.status === 'offen' && (
                      <button disabled={busy} onClick={() => stornieren(r)} style={{ ...styles.btnIcon, marginLeft: 4, color: 'var(--color-danger)' }} title="Stornieren (z. B. doppelter Beleg)">✖</button>
                    )}
                    {r.status === 'abgebrochen' && (
                      <button disabled={busy} onClick={() => wiederOeffnen(r)} style={styles.btnIcon} title="Wieder auf offen setzen">↺</button>
                    )}
                  </td>
                </tr>,
                editId === r.id && (
                  <tr key={r.id + '-edit'} style={{ background: 'rgba(0,0,0,0.03)' }}>
                    <td></td>
                    <td colSpan={10}>
                      <div style={{ display: 'flex', gap: 14, flexWrap: 'wrap', alignItems: 'flex-start', padding: '6px 0' }}>
                        <label style={styles.feld}>Empfängerkonto
                          <select value={edit.empfaenger_id} disabled={edit.erstattung} onChange={(ev) => setEdit({ ...edit, empfaenger_id: ev.target.value })} style={{ fontSize: 12, maxWidth: 260 }}>
                            <option value="">— keins —</option>
                            {empf.filter((x) => x.aktiv).map((x) => <option key={x.id} value={x.id}>{x.name} · {x.bank} {x.konto_nr}</option>)}
                          </select>
                        </label>
                        <label style={{ ...styles.feld, flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 16 }}>
                          <input type="checkbox" checked={edit.erstattung} onChange={(ev) => setEdit({ ...edit, erstattung: ev.target.checked })} />
                          von Rainer vorgestreckt → an Rainer erstatten
                        </label>
                        <label style={styles.feld}>Zahlbetrag (leer = Belegbetrag)
                          <input value={edit.zahlbetrag} onChange={(ev) => setEdit({ ...edit, zahlbetrag: ev.target.value })} placeholder={fmt(r.betrag)} style={{ fontSize: 12, width: 130 }} />
                        </label>
                        <label style={styles.feld}>Konto
                          <select value={edit.konto} onChange={(ev) => setEdit({ ...edit, konto: ev.target.value })} style={{ fontSize: 12, maxWidth: 300 }}>
                            <option value="">— offen —</option>
                            {edit.konto && !konten.some((x) => x.code === edit.konto) && <option value={edit.konto}>{edit.konto}</option>}
                            {konten.map((x) => <option key={x.code} value={x.code}>{x.code} {x.name}{x.name_de ? ` (${x.name_de})` : ''}</option>)}
                          </select>
                        </label>
                        <label style={{ ...styles.feld, flex: 1, minWidth: 240 }}>Hinweis
                          <textarea value={edit.hinweis} onChange={(ev) => setEdit({ ...edit, hinweis: ev.target.value })} rows={3} style={{ width: '100%', fontSize: 12 }} />
                        </label>
                        <div style={{ marginTop: 16 }}>
                          <button disabled={busy} onClick={() => speichern(r)} style={styles.btnPay}>Speichern</button>{' '}
                          <button onClick={() => setEditId(null)} style={styles.btnUndo}>Abbrechen</button>
                          {r.status === 'offen' && (
                            <div style={{ marginTop: 10 }}>
                              <button disabled={busy} onClick={() => stornieren(r)} style={{ ...styles.btnUndo, color: 'var(--color-danger)', borderColor: 'var(--color-danger)' }}
                                title="Zahlung wird nicht bezahlt und nicht gebucht (z. B. doppelter Beleg)">✖ Zahlung stornieren</button>
                            </div>
                          )}
                        </div>
                      </div>
                    </td>
                  </tr>
                ),
              ];
            })}
            {visible.length === 0 && (
              <tr><td colSpan={11} style={{ textAlign: 'center', color: 'var(--color-muted)' }}>Keine Einträge in dieser Ansicht.</td></tr>
            )}
          </tbody>
        </table>
      </div>
      <p style={{ fontSize: 11.5, color: 'var(--color-muted)', marginTop: 10 }}>
        Ablauf: Rechnungen anhaken → „Kopra-Datei erstellen“ (alle Rechnungen eines Empfängers werden zu einer Überweisung zusammengefasst;
        vorgestreckte Belege gehen gesammelt an Rainer) → Datei in Kopra unter Transfer → File Upload hochladen (Transaction Type „Detailed“) und freigeben →
        dieselben Zeilen anhaken → „Als bezahlt markieren“. Die Belege werden dabei sofort von „Payment“ nach „Bank“ verschoben (🏦),
        damit sie in keinem weiteren Zahllauf mehr auftauchen. Der Morgenlauf gleicht danach den Kontoauszug ab, trägt das Überweisungsdatum ein und setzt die Zeile auf „Erledigt“.
        Doppelte oder falsche Einträge mit ✖ (oder ✎ → „Zahlung stornieren“) stornieren; sie stehen dann unter „Abgebrochen“ und lassen sich dort mit ↺ wieder öffnen. Wird eine offene Datei aus „Payment“ herausgenommen, gilt der Vorgang ebenfalls als abgebrochen. Klick auf einen gekürzten Text klappt ihn aus.
      </p>

      {/* Zahlungsempfänger: unter den Zahlungen, standardmäßig zugeklappt */}
      <div ref={empfRef} style={{ marginTop: 18, scrollMarginTop: 12 }}>
        <button onClick={() => setZeigeEmpf((v) => !v)} style={styles.klappKopf}>
          <span>{zeigeEmpf ? '▾' : '▸'} 👥 Zahlungsempfänger ({empf.length}{inaktiv ? ` · ${inaktiv} inaktiv` : ''})</span>
          <span style={{ fontSize: 11.5, fontWeight: 400, color: 'var(--color-muted)' }}>{zeigeEmpf ? 'zuklappen' : 'aufklappen'}</span>
        </button>
        {zeigeEmpf && (
          <Empfaenger empf={empf} setEmpf={setEmpf} setError={setError}
            sel={empfSel} setSel={setEmpfSel} onNeu={() => setNeuEmpf(true)} />
        )}
      </div>

      {neuEmpf && (
        <NeuerEmpfaenger onClose={() => setNeuEmpf(false)}
          onAngelegt={(data) => {
            setEmpf((a) => [...a, data].sort((x, y) => x.name.localeCompare(y.name)));
            setEmpfSel((alt) => new Set(alt).add(data.id));
          }} />
      )}
    </div>
  );
}

function ZahllaufErgebnis({ lauf, onClose }) {
  const s = (gs) => gs.reduce((x, g) => x + g.summe, 0);
  return (
    <div style={{ ...styles.box, borderColor: 'var(--color-primary)' }}>
      <button onClick={onClose} style={styles.x}>×</button>
      {lauf.name ? (
        <div style={{ marginBottom: 6 }}>
          <b>Kopra-Datei heruntergeladen:</b> {lauf.name} — {lauf.inDatei.length} Überweisung(en), Rp {fmt(s(lauf.inDatei))}.
          <div style={{ fontSize: 12, color: 'var(--color-muted)' }}>In Kopra: Transfer → Multiple Transfer → File Upload, Transaction Type „Detailed“. Danach die Zeilen hier als bezahlt markieren.</div>
        </div>
      ) : <div style={{ marginBottom: 6 }}><b>Keine Datei erstellt</b> – alle ausgewählten Empfänger sind bei anderen Banken.</div>}
      {lauf.inDatei.length > 0 && (
        <table style={{ fontSize: 12, marginBottom: 6 }}>
          <tbody>
            {lauf.inDatei.map((g) => (
              <tr key={g.empfaenger.id}><td>{g.empfaenger.name}</td><td>{g.empfaenger.konto_nr}</td><td style={{ textAlign: 'right' }}>{fmt(g.summe)}</td><td>„{remarkFuer(g)}“</td></tr>
            ))}
          </tbody>
        </table>
      )}
      {lauf.einzeln.length > 0 && (
        <div style={{ marginBottom: 6 }}>
          <b>Einzeln überweisen</b> (andere Bank, BI-FAST – in Kopra unter Payment Destination List den Empfänger öffnen und „Select“):
          <ul style={{ margin: '4px 0 0 18px' }}>
            {lauf.einzeln.map((g) => <li key={g.empfaenger.id}>{g.empfaenger.name} · {g.empfaenger.bank} {g.empfaenger.konto_nr}: <b>Rp {fmt(g.summe)}</b> ({g.rows.length} Beleg{g.rows.length > 1 ? 'e' : ''})</li>)}
          </ul>
        </div>
      )}
      {lauf.ohneEmpfaenger.length > 0 && (
        <div style={{ color: 'var(--color-warning)' }}>
          <b>Nicht in der Datei, weil kein Empfängerkonto zugeordnet:</b> {lauf.ohneEmpfaenger.map((r) => `${r.empfaenger} (${fmt(r.betrag)})`).join(', ')} – mit ✎ zuordnen und neu erstellen.
        </div>
      )}
    </div>
  );
}

const heuteISO = () => {
  const d = new Date(); const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
};
const zahl = (v) => Number(String(v ?? '').replace(/\./g, '').replace(',', '.').replace(/[^\d.-]/g, '')) || 0;
const NEU_LEER = { empfaenger_id: '', empfaenger: '', beschreibung: '', betrag: '', konto: '', beleg_datum: '', hinweis: '', erstattung: false };

// Zahlung ohne Beleg aus dem Payment-Ordner direkt eintippen
function ManuelleZahlung({ empf, konten, wer, setError, onNeu }) {
  const [f, setF] = useState({ ...NEU_LEER, beleg_datum: heuteISO() });
  const [busy, setBusy] = useState(false);
  const w = (k) => (ev) => setF({ ...f, [k]: ev.target.type === 'checkbox' ? ev.target.checked : ev.target.value });
  const rainer = empf.find((e) => e.kopra_name === 'RAINER KERZEL');
  async function speichern() {
    const e = empf.find((x) => x.id === f.empfaenger_id);
    const name = f.empfaenger.trim() || e?.name || '';
    if (!name || !f.beschreibung.trim() || !zahl(f.betrag)) { setError('Empfänger, Beschreibung und Betrag sind Pflicht.'); return; }
    setBusy(true);
    const [j, m, t] = (f.beleg_datum || '').split('-');
    const row = {
      status: 'offen', quelle: 'manuell', eingang: heuteISO(), beleg_datum: f.beleg_datum ? `${t}.${m}.${j}` : null,
      empfaenger: name, empfaenger_id: f.erstattung && rainer ? rainer.id : (f.empfaenger_id || null),
      erstattung_rainer: f.erstattung, beschreibung: f.beschreibung.trim(), betrag: zahl(f.betrag),
      konto_vorschlag: f.konto || null,
      hinweis: [f.hinweis.trim(), `von Hand eingegeben${wer ? ` (${wer})` : ''}`].filter(Boolean).join(' | '),
    };
    const { data, error } = await supabase.from('offene_zahlungen').insert(row).select('*').single();
    if (error) setError(error.message); else { onNeu(data); setF({ ...NEU_LEER, beleg_datum: heuteISO() }); }
    setBusy(false);
  }
  return (
    <div style={{ ...styles.box, borderColor: 'var(--color-primary)' }}>
      <b>Zahlung von Hand eingeben</b>
      <div style={{ fontSize: 11.5, color: 'var(--color-muted)', margin: '2px 0 8px' }}>
        Für Zahlungen ohne Beleg im Ordner „Payment“. Ein Beleg kann später im Ordner „Bank“ abgelegt werden; der Morgenlauf verknüpft ihn mit der Bankzeile.
      </div>
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', alignItems: 'flex-start' }}>
        <label style={styles.feld}>Empfängerkonto
          <select value={f.empfaenger_id} disabled={f.erstattung} onChange={w('empfaenger_id')} style={{ fontSize: 12, maxWidth: 240 }}>
            <option value="">— keins / neuer Empfänger —</option>
            {empf.filter((x) => x.aktiv).map((x) => <option key={x.id} value={x.id}>{x.name} · {x.bank}</option>)}
          </select>
        </label>
        <label style={styles.feld}>Empfänger (Name, falls abweichend)
          <input value={f.empfaenger} onChange={w('empfaenger')} style={{ fontSize: 12, width: 170 }} />
        </label>
        <label style={{ ...styles.feld, flex: 1, minWidth: 200 }}>Beschreibung
          <input value={f.beschreibung} onChange={w('beschreibung')} style={{ fontSize: 12, width: '100%' }} />
        </label>
        <label style={styles.feld}>Betrag
          <input value={f.betrag} onChange={w('betrag')} style={{ fontSize: 12, width: 120, textAlign: 'right' }} placeholder="z. B. 1.500.000" />
        </label>
        <label style={styles.feld}>Konto
          <select value={f.konto} onChange={w('konto')} style={{ fontSize: 12, maxWidth: 240 }}>
            <option value="">— offen —</option>
            {konten.map((x) => <option key={x.code} value={x.code}>{x.code} {x.name}{x.name_de ? ` (${x.name_de})` : ''}</option>)}
          </select>
        </label>
        <label style={styles.feld}>Belegdatum
          <input type="date" value={f.beleg_datum} onChange={w('beleg_datum')} style={{ fontSize: 12 }} />
        </label>
        <label style={{ ...styles.feld, flex: 1, minWidth: 200 }}>Hinweis
          <input value={f.hinweis} onChange={w('hinweis')} style={{ fontSize: 12, width: '100%' }} />
        </label>
        <label style={{ ...styles.feld, flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 16 }}>
          <input type="checkbox" checked={f.erstattung} onChange={w('erstattung')} /> von Rainer vorgestreckt → an Rainer erstatten
        </label>
        <button disabled={busy} onClick={speichern} style={{ ...styles.btnPay, marginTop: 14 }}>Eintragen</button>
      </div>
    </div>
  );
}

const MONATE_DE = ['Januar', 'Februar', 'März', 'April', 'Mai', 'Juni', 'Juli', 'August', 'September', 'Oktober', 'November', 'Dezember'];
const WK_LEER = { bezeichnung: '', empfaenger_id: '', lohn_mitarbeiter_id: '', betrag: '', konto: '', beschreibung: '{monat} {jahr}', remark: '{mon} {jahr}' };

// Monatliche Zahlungen: Vorlagen pflegen und für einen Monat anlegen
export function Wiederkehrend({ empf, konten, setError, onAngelegt }) {
  const [liste, setListe] = useState([]);
  const [ma, setMa] = useState([]);
  const [neu, setNeu] = useState(WK_LEER);
  const vm = new Date(); vm.setDate(1); vm.setMonth(vm.getMonth() - 1);
  const [jahr, setJahr] = useState(vm.getFullYear());
  const [monat, setMonat] = useState(vm.getMonth() + 1);
  const [erg, setErg] = useState(null);
  const [busy, setBusy] = useState(false);

  async function laden() {
    const [a, b] = await Promise.all([
      supabase.from('wiederkehrende_zahlungen').select('*').order('sortierung', { nullsFirst: false }).order('bezeichnung'),
      supabase.from('lohn_mitarbeiter').select('id,name,austritt').order('sortierung'),
    ]);
    if (a.error) setError(a.error.message); else setListe(a.data || []);
    if (!b.error) setMa(b.data || []);
  }
  useEffect(() => { laden(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  async function aendern(v, patch) {
    const { error } = await supabase.from('wiederkehrende_zahlungen').update(patch).eq('id', v.id);
    if (error) setError(error.message); else setListe((l) => l.map((x) => (x.id === v.id ? { ...x, ...patch } : x)));
  }
  async function anlegen() {
    if (!neu.bezeichnung.trim() || (!neu.lohn_mitarbeiter_id && !zahl(neu.betrag))) { setError('Bezeichnung und Betrag (oder Mitarbeiter aus der Lohnliste) sind Pflicht.'); return; }
    const row = {
      bezeichnung: neu.bezeichnung.trim(), empfaenger_id: neu.empfaenger_id || null,
      lohn_mitarbeiter_id: neu.lohn_mitarbeiter_id ? Number(neu.lohn_mitarbeiter_id) : null,
      betrag: neu.lohn_mitarbeiter_id ? null : zahl(neu.betrag), konto: neu.konto || null,
      beschreibung: neu.beschreibung.includes('{') ? `${neu.bezeichnung.trim()} ${neu.beschreibung}` : neu.beschreibung,
      remark: neu.remark || '{mon} {jahr}', sortierung: (liste.length + 1) * 10,
    };
    const { data, error } = await supabase.from('wiederkehrende_zahlungen').insert(row).select('*').single();
    if (error) setError(error.message); else { setListe((l) => [...l, data]); setNeu(WK_LEER); }
  }
  async function erzeugen() {
    setBusy(true); setErg(null);
    const { data, error } = await supabase.rpc('wiederkehrende_anlegen', { p_jahr: jahr, p_monat: monat });
    if (error) setError(error.message); else { setErg(data || []); onAngelegt?.(); }
    setBusy(false);
  }
  const w = (k) => (ev) => setNeu({ ...neu, [k]: ev.target.value });
  const empfName = (id) => empf.find((e) => e.id === id)?.name;

  return (
    <div style={{ ...styles.box, borderColor: 'var(--color-border)' }}>
      <b>Monatliche Zahlungen</b>
      <div style={{ fontSize: 11.5, color: 'var(--color-muted)', margin: '2px 0 8px' }}>
        Am 1. jedes Monats legt der Morgenlauf (06:52 Uhr) die aktiven Zahlungen für den Vormonat automatisch als offene Zahlungen an.
        Löhne kommen aus der Lohnliste (Basic Salary); ist die Lohnliste für den Monat noch leer, werden die Werte vom Vormonat übernommen und dort eingetragen.
        Offene Vorschüsse (Kasbon) werden mit ihrer Monatsrate abgezogen. Jede Zahlung entsteht pro Monat nur einmal.
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ fontSize: 12 }}>
          <thead><tr><th>Aktiv</th><th>Bezeichnung</th><th>Betrag</th><th>Empfängerkonto</th><th>Konto</th><th>Text in der Überweisung</th><th>Notiz</th></tr></thead>
          <tbody>
            {liste.map((v) => (
              <tr key={v.id} style={v.aktiv ? undefined : { opacity: 0.5 }}>
                <td><input type="checkbox" checked={v.aktiv} onChange={() => aendern(v, { aktiv: !v.aktiv })} /></td>
                <td>{v.bezeichnung}</td>
                <td style={{ textAlign: 'right' }}>
                  {v.lohn_mitarbeiter_id ? <span title="Betrag aus der Lohnliste">aus Lohnliste</span> : (
                    <input defaultValue={fmt(v.betrag)} onBlur={(ev) => { const b = zahl(ev.target.value); if (b && b !== Number(v.betrag)) aendern(v, { betrag: b }); }} style={{ ...styles.inp, width: 100, textAlign: 'right' }} />
                  )}
                </td>
                <td>
                  <select value={v.empfaenger_id || ''} onChange={(ev) => aendern(v, { empfaenger_id: ev.target.value || null })} style={{ ...styles.inp, width: 190 }}>
                    <option value="">— fehlt —</option>
                    {empf.filter((x) => x.aktiv).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                  </select>
                  {!v.empfaenger_id && <div style={{ fontSize: 10.5, color: 'var(--color-warning)' }}>unter 👥 Empfänger anlegen</div>}
                </td>
                <td>
                  <select value={v.konto || ''} onChange={(ev) => aendern(v, { konto: ev.target.value || null })} style={{ ...styles.inp, width: 150 }}>
                    <option value="">—</option>
                    {konten.map((x) => <option key={x.code} value={x.code}>{x.code} {x.name_de || x.name}</option>)}
                  </select>
                </td>
                <td>{v.remark}</td>
                <td style={{ color: 'var(--color-muted)' }}>{v.notiz || (empfName(v.empfaenger_id) ? '' : '')}</td>
              </tr>
            ))}
            <tr>
              <td></td>
              <td><input value={neu.bezeichnung} onChange={w('bezeichnung')} placeholder="z. B. Muliani – Gehalt" style={styles.inp} /></td>
              <td>
                <select value={neu.lohn_mitarbeiter_id} onChange={w('lohn_mitarbeiter_id')} style={{ ...styles.inp, width: 120 }}>
                  <option value="">fester Betrag</option>
                  {ma.filter((m) => !m.austritt).map((m) => <option key={m.id} value={m.id}>Lohnliste: {m.name}</option>)}
                </select>
                {!neu.lohn_mitarbeiter_id && <input value={neu.betrag} onChange={w('betrag')} placeholder="Betrag" style={{ ...styles.inp, width: 100, marginTop: 3 }} />}
              </td>
              <td>
                <select value={neu.empfaenger_id} onChange={w('empfaenger_id')} style={{ ...styles.inp, width: 190 }}>
                  <option value="">— fehlt —</option>
                  {empf.filter((x) => x.aktiv).map((x) => <option key={x.id} value={x.id}>{x.name}</option>)}
                </select>
              </td>
              <td>
                <select value={neu.konto} onChange={w('konto')} style={{ ...styles.inp, width: 150 }}>
                  <option value="">—</option>
                  {konten.map((x) => <option key={x.code} value={x.code}>{x.code} {x.name_de || x.name}</option>)}
                </select>
              </td>
              <td><input value={neu.remark} onChange={w('remark')} title="max. 20 Zeichen; {mon} = Monat kurz, {jahr} = Jahr" style={{ ...styles.inp, width: 120 }} /></td>
              <td><button onClick={anlegen} style={styles.btnPay}>+ Anlegen</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', marginTop: 10, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 12.5 }}>Jetzt anlegen für</span>
        <select value={monat} onChange={(e) => setMonat(Number(e.target.value))}>{MONATE_DE.map((n, i) => <option key={n} value={i + 1}>{n}</option>)}</select>
        <select value={jahr} onChange={(e) => setJahr(Number(e.target.value))}>{[2026, 2027].map((j) => <option key={j}>{j}</option>)}</select>
        <button disabled={busy} onClick={erzeugen} style={styles.btnMain}>Zahlungen anlegen</button>
      </div>
      {erg && (
        <div style={{ marginTop: 8, fontSize: 12 }}>
          {erg.length === 0 ? 'Nichts Neues – für diesen Monat sind alle aktiven Zahlungen schon angelegt.' : (
            <ul style={{ margin: '4px 0 0 18px' }}>
              {erg.map((r) => <li key={r.bezeichnung}>{r.bezeichnung}: {r.betrag == null ? '—' : `Rp ${fmt(r.zahlbetrag)}`}{r.abzug ? ` (Lohn ${fmt(r.betrag)} − Kasbon ${fmt(r.abzug)})` : ''}{r.hinweis ? ` · ${r.hinweis}` : ''}</li>)}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}

const LEER = { name: '', kopra_name: '', konto_nr: '', bank: 'Mandiri', ft_service: 'IBU', bank_code: '', email: '', belegart: 'nota', fester_betrag: '', notiz: '' };
const BANKCODES = { BCA: 'CENAIDJA', BNI: 'BNINIDJA', BRI: 'BRINIDJA', 'CIMB Niaga': 'BNIAIDJA' };

// Eingabefenster für einen neuen Zahlungsempfänger
function NeuerEmpfaenger({ onClose, onAngelegt }) {
  const [neu, setNeu] = useState(LEER);
  const [busy, setBusy] = useState(false);
  const [fehler, setFehler] = useState('');
  const [fertig, setFertig] = useState(null); // angelegter Empfänger
  const w = (k) => (ev) => setNeu({ ...neu, [k]: ev.target.value });

  useEffect(() => {
    const esc = (ev) => { if (ev.key === 'Escape') onClose(); };
    window.addEventListener('keydown', esc);
    return () => window.removeEventListener('keydown', esc);
  }, [onClose]);

  async function anlegen() {
    if (!neu.name.trim() || !neu.kopra_name.trim() || !neu.konto_nr.trim()) { setFehler('Name, Kontoinhaber und Kontonummer sind Pflicht.'); return; }
    setBusy(true); setFehler('');
    const bau = neu.bank !== 'Mandiri';
    const row = {
      ...neu,
      name: neu.name.trim(), kopra_name: neu.kopra_name.trim().toUpperCase(), konto_nr: neu.konto_nr.replace(/\s/g, ''),
      ft_service: bau ? 'BAU' : 'IBU', bank_code: bau ? (neu.bank_code || BANKCODES[neu.bank] || null) : null,
      email: neu.email.trim() || null, fester_betrag: neu.fester_betrag ? Number(String(neu.fester_betrag).replace(/\./g, '')) : null,
      notiz: neu.notiz.trim() || null,
    };
    const { data, error } = await supabase.from('zahlungsempfaenger').insert(row).select('*').single();
    if (error) setFehler(error.message);
    else { onAngelegt(data); setFertig(data); }
    setBusy(false);
  }
  function kopraListe() {
    const d = new Date(); const p = (n) => String(n).padStart(2, '0');
    herunterladen(`Kopra_Empfaengerliste_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.TXT`, empfaengerDatei([fertig], d));
  }

  return (
    <div style={styles.overlay} onMouseDown={(ev) => { if (ev.target === ev.currentTarget) onClose(); }}>
      <div style={styles.fenster} role="dialog" aria-modal="true" aria-label="Neuer Zahlungsempfänger">
        <button onClick={onClose} style={styles.x} title="Schließen (Esc)">×</button>
        <b style={{ fontSize: 15 }}>Neuer Zahlungsempfänger</b>
        {fertig ? (
          <div style={{ marginTop: 10, fontSize: 13 }}>
            <div style={{ color: 'var(--color-success)', fontWeight: 600, marginBottom: 8 }}>✔ {fertig.name} ist angelegt.</div>
            <div style={{ color: 'var(--color-muted)', fontSize: 12, marginBottom: 12 }}>
              Damit Kopra Überweisungen an diesen Empfänger annimmt: Kopra-Empfängerliste herunterladen, in Kopra unter Payment Destination List → File Upload hochladen und freigeben.
              Der Empfänger ist außerdem unten in der Empfängerliste angehakt.
            </div>
            <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
              <button onClick={kopraListe} style={styles.btnMain}>⬇ Kopra-Empfängerliste ({fertig.name})</button>
              <button onClick={() => { setFertig(null); setNeu(LEER); }} style={styles.btnUndo}>Noch einen anlegen</button>
              <button onClick={onClose} style={styles.btnUndo}>Schließen</button>
            </div>
          </div>
        ) : (
          <>
            <div style={{ fontSize: 11.5, color: 'var(--color-muted)', margin: '2px 0 12px' }}>
              „Kontoinhaber (Kopra)“ muss genau so geschrieben sein wie bei der Bank.
            </div>
            <div style={styles.formGrid}>
              <label style={styles.feld}>Name (Anzeige) *
                <input autoFocus value={neu.name} onChange={w('name')} placeholder="z. B. Toko Bangunan" style={styles.inpBreit} />
              </label>
              <label style={styles.feld}>Kontoinhaber (Kopra) *
                <input value={neu.kopra_name} onChange={w('kopra_name')} placeholder="wie bei der Bank" style={styles.inpBreit} />
              </label>
              <label style={styles.feld}>Bank
                <select value={neu.bank} onChange={w('bank')} style={styles.inpBreit}>
                  {['Mandiri', 'BCA', 'BNI', 'BRI', 'CIMB Niaga', 'andere'].map((b) => <option key={b}>{b}</option>)}
                </select>
              </label>
              {neu.bank === 'andere' ? (
                <label style={styles.feld}>BIC der Bank
                  <input value={neu.bank_code} onChange={w('bank_code')} placeholder="z. B. BMRIIDJA" style={styles.inpBreit} />
                </label>
              ) : <div />}
              <label style={styles.feld}>Kontonummer *
                <input value={neu.konto_nr} onChange={w('konto_nr')} inputMode="numeric" style={styles.inpBreit} />
              </label>
              <label style={styles.feld}>Beleg-Art
                <select value={neu.belegart} onChange={w('belegart')} style={styles.inpBreit}>{['nota', 'kwitansi', 'invoice', 'tagihan'].map((b) => <option key={b}>{b}</option>)}</select>
              </label>
              <label style={styles.feld}>Fester Betrag
                <input value={neu.fester_betrag} onChange={w('fester_betrag')} placeholder="leer lassen, wenn wechselnd" style={styles.inpBreit} />
              </label>
              <label style={styles.feld}>E-Mail
                <input value={neu.email} onChange={w('email')} placeholder="optional" style={styles.inpBreit} />
              </label>
              <label style={{ ...styles.feld, gridColumn: '1 / -1' }}>Notiz
                <input value={neu.notiz} onChange={w('notiz')} placeholder="optional" style={styles.inpBreit} />
              </label>
            </div>
            {fehler && <div style={{ color: 'var(--color-danger)', fontSize: 12.5, marginTop: 10 }}>{fehler}</div>}
            <div style={{ display: 'flex', gap: 8, justifyContent: 'flex-end', marginTop: 14 }}>
              <button onClick={onClose} style={styles.btnUndo}>Abbrechen</button>
              <button disabled={busy} onClick={anlegen} style={styles.btnPay}>{busy ? 'Speichert…' : '+ Anlegen'}</button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Empfaenger({ empf, setEmpf, setError, sel, setSel, onNeu }) {
  const [suche, setSuche] = useState('');
  const [zeigeInaktiv, setZeigeInaktiv] = useState(true);
  const [offen, setOffen] = useState(() => new Set()); // aufgeklappte Notizen

  async function aktivUmschalten(e) {
    const { error } = await supabase.from('zahlungsempfaenger').update({ aktiv: !e.aktiv }).eq('id', e.id);
    if (error) setError(error.message); else setEmpf((a) => a.map((x) => (x.id === e.id ? { ...x, aktiv: !e.aktiv } : x)));
  }
  function liste() {
    const l = empf.filter((e) => sel.has(e.id));
    const d = new Date(); const p = (n) => String(n).padStart(2, '0');
    herunterladen(`Kopra_Empfaengerliste_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.TXT`, empfaengerDatei(l, d));
  }
  const q = suche.trim().toLowerCase();
  const sichtbar = empf.filter((e) => (zeigeInaktiv || e.aktiv)
    && (!q || [e.name, e.kopra_name, e.bank, e.notiz].some((v) => (v || '').toLowerCase().includes(q))));
  const umschalten = (id) => setOffen((alt) => { const n = new Set(alt); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  return (
    <div style={{ ...styles.box, borderColor: 'var(--color-border)', padding: '10px 12px' }}>
      <div style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 6 }}>
        <button onClick={onNeu} style={styles.btnPay}>+ Empfänger</button>
        <input value={suche} onChange={(ev) => setSuche(ev.target.value)} placeholder="Suchen (Name, Bank, Notiz)" style={{ fontSize: 12.5, width: 220, padding: '5px 8px' }} />
        <label style={{ fontSize: 12 }}>
          <input type="checkbox" checked={zeigeInaktiv} onChange={(ev) => setZeigeInaktiv(ev.target.checked)} /> inaktive zeigen
        </label>
        <button disabled={!sel.size} onClick={liste} style={{ ...styles.btnMain, marginLeft: 'auto', opacity: sel.size ? 1 : 0.5 }}>⬇ Kopra-Empfängerliste ({sel.size})</button>
      </div>
      <div style={{ fontSize: 11.5, color: 'var(--color-muted)', margin: '0 0 8px' }}>
        Für Kopra: neue Empfänger anhaken (☐ links) und „Kopra-Empfängerliste“ herunterladen; die Datei in Kopra unter Payment Destination List → File Upload hochladen und freigeben.
        Der Schalter neben dem Namen macht einen Empfänger aktiv oder inaktiv (inaktive erscheinen nicht mehr in den Auswahllisten).
      </div>
      <div style={styles.empfWrap}>
        <table style={{ fontSize: 12.5, width: '100%', minWidth: 980, tableLayout: 'fixed' }}>
          <colgroup>
            <col style={{ width: 34 }} /><col style={{ width: 250 }} /><col style={{ width: 190 }} /><col style={{ width: 150 }} />
            <col style={{ width: 130 }} /><col style={{ width: 80 }} /><col style={{ width: 95 }} /><col style={{ width: 160 }} /><col />
          </colgroup>
          <thead>
            <tr>
              <th style={{ ...styles.stickyL0, zIndex: 3 }} title="Für die Kopra-Empfängerliste anhaken">☐</th>
              <th style={{ ...styles.stickyL1, zIndex: 3 }}>Name · aktiv</th>
              <th>Kontoinhaber (Kopra)</th><th>Bank</th><th>Konto</th><th>Beleg-Art</th><th>Fester Betrag</th><th>E-Mail</th><th>Notiz</th>
            </tr>
          </thead>
          <tbody>
            {sichtbar.map((e) => (
              <tr key={e.id}>
                <td style={styles.stickyL0}>
                  <input type="checkbox" title="Für die Kopra-Empfängerliste" checked={sel.has(e.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(e.id)) n.delete(e.id); else n.add(e.id); return n; })} />
                </td>
                <td style={styles.stickyL1}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, justifyContent: 'space-between' }}>
                    <span style={{ ...styles.kurz, cursor: 'default', opacity: e.aktiv ? 1 : 0.45, fontWeight: 600 }} title={e.name}>{e.name}</span>
                    <Schalter an={e.aktiv} onClick={() => aktivUmschalten(e)} />
                  </div>
                </td>
                <td style={{ ...styles.zelle, opacity: e.aktiv ? 1 : 0.45 }}><div style={{ ...styles.kurz, cursor: 'default' }} title={e.kopra_name}>{e.kopra_name}</div></td>
                <td style={{ ...styles.zelle, opacity: e.aktiv ? 1 : 0.45 }}>{e.bank}{e.ft_service === 'BAU' ? <div style={styles.tagMuted}>BI-FAST {e.bank_code || ''}</div> : ''}</td>
                <td style={{ ...styles.klein, opacity: e.aktiv ? 1 : 0.45 }}>{e.konto_nr}</td>
                <td style={{ opacity: e.aktiv ? 1 : 0.45 }}>{e.belegart}</td>
                <td style={{ textAlign: 'right', opacity: e.aktiv ? 1 : 0.45 }}>{e.fester_betrag ? fmt(e.fester_betrag) : ''}</td>
                <td style={{ ...styles.zelle, opacity: e.aktiv ? 1 : 0.45 }}><div style={{ ...styles.kurz, cursor: 'default' }} title={e.email || ''}>{e.email || ''}</div></td>
                <td style={{ ...styles.zelle, color: 'var(--color-muted)', fontSize: 11.5 }}>
                  {e.notiz && <div onClick={() => umschalten(e.id)} title={offen.has(e.id) ? 'Zuklappen' : e.notiz} style={offen.has(e.id) ? styles.lang : styles.kurz}>{e.notiz}</div>}
                </td>
              </tr>
            ))}
            {sichtbar.length === 0 && (
              <tr><td colSpan={9} style={{ textAlign: 'center', color: 'var(--color-muted)' }}>Kein Empfänger gefunden.</td></tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

// Kleiner Ein/Aus-Schalter (aktiv / inaktiv)
function Schalter({ an, onClick }) {
  return (
    <button onClick={onClick} title={an ? 'Aktiv – klicken zum Deaktivieren' : 'Inaktiv – klicken zum Aktivieren'}
      style={{ display: 'inline-flex', alignItems: 'center', gap: 5, border: 'none', background: 'none', cursor: 'pointer', padding: 0, flexShrink: 0 }}>
      <span style={{ position: 'relative', width: 30, height: 16, borderRadius: 8, background: an ? 'var(--color-success)' : '#C5CCD4', transition: 'background .15s' }}>
        <span style={{ position: 'absolute', top: 2, left: an ? 16 : 2, width: 12, height: 12, borderRadius: '50%', background: 'white', transition: 'left .15s' }} />
      </span>
      <span style={{ fontSize: 10.5, color: an ? 'var(--color-success)' : 'var(--color-muted)', width: 34, textAlign: 'left' }}>{an ? 'aktiv' : 'inaktiv'}</span>
    </button>
  );
}

const styles = {
  kpi: { background: 'var(--color-surface)', borderRadius: 8, boxShadow: 'var(--shadow)', padding: '10px 14px', minWidth: 200 },
  kpiLabel: { fontSize: 11.5, color: 'var(--color-muted)' },
  kpiValue: { fontSize: 18, fontWeight: 700, color: 'var(--color-text)' },
  tab: { padding: '6px 12px', borderRadius: 6, fontSize: 12.5, border: '1px solid var(--color-border)', background: 'white', cursor: 'pointer' },
  leiste: { display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap', marginBottom: 10, padding: '8px 10px', background: 'var(--color-surface)', borderRadius: 8, boxShadow: 'var(--shadow)', position: 'sticky', top: 0, zIndex: 3 },
  box: { position: 'relative', background: 'var(--color-surface)', border: '1px solid', borderRadius: 8, padding: '10px 30px 10px 12px', marginBottom: 12, fontSize: 12.5 },
  x: { position: 'absolute', right: 8, top: 6, border: 'none', background: 'none', fontSize: 16, cursor: 'pointer', color: 'var(--color-muted)' },
  tabelleWrap: { background: 'var(--color-surface)', borderRadius: 8, boxShadow: 'var(--shadow)', overflow: 'auto', maxHeight: '70vh' },
  tabelle: { fontSize: 12.5, tableLayout: 'fixed', width: '100%', minWidth: 1100 },
  zelle: { overflow: 'hidden' },
  klein: { whiteSpace: 'nowrap', fontSize: 11.5 },
  stickyTh: { position: 'sticky', right: 0, background: 'var(--color-surface)', zIndex: 2 },
  stickyTd: { position: 'sticky', right: 0, background: 'var(--color-surface)', textAlign: 'center' },
  tag: { fontSize: 10.5, color: 'var(--color-primary)', fontWeight: 600 },
  tagMuted: { fontSize: 10.5, color: 'var(--color-muted)' },
  feld: { display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11.5, color: 'var(--color-muted)' },
  inp: { fontSize: 12, width: 130 },
  btnMain: { padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--color-primary)', color: 'white', fontSize: 12.5, cursor: 'pointer' },
  btnPay: { padding: '6px 12px', borderRadius: 6, border: 'none', background: 'var(--color-success)', color: 'white', fontSize: 12.5, cursor: 'pointer' },
  btnUndo: { padding: '6px 12px', borderRadius: 6, border: '1px solid var(--color-border)', background: 'white', fontSize: 12.5, cursor: 'pointer' },
  btnIcon: { padding: '3px 8px', borderRadius: 6, border: '1px solid var(--color-border)', background: 'white', fontSize: 12, cursor: 'pointer' },
  kurz: { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden', cursor: 'pointer', wordBreak: 'break-word' },
  lang: { cursor: 'pointer', whiteSpace: 'pre-wrap', wordBreak: 'break-word' },
  klappKopf: { width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', padding: '10px 14px', borderRadius: 8, border: '1px solid var(--color-border)', background: 'var(--color-surface)', boxShadow: 'var(--shadow)', fontSize: 14, fontWeight: 600, color: 'var(--color-primary)', cursor: 'pointer', marginBottom: 10 },
  empfWrap: { overflow: 'auto', maxHeight: '65vh', border: '1px solid var(--color-border)', borderRadius: 6 },
  stickyL0: { position: 'sticky', left: 0, background: 'var(--color-surface)', zIndex: 1 },
  stickyL1: { position: 'sticky', left: 34, background: 'var(--color-surface)', zIndex: 1, boxShadow: '2px 0 0 var(--color-border)' },
  overlay: { position: 'fixed', inset: 0, background: 'rgba(15,30,45,0.45)', display: 'flex', alignItems: 'flex-start', justifyContent: 'center', padding: '8vh 16px', zIndex: 50, overflowY: 'auto' },
  fenster: { position: 'relative', background: 'white', borderRadius: 10, boxShadow: '0 10px 40px rgba(0,0,0,0.25)', padding: '18px 22px', width: 'min(620px, 100%)' },
  formGrid: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))', gap: 12 },
  inpBreit: { fontSize: 13, width: '100%', padding: '6px 8px', boxSizing: 'border-box' },
};
