// Parte di fondo dell'estensione: apre Facebook e tiene la foto finche' la
// scheda non la chiede. La foto sta in chrome.storage.session (solo in
// memoria, si cancella chiudendo il browser) e non e' leggibile dalle pagine.
'use strict';

const SCADENZA = 2 * 60 * 1000; // una foto non ritirata entro 2 minuti si scarta
const chiave = (idScheda) => `foto-${idScheda}`;

async function condividi(messaggio, mittente) {
  if (typeof messaggio.immagine !== 'string' || !messaggio.immagine.startsWith('data:image/')) {
    return { ok: false, errore: 'immagine non valida' };
  }
  const posizione = mittente.tab ? { index: mittente.tab.index + 1, windowId: mittente.tab.windowId } : {};
  const scheda = await chrome.tabs.create({ url: 'https://www.facebook.com/', ...posizione });
  await chrome.storage.session.set({
    [chiave(scheda.id)]: { immagine: messaggio.immagine, nome: String(messaggio.nome || 'foto.jpg'), quando: Date.now() },
  });
  return { ok: true };
}

async function ritira(mittente) {
  if (!mittente.tab) return null;
  const k = chiave(mittente.tab.id);
  const dati = (await chrome.storage.session.get(k))[k];
  if (!dati) return null;
  // Non si cancella subito: se Facebook ricarica la pagina mentre si apre, la
  // nuova pagina la ritrova. Si cancella con "fatto" o alla scadenza.
  if (Date.now() - dati.quando > SCADENZA) {
    await chrome.storage.session.remove(k);
    return null;
  }
  return dati;
}

chrome.runtime.onMessage.addListener((messaggio, mittente, rispondi) => {
  const origine = mittente.url ? new URL(mittente.url) : null;
  if (messaggio.tipo === 'condividi' && origine && ['127.0.0.1', 'localhost'].includes(origine.hostname)) {
    condividi(messaggio, mittente).then(rispondi, (errore) => rispondi({ ok: false, errore: errore.message }));
    return true;
  }
  if (messaggio.tipo === 'fatto' && mittente.tab && origine && origine.hostname.endsWith('facebook.com')) {
    chrome.storage.session.remove(chiave(mittente.tab.id)).then(() => rispondi(true));
    return true;
  }
  if (messaggio.tipo === 'ritira' && origine && origine.hostname.endsWith('facebook.com')) {
    ritira(mittente).then(rispondi, () => rispondi(null));
    return true;
  }
  return false;
});

chrome.tabs.onRemoved.addListener((idScheda) => chrome.storage.session.remove(chiave(idScheda)));
