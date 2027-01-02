# Istruzioni per Agenti LLM (`finanze-pwa`)

Questa guida descrive architettura, struttura dei file, invarianti di dominio, best practice di sviluppo e regole CI/CD per lavorare in sicurezza su `finanze-pwa` (PWA statica + Google Apps Script + Google Sheets + Gemini AI).

---

## 1. Panoramica & Stack Tecnologico

- **Scopo:** PWA personale mobile-first e responsive desktop per tracciare **5 silos finanziari** (`BBVA` Fondo Emergenza, `Webank` Conto Principale, `Revolut` cointestato, `Conto Titoli` / chiave interna `PAC`, `Contanti`) con sync da **Google Drive**, acquisizione real-time da **notifiche push Android (MacroDroid)** e analisi/chat **Gemini AI**.
- **Zero framework / Zero build step:** frontend in HTML5, CSS3 e JavaScript ES Modules nativi; grafici via Apache ECharts `5.5.1` (CDN, renderer `canvas`).
- **Doppia modalità:** `demo` (dati sintetici deterministici in `localStorage` con simulazione locale completa) e `live` (Google Apps Script Web App `v3.1.0` + Google Sheets).
- **Repository pubblico:** nessun segreto, token, ID deployment o file bancario deve mai entrare in Git.

---

## 2. Mappa dei File e Responsabilità

| File | Ruolo principale |
| --- | --- |
| `index.html` | Layout semantico: header globale (con desktop nav, switch `Personale/Coppia`, periodo `3M/6M/12M/Tutto`), 3 viste (`view-panoramica` con Asset Allocation & Fondo Emergenza, Allarmi/YoY/TTM, Budget + stima fine mese, Analisi a 6 tab incl. `Entrate vs Spese` e `Costi Fissi`; `view-prospetto`; `view-contanti`), barra fissa token AI, bottom nav mobile e 7 modali. |
| `styles.css` | Design system completo, variabili CSS tema `dark`/`light`, layout responsive mobile-first + griglie desktop, modalità privacy (`.privacy-on .money`), stili card/tabelle/modali. |
| `sw.js` | Service Worker (`CACHE_NAME = 'finanze-pwa-v32'`). HTML: *network-first* (timeout 1,2s); asset statici locali e CDN whitelisted (ECharts, Google Fonts): *stale-while-revalidate*. **Non mette mai in cache** `script.google*` o `generativelanguage.googleapis*`. |
| `manifest.json` | Manifest PWA (`standalone`, icone PNG in `assets/`). |
| `js/constants.js` | `REQUIRED_BACKEND_VERSION` (`'3.1.0'`), `DEFAULT_LIVE_API_URL`, categorie (`CATEGORIES_OUT` 18, `CATEGORIES_IN` 4, `CATEGORIES_INTERNAL` 5, `LEGACY_CATEGORY_MAP`), palette `CATEGORY_COLORS` + `getCategoryColor()`, `SILO_META`, `STORAGE_KEYS`, `MONTHS_SHORT_IT`. |
| `js/utils.js` | Helper puri: `escapeHtml()`, `round2()`, `formatEur()`, `moneySpan()`, `formatPct()`, date ISO/UTC, `median()`, `suggestRulePattern()`, storage JSON (`loadSettings`, `loadUiPrefs` con debounce 120ms + flush su `pagehide`/`beforeunload`), `showToast()`. |
| `js/demo-data.js` | `createInitialDemoState()`: generatore PRNG deterministico di 14 mesi di transazioni anonime su tutti i 5 silos, scenari sintetici (rimborso esatto auto-verificato, rimborso parziale pendente, spike 7gg, trend 6M/12M, spese future, report AI, regole default). |
| `js/analytics.js` | Motore analitico client-side (usato in Modalità Demo e per `computeFutureProjection` / helper `accountWeights` condivisi anche in Live): calcolo silos, KPI (incl. `ordinarySavingsRate`, `investmentRate`, `essentialRunwayMonths`), budget ibrido + `forecast` fine mese, `fixedExpenses` (auto + manuali + alert aumenti), `assetAllocation` (BBVA Fondo Emergenza + Cash Drag), `yoyComparison` (YoY/TTM), rimborsi, forfait, bilancio coppia, trend, evoluzione patrimonio, dettaglio conti. |
| `js/charts.js` | Renderer ECharts (barre flussi, Sankey flussi/spese, categorie ciambella/barre, entrate, trend dettaglio, patrimonio netto, proiezione futura, trend mensile Conto Titoli, area sovrapposta Entrate vs Spese, linee mensili) + `resizeAllCharts()`. |
| `js/api.js` | Layer di trasporto e persistenza client (27 export): `callBackendPost()` verso Apps Script, `hydrateDashboardPayload()`, cache `LIVE_CACHE`, LRU in memoria (`_detailCache` 40/5m, `_txListCache` 20/3m) e simulazione completa locale di ogni endpoint in Modalità Demo. |
| `js/app.js` | Controller UI e stato applicativo (`state`), rendering modulare per viste/card/modali, ricerca diretta movimenti, gestione dirty flags per tab, event binding (`bindEvents` + `bindDelegatedEvents`), optimistic UI, loop AI con barra 0–100%, long-press/click-destro silos. |
| `backend/Code.gs` | Monolite Google Apps Script (`APP_VERSION = '3.1.0'`): `setupSheets()`, `doGet`/`doPost` (31 azioni), parser bancari (BBVA doppio formato, Webank, Revolut, Trade Republic), webhook push MacroDroid, riconciliazioni, motore analytics server-side (inclusi `fixedExpenses`, `assetAllocation`, `yoyComparison`, `forecast`), Gemini AI (categorizzazione grounded, report, chat function calling), `CacheService` a chunk (`v31`) e `LockService`. |
| `backend/appsscript.json` | Manifest Apps Script (`V8`, `Europe/Rome`, servizio avanzato `Drive v3`, webapp `USER_DEPLOYING` / `ANYONE_ANONYMOUS`). |
| `.github/workflows/deploy-apps-script.yml` | CI/CD automatico backend su push a `main` (`backend/**`): validazione sintassi `vm.Script`, controllo manifest, `clasp push --force` e `clasp update-deployment`. |

