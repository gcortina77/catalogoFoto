// Server HTTP senza framework: routing manuale su metodo + pathname.
//
// Non c'e' accesso con utente e password: il server ascolta solo su
// 127.0.0.1, quindi lo raggiunge soltanto chi siede a questo computer, e il
// catalogo e' suo. Le difese che restano servono contro le pagine web aperte
// nello stesso browser (vedi controllaRichiesta).
const http = require('http');
const { execFile } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const db = require('./db');
const raw = require('./raw');
const scansione = require('./scansione');
const windows = require('./windows');

const PORTA = process.env.PORT || 3020;
const INDIRIZZO = '127.0.0.1';
const CARTELLA_PUBBLICA = path.join(__dirname, 'public');
const CARTELLA_MINIATURE = process.env.CATALOGO_MINIATURE || path.join(__dirname, 'miniature');

fs.mkdirSync(CARTELLA_MINIATURE, { recursive: true });

// La griglia arriva a pagine: un archivio reale conta decine di migliaia di
// foto e la pagina ne chiede altre man mano che si scorre.
const PER_PAGINA_PREDEFINITO = 120;
const PER_PAGINA_MASSIMO = 500;
const MASSIMO_ID_PER_OPERAZIONE = 10000;
const MASSIMO_MINIATURA = 2 * 1024 * 1024;
const MASSIMO_JSON = 1024 * 1024;

const TIPI_MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

// --- Utilita' ---------------------------------------------------------------

class ErroreHttp extends Error {
  constructor(codice, messaggio) {
    super(messaggio);
    this.codice = codice;
  }
}

function inviaJson(res, codice, corpo) {
  const testo = JSON.stringify(corpo);
  res.writeHead(codice, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(testo),
  });
  res.end(testo);
}

function leggiCorpo(req, limite) {
  return new Promise((risolvi, rifiuta) => {
    const pezzi = [];
    let lunghezza = 0;
    req.on('data', (pezzo) => {
      lunghezza += pezzo.length;
      if (lunghezza > limite) {
        rifiuta(new ErroreHttp(413, 'Corpo della richiesta troppo grande.'));
        req.destroy();
        return;
      }
      pezzi.push(pezzo);
    });
    req.on('end', () => risolvi(Buffer.concat(pezzi)));
    req.on('error', rifiuta);
  });
}

async function leggiCorpoJson(req) {
  const corpo = await leggiCorpo(req, MASSIMO_JSON);
  if (corpo.length === 0) return {};
  try {
    return JSON.parse(corpo.toString('utf8'));
  } catch {
    throw new ErroreHttp(400, 'JSON non valido.');
  }
}

function testoOppureNull(valore) {
  if (valore === undefined || valore === null) return null;
  const testo = String(valore).trim();
  return testo === '' ? null : testo;
}

function interoNellIntervallo(valore, predefinito, minimo, massimo) {
  if (valore === undefined || valore === null || valore === '') return predefinito;
  const numero = Number(valore);
  if (!Number.isInteger(numero)) return predefinito;
  return Math.min(Math.max(numero, minimo), massimo);
}

function interoObbligatorio(valore, messaggio) {
  const numero = Number(valore);
  if (valore === null || valore === '' || !Number.isInteger(numero)) throw new ErroreHttp(400, messaggio);
  return numero;
}

function elencoId(valore) {
  if (!Array.isArray(valore) || valore.length === 0) {
    throw new ErroreHttp(400, 'Nessuna foto indicata.');
  }
  if (valore.length > MASSIMO_ID_PER_OPERAZIONE) {
    throw new ErroreHttp(400, `Al massimo ${MASSIMO_ID_PER_OPERAZIONE} foto per volta.`);
  }
  return valore.map((id) => interoObbligatorio(id, 'Identificativo di foto non valido.'));
}

// Esegue la stessa istruzione su molti id, a gruppi: SQLite limita il numero
// di parametri di una singola query.
function perGruppiDiId(ids, sqlConSegnaposto, parametriIniziali) {
  db.exec('BEGIN');
  try {
    for (let i = 0; i < ids.length; i += 500) {
      const gruppo = ids.slice(i, i + 500);
      const segnaposto = gruppo.map(() => '?').join(', ');
      db.prepare(sqlConSegnaposto.replace('(?)', `(${segnaposto})`)).run(...parametriIniziali, ...gruppo);
    }
    db.exec('COMMIT');
  } catch (errore) {
    db.exec('ROLLBACK');
    throw errore;
  }
}

// Su Windows "D:\Foto" e "d:\foto" sono la stessa cartella, e cosi' "Z:\Foto"
// e "\\nas\giuseppe\Foto" quando Z: e' mappata su \\nas\giuseppe.
function chiavePercorso(percorso, mappature) {
  let pulito = path.resolve(percorso);
  const lettera = pulito.slice(0, 2).toUpperCase();
  if (mappature.has(lettera)) pulito = path.join(mappature.get(lettera), pulito.slice(2));
  return process.platform === 'win32' ? pulito.toLowerCase() : pulito;
}

