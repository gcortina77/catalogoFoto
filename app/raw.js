// Anteprime dei file RAW, scritto da zero come exif.js.
//
// Un browser non sa mostrare un RAW, ma quasi tutte le fotocamere vi
// incorporano un JPEG gia' pronto, spesso a piena risoluzione: il catalogo
// mostra quello. Il file non viene mai modificato: si annota solo dove sta il
// JPEG dentro il RAW (inizio e lunghezza) e il server ne invia quei byte.
//
// Due famiglie:
// - RAF (Fujifilm): intestazione propria, che dice dove sta il JPEG;
// - NEF, DNG, CR2, ARW, PEF...: sono file TIFF. Il JPEG sta in una delle
//   directory (IFD): come "JPEGInterchangeFormat" o come striscia unica con
//   compressione JPEG. Si raccolgono tutti i candidati e si tiene il piu'
//   grande che un browser sappia decodificare.

const { leggiExif, leggiExifTiff, haExif } = require('./exif');

const ESTENSIONI_RAW = new Set(['.nef', '.nrw', '.raf', '.dng', '.cr2', '.arw', '.pef', '.srw']);

const TAG_COMPRESSIONE = 0x0103;
const TAG_STRISCE = 0x0111;
const TAG_ORIENTAMENTO = 0x0112;
const TAG_BYTE_STRISCE = 0x0117;
const TAG_SOTTO_IFD = 0x014a;
const TAG_JPEG_INIZIO = 0x0201;
const TAG_JPEG_LUNGHEZZA = 0x0202;
const TAG_PUNTATORE_EXIF = 0x8769;

// Ci si ferma presto con file rovinati, che potrebbero puntare in cerchio.
const MASSIMO_IFD = 32;
const BYTE_TESTA = 64 * 1024 + 64;
// Sotto questa misura e' solo un'icona: meglio niente che una foto sgranata.
const ANTEPRIMA_MINIMA = 16 * 1024;

const DIMENSIONE_TIPO = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8, 13: 4 };

// Lettura a posizione su un file gia' aperto.
async function leggi(file, posizione, lunghezza) {
  const buffer = Buffer.alloc(lunghezza);
  const { bytesRead } = await file.read(buffer, 0, lunghezza, posizione);
  return buffer.subarray(0, bytesRead);
}

// Restituisce { anteprima: { inizio, lunghezza } | null, orientamento, exif }
// per il RAW aperto in "file" di "dimensione" byte. Non lancia: un RAW che non
// si capisce torna semplicemente senza anteprima.
async function descriviRaw(file, dimensione, estensione) {
  try {
    if (estensione === '.raf') return await descriviRaf(file, dimensione);
    return await descriviTiff(file, dimensione);
  } catch {
    return { anteprima: null, orientamento: null, exif: null };
  }
}

// RAF: "FUJIFILMCCD-RAW " in testa; a 84 e 88 inizio e lunghezza del JPEG,
// che porta con se' un EXIF completo (data, fotocamera, orientamento).
async function descriviRaf(file, dimensione) {
  const testa = await leggi(file, 0, 92);
  if (testa.toString('latin1', 0, 16) !== 'FUJIFILMCCD-RAW ') return { anteprima: null, orientamento: null, exif: null };
  const inizio = testa.readUInt32BE(84);
  const lunghezza = testa.readUInt32BE(88);
  const anteprima = (await jpegMostrabile(file, dimensione, inizio, lunghezza)) ? { inizio, lunghezza } : null;
  const exif = anteprima ? leggiExif(await leggi(file, inizio, Math.min(BYTE_TESTA, lunghezza))) : null;
  return { anteprima, orientamento: null, exif };
}