---

## 3. Modello Dati & Invarianti di Dominio (Critiche)

### A. I 5 Silos e le Regole Contabili
1. **`BBVA`**: saldo dall'ultimo `Saldo_Dopo` valido (fallback somma `Importo_Netto`), sovrascrivibile da `override_saldo_bbva`.
2. **`Webank`**: parte da `webank_iniziale`, aggiorna con `Saldo_Dopo` o `+= Importo_Netto`, sovrascrivibile da `override_saldo_webank`.
3. **`Revolut`**: cointestato 50/50. Saldo dall'ultimo `Saldo_Dopo` (per righe `push_*` senza `Saldo_Dopo` applica `+= Importo_Netto`), sovrascrivibile da `override_saldo_revolut`.
4. **`PAC` (Trade Republic)**: **solo capitale versato** (`pac_capitale_iniziale` + versamenti canonici deduplicati `BBVA ↔ TR` tramite `computeCanonicalPacTransfers`, tolleranza `< 0,02€` e `deltaDays ∈ [-2, +5]`). Il rendimento attuale (`pac_rendimento_attuale_pct`) è applicato al saldo visualizzato **solo** se `pac_usa_rendimento_attuale === 'true'` e senza doppio conteggio nel Prospetto Futuro.
5. **`Contanti`**: `contanti_iniziali` + prelievi ATM (`Giroconto → Contanti`, aggiungendo `|Importo_Lordo|` ovvero le banconote prelevate) + movimenti manuali su `Conto === 'Contanti'`. Eventuali commissioni ATM (`Costo > 0`) sono contabilizzate come spesa nella categoria `Altro`.

### B. Sistema `accountWeights` (Modalità Personale / Coppia / Custom)
- **Personale (`DEFAULT_PERSONAL_WEIGHTS`):** `{ BBVA: 1, Webank: 1, Revolut: 0.5, PAC: 1, Contanti: 1 }` — è sempre il default ad ogni avvio dell'app (`initialUi.shareMode = '50'`).
- **Coppia (`DEFAULT_COUPLE_WEIGHTS`):** `{ BBVA: 0, Webank: 0, Revolut: 1, PAC: 0, Contanti: 0 }` — include `Entrata_Partner` e `Giroconto_In` su Revolut nelle entrate.
- **Custom (via long-press / right-click sui silos in Modalità Personale):** `BBVA`/`Webank`/`PAC`/`Contanti` possono essere `0 | 1`, `Revolut` può essere `0 | 0.5 | 1` (almeno un silos deve restare attivo).
- **Prospetto Futuro:** funziona **esclusivamente in Modalità Personale** (`50%` Revolut). In Modalità Coppia il simulatore mostra l'avviso dedicato con pulsante di switch, lasciando comunque modificabile la sezione *Spese Future*.