function contiene(padre, figlio, mappature) {
  const relativo = path.relative(chiavePercorso(padre, mappature), chiavePercorso(figlio, mappature));
  return relativo === '' || (!relativo.startsWith('..') && !path.isAbsolute(relativo));
}

// Un'unita' di rete che non risponde puo' far attendere il sistema anche per
// decine di secondi: meglio arrendersi prima e dirlo.
function conLimite(promessa, millisecondi) {
  let timer;
  const scadenza = new Promise((_, rifiuta) => {
    timer = setTimeout(() => rifiuta(new Error('Tempo scaduto.')), millisecondi);
  });
  return Promise.race([promessa, scadenza]).finally(() => clearTimeout(timer));
}

function serveStatic(req, res, pathname) {
  const percorsoRichiesto = pathname === '/' ? '/index.html' : pathname;
  const percorso = path.join(CARTELLA_PUBBLICA, path.normalize(percorsoRichiesto));

  // Rifiuta qualsiasi percorso che esca dalla cartella pubblica.
  if (!percorso.startsWith(CARTELLA_PUBBLICA)) {
    res.writeHead(403);
    res.end('Accesso negato');
    return;
  }

  fs.readFile(percorso, (errore, contenuto) => {
    if (errore) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Pagina non trovata');
      return;
    }
    const tipo = TIPI_MIME[path.extname(percorso).toLowerCase()] || 'application/octet-stream';
    // no-cache: dopo un aggiornamento di app\ il browser non deve continuare
    // a usare la pagina vecchia che ha in memoria.
    res.writeHead(200, { 'Content-Type': tipo, 'Cache-Control': 'no-cache' });
    res.end(contenuto);
  });
}

function inviaFile(res, percorso, tipo) {
  const flusso = fs.createReadStream(percorso);
  flusso.on('open', () => {
    // L'indirizzo della foto contiene la sua versione (?v=...), quindi il
    // browser puo' tenerla in memoria a lungo senza rischiare di mostrarne
    // una vecchia.
    res.writeHead(200, { 'Content-Type': tipo, 'Cache-Control': 'private, max-age=604800' });
    flusso.pipe(res);
  });
  flusso.on('error', () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    inviaJson(res, 404, { error: 'File non trovato: forse spostato o su un disco scollegato.' });
  });
}

// --- Difese -----------------------------------------------------------------
// Una pagina qualunque aperta nel browser potrebbe provare a chiamare
// http://127.0.0.1:3020. Due regole la fermano:
// - l'Host deve essere quello locale, contro il "DNS rebinding" (un dominio
//   esterno che si fa risolvere in 127.0.0.1 per leggere le risposte);
// - le POST devono avere un Content-Type che un modulo HTML non sa produrre,
//   cosi' il browser e' costretto a chiedere il permesso CORS, che qui non
//   viene mai concesso. PUT e DELETE lo richiedono gia' di loro.

const HOST_AMMESSI = new Set(['localhost', '127.0.0.1']);

function controllaRichiesta(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').toLowerCase();
  if (!HOST_AMMESSI.has(host)) throw new ErroreHttp(403, 'Richiesta rifiutata.');
  if (req.method === 'POST') {
    const tipo = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (tipo !== 'application/json' && tipo !== 'image/jpeg') {
      throw new ErroreHttp(415, 'Tipo di contenuto non ammesso.');
    }
  }
}

// --- Miniature --------------------------------------------------------------
// Il server non sa ridimensionare le immagini (nessuna dipendenza): le
// miniature le disegna il browser su un canvas e le manda qui, che le tiene
// in una cartella come cache. Cancellarla costa solo il tempo di rifarle.

const percorsoMiniatura = (id) => path.join(CARTELLA_MINIATURE, `${id}.jpg`);

function eliminaMiniatura(id) {
  fs.rm(percorsoMiniatura(id), { force: true }, () => {});
}

// --- Conversioni ------------------------------------------------------------

function serializzaFoto(riga) {
  return {
    id: riga.id,
    nome: riga.nome,
    percorso: riga.percorso_relativo,
    cartella_id: riga.cartella_id,
    cartella: riga.cartella_percorso,
    dimensione: riga.dimensione,
    data_scatto: riga.data_scatto,
    origine_data: riga.origine_data,
    anno: riga.anno,
    anno_manuale: riga.anno_manuale === 1,
    fotocamera: riga.fotocamera,
    categoria_id: riga.categoria_id,
    miniatura: riga.miniatura === 1,
    preferita: riga.preferita === 1,
    versione: riga.data_modifica_file,
  };
}

function leggiFoto(id) {
  const riga = db
    .prepare(
      'SELECT f.*, c.percorso AS cartella_percorso FROM foto f JOIN cartelle c ON c.id = f.cartella_id WHERE f.id = ?'
    )
    .get(id);
  if (!riga) throw new ErroreHttp(404, 'Foto non trovata.');
  return riga;
}

// --- Gestori: catalogo ------------------------------------------------------

