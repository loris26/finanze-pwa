/**
 * Finanze Silos PWA — Backend Google Apps Script (V8)
 *
 * Architettura zero-costi:
 * - Database: Google Sheets (5 fogli creati automaticamente da setupSheets()).
 * - Ingestion: Google Drive (legge file .xlsx BBVA e .csv Revolut dalla cartella
 *   configurata in DRIVE_FOLDER_ID e dalle relative sottocartelle dirette, esclusa Archivio).
 * - AI: Google Gemini API (categorizzazione a chunk degli sconosciuti + report settimanale).
 *
 * Tutte le chiavi e i parametri personali vivono ESCLUSIVAMENTE nelle Script Properties:
 *   APP_TOKEN, DRIVE_FOLDER_ID, GEMINI_API_KEY, GEMINI_MODEL,
 *   USER_CARD_LAST4, PARTNER_CARD_LAST4, USER_NAME_MATCH, PARTNER_NAME_MATCH
 */

const APP_VERSION = '2.0.0';
const MAX_EXEC_MS = 230000; // Margine di sicurezza rispetto al limite di 6 min di Apps Script
const GEMINI_CHUNK_SIZE = 60;

const SHEET_NAMES = {
  TX: 'Transazioni',
  RULES: 'Regole',
  FUTURE: 'Spese_Future',
  REPORTS: 'Report_AI',
  CONFIG: 'Config',
};

const HEADERS = {
  TX: [
    'ID_Hash', 'Data', 'Timestamp', 'Conto', 'Tipo', 'Conto_Destinazione',
    'Descrizione', 'Dettaglio_Raw', 'Importo_Lordo', 'Costo', 'Importo_Netto',
    'Saldo_Dopo', 'Categoria', 'Fonte_Categoria', 'Flag_Verifica',
  ],
  RULES: [
    'ID', 'Pattern_Regex', 'Categoria', 'Tipo_Override', 'Destinazione_Override', 'Origine',
  ],
  FUTURE: [
    'ID', 'Titolo', 'Importo', 'Data_Prevista', 'Ricorrenza', 'Note', 'Attiva',
  ],
  REPORTS: [
    'ID', 'Data_Generazione', 'Periodo_Da', 'Periodo_A', 'Riepilogo', 'Consigli_JSON', 'Alert_AI_JSON',
  ],
  CONFIG: [
    'Chiave', 'Valore', 'Descrizione',
  ],
};

const CATEGORIES_OUT = [
  'Supermercato',
  'Bar & Ristoranti',
  'Casa & Bollette',
  'Auto & Trasporti',
  'Shopping Online',
  'Abbigliamento & Cura',
  'Svago & Viaggi',
  'Salute',
  'Abbonamenti & Tech',
  'Regali & Altro',
];

const CATEGORIES_IN = [
  'Stipendio Base',
  'Extra (13ª / 14ª / Regali)',
  'Extra (Interessi/Cashback)',
  'Rimborsi',
];

const CATEGORIES_INTERNAL = [
  'Giroconto Revolut',
  'Versamento PAC',
  'Prelievo Contanti',
];

const DEFAULT_CONFIG = [
  ['pac_capitale_iniziale', '0', 'Capitale già versato nel PAC / Conto Titoli prima dei file importati (EUR)'],
  ['contanti_iniziali', '0', 'Contanti posseduti prima dei file importati (EUR)'],
  ['override_saldo_bbva', '', 'Override manuale opzionale saldo BBVA (lasciare vuoto per calcolo automatico)'],
  ['override_saldo_revolut', '', 'Override manuale opzionale saldo Revolut (lasciare vuoto per calcolo automatico)'],
  ['ultimo_sync', '', 'Data/ora ISO ultimo sync da Google Drive'],
  ['ultimo_sync_stats', '', 'JSON statistiche ultimo sync'],
];

/**
 * Regole generiche iniziali (solo brand commerciali e parole chiave di categoria).
 * Nessun nome privato, datore di lavoro o numero carta reale.
 */
const DEFAULT_RULES = [
  // Supermercati e alimentari
  ['R001', 'conad|esselunga|coop\\b|lidl|eurospin|carrefour|pam\\b|supermercat|super[oò]|sole\\s*365|md\\s*discount|penny\\s*market|todis|deco\\b|famila|tigros|iperal', 'Supermercato', '', '', 'Default'],
  ['R002', 'caseificio|pescheria|macelleria|fruttivendolo|ortofrutta|salumeria|alimentari|forno\\b|panificio|casa\\s+del\\s+pane|bottega\\s+del\\s+vino|enoteca|bifulco|minimarket', 'Supermercato', '', '', 'Default'],
  // Bar & Ristoranti
  ['R003', '\\bbar\\b|caffetteria|caf[eè]|pizzeria|trattoria|ristorante|osteria|bistrot|pub\\b|public\\s+h|burger|mcdonald|kfc|sushi|asian\\s+kitchen|kebab|poke|piadineria|focacceria|gelat|pasticceria|cornetter|autogrill|glovo|deliveroo|just\\s*eat|take\\s*away|cantina|terrazza|osteria|paninoteca', 'Bar & Ristoranti', '', '', 'Default'],
  // Casa & Bollette
  ['R004', 'octopus\\s*energy|enel|eni\\s*plenitude|a2a\\b|hera\\b|iren\\b|edison|acea\\b|sorgenia|illumia|ne\\s*n|acqua|abc\\s+napoli|tari\\b|affitto|condomini|ferramenta|leroy\\s*merlin|bricoman|brico|ikea|casalinghi|arredo|lavanderia|elettric|idraulic', 'Casa & Bollette', '', '', 'Default'],
  ['R005', '\\btim\\b|iliad|vodafone|wind\\s*tre|windtre|fastweb|ho\\.?\\s*mobile|very\\s*mobile|kena|poste\\s*mobile|fibra|sky\\s+wifi', 'Casa & Bollette', '', '', 'Default'],
  // Auto & Trasporti
  ['R006', '\\beni\\b|\\besso\\b|\\bq8\\b|tamoil|ip\\s+italiana|flama\\s+petroli|petroli|carburant|benzina|gasolio|gpl|service\\s+station|parchegg|garage|sosta', 'Auto & Trasporti', '', '', 'Default'],
  ['R007', 'telepass|unipolmove|tangenziale|autostrade|trenitalia|italo\\s*treno|ntv|atac\\b|anm\\b|atm\\s+milano|unico\\s*campania|metro\\b|oasa\\b|m[eé]tropole|flixbus|uber|freenow|taxi|sharing|car\\s*wash|autolavaggio|elettrauto|officina|gommista|revisione|bollo\\s+auto|assicurazione\\s+auto', 'Auto & Trasporti', '', '', 'Default'],
  // Shopping Online
  ['R008', 'amazon|amzn|temu\\b|shein|aliexpress|ebay|vinted|subito|zalando|paypal|corporate\\s+benefits', 'Shopping Online', '', '', 'Default'],
  // Abbigliamento & Cura
  ['R009', 'zara\\b|\\bovs\\b|uniqlo|h&m|bershka|pull&bear|stradivarius|mango|decathlon|cisalfa|nike|adidas|foot\\s*locker|intimissimi|calzedonia|tezenis|parrucchier|barbier|barber|estetist|profumeria|sephora|douglas|tigot[aà]|acqua\\s*&\\s*sapone|store\\b|abbigliamento|scarpe|calzature', 'Abbigliamento & Cura', '', '', 'Default'],
  // Svago & Viaggi
  ['R010', 'booking\\.com|airbnb|ryanair|easyjet|wizz\\s*air|ita\\s*airways|lufthansa|vueling|hotel\\b|hostel|b&b|discovercars|rent\\s*a\\s*car|cinema|multicinema|teatro|museo|concerto|ticketone|ticketmaster|lido\\b|spiaggia|bagno\\s*\\d+|palestra|fitness|piscina|padel|calcetto|escape\\s*room|bowl|discoteca|club\\b', 'Svago & Viaggi', '', '', 'Default'],
  // Salute
  ['R011', 'farmacia|parafarmacia|clinica|ospedale|laboratorio\\s+analisi|dentista|odontoiatr|ottica|oculista|fisioterap|psicolog|studio\\s+medico|dott\\.?\\b|dr\\.?\\s|urologia|cardiolog|dermatolog|medico|sanitari', 'Salute', '', '', 'Default'],
  // Abbonamenti & Tech
  ['R012', 'netflix|spotify|dazn|disney\\+|amazon\\s*prime|prime\\s*video|youtube|apple\\.com|icloud|google\\s*\\*?(cloud|one|play|workspace|storage)|microsoft|adobe|chatgpt|openai|github|playstation|xbox|nintendo|steam|mediaworld|unieuro|euronics|apple\\s+store|comet\\b', 'Abbonamenti & Tech', '', '', 'Default'],
  // Regali & Altro
  ['R013', 'tabacchi|ricevitoria|poste\\s+italiane|libreria|cartoleria|fiorist|flower\\s*art|fiori|gioieller|regalo|beneficenza|donazione', 'Regali & Altro', '', '', 'Default'],
];

// ---------------------------------------------------------------------------
// 1. Configurazione e Sicurezza
// ---------------------------------------------------------------------------

function getScriptConfig() {
  const props = PropertiesService.getScriptProperties();
  return {
    APP_TOKEN: (props.getProperty('APP_TOKEN') || '').trim(),
    DRIVE_FOLDER_ID: (props.getProperty('DRIVE_FOLDER_ID') || '').trim(),
    GEMINI_API_KEY: (props.getProperty('GEMINI_API_KEY') || '').trim(),
    GEMINI_MODEL: (props.getProperty('GEMINI_MODEL') || 'gemini-2.5-flash').trim(),
    USER_CARD_LAST4: (props.getProperty('USER_CARD_LAST4') || '').trim(),
    PARTNER_CARD_LAST4: (props.getProperty('PARTNER_CARD_LAST4') || '').trim(),
    USER_NAME_MATCH: (props.getProperty('USER_NAME_MATCH') || '').trim(),
    PARTNER_NAME_MATCH: (props.getProperty('PARTNER_NAME_MATCH') || '').trim(),
  };
}

function constantTimeEquals(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (!sa || !sb || sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

function jsonResponse(obj) {
  return ContentService
    .createTextOutput(JSON.stringify(obj))
    .setMimeType(ContentService.MimeType.JSON);
}

// ---------------------------------------------------------------------------
// 2. Setup Fogli Google Sheets
// ---------------------------------------------------------------------------

function setupSheets() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Nessuno Spreadsheet attivo collegato allo script.');

  ensureSheet(ss, SHEET_NAMES.TX, HEADERS.TX);
  const rulesSheet = ensureSheet(ss, SHEET_NAMES.RULES, HEADERS.RULES);
  ensureSheet(ss, SHEET_NAMES.FUTURE, HEADERS.FUTURE);
  ensureSheet(ss, SHEET_NAMES.REPORTS, HEADERS.REPORTS);
  const configSheet = ensureSheet(ss, SHEET_NAMES.CONFIG, HEADERS.CONFIG);

  // Popola le regole generiche solo se il foglio è vuoto
  if (rulesSheet.getLastRow() <= 1) {
    rulesSheet.getRange(2, 1, DEFAULT_RULES.length, HEADERS.RULES.length).setValues(DEFAULT_RULES);
  }

  // Aggiunge le chiavi di configurazione mancanti senza sovrascrivere quelle esistenti
  const existingConfig = {};
  if (configSheet.getLastRow() > 1) {
    const vals = configSheet.getRange(2, 1, configSheet.getLastRow() - 1, 1).getValues();
    vals.forEach((r) => { existingConfig[String(r[0]).trim()] = true; });
  }
  const missingConfig = DEFAULT_CONFIG.filter((row) => !existingConfig[row[0]]);
  if (missingConfig.length > 0) {
    configSheet.getRange(configSheet.getLastRow() + 1, 1, missingConfig.length, HEADERS.CONFIG.length)
      .setValues(missingConfig);
  }

  return { ok: true, message: 'Setup fogli completato con successo.' };
}

function ensureSheet(ss, name, headers) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
  }
  if (sheet.getLastRow() === 0) {
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
  }
  const hdrRange = sheet.getRange(1, 1, 1, headers.length);
  hdrRange.setFontWeight('bold');
  sheet.setFrozenRows(1);
  return sheet;
}

function getSpreadsheet() {
  const ss = SpreadsheetApp.getActiveSpreadsheet();
  if (!ss) throw new Error('Collega lo script a un Google Sheet.');
  // Assicura che i fogli esistano se l'utente chiama subito una rotta
  if (!ss.getSheetByName(SHEET_NAMES.TX)) {
    setupSheets();
  }
  return ss;
}

