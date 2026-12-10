import { useEffect, useMemo, useState } from 'react';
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

  if (loading) return <div>Lade offene Zahlungen…</div>;

  const driveBereit = !!(einst.drive_skript_url && einst.drive_skript_token);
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
        <button onClick={() => setZeigeEmpf((v) => !v)} style={{ ...styles.tab, marginLeft: 'auto' }}>👥 Empfänger ({empf.length})</button>
      </div>

      {zeigeEmpf && <Empfaenger empf={empf} setEmpf={setEmpf} setError={setError} />}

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
                      <button onClick={() => (editId === r.id ? setEditId(null) : bearbeiten(r))} style={styles.btnIcon} title="Bearbeiten: Empfänger, Konto, Betrag, Hinweis">✎</button>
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
        Wird eine offene Datei aus „Payment“ herausgenommen, gilt der Vorgang als abgebrochen. Klick auf einen gekürzten Text klappt ihn aus.
      </p>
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

const LEER = { name: '', kopra_name: '', konto_nr: '', bank: 'Mandiri', ft_service: 'IBU', bank_code: '', email: '', belegart: 'nota', fester_betrag: '', notiz: '' };
const BANKCODES = { BCA: 'CENAIDJA', BNI: 'BNINIDJA', BRI: 'BRINIDJA', 'CIMB Niaga': 'BNIAIDJA' };

function Empfaenger({ empf, setEmpf, setError }) {
  const [neu, setNeu] = useState(LEER);
  const [sel, setSel] = useState(() => new Set());
  const [busy, setBusy] = useState(false);

  async function anlegen() {
    if (!neu.name.trim() || !neu.kopra_name.trim() || !neu.konto_nr.trim()) { setError('Name, Kontoinhaber und Kontonummer sind Pflicht.'); return; }
    setBusy(true);
    const bau = neu.bank !== 'Mandiri';
    const row = {
      ...neu,
      name: neu.name.trim(), kopra_name: neu.kopra_name.trim().toUpperCase(), konto_nr: neu.konto_nr.replace(/\s/g, ''),
      ft_service: bau ? 'BAU' : 'IBU', bank_code: bau ? (neu.bank_code || BANKCODES[neu.bank] || null) : null,
      email: neu.email.trim() || null, fester_betrag: neu.fester_betrag ? Number(String(neu.fester_betrag).replace(/\./g, '')) : null,
      notiz: neu.notiz.trim() || null,
    };
    const { data, error } = await supabase.from('zahlungsempfaenger').insert(row).select('*').single();
    if (error) setError(error.message);
    else { setEmpf((a) => [...a, data].sort((x, y) => x.name.localeCompare(y.name))); setNeu(LEER); setSel((s) => new Set(s).add(data.id)); }
    setBusy(false);
  }
  async function aktivUmschalten(e) {
    const { error } = await supabase.from('zahlungsempfaenger').update({ aktiv: !e.aktiv }).eq('id', e.id);
    if (error) setError(error.message); else setEmpf((a) => a.map((x) => (x.id === e.id ? { ...x, aktiv: !e.aktiv } : x)));
  }
  function liste() {
    const l = empf.filter((e) => sel.has(e.id));
    const d = new Date(); const p = (n) => String(n).padStart(2, '0');
    herunterladen(`Kopra_Empfaengerliste_${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.TXT`, empfaengerDatei(l, d));
  }
  const w = (k) => (ev) => setNeu({ ...neu, [k]: ev.target.value });

  return (
    <div style={{ ...styles.box, borderColor: 'var(--color-border)' }}>
      <b>Zahlungsempfänger</b>
      <div style={{ fontSize: 11.5, color: 'var(--color-muted)', margin: '2px 0 8px' }}>
        Neue Empfänger hier anlegen, anhaken und „Kopra-Empfängerliste“ herunterladen. Die Datei in Kopra unter Payment Destination List → File Upload hochladen und freigeben – erst danach nimmt Kopra Überweisungen an diesen Empfänger an.
        „Kontoinhaber (Kopra)“ muss genau so geschrieben sein wie bei der Bank.
      </div>
      <div style={{ overflowX: 'auto' }}>
        <table style={{ fontSize: 12 }}>
          <thead><tr><th></th><th>Name</th><th>Kontoinhaber (Kopra)</th><th>Bank</th><th>Konto</th><th>Beleg-Art</th><th>Fester Betrag</th><th>E-Mail</th><th>Notiz</th><th></th></tr></thead>
          <tbody>
            {empf.map((e) => (
              <tr key={e.id} style={e.aktiv ? undefined : { opacity: 0.45 }}>
                <td><input type="checkbox" checked={sel.has(e.id)} onChange={() => setSel((s) => { const n = new Set(s); if (n.has(e.id)) n.delete(e.id); else n.add(e.id); return n; })} /></td>
                <td>{e.name}</td><td>{e.kopra_name}</td>
                <td>{e.bank}{e.ft_service === 'BAU' ? ` · BI-FAST ${e.bank_code || ''}` : ''}</td>
                <td>{e.konto_nr}</td><td>{e.belegart}</td><td>{e.fester_betrag ? fmt(e.fester_betrag) : ''}</td>
                <td>{e.email || ''}</td><td style={{ color: 'var(--color-muted)' }}>{e.notiz || ''}</td>
                <td><button onClick={() => aktivUmschalten(e)} style={styles.btnIcon}>{e.aktiv ? 'deaktivieren' : 'aktivieren'}</button></td>
              </tr>
            ))}
            <tr>
              <td></td>
              <td><input value={neu.name} onChange={w('name')} placeholder="Anzeigename" style={styles.inp} /></td>
              <td><input value={neu.kopra_name} onChange={w('kopra_name')} placeholder="wie bei der Bank" style={styles.inp} /></td>
              <td>
                <select value={neu.bank} onChange={w('bank')} style={styles.inp}>
                  {['Mandiri', 'BCA', 'BNI', 'BRI', 'CIMB Niaga', 'andere'].map((b) => <option key={b}>{b}</option>)}
                </select>
                {neu.bank === 'andere' && <input value={neu.bank_code} onChange={w('bank_code')} placeholder="BIC, z. B. BMRIIDJA" style={{ ...styles.inp, marginTop: 3 }} />}
              </td>
              <td><input value={neu.konto_nr} onChange={w('konto_nr')} placeholder="Kontonummer" style={styles.inp} /></td>
              <td><select value={neu.belegart} onChange={w('belegart')} style={styles.inp}>{['nota', 'kwitansi', 'invoice', 'tagihan'].map((b) => <option key={b}>{b}</option>)}</select></td>
              <td><input value={neu.fester_betrag} onChange={w('fester_betrag')} placeholder="leer" style={{ ...styles.inp, width: 90 }} /></td>
              <td><input value={neu.email} onChange={w('email')} placeholder="optional" style={styles.inp} /></td>
              <td><input value={neu.notiz} onChange={w('notiz')} placeholder="optional" style={styles.inp} /></td>
              <td><button disabled={busy} onClick={anlegen} style={styles.btnPay}>+ Anlegen</button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <button disabled={!sel.size} onClick={liste} style={{ ...styles.btnMain, marginTop: 8 }}>⬇ Kopra-Empfängerliste ({sel.size})</button>
    </div>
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
};