// Tutto quello che serve alla barra laterale, in una sola chiamata.
// Le copie identiche (doppione = 1) non si contano e non si mostrano mai:
// per l'utente non esistono.
function statoCatalogo(res) {
  inviaJson(res, 200, {
    totale: db.prepare('SELECT COUNT(*) AS totale FROM foto WHERE doppione = 0').get().totale,
    doppioni: db.prepare('SELECT COUNT(*) AS totale FROM foto WHERE doppione = 1').get().totale,
    preferite: db.prepare('SELECT COUNT(*) AS totale FROM foto WHERE preferita = 1 AND doppione = 0').get().totale,
    senzaCategoria: db
      .prepare('SELECT COUNT(*) AS totale FROM foto WHERE categoria_id IS NULL AND doppione = 0')
      .get().totale,
    anni: db
      .prepare('SELECT anno, COUNT(*) AS totale FROM foto WHERE doppione = 0 GROUP BY anno ORDER BY anno DESC')
      .all(),
    fotocamere: db
      .prepare(
        'SELECT fotocamera, COUNT(*) AS totale FROM foto WHERE fotocamera IS NOT NULL AND doppione = 0' +
          ' GROUP BY fotocamera ORDER BY fotocamera COLLATE NOCASE'
      )
      .all(),
    senzaFotocamera: db
      .prepare('SELECT COUNT(*) AS totale FROM foto WHERE fotocamera IS NULL AND doppione = 0')
      .get().totale,
    categorie: db
      .prepare(
        'SELECT c.id, c.nome, COUNT(f.id) AS totale FROM categorie c' +
          ' LEFT JOIN foto f ON f.categoria_id = c.id AND f.doppione = 0 GROUP BY c.id ORDER BY c.nome COLLATE NOCASE'
      )
      .all(),
    cartelle: db
      .prepare(
        'SELECT c.id, c.percorso, c.ultima_scansione, COUNT(f.id) AS totale,' +
          ' (SELECT COUNT(*) FROM foto d WHERE d.cartella_id = c.id AND d.doppione = 1) AS doppioni' +
          ' FROM cartelle c LEFT JOIN foto f ON f.cartella_id = c.id AND f.doppione = 0' +
          ' GROUP BY c.id ORDER BY c.percorso'
      )
      .all(),
    scansione: scansione.leggiStato(),
  });
}

function elencoFoto(res, url) {
  const parametri = url.searchParams;
  const dove = ['f.doppione = 0'];
  const valori = [];

  const anno = parametri.get('anno');
  if (anno) {
    dove.push('f.anno = ?');
    valori.push(interoObbligatorio(anno, 'Anno non valido.'));
  }

  if (parametri.get('preferite') === '1') dove.push('f.preferita = 1');

  const categoria = parametri.get('categoria');
  if (categoria === 'nessuna') {
    dove.push('f.categoria_id IS NULL');
  } else if (categoria) {
    dove.push('f.categoria_id = ?');
    valori.push(interoObbligatorio(categoria, 'Categoria non valida.'));
  }

  // Presente ma vuoto vuol dire "senza dati fotocamera". Non si usa una
  // parola convenzionale come 'nessuna' delle categorie: qui il valore e' un
  // nome libero, e una fotocamera potrebbe chiamarsi in qualunque modo.
  if (parametri.has('fotocamera')) {
    const fotocamera = testoOppureNull(parametri.get('fotocamera'));
    if (fotocamera === null) {
      dove.push('f.fotocamera IS NULL');
    } else {
      dove.push('f.fotocamera = ?');
      valori.push(fotocamera);
    }
  }

  const cartella = parametri.get('cartella');
  if (cartella) {
    dove.push('f.cartella_id = ?');
    valori.push(interoObbligatorio(cartella, 'Cartella non valida.'));
  }

  // La ricerca guarda anche il percorso: le sottocartelle hanno spesso nomi
  // parlanti ("2019 Sardegna") che valgono quanto una categoria.
  const cerca = testoOppureNull(parametri.get('cerca'));
  if (cerca) {
    dove.push("f.percorso_relativo LIKE ? ESCAPE '\\'");
    valori.push(`%${cerca.replace(/[\\%_]/g, (c) => '\\' + c)}%`);
  }

  const condizione = `WHERE ${dove.join(' AND ')}`;
  const verso = parametri.get('ordine') === 'vecchie' ? 'ASC' : 'DESC';
  const perPagina = interoNellIntervallo(parametri.get('per_pagina'), PER_PAGINA_PREDEFINITO, 1, PER_PAGINA_MASSIMO);
  const pagina = interoNellIntervallo(parametri.get('pagina'), 1, 1, Number.MAX_SAFE_INTEGER);
  // "inizio" vince su "pagina": dopo un'eliminazione la pagina gia' caricata
  // ha meno foto, e il numero di pagina farebbe saltare quelle successive.
  const inizio = interoNellIntervallo(parametri.get('inizio'), (pagina - 1) * perPagina, 0, Number.MAX_SAFE_INTEGER);

  const totale = db.prepare(`SELECT COUNT(*) AS totale FROM foto f ${condizione}`).get(...valori).totale;
  // L'anno viene prima della data: una foto con l'anno corretto a mano deve
  // finire nel gruppo del suo anno anche se il file dice altro.
  const righe = db
    .prepare(
      `SELECT f.*, c.percorso AS cartella_percorso FROM foto f JOIN cartelle c ON c.id = f.cartella_id
       ${condizione}
       ORDER BY f.anno ${verso}, f.data_scatto ${verso}, f.id ${verso}
       LIMIT ? OFFSET ?`
    )
    .all(...valori, perPagina, inizio);

  inviaJson(res, 200, { totale, pagina, per_pagina: perPagina, foto: righe.map(serializzaFoto) });
}

