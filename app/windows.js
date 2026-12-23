// Operazioni che solo la shell di Windows sa fare come ci si aspetta: il
// Cestino e "Apri con". Node non ha API per nessuna delle due e il progetto
// non usa dipendenze, quindi si passa da PowerShell, che compila al volo un
// piccolo pezzo di C# e chiama le stesse funzioni di shell32 usate da
// Esplora file.
//
// Il C# arriva a PowerShell in una variabile d'ambiente e la richiesta sullo
// standard input in JSON: niente percorsi sulla riga di comando, quindi
// nessun problema di virgolette, spazi o lettere accentate.
const { spawn } = require('child_process');

const CODICE_CSHARP = String.raw`
using System;
using System.Collections.Generic;
using System.IO;
using System.Runtime.InteropServices;
using System.Runtime.InteropServices.ComTypes;

public static class CatalogoShell {
  // --- Cestino ---------------------------------------------------------------

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct SHFILEOPSTRUCT {
    public IntPtr hwnd;
    public uint wFunc;
    public string pFrom;
    public string pTo;
    public ushort fFlags;
    public bool fAnyOperationsAborted;
    public IntPtr hNameMappings;
    public string lpszProgressTitle;
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHFileOperation(ref SHFILEOPSTRUCT operazione);

  const uint FO_DELETE = 3;
  const ushort FOF_SILENT = 0x0004;
  const ushort FOF_NOCONFIRMATION = 0x0010;
  const ushort FOF_ALLOWUNDO = 0x0040;
  const ushort FOF_NOERRORUI = 0x0400;

  // Solo i dischi fissi hanno un Cestino: su unita' di rete e chiavette
  // Windows cancellerebbe il file per sempre anche chiedendo il Cestino.
  public static bool HaCestino(string percorso) {
    if (percorso.StartsWith(@"\\")) return false;
    try {
      return new DriveInfo(Path.GetPathRoot(percorso)).DriveType == DriveType.Fixed;
    } catch {
      return false;
    }
  }

  public static int Elimina(string percorso, bool nelCestino) {
    SHFILEOPSTRUCT operazione = new SHFILEOPSTRUCT();
    operazione.wFunc = FO_DELETE;
    operazione.pFrom = percorso + "\0"; // l'elenco termina con un doppio zero
    operazione.fFlags = (ushort)(FOF_SILENT | FOF_NOCONFIRMATION | FOF_NOERRORUI | (nelCestino ? FOF_ALLOWUNDO : 0));
    int esito = SHFileOperation(ref operazione);
    return esito == 0 && operazione.fAnyOperationsAborted ? -1 : esito;
  }

  // --- Apri con --------------------------------------------------------------

  [ComImport, Guid("973810ae-9599-4b88-9e4d-6ee98c9552da"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IEnumAssocHandlers {
    [PreserveSig] int Next(int quanti, [MarshalAs(UnmanagedType.Interface)] out IAssocHandler gestore, out int presi);
  }

  [ComImport, Guid("F04061AC-1659-4a3f-A954-775AA57FC083"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IAssocHandler {
    void GetName([MarshalAs(UnmanagedType.LPWStr)] out string nome);
    void GetUIName([MarshalAs(UnmanagedType.LPWStr)] out string nome);
    void GetIconLocation([MarshalAs(UnmanagedType.LPWStr)] out string percorso, out int indice);
    [PreserveSig] int IsRecommended();
    void MakeDefault([MarshalAs(UnmanagedType.LPWStr)] string descrizione);
    void Invoke(IDataObject dati);
    void CreateInvoker(IDataObject dati, out IntPtr invocatore);
  }

  [ComImport, Guid("43826d1e-e718-42ee-bc55-a1e261c37bfe"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  interface IShellItem {
    void BindToHandler(IntPtr contesto, [In] ref Guid tipo, [In] ref Guid interfaccia, [MarshalAs(UnmanagedType.Interface)] out object risultato);
    void GetParent(out IShellItem padre);
    void GetDisplayName(uint forma, out IntPtr nome);
    void GetAttributes(uint maschera, out uint attributi);
    void Compare(IShellItem altro, uint criterio, out int ordine);
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHAssocEnumHandlers(string estensione, int filtro, out IEnumAssocHandlers elenco);

  [DllImport("shell32.dll", CharSet = CharSet.Unicode, PreserveSig = false)]
  static extern void SHCreateItemFromParsingName(string percorso, IntPtr contesto, [In] ref Guid interfaccia, [MarshalAs(UnmanagedType.Interface)] out IShellItem elemento);

  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  struct OPENASINFO {
    public string pcszFile;
    public string pcszClass;
    public int oaifInFlags;
  }

  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHOpenWithDialog(IntPtr finestra, ref OPENASINFO informazioni);

  const int ASSOC_FILTER_RECOMMENDED = 1;
  const int OAIF_EXEC = 0x4;
  const int OAIF_HIDE_REGISTRATION = 0x20;
  static readonly Guid BHID_DataObject = new Guid("B8C0BD9F-ED24-455c-83E6-D5390C4FE8C4");
  static readonly Guid IID_IDataObject = new Guid("0000010e-0000-0000-C000-000000000046");

  // I programmi che Esplora file propone nel sottomenu "Apri con".
  static List<IAssocHandler> Gestori(string estensione) {
    List<IAssocHandler> gestori = new List<IAssocHandler>();
    IEnumAssocHandlers elenco;
    if (SHAssocEnumHandlers(estensione, ASSOC_FILTER_RECOMMENDED, out elenco) != 0 || elenco == null) return gestori;
    IAssocHandler gestore;
    int presi;
    while (elenco.Next(1, out gestore, out presi) == 0 && presi == 1) gestori.Add(gestore);
    return gestori;
  }

  // Coppie [identificativo, nome mostrato]. L'identificativo e' il percorso
  // dell'eseguibile per i programmi classici e il nome del pacchetto per le
  // app dello Store (Foto, Paint...).
  public static string[][] Programmi(string estensione) {
    List<string[]> programmi = new List<string[]>();
    foreach (IAssocHandler gestore in Gestori(estensione)) {
      string nome, etichetta;
      gestore.GetName(out nome);
      gestore.GetUIName(out etichetta);
      programmi.Add(new string[] { nome, etichetta });
    }
    return programmi.ToArray();
  }

  // Apre il file come farebbe Esplora file: il programma riceve il file
  // attraverso la shell, quindi funziona anche con le app dello Store.
  public static bool Apri(string percorso, string programma) {
    foreach (IAssocHandler gestore in Gestori(Path.GetExtension(percorso))) {
      string nome;
      gestore.GetName(out nome);
      if (nome != programma) continue;
      Guid interfacciaElemento = typeof(IShellItem).GUID;
      IShellItem elemento;
      SHCreateItemFromParsingName(percorso, IntPtr.Zero, ref interfacciaElemento, out elemento);
      Guid tipo = BHID_DataObject;
      Guid interfacciaDati = IID_IDataObject;
      object dati;
      elemento.BindToHandler(IntPtr.Zero, ref tipo, ref interfacciaDati, out dati);
      gestore.Invoke((IDataObject)dati);
      return true;
    }
    return false;
  }

  // La finestra "Apri con" di Windows. La casella "Usa sempre questa app" e'
  // nascosta: scegliere un editor dal catalogo non deve cambiare il
  // programma predefinito di tutto il sistema.
  public static int Scegli(string percorso) {
    OPENASINFO informazioni = new OPENASINFO();
    informazioni.pcszFile = percorso;
    informazioni.oaifInFlags = OAIF_EXEC | OAIF_HIDE_REGISTRATION;
    return SHOpenWithDialog(IntPtr.Zero, ref informazioni);
  }
}
`;

