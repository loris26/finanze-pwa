# Finanze Silos PWA

Progressive Web App **mobile-first, responsive (desktop & smartphone), a costo zero** per monitorare e pianificare le finanze personali e di coppia su **5 silos finanziari**, con sincronizzazione automatica da **Google Drive**, acquisizione in tempo reale da **notifiche push Android (MacroDroid)** e analisi/chat **Gemini AI**.

1. **BBVA** — **Fondo di Emergenza** (liquidità dedicata agli imprevisti, interessi, cashback, con copertura in mesi configurabile).
2. **Webank** — **Conto principale operativo** (accredito stipendio, spese personali, bonifici verso Revolut, BBVA e Conto Titoli senza doppi conteggi).
3. **Revolut** — Conto cointestato 50/50 (switch rapido in header tra **Modalità Personale** con quota Revolut 50% e **Modalità Coppia** con solo Revolut 100%, più pesi personalizzabili per singolo silos).
4. **Conto Titoli** — **Investimenti** (`pac_capitale_iniziale` + versamenti deduplicati, con opzione manuale per applicare il **rendimento accumulato %** senza doppi conteggi nel Prospetto Futuro).
5. **Contanti** — `contanti_iniziali` + prelievi ATM rilevati automaticamente (`|Importo_Lordo|`) + entrate/uscite manuali inserite dall'app e rettifica rapida al saldo reale.

L'app parte subito in **Modalità Demo** (14 mesi di dati fittizi e anonimizzati con simulazione locale completa di tutte le funzionalità) così puoi esplorarla prima ancora di collegare Google Sheets e Google Drive.

---

## Architettura (Zero Costi)

- **Frontend (PWA statica):** HTML, CSS e ES Modules JavaScript nativi senza framework/bundler (`index.html`, `styles.css`, `js/**`, `manifest.json`, `sw.js`), deploy automatico da `main` su **GitHub Pages**.
  - **Grafici:** Apache ECharts `5.5.1` (canvas) con supporto tema **Scuro / Chiaro / Auto**, **Modalità Privacy** (`•••• €`) e drill-down interattivi.
  - **Prestazioni & Offline:** Service Worker (`finanze-pwa-v32`) con strategia *network-first* (timeout 1,2s) per l'HTML e *stale-while-revalidate* per asset statici ed ECharts/font (non mette **mai** in cache chiamate a `script.google.com` o `generativelanguage.googleapis.com`). Cache locale della dashboard Live in `localStorage` (senza mai salvare `APP_TOKEN`) e cache LRU in memoria per apertura istantanea.
- **Database:** **Google Sheets** con 5 fogli creati automaticamente da `setupSheets()`:
  - `Transazioni` (15 colonne — ledger unificato di tutti i 5 silos)
  - `Regole` (6 colonne — regole regex default + personalizzate con override di categoria/tipo/destinazione)
  - `Spese_Future` (11 colonne — spese programmate, stime ricorrenti e budget di categoria)
  - `Report_AI` (8 colonne — report settimanali e mensili generati da Gemini)
  - `Config` (3 colonne — saldi iniziali, override, budget personalizzati, target fondo emergenza, spese fisse manuali/escluse, link rimborsi, forfait, log push, token AI)
- **Backend & AI:** **Google Apps Script** ([`backend/Code.gs`](backend/Code.gs), `v3.1.0`, runtime V8) collegato allo Spreadsheet, con:
  - Lettura file da **Google Drive** e conversione temporanea `.xlsx`/`.xls` → Google Sheets via **Drive API v3** (cestinata subito in `finally`).
  - Webhook `POST` per **notifiche push Android (MacroDroid)** con riconciliazione automatica al successivo sync Drive.
  - Deduplicazione deterministica **SHA-256** + cross-formato, mascheramento automatico degli IBAN, `CacheService` a chunk (85 KB/chunk) e `LockService` (25s) su tutte le scritture.
  - **Gemini API** (`gemini-2.5-flash` di default) con **Google Search Grounding** per categorizzazione a batch, proposte nuove categorie, report settimanali/mensili e **Chat AI con Function Calling** in tempo reale.