function inviaOriginale(res, id) {
  const riga = leggiFoto(id);
  const percorso = path.join(riga.cartella_percorso, riga.percorso_relativo);
  if (riga.anteprima_inizio !== null) return inviaAnteprimaRaw(res, percorso, riga);
  const tipo = scansione.TIPI_IMMAGINE[path.extname(percorso).toLowerCase()] || 'application/octet-stream';
  inviaFile(res, percorso, tipo);
}

// Di un RAW si invia il JPEG che contiene, cioe' solo i suoi byte. Se va
// girato, gli si antepone un piccolo EXIF con l'orientamento e si salta il
// suo FF D8 iniziale, che sta gia' nell'intestazione aggiunta.
function inviaAnteprimaRaw(res, percorso, riga) {
  const testa = riga.orientamento ? raw.intestazioneOrientamento(riga.orientamento) : null;
  const inizio = riga.anteprima_inizio + (testa ? 2 : 0);
  const fine = riga.anteprima_inizio + riga.anteprima_lunghezza - 1;
  const flusso = fs.createReadStream(percorso, { start: inizio, end: fine });
  flusso.on('open', () => {
    res.writeHead(200, {
      'Content-Type': 'image/jpeg',
      'Content-Length': fine - inizio + 1 + (testa ? testa.length : 0),
      'Cache-Control': 'private, max-age=604800',
    });
    if (testa) res.write(testa);
    flusso.pipe(res);
  });
  flusso.on('error', () => {
    if (res.headersSent) {
      res.destroy();
      return;
    }
    inviaJson(res, 404, { error: 'File non trovato: forse spostato o su un disco scollegato.' });
  });
}

function inviaMiniatura(res, id) {
  inviaFile(res, percorsoMiniatura(id), 'image/jpeg');
}

async function salvaMiniatura(req, res, id) {
  leggiFoto(id);
  const corpo = await leggiCorpo(req, MASSIMO_MINIATURA);
  if (corpo.length < 4 || corpo[0] !== 0xff || corpo[1] !== 0xd8) {
    throw new ErroreHttp(400, 'La miniatura deve essere un JPEG.');
  }
  await fs.promises.writeFile(percorsoMiniatura(id), corpo);
  db.prepare('UPDATE foto SET miniatura = 1 WHERE id = ?').run(id);
  res.writeHead(204);
  res.end();
}

const percorsoFoto = (riga) => path.join(riga.cartella_percorso, riga.percorso_relativo);

async function esiste(percorso) {
  try {
    await conLimite(fs.promises.access(percorso), LIMITE_RETE);
    return true;
  } catch {
    return false;
  }
}

// I file vanno nel Cestino di Windows. Su unita' di rete e chiavette non
// c'e' Cestino: la prima richiesta allora non elimina nulla e risponde
// { daConfermare: n }, e solo una seconda con definitiva = true procede.
async function eliminaFoto(req, res) {
  if (scansione.leggiStato().inCorso) {
    throw new ErroreHttp(409, 'Attendere la fine della scansione in corso.');
  }
  const corpo = await leggiCorpoJson(req);
  const righe = elencoId(corpo.ids).map(leggiFoto);
  const percorsi = righe.map(percorsoFoto);

  let risposta;
  try {
    risposta = await windows.elimina(percorsi, corpo.definitiva === true);
  } catch (errore) {
    throw new ErroreHttp(502, `Windows non ha completato l'eliminazione: ${errore.message}`);
  }
  if (risposta.daConfermare) {
    inviaJson(res, 200, { daConfermare: risposta.daConfermare });
    return;
  }

  // Conta il disco, non il codice di ritorno: un file gia' sparito va tolto
  // dal catalogo comunque, uno ancora presente (magari aperto in un altro
  // programma) no.
  const presenti = await Promise.all(percorsi.map(esiste));
  const eliminate = righe.filter((_, i) => !presenti[i]).map((riga) => riga.id);
  const errori = righe.filter((_, i) => presenti[i]).map((riga) => riga.nome);
  if (eliminate.length > 0) {
    perGruppiDiId(eliminate, 'DELETE FROM foto WHERE id IN (?)', []);
    eliminate.forEach(eliminaMiniatura);
    // Una copia identica di una foto eliminata, rimasta altrove sul disco,
    // torna visibile: il file esiste ancora.
    db.ricalcolaDoppioni();
  }
  inviaJson(res, 200, { eliminate, errori });
}