// ---------------------------------------------------------------------------
// 3. Endpoint Web App (doGet / doPost)
// ---------------------------------------------------------------------------

function doGet() {
  return jsonResponse({
    ok: true,
    service: 'finanze-pwa',
    version: APP_VERSION,
    ts: new Date().toISOString(),
  });
}

function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse({ ok: false, error: 'Payload mancante.' });
    }
    let body;
    try {
      body = JSON.parse(e.postData.contents);
    } catch (err) {
      return jsonResponse({ ok: false, error: 'JSON non valido.' });
    }

    const cfg = getScriptConfig();
    if (!cfg.APP_TOKEN) {
      return jsonResponse({ ok: false, error: 'APP_TOKEN non configurato nelle Script Properties.' });
    }
    if (!constantTimeEquals(body.token, cfg.APP_TOKEN)) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    const action = String(body.action || '').trim();
    const payload = body.payload || {};

    switch (action) {
      case 'getDashboard':
        return jsonResponse(handleGetDashboard());
      case 'syncDrive':
        return jsonResponse(handleSyncDrive());
      case 'categorizePendingAI':
        return jsonResponse(handleCategorizePendingAI());
      case 'generateWeeklyReport':
        return jsonResponse(handleGenerateWeeklyReport());
      case 'getTransactions':
        return jsonResponse(handleGetTransactions(payload));
      case 'addCashTransaction':
        return jsonResponse(handleAddCashTransaction(payload));
      case 'reconcileCashBalance':
        return jsonResponse(handleReconcileCashBalance(payload));
      case 'updateTransaction':
        return jsonResponse(handleUpdateTransaction(payload));
      case 'saveFutureExpense':
        return jsonResponse(handleSaveFutureExpense(payload));
      case 'deleteFutureExpense':
        return jsonResponse(handleDeleteFutureExpense(payload));
      case 'saveConfig':
        return jsonResponse(handleSaveConfig(payload));
      case 'deleteRule':
        return jsonResponse(handleDeleteRule(payload));
      default:
        return jsonResponse({ ok: false, error: 'Azione non riconosciuta: ' + action });
    }
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
}

// ---------------------------------------------------------------------------
// 4. Lettura / Scrittura Fogli
// ---------------------------------------------------------------------------

function readSheetObjects(sheet, headers) {
  const lastRow = sheet.getLastRow();
  if (lastRow <= 1) return [];
  const values = sheet.getRange(2, 1, lastRow - 1, headers.length).getValues();
  return values.map((row, idx) => {
    const obj = { _row: idx + 2 };
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = row[i];
    }
    return obj;
  });
}

function readTransactions(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.TX);
  const raw = readSheetObjects(sheet, HEADERS.TX);
  return raw
    .filter((r) => String(r.ID_Hash || '').trim() !== '')
    .map((r) => {
      const dt = parseDateFlexible(r.Data);
      const ts = parseDateFlexible(r.Timestamp || r.Data);
      return {
        _row: r._row,
        ID_Hash: String(r.ID_Hash).trim(),
        Data: dt ? dt.isoDate : String(r.Data || '').slice(0, 10),
        Timestamp: ts ? ts.timestamp : String(r.Timestamp || r.Data || ''),
        Conto: String(r.Conto || '').trim(),
        Tipo: String(r.Tipo || '').trim(),
        Conto_Destinazione: String(r.Conto_Destinazione || '').trim(),
        Descrizione: String(r.Descrizione || '').trim(),
        Dettaglio_Raw: String(r.Dettaglio_Raw || '').trim(),
        Importo_Lordo: round2(parseNumberEU(r.Importo_Lordo)),
        Costo: round2(Math.abs(parseNumberEU(r.Costo))),
        Importo_Netto: round2(parseNumberEU(r.Importo_Netto)),
        Saldo_Dopo: (r.Saldo_Dopo === '' || r.Saldo_Dopo === null || r.Saldo_Dopo === undefined)
          ? null
          : round2(parseNumberEU(r.Saldo_Dopo)),
        Categoria: String(r.Categoria || 'Regali & Altro').trim(),
        Fonte_Categoria: String(r.Fonte_Categoria || '').trim(),
        Flag_Verifica: String(r.Flag_Verifica || '').trim(),
      };
    });
}

function txToRow(tx) {
  return [
    tx.ID_Hash,
    tx.Data,
    tx.Timestamp,
    tx.Conto,
    tx.Tipo,
    tx.Conto_Destinazione || '',
    tx.Descrizione,
    tx.Dettaglio_Raw || '',
    round2(tx.Importo_Lordo),
    round2(tx.Costo || 0),
    round2(tx.Importo_Netto),
    tx.Saldo_Dopo === null || tx.Saldo_Dopo === undefined || tx.Saldo_Dopo === '' ? '' : round2(tx.Saldo_Dopo),
    tx.Categoria,
    tx.Fonte_Categoria || '',
    tx.Flag_Verifica || '',
  ];
}

function readRules(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.RULES);
  return readSheetObjects(sheet, HEADERS.RULES)
    .filter((r) => String(r.Pattern_Regex || '').trim() !== '')
    .map((r) => ({
      _row: r._row,
      id: String(r.ID || '').trim(),
      pattern: String(r.Pattern_Regex || '').trim(),
      categoria: String(r.Categoria || '').trim(),
      tipoOverride: String(r.Tipo_Override || '').trim(),
      destOverride: String(r.Destinazione_Override || '').trim(),
      origine: String(r.Origine || '').trim(),
    }));
}

function readFutureExpenses(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  return readSheetObjects(sheet, HEADERS.FUTURE)
    .filter((r) => String(r.ID || '').trim() !== '')
    .map((r) => {
      const dt = parseDateFlexible(r.Data_Prevista);
      const attivaRaw = r.Attiva;
      const attiva = attivaRaw === '' ? true : (attivaRaw === true || String(attivaRaw).toLowerCase() !== 'false');
      return {
        _row: r._row,
        id: String(r.ID).trim(),
        titolo: String(r.Titolo || '').trim(),
        importo: round2(Math.abs(parseNumberEU(r.Importo))),
        dataPrevista: dt ? dt.isoDate : String(r.Data_Prevista || '').slice(0, 10),
        ricorrenza: String(r.Ricorrenza || 'singola').toLowerCase() === 'annuale' ? 'annuale' : 'singola',
        note: String(r.Note || '').trim(),
        attiva: attiva,
      };
    });
}

function readReports(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.REPORTS);
  return readSheetObjects(sheet, HEADERS.REPORTS)
    .filter((r) => String(r.ID || '').trim() !== '')
    .map((r) => {
      const dt = parseDateFlexible(r.Data_Generazione);
      let consigli = [];
      let alertAi = [];
      try { consigli = JSON.parse(String(r.Consigli_JSON || '[]')); } catch (_) {}
      try { alertAi = JSON.parse(String(r.Alert_AI_JSON || '[]')); } catch (_) {}
      return {
        id: String(r.ID).trim(),
        dataGenerazione: dt ? dt.timestamp : String(r.Data_Generazione || ''),
        periodoDa: String(r.Periodo_Da || '').slice(0, 10),
        periodoA: String(r.Periodo_A || '').slice(0, 10),
        riepilogo: String(r.Riepilogo || ''),
        consigli: Array.isArray(consigli) ? consigli : [],
        alertAi: Array.isArray(alertAi) ? alertAi : [],
      };
    })
    .sort((a, b) => b.dataGenerazione.localeCompare(a.dataGenerazione))
    .slice(0, 24);
}

function readConfigMap(ss) {
  const sheet = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const rows = readSheetObjects(sheet, HEADERS.CONFIG);
  const map = {};
  rows.forEach((r) => {
    const k = String(r.Chiave || '').trim();
    if (k) map[k] = r.Valore === null || r.Valore === undefined ? '' : String(r.Valore).trim();
  });
  return map;
}

function setConfigValues(ss, updates) {
  const sheet = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const rows = readSheetObjects(sheet, HEADERS.CONFIG);
  const keyToRow = {};
  rows.forEach((r) => {
    keyToRow[String(r.Chiave || '').trim()] = r._row;
  });

  Object.keys(updates).forEach((key) => {
    const val = updates[key] === null || updates[key] === undefined ? '' : String(updates[key]);
    if (keyToRow[key]) {
      sheet.getRange(keyToRow[key], 2).setValue(val);
    } else {
      sheet.appendRow([key, val, '']);
    }
  });
}

// ---------------------------------------------------------------------------
// 5. Utility Parsing, Numeri, Date e Hashing Deterministico
// ---------------------------------------------------------------------------

