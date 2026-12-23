// Indicizzazione delle cartelle: percorre il disco, legge la data di scatto e
// allinea la tabella foto. I file delle foto vengono solo letti, mai
// modificati, spostati o copiati.
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const db = require('./db');
const { leggiExif } = require('./exif');
const { ESTENSIONI_RAW, descriviRaw } = require('./raw');

// Solo i formati che un browser sa mostrare: il catalogo non converte nulla.
const TIPI_IMMAGINE = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.avif': 'image/avif',
};

// I RAW non sono mostrabili, ma contengono un JPEG gia' pronto: si mostra
// quello (vedi raw.js).
const daIndicizzare = (nome) => {
  const estensione = path.extname(nome).toLowerCase();
  return Boolean(TIPI_IMMAGINE[estensione]) || ESTENSIONI_RAW.has(estensione);
};

const CARTELLE_IGNORATE = new Set(['system volume information', 'node_modules']);

// Cartelle di sistema da non indicizzare: nascoste (.git), di Windows
// ($Recycle.Bin) e dei NAS, che con @ e # tengono cestino, snapshot
// (@Recently-Snapshot, #snapshot) e miniature proprie (@eaDir di Synology):
// entrarci farebbe comparire le stesse foto due o tre volte.
function cartellaDiSistema(nome) {
  return /^[.$@#]/.test(nome) || CARTELLE_IGNORATE.has(nome.toLowerCase());
}

// L'EXIF sta in un segmento che per standard non supera i 64 KB e si trova
// in testa al file: non serve leggere altro.
const BYTE_INTESTAZIONE = 64 * 1024 + 64;

// Le scritture vanno a lotti, ciascuno in una transazione: una per file
// renderebbe lenta la prima scansione di un archivio grande.
const DIMENSIONE_LOTTO = 200;

const inserisci = db.prepare(`
  INSERT INTO foto (cartella_id, percorso_relativo, nome, dimensione, data_modifica_file,
                    data_scatto, origine_data, anno, fotocamera,
                    anteprima_inizio, anteprima_lunghezza, orientamento)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`);
const aggiorna = db.prepare(`
  UPDATE foto SET dimensione = ?, data_modifica_file = ?, data_scatto = ?, origine_data = ?,
                  anno = CASE WHEN anno_manuale = 1 THEN anno ELSE ? END,
                  fotocamera = ?, miniatura = 0,
                  anteprima_inizio = ?, anteprima_lunghezza = ?, orientamento = ?,
                  impronta = NULL
  WHERE id = ?
`);
const elimina = db.prepare('DELETE FROM foto WHERE id = ?');
const salvaImpronta = db.prepare('UPDATE foto SET impronta = ? WHERE id = ?');

const stato = {
  inCorso: false,
  cartella: null,
  esaminate: 0,
  nuove: 0,
  aggiornate: 0,
  rimosse: 0,
  errori: 0,
  avvisi: [],
  terminata: null,
  // 'cartelle' mentre percorre il disco, 'doppioni' mentre confronta i file.
  fase: null,
  daConfrontare: 0,
  confrontati: 0,
  rawSenzaAnteprima: 0,
};
const coda = [];

const due = (valore) => String(valore).padStart(2, '0');

function dataLocale(data) {
  return (
    `${data.getFullYear()}-${due(data.getMonth() + 1)}-${due(data.getDate())}` +
    `T${due(data.getHours())}:${due(data.getMinutes())}:${due(data.getSeconds())}`
  );
}

// Accoda le cartelle e, se non c'e' gia' una scansione in corso, la avvia.
// Non attende la fine: l'avanzamento si legge da leggiStato().
function avvia(idCartelle, opzioni) {
  for (const id of idCartelle) if (!coda.includes(id)) coda.push(id);
  if (!stato.inCorso) esegui(opzioni);
}

function leggiStato() {
  return { ...stato, avvisi: [...stato.avvisi], inCoda: coda.length };
}

async function esegui({ eliminaMiniatura }) {
  Object.assign(stato, {
    inCorso: true,
    esaminate: 0,
    nuove: 0,
    aggiornate: 0,
    rimosse: 0,
    errori: 0,
    avvisi: [],
    terminata: null,
    fase: 'cartelle',
    daConfrontare: 0,
    confrontati: 0,
    rawSenzaAnteprima: 0,
  });
  try {
    while (coda.length > 0) {
      const cartella = db.prepare('SELECT * FROM cartelle WHERE id = ?').get(coda.shift());
      if (!cartella) continue; // rimossa mentre era in coda
      stato.cartella = cartella.percorso;
      try {
        await scansionaCartella(cartella, eliminaMiniatura);
      } catch (errore) {
        console.error(errore);
        stato.errori += 1;
        stato.avvisi.push(`Scansione interrotta per ${cartella.percorso}: ${errore.message}`);
      }
    }
    stato.cartella = null;
    stato.fase = 'doppioni';
    try {
      await cercaDoppioni();
    } catch (errore) {
      console.error(errore);
      stato.errori += 1;
      stato.avvisi.push(`Ricerca delle copie identiche interrotta: ${errore.message}`);
    }
    if (stato.rawSenzaAnteprima > 0) {
      stato.avvisi.push(`${stato.rawSenzaAnteprima} file RAW senza anteprima leggibile, non mostrati.`);
    }
  } finally {
    stato.inCorso = false;
    stato.fase = null;
    stato.cartella = null;
    stato.terminata = new Date().toISOString();
  }
}

async function scansionaCartella(cartella, eliminaMiniatura) {
  // Un disco esterno scollegato non e' una cartella svuotata: senza questo
  // controllo la scansione cancellerebbe dal catalogo tutte le sue foto,
  // categorie comprese.
  try {
    const info = await fs.promises.stat(cartella.percorso);
    if (!info.isDirectory()) throw new Error();
  } catch {
    stato.avvisi.push(`Cartella non raggiungibile, catalogo lasciato com'era: ${cartella.percorso}`);
    return;
  }

  const esistenti = new Map(
    db
      .prepare('SELECT id, percorso_relativo, dimensione, data_modifica_file FROM foto WHERE cartella_id = ?')
      .all(cartella.id)
      .map((riga) => [riga.percorso_relativo, riga])
  );
  const visti = new Set();
  const illeggibili = [];
  let lotto = [];

  const scrivi = () => {
    if (lotto.length === 0) return;
    db.exec('BEGIN');
    try {
      lotto.forEach((operazione) => operazione());
      db.exec('COMMIT');
    } catch (errore) {
      db.exec('ROLLBACK');
      throw errore;
    }
    lotto = [];
  };

  for await (const file of percorri(cartella.percorso, '', illeggibili)) {
    visti.add(file.relativo);
    stato.esaminate += 1;

    let info;
    try {
      info = await fs.promises.stat(file.assoluto);
    } catch {
      stato.errori += 1;
      continue;
    }

    const esistente = esistenti.get(file.relativo);
    const modifica = Math.round(info.mtimeMs);
    if (esistente && esistente.dimensione === info.size && esistente.data_modifica_file === modifica) {
      continue;
    }

    const d = await descriviFile(file.assoluto, info);
    // Un RAW di cui non si trova il JPEG incorporato non si saprebbe
    // mostrare: resta fuori dal catalogo (e, se c'era, ne esce).
    if (d.raw && !d.anteprima) {
      visti.delete(file.relativo);
      stato.rawSenzaAnteprima += 1;
      continue;
    }
    const a = d.anteprima || { inizio: null, lunghezza: null };
    if (esistente) {
      lotto.push(() =>
        aggiorna.run(
          d.dimensione, d.modifica, d.dataScatto, d.origine, d.anno, d.fotocamera,
          a.inizio, a.lunghezza, d.orientamento, esistente.id
        )
      );
      eliminaMiniatura(esistente.id);
      stato.aggiornate += 1;
    } else {
      lotto.push(() =>
        inserisci.run(
          cartella.id, file.relativo, path.basename(file.relativo), d.dimensione, d.modifica,
          d.dataScatto, d.origine, d.anno, d.fotocamera, a.inizio, a.lunghezza, d.orientamento
        )
      );
      stato.nuove += 1;
    }
    if (lotto.length >= DIMENSIONE_LOTTO) scrivi();
  }
  scrivi();

  // Toglie dal catalogo i file spariti, ma non quelli che stanno sotto una
  // sottocartella che non si e' riusciti a leggere: li' non si sa nulla.
  const prefissiIgnoti = illeggibili.map((relativo) => relativo + path.sep);
  for (const [relativo, riga] of esistenti) {
    if (visti.has(relativo)) continue;
    if (prefissiIgnoti.some((prefisso) => relativo.startsWith(prefisso))) continue;
    lotto.push(() => elimina.run(riga.id));
    eliminaMiniatura(riga.id);
    stato.rimosse += 1;
  }
  scrivi();

  db.prepare('UPDATE cartelle SET ultima_scansione = ? WHERE id = ?').run(new Date().toISOString(), cartella.id);
}

async function* percorri(radice, relativo, illeggibili) {
  let voci;
  try {
    voci = await fs.promises.readdir(path.join(radice, relativo), { withFileTypes: true });
  } catch {
    illeggibili.push(relativo);
    stato.errori += 1;
    stato.avvisi.push(`Sottocartella non leggibile: ${path.join(radice, relativo)}`);
    return;
  }
  for (const voce of voci) {
    const figlio = relativo ? path.join(relativo, voce.name) : voce.name;
    if (voce.isDirectory()) {
      if (cartellaDiSistema(voce.name)) continue;
      yield* percorri(radice, figlio, illeggibili);
    } else if (voce.isFile() && daIndicizzare(voce.name)) {
      yield { relativo: figlio, assoluto: path.join(radice, figlio) };
    }
  }
}

async function descriviFile(assoluto, info) {
  let exif = null;
  let anteprima = null;
  let orientamento = null;
  const estensione = path.extname(assoluto).toLowerCase();
  const raw = ESTENSIONI_RAW.has(estensione);
  if (raw) {
    try {
      const file = await fs.promises.open(assoluto, 'r');
      try {
        ({ anteprima, orientamento, exif } = await descriviRaw(file, info.size, estensione));
      } finally {
        await file.close();
      }
    } catch {
      stato.errori += 1;
    }
  } else if (estensione === '.jpg' || estensione === '.jpeg') {
    try {
      const file = await fs.promises.open(assoluto, 'r');
      try {
        const buffer = Buffer.alloc(Math.min(BYTE_INTESTAZIONE, info.size));
        await file.read(buffer, 0, buffer.length, 0);
        exif = leggiExif(buffer);
      } finally {
        await file.close();
      }
    } catch {
      stato.errori += 1;
    }
  }

  // Senza EXIF (scansioni, PNG, foto passate da programmi che lo tolgono) la
  // data migliore che resta e' quella di ultima modifica del file.
  const dataScatto = (exif && exif.data) || dataLocale(info.mtime);
  return {
    dimensione: info.size,
    modifica: Math.round(info.mtimeMs),
    dataScatto,
    origine: exif && exif.data ? 'exif' : 'file',
    anno: Number(dataScatto.slice(0, 4)),
    fotocamera: (exif && exif.fotocamera) || null,
    raw,
    anteprima,
    orientamento: orientamento || null,
  };
}

// --- Copie identiche -------------------------------------------------------
// Due file sono la stessa foto se hanno lo stesso contenuto, byte per byte,
// dovunque stiano e comunque si chiamino. Leggerli tutti per intero
// costerebbe troppo: si confrontano solo quelli della stessa dimensione, e
// l'impronta resta salvata finche' il file non cambia.

async function cercaDoppioni() {
  const daLeggere = db
    .prepare(
      `SELECT f.id, c.percorso AS cartella, f.percorso_relativo AS relativo FROM foto f
       JOIN cartelle c ON c.id = f.cartella_id
       WHERE f.impronta IS NULL
         AND f.dimensione IN (SELECT dimensione FROM foto GROUP BY dimensione HAVING COUNT(*) > 1)
       ORDER BY f.dimensione`
    )
    .all();
  stato.daConfrontare = daLeggere.length;
  stato.confrontati = 0;
  for (const riga of daLeggere) {
    try {
      salvaImpronta.run(await impronta(path.join(riga.cartella, riga.relativo)), riga.id);
    } catch {
      // File sparito o disco scollegato: resta senza impronta, quindi visibile.
      stato.errori += 1;
    }
    stato.confrontati += 1;
  }
  db.ricalcolaDoppioni();
}

function impronta(percorso) {
  return new Promise((risolvi, rifiuta) => {
    const hash = crypto.createHash('sha1');
    fs.createReadStream(percorso, { highWaterMark: 1024 * 1024 })
      .on('data', (pezzo) => hash.update(pezzo))
      .on('end', () => risolvi(hash.digest('hex')))
      .on('error', rifiuta);
  });
}

module.exports = { avvia, leggiStato, cartellaDiSistema, TIPI_IMMAGINE, ESTENSIONI_RAW };