// Senza programma si apre la finestra "Apri con" di Windows.
async function apriFoto(req, res, id) {
  const corpo = await leggiCorpoJson(req);
  const percorso = percorsoFoto(leggiFoto(id));
  if (!(await esiste(percorso))) {
    throw new ErroreHttp(404, 'File non trovato: forse spostato o su un disco scollegato.');
  }
  const programma = testoOppureNull(corpo.programma);
  let aperto;
  try {
    aperto = programma ? await windows.apriCon(percorso, programma) : (await windows.scegliProgramma(percorso)).aperto;
  } catch (errore) {
    throw new ErroreHttp(502, `Windows non ha aperto la foto: ${errore.message}`);
  }
  if (!aperto) throw new ErroreHttp(404, 'Programma non trovato: forse e\' stato disinstallato.');
  res.writeHead(204);
  res.end();
}

async function elencoProgrammi(res, url) {
  const estensione = String(url.searchParams.get('estensione') || '').toLowerCase();
  if (!scansione.TIPI_IMMAGINE[estensione] && !scansione.ESTENSIONI_RAW.has(estensione)) {
    throw new ErroreHttp(400, 'Estensione non valida.');
  }
  try {
    inviaJson(res, 200, await windows.programmiPer(estensione));
  } catch (errore) {
    throw new ErroreHttp(502, `Windows non ha fornito l'elenco dei programmi: ${errore.message}`);
  }
}

async function assegnaCategoria(req, res) {
  const corpo = await leggiCorpoJson(req);
  const ids = elencoId(corpo.ids);
  let categoriaId = null;
  if (corpo.categoria_id !== null && corpo.categoria_id !== undefined && corpo.categoria_id !== '') {
    categoriaId = interoObbligatorio(corpo.categoria_id, 'Categoria non valida.');
    if (!db.prepare('SELECT 1 FROM categorie WHERE id = ?').get(categoriaId)) {
      throw new ErroreHttp(400, 'Categoria inesistente.');
    }
  }
  perGruppiDiId(ids, 'UPDATE foto SET categoria_id = ? WHERE id IN (?)', [categoriaId]);
  inviaJson(res, 200, { aggiornate: ids.length });
}

async function impostaPreferita(req, res) {
  const corpo = await leggiCorpoJson(req);
  const ids = elencoId(corpo.ids);
  if (typeof corpo.preferita !== 'boolean') throw new ErroreHttp(400, 'Indicare preferita: true o false.');
  perGruppiDiId(ids, 'UPDATE foto SET preferita = ? WHERE id IN (?)', [corpo.preferita ? 1 : 0]);
  inviaJson(res, 200, { aggiornate: ids.length });
}

// anno null riporta le foto all'anno della loro data di scatto.
async function impostaAnno(req, res) {
  const corpo = await leggiCorpoJson(req);
  const ids = elencoId(corpo.ids);
  if (corpo.anno === null || corpo.anno === undefined || corpo.anno === '') {
    perGruppiDiId(
      ids,
      'UPDATE foto SET anno = CAST(substr(data_scatto, 1, 4) AS INTEGER), anno_manuale = 0 WHERE id IN (?)',
      []
    );
  } else {
    const anno = interoObbligatorio(corpo.anno, 'Anno non valido.');
    if (anno < 1826 || anno > 2200) throw new ErroreHttp(400, "L'anno deve stare fra il 1826 e il 2200.");
    perGruppiDiId(ids, 'UPDATE foto SET anno = ?, anno_manuale = 1 WHERE id IN (?)', [anno]);
  }
  inviaJson(res, 200, { aggiornate: ids.length });
}

// --- Gestori: categorie -----------------------------------------------------

function nomeCategoria(corpo) {
  const nome = testoOppureNull(corpo.nome);
  if (!nome) throw new ErroreHttp(400, 'Il nome della categoria e\' obbligatorio.');
  if (nome.length > 60) throw new ErroreHttp(400, 'Nome troppo lungo (al massimo 60 caratteri).');
  return nome;
}

async function creaCategoria(req, res) {
  const nome = nomeCategoria(await leggiCorpoJson(req));
  if (db.prepare('SELECT 1 FROM categorie WHERE nome = ?').get(nome)) {
    throw new ErroreHttp(409, 'Esiste gia\' una categoria con questo nome.');
  }
  const info = db.prepare('INSERT INTO categorie (nome) VALUES (?)').run(nome);
  inviaJson(res, 201, { id: Number(info.lastInsertRowid), nome });
}

async function rinominaCategoria(req, res, id) {
  const nome = nomeCategoria(await leggiCorpoJson(req));
  if (!db.prepare('SELECT 1 FROM categorie WHERE id = ?').get(id)) {
    throw new ErroreHttp(404, 'Categoria non trovata.');
  }
  if (db.prepare('SELECT 1 FROM categorie WHERE nome = ? AND id <> ?').get(nome, id)) {
    throw new ErroreHttp(409, 'Esiste gia\' una categoria con questo nome.');
  }
  db.prepare('UPDATE categorie SET nome = ? WHERE id = ?').run(nome, id);
  inviaJson(res, 200, { id, nome });
}

