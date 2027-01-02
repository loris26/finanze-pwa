# Finanze Silos PWA

Progressive Web App **mobile-first, dark mode e a costo zero** per monitorare dinamicamente le tue finanze personali su **4 silos**:

1. **BBVA** — Conto personale hub (stipendio, interessi, cashback, giroconti verso Revolut e PAC).
2. **Revolut** — Conto cointestato 50/50 (switch globale **`50% Mio` / `100% Coppia`**).
3. **PAC / Conto Titoli** — **Solo capitale versato** (`pac_capitale_iniziale` + versamenti da BBVA). Nessun calcolo di rendimenti, prezzi di mercato o interessi composti.
4. **Contanti** — `contanti_iniziali` + prelievi ATM rilevati automaticamente + entrate/uscite manuali inserite dall'app.

L'app parte subito in **Modalità Demo** (dati fittizi e anonimizzati) così puoi esplorarla prima ancora di collegare Google Sheets e Google Drive.

---

## Architettura (Zero Costi)

- **Frontend:** HTML/CSS/JS modulare statico (deploy diretto da `main` su **GitHub Pages**), icone PNG reali per iOS/Android, Service Worker che mette in cache **solo** gli asset statici (mai le chiamate a `script.google.com`).
- **Database:** **Google Sheets** con 5 fogli creati automaticamente da `setupSheets()`:
  - `Transazioni`
  - `Regole`
  - `Spese_Future`
  - `Report_AI`
  - `Config`
- **Backend & AI:** **Google Apps Script** ([`backend/Code.gs`](backend/Code.gs)) collegato allo Spreadsheet, con lettura file da **Google Drive**, conversione temporanea `.xlsx` → Google Sheets tramite **Drive API** (cestinata subito in un blocco `finally`), deduplicazione deterministica **SHA-256**, categorizzazione ibrida (dizionario regole + batch **Gemini API** a chunk) e resoconto settimanale **AI Coach**.
- **Privacy & Sicurezza:** nessun file bancario (`.xlsx`, `.xls`, `.csv`), chiave API o parametro personale è salvato nel repository GitHub. Tutti i segreti risiedono esclusivamente nelle **Script Properties** di Apps Script.

---

## Setup Passo-Passo

### 1. Creare il Google Sheet e incollare il backend
1. Crea un nuovo foglio Google vuoto (es. `Finanze Silos DB`).
2. Apri **Estensioni → Apps Script**.
3. Rinomina il file predefinito (o sostituiscine il contenuto) copiando tutto il codice di `backend/Code.gs`.
4. Salva con `Ctrl+S` / `Cmd+S`.

### 2. Attivare il servizio avanzato Drive API
Necessario per convertire temporaneamente gli `.xlsx` di BBVA in Google Sheets durante la lettura:
1. Nel menu laterale sinistro dell'editor Apps Script, clicca **`+`** accanto a **Servizi**.
2. Seleziona **Drive API** (consigliata versione **v3**; lo script include fallback automatico anche per **v2**).
3. Clicca **Aggiungi**.

