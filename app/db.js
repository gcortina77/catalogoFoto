// Configurazione del database SQLite.
// Usa il modulo nativo "node:sqlite" se disponibile (Node >= 22.5),
// altrimenti ricade su "better-sqlite3".
let Database;
try {
  ({ DatabaseSync: Database } = require('node:sqlite'));
} catch {
  Database = require('better-sqlite3');
}

const path = require('path');
const { normalizzaFotocamera } = require('./exif');

const db = new Database(process.env.CATALOGO_DB || path.join(__dirname, 'catalogo.db'));

db.exec('PRAGMA foreign_keys = ON');
// Niente journal_mode = WAL: il programma si ferma chiudendo la finestra, e le
// ultime modifiche resterebbero nel file -wal accanto al database. Chi copia
// il solo catalogo.db per backup, come suggerisce il LEGGIMI, le perderebbe.

// --- Cartelle indicizzate ---------------------------------------------------
// Il catalogo non copia le foto: ricorda solo in quali cartelle cercarle.

db.exec(`
  CREATE TABLE IF NOT EXISTS cartelle (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    percorso TEXT UNIQUE NOT NULL,
    data_aggiunta TEXT NOT NULL,
    ultima_scansione TEXT
  );
`);

db.exec(`
  CREATE TABLE IF NOT EXISTS categorie (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nome TEXT UNIQUE NOT NULL COLLATE NOCASE
  );
`);

// --- Foto -------------------------------------------------------------------
// dimensione e data_modifica_file servono a riconoscere, alla scansione
// successiva, i file rimasti uguali senza doverli rileggere.
// data_scatto e' in ora locale senza fuso ('2019-08-14T17:32:05'), come la
// scrive la fotocamera; origine_data dice se viene dall'EXIF o dal file.
// anno e' ricavato dalla data, salvo quando l'utente lo ha corretto a mano
// (anno_manuale = 1): allora la scansione non lo tocca piu'.

db.exec(`
  CREATE TABLE IF NOT EXISTS foto (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    cartella_id INTEGER NOT NULL,
    percorso_relativo TEXT NOT NULL,
    nome TEXT NOT NULL,
    dimensione INTEGER NOT NULL,
    data_modifica_file INTEGER NOT NULL,
    data_scatto TEXT NOT NULL,
    origine_data TEXT NOT NULL CHECK (origine_data IN ('exif', 'file')),
    anno INTEGER NOT NULL,
    anno_manuale INTEGER NOT NULL DEFAULT 0,
    fotocamera TEXT,
    categoria_id INTEGER,
    miniatura INTEGER NOT NULL DEFAULT 0,
    preferita INTEGER NOT NULL DEFAULT 0,
    UNIQUE (cartella_id, percorso_relativo),
    FOREIGN KEY (cartella_id) REFERENCES cartelle(id) ON DELETE CASCADE,
    FOREIGN KEY (categoria_id) REFERENCES categorie(id) ON DELETE SET NULL
  );
`);

// I cataloghi nati prima dei preferiti hanno la tabella foto senza la
// colonna: si aggiunge qui, con lo stesso valore predefinito dello schema.
// "Preferita" e' un segno a parte e non una categoria, perche' una foto ha
// una sola categoria e la stellina non deve togliergliela.
const colonneFoto = db.prepare('PRAGMA table_info(foto)').all().map((c) => c.name);
if (!colonneFoto.includes('preferita')) {
  db.exec('ALTER TABLE foto ADD COLUMN preferita INTEGER NOT NULL DEFAULT 0');
}

// RAW: dove sta, dentro il file, il JPEG incorporato che si mostra al posto
// del RAW (inizio e lunghezza in byte), e l'orientamento da aggiungergli se
// il JPEG non lo porta con se'. Per i JPG e gli altri formati restano NULL.
if (!colonneFoto.includes('anteprima_inizio')) {
  db.exec('ALTER TABLE foto ADD COLUMN anteprima_inizio INTEGER');
  db.exec('ALTER TABLE foto ADD COLUMN anteprima_lunghezza INTEGER');
  db.exec('ALTER TABLE foto ADD COLUMN orientamento INTEGER');
}

// Copie identiche: impronta e' lo SHA-1 dell'intero file, calcolato solo per
// i file che hanno la stessa dimensione di almeno un altro (due file di
// dimensione diversa non possono essere uguali). doppione = 1 marca le copie
// da non mostrare: di ogni gruppo di file identici se ne vede uno solo.
if (!colonneFoto.includes('impronta')) {
  db.exec('ALTER TABLE foto ADD COLUMN impronta TEXT');
  db.exec('ALTER TABLE foto ADD COLUMN doppione INTEGER NOT NULL DEFAULT 0');
}

db.exec('CREATE INDEX IF NOT EXISTS idx_foto_dimensione ON foto(dimensione)');
db.exec('CREATE INDEX IF NOT EXISTS idx_foto_impronta ON foto(impronta) WHERE impronta IS NOT NULL');

// Sceglie, per ogni gruppo di file identici, quello da mostrare: prima uno a
// cui l'utente ha gia' dato categoria, stellina o anno, cosi' il suo lavoro
// resta visibile; a parita', il primo entrato nel catalogo. Gli altri del
// gruppo diventano doppioni. Si richiama dopo ogni scansione e dopo ogni
// eliminazione: se sparisce la copia mostrata, ne ricompare un'altra.
const sqlDoppioni = `
  UPDATE foto SET doppione = CASE WHEN g.posto > 1 THEN 1 ELSE 0 END
  FROM (
    SELECT id, ROW_NUMBER() OVER (
      PARTITION BY impronta
      ORDER BY (categoria_id IS NOT NULL OR preferita = 1 OR anno_manuale = 1) DESC, id
    ) AS posto
    FROM foto WHERE impronta IS NOT NULL
  ) AS g
  WHERE g.id = foto.id AND foto.doppione <> CASE WHEN g.posto > 1 THEN 1 ELSE 0 END
`;
db.ricalcolaDoppioni = () => {
  db.exec('UPDATE foto SET doppione = 0 WHERE impronta IS NULL AND doppione <> 0');
  db.exec(sqlDoppioni);
};

db.exec('CREATE INDEX IF NOT EXISTS idx_foto_ordine ON foto(anno, data_scatto)');
// Parziale: le preferite sono poche, e l'indice contiene solo quelle.
db.exec('CREATE INDEX IF NOT EXISTS idx_foto_preferita ON foto(preferita) WHERE preferita = 1');
db.exec('CREATE INDEX IF NOT EXISTS idx_foto_categoria ON foto(categoria_id)');
db.exec('CREATE INDEX IF NOT EXISTS idx_foto_fotocamera ON foto(fotocamera)');

// Le prime versioni salvavano la fotocamera con la ragione sociale ripetuta
// ("NIKON CORPORATION NIKON D750"): nel filtro per fotocamera lo stesso
// apparecchio comparirebbe con due nomi. I nomi gia' salvati si ripuliscono
// qui; normalizzaFotocamera e' idempotente, quindi dopo il primo avvio non
// resta nulla da cambiare e non si scrive piu'.
const rinomina = db.prepare('UPDATE foto SET fotocamera = ? WHERE fotocamera = ?');
for (const { fotocamera } of db.prepare('SELECT DISTINCT fotocamera FROM foto WHERE fotocamera IS NOT NULL').all()) {
  const pulito = normalizzaFotocamera(fotocamera);
  if (pulito !== fotocamera) rinomina.run(pulito, fotocamera);
}

module.exports = db;
