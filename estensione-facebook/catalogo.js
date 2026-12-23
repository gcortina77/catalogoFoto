// Gira nella pagina del Catalogo foto (127.0.0.1). Riceve dalla pagina la
// foto gia' preparata e la passa all'estensione, che apre Facebook.
'use strict';

// La pagina lo controlla per sapere se l'estensione c'e'; per sicurezza
// risponde anche a una domanda esplicita ("ping"), vedi sotto.
if (document.documentElement) document.documentElement.dataset.estensioneFacebook = '1';

function comeDataUrl(blob) {
  return new Promise((risolvi, rifiuta) => {
    const lettore = new FileReader();
    lettore.onload = () => risolvi(lettore.result);
    lettore.onerror = () => rifiuta(lettore.error);
    lettore.readAsDataURL(blob);
  });
}

window.addEventListener('message', async (evento) => {
  if (evento.source !== window || !evento.data) return;
  const { tipo } = evento.data;
  if (tipo !== 'catalogo-foto:ping' && tipo !== 'catalogo-foto:facebook') return;
  // Altri programmi possono rispondere su 127.0.0.1: si serve solo il catalogo.
  if (!document.querySelector('meta[name="catalogo-foto"]')) return;

  if (tipo === 'catalogo-foto:ping') {
    window.postMessage({ tipo: 'catalogo-foto:pong', versione: chrome.runtime.getManifest().version }, location.origin);
    return;
  }

  const { richiesta, immagine, nome } = evento.data;
  let risposta;
  try {
    if (!immagine || typeof immagine.type !== 'string' || !immagine.type.startsWith('image/')) {
      throw new Error('immagine non valida');
    }
    risposta = await chrome.runtime.sendMessage({ tipo: 'condividi', immagine: await comeDataUrl(immagine), nome });
    if (!risposta) throw new Error("nessuna risposta dall'estensione: ricaricarla da edge://extensions");
  } catch (errore) {
    risposta = { ok: false, errore: errore.message };
  }
  window.postMessage({ tipo: 'catalogo-foto:facebook-risposta', richiesta, ...risposta }, location.origin);
});

console.info('[Catalogo foto] estensione Facebook attiva su questa pagina');
