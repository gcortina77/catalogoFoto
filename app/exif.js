// Lettore EXIF minimo, scritto da zero: dall'intestazione di un JPEG ricava
// solo la data di scatto e la fotocamera, le due cose che servono al catalogo.
//
// Struttura: il JPEG e' una sequenza di segmenti FF xx; l'EXIF sta nel
// segmento APP1 (FF E1) che inizia con "Exif\0\0" ed e' un piccolo file TIFF:
// ordine dei byte, poi directory (IFD) di voci da 12 byte ciascuna.

const TAG_MARCA = 0x010f;
const TAG_MODELLO = 0x0110;
const TAG_DATA_FILE = 0x0132;
const TAG_PUNTATORE_EXIF = 0x8769;
const TAG_DATA_ORIGINALE = 0x9003;
const TAG_DATA_DIGITALIZZAZIONE = 0x9004;
const TIPO_TESTO = 2;

// Restituisce { data, fotocamera } (ciascuno eventualmente null) oppure null
// se il buffer non contiene EXIF leggibile. Non lancia mai: un file rovinato
// non deve fermare la scansione di tutto il resto.
function leggiExif(buffer) {
  try {
    const inizio = trovaTiff(buffer);
    return inizio === null ? null : leggiTiff(buffer, inizio);
  } catch {
    return null;
  }
}

function trovaTiff(buffer) {
  if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return null;
  let pos = 2;
  while (pos + 4 <= buffer.length) {
    if (buffer[pos] !== 0xff) return null;
    const marcatore = buffer[pos + 1];
    if (marcatore === 0xff) {
      pos += 1; // riempimento ammesso dallo standard
      continue;
    }
    // Inizio dei dati dell'immagine o fine file: l'EXIF non c'e'.
    if (marcatore === 0xda || marcatore === 0xd9) return null;
    const lunghezza = buffer.readUInt16BE(pos + 2);
    if (marcatore === 0xe1 && buffer.toString('latin1', pos + 4, pos + 10) === 'Exif\0\0') {
      return pos + 10;
    }
    pos += 2 + lunghezza;
  }
  return null;
}

function leggiTiff(b, inizio) {
  const ordine = b.toString('latin1', inizio, inizio + 2);
  if (ordine !== 'II' && ordine !== 'MM') return null;
  const piccolo = ordine === 'II';
  // Tutti gli scostamenti del TIFF sono relativi al suo inizio.
  const u16 = (o) => (piccolo ? b.readUInt16LE(inizio + o) : b.readUInt16BE(inizio + o));
  const u32 = (o) => (piccolo ? b.readUInt32LE(inizio + o) : b.readUInt32BE(inizio + o));

  const leggiIfd = (scostamento) => {
    const voci = new Map();
    const numero = u16(scostamento);
    for (let i = 0; i < numero; i++) {
      const base = scostamento + 2 + i * 12;
      voci.set(u16(base), { tipo: u16(base + 2), conteggio: u32(base + 4), base });
    }
    return voci;
  };

  // Un testo di al massimo 4 byte sta dentro la voce; piu' lungo, altrove.
  const testo = (voce) => {
    if (!voce || voce.tipo !== TIPO_TESTO) return null;
    const pos = voce.conteggio <= 4 ? voce.base + 8 : u32(voce.base + 8);
    const grezzo = b.toString('latin1', inizio + pos, inizio + pos + voce.conteggio);
    return grezzo.replace(/\0[\s\S]*$/, '').trim() || null;
  };

  const ifd0 = leggiIfd(u32(4));

  let data = null;
  const puntatore = ifd0.get(TAG_PUNTATORE_EXIF);
  if (puntatore) {
    try {
      const exif = leggiIfd(u32(puntatore.base + 8));
      data = convertiData(testo(exif.get(TAG_DATA_ORIGINALE))) ||
        convertiData(testo(exif.get(TAG_DATA_DIGITALIZZAZIONE)));
    } catch {
      // Sottodirectory oltre il pezzo letto: si ripiega sulla data di IFD0.
    }
  }
  data = data || convertiData(testo(ifd0.get(TAG_DATA_FILE)));

  return { data, fotocamera: nomeFotocamera(testo(ifd0.get(TAG_MARCA)), testo(ifd0.get(TAG_MODELLO))) };
}

// "2019:08:14 17:32:05" -> "2019-08-14T17:32:05". Le fotocamere senza
// orologio impostato scrivono "0000:00:00 00:00:00": va scartata.
function convertiData(valore) {
  if (!valore) return null;
  const parti = valore.match(/^(\d{4}):(\d{2}):(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/);
  if (!parti) return null;
  const [, anno, mese, giorno, ore, minuti, secondi] = parti;
  if (Number(anno) < 1826 || Number(anno) > 2200) return null;
  if (Number(mese) < 1 || Number(mese) > 12 || Number(giorno) < 1 || Number(giorno) > 31) return null;
  return `${anno}-${mese}-${giorno}T${ore}:${minuti}:${secondi}`;
}

// Molti produttori ripetono la marca nel modello ("Canon" + "Canon EOS 80D").
function nomeFotocamera(marca, modello) {
  if (!modello) return normalizzaFotocamera(marca);
  if (!marca || modello.toLowerCase().startsWith(marca.toLowerCase())) return normalizzaFotocamera(modello);
  return normalizzaFotocamera(`${marca} ${modello}`);
}

// Parole con cui alcuni produttori scrivono nell'EXIF la ragione sociale
// invece della marca ("NIKON CORPORATION", "OLYMPUS IMAGING CORP.",
// "LEICA CAMERA AG").
const PAROLE_SOCIETARIE = new Set([
  'corporation', 'corp', 'co', 'ltd', 'inc', 'company', 'imaging', 'optical', 'camera',
  'electronics', 'electric', 'industries', 'industrial', 'gmbh', 'ag', 'kk',
]);

function parolaSocietaria(parola) {
  const pezzi = parola.toLowerCase().split(/[.,]+/).filter(Boolean);
  return pezzi.length > 0 && pezzi.every((pezzo) => PAROLE_SOCIETARIE.has(pezzo));
}

// Ripulisce un nome gia' composto "marca modello":
//   "NIKON CORPORATION NIKON D750"  -> "NIKON D750"
//   "OLYMPUS IMAGING CORP. E-M10"   -> "OLYMPUS E-M10"
// Lavora sulla stringa intera perche' vale anche per i nomi gia' salvati nel
// database, dove marca e modello non sono piu' separati. Applicarla due volte
// non cambia nulla: la migrazione in db.js conta su questo.
function normalizzaFotocamera(nome) {
  if (!nome) return null;
  const parole = nome.trim().split(/\s+/);
  let dopoMarca = 1;
  while (dopoMarca < parole.length - 1 && parolaSocietaria(parole[dopoMarca])) dopoMarca += 1;
  if (dopoMarca === 1) return parole.join(' ');
  const resto = parole.slice(dopoMarca);
  if (resto[0].toLowerCase() === parole[0].toLowerCase()) return resto.join(' ');
  return [parole[0], ...resto].join(' ');
}

// I RAW di tipo TIFF (NEF, DNG, CR2...) sono gia' un TIFF: niente JPEG
// attorno da attraversare.
function leggiExifTiff(buffer, inizio) {
  try {
    return leggiTiff(buffer, inizio);
  } catch {
    return null;
  }
}

// Il JPEG ha gia' un suo segmento EXIF?
function haExif(buffer) {
  try {
    return trovaTiff(buffer) !== null;
  } catch {
    return false;
  }
}

module.exports = { leggiExif, leggiExifTiff, haExif, normalizzaFotocamera };