### C. Schema Google Sheets (5 fogli)
- **`Transazioni` (15 col):** `ID_Hash`, `Data`, `Timestamp`, `Conto`, `Tipo`, `Conto_Destinazione`, `Descrizione`, `Dettaglio_Raw`, `Importo_Lordo`, `Costo`, `Importo_Netto`, `Saldo_Dopo`, `Categoria`, `Fonte_Categoria`, `Flag_Verifica`.
  - `Tipo`: `Uscita`, `Entrata`, `Giroconto`, `Giroconto_In`, `Entrata_Partner`, `Entrata_Rimborso`, `Entrata_AltraCarta`, `Versamento_PAC`.
  - `Fonte_Categoria`: `Da_Categorizzare`, `Regola`, `Regola_BBVA`, `Regola_Webank`, `Regola_Revolut`, `Regola_TR`, `Regola_Affitto`, `Regola_Push`, `AI`, `AI_Approvata`, `Manuale`.
  - `Flag_Verifica`: `''`, `Verifica`, `AI`, `Push`, `Push_Ambiguo`.
- **`Regole` (6 col):** `ID`, `Pattern_Regex`, `Categoria`, `Tipo_Override`, `Destinazione_Override`, `Origine` (`Default` | `Manuale`).
- **`Spese_Future` (11 col):** `ID`, `Titolo`, `Importo`, `Data_Prevista`, `Ricorrenza`, `Note`, `Attiva`, `Origine` (`Manuale` | `Stima_Auto` | `Stima_Categoria`), `Stato` (`Confermata` | `Avvenuta` | `Scartata`), `Pattern_Match`, `Conto_Previsto`.
- **`Report_AI` (8 col):** `ID`, `Data_Generazione`, `Periodo_Da`, `Periodo_A`, `Riepilogo`, `Consigli_JSON`, `Alert_AI_JSON`, `Tipo_Report` (`settimanale` | `mensile`).
- **`Config` (3 col):** `Chiave`, `Valore`, `Descrizione` (19 chiavi seedate + chiavi dinamiche JSON/enum come `forfait_mode`, `forfait_tx_ids`, `budget_mensili_custom_*`, `couple_transfer_month_overrides`, `notifiche_push_log`, `rimborsi_links`, `ai_token_usage`).

### D. Invarianti Analitiche da NON Rompere
1. **Parità Demo ↔ Live (FONDAMENTALE):** il motore analitico vive **sia** in `backend/Code.gs` (Live) **sia** in `js/analytics.js` + `js/api.js` (Demo). Quando modifichi una formula KPI, budget, rimborsi, forfait, push, categorie o il contratto di risposta di un endpoint `doPost`, **devi aggiornare entrambi i lati** e mantenere coerenti `APP_VERSION` (`backend/Code.gs`) e `REQUIRED_BACKEND_VERSION` (`js/constants.js`) se cambia il contratto API.
2. **Categoria `Altro` protetta:** non può mai essere rinominata né eliminata (usata come fallback di riassegnazione e commissioni ATM).
3. **Rimborsi verificati:** esclusi sia dalle spese (tramite `getEffectiveExpenseAmount`) sia dalle entrate (`totalRefunds` include solo rimborsi **non** verificati). Auto-verifica solo se esiste **esattamente 1** spesa sullo stesso conto con esercente compatibile e `|rem - refAmt| ≤ 0,02€`.
4. **Rettifiche / Forfait:** `applyForfaitAdjustment()` agisce su `analyticsTx` (usato per viste periodo, budget, trend e dettaglio conti), mentre `sortedAll` grezzo resta usato per saldi silos, evoluzione patrimonio, outlier settimanali, bilancio coppia e split stipendio.
5. **Budget Mese Corrente (Ibrido 3 livelli):** priorità crescente `avg_year` (solo mesi **completati**) → `confirmed` (spese future mensili, solo su preset default) → `custom` (`budget_mensili_custom_50` / `_100`; `0` = escludi). Gli allarmi mese corrente sono strettamente **max 5**.
6. **No doppio conteggio nel Prospetto Futuro:** le voci `Spese_Future` con `origine ∈ {'Stima_Auto', 'Stima_Categoria'}` e `ricorrenza ∈ {'mensile', 'bimestrale'}` vengono saltate in `futureTotal` perché già riflesse nella media spese storica.
7. **Riconciliazione Push ↔ Estratto conto (`reconcilePushWithOfficialRows`):** al `syncDrive`, un match univoco sostituisce la riga `push_*` preservando eventuale `Fonte_Categoria === 'Manuale'` e rimappando `forfait_tx_ids`. Match multipli irrisolti vengono marcati `Flag_Verifica = 'Push_Ambiguo'`.
8. **Protezione movimenti manuali:** `reclassifyTransactions`, `requeueAltroForSearch` e l'applicazione retroattiva delle regole non devono sovrascrivere righe con `Fonte_Categoria === 'Manuale'` (salvo esplicito `includeManual`). Le azioni `updateCashTransaction` / `deleteCashTransaction` devono operare **solo** su `Conto === 'Contanti'`.