### 3. Eseguire `setupSheets()`
1. Nella barra superiore dell'editor Apps Script, seleziona la funzione **`setupSheets`** dal menu a tendina.
2. Clicca **Esegui**.
3. Concedi le autorizzazioni richieste (Google ti mostrerà l'avviso "App non verificata" perché è uno script personale: clicca *Avanzate → Vai a...*).
4. Controlla il Google Sheet: troverai i 5 fogli già formattati (`Transazioni`, `Regole`, `Spese_Future`, `Report_AI`, `Config`).

### 4. Configurare le Script Properties
In Apps Script vai su **Impostazioni progetto** (icona ⚙️ a sinistra) → scorri fino a **Proprietà script** → clicca **Aggiungi proprietà script** e inserisci tutte le chiavi seguenti:

| Chiave | Obbligatoria | Esempio (fittizio) | Descrizione |
| --- | :---: | --- | --- |
| `APP_TOKEN` | Sì | `una-stringa-casuale-lunga-32-caratteri` | Token segreto richiesto in ogni chiamata `POST` dalla PWA |
| `DRIVE_FOLDER_ID` | Sì | `1AbCdEfGhIjKlMnOpQrStUvWxYz` | ID della cartella Drive principale in cui carichi i file bancari (la parte dopo `/folders/` nell'URL) |
| `GEMINI_API_KEY` | Consigliata | `AIza...` | Chiave Google AI Studio per auto-categorizzazione e report settimanale |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Modello Gemini (default `gemini-2.5-flash`) |
| `GEMINI_ENABLE_SEARCH` | No | `true` | Abilita **Google Search Grounding** su Gemini durante la categorizzazione per identificare esercenti locali sconosciuti (`false` per disattivarlo) |
| `USER_CARD_LAST4` | Consigliata | `1234` | Ultime 4 cifre della tua carta personale usata per ricaricare Revolut |
| `PARTNER_CARD_LAST4` | Consigliata | `5678` | Ultime 4 cifre della carta della tua partner usata per ricaricare Revolut |
| `USER_NAME_MATCH` | Consigliata | `MARIO ROSSI` | Testo (o più testi separati da virgola) per riconoscere i tuoi bonifici/ricariche verso Revolut |
| `PARTNER_NAME_MATCH` | Consigliata | `ANNA BIANCHI` | Testo (o più testi separati da virgola) per riconoscere i versamenti della tua partner su Revolut |
| `RENT_MATCH` | Opzionale | `LOCATORE CASA, AFFITTO` | Parole chiave (separate da virgola) per classificare automaticamente l'affitto nella categoria **`Casa`** ed escluderlo dagli alert |

> **Come organizzare la cartella Drive:** puoi caricare i file direttamente nella cartella `DRIVE_FOLDER_ID` oppure in sottocartelle dedicate (es. `bbva/`, `revolut/` e `Trade republic/`). Lo script riconosce automaticamente i file `.xlsx`/`.xls` di **BBVA**, `.csv` di **Revolut** e `.csv` di **Trade Republic** (`Esportazione operazioni.csv`, importando **solo** i versamenti/prelievi di capitale con deduplica automatica rispetto ai bonifici BBVA e ignorando interessi, dividendi e ordini di trading). Dopo l'importazione riuscita, i file originali vengono spostati nella sottocartella **`Archivio`** (creandola se non esiste).

### 5. Pubblicare la Web App
1. In Apps Script clicca **Esegui deployment → Nuovo deployment**.
2. Come tipo scegli **Applicazione web**.
3. Imposta:
   - **Esegui come:** `Io` (il tuo account Google)
   - **Chi ha accesso:** `Chiunque` *(la sicurezza è garantita dalla validazione costante di `APP_TOKEN` su ogni chiamata `POST`)*
4. Clicca **Esegui deployment** e copia l'**URL della Web App** che termina in `/exec`.

> **Importante:** ogni volta che aggiorni `backend/Code.gs`, salva e fai **Esegui il deployment → Gestisci deployment → Modifica (✏️) → Versione: Nuova versione → Esegui deployment** per aggiornare l'URL attivo (altrimenti la PWA mostrerà un banner giallo di avviso).

#### Deploy automatico su Apps Script (GitHub Actions + `clasp`)
Il repository include il workflow [`.github/workflows/deploy-apps-script.yml`](.github/workflows/deploy-apps-script.yml) e il manifest [`backend/appsscript.json`](backend/appsscript.json) per sincronizzare e ridistribuire automaticamente `backend/Code.gs` a ogni push su `main` (senza cambiare l'URL `/exec`). Configurazione **una tantum**:
1. Attiva **Google Apps Script API** da [script.google.com/home/usersettings](https://script.google.com/home/usersettings).
2. Sul tuo PC (con Node.js installato), esegui `npx @google/clasp@3 login` e autorizza il tuo account Google: verrà creato il file `~/.clasprc.json`.
3. In GitHub vai su **Settings → Secrets and variables → Actions → New repository secret** e aggiungi:
   - **`CLASPRC_JSON`**: l'intero contenuto JSON del file `~/.clasprc.json`.
   - **`APPS_SCRIPT_ID`**: l'ID script visibile in Apps Script → **Impostazioni progetto → ID script**.
   - **`APPS_SCRIPT_DEPLOYMENT_ID`**: l'ID del deployment attivo visibile in Apps Script → **Gestisci deployment → ID deployment** (è la stringa tra `/macros/s/` e `/exec` nel tuo URL Web App).
4. Per lanciare subito un primo allineamento manuale vai nella scheda **Actions → Deploy Apps Script → Run workflow**.
> **Nota:** `clasp push --force` sostituisce i file su Apps Script con quelli della cartella `backend/` del repository: fai quindi tutte le modifiche al codice su GitHub/in locale, non direttamente nell'editor web di Apps Script.

### 6. Attivare GitHub Pages
1. Apri il repository su GitHub → **Settings → Pages**.
2. In **Build and deployment → Source**, seleziona **Deploy from a branch**.
3. Scegli branch **`main`** e cartella **`/ (root)`**, poi clicca **Save**.
4. Dopo ~1 minuto l'app sarà raggiungibile all'indirizzo `https://<tuo-utente>.github.io/<nome-repo>/`.

### 7. Collegare la PWA e installarla su smartphone
- **Installazione su iPhone (Safari):** apri l'URL di GitHub Pages → icona **Condividi** → **Aggiungi alla schermata Home**.
- **Installazione su Android (Chrome):** apri l'URL → menu `⋮` → **Installa app** / **Aggiungi a schermata Home**.
- **Collegamento Live:** apri la PWA → clicca l'icona **⚙️** in alto a destra → scegli **Live (Apps Script)** → incolla **URL Web App** e **App Token** → premi **Testa connessione** → **Salva impostazioni**. *(Al primo passaggio da Demo a Live i saldi iniziali vengono letti dal Google Sheet Live senza sovrascriverli; puoi poi modificarli riaprendo ⚙️.)*

---

## Novità v2.7.0
- **5° silos `Webank` (terzo conto personale):** supporta l'importazione automatica dei file Excel Webank (`movimentiConto.xlsx` nella sottocartella `webank/`), con classificazione automatica dei giroconti `BBVA ↔ Webank` (zero doppi conteggi e riconciliazione incrociata), gestione `Regola_Webank` e inclusione in Patrimonio Netto, Liquidità, Dettaglio Conti, flussi mensili, grafici Sankey, report AI e chatbot.
- **Doppio formato BBVA:** il parser supporta sia il formato storico (`Parola chiave` + `Disponibile`) sia il nuovo formato (`Causale` + `Beneficiario` + importi con `EUR` senza colonna `Disponibile`), con deduplicazione cross-formato, mascheramento automatico degli IBAN e continuazione incrementale del saldo dall'ultima ancora valida.
- **UI responsiva a 5 silos:** griglia silos adattata a 5 colonne compatte anche su smartphone, card flussi e strip spese nette per conto aggiornate in layout 2×2 su schermi stretti.

## Novità v2.6.0

- **Rimborsi verificati esclusi da spese ed entrate + colori semantici:** i rimborsi esatti (stesso conto, esercente simile e importo corrispondente) vengono collegati automaticamente ed esclusi sia dalle spese sia dalle entrate; quelli parziali/ambigui (incluse coppie dello stesso esercente entro ±14 giorni) compaiono in *Sync → Verifica Rimborsi* per conferma manuale. Palette semantica aggiornata in tema scuro e chiaro (corallo/rosa per le uscite, viola per i rimborsi).
- **Prospetto Futuro dedicato:** spostato in una propria 5ª scheda (**`Prospetto`**) nella navigazione inferiore, con nuovo grafico ad area impilata (**Liquidità + PAC stimato**) lungo l'orizzonte selezionato.
- **Rendimento Trade Republic opzionale dal Patrimonio / silos PAC:** toccando il chip **Patrimonio** nell'header, la card KPI **Patrimonio Netto** o il silos **PAC / Titoli** si apre una modale per inserire il `%` attuale di Trade Republic e attivare/disattivare il flag `Applica questo rendimento` (senza doppio conteggio nel Prospetto Futuro).
- **Impostazioni essenziali:** visibile solo l'**App Token**; **URL Web App Backend** (precompilato e ripristinabile) e **Allinea saldo reale contanti** sono raccolti in sezioni richiudibili (`<details>`).
- **Sankey spese & drill-down con Indietro / swipe Android:** aggiunto il grafico **Sankey** (`Conto → Categorie`) in *Dove vanno i soldi*; toccando qualsiasi categoria (barre, ciambella o Sankey) si passa ad *Analisi → Dettaglio Conti* filtrato con barra **`← Torna a Silos`**, supporto tasto Indietro (`popstate`) e swipe orizzontale Android.
- **Bilancio Coppia Revolut solo mese corrente:** la card mostra esclusivamente i versamenti del mese in corso (non l'intero anno/periodo).
- **Dettaglio Conti minimal:** icona calendario compatta per aprire/chiudere il drawer filtri, strip di chip attivi, sotto-schede **`Categorie` | `Top spese` | `Movimenti`** e selettore **`5 | 10 | 20 | Tutte`** con badge classifica per le spese più alte (cap alzato a 500 movimenti per *Tutte* e 5.000 per singola categoria).
- **Chat AI con query in tempo reale:** Gemini può interrogare tutto lo storico tramite *function calling* (`query_transactions`, `aggregate_by`, `get_cashflow_summary`, `query_future_and_budget`) con badge `🔍 N query`, fallback automatico single-shot, mascheramento IBAN, cronologia salvata in locale e tasto **`Pulisci`**.
- **Rinomina / Elimina qualsiasi categoria di spesa:** in *Sync → Regole & Categorie* (scheda **Categorie**) puoi rinominare o eliminare anche le categorie standard (tranne `Altro`, protetta), aggiornando automaticamente `Transazioni`, `Regole` e budget mensili in `Spese_Future`.
- **Service Worker `v11` e cache backend `v26`.**

---

## Novità v2.5.0

- **Budget Mese Corrente:** confronto live tra speso del mese e budget mensili per categoria confermati in *Cash & Future*, con tacca verticale di ritmo sul giorno corrente, stato (`ok` / `warn` / `over`), residuo giornaliero consigliato, spese fuori budget e click diretto per aprire i movimenti del mese in *Dettaglio Conti*.
- **Evoluzione Patrimonio Netto:** grafico ad area impilata mese per mese (**Liquidità + PAC versato**) con pillola variazione `€ (%)` nel periodo e supporto *Privacy Mode* / tema chiaro-scuro.
- **Bilancio Coppia 50/50 · Revolut:** riepilogo affiancato dei tuoi versamenti e di quelli della partner sul conto cointestato, barra di ripartizione percentuale, differenza e conguaglio diretto per pareggiare.
- **Dettaglio Conti modificabile:** selettore categoria inline sui movimenti (escluse le commissioni ATM) per riclassificare al volo o salvare una regola permanente senza passare da *Sync*.
- **Modifica / Elimina movimenti Contanti:** pulsanti **`Mod`** ed **`✕`** sulla lista degli ultimi movimenti contanti (protetto lato backend: modificabili solo righe del conto `Contanti`).
- **Gestisci Regole & Categorie personalizzate:** modale dedicata in *Sync* per creare, filtrare, cercare ed eliminare regole regex e aggiungere/rimuovere categorie personalizzate (con riassegnazione automatica su `Altro`).
- **Apertura istantanea, Offline & Concorrenza sicura:** cache locale del dashboard Live (senza mai salvare `APP_TOKEN`), caching ECharts/font nel Service Worker (`v10`), tasto refresh manuale in header, **`CacheService`** a chunk e **`LockService`** su tutte le scritture in `backend/Code.gs`.

---

## Novità v2.1

- **Dettaglio Conti con calendario custom:** selettore rapido (`3G`, `7G`, `1M`, `3M`, `6M`, `12M`, `Tutto`), pulsanti anno dinamici, calendario `Da` / `A`, filtro categoria e confronto immediato **Spese nette per conto** (`BBVA` · `Revolut` · `Contanti`).
- **Trend in Dettaglio Conti:** grafici `Trend Spese` (totale o singola categoria), `Trend Entrate` (incl. partner in `100% Coppia`) e `Trend Saldo` giornaliero, con toggle **`Barre` / `Linea`**, granularità automatica (giorno ≤ 45 gg, settimana ≤ 130 gg, mese oltre) e linea della media.
- **Drill-down categorie:** tocca una categoria per vedere il suo trend e **tutti** i movimenti di quella categoria nel periodo e conto selezionati (`✕ Tutte le categorie` per tornare alla vista completa).
- **Esploratore Entrate:** vista dedicata in *Silos & Flussi* con filtri `Tutte`, `Solo Stipendio`, `Escludi Stipendio`, `Extra & Interessi`, `Partner` (in modalità `100% Coppia`) e `Rimborsi`.
- **100% Coppia con versamenti Partner:** in modalità `100% Coppia`, i versamenti `Entrata_Partner` rilevati automaticamente su Revolut vengono inclusi nelle entrate, nel **Savings Rate (Coppia)** e nel **Prospetto Futuro** (nessun dato manuale da inserire).
- **18 categorie dettagliate (`Casa` unificata, `Regali` e `Altro` separati):** `Casa` raggruppa affitto, bollette e manutenzione; **`Regali`** raccoglie solo regali effettivi (fiori, gioiellerie, gift card, beneficenza), mentre **`Altro`** resta solo per voci non identificabili. L'AI usa **Google Search Grounding** (con fallback automatico) e fornisce `median_eur`/`count` per ridurre al minimo `Altro`. In **Sync** trovi **Ricategorizza storico (18 cat.)** e **Migliora “Altro” con Google Search**.
- **Report Mensile & Alert Tendenza 6–12M:** oltre al report settimanale, la scheda AI Coach include il **Report Mensile** (anche automatico al sync per l'ultimo mese completo) e gli alert mensili/strutturali sulle categorie in aumento o in calo su 6 e 12 mesi.
- **Prospetto Futuro personalizzabile:** quota mensile PAC salvata (default `200€`), override stipendio/entrate, **rendimento attuale % manuale da Trade Republic**, rendimento annuo atteso e selettore **Media PAC storica** (`3M`, `6M`, `12M`, `Tutto`, singoli anni) con tasto **Usa media**.
- **Spese Future & Stime visibili:** nella scheda **Cash & Future** (e tramite il pulsante rapido nel Prospetto Futuro) vedi le spese confermate e le **Stime da confermare** (affitto, bollette, assicurazioni annuali).
- **Soppressione falsi alert:** le spese ricorrenti rilevate (es. affitto mensile) e la categoria `Casa` non generano alert `"Spesa elevata"`.
- **Stime spese future & verifica automatica:** rileva ricorrenze storiche (`mensile`/`bimestrale`/`annuale`), permette di confermarle o scartarle nella scheda *Stime da confermare* e durante il sync verifica se si sono verificate (aggiornando la data o rimuovendo stime mancate).
- **Categorizzazione AI con barra 0–100% e proposte categorie:** esecuzione automatica a chunk con barra di avanzamento live, scrittura batch veloce su Sheets e proposte di nuove categorie da approvare/rifiutare manualmente.
- **Prospetto Futuro esteso:** anno obiettivo libero (es. `2037`) e campo opzionale **rendimento annuo atteso PAC (%)** (accetta anche valori negativi; `0%` = solo capitale versato), con formula esplicita del flusso liquido mensile.
- **Chat AI & barra token:** scheda *Chat AI* in *Analisi* (RAG compatto sui tuoi dati aggregati e movimenti filtrati) e barra fissa in basso con i **token Gemini consumati** divisi tra categorizzazione, chat e report.

---

## Primo Sync Domenicale e Verifica

1. Carica i file scaricati dalle banche nella cartella Google Drive (es. `bbva/`, `revolut/` e `Trade republic/`).
2. Nella scheda **Sync**, premi **`Sincronizza da Drive`**.
3. Controlla il riepilogo:
   - File processati (spostati in `Archivio`)
   - Nuovi movimenti importati e duplicati saltati
   - Righe `OPERAZIONE ANNULLATA` di Revolut scartate automaticamente e righe trading/interessi Trade Republic ignorate
   - Movimenti categorizzati da AI, spese future verificate e stato del report settimanale
4. Per allineare i contanti al portafoglio reale senza ricostruire ogni vecchia spesa, usa **`Allinea saldo reale contanti`** nella scheda **Quick-Add**.
5. Se dopo il primo import corposo dovessero restare voci in attesa di AI, premi **`Categorizza residui AI`**: l'app avanzerà automaticamente chunk dopo chunk aggiornando la barra **0–100%** (con pulsante **Ferma** per interrompere in sicurezza).
6. Controlla eventuali **Proposte nuove categorie AI** in cima alla scheda Sync e il filtro **`Solo Verifica`** in **Revisione Rapida Categorie**: cambiando la categoria di un movimento (incluso `Versamento PAC`, `Giroconto Revolut` o `Casa`), l'app ti propone di salvare una **regola permanente** nel foglio `Regole` così le domeniche successive saranno automatiche.

---

## Come cambiare `GEMINI_MODEL`

Per aggiornare il modello Gemini (ad esempio quando esce una nuova versione stabile):
1. Apri Apps Script → **Impostazioni progetto → Proprietà script**.
2. Modifica il valore di `GEMINI_MODEL` (es. `gemini-2.5-flash` oppure `gemini-2.5-pro`) e salva.
3. Non serve ridistribuire la Web App: la nuova proprietà è letta subito alla successiva esecuzione.