- **Privacy & Sicurezza:** il repository è pubblico; nessun file bancario (`.xlsx`, `.xls`, `.csv`), chiave API o dato personale è salvato su GitHub. I segreti applicativi risiedono nelle **Script Properties** di Apps Script e i segreti di deploy nei **GitHub Actions Secrets**.

---

## Funzionalità, Viste, Controlli e KPI

### Header Globale e Controlli Trasversali
- **Badge connessione e data saldo:** stato `Demo` / `Live` e data dell'ultimo movimento (`Saldo al …`).
- **Navigazione a 3 schede** (integrata nell'header su desktop, barra fissa inferiore su mobile): **`Panoramica`**, **`Prospetto`**, **`Contanti`**.
- **Selettore Modalità Personale / Coppia:**
  - **Modalità Personale** *(default ad ogni avvio)*: `BBVA 100%`, `Webank 100%`, `Revolut 50%`, `Conto Titoli 100%`, `Contanti 100%`.
  - **Modalità Coppia:** solo `Revolut 100%` (include versamenti partner e giroconti in entrata su Revolut).
  - Badge **`Custom`** quando personalizzi i pesi dei singoli silos.
- **Periodo Globale:** selettore rapido **`3M` · `6M` · `12M` · `Tutto`**.
- **Azioni rapide in header:** chip **Patrimonio** (desktop, apre la modale rendimento Conto Titoli), scorciatoia **Chat AI**, toggle **Tema** (Scuro / Chiaro / Auto), **Modalità Privacy** (offusca importi e grafici), **Aggiorna dati Live** (bypassa cache), e pulsante **Impostazioni & Sync** (con contatore elementi da revisionare/verificare).
- **Barra fissa consumo Token Gemini AI:** mostra in fondo allo schermo il totale cumulativo di token suddivisi per sorgente (`Cat · Chat · Report`).

---

### Vista 1: Panoramica

#### 1. Hero 5 Silos & Patrimonio
- **Switch `Liquido` (4 silos) / `Totale (+Titoli)` (5 silos)** con strip di riepilogo immediato.
- **Badge cliccabile `Rend. Titoli: X%`:** apre la modale **Rendimento attuale Conto Titoli** per impostare il rendimento accumulato `%` e scegliere se applicarlo al Patrimonio Netto e al Conto Titoli (con anteprima live di capitale versato, valore stimato e delta; zero doppio conteggio nel Prospetto Futuro).
- **Silos interattivi (long-press su mobile / click destro su desktop):** apre il mini-menu per includere o escludere (`100%` / `0%`) qualsiasi conto dalla vista Personale o cambiare la quota Revolut (`50%` / `100%` / `0%`). Quando attivo, compare la barra **`Filtro conti personalizzato`** con pulsante **`Ripristina default`**.

#### 1B. Asset Allocation, Fondo Emergenza (BBVA) & Cash Drag
- Disponibile in **Modalità Personale**: barra stacked a 3 segmenti (**Operativo** `Webank + 50% Revolut + Contanti`, **Fondo Emergenza** `BBVA`, **Investimenti** `Conto Titoli`) con `%` e `€`.
- **Target Fondo Emergenza configurabile** (`3M | 6M | 9M | 12M` di spese medie): mostra copertura attuale in mesi, barra di avanzamento e suggerimento operativo (quanto spostare da Webank verso BBVA per completare il fondo, oppure **Cash Drag** in `€` se la liquidità eccede il target ed è valutabile per il Conto Titoli).

#### 2. KPI Chiave (4 Indicatori)
1. **Ritmo Mese Corrente:** `%` speso sul budget mensile ibrido confrontato con il ritmo calendario (`%` del mese trascorso), stato cromatico (`ok` / `warn` / `over`), conteggio categorie oltre soglia, **Stima realistica di fine mese** (separa spese fisse/ricorrenti già uscite o attese dalle spese variabili proiettate) e residuo giornaliero (`€/g`).
2. **Savings Rate** *(o Savings Rate Coppia)*: percentuale di risparmio netto nel periodo globale selezionato, con dettaglio **Ordinario** (senza 13ª/14ª ed extra) e **Investito** (`Investment Rate`, quota entrate versata sul Conto Titoli).
3. **Autonomia / Runway:** mesi di autonomia della liquidità sulle spese medie del periodo + **Runway Essenziale** (*Solo fisse*, calcolato solo sui costi fissi mensili).
4. **Stipendio base · Extra anno:** separa automaticamente lo **stipendio mensile ordinario** (calcolato filtrando gli accrediti `≤ 1,25 × mediana`) dagli **Extra annuali** (13ª/14ª + interessi, cashback e regali dell'anno corrente).

#### 3. Allarmi Mese Corrente & Tendenze (incl. YoY / TTM)
- **Allarmi Mese Corrente (max 5):** segnala in tempo reale le categorie in stato `over` o `warn` rispetto al budget mensile ibrido; ogni allarme è cliccabile per aprire subito i movimenti della categoria.
- **Tendenze per Periodo & Confronto Anno su Anno (YoY / TTM):** confronta la spesa per categoria su finestre selezionabili (`15G`, `1M`, `3M`, `6M`, `1A` o date custom) e include il confronto **Anno su Anno (YoY)** e **Ultimi 12M vs 12M precedenti (TTM)** con indicatore di *Lifestyle Creep* (si attiva automaticamente appena presenti 2 anni di storico).

#### 4. Budget Mese Corrente (Ibrido) & Evoluzione Patrimonio
- **Budget Mese Corrente:** combina automaticamente 3 livelli di priorità (*media storica mesi completati* → *spese future mensili confermate* → *override personalizzati* per `50%`/`100%`), mostra tacca di ritmo calendario, **Stima chiusura mese**, spese fuori budget e l'editor **`Modifica budget`** (`Spalma`, `−10%`, `−5%`, `+5%`, `+10%`, `Reset a media auto`, `0 = escludi`).
- **Evoluzione Patrimonio:** grafico ad area impilata mese per mese (**Liquidità + Conto Titoli**) con pillola variazione `€ (%)` nel periodo.

#### 5. Analisi Spese, Flussi & Titoli (Card Unificata)
Include selettore periodo a mini-menu calendario (`15G`, `Questo mese`, `Lo scorso mese`, `30G`, `3M`, `6M`, `12M`, `Tutto`, singoli anni, date `Da`/`A`) e **6 modalità**:
- **Categorie di spesa (+ Trend mensile a linea & Ispettore Immediato affiancato):**
  - Filtri conto (`Tutti`, `BBVA`, `Webank`, `Revolut`, `Contanti`), grafico a linea mensile con media del periodo, 3 grafici categorie (`Ciambella`, `Barre`, `Sankey`).
  - **Ispettore Immediato (3 sotto-schede):**
    - **`Movimenti`:** **ricerca testuale diretta** (esercente, categoria, conto, data, importo), ordinamento `Data ↓` / `Importo ↓`, paginazione, cambio categoria via modale condiviso e toggle `+ Forfait`.
    - **`Top spese`:** classifica spese più alte (`5 | 10 | 20 | Tutte`).
    - **`Trend`:** `Spese vs Entrate`, `Spese`, `Entrate` o `Saldo` giornaliero (`Barre` / `Linea`).
- **Flussi tra conti:** riepilogo e grafici **`Barre`** / **`Sankey`** dei flussi tra conti.
- **Entrate:** filtri `Tutte`, `Solo Stipendio`, `Escludi Stipendio`, `Extra & Interessi`, `Partner`, `Rimborsi`, grafico a linea mensile ed elenco movimenti.
- **Conto Titoli:** riepilogo e grafico a barre mensili dei versamenti deduplicati con linea della media di periodo.
- **Entrate vs Spese:** grafico ad area sovrapposta entrate/spese, card **`Mesi in verde`** (`X / N` mesi chiusi in positivo vs in rosso) e striscia di pillole mensili **Surplus / Deficit** (`+€` verde / `−€` rosso).
- **Costi Fissi:** vista dedicata *Spese Fisse & Abbonamenti* (sia **Personale** che **Coppia**): raccoglie automaticamente le spese ricorrenti + consente aggiunta/rimozione manuale e occultamento di voci auto; mostra **Impegnati/mese**, **% Reddito impegnato (Commit Ratio)**, **Reddito libero/mese** e **Alert aumenti** (`↑ +X%`) quando una spesa ricorrente rincara rispetto alla media storica.

#### 6. AI Coach & Chat + Bilancio Coppia 50/50
- **AI Coach & Chat:**
  - **`Settimanale`** e **`Mensile`:** consultazione storica dei report generati da Gemini (riepilogo, consigli pratici, alert AI).
  - **`Chat AI`:** assistente finanziario con prompt rapidi, cronologia locale (ultimi 30 messaggi), pulsante `Pulisci` e **Function Calling** in tempo reale su 4 strumenti (`query_transactions`, `aggregate_by`, `get_cashflow_summary`, `query_future_and_budget`), con mascheramento IBAN e fallback automatico single-shot.
- **Bilancio Coppia 50/50 · Revolut** *(chiuso di default)*: confronta i tuoi versamenti e quelli della partner sul conto cointestato nel **mese corrente**, mostra la barra percentuale, la differenza e il **conguaglio diretto** per pareggiare (`|diff| / 2`). Permette di **spostare eventuali anticipi di fine mese al mese successivo**.

---

### Vista 2: Prospetto Futuro & Spese Programmate

- **Simulatore Prospetto Futuro** *(disponibile in Modalità Personale; in Modalità Coppia mostra un avviso con pulsante `Passa a Personale` lasciando comunque modificabili le spese previste)*:
  - **Orizzonte:** **`6M` · `12M` · `24M` · `36M`** oppure **Anno obiettivo** libero (`2027–2075`).
  - **Parametri personalizzabili e salvabili:** `Stipendio base (€/mese)`, `Altre entrate (€/mese)`, `Spese mensili medie (€/mese)`, `PAC mensile (€)` (default `200€`), `Rendimento attuale TR (%)`, `Rendimento annuo atteso (%)` (anche negativo; `0%` = solo capitale versato).
  - **Media PAC storica:** selettore (`3M`, `6M`, `12M`, `Tutto`, singoli anni) con pulsante **`Usa media`**.
  - **Output:** card riepilogative di liquidità stimata, PAC stimato (capitale + rendimento composto mensile), patrimonio futuro, **grafico ad area impilata** (`Liquidità + PAC stimato`) e formula esplicita del flusso liquido mensile.
- **Spese Future & Budget Stime:**
  - Form per aggiungere/modificare spese programmate con **Titolo**, **Importo**, **Data prevista**, **Ricorrenza** (`Singola`, `Mensile`, `Bimestrale`, `Annuale`), **Tipo spesa** (`Personale 100%` o `Coppia · Revolut 50%/100%`) e **Note**.
  - 3 sotto-schede: **`Confermate`**, **`Stime da confermare`** (rilevate automaticamente dalle ricorrenze storiche o mediane di categoria, confermabili o scartabili), **`Storico verificate`**.
  - Pulsante **`Verifica scadute`:** riconcilia le spese programmate con i movimenti bancari reali (avanza le ricorrenti, archivia le singole avvenute). Le stime ricorrenti mensili/bimestrali già incluse nella media storica non vengono conteggiate due volte nel Prospetto.

---

### Vista 3: Contanti

- **Quick-Add Contanti:** registrazione rapida di **`Spesa (−)`** o **`Entrata (+)`** con importo, data, categoria, nota e pillola del saldo portafoglio attuale.
- **Ultimi movimenti contanti:** lista dedicata con pulsanti di **modifica** ed **eliminazione** inline (protetto lato backend: modificabili/eliminabili solo i movimenti del conto `Contanti`).

---

### Modale Impostazioni & Sync

#### Scheda 1 — Sync & Revisione
- **Sincronizzazione Google Drive (`Sincronizza da Drive`):**
  - Scansiona la cartella Drive e le sottocartelle (`bbva/`, `webank/`, `revolut/`, `Trade republic/`), ignorando `Archivio`.
  - Supporta: **BBVA** `.xlsx`/`.xls` (sia formato storico con `Disponibile` sia nuovo formato `Causale`/`Beneficiario`, con deduplica cross-formato e backfill del saldo), **Webank** `.xlsx`/`.xls` (`movimentiConto.xlsx`, scarta stati annullati/prenotati, auto-riconcilia giroconti `BBVA ↔ Webank`), **Revolut** `.csv` (solo stato `COMPLETATO`), **Trade Republic** `.csv` (solo versamenti/prelievi di capitale, ignorando trading/interessi/dividendi).
  - Sposta i file importati in **`Archivio`**, riconcilia le notifiche push provvisorie, esegue fino a 3 chunk AI, verifica le spese future e aggiorna automaticamente report settimanale e mensile.
- **Categorizzazione AI & Report:**
  - **`Categorizza residui AI`** con barra di avanzamento **0–100%** e pulsante **`Ferma`** (chunk automatici con **Google Search Grounding**).
  - **`Report Settimanale`** e **`Report Mensile`** on-demand.
  - **Azioni avanzate AI:** **`Ricategorizza storico (18 cat.)`** (migra categorie legacy, riallinea movimenti Partner e regole default preservando le modifiche manuali) e **`Migliora "Altro" con Google Search`**.
- **Regole & Categorie (modale dedicata):**
  - Gestione **Regole regex** (creazione, ricerca, filtro `Solo mie` / `Tutte`, applicazione retroattiva sui movimenti non manuali, eliminazione).
  - Gestione **Categorie** (creazione di categorie personalizzate, rinomina o eliminazione di qualsiasi categoria di spesa tranne `Altro`, con aggiornamento automatico di `Transazioni`, `Regole` e `Spese_Future`).
- **Notifiche Push Android (MacroDroid):**
  - Mostra i movimenti provvisori `push_*` in attesa di estratto conto (con badge per `Match ambiguo` o `Orfano >3gg da CSV`), con azioni **`✓` Promuovi a definitivo** o **`✕` Elimina**.
  - **Simulatore Notifica:** testa il parser in anteprima (`dryRun`) o invia una notifica simulata reale per BBVA, Webank, Revolut o Trade Republic.
  - **Guida Setup MacroDroid** con template JSON copiabile e **Log ultime notifiche** (ultimi 40 eventi, svuotabile).
- **Verifica Rimborsi:**
  - I rimborsi esatti (stesso conto, esercente simile, importo corrispondente entro `±0,02€`) sono **auto-verificati** ed esclusi sia dalle spese sia dalle entrate.
  - I rimborsi parziali, multi-spesa (anche coppie entro ±14 giorni) o ambigui appaiono qui per conferma manuale (`Conferma rimborso` / `Non è un rimborso` / `Ripristina`).
- **Proposte nuove categorie AI:** approva (creando la categoria e riclassificando i movimenti) o rifiuta le categorie suggerite da Gemini.
- **Revisione Rapida Categorie:** filtri **`In attesa AI`**, **`Solo Verifica`**, **`Da AI`**, **`Tutti`**, ricerca testuale, paginazione e cambio categoria con proposta di regola permanente.

#### Scheda 2 — App & Connessione
- **Aspetto:** tema **`Scuro` · `Chiaro` · `Auto`**.
- **Modalità dati:** **`Demo locale`** / **`Live (Apps Script)`**, campo **`App Token`**, pulsanti **`Salva impostazioni`** e **`Testa`** connessione.
- **Rettifiche / Forfait:** gestisce le spese del 31/12 (contanti o con parole chiave di rettifica) e i movimenti marcati manualmente `+ Forfait` con 3 modalità: **`Spalma 12M`** *(default, 12 quote mensili)*, **`Escludi`** *(esclusi da medie, grafici e savings rate)* o **`Reale`** *(nella data originale)*.
- **Allinea saldo reale contanti:** genera una rettifica automatica per far combaciare il silos Contanti con il portafoglio fisico.
- **Avanzate: URL Backend & Reset Demo:** configurazione/ripristino dell'URL `/exec` di Google Apps Script e reset dello stato Demo locale.

---

## Setup Passo-Passo

### 1. Creare il Google Sheet e collegare il backend
1. Crea un nuovo foglio Google vuoto (es. `Finanze Silos DB`).
2. Apri **Estensioni → Apps Script**.
3. Carica il codice di [`backend/Code.gs`](backend/Code.gs) (oppure configura direttamente il deploy automatico via GitHub Actions + `clasp` al punto 5).

### 2. Attivare il servizio avanzato Drive API
Necessario per convertire temporaneamente i file `.xlsx`/`.xls` di BBVA e Webank in Google Sheets durante la lettura:
1. Nel menu laterale sinistro dell'editor Apps Script, clicca **`+`** accanto a **Servizi**.
2. Seleziona **Drive API** (**v3**; lo script include fallback automatico anche per **v2**).
3. Clicca **Aggiungi**. *(Se usi `clasp`, il servizio è già dichiarato in [`backend/appsscript.json`](backend/appsscript.json).)*

### 3. Eseguire `setupSheets()`
1. Nella barra superiore dell'editor Apps Script, seleziona la funzione **`setupSheets`** e clicca **Esegui**.
2. Concedi le autorizzazioni richieste (su "App non verificata" clicca *Avanzate → Vai a...*).
3. Nel Google Sheet verranno creati e inizializzati i 5 fogli (`Transazioni`, `Regole`, `Spese_Future`, `Report_AI`, `Config`) con le 20 regole default e le configurazioni base.

### 4. Configurare le Script Properties
In Apps Script vai su **Impostazioni progetto** (⚙️) → **Proprietà script** → **Aggiungi proprietà script**:

| Chiave | Obbligatoria | Esempio (fittizio) | Descrizione |
| --- | :---: | --- | --- |
| `APP_TOKEN` | Sì | `una-stringa-casuale-lunga-32-caratteri` | Token segreto verificato in tempo costante su ogni `POST` (PWA e MacroDroid) |
| `DRIVE_FOLDER_ID` | Sì | `1AbCdEfGhIjKlMnOpQrStUvWxYz` | ID della cartella Drive principale in cui carichi gli estratti conto |
| `GEMINI_API_KEY` | Consigliata | `AIza...` | Chiave Google AI Studio per categorizzazione, report e chat AI |
| `GEMINI_MODEL` | No | `gemini-2.5-flash` | Modello Gemini (default `gemini-2.5-flash`) |
| `GEMINI_ENABLE_SEARCH` | No | `true` | Abilita **Google Search Grounding** nella categorizzazione per esercenti locali (`false` per disattivarlo) |
| `USER_CARD_LAST4` | Consigliata | `1234` | Ultime 4 cifre della tua carta usata per ricaricare Revolut |
| `PARTNER_CARD_LAST4` | Consigliata | `5678` | Ultime 4 cifre della carta della partner usata per ricaricare Revolut |
| `USER_NAME_MATCH` | Consigliata | `MARIO ROSSI` | Testi separati da virgola/punto e virgola per riconoscere i tuoi bonifici (`BBVA`, `Webank`, `Revolut`) |
| `PARTNER_NAME_MATCH` | Consigliata | `ANNA BIANCHI` | Testi separati da virgola per riconoscere i versamenti della partner su Revolut (CSV e Push) |
| `RENT_MATCH` | Opzionale | `LOCATORE CASA, AFFITTO` | Parole chiave per classificare automaticamente l'affitto in **`Casa`** ed escluderlo dagli alert anomalia |

> **Struttura cartella Drive:** carica i file nella cartella `DRIVE_FOLDER_ID` o in sottocartelle dedicate (`bbva/`, `webank/`, `revolut/`, `Trade republic/`). Dopo l'importazione riuscita, i file originali vengono spostati automaticamente nella sottocartella **`Archivio`**.

### 5. Pubblicare la Web App & Deploy Automatico (CI/CD)

#### Primo deployment manuale
1. In Apps Script clicca **Esegui deployment → Nuovo deployment → Applicazione web**.
2. Imposta **Esegui come:** `Io` e **Chi ha accesso:** `Chiunque` *(sicurezza garantita da `APP_TOKEN` su ogni `POST`)*.
3. Copia l'**URL della Web App** (`/exec`) e l'**ID deployment**.

#### Deploy automatico su Apps Script (GitHub Actions + `clasp`)
Il workflow [`.github/workflows/deploy-apps-script.yml`](.github/workflows/deploy-apps-script.yml) valida `backend/Code.gs` e `backend/appsscript.json`, esegue `clasp push --force` e aggiorna lo **stesso deployment** (URL `/exec` invariato) ad ogni push su `main` che modifica `backend/**`:
1. Attiva **Google Apps Script API** da [script.google.com/home/usersettings](https://script.google.com/home/usersettings).
2. Sul tuo PC esegui `npx @google/clasp@3 login` e autorizza l'account Google (genera `~/.clasprc.json`).
3. In GitHub → **Settings → Secrets and variables → Actions** aggiungi:
   - **`CLASPRC_JSON`**: contenuto completo di `~/.clasprc.json`.
   - **`APPS_SCRIPT_ID`**: ID script da Apps Script → *Impostazioni progetto*.
   - **`APPS_SCRIPT_DEPLOYMENT_ID`**: ID deployment attivo (la stringa tra `/macros/s/` e `/exec`).
4. Puoi lanciare un allineamento manuale in qualsiasi momento da **Actions → Deploy Apps Script → Run workflow**.

> **Nota:** `clasp push --force` usa `backend/` come unica fonte di verità: effettua tutte le modifiche al backend su Git/GitHub, non nell'editor web di Apps Script.

### 6. Attivare GitHub Pages & Collegare la PWA
1. Su GitHub vai su **Settings → Pages → Source: Deploy from a branch**, branch **`main`**, cartella **`/ (root)`** → **Save**.
2. **Installazione su smartphone:**
   - **iOS (Safari):** apri l'URL → **Condividi** → **Aggiungi alla schermata Home**.
   - **Android (Chrome):** apri l'URL → menu `⋮` → **Installa app**.
3. **Collegamento Live:** apri la PWA → **⚙️ Impostazioni & Sync → App & Connessione** → scegli **Live (Apps Script)** → inserisci **App Token** (e se necessario personalizza l'URL Web App nella sezione *Avanzate*) → **Testa** → **Salva impostazioni**.

### 7. Setup Opzionale Notifiche Push Android (MacroDroid)
Per aggiornare saldi, spese e budget in tempo reale appena effettui un pagamento:
1. Apri nella PWA **⚙️ Impostazioni & Sync → Sync & Revisione → Notifiche Push Android → Guida Setup MacroDroid**.
2. Su Android installa **MacroDroid**, abilita *Accesso alle notifiche* e disattiva l'ottimizzazione batteria.
3. Crea una Macro con trigger **Notifica ricevuta** per le app `BBVA`, `Webank`, `Revolut`, `Trade Republic` e azione **Richiesta HTTP `POST`** verso il tuo URL `/exec` incollando il JSON fornito dalla guida (con il tuo `APP_TOKEN`).
4. Al successivo **`Sincronizza da Drive`**, ogni movimento provvisorio `push_*` viene riconciliato e sostituito automaticamente dal movimento ufficiale (conservando eventuali categorie corrette a mano).

---

## Flusso d'Uso Consigliato

1. **Durante la settimana:** le notifiche MacroDroid (opzionali) aggiornano subito spese e budget; inserisci eventuali spese/entrate in contanti dalla scheda **Contanti**.
2. **Sync periodico (es. domenicale):** carica gli estratti conto su Google Drive e premi **`Sincronizza da Drive`** in **⚙️ → Sync & Revisione**.
3. **Revisione veloce:** se restano voci in attesa di AI, premi **`Categorizza residui AI`**; controlla eventuali **Proposte nuove categorie**, **Verifica Rimborsi**, movimenti push orfani/ambigui e il filtro **`Solo Verifica`** in *Revisione Rapida Categorie*.
4. **Allineamento contanti:** se il portafoglio fisico non coincide, usa **`Allinea saldo reale contanti`** in *⚙️ → App & Connessione*.

---

## Come cambiare `GEMINI_MODEL`

1. Apri Apps Script → **Impostazioni progetto → Proprietà script**.
2. Modifica `GEMINI_MODEL` (es. `gemini-2.5-flash` o `gemini-2.5-pro`) e salva.
3. Non serve ridistribuire la Web App: la modifica è attiva immediatamente alla chiamata successiva.