---

## 4. Best Practice Frontend

1. **Service Worker (`sw.js`):** ogni volta che modifichi file frontend (`index.html`, `styles.css`, `js/**`, `manifest.json`), **incrementa `CACHE_NAME`** (es. `finanze-pwa-v30` → `v31`) così i client ricevono subito gli asset aggiornati. Non mettere mai in cache chiamate API dinamiche (`script.google*`, `generativelanguage.googleapis*`).
2. **Performance DOM & Event Delegation:**
   - Aggiungi nuovi handler su liste dinamiche in `bindDelegatedEvents()` (`js/app.js`) invece di attaccare listener per ogni riga.
   - Non reintrodurre `<select>` per ogni riga delle transazioni: usa il modale condiviso `#catPickerModal`.
   - Rispetta i `state.dirty` per tab per evitare re-render di viste nascoste.
   - Usa `AbortController` + contatori di sequenza (`detailSeq`, `trendPeriodSeq`, `_customWeightsReqSeq`) per prevenire race condition su fetch concorrenti.
3. **Grafici (`js/charts.js`):**
   - Rispetta `isElementVisible()`, la memoization via `chartLastSig` (`WeakMap`), il clamping delle animazioni (`≤ 220ms`) e il batching `ResizeObserver` via `requestAnimationFrame`.
   - Ogni nuovo grafico deve supportare `getChartTheme()` (`dark`/`light`), `privacyMode` (`•••• €` / `••`) e sanitizzare ogni label nei tooltip HTML con `escapeHtml()`.
4. **Sicurezza & Trasporto (`js/api.js`, `js/utils.js`):**
   - Sanitizza **sempre** stringhe dinamiche interpolate in `innerHTML` con `escapeHtml()`.
   - Nelle `POST` verso Apps Script usa sempre `Content-Type: text/plain;charset=utf-8` e `redirect: 'follow'` per evitare CORS preflight `OPTIONS`.
   - Non salvare mai `APP_TOKEN` in `LIVE_CACHE`, nei log o in query string URL.
   - Rispetta il meccanismo `compact: true` + `hydrateDashboardPayload()` e la cache LRU (`invalidateClientCaches()` su ogni azione di scrittura).

---

## 5. Best Practice Backend (`backend/Code.gs`)

1. **Concorrenza e Cache:**
   - Ogni azione `doPost` che modifica Sheets o Config **deve** passare attraverso `runLockedMut()` (`LockService.getScriptLock().tryLock(25000)` + `invalidateDashboardCache()`).
   - Non superare il limite di 100 KB per chiave di `CacheService`: usa sempre i helper a chunk esistenti (`DASH_CACHE_CHUNK_SIZE = 85000`, `putCachedDashboard`, `putCachedAccountDetail`).
   - Se cambi la forma dei dati cachati, incrementa il suffisso versione in `DASH_CACHE_PREFIX`, `DET_CACHE_PREFIX` e `DASH_REV_KEY`.
   - Sfrutta `_reqCache` per evitare letture ripetute dello stesso foglio nella stessa richiesta, invalidando selettivamente dopo le scritture (`resetReqCache` / `clearReqCache` in `finally`).
2. **Gemini API & Limiti Apps Script:**
   - Rispetta `MAX_EXEC_MS` (`230000` ms) nei loop batch per non incorrere nel timeout dei 6 minuti di Apps Script.
   - **Non combinare mai** `tools` (`google_search` o `functionDeclarations`) con `responseMimeType: 'application/json'` (causa HTTP 400 su Gemini 2.5); usa `extractJsonFromText()` con fallback a `callGeminiJson()`.
   - Traccia sempre il consumo token tramite `recordTokenUsage()` (`categorizzazione` | `chat` | `report`).
   - Maschera sempre eventuali IBAN italiani con `sanitizeChatText()` prima di salvare dettagli grezzi o inviarli in chat AI.
