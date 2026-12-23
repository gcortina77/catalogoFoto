# Catalogo foto

Applicazione web locale per sfogliare tutto il proprio archivio di foto, diviso per **anno** e per
**categoria**. Gira come pacchetto portatile: nessun server web e nessun server di database da
installare, nessuna dipendenza npm.

## Come si usa

1. Avviare (`npm start` dai sorgenti, oppure `Avvia.bat` dal pacchetto) e aprire
   `http://127.0.0.1:3020`.
2. **Cartelle** → scegliere la cartella delle foto, scrivendone il percorso o con «Sfoglia…».
   Le sottocartelle sono comprese. Parte la scansione, che si segue nella striscia in alto.
3. Sfogliare: la griglia è divisa per mese e scorre all'infinito; la barra laterale filtra per anno,
   categoria, fotocamera e cartella (i filtri si combinano, un secondo clic li toglie). La ricerca guarda il
   nome del file e delle sottocartelle.
4. **Clic** su una foto apre il visore (frecce ← → per scorrere, Esc per chiudere), dove si può
   anche cambiarne la categoria.
5. La **stellina** ☆ in alto a destra di ogni miniatura (o il tasto P nel visore) mette la foto fra
   le **Preferite**, che hanno una voce in cima alla barra laterale. È un segno a parte dalla
   categoria: una foto può essere preferita e stare in «Vacanze» insieme.
6. **Ctrl+clic** o la casella in alto a sinistra selezionano più foto: dalla barra che compare si
   assegna la categoria, si corregge l'anno o si aggiungono ai preferiti tutte insieme, oppure si
   eliminano.
7. **Apri con…** (nel visore, o nella barra con una sola foto selezionata) propone gli stessi
   programmi del menu «Apri con» di Esplora file — Foto, Paint, Photoshop, Lightroom… — più
   «Scegli un'altra app…», che apre la finestra di Windows.
8. **Elimina** (o il tasto Canc nel visore) sposta le foto nel **Cestino di Windows**.
9. **Condividi su Facebook** (nel visore, o nella barra con una foto selezionata) prepara una copia della
   foto (ridotta a 2048 px, senza dati EXIF né GPS) e la mette negli appunti. Con l'estensione
   `estensione-facebook` installata in Edge o Chrome (istruzioni nel suo `LEGGIMI.txt`) si apre
   Facebook, con la sessione già attiva, e la foto viene allegata da sola al nuovo post: resta da
   premere «Pubblica». Senza estensione si apre facebook.com e la foto si incolla con **Ctrl+V**.
   La pagina del catalogo non può usare la sessione di Facebook (il browser tiene separati i
   cookie di ogni sito), per questo serve l'estensione. L'estensione trova i pulsanti di Facebook
   come li vedrebbe una persona: se Facebook cambia la pagina può smettere di riuscirci, e resta
   Ctrl+V.

Selezionando foto compare in fondo allo schermo una barra con le azioni; categoria e anno si
scelgono in un pannello che si apre sopra la barra. **Esc** annulla la selezione.

Dopo aver aggiunto o spostato foto sul disco: **Cartelle → Aggiorna**.

## Principi

- **Le foto restano dove sono.** Il catalogo non le copia, non le modifica e non le invia. Il
  database ricorda solo i percorsi e i dati aggiunti dall'utente. L'unica scrittura sui file è
  l'eliminazione chiesta dall'utente, che passa dal Cestino.
- **Nessuna dipendenza**, come `beni`: `http` nativo, `node:sqlite`, JavaScript puro nel browser.
- **Nessun accesso con password**: il server ascolta solo su `127.0.0.1`, quindi lo raggiunge
  soltanto chi usa quel computer. Le pagine web aperte nello stesso browser sono fermate da due
  controlli in `server.js` (`controllaRichiesta`): l'intestazione `Host` deve essere locale (contro
  il DNS rebinding) e le POST devono avere un `Content-Type` che un modulo HTML non può produrre
  (così il browser chiede un permesso CORS che non viene mai concesso).

