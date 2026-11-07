import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.jsx'

// Nach einem neuen Deploy fehlen die alten Programmteile auf dem Server. Ein noch offener Tab
// findet sie dann nicht mehr ("Failed to fetch dynamically imported module"). In dem Fall
// lädt die Seite einmal neu (höchstens alle 30 Sekunden, damit keine Schleife entsteht).
window.addEventListener('vite:preloadError', (event) => {
  let zuletzt = 0
  try { zuletzt = Number(sessionStorage.getItem('chunkReload') || 0) } catch { /* ignorieren */ }
  if (Date.now() - zuletzt > 30000) {
    try { sessionStorage.setItem('chunkReload', String(Date.now())) } catch { /* ignorieren */ }
    event.preventDefault()
    window.location.reload()
  }
})

createRoot(document.getElementById('root')).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
