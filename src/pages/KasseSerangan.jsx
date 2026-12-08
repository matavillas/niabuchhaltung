import PetitCashAdit from './PetitCashAdit';

// Kasse Projekt Serangan (Kas Proyek Serangan): Bargeld bei I Wayan Gusmika, Belege im Drive-Ordner „Cash Project Serangan“.
export default function KasseSerangan() {
  return (
    <PetitCashAdit
      tabelle="kasse_serangan"
      titel="Kasse Projekt Serangan"
      hinweis="Bargeld bei I Wayan Gusmika für das Projekt Serangan. Einlagen kommen per Überweisung vom Bankkonto, Ausgaben mit Belegen aus dem Drive-Ordner „Cash Project Serangan“."
      ordnerUrl="https://drive.google.com/drive/folders/1MISR_BlVAr1Ao__5pyEA-ETqeSENz7_0"
      ordnerLabel="Serangan-Ordner öffnen"
    />
  );
}