// Risponde sempre con una sola riga JSON. Per "scegli" la riga parte subito e
// il processo resta vivo finche' l'utente non chiude la finestra di Windows.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -TypeDefinition $env:CATALOGO_CSHARP -Language CSharp
$richiesta = [Console]::In.ReadToEnd() | ConvertFrom-Json

function Rispondi($valore) {
  [Console]::Out.WriteLine((ConvertTo-Json -InputObject $valore -Compress -Depth 4))
  [Console]::Out.Flush()
}

switch ($richiesta.azione) {
  'programmi' {
    Rispondi @([CatalogoShell]::Programmi($richiesta.estensione) | ForEach-Object {
      [pscustomobject]@{ nome = $_[0]; etichetta = $_[1] }
    })
  }
  'apri' {
    Rispondi ([pscustomobject]@{ aperto = [CatalogoShell]::Apri($richiesta.percorso, $richiesta.programma) })
  }
  'scegli' {
    Rispondi ([pscustomobject]@{ aperto = $true })
    [void][CatalogoShell]::Scegli($richiesta.percorso)
  }
  'elimina' {
    $percorsi = @($richiesta.percorsi)
    $senzaCestino = @($percorsi | Where-Object { -not [CatalogoShell]::HaCestino($_) })
    if ($senzaCestino.Count -gt 0 -and -not $richiesta.definitiva) {
      Rispondi ([pscustomobject]@{ daConfermare = $senzaCestino.Count })
    } else {
      $esiti = @($percorsi | ForEach-Object { [CatalogoShell]::Elimina($_, [CatalogoShell]::HaCestino($_)) })
      Rispondi ([pscustomobject]@{ esiti = $esiti })
    }
  }
}
`;

const SCRIPT_CODIFICATO = Buffer.from(SCRIPT, 'utf16le').toString('base64');

// Esegue una richiesta e restituisce la riga JSON di risposta. limite = 0
// lascia il processo senza scadenza (serve alla finestra "Apri con").
function esegui(richiesta, limite = 30000) {
  if (process.platform !== 'win32') {
    return Promise.reject(new Error('Funzione disponibile solo su Windows.'));
  }
  return new Promise((risolvi, rifiuta) => {
    const processo = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', SCRIPT_CODIFICATO],
      { windowsHide: true, env: { ...process.env, CATALOGO_CSHARP: CODICE_CSHARP } }
    );

    let uscita = '';
    let errori = '';
    let concluso = false;
    const timer = limite
      ? setTimeout(() => {
          concludi(new Error('Windows non ha risposto in tempo.'));
          processo.kill();
        }, limite)
      : null;

    function concludi(errore, valore) {
      if (concluso) return;
      concluso = true;
      clearTimeout(timer);
      if (errore) rifiuta(errore);
      else risolvi(valore);
    }

    function leggiRisposta(testo) {
      try {
        concludi(null, JSON.parse(testo));
      } catch {
        concludi(new Error('Risposta di Windows non valida.'));
      }
    }

    processo.stdout.setEncoding('utf8');
    processo.stdout.on('data', (pezzo) => {
      uscita += pezzo;
      const fine = uscita.indexOf('\n');
      if (fine >= 0) leggiRisposta(uscita.slice(0, fine));
    });
    processo.stderr.setEncoding('utf8');
    processo.stderr.on('data', (pezzo) => (errori += pezzo));
    processo.on('error', (errore) => concludi(errore));
    processo.on('close', () => {
      if (uscita.trim()) leggiRisposta(uscita.trim());
      else concludi(new Error(errori.trim().split('\n')[0] || 'Windows non ha risposto.'));
    });
    processo.stdin.end(JSON.stringify(richiesta));
  });
}

// --- Funzioni pubbliche -------------------------------------------------------

// L'elenco dei programmi cambia solo installandone uno nuovo: tenerlo
// qualche minuto evita di ricompilare il C# a ogni apertura del menu.
const DURATA_CACHE_PROGRAMMI = 5 * 60 * 1000;
const cacheProgrammi = new Map();

async function programmiPer(estensione) {
  const salvato = cacheProgrammi.get(estensione);
  if (salvato && Date.now() - salvato.istante < DURATA_CACHE_PROGRAMMI) return salvato.programmi;
  const programmi = [].concat(await esegui({ azione: 'programmi', estensione }));
  cacheProgrammi.set(estensione, { istante: Date.now(), programmi });
  return programmi;
}

async function apriCon(percorso, programma) {
  const risposta = await esegui({ azione: 'apri', percorso, programma });
  return risposta.aperto === true;
}

function scegliProgramma(percorso) {
  return esegui({ azione: 'scegli', percorso }, 0);
}

// Restituisce { daConfermare: n } senza toccare nulla se n file non
// possono andare nel Cestino e l'eliminazione definitiva non e' stata
// confermata; altrimenti { esiti: [codice per file, 0 = riuscito] }.
async function elimina(percorsi, definitiva) {
  const risposta = await esegui({ azione: 'elimina', percorsi, definitiva }, 30000 + percorsi.length * 500);
  if (risposta.daConfermare) return { daConfermare: risposta.daConfermare };
  return { esiti: [].concat(risposta.esiti) };
}

module.exports = { programmiPer, apriCon, scegliProgramma, elimina };