async function descriviTiff(file, dimensione) {
  const testa = await leggi(file, 0, Math.min(BYTE_TESTA, dimensione));
  const ordine = testa.toString('latin1', 0, 2);
  if (ordine !== 'II' && ordine !== 'MM') return { anteprima: null, orientamento: null, exif: null };
  const piccolo = ordine === 'II';

  // Le directory stanno quasi sempre nella testa gia' letta; se no, si va a
  // leggerle dove sono.
  const blocco = async (posizione, lunghezza) =>
    posizione + lunghezza <= testa.length ? testa.subarray(posizione, posizione + lunghezza) : leggi(file, posizione, lunghezza);
  const u16 = (b, o) => (piccolo ? b.readUInt16LE(o) : b.readUInt16BE(o));
  const u32 = (b, o) => (piccolo ? b.readUInt32LE(o) : b.readUInt32BE(o));

  // Valori di una voce (SHORT o LONG), dentro la voce se ci stanno in 4 byte.
  const valori = async (voce) => {
    const misura = DIMENSIONE_TIPO[voce.tipo] || 1;
    const totale = misura * voce.conteggio;
    const dati = totale <= 4 ? voce.grezzo : await blocco(u32(voce.grezzo, 0), Math.min(totale, 4096));
    const elenco = [];
    for (let i = 0; i * misura + misura <= dati.length && i < voce.conteggio; i++) {
      elenco.push(misura === 2 ? u16(dati, i * 2) : u32(dati, i * 4));
    }
    return elenco;
  };

  const candidati = [];
  let orientamento = null;
  const visitate = new Set();
  const daVisitare = [u32(testa, 4)];

  while (daVisitare.length > 0 && visitate.size < MASSIMO_IFD) {
    const posizione = daVisitare.shift();
    if (!posizione || posizione >= dimensione || visitate.has(posizione)) continue;
    visitate.add(posizione);

    const numero = u16(await blocco(posizione, 2), 0);
    if (numero === 0 || numero > 1000) continue;
    const corpo = await blocco(posizione + 2, numero * 12 + 4);
    const voci = new Map();
    for (let i = 0; i < numero && i * 12 + 12 <= corpo.length; i++) {
      const b = i * 12;
      voci.set(u16(corpo, b), { tipo: u16(corpo, b + 2), conteggio: u32(corpo, b + 4), grezzo: corpo.subarray(b + 8, b + 12) });
    }

    // Solo IFD0 dice come va girata la foto: le sotto-directory descrivono
    // immagini gia' "di lato" come il sensore.
    if (visitate.size === 1 && voci.has(TAG_ORIENTAMENTO)) orientamento = (await valori(voci.get(TAG_ORIENTAMENTO)))[0];

    if (voci.has(TAG_JPEG_INIZIO) && voci.has(TAG_JPEG_LUNGHEZZA)) {
      candidati.push({
        inizio: (await valori(voci.get(TAG_JPEG_INIZIO)))[0],
        lunghezza: (await valori(voci.get(TAG_JPEG_LUNGHEZZA)))[0],
      });
    }
    // 6 = JPEG "vecchio stile", 7 = JPEG: nei DNG il 7 vale anche per i dati
    // del sensore (JPEG senza perdita), che jpegMostrabile scarta.
    const compressione = voci.has(TAG_COMPRESSIONE) ? (await valori(voci.get(TAG_COMPRESSIONE)))[0] : null;
    if ((compressione === 6 || compressione === 7) && voci.has(TAG_STRISCE) && voci.has(TAG_BYTE_STRISCE)) {
      const strisce = await valori(voci.get(TAG_STRISCE));
      const byte = await valori(voci.get(TAG_BYTE_STRISCE));
      if (strisce.length === 1 && byte.length === 1) candidati.push({ inizio: strisce[0], lunghezza: byte[0] });
    }

    if (voci.has(TAG_SOTTO_IFD)) daVisitare.push(...(await valori(voci.get(TAG_SOTTO_IFD))));
    if (voci.has(TAG_PUNTATORE_EXIF)) daVisitare.push(...(await valori(voci.get(TAG_PUNTATORE_EXIF))));
    if (numero * 12 + 4 <= corpo.length) daVisitare.push(u32(corpo, numero * 12)); // IFD successiva
  }

  candidati.sort((a, b) => b.lunghezza - a.lunghezza);
  let anteprima = null;
  for (const candidato of candidati) {
    if (await jpegMostrabile(file, dimensione, candidato.inizio, candidato.lunghezza)) {
      anteprima = candidato;
      break;
    }
  }
  // L'orientamento serve solo se il JPEG non ne porta gia' uno suo, e se la
  // foto non e' gia' dritta (1).
  if (anteprima && orientamento > 1 && orientamento <= 8) {
    if (haExif(await leggi(file, anteprima.inizio, Math.min(BYTE_TESTA, anteprima.lunghezza)))) orientamento = null;
  } else {
    orientamento = null;
  }
  return { anteprima, orientamento, exif: leggiExifTiff(testa, 0) };
}