function round2(n) {
  const num = Number(n);
  if (!isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function parseNumberEU(val) {
  if (val === null || val === undefined || val === '') return 0;
  if (typeof val === 'number') return isFinite(val) ? val : 0;
  let s = String(val).replace(/\u00a0/g, ' ').replace(/€/g, '').replace(/\s+/g, '').trim();
  if (!s) return 0;
  const lastComma = s.lastIndexOf(',');
  const lastDot = s.lastIndexOf('.');
  if (lastComma > -1 && lastDot > -1) {
    if (lastComma > lastDot) {
      // Formato europeo: 1.234,56
      s = s.replace(/\./g, '').replace(',', '.');
    } else {
      // Formato inglese: 1,234.56
      s = s.replace(/,/g, '');
    }
  } else if (lastComma > -1) {
    s = s.replace(',', '.');
  }
  const parsed = parseFloat(s);
  return isFinite(parsed) ? parsed : 0;
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function parseDateFlexible(val) {
  if (val === null || val === undefined || val === '') return null;
  if (Object.prototype.toString.call(val) === '[object Date]' && !isNaN(val.getTime())) {
    const y = val.getFullYear();
    const m = pad2(val.getMonth() + 1);
    const d = pad2(val.getDate());
    const hh = pad2(val.getHours());
    const mm = pad2(val.getMinutes());
    const ss = pad2(val.getSeconds());
    return {
      isoDate: `${y}-${m}-${d}`,
      timestamp: `${y}-${m}-${d} ${hh}:${mm}:${ss}`,
    };
  }
  const s = String(val).trim();
  if (!s) return null;

  // dd/mm/yyyy [HH:mm[:ss]]
  let m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})(?:\s+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const isoDate = `${m[3]}-${pad2(m[2])}-${pad2(m[1])}`;
    const time = m[4] ? `${pad2(m[4])}:${m[5]}:${m[6] || '00'}` : '00:00:00';
    return { isoDate: isoDate, timestamp: `${isoDate} ${time}` };
  }

  // yyyy-mm-dd [HH:mm[:ss]] or ISO
  m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?/);
  if (m) {
    const isoDate = `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
    const time = m[4] ? `${pad2(m[4])}:${m[5]}:${m[6] || '00'}` : '00:00:00';
    return { isoDate: isoDate, timestamp: `${isoDate} ${time}` };
  }

  return null;
}

function normalizeDesc(s) {
  return String(s || '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function splitMatchList(str) {
  return String(str || '')
    .split(',')
    .map((x) => normalizeDesc(x))
    .filter((x) => x.length > 0);
}

function matchesAnyName(text, matchStr) {
  const norm = normalizeDesc(text);
  const terms = splitMatchList(matchStr);
  if (!norm || terms.length === 0) return false;
  return terms.some((t) => norm.indexOf(t) !== -1);
}

function matchesCardLast4(text, last4) {
  const digits = String(last4 || '').replace(/\D/g, '');
  if (digits.length < 4) return false;
  const s = String(text || '');
  const re = new RegExp('(?:\\*|\\b)' + digits + '\\b');
  return re.test(s);
}

function sha256Hex(str) {
  const bytes = Utilities.computeDigest(
    Utilities.DigestAlgorithm.SHA_256,
    String(str),
    Utilities.Charset.UTF_8
  );
  return bytes
    .map((b) => ('0' + (b & 0xff).toString(16)).slice(-2))
    .join('');
}

function parseCsvRfc4180(csvText) {
  let text = String(csvText || '');
  if (text.charCodeAt(0) === 0xfeff) {
    text = text.slice(1);
  }
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (i + 1 < text.length && text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r') {
      if (i + 1 < text.length && text[i + 1] === '\n') {
        i++;
      }
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field.trim());
      if (row.some((c) => c !== '')) rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  row.push(field.trim());
  if (row.some((c) => c !== '')) rows.push(row);
  return rows;
}

function findRuleMatch(text, rules) {
  const s = String(text || '').trim();
  if (!s || !rules || rules.length === 0) return null;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r.pattern) continue;
    try {
      const re = new RegExp(r.pattern, 'i');
      if (re.test(s)) return r;
    } catch (_) {
      // Ignora regex invalide inserite manualmente
    }
  }
  return null;
}

function applyRuleOverride(tx, rule) {
  tx.Categoria = rule.categoria || tx.Categoria;
  tx.Fonte_Categoria = rule.origine === 'Manuale' ? 'Manuale' : 'Regola';
  if (rule.tipoOverride) {
    tx.Tipo = rule.tipoOverride;
    tx.Conto_Destinazione = rule.destOverride || '';
  } else if (tx.Categoria === 'Versamento PAC') {
    tx.Tipo = 'Giroconto';
    tx.Conto_Destinazione = 'PAC';
  } else if (tx.Categoria === 'Giroconto Revolut') {
    tx.Tipo = tx.Conto === 'Revolut' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
    tx.Conto_Destinazione = 'Revolut';
  } else if (tx.Categoria === 'Prelievo Contanti') {
    tx.Tipo = 'Giroconto';
    tx.Conto_Destinazione = 'Contanti';
  }
  if (rule.origine === 'Manuale') {
    tx.Flag_Verifica = '';
  }
}

// ---------------------------------------------------------------------------
// 6. Parser BBVA (.xlsx convertito in matrice 2D)
// ---------------------------------------------------------------------------

function parseBbvaMatrix(matrix, rules, scriptCfg) {
  if (!matrix || matrix.length === 0) {
    throw new Error('File BBVA vuoto o non leggibile.');
  }

  let headerIdx = -1;
  for (let i = 0; i < Math.min(matrix.length, 30); i++) {
    const cells = matrix[i].map((c) => normalizeDesc(c));
    if (cells.indexOf('data valuta') !== -1 && cells.indexOf('parola chiave') !== -1) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) {
    throw new Error('Intestazione BBVA non trovata (attese colonne "Data valuta" e "Parola chiave").');
  }

  const hdr = matrix[headerIdx].map((c) => String(c || '').trim());
  const colIdx = {
    dataValuta: -1,
    data: -1,
    parolaChiave: -1,
    movimento: -1,
    importo: -1,
    disponibile: -1,
    osservazioni: -1,
    valutaImporto: -1,
    valutaSaldo: -1,
  };

  hdr.forEach((h, idx) => {
    const key = normalizeDesc(h);
    if (key === 'data valuta') colIdx.dataValuta = idx;
    else if (key === 'data') colIdx.data = idx;
    else if (key === 'parola chiave') colIdx.parolaChiave = idx;
    else if (key === 'movimento') colIdx.movimento = idx;
    else if (key === 'importo') colIdx.importo = idx;
    else if (key === 'disponibile') colIdx.disponibile = idx;
    else if (key === 'osservazioni') colIdx.osservazioni = idx;
    else if (key === 'valuta') {
      if (colIdx.valutaImporto === -1) colIdx.valutaImporto = idx;
      else colIdx.valutaSaldo = idx;
    }
  });

  if (colIdx.importo === -1 || colIdx.disponibile === -1 || colIdx.parolaChiave === -1) {
    throw new Error('Colonne essenziali BBVA mancanti (Importo, Disponibile o Parola chiave).');
  }

  const dataRows = [];
  for (let i = headerIdx + 1; i < matrix.length; i++) {
    const row = matrix[i];
    if (!row || row.every((c) => String(c === null || c === undefined ? '' : c).trim() === '')) {
      continue;
    }
    const rawDate = colIdx.data !== -1 ? row[colIdx.data] : row[colIdx.dataValuta];
    const parsedDate = parseDateFlexible(rawDate) || parseDateFlexible(row[colIdx.dataValuta]);
    if (!parsedDate) continue;
    dataRows.push({ row: row, parsedDate: parsedDate });
  }

  // BBVA è in ordine cronologico inverso (più recente in alto) -> invertiamo
  dataRows.reverse();

  const transactions = [];
  const pacNumericRe = /^\d{8,12}\s+\d{12,16}$/;
  const pacKeywordRe = /trade\s*republic|\betf\b|lump\s*sum|\bazioni\b|\bpac\b|investiment/i;
  const revolutWireRe = /conto\s*cointestato|cointestato|ricarica\s*revolut/i;
  const speseMeseRe = /^spese\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b/i;
  const genericKwRe = /^(bonifico eseguito|bonifico ricevuto|trasferimento da conto|rit\.?\s*contanti|comm\.?\s*rit\.?\s*cont|liquidazione interessi|cashback promozione|bonus promozione|accredito dello stipendio)/i;
  const incomingReimbRe = /rimborso|telepass|spese|vinted|subito/i;
  const incomingTransferRe = /trasferimento\s+a\s+bbva|giroconto|isybank|altro\s+conto|conto\s+cancellato|conto\s+cacellato/i;

  dataRows.forEach(({ row, parsedDate }) => {
    const kw = String(row[colIdx.parolaChiave] || '').trim().replace(/\s+/g, ' ');
    const mov = colIdx.movimento !== -1 ? String(row[colIdx.movimento] || '').trim().replace(/\s+/g, ' ') : '';
    const obs = colIdx.osservazioni !== -1 ? String(row[colIdx.osservazioni] || '').trim().replace(/\s+/g, ' ') : '';
    const importo = round2(parseNumberEU(row[colIdx.importo]));
    const saldo = round2(parseNumberEU(row[colIdx.disponibile]));
    const kwNorm = normalizeDesc(kw);
    const movNorm = normalizeDesc(mov);
    const combinedRaw = [kw, mov, obs].filter(Boolean).join(' | ');
    const descReadable = (genericKwRe.test(kw) && mov) ? `${kw} — ${mov}` : kw;

    const hashInput = [
      'BBVA',
      parsedDate.isoDate,
      Math.round(importo * 100),
      normalizeDesc(kw + ' ' + mov),
      Math.round(saldo * 100),
    ].join('|');

    const tx = {
      ID_Hash: sha256Hex(hashInput),
      Data: parsedDate.isoDate,
      Timestamp: parsedDate.timestamp,
      Conto: 'BBVA',
      Tipo: importo >= 0 ? 'Entrata' : 'Uscita',
      Conto_Destinazione: '',
      Descrizione: descReadable,
      Dettaglio_Raw: combinedRaw,
      Importo_Lordo: importo,
      Costo: 0,
      Importo_Netto: importo,
      Saldo_Dopo: saldo,
      Categoria: importo >= 0 ? 'Rimborsi' : 'Regali & Altro',
      Fonte_Categoria: 'Da_Categorizzare',
      Flag_Verifica: '',
    };

    if (kwNorm.indexOf('accredito dello stipendio') !== -1 && importo > 0) {
      tx.Tipo = 'Entrata';
      tx.Categoria = 'Stipendio Base';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (
      (kwNorm.indexOf('liquidazione interessi') !== -1 ||
        kwNorm.indexOf('cashback promozione') !== -1 ||
        kwNorm.indexOf('bonus promozione') !== -1) &&
      importo > 0
    ) {
      tx.Tipo = 'Entrata';
      tx.Categoria = 'Extra (Interessi/Cashback)';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm.indexOf('rit. contanti') !== -1 && kwNorm.indexOf('comm.') === -1 && importo < 0) {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'Contanti';
      tx.Categoria = 'Prelievo Contanti';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm.indexOf('comm. rit. cont') !== -1 && importo < 0) {
      tx.Tipo = 'Uscita';
      tx.Categoria = 'Regali & Altro';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm.indexOf('revolut**') !== -1 && importo < 0) {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'Revolut';
      tx.Categoria = 'Giroconto Revolut';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm === 'bonifico eseguito' && importo < 0) {
      if (pacNumericRe.test(mov) || pacKeywordRe.test(mov)) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'PAC';
        tx.Categoria = 'Versamento PAC';
        tx.Fonte_Categoria = 'Regola_BBVA';
      } else if (
        revolutWireRe.test(mov) ||
        (movNorm === 'trasferimento' && Math.abs(importo) >= 150) ||
        (speseMeseRe.test(mov) && Math.abs(importo) >= 150)
      ) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_BBVA';
      } else {
        const rule = findRuleMatch(mov + ' ' + obs, rules);
        if (rule) {
          applyRuleOverride(tx, rule);
        } else if (
          /^(nessuno|nd|n\/a|-)?$/i.test(mov) && Math.abs(importo) >= 50
        ) {
          tx.Flag_Verifica = 'Verifica';
        } else if (
          Math.abs(importo) >= 150 ||
          matchesAnyName(mov, scriptCfg.USER_NAME_MATCH)
        ) {
          tx.Flag_Verifica = 'Verifica';
        }
      }
    } else if ((kwNorm === 'bonifico ricevuto' || kwNorm === 'trasferimento da conto') && importo > 0) {
      if (incomingReimbRe.test(mov)) {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_BBVA';
      } else if (incomingTransferRe.test(mov) && importo >= 200) {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Extra (13ª / 14ª / Regali)';
        tx.Fonte_Categoria = 'Regola_BBVA';
        tx.Flag_Verifica = 'Verifica';
      } else {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_BBVA';
        if (importo >= 250) tx.Flag_Verifica = 'Verifica';
      }
    } else if (importo < 0) {
      const rule = findRuleMatch(kw + ' ' + mov + ' ' + obs, rules);
      if (rule) {
        applyRuleOverride(tx, rule);
      }
    } else {
      tx.Tipo = 'Entrata';
      tx.Categoria = 'Rimborsi';
      tx.Fonte_Categoria = 'Regola_BBVA';
      if (importo >= 200) tx.Flag_Verifica = 'Verifica';
    }

    transactions.push(tx);
  });

  return {
    transactions: transactions,
    cancelledSkipped: 0,
    totalRows: dataRows.length,
  };
}

// ---------------------------------------------------------------------------
// 7. Parser Revolut (.csv)
// ---------------------------------------------------------------------------

function parseRevolutCsv(csvText, rules, scriptCfg) {
  const rows = parseCsvRfc4180(csvText);
  if (rows.length < 2) {
    throw new Error('File Revolut CSV vuoto o privo di righe dati.');
  }

  const hdr = rows[0].map((h) => normalizeDesc(h));
  const idx = {
    tipo: hdr.indexOf('tipo'),
    dataInizio: hdr.indexOf('data di inizio'),
    dataFine: hdr.indexOf('data di completamento'),
    descrizione: hdr.indexOf('descrizione'),
    importo: hdr.indexOf('importo'),
    costo: hdr.indexOf('costo'),
    state: hdr.indexOf('state') !== -1 ? hdr.indexOf('state') : hdr.indexOf('stato'),
    saldo: hdr.indexOf('saldo'),
  };

  if (idx.dataInizio === -1 || idx.descrizione === -1 || idx.importo === -1 || idx.state === -1 || idx.saldo === -1) {
    throw new Error('Colonne essenziali Revolut mancanti (Data di inizio, Descrizione, Importo, State/Stato, Saldo).');
  }

  let cancelledSkipped = 0;
  const transactions = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const state = String(r[idx.state] || '').trim().toUpperCase();
    if (state !== 'COMPLETATO') {
      cancelledSkipped++;
      continue;
    }

    const rawStart = String(r[idx.dataInizio] || '').trim();
    const rawEnd = idx.dataFine !== -1 ? String(r[idx.dataFine] || '').trim() : '';
    const parsedStart = parseDateFlexible(rawStart);
    const parsedEnd = parseDateFlexible(rawEnd);
    const parsedOrder = parsedEnd || parsedStart;
    if (!parsedOrder) continue;

    const tipoRaw = idx.tipo !== -1 ? String(r[idx.tipo] || '').trim() : '';
    const desc = String(r[idx.descrizione] || '').trim().replace(/\s+/g, ' ');
    const importoLordo = round2(parseNumberEU(r[idx.importo]));
    const costo = idx.costo !== -1 ? round2(Math.abs(parseNumberEU(r[idx.costo]))) : 0;
    const importoNetto = round2(importoLordo - costo);
    const saldoRaw = String(r[idx.saldo] || '').trim();
    const saldoDopo = saldoRaw === '' ? null : round2(parseNumberEU(saldoRaw));

    const hashInput = [
      'Revolut',
      rawStart || parsedOrder.timestamp,
      Math.round(importoNetto * 100),
      normalizeDesc(desc),
      saldoDopo === null ? '' : Math.round(saldoDopo * 100),
    ].join('|');

    const tx = {
      ID_Hash: sha256Hex(hashInput),
      Data: parsedOrder.isoDate,
      Timestamp: parsedOrder.timestamp,
      Conto: 'Revolut',
      Tipo: importoNetto >= 0 ? 'Entrata_Rimborso' : 'Uscita',
      Conto_Destinazione: '',
      Descrizione: desc || tipoRaw,
      Dettaglio_Raw: [tipoRaw, desc].filter(Boolean).join(' | '),
      Importo_Lordo: importoLordo,
      Costo: costo,
      Importo_Netto: importoNetto,
      Saldo_Dopo: saldoDopo,
      Categoria: importoNetto >= 0 ? 'Rimborsi' : 'Regali & Altro',
      Fonte_Categoria: 'Da_Categorizzare',
      Flag_Verifica: '',
    };

    const tipoNorm = normalizeDesc(tipoRaw);
    const descNorm = normalizeDesc(desc);

    if (tipoNorm === 'prelievo' && importoLordo < 0) {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'Contanti';
      tx.Categoria = 'Prelievo Contanti';
      tx.Fonte_Categoria = 'Regola_Revolut';
    } else if (importoLordo > 0) {
      if (tipoNorm === 'rimborso su carta' || descNorm.indexOf('rimborso') === 0) {
        tx.Tipo = 'Entrata_Rimborso';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
      } else if (
        matchesCardLast4(desc, scriptCfg.USER_CARD_LAST4) ||
        matchesAnyName(desc, scriptCfg.USER_NAME_MATCH)
      ) {
        tx.Tipo = 'Giroconto_In';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_Revolut';
      } else if (
        matchesCardLast4(desc, scriptCfg.PARTNER_CARD_LAST4) ||
        matchesAnyName(desc, scriptCfg.PARTNER_NAME_MATCH)
      ) {
        tx.Tipo = 'Entrata_Partner';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
      } else if (/\*\d{4}/.test(desc)) {
        tx.Tipo = 'Entrata_AltraCarta';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
        tx.Flag_Verifica = 'Verifica';
      } else {
        tx.Tipo = 'Entrata_Rimborso';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Da_Categorizzare';
        tx.Flag_Verifica = 'Verifica';
      }
    } else {
      const rule = findRuleMatch(desc, rules);
      if (rule) {
        applyRuleOverride(tx, rule);
      } else if (
        tipoNorm === 'pagamento' &&
        matchesAnyName(desc, scriptCfg.USER_NAME_MATCH) &&
        Math.abs(importoNetto) >= 20
      ) {
        tx.Flag_Verifica = 'Verifica';
      }
    }

    transactions.push(tx);
  }

  return {
    transactions: transactions,
    cancelledSkipped: cancelledSkipped,
    totalRows: rows.length - 1,
  };
}

// ---------------------------------------------------------------------------
// 7b. Parser Trade Republic (.csv — SOLO versamenti/prelievi capitale, zero rendimenti)
// ---------------------------------------------------------------------------

function parseTradeRepublicCsv(csvText) {
  const rows = parseCsvRfc4180(csvText);
  if (rows.length < 2) {
    throw new Error('File Trade Republic CSV vuoto o privo di righe dati.');
  }

  const hdr = rows[0].map((h) => normalizeDesc(h));
  const idx = {
    datetime: hdr.indexOf('datetime'),
    date: hdr.indexOf('date'),
    category: hdr.indexOf('category'),
    type: hdr.indexOf('type'),
    amount: hdr.indexOf('amount'),
    txId: hdr.indexOf('transaction_id'),
  };

  if ((idx.date === -1 && idx.datetime === -1) || idx.type === -1 || idx.amount === -1) {
    throw new Error('Colonne essenziali Trade Republic mancanti (date/datetime, type, amount).');
  }

  const depositTypes = {
    TRANSFER_INBOUND: true,
    TRANSFER_INSTANT_INBOUND: true,
    DEPOSIT: true,
    CARD_TOPUP: true,
    DIRECT_DEBIT: true,
  };
  const withdrawalTypes = {
    TRANSFER_OUTBOUND: true,
    TRANSFER_INSTANT_OUTBOUND: true,
    WITHDRAWAL: true,
  };

  let nonDepositSkipped = 0;
  const transactions = [];

  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const typeRaw = String(r[idx.type] || '').trim().toUpperCase();
    const catRaw = idx.category !== -1 ? String(r[idx.category] || '').trim().toUpperCase() : '';
    const amount = round2(parseNumberEU(r[idx.amount]));

    const isDeposit = amount > 0 && (
      depositTypes[typeRaw] ||
      (catRaw === 'CASH' && typeRaw.indexOf('INBOUND') !== -1)
    );
    const isWithdrawal = amount < 0 && (
      withdrawalTypes[typeRaw] ||
      (catRaw === 'CASH' && typeRaw.indexOf('OUTBOUND') !== -1)
    );

    if (!isDeposit && !isWithdrawal) {
      // Ignora BUY, SELL, INTEREST_PAYMENT, DIVIDEND, TAX_OPTIMIZATION (zero rendimenti nel PAC)
      nonDepositSkipped++;
      continue;
    }

    const rawDate = idx.date !== -1 ? String(r[idx.date] || '').trim() : '';
    const rawDt = idx.datetime !== -1 ? String(r[idx.datetime] || '').trim() : '';
    const parsedDate = parseDateFlexible(rawDt) || parseDateFlexible(rawDate);
    if (!parsedDate) continue;

    const txId = idx.txId !== -1 ? String(r[idx.txId] || '').trim() : '';
    const hashInput = txId
      ? 'TR|' + txId.toLowerCase()
      : ['TR', rawDt || parsedDate.timestamp, Math.round(amount * 100), typeRaw].join('|');

    const desc = isWithdrawal
      ? 'Prelievo da Trade Republic'
      : (typeRaw.indexOf('INSTANT') !== -1
          ? 'Versamento Trade Republic (Bonifico istantaneo)'
          : 'Versamento Trade Republic (Bonifico)');

    transactions.push({
      ID_Hash: sha256Hex(hashInput),
      Data: rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : parsedDate.isoDate,
      Timestamp: parsedDate.timestamp,
      Conto: 'PAC',
      Tipo: 'Versamento_PAC',
      Conto_Destinazione: 'PAC',
      Descrizione: desc,
      Dettaglio_Raw: ['TR', typeRaw, txId].filter(Boolean).join(' | '),
      Importo_Lordo: amount,
      Costo: 0,
      Importo_Netto: amount,
      Saldo_Dopo: null,
      Categoria: 'Versamento PAC',
      Fonte_Categoria: 'Regola_TR',
      Flag_Verifica: '',
    });
  }

  return {
    transactions: transactions,
    cancelledSkipped: 0,
    nonDepositSkipped: nonDepositSkipped,
    totalRows: rows.length - 1,
  };
}

// ---------------------------------------------------------------------------
// 8. Drive Sync (v3 con fallback v2 + Archiviazione)
// ---------------------------------------------------------------------------

function getOrCreateArchivioFolder(rootFolder) {
  const iter = rootFolder.getFoldersByName('Archivio');
  if (iter.hasNext()) return iter.next();
  return rootFolder.createFolder('Archivio');
}

function collectCandidateFiles(rootFolder) {
  const candidates = [];

  function scanFolder(folder, folderHint) {
    const files = folder.getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (f.isTrashed()) continue;
      const name = f.getName();
      const lower = name.trim().toLowerCase();
      const mime = f.getMimeType() || '';
      const hint = String(folderHint || '').trim().toLowerCase();

      const isExcel = /\.(xlsx|xls)$/i.test(lower) ||
        mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' ||
        mime === 'application/vnd.ms-excel';
      const isCsv = /\.csv$/i.test(lower) || mime === 'text/csv';

      if (
        isCsv && (
          hint.indexOf('trade') !== -1 ||
          hint.indexOf('republic') !== -1 ||
          hint.indexOf('pac') !== -1 ||
          lower.indexOf('trade') !== -1 ||
          lower.indexOf('republic') !== -1 ||
          lower.indexOf('esportazione operazioni') !== -1
        )
      ) {
        candidates.push({ file: f, kind: 'TradeRepublic', name: name });
      } else if (
        isExcel && (
          lower.indexOf('bbva') !== -1 ||
          lower.indexOf('ultime transazioni') !== -1 ||
          hint.indexOf('bbva') !== -1
        )
      ) {
        candidates.push({ file: f, kind: 'BBVA', name: name });
      } else if (
        isCsv && (
          lower.indexOf('revolut') !== -1 ||
          lower.indexOf('account-statement') !== -1 ||
          hint.indexOf('revolut') !== -1
        )
      ) {
        candidates.push({ file: f, kind: 'Revolut', name: name });
      }
    }
  }

  scanFolder(rootFolder, '');
  const subfolders = rootFolder.getFolders();
  while (subfolders.hasNext()) {
    const sub = subfolders.next();
    if (sub.isTrashed()) continue;
    const subName = sub.getName();
    if (subName.trim().toLowerCase() === 'archivio') continue;
    scanFolder(sub, subName);
  }

  // Ordina per nome per stabilità
  candidates.sort((a, b) => a.name.localeCompare(b.name));
  return candidates;
}

function readXlsxAsMatrix(file) {
  const fileId = file.getId();
  const tempName = '__tmp_import_' + Date.now() + '_' + file.getName().replace(/\.(xlsx|xls)$/i, '');
  let tempId = null;

  try {
    // Tentativo 1: Drive API v3 (servizio avanzato consigliato)
    try {
      const createdV3 = Drive.Files.copy(
        { name: tempName, mimeType: MimeType.GOOGLE_SHEETS },
        fileId,
        { fields: 'id' }
      );
      tempId = createdV3 && createdV3.id;
    } catch (v3Err) {
      // Fallback Drive API v2
      const createdV2 = Drive.Files.copy(
        { title: tempName },
        fileId,
        { convert: true }
      );
      tempId = createdV2 && createdV2.id;
    }

    if (!tempId) {
      throw new Error('Conversione XLSX in Google Sheets non riuscita (verifica Drive API abilitata).');
    }

    const tempSs = SpreadsheetApp.openById(tempId);
    const sheet = tempSs.getSheetByName('Informe BBVA') || tempSs.getSheets()[0];
    return sheet.getDataRange().getValues();
  } finally {
    if (tempId) {
      try {
        DriveApp.getFileById(tempId).setTrashed(true);
      } catch (_) {
        // Fallback cleanup silenzioso
      }
    }
  }
}

function handleSyncDrive() {
  const startMs = Date.now();
  const cfg = getScriptConfig();
  if (!cfg.DRIVE_FOLDER_ID) {
    throw new Error('DRIVE_FOLDER_ID non configurato nelle Script Properties.');
  }

  const ss = getSpreadsheet();
  const rootFolder = DriveApp.getFolderById(cfg.DRIVE_FOLDER_ID);
  const archivioFolder = getOrCreateArchivioFolder(rootFolder);
  const rules = readRules(ss);
  const existing = readTransactions(ss);
  const existingHashes = {};
  const existingBalanceKeys = {};
  function balanceDedupKey(t) {
    if (t.Conto !== 'BBVA' || t.Saldo_Dopo === null || t.Saldo_Dopo === undefined) return '';
    return [t.Conto, t.Data, Math.round(t.Importo_Netto * 100), Math.round(t.Saldo_Dopo * 100)].join('|');
  }
  existing.forEach((t) => {
    existingHashes[t.ID_Hash] = true;
    const bk = balanceDedupKey(t);
    if (bk) existingBalanceKeys[bk] = true;
  });

  const candidates = collectCandidateFiles(rootFolder);
  const stats = {
    filesProcessed: 0,
    fileNames: [],
    imported: 0,
    duplicatesSkipped: 0,
    cancelledSkipped: 0,
    trNonDepositSkipped: 0,
    categorizedByRules: 0,
    categorizedByAI: 0,
    pendingAI: 0,
    reportGenerated: false,
    warnings: [],
  };

  const newRows = [];

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    try {
      let parsed;
      if (item.kind === 'BBVA') {
        const matrix = readXlsxAsMatrix(item.file);
        parsed = parseBbvaMatrix(matrix, rules, cfg);
      } else if (item.kind === 'TradeRepublic') {
        const csvText = item.file.getBlob().getDataAsString('UTF-8');
        parsed = parseTradeRepublicCsv(csvText);
      } else {
        const csvText = item.file.getBlob().getDataAsString('UTF-8');
        parsed = parseRevolutCsv(csvText, rules, cfg);
      }

      stats.cancelledSkipped += (parsed.cancelledSkipped || 0);
      stats.trNonDepositSkipped += (parsed.nonDepositSkipped || 0);
      parsed.transactions.forEach((tx) => {
        const bk = balanceDedupKey(tx);
        if (existingHashes[tx.ID_Hash] || (bk && existingBalanceKeys[bk])) {
          stats.duplicatesSkipped++;
          return;
        }
        existingHashes[tx.ID_Hash] = true;
        if (bk) existingBalanceKeys[bk] = true;
        if (
          tx.Fonte_Categoria === 'Regola' ||
          tx.Fonte_Categoria === 'Regola_BBVA' ||
          tx.Fonte_Categoria === 'Regola_Revolut' ||
          tx.Fonte_Categoria === 'Regola_TR'
        ) {
          stats.categorizedByRules++;
        }
        newRows.push(tx);
      });

      item.file.moveTo(archivioFolder);
      stats.filesProcessed++;
      stats.fileNames.push(item.name);
    } catch (err) {
      stats.warnings.push(`Errore su ${item.name}: ${err && err.message ? err.message : String(err)}`);
    }
  }

  // Salva subito i nuovi movimenti per evitare perdite anche se AI va vicina al timeout
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  if (newRows.length > 0) {
    newRows.sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
    const values = newRows.map(txToRow);
    txSheet.getRange(txSheet.getLastRow() + 1, 1, values.length, HEADERS.TX.length).setValues(values);
    stats.imported = newRows.length;
  }

  // Categorizzazione Livello 2 (Gemini batch a chunk)
  if (cfg.GEMINI_API_KEY && (Date.now() - startMs) < MAX_EXEC_MS - 30000) {
    const aiRes = runGeminiCategorizationChunks(ss, cfg, startMs);
    stats.categorizedByAI = aiRes.categorized;
    stats.pendingAI = aiRes.remaining;
    if (aiRes.warning) stats.warnings.push(aiRes.warning);
  } else {
    stats.pendingAI = countPendingAI(readTransactions(ss));
  }

  // Resoconto settimanale AI automatico solo se ci sono nuovi movimenti importati
  if (stats.imported > 0 && cfg.GEMINI_API_KEY && (Date.now() - startMs) < MAX_EXEC_MS - 25000) {
    try {
      generateAndSaveWeeklyReport(ss, cfg);
      stats.reportGenerated = true;
    } catch (repErr) {
      stats.warnings.push('Report AI non generato: ' + (repErr && repErr.message ? repErr.message : String(repErr)));
    }
  }

  setConfigValues(ss, {
    ultimo_sync: new Date().toISOString(),
    ultimo_sync_stats: JSON.stringify(stats),
  });

  return {
    ok: true,
    sync: stats,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

// ---------------------------------------------------------------------------
// 9. Gemini AI — Categorizzazione a Chunk & Report Settimanale
// ---------------------------------------------------------------------------

function countPendingAI(transactions) {
  return transactions.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare').length;
}

function callGeminiJson(cfg, prompt, temperature) {
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurata nelle Script Properties.');
  }
  const model = cfg.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.GEMINI_API_KEY)}`;

  const reqBody = {
    contents: [{ parts: [{ text: prompt }] }],
    generationConfig: {
      responseMimeType: 'application/json',
      temperature: temperature === undefined ? 0.1 : temperature,
    },
  };

  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(reqBody),
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const text = resp.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error(`Gemini API HTTP ${code}: ${text.slice(0, 200)}`);
  }

  const data = JSON.parse(text);
  const candidateText = data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts &&
    data.candidates[0].content.parts[0] && data.candidates[0].content.parts[0].text;
  if (!candidateText) {
    throw new Error('Risposta Gemini vuota.');
  }
  return JSON.parse(candidateText);
}