## Come funziona

| File | Ruolo |
|---|---|
| `server.js` | Server HTTP con routing manuale e API |
| `db.js` | Apertura del database e schema |
| `scansione.js` | Percorre le cartelle e allinea la tabella `foto` al disco |
| `exif.js` | Lettore EXIF minimo, scritto da zero: data di scatto e fotocamera |
| `windows.js` | Cestino e «Apri con», attraverso la shell di Windows |
| `public/` | Pagina unica: griglia, visore, finestre di gestione |

### Anno e data

L'anno viene dalla data di scatto EXIF (`DateTimeOriginal`, poi `DateTimeDigitized`, poi
`DateTime`). Senza EXIF — scansioni, PNG, foto passate da programmi che lo tolgono — si usa la data
di ultima modifica del file, segnalata nel visore come «data del file». L'anno si può correggere a
mano (`anno_manuale = 1`): da quel momento la scansione non lo tocca più. «Anno dalla data» annulla
la correzione.

### Fotocamera

Il nome viene dai campi EXIF `Make` e `Model`. Molti produttori ripetono la marca nel modello
(«Canon» + «Canon EOS 80D»), e alcuni scrivono la ragione sociale invece della marca
(«NIKON CORPORATION», «OLYMPUS IMAGING CORP.»): `normalizzaFotocamera` in `exif.js` toglie le
parole societarie e la marca doppia, così ogni apparecchio compare con un solo nome («NIKON D750»,
«OLYMPUS E-M10»). La funzione è idempotente: `db.js` la riapplica a ogni avvio ai nomi già salvati
dalle versioni precedenti, e dopo la prima volta non trova più nulla da cambiare. Le foto senza EXIF
finiscono sotto «Senza dati fotocamera» (nell'API, `fotocamera=` vuoto).

### Scansione

- È incrementale: un file con la stessa dimensione e la stessa data di modifica non viene riletto.
  Dell'EXIF si leggono solo i primi 64 KB, dove lo standard lo colloca.
- Un file cambiato mantiene categoria e anno manuale; la sua miniatura viene rifatta.
- Un file sparito esce dal catalogo. **Eccezioni**, per non perdere categorie per un incidente:
  se la cartella principale non è raggiungibile (disco esterno scollegato) la scansione non
  cancella nulla, e lo stesso vale per le sottocartelle che non si riescono a leggere.
- Cartelle annidate non sono ammesse, perché le stesse foto comparirebbero due volte. Il controllo
  riconosce anche la stessa cartella scritta in due modi, `Z:\Foto` e `\\nas\giuseppe\Foto`.
- Sono ignorate le cartelle che iniziano con `.`, `$`, `@` o `#` e `System Volume Information`:
  oltre a quelle nascoste e al cestino di Windows, così restano fuori cestini, snapshot e miniature
  dei NAS (`@Recycle`, `@Recently-Snapshot`, `@eaDir`, `#snapshot`), che altrimenti farebbero
  comparire le stesse foto più volte.

### Unità di rete

Le cartelle possono stare su un'unità di rete mappata (`Z:\Foto`) o su un percorso di rete
(`\\nas\foto`). «Sfoglia…» elenca dischi locali e unità di rete; un percorso di rete non mappato si
scrive nel campo e si apre con «Sfoglia…».

- Le unità di rete si chiedono a Windows con `Get-SmbMapping` (in PowerShell, circa un secondo,
  poi in cache per 30 secondi), integrate dalle mappature permanenti in `HKCU\Network`. Non si
  provano le lettere una per una: un'unità scollegata può far attendere a lungo.
  `Win32_LogicalDisk` è stato scartato perché interroga anche i lettori di schede vuoti e può
  impiegare mezzo minuto.
- Un'unità mappata ma scollegata si apre dal suo percorso di rete: Windows ricollega la
  condivisione al primo accesso, se può.
- Ogni accesso al disco di «Sfoglia» e «Aggiungi» è asincrono e si arrende dopo 10 secondi, così un
  NAS spento non blocca il programma.
- Le unità mappate appartengono all'utente: avviando il programma come amministratore Windows non
  le mostra. Se il NAS è spento, la scansione lascia il catalogo com'era.

### Miniature

Il server non sa ridimensionare immagini senza librerie. Le miniature le disegna quindi **il
browser**: quando una cella entra in vista, se la miniatura non esiste la pagina carica
l'originale, lo riduce su un canvas (lato lungo 400 px) e lo invia al server, che lo salva in
`miniature/<id>.jpg`. Dalla volta dopo arriva pronta. La prima consultazione di un archivio grande è
quindi più lenta delle successive; la cartella `miniature/` è solo una cache e si può cancellare.

### Eliminazione e «Apri con»

Node non sa né usare il Cestino né elencare i programmi di «Apri con». `windows.js` avvia quindi
PowerShell, che compila al volo un piccolo pezzo di C# e chiama le stesse funzioni di `shell32`
usate da Esplora file: `SHFileOperation` per il Cestino, `SHAssocEnumHandlers` per l'elenco dei
programmi, `IAssocHandler.Invoke` per aprire il file (funziona anche con le app dello Store come
Foto e Paint) e `SHOpenWithDialog` per la finestra «Apri con». Resta tutto senza dipendenze. Il
C# passa in una variabile d'ambiente e la richiesta in JSON sullo standard input: nessun percorso
sulla riga di comando, quindi nessun problema di spazi o lettere accentate.

- **Cestino**: solo i dischi fissi ce l'hanno. Se fra le foto da eliminare ce n'è anche una su
  un'unità di rete o su una chiavetta, la prima richiesta non tocca nulla e risponde
  `{ daConfermare: n }`; la pagina chiede allora una seconda conferma, esplicita, per
  l'eliminazione **definitiva**, e solo dopo rimanda la richiesta con `definitiva: true`.
- Esce dal catalogo solo ciò che è davvero sparito dal disco: una foto aperta in un altro
  programma non si elimina, resta nel catalogo e viene segnalata.
- Durante una scansione l'eliminazione è rifiutata, per non incrociare le due scritture.
- La finestra «Apri con» nasconde la casella «Usa sempre questa app»: aprire una foto dal catalogo
  non deve cambiare il programma predefinito di tutto il sistema.
- L'elenco dei programmi resta in cache 5 minuti; quello dei `.jpg` si prepara all'avvio, così il
  primo menu non attende la compilazione del C# (circa mezzo secondo).

### Formati

JPG, PNG, GIF, WEBP, BMP, AVIF: quelli che un browser sa mostrare. HEIC e RAW sono ignorati, perché
servirebbe un convertitore e quindi una dipendenza.

Attenzione alle cartelle di **OneDrive** con i file «solo online»: leggere l'intestazione o
l'originale di una foto ne provoca lo scaricamento.

## Avvio dai sorgenti

```powershell
npm start                      # -> http://127.0.0.1:3020
$env:PORT=4000; npm start
```

Serve Node.js 22.5 o successivo. Al primo avvio vengono creati `catalogo.db` e `miniature/`
accanto ai sorgenti; cancellarli riporta tutto a zero (le foto sul disco non sono toccate).

## Pacchetto portatile

```powershell
.\pacchetto\build.ps1
```

Scarica Node.js ufficiale, ne verifica l'impronta SHA-256 e produce
`pacchetto\dist\CatalogoFoto-<versione>-win-x64.zip`. Chi lo riceve estrae e fa doppio clic su
`Avvia.bat`. Nel pacchetto database e miniature stanno in `dati\` (variabili `CATALOGO_DB` e
`CATALOGO_MINIATURE`), così aggiornare `app\` non li tocca.

Se si aggiunge un modulo in radice (com'è stato per `windows.js`) va inserito nell'elenco
`$fileApp` di `build.ps1`, e la riga
`new Database(...)` di `db.js` non va riformattata: lo script la riscrive alla lettera.
