import { HashRouter, Routes, Route, NavLink, Navigate } from 'react-router-dom';
import { AuthProvider, useAuth } from './context/AuthContext';
import Login from './pages/Login';
import Overview from './pages/Overview';
import Kassenbuch from './pages/Kassenbuch';
import Bankbuch from './pages/Bankbuch';
import Rooms from './pages/Rooms';
import Sales from './pages/Sales';
import Orders from './pages/Orders';
import Kontenplan from './pages/Kontenplan';
import PetitCashAdit from './pages/PetitCashAdit';
import KassenbuchSakti from './pages/KassenbuchSakti';
import KasseSerangan from './pages/KasseSerangan';
import TerminalLog from './pages/TerminalLog';
import RmsTerminals from './pages/RmsTerminals';
import AccountingLog from './pages/AccountingLog';
import Lohn from './pages/Lohn';
import BerichtLilo from './pages/BerichtLilo';
import OffeneZahlungen from './pages/OffeneZahlungen';

const NAV_ITEMS = [
  { to: '/', label: 'Übersicht', end: true },
  { to: '/kassenbuch', label: 'Kassenbuch' },
  { to: '/petit-cash-adit', label: 'Petit Cash Manager' },
  { to: '/kasse-serangan', label: 'Kasse Serangan' },
  { to: '/kassenbuch-sakti', label: 'Kassenbuch Sakti' },
  { to: '/bankbuch', label: 'Bankbuch' },
  { to: '/offene-zahlungen', label: 'Offene Zahlungen' },
  { to: '/kontenplan', label: 'Kontenplan' },
  { to: '/loehne', label: 'Löhne' },
  { to: '/bericht-lilo', label: 'Bericht an Lilo' },
  { to: '/rooms', label: 'Zimmer' },
  { to: '/sales', label: 'Umsätze & Zahlungsabgleich' },
  { to: '/orders', label: 'Bestellungen' },
];
const GENERALMANAGER_ONLY_NAV = [
  { to: '/terminal-log', label: 'Terminal-Log' },
  { to: '/accounting-log', label: 'Buchhaltungs-Log' },
  { to: '/rms-terminals', label: 'RMS-Terminals' },
];

function Shell() {
  const { profile, signOut } = useAuth();
  const isGeneralmanager = profile?.role === 'generalmanager';
  const navItems = isGeneralmanager ? [...NAV_ITEMS, ...GENERALMANAGER_ONLY_NAV] : NAV_ITEMS;
  return (
    <div style={{ display: 'flex', minHeight: '100vh' }}>
      <aside style={styles.sidebar}>
        <div style={styles.brand}>Mata Villas</div>
        <nav style={{ display: 'flex', flexDirection: 'column', gap: 2, marginTop: 20 }}>
          {navItems.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.end}
              style={({ isActive }) => ({
                ...styles.navLink,
                background: isActive ? 'rgba(255,255,255,0.15)' : 'transparent',
                fontWeight: isActive ? 700 : 400,
              })}
            >
              {item.label}
            </NavLink>
          ))}
        </nav>
        <div style={{ marginTop: 'auto', paddingTop: 20, borderTop: '1px solid rgba(255,255,255,0.15)' }}>
          <div style={{ fontSize: 12.5, opacity: 0.85 }}>{profile?.full_name || profile?.email}</div>
          <div style={{ fontSize: 11, opacity: 0.6, marginBottom: 10 }}>{profile?.role}</div>
          <button onClick={signOut} style={styles.logoutBtn}>Abmelden</button>
        </div>
      </aside>
      <main style={styles.main}>
        <Routes>
          <Route path="/" element={<Overview />} />
          <Route path="/kassenbuch" element={<Kassenbuch />} />
          <Route path="/petit-cash-adit" element={<PetitCashAdit />} />
          <Route path="/kasse-serangan" element={<KasseSerangan />} />
          <Route path="/kassenbuch-sakti" element={<KassenbuchSakti />} />
          <Route path="/bankbuch" element={<Bankbuch />} />
          <Route path="/offene-zahlungen" element={<OffeneZahlungen />} />
          <Route path="/kontenplan" element={<Kontenplan />} />
          <Route path="/zahlungsabgleich" element={<Sales />} />
          <Route path="/loehne" element={<Lohn />} />
          <Route path="/bericht-lilo" element={<BerichtLilo />} />
          <Route path="/rooms" element={<Rooms />} />
          <Route path="/sales" element={<Sales />} />
          <Route path="/orders" element={<Orders />} />
          <Route
            path="/terminal-log"
            element={isGeneralmanager ? <TerminalLog /> : <Navigate to="/" replace />}
          />
          <Route
            path="/accounting-log"
            element={isGeneralmanager ? <AccountingLog /> : <Navigate to="/" replace />}
          />
          <Route
            path="/rms-terminals"
            element={isGeneralmanager ? <RmsTerminals /> : <Navigate to="/" replace />}
          />
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </main>
    </div>
  );
}

function Gate() {
  const { session, loading } = useAuth();
  if (loading) return <div style={{ padding: 40 }}>Lade…</div>;
  return session ? <Shell /> : <Login />;
}

export default function App() {
  return (
    <AuthProvider>
      <HashRouter>
        <Gate />
      </HashRouter>
    </AuthProvider>
  );
}

const styles = {
  sidebar: {
    width: 150, background: 'var(--color-primary)', color: 'white',
    padding: '20px 12px', display: 'flex', flexDirection: 'column', position: 'sticky', top: 0, height: '100vh', flexShrink: 0,
  },
  brand: { fontSize: 15, fontWeight: 700, letterSpacing: 0.2 },
  navLink: { color: 'white', textDecoration: 'none', padding: '8px 10px', borderRadius: 6, fontSize: 12.5 },
  logoutBtn: { background: 'rgba(255,255,255,0.12)', color: 'white', border: 'none', borderRadius: 6, padding: '7px 10px', fontSize: 12, width: '100%' },
  main: { flex: 1, padding: '20px 22px', overflow: 'auto', minWidth: 0 },
};
