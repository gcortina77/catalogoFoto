// Gira nelle pagine di Facebook. Se l'estensione ha una foto per questa
// scheda (aperta dal Catalogo foto), apre "Crea post" e la allega. Non
// pubblica: il pulsante "Pubblica" lo preme sempre l'utente.
//
// Facebook non offre un modo ufficiale per farlo: si cercano gli elementi
// della pagina come li vedrebbe una persona (il riquadro "A cosa stai
// pensando?", la casella del testo). Se Facebook cambia la pagina questi
// passaggi possono non trovare piu' nulla: allora resta la via manuale,
// perche' il catalogo ha gia' messo la foto negli appunti.
'use strict';

(async () => {
  let dati;
  try {
    dati = await chrome.runtime.sendMessage({ tipo: 'ritira' });
  } catch {
    return;
  }
  if (!dati) return; // una normale visita a Facebook: non si fa nulla

  console.info('[Catalogo foto] foto ricevuta, apro «Crea post»');
  const avviso = creaAvviso();
  avviso.mostra('Catalogo foto: preparo il post con la foto…');

  try {
    const file = comeFile(dati.immagine, dati.nome);
    const casella = await apriCreaPost();
    const allegata = await allega(casella, file);
    chrome.runtime.sendMessage({ tipo: 'fatto' }).catch(() => {});
    if (allegata) {
      avviso.mostra('Foto allegata. Scrivi il testo, se vuoi, e premi «Pubblica».', 'ok', 12000);
    } else {
      throw new Error('allegato non riuscito');
    }
  } catch (errore) {
    chrome.runtime.sendMessage({ tipo: 'fatto' }).catch(() => {});
    console.warn('[Catalogo foto]', errore);
    avviso.mostra(
      'Non sono riuscito ad allegare la foto da solo. Fai clic su «A cosa stai pensando?» e premi Ctrl+V: ' +
        'la foto è già negli appunti.',
      'errore',
      30000
    );
  }
})();

// --- Attese -----------------------------------------------------------------

const pausa = (ms) => new Promise((risolvi) => setTimeout(risolvi, ms));

// Ripete cerca() finche' trova qualcosa o scade il tempo.
async function aspetta(cerca, limite) {
  const fine = Date.now() + limite;
  for (;;) {
    const trovato = cerca();
    if (trovato) return trovato;
    if (Date.now() > fine) return null;
    await pausa(250);
  }
}

const visibile = (el) => el.getClientRects().length > 0;

// --- Passaggi ---------------------------------------------------------------

// "A cosa stai pensando?" nelle lingue piu' probabili.
const TESTO_CREA_POST = /a cosa stai pensando|what'?s on your mind|was machst du gerade|à quoi pensez-vous|qué estás pensando|no que você está pensando/i;

function cercaCasellaPost() {
  for (const dialogo of document.querySelectorAll('[role="dialog"]')) {
    const casella = dialogo.querySelector('[contenteditable="true"][role="textbox"]');
    if (casella && visibile(casella)) return casella;
  }
  return null;
}

async function apriCreaPost() {
  const pulsante = await aspetta(() => {
    for (const el of document.querySelectorAll('[role="button"]')) {
      if (visibile(el) && TESTO_CREA_POST.test(el.textContent || '')) return el;
    }
    return null;
  }, 20000);
  if (!pulsante) throw new Error('riquadro «A cosa stai pensando?» non trovato');
  pulsante.click();

  const casella = await aspetta(cercaCasellaPost, 15000);
  if (!casella) throw new Error('finestra «Crea post» non trovata');
  return casella;
}

// Una foto allegata compare come anteprima <img> con indirizzo blob: o come
// video/immagine nuova dentro la finestra.
function anteprime(dialogo) {
  return dialogo ? dialogo.querySelectorAll('img[src^="blob:"], img[src^="data:"]').length : 0;
}

async function allega(casella, file) {
  const dialogo = casella.closest('[role="dialog"]');
  const prima = anteprime(dialogo);
  const riuscito = () => anteprime(casella.closest('[role="dialog"]') || dialogo) > prima;

  // 1) Come Ctrl+V: la casella del post accetta immagini incollate.
  casella.focus();
  await pausa(400);
  const appunti = new DataTransfer();
  appunti.items.add(file);
  casella.dispatchEvent(new ClipboardEvent('paste', { clipboardData: appunti, bubbles: true, cancelable: true }));
  if (await aspetta(riuscito, 5000)) return true;

  // 2) Come "Foto/video": si consegna il file al campo di scelta dei file.
  let campo = dialogo && dialogo.querySelector('input[type="file"]');
  if (!campo && dialogo) {
    const fotoVideo = [...dialogo.querySelectorAll('[role="button"], [aria-label]')].find((el) =>
      /foto\/video|photo\/video/i.test(el.getAttribute('aria-label') || el.textContent || '')
    );
    if (fotoVideo) {
      fotoVideo.click();
      campo = await aspetta(() => dialogo.querySelector('input[type="file"]'), 5000);
    }
  }
  if (!campo) return false;
  const scelta = new DataTransfer();
  scelta.items.add(file);
  campo.files = scelta.files;
  campo.dispatchEvent(new Event('input', { bubbles: true }));
  campo.dispatchEvent(new Event('change', { bubbles: true }));
  return Boolean(await aspetta(riuscito, 8000));
}

// --- Varie ------------------------------------------------------------------

function comeFile(dataUrl, nome) {
  const [testa, corpo] = dataUrl.split(',');
  const tipo = /data:([^;]+)/.exec(testa)[1];
  const binario = atob(corpo);
  const byte = new Uint8Array(binario.length);
  for (let i = 0; i < binario.length; i++) byte[i] = binario.charCodeAt(i);
  return new File([byte], nome, { type: tipo });
}

function creaAvviso() {
  const riquadro = document.createElement('div');
  Object.assign(riquadro.style, {
    position: 'fixed', left: '50%', bottom: '24px', transform: 'translateX(-50%)', zIndex: '2147483647',
    maxWidth: 'min(560px, 90vw)', padding: '12px 18px', borderRadius: '10px',
    font: '14px/1.4 system-ui, sans-serif', color: '#fff', background: '#1c1f27',
    boxShadow: '0 8px 24px rgba(0,0,0,.4)', borderLeft: '4px solid #1877f2',
  });
  let timer = null;
  return {
    mostra(testo, tipo, durata) {
      riquadro.textContent = '📷 ' + testo;
      riquadro.style.borderLeftColor = tipo === 'ok' ? '#3ecf8e' : tipo === 'errore' ? '#f0605a' : '#1877f2';
      if (!riquadro.isConnected) document.body.append(riquadro);
      clearTimeout(timer);
      if (durata) timer = setTimeout(() => riquadro.remove(), durata);
    },
  };
}