3. **Resilienza Parsing:**
   - `doPost` include un fallback per sanificare `[\r\n\t]+` nel JSON in arrivo da MacroDroid (`[notification]` multilinea): mantienilo intatto.
   - `readXlsxAsMatrix` deve sempre cestinare lo Spreadsheet temporaneo in un blocco `finally`.
4. **Catalogo Azioni API (`doGet` + 31 azioni `doPost`):**
   - **Lettura (senza lock):** `doGet` (healthcheck), `getDashboard`, `getAccountDetail`, `getTransactions`, `aiChat`.
   - **Sync & AI (con lock):** `syncDrive`, `categorizePendingAI`, `resolveCategoryProposal`, `generateWeeklyReport`, `generateMonthlyReport`, `reclassifyTransactions`, `requeueAltroForSearch`.
   - **Contanti & Transazioni (con lock):** `addCashTransaction`, `updateCashTransaction`, `deleteCashTransaction`, `reconcileCashBalance`, `updateTransaction`.
   - **Spese Future & Rimborsi (con lock):** `saveFutureExpense`, `deleteFutureExpense`, `confirmPredictedExpense`, `dismissPredictedExpense`, `reconcileFutureExpenses`, `resolveRefundMatch`.
   - **Notifiche Push (con lock):** `ingestNotification`, `resolvePushTransaction`, `clearPushLog`.
   - **Config, Regole & Categorie (con lock):** `saveConfig`, `saveRule`, `deleteRule`, `addCustomCategory`, `renameCategory`, `deleteCategory` (`deleteCustomCategory`).

---

## 6. Deploy Automatico (CI/CD), Validazione e Sicurezza

Questo repository è **pubblico** e ha il deploy automatico attivo su **`main`** sia per il frontend sia per il backend:

- **Frontend (GitHub Pages):** push su `main` pubblica automaticamente i file statici dalla root.
- **Backend (Google Apps Script):** `.github/workflows/deploy-apps-script.yml` parte automaticamente ad ogni push su `main` che modifica `backend/**` (o manualmente via `workflow_dispatch`), valida sintassi e manifest, esegue `clasp push --force` e aggiorna lo **stesso deployment Web App** tramite `clasp update-deployment` (URL `/exec` invariato).
  - **Non chiedere all'utente di fare copia-incolla manuale su Apps Script o di creare nuovi deployment**: basta fare commit e push su `main` e verificare la run con:
    ```bash
    gh run list --workflow=deploy-apps-script.yml --limit 3
    ```

### Checklist Obbligatoria prima di Commit / Push
1. **Single Source of Truth:** `clasp push --force` sovrascrive l'intero progetto Apps Script con i file presenti in `backend/`. Tutte le modifiche devono passare da Git/GitHub.
2. **Validazione sintassi Backend** (Node 22 rifiuta `node --check` su estensione `.gs`, usa `vm.Script`):
   ```bash
   node -e "const fs=require('fs'), vm=require('vm'); new vm.Script(fs.readFileSync('backend/Code.gs','utf8'), { filename: 'backend/Code.gs' }); console.log('OK');"
   ```
3. **Validazione sintassi Frontend** (quando modifichi `js/*.js` o `sw.js`):
   ```bash
   for f in js/*.js sw.js; do node --check "$f" || exit 1; done && echo "OK"
   ```
4. **Manifest `backend/appsscript.json`:** mantieni sempre `runtimeVersion: "V8"`, il servizio avanzato `Drive` (`v3`), `webapp.executeAs: "USER_DEPLOYING"` e `webapp.access: "ANYONE_ANONYMOUS"`.
5. **Sicurezza e Privacy:** non committare mai `.clasp.json`, `.clasprc.json`, `.env*`, token, chiavi API, script/deployment ID o file bancari (`.csv`, `.xlsx`, `.xls`). Tutti i segreti di deploy risiedono nei **GitHub Actions Secrets** (`CLASPRC_JSON`, `APPS_SCRIPT_ID`, `APPS_SCRIPT_DEPLOYMENT_ID`) e i segreti applicativi nelle **Script Properties** di Apps Script.
6. **Scadenza OAuth `clasp`:** se il workflow dovesse fallire per scadenza/revoca del token OAuth in `CLASPRC_JSON`, l'utente può rigenerarlo rieseguendo `npx @google/clasp@3 login` sul proprio PC e aggiornando il secret `CLASPRC_JSON`.