// Un JPEG che il browser sa mostrare: comincia con FF D8 e la sua immagine e'
// di tipo base, esteso o progressivo (SOF0, SOF1, SOF2). Il JPEG senza perdita
// (SOF3) dei dati grezzi del sensore non lo e'.
async function jpegMostrabile(file, dimensione, inizio, lunghezza) {
  if (!inizio || lunghezza < ANTEPRIMA_MINIMA || inizio + lunghezza > dimensione) return false;
  const fine = inizio + lunghezza;
  const avvio = await leggi(file, inizio, 2);
  if (avvio.length < 2 || avvio[0] !== 0xff || avvio[1] !== 0xd8) return false;
  // I segmenti si leggono uno alla volta: prima dell'immagine possono
  // essercene di grandi (EXIF, e le FlashPix dei Fujifilm), oltre i 64 KB.
  let pos = inizio + 2;
  for (let segmenti = 0; segmenti < 64 && pos + 4 <= fine; segmenti++) {
    const b = await leggi(file, pos, 4);
    if (b.length < 4 || b[0] !== 0xff) return false;
    const marcatore = b[1];
    if (marcatore === 0xff) {
      pos += 1;
      segmenti -= 1;
      continue;
    }
    if (marcatore === 0xc0 || marcatore === 0xc1 || marcatore === 0xc2) return true;
    if (marcatore >= 0xc3 && marcatore <= 0xcf && marcatore !== 0xc4 && marcatore !== 0xc8 && marcatore !== 0xcc) {
      return false;
    }
    if (marcatore === 0xda || marcatore === 0xd9) return false;
    pos += 2 + b.readUInt16BE(2);
  }
  return false;
}

// Il JPEG incorporato spesso non sa di essere verticale: lo dice solo l'IFD0
// del RAW. Per farlo mostrare dritto gli si mette davanti un piccolo EXIF con
// il solo orientamento, che browser e programmi rispettano. Si fa solo se il
// JPEG non ha gia' un EXIF suo.
function intestazioneOrientamento(orientamento) {
  const tiff = Buffer.alloc(8 + 2 + 12 + 4);
  tiff.write('II', 0, 'latin1');
  tiff.writeUInt16LE(42, 2);
  tiff.writeUInt32LE(8, 4);
  tiff.writeUInt16LE(1, 8); // una voce
  tiff.writeUInt16LE(TAG_ORIENTAMENTO, 10);
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14);
  tiff.writeUInt16LE(orientamento, 18);
  tiff.writeUInt32LE(0, 22); // nessuna IFD successiva
  const segmento = Buffer.alloc(4 + 6);
  segmento.writeUInt16BE(0xffe1, 0);
  segmento.writeUInt16BE(2 + 6 + tiff.length, 2);
  segmento.write('Exif\0\0', 4, 'latin1');
  return Buffer.concat([Buffer.from([0xff, 0xd8]), segmento, tiff]);
}

module.exports = { ESTENSIONI_RAW, descriviRaw, intestazioneOrientamento, leggi };