// Le foto della categoria restano nel catalogo, solo senza categoria
// (ON DELETE SET NULL).
function eliminaCategoria(res, id) {
  const info = db.prepare('DELETE FROM categorie WHERE id = ?').run(id);
  if (info.changes === 0) throw new ErroreHttp(404, 'Categoria non trovata.');
  res.writeHead(204);
  res.end();
}

// --- Gestori: cartelle ------------------------------------------------------

async function aggiungiCartella(req, res) {
  const corpo = await leggiCorpoJson(req);
  const richiesto = testoOppureNull(corpo.percorso);
  if (!richiesto) throw new ErroreHttp(400, 'Indicare il percorso della cartella.');
  if (!path.isAbsolute(richiesto)) {
    throw new ErroreHttp(400, 'Serve un percorso completo, per esempio D:\\Foto.');
  }
  const percorso = path.resolve(richiesto);

  let info;
  try {
    info = await conLimite(fs.promises.stat(percorso), LIMITE_RETE);
  } catch {
    throw new ErroreHttp(400, 'La cartella non esiste o non e\' raggiungibile.');
  }
  if (!info.isDirectory()) throw new ErroreHttp(400, 'Il percorso indicato non e\' una cartella.');

  // Cartelle annidate farebbero comparire due volte le stesse foto, anche
  // quando una e' scritta con la lettera dell'unita' e l'altra con il
  // percorso di rete.
  const mappature = await mappatureDiRete();
  for (const esistente of db.prepare('SELECT percorso FROM cartelle').all()) {
    if (contiene(esistente.percorso, percorso, mappature)) {
      throw new ErroreHttp(409, `La cartella e' gia' compresa in ${esistente.percorso}.`);
    }
    if (contiene(percorso, esistente.percorso, mappature)) {
      throw new ErroreHttp(
        409,
        `La cartella contiene ${esistente.percorso}, gia' nel catalogo: rimuovere prima quella.`
      );
    }
  }

  const risultato = db
    .prepare('INSERT INTO cartelle (percorso, data_aggiunta) VALUES (?, ?)')
    .run(percorso, new Date().toISOString());
  const id = Number(risultato.lastInsertRowid);
  scansione.avvia([id], { eliminaMiniatura });
  inviaJson(res, 201, { id, percorso });
}

// Toglie la cartella dal catalogo; i file sul disco non vengono toccati.
function rimuoviCartella(res, id) {
  if (scansione.leggiStato().inCorso) {
    throw new ErroreHttp(409, 'Attendere la fine della scansione in corso.');
  }
  const ids = db.prepare('SELECT id FROM foto WHERE cartella_id = ?').all(id).map((riga) => riga.id);
  const info = db.prepare('DELETE FROM cartelle WHERE id = ?').run(id);
  if (info.changes === 0) throw new ErroreHttp(404, 'Cartella non trovata.');
  ids.forEach(eliminaMiniatura);
  db.ricalcolaDoppioni();
  res.writeHead(204);
  res.end();
}

async function avviaScansione(req, res) {
  const corpo = await leggiCorpoJson(req);
  let ids;
  if (corpo.cartella_id !== undefined && corpo.cartella_id !== null) {
    const id = interoObbligatorio(corpo.cartella_id, 'Cartella non valida.');
    if (!db.prepare('SELECT 1 FROM cartelle WHERE id = ?').get(id)) {
      throw new ErroreHttp(404, 'Cartella non trovata.');
    }
    ids = [id];
  } else {
    ids = db.prepare('SELECT id FROM cartelle ORDER BY percorso').all().map((riga) => riga.id);
  }
  scansione.avvia(ids, { eliminaMiniatura });
  inviaJson(res, 202, scansione.leggiStato());
}

// --- Unita' -----------------------------------------------------------------
// Le unita' di rete non si scoprono provando le lettere una per una: una
// mappata ma scollegata puo' far attendere decine di secondi, e va comunque
// mostrata. Si chiede a Windows con Get-SmbMapping, che risponde in meno di
// un secondo e da' uno stato non tradotto (OK, Disconnected, Unavailable...).
// Le mappature permanenti del registro (HKCU\Network) completano l'elenco nel
// caso il servizio SMB non risponda. Win32_LogicalDisk direbbe tutto in un
// colpo solo, ma interroga anche i lettori di schede vuoti e puo' impiegare
// mezzo minuto.

const LIMITE_RETE = 10000;
const DURATA_CACHE_RETE = 30000;

