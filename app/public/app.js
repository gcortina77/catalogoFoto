// Logica della pagina: filtri laterali, griglia a scorrimento continuo,
// visore, selezione multipla e generazione delle miniature.
(function () {
  'use strict';

  const $ = (selettore) => document.querySelector(selettore);

  // Lo stesso numero e' il predefinito di /api/foto.
  const PER_PAGINA = 120;
  // Lato lungo delle miniature: abbastanza per celle grandi su schermi densi.
  const LATO_MINIATURA = 400;
  // Ogni miniatura richiede di decodificare l'originale: piu' di qualcuna
  // alla volta rallenta la pagina invece di accelerarla.
  const MINIATURE_IN_PARALLELO = 3;

  const MESI = [
    'gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno',
    'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre',
  ];

  // fotocamera: null = nessun filtro, '' = foto senza dati fotocamera,
  // altrimenti il nome del modello. preferite: null oppure true.
  const filtro = {
    preferite: null, anno: null, categoria: null, fotocamera: null, cartella: null, cerca: '', ordine: 'recenti',
  };

  // Le foto gia' caricate nella griglia, in ordine. Quelle eliminate restano
  // nell'elenco segnate con "eliminata", perche' le celle sono legate alla
  // loro posizione; "rimosse" le conta per chiedere la pagina successiva dal
  // punto giusto.
  let foto = [];
  let rimosse = 0;
  let totale = 0;
  let caricamento = null; // { generazione, promessa } della pagina in arrivo
  let generazione = 0; // cresce a ogni cambio di filtro: scarta le risposte vecchie
  let ultimaIntestazione = null;
  let categorie = [];
  let cartelle = [];
  const selezionati = new Set();
  let indiceVisore = -1;
  let ricaricaAllaChiusura = false;
  let controlloScansione = null;
  let pulsantePannello = null; // il pulsante che ha aperto il pannello di categoria o anno

  // --- Chiamate al server ---------------------------------------------------

  async function api(percorso, opzioni) {
    const impostazioni = Object.assign({ headers: {} }, opzioni);
    // Le POST portano sempre un corpo JSON: il server rifiuta le altre (vedi
    // controllaRichiesta in server.js).
    if (impostazioni.method === 'POST' && impostazioni.body === undefined) impostazioni.body = {};
    if (impostazioni.body !== undefined) {
      impostazioni.headers['Content-Type'] = 'application/json';
      impostazioni.body = JSON.stringify(impostazioni.body);
    }
    const risposta = await fetch(percorso, impostazioni);
    const testo = await risposta.text();
    const dati = testo ? JSON.parse(testo) : null;
    if (!risposta.ok) throw new Error((dati && dati.error) || 'Errore imprevisto.');
    return dati;
  }

  function mostraErrore(elemento, messaggio) {
    elemento.textContent = messaggio;
    elemento.classList.remove('nascosto');
  }

  function nascondiErrore(elemento) {
    elemento.classList.add('nascosto');
  }

  const urlOriginale = (f) => `/api/foto/${f.id}/originale?v=${f.versione}`;
  const urlMiniatura = (f) => `/api/foto/${f.id}/miniatura?v=${f.versione}`;

  function nomeCategoria(id) {
    const categoria = categorie.find((c) => c.id === id);
    return categoria ? categoria.nome : '';
  }

  function nomeCartella(id) {
    const cartella = cartelle.find((c) => c.id === id);
    return cartella ? cartella.percorso : '';
  }

  // --- Barra laterale -------------------------------------------------------

  async function aggiornaStato() {
    const stato = await api('/api/stato');
    categorie = stato.categorie;
    cartelle = stato.cartelle;

    // Un filtro su qualcosa che non esiste piu' non mostrerebbe nulla.
    let filtroCambiato = false;
    if (filtro.anno !== null && !stato.anni.some((a) => a.anno === filtro.anno)) {
      filtro.anno = null;
      filtroCambiato = true;
    }
    if (typeof filtro.categoria === 'number' && !categorie.some((c) => c.id === filtro.categoria)) {
      filtro.categoria = null;
      filtroCambiato = true;
    }
    if (filtro.cartella !== null && !cartelle.some((c) => c.id === filtro.cartella)) {
      filtro.cartella = null;
      filtroCambiato = true;
    }
    if (
      filtro.fotocamera !== null &&
      (filtro.fotocamera === ''
        ? stato.senzaFotocamera === 0
        : !stato.fotocamere.some((f) => f.fotocamera === filtro.fotocamera))
    ) {
      filtro.fotocamera = null;
      filtroCambiato = true;
    }

    disegnaLaterale(stato);
    disegnaTendineCategorie();
    disegnaScansione(stato.scansione);
    if (!$('#finestra-cartelle').hasAttribute('open')) return { stato, filtroCambiato };
    disegnaGestioneCartelle();
    return { stato, filtroCambiato };
  }

  function voceFiltro(testo, conteggio, attiva, alClic, titolo) {
    const voce = document.createElement('li');
    const pulsante = document.createElement('button');
    pulsante.type = 'button';
    pulsante.className = 'voce-filtro' + (attiva ? ' attiva' : '');
    if (titolo) pulsante.title = titolo;
    const etichetta = document.createElement('span');
    etichetta.className = 'etichetta';
    etichetta.textContent = testo;
    const numero = document.createElement('span');
    numero.className = 'conteggio';
    numero.textContent = conteggio;
    pulsante.append(etichetta, numero);
    pulsante.addEventListener('click', alClic);
    voce.appendChild(pulsante);
    return voce;
  }

  // Cliccare un filtro attivo lo toglie; filtri diversi si combinano.
  function commuta(chiave, valore) {
    filtro[chiave] = filtro[chiave] === valore ? null : valore;
    ricarica();
    aggiornaStato().catch(console.error);
  }

  function disegnaLaterale(stato) {
    const tutte = $('#filtro-tutte');
    tutte.classList.toggle(
      'attiva',
      filtro.preferite === null &&
        filtro.anno === null &&
        filtro.categoria === null &&
        filtro.fotocamera === null &&
        filtro.cartella === null
    );
    $('#conteggio-tutte').textContent = stato.totale;
    $('#filtro-preferite').classList.toggle('attiva', filtro.preferite === true);
    $('#conteggio-preferite').textContent = stato.preferite;

    const anni = $('#elenco-anni');
    anni.replaceChildren(
      ...stato.anni.map((a) => voceFiltro(String(a.anno), a.totale, filtro.anno === a.anno, () => commuta('anno', a.anno)))
    );

    const elencoCategorie = $('#elenco-categorie');
    elencoCategorie.replaceChildren(
      ...categorie.map((c) =>
        voceFiltro(c.nome, c.totale, filtro.categoria === c.id, () => commuta('categoria', c.id))
      ),
      voceFiltro('Senza categoria', stato.senzaCategoria, filtro.categoria === 'nessuna', () =>
        commuta('categoria', 'nessuna')
      )
    );

    // Le foto senza EXIF (scansioni, PNG, immagini passate da programmi che
    // lo tolgono) hanno una voce a parte, come quelle senza categoria.
    const elencoFotocamere = $('#elenco-fotocamere');
    elencoFotocamere.replaceChildren(
      ...stato.fotocamere.map((f) =>
        voceFiltro(f.fotocamera, f.totale, filtro.fotocamera === f.fotocamera, () =>
          commuta('fotocamera', f.fotocamera)
        )
      ),
      ...(stato.senzaFotocamera > 0
        ? [
            voceFiltro('Senza dati fotocamera', stato.senzaFotocamera, filtro.fotocamera === '', () =>
              commuta('fotocamera', '')
            ),
          ]
        : [])
    );

    const elencoCartelle = $('#elenco-cartelle');
    elencoCartelle.replaceChildren(
      ...cartelle.map((c) => {
        const parti = c.percorso.split(/[\\/]/).filter(Boolean);
        return voceFiltro(
          parti[parti.length - 1] || c.percorso,
          c.totale,
          filtro.cartella === c.id,
          () => commuta('cartella', c.id),
          c.percorso
        );
      })
    );
  }

  function disegnaTendineCategorie() {
    for (const tendina of [$('#visore-categoria')]) {
      const scelta = tendina.value;
      const nessuna = document.createElement('option');
      nessuna.value = '';
      nessuna.textContent = '— Nessuna categoria —';
      tendina.replaceChildren(
        nessuna,
        ...categorie.map((c) => {
          const opzione = document.createElement('option');
          opzione.value = String(c.id);
          opzione.textContent = c.nome;
          return opzione;
        })
      );
      tendina.value = scelta;
      if (tendina.value !== scelta) tendina.value = '';
    }
    if (indiceVisore >= 0) mostraFotoVisore();
  }

  // --- Scansione ------------------------------------------------------------

  function disegnaScansione(scansione) {
    const avviso = $('#avviso-scansione');
    if (scansione.inCorso) {
      avviso.textContent =
        scansione.fase === 'doppioni'
          ? `Ricerca delle foto identiche: ${scansione.confrontati} di ${scansione.daConfrontare} file confrontati.`
          : `Scansione di ${scansione.cartella || '…'}: ${scansione.esaminate} file esaminati, ` +
            `${scansione.nuove} nuovi, ${scansione.aggiornate} aggiornati, ${scansione.rimosse} rimossi.`;
      avviso.className = 'avviso';
      if (!controlloScansione) controlloScansione = setTimeout(seguiScansione, 1000);
      return;
    }
    if (scansione.avvisi.length > 0) {
      avviso.textContent = scansione.avvisi.join(' · ');
      avviso.className = 'avviso attenzione';
      return;
    }
    avviso.className = 'avviso nascosto';
  }

  // Durante la scansione si aggiornano solo i conteggi; la griglia si
  // ricarica una volta alla fine, per non farla saltare sotto gli occhi.
  async function seguiScansione() {
    controlloScansione = null;
    try {
      const { stato } = await aggiornaStato();
      if (!stato.scansione.inCorso) ricarica();
    } catch (errore) {
      console.error(errore);
      controlloScansione = setTimeout(seguiScansione, 3000);
    }
  }

  // --- Griglia --------------------------------------------------------------

  function parametriFiltro() {
    const parametri = new URLSearchParams();
    if (filtro.preferite) parametri.set('preferite', '1');
    if (filtro.anno !== null) parametri.set('anno', filtro.anno);
    if (filtro.categoria !== null) parametri.set('categoria', filtro.categoria);
    if (filtro.fotocamera !== null) parametri.set('fotocamera', filtro.fotocamera);
    if (filtro.cartella !== null) parametri.set('cartella', filtro.cartella);
    if (filtro.cerca) parametri.set('cerca', filtro.cerca);
    if (filtro.ordine === 'vecchie') parametri.set('ordine', 'vecchie');
    return parametri;
  }

  function ricarica() {
    generazione += 1;
    caricamento = null;
    foto = [];
    rimosse = 0;
    totale = 0;
    ultimaIntestazione = null;
    svuotaCodaMiniature();
    selezionati.clear();
    aggiornaSelezione();
    $('#griglia').replaceChildren();
    window.scrollTo(0, 0);
    caricaAltre().catch((errore) => mostraVuoto(errore.message));
  }

  function ciSonoAltre() {
    return foto.length - rimosse < totale;
  }

  function caricaAltre() {
    if (caricamento && caricamento.generazione === generazione) return caricamento.promessa;
    if (foto.length > 0 && !ciSonoAltre()) return Promise.resolve();

    const mia = generazione;
    const parametri = parametriFiltro();
    parametri.set('inizio', foto.length - rimosse);
    parametri.set('per_pagina', PER_PAGINA);

    const promessa = api('/api/foto?' + parametri)
      .then((dati) => {
        if (mia !== generazione) return;
        totale = dati.totale;
        const inizio = foto.length;
        foto.push(...dati.foto);
        disegnaCelle(inizio);
        descriviRisultati();
      })
      .finally(() => {
        if (caricamento && caricamento.generazione === mia) caricamento = null;
      })
      .then(() => {
        // L'osservatore avvisa solo quando la sentinella entra in vista: se e'
        // ancora visibile dopo aver aggiunto una pagina, ne serve un'altra.
        if (mia === generazione && ciSonoAltre() && sentinellaVicina()) return caricaAltre();
      });
    caricamento = { generazione: mia, promessa };
    return promessa;
  }

  function sentinellaVicina() {
    return $('#sentinella').getBoundingClientRect().top < window.innerHeight + 800;
  }

  function descriviRisultati() {
    const parti = [`${totale} foto`];
    if (filtro.preferite) parti.push('preferite');
    if (filtro.anno !== null) parti.push(`anno ${filtro.anno}`);
    if (filtro.categoria === 'nessuna') parti.push('senza categoria');
    else if (filtro.categoria !== null) parti.push(`categoria «${nomeCategoria(filtro.categoria)}»`);
    if (filtro.fotocamera === '') parti.push('senza dati fotocamera');
    else if (filtro.fotocamera !== null) parti.push(`fotocamera «${filtro.fotocamera}»`);
    if (filtro.cartella !== null) parti.push(`cartella ${nomeCartella(filtro.cartella)}`);
    if (filtro.cerca) parti.push(`che contengono «${filtro.cerca}»`);
    $('#descrizione-filtro').textContent = parti.join(' · ');

    if (totale > 0) {
      $('#vuoto').classList.add('nascosto');
    } else if (cartelle.length === 0) {
      mostraVuoto('Il catalogo è vuoto. Apri «Cartelle» e aggiungi la cartella dove tieni le foto.');
    } else if (filtro.preferite) {
      mostraVuoto('Nessuna foto preferita qui. Per aggiungerne una, clicca la stellina ☆ sulla sua miniatura.');
    } else {
      mostraVuoto('Nessuna foto corrisponde ai filtri scelti.');
    }
  }

  function mostraVuoto(messaggio) {
    const vuoto = $('#vuoto');
    vuoto.textContent = messaggio;
    vuoto.classList.remove('nascosto');
  }

  // Intestazione di gruppo: mese e anno, oppure solo l'anno quando l'anno e'
  // stato corretto a mano e il mese della data non gli appartiene.
  function intestazione(f) {
    if (f.data_scatto.slice(0, 4) !== String(f.anno)) return { chiave: String(f.anno), testo: String(f.anno) };
    const mese = Number(f.data_scatto.slice(5, 7));
    return { chiave: `${f.anno}-${mese}`, testo: `${MESI[mese - 1]} ${f.anno}` };
  }

  function disegnaCelle(inizio) {
    const frammento = document.createDocumentFragment();
    for (let i = inizio; i < foto.length; i++) {
      const f = foto[i];
      const gruppo = intestazione(f);
      if (gruppo.chiave !== ultimaIntestazione) {
        ultimaIntestazione = gruppo.chiave;
        const titolo = document.createElement('h3');
        titolo.className = 'intestazione-gruppo';
        titolo.textContent = gruppo.testo;
        frammento.appendChild(titolo);
      }
      frammento.appendChild(creaCella(f, i));
    }
    $('#griglia').appendChild(frammento);
  }

  function creaCella(f, indice) {
    const cella = document.createElement('div');
    cella.className = 'cella in-attesa';
    cella.dataset.indice = String(indice);
    cella.title = f.nome;

    const immagine = document.createElement('img');
    immagine.alt = f.nome;
    immagine.draggable = false;

    const spunta = document.createElement('input');
    spunta.type = 'checkbox';
    spunta.className = 'spunta';
    spunta.title = 'Seleziona';
    spunta.addEventListener('click', (evento) => {
      evento.stopPropagation();
      selezionaFoto(f.id, spunta.checked);
    });

    const stella = document.createElement('button');
    stella.type = 'button';
    stella.className = 'stella';
    disegnaStella(stella, f);
    stella.addEventListener('click', (evento) => {
      evento.stopPropagation();
      cambiaPreferita(f).catch((errore) => mostraNotifica(errore.message, true));
    });

    cella.append(immagine, spunta, stella);
    cella.addEventListener('click', (evento) => {
      if (evento.ctrlKey || evento.metaKey || selezionati.size > 0) {
        selezionaFoto(f.id, !selezionati.has(f.id));
        return;
      }
      apriVisore(Number(cella.dataset.indice));
    });

    osservatoreCelle.observe(cella);
    return cella;
  }

  // --- Miniature ------------------------------------------------------------
  // Le celle chiedono la miniatura quando entrano in vista. Se esiste gia' la
  // si scarica; altrimenti il browser la ricava dall'originale e la manda al
  // server, cosi' la volta dopo e' pronta. Una cella che esce dalla vista
  // prima del suo turno lascia la coda: scorrendo velocemente non si
  // accumulano centinaia di decodifiche inutili.

  const coda = [];
  let inLavorazione = 0;

  const osservatoreCelle = new IntersectionObserver(
    (voci) => {
      for (const voce of voci) {
        const cella = voce.target;
        if (voce.isIntersecting) {
          avviaMiniatura(cella);
        } else {
          const posizione = coda.indexOf(cella);
          if (posizione >= 0) {
            coda.splice(posizione, 1);
            cella.classList.add('in-attesa');
          }
        }
      }
    },
    { rootMargin: '300px' }
  );

  function svuotaCodaMiniature() {
    coda.length = 0;
    osservatoreCelle.disconnect();
  }

  function avviaMiniatura(cella) {
    if (cella.dataset.stato) return; // gia' in coda, in corso o pronta
    const f = foto[Number(cella.dataset.indice)];
    if (!f) return;
    const immagine = cella.querySelector('img');

    if (f.miniatura) {
      cella.dataset.stato = 'pronta';
      immagine.onload = () => cella.classList.remove('in-attesa');
      // Se il file della miniatura e' stato cancellato si rifa'.
      immagine.onerror = () => {
        f.miniatura = false;
        delete cella.dataset.stato;
        avviaMiniatura(cella);
      };
      immagine.src = urlMiniatura(f);
      return;
    }

    cella.dataset.stato = 'in-coda';
    coda.push(cella);
    elaboraCoda();
  }

  function elaboraCoda() {
    while (inLavorazione < MINIATURE_IN_PARALLELO && coda.length > 0) {
      const cella = coda.shift();
      const mia = generazione;
      inLavorazione += 1;
      cella.dataset.stato = 'in-corso';
      generaMiniatura(foto[Number(cella.dataset.indice)])
        .then((blob) => {
          if (mia !== generazione) return;
          const immagine = cella.querySelector('img');
          const indirizzo = URL.createObjectURL(blob);
          immagine.onload = () => {
            URL.revokeObjectURL(indirizzo);
            cella.classList.remove('in-attesa');
          };
          immagine.src = indirizzo;
          cella.dataset.stato = 'pronta';
          osservatoreCelle.unobserve(cella);
        })
        .catch(() => {
          cella.classList.remove('in-attesa');
          cella.classList.add('illeggibile');
          cella.dataset.stato = 'illeggibile';
        })
        .finally(() => {
          inLavorazione -= 1;
          elaboraCoda();
        });
    }
  }

  async function generaMiniatura(f) {
    const originale = new Image();
    originale.src = urlOriginale(f);
    await originale.decode();

    // Il browser applica gia' l'orientamento EXIF in naturalWidth/Height e in
    // drawImage: le foto scattate in verticale escono dritte.
    const larghezza = originale.naturalWidth;
    const altezza = originale.naturalHeight;
    const scala = Math.min(1, LATO_MINIATURA / Math.max(larghezza, altezza));
    const tela = document.createElement('canvas');
    tela.width = Math.max(1, Math.round(larghezza * scala));
    tela.height = Math.max(1, Math.round(altezza * scala));
    const contesto = tela.getContext('2d');
    contesto.imageSmoothingQuality = 'high';
    // Il JPEG non ha trasparenza: i PNG trasparenti finiscono su fondo chiaro.
    contesto.fillStyle = '#f2f2f2';
    contesto.fillRect(0, 0, tela.width, tela.height);
    contesto.drawImage(originale, 0, 0, tela.width, tela.height);

    const blob = await new Promise((risolvi, rifiuta) =>
      tela.toBlob((b) => (b ? risolvi(b) : rifiuta(new Error('Miniatura non generata.'))), 'image/jpeg', 0.82)
    );

    // Se il salvataggio fallisce la miniatura si mostra lo stesso: sara'
    // rigenerata la prossima volta.
    try {
      const risposta = await fetch(`/api/foto/${f.id}/miniatura`, {
        method: 'POST',
        headers: { 'Content-Type': 'image/jpeg' },
        body: blob,
      });
      if (risposta.ok) f.miniatura = true;
    } catch (errore) {
      console.error(errore);
    }
    return blob;
  }

  // --- Preferite ------------------------------------------------------------
  // La stellina e' un segno a parte dalla categoria. Togliendola con il
  // filtro "Preferite" attivo la foto resta in vista fino al prossimo
  // ricaricamento: un clic sbagliato si rimedia subito, senza cercarla.

  function disegnaStella(stella, f) {
    stella.classList.toggle('attiva', f.preferita);
    stella.textContent = f.preferita ? '★' : '☆';
    stella.title = f.preferita ? 'Togli dai preferiti' : 'Aggiungi ai preferiti';
    stella.setAttribute('aria-pressed', String(f.preferita));
  }

  function aggiornaStelle() {
    for (const cella of document.querySelectorAll('.cella')) {
      const f = foto[Number(cella.dataset.indice)];
      if (f) disegnaStella(cella.querySelector('.stella'), f);
    }
    if (indiceVisore >= 0) mostraFotoVisore();
  }

  async function cambiaPreferita(f) {
    const valore = !f.preferita;
    await api('/api/foto/preferita', { method: 'PUT', body: { ids: [f.id], preferita: valore } });
    f.preferita = valore;
    aggiornaStelle();
    await aggiornaStato();
  }

  // Il pulsante della barra aggiunge, salvo quando le selezionate sono gia'
  // tutte preferite: allora le toglie.
  function selezionatePreferite() {
    const scelte = foto.filter((f) => selezionati.has(f.id));
    return scelte.length > 0 && scelte.every((f) => f.preferita);
  }

  // --- Selezione ------------------------------------------------------------

  function selezionaFoto(id, scelta) {
    if (scelta) selezionati.add(id);
    else selezionati.delete(id);
    aggiornaSelezione();
  }

  function aggiornaSelezione() {
    for (const cella of document.querySelectorAll('.cella')) {
      const f = foto[Number(cella.dataset.indice)];
      const scelta = Boolean(f) && selezionati.has(f.id);
      cella.classList.toggle('selezionata', scelta);
      cella.querySelector('.spunta').checked = scelta;
    }
    const barra = $('#barra-selezione');
    barra.classList.toggle('nascosto', selezionati.size === 0);
    document.body.classList.toggle('modo-selezione', selezionati.size > 0);
    $('#conteggio-selezione').textContent =
      selezionati.size === 1 ? '1 foto selezionata' : `${selezionati.size} foto selezionate`;
    // Come in Esplora file con programmi diversi: "Apri con" vale per una
    // foto alla volta.
    const apri = $('#apri-selezione');
    apri.disabled = selezionati.size !== 1;
    apri.title = apri.disabled ? 'Selezionare una sola foto' : '';
    const facebook = $('#facebook-selezione');
    facebook.disabled = selezionati.size !== 1;
    facebook.title = facebook.disabled ? 'Selezionare una sola foto' : '';
    const preferite = selezionatePreferite();
    $('#preferita-selezione .simbolo').textContent = preferite ? '☆' : '★';
    $('#testo-preferita-selezione').textContent = preferite ? 'Togli dai preferiti' : 'Aggiungi ai preferiti';
    if (selezionati.size === 0) chiudiMenu();
  }

  // Dopo una modifica di massa la griglia si ricarica solo se le foto
  // modificate potrebbero non appartenere piu' alla vista corrente.
  async function dopoModifica(campo, aggiorna) {
    const ids = [...selezionati];
    for (const f of foto) if (selezionati.has(f.id)) aggiorna(f);
    selezionati.clear();
    aggiornaSelezione();
    await aggiornaStato();
    if (filtro[campo] !== null) ricarica();
    else rinfrescaIntestazioni();
    return ids;
  }

  // Cambiare l'anno a mano sposta le foto di gruppo: le intestazioni si
  // ridisegnano senza perdere la posizione nella pagina.
  function rinfrescaIntestazioni() {
    const posizione = window.scrollY;
    const griglia = $('#griglia');
    const celle = [...griglia.querySelectorAll('.cella')];
    griglia.querySelectorAll('.intestazione-gruppo').forEach((h) => h.remove());
    ultimaIntestazione = null;
    for (const cella of celle) {
      const gruppo = intestazione(foto[Number(cella.dataset.indice)]);
      if (gruppo.chiave !== ultimaIntestazione) {
        ultimaIntestazione = gruppo.chiave;
        const titolo = document.createElement('h3');
        titolo.className = 'intestazione-gruppo';
        titolo.textContent = gruppo.testo;
        griglia.insertBefore(titolo, cella);
      }
    }
    window.scrollTo(0, posizione);
  }

  // --- Pannelli della barra di selezione ------------------------------------
  // Categoria e anno si scelgono in un piccolo pannello sopra la barra, cosi'
  // la barra resta una sola fila di pulsanti.

  const pannelloCategoria = $('#pannello-categoria');
  const pannelloAnno = $('#pannello-anno');
  function apriPannello(pannello, pulsante) {
    if (pulsantePannello === pulsante) {
      chiudiMenu();
      return;
    }
    chiudiMenu();
    pulsantePannello = pulsante;
    posizionaMenu(pannello, pulsante);
    pannello.classList.remove('nascosto');
  }

  async function assegnaCategoria(categoriaId) {
    chiudiMenu();
    try {
      await api('/api/foto/categoria', { method: 'PUT', body: { ids: [...selezionati], categoria_id: categoriaId } });
      await dopoModifica('categoria', (f) => (f.categoria_id = categoriaId));
      const nome = categoriaId === null ? 'nessuna categoria' : `«${nomeCategoria(categoriaId)}»`;
      mostraNotifica(`Categoria impostata: ${nome}.`);
    } catch (errore) {
      mostraNotifica(errore.message, true);
    }
  }

  $('#apri-categoria-selezione').addEventListener('click', (evento) => {
    const voci = categorie.map((c) => voceMenu(c.nome, () => assegnaCategoria(c.id)));
    if (voci.length === 0) voci.push(voceMenu('Nessuna categoria: crearle con «🏷️ Categorie» in alto', null));
    pannelloCategoria.replaceChildren(
      ...voci,
      document.createElement('hr'),
      voceMenu('— Togli la categoria —', () => assegnaCategoria(null))
    );
    apriPannello(pannelloCategoria, evento.currentTarget);
  });

  $('#apri-anno-selezione').addEventListener('click', (evento) => {
    apriPannello(pannelloAnno, evento.currentTarget);
    if (!pannelloAnno.classList.contains('nascosto')) $('#anno-selezione').focus();
  });
  $('#anno-selezione').addEventListener('keydown', (evento) => {
    if (evento.key === 'Enter') $('#applica-anno').click();
  });

  async function cambiaAnno(anno) {
    try {
      await api('/api/foto/anno', { method: 'PUT', body: { ids: [...selezionati], anno } });
      chiudiMenu();
      $('#anno-selezione').value = '';
      mostraNotifica(anno === null ? 'Anno riportato a quello della data di scatto.' : `Anno impostato: ${anno}.`);
      await dopoModifica('anno', (f) => {
        f.anno = anno === null ? Number(f.data_scatto.slice(0, 4)) : anno;
        f.anno_manuale = anno !== null;
      });
    } catch (errore) {
      mostraNotifica(errore.message, true);
    }
  }

  $('#applica-anno').addEventListener('click', () => {
    const anno = Number($('#anno-selezione').value);
    if (!Number.isInteger(anno) || anno < 1826 || anno > 2200) {
      mostraNotifica('Scrivere un anno valido, per esempio 1987.', true);
      return;
    }
    cambiaAnno(anno);
  });

  $('#anno-automatico').addEventListener('click', () => cambiaAnno(null));

  $('#preferita-selezione').addEventListener('click', async () => {
    const valore = !selezionatePreferite();
    try {
      await api('/api/foto/preferita', { method: 'PUT', body: { ids: [...selezionati], preferita: valore } });
      await dopoModifica('preferite', (f) => (f.preferita = valore));
      aggiornaStelle();
    } catch (errore) {
      mostraNotifica(errore.message, true);
    }
  });

  $('#seleziona-tutte').addEventListener('click', () => {
    foto.forEach((f) => {
      if (!f.eliminata) selezionati.add(f.id);
    });
    aggiornaSelezione();
  });

  $('#elimina-selezione').addEventListener('click', async () => {
    try {
      await eliminaFoto([...selezionati]);
    } catch (errore) {
      mostraNotifica(errore.message, true);
    }
  });

  $('#apri-selezione').addEventListener('click', (evento) => {
    const f = foto.find((x) => selezionati.has(x.id));
    if (selezionati.size === 1 && f) apriMenuProgrammi(evento.currentTarget, f);
  });

  // --- Eliminazione ---------------------------------------------------------
  // Le foto vanno nel Cestino di Windows. Se alcune stanno dove il Cestino
  // non c'e' (unita' di rete, chiavette) il server non tocca nulla e chiede
  // una seconda conferma, esplicita, per l'eliminazione definitiva.

  async function eliminaFoto(ids) {
    if (ids.length === 0) return null;
    const oggetto = ids.length === 1 ? 'questa foto' : `queste ${ids.length} foto`;
    if (!confirm(`Spostare ${oggetto} nel Cestino di Windows?\n\nSi potranno recuperare dal Cestino.`)) return null;

    let risposta = await api('/api/foto/elimina', { method: 'POST', body: { ids } });
    if (risposta.daConfermare) {
      const quante = risposta.daConfermare === 1 ? '1 foto si trova' : `${risposta.daConfermare} foto si trovano`;
      const conferma = confirm(
        `${quante} su un'unità di rete o rimovibile, che non ha Cestino.\n\n` +
          "Eliminarle DEFINITIVAMENTE? L'operazione non si può annullare."
      );
      if (!conferma) return null;
      risposta = await api('/api/foto/elimina', { method: 'POST', body: { ids, definitiva: true } });
    }

    rimuoviDallaGriglia(risposta.eliminate);
    if (risposta.errori.length > 0) {
      mostraNotifica(
        `Non eliminate: ${risposta.errori.join(', ')}. Forse sono aperte in un altro programma.`,
        true
      );
    } else {
      mostraNotifica(risposta.eliminate.length === 1 ? 'Foto eliminata.' : `${risposta.eliminate.length} foto eliminate.`);
    }
    return risposta;
  }

  // Toglie le celle senza ricaricare la griglia, cosi' non si perde il punto
  // in cui si stava guardando.
  function rimuoviDallaGriglia(ids) {
    const insieme = new Set(ids);
    for (const f of foto) {
      if (insieme.has(f.id) && !f.eliminata) {
        f.eliminata = true;
        rimosse += 1;
        totale -= 1;
      }
    }
    for (const cella of [...document.querySelectorAll('.cella')]) {
      if (!foto[Number(cella.dataset.indice)].eliminata) continue;
      osservatoreCelle.unobserve(cella);
      const posizione = coda.indexOf(cella);
      if (posizione >= 0) coda.splice(posizione, 1);
      cella.remove();
    }
    ids.forEach((id) => selezionati.delete(id));
    rinfrescaIntestazioni();
    aggiornaSelezione();
    descriviRisultati();
    aggiornaStato().catch(console.error);
  }

  // --- Apri con -------------------------------------------------------------
  // Lo stesso elenco del menu "Apri con" di Esplora file, chiesto a Windows
  // dal server; l'ultima voce apre la finestra di scelta di Windows.

  const menu = $('#menu-programmi');
  let fotoMenu = null;

  function estensione(f) {
    return f.nome.slice(f.nome.lastIndexOf('.')).toLowerCase();
  }

  function voceMenu(testo, alClic) {
    const voce = document.createElement('button');
    voce.type = 'button';
    voce.className = 'voce-menu';
    voce.textContent = testo;
    voce.setAttribute('role', 'menuitem');
    if (alClic) voce.addEventListener('click', alClic);
    else voce.disabled = true;
    return voce;
  }

  // Chiude tutti i menu a comparsa ("Apri con", categoria, anno): ne resta
  // aperto al massimo uno.
  function chiudiMenu() {
    for (const elemento of document.querySelectorAll('.menu')) elemento.classList.add('nascosto');
    fotoMenu = null;
    pulsantePannello = null;
  }
  const menuAperto = () => document.querySelector('.menu:not(.nascosto)') !== null;

  // Sotto il pulsante se c'e' spazio, altrimenti sopra (nel visore il
  // pulsante sta in fondo allo schermo).
  function posizionaMenu(elemento, pulsante) {
    const riquadro = pulsante.getBoundingClientRect();
    elemento.style.left = `${Math.max(8, Math.min(riquadro.left, window.innerWidth - 300))}px`;
    if (riquadro.bottom + 320 < window.innerHeight) {
      elemento.style.top = `${riquadro.bottom + 4}px`;
      elemento.style.bottom = '';
    } else {
      elemento.style.top = '';
      elemento.style.bottom = `${window.innerHeight - riquadro.top + 4}px`;
    }
  }

  async function apriMenuProgrammi(pulsante, f) {
    if (fotoMenu === f) {
      chiudiMenu();
      return;
    }
    chiudiMenu();
    fotoMenu = f;
    posizionaMenu(menu, pulsante);

    const altra = () => voceMenu("Scegli un'altra app…", () => apriCon(f, null));
    menu.replaceChildren(voceMenu('Caricamento dei programmi…', null));
    menu.classList.remove('nascosto');

    try {
      const programmi = await api('/api/programmi?estensione=' + encodeURIComponent(estensione(f)));
      if (fotoMenu !== f) return;
      const separatore = document.createElement('hr');
      menu.replaceChildren(
        ...programmi.map((p) => voceMenu(p.etichetta, () => apriCon(f, p.nome))),
        ...(programmi.length > 0 ? [separatore] : []),
        altra()
      );
    } catch (errore) {
      if (fotoMenu !== f) return;
      menu.replaceChildren(voceMenu(errore.message, null), altra());
    }
  }

  async function apriCon(f, programma) {
    chiudiMenu();
    mostraNotifica(programma ? 'Apertura in corso…' : 'Si apre la finestra «Apri con» di Windows…');
    try {
      await api(`/api/foto/${f.id}/apri`, { method: 'POST', body: programma ? { programma } : {} });
    } catch (errore) {
      mostraNotifica(errore.message, true);
    }
  }

  // --- Condividi su Facebook -----------------------------------------------
  // Il catalogo risponde solo su 127.0.0.1, quindi Facebook non puo' venire a
  // prendere la foto da un link, e una pagina non puo' usare la sessione di
  // Facebook di un'altra. Se e' installata l'estensione "Catalogo foto -
  // Condividi su Facebook" (cartella estensione-facebook), le si passa la
  // foto: apre Facebook, apre "Crea post" e la allega. In ogni caso la foto
  // va anche negli appunti, cosi' se l'estensione manca o non ci riesce
  // basta Ctrl+V nel nuovo post. Il catalogo non pubblica nulla da se'.

  // Facebook riduce comunque le foto a 2048 px di lato lungo.
  const LATO_FACEBOOK = 2048;
  const FACEBOOK = 'https://www.facebook.com/';

  // C'e' l'estensione? Si chiede con un messaggio: risponde in pochi
  // millisecondi se e' installata e attiva su questa pagina.
  function rilevaEstensione() {
    return new Promise((risolvi) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', ascolta);
        risolvi(false);
      }, 500);
      function ascolta(evento) {
        if (evento.source !== window || !evento.data || evento.data.tipo !== 'catalogo-foto:pong') return;
        clearTimeout(timer);
        window.removeEventListener('message', ascolta);
        risolvi(true);
      }
      window.addEventListener('message', ascolta);
      window.postMessage({ tipo: 'catalogo-foto:ping' }, location.origin);
    });
  }

  // Copia ridotta, ridisegnata su un canvas: non porta con se' i dati EXIF,
  // quindi nemmeno la posizione GPS.
  async function telaPerFacebook(f) {
    const risposta = await fetch(urlOriginale(f));
    if (!risposta.ok) throw new Error(`impossibile leggere «${f.nome}»: la cartella è raggiungibile?`);
    const bitmap = await createImageBitmap(await risposta.blob());
    const scala = Math.min(1, LATO_FACEBOOK / Math.max(bitmap.width, bitmap.height));
    const tela = document.createElement('canvas');
    tela.width = Math.max(1, Math.round(bitmap.width * scala));
    tela.height = Math.max(1, Math.round(bitmap.height * scala));
    tela.getContext('2d').drawImage(bitmap, 0, 0, tela.width, tela.height);
    bitmap.close();
    return tela;
  }

  function comeBlob(tela, tipo, qualita) {
    return new Promise((risolvi, rifiuta) =>
      tela.toBlob((blob) => (blob ? risolvi(blob) : rifiuta(new Error('conversione non riuscita'))), tipo, qualita)
    );
  }

  // Consegna la foto all'estensione e ne attende la risposta.
  let richiesteFacebook = 0;
  function passaAllEstensione(blob, nome) {
    const richiesta = ++richiesteFacebook;
    return new Promise((risolvi, rifiuta) => {
      const timer = setTimeout(() => {
        window.removeEventListener('message', ascolta);
        rifiuta(new Error("l'estensione non risponde"));
      }, 10000);
      function ascolta(evento) {
        const d = evento.data;
        if (evento.source !== window || !d || d.tipo !== 'catalogo-foto:facebook-risposta' || d.richiesta !== richiesta) return;
        clearTimeout(timer);
        window.removeEventListener('message', ascolta);
        if (d.ok) risolvi();
        else rifiuta(new Error(d.errore || "errore dell'estensione"));
      }
      window.addEventListener('message', ascolta);
      window.postMessage({ tipo: 'catalogo-foto:facebook', richiesta, immagine: blob, nome }, location.origin);
    });
  }

  async function condividiSuFacebook(f) {
    chiudiMenu();
    mostraNotifica('Preparazione della foto per Facebook…', false, 15000);
    const tela = telaPerFacebook(f);
    tela.catch(() => {});

    // Prima gli appunti: vanno scritti finche' vale il clic. L'immagine si
    // passa come promessa, cosi' il browser aspetta che sia pronta.
    let copiata = false;
    const conEstensione = rilevaEstensione();
    try {
      if (typeof ClipboardItem !== 'function') throw new Error('questo browser non copia immagini: usare Edge o Chrome');
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': tela.then((t) => comeBlob(t, 'image/png')) })]);
      copiata = true;
    } catch (errore) {
      if (!(await conEstensione)) {
        mostraNotifica(`Non è stato possibile preparare la foto (${errore.message}).`, true);
        return;
      }
    }

    let motivo = 'estensione «Catalogo foto - Condividi su Facebook» non trovata in questo browser';
    if (await conEstensione) {
      try {
        const jpeg = await comeBlob(await tela, 'image/jpeg', 0.92);
        await passaAllEstensione(jpeg, f.nome.replace(/\.[^.]+$/, '') + '.jpg');
        mostraNotifica('Si apre Facebook: la foto viene allegata al nuovo post. Poi basta premere «Pubblica».', false, 12000);
        return;
      } catch (errore) {
        console.warn('[Catalogo foto]', errore);
        if (!copiata) {
          mostraNotifica(`Non è stato possibile preparare la foto (${errore.message}).`, true);
          return;
        }
        motivo = `l'estensione non ha risposto: ${errore.message}`; // si prosegue con gli appunti
      }
    }

    console.info('[Catalogo foto] condivisione con Ctrl+V:', motivo);
    const istruzioni =
      `Foto copiata (${motivo}). Su Facebook fare clic su «A cosa stai pensando?» e premere Ctrl+V.`;
    const scheda = window.open(FACEBOOK, '_blank');
    if (scheda) {
      scheda.opener = null;
      mostraNotifica(istruzioni, false, 20000);
    } else {
      // Scheda bloccata dal browser (succede se la foto ha impiegato molto ad
      // arrivare): un nuovo clic sul collegamento la apre.
      mostraNotifica(istruzioni, false, 30000, { testo: 'Apri Facebook', indirizzo: FACEBOOK });
    }
  }

  $('#visore-facebook').addEventListener('click', () => {
    const f = foto[indiceVisore];
    if (f) condividiSuFacebook(f);
  });
  $('#facebook-selezione').addEventListener('click', () => {
    const f = foto.find((x) => selezionati.has(x.id) && !x.eliminata);
    if (selezionati.size === 1 && f) condividiSuFacebook(f);
  });

  document.addEventListener('mousedown', (evento) => {
    if (!menuAperto()) return;
    // Il clic sul pulsante che ha aperto il menu lo richiude da se'.
    if (evento.target.closest('.menu, .apre-menu')) return;
    chiudiMenu();
  });

  // --- Notifiche ------------------------------------------------------------

  let timerNotifica = null;

  // azione: { testo, indirizzo }, facoltativa: un collegamento in fondo.
  function mostraNotifica(testo, errore, durata, azione) {
    const notifica = $('#notifica');
    notifica.textContent = testo;
    if (azione) {
      const collegamento = document.createElement('a');
      collegamento.href = azione.indirizzo;
      collegamento.target = '_blank';
      collegamento.rel = 'noopener';
      collegamento.textContent = azione.testo;
      collegamento.className = 'azione-notifica';
      collegamento.addEventListener('click', () => notifica.classList.add('nascosto'));
      notifica.append(' ', collegamento);
    }
    notifica.className = 'notifica' + (errore ? ' errore-notifica' : '');
    clearTimeout(timerNotifica);
    timerNotifica = setTimeout(() => notifica.classList.add('nascosto'), durata || (errore ? 8000 : 3500));
  }

  $('#annulla-selezione').addEventListener('click', () => {
    selezionati.clear();
    aggiornaSelezione();
  });

  // --- Visore ---------------------------------------------------------------

  function formattaData(f) {
    const [giorno, ora] = f.data_scatto.split('T');
    const [a, m, g] = giorno.split('-');
    const testo = `${Number(g)} ${MESI[Number(m) - 1]} ${a}, ore ${ora.slice(0, 5)}`;
    return f.origine_data === 'exif' ? testo : `${testo} (data del file)`;
  }

  function formattaDimensione(byte) {
    if (byte < 1024 * 1024) return `${Math.max(1, Math.round(byte / 1024))} KB`;
    return `${(byte / 1024 / 1024).toFixed(1).replace('.', ',')} MB`;
  }

  function apriVisore(indice) {
    indiceVisore = indice;
    $('#visore').classList.remove('nascosto');
    document.body.classList.add('visore-aperto');
    mostraFotoVisore();
  }

  function chiudiVisore() {
    chiudiMenu();
    indiceVisore = -1;
    $('#visore').classList.add('nascosto');
    document.body.classList.remove('visore-aperto');
    $('#visore-immagine').removeAttribute('src');
    if (ricaricaAllaChiusura) {
      ricaricaAllaChiusura = false;
      ricarica();
    }
  }

  function mostraFotoVisore() {
    const f = foto[indiceVisore];
    if (!f) return;
    const immagine = $('#visore-immagine');
    if (immagine.getAttribute('src') !== urlOriginale(f)) immagine.src = urlOriginale(f);
    immagine.alt = f.nome;

    $('#visore-nome').textContent = f.nome;
    $('#visore-data').textContent =
      formattaData(f) + (f.anno_manuale ? ` · anno impostato a mano: ${f.anno}` : '');
    const dettagli = [f.fotocamera, formattaDimensione(f.dimensione), `${f.cartella}\\${f.percorso}`];
    $('#visore-dettagli').textContent = dettagli.filter(Boolean).join(' · ');
    $('#visore-categoria').value = f.categoria_id === null ? '' : String(f.categoria_id);
    const stella = $('#visore-preferita');
    stella.textContent = f.preferita ? '★ Preferita' : '☆ Aggiungi ai preferiti';
    stella.classList.toggle('attiva', f.preferita);
    stella.setAttribute('aria-pressed', String(f.preferita));
    $('#visore-originale').href = urlOriginale(f);
    const prima = foto.slice(0, indiceVisore).filter((x) => !x.eliminata).length;
    const dopo = foto.slice(indiceVisore + 1).some((x) => !x.eliminata);
    $('#visore-posizione').textContent = `${prima + 1} di ${totale}`;
    $('#visore-precedente').disabled = prima === 0;
    $('#visore-successiva').disabled = !dopo && !ciSonoAltre();

    // La successiva si scarica in anticipo: le frecce restano immediate.
    const prossima = foto[indiceVisore + 1];
    if (prossima) new Image().src = urlOriginale(prossima);
  }

  // Salta le foto eliminate; se non c'e' dove andare lascia tutto com'e'.
  async function spostaVisore(passo) {
    let destinazione = indiceVisore;
    for (;;) {
      destinazione += passo;
      if (destinazione < 0) return;
      if (destinazione >= foto.length) {
        if (!ciSonoAltre()) return;
        await caricaAltre();
        if (destinazione >= foto.length || indiceVisore < 0) return;
      }
      if (!foto[destinazione].eliminata) break;
    }
    indiceVisore = destinazione;
    chiudiMenu(); // i menu aperti riguardavano la foto di prima
    mostraFotoVisore();
  }

  async function eliminaDalVisore() {
    const f = foto[indiceVisore];
    if (!f) return;
    try {
      const risposta = await eliminaFoto([f.id]);
      if (!risposta || !risposta.eliminate.includes(f.id)) return;
    } catch (errore) {
      mostraNotifica(errore.message, true);
      return;
    }
    // Come in Foto di Windows: si passa alla successiva, o alla precedente se
    // era l'ultima, o si chiude se non ne resta nessuna.
    const indice = indiceVisore;
    await spostaVisore(1);
    if (indiceVisore === indice) await spostaVisore(-1);
    if (indiceVisore === indice) chiudiVisore();
  }

  function preferitaDalVisore() {
    const f = foto[indiceVisore];
    if (f) cambiaPreferita(f).catch((errore) => mostraNotifica(errore.message, true));
  }

  $('#visore-elimina').addEventListener('click', eliminaDalVisore);
  $('#visore-preferita').addEventListener('click', preferitaDalVisore);
  $('#visore-apri-con').addEventListener('click', (evento) => {
    const f = foto[indiceVisore];
    if (f) apriMenuProgrammi(evento.currentTarget, f);
  });

  $('#visore-chiudi').addEventListener('click', chiudiVisore);
  $('#visore-precedente').addEventListener('click', () => spostaVisore(-1));
  $('#visore-successiva').addEventListener('click', () => spostaVisore(1));
  $('#visore').addEventListener('click', (evento) => {
    if (evento.target.classList.contains('visore-scena')) chiudiVisore();
  });

  $('#visore-categoria').addEventListener('change', async () => {
    const f = foto[indiceVisore];
    if (!f) return;
    const valore = $('#visore-categoria').value;
    const categoriaId = valore === '' ? null : Number(valore);
    try {
      await api('/api/foto/categoria', { method: 'PUT', body: { ids: [f.id], categoria_id: categoriaId } });
      f.categoria_id = categoriaId;
      if (filtro.categoria !== null) ricaricaAllaChiusura = true;
      await aggiornaStato();
    } catch (errore) {
      $('#visore-categoria').value = f.categoria_id === null ? '' : String(f.categoria_id);
      alert(errore.message);
    }
  });

  document.addEventListener('keydown', (evento) => {
    if (evento.key === 'Escape' && menuAperto()) {
      chiudiMenu();
      return;
    }
    if (indiceVisore < 0) {
      // Esc fuori dal visore annulla la selezione, come in Esplora file.
      if (evento.key === 'Escape' && selezionati.size > 0 && !document.querySelector('dialog[open]')) {
        selezionati.clear();
        aggiornaSelezione();
      }
      return;
    }
    if (evento.target.tagName === 'SELECT') return;
    if (evento.key === 'Escape') chiudiVisore();
    else if (evento.key === 'ArrowLeft') spostaVisore(-1);
    else if (evento.key === 'ArrowRight') spostaVisore(1);
    else if (evento.key === 'Delete') eliminaDalVisore();
    else if (evento.key.toLowerCase() === 'p' && !evento.ctrlKey && !evento.metaKey && !evento.altKey) {
      preferitaDalVisore();
    }
  });

  // --- Finestra: cartelle ---------------------------------------------------

  function dataBreve(iso) {
    if (!iso) return 'mai';
    const data = new Date(iso);
    return data.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
  }

  function disegnaGestioneCartelle() {
    const elenco = $('#elenco-gestione-cartelle');
    if (cartelle.length === 0) {
      const voce = document.createElement('li');
      voce.className = 'nota';
      voce.textContent = 'Nessuna cartella ancora.';
      elenco.replaceChildren(voce);
      return;
    }
    elenco.replaceChildren(
      ...cartelle.map((c) => {
        const voce = document.createElement('li');
        const testo = document.createElement('span');
        testo.className = 'testo-voce';
        const percorso = document.createElement('strong');
        percorso.textContent = c.percorso;
        const info = document.createElement('small');
        const copie = c.doppioni > 0 ? ` (${c.doppioni} copie identiche nascoste)` : '';
        info.textContent = `${c.totale} foto${copie} · ultimo aggiornamento: ${dataBreve(c.ultima_scansione)}`;
        testo.append(percorso, info);

        const aggiorna = document.createElement('button');
        aggiorna.type = 'button';
        aggiorna.className = 'verde';
        aggiorna.textContent = 'Aggiorna';
        aggiorna.title = 'Cerca foto nuove, modificate o cancellate';
        aggiorna.addEventListener('click', () => avviaScansione(c.id));

        const rimuovi = document.createElement('button');
        rimuovi.type = 'button';
        rimuovi.className = 'pericolo';
        rimuovi.textContent = 'Rimuovi';
        rimuovi.addEventListener('click', async () => {
          const conferma = confirm(
            `Togliere dal catalogo ${c.percorso}?\n\n` +
              'Le foto sul disco non vengono toccate, ma si perdono le categorie e gli anni assegnati a mano.'
          );
          if (!conferma) return;
          try {
            await api(`/api/cartelle/${c.id}`, { method: 'DELETE' });
            await aggiornaStato();
            ricarica();
          } catch (errore) {
            mostraErrore($('#errore-cartelle'), errore.message);
          }
        });

        voce.append(testo, aggiorna, rimuovi);
        return voce;
      })
    );
  }

  async function avviaScansione(cartellaId) {
    nascondiErrore($('#errore-cartelle'));
    try {
      await api('/api/scansione', { method: 'POST', body: cartellaId ? { cartella_id: cartellaId } : {} });
      await aggiornaStato();
    } catch (errore) {
      mostraErrore($('#errore-cartelle'), errore.message);
    }
  }

  $('#apri-cartelle').addEventListener('click', () => {
    nascondiErrore($('#errore-cartelle'));
    $('#finestra-cartelle').showModal();
    disegnaGestioneCartelle();
  });

  $('#riscansiona-tutte').addEventListener('click', () => avviaScansione(null));

  $('#aggiungi-cartella').addEventListener('click', async () => {
    nascondiErrore($('#errore-cartelle'));
    const percorso = $('#percorso-cartella').value.trim();
    if (!percorso) {
      mostraErrore($('#errore-cartelle'), 'Scrivere il percorso o sceglierlo con «Sfoglia…».');
      return;
    }
    try {
      await api('/api/cartelle', { method: 'POST', body: { percorso } });
      $('#percorso-cartella').value = '';
      $('#navigatore').classList.add('nascosto');
      await aggiornaStato();
      disegnaGestioneCartelle();
    } catch (errore) {
      mostraErrore($('#errore-cartelle'), errore.message);
    }
  });

  // Navigatore delle cartelle: il server elenca le sottocartelle, la pagina
  // ci si muove dentro finche' l'utente sceglie quella giusta.
  let percorsoNavigatore = null;
  let genitoreNavigatore = null;

  const ICONE_NAVIGATORE = { disco: '💽', rete: '🌐', cartella: '📁' };

  async function naviga(percorso) {
    nascondiErrore($('#errore-cartelle'));
    try {
      const parametri = new URLSearchParams();
      if (percorso) parametri.set('percorso', percorso);
      const dati = await api('/api/sfoglia?' + parametri);
      percorsoNavigatore = dati.percorso;
      genitoreNavigatore = dati.genitore;

      $('#navigatore-percorso').textContent = dati.percorso || 'Unità disponibili';
      $('#navigatore-su').disabled = dati.genitore === null;
      $('#navigatore-scegli').disabled = !dati.percorso;

      $('#navigatore-scorciatoie').replaceChildren(
        ...dati.scorciatoie.map((s) => {
          const pulsante = document.createElement('button');
          pulsante.type = 'button';
          pulsante.textContent = s.nome;
          pulsante.title = s.percorso;
          pulsante.addEventListener('click', () => naviga(s.percorso));
          return pulsante;
        })
      );

      const elenco = $('#navigatore-elenco');
      if (dati.cartelle.length === 0) {
        const voce = document.createElement('li');
        voce.className = 'nota';
        voce.textContent = 'Nessuna sottocartella.';
        elenco.replaceChildren(voce);
      } else {
        elenco.replaceChildren(
          ...dati.cartelle.map((c) => {
            const voce = document.createElement('li');
            const pulsante = document.createElement('button');
            pulsante.type = 'button';
            pulsante.textContent = (ICONE_NAVIGATORE[c.tipo] || '📁') + ' ' + c.nome;
            if (c.dettaglio) {
              const dettaglio = document.createElement('small');
              dettaglio.textContent = c.dettaglio;
              pulsante.appendChild(dettaglio);
            }
            pulsante.addEventListener('click', () => naviga(c.percorso));
            voce.appendChild(pulsante);
            return voce;
          })
        );
      }
      $('#navigatore').classList.remove('nascosto');
    } catch (errore) {
      mostraErrore($('#errore-cartelle'), errore.message);
    }
  }

  $('#sfoglia-cartella').addEventListener('click', () => naviga($('#percorso-cartella').value.trim() || null));
  $('#navigatore-su').addEventListener('click', () => naviga(genitoreNavigatore || null));
  $('#navigatore-scegli').addEventListener('click', () => {
    if (!percorsoNavigatore) return;
    $('#percorso-cartella').value = percorsoNavigatore;
    $('#navigatore').classList.add('nascosto');
  });

  // --- Finestra: categorie --------------------------------------------------

  function disegnaGestioneCategorie() {
    const elenco = $('#elenco-gestione-categorie');
    if (categorie.length === 0) {
      const voce = document.createElement('li');
      voce.className = 'nota';
      voce.textContent = 'Nessuna categoria ancora: creane una qui sotto, per esempio «Vacanze» o «Famiglia».';
      elenco.replaceChildren(voce);
      return;
    }
    elenco.replaceChildren(
      ...categorie.map((c) => {
        const voce = document.createElement('li');
        const campo = document.createElement('input');
        campo.type = 'text';
        campo.maxLength = 60;
        campo.value = c.nome;
        const quante = document.createElement('small');
        quante.textContent = `${c.totale} foto`;

        const salva = document.createElement('button');
        salva.type = 'button';
        salva.className = 'viola';
        salva.textContent = 'Rinomina';
        salva.addEventListener('click', () =>
          operazioneCategoria(() => api(`/api/categorie/${c.id}`, { method: 'PUT', body: { nome: campo.value } }))
        );

        const elimina = document.createElement('button');
        elimina.type = 'button';
        elimina.className = 'pericolo';
        elimina.textContent = 'Elimina';
        elimina.addEventListener('click', () => {
          if (!confirm(`Eliminare la categoria «${c.nome}»? Le sue ${c.totale} foto resteranno senza categoria.`)) return;
          operazioneCategoria(() => api(`/api/categorie/${c.id}`, { method: 'DELETE' }));
        });

        voce.append(campo, quante, salva, elimina);
        return voce;
      })
    );
  }

  async function operazioneCategoria(operazione) {
    nascondiErrore($('#errore-categorie'));
    try {
      await operazione();
      const { filtroCambiato } = await aggiornaStato();
      disegnaGestioneCategorie();
      descriviRisultati();
      if (filtroCambiato) ricarica();
    } catch (errore) {
      mostraErrore($('#errore-categorie'), errore.message);
    }
  }

  $('#apri-categorie').addEventListener('click', () => {
    nascondiErrore($('#errore-categorie'));
    disegnaGestioneCategorie();
    $('#finestra-categorie').showModal();
  });

  $('#aggiungi-categoria').addEventListener('click', async () => {
    const campo = $('#nome-categoria');
    await operazioneCategoria(() => api('/api/categorie', { method: 'POST', body: { nome: campo.value } }));
    if ($('#errore-categorie').classList.contains('nascosto')) campo.value = '';
  });

  $('#nome-categoria').addEventListener('keydown', (evento) => {
    if (evento.key === 'Enter') $('#aggiungi-categoria').click();
  });

  for (const pulsante of document.querySelectorAll('.chiudi-finestra')) {
    pulsante.addEventListener('click', () => pulsante.closest('dialog').close());
  }

  // --- Filtri in alto e avvio -----------------------------------------------

  $('#filtro-preferite').addEventListener('click', () => commuta('preferite', true));

  $('#filtro-tutte').addEventListener('click', () => {
    filtro.preferite = null;
    filtro.anno = null;
    filtro.categoria = null;
    filtro.fotocamera = null;
    filtro.cartella = null;
    ricarica();
    aggiornaStato().catch(console.error);
  });

  let attesaRicerca = null;
  $('#cerca').addEventListener('input', () => {
    clearTimeout(attesaRicerca);
    attesaRicerca = setTimeout(() => {
      filtro.cerca = $('#cerca').value.trim();
      ricarica();
    }, 300);
  });

  $('#ordine').addEventListener('change', () => {
    filtro.ordine = $('#ordine').value;
    ricarica();
  });

  new IntersectionObserver(
    (voci) => {
      if (voci.some((v) => v.isIntersecting) && ciSonoAltre()) caricaAltre().catch(console.error);
    },
    { rootMargin: '800px' }
  ).observe($('#sentinella'));

  aggiornaStato()
    .then(() => {
      ricarica();
      if (cartelle.length === 0) $('#apri-cartelle').click();
    })
    .catch((errore) => mostraVuoto('Impossibile contattare il programma: ' + errore.message));
})();