function runGeminiCategorizationChunks(ss, cfg, startMs) {
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  const pending = allTx.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0);
  if (pending.length === 0) {
    return { categorized: 0, remaining: countPendingAI(allTx), warning: '' };
  }

  // Deduplica per descrizione normalizzata
  const groupMap = {};
  pending.forEach((t) => {
    const key = normalizeDesc(t.Descrizione);
    if (!groupMap[key]) {
      groupMap[key] = { sampleDesc: t.Descrizione, rows: [] };
    }
    groupMap[key].rows.push(t);
  });

  const keys = Object.keys(groupMap);
  const allowedSet = {};
  CATEGORIES_OUT.forEach((c) => { allowedSet[c] = true; });

  let categorizedRows = 0;
  let processedKeys = 0;
  let warning = '';

  for (let i = 0; i < keys.length; i += GEMINI_CHUNK_SIZE) {
    if ((Date.now() - startMs) >= MAX_EXEC_MS) {
      warning = 'Limite tempo raggiunto: premi "Categorizza residui AI" per completare.';
      break;
    }

    const chunkKeys = keys.slice(i, i + GEMINI_CHUNK_SIZE);
    const items = chunkKeys.map((k, idx) => ({ id: idx, desc: groupMap[k].sampleDesc }));
    const prompt = [
      'Sei un classificatore di spese bancarie personali italiane.',
      'Assegna a ciascuna voce ESATTAMENTE una categoria tra questa lista:',
      JSON.stringify(CATEGORIES_OUT),
      'Rispondi solo con un array JSON del formato: [{"id":0,"categoria":"Supermercato"}].',
      'Se una voce è ambigua usa "Regali & Altro".',
      'Voci da classificare:',
      JSON.stringify(items),
    ].join('\n');

    try {
      const result = callGeminiJson(cfg, prompt, 0.1);
      const list = Array.isArray(result) ? result : (result.items || result.results || []);
      const updates = [];

      list.forEach((entry) => {
        const idx = Number(entry.id);
        const cat = String(entry.categoria || '').trim();
        if (!isNaN(idx) && chunkKeys[idx] && allowedSet[cat]) {
          const group = groupMap[chunkKeys[idx]];
          group.rows.forEach((tx) => {
            tx.Categoria = cat;
            tx.Fonte_Categoria = 'AI';
            tx.Flag_Verifica = tx.Flag_Verifica || 'AI';
            updates.push(tx);
          });
        }
      });

      // Scrittura batch per colonna Categoria / Fonte_Categoria / Flag_Verifica
      updates.forEach((tx) => {
        txSheet.getRange(tx._row, 13, 1, 3).setValues([[tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica]]);
        categorizedRows++;
      });
      processedKeys += chunkKeys.length;
    } catch (err) {
      warning = 'Errore chunk Gemini: ' + (err && err.message ? err.message : String(err));
      break;
    }
  }

  const remaining = countPendingAI(readTransactions(ss));
  return { categorized: categorizedRows, remaining: remaining, warning: warning };
}

