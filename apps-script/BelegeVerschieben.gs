/**
 * NIA-Verwaltung – Belege zwischen den Drive-Ordnern "Payment" und "Bank" verschieben.
 *
 * Einrichtung (einmalig, im Google-Konto nusindasr@gmail.com):
 * 1. https://script.google.com → "Neues Projekt", Name z. B. "NIA Belege verschieben".
 * 2. Den gesamten Inhalt dieser Datei hineinkopieren und speichern.
 * 3. "Bereitstellen" → "Neue Bereitstellung" → Typ "Web-App".
 *    Ausführen als: "Ich (nusindasr@gmail.com)"
 *    Zugriff: "Jeder"
 * 4. Zugriff erlauben, die angezeigte Web-App-URL kopieren (endet auf /exec)
 *    und an Claude geben (wird in der App unter app_einstellungen.drive_skript_url gespeichert).
 *
 * Das Skript verschiebt nur Dateien, die direkt in "Payment" oder "Bank" liegen,
 * und nur in einen dieser beiden Ordner. Ohne das richtige Token passiert nichts.
 */

const TOKEN = 'HIER_TOKEN_EINSETZEN'; // Token steht in app_einstellungen.drive_skript_token
const ORDNER = {
  payment: '1ozUwyp8sUKzlNlxFBRY4eFPjvKgghqIQ',
  bank: '1PUf_wOj1p2cOqtppG5JXsdAMxPDdAseq',
};

function doPost(e) {
  let req;
  try {
    req = JSON.parse(e.postData.contents);
  } catch (err) {
    return antwort({ ok: false, fehler: 'Ungültige Anfrage' });
  }
  if (req.token !== TOKEN) return antwort({ ok: false, fehler: 'Token falsch' });
  const zielId = ORDNER[req.ziel];
  if (!zielId) return antwort({ ok: false, fehler: 'Ziel muss payment oder bank sein' });
  const ziel = DriveApp.getFolderById(zielId);
  const erlaubt = [ORDNER.payment, ORDNER.bank];

  const ergebnisse = (req.ids || []).slice(0, 200).map(function (id) {
    try {
      const datei = DriveApp.getFileById(id);
      const eltern = datei.getParents();
      let imErlaubtenOrdner = false;
      let schonDa = false;
      while (eltern.hasNext()) {
        const p = eltern.next().getId();
        if (erlaubt.indexOf(p) >= 0) imErlaubtenOrdner = true;
        if (p === zielId) schonDa = true;
      }
      if (schonDa) return { id: id, ok: true, hinweis: 'lag schon im Zielordner' };
      if (!imErlaubtenOrdner) return { id: id, ok: false, fehler: 'Datei liegt nicht in Payment/Bank' };
      datei.moveTo(ziel);
      return { id: id, ok: true };
    } catch (err) {
      return { id: id, ok: false, fehler: String(err) };
    }
  });
  return antwort({ ok: true, ergebnisse: ergebnisse });
}

function doGet() {
  return antwort({ ok: true, info: 'NIA Belege verschieben – bereit' });
}

function antwort(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}