const SCRIPT_RETE = `
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$elenco = @()
try {
  $elenco += @(Get-SmbMapping -ErrorAction Stop | ForEach-Object {
    [pscustomobject]@{ lettera = $_.LocalPath; remoto = $_.RemotePath; stato = [string]$_.Status }
  })
} catch {}
Get-ChildItem 'HKCU:\\Network' -ErrorAction SilentlyContinue | ForEach-Object {
  $remoto = (Get-ItemProperty $_.PSPath).RemotePath
  $elenco += [pscustomobject]@{ lettera = ($_.PSChildName + ':'); remoto = $remoto; stato = '' }
}
ConvertTo-Json -InputObject @($elenco) -Compress
`;

let cacheRete = null;

// Restituisce [{ lettera: 'Z:', remoto: '\\\\nas\\foto', collegata }], una
// voce per lettera. Fuori da Windows, o se PowerShell non risponde, nessuna.
async function unitaDiRete() {
  if (process.platform !== 'win32') return [];
  if (cacheRete && Date.now() - cacheRete.istante < DURATA_CACHE_RETE) return cacheRete.unita;

  const uscita = await new Promise((risolvi) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(SCRIPT_RETE, 'utf16le').toString('base64')],
      { windowsHide: true, timeout: LIMITE_RETE },
      (errore, testo) => risolvi(errore ? '' : testo)
    );
  });

  const perLettera = new Map();
  let voci = [];
  try {
    voci = JSON.parse(uscita.trim() || '[]');
  } catch {
    voci = [];
  }
  for (const voce of [].concat(voci)) {
    const lettera = String(voce.lettera || '').toUpperCase();
    if (!/^[A-Z]:$/.test(lettera) || !voce.remoto) continue;
    // Get-SmbMapping viene per primo e sa lo stato: il registro aggiunge
    // solo le lettere che mancano.
    if (perLettera.has(lettera)) continue;
    perLettera.set(lettera, { lettera, remoto: voce.remoto, collegata: voce.stato === 'OK' });
  }

  const unita = [...perLettera.values()];
  cacheRete = { istante: Date.now(), unita };
  return unita;
}

async function mappatureDiRete() {
  return new Map((await unitaDiRete()).map((u) => [u.lettera, u.remoto]));
}

// Dischi locali, chiavette e unita' di rete, ciascuno con il percorso da cui
// iniziare a sfogliarlo. Un'unita' di rete scollegata si apre dal suo
// percorso di rete: Windows ricollega la condivisione al volo, se puo'.
async function elencoUnita() {
  const rete = await unitaDiRete();
  const lettereDiRete = new Set(rete.map((u) => u.lettera));

  // Si salta A: e B:, che su alcuni computer interrogano un lettore floppy.
  const lettere = [];
  for (let codice = 67; codice <= 90; codice++) {
    const lettera = `${String.fromCharCode(codice)}:`;
    if (!lettereDiRete.has(lettera)) lettere.push(lettera);
  }
  const presenti = await Promise.all(
    lettere.map((lettera) =>
      conLimite(fs.promises.access(`${lettera}\\`), 2000).then(() => true, () => false)
    )
  );

  const unita = lettere
    .filter((_, indice) => presenti[indice])
    .map((lettera) => ({ nome: `${lettera}\\`, percorso: `${lettera}\\`, tipo: 'disco', dettaglio: null }));
  for (const u of rete) {
    unita.push({
      nome: `${u.lettera}\\`,
      percorso: u.collegata ? `${u.lettera}\\` : u.remoto,
      tipo: 'rete',
      dettaglio: u.collegata ? u.remoto : `${u.remoto} · non collegata`,
    });
  }
  return unita.sort((a, b) => a.nome.localeCompare(b.nome));
}

// Il browser non puo' dare al server il percorso di una cartella scelta
// dall'utente: per sceglierla, la pagina naviga il disco attraverso qui.
// Elenca solo nomi di cartelle, mai il contenuto dei file. Accetta anche
// percorsi di rete scritti a mano (\\server\condivisione).
async function sfoglia(res, url) {
  const richiesto = testoOppureNull(url.searchParams.get('percorso'));
  const casa = os.homedir();
  const scorciatoie = [
    { nome: 'Immagini', percorso: path.join(casa, 'Pictures') },
    { nome: 'Cartella personale', percorso: casa },
  ].filter((voce) => fs.existsSync(voce.percorso));

  if (!richiesto && process.platform === 'win32') {
    inviaJson(res, 200, { percorso: null, genitore: null, cartelle: await elencoUnita(), scorciatoie });
    return;
  }

  let percorso = path.resolve(richiesto || '/');
  let voci;
  try {
    voci = await conLimite(fs.promises.readdir(percorso, { withFileTypes: true }), LIMITE_RETE);
  } catch {
    // Una lettera di rete scollegata non si legge, il suo percorso di rete
    // spesso si': Windows ricollega la condivisione al primo accesso.
    const remoto = (await mappatureDiRete()).get(percorso.slice(0, 2).toUpperCase());
    if (!remoto) throw new ErroreHttp(400, 'Cartella non leggibile o non raggiungibile.');
    percorso = path.join(remoto, percorso.slice(2));
    try {
      voci = await conLimite(fs.promises.readdir(percorso, { withFileTypes: true }), LIMITE_RETE);
    } catch {
      throw new ErroreHttp(
        400,
        `Unita' di rete non raggiungibile (${remoto}): controllare che il computer o il NAS sia acceso, ` +
          'oppure aprirla una volta da Esplora file per ricollegarla.'
      );
    }
  }
  const cartelle = voci
    // Lo stesso criterio della scansione: mostrare una cartella che poi non
    // verrebbe indicizzata confonderebbe.
    .filter((voce) => voce.isDirectory() && !scansione.cartellaDiSistema(voce.name))
    .map((voce) => ({ nome: voce.name, percorso: path.join(percorso, voce.name), tipo: 'cartella' }))
    .sort((a, b) => a.nome.localeCompare(b.nome, 'it', { sensitivity: 'base' }));

  // Dalla radice di un'unita' Windows, o di una condivisione di rete, si
  // risale all'elenco delle unita'.
  const genitore = path.dirname(percorso) === percorso ? (process.platform === 'win32' ? '' : null) : path.dirname(percorso);
  inviaJson(res, 200, { percorso, genitore, cartelle, scorciatoie });
}