function handleCategorizePendingAI() {
  const startMs = Date.now();
  const cfg = getScriptConfig();
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurata nelle Script Properties.');
  }
  const ss = getSpreadsheet();
  const res = runGeminiCategorizationChunks(ss, cfg, startMs);
  return {
    ok: true,
    categorized: res.categorized,
    remaining: res.remaining,
    warning: res.warning,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function generateAndSaveWeeklyReport(ss, cfg) {
  const allTx = readTransactions(ss);
  const configMap = readConfigMap(ss);
  const futureExpenses = readFutureExpenses(ss);
  const analytics = computeDashboardPayload(allTx, configMap, futureExpenses, [], [], null);
  const view = analytics.views['50']['3m'];
  const refDate = analytics.meta.lastDate || todayIso();
  const periodFrom = addDaysIso(refDate, -6);

  const summaryInput = {
    data_riferimento: refDate,
    periodo_settimana: `${periodFrom} -> ${refDate}`,
    vista: '50% personale (Revolut dimezzato, BBVA e Contanti al 100%)',
    patrimonio_netto_eur: analytics.silosBase.netWorth50,
    pac_versato_eur: analytics.silosBase.pac,
    savings_rate_pct: view.kpis.savingsRate,
    runway_mesi: view.kpis.runwayMonths,
    spese_ultimi_7_giorni_per_categoria: view.weeklyComparison,
    alert_automatici: view.alerts,
  };

  const prompt = [
    'Sei un financial coach personale pragmatico, diretto e sintetico.',
    'Analizza i seguenti dati aggregati settimanali (tutti in EUR, vista personale 50% Revolut; il PAC è solo capitale versato senza rendimenti).',
    'Rispondi SOLO con un oggetto JSON con questa struttura esatta:',
    '{"riepilogo":"2-3 frasi concrete con numeri","consigli":["max 3 consigli pratici e specifici"],"alert_ai":["eventuali note sintetiche su categorie in sforamento o spese anomale"]}',
    'Dati:',
    JSON.stringify(summaryInput),
  ].join('\n');

  const aiObj = callGeminiJson(cfg, prompt, 0.35);
  const report = {
    id: 'REP_' + Date.now(),
    dataGenerazione: new Date().toISOString().replace('T', ' ').slice(0, 19),
    periodoDa: periodFrom,
    periodoA: refDate,
    riepilogo: String(aiObj.riepilogo || ''),
    consigli: Array.isArray(aiObj.consigli) ? aiObj.consigli.slice(0, 3).map(String) : [],
    alertAi: Array.isArray(aiObj.alert_ai) ? aiObj.alert_ai.slice(0, 5).map(String) : [],
  };

  const sheet = ss.getSheetByName(SHEET_NAMES.REPORTS);
  sheet.appendRow([
    report.id,
    report.dataGenerazione,
    report.periodoDa,
    report.periodoA,
    report.riepilogo,
    JSON.stringify(report.consigli),
    JSON.stringify(report.alertAi),
  ]);

  return report;
}

function handleGenerateWeeklyReport() {
  const cfg = getScriptConfig();
  const ss = getSpreadsheet();
  const report = generateAndSaveWeeklyReport(ss, cfg);
  return {
    ok: true,
    report: report,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

// ---------------------------------------------------------------------------
// 10. Azioni CRUD (Transazioni, Contanti, Regole, Spese Future, Config)
// ---------------------------------------------------------------------------

function handleGetDashboard() {
  const ss = getSpreadsheet();
  return buildDashboardResponse(ss);
}

function buildDashboardResponse(ss) {
  const transactions = readTransactions(ss);
  const configMap = readConfigMap(ss);
  const futureExpenses = readFutureExpenses(ss);
  const reports = readReports(ss);
  const rules = readRules(ss);
  let lastSyncStats = null;
  if (configMap.ultimo_sync_stats) {
    try { lastSyncStats = JSON.parse(configMap.ultimo_sync_stats); } catch (_) {}
  }
  const dashboard = computeDashboardPayload(
    transactions,
    configMap,
    futureExpenses,
    reports,
    rules,
    lastSyncStats
  );
  return { ok: true, dashboard: dashboard };
}

function handleGetTransactions(payload) {
  const ss = getSpreadsheet();
  let txs = readTransactions(ss);
  const filter = String(payload.filter || 'all');
  const account = String(payload.account || 'all');
  const search = normalizeDesc(payload.search || '');
  const page = Math.max(1, parseInt(payload.page, 10) || 1);
  const pageSize = Math.min(200, Math.max(10, parseInt(payload.pageSize, 10) || 40));

  if (account !== 'all') {
    txs = txs.filter((t) => t.Conto === account);
  }
  if (filter === 'review') {
    txs = txs.filter((t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || t.Fonte_Categoria === 'Da_Categorizzare');
  } else if (filter === 'pending') {
    txs = txs.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare');
  } else if (filter === 'ai') {
    txs = txs.filter((t) => t.Fonte_Categoria === 'AI');
  } else if (filter === 'verifica') {
    txs = txs.filter((t) => t.Flag_Verifica === 'Verifica');
  } else if (filter === 'cash') {
    txs = txs.filter((t) => t.Conto === 'Contanti');
  }
  if (search) {
    txs = txs.filter((t) =>
      normalizeDesc(t.Descrizione).indexOf(search) !== -1 ||
      normalizeDesc(t.Dettaglio_Raw).indexOf(search) !== -1 ||
      normalizeDesc(t.Categoria).indexOf(search) !== -1
    );
  }

  txs.sort((a, b) => b.Timestamp.localeCompare(a.Timestamp));
  const total = txs.length;
  const start = (page - 1) * pageSize;
  const items = txs.slice(start, start + pageSize).map((t) => ({
    ID_Hash: t.ID_Hash,
    Data: t.Data,
    Timestamp: t.Timestamp,
    Conto: t.Conto,
    Tipo: t.Tipo,
    Conto_Destinazione: t.Conto_Destinazione,
    Descrizione: t.Descrizione,
    Importo_Lordo: t.Importo_Lordo,
    Costo: t.Costo,
    Importo_Netto: t.Importo_Netto,
    Categoria: t.Categoria,
    Fonte_Categoria: t.Fonte_Categoria,
    Flag_Verifica: t.Flag_Verifica,
  }));

  return { ok: true, items: items, total: total, page: page, pageSize: pageSize };
}

function handleAddCashTransaction(payload) {
  const ss = getSpreadsheet();
  const direction = String(payload.direction || 'Uscita') === 'Entrata' ? 'Entrata' : 'Uscita';
  const amountAbs = round2(Math.abs(parseNumberEU(payload.amount)));
  if (amountAbs <= 0) throw new Error('Inserisci un importo maggiore di 0.');
  const parsedDate = parseDateFlexible(payload.date || todayIso());
  if (!parsedDate) throw new Error('Data non valida.');
  const category = String(payload.category || (direction === 'Entrata' ? 'Extra (13ª / 14ª / Regali)' : 'Regali & Altro')).trim();
  const note = String(payload.note || (direction === 'Entrata' ? 'Entrata contanti' : 'Spesa contanti')).trim();
  const signed = direction === 'Entrata' ? amountAbs : -amountAbs;
  const nonce = Date.now() + '_' + Math.floor(Math.random() * 10000);

  const tx = {
    ID_Hash: sha256Hex(`Contanti|${parsedDate.isoDate}|${Math.round(signed * 100)}|${normalizeDesc(note)}|${nonce}`),
    Data: parsedDate.isoDate,
    Timestamp: `${parsedDate.isoDate} ${new Date().toTimeString().slice(0, 8)}`,
    Conto: 'Contanti',
    Tipo: direction,
    Conto_Destinazione: '',
    Descrizione: note,
    Dettaglio_Raw: 'Manuale | ' + note,
    Importo_Lordo: signed,
    Costo: 0,
    Importo_Netto: signed,
    Saldo_Dopo: null,
    Categoria: category,
    Fonte_Categoria: 'Manuale',
    Flag_Verifica: '',
  };

  ss.getSheetByName(SHEET_NAMES.TX).appendRow(txToRow(tx));
  return {
    ok: true,
    idHash: tx.ID_Hash,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleReconcileCashBalance(payload) {
  const ss = getSpreadsheet();
  const targetBalance = round2(parseNumberEU(payload.targetBalance));
  if (!isFinite(targetBalance) || targetBalance < 0) {
    throw new Error('Inserisci un saldo reale contanti valido (0 o superiore).');
  }
  const parsedDate = parseDateFlexible(payload.date || todayIso());
  if (!parsedDate) throw new Error('Data non valida.');

  const configMap = readConfigMap(ss);
  const cashInit = round2(parseNumberEU(configMap.contanti_iniziali || 0));
  const allTx = readTransactions(ss);
  let currentCash = cashInit;
  allTx.forEach((t) => {
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      currentCash = round2(currentCash + Math.abs(t.Importo_Lordo));
    } else if (t.Conto === 'Contanti') {
      currentCash = round2(currentCash + t.Importo_Netto);
    }
  });

  const delta = round2(targetBalance - currentCash);
  if (Math.abs(delta) < 0.01) {
    return {
      ok: true,
      adjusted: 0,
      newBalance: currentCash,
      dashboard: buildDashboardResponse(ss).dashboard,
    };
  }

  const direction = delta < 0 ? 'Uscita' : 'Entrata';
  const defaultCat = delta < 0 ? 'Regali & Altro' : 'Extra (13ª / 14ª / Regali)';
  const category = String(payload.category || defaultCat).trim();
  const note = String(payload.note || 'Spese generiche pregresse (allineamento contanti)').trim();
  const nonce = Date.now() + '_' + Math.floor(Math.random() * 10000);

  const tx = {
    ID_Hash: sha256Hex(`Contanti|RECON|${parsedDate.isoDate}|${Math.round(delta * 100)}|${normalizeDesc(note)}|${nonce}`),
    Data: parsedDate.isoDate,
    Timestamp: `${parsedDate.isoDate} ${new Date().toTimeString().slice(0, 8)}`,
    Conto: 'Contanti',
    Tipo: direction,
    Conto_Destinazione: '',
    Descrizione: note,
    Dettaglio_Raw: 'Rettifica | ' + note,
    Importo_Lordo: delta,
    Costo: 0,
    Importo_Netto: delta,
    Saldo_Dopo: null,
    Categoria: category,
    Fonte_Categoria: 'Manuale',
    Flag_Verifica: '',
  };

  ss.getSheetByName(SHEET_NAMES.TX).appendRow(txToRow(tx));
  return {
    ok: true,
    idHash: tx.ID_Hash,
    adjusted: delta,
    newBalance: targetBalance,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleUpdateTransaction(payload) {
  const ss = getSpreadsheet();
  const idHash = String(payload.idHash || '').trim();
  const newCat = String(payload.category || '').trim();
  if (!idHash || !newCat) throw new Error('Parametri mancanti per aggiornamento transazione.');

  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  const target = allTx.find((t) => t.ID_Hash === idHash);
  if (!target) throw new Error('Movimento non trovato.');

  function applyCategoryChange(tx, cat) {
    tx.Categoria = cat;
    tx.Fonte_Categoria = 'Manuale';
    tx.Flag_Verifica = '';
    if (cat === 'Versamento PAC') {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'PAC';
    } else if (cat === 'Giroconto Revolut') {
      tx.Tipo = tx.Conto === 'Revolut' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
      tx.Conto_Destinazione = 'Revolut';
    } else if (cat === 'Prelievo Contanti') {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'Contanti';
    } else if (CATEGORIES_IN.indexOf(cat) !== -1) {
      tx.Tipo = tx.Conto === 'Revolut' && tx.Tipo === 'Entrata_Partner' ? 'Entrata_Partner' : 'Entrata';
      tx.Conto_Destinazione = '';
    } else {
      tx.Tipo = 'Uscita';
      tx.Conto_Destinazione = '';
    }
  }

  applyCategoryChange(target, newCat);
  txSheet.getRange(target._row, 5, 1, 2).setValues([[target.Tipo, target.Conto_Destinazione]]);
  txSheet.getRange(target._row, 13, 1, 3).setValues([[target.Categoria, target.Fonte_Categoria, target.Flag_Verifica]]);

  let updatedCount = 1;

  if (payload.saveRule && String(payload.saveRule.pattern || '').trim() !== '') {
    const rawPattern = String(payload.saveRule.pattern).trim();
    // Verifica validità regex
    new RegExp(rawPattern, 'i');
    const ruleId = 'M_' + Date.now();
    const tipoOverride = (newCat === 'Versamento PAC' || newCat === 'Giroconto Revolut' || newCat === 'Prelievo Contanti')
      ? 'Giroconto'
      : '';
    const destOverride = newCat === 'Versamento PAC' ? 'PAC'
      : (newCat === 'Giroconto Revolut' ? 'Revolut'
      : (newCat === 'Prelievo Contanti' ? 'Contanti' : ''));

    ss.getSheetByName(SHEET_NAMES.RULES).appendRow([
      ruleId, rawPattern, newCat, tipoOverride, destOverride, 'Manuale',
    ]);

    if (payload.saveRule.applyExisting) {
      const re = new RegExp(rawPattern, 'i');
      allTx.forEach((tx) => {
        if (tx.ID_Hash === target.ID_Hash || tx.Fonte_Categoria === 'Manuale') return;
        if (re.test(tx.Descrizione) || re.test(tx.Dettaglio_Raw)) {
          applyCategoryChange(tx, newCat);
          txSheet.getRange(tx._row, 5, 1, 2).setValues([[tx.Tipo, tx.Conto_Destinazione]]);
          txSheet.getRange(tx._row, 13, 1, 3).setValues([[tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica]]);
          updatedCount++;
        }
      });
    }
  }

  return {
    ok: true,
    updatedCount: updatedCount,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleSaveFutureExpense(payload) {
  const ss = getSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  const titolo = String(payload.titolo || '').trim();
  const importo = round2(Math.abs(parseNumberEU(payload.importo)));
  const parsedDate = parseDateFlexible(payload.dataPrevista || todayIso());
  const ricorrenza = String(payload.ricorrenza || 'singola').toLowerCase() === 'annuale' ? 'annuale' : 'singola';
  const note = String(payload.note || '').trim();
  const attiva = payload.attiva === undefined ? true : Boolean(payload.attiva);

  if (!titolo) throw new Error('Inserisci un titolo per la spesa futura.');
  if (importo <= 0) throw new Error('Inserisci un importo valido.');
  if (!parsedDate) throw new Error('Inserisci una data valida.');

  const id = String(payload.id || '').trim();
  if (id) {
    const existing = readFutureExpenses(ss).find((x) => x.id === id);
    if (existing) {
      sheet.getRange(existing._row, 1, 1, HEADERS.FUTURE.length).setValues([[
        id, titolo, importo, parsedDate.isoDate, ricorrenza, note, attiva,
      ]]);
      return { ok: true, id: id, dashboard: buildDashboardResponse(ss).dashboard };
    }
  }

  const newId = 'SF_' + Date.now();
  sheet.appendRow([newId, titolo, importo, parsedDate.isoDate, ricorrenza, note, attiva]);
  return { ok: true, id: newId, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleDeleteFutureExpense(payload) {
  const ss = getSpreadsheet();
  const id = String(payload.id || '').trim();
  const existing = readFutureExpenses(ss).find((x) => x.id === id);
  if (existing) {
    ss.getSheetByName(SHEET_NAMES.FUTURE).deleteRow(existing._row);
  }
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleSaveConfig(payload) {
  const ss = getSpreadsheet();
  const allowed = ['pac_capitale_iniziale', 'contanti_iniziali', 'override_saldo_bbva', 'override_saldo_revolut'];
  const updates = {};
  allowed.forEach((k) => {
    if (Object.prototype.hasOwnProperty.call(payload, k)) {
      const v = payload[k];
      updates[k] = (v === '' || v === null || v === undefined) ? '' : String(round2(parseNumberEU(v)));
    }
  });
  setConfigValues(ss, updates);
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleDeleteRule(payload) {
  const ss = getSpreadsheet();
  const id = String(payload.id || '').trim();
  const existing = readRules(ss).find((r) => r.id === id);
  if (existing) {
    ss.getSheetByName(SHEET_NAMES.RULES).deleteRow(existing._row);
  }
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

// ---------------------------------------------------------------------------
// 11. Motore Analitico Multi-Anno (KPI, Saldo Medio Ponderato, Flussi, Alert)
// ---------------------------------------------------------------------------

function todayIso() {
  const now = new Date();
  return `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
}

function parseIsoToUtcMs(iso) {
  const p = String(iso || '').slice(0, 10).split('-');
  if (p.length !== 3) return NaN;
  return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

function msToIsoUtc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function addDaysIso(iso, days) {
  const ms = parseIsoToUtcMs(iso);
  if (isNaN(ms)) return iso;
  return msToIsoUtc(ms + days * 86400000);
}

function addMonthsIso(iso, months) {
  const p = String(iso || '').slice(0, 10).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1 + months, Number(p[2])));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function median(arr) {
  if (!arr || arr.length === 0) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function computeSalarySplit(allTx) {
  const salaryTx = allTx.filter((t) => t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base' && t.Importo_Netto > 0);
  if (salaryTx.length === 0) {
    return { baseMonthly: 0, extraByHash: {}, totalBaseByHash: {} };
  }
  const amounts = salaryTx.map((t) => t.Importo_Netto);
  const med = median(amounts);
  const threshold = med * 1.25;
  const ordinary = amounts.filter((a) => a <= threshold);
  const baseMonthly = ordinary.length > 0
    ? round2(ordinary.reduce((s, v) => s + v, 0) / ordinary.length)
    : round2(med);

  const extraByHash = {};
  const totalBaseByHash = {};
  salaryTx.forEach((t) => {
    if (t.Importo_Netto > baseMonthly * 1.25) {
      totalBaseByHash[t.ID_Hash] = baseMonthly;
      extraByHash[t.ID_Hash] = round2(t.Importo_Netto - baseMonthly);
    } else {
      totalBaseByHash[t.ID_Hash] = t.Importo_Netto;
      extraByHash[t.ID_Hash] = 0;
    }
  });
  return { baseMonthly: baseMonthly, extraByHash: extraByHash, totalBaseByHash: totalBaseByHash };
}

function computeAccountDailySeries(accountTx, startIso, endIso, isCumulativeCash, cashInitial) {
  const endMs = parseIsoToUtcMs(endIso);
  const startMs = parseIsoToUtcMs(startIso);
  if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
    return { avgBalance: isCumulativeCash ? round2(cashInitial) : 0, dailyMap: {}, endBalance: isCumulativeCash ? round2(cashInitial) : 0 };
  }

  const sorted = accountTx.slice().sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
  let ptr = 0;
  let currentBal = isCumulativeCash ? round2(cashInitial) : null;
  let firstActiveIso = isCumulativeCash ? startIso : null;

  // Avanza prima di startIso per trovare il saldo iniziale al giorno startIso - 1
  while (ptr < sorted.length && sorted[ptr].Data < startIso) {
    const t = sorted[ptr];
    if (isCumulativeCash) {
      currentBal = round2(currentBal + t._cashDelta);
    } else if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) {
      currentBal = t.Saldo_Dopo;
      firstActiveIso = startIso;
    }
    ptr++;
  }

  let sumBal = 0;
  let countDays = 0;
  const dailyMap = {};

  for (let ms = startMs; ms <= endMs; ms += 86400000) {
    const iso = msToIsoUtc(ms);
    while (ptr < sorted.length && sorted[ptr].Data === iso) {
      const t = sorted[ptr];
      if (isCumulativeCash) {
        currentBal = round2(currentBal + t._cashDelta);
      } else if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) {
        currentBal = t.Saldo_Dopo;
        if (!firstActiveIso) firstActiveIso = iso;
      }
      ptr++;
    }
    if (currentBal !== null) {
      dailyMap[iso] = currentBal;
      sumBal += currentBal;
      countDays++;
    }
  }

  return {
    avgBalance: countDays > 0 ? round2(sumBal / countDays) : 0,
    dailyMap: dailyMap,
    endBalance: currentBal === null ? 0 : round2(currentBal),
  };
}

function computeCanonicalPacTransfers(sortedAll) {
  const trEvents = [];
  const bbvaPacEvents = [];

  sortedAll.forEach((t) => {
    if (t.Conto === 'PAC' && t.Tipo === 'Versamento_PAC') {
      trEvents.push({
        ID_Hash: t.ID_Hash,
        Data: t.Data,
        Timestamp: t.Timestamp,
        amount: round2(t.Importo_Netto),
        source: 'TR',
      });
    } else if (t.Conto !== 'PAC' && t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'PAC') {
      bbvaPacEvents.push({
        ID_Hash: t.ID_Hash,
        Data: t.Data,
        Timestamp: t.Timestamp,
        amount: round2(Math.abs(t.Importo_Netto)),
        source: t.Conto,
      });
    }
  });

  const usedTr = {};
  const pairedBbvaHashes = {};
  const unmatchedBbva = [];

  bbvaPacEvents.forEach((b) => {
    const bMs = parseIsoToUtcMs(b.Data);
    let bestIdx = -1;
    let bestDelta = 999;
    for (let i = 0; i < trEvents.length; i++) {
      if (usedTr[i] || trEvents[i].amount <= 0) continue;
      if (Math.abs(trEvents[i].amount - b.amount) >= 0.02) continue;
      const deltaDays = Math.round((parseIsoToUtcMs(trEvents[i].Data) - bMs) / 86400000);
      if (deltaDays >= -2 && deltaDays <= 5 && Math.abs(deltaDays) < Math.abs(bestDelta)) {
        bestDelta = deltaDays;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      usedTr[bestIdx] = true;
      pairedBbvaHashes[b.ID_Hash] = true;
    } else {
      unmatchedBbva.push(b);
    }
  });

  const canonicalEvents = trEvents.concat(unmatchedBbva).sort((a, b) =>
    String(a.Timestamp || a.Data).localeCompare(String(b.Timestamp || b.Data))
  );
  return { canonicalEvents: canonicalEvents, pairedBbvaHashes: pairedBbvaHashes };
}

function computeDashboardPayload(allTx, configMap, futureExpenses, reports, rules, lastSyncStats) {
  const pacInit = round2(parseNumberEU(configMap.pac_capitale_iniziale || 0));
  const cashInit = round2(parseNumberEU(configMap.contanti_iniziali || 0));
  const overrideBbva = configMap.override_saldo_bbva !== '' && configMap.override_saldo_bbva !== undefined
    ? round2(parseNumberEU(configMap.override_saldo_bbva))
    : null;
  const overrideRev = configMap.override_saldo_revolut !== '' && configMap.override_saldo_revolut !== undefined
    ? round2(parseNumberEU(configMap.override_saldo_revolut))
    : null;

  const sortedAll = allTx.slice().sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  // Deduplica automatica BBVA <-> Trade Republic (zero doppi conteggi)
  const pacCanonical = computeCanonicalPacTransfers(sortedAll);
  const pacContribTotal = round2(pacCanonical.canonicalEvents.reduce((s, e) => s + e.amount, 0));

  // Saldi attuali dei 4 silos
  let bbvaTip = 0;
  let revTip = 0;
  const cashEvents = [];

  sortedAll.forEach((t) => {
    if (t.Conto === 'BBVA' && t.Saldo_Dopo !== null) bbvaTip = t.Saldo_Dopo;
    if (t.Conto === 'Revolut' && t.Saldo_Dopo !== null) revTip = t.Saldo_Dopo;
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      // L'importo prelevato fisicamente in banconote è Importo_Lordo (al lordo di eventuali commissioni ATM)
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

  const bbvaBalance = overrideBbva !== null ? overrideBbva : round2(bbvaTip);
  const revFullBalance = overrideRev !== null ? overrideRev : round2(revTip);
  const pacBalance = round2(pacInit + pacContribTotal);
  const cashBalance = round2(cashInit + cashEvents.reduce((s, e) => s + e._cashDelta, 0));

  const silosBase = {
    bbva: bbvaBalance,
    revolut100: revFullBalance,
    revolut50: round2(revFullBalance * 0.5),
    pac: pacBalance,
    contanti: cashBalance,
    netWorth50: round2(bbvaBalance + revFullBalance * 0.5 + pacBalance + cashBalance),
    netWorth100: round2(bbvaBalance + revFullBalance + pacBalance + cashBalance),
    liquidity50: round2(bbvaBalance + revFullBalance * 0.5 + cashBalance),
    liquidity100: round2(bbvaBalance + revFullBalance + cashBalance),
  };

  const salaryInfo = computeSalarySplit(sortedAll);
  const bbvaTxAll = sortedAll.filter((t) => t.Conto === 'BBVA');
  const revTxAll = sortedAll.filter((t) => t.Conto === 'Revolut');
  const latestYear = lastDate.slice(0, 4);

  // Extra annuale (anno più recente nei dati)
  let extraAnnual13_14 = 0;
  let extraAnnualOther = 0;
  sortedAll.forEach((t) => {
    if (t.Data.slice(0, 4) !== latestYear) return;
    if (t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base') {
      extraAnnual13_14 = round2(extraAnnual13_14 + (salaryInfo.extraByHash[t.ID_Hash] || 0));
    } else if (t.Tipo === 'Entrata' && (t.Categoria === 'Extra (13ª / 14ª / Regali)' || t.Categoria === 'Extra (Interessi/Cashback)')) {
      extraAnnualOther = round2(extraAnnualOther + Math.max(0, t.Importo_Netto));
    }
  });
  const extraAnnualTotal = round2(extraAnnual13_14 + extraAnnualOther);

  function buildPeriodView(shareMode, periodKey) {
    const revFactor = shareMode === '50' ? 0.5 : 1.0;
    let startIso = earliestDate;
    if (periodKey === '3m') startIso = addMonthsIso(lastDate, -3);
    else if (periodKey === '6m') startIso = addMonthsIso(lastDate, -6);
    else if (periodKey === '12m') startIso = addMonthsIso(lastDate, -12);
    if (startIso < earliestDate) startIso = earliestDate;

    const pTx = sortedAll.filter((t) => t.Data >= startIso && t.Data <= lastDate);
    const daysSpan = Math.max(1, Math.round((parseIsoToUtcMs(lastDate) - parseIsoToUtcMs(startIso)) / 86400000) + 1);
    const monthsSpan = Math.max(1, daysSpan / 30.4375);

    // Serie giornaliere per saldo medio ponderato
    const bbvaDaily = computeAccountDailySeries(bbvaTxAll, startIso, lastDate, false, 0);
    const revDaily = computeAccountDailySeries(revTxAll, startIso, lastDate, false, 0);
    const cashDaily = computeAccountDailySeries(cashEvents, startIso, lastDate, true, cashInit);

    // Saldo medio combinato "Tutti"
    let sumCombined = 0;
    let daysCombined = 0;
    const sMs = parseIsoToUtcMs(startIso);
    const eMs = parseIsoToUtcMs(lastDate);
    for (let ms = sMs; ms <= eMs; ms += 86400000) {
      const iso = msToIsoUtc(ms);
      const hasAny = (bbvaDaily.dailyMap[iso] !== undefined) || (revDaily.dailyMap[iso] !== undefined);
      if (!hasAny) continue;
      const bVal = bbvaDaily.dailyMap[iso] !== undefined ? bbvaDaily.dailyMap[iso] : 0;
      const rVal = revDaily.dailyMap[iso] !== undefined ? revDaily.dailyMap[iso] * revFactor : 0;
      const cVal = cashDaily.dailyMap[iso] !== undefined ? cashDaily.dailyMap[iso] : cashInit;
      sumCombined += (bVal + rVal + cVal);
      daysCombined++;
    }
    const avgAll = daysCombined > 0 ? round2(sumCombined / daysCombined) : 0;

    // Aggregazioni entrate, uscite, flussi e categorie
    let totalExpenses = 0;
    let totalRefunds = 0;
    let totalIncome = 0;
    let totalBaseIncome = 0;
    let totalExtraPeriod = 0;
    let flowToRevolut = 0;
    let flowToPac = 0;
    let bbvaToPac = 0;
    let flowToCash = 0;
    let bbvaDirectOut = 0;

    const catMap = {};
    const monthlyFlows = {};

    function ensureMonth(ym) {
      if (!monthlyFlows[ym]) {
        monthlyFlows[ym] = { month: ym, toRevolut: 0, toPac: 0, toCash: 0, expenses: 0, income: 0 };
      }
      return monthlyFlows[ym];
    }

    pacCanonical.canonicalEvents.forEach((ev) => {
      if (ev.Data >= startIso && ev.Data <= lastDate) {
        flowToPac = round2(flowToPac + ev.amount);
        const mp = ensureMonth(ev.Data.slice(0, 7));
        mp.toPac = round2(mp.toPac + ev.amount);
      }
    });

    const accountStats = {
      all: { avgBalance: avgAll, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      BBVA: { avgBalance: bbvaDaily.avgBalance, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Revolut: { avgBalance: round2(revDaily.avgBalance * revFactor), expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Contanti: { avgBalance: cashDaily.avgBalance, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
    };

    pTx.forEach((t) => {
      const ym = t.Data.slice(0, 7);
      const m = ensureMonth(ym);
      const factor = t.Conto === 'Revolut' ? revFactor : 1.0;

      if (t.Tipo === 'Versamento_PAC') {
        return;
      }

      if (t.Tipo === 'Giroconto') {
        const absAmt = round2(Math.abs(t.Importo_Netto));
        if (t.Conto === 'BBVA' && t.Conto_Destinazione === 'Revolut') {
          flowToRevolut = round2(flowToRevolut + absAmt);
          m.toRevolut = round2(m.toRevolut + absAmt);
        } else if (t.Conto_Destinazione === 'PAC') {
          if (t.Conto === 'BBVA') bbvaToPac = round2(bbvaToPac + absAmt);
        } else if (t.Conto_Destinazione === 'Contanti') {
          const atmLordo = round2(Math.abs(t.Importo_Lordo));
          flowToCash = round2(flowToCash + atmLordo);
          m.toCash = round2(m.toCash + atmLordo);
          // Se su Revolut c'è una commissione ATM separata (Costo > 0), contala come spesa bancaria
          if (t.Costo > 0) {
            const feeScaled = round2(t.Costo * factor);
            totalExpenses = round2(totalExpenses + feeScaled);
            catMap['Regali & Altro'] = round2((catMap['Regali & Altro'] || 0) + feeScaled);
            accountStats[t.Conto].expenses = round2(accountStats[t.Conto].expenses + feeScaled);
            accountStats.all.expenses = round2(accountStats.all.expenses + feeScaled);
            m.expenses = round2(m.expenses + feeScaled);
          }
        }
        return;
      }

      if (t.Tipo === 'Giroconto_In' || t.Tipo === 'Entrata_Partner' || t.Tipo === 'Entrata_AltraCarta') {
        return;
      }

      if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
        const refAmt = round2(Math.abs(t.Importo_Netto) * factor);
        totalRefunds = round2(totalRefunds + refAmt);
        return;
      }

      if (t.Tipo === 'Entrata') {
        const incAmt = round2(Math.max(0, t.Importo_Netto) * factor);
        totalIncome = round2(totalIncome + incAmt);
        m.income = round2(m.income + incAmt);
        if (t.Categoria === 'Stipendio Base') {
          totalBaseIncome = round2(totalBaseIncome + (salaryInfo.totalBaseByHash[t.ID_Hash] || incAmt));
          totalExtraPeriod = round2(totalExtraPeriod + (salaryInfo.extraByHash[t.ID_Hash] || 0));
        } else if (t.Categoria === 'Extra (13ª / 14ª / Regali)' || t.Categoria === 'Extra (Interessi/Cashback)') {
          totalExtraPeriod = round2(totalExtraPeriod + incAmt);
        }
        return;
      }

      if (t.Tipo === 'Uscita') {
        const expAmt = round2(Math.abs(t.Importo_Netto) * factor);
        totalExpenses = round2(totalExpenses + expAmt);
        m.expenses = round2(m.expenses + expAmt);
        catMap[t.Categoria] = round2((catMap[t.Categoria] || 0) + expAmt);
        if (t.Conto === 'BBVA') bbvaDirectOut = round2(bbvaDirectOut + expAmt);

        const acc = accountStats[t.Conto];
        if (acc) {
          acc.expenses = round2(acc.expenses + expAmt);
          acc.txCount++;
          acc.categories[t.Categoria] = round2((acc.categories[t.Categoria] || 0) + expAmt);
          acc.topExpenses.push({
            id: t.ID_Hash,
            date: t.Data,
            desc: t.Descrizione,
            account: t.Conto,
            category: t.Categoria,
            amount: expAmt,
          });
        }
        accountStats.all.expenses = round2(accountStats.all.expenses + expAmt);
        accountStats.all.txCount++;
        accountStats.all.categories[t.Categoria] = round2((accountStats.all.categories[t.Categoria] || 0) + expAmt);
        accountStats.all.topExpenses.push({
          id: t.ID_Hash,
          date: t.Data,
          desc: t.Descrizione,
          account: t.Conto,
          category: t.Categoria,
          amount: expAmt,
        });
      }
    });

    const netExpenses = round2(Math.max(0, totalExpenses - totalRefunds));
    const avgMonthlyExp = round2(netExpenses / monthsSpan);
    const avgMonthlyIncome = round2(totalIncome / monthsSpan);
    const avgMonthlyPac = round2(flowToPac / monthsSpan);
    const savingsRate = totalIncome > 0 ? round2(((totalIncome - netExpenses) / totalIncome) * 100) : 0;
    const liquidity = shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100;
    const runwayMonths = avgMonthlyExp > 0 ? round2(liquidity / avgMonthlyExp) : 0;

    // Formatta categorie ordinate
    function formatCats(mapObj, totalRef) {
      return Object.keys(mapObj)
        .map((k) => ({
          name: k,
          amount: mapObj[k],
          pct: totalRef > 0 ? round2((mapObj[k] / totalRef) * 100) : 0,
        }))
        .sort((a, b) => b.amount - a.amount);
    }

    const categoriesSorted = formatCats(catMap, totalExpenses);
    ['all', 'BBVA', 'Revolut', 'Contanti'].forEach((k) => {
      accountStats[k].categories = formatCats(accountStats[k].categories, accountStats[k].expenses);
      accountStats[k].topExpenses.sort((a, b) => b.amount - a.amount);
      accountStats[k].topExpenses = accountStats[k].topExpenses.slice(0, 10);
    });

    // Serie mensile flussi ordinata
    const monthlySeries = Object.keys(monthlyFlows)
      .sort()
      .map((ym) => monthlyFlows[ym]);

    // Sankey: Entrate BBVA -> Revolut / PAC (da BBVA) / Contanti / Spese dirette BBVA / Resta in BBVA
    const bbvaInTotal = round2(
      pTx
        .filter((t) => t.Conto === 'BBVA' && t.Tipo === 'Entrata')
        .reduce((s, t) => s + Math.max(0, t.Importo_Netto), 0)
    );
    const bbvaOutTotal = round2(flowToRevolut + bbvaToPac + flowToCash + bbvaDirectOut);
    const bbvaRetained = round2(Math.max(0, bbvaInTotal - bbvaOutTotal));
    const sankeyLinks = [];
    if (flowToRevolut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Revolut', value: flowToRevolut });
    if (bbvaToPac > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'PAC (Versato)', value: bbvaToPac });
    if (flowToCash > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Contanti', value: flowToCash });
    if (bbvaDirectOut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Spese dirette BBVA', value: bbvaDirectOut });
    if (bbvaRetained > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Risparmio su BBVA', value: bbvaRetained });

    // Alert automatici: ultimi 7gg vs media settimanale ultime 8 settimane precedenti
    const weekStart = addDaysIso(lastDate, -6);
    const prev8Start = addDaysIso(weekStart, -56);
    const prev8End = addDaysIso(weekStart, -1);
    const last7ByCat = {};
    const prev8ByCat = {};
    const recent14Tx = [];
    const recent14Start = addDaysIso(lastDate, -13);
    const allAmountsByCat = {};

    sortedAll.forEach((t) => {
      if (t.Tipo !== 'Uscita') return;
      const factor = t.Conto === 'Revolut' ? revFactor : 1.0;
      const amt = round2(Math.abs(t.Importo_Netto) * factor);
      if (!allAmountsByCat[t.Categoria]) allAmountsByCat[t.Categoria] = [];
      allAmountsByCat[t.Categoria].push(amt);

      if (t.Data >= weekStart && t.Data <= lastDate) {
        last7ByCat[t.Categoria] = round2((last7ByCat[t.Categoria] || 0) + amt);
      } else if (t.Data >= prev8Start && t.Data <= prev8End) {
        prev8ByCat[t.Categoria] = round2((prev8ByCat[t.Categoria] || 0) + amt);
      }
      if (t.Data >= recent14Start && t.Data <= lastDate) {
        recent14Tx.push({ tx: t, amt: amt });
      }
    });

    const weeklyComparison = [];
    const alerts = [];
    const allCats = {};
    Object.keys(last7ByCat).forEach((c) => { allCats[c] = true; });
    Object.keys(prev8ByCat).forEach((c) => { allCats[c] = true; });

    Object.keys(allCats).forEach((cat) => {
      const w7 = round2(last7ByCat[cat] || 0);
      const avgW = round2((prev8ByCat[cat] || 0) / 8);
      const deltaPct = avgW > 0 ? round2(((w7 - avgW) / avgW) * 100) : (w7 > 0 ? 100 : 0);
      weeklyComparison.push({ category: cat, last7: w7, weeklyAvg8: avgW, deltaPct: deltaPct });
      if (avgW > 0 && w7 >= 15 && deltaPct >= 25) {
        alerts.push({
          type: 'spike',
          severity: deltaPct >= 60 ? 'high' : 'medium',
          category: cat,
          message: `${cat}: +${Math.round(deltaPct)}% negli ultimi 7 giorni rispetto alla media (${w7.toFixed(0)}€ vs ${avgW.toFixed(0)}€/sett)`,
        });
      }
    });
    weeklyComparison.sort((a, b) => b.last7 - a.last7);

    // Alert spese singole anomale ultimi 14gg
    recent14Tx.forEach(({ tx, amt }) => {
      const medCat = median(allAmountsByCat[tx.Categoria] || []);
      if (amt >= 100 && ((medCat > 0 && amt >= medCat * 2.5) || amt >= 250)) {
        alerts.push({
          type: 'outlier',
          severity: amt >= 250 ? 'high' : 'medium',
          category: tx.Categoria,
          message: `Spesa elevata: ${tx.Descrizione} (${amt.toFixed(2)}€ il ${tx.Data}, ${tx.Conto})`,
        });
      }
    });

    const revBal = round2(silosBase.revolut100 * revFactor);
    const netWorth = round2(silosBase.bbva + revBal + silosBase.pac + silosBase.contanti);

    return {
      periodKey: periodKey,
      startDate: startIso,
      endDate: lastDate,
      monthsSpan: round2(monthsSpan),
      silos: {
        bbva: silosBase.bbva,
        revolut: revBal,
        pac: silosBase.pac,
        contanti: silosBase.contanti,
        total: netWorth,
      },
      kpis: {
        netWorth: netWorth,
        liquidity: liquidity,
        baseMonthlySalary: salaryInfo.baseMonthly,
        extraAnnual: extraAnnualTotal,
        extraAnnual13_14: extraAnnual13_14,
        extraAnnualOther: extraAnnualOther,
        extraPeriod: totalExtraPeriod,
        totalIncome: totalIncome,
        totalBaseIncome: totalBaseIncome,
        totalExpenses: totalExpenses,
        totalRefunds: totalRefunds,
        netExpenses: netExpenses,
        avgMonthlyExpenses: avgMonthlyExp,
        avgMonthlyIncome: avgMonthlyIncome,
        savingsRate: savingsRate,
        runwayMonths: runwayMonths,
      },
      flows: {
        toRevolut: flowToRevolut,
        toPac: flowToPac,
        toCash: flowToCash,
        bbvaDirectOut: bbvaDirectOut,
        bbvaInTotal: bbvaInTotal,
        bbvaRetained: bbvaRetained,
        monthly: monthlySeries,
        sankeyLinks: sankeyLinks,
      },
      categories: categoriesSorted,
      accountDetails: accountStats,
      alerts: alerts.slice(0, 6),
      weeklyComparison: weeklyComparison,
    };
  }

  const views = {
    '50': {
      '3m': buildPeriodView('50', '3m'),
      '6m': buildPeriodView('50', '6m'),
      '12m': buildPeriodView('50', '12m'),
      all: buildPeriodView('50', 'all'),
    },
    '100': {
      '3m': buildPeriodView('100', '3m'),
      '6m': buildPeriodView('100', '6m'),
      '12m': buildPeriodView('100', '12m'),
      all: buildPeriodView('100', 'all'),
    },
  };

  // Base per proiezioni future (su ultimi 12m disponibili o intero storico)
  function buildProjectionBase(shareMode) {
    const v12 = views[shareMode]['12m'];
    const m = Math.max(1, v12.monthsSpan);
    const pacMonthly = round2(v12.flows.toPac / m);
    const netLiquidSavingsMonthly = round2((v12.kpis.totalIncome - v12.kpis.netExpenses - v12.flows.toPac) / m);
    return {
      referenceDate: lastDate,
      pacCurrent: silosBase.pac,
      liquidityCurrent: shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100,
      pacMonthly: pacMonthly,
      netLiquidSavingsMonthly: netLiquidSavingsMonthly,
      avgMonthlyIncome: v12.kpis.avgMonthlyIncome,
      avgMonthlyExpenses: v12.kpis.avgMonthlyExpenses,
    };
  }

  const pendingAICount = countPendingAI(sortedAll);
  const reviewCount = sortedAll.filter(
    (t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || t.Fonte_Categoria === 'Da_Categorizzare'
  ).length;
  const verificaOnlyCount = sortedAll.filter((t) => t.Flag_Verifica === 'Verifica').length;

  return {
    meta: {
      version: APP_VERSION,
      mode: 'live',
      earliestDate: earliestDate,
      lastDate: lastDate,
      latestYear: latestYear,
      totalTransactions: sortedAll.length,
      pendingAICount: pendingAICount,
      reviewCount: reviewCount,
      verificaOnlyCount: verificaOnlyCount,
      lastSync: configMap.ultimo_sync || '',
      lastSyncStats: lastSyncStats || null,
    },
    silosBase: silosBase,
    views: views,
    projectionBase: {
      '50': buildProjectionBase('50'),
      '100': buildProjectionBase('100'),
    },
    config: {
      pac_capitale_iniziale: pacInit,
      contanti_iniziali: cashInit,
      override_saldo_bbva: configMap.override_saldo_bbva || '',
      override_saldo_revolut: configMap.override_saldo_revolut || '',
    },
    futureExpenses: futureExpenses,
    reports: reports,
    rules: rules.map((r) => ({
      id: r.id,
      pattern: r.pattern,
      categoria: r.categoria,
      origine: r.origine,
    })),
    categories: {
      out: CATEGORIES_OUT,
      in: CATEGORIES_IN,
      internal: CATEGORIES_INTERNAL,
    },
  };
}