// --- Server -----------------------------------------------------------------

const server = http.createServer(async (req, res) => {
  try {
    controllaRichiesta(req);

    const url = new URL(req.url, 'http://localhost');
    const { pathname } = url;
    const metodo = req.method;

    if (!pathname.startsWith('/api/')) {
      if (metodo !== 'GET') throw new ErroreHttp(405, 'Metodo non ammesso.');
      return serveStatic(req, res, pathname);
    }

    if (metodo === 'GET' && pathname === '/api/stato') return statoCatalogo(res);
    if (metodo === 'GET' && pathname === '/api/foto') return elencoFoto(res, url);

    // Prima delle rotte della singola foto, che altrimenti non le vedrebbero.
    if (metodo === 'PUT' && pathname === '/api/foto/categoria') return await assegnaCategoria(req, res);
    if (metodo === 'PUT' && pathname === '/api/foto/anno') return await impostaAnno(req, res);
    if (metodo === 'PUT' && pathname === '/api/foto/preferita') return await impostaPreferita(req, res);
    if (metodo === 'POST' && pathname === '/api/foto/elimina') return await eliminaFoto(req, res);

    const corrispondenzaFile = pathname.match(/^\/api\/foto\/(\d+)\/(originale|miniatura|apri)$/);
    if (corrispondenzaFile) {
      const id = Number(corrispondenzaFile[1]);
      const azione = corrispondenzaFile[2];
      if (metodo === 'GET' && azione === 'originale') return inviaOriginale(res, id);
      if (metodo === 'GET' && azione === 'miniatura') return inviaMiniatura(res, id);
      if (metodo === 'POST' && azione === 'miniatura') return await salvaMiniatura(req, res, id);
      if (metodo === 'POST' && azione === 'apri') return await apriFoto(req, res, id);
    }

    if (metodo === 'GET' && pathname === '/api/programmi') return await elencoProgrammi(res, url);

    const corrispondenzaCategoria = pathname.match(/^\/api\/categorie(?:\/(\d+))?$/);
    if (corrispondenzaCategoria) {
      const id = corrispondenzaCategoria[1] ? Number(corrispondenzaCategoria[1]) : null;
      if (id === null && metodo === 'POST') return await creaCategoria(req, res);
      if (id !== null && metodo === 'PUT') return await rinominaCategoria(req, res, id);
      if (id !== null && metodo === 'DELETE') return eliminaCategoria(res, id);
    }

    const corrispondenzaCartella = pathname.match(/^\/api\/cartelle(?:\/(\d+))?$/);
    if (corrispondenzaCartella) {
      const id = corrispondenzaCartella[1] ? Number(corrispondenzaCartella[1]) : null;
      if (id === null && metodo === 'POST') return await aggiungiCartella(req, res);
      if (id !== null && metodo === 'DELETE') return rimuoviCartella(res, id);
    }

    if (pathname === '/api/scansione') {
      if (metodo === 'GET') return inviaJson(res, 200, scansione.leggiStato());
      if (metodo === 'POST') return await avviaScansione(req, res);
    }

    if (metodo === 'GET' && pathname === '/api/sfoglia') return await sfoglia(res, url);

    throw new ErroreHttp(404, 'Risorsa non trovata.');
  } catch (errore) {
    if (res.headersSent) return;
    if (errore instanceof ErroreHttp) {
      inviaJson(res, errore.codice, { error: errore.message });
      return;
    }
    console.error(errore);
    inviaJson(res, 500, { error: 'Errore interno del server.' });
  }
});

server.listen(PORTA, INDIRIZZO, () => {
  console.log(`Catalogo foto in ascolto su http://${INDIRIZZO}:${PORTA}`);
  // Prepara l'elenco "Apri con" del formato piu' comune, cosi' il primo
  // clic sul menu non attende la compilazione del C#.
  if (process.platform === 'win32') windows.programmiPer('.jpg').catch(() => {});
});
