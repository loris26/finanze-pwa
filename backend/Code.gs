/**
 * Finanze Silos PWA — Backend Google Apps Script (V8)
 *
 * Architettura zero-costi:
 * - Database: Google Sheets (5 fogli creati automaticamente da setupSheets()).
 * - Ingestion: Google Drive (legge file .xlsx BBVA, .xlsx Webank, .csv Revolut e .csv Trade Republic dalla cartella
 *   configurata in DRIVE_FOLDER_ID e dalle relative sottocartelle dirette, esclusa Archivio).
 * - AI: Google Gemini API (categorizzazione a chunk degli sconosciuti + report settimanale).
 *
 * Tutte le chiavi e i parametri personali vivono ESCLUSIVAMENTE nelle Script Properties:
 *   APP_TOKEN, DRIVE_FOLDER_ID, GEMINI_API_KEY, GEMINI_MODEL,
 *   USER_CARD_LAST4, PARTNER_CARD_LAST4, USER_NAME_MATCH, PARTNER_NAME_MATCH
 */

const APP_VERSION = '3.1.0';
const MAX_EXEC_MS = 230000; // Margine di sicurezza rispetto al limite di 6 min di Apps Script
const GEMINI_CHUNK_SIZE = 60;
const GEMINI_SEARCH_CHUNK_SIZE = 20;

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
    'Origine', 'Stato', 'Pattern_Match', 'Conto_Previsto',
  ],
  REPORTS: [
    'ID', 'Data_Generazione', 'Periodo_Da', 'Periodo_A', 'Riepilogo', 'Consigli_JSON', 'Alert_AI_JSON', 'Tipo_Report',
  ],
  CONFIG: [
    'Chiave', 'Valore', 'Descrizione',
  ],
};

const CATEGORIES_OUT = [
  'Casa',
  'Supermercato',
  'Alimentari & Botteghe',
  'Bar & Caffè',
  'Ristoranti & Delivery',
  'Carburante',
  'Auto & Moto',
  'Trasporti Pubblici',
  'Abbigliamento & Scarpe',
  'Cura Personale',
  'Salute & Farmacia',
  'Sport & Fitness',
  'Viaggi & Vacanze',
  'Svago & Uscite',
  'Shopping & Tech',
  'Abbonamenti Digitali',
  'Regali',
  'Altro',
];

const LEGACY_CATEGORY_MAP = {
  'Casa & Bollette': 'Casa',
  'Regali & Altro': 'Altro',
  'Salute': 'Salute & Farmacia',
  'Bar & Ristoranti': 'Ristoranti & Delivery',
  'Auto & Trasporti': 'Auto & Moto',
  'Shopping Online': 'Shopping & Tech',
  'Abbigliamento & Cura': 'Abbigliamento & Scarpe',
  'Svago & Viaggi': 'Svago & Uscite',
  'Abbonamenti & Tech': 'Abbonamenti Digitali',
};

const CATEGORIES_IN = [
  'Stipendio Base',
  'Extra (13ª / 14ª / Regali)',
  'Extra (Interessi/Cashback)',
  'Rimborsi',
];

const CATEGORIES_INTERNAL = [
  'Giroconto Revolut',
  'Giroconto Webank',
  'Giroconto BBVA',
  'Versamento PAC',
  'Prelievo Contanti',
];

const DEFAULT_TOKEN_USAGE = {
  total: 0,
  input: 0,
  output: 0,
  bySource: { categorizzazione: 0, chat: 0, report: 0 },
  calls: 0,
  updatedAt: '',
};

const DEFAULT_CONFIG = [
  ['pac_capitale_iniziale', '0', 'Capitale già versato nel PAC / Conto Titoli prima dei file importati (EUR)'],
  ['contanti_iniziali', '0', 'Contanti posseduti prima dei file importati (EUR)'],
  ['webank_iniziale', '0', 'Saldo iniziale Webank prima dei file importati (EUR)'],
  ['override_saldo_bbva', '', 'Override manuale opzionale saldo BBVA (lasciare vuoto per calcolo automatico)'],
  ['override_saldo_webank', '', 'Override manuale opzionale saldo Webank (lasciare vuoto per calcolo automatico)'],
  ['override_saldo_revolut', '', 'Override manuale opzionale saldo Revolut (lasciare vuoto per calcolo automatico)'],
  ['ultimo_sync', '', 'Data/ora ISO ultimo sync da Google Drive'],
  ['ultimo_sync_stats', '', 'JSON statistiche ultimo sync'],
  ['categorie_custom', '[]', 'JSON array categorie di spesa personalizzate approvate dall’utente'],
  ['proposte_categorie_ai', '[]', 'JSON array proposte nuove categorie AI in attesa di conferma'],
  ['stime_scartate', '[]', 'JSON array patternKey ricorrenti scartati nelle stime future'],
  ['ai_token_usage', JSON.stringify(DEFAULT_TOKEN_USAGE), 'Statistiche cumulative token Gemini AI consumati'],
  ['pac_mensile_prospetto', '200', 'Quota mensile PAC di default usata nel Prospetto Futuro (EUR)'],
  ['stipendio_prospetto', '', 'Override opzionale entrate/stipendio mensile nel Prospetto Futuro (vuoto = automatico)'],
  ['pac_rendimento_attuale_pct', '0', 'Rendimento attuale % inserito manualmente da Trade Republic per il Prospetto Futuro'],
  ['pac_rendimento_atteso_pct', '0', 'Rendimento annuo atteso % PAC usato nel Prospetto Futuro'],
  ['pac_usa_rendimento_attuale', 'false', 'Flag per applicare il rendimento attuale % Trade Republic al Patrimonio Netto e al silos PAC'],
  ['rimborsi_links', '[]', 'JSON array collegamenti rimborso-spesa verificati o ignorati manualmente'],
  ['categorie_out_config', '', 'JSON array categorie di spesa attive (rinomina/eliminazione di categorie standard e custom)'],
];

/**
 * Regole generiche iniziali (solo brand commerciali e parole chiave di categoria).
 * Nessun nome privato, datore di lavoro o numero carta reale.
 */
const DEFAULT_RULES = [
  // 1. Casa (affitto, condominio, bollette luce/gas/acqua/TARI, internet/telefonia, manutenzione)
  ['R001', 'affitto|canone\\s*locazione|locatore|condomini|mutuo\\s*casa', 'Casa', '', '', 'Default'],
  ['R002', 'octopus\\s*energy|enel(?!\\s*x\\s*way)|eni\\s*plenitude|a2a\\b|hera\\b|iren\\b|edison|acea\\b|sorgenia|illumia|ne\\s*n|acqua|abc\\s+napoli|tari\\b|ferramenta|leroy\\s*merlin|bricoman|brico|ikea|casalinghi|arredo|lavanderia|tintoria|elettric|idraulic|maisons\\s+du\\s+monde|jysk|kasanova', 'Casa', '', '', 'Default'],
  ['R003', '\\btim\\b|iliad|vodafone|wind\\s*tre|windtre|fastweb|ho\\.?\\s*mobile|very\\s*mobile|kena|poste\\s*mobile|fibra|sky\\s+wifi|tiscali|eolo\\b|spusu', 'Casa', '', '', 'Default'],
  // 2. Supermercato
  ['R004', 'conad|esselunga|coop\\b|lidl|eurospin|carrefour|pam\\b|supermercat|super[oò]|sole\\s*365|md\\s*discount|penny\\s*market|todis|deco\\b|famila|tigros|iperal|despar|sigma\\b|crai\\b|bennet|unes\\b|dok\\b|selex|aldi\\b|interspar|eurospar', 'Supermercato', '', '', 'Default'],
  // 3. Alimentari & Botteghe
  ['R005', 'caseificio|pescheria|macelleria|fruttivendolo|ortofrutta|salumeria|alimentari|forno\\b|panificio|panetteria|casa\\s+del\\s+pane|bottega\\s+del\\s+vino|enoteca|gastronomia|minimarket|market\\b|latteria|norcineria|pastificio|rosticceria|wine\\s*shop|torrefazione', 'Alimentari & Botteghe', '', '', 'Default'],
  // 4. Abbonamenti Digitali (prima di Shopping & Tech per matchare Amazon Prime)
  ['R006', 'netflix|spotify|dazn|disney\\+|amazon\\s*prime|prime\\s*video|youtube|apple\\.com/bill|icloud|google\\s*\\*?(cloud|one|play|workspace|storage)|microsoft|adobe|chatgpt|openai|github|playstation|xbox|nintendo|steam|patreon|substack|crunchyroll|nordvpn|dropbox|notion|canva', 'Abbonamenti Digitali', '', '', 'Default'],
  // 5. Ristoranti & Delivery (prima di Trasporti Pubblici per matchare Uber Eats)
  ['R007', 'uber\\s*eats|glovo|deliveroo|just\\s*eat|ristorant|pizzeri|trattori|osteri|bistrot|pub\\b|birreria|burger|mcdonald|kfc|sushi|ramen|pok[eè]|asian\\s+kitchen|kebab|piadineria|focacceria|take\\s*away|paninoteca|autogrill|cantina|terrazza|braceria|taverna|friggitoria|old\\s*wild\\s*west|roadhouse|chef\\s*express', 'Ristoranti & Delivery', '', '', 'Default'],
  // 6. Bar & Caffè
  ['R008', '\\bbar\\b|caffetteria|barcaffetteri|caf[eè]|coffee|pasticceria|gelat|cornetter|starbucks|granita|creperi|bakery|cioccolater|tea\\s*room|lounge\\s*bar', 'Bar & Caffè', '', '', 'Default'],
  // 7. Carburante (esclude Eni Plenitude già catturato da Casa)
  ['R009', '\\beni\\b(?!\\s*plenitude)|\\besso\\b|\\bq8\\b|tamoil|\\bshell\\b|ip\\s+italiana|ip\\s+station|flama\\s+petroli|petroli|carburant|benzina|gasolio|gpl|distributore|rifornimento|service\\s+station|enel\\s*x\\s*way|api\\s+ip|beyfin|repsol|agip', 'Carburante', '', '', 'Default'],
  // 8. Auto & Moto
  ['R010', 'telepass|unipolmove|tangenziale|autostrad|pedaggio|parchegg|easypark|mycicero|garage|sosta|meccanico|officina|gommista|gomme\\b|pneumatic|autoricambi|\\bmoto\\b|honda|yamaha|ducati|vespa|piaggio|revisione|autolavaggio|car\\s*wash|elettrauto|carrozzeria|assicurazione\\s+auto|rc\\s*auto|bollo\\s+auto|unipol|allianz|prima\\s+assic|conte\\.it|genialloyd|\\baxa\\b|generali|zurich|verti', 'Auto & Moto', '', '', 'Default'],
  // 9. Trasporti Pubblici
  ['R011', 'trenitalia|italo\\s*treno|\\bitalo\\b|ntv|unico\\s*campania|\\banm\\b|\\batac\\b|\\batm\\b|metro\\b|autobus|tram\\b|flixbus|free\\s*now|freenow|uber(?!\\s*eats)|taxi|traghetto|aliscafo|snav|caremar|alilauro|grimaldi|tirrenia|oasa\\b|m[eé]tropole|eav\\b|trenord|tper|gtt\\b', 'Trasporti Pubblici', '', '', 'Default'],
  // 10. Abbigliamento & Scarpe
  ['R012', 'zara\\b|h&m|uniqlo|bershka|pull&bear|stradivarius|\\bovs\\b|primark|zalando|asos|foot\\s*locker|nike|adidas|intimissimi|calzedonia|tezenis|benetton|mango|scarpe|calzature|abbigliamento|boutique|piazza\\s+italia|terr?anova|kiabi|jd\\s+sports|timberland|levi.?s|armani|sisley|doppelganger|gutteridge', 'Abbigliamento & Scarpe', '', '', 'Default'],
  // 11. Cura Personale
  ['R013', 'barbier|barber|parrucchier|hair\\b|salon|estetist|centro\\s+estetico|profumeria|sephora|douglas|tigot[aà]|acqua\\s*&\\s*sapone|kiko|cosmetici|\\bspa\\b|massaggi|nail|yves\\s+rocher|maquillage|caddy.?s|lush', 'Cura Personale', '', '', 'Default'],
  // 12. Salute & Farmacia
  ['R014', 'farmacia|parafarmacia|clinica|ospedale|laboratorio\\s+analisi|dentista|odontoiatr|ottica|oculista|fisioterap|psicolog|studio\\s+medico|dott\\.?\\b|dr\\.?\\s|urologia|cardiolog|dermatolog|medico|sanitari|diagnostic|salmoiraghi|grandvision|ticket\\s+sanitar', 'Salute & Farmacia', '', '', 'Default'],
  // 13. Sport & Fitness
  ['R015', 'decathlon|cisalfa|palestra|fitness|virgin\\s+active|mcfit|anytime\\s+fitness|piscina|padel|tennis|calcetto|crossfit|yoga|pilates|centro\\s+sportivo|\\basd\\b|sportland|intersport|nencini|palazzo\\s+sport', 'Sport & Fitness', '', '', 'Default'],
  // 14. Viaggi & Vacanze
  ['R016', 'ryanair|easyjet|wizz\\s*air|ita\\s*airways|lufthansa|vueling|klm|air\\s+france|booking\\.com|airbnb|expedia|trivago|skyscanner|hotel\\b|albergo|hostel|b&b|resort|autonoleggio|discovercars|rent\\s*a\\s*car|hertz|\\bavis\\b|europcar|sixt|maggiore|sicily\\s+by\\s+car|volotea|transavia', 'Viaggi & Vacanze', '', '', 'Default'],
  // 15. Svago & Uscite
  ['R017', 'cinema|multicinema|uci\\s*cinema|the\\s*space|teatro|ticketone|ticketmaster|dice\\.fm|vivaticket|museo|mostra|concerto|lido\\b|spiaggia|bagno\\s*\\d+|stabilimento|bowling|escape\\s*room|discoteca|club\\b|cocktail|enoteca\\s+lounge|birroteca|parco\\s+divert|acquario|stadio', 'Svago & Uscite', '', '', 'Default'],
  // 16. Shopping & Tech
  ['R018', 'amazon(?!\\s*prime)|amzn|temu\\b|shein|aliexpress|ebay|vinted|subito|mediaworld|unieuro|euronics|apple\\s+store|comet\\b|mondadori|feltrinelli|libreria|cartoleria|elettronica|paypal|corporate\\s+benefits|flying\\s+tiger|action\\b|miniso|trony|expert\\b|gamestop|lego\\b', 'Shopping & Tech', '', '', 'Default'],
  // 17. Regali (solo regali effettivi, fiori, gioiellerie, gift card, beneficenza)
  ['R019', 'fiorist|flower\\s*art|fiori\\b|gioieller|oreficer|swarovski|pandora|regalo|gift\\s*card|bombonier|beneficenza|donazione', 'Regali', '', '', 'Default'],
  // 18. Altro (tabacchi, servizi postali, tributi/multe, spese non classificabili)
  ['R020', 'tabacchi|ricevitoria|lottomatica|sisal|poste\\s+italiane|pagopa|agenzia\\s+entrate|imposta\\s+di\\s+bollo', 'Altro', '', '', 'Default'],
];

// ---------------------------------------------------------------------------
// 1. Configurazione e Sicurezza
// ---------------------------------------------------------------------------

let _reqCache = null;

function resetReqCache() {
  _reqCache = {
    scriptCfg: null,
    txRaw: null,
    tx: null,
    rules: null,
    future: null,
    reports: null,
    configMap: null,
    configRows: null,
  };
}

function clearReqCache() {
  _reqCache = null;
}

function invalidateReqCache(key) {
  if (!_reqCache) return;
  if (!key || key === 'all') {
    resetReqCache();
    return;
  }
  if (key === 'tx') {
    _reqCache.txRaw = null;
    _reqCache.tx = null;
  } else if (key === 'config') {
    _reqCache.configMap = null;
    _reqCache.configRows = null;
  } else {
    _reqCache[key] = null;
  }
}

function getScriptConfig() {
  if (_reqCache && _reqCache.scriptCfg) return _reqCache.scriptCfg;
  const props = PropertiesService.getScriptProperties();
  const all = (props && typeof props.getProperties === 'function') ? (props.getProperties() || {}) : null;
  const getP = (k, defVal) => {
    const v = all ? all[k] : props.getProperty(k);
    return (v === null || v === undefined ? (defVal || '') : String(v)).trim();
  };
  const cfg = {
    APP_TOKEN: getP('APP_TOKEN', ''),
    DRIVE_FOLDER_ID: getP('DRIVE_FOLDER_ID', ''),
    GEMINI_API_KEY: getP('GEMINI_API_KEY', ''),
    GEMINI_MODEL: getP('GEMINI_MODEL', 'gemini-2.5-flash') || 'gemini-2.5-flash',
    USER_CARD_LAST4: getP('USER_CARD_LAST4', ''),
    PARTNER_CARD_LAST4: getP('PARTNER_CARD_LAST4', ''),
    USER_NAME_MATCH: getP('USER_NAME_MATCH', ''),
    PARTNER_NAME_MATCH: getP('PARTNER_NAME_MATCH', ''),
    RENT_MATCH: getP('RENT_MATCH', ''),
    GEMINI_ENABLE_SEARCH: (getP('GEMINI_ENABLE_SEARCH', 'true') || 'true').toLowerCase() !== 'false',
  };
  if (_reqCache) _reqCache.scriptCfg = cfg;
  return cfg;
}

function getCustomCategories(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.categorie_custom) || '[]'));
    return Array.isArray(arr) ? arr.map((x) => String(x || '').trim()).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function getActiveOutCategories(configMap) {
  const seen = {};
  const list = [];
  let sourceList = null;
  const rawCfg = String((configMap && configMap.categorie_out_config) || '').trim();
  if (rawCfg) {
    try {
      const parsed = JSON.parse(rawCfg);
      if (Array.isArray(parsed) && parsed.length > 0) {
        sourceList = parsed;
      }
    } catch (_) {}
  }
  const base = sourceList ? sourceList : CATEGORIES_OUT.concat(getCustomCategories(configMap));
  base.forEach((c) => {
    const clean = String(c || '').trim();
    const key = clean.toLowerCase();
    if (clean && !seen[key]) {
      seen[key] = true;
      list.push(clean);
    }
  });
  if (!seen['altro']) {
    list.push('Altro');
  }
  return list;
}

function getRefundLinks(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.rimborsi_links) || '[]'));
    return Array.isArray(arr)
      ? arr.filter((x) => x && x.refundId && (x.status === 'verified' || x.status === 'ignored'))
      : [];
  } catch (_) {
    return [];
  }
}

function getCategoryProposals(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.proposte_categorie_ai) || '[]'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function getDismissedPredictions(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.stime_scartate) || '[]'));
    return Array.isArray(arr) ? arr.map((x) => normalizeDesc(x)).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function readTokenUsage(configMap) {
  const base = {
    total: 0,
    input: 0,
    output: 0,
    bySource: { categorizzazione: 0, chat: 0, report: 0 },
    calls: 0,
    updatedAt: '',
  };
  try {
    const raw = JSON.parse(String((configMap && configMap.ai_token_usage) || '{}'));
    if (raw && typeof raw === 'object') {
      base.total = Number(raw.total) || 0;
      base.input = Number(raw.input) || 0;
      base.output = Number(raw.output) || 0;
      base.calls = Number(raw.calls) || 0;
      base.updatedAt = String(raw.updatedAt || '');
      if (raw.bySource && typeof raw.bySource === 'object') {
        base.bySource.categorizzazione = Number(raw.bySource.categorizzazione) || 0;
        base.bySource.chat = Number(raw.bySource.chat) || 0;
        base.bySource.report = Number(raw.bySource.report) || 0;
      }
    }
  } catch (_) {}
  return base;
}

function recordTokenUsage(ss, source, usageMeta) {
  if (!usageMeta) return readTokenUsage(readConfigMap(ss));
  const inputTok = Number(usageMeta.promptTokenCount || usageMeta.inputTokens || 0) || 0;
  const outputTok = Number(usageMeta.candidatesTokenCount || usageMeta.outputTokens || 0) || 0;
  const totalTok = Number(usageMeta.totalTokenCount || (inputTok + outputTok) || 0) || 0;
  const cfgMap = readConfigMap(ss);
  const current = readTokenUsage(cfgMap);
  current.input += inputTok;
  current.output += outputTok;
  current.total += totalTok;
  if (current.bySource[source] !== undefined) {
    current.bySource[source] += totalTok;
  } else {
    current.bySource[source] = totalTok;
  }
  current.calls += 1;
  current.updatedAt = new Date().toISOString();
  setConfigValues(ss, { ai_token_usage: JSON.stringify(current) });
  return current;
}

const DASH_CACHE_PREFIX = 'finanze_dash_v33_';
const DET_CACHE_PREFIX = 'finanze_det_v33_';
const DASH_REV_KEY = 'finanze_dash_rev_v33';
const DASH_CACHE_CHUNK_SIZE = 85000;
const DASH_CACHE_TTL_SEC = 1800;

const DEFAULT_PERSONAL_WEIGHTS = { BBVA: 1, Webank: 1, Revolut: 0.5, PAC: 1, Contanti: 1 };
const DEFAULT_COUPLE_WEIGHTS = { BBVA: 0, Webank: 0, Revolut: 1, PAC: 0, Contanti: 0 };

function normalizeAccountWeights(raw, fallbackMode) {
  const base = String(fallbackMode) === '100' ? DEFAULT_COUPLE_WEIGHTS : DEFAULT_PERSONAL_WEIGHTS;
  if (!raw || typeof raw !== 'object') {
    return { BBVA: base.BBVA, Webank: base.Webank, Revolut: base.Revolut, PAC: base.PAC, Contanti: base.Contanti };
  }
  const clamp01 = (v, def) => {
    const n = Number(v);
    if (!isFinite(n)) return def;
    return n > 0 ? 1 : 0;
  };
  const clampRev = (v, def) => {
    const n = Number(v);
    if (!isFinite(n)) return def;
    if (n <= 0) return 0;
    if (n >= 0.75) return 1;
    return 0.5;
  };
  return {
    BBVA: clamp01(raw.BBVA !== undefined ? raw.BBVA : raw.bbva, base.BBVA),
    Webank: clamp01(raw.Webank !== undefined ? raw.Webank : raw.webank, base.Webank),
    Revolut: clampRev(raw.Revolut !== undefined ? raw.Revolut : raw.revolut, base.Revolut),
    PAC: clamp01(raw.PAC !== undefined ? raw.PAC : raw.pac, base.PAC),
    Contanti: clamp01(raw.Contanti !== undefined ? raw.Contanti : raw.contanti, base.Contanti),
  };
}

function getAccountWeight(account, weights) {
  if (!weights || typeof weights !== 'object') return 1;
  const k = String(account || '');
  if (k === 'BBVA') return Number(weights.BBVA) || 0;
  if (k === 'Webank') return Number(weights.Webank) || 0;
  if (k === 'Revolut') return Number(weights.Revolut) || 0;
  if (k === 'PAC') return Number(weights.PAC) || 0;
  if (k === 'Contanti') return Number(weights.Contanti) || 0;
  return 1;
}

function isCoupleOnlyWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 0
    && (Number(w.Webank) || 0) === 0
    && (Number(w.Contanti) || 0) === 0
    && (Number(w.PAC) || 0) === 0
    && (Number(w.Revolut) || 0) > 0;
}

function isDefaultPersonalWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 1
    && (Number(w.Webank) || 0) === 1
    && (Number(w.Revolut) || 0) === 0.5
    && (Number(w.PAC) || 0) === 1
    && (Number(w.Contanti) || 0) === 1;
}

function isDefaultCoupleWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 0
    && (Number(w.Webank) || 0) === 0
    && (Number(w.Revolut) || 0) === 1
    && (Number(w.PAC) || 0) === 0
    && (Number(w.Contanti) || 0) === 0;
}

function weightsSignature(w) {
  const n = normalizeAccountWeights(w, '50');
  return 'B' + n.BBVA + '_W' + n.Webank + '_R' + n.Revolut + '_P' + n.PAC + '_C' + n.Contanti;
}

function withScriptLock(fn, waitMs) {
  if (typeof LockService === 'undefined' || !LockService.getScriptLock) {
    return fn();
  }
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(waitMs || 25000)) {
    throw new Error('Operazione già in corso: riprova tra qualche secondo.');
  }
  try {
    return fn();
  } finally {
    try { lock.releaseLock(); } catch (_) {}
  }
}

function getDashCacheRev() {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache) return '0';
    const cache = CacheService.getScriptCache();
    let rev = cache.get(DASH_REV_KEY);
    if (!rev) {
      rev = String(Date.now());
      cache.put(DASH_REV_KEY, rev, 21600);
    }
    return rev;
  } catch (_) {
    return '0';
  }
}

function compactDashboardPayload(dashboard) {
  if (!dashboard || !dashboard.views) return dashboard;
  const sharedByMode = {};
  const compactViews = {};
  ['50', '100', 'custom'].forEach((mode) => {
    const modeViews = dashboard.views[mode];
    if (!modeViews) return;
    const sample = modeViews['12m'] || modeViews['all'] || modeViews['3m'] || modeViews['6m'];
    if (sample) {
      sharedByMode[mode] = {
        alerts: sample.alerts,
        weeklyComparison: sample.weeklyComparison,
        categoryTrends: sample.categoryTrends,
      };
    }
    compactViews[mode] = {};
    Object.keys(modeViews).forEach((pk) => {
      const v = modeViews[pk];
      if (!v) return;
      const copy = {};
      Object.keys(v).forEach((k) => {
        if (k === 'alerts' || k === 'weeklyComparison' || k === 'categoryTrends') return;
        copy[k] = v[k];
      });
      compactViews[mode][pk] = copy;
    });
  });
  const out = {};
  Object.keys(dashboard).forEach((k) => {
    out[k] = k === 'views' ? compactViews : dashboard[k];
  });
  out._sharedByMode = sharedByMode;
  return out;
}

function hydrateCompactDashboard(dashboard) {
  if (!dashboard || !dashboard._sharedByMode || !dashboard.views) return dashboard;
  const shared = dashboard._sharedByMode;
  ['50', '100', 'custom'].forEach((mode) => {
    const modeViews = dashboard.views[mode];
    const s = shared[mode];
    if (!modeViews || !s) return;
    Object.keys(modeViews).forEach((pk) => {
      const v = modeViews[pk];
      if (!v) return;
      if (v.alerts === undefined) v.alerts = s.alerts;
      if (v.weeklyComparison === undefined) v.weeklyComparison = s.weeklyComparison;
      if (v.categoryTrends === undefined) v.categoryTrends = s.categoryTrends;
    });
  });
  delete dashboard._sharedByMode;
  return dashboard;
}

function getCachedDashboard(keepCompact, customSig) {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache) return null;
    const cache = CacheService.getScriptCache();
    const prefix = customSig ? (DASH_CACHE_PREFIX + getDashCacheRev() + '_' + customSig + '_') : DASH_CACHE_PREFIX;
    const metaRaw = cache.get(prefix + 'meta');
    if (!metaRaw) return null;
    const meta = JSON.parse(metaRaw);
    const count = Number(meta && meta.chunks) || 0;
    if (count <= 0 || count > 8) return null;
    const keys = [];
    for (let i = 0; i < count; i++) keys.push(prefix + 'c' + i);
    const got = cache.getAll(keys);
    let combined = '';
    for (let i = 0; i < count; i++) {
      const part = got[keys[i]];
      if (typeof part !== 'string') return null;
      combined += part;
    }
    const parsed = JSON.parse(combined);
    return keepCompact ? parsed : hydrateCompactDashboard(parsed);
  } catch (_) {
    return null;
  }
}

function putCachedDashboard(dashboard, customSig) {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache || !dashboard) return;
    const compact = compactDashboardPayload(dashboard);
    const json = JSON.stringify(compact);
    if (!json || json.length > 680000) return;
    const cache = CacheService.getScriptCache();
    const count = Math.ceil(json.length / DASH_CACHE_CHUNK_SIZE);
    if (count <= 0 || count > 8) return;
    const prefix = customSig ? (DASH_CACHE_PREFIX + getDashCacheRev() + '_' + customSig + '_') : DASH_CACHE_PREFIX;
    const entries = {};
    for (let i = 0; i < count; i++) {
      entries[prefix + 'c' + i] = json.slice(i * DASH_CACHE_CHUNK_SIZE, (i + 1) * DASH_CACHE_CHUNK_SIZE);
    }
    entries[prefix + 'meta'] = JSON.stringify({ chunks: count, ts: Date.now() });
    cache.putAll(entries, DASH_CACHE_TTL_SEC);
  } catch (_) {}
}

function getCachedAccountDetail(cacheKey) {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache || !cacheKey) return null;
    const cache = CacheService.getScriptCache();
    const metaRaw = cache.get(cacheKey + '_m');
    if (!metaRaw) return null;
    const meta = JSON.parse(metaRaw);
    const count = Number(meta && meta.chunks) || 0;
    if (count <= 0 || count > 4) return null;
    const keys = [];
    for (let i = 0; i < count; i++) keys.push(cacheKey + '_' + i);
    const got = cache.getAll(keys);
    let combined = '';
    for (let i = 0; i < count; i++) {
      const part = got[keys[i]];
      if (typeof part !== 'string') return null;
      combined += part;
    }
    return JSON.parse(combined);
  } catch (_) {
    return null;
  }
}

function putCachedAccountDetail(cacheKey, detail) {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache || !cacheKey || !detail) return;
    const json = JSON.stringify(detail);
    if (!json || json.length > 340000) return;
    const cache = CacheService.getScriptCache();
    const count = Math.ceil(json.length / DASH_CACHE_CHUNK_SIZE);
    if (count <= 0 || count > 4) return;
    const entries = {};
    for (let i = 0; i < count; i++) {
      entries[cacheKey + '_' + i] = json.slice(i * DASH_CACHE_CHUNK_SIZE, (i + 1) * DASH_CACHE_CHUNK_SIZE);
    }
    entries[cacheKey + '_m'] = JSON.stringify({ chunks: count });
    cache.putAll(entries, DASH_CACHE_TTL_SEC);
  } catch (_) {}
}

function invalidateDashboardCache() {
  try {
    if (typeof CacheService === 'undefined' || !CacheService.getScriptCache) return;
    const cache = CacheService.getScriptCache();
    const keys = [DASH_CACHE_PREFIX + 'meta'];
    for (let i = 0; i < 8; i++) keys.push(DASH_CACHE_PREFIX + 'c' + i);
    cache.removeAll(keys);
    // Bump revision so cached getAccountDetail entries become stale immediately
    cache.put(DASH_REV_KEY, String(Date.now()) + '_' + Math.floor(Math.random() * 1000), 21600);
  } catch (_) {}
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
  resetReqCache();
  try {
    let body = null;
    if (e && e.postData && e.postData.contents) {
      const rawBody = String(e.postData.contents);
      try {
        body = JSON.parse(rawBody);
      } catch (err) {
        try {
          // MacroDroid può inserire a-capo reali dentro [notification]: li normalizziamo in spazio
          const sanitized = rawBody.replace(/[\r\n\t]+/g, ' ');
          body = JSON.parse(sanitized);
        } catch (err2) {
          if (e.parameter && e.parameter.action) {
            body = e.parameter;
          } else {
            return jsonResponse({ ok: false, error: 'JSON non valido.' });
          }
        }
      }
    } else if (e && e.parameter && e.parameter.action) {
      body = e.parameter;
    } else {
      return jsonResponse({ ok: false, error: 'Payload mancante.' });
    }

    const cfg = getScriptConfig();
    if (!cfg.APP_TOKEN) {
      return jsonResponse({ ok: false, error: 'APP_TOKEN non configurato nelle Script Properties.' });
    }
    if (!constantTimeEquals(body.token, cfg.APP_TOKEN)) {
      return jsonResponse({ ok: false, error: 'Unauthorized' });
    }

    const action = String(body.action || '').trim();
    const payload = (body.payload && typeof body.payload === 'object')
      ? body.payload
      : (action === 'ingestNotification' ? body : {});
    const wantCompact = Boolean(body.compact || (payload && payload.compact));

    const sendResp = (obj) => {
      if (wantCompact && obj && obj.dashboard && !obj.dashboard._sharedByMode) {
        obj.dashboard = compactDashboardPayload(obj.dashboard);
      }
      return jsonResponse(obj);
    };

    const runLockedMut = (fn) => withScriptLock(() => {
      invalidateDashboardCache();
      return fn();
    });

    switch (action) {
      case 'getDashboard':
        return sendResp(handleGetDashboard(payload, wantCompact));
      case 'getAccountDetail':
        return sendResp(handleGetAccountDetail(payload));
      case 'syncDrive':
        return sendResp(runLockedMut(() => handleSyncDrive()));
      case 'categorizePendingAI':
        return sendResp(runLockedMut(() => handleCategorizePendingAI(payload)));
      case 'resolveCategoryProposal':
        return sendResp(runLockedMut(() => handleResolveCategoryProposal(payload)));
      case 'addCustomCategory':
        return sendResp(runLockedMut(() => handleAddCustomCategory(payload)));
      case 'renameCategory':
        return sendResp(runLockedMut(() => handleRenameCategory(payload)));
      case 'deleteCategory':
      case 'deleteCustomCategory':
        return sendResp(runLockedMut(() => handleDeleteCategory(payload)));
      case 'resolveRefundMatch':
        return sendResp(runLockedMut(() => handleResolveRefundMatch(payload)));
      case 'ingestNotification':
        return sendResp(runLockedMut(() => handleIngestNotification(payload)));
      case 'resolvePushTransaction':
        return sendResp(runLockedMut(() => handleResolvePushTransaction(payload)));
      case 'clearPushLog':
        return sendResp(runLockedMut(() => handleClearPushLog()));
      case 'generateWeeklyReport':
        return sendResp(runLockedMut(() => handleGenerateWeeklyReport()));
      case 'generateMonthlyReport':
        return sendResp(runLockedMut(() => handleGenerateMonthlyReport(payload)));
      case 'reclassifyTransactions':
        return sendResp(runLockedMut(() => handleReclassifyTransactions(payload)));
      case 'requeueAltroForSearch':
        return sendResp(runLockedMut(() => handleRequeueAltroForSearch()));
      case 'aiChat':
        return sendResp(handleAiChat(payload));
      case 'getTransactions':
        return sendResp(handleGetTransactions(payload));
      case 'addCashTransaction':
        return sendResp(runLockedMut(() => handleAddCashTransaction(payload)));
      case 'updateCashTransaction':
        return sendResp(runLockedMut(() => handleUpdateCashTransaction(payload)));
      case 'deleteCashTransaction':
        return sendResp(runLockedMut(() => handleDeleteCashTransaction(payload)));
      case 'reconcileCashBalance':
        return sendResp(runLockedMut(() => handleReconcileCashBalance(payload)));
      case 'updateTransaction':
        return sendResp(runLockedMut(() => handleUpdateTransaction(payload)));
      case 'saveFutureExpense':
        return sendResp(runLockedMut(() => handleSaveFutureExpense(payload)));
      case 'deleteFutureExpense':
        return sendResp(runLockedMut(() => handleDeleteFutureExpense(payload)));
      case 'confirmPredictedExpense':
        return sendResp(runLockedMut(() => handleConfirmPredictedExpense(payload)));
      case 'dismissPredictedExpense':
        return sendResp(runLockedMut(() => handleDismissPredictedExpense(payload)));
      case 'reconcileFutureExpenses':
        return sendResp(runLockedMut(() => handleReconcileFutureExpenses(payload)));
      case 'saveConfig':
        return sendResp(runLockedMut(() => handleSaveConfig(payload)));
      case 'saveRule':
        return sendResp(runLockedMut(() => handleSaveRule(payload)));
      case 'deleteRule':
        return sendResp(runLockedMut(() => handleDeleteRule(payload)));
      default:
        return jsonResponse({ ok: false, error: 'Azione non riconosciuta: ' + action });
    }
  } catch (err) {
    return jsonResponse({
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  } finally {
    clearReqCache();
  }
}

// ---------------------------------------------------------------------------
// 4. Lettura / Scrittura Fogli
// ---------------------------------------------------------------------------

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/;

function readSheetWithHeaders(sheet, headers) {
  if (!sheet) return { headerRow: [], rows: [] };
  const lastRow = sheet.getLastRow();
  if (lastRow <= 0) return { headerRow: [], rows: [] };
  const allVals = sheet.getRange(1, 1, lastRow, headers.length).getValues();
  const headerRow = allVals[0] || [];
  const rows = [];
  for (let idx = 1; idx < allVals.length; idx++) {
    const row = allVals[idx];
    const obj = { _row: idx + 1 };
    for (let i = 0; i < headers.length; i++) {
      obj[headers[i]] = row[i];
    }
    rows.push(obj);
  }
  return { headerRow: headerRow, rows: rows };
}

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

function readTransactionsRaw(ss) {
  if (_reqCache && _reqCache.txRaw) return _reqCache.txRaw;
  const sheet = ss.getSheetByName(SHEET_NAMES.TX);
  const raw = readSheetObjects(sheet, HEADERS.TX);
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i];
    const idHash = String(r.ID_Hash || '').trim();
    if (!idHash) continue;
    let isoDate;
    if (typeof r.Data === 'string' && ISO_DATE_RE.test(r.Data)) {
      isoDate = r.Data;
    } else {
      const dt = parseDateFlexible(r.Data);
      isoDate = dt ? dt.isoDate : String(r.Data || '').slice(0, 10);
    }
    let tsStr;
    const rawTs = r.Timestamp || r.Data;
    if (typeof rawTs === 'string' && ISO_TS_RE.test(rawTs)) {
      tsStr = rawTs;
    } else {
      const ts = parseDateFlexible(rawTs);
      tsStr = ts ? ts.timestamp : String(rawTs || '');
    }
    const lordo = typeof r.Importo_Lordo === 'number' ? round2(r.Importo_Lordo) : round2(parseNumberEU(r.Importo_Lordo));
    const costo = typeof r.Costo === 'number' ? round2(Math.abs(r.Costo)) : round2(Math.abs(parseNumberEU(r.Costo)));
    const netto = typeof r.Importo_Netto === 'number' ? round2(r.Importo_Netto) : round2(parseNumberEU(r.Importo_Netto));
    const saldoDopo = (r.Saldo_Dopo === '' || r.Saldo_Dopo === null || r.Saldo_Dopo === undefined)
      ? null
      : (typeof r.Saldo_Dopo === 'number' ? round2(r.Saldo_Dopo) : round2(parseNumberEU(r.Saldo_Dopo)));
    out.push({
      _row: r._row,
      ID_Hash: idHash,
      Data: isoDate,
      Timestamp: tsStr,
      Conto: String(r.Conto || '').trim(),
      Tipo: String(r.Tipo || '').trim(),
      Conto_Destinazione: String(r.Conto_Destinazione || '').trim(),
      Descrizione: String(r.Descrizione || '').trim(),
      Dettaglio_Raw: String(r.Dettaglio_Raw || '').trim(),
      Importo_Lordo: lordo,
      Costo: costo,
      Importo_Netto: netto,
      Saldo_Dopo: saldoDopo,
      Categoria: String(r.Categoria || 'Altro').trim(),
      Fonte_Categoria: String(r.Fonte_Categoria || '').trim(),
      Flag_Verifica: String(r.Flag_Verifica || '').trim(),
    });
  }
  if (_reqCache) _reqCache.txRaw = out;
  return out;
}

function readTransactions(ss) {
  if (_reqCache && _reqCache.tx) return _reqCache.tx;
  const scriptCfg = getScriptConfig();
  const raw = readTransactionsRaw(ss);
  const out = new Array(raw.length);
  for (let i = 0; i < raw.length; i++) {
    const src = raw[i];
    const tx = {
      _row: src._row,
      ID_Hash: src.ID_Hash,
      Data: src.Data,
      Timestamp: src.Timestamp,
      Conto: src.Conto,
      Tipo: src.Tipo,
      Conto_Destinazione: src.Conto_Destinazione,
      Descrizione: src.Descrizione,
      Dettaglio_Raw: src.Dettaglio_Raw,
      Importo_Lordo: src.Importo_Lordo,
      Costo: src.Costo,
      Importo_Netto: src.Importo_Netto,
      Saldo_Dopo: src.Saldo_Dopo,
      Categoria: src.Categoria === 'Casa & Bollette' ? 'Casa' : (src.Categoria === 'Regali & Altro' ? 'Altro' : src.Categoria),
      Fonte_Categoria: src.Fonte_Categoria,
      Flag_Verifica: src.Flag_Verifica,
    };
    if (tx.Conto === 'Revolut' && tx.Importo_Netto > 0 && tx.Fonte_Categoria !== 'Manuale') {
      const healedType = classifyRevolutPositiveType(tx, scriptCfg);
      if (healedType === 'Entrata_Partner') {
        tx.Tipo = 'Entrata_Partner';
        tx.Conto_Destinazione = '';
        tx.Categoria = 'Rimborsi';
        tx.Flag_Verifica = '';
      } else if (healedType === 'Giroconto_In') {
        tx.Tipo = 'Giroconto_In';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Flag_Verifica = '';
      }
    }
    out[i] = tx;
  }
  if (_reqCache) _reqCache.tx = out;
  return out;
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
  if (_reqCache && _reqCache.rules) return _reqCache.rules;
  const sheet = ss.getSheetByName(SHEET_NAMES.RULES);
  const out = readSheetObjects(sheet, HEADERS.RULES)
    .filter((r) => String(r.Pattern_Regex || '').trim() !== '')
    .map((r) => {
      const pattern = String(r.Pattern_Regex || '').trim();
      let compiled = null;
      try { compiled = new RegExp(pattern, 'i'); } catch (_) {}
      return {
        _row: r._row,
        _re: compiled,
        id: String(r.ID || '').trim(),
        pattern: pattern,
        categoria: String(r.Categoria || '').trim(),
        tipoOverride: String(r.Tipo_Override || '').trim(),
        destOverride: String(r.Destinazione_Override || '').trim(),
        origine: String(r.Origine || '').trim(),
      };
    });
  if (_reqCache) _reqCache.rules = out;
  return out;
}

function ensureSheetHeadersFromRow(sheet, expectedHeaders, existingHdr) {
  if (!sheet) return;
  if (!existingHdr || existingHdr.length === 0) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([expectedHeaders]);
    sheet.getRange(1, 1, 1, expectedHeaders.length).setFontWeight('bold');
    sheet.setFrozenRows(1);
    return;
  }
  let changed = false;
  const merged = expectedHeaders.map((h, i) => {
    const cur = String(existingHdr[i] || '').trim();
    if (!cur) {
      changed = true;
      return h;
    }
    return cur;
  });
  if (changed) {
    sheet.getRange(1, 1, 1, expectedHeaders.length).setValues([merged]);
    sheet.getRange(1, 1, 1, expectedHeaders.length).setFontWeight('bold');
  }
}

function ensureFutureHeaders(sheet) {
  if (!sheet) return;
  if (sheet.getLastRow() === 0) {
    ensureSheetHeadersFromRow(sheet, HEADERS.FUTURE, []);
    return;
  }
  const existingHdr = sheet.getRange(1, 1, 1, HEADERS.FUTURE.length).getValues()[0];
  ensureSheetHeadersFromRow(sheet, HEADERS.FUTURE, existingHdr);
}

function normalizeRecurrence(raw) {
  const s = String(raw || 'singola').trim().toLowerCase();
  if (s === 'mensile' || s === 'bimestrale' || s === 'annuale') return s;
  return 'singola';
}

function readFutureExpenses(ss) {
  if (_reqCache && _reqCache.future) return _reqCache.future;
  const sheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  const { headerRow, rows } = readSheetWithHeaders(sheet, HEADERS.FUTURE);
  ensureSheetHeadersFromRow(sheet, HEADERS.FUTURE, headerRow);
  const out = rows
    .filter((r) => String(r.ID || '').trim() !== '')
    .map((r) => {
      let isoDate;
      if (typeof r.Data_Prevista === 'string' && ISO_DATE_RE.test(r.Data_Prevista)) {
        isoDate = r.Data_Prevista;
      } else {
        const dt = parseDateFlexible(r.Data_Prevista);
        isoDate = dt ? dt.isoDate : String(r.Data_Prevista || '').slice(0, 10);
      }
      const attivaRaw = r.Attiva;
      const attiva = attivaRaw === '' ? true : (attivaRaw === true || String(attivaRaw).toLowerCase() !== 'false');
      const origine = String(r.Origine || '').trim() || 'Manuale';
      const stato = String(r.Stato || '').trim() || (attiva ? 'Confermata' : 'Avvenuta');
      return {
        _row: r._row,
        id: String(r.ID).trim(),
        titolo: String(r.Titolo || '').trim(),
        importo: round2(Math.abs(typeof r.Importo === 'number' ? r.Importo : parseNumberEU(r.Importo))),
        dataPrevista: isoDate,
        ricorrenza: normalizeRecurrence(r.Ricorrenza),
        note: String(r.Note || '').trim(),
        attiva: attiva,
        origine: origine,
        stato: stato,
        patternMatch: String(r.Pattern_Match || '').trim(),
        contoPrevisto: String(r.Conto_Previsto || '').trim(),
      };
    });
  if (_reqCache) _reqCache.future = out;
  return out;
}

function ensureReportHeaders(sheet) {
  if (!sheet) return;
  if (sheet.getLastRow() === 0) {
    ensureSheetHeadersFromRow(sheet, HEADERS.REPORTS, []);
    return;
  }
  const existingHdr = sheet.getRange(1, 1, 1, HEADERS.REPORTS.length).getValues()[0];
  ensureSheetHeadersFromRow(sheet, HEADERS.REPORTS, existingHdr);
}

function readReports(ss) {
  if (_reqCache && _reqCache.reports) return _reqCache.reports;
  const sheet = ss.getSheetByName(SHEET_NAMES.REPORTS);
  const { headerRow, rows } = readSheetWithHeaders(sheet, HEADERS.REPORTS);
  ensureSheetHeadersFromRow(sheet, HEADERS.REPORTS, headerRow);
  const out = rows
    .filter((r) => String(r.ID || '').trim() !== '')
    .map((r) => {
      let tsStr;
      if (typeof r.Data_Generazione === 'string' && ISO_TS_RE.test(r.Data_Generazione)) {
        tsStr = r.Data_Generazione;
      } else {
        const dt = parseDateFlexible(r.Data_Generazione);
        tsStr = dt ? dt.timestamp : String(r.Data_Generazione || '');
      }
      let consigli = [];
      let alertAi = [];
      try { consigli = JSON.parse(String(r.Consigli_JSON || '[]')); } catch (_) {}
      try { alertAi = JSON.parse(String(r.Alert_AI_JSON || '[]')); } catch (_) {}
      const rawTipo = String(r.Tipo_Report || '').trim().toLowerCase();
      const tipoReport = rawTipo === 'mensile' ? 'mensile' : 'settimanale';
      return {
        id: String(r.ID).trim(),
        tipoReport: tipoReport,
        dataGenerazione: tsStr,
        periodoDa: String(r.Periodo_Da || '').slice(0, 10),
        periodoA: String(r.Periodo_A || '').slice(0, 10),
        riepilogo: String(r.Riepilogo || ''),
        consigli: Array.isArray(consigli) ? consigli : [],
        alertAi: Array.isArray(alertAi) ? alertAi : [],
      };
    })
    .sort((a, b) => (a.dataGenerazione > b.dataGenerazione ? -1 : (a.dataGenerazione < b.dataGenerazione ? 1 : 0)))
    .slice(0, 40);
  if (_reqCache) _reqCache.reports = out;
  return out;
}

function readConfigMap(ss) {
  if (_reqCache && _reqCache.configMap) return _reqCache.configMap;
  const sheet = ss.getSheetByName(SHEET_NAMES.CONFIG);
  const rows = readSheetObjects(sheet, HEADERS.CONFIG);
  const map = {};
  rows.forEach((r) => {
    const k = String(r.Chiave || '').trim();
    if (k) map[k] = r.Valore === null || r.Valore === undefined ? '' : String(r.Valore).trim();
  });
  if (_reqCache) {
    _reqCache.configRows = rows;
    _reqCache.configMap = map;
  }
  return map;
}

function setConfigValues(ss, updates) {
  const keys = Object.keys(updates || {});
  if (keys.length === 0) return;
  const sheet = ss.getSheetByName(SHEET_NAMES.CONFIG);
  let rows;
  if (_reqCache && _reqCache.configRows) {
    rows = _reqCache.configRows;
  } else {
    rows = readSheetObjects(sheet, HEADERS.CONFIG);
    if (_reqCache) {
      _reqCache.configRows = rows;
      if (!_reqCache.configMap) {
        const m = {};
        for (let i = 0; i < rows.length; i++) {
          const k = String(rows[i].Chiave || '').trim();
          if (k) m[k] = rows[i].Valore === null || rows[i].Valore === undefined ? '' : String(rows[i].Valore).trim();
        }
        _reqCache.configMap = m;
      }
    }
  }
  const keyToIdx = {};
  for (let i = 0; i < rows.length; i++) {
    keyToIdx[String(rows[i].Chiave || '').trim()] = i;
  }

  let existingDirty = false;
  let dirtyCount = 0;
  let lastDirtyIdx = -1;
  const newRows = [];

  for (let i = 0; i < keys.length; i++) {
    const key = keys[i];
    const val = updates[key] === null || updates[key] === undefined ? '' : String(updates[key]);
    if (keyToIdx[key] !== undefined) {
      const idx = keyToIdx[key];
      if (String(rows[idx].Valore ?? '') !== val) {
        rows[idx].Valore = val;
        existingDirty = true;
        dirtyCount++;
        lastDirtyIdx = idx;
      }
    } else {
      const nextRowNum = rows.length + newRows.length + 2;
      rows.push({ _row: nextRowNum, Chiave: key, Valore: val, Descrizione: '' });
      keyToIdx[key] = rows.length - 1;
      newRows.push([key, val, '']);
    }
    if (_reqCache && _reqCache.configMap) {
      _reqCache.configMap[key] = val.trim();
    }
  }

  if (existingDirty) {
    if (dirtyCount === 1 && lastDirtyIdx >= 0) {
      sheet.getRange(rows[lastDirtyIdx]._row, 2).setValue(rows[lastDirtyIdx].Valore);
    } else {
      const existingCount = rows.length - newRows.length;
      const valCol = new Array(existingCount);
      for (let i = 0; i < existingCount; i++) {
        valCol[i] = [rows[i].Valore === null || rows[i].Valore === undefined ? '' : rows[i].Valore];
      }
      sheet.getRange(2, 2, existingCount, 1).setValues(valCol);
    }
  }
  if (newRows.length > 0) {
    const startRow = sheet.getLastRow() + 1;
    sheet.getRange(startRow, 1, newRows.length, 3).setValues(newRows);
  }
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
  let s = String(val)
    .replace(/\u00a0/g, ' ')
    .replace(/€|\b(EUR|USD|GBP|CHF)\b/gi, '')
    .replace(/\s+/g, '')
    .trim();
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
  let out = String(s || '');
  try {
    out = out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  } catch (_) {}
  return out
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function splitMatchList(str) {
  return String(str || '')
    .split(/[,;|]+/)
    .map((x) => normalizeDesc(x))
    .filter((x) => x.length > 0);
}

function matchesAnyName(text, matchStr) {
  const norm = normalizeDesc(text);
  const terms = splitMatchList(matchStr);
  if (!norm || terms.length === 0) return false;
  return terms.some((t) => {
    if (norm.indexOf(t) !== -1) return true;
    const words = t.split(' ').filter((w) => w.length >= 2);
    if (words.length >= 2) {
      const reversed = words.slice().reverse().join(' ');
      if (norm.indexOf(reversed) !== -1) return true;
      const longWords = words.filter((w) => w.length >= 3);
      if (longWords.length >= 2 && longWords.every((w) => norm.indexOf(w) !== -1)) {
        return true;
      }
    }
    return false;
  });
}

function classifyRevolutPositiveType(tx, scriptCfg) {
  if (!tx || tx.Conto !== 'Revolut' || !(Number(tx.Importo_Netto) > 0 || Number(tx.Importo_Lordo) > 0)) {
    return '';
  }
  const desc = String(tx.Descrizione || '');
  const descNorm = normalizeDesc(desc);
  const rawParts = String(tx.Dettaglio_Raw || '').split('|');
  const tipoNorm = normalizeDesc(rawParts[0] || '');

  if (tipoNorm === 'rimborso su carta' || descNorm.indexOf('rimborso') === 0) {
    return 'Entrata_Rimborso';
  }
  if (matchesCardLast4(desc, scriptCfg.USER_CARD_LAST4)) {
    return 'Giroconto_In';
  }
  if (matchesCardLast4(desc, scriptCfg.PARTNER_CARD_LAST4)) {
    return 'Entrata_Partner';
  }
  if (matchesAnyName(desc, scriptCfg.USER_NAME_MATCH)) {
    return 'Giroconto_In';
  }
  if (matchesAnyName(desc, scriptCfg.PARTNER_NAME_MATCH)) {
    return 'Entrata_Partner';
  }
  return '';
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

function cmpStrAsc(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function cmpStrDesc(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  return sa > sb ? -1 : (sa < sb ? 1 : 0);
}

function cmpTxAsc(a, b) {
  const sa = String(a.Timestamp || a.Data || '');
  const sb = String(b.Timestamp || b.Data || '');
  return sa < sb ? -1 : (sa > sb ? 1 : 0);
}

function findRuleMatch(text, rules) {
  const s = String(text || '').trim();
  if (!s || !rules || rules.length === 0) return null;
  for (let i = 0; i < rules.length; i++) {
    const r = rules[i];
    if (!r.pattern) continue;
    try {
      let re = r._re;
      if (!re) {
        re = new RegExp(r.pattern, 'i');
        r._re = re;
      }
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
  } else if (tx.Categoria === 'Giroconto Webank') {
    tx.Tipo = tx.Conto === 'Webank' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
    tx.Conto_Destinazione = 'Webank';
  } else if (tx.Categoria === 'Giroconto BBVA') {
    tx.Tipo = tx.Conto === 'BBVA' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
    tx.Conto_Destinazione = 'BBVA';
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
    const hasValuta = cells.indexOf('data valuta') !== -1;
    const isFormatA = hasValuta && cells.indexOf('parola chiave') !== -1;
    const isFormatB = hasValuta && cells.indexOf('causale') !== -1;
    if (isFormatA || isFormatB) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) {
    throw new Error('Intestazione BBVA non trovata (attese colonne "Data valuta" e "Parola chiave" oppure "Causale").');
  }

  const hdr = matrix[headerIdx].map((c) => String(c || '').trim());
  const colIdx = {
    dataValuta: -1,
    data: -1,
    parolaChiave: -1,
    movimento: -1,
    beneficiario: -1,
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
    else if (key === 'parola chiave' || key === 'causale') colIdx.parolaChiave = idx;
    else if (key === 'movimento') colIdx.movimento = idx;
    else if (key === 'beneficiario') colIdx.beneficiario = idx;
    else if (key === 'importo') colIdx.importo = idx;
    else if (key === 'disponibile') colIdx.disponibile = idx;
    else if (key === 'osservazioni') colIdx.osservazioni = idx;
    else if (key === 'valuta') {
      if (colIdx.valutaImporto === -1) colIdx.valutaImporto = idx;
      else colIdx.valutaSaldo = idx;
    }
  });

  if (colIdx.importo === -1 || colIdx.parolaChiave === -1) {
    throw new Error('Colonne essenziali BBVA mancanti (Importo o Parola chiave/Causale).');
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
  const noSaldoOcc = {};
  const pacNumericRe = /^\d{8,12}\s+\d{12,16}$/;
  const pacKeywordRe = /trade\s*republic|\betf\b|lump\s*sum|\bazioni\b|\bpac\b|investiment/i;
  const revolutWireRe = /conto\s*cointestato|cointestato|ricarica\s*revolut/i;
  const webankKeywordRe = /\bwebank\b|\bbanco\s*bpm\b/i;
  const selfTransferRe = /trasferiment[oi]\s+tra\s+conti|\bgiroconto\b/i;
  const speseMeseRe = /^spese\s+(gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b/i;
  const genericKwRe = /^(bonifico eseguito|bonifico ricevuto|trasferimento da conto|rit\.?\s*contanti|comm\.?\s*rit\.?\s*cont|liquidazione interessi|cashback promozione|bonus promozione|accredito dello stipendio)/i;
  const incomingReimbRe = /rimborso|telepass|spese|vinted|subito/i;
  const incomingTransferRe = /trasferimento\s+a\s+bbva|giroconto|isybank|altro\s+conto|conto\s+cancellato|conto\s+cacellato/i;

  dataRows.forEach(({ row, parsedDate }) => {
    const kw = String(row[colIdx.parolaChiave] || '').trim().replace(/\s+/g, ' ');
    const mov = colIdx.movimento !== -1 ? String(row[colIdx.movimento] || '').trim().replace(/\s+/g, ' ') : '';
    const benefRaw = colIdx.beneficiario !== -1 ? String(row[colIdx.beneficiario] || '').trim().replace(/\s+/g, ' ') : '';
    const benefSafe = benefRaw && benefRaw !== '- -' ? sanitizeChatText(benefRaw) : '';
    const obs = colIdx.osservazioni !== -1 ? String(row[colIdx.osservazioni] || '').trim().replace(/\s+/g, ' ') : '';
    const importo = round2(parseNumberEU(row[colIdx.importo]));
    const hasSaldo = colIdx.disponibile !== -1 && String(row[colIdx.disponibile] === null || row[colIdx.disponibile] === undefined ? '' : row[colIdx.disponibile]).trim() !== '';
    const saldo = hasSaldo ? round2(parseNumberEU(row[colIdx.disponibile])) : null;
    const kwNorm = normalizeDesc(kw);
    const movNorm = normalizeDesc(mov);
    const combinedRaw = [kw, mov, obs, benefSafe].filter(Boolean).join(' | ');
    const descReadable = (genericKwRe.test(kw) && mov) ? `${kw} — ${mov}` : kw;

    let hashInput;
    if (hasSaldo) {
      hashInput = [
        'BBVA',
        parsedDate.isoDate,
        Math.round(importo * 100),
        normalizeDesc(kw + ' ' + mov),
        Math.round(saldo * 100),
      ].join('|');
    } else {
      const occKey = [parsedDate.isoDate, Math.round(importo * 100), normalizeDesc(kw + ' ' + mov)].join('|');
      const occIdx = noSaldoOcc[occKey] || 0;
      noSaldoOcc[occKey] = occIdx + 1;
      hashInput = [
        'BBVA',
        parsedDate.isoDate,
        Math.round(importo * 100),
        normalizeDesc(kw + ' ' + mov),
        'NOSALDO',
        occIdx,
      ].join('|');
    }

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
      Categoria: importo >= 0 ? 'Rimborsi' : 'Altro',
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
      tx.Categoria = 'Altro';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm.indexOf('revolut**') !== -1 && importo < 0) {
      tx.Tipo = 'Giroconto';
      tx.Conto_Destinazione = 'Revolut';
      tx.Categoria = 'Giroconto Revolut';
      tx.Fonte_Categoria = 'Regola_BBVA';
    } else if (kwNorm === 'bonifico eseguito' && importo < 0) {
      const isWebankAbi = /\bIT\d{2}[A-Z]05034/i.test(benefRaw);
      const isTrAbi = /\bIT\d{2}[A-Z]03674/i.test(benefRaw);
      const isRevAbi = /\bIT\d{2}[A-Z]03385/i.test(benefRaw);
      const isSelfBenef = scriptCfg && scriptCfg.USER_NAME_MATCH
        ? matchesAnyName(benefRaw, scriptCfg.USER_NAME_MATCH)
        : true;

      if (pacNumericRe.test(mov) || pacKeywordRe.test(mov) || (isTrAbi && isSelfBenef)) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'PAC';
        tx.Categoria = 'Versamento PAC';
        tx.Fonte_Categoria = 'Regola_BBVA';
      } else if (
        (isWebankAbi && isSelfBenef) ||
        webankKeywordRe.test(mov + ' ' + obs) ||
        (isSelfBenef && benefRaw !== '' && !isRevAbi && !isTrAbi && selfTransferRe.test(mov))
      ) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'Webank';
        tx.Categoria = 'Giroconto Webank';
        tx.Fonte_Categoria = 'Regola_BBVA';
        tx.Flag_Verifica = '';
      } else if (
        revolutWireRe.test(mov) ||
        (isRevAbi && isSelfBenef) ||
        (movNorm === 'trasferimento' && Math.abs(importo) >= 150) ||
        (speseMeseRe.test(mov) && Math.abs(importo) >= 150)
      ) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_BBVA';
      } else if (scriptCfg.RENT_MATCH && matchesAnyName(kw + ' ' + mov + ' ' + obs, scriptCfg.RENT_MATCH)) {
        tx.Tipo = 'Uscita';
        tx.Categoria = 'Casa';
        tx.Fonte_Categoria = 'Regola_Affitto';
        tx.Flag_Verifica = '';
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
      if (scriptCfg.RENT_MATCH && matchesAnyName(kw + ' ' + mov + ' ' + obs, scriptCfg.RENT_MATCH)) {
        tx.Tipo = 'Uscita';
        tx.Categoria = 'Casa';
        tx.Fonte_Categoria = 'Regola_Affitto';
        tx.Flag_Verifica = '';
      } else {
        const rule = findRuleMatch(kw + ' ' + mov + ' ' + obs, rules);
        if (rule) {
          applyRuleOverride(tx, rule);
        }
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
// 6b. Parser Webank (.xlsx convertito in matrice 2D)
// ---------------------------------------------------------------------------

function parseWebankMatrix(matrix, rules, scriptCfg) {
  if (!matrix || matrix.length === 0) {
    throw new Error('File Webank vuoto o non leggibile.');
  }

  let headerIdx = -1;
  for (let i = 0; i < Math.min(matrix.length, 20); i++) {
    const cells = matrix[i].map((c) => normalizeDesc(String(c || '').trim()));
    if (cells.indexOf('data contabile') !== -1 && cells.indexOf('importo') !== -1) {
      headerIdx = i;
      break;
    }
  }
  if (headerIdx === -1) {
    throw new Error('Intestazione Webank non trovata (attese colonne "Data Contabile" e "Importo").');
  }

  const hdr = matrix[headerIdx].map((c) => String(c || '').trim());
  const colIdx = {
    dataContabile: -1,
    dataValuta: -1,
    importo: -1,
    divisa: -1,
    causale: -1,
    stato: -1,
    canale: -1,
    saldo: -1,
  };

  hdr.forEach((h, idx) => {
    const key = normalizeDesc(h);
    if (key === 'data contabile') colIdx.dataContabile = idx;
    else if (key === 'data valuta') colIdx.dataValuta = idx;
    else if (key === 'importo') colIdx.importo = idx;
    else if (key === 'divisa' || key === 'valuta') colIdx.divisa = idx;
    else if (key === 'causale / descrizione' || key === 'causale' || key === 'descrizione') colIdx.causale = idx;
    else if (key === 'stato') colIdx.stato = idx;
    else if (key === 'canale') colIdx.canale = idx;
    else if (key === 'saldo' || key === 'saldo disponibile') colIdx.saldo = idx;
  });

  if (colIdx.importo === -1 || colIdx.causale === -1) {
    throw new Error('Colonne essenziali Webank mancanti (Importo o Causale / Descrizione).');
  }

  let cancelledSkipped = 0;
  const dataRows = [];
  for (let i = headerIdx + 1; i < matrix.length; i++) {
    const row = matrix[i];
    if (!row || row.every((c) => String(c === null || c === undefined ? '' : c).trim() === '')) {
      continue;
    }
    const rawDate = colIdx.dataContabile !== -1 ? row[colIdx.dataContabile] : row[colIdx.dataValuta];
    const parsedDate = parseDateFlexible(rawDate) || (colIdx.dataValuta !== -1 ? parseDateFlexible(row[colIdx.dataValuta]) : null);
    if (!parsedDate) continue;

    const stato = colIdx.stato !== -1 ? String(row[colIdx.stato] || '').trim() : '';
    if (stato && /annullat|stornat|rifiutat|non\s*cont|prenotat|sospes/i.test(stato)) {
      cancelledSkipped++;
      continue;
    }
    dataRows.push({ row: row, parsedDate: parsedDate, stato: stato });
  }

  if (dataRows.length >= 2 && dataRows[0].parsedDate.isoDate > dataRows[dataRows.length - 1].parsedDate.isoDate) {
    dataRows.reverse();
  }

  const transactions = [];
  const occCount = {};
  const selfInRe = /(bon\.?\s*da|bonifico\s+da|giroconto|trasferiment[oi]\s+tra\s+conti)/i;
  const selfInHintRe = /\bbbva\b|giroconto|trasferiment[oi]\s+tra\s+conti/i;
  const interestRe = /interessi|competenze|cashback|bonus/i;
  const salaryRe = /stipendio|emolumenti/i;
  const refundRe = /rimborso|storno|reso|refund/i;
  const atmRe = /prelievo|\batm\b/i;
  const pacRe = /trade\s*republic|\betf\b|\bpac\b|lump\s*sum|investiment/i;

  dataRows.forEach(({ row, parsedDate }) => {
    const causale = String(row[colIdx.causale] || '').trim().replace(/\s+/g, ' ');
    const causaleSafe = sanitizeChatText(causale);
    const descReadable = causaleSafe.replace(/\s*NR\.\s*BONIFICO\s*SEPA:[\s\S]*$/i, '').trim() || causaleSafe;
    const importo = round2(parseNumberEU(row[colIdx.importo]));
    const hasSaldo = colIdx.saldo !== -1 && String(row[colIdx.saldo] === null || row[colIdx.saldo] === undefined ? '' : row[colIdx.saldo]).trim() !== '';
    const saldo = hasSaldo ? round2(parseNumberEU(row[colIdx.saldo])) : null;

    const occKey = [parsedDate.isoDate, Math.round(importo * 100), normalizeDesc(causale)].join('|');
    const occIdx = occCount[occKey] || 0;
    occCount[occKey] = occIdx + 1;

    const hashInput = [
      'Webank',
      parsedDate.isoDate,
      Math.round(importo * 100),
      normalizeDesc(causale),
      occIdx,
    ].join('|');

    const tx = {
      ID_Hash: sha256Hex(hashInput),
      Data: parsedDate.isoDate,
      Timestamp: parsedDate.timestamp,
      Conto: 'Webank',
      Tipo: importo >= 0 ? 'Entrata' : 'Uscita',
      Conto_Destinazione: '',
      Descrizione: descReadable,
      Dettaglio_Raw: causaleSafe,
      Importo_Lordo: importo,
      Costo: 0,
      Importo_Netto: importo,
      Saldo_Dopo: saldo,
      Categoria: importo >= 0 ? 'Rimborsi' : 'Altro',
      Fonte_Categoria: 'Da_Categorizzare',
      Flag_Verifica: '',
    };

    if (importo > 0) {
      const selfNameHit = scriptCfg && scriptCfg.USER_NAME_MATCH && matchesAnyName(causale, scriptCfg.USER_NAME_MATCH);
      if (selfInRe.test(causale) && (selfNameHit || selfInHintRe.test(causale))) {
        tx.Tipo = 'Giroconto_In';
        tx.Conto_Destinazione = 'Webank';
        tx.Categoria = 'Giroconto Webank';
        tx.Fonte_Categoria = 'Regola_Webank';
        tx.Flag_Verifica = '';
      } else if (interestRe.test(causale)) {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Extra (Interessi/Cashback)';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (salaryRe.test(causale)) {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Stipendio Base';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (refundRe.test(causale)) {
        tx.Tipo = 'Entrata_Rimborso';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else {
        tx.Tipo = 'Entrata';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Webank';
        if (importo >= 200) tx.Flag_Verifica = 'Verifica';
      }
    } else if (importo < 0) {
      const selfNameHit = scriptCfg && scriptCfg.USER_NAME_MATCH && matchesAnyName(causale, scriptCfg.USER_NAME_MATCH);
      if (atmRe.test(causale) && !/commiss/i.test(causale)) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'Contanti';
        tx.Categoria = 'Prelievo Contanti';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (/revolut/i.test(causale)) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (pacRe.test(causale)) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'PAC';
        tx.Categoria = 'Versamento PAC';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (/\bbbva\b/i.test(causale) || (selfNameHit && /giroconto|trasferiment[oi]\s+tra\s+conti/i.test(causale))) {
        tx.Tipo = 'Giroconto';
        tx.Conto_Destinazione = 'BBVA';
        tx.Categoria = 'Giroconto BBVA';
        tx.Fonte_Categoria = 'Regola_Webank';
      } else if (scriptCfg && scriptCfg.RENT_MATCH && matchesAnyName(causale, scriptCfg.RENT_MATCH)) {
        tx.Tipo = 'Uscita';
        tx.Categoria = 'Casa';
        tx.Fonte_Categoria = 'Regola_Affitto';
      } else {
        const rule = findRuleMatch(causale, rules);
        if (rule) {
          applyRuleOverride(tx, rule);
        }
      }
    }

    transactions.push(tx);
  });

  return {
    transactions: transactions,
    cancelledSkipped: cancelledSkipped,
    totalRows: dataRows.length + cancelledSkipped,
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
      Categoria: importoNetto >= 0 ? 'Rimborsi' : 'Altro',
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
      const posType = classifyRevolutPositiveType(tx, scriptCfg);
      if (posType === 'Entrata_Rimborso') {
        tx.Tipo = 'Entrata_Rimborso';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
      } else if (posType === 'Giroconto_In') {
        tx.Tipo = 'Giroconto_In';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_Revolut';
      } else if (posType === 'Entrata_Partner') {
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
        tx.Fonte_Categoria = 'Regola_Revolut';
        tx.Flag_Verifica = 'Verifica';
      }
    } else if (scriptCfg.RENT_MATCH && matchesAnyName(desc, scriptCfg.RENT_MATCH)) {
      tx.Tipo = 'Uscita';
      tx.Categoria = 'Casa';
      tx.Fonte_Categoria = 'Regola_Affitto';
      tx.Flag_Verifica = '';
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
        isExcel && (
          hint.indexOf('webank') !== -1 ||
          lower.indexOf('webank') !== -1 ||
          lower.indexOf('movimenticonto') !== -1
        )
      ) {
        candidates.push({ file: f, kind: 'Webank', name: name });
      } else if (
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
  const existingBalanceCounts = {};
  const existingBbvaDateAmtCounts = {};
  const existingBbvaNoSaldoRows = {};

  function balanceDedupKey(t) {
    if ((t.Conto !== 'BBVA' && t.Conto !== 'Revolut') || t.Saldo_Dopo === null || t.Saldo_Dopo === undefined) return '';
    return [t.Conto, t.Data, Math.round(t.Importo_Netto * 100), Math.round(t.Saldo_Dopo * 100)].join('|');
  }
  function bbvaDateAmtKey(t) {
    if (t.Conto !== 'BBVA') return '';
    return [t.Data, Math.round(t.Importo_Netto * 100)].join('|');
  }
  existing.forEach((t) => {
    existingHashes[t.ID_Hash] = true;
    const bk = balanceDedupKey(t);
    if (bk) existingBalanceCounts[bk] = (existingBalanceCounts[bk] || 0) + 1;
    const da = bbvaDateAmtKey(t);
    if (da) {
      existingBbvaDateAmtCounts[da] = (existingBbvaDateAmtCounts[da] || 0) + 1;
      if (t.Saldo_Dopo === null || t.Saldo_Dopo === undefined) {
        if (!existingBbvaNoSaldoRows[da]) existingBbvaNoSaldoRows[da] = [];
        existingBbvaNoSaldoRows[da].push({ _row: t._row, tx: t });
      }
    }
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
  const saldoBackfills = [];

  for (let i = 0; i < candidates.length; i++) {
    const item = candidates[i];
    try {
      let parsed;
      if (item.kind === 'BBVA') {
        const matrix = readXlsxAsMatrix(item.file);
        parsed = parseBbvaMatrix(matrix, rules, cfg);
      } else if (item.kind === 'Webank') {
        const matrix = readXlsxAsMatrix(item.file);
        parsed = parseWebankMatrix(matrix, rules, cfg);
      } else if (item.kind === 'TradeRepublic') {
        const csvText = item.file.getBlob().getDataAsString('UTF-8');
        parsed = parseTradeRepublicCsv(csvText);
      } else {
        const csvText = item.file.getBlob().getDataAsString('UTF-8');
        parsed = parseRevolutCsv(csvText, rules, cfg);
      }

      stats.cancelledSkipped += (parsed.cancelledSkipped || 0);
      stats.trNonDepositSkipped += (parsed.nonDepositSkipped || 0);

      const fileBalanceSeen = {};
      const acceptedBalanceCounts = {};
      const fileDateAmtSeen = {};
      const acceptedBbvaCounts = {};

      parsed.transactions.forEach((tx) => {
        const bk = balanceDedupKey(tx);
        const da = bbvaDateAmtKey(tx);
        if (bk) fileBalanceSeen[bk] = (fileBalanceSeen[bk] || 0) + 1;
        if (da) fileDateAmtSeen[da] = (fileDateAmtSeen[da] || 0) + 1;

        if (existingHashes[tx.ID_Hash] || (bk && fileBalanceSeen[bk] <= (existingBalanceCounts[bk] || 0))) {
          stats.duplicatesSkipped++;
          return;
        }
        // Deduplica cross-formato BBVA (Formato A con saldo vs Formato B senza saldo)
        if (da && fileDateAmtSeen[da] <= (existingBbvaDateAmtCounts[da] || 0)) {
          if (tx.Saldo_Dopo !== null && tx.Saldo_Dopo !== undefined && existingBbvaNoSaldoRows[da] && existingBbvaNoSaldoRows[da].length > 0) {
            const target = existingBbvaNoSaldoRows[da].shift();
            saldoBackfills.push({ row: target._row, saldo: tx.Saldo_Dopo });
          }
          stats.duplicatesSkipped++;
          return;
        }

        existingHashes[tx.ID_Hash] = true;
        if (bk) acceptedBalanceCounts[bk] = (acceptedBalanceCounts[bk] || 0) + 1;
        if (da) acceptedBbvaCounts[da] = (acceptedBbvaCounts[da] || 0) + 1;
        if (
          tx.Fonte_Categoria === 'Regola' ||
          tx.Fonte_Categoria === 'Regola_BBVA' ||
          tx.Fonte_Categoria === 'Regola_Webank' ||
          tx.Fonte_Categoria === 'Regola_Revolut' ||
          tx.Fonte_Categoria === 'Regola_TR'
        ) {
          stats.categorizedByRules++;
        }
        newRows.push(tx);
      });

      Object.keys(acceptedBalanceCounts).forEach((bk) => {
        existingBalanceCounts[bk] = (existingBalanceCounts[bk] || 0) + acceptedBalanceCounts[bk];
      });
      Object.keys(acceptedBbvaCounts).forEach((da) => {
        existingBbvaDateAmtCounts[da] = (existingBbvaDateAmtCounts[da] || 0) + acceptedBbvaCounts[da];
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
  // Applica eventuali backfill Saldo_Dopo da file Formato A su righe Formato B
  if (saldoBackfills.length > 0 && txSheet) {
    saldoBackfills.forEach((bf) => {
      txSheet.getRange(bf.row, 12).setValue(bf.saldo);
    });
    invalidateReqCache('tx');
  }
  // Persisti eventuali righe Revolut Partner / Giroconto_In auto-guarite sullo storico
  try {
    const rawExisting = readTransactionsRaw(ss);
    let healedCount = 0;
    const col56 = rawExisting.map((tx) => {
      if (tx.Conto === 'Revolut' && tx.Importo_Netto > 0 && tx.Fonte_Categoria !== 'Manuale') {
        const pt = classifyRevolutPositiveType(tx, cfg);
        if (pt === 'Entrata_Partner' && tx.Tipo !== 'Entrata_Partner') {
          tx.Tipo = 'Entrata_Partner';
          tx.Conto_Destinazione = '';
          tx.Categoria = 'Rimborsi';
          tx.Flag_Verifica = '';
          healedCount++;
        } else if (pt === 'Giroconto_In' && tx.Tipo !== 'Giroconto_In') {
          tx.Tipo = 'Giroconto_In';
          tx.Conto_Destinazione = 'Revolut';
          tx.Categoria = 'Giroconto Revolut';
          tx.Flag_Verifica = '';
          healedCount++;
        }
      }
      return [tx.Tipo, tx.Conto_Destinazione || ''];
    });
    if (healedCount > 0 && txSheet.getLastRow() >= 2) {
      txSheet.getRange(2, 5, col56.length, 2).setValues(col56);
      const col1315 = rawExisting.map((tx) => [tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica || '']);
      txSheet.getRange(2, 13, col1315.length, 3).setValues(col1315);
      stats.partnerFixed = healedCount;
      invalidateReqCache('tx');
    }
  } catch (_) {}

  if (newRows.length > 0) {
    try {
      const pushRec = reconcilePushWithOfficialRows(ss, newRows);
      stats.pushReconciled = pushRec.reconciled;
      stats.pushAmbiguous = pushRec.ambiguous;
    } catch (pushErr) {
      stats.warnings.push('Riconciliazione Push: ' + (pushErr && pushErr.message ? pushErr.message : String(pushErr)));
    }
    newRows.sort((a, b) => cmpStrAsc(a.Timestamp, b.Timestamp));
    const values = newRows.map(txToRow);
    txSheet.getRange(txSheet.getLastRow() + 1, 1, values.length, HEADERS.TX.length).setValues(values);
    stats.imported = newRows.length;
    invalidateReqCache('tx');
  }

  // Riconciliazione incrociata giroconti BBVA -> Webank (auto-guarigione se uno dei due era arrivato prima)
  try {
    const rawAfter = readTransactionsRaw(ss);
    const webankInList = rawAfter.filter((t) => t.Conto === 'Webank' && t.Tipo === 'Giroconto_In' && t.Importo_Netto > 0);
    if (webankInList.length > 0 && txSheet.getLastRow() >= 2) {
      const usedBbva = {};
      let webankHealed = 0;
      webankInList.forEach((wt) => {
        const wAmt = Math.abs(wt.Importo_Netto);
        const wMs = parseIsoToUtcMs(wt.Data);
        const match = rawAfter.find((bt) => {
          if (usedBbva[bt.ID_Hash]) return false;
          if (bt.Conto !== 'BBVA' || bt.Importo_Netto >= 0) return false;
          if (bt.Tipo !== 'Uscita' || bt.Fonte_Categoria === 'Manuale') return false;
          if (!/bonifico\s+eseguito/i.test(bt.Descrizione)) return false;
          if (Math.abs(Math.abs(bt.Importo_Netto) - wAmt) > 0.01) return false;
          const dDiff = Math.abs(parseIsoToUtcMs(bt.Data) - wMs) / 86400000;
          return dDiff <= 2;
        });
        if (match) {
          usedBbva[match.ID_Hash] = true;
          match.Tipo = 'Giroconto';
          match.Conto_Destinazione = 'Webank';
          match.Categoria = 'Giroconto Webank';
          match.Fonte_Categoria = 'Regola_BBVA';
          match.Flag_Verifica = '';
          webankHealed++;
        }
      });
      if (webankHealed > 0) {
        const col56w = rawAfter.map((tx) => [tx.Tipo, tx.Conto_Destinazione || '']);
        const col1315w = rawAfter.map((tx) => [tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica || '']);
        txSheet.getRange(2, 5, col56w.length, 2).setValues(col56w);
        txSheet.getRange(2, 13, col1315w.length, 3).setValues(col1315w);
        stats.webankTransfersHealed = webankHealed;
        invalidateReqCache('tx');
      }
    }
  } catch (_) {}

  // Categorizzazione Livello 2 (Gemini batch a chunk)
  if (cfg.GEMINI_API_KEY && (Date.now() - startMs) < MAX_EXEC_MS - 30000) {
    const aiRes = runGeminiCategorizationChunks(ss, cfg, startMs, 3);
    stats.categorizedByAI = aiRes.categorized;
    stats.pendingAI = aiRes.remaining;
    stats.newProposals = aiRes.newProposals || 0;
    if (aiRes.warning) stats.warnings.push(aiRes.warning);
  } else {
    stats.pendingAI = countPendingAI(readTransactions(ss));
  }

  // Verifica/riconciliazione automatica spese future confermate
  try {
    const recRes = reconcileFutureExpenses(ss);
    stats.futureVerified = recRes.verifiedCount;
    stats.futureRemoved = recRes.removedCount;
  } catch (recErr) {
    stats.warnings.push('Verifica spese future: ' + (recErr && recErr.message ? recErr.message : String(recErr)));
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

  // Resoconto mensile AI automatico per l'ultimo mese completo se ancora assente
  if (cfg.GEMINI_API_KEY && (Date.now() - startMs) < MAX_EXEC_MS - 25000) {
    try {
      const snapTx = readTransactions(ss);
      const snapCfg = readConfigMap(ss);
      const snapDash = computeDashboardPayload(snapTx, snapCfg, readFutureExpenses(ss), [], [], null);
      const ct = snapDash.views['50']['12m'].categoryTrends;
      const lastComp = ct && ct.lastCompleteMonth ? ct.lastCompleteMonth : '';
      if (lastComp) {
        const hasMonthly = readReports(ss).some(
          (r) => r.tipoReport === 'mensile' && r.periodoDa.slice(0, 7) === lastComp
        );
        if (!hasMonthly) {
          generateAndSaveMonthlyReport(ss, cfg, lastComp);
          stats.monthlyReportGenerated = true;
        }
      }
    } catch (mErr) {
      stats.warnings.push('Report mensile non generato: ' + (mErr && mErr.message ? mErr.message : String(mErr)));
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
// 9. Gemini AI — Categorizzazione a Chunk, Proposte Categorie, Report & Chat
// ---------------------------------------------------------------------------

function countPendingAI(transactions) {
  return transactions.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0).length;
}

function extractJsonFromText(rawText) {
  let clean = String(rawText || '').trim();
  const fenceMatch = clean.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1]) {
    clean = fenceMatch[1].trim();
  }
  try {
    return JSON.parse(clean);
  } catch (_) {
    const objStart = clean.indexOf('{');
    const objEnd = clean.lastIndexOf('}');
    if (objStart !== -1 && objEnd > objStart) {
      return JSON.parse(clean.slice(objStart, objEnd + 1));
    }
    const arrStart = clean.indexOf('[');
    const arrEnd = clean.lastIndexOf(']');
    if (arrStart !== -1 && arrEnd > arrStart) {
      return JSON.parse(clean.slice(arrStart, arrEnd + 1));
    }
    throw new Error('Output JSON Gemini non valido.');
  }
}

function callGeminiRaw(cfg, { prompt, contents, systemInstruction, temperature, responseMimeType, enableSearch, tools }) {
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurata nelle Script Properties.');
  }
  const model = cfg.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(cfg.GEMINI_API_KEY)}`;

  const reqBody = {
    contents: contents || [{ parts: [{ text: String(prompt || '') }] }],
    generationConfig: {
      temperature: temperature === undefined ? 0.1 : temperature,
    },
  };
  // Gemini 2.5 REST API restituisce HTTP 400 se si combinano tools e responseMimeType application/json
  if (Array.isArray(tools) && tools.length > 0) {
    reqBody.tools = tools;
  } else if (enableSearch) {
    reqBody.tools = [{ google_search: {} }];
  } else if (responseMimeType) {
    reqBody.generationConfig.responseMimeType = responseMimeType;
  }
  if (systemInstruction) {
    reqBody.systemInstruction = { parts: [{ text: String(systemInstruction) }] };
  }

  const resp = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json',
    payload: JSON.stringify(reqBody),
    muteHttpExceptions: true,
  });

  const code = resp.getResponseCode();
  const text = resp.getContentText();
  if (code < 200 || code >= 300) {
    throw new Error(`Gemini API HTTP ${code}: ${text.slice(0, 220)}`);
  }

  const data = JSON.parse(text);
  const parts = (data && data.candidates && data.candidates[0] &&
    data.candidates[0].content && data.candidates[0].content.parts) || [];
  const candidateText = parts
    .map((pt) => (pt && pt.text ? String(pt.text) : ''))
    .filter(Boolean)
    .join('\n')
    .trim();
  const hasFunctionCall = parts.some((pt) => pt && pt.functionCall && pt.functionCall.name);
  if (!candidateText && !hasFunctionCall) {
    throw new Error('Risposta Gemini vuota.');
  }
  return {
    text: candidateText,
    parts: parts,
    usage: data.usageMetadata || null,
  };
}

function callGeminiJson(cfg, prompt, temperature, opts) {
  const raw = callGeminiRaw(cfg, {
    prompt: prompt,
    temperature: temperature === undefined ? 0.1 : temperature,
    responseMimeType: 'application/json',
    enableSearch: false,
  });
  if (opts && opts.ss && opts.source && raw.usage) {
    recordTokenUsage(opts.ss, opts.source, raw.usage);
  }
  return extractJsonFromText(raw.text);
}

function callGeminiJsonGrounded(cfg, prompt, temperature, opts) {
  const wantsSearch = Boolean(opts && opts.enableSearch && cfg.GEMINI_ENABLE_SEARCH);
  if (wantsSearch) {
    try {
      const raw = callGeminiRaw(cfg, {
        prompt: prompt,
        temperature: temperature === undefined ? 0.1 : temperature,
        enableSearch: true,
      });
      if (opts && opts.ss && opts.source && raw.usage) {
        recordTokenUsage(opts.ss, opts.source, raw.usage);
      }
      return { data: extractJsonFromText(raw.text), usedSearch: true };
    } catch (_) {
      // Fallback automatico senza Google Search in caso di HTTP 400 / quota search / JSON malformato
    }
  }
  const data = callGeminiJson(cfg, prompt, temperature, opts);
  return { data: data, usedSearch: false };
}

function writeTxClassificationColumns(txSheet, allTx) {
  const lastRow = txSheet.getLastRow();
  if (lastRow < 2 || !allTx.length) return;
  const colRange = txSheet.getRange(2, 13, lastRow - 1, 3);
  const colValues = colRange.getValues();
  allTx.forEach((tx) => {
    const arrIdx = tx._row - 2;
    if (arrIdx >= 0 && arrIdx < colValues.length) {
      colValues[arrIdx][0] = tx.Categoria;
      colValues[arrIdx][1] = tx.Fonte_Categoria;
      colValues[arrIdx][2] = tx.Flag_Verifica;
    }
  });
  colRange.setValues(colValues);
  invalidateReqCache('tx');
}

function runGeminiCategorizationChunks(ss, cfg, startMs, maxChunks) {
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const configMap = readConfigMap(ss);
  const activeCategories = getActiveOutCategories(configMap);
  const allTx = readTransactions(ss);
  const expenseRows = allTx.filter((t) => t.Tipo === 'Uscita' && t.Importo_Netto < 0);
  let rentFixed = 0;
  if (cfg.RENT_MATCH) {
    allTx.forEach((t) => {
      if (t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0 &&
          matchesAnyName((t.Descrizione || '') + ' ' + (t.Dettaglio_Raw || ''), cfg.RENT_MATCH)) {
        t.Categoria = 'Casa';
        t.Fonte_Categoria = 'Regola_Affitto';
        t.Flag_Verifica = '';
        rentFixed++;
      }
    });
    if (rentFixed > 0) writeTxClassificationColumns(txSheet, allTx);
  }
  const pending = allTx.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0);

  if (pending.length === 0) {
    const totExp = expenseRows.length;
    return {
      categorized: rentFixed,
      remaining: 0,
      totalExpenses: totExp,
      categorizedExpenses: totExp,
      pctComplete: 100,
      newProposals: 0,
      warning: '',
      tokenUsage: readTokenUsage(configMap),
    };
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
  const allowedNormMap = {};
  activeCategories.forEach((c) => {
    allowedSet[c] = true;
    allowedNormMap[normalizeDesc(c)] = c;
  });
  const existingProposals = getCategoryProposals(configMap);
  const proposalNamesSet = {};
  existingProposals.forEach((p) => { proposalNamesSet[normalizeDesc(p.nome)] = true; });

  const limitChunks = maxChunks && maxChunks > 0 ? Math.floor(maxChunks) : 99;
  let chunksRun = 0;
  let categorizedRows = 0;
  let dirtySheet = false;
  let newProposalsCount = 0;
  let warning = '';
  let searchUsedAny = false;
  const chunkSize = cfg.GEMINI_ENABLE_SEARCH ? GEMINI_SEARCH_CHUNK_SIZE : GEMINI_CHUNK_SIZE;

  for (let i = 0; i < keys.length; i += chunkSize) {
    if (chunksRun >= limitChunks) break;
    if ((Date.now() - startMs) >= MAX_EXEC_MS) {
      warning = 'Limite tempo raggiunto: premi "Categorizza residui AI" per completare.';
      break;
    }

    const chunkKeys = keys.slice(i, i + chunkSize);
    const items = chunkKeys.map((k, idx) => {
      const rows = groupMap[k].rows;
      const medEur = round2(median(rows.map((r) => Math.abs(r.Importo_Netto))));
      return {
        id: idx,
        desc: groupMap[k].sampleDesc,
        count: rows.length,
        median_eur: medEur,
        account: rows[0] ? rows[0].Conto : '',
      };
    });
    const prompt = [
      'Sei un classificatore esperto di spese bancarie personali italiane.',
      cfg.GEMINI_ENABLE_SEARCH
        ? 'Usa Google Search (contesto Italia) per identificare gli esercenti locali, sigle, negozi o attività poco chiare prima di classificarli. Usa anche median_eur e count come indizi (es. 1-6€ frequenti spesso Bar & Caffè o Trasporti; 15-40€ locali spesso Alimentari o Ristoranti).'
        : 'Usa il nome esercente insieme a median_eur e count per identificare l’attività commerciale italiana più probabile.',
      'Assegna a ciascuna voce ESATTAMENTE una categoria tra questa lista:',
      JSON.stringify(activeCategories),
      'Usa "Casa" per affitto, canone locazione, condominio, mutuo casa, bollette (luce, gas, acqua, TARI), internet, telefonia e manutenzione casa.',
      'Usa "Bar & Caffè" per bar, caffè, colazioni, gelaterie, pasticcerie; "Ristoranti & Delivery" per ristoranti, pizzerie, sushi, pub, delivery.',
      'Usa "Carburante" solo per benzina/gasolio/GPL/ricarica auto; "Auto & Moto" per manutenzione, gomme, pedaggi, parcheggi, assicurazione, bollo; "Trasporti Pubblici" per treni, metro, bus, taxi, traghetti.',
      'Usa "Salute & Farmacia" per farmaci e visite mediche; "Sport & Fitness" per palestra, piscina, attrezzatura sportiva; "Cura Personale" per barbiere, parrucchiere, estetista, profumeria.',
      'Usa "Regali" SOLO per regali effettivi (fiori, gioiellerie, gift card, bomboniere, beneficenza). Usa "Altro" SOLO come ultima risorsa quando neppure cercando su Google è possibile identificare l’esercente o la causale (es. bonifico generico a privato).',
      'SOLO se un gruppo di spese NON rientra chiaramente in nessuna categoria esistente, puoi proporre al massimo 2 nuove categorie brevi (max 2 parole) in "proposte_nuove_categorie", assegnando intanto una categoria esistente di fallback.',
      'Rispondi SOLO con JSON puro valido (nessun testo prima o dopo, nessun blocco markdown):',
      '{"assegnazioni":[{"id":0,"categoria":"Supermercato"}],"proposte_nuove_categorie":[{"nome":"Animali","motivo":"Spese veterinarie ricorrenti","ids":[3]}]}',
      'Voci da classificare:',
      JSON.stringify(items),
    ].join('\n');

    try {
      const groundedRes = callGeminiJsonGrounded(cfg, prompt, 0.1, {
        ss: ss,
        source: 'categorizzazione',
        enableSearch: true,
      });
      if (groundedRes.usedSearch) searchUsedAny = true;
      const result = groundedRes.data;
      const list = Array.isArray(result)
        ? result
        : (result.assegnazioni || result.items || result.results || []);
      const proposals = (!Array.isArray(result) && Array.isArray(result.proposte_nuove_categorie))
        ? result.proposte_nuove_categorie
        : [];

      const matchedChunkKeys = {};
      list.forEach((entry) => {
        const idx = Number(entry.id);
        const rawCat = String(entry.categoria || '').trim();
        const cat = allowedSet[rawCat] ? rawCat : allowedNormMap[normalizeDesc(rawCat)];
        if (!isNaN(idx) && chunkKeys[idx] && cat) {
          matchedChunkKeys[chunkKeys[idx]] = true;
          const group = groupMap[chunkKeys[idx]];
          group.rows.forEach((tx) => {
            tx.Categoria = cat;
            tx.Fonte_Categoria = 'AI';
            tx.Flag_Verifica = tx.Flag_Verifica || 'AI';
            categorizedRows++;
            dirtySheet = true;
          });
        }
      });

      // Fallback sicuro: se il chunk ha risposto, eventuali voci omesse o con categoria non valida passano a Altro con flag Verifica così il loop 0-100% non si blocca mai
      if (list.length > 0) {
        chunkKeys.forEach((ck) => {
          if (matchedChunkKeys[ck]) return;
          const group = groupMap[ck];
          group.rows.forEach((tx) => {
            tx.Categoria = 'Altro';
            tx.Fonte_Categoria = 'AI';
            tx.Flag_Verifica = 'Verifica';
            categorizedRows++;
            dirtySheet = true;
          });
        });
      }

      proposals.forEach((prop) => {
        if (existingProposals.length >= 10) return;
        const nome = String(prop.nome || '').trim().slice(0, 32);
        const nomeKey = normalizeDesc(nome);
        if (!nome || nome.length < 3 || allowedSet[nome] || proposalNamesSet[nomeKey]) return;
        // Controlla anche case-insensitive contro categorie attive
        const alreadyActive = activeCategories.some((c) => normalizeDesc(c) === nomeKey);
        if (alreadyActive) return;

        const propIds = Array.isArray(prop.ids) ? prop.ids : [];
        const txHashes = [];
        const esempi = [];
        propIds.forEach((rawId) => {
          const idx = Number(rawId);
          if (!isNaN(idx) && chunkKeys[idx]) {
            const g = groupMap[chunkKeys[idx]];
            if (esempi.length < 4) esempi.push(g.sampleDesc);
            g.rows.forEach((tx) => txHashes.push(tx.ID_Hash));
          }
        });
        if (txHashes.length === 0) return;
        existingProposals.push({
          id: 'PROP_' + Date.now() + '_' + Math.floor(Math.random() * 1000),
          nome: nome,
          motivo: String(prop.motivo || 'Nuova categoria suggerita da AI').trim().slice(0, 140),
          esempi: esempi,
          txHashes: txHashes,
          createdAt: todayIso(),
        });
        proposalNamesSet[nomeKey] = true;
        newProposalsCount++;
      });

      chunksRun++;
    } catch (err) {
      warning = 'Errore chunk Gemini: ' + (err && err.message ? err.message : String(err));
      break;
    }
  }

  // Scrittura bulk singola su Foglio Transazioni (enorme speedup rispetto a loop riga-per-riga)
  if (dirtySheet && allTx.length > 0) {
    const lastRow = txSheet.getLastRow();
    if (lastRow >= 2) {
      const colRange = txSheet.getRange(2, 13, lastRow - 1, 3);
      const colValues = colRange.getValues();
      allTx.forEach((tx) => {
        const arrIdx = tx._row - 2;
        if (arrIdx >= 0 && arrIdx < colValues.length) {
          colValues[arrIdx][0] = tx.Categoria;
          colValues[arrIdx][1] = tx.Fonte_Categoria;
          colValues[arrIdx][2] = tx.Flag_Verifica;
        }
      });
      colRange.setValues(colValues);
      invalidateReqCache('tx');
    }
  }

  if (newProposalsCount > 0) {
    setConfigValues(ss, { proposte_categorie_ai: JSON.stringify(existingProposals.slice(0, 10)) });
  }

  const remaining = countPendingAI(allTx);
  const totalExpenses = expenseRows.length;
  const categorizedExpenses = Math.max(0, totalExpenses - remaining);
  const pctComplete = totalExpenses > 0 ? Math.round((categorizedExpenses / totalExpenses) * 100) : 100;

  return {
    categorized: categorizedRows + rentFixed,
    remaining: remaining,
    totalExpenses: totalExpenses,
    categorizedExpenses: categorizedExpenses,
    pctComplete: pctComplete,
    newProposals: newProposalsCount,
    searchUsed: searchUsedAny,
    warning: warning,
    tokenUsage: readTokenUsage(readConfigMap(ss)),
  };
}

function handleCategorizePendingAI(payload) {
  const startMs = Date.now();
  const cfg = getScriptConfig();
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurata nelle Script Properties.');
  }
  const maxChunks = payload && payload.maxChunks ? Number(payload.maxChunks) : 2;
  const ss = getSpreadsheet();
  const res = runGeminiCategorizationChunks(ss, cfg, startMs, maxChunks);
  return {
    ok: true,
    categorized: res.categorized,
    remaining: res.remaining,
    totalExpenses: res.totalExpenses,
    categorizedExpenses: res.categorizedExpenses,
    pctComplete: res.pctComplete,
    newProposals: res.newProposals,
    searchUsed: res.searchUsed,
    warning: res.warning,
    tokenUsage: res.tokenUsage,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

// Batch automatico ogni 3 ore (trigger a tempo). Esegue l'AI solo se ci sono movimenti 'Da_Categorizzare'.
function scheduledCategorizePending() {
  const startMs = Date.now();
  resetReqCache();
  try {
    withScriptLock(() => {
      const cfg = getScriptConfig();
      const ss = getSpreadsheet();
      const pending = readTransactions(ss).filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0);
      if (pending.length === 0) return;
      invalidateDashboardCache();
      if (!cfg.GEMINI_API_KEY) {
        // Senza AI applichiamo comunque la regola affitto
        runGeminiCategorizationChunks(ss, { RENT_MATCH: cfg.RENT_MATCH, GEMINI_ENABLE_SEARCH: false }, startMs, 0.0001);
        return;
      }
      runGeminiCategorizationChunks(ss, cfg, startMs, 5);
    }, 5000);
  } catch (err) {
    console.error('scheduledCategorizePending: ' + (err && err.message ? err.message : err));
  } finally {
    clearReqCache();
  }
}

// Da eseguire UNA VOLTA dall'editor Apps Script: crea il trigger ogni 3 ore (idempotente).
function installCategorizationTrigger() {
  ScriptApp.getProjectTriggers().forEach((t) => {
    if (t.getHandlerFunction() === 'scheduledCategorizePending') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('scheduledCategorizePending').timeBased().everyHours(3).create();
  return 'Trigger creato: scheduledCategorizePending ogni 3 ore.';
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
    vista: '50% personale (Revolut dimezzato, BBVA, Webank e Contanti al 100%)',
    patrimonio_netto_eur: analytics.silosBase.netWorth50,
    webank_saldo_eur: analytics.silosBase.webank,
    pac_versato_eur: analytics.silosBase.pac,
    savings_rate_pct: view.kpis.savingsRate,
    runway_mesi: view.kpis.runwayMonths,
    spese_ultimi_7_giorni_per_categoria: view.weeklyComparison,
    alert_automatici: view.alerts,
  };

  const prompt = [
    'Sei un financial coach personale pragmatico, diretto e sintetico.',
    'Analizza i seguenti dati aggregati settimanali (tutti in EUR, vista personale 50% Revolut; il PAC è solo capitale versato senza rendimenti).',
    'Non segnalare l’affitto ricorrente in categoria "Casa" come spesa anomala.',
    'Rispondi SOLO con un oggetto JSON con questa struttura esatta:',
    '{"riepilogo":"2-3 frasi concrete con numeri","consigli":["max 3 consigli pratici e specifici"],"alert_ai":["eventuali note sintetiche su categorie in sforamento o spese anomale"]}',
    'Dati:',
    JSON.stringify(summaryInput),
  ].join('\n');

  const aiObj = callGeminiJson(cfg, prompt, 0.35, { ss: ss, source: 'report' });
  const report = {
    id: 'REP_' + Date.now(),
    tipoReport: 'settimanale',
    dataGenerazione: new Date().toISOString().replace('T', ' ').slice(0, 19),
    periodoDa: periodFrom,
    periodoA: refDate,
    riepilogo: String(aiObj.riepilogo || ''),
    consigli: Array.isArray(aiObj.consigli) ? aiObj.consigli.slice(0, 3).map(String) : [],
    alertAi: Array.isArray(aiObj.alert_ai) ? aiObj.alert_ai.slice(0, 5).map(String) : [],
  };

  const sheet = ss.getSheetByName(SHEET_NAMES.REPORTS);
  ensureReportHeaders(sheet);
  sheet.appendRow([
    report.id,
    report.dataGenerazione,
    report.periodoDa,
    report.periodoA,
    report.riepilogo,
    JSON.stringify(report.consigli),
    JSON.stringify(report.alertAi),
    'settimanale',
  ]);
  invalidateReqCache('reports');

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

function lastDayOfMonthIso(ym) {
  const parts = String(ym || '').split('-');
  if (parts.length !== 2) return todayIso();
  const y = Number(parts[0]);
  const m = Number(parts[1]);
  const d = new Date(Date.UTC(y, m, 0));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}-${pad2(d.getUTCDate())}`;
}

function generateAndSaveMonthlyReport(ss, cfg, targetMonth) {
  const allTx = readTransactions(ss);
  const configMap = readConfigMap(ss);
  const futureExpenses = readFutureExpenses(ss);
  const analytics = computeDashboardPayload(allTx, configMap, futureExpenses, [], [], null);
  const v12 = analytics.views['50']['12m'];
  const refDate = analytics.meta.lastDate || todayIso();
  const ct = v12.categoryTrends || { lastCompleteMonth: '', monthlyAlerts: [], window6m: [], window12m: [] };

  const ym = (targetMonth && /^\d{4}-\d{2}$/.test(String(targetMonth)))
    ? String(targetMonth)
    : (ct.lastCompleteMonth || '');

  const periodFrom = ym ? `${ym}-01` : addDaysIso(refDate, -29);
  const periodTo = ym ? lastDayOfMonthIso(ym) : refDate;

  // Aggregazione del mese selezionato (vista personale 50% Revolut)
  let monthIncome = 0;
  let monthGrossExp = 0;
  let monthRefunds = 0;
  let monthPac = 0;
  const monthCats = {};
  const pacCanonical = computeCanonicalPacTransfers(allTx);
  pacCanonical.canonicalEvents.forEach((ev) => {
    if (ev.Data >= periodFrom && ev.Data <= periodTo) {
      monthPac = round2(monthPac + ev.amount);
    }
  });
  allTx.forEach((t) => {
    if (t.Data < periodFrom || t.Data > periodTo) return;
    const factor = t.Conto === 'Revolut' ? 0.5 : 1.0;
    if (t.Tipo === 'Entrata') {
      monthIncome = round2(monthIncome + Math.max(0, t.Importo_Netto) * factor);
    } else if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
      monthRefunds = round2(monthRefunds + Math.abs(t.Importo_Netto) * factor);
    } else if (t.Tipo === 'Uscita') {
      const a = round2(Math.abs(t.Importo_Netto) * factor);
      monthGrossExp = round2(monthGrossExp + a);
      monthCats[t.Categoria] = round2((monthCats[t.Categoria] || 0) + a);
    }
  });
  const monthNetExp = round2(Math.max(0, monthGrossExp - monthRefunds));
  const monthSr = monthIncome > 0 ? round2(((monthIncome - monthNetExp) / monthIncome) * 100) : 0;

  const catBreakdown = Object.keys(monthCats)
    .map((k) => ({ categoria: k, spesa_mese_eur: monthCats[k] }))
    .sort((a, b) => b.spesa_mese_eur - a.spesa_mese_eur)
    .slice(0, 14);

  const summaryInput = {
    mese_riferimento: ym || `${periodFrom} -> ${periodTo}`,
    periodo: `${periodFrom} -> ${periodTo}`,
    vista: '50% personale (Revolut dimezzato, BBVA, Webank e Contanti al 100%)',
    patrimonio_netto_eur: analytics.silosBase.netWorth50,
    webank_saldo_eur: analytics.silosBase.webank,
    pac_versato_totale_eur: analytics.silosBase.pac,
    pac_versato_mese_eur: monthPac,
    entrate_mese_eur: monthIncome,
    spese_nette_mese_eur: monthNetExp,
    savings_rate_mese_pct: monthSr,
    runway_mesi: v12.kpis.runwayMonths,
    spese_per_categoria_mese: catBreakdown,
    alert_mensili_categoria: ct.monthlyAlerts,
    tendenze_6_mesi: ct.window6m,
    tendenze_12_mesi: ct.window12m,
  };

  const prompt = [
    'Sei un financial coach personale pragmatico, diretto e orientato ai trend mensili.',
    'Analizza il mese indicato (tutti i valori in EUR, vista personale 50% Revolut; il PAC è solo capitale versato).',
    'Evidenzia sia gli scostamenti del mese rispetto alla media sia le categorie strutturalmente in aumento o in calo su 6 e 12 mesi.',
    'Rispondi SOLO con un oggetto JSON con questa struttura esatta:',
    '{"riepilogo":"3-4 frasi concrete con numeri del mese e tendenze principali","consigli":["max 3 consigli pratici e misurabili"],"alert_ai":["note sintetiche sulle categorie in aumento o in declino su 6-12 mesi"]}',
    'Dati:',
    JSON.stringify(summaryInput),
  ].join('\n');

  const aiObj = callGeminiJson(cfg, prompt, 0.35, { ss: ss, source: 'report' });
  const report = {
    id: 'REPM_' + Date.now(),
    tipoReport: 'mensile',
    dataGenerazione: new Date().toISOString().replace('T', ' ').slice(0, 19),
    periodoDa: periodFrom,
    periodoA: periodTo,
    riepilogo: String(aiObj.riepilogo || ''),
    consigli: Array.isArray(aiObj.consigli) ? aiObj.consigli.slice(0, 3).map(String) : [],
    alertAi: Array.isArray(aiObj.alert_ai) ? aiObj.alert_ai.slice(0, 6).map(String) : [],
  };

  const sheet = ss.getSheetByName(SHEET_NAMES.REPORTS);
  ensureReportHeaders(sheet);
  sheet.appendRow([
    report.id,
    report.dataGenerazione,
    report.periodoDa,
    report.periodoA,
    report.riepilogo,
    JSON.stringify(report.consigli),
    JSON.stringify(report.alertAi),
    'mensile',
  ]);
  invalidateReqCache('reports');

  return report;
}

function handleGenerateMonthlyReport(payload) {
  const cfg = getScriptConfig();
  const ss = getSpreadsheet();
  const targetMonth = payload && payload.month ? String(payload.month).trim() : '';
  const report = generateAndSaveMonthlyReport(ss, cfg, targetMonth);
  return {
    ok: true,
    report: report,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleReclassifyTransactions(payload) {
  const cfg = getScriptConfig();
  const ss = getSpreadsheet();
  const includeManual = Boolean(payload && payload.includeManual);

  // 1. Aggiorna le regole Default alle 17 categorie mantenendo intatte quelle Manuale
  const rulesSheet = ss.getSheetByName(SHEET_NAMES.RULES);
  const existingRules = readRules(ss);
  const manualRules = existingRules
    .filter((r) => r.origine === 'Manuale')
    .map((r) => [
      r.id,
      r.pattern,
      LEGACY_CATEGORY_MAP[r.categoria] || r.categoria,
      r.tipoOverride || '',
      r.destOverride || '',
      'Manuale',
    ]);

  const mergedRuleRows = manualRules.concat(DEFAULT_RULES);
  if (rulesSheet.getLastRow() > 1) {
    rulesSheet.getRange(2, 1, rulesSheet.getLastRow() - 1, HEADERS.RULES.length).clearContent();
  }
  if (mergedRuleRows.length > 0) {
    rulesSheet.getRange(2, 1, mergedRuleRows.length, HEADERS.RULES.length).setValues(mergedRuleRows);
  }
  invalidateReqCache('rules');

  // Ordine ricerca: prima regole Manuale, poi Default
  const activeRules = mergedRuleRows.map((r) => ({
    id: String(r[0] || ''),
    pattern: String(r[1] || ''),
    categoria: String(r[2] || ''),
    tipoOverride: String(r[3] || ''),
    destOverride: String(r[4] || ''),
    origine: String(r[5] || ''),
  }));

  // 2. Rilegge le righe grezze per rilevare e persistere le correzioni reali
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactionsRaw(ss);
  let partnerFixed = 0;
  let reclassifiedByRules = 0;
  let queuedForAI = 0;
  let manualMigrated = 0;

  allTx.forEach((tx) => {
    // Auto-guarigione righe positive Revolut (Partner / Giroconto_In)
    if (tx.Conto === 'Revolut' && tx.Importo_Netto > 0 && tx.Fonte_Categoria !== 'Manuale') {
      const posType = classifyRevolutPositiveType(tx, cfg);
      if (posType === 'Entrata_Partner') {
        if (tx.Tipo !== 'Entrata_Partner') partnerFixed++;
        tx.Tipo = 'Entrata_Partner';
        tx.Conto_Destinazione = '';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
        tx.Flag_Verifica = '';
        return;
      }
      if (posType === 'Giroconto_In') {
        if (tx.Tipo !== 'Giroconto_In') partnerFixed++;
        tx.Tipo = 'Giroconto_In';
        tx.Conto_Destinazione = 'Revolut';
        tx.Categoria = 'Giroconto Revolut';
        tx.Fonte_Categoria = 'Regola_Revolut';
        tx.Flag_Verifica = '';
        return;
      }
      if (posType === 'Entrata_Rimborso') {
        tx.Tipo = 'Entrata_Rimborso';
        tx.Conto_Destinazione = '';
        tx.Categoria = 'Rimborsi';
        tx.Fonte_Categoria = 'Regola_Revolut';
        tx.Flag_Verifica = '';
        return;
      }
    }

    if (tx.Tipo !== 'Uscita' || !(tx.Importo_Netto < 0)) {
      if (LEGACY_CATEGORY_MAP[tx.Categoria]) {
        tx.Categoria = LEGACY_CATEGORY_MAP[tx.Categoria];
      }
      return;
    }

    if (tx.Fonte_Categoria === 'Manuale' && !includeManual) {
      if (LEGACY_CATEGORY_MAP[tx.Categoria]) {
        tx.Categoria = LEGACY_CATEGORY_MAP[tx.Categoria];
        manualMigrated++;
      }
      return;
    }

    if (tx.Fonte_Categoria === 'Regola_Affitto' || (cfg.RENT_MATCH && matchesAnyName(tx.Descrizione, cfg.RENT_MATCH))) {
      tx.Categoria = 'Casa';
      tx.Fonte_Categoria = 'Regola_Affitto';
      tx.Flag_Verifica = '';
      reclassifiedByRules++;
      return;
    }

    const rule = findRuleMatch(tx.Descrizione, activeRules);
    if (rule) {
      applyRuleOverride(tx, rule);
      tx.Flag_Verifica = '';
      reclassifiedByRules++;
    } else {
      tx.Categoria = 'Altro';
      tx.Fonte_Categoria = 'Da_Categorizzare';
      tx.Flag_Verifica = '';
      queuedForAI++;
    }
  });

  if (allTx.length > 0 && txSheet.getLastRow() >= 2) {
    const col56 = allTx.map((tx) => [tx.Tipo, tx.Conto_Destinazione || '']);
    txSheet.getRange(2, 5, col56.length, 2).setValues(col56);
    const col1315 = allTx.map((tx) => [tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica || '']);
    txSheet.getRange(2, 13, col1315.length, 3).setValues(col1315);
    invalidateReqCache('tx');
  }

  setConfigValues(ss, { proposte_categorie_ai: '[]' });

  return {
    ok: true,
    partnerFixed: partnerFixed,
    reclassifiedByRules: reclassifiedByRules,
    queuedForAI: queuedForAI,
    manualMigrated: manualMigrated,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

// ---------------------------------------------------------------------------
// 10. Azioni CRUD (Transazioni, Contanti, Regole, Spese Future, Config)
// ---------------------------------------------------------------------------

function handleGetDashboard(payload, wantCompact) {
  const force = Boolean(payload && payload.forceRefresh);
  const rawW = payload && payload.accountWeights ? normalizeAccountWeights(payload.accountWeights, '50') : null;
  const isCustom = Boolean(rawW && !isDefaultPersonalWeights(rawW) && !isDefaultCoupleWeights(rawW));
  const customSig = isCustom ? weightsSignature(rawW) : '';
  if (!force) {
    const cached = getCachedDashboard(Boolean(wantCompact), customSig);
    if (cached) return { ok: true, dashboard: cached, cached: true };
  }
  const ss = getSpreadsheet();
  return buildDashboardResponse(ss, isCustom ? rawW : null);
}

function buildDashboardResponse(ss, customWeights) {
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
    lastSyncStats,
    customWeights || null
  );
  const customSig = customWeights ? weightsSignature(customWeights) : '';
  putCachedDashboard(dashboard, customSig);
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
    txs = txs.filter((t) =>
      t.Flag_Verifica === 'Verifica' ||
      t.Flag_Verifica === 'AI' ||
      t.Fonte_Categoria === 'AI' ||
      (t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0)
    );
  } else if (filter === 'pending') {
    txs = txs.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0);
  } else if (filter === 'ai') {
    txs = txs.filter((t) => t.Fonte_Categoria === 'AI');
  } else if (filter === 'verifica') {
    txs = txs.filter((t) => t.Flag_Verifica === 'Verifica');
  } else if (filter === 'cash') {
    txs = txs.filter((t) => t.Conto === 'Contanti');
  } else if (filter === 'out') {
    txs = txs.filter((t) => t.Tipo === 'Uscita');
  } else if (filter === 'in') {
    txs = txs.filter((t) =>
      t.Tipo === 'Entrata' ||
      t.Tipo === 'Entrata_Partner' ||
      t.Tipo === 'Entrata_Rimborso' ||
      t.Tipo === 'Entrata_AltraCarta'
    );
  } else if (filter === 'transfers') {
    txs = txs.filter((t) =>
      t.Tipo === 'Giroconto' ||
      t.Tipo === 'Giroconto_In' ||
      t.Tipo === 'Versamento_PAC'
    );
  }
  if (search) {
    txs = txs.filter((t) =>
      normalizeDesc(t.Descrizione).indexOf(search) !== -1 ||
      normalizeDesc(t.Dettaglio_Raw).indexOf(search) !== -1 ||
      normalizeDesc(t.Categoria).indexOf(search) !== -1 ||
      normalizeDesc(t.Conto).indexOf(search) !== -1 ||
      String(t.Data || '').indexOf(search) !== -1
    );
  }

  txs = txs.slice().sort((a, b) => cmpStrDesc(a.Timestamp, b.Timestamp));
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
  const category = String(payload.category || (direction === 'Entrata' ? 'Extra (13ª / 14ª / Regali)' : 'Altro')).trim();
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
  invalidateReqCache('tx');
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
  const defaultCat = delta < 0 ? 'Altro' : 'Extra (13ª / 14ª / Regali)';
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

  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  txSheet.appendRow(txToRow(tx));
  tx._row = txSheet.getLastRow();
  allTx.push(tx);
  if (_reqCache) _reqCache.txRaw = null;
  return {
    ok: true,
    idHash: tx.ID_Hash,
    adjusted: delta,
    newBalance: targetBalance,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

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
  } else if (cat === 'Giroconto Webank') {
    tx.Tipo = tx.Conto === 'Webank' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
    tx.Conto_Destinazione = 'Webank';
  } else if (cat === 'Giroconto BBVA') {
    tx.Tipo = tx.Conto === 'BBVA' && tx.Importo_Netto > 0 ? 'Giroconto_In' : 'Giroconto';
    tx.Conto_Destinazione = 'BBVA';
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

function handleUpdateCashTransaction(payload) {
  const ss = getSpreadsheet();
  const idHash = String(payload.idHash || '').trim();
  if (!idHash) throw new Error('ID movimento contanti mancante.');
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  const target = allTx.find((t) => t.ID_Hash === idHash);
  if (!target) throw new Error('Movimento non trovato.');
  if (target.Conto !== 'Contanti') {
    throw new Error('Solo i movimenti Contanti possono essere modificati da questa sezione.');
  }

  const direction = String(payload.direction || target.Tipo || 'Uscita') === 'Entrata' ? 'Entrata' : 'Uscita';
  const amountAbs = round2(Math.abs(parseNumberEU(payload.amount)));
  if (amountAbs <= 0) throw new Error('Inserisci un importo maggiore di 0.');
  const parsedDate = parseDateFlexible(payload.date || target.Data || todayIso());
  if (!parsedDate) throw new Error('Data non valida.');
  const category = String(payload.category || (direction === 'Entrata' ? 'Extra (13ª / 14ª / Regali)' : 'Altro')).trim();
  const note = String(payload.note || (direction === 'Entrata' ? 'Entrata contanti' : 'Spesa contanti')).trim();
  const signed = direction === 'Entrata' ? amountAbs : -amountAbs;
  const oldTime = String(target.Timestamp || '').slice(11, 19) || new Date().toTimeString().slice(0, 8);

  target.Data = parsedDate.isoDate;
  target.Timestamp = `${parsedDate.isoDate} ${oldTime}`;
  target.Tipo = direction;
  target.Conto_Destinazione = '';
  target.Descrizione = note;
  target.Dettaglio_Raw = 'Manuale | ' + note;
  target.Importo_Lordo = signed;
  target.Costo = 0;
  target.Importo_Netto = signed;
  target.Saldo_Dopo = null;
  target.Categoria = category;
  target.Fonte_Categoria = 'Manuale';
  target.Flag_Verifica = '';

  txSheet.getRange(target._row, 1, 1, HEADERS.TX.length).setValues([txToRow(target)]);
  if (_reqCache) _reqCache.txRaw = null;
  return {
    ok: true,
    idHash: target.ID_Hash,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleDeleteCashTransaction(payload) {
  const ss = getSpreadsheet();
  const idHash = String(payload.idHash || '').trim();
  if (!idHash) throw new Error('ID movimento contanti mancante.');
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  const idx = allTx.findIndex((t) => t.ID_Hash === idHash);
  if (idx === -1) throw new Error('Movimento non trovato.');
  const target = allTx[idx];
  if (target.Conto !== 'Contanti') {
    throw new Error('Solo i movimenti Contanti possono essere eliminati.');
  }
  txSheet.deleteRow(target._row);
  allTx.splice(idx, 1);
  if (_reqCache) _reqCache.txRaw = null;
  return {
    ok: true,
    deleted: true,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function batchWriteTxCategoryUpdates(txSheet, allTx, modifiedRows) {
  if (!modifiedRows || modifiedRows.length === 0) return;
  if (modifiedRows.length <= 3) {
    for (let i = 0; i < modifiedRows.length; i++) {
      const tx = modifiedRows[i];
      txSheet.getRange(tx._row, 5, 1, 2).setValues([[tx.Tipo, tx.Conto_Destinazione]]);
      txSheet.getRange(tx._row, 13, 1, 3).setValues([[tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica]]);
    }
    return;
  }
  // Batch write entire columns 5..6 and 13..15 in 2 RPCs instead of 2*N RPCs
  const lastRow = txSheet.getLastRow();
  if (lastRow <= 1) return;
  const numRows = lastRow - 1;
  const col56 = txSheet.getRange(2, 5, numRows, 2).getValues();
  const col1315 = txSheet.getRange(2, 13, numRows, 3).getValues();
  for (let i = 0; i < modifiedRows.length; i++) {
    const tx = modifiedRows[i];
    const rIdx = tx._row - 2;
    if (rIdx >= 0 && rIdx < numRows) {
      col56[rIdx] = [tx.Tipo, tx.Conto_Destinazione];
      col1315[rIdx] = [tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica];
    }
  }
  txSheet.getRange(2, 5, numRows, 2).setValues(col56);
  txSheet.getRange(2, 13, numRows, 3).setValues(col1315);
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

  applyCategoryChange(target, newCat);
  const modifiedRows = [target];
  let updatedCount = 1;

  if (payload.saveRule && String(payload.saveRule.pattern || '').trim() !== '') {
    const rawPattern = String(payload.saveRule.pattern).trim();
    // Verifica validità regex
    const re = new RegExp(rawPattern, 'i');
    const ruleId = 'M_' + Date.now();
    const isInternalCat = (
      newCat === 'Versamento PAC' ||
      newCat === 'Giroconto Revolut' ||
      newCat === 'Giroconto Webank' ||
      newCat === 'Giroconto BBVA' ||
      newCat === 'Prelievo Contanti'
    );
    const tipoOverride = isInternalCat ? 'Giroconto' : '';
    const destOverride = newCat === 'Versamento PAC' ? 'PAC'
      : (newCat === 'Giroconto Revolut' ? 'Revolut'
      : (newCat === 'Giroconto Webank' ? 'Webank'
      : (newCat === 'Giroconto BBVA' ? 'BBVA'
      : (newCat === 'Prelievo Contanti' ? 'Contanti' : ''))));

    ss.getSheetByName(SHEET_NAMES.RULES).appendRow([
      ruleId, rawPattern, newCat, tipoOverride, destOverride, 'Manuale',
    ]);
    invalidateReqCache('rules');

    if (payload.saveRule.applyExisting) {
      for (let i = 0; i < allTx.length; i++) {
        const tx = allTx[i];
        if (tx.ID_Hash === target.ID_Hash || tx.Fonte_Categoria === 'Manuale') continue;
        if (re.test(tx.Descrizione) || re.test(tx.Dettaglio_Raw)) {
          applyCategoryChange(tx, newCat);
          modifiedRows.push(tx);
          updatedCount++;
        }
      }
    }
  }

  batchWriteTxCategoryUpdates(txSheet, allTx, modifiedRows);
  if (_reqCache) _reqCache.txRaw = null;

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
  const ricorrenza = normalizeRecurrence(payload.ricorrenza);
  const note = String(payload.note || '').trim();
  const attiva = payload.attiva === undefined ? true : Boolean(payload.attiva);
  const origine = String(payload.origine || '').trim() || 'Manuale';
  const stato = String(payload.stato || '').trim() || (attiva ? 'Confermata' : 'Avvenuta');
  const patternMatch = String(payload.patternMatch || '').trim();
  const contoPrevisto = String(payload.contoPrevisto || '').trim();

  if (!titolo) throw new Error('Inserisci un titolo per la spesa futura.');
  if (importo <= 0) throw new Error('Inserisci un importo valido.');
  if (!parsedDate) throw new Error('Inserisci una data valida.');

  const futureList = readFutureExpenses(ss);
  const id = String(payload.id || '').trim();
  if (id) {
    const existing = futureList.find((x) => x.id === id);
    if (existing) {
      const nextOrig = payload.origine !== undefined ? origine : existing.origine;
      const nextStato = payload.stato !== undefined ? stato : existing.stato;
      const nextPat = payload.patternMatch !== undefined ? patternMatch : existing.patternMatch;
      const nextConto = payload.contoPrevisto !== undefined ? contoPrevisto : existing.contoPrevisto;
      sheet.getRange(existing._row, 1, 1, HEADERS.FUTURE.length).setValues([[
        id, titolo, importo, parsedDate.isoDate, ricorrenza, note, attiva,
        nextOrig, nextStato, nextPat, nextConto,
      ]]);
      existing.titolo = titolo;
      existing.importo = importo;
      existing.dataPrevista = parsedDate.isoDate;
      existing.ricorrenza = ricorrenza;
      existing.note = note;
      existing.attiva = attiva;
      existing.origine = nextOrig;
      existing.stato = nextStato;
      existing.patternMatch = nextPat;
      existing.contoPrevisto = nextConto;
      return { ok: true, id: id, dashboard: buildDashboardResponse(ss).dashboard };
    }
  }

  const newId = 'SF_' + Date.now();
  sheet.appendRow([
    newId, titolo, importo, parsedDate.isoDate, ricorrenza, note, attiva,
    origine, stato, patternMatch, contoPrevisto,
  ]);
  futureList.push({
    _row: sheet.getLastRow(),
    id: newId, titolo, importo, dataPrevista: parsedDate.isoDate, ricorrenza, note, attiva,
    origine, stato, patternMatch, contoPrevisto,
  });
  return { ok: true, id: newId, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleDeleteFutureExpense(payload) {
  const ss = getSpreadsheet();
  const id = String(payload.id || '').trim();
  const futureList = readFutureExpenses(ss);
  const idx = futureList.findIndex((x) => x.id === id);
  if (idx !== -1) {
    ss.getSheetByName(SHEET_NAMES.FUTURE).deleteRow(futureList[idx]._row);
    futureList.splice(idx, 1);
  }
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleConfirmPredictedExpense(payload) {
  const ss = getSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  const titolo = String(payload.titolo || '').trim();
  const importo = round2(Math.abs(parseNumberEU(payload.importo)));
  const parsedDate = parseDateFlexible(payload.dataPrevista || todayIso());
  const ricorrenza = normalizeRecurrence(payload.ricorrenza || 'mensile');
  const patternMatch = String(payload.patternKey || payload.patternMatch || normalizeDesc(titolo)).trim();
  const isCatEstimate = normalizeDesc(patternMatch).indexOf('cat:') === 0;
  const origine = isCatEstimate ? 'Stima_Categoria' : 'Stima_Auto';
  const contoPrevisto = isCatEstimate ? '' : String(payload.account || payload.contoPrevisto || '').trim();
  const note = String(
    payload.note || (isCatEstimate
      ? ('Budget mensile stimato per categoria (' + titolo + ')')
      : ('Stima confermata da storico (' + (payload.category || 'Spesa ricorrente') + ')'))
  ).trim();

  if (!titolo || importo <= 0 || !parsedDate) {
    throw new Error('Dati stima incompleti (titolo, importo o data mancanti).');
  }

  // Evita duplicati sulla stessa chiave ricorrente
  const futureList = readFutureExpenses(ss);
  const existing = futureList.find((x) =>
    x.stato !== 'Scartata' && normalizeDesc(x.patternMatch || x.titolo) === normalizeDesc(patternMatch)
  );
  if (existing) {
    return { ok: true, id: existing.id, dashboard: buildDashboardResponse(ss).dashboard };
  }

  const newId = (isCatEstimate ? 'SF_CAT_' : 'SF_AUTO_') + Date.now() + '_' + Math.floor(Math.random() * 1000);
  sheet.appendRow([
    newId, titolo, importo, parsedDate.isoDate, ricorrenza, note, true,
    origine, 'Confermata', patternMatch, contoPrevisto,
  ]);
  futureList.push({
    _row: sheet.getLastRow(),
    id: newId, titolo, importo, dataPrevista: parsedDate.isoDate, ricorrenza, note, attiva: true,
    origine, stato: 'Confermata', patternMatch, contoPrevisto,
  });
  return { ok: true, id: newId, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleDismissPredictedExpense(payload) {
  const ss = getSpreadsheet();
  const patternKey = normalizeDesc(payload.patternKey || '');
  if (!patternKey) throw new Error('patternKey mancante.');
  const cfgMap = readConfigMap(ss);
  const dismissed = getDismissedPredictions(cfgMap);
  if (dismissed.indexOf(patternKey) === -1) {
    dismissed.push(patternKey);
    setConfigValues(ss, { stime_scartate: JSON.stringify(dismissed) });
  }
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function reconcileFutureExpenses(ss, opts) {
  const sheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  ensureFutureHeaders(sheet);
  const futureList = readFutureExpenses(ss);
  const allTx = readTransactions(ss);
  const bankTx = allTx.filter((t) => t.Conto === 'BBVA' || t.Conto === 'Webank' || t.Conto === 'Revolut');
  if (bankTx.length === 0 || futureList.length === 0) {
    return { verifiedCount: 0, removedCount: 0, missedManualCount: 0 };
  }

  const refDate = bankTx.reduce((maxD, t) => (t.Data > maxD ? t.Data : maxD), '');
  if (!refDate) return { verifiedCount: 0, removedCount: 0, missedManualCount: 0 };

  const autoDeleteManual = Boolean(opts && opts.autoDeleteManual);
  const rowsToDelete = [];
  let verifiedCount = 0;
  let removedCount = 0;
  let missedManualCount = 0;

  futureList.forEach((f) => {
    if (f.attiva === false || f.stato !== 'Confermata' || !f.dataPrevista) return;

    // Riconciliazione mensile per budget categoria (Stima_Categoria / cat:...)
    const isCatEst = f.origine === 'Stima_Categoria' || normalizeDesc(f.patternMatch || '').indexOf('cat:') === 0;
    if (isCatEst) {
      const ym = f.dataPrevista.slice(0, 7);
      const monthEnd = lastDayOfMonthIso(ym);
      if (refDate < addDaysIso(monthEnd, 2)) return;

      const catNorm = normalizeDesc(String(f.patternMatch || f.titolo).replace(/^cat:/i, ''));
      let actual50 = 0;
      let actual100 = 0;
      allTx.forEach((t) => {
        if (t.Tipo !== 'Uscita') return;
        if (t.Data.slice(0, 7) !== ym) return;
        if (normalizeDesc(t.Categoria) !== catNorm) return;
        const absAmt = Math.abs(t.Importo_Netto);
        actual100 = round2(actual100 + absAmt);
        actual50 = round2(actual50 + absAmt * (t.Conto === 'Revolut' ? 0.5 : 1.0));
      });

      if (actual100 > 0) {
        const cleanNote = String(f.note || '').replace(/\s*·?\s*✓\s*Mese\s+\d{4}-\d{2}.*$/i, '').trim();
        let nextDate = addMonthsIso(`${ym}-01`, 1);
        let guard = 0;
        while (refDate >= addDaysIso(lastDayOfMonthIso(nextDate.slice(0, 7)), 2) && guard < 24) {
          nextDate = addMonthsIso(nextDate, 1);
          guard++;
        }
        const nextNote = [cleanNote, `✓ Mese ${ym}: ${actual50.toFixed(0)}€ (50%) / ${actual100.toFixed(0)}€ (100%)`].filter(Boolean).join(' · ');
        sheet.getRange(f._row, 4, 1, 6).setValues([[
          nextDate, f.ricorrenza, nextNote, true, f.origine, 'Confermata',
        ]]);
        verifiedCount++;
      } else {
        rowsToDelete.push(f._row);
        removedCount++;
      }
      return;
    }

    if (refDate < addDaysIso(f.dataPrevista, 3)) return;

    const winStart = addDaysIso(f.dataPrevista, -4);
    const winEnd = addDaysIso(f.dataPrevista, 4);
    const patNorm = normalizeDesc(f.patternMatch || f.titolo);
    const titleTokens = normalizeDesc(f.titolo).split(/\s+/).filter((w) => w.length >= 4);
    const tolerance = Math.max(5, round2(f.importo * 0.15));

    const match = allTx.find((t) => {
      if (t.Tipo !== 'Uscita') return false;
      if (t.Data < winStart || t.Data > winEnd) return false;
      if (f.contoPrevisto && t.Conto !== f.contoPrevisto) return false;
      const amtAbs = Math.abs(t.Importo_Netto);
      const amtMatch = Math.abs(amtAbs - f.importo) <= tolerance ||
        (t.Conto === 'Revolut' && Math.abs(round2(amtAbs * 0.5) - f.importo) <= tolerance);
      if (!amtMatch) return false;

      const dNorm = normalizeDesc(t.Descrizione);
      if (f.patternMatch) {
        return dNorm.indexOf(patNorm) !== -1 || patNorm.indexOf(dNorm) !== -1;
      }
      if (dNorm.indexOf(patNorm) !== -1) return true;
      return titleTokens.some((tok) => dNorm.indexOf(tok) !== -1);
    });

    if (match) {
      const cleanNote = String(f.note || '').replace(/\s*·?\s*✓\s*(Verificata|Avvenuta).*$/i, '').trim();
      if (f.ricorrenza === 'mensile' || f.ricorrenza === 'bimestrale' || f.ricorrenza === 'annuale') {
        const stepMonths = f.ricorrenza === 'mensile' ? 1 : (f.ricorrenza === 'bimestrale' ? 2 : 12);
        let nextDate = addMonthsIso(f.dataPrevista, stepMonths);
        let guard = 0;
        while (nextDate <= refDate && guard < 24) {
          nextDate = addMonthsIso(nextDate, stepMonths);
          guard++;
        }
        const nextNote = [cleanNote, '✓ Verificata il ' + match.Data].filter(Boolean).join(' · ');
        sheet.getRange(f._row, 4, 1, 6).setValues([[
          nextDate, f.ricorrenza, nextNote, true, f.origine, 'Confermata',
        ]]);
      } else {
        const nextNote = [cleanNote, '✓ Avvenuta il ' + match.Data].filter(Boolean).join(' · ');
        sheet.getRange(f._row, 6, 1, 4).setValues([[
          nextNote, false, f.origine, 'Avvenuta',
        ]]);
      }
      verifiedCount++;
    } else {
      if (f.origine === 'Stima_Auto' || autoDeleteManual) {
        rowsToDelete.push(f._row);
        removedCount++;
      } else {
        missedManualCount++;
      }
    }
  });

  // Cancella in ordine decrescente di riga per evitare shift degli indici
  rowsToDelete.sort((a, b) => b - a).forEach((rowIdx) => {
    sheet.deleteRow(rowIdx);
  });
  if (verifiedCount > 0 || removedCount > 0) invalidateReqCache('future');

  return { verifiedCount: verifiedCount, removedCount: removedCount, missedManualCount: missedManualCount };
}

function handleReconcileFutureExpenses(payload) {
  const ss = getSpreadsheet();
  const res = reconcileFutureExpenses(ss, { autoDeleteManual: Boolean(payload && payload.autoDeleteManual) });
  return {
    ok: true,
    verifiedCount: res.verifiedCount,
    removedCount: res.removedCount,
    missedManualCount: res.missedManualCount,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleAddCustomCategory(payload) {
  const ss = getSpreadsheet();
  const name = String(payload.name || '').trim().slice(0, 32);
  if (!name || name.length < 2) throw new Error('Nome categoria non valido.');
  const cfgMap = readConfigMap(ss);
  const custom = getCustomCategories(cfgMap);
  const active = getActiveOutCategories(cfgMap);
  const exists = active.some((c) => normalizeDesc(c) === normalizeDesc(name));
  if (!exists) {
    custom.push(name);
    const updates = { categorie_custom: JSON.stringify(custom) };
    if (String(cfgMap.categorie_out_config || '').trim()) {
      updates.categorie_out_config = JSON.stringify(active.concat([name]));
    }
    setConfigValues(ss, updates);
  }
  return { ok: true, name: name, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleRenameCategory(payload) {
  const ss = getSpreadsheet();
  const oldName = String((payload && payload.oldName) || '').trim();
  const newName = String((payload && payload.newName) || '').trim().slice(0, 32);
  if (!oldName || !newName || newName.length < 2) {
    throw new Error('Specificare nome attuale e nuovo nome categoria valido.');
  }
  const oldNorm = normalizeDesc(oldName);
  const newNorm = normalizeDesc(newName);
  if (oldNorm === normalizeDesc('Altro')) {
    throw new Error('La categoria di sistema "Altro" non può essere rinominata.');
  }
  if (oldNorm === newNorm) {
    return { ok: true, renamed: false, dashboard: buildDashboardResponse(ss).dashboard };
  }
  const cfgMap = readConfigMap(ss);
  const active = getActiveOutCategories(cfgMap);
  const existingIdx = active.findIndex((c) => normalizeDesc(c) === oldNorm);
  if (existingIdx === -1) {
    throw new Error('Categoria non trovata: ' + oldName);
  }
  if (active.some((c, i) => i !== existingIdx && normalizeDesc(c) === newNorm)) {
    throw new Error('Esiste già una categoria con questo nome: ' + newName);
  }

  const nextActive = active.map((c, i) => (i === existingIdx ? newName : c));
  const custom = getCustomCategories(cfgMap).map((c) => (normalizeDesc(c) === oldNorm ? newName : c));
  setConfigValues(ss, {
    categorie_out_config: JSON.stringify(nextActive),
    categorie_custom: JSON.stringify(custom),
  });

  // 1) Aggiorna Transazioni (col 13 = Categoria)
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  let updatedTx = 0;
  if (txSheet && txSheet.getLastRow() >= 2) {
    const colRange = txSheet.getRange(2, 13, txSheet.getLastRow() - 1, 1);
    const colVals = colRange.getValues();
    let dirty = false;
    allTx.forEach((tx) => {
      if (normalizeDesc(tx.Categoria) === oldNorm) {
        const idx = tx._row - 2;
        if (idx >= 0 && idx < colVals.length) {
          colVals[idx][0] = newName;
          tx.Categoria = newName;
          dirty = true;
          updatedTx++;
        }
      }
    });
    if (dirty) {
      colRange.setValues(colVals);
      if (_reqCache) _reqCache.txRaw = null;
    }
  }

  // 2) Aggiorna Regole (col 3 = Categoria)
  const rulesSheet = ss.getSheetByName(SHEET_NAMES.RULES);
  const rules = readRules(ss);
  let updatedRules = 0;
  if (rulesSheet && rulesSheet.getLastRow() >= 2) {
    const colRange = rulesSheet.getRange(2, 3, rulesSheet.getLastRow() - 1, 1);
    const colVals = colRange.getValues();
    let dirty = false;
    rules.forEach((r) => {
      if (normalizeDesc(r.categoria) === oldNorm) {
        const idx = r._row - 2;
        if (idx >= 0 && idx < colVals.length) {
          colVals[idx][0] = newName;
          r.categoria = newName;
          dirty = true;
          updatedRules++;
        }
      }
    });
    if (dirty) colRange.setValues(colVals);
  }

  // 3) Aggiorna Spese_Future (Stima_Categoria: Titolo col 2 e Pattern_Match col 10)
  const futSheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  const futures = readFutureExpenses(ss);
  let updatedFuture = 0;
  if (futSheet && futSheet.getLastRow() >= 2) {
    const allFutRange = futSheet.getRange(2, 1, futSheet.getLastRow() - 1, HEADERS.FUTURE.length);
    const futVals = allFutRange.getValues();
    let dirty = false;
    const oldPattern = 'cat:' + oldNorm;
    const newPattern = 'cat:' + newNorm;
    futures.forEach((f) => {
      const idx = f._row - 2;
      if (idx < 0 || idx >= futVals.length) return;
      const isCatBudget = String(f.origine || '') === 'Stima_Categoria' || normalizeDesc(f.patternMatch || '') === oldPattern;
      if (isCatBudget && (normalizeDesc(f.titolo) === oldNorm || normalizeDesc(f.patternMatch || '') === oldPattern)) {
        futVals[idx][1] = newName;
        futVals[idx][5] = 'Budget mensile stimato per categoria (' + newName + ')';
        futVals[idx][9] = newPattern;
        f.titolo = newName;
        f.note = 'Budget mensile stimato per categoria (' + newName + ')';
        f.patternMatch = newPattern;
        dirty = true;
        updatedFuture++;
      }
    });
    if (dirty) allFutRange.setValues(futVals);
  }

  return {
    ok: true,
    renamed: true,
    oldName: oldName,
    newName: newName,
    updatedTx: updatedTx,
    updatedRules: updatedRules,
    updatedFuture: updatedFuture,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleDeleteCategory(payload) {
  const ss = getSpreadsheet();
  const name = String((payload && payload.name) || '').trim();
  if (!name) throw new Error('Nome categoria mancante.');
  const targetNorm = normalizeDesc(name);
  if (targetNorm === normalizeDesc('Altro')) {
    throw new Error('La categoria di sistema "Altro" non può essere eliminata.');
  }
  const cfgMap = readConfigMap(ss);
  const active = getActiveOutCategories(cfgMap);
  if (!active.some((c) => normalizeDesc(c) === targetNorm)) {
    throw new Error('Categoria non trovata: ' + name);
  }

  let reassignTo = String((payload && payload.reassignTo) || 'Altro').trim();
  if (!reassignTo || normalizeDesc(reassignTo) === targetNorm) {
    reassignTo = 'Altro';
  }
  const matchedReassign = active.find((c) => normalizeDesc(c) === normalizeDesc(reassignTo));
  reassignTo = matchedReassign || 'Altro';

  const nextActive = active.filter((c) => normalizeDesc(c) !== targetNorm);
  if (!nextActive.some((c) => normalizeDesc(c) === normalizeDesc('Altro'))) {
    nextActive.push('Altro');
  }
  const custom = getCustomCategories(cfgMap).filter((c) => normalizeDesc(c) !== targetNorm);
  setConfigValues(ss, {
    categorie_out_config: JSON.stringify(nextActive),
    categorie_custom: JSON.stringify(custom),
  });

  // 1) Riassegna Transazioni (col 13)
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactions(ss);
  let reassignedCount = 0;
  if (txSheet && txSheet.getLastRow() >= 2) {
    const colRange = txSheet.getRange(2, 13, txSheet.getLastRow() - 1, 1);
    const colVals = colRange.getValues();
    let dirty = false;
    allTx.forEach((tx) => {
      if (normalizeDesc(tx.Categoria) === targetNorm) {
        const idx = tx._row - 2;
        if (idx >= 0 && idx < colVals.length) {
          colVals[idx][0] = reassignTo;
          tx.Categoria = reassignTo;
          dirty = true;
          reassignedCount++;
        }
      }
    });
    if (dirty) {
      colRange.setValues(colVals);
      if (_reqCache) _reqCache.txRaw = null;
    }
  }

  // 2) Riassegna Regole (col 3)
  const rulesSheet = ss.getSheetByName(SHEET_NAMES.RULES);
  const rules = readRules(ss);
  let updatedRules = 0;
  if (rulesSheet && rulesSheet.getLastRow() >= 2) {
    const colRange = rulesSheet.getRange(2, 3, rulesSheet.getLastRow() - 1, 1);
    const colVals = colRange.getValues();
    let dirty = false;
    rules.forEach((r) => {
      if (normalizeDesc(r.categoria) === targetNorm) {
        const idx = r._row - 2;
        if (idx >= 0 && idx < colVals.length) {
          colVals[idx][0] = reassignTo;
          r.categoria = reassignTo;
          dirty = true;
          updatedRules++;
        }
      }
    });
    if (dirty) colRange.setValues(colVals);
  }

  // 3) Elimina eventuali budget Stima_Categoria in Spese_Future (dall'alto verso il basso inverso)
  const futSheet = ss.getSheetByName(SHEET_NAMES.FUTURE);
  const futures = readFutureExpenses(ss);
  let deletedFuture = 0;
  if (futSheet) {
    const catPattern = 'cat:' + targetNorm;
    const rowsToDel = futures
      .filter((f) => (String(f.origine || '') === 'Stima_Categoria' && normalizeDesc(f.titolo) === targetNorm)
        || normalizeDesc(f.patternMatch || '') === catPattern)
      .map((f) => f._row)
      .sort((a, b) => b - a);
    rowsToDel.forEach((rIdx) => {
      futSheet.deleteRow(rIdx);
      deletedFuture++;
    });
    if (deletedFuture > 0) invalidateReqCache('future');
  }

  return {
    ok: true,
    deleted: true,
    name: name,
    reassignTo: reassignTo,
    reassignedCount: reassignedCount,
    updatedRules: updatedRules,
    deletedFuture: deletedFuture,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleDeleteCustomCategory(payload) {
  return handleDeleteCategory(payload);
}

function handleResolveRefundMatch(payload) {
  const ss = getSpreadsheet();
  const refundId = String((payload && payload.refundId) || '').trim();
  const status = String((payload && payload.status) || '').trim().toLowerCase();
  if (!refundId) throw new Error('ID rimborso mancante.');
  if (['verified', 'ignored', 'reset'].indexOf(status) === -1) {
    throw new Error('Stato rimborso non valido.');
  }

  const expenseIds = Array.isArray(payload.expenseIds)
    ? payload.expenseIds.map((x) => String(x || '').trim()).filter(Boolean)
    : [];

  const cfgMap = readConfigMap(ss);
  const links = getRefundLinks(cfgMap).filter((l) => String(l.refundId) !== refundId);
  if (status === 'verified') {
    links.push({
      refundId: refundId,
      status: 'verified',
      expenseIds: expenseIds,
      updatedAt: new Date().toISOString(),
    });
  } else if (status === 'ignored') {
    links.push({
      refundId: refundId,
      status: 'ignored',
      expenseIds: [],
      updatedAt: new Date().toISOString(),
    });
  }
  setConfigValues(ss, { rimborsi_links: JSON.stringify(links) });
  SpreadsheetApp.flush();
  return {
    ok: true,
    refundId: refundId,
    status: status,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

// ===========================================================================
// v3.0.0 — Acquisizione Transazioni da Notifiche Push Android & Riconciliazione
// ===========================================================================

const PUSH_NOISE_RE = /\b(otp|codice\s+di\s+verifica|verification\s+code|3ds|3d\s*secure|password\s+monouso|accedi\s+all['’]?app|accesso\s+rilevato|login\s+detected|promozion|offerta|sconto\s+esclusivo|invita\s+un\s+amico|refer\s+a\s+friend|aggiornamento\s+app|termini\s+e\s+condizioni|sicurezza|conferma\s+l['’]?accesso)\b/i;

function getPushLog(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.notifiche_push_log) || '[]'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function appendPushLog(ss, entry) {
  const cfgMap = readConfigMap(ss);
  const log = getPushLog(cfgMap);
  log.unshift(entry);
  const trimmed = log.slice(0, 40);
  setConfigValues(ss, { notifiche_push_log: JSON.stringify(trimmed) });
  return trimmed;
}

function detectAccountFromPushPackage(appPackage, accountHint, title, text) {
  const hint = String(accountHint || '').trim();
  if (['BBVA', 'Webank', 'Revolut', 'PAC'].indexOf(hint) !== -1) return hint;
  if (/trade\s*republic/i.test(hint)) return 'PAC';
  const hay = [appPackage, title, text].map((x) => String(x || '')).join(' ').toLowerCase();
  if (hay.indexOf('bbva') !== -1) return 'BBVA';
  if (hay.indexOf('webank') !== -1 || hay.indexOf('it.bpm') !== -1 || hay.indexOf('bancobpm') !== -1) return 'Webank';
  if (hay.indexOf('revolut') !== -1) return 'Revolut';
  if (hay.indexOf('traderepublic') !== -1 || hay.indexOf('trade republic') !== -1) return 'PAC';
  return '';
}

function extractPushAmount(rawText) {
  // Rimuove eventuale riga finale "Saldo del Pocket EUR: ..." / "Balance: ..." per non confondere saldo e importo
  const s = String(rawText || '')
    .replace(/\u00a0/g, ' ')
    .replace(/(?:saldo(?:\s+del\s+pocket|\s+disponibile)?|balance)[^\r\n]*/gi, ' ')
    .trim();
  const patterns = [
    /(?:€|\bEUR)\s*([+-]?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|[+-]?\d+(?:[.,]\d{1,2})?)/i,
    /([+-]?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|[+-]?\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR\b)/i,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = s.match(patterns[i]);
    if (m && m[1]) {
      const val = parseNumberEU(m[1]);
      if (isFinite(val) && Math.abs(val) > 0) {
        return round2(val);
      }
    }
  }
  return 0;
}

function extractPushMerchant(title, text, account) {
  const cleanText = String(text || '')
    .replace(/(?:saldo(?:\s+del\s+pocket|\s+disponibile)?|balance)[^\r\n]*/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const cleanTitle = String(title || '').replace(/\s+/g, ' ').trim();
  // Revolut conto cointestato: "Conto cointestato · Esercente" / "Joint account · Merchant"
  const jointMatch = cleanTitle.match(/^(?:conto\s+cointestato|joint\s+account)\s*[·•\-:|]\s*(.+)$/i);
  if (jointMatch && jointMatch[1] && jointMatch[1].trim().length >= 2) {
    return jointMatch[1].trim().slice(0, 80);
  }
  const patterns = [
    /(?:presso|da|a|su|in|at|to|from)\s+([A-Za-z0-9À-ÿ&'’.,\-\/ ]{2,60}?)(?:\s*(?:con\s+carta|con\s+la\s+carta|carta|card|saldo|balance|il\s+\d|\.|!|\(|$))/i,
    /(?:pagamento|acquisto|spesa|paid|spent)\s+(?:di\s+)?(?:€|EUR)?\s*\d[\d.,]*\s*(?:€|EUR)?\s+(?:presso|da|a|su|at|in)\s+([A-Za-z0-9À-ÿ&'’.,\-\/ ]{2,60})/i,
  ];
  for (let i = 0; i < patterns.length; i++) {
    const m = cleanText.match(patterns[i]);
    if (m && m[1]) {
      const cand = m[1].trim().replace(/[,.\-:;]+$/, '').trim();
      if (cand.length >= 2 && !/^(euro|eur|carta|card|conto|account)$/i.test(cand)) {
        return cand.slice(0, 80);
      }
    }
  }
  if (cleanTitle && !/^(bbva|webank|revolut|trade\s*republic|conto\s+cointestato|joint\s+account|pagamento|notifica|avviso|nuovo movimento|transazione)$/i.test(cleanTitle)) {
    return cleanTitle.slice(0, 80);
  }
  const stripped = cleanText
    .replace(/(?:€|EUR)\s*[+-]?\d[\d.,]*/gi, '')
    .replace(/[+-]?\d[\d.,]*\s*(?:€|EUR)/gi, '')
    .replace(/\s+/g, ' ')
    .trim();
  return (stripped || ('Movimento ' + account)).slice(0, 80);
}

function parsePushNotificationText(payload, cfg) {
  const appPackage = String((payload && payload.appPackage) || '').trim();
  const title = String((payload && payload.title) || '').trim();
  const text = String((payload && payload.text) || '').trim();
  const subText = String((payload && payload.subText) || '').trim();
  const combined = [title, text, subText].filter(Boolean).join(' · ').trim();
  const account = detectAccountFromPushPackage(appPackage, payload && payload.account, title, text);

  if (!account) {
    return { ok: false, reason: 'unknown_account', message: 'App bancaria non riconosciuta.' };
  }
  if (!combined) {
    return { ok: false, reason: 'empty', message: 'Testo notifica vuoto.' };
  }
  if (PUSH_NOISE_RE.test(combined) && !/(hai\s+speso|ha\s+speso|spesa\s+di|hai\s+pagato|ha\s+pagato|pagamento\s+di|addebito\s+di|bonifico|paid|spent|ricevuto)/i.test(combined)) {
    return { ok: false, reason: 'noise', account: account, message: 'Notifica non transazionale (OTP/promo/sicurezza) scartata.' };
  }
  if (/\b(rifiutat[oaie]|declined|fallit[oaie]|failed|annullat[oaie]|cancelled|canceled|non\s+riuscit[oa]|insufficient)\b/i.test(combined)) {
    return { ok: false, reason: 'declined', account: account, message: 'Transazione rifiutata o annullata scartata.' };
  }

  let amountRaw = extractPushAmount(text) || extractPushAmount(title) || extractPushAmount(subText);
  let absAmt = round2(Math.abs(amountRaw));
  if (absAmt <= 0) {
    return { ok: false, reason: 'no_amount', account: account, message: 'Nessun importo in € rilevato nella notifica.' };
  }

  const lower = combined.toLowerCase();
  const isRefund = /\b(rimborso|refund|storno|cashback)\b/i.test(lower);
  const isIncomeWord = /\b(hai\s+ricevuto|ha\s+ricevuto|ricevut[oaie]|accredito|accreditat[oa]|stipendio|bonifico\s+in\s+ingresso|bonifico\s+ricevuto|received|added\s+money|ha\s+aggiunto|ricarica\s+ricevuta|interessi|interest|dividendo)\b/i.test(lower);
  const isOutgoingWord = /\b(hai\s+speso|ha\s+speso|spesa\s+di|hai\s+pagato|ha\s+pagato|pagamento|acquisto|addebito|prelievo|bonifico\s+inviato|hai\s+inviato|paid|spent|purchase|sent|withdrew|card\s+payment)\b/i.test(lower);
  const isPacWord = account === 'PAC' && /\b(piano\s+di\s+accumulo|savings\s+plan|pac|ordine\s+eseguito|versamento|eseguito|investit)\b/i.test(lower);

  let tipo = 'Uscita';
  let signedAmt = -absAmt;
  let categoria = 'Altro';
  let fonte = 'Da_Categorizzare';
  let contoDest = '';

  if (isPacWord || (account === 'PAC' && !isIncomeWord)) {
    tipo = 'Versamento_PAC';
    signedAmt = absAmt;
    categoria = 'Versamento PAC';
    fonte = 'Regola_Push';
    contoDest = 'PAC';
  } else if (isRefund) {
    tipo = 'Entrata_Rimborso';
    signedAmt = absAmt;
    categoria = 'Rimborsi';
    fonte = 'Regola_Push';
  } else if (isIncomeWord && !isOutgoingWord) {
    const partnerMatchClean = cfg && cfg.PARTNER_NAME_MATCH
      ? String(cfg.PARTNER_NAME_MATCH).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      : '';
    const partnerRe = partnerMatchClean ? new RegExp(partnerMatchClean, 'i') : null;
    if (account === 'Revolut' && partnerRe && partnerRe.test(combined)) {
      tipo = 'Entrata_Partner';
      categoria = 'Versamento Partner';
    } else {
      tipo = 'Entrata';
      categoria = /\b(stipendio|emolument|salary)\b/i.test(lower) ? 'Stipendio Base' : 'Extra (Interessi/Cashback)';
    }
    signedAmt = absAmt;
    fonte = 'Regola_Push';
  } else if (amountRaw > 0 && /^\s*\+/.test(text)) {
    tipo = 'Entrata';
    signedAmt = absAmt;
    categoria = 'Extra (Interessi/Cashback)';
    fonte = 'Regola_Push';
  }

  let isoDate = todayIso();
  let isoTs = new Date().toISOString();
  if (payload && payload.timestamp) {
    const d = new Date(isFinite(Number(payload.timestamp)) ? Number(payload.timestamp) : String(payload.timestamp));
    if (!isNaN(d.getTime())) {
      isoDate = Utilities.formatDate(d, Session.getScriptTimeZone() || 'Europe/Rome', 'yyyy-MM-dd');
      isoTs = d.toISOString();
    }
  }

  const merchant = extractPushMerchant(title, text, account);
  return {
    ok: true,
    parsed: {
      Data: isoDate,
      Timestamp: isoTs,
      Conto: account,
      Tipo: tipo,
      Conto_Destinazione: contoDest,
      Descrizione: merchant,
      Dettaglio_Raw: ('[PUSH] ' + combined).slice(0, 260),
      Importo_Lordo: signedAmt,
      Costo: 0,
      Importo_Netto: signedAmt,
      Saldo_Dopo: null,
      Categoria: categoria,
      Fonte_Categoria: fonte,
      Flag_Verifica: 'Push',
    },
  };
}

function handleIngestNotification(payload) {
  const ss = getSpreadsheet();
  const cfg = getScriptConfig();
  const dryRun = Boolean(payload && payload.dryRun);
  const notifKey = String((payload && payload.notificationKey) || '').trim();
  const title = String((payload && payload.title) || '').trim();
  const text = String((payload && payload.text) || '').trim();
  const appPackage = String((payload && payload.appPackage) || '').trim();

  const res = parsePushNotificationText(payload || {}, cfg);
  if (!res.ok) {
    if (!dryRun) {
      appendPushLog(ss, {
        at: new Date().toISOString(),
        account: res.account || '',
        appPackage: appPackage,
        title: title.slice(0, 80),
        text: text.slice(0, 140),
        status: res.reason === 'noise' || res.reason === 'declined' ? 'ignored' : 'unparsed',
        message: res.message,
      });
      SpreadsheetApp.flush();
    }
    return { ok: true, status: res.reason, skipped: true, dryRun: dryRun, message: res.message };
  }

  const tx = res.parsed;
  const rules = readRules(ss);
  if (tx.Tipo === 'Uscita') {
    const matchedRule = findRuleMatch(tx.Descrizione, rules);
    if (cfg.RENT_MATCH && matchesAnyName(tx.Descrizione + ' ' + tx.Dettaglio_Raw, cfg.RENT_MATCH)) {
      tx.Categoria = 'Casa';
      tx.Fonte_Categoria = 'Regola_Affitto';
      tx.Flag_Verifica = 'Push';
    } else if (matchedRule) {
      applyRuleOverride(tx, matchedRule);
      tx.Flag_Verifica = 'Push';
    }
  }

  if (dryRun) {
    return { ok: true, status: 'preview', dryRun: true, parsed: tx };
  }

  // Dedup Livello 1: Push vs Push (stessa notifica o doppia notifica entro ±15 min)
  const existing = readTransactionsRaw(ss);
  const txMs = new Date(tx.Timestamp).getTime() || Date.now();
  const txAbs = round2(Math.abs(tx.Importo_Netto));
  const txSign = tx.Importo_Netto >= 0 ? 1 : -1;
  const txNorm = normalizeDesc(tx.Descrizione);

  const dupPush = existing.find((e) => {
    if (String(e.ID_Hash || '').indexOf('push_') !== 0) return false;
    if (e.Conto !== tx.Conto) return false;
    const eSign = e.Importo_Netto >= 0 ? 1 : -1;
    if (eSign !== txSign) return false;
    if (Math.abs(round2(Math.abs(e.Importo_Netto)) - txAbs) > 0.01) return false;
    if (notifKey && String(e.Dettaglio_Raw || '').indexOf(notifKey) !== -1) return true;
    const eMs = new Date(e.Timestamp).getTime();
    if (isFinite(eMs) && Math.abs(txMs - eMs) <= 15 * 60 * 1000) return true;
    if (e.Data === tx.Data && txNorm && normalizeDesc(e.Descrizione) === txNorm) return true;
    return false;
  });

  if (dupPush) {
    appendPushLog(ss, {
      at: new Date().toISOString(),
      account: tx.Conto,
      appPackage: appPackage,
      title: title.slice(0, 80),
      text: text.slice(0, 140),
      amount: tx.Importo_Netto,
      status: 'duplicate',
      message: 'Duplicato push scartato (già registrato).',
    });
    SpreadsheetApp.flush();
    return { ok: true, status: 'duplicate', skipped: true, existingId: dupPush.ID_Hash, message: 'Notifica già registrata.' };
  }

  const hashSeed = ['PUSH', tx.Conto, tx.Timestamp, tx.Importo_Netto.toFixed(2), tx.Descrizione, notifKey].join('|');
  tx.ID_Hash = 'push_' + sha256Hex(hashSeed).slice(0, 32);
  if (notifKey) {
    tx.Dettaglio_Raw = (tx.Dettaglio_Raw + ' | key:' + notifKey).slice(0, 280);
  }

  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  txSheet.appendRow(txToRow(tx));
  invalidateReqCache('tx');
  appendPushLog(ss, {
    at: new Date().toISOString(),
    account: tx.Conto,
    appPackage: appPackage,
    title: title.slice(0, 80),
    text: text.slice(0, 140),
    amount: tx.Importo_Netto,
    merchant: tx.Descrizione,
    category: tx.Categoria,
    txId: tx.ID_Hash,
    status: 'imported',
    message: 'Movimento provvisorio inserito.',
  });

  const resp = {
    ok: true,
    status: 'imported',
    transaction: tx,
  };
  if (!(payload && payload.skipDashboard === true)) {
    resp.dashboard = buildDashboardResponse(ss).dashboard;
  }
  return resp;
}

function reconcilePushWithOfficialRows(ss, newRows) {
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const rawExisting = readTransactionsRaw(ss);
  const pushRows = rawExisting.filter((t) => String(t.ID_Hash || '').indexOf('push_') === 0);
  if (pushRows.length === 0 || !newRows || newRows.length === 0) {
    return { reconciled: 0, ambiguous: 0 };
  }

  const usedPushIds = {};
  const rowsToDelete = [];
  const ambiguousPushIds = {};
  const cfgMap = readConfigMap(ss);
  let forfaitIds = [];
  try {
    const parsed = JSON.parse(String(cfgMap.forfait_tx_ids || '[]'));
    if (Array.isArray(parsed)) forfaitIds = parsed;
  } catch (_) {}
  let forfaitChanged = false;

  newRows.forEach((off) => {
    const offAbs = round2(Math.abs(off.Importo_Netto));
    const offSign = off.Importo_Netto >= 0 ? 1 : -1;
    const offMs = parseIsoToUtcMs(off.Data);
    const offDescNorm = normalizeDesc(off.Descrizione);

    const candidates = pushRows.filter((p) => {
      if (usedPushIds[p.ID_Hash]) return false;
      if (p.Conto !== off.Conto) return false;
      const pSign = p.Importo_Netto >= 0 ? 1 : -1;
      if (pSign !== offSign) return false;
      const pAbs = round2(Math.abs(p.Importo_Netto));
      const amtDiff = Math.abs(pAbs - offAbs);
      const maxTol = off.Conto === 'Revolut' ? Math.max(0.05, offAbs * 0.03) : 0.05;
      if (amtDiff > maxTol) return false;
      const pMs = parseIsoToUtcMs(p.Data);
      const dayDelta = Math.round((offMs - pMs) / 86400000); // positivo se contabile dopo notifica
      return dayDelta >= -2 && dayDelta <= 5;
    });

    if (candidates.length === 0) return;

    let best = null;
    if (candidates.length === 1) {
      best = candidates[0];
    } else {
      const exactMerch = candidates.filter((p) => {
        const pn = normalizeDesc(p.Descrizione);
        return pn && offDescNorm && (offDescNorm.indexOf(pn) !== -1 || pn.indexOf(offDescNorm) !== -1);
      });
      if (exactMerch.length === 1) {
        best = exactMerch[0];
      } else {
        candidates.forEach((p) => { ambiguousPushIds[p.ID_Hash] = true; });
        return;
      }
    }

    usedPushIds[best.ID_Hash] = true;
    rowsToDelete.push(best._row);

    // Preserva la categoria manuale scelta dall'utente sulla notifica prima del sync!
    if (best.Fonte_Categoria === 'Manuale' && best.Categoria) {
      off.Categoria = best.Categoria;
      off.Fonte_Categoria = 'Manuale';
      off.Flag_Verifica = '';
    }
    const fIdx = forfaitIds.indexOf(best.ID_Hash);
    if (fIdx !== -1) {
      forfaitIds[fIdx] = off.ID_Hash;
      forfaitChanged = true;
    }
  });

  // Marca eventuali ambigui sul foglio
  const ambIds = Object.keys(ambiguousPushIds).filter((id) => !usedPushIds[id]);
  if (ambIds.length > 0) {
    pushRows.forEach((p) => {
      if (ambiguousPushIds[p.ID_Hash] && !usedPushIds[p.ID_Hash] && p._row) {
        txSheet.getRange(p._row, 15).setValue('Push_Ambiguo');
      }
    });
  }

  // Elimina dal basso verso l'alto le righe push riconciliate
  if (rowsToDelete.length > 0) {
    rowsToDelete.sort((a, b) => b - a).forEach((rowNum) => {
      if (rowNum >= 2) txSheet.deleteRow(rowNum);
    });
  }
  if (ambIds.length > 0 || rowsToDelete.length > 0) invalidateReqCache('tx');
  if (forfaitChanged) {
    setConfigValues(ss, { forfait_tx_ids: JSON.stringify(forfaitIds) });
  }
  return { reconciled: rowsToDelete.length, ambiguous: ambIds.length };
}

function handleResolvePushTransaction(payload) {
  const ss = getSpreadsheet();
  const idHash = String((payload && payload.idHash) || '').trim();
  const action = String((payload && payload.action) || '').trim().toLowerCase();
  if (!idHash || idHash.indexOf('push_') !== 0) {
    throw new Error('ID movimento push non valido.');
  }
  if (['delete', 'promote'].indexOf(action) === -1) {
    throw new Error('Azione push non valida.');
  }

  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const raw = readTransactionsRaw(ss);
  const target = raw.find((t) => t.ID_Hash === idHash);
  if (!target) throw new Error('Movimento push non trovato.');

  if (action === 'delete') {
    txSheet.deleteRow(target._row);
  } else if (action === 'promote') {
    const newId = 'man_' + idHash.slice(5);
    txSheet.getRange(target._row, 1).setValue(newId);
    txSheet.getRange(target._row, 15).setValue('');
  }
  invalidateReqCache('tx');
  return {
    ok: true,
    idHash: idHash,
    action: action,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleClearPushLog() {
  const ss = getSpreadsheet();
  setConfigValues(ss, { notifiche_push_log: '[]' });
  SpreadsheetApp.flush();
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function computePushStatus(sortedAll, configMap) {
  const lastOfficialByAccount = {};
  const pushRows = [];
  (sortedAll || []).forEach((t) => {
    const isPush = String(t.ID_Hash || '').indexOf('push_') === 0;
    if (isPush) {
      pushRows.push(t);
    } else if (t.Conto && t.Data) {
      if (!lastOfficialByAccount[t.Conto] || t.Data > lastOfficialByAccount[t.Conto]) {
        lastOfficialByAccount[t.Conto] = t.Data;
      }
    }
  });

  const byAccount = {
    BBVA: { count: 0, delta: 0 },
    Webank: { count: 0, delta: 0 },
    Revolut: { count: 0, delta: 0 },
    PAC: { count: 0, delta: 0 },
  };
  const pending = [];
  const orphans = [];
  const ambiguous = [];

  pushRows.forEach((t) => {
    const lastOff = lastOfficialByAccount[t.Conto] || '';
    const isOrphan = Boolean(lastOff && t.Data && t.Data <= addDaysIso(lastOff, -3));
    const isAmbiguous = String(t.Flag_Verifica || '') === 'Push_Ambiguo';
    const item = {
      id: t.ID_Hash,
      date: t.Data,
      timestamp: t.Timestamp,
      account: t.Conto,
      type: t.Tipo,
      desc: t.Descrizione,
      category: t.Categoria,
      amount: round2(t.Importo_Netto),
      isOrphan: isOrphan,
      isAmbiguous: isAmbiguous,
    };
    pending.push(item);
    if (isOrphan) orphans.push(item);
    if (isAmbiguous) ambiguous.push(item);
    if (byAccount[t.Conto]) {
      byAccount[t.Conto].count += 1;
      byAccount[t.Conto].delta = round2(byAccount[t.Conto].delta + (Number(t.Importo_Netto) || 0));
    }
  });

  pending.sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  return {
    totalPendingCount: pending.length,
    orphanCount: orphans.length,
    ambiguousCount: ambiguous.length,
    pending: pending,
    orphans: orphans,
    ambiguous: ambiguous,
    byAccount: byAccount,
    log: getPushLog(configMap),
  };
}

function handleResolveCategoryProposal(payload) {
  const ss = getSpreadsheet();
  const id = String(payload.id || '').trim();
  const decision = String(payload.decision || '').trim().toLowerCase();
  const cfgMap = readConfigMap(ss);
  const proposals = getCategoryProposals(cfgMap);
  const target = proposals.find((p) => p.id === id);
  if (!target) throw new Error('Proposta categoria non trovata.');

  let updatedTx = 0;
  let approvedName = '';

  if (decision === 'approve') {
    approvedName = String(payload.customName || target.nome || '').trim().slice(0, 32);
    if (!approvedName) throw new Error('Nome categoria non valido.');

    const custom = getCustomCategories(cfgMap);
    const active = getActiveOutCategories(cfgMap);
    const exists = active.some((c) => normalizeDesc(c) === normalizeDesc(approvedName));
    if (!exists) {
      custom.push(approvedName);
      const updates = { categorie_custom: JSON.stringify(custom) };
      if (String(cfgMap.categorie_out_config || '').trim()) {
        updates.categorie_out_config = JSON.stringify(active.concat([approvedName]));
      }
      setConfigValues(ss, updates);
    }

    const hashSet = {};
    (target.txHashes || []).forEach((h) => { hashSet[String(h)] = true; });
    if (Object.keys(hashSet).length > 0) {
      const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
      const allTx = readTransactions(ss);
      const lastRow = txSheet.getLastRow();
      if (lastRow >= 2) {
        const colRange = txSheet.getRange(2, 13, lastRow - 1, 3);
        const colValues = colRange.getValues();
        let dirty = false;
        allTx.forEach((tx) => {
          if (hashSet[tx.ID_Hash]) {
            const idx = tx._row - 2;
            if (idx >= 0 && idx < colValues.length) {
              colValues[idx][0] = approvedName;
              colValues[idx][1] = 'AI_Approvata';
              colValues[idx][2] = '';
              dirty = true;
              updatedTx++;
            }
          }
        });
        if (dirty) {
          colRange.setValues(colValues);
          invalidateReqCache('tx');
        }
      }
    }
  }

  const remainingProposals = proposals.filter((p) => p.id !== id);
  setConfigValues(ss, { proposte_categorie_ai: JSON.stringify(remainingProposals) });

  return {
    ok: true,
    decision: decision,
    approvedName: approvedName,
    updatedTx: updatedTx,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

function handleGetAccountDetail(payload) {
  const rawStart = payload && payload.startDate ? String(payload.startDate).slice(0, 10) : '';
  const rawEnd = payload && payload.endDate ? String(payload.endDate).slice(0, 10) : '';
  const account = String((payload && payload.account) || 'all');
  const category = String((payload && payload.category) || 'all');
  const shareMode = String((payload && payload.shareMode) || '50') === '100' ? '100' : '50';
  const weights = normalizeAccountWeights(payload && payload.accountWeights, shareMode);
  const coupleOnly = isCoupleOnlyWeights(weights);
  const wSig = weightsSignature(weights);
  const cacheRev = getDashCacheRev();
  const detCacheKey = DET_CACHE_PREFIX + cacheRev + '_' + sha256Hex([rawStart, rawEnd, account, category, shareMode, wSig].join('|')).slice(0, 16);
  const cachedDetail = getCachedAccountDetail(detCacheKey);
  if (cachedDetail) {
    return { ok: true, detail: cachedDetail, cached: true };
  }

  const ss = getSpreadsheet();
  const allTx = readTransactions(ss);
  const configMap = readConfigMap(ss);
  const cashInit = round2(parseNumberEU(configMap.contanti_iniziali || 0));
  const sortedAll = allTx.slice().sort(cmpTxAsc);
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  let startIso = rawStart || earliestDate;
  let endIso = rawEnd || lastDate;
  if (startIso > endIso) {
    const tmp = startIso;
    startIso = endIso;
    endIso = tmp;
  }
  const refundLinks = getRefundLinks(configMap);
  const refundMatching = computeRefundMatching(sortedAll, refundLinks);

  const range = buildIsoDayRange(startIso, endIso);
  const sMs = range.startMs;
  const eMs = range.endMs;
  const isoDays = range.isoDays;
  const daysSpan = (!isNaN(sMs) && !isNaN(eMs))
    ? Math.max(1, isoDays.length)
    : 1;
  const granularity = daysSpan <= 45 ? 'day' : (daysSpan <= 130 ? 'week' : 'month');

  const weekBucketCache = granularity === 'week' ? {} : null;
  function bucketKeyForDate(iso) {
    const clean = String(iso || '').slice(0, 10);
    if (granularity === 'day') return clean;
    if (granularity === 'month') return clean.slice(0, 7);
    if (weekBucketCache[clean] !== undefined) return weekBucketCache[clean];
    const ms = parseIsoToUtcMs(clean);
    if (isNaN(ms)) return clean;
    const d = new Date(ms);
    const dow = (d.getUTCDay() + 6) % 7;
    const res = msToIsoUtc(ms - dow * 86400000);
    weekBucketCache[clean] = res;
    return res;
  }

  const bucketKeys = [];
  const bucketSeen = {};
  const spendOverallMap = {};
  const spendCatMap = {};
  const incomeMap = {};

  function ensureBucket(k) {
    if (!bucketSeen[k]) {
      bucketSeen[k] = true;
      bucketKeys.push(k);
      spendOverallMap[k] = 0;
      spendCatMap[k] = 0;
      incomeMap[k] = 0;
    }
  }

  if (!isNaN(sMs) && !isNaN(eMs)) {
    if (granularity === 'month') {
      let curYm = startIso.slice(0, 7);
      const endYm = endIso.slice(0, 7);
      let guard = 0;
      while (curYm <= endYm && guard < 240) {
        ensureBucket(curYm);
        curYm = addMonthsIso(curYm + '-01', 1).slice(0, 7);
        guard++;
      }
    } else if (granularity === 'day') {
      for (let i = 0; i < isoDays.length; i++) ensureBucket(isoDays[i]);
    } else {
      for (let i = 0; i < isoDays.length; i++) ensureBucket(bucketKeyForDate(isoDays[i]));
    }
  }

  const webankInit = round2(parseNumberEU(configMap.webank_iniziale || 0));
  let avgBalance = 0;
  let balanceSeriesRaw = [];

  if (account === 'BBVA' || account === 'Webank' || account === 'Revolut' || account === 'Contanti') {
    let accTx;
    let isCash = false;
    let initBal = 0;
    const scale = getAccountWeight(account, weights);
    if (scale <= 0) {
      avgBalance = 0;
    } else {
      if (account === 'Contanti') {
        isCash = true;
        initBal = cashInit;
        accTx = [];
        for (let i = 0; i < sortedAll.length; i++) {
          const t = sortedAll[i];
          if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
            accTx.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
          } else if (t.Conto === 'Contanti') {
            accTx.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
          }
        }
      } else {
        if (account === 'Webank') initBal = webankInit;
        accTx = sortedAll.filter((t) => t.Conto === account);
      }
      const daily = computeDailyValuesArray(accTx, isoDays, isCash, initBal, true);
      avgBalance = scale !== 1.0 ? round2(daily.avgBalance * scale) : daily.avgBalance;
      const vals = daily.values;
      for (let i = 0; i < isoDays.length; i++) {
        const v = vals[i];
        if (v !== null) {
          balanceSeriesRaw.push({ date: isoDays[i], value: scale !== 1.0 ? round2(v * scale) : round2(v) });
        }
      }
    }
  } else {
    const bbvaTxAll = [];
    const webankTxAll = [];
    const revTxAll = [];
    const cashEvents = [];
    for (let i = 0; i < sortedAll.length; i++) {
      const t = sortedAll[i];
      if (t.Conto === 'BBVA') bbvaTxAll.push(t);
      else if (t.Conto === 'Webank') webankTxAll.push(t);
      else if (t.Conto === 'Revolut') revTxAll.push(t);
      if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
        cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
      } else if (t.Conto === 'Contanti') {
        cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
      }
    }
    const bbvaVals = computeDailyValuesArray(bbvaTxAll, isoDays, false, 0, true).values;
    const webankVals = computeDailyValuesArray(webankTxAll, isoDays, false, webankInit, true).values;
    const revVals = computeDailyValuesArray(revTxAll, isoDays, false, 0, true).values;
    const cashVals = computeDailyValuesArray(cashEvents, isoDays, true, cashInit, true).values;
    let sum = 0;
    let days = 0;
    for (let i = 0; i < isoDays.length; i++) {
      const bv = bbvaVals[i];
      const wv = webankVals[i];
      const rv = revVals[i];
      const cv = cashVals[i];
      const hasAny = (weights.BBVA > 0 && bv !== null)
        || (weights.Webank > 0 && wv !== null)
        || (weights.Revolut > 0 && rv !== null)
        || (weights.Contanti > 0 && cv !== null);
      if (!hasAny) continue;
      const val = round2(
        (bv || 0) * weights.BBVA
        + (wv || 0) * weights.Webank
        + (rv || 0) * weights.Revolut
        + (cv !== null ? cv : cashInit) * weights.Contanti
      );
      balanceSeriesRaw.push({ date: isoDays[i], value: val });
      sum += val;
      days++;
    }
    avgBalance = days > 0 ? round2(sum / days) : 0;
  }

  let balanceSeries = balanceSeriesRaw;
  if (balanceSeriesRaw.length > 420) {
    const step = Math.ceil(balanceSeriesRaw.length / 365);
    balanceSeries = [];
    for (let i = 0; i < balanceSeriesRaw.length; i += step) {
      balanceSeries.push(balanceSeriesRaw[i]);
    }
    const lastPt = balanceSeriesRaw[balanceSeriesRaw.length - 1];
    if (balanceSeries[balanceSeries.length - 1].date !== lastPt.date) {
      balanceSeries.push(lastPt);
    }
  }

  const perAccountNet = {
    BBVA: { gross: 0, refunds: 0, net: 0, count: 0 },
    Webank: { gross: 0, refunds: 0, net: 0, count: 0 },
    Revolut: { gross: 0, refunds: 0, net: 0, count: 0 },
    Contanti: { gross: 0, refunds: 0, net: 0, count: 0 },
  };

  let grossExpenses = 0;
  let refunds = 0;
  let totalIncome = 0;
  let txCount = 0;
  let refundedExcludedCount = 0;
  const catMap = {};
  const accCatMap = {};
  const matchingTx = [];

  const analyticsTx = applyForfaitAdjustment(sortedAll, configMap).analyticsTx;

  analyticsTx.forEach((t) => {
    if (t.Data < startIso || t.Data > endIso) return;
    if (t.Tipo === 'Versamento_PAC' || t.Tipo === 'Entrata_AltraCarta') return;
    const factor = getAccountWeight(t.Conto, weights);

    if (t.Tipo === 'Giroconto_In') {
      if (coupleOnly && t.Conto === 'Revolut' && t.Importo_Netto > 0 && (account === 'all' || account === 'Revolut')) {
        const gAmt = round2(Math.abs(t.Importo_Netto));
        totalIncome = round2(totalIncome + gAmt);
        const bk = bucketKeyForDate(t.Data);
        ensureBucket(bk);
        incomeMap[bk] = round2((incomeMap[bk] || 0) + gAmt);
      }
      return;
    }

    if (t.Tipo === 'Entrata_Partner') {
      if (weights.Revolut >= 1 && (account === 'all' || account === 'Revolut')) {
        const pAmt = round2(Math.max(0, t.Importo_Netto));
        totalIncome = round2(totalIncome + pAmt);
        const bk = bucketKeyForDate(t.Data);
        ensureBucket(bk);
        incomeMap[bk] = round2((incomeMap[bk] || 0) + pAmt);
      }
      return;
    }

    if (factor <= 0) return;

    if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
      if (refundMatching.verifiedRefundIdSet[t.ID_Hash]) {
        return;
      }
      const refAmt = round2(Math.abs(t.Importo_Netto) * factor);
      if (category === 'all') {
        if (perAccountNet[t.Conto]) {
          perAccountNet[t.Conto].refunds = round2(perAccountNet[t.Conto].refunds + refAmt);
        }
        if (account === 'all' || t.Conto === account) {
          refunds = round2(refunds + refAmt);
        }
      }
      return;
    }

    if (t.Tipo === 'Entrata') {
      if (account === 'all' || t.Conto === account) {
        const incAmt = round2(Math.max(0, t.Importo_Netto) * factor);
        totalIncome = round2(totalIncome + incAmt);
        const bk = bucketKeyForDate(t.Data);
        ensureBucket(bk);
        incomeMap[bk] = round2((incomeMap[bk] || 0) + incAmt);
      }
      return;
    }

    let effAmt = 0;
    let effCat = t.Categoria;
    let isFee = false;
    let partialRefund = 0;
    let rawAmount = 0;
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti' && t.Costo > 0) {
      effAmt = round2(t.Costo * factor);
      rawAmount = effAmt;
      effCat = 'Altro';
      isFee = true;
    } else if (t.Tipo === 'Uscita') {
      const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
      if (eff.fullyRefunded) {
        if (!eff.excludedByWeight && (account === 'all' || t.Conto === account)) refundedExcludedCount++;
        return;
      }
      effAmt = eff.amount;
      rawAmount = round2(Math.abs(t.Importo_Netto) * factor);
      partialRefund = eff.refundedAmt;
    } else {
      return;
    }

    if (category === 'all' || effCat === category) {
      if (perAccountNet[t.Conto]) {
        perAccountNet[t.Conto].gross = round2(perAccountNet[t.Conto].gross + effAmt);
        perAccountNet[t.Conto].count++;
      }
    }

    if (account !== 'all' && t.Conto !== account) return;
    catMap[effCat] = round2((catMap[effCat] || 0) + effAmt);
    if (!accCatMap[t.Conto]) accCatMap[t.Conto] = {};
    accCatMap[t.Conto][effCat] = round2((accCatMap[t.Conto][effCat] || 0) + effAmt);
    const bk = bucketKeyForDate(t.Data);
    ensureBucket(bk);
    spendOverallMap[bk] = round2((spendOverallMap[bk] || 0) + effAmt);

    if (category !== 'all' && effCat !== category) return;
    spendCatMap[bk] = round2((spendCatMap[bk] || 0) + effAmt);
    grossExpenses = round2(grossExpenses + effAmt);
    txCount++;
    matchingTx.push({
      id: t.ID_Hash,
      date: t.Data,
      desc: t.Descrizione,
      account: t.Conto,
      category: effCat,
      amount: effAmt,
      rawAmount: rawAmount,
      partialRefund: partialRefund,
      isFee: isFee,
    });
  });

  ['BBVA', 'Webank', 'Revolut', 'Contanti'].forEach((k) => {
    perAccountNet[k].net = round2(Math.max(0, perAccountNet[k].gross - perAccountNet[k].refunds));
  });

  const netExpenses = round2(Math.max(0, grossExpenses - refunds));
  const totalCatRef = Object.keys(catMap).reduce((s, k) => s + catMap[k], 0);
  const categories = Object.keys(catMap)
    .map((k) => ({ name: k, amount: catMap[k], pct: totalCatRef > 0 ? round2((catMap[k] / totalCatRef) * 100) : 0 }))
    .sort((a, b) => b.amount - a.amount);

  const topSankeyMap = {};
  categories.slice(0, 8).forEach((c) => { topSankeyMap[c.name] = true; });
  const sankeyGrouped = {};
  Object.keys(accCatMap).forEach((accName) => {
    const cObj = accCatMap[accName];
    Object.keys(cObj).forEach((cName) => {
      const val = cObj[cName];
      if (val <= 0) return;
      const target = topSankeyMap[cName] ? cName : 'Altre categorie';
      const k = accName + '|||' + target;
      sankeyGrouped[k] = round2((sankeyGrouped[k] || 0) + val);
    });
  });
  const sankeyLinks = Object.keys(sankeyGrouped)
    .map((k) => {
      const parts = k.split('|||');
      return { source: parts[0], target: parts[1], value: sankeyGrouped[k] };
    })
    .filter((l) => l.value > 0);

  const totalTransactionsCount = matchingTx.length;
  const txLimit = category !== 'all' ? 5000 : 500;
  const topExpenses = matchingTx.slice().sort((a, b) => b.amount - a.amount).slice(0, 100);
  const transactions = matchingTx.slice().sort((a, b) => cmpStrDesc(a.date, b.date)).slice(0, txLimit);

  const detailObj = {
    startDate: startIso,
    endDate: endIso,
    account: account,
    category: category,
    shareMode: shareMode,
    avgBalance: avgBalance,
    totalIncome: totalIncome,
    grossExpenses: grossExpenses,
    refunds: refunds,
    netExpenses: netExpenses,
    txCount: txCount,
    totalTransactionsCount: totalTransactionsCount,
    refundedExcludedCount: refundedExcludedCount,
    perAccountNet: perAccountNet,
    categories: categories,
    sankeyLinks: sankeyLinks,
    topExpenses: topExpenses,
    transactions: transactions,
    trends: {
      granularity: granularity,
      spendingOverall: bucketKeys.map((k) => ({ key: k, value: round2(spendOverallMap[k] || 0) })),
      spendingCategory: bucketKeys.map((k) => ({ key: k, value: round2(spendCatMap[k] || 0) })),
      income: bucketKeys.map((k) => ({ key: k, value: round2(incomeMap[k] || 0) })),
      balance: balanceSeries,
    },
  };
  putCachedAccountDetail(detCacheKey, detailObj);
  return { ok: true, detail: detailObj };
}

function buildAiChatContext(allTx, analytics, shareMode, userMessage) {
  const mode = String(shareMode) === '100' ? '100' : '50';
  const revFactor = mode === '50' ? 0.5 : 1.0;
  const sortedDesc = allTx.slice().sort((a, b) => cmpStrDesc(a.Timestamp || a.Data, b.Timestamp || b.Data));

  // Spese nette per anno e per conto
  const yearlyByAccount = {};
  const merchantTotals = {};
  sortedDesc.forEach((t) => {
    const yr = String(t.Data || '').slice(0, 4);
    if (!yr) return;
    if (!yearlyByAccount[yr]) {
      yearlyByAccount[yr] = {
        BBVA: { gross: 0, refunds: 0, net: 0 },
        Webank: { gross: 0, refunds: 0, net: 0 },
        Revolut: { gross: 0, refunds: 0, net: 0 },
        Contanti: { gross: 0, refunds: 0, net: 0 },
      };
    }
    const factor = t.Conto === 'Revolut' ? revFactor : 1.0;
    if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
      if (yearlyByAccount[yr][t.Conto]) {
        yearlyByAccount[yr][t.Conto].refunds = round2(yearlyByAccount[yr][t.Conto].refunds + Math.abs(t.Importo_Netto) * factor);
      }
    } else if (t.Tipo === 'Uscita') {
      const amt = round2(Math.abs(t.Importo_Netto) * factor);
      if (yearlyByAccount[yr][t.Conto]) {
        yearlyByAccount[yr][t.Conto].gross = round2(yearlyByAccount[yr][t.Conto].gross + amt);
      }
      const mk = String(t.Descrizione || '').trim().slice(0, 40);
      if (mk) {
        if (!merchantTotals[mk]) merchantTotals[mk] = { desc: mk, count: 0, total: 0, category: t.Categoria };
        merchantTotals[mk].count++;
        merchantTotals[mk].total = round2(merchantTotals[mk].total + amt);
      }
    }
  });
  Object.keys(yearlyByAccount).forEach((yr) => {
    ['BBVA', 'Webank', 'Revolut', 'Contanti'].forEach((acc) => {
      const o = yearlyByAccount[yr][acc];
      o.net = round2(Math.max(0, o.gross - o.refunds));
    });
  });

  const topMerchants = Object.keys(merchantTotals)
    .map((k) => merchantTotals[k])
    .sort((a, b) => b.total - a.total)
    .slice(0, 25);

  // Match mirato per parole chiave, categoria o anno citati nella domanda
  const msgNorm = normalizeDesc(userMessage || '');
  const tokens = msgNorm.split(/[^a-z0-9àèéìòù]+/).filter((w) => w.length >= 3);
  const yearMatches = msgNorm.match(/20\d{2}/g) || [];
  const matchedTx = [];
  if (tokens.length > 0 || yearMatches.length > 0) {
    for (let i = 0; i < sortedDesc.length && matchedTx.length < 40; i++) {
      const t = sortedDesc[i];
      const hay = normalizeDesc([t.Descrizione, t.Categoria, t.Conto, t.Tipo].join(' '));
      const yrHit = yearMatches.length > 0 && yearMatches.indexOf(String(t.Data || '').slice(0, 4)) !== -1;
      const tokHit = tokens.some((tok) => hay.indexOf(tok) !== -1);
      if (tokHit && (yearMatches.length === 0 || yrHit)) {
        matchedTx.push({
          d: t.Data,
          c: t.Conto,
          t: t.Tipo,
          cat: t.Categoria,
          desc: String(t.Descrizione || '').slice(0, 45),
          eur: round2(t.Importo_Netto * (t.Conto === 'Revolut' ? revFactor : 1.0)),
        });
      }
    }
  }

  const recentTx = sortedDesc.slice(0, 50).map((t) => ({
    d: t.Data,
    c: t.Conto,
    t: t.Tipo,
    cat: t.Categoria,
    desc: String(t.Descrizione || '').slice(0, 45),
    eur: round2(t.Importo_Netto * (t.Conto === 'Revolut' ? revFactor : 1.0)),
  }));

  const summaryViews = {};
  ['3m', '6m', '12m', 'all'].forEach((pk) => {
    const v = analytics.views[mode][pk];
    summaryViews[pk] = {
      startDate: v.startDate,
      endDate: v.endDate,
      kpis: v.kpis,
      flows: { toRevolut: v.flows.toRevolut, toWebank: v.flows.toWebank || 0, toPac: v.flows.toPac, toCash: v.flows.toCash, bbvaDirectOut: v.flows.bbvaDirectOut },
      categories: v.categories.slice(0, 12),
    };
  });

  return {
    vista_attiva: mode === '50' ? '50% personale (Revolut dimezzato, BBVA/Webank/Contanti 100%)' : '100% Coppia (Revolut intero)',
    data_aggiornamento: analytics.meta.lastDate,
    totale_movimenti: analytics.meta.totalTransactions,
    silos_attuali: analytics.silosBase,
    proiezione_base: analytics.projectionBase[mode],
    kpi_periodi: summaryViews,
    spese_nette_annuali_per_conto: yearlyByAccount,
    spese_ricorrenti_rilevate: (analytics.predictedFutureExpenses || []).slice(0, 15).map((p) => ({
      titolo: p.titolo,
      cat: p.category,
      conto: p.account,
      ricorrenza: p.ricorrenza,
      importo_eur: mode === '50' ? p.medianAmount50 : p.medianAmount100,
      prossima_data: p.nextDate,
    })),
    spese_future_confermate: (analytics.futureExpenses || []).filter((f) => f.attiva !== false).slice(0, 20).map((f) => ({
      titolo: f.titolo,
      importo: f.importo,
      data: f.dataPrevista,
      ricorrenza: f.ricorrenza,
      stato: f.stato,
    })),
    top_25_esercenti: topMerchants,
    ultimi_50_movimenti: recentTx,
    movimenti_match_richiesta: matchedTx,
  };
}

function handleRequeueAltroForSearch() {
  const ss = getSpreadsheet();
  const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
  const allTx = readTransactionsRaw(ss);
  const protectedSources = {
    Manuale: true,
    Regola: true,
    Regola_BBVA: true,
    Regola_Webank: true,
    Regola_Revolut: true,
    Regola_Affitto: true,
    Regola_TR: true,
  };
  let queuedForAI = 0;

  allTx.forEach((tx) => {
    const isAltro = tx.Categoria === 'Altro' || tx.Categoria === 'Regali & Altro';
    if (
      tx.Tipo === 'Uscita' &&
      tx.Importo_Netto < 0 &&
      isAltro &&
      !protectedSources[tx.Fonte_Categoria]
    ) {
      tx.Categoria = 'Altro';
      tx.Fonte_Categoria = 'Da_Categorizzare';
      tx.Flag_Verifica = '';
      queuedForAI++;
    }
  });

  if (queuedForAI > 0 && allTx.length > 0 && txSheet.getLastRow() >= 2) {
    const col1315 = allTx.map((tx) => [tx.Categoria, tx.Fonte_Categoria, tx.Flag_Verifica || '']);
    txSheet.getRange(2, 13, col1315.length, 3).setValues(col1315);
    invalidateReqCache('tx');
  }

  return {
    ok: true,
    queuedForAI: queuedForAI,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
}

const AI_CHAT_TOOL_DECLARATIONS = [
  {
    name: 'query_transactions',
    description: 'Cerca e filtra i singoli movimenti su TUTTO lo storico (rispettando la vista 50% o 100% e i rimborsi verificati). Utile per trovare spese specifiche, date, importi, conti o esercenti.',
    parameters: {
      type: 'OBJECT',
      properties: {
        startDate: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        endDate: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' },
        account: { type: 'STRING', description: 'BBVA, Webank, Revolut, Contanti o all (opzionale)' },
        category: { type: 'STRING', description: 'Nome categoria esatto o parziale (opzionale)' },
        type: { type: 'STRING', description: 'Uscita, Entrata, Entrata_Partner, Giroconto, Rimborso o all' },
        search: { type: 'STRING', description: 'Testo libero su descrizione/categoria (opzionale)' },
        minAmount: { type: 'NUMBER', description: 'Importo minimo assoluto EUR (opzionale)' },
        maxAmount: { type: 'NUMBER', description: 'Importo massimo assoluto EUR (opzionale)' },
        sortBy: { type: 'STRING', description: 'date_desc (default), date_asc, amount_desc, amount_asc' },
        limit: { type: 'INTEGER', description: 'Numero massimo di righe (default 25, max 50)' },
      },
    },
  },
  {
    name: 'aggregate_by',
    description: 'Aggrega e somma movimenti su TUTTO lo storico per categoria, mese, anno, esercente o conto. Usalo per totali esatti, confronti fra mesi/anni o classifiche.',
    parameters: {
      type: 'OBJECT',
      properties: {
        groupBy: { type: 'STRING', description: 'category | month | merchant | account | year' },
        startDate: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        endDate: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' },
        account: { type: 'STRING', description: 'BBVA, Webank, Revolut, Contanti o all' },
        category: { type: 'STRING', description: 'Filtro categoria (opzionale)' },
        type: { type: 'STRING', description: 'Uscita (default), Entrata, Entrata_Partner o all' },
        search: { type: 'STRING', description: 'Filtro testo su descrizione (opzionale)' },
        topN: { type: 'INTEGER', description: 'Numero massimo di gruppi (default 15, max 36)' },
      },
      required: ['groupBy'],
    },
  },
  {
    name: 'get_cashflow_summary',
    description: 'Restituisce riepilogo entrate, uscite nette (depurate dai rimborsi verificati), giroconti verso Revolut/Webank/PAC/Contanti e risparmio netto per un intervallo di date.',
    parameters: {
      type: 'OBJECT',
      properties: {
        startDate: { type: 'STRING', description: 'Data inizio YYYY-MM-DD (opzionale)' },
        endDate: { type: 'STRING', description: 'Data fine YYYY-MM-DD (opzionale)' },
      },
    },
  },
  {
    name: 'query_future_and_budget',
    description: 'Restituisce budget mese corrente per categoria, bilancio coppia Revolut del mese corrente, spese future confermate, stime e stato rimborsi in attesa.',
    parameters: {
      type: 'OBJECT',
      properties: {},
    },
  },
];

function sanitizeChatText(str) {
  return String(str || '').replace(/IT\d{2}[A-Z0-9]{10,27}/gi, '[IBAN]');
}

function executeAiChatTool(name, args, ctx) {
  const a = args && typeof args === 'object' ? args : {};
  const mode = ctx.shareMode;
  const revFactor = mode === '50' ? 0.5 : 1.0;
  const rm = ctx.refundMatching;
  const allTx = ctx.allTx;
  const start = a.startDate ? String(a.startDate).slice(0, 10) : '';
  const end = a.endDate ? String(a.endDate).slice(0, 10) : '';
  const accFilter = a.account && String(a.account).toLowerCase() !== 'all' ? String(a.account).trim().toLowerCase() : '';
  const catFilter = a.category && String(a.category).toLowerCase() !== 'all' ? normalizeDesc(a.category) : '';
  const typeFilter = a.type && String(a.type).toLowerCase() !== 'all' ? String(a.type).trim().toLowerCase() : '';
  const searchFilter = a.search ? normalizeDesc(a.search) : '';

  function matchCommon(t) {
    if (start && t.Data < start) return false;
    if (end && t.Data > end) return false;
    if (accFilter && String(t.Conto || '').toLowerCase() !== accFilter) return false;
    if (catFilter && normalizeDesc(t.Categoria || '').indexOf(catFilter) === -1) return false;
    if (searchFilter) {
      const hay = normalizeDesc([t.Descrizione, t.Categoria, t.Conto].join(' '));
      if (hay.indexOf(searchFilter) === -1) return false;
    }
    return true;
  }

  function effectiveRow(t) {
    if (t.Tipo === 'Uscita') {
      const eff = getEffectiveExpenseAmount(t, mode, rm);
      if (eff.fullyRefunded) return null;
      return { kind: 'Uscita', amt: eff.amount, signed: -eff.amount, refunded: eff.refundedAmt };
    }
    if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
      if (rm.verifiedRefundIdSet[t.ID_Hash]) return null;
      const v = round2(Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0));
      return { kind: 'Rimborso', amt: v, signed: v, refunded: 0 };
    }
    if (t.Tipo === 'Entrata_Partner') {
      if (mode !== '100') return null;
      const v = round2(Math.abs(t.Importo_Netto));
      return { kind: 'Entrata_Partner', amt: v, signed: v, refunded: 0 };
    }
    if (t.Tipo === 'Entrata') {
      const v = round2(Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0));
      return { kind: 'Entrata', amt: v, signed: v, refunded: 0 };
    }
    if (t.Tipo === 'Giroconto') {
      const v = round2(Math.abs(t.Importo_Netto));
      return { kind: 'Giroconto', amt: v, signed: -v, refunded: 0 };
    }
    return null;
  }

  if (name === 'query_transactions') {
    const minAmt = a.minAmount !== undefined && a.minAmount !== '' ? Number(a.minAmount) : null;
    const maxAmt = a.maxAmount !== undefined && a.maxAmount !== '' ? Number(a.maxAmount) : null;
    const limit = Math.min(50, Math.max(1, parseInt(a.limit, 10) || 25));
    const matches = [];
    for (let i = 0; i < allTx.length; i++) {
      const t = allTx[i];
      if (!matchCommon(t)) continue;
      const er = effectiveRow(t);
      if (!er) continue;
      if (typeFilter && er.kind.toLowerCase() !== typeFilter) continue;
      if (minAmt !== null && isFinite(minAmt) && er.amt < minAmt) continue;
      if (maxAmt !== null && isFinite(maxAmt) && er.amt > maxAmt) continue;
      matches.push({
        d: t.Data,
        c: t.Conto,
        t: er.kind,
        cat: t.Categoria,
        desc: sanitizeChatText(String(t.Descrizione || '').slice(0, 50)),
        eur: er.signed,
        abs: er.amt,
        ...(er.refunded > 0 ? { rimborso_parz: er.refunded } : {}),
      });
    }
    const sortBy = String(a.sortBy || 'date_desc');
    matches.sort((x, y) => {
      if (sortBy === 'date_asc') return x.d.localeCompare(y.d);
      if (sortBy === 'amount_desc') return y.abs - x.abs;
      if (sortBy === 'amount_asc') return x.abs - y.abs;
      return y.d.localeCompare(x.d);
    });
    const totalSum = round2(matches.reduce((s, r) => s + r.abs, 0));
    return {
      total_matches: matches.length,
      sum_abs_eur: totalSum,
      items: matches.slice(0, limit).map((r) => ({ d: r.d, c: r.c, t: r.t, cat: r.cat, desc: r.desc, eur: r.eur, ...(r.rimborso_parz ? { rimborso_parz: r.rimborso_parz } : {}) })),
    };
  }

  if (name === 'aggregate_by') {
    const groupBy = String(a.groupBy || 'category').toLowerCase();
    const effType = typeFilter || 'uscita';
    const topN = Math.min(36, Math.max(1, parseInt(a.topN, 10) || 15));
    const groups = {};
    let grandTotal = 0;
    let totalCount = 0;

    allTx.forEach((t) => {
      if (!matchCommon(t)) return;
      const er = effectiveRow(t);
      if (!er) return;
      if (effType !== 'all' && er.kind.toLowerCase() !== effType) return;

      let key = t.Categoria || 'Altro';
      if (groupBy === 'month') key = String(t.Data || '').slice(0, 7);
      else if (groupBy === 'year') key = String(t.Data || '').slice(0, 4);
      else if (groupBy === 'account') key = t.Conto || 'Altro';
      else if (groupBy === 'merchant') key = sanitizeChatText(String(t.Descrizione || '').trim().slice(0, 40));

      if (!groups[key]) groups[key] = { key: key, total: 0, count: 0 };
      groups[key].total = round2(groups[key].total + er.amt);
      groups[key].count++;
      grandTotal = round2(grandTotal + er.amt);
      totalCount++;
    });

    const list = Object.keys(groups).map((k) => ({
      key: groups[k].key,
      total_eur: groups[k].total,
      count: groups[k].count,
      pct: grandTotal > 0 ? round2((groups[k].total / grandTotal) * 100) : 0,
    }));
    if (groupBy === 'month' || groupBy === 'year') {
      list.sort((x, y) => x.key.localeCompare(y.key));
    } else {
      list.sort((x, y) => y.total_eur - x.total_eur);
    }
    return {
      groupBy: groupBy,
      type: effType,
      grand_total_eur: grandTotal,
      total_count: totalCount,
      groups: (groupBy === 'month' || groupBy === 'year') ? list.slice(-topN) : list.slice(0, topN),
    };
  }

  if (name === 'get_cashflow_summary') {
    let income = 0;
    let partnerIncome = 0;
    let expenses = 0;
    let unverifiedRefunds = 0;
    let toRevolut = 0;
    let toWebank = 0;
    let toPac = 0;
    let toCash = 0;
    allTx.forEach((t) => {
      if (start && t.Data < start) return;
      if (end && t.Data > end) return;
      if (t.Tipo === 'Uscita') {
        const eff = getEffectiveExpenseAmount(t, mode, rm);
        if (!eff.fullyRefunded) expenses = round2(expenses + eff.amount);
      } else if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
        if (!rm.verifiedRefundIdSet[t.ID_Hash]) {
          unverifiedRefunds = round2(unverifiedRefunds + Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0));
        }
      } else if (t.Tipo === 'Entrata_Partner') {
        if (mode === '100') {
          const v = round2(Math.abs(t.Importo_Netto));
          income = round2(income + v);
          partnerIncome = round2(partnerIncome + v);
        }
      } else if (t.Tipo === 'Entrata') {
        income = round2(income + Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0));
      } else if (t.Tipo === 'Giroconto') {
        if (t.Conto === 'BBVA' && t.Conto_Destinazione === 'Revolut') toRevolut = round2(toRevolut + Math.abs(t.Importo_Netto));
        else if (t.Conto === 'BBVA' && t.Conto_Destinazione === 'Webank') toWebank = round2(toWebank + Math.abs(t.Importo_Netto));
        else if (t.Conto_Destinazione === 'PAC' && t.Conto === 'BBVA') toPac = round2(toPac + Math.abs(t.Importo_Netto));
        else if (t.Conto_Destinazione === 'Contanti') toCash = round2(toCash + Math.abs(t.Importo_Lordo));
      }
    });
    const netExpenses = round2(Math.max(0, expenses - unverifiedRefunds));
    return {
      startDate: start || ctx.analytics.meta.earliestDate,
      endDate: end || ctx.analytics.meta.lastDate,
      vista: mode + '%',
      entrate_eur: income,
      partner_incluse_eur: partnerIncome,
      uscite_nette_eur: netExpenses,
      rimborsi_non_verificati_detratti_eur: unverifiedRefunds,
      risparmio_netto_eur: round2(income - netExpenses),
      savings_rate_pct: income > 0 ? round2(((income - netExpenses) / income) * 100) : 0,
      giroconti: { bbva_a_revolut: toRevolut, bbva_a_webank: toWebank, bbva_a_pac: toPac, prelievi_contanti: toCash },
    };
  }

  if (name === 'query_future_and_budget') {
    return {
      budget_mese_corrente: ctx.analytics.currentMonthBudget[mode],
      bilancio_coppia_mese_corrente: ctx.analytics.currentMonthCoupleBalance,
      spese_future_confermate: (ctx.analytics.futureExpenses || []).filter((f) => f.attiva !== false).slice(0, 25),
      stime_da_confermare: (ctx.analytics.predictedFutureExpenses || []).slice(0, 15).map((p) => ({
        titolo: p.titolo,
        importo_eur: mode === '50' ? p.medianAmount50 : p.medianAmount100,
        ricorrenza: p.ricorrenza,
        prossima_data: p.nextDate,
      })),
      rimborsi_in_attesa_verifica: (ctx.analytics.refundMatching && ctx.analytics.refundMatching.pending)
        ? ctx.analytics.refundMatching.pending.length
        : 0,
    };
  }

  return { error: 'Tool non riconosciuto: ' + name };
}

function handleAiChat(payload) {
  const cfg = getScriptConfig();
  if (!cfg.GEMINI_API_KEY) {
    throw new Error('GEMINI_API_KEY non configurata nelle Script Properties.');
  }
  const message = String(payload.message || '').trim();
  if (!message) throw new Error('Scrivi una domanda prima di inviare.');
  const shareMode = String(payload.shareMode || '50') === '100' ? '100' : '50';
  const history = Array.isArray(payload.history) ? payload.history.slice(-8) : [];

  const ss = getSpreadsheet();
  const allTx = readTransactions(ss);
  const configMap = readConfigMap(ss);
  let analytics = getCachedDashboard(false);
  if (!analytics) {
    const futureExpenses = readFutureExpenses(ss);
    analytics = computeDashboardPayload(allTx, configMap, futureExpenses, [], [], null);
  }
  const refundLinks = getRefundLinks(configMap);
  const refundMatching = computeRefundMatching(
    allTx.slice().sort(cmpTxAsc),
    refundLinks
  );

  const briefCtx = {
    vista_attiva: shareMode === '50' ? '50% personale (Revolut dimezzato)' : '100% Coppia (Revolut intero)',
    data_aggiornamento: analytics.meta.lastDate,
    periodo_storico: { da: analytics.meta.earliestDate, a: analytics.meta.lastDate, movimenti: analytics.meta.totalTransactions },
    silos_attuali: {
      bbva: analytics.silosBase.bbva,
      webank: analytics.silosBase.webank,
      revolut: shareMode === '50' ? analytics.silosBase.revolut50 : analytics.silosBase.revolut100,
      pac_versato: analytics.silosBase.pacContributed,
      pac_valore_attivo: analytics.silosBase.pac,
      pac_usa_rendimento_attuale: analytics.silosBase.pacUseCurrentReturn,
      contanti: analytics.silosBase.contanti,
      patrimonio_netto: shareMode === '50' ? analytics.silosBase.netWorth50 : analytics.silosBase.netWorth100,
    },
    categorie_spesa: analytics.categories.out,
    bilancio_coppia_mese: analytics.currentMonthCoupleBalance,
  };

  const systemInstruction = [
    'Sei l’assistente finanziario personale integrato nella PWA "Finanze Silos".',
    'Architettura: 5 silos — BBVA (conto personale hub), Webank (terzo conto personale), Revolut (cointestato 50/50), PAC/Trade Republic (capitale versato, rendimento manuale opzionale), Contanti.',
    'Regole contabili: giroconti BBVA→Revolut, BBVA→Webank, Webank→BBVA, BBVA→PAC e prelievi ATM NON sono spese. I rimborsi verificati sono già esclusi sia dalle spese sia dalle entrate.',
    'Hai accesso a strumenti (tool/function calling) che interrogano TUTTO lo storico reale in tempo reale: usali sempre quando ti servono totali esatti, confronti fra mesi/anni, spese per categoria/esercente, movimenti specifici, budget mese corrente o bilancio coppia.',
    'Rispondi sempre in italiano, in modo chiaro, sintetico, pratico e con importi precisi in EUR. Non includere mai IBAN o chiavi.',
    'STATO ATTUALE SINTETICO:',
    JSON.stringify(briefCtx),
  ].join('\n\n');

  const contents = [];
  history.forEach((turn) => {
    const role = turn && turn.role === 'model' ? 'model' : 'user';
    const txt = String((turn && turn.text) || '').trim();
    if (txt) contents.push({ role: role, parts: [{ text: txt.slice(0, 2000) }] });
  });
  contents.push({ role: 'user', parts: [{ text: message.slice(0, 2000) }] });

  const queriesExecuted = [];
  const totalUsage = { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 };
  const addUsage = (u) => {
    if (!u) return;
    totalUsage.promptTokenCount += Number(u.promptTokenCount || 0);
    totalUsage.candidatesTokenCount += Number(u.candidatesTokenCount || 0);
    totalUsage.totalTokenCount += Number(u.totalTokenCount || 0);
  };

  const toolCtx = { allTx: allTx, analytics: analytics, shareMode: shareMode, refundMatching: refundMatching };
  let replyText = '';
  let usedFallback = false;

  try {
    let workingContents = contents.slice();
    for (let round = 0; round < 3; round++) {
      const raw = callGeminiRaw(cfg, {
        contents: workingContents,
        systemInstruction: systemInstruction,
        temperature: 0.25,
        tools: [{ functionDeclarations: AI_CHAT_TOOL_DECLARATIONS }],
      });
      if (raw.usage) {
        addUsage(raw.usage);
        recordTokenUsage(ss, 'chat', raw.usage);
      }

      const fnCalls = (raw.parts || []).filter((p) => p && p.functionCall && p.functionCall.name);
      if (fnCalls.length === 0) {
        replyText = raw.text;
        break;
      }

      workingContents.push({ role: 'model', parts: raw.parts });
      const responseParts = [];
      fnCalls.forEach((fcPart) => {
        const fc = fcPart.functionCall;
        const tName = String(fc.name || '');
        const tArgs = fc.args || {};
        const resultObj = executeAiChatTool(tName, tArgs, toolCtx);
        queriesExecuted.push({ name: tName, args: tArgs });
        responseParts.push({
          functionResponse: {
            name: tName,
            response: { result: resultObj },
          },
        });
      });
      workingContents.push({ role: 'user', parts: responseParts });
    }

    if (!replyText) {
      const finalRaw = callGeminiRaw(cfg, {
        contents: workingContents,
        systemInstruction: systemInstruction,
        temperature: 0.3,
      });
      if (finalRaw.usage) {
        addUsage(finalRaw.usage);
        recordTokenUsage(ss, 'chat', finalRaw.usage);
      }
      replyText = finalRaw.text;
    }
  } catch (toolErr) {
    // Fallback single-shot se il modello rifiuta functionDeclarations (es. HTTP 400)
    usedFallback = true;
    const contextObj = buildAiChatContext(allTx, analytics, shareMode, message);
    const fbSystem = systemInstruction + '\n\nCONTESTO ESTESO (fallback):\n' + JSON.stringify(contextObj);
    const fbRaw = callGeminiRaw(cfg, {
      contents: contents,
      systemInstruction: fbSystem,
      temperature: 0.35,
    });
    if (fbRaw.usage) {
      addUsage(fbRaw.usage);
      recordTokenUsage(ss, 'chat', fbRaw.usage);
    }
    replyText = fbRaw.text;
  }

  return {
    ok: true,
    reply: replyText,
    queriesExecuted: queriesExecuted,
    usedFallback: usedFallback,
    usage: totalUsage,
    tokenUsage: readTokenUsage(readConfigMap(ss)),
  };
}

function handleSaveConfig(payload) {
  const ss = getSpreadsheet();
  const allowed = [
    'pac_capitale_iniziale',
    'contanti_iniziali',
    'webank_iniziale',
    'override_saldo_bbva',
    'override_saldo_webank',
    'override_saldo_revolut',
    'pac_mensile_prospetto',
    'stipendio_prospetto',
    'altre_entrate_prospetto',
    'spese_mensili_prospetto',
    'pac_rendimento_attuale_pct',
    'pac_rendimento_atteso_pct',
    'fondo_emergenza_mesi',
    'fondo_emergenza_target_eur',
  ];
  const updates = {};
  allowed.forEach((k) => {
    if (Object.prototype.hasOwnProperty.call(payload, k)) {
      const v = payload[k];
      updates[k] = (v === '' || v === null || v === undefined) ? '' : String(round2(parseNumberEU(v)));
    }
  });
  if (Object.prototype.hasOwnProperty.call(payload, 'fondo_emergenza_data_obiettivo')) {
    const dv = String(payload.fondo_emergenza_data_obiettivo || '');
    updates.fondo_emergenza_data_obiettivo = /^\d{4}-\d{2}-\d{2}$/.test(dv) ? dv : '';
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'pac_usa_rendimento_attuale')) {
    const bv = payload.pac_usa_rendimento_attuale;
    updates.pac_usa_rendimento_attuale = (bv === true || String(bv).toLowerCase() === 'true') ? 'true' : 'false';
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'budget_100_include_personal')) {
    const bv = payload.budget_100_include_personal;
    updates.budget_100_include_personal = (bv === true || String(bv).toLowerCase() === 'true') ? 'true' : 'false';
  }
  if (Object.prototype.hasOwnProperty.call(payload, 'forfait_mode')) {
    const m = String(payload.forfait_mode || 'spread').toLowerCase();
    updates.forfait_mode = (m === 'exclude' || m === 'raw') ? m : 'spread';
  }
  [
    'budget_mensili_custom',
    'budget_mensili_custom_50',
    'budget_mensili_custom_100',
    'budget_mensili_custom_100_all',
    'couple_transfer_month_overrides',
    'forfait_tx_ids',
    'spese_fisse_manuali',
    'spese_fisse_escluse',
  ].forEach((jk) => {
    if (Object.prototype.hasOwnProperty.call(payload, jk)) {
      const val = payload[jk];
      updates[jk] = typeof val === 'string' ? val : JSON.stringify(val || {});
    }
  });
  setConfigValues(ss, updates);
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleDeleteRule(payload) {
  const ss = getSpreadsheet();
  const id = String(payload.id || '').trim();
  const rules = readRules(ss);
  const idx = rules.findIndex((r) => r.id === id);
  if (idx !== -1) {
    ss.getSheetByName(SHEET_NAMES.RULES).deleteRow(rules[idx]._row);
    rules.splice(idx, 1);
  }
  return { ok: true, dashboard: buildDashboardResponse(ss).dashboard };
}

function handleSaveRule(payload) {
  const ss = getSpreadsheet();
  const sheet = ss.getSheetByName(SHEET_NAMES.RULES);
  const id = String(payload.id || '').trim();
  const rawPattern = String(payload.pattern || '').trim();
  const categoria = String(payload.categoria || payload.category || '').trim();
  if (!rawPattern) throw new Error('Inserisci un pattern regex valido.');
  if (!categoria) throw new Error('Seleziona una categoria.');

  let compiledRe;
  try {
    compiledRe = new RegExp(rawPattern, 'i');
  } catch (err) {
    throw new Error('Pattern regex non valido: ' + (err && err.message ? err.message : String(err)));
  }

  const isInternalCat = (
    categoria === 'Versamento PAC' ||
    categoria === 'Giroconto Revolut' ||
    categoria === 'Giroconto Webank' ||
    categoria === 'Giroconto BBVA' ||
    categoria === 'Prelievo Contanti'
  );
  const tipoOverride = isInternalCat ? 'Giroconto' : '';
  const destOverride = categoria === 'Versamento PAC' ? 'PAC'
    : (categoria === 'Giroconto Revolut' ? 'Revolut'
    : (categoria === 'Giroconto Webank' ? 'Webank'
    : (categoria === 'Giroconto BBVA' ? 'BBVA'
    : (categoria === 'Prelievo Contanti' ? 'Contanti' : ''))));

  const rules = readRules(ss);
  const existing = id ? rules.find((r) => r.id === id) : null;
  let ruleId = id;
  if (existing) {
    sheet.getRange(existing._row, 2, 1, 4).setValues([[rawPattern, categoria, tipoOverride, destOverride]]);
    existing.pattern = rawPattern;
    existing.categoria = categoria;
    existing.tipoOverride = tipoOverride;
    existing.destOverride = destOverride;
    existing._re = compiledRe;
  } else {
    ruleId = 'M_' + Date.now();
    sheet.appendRow([ruleId, rawPattern, categoria, tipoOverride, destOverride, 'Manuale']);
    rules.push({
      _row: sheet.getLastRow(),
      _re: compiledRe,
      id: ruleId,
      pattern: rawPattern,
      categoria: categoria,
      tipoOverride: tipoOverride,
      destOverride: destOverride,
      origine: 'Manuale',
    });
  }

  let updatedCount = 0;
  if (payload.applyExisting) {
    const txSheet = ss.getSheetByName(SHEET_NAMES.TX);
    const allTx = readTransactions(ss);
    const modifiedRows = [];
    for (let i = 0; i < allTx.length; i++) {
      const tx = allTx[i];
      if (tx.Fonte_Categoria === 'Manuale') continue;
      if (compiledRe.test(tx.Descrizione) || compiledRe.test(tx.Dettaglio_Raw)) {
        applyCategoryChange(tx, categoria);
        modifiedRows.push(tx);
        updatedCount++;
      }
    }
    if (modifiedRows.length > 0) {
      batchWriteTxCategoryUpdates(txSheet, allTx, modifiedRows);
      if (_reqCache) _reqCache.txRaw = null;
    }
  }

  return {
    ok: true,
    id: ruleId,
    updatedCount: updatedCount,
    dashboard: buildDashboardResponse(ss).dashboard,
  };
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
  const salaryTx = allTx
    .filter((t) => t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base' && t.Importo_Netto > 0)
    .sort((a, b) => cmpStrAsc(a.Data, b.Data));
  if (salaryTx.length === 0) {
    return { baseMonthly: 0, lastBaseSalary: 0, extraByHash: {}, totalBaseByHash: {} };
  }
  const amounts = salaryTx.map((t) => t.Importo_Netto);
  const med = median(amounts);
  const threshold = med * 1.25;
  const ordinary = amounts.filter((a) => a <= threshold);
  const baseMonthly = ordinary.length > 0
    ? round2(ordinary.reduce((s, v) => s + v, 0) / ordinary.length)
    : round2(med);

  let lastBaseSalary = baseMonthly;
  for (let i = salaryTx.length - 1; i >= 0; i--) {
    const amt = Number(salaryTx[i].Importo_Netto) || 0;
    if (amt > 0 && amt <= baseMonthly * 1.25) {
      lastBaseSalary = round2(amt);
      break;
    }
  }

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
  return { baseMonthly: baseMonthly, lastBaseSalary: lastBaseSalary, extraByHash: extraByHash, totalBaseByHash: totalBaseByHash };
}

function buildIsoDayRange(startIso, endIso) {
  const startMs = parseIsoToUtcMs(startIso);
  const endMs = parseIsoToUtcMs(endIso);
  if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
    return { startMs: NaN, endMs: NaN, isoDays: [] };
  }
  const totalDays = Math.round((endMs - startMs) / 86400000) + 1;
  const isoDays = new Array(totalDays);
  for (let i = 0, ms = startMs; i < totalDays; i++, ms += 86400000) {
    isoDays[i] = msToIsoUtc(ms);
  }
  return { startMs: startMs, endMs: endMs, isoDays: isoDays };
}

function computeDailyValuesArray(accountTx, isoDays, isCumulativeCash, initialBal, alreadySorted) {
  const initNum = round2(initialBal || 0);
  const n = isoDays.length;
  if (n === 0) {
    return { values: [], avgBalance: (isCumulativeCash || initNum !== 0) ? initNum : 0 };
  }
  const sorted = alreadySorted ? accountTx : accountTx.slice().sort(cmpTxAsc);
  const startIso = isoDays[0];
  let ptr = 0;
  let currentBal = (isCumulativeCash || initNum !== 0) ? initNum : null;

  while (ptr < sorted.length && sorted[ptr].Data < startIso) {
    const t = sorted[ptr];
    if (isCumulativeCash) {
      currentBal = round2(currentBal + t._cashDelta);
    } else if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) {
      currentBal = t.Saldo_Dopo;
    } else {
      currentBal = round2((currentBal === null ? initNum : currentBal) + (Number(t.Importo_Netto) || 0));
    }
    ptr++;
  }

  const values = new Array(n);
  let sumBal = 0;
  let countDays = 0;
  for (let i = 0; i < n; i++) {
    const iso = isoDays[i];
    while (ptr < sorted.length && sorted[ptr].Data === iso) {
      const t = sorted[ptr];
      if (isCumulativeCash) {
        currentBal = round2(currentBal + t._cashDelta);
      } else if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) {
        currentBal = t.Saldo_Dopo;
      } else {
        currentBal = round2((currentBal === null ? initNum : currentBal) + (Number(t.Importo_Netto) || 0));
      }
      ptr++;
    }
    values[i] = currentBal;
    if (currentBal !== null) {
      sumBal += currentBal;
      countDays++;
    }
  }
  return {
    values: values,
    avgBalance: countDays > 0 ? round2(sumBal / countDays) : 0,
  };
}

function avgDailyValuesSlice(values, startIdx) {
  let sum = 0;
  let count = 0;
  for (let i = startIdx; i < values.length; i++) {
    const v = values[i];
    if (v !== null) {
      sum += v;
      count++;
    }
  }
  return count > 0 ? round2(sum / count) : 0;
}

function computeCanonicalPacTransfers(sortedAll) {
  const trEvents = [];
  const trMs = [];
  const bbvaPacEvents = [];

  for (let i = 0; i < sortedAll.length; i++) {
    const t = sortedAll[i];
    if (t.Conto === 'PAC' && t.Tipo === 'Versamento_PAC') {
      trEvents.push({
        ID_Hash: t.ID_Hash,
        Data: t.Data,
        Timestamp: t.Timestamp,
        amount: round2(t.Importo_Netto),
        source: 'TR',
      });
      trMs.push(parseIsoToUtcMs(t.Data));
    } else if (t.Conto !== 'PAC' && t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'PAC') {
      bbvaPacEvents.push({
        ID_Hash: t.ID_Hash,
        Data: t.Data,
        Timestamp: t.Timestamp,
        amount: round2(Math.abs(t.Importo_Netto)),
        source: t.Conto,
      });
    }
  }

  const usedTr = {};
  const pairedBbvaHashes = {};
  const unmatchedBbva = [];

  for (let bi = 0; bi < bbvaPacEvents.length; bi++) {
    const b = bbvaPacEvents[bi];
    const bMs = parseIsoToUtcMs(b.Data);
    let bestIdx = -1;
    let bestDelta = 999;
    for (let i = 0; i < trEvents.length; i++) {
      if (usedTr[i] || trEvents[i].amount <= 0) continue;
      if (Math.abs(trEvents[i].amount - b.amount) >= 0.02) continue;
      const deltaDays = Math.round((trMs[i] - bMs) / 86400000);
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
  }

  const canonicalEvents = trEvents.concat(unmatchedBbva).sort(cmpTxAsc);
  return { canonicalEvents: canonicalEvents, pairedBbvaHashes: pairedBbvaHashes };
}

function detectRecurringPatterns(sortedAll) {
  const groups = {};
  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    const key = normalizeDesc(t.Descrizione);
    if (!key) return;
    if (!groups[key]) groups[key] = [];
    groups[key].push(t);
  });

  const recurringKeySet = {};
  const patterns = [];
  const lastGlobalDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  Object.keys(groups).forEach((key) => {
    const items = groups[key]; // already chronologically sorted via sortedAll
    const byMonth = {};
    items.forEach((x) => {
      const ym = x.Data.slice(0, 7);
      if (!byMonth[ym]) byMonth[ym] = { sum: 0, maxTx: x };
      const amt = Math.abs(x.Importo_Netto);
      byMonth[ym].sum = round2(byMonth[ym].sum + amt);
      if (amt >= Math.abs(byMonth[ym].maxTx.Importo_Netto)) byMonth[ym].maxTx = x;
    });
    const monthsKeys = Object.keys(byMonth).sort();
    const monthsCount = monthsKeys.length;
    const monthlyAmounts = monthsKeys.map((ym) => byMonth[ym].sum);
    const med = median(monthlyAmounts);
    if (med <= 0) return;

    const minM = Math.min.apply(null, monthlyAmounts);
    const maxM = Math.max.apply(null, monthlyAmounts);
    const withinBandMonths = monthlyAmounts.filter((a) => a >= med * 0.55 && a <= med * 1.85).length;
    const varianceOk = (minM > 0 && (maxM / minM) <= 2.2) || withinBandMonths >= 3;
    const tightLargeRecurring = monthsCount >= 2 && med >= 300 && minM > 0 && (maxM / minM) <= 1.25;
    const annualSpanDays = monthsCount >= 2
      ? Math.round((parseIsoToUtcMs(byMonth[monthsKeys[monthsKeys.length - 1]].maxTx.Data) - parseIsoToUtcMs(byMonth[monthsKeys[0]].maxTx.Data)) / 86400000) / (monthsCount - 1)
      : 0;
    const annualRecurring = monthsCount >= 2 && annualSpanDays >= 300 && annualSpanDays <= 420 && med >= 40 && minM > 0 && (maxM / minM) <= 1.35;

    if (!((monthsCount >= 3 && varianceOk) || tightLargeRecurring || annualRecurring)) return;

    recurringKeySet[key] = true;

    const distinctDates = monthsKeys.map((ym) => byMonth[ym].maxTx.Data).sort();
    let totalDays = 0;
    let intervals = 0;
    for (let i = 1; i < distinctDates.length; i++) {
      const d = Math.round((parseIsoToUtcMs(distinctDates[i]) - parseIsoToUtcMs(distinctDates[i - 1])) / 86400000);
      if (d >= 10) {
        totalDays += d;
        intervals++;
      }
    }
    const avgIntervalDays = intervals > 0 ? Math.round(totalDays / intervals) : 30;
    let ricorrenza = 'mensile';
    let stepMonths = 1;
    if (avgIntervalDays >= 300 && avgIntervalDays <= 420) {
      ricorrenza = 'annuale';
      stepMonths = 12;
    } else if (avgIntervalDays >= 43 && avgIntervalDays <= 80) {
      ricorrenza = 'bimestrale';
      stepMonths = 2;
    } else if (avgIntervalDays < 20) {
      return;
    }

    const latest = byMonth[monthsKeys[monthsKeys.length - 1]].maxTx;
    let nextDate = addMonthsIso(latest.Data, stepMonths);
    let guard = 0;
    while (nextDate <= lastGlobalDate && guard < 24) {
      nextDate = addMonthsIso(nextDate, stepMonths);
      guard++;
    }

    const accCounts = {};
    items.forEach((x) => { accCounts[x.Conto] = (accCounts[x.Conto] || 0) + 1; });
    const topAccount = Object.keys(accCounts).sort((a, b) => accCounts[b] - accCounts[a])[0] || latest.Conto;

    if (med < 15 && (latest.Categoria === 'Bar & Caffè' || latest.Categoria === 'Ristoranti & Delivery')) return;

    const lastAmount = round2(monthlyAmounts[monthlyAmounts.length - 1] || med);
    const prevAmounts = monthlyAmounts.slice(0, -1);
    const prevMedian = prevAmounts.length > 0 ? round2(median(prevAmounts)) : lastAmount;
    const priceDeltaEur = round2(lastAmount - prevMedian);
    const priceDeltaPct = prevMedian > 0 ? round2((priceDeltaEur / prevMedian) * 100) : 0;
    const hasPriceIncrease = prevAmounts.length >= 2 && priceDeltaPct >= 8 && priceDeltaEur >= 2;

    patterns.push({
      patternKey: key,
      titolo: latest.Descrizione,
      account: topAccount,
      category: latest.Categoria,
      rawMedianAmount: round2(med),
      lastAmount: lastAmount,
      prevMedian: prevMedian,
      priceDeltaEur: priceDeltaEur,
      priceDeltaPct: priceDeltaPct,
      hasPriceIncrease: hasPriceIncrease,
      medianAmount50: round2(med * (topAccount === 'Revolut' ? 0.5 : 1.0)),
      medianAmount100: round2(med),
      count: items.length,
      monthsCount: monthsCount,
      avgIntervalDays: avgIntervalDays,
      ricorrenza: ricorrenza,
      lastDate: latest.Data,
      nextDate: nextDate,
    });
  });

  patterns.sort((a, b) => b.rawMedianAmount - a.rawMedianAmount);
  return { recurringKeySet: recurringKeySet, patterns: patterns };
}

function parseJsonArrayConfigSafe(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  try {
    const parsed = JSON.parse(String(raw));
    return Array.isArray(parsed) ? parsed : [];
  } catch (e) {
    return [];
  }
}

function computeFixedExpensesSummary(recurringPatterns, configMap, weights, monthlyIncomeRef) {
  const excludedList = parseJsonArrayConfigSafe(configMap && configMap.spese_fisse_escluse)
    .map((k) => normalizeDesc(k))
    .filter(Boolean);
  const excludedSet = {};
  excludedList.forEach((k) => { excludedSet[k] = true; });

  const manualList = parseJsonArrayConfigSafe(configMap && configMap.spese_fisse_manuali);
  const coupleOnly = isCoupleOnlyWeights(weights);
  const items = [];
  let autoCount = 0;
  let manualCount = 0;
  let priceIncreaseCount = 0;

  function toMonthlyEq(amt, ric) {
    const r = String(ric || 'mensile').toLowerCase();
    if (r === 'annuale') return round2(amt / 12);
    if (r === 'bimestrale') return round2(amt / 2);
    return round2(amt);
  }

  (recurringPatterns || []).forEach((p) => {
    const pk = normalizeDesc(p.patternKey || p.titolo);
    if (!pk || excludedSet[pk]) return;
    const factor = getAccountWeight(p.account, weights);
    if (factor <= 0) return;
    const rawAmt = Number(p.lastAmount) > 0 ? Number(p.lastAmount) : Number(p.rawMedianAmount || 0);
    const scaledAmt = round2(rawAmt * factor);
    if (scaledAmt <= 0) return;
    const monthlyAmount = toMonthlyEq(scaledAmt, p.ricorrenza);
    const prevScaled = round2((Number(p.prevMedian) || rawAmt) * factor);
    const deltaEurScaled = round2((Number(p.priceDeltaEur) || 0) * factor);
    const hasInc = Boolean(p.hasPriceIncrease);
    if (hasInc) priceIncreaseCount++;
    autoCount++;
    items.push({
      id: 'auto:' + pk,
      patternKey: pk,
      titolo: p.titolo,
      account: p.account,
      category: p.category || 'Altro',
      ricorrenza: p.ricorrenza || 'mensile',
      amount: scaledAmt,
      monthlyAmount: monthlyAmount,
      annualAmount: round2(monthlyAmount * 12),
      source: 'auto',
      scope: p.account === 'Revolut' ? 'couple' : 'personal',
      lastDate: p.lastDate || '',
      nextDate: p.nextDate || '',
      monthsCount: p.monthsCount || 0,
      hasPriceIncrease: hasInc,
      priceDeltaPct: hasInc ? round2(p.priceDeltaPct || 0) : 0,
      priceDeltaEur: hasInc ? deltaEurScaled : 0,
      prevAmount: prevScaled,
    });
  });

  manualList.forEach((m) => {
    if (!m || typeof m !== 'object') return;
    const scope = String(m.scope || 'personal').toLowerCase() === 'couple' ? 'couple' : 'personal';
    let factor = 0;
    if (scope === 'couple') {
      factor = Number(weights.Revolut) || 0;
    } else if (!coupleOnly) {
      factor = 1;
    }
    if (factor <= 0) return;
    const baseAmt = round2(Math.abs(parseNumberEU(m.importo || m.amount || 0)));
    if (baseAmt <= 0) return;
    const scaledAmt = round2(baseAmt * factor);
    const ric = String(m.ricorrenza || 'mensile').toLowerCase();
    const monthlyAmount = toMonthlyEq(scaledAmt, ric);
    manualCount++;
    items.push({
      id: String(m.id || ('mf_' + Math.random().toString(36).slice(2, 9))),
      patternKey: '',
      titolo: String(m.titolo || 'Spesa fissa').trim(),
      account: scope === 'couple' ? 'Revolut' : 'Webank',
      category: String(m.categoria || m.category || 'Casa'),
      ricorrenza: (ric === 'annuale' || ric === 'bimestrale') ? ric : 'mensile',
      amount: scaledAmt,
      rawAmount: baseAmt,
      monthlyAmount: monthlyAmount,
      annualAmount: round2(monthlyAmount * 12),
      source: 'manual',
      scope: scope,
      note: String(m.note || ''),
      lastDate: '',
      nextDate: '',
      monthsCount: 0,
      hasPriceIncrease: false,
      priceDeltaPct: 0,
      priceDeltaEur: 0,
      prevAmount: scaledAmt,
    });
  });

  items.sort((a, b) => (b.monthlyAmount - a.monthlyAmount) || String(a.titolo).localeCompare(String(b.titolo)));

  const totalMonthly = round2(items.reduce((s, it) => s + it.monthlyAmount, 0));
  const totalAnnual = round2(totalMonthly * 12);
  const incRef = round2(Math.max(0, Number(monthlyIncomeRef) || 0));
  const commitRatioPct = incRef > 0 ? round2((totalMonthly / incRef) * 100) : 0;
  const freeMonthlyIncome = round2(Math.max(0, incRef - totalMonthly));

  return {
    totalMonthly: totalMonthly,
    totalAnnual: totalAnnual,
    monthlyIncomeRef: incRef,
    commitRatioPct: commitRatioPct,
    freeMonthlyIncome: freeMonthlyIncome,
    priceIncreaseCount: priceIncreaseCount,
    autoCount: autoCount,
    manualCount: manualCount,
    excludedCount: excludedList.length,
    items: items,
  };
}

function computeYoyAndTtmComparison(sortedAll, lastDate, weights, refundMatching) {
  const coupleOnly = isCoupleOnlyWeights(weights);
  const refDate = String(lastDate || todayIso()).slice(0, 10);
  const curYm = refDate.slice(0, 7);
  const curDay = Number(refDate.slice(8, 10)) || 1;
  const includeCurrent = curDay >= 25;

  const byMonth = {};
  sortedAll.forEach((t) => {
    const ym = String(t.Data || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    if (!includeCurrent && ym >= curYm) return;
    if (ym > curYm) return;
    const factor = getAccountWeight(t.Conto, weights);
    if (!byMonth[ym]) byMonth[ym] = { expenses: 0, refunds: 0, income: 0 };

    if (t.Tipo === 'Entrata_Partner') {
      if (weights.Revolut >= 1) byMonth[ym].income = round2(byMonth[ym].income + Math.max(0, t.Importo_Netto));
      return;
    }
    if (t.Tipo === 'Giroconto_In') {
      if (coupleOnly && t.Conto === 'Revolut' && t.Importo_Netto > 0) {
        byMonth[ym].income = round2(byMonth[ym].income + Math.abs(t.Importo_Netto));
      }
      return;
    }
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti' && t.Costo > 0 && factor > 0) {
      byMonth[ym].expenses = round2(byMonth[ym].expenses + round2(t.Costo * factor));
      return;
    }
    if (factor <= 0) return;

    if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
      if (refundMatching && refundMatching.verifiedRefundIdSet && refundMatching.verifiedRefundIdSet[t.ID_Hash]) return;
      byMonth[ym].refunds = round2(byMonth[ym].refunds + round2(Math.abs(t.Importo_Netto) * factor));
      return;
    }
    if (t.Tipo === 'Entrata') {
      byMonth[ym].income = round2(byMonth[ym].income + round2(Math.max(0, t.Importo_Netto) * factor));
      return;
    }
    if (t.Tipo === 'Uscita') {
      const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
      if (!eff.fullyRefunded && eff.amount > 0) {
        byMonth[ym].expenses = round2(byMonth[ym].expenses + eff.amount);
      }
    }
  });

  const months = Object.keys(byMonth).sort();
  const monthsAvailable = months.length;

  let ttm = null;
  if (monthsAvailable >= 24) {
    const recent12 = months.slice(-12);
    const prior12 = months.slice(-24, -12);
    const sumPeriod = (arr) => {
      let exp = 0;
      let inc = 0;
      arr.forEach((ym) => {
        const m = byMonth[ym];
        exp = round2(exp + Math.max(0, m.expenses - m.refunds));
        inc = round2(inc + m.income);
      });
      return { expenses: exp, income: inc };
    };
    const cur = sumPeriod(recent12);
    const prev = sumPeriod(prior12);
    const expPct = prev.expenses > 0 ? round2(((cur.expenses - prev.expenses) / prev.expenses) * 100) : 0;
    const incPct = prev.income > 0 ? round2(((cur.income - prev.income) / prev.income) * 100) : 0;
    ttm = {
      currentRange: recent12[0] + ' → ' + recent12[recent12.length - 1],
      priorRange: prior12[0] + ' → ' + prior12[prior12.length - 1],
      currentExpenses: cur.expenses,
      priorExpenses: prev.expenses,
      expensesDeltaPct: expPct,
      currentIncome: cur.income,
      priorIncome: prev.income,
      incomeDeltaPct: incPct,
      lifestyleCreepPct: round2(expPct - incPct),
    };
  }

  let yoy = null;
  if (monthsAvailable >= 2) {
    const lastCompleteYm = months[months.length - 1];
    const latestYr = Number(lastCompleteYm.slice(0, 4));
    const prevYr = latestYr - 1;
    const curYrMonths = months.filter((ym) => ym.startsWith(String(latestYr) + '-'));
    const matchedPairs = curYrMonths.filter((ym) => Boolean(byMonth[String(prevYr) + ym.slice(4)]));
    if (matchedPairs.length >= 1) {
      let curExp = 0;
      let prevExp = 0;
      let curInc = 0;
      let prevInc = 0;
      matchedPairs.forEach((ym) => {
        const mc = byMonth[ym];
        const mp = byMonth[String(prevYr) + ym.slice(4)];
        curExp = round2(curExp + Math.max(0, mc.expenses - mc.refunds));
        prevExp = round2(prevExp + Math.max(0, mp.expenses - mp.refunds));
        curInc = round2(curInc + mc.income);
        prevInc = round2(prevInc + mp.income);
      });
      const expPct = prevExp > 0 ? round2(((curExp - prevExp) / prevExp) * 100) : 0;
      const incPct = prevInc > 0 ? round2(((curInc - prevInc) / prevInc) * 100) : 0;
      yoy = {
        currentYear: String(latestYr),
        priorYear: String(prevYr),
        monthsCompared: matchedPairs.length,
        currentExpenses: curExp,
        priorExpenses: prevExp,
        expensesDeltaPct: expPct,
        currentIncome: curInc,
        priorIncome: prevInc,
        incomeDeltaPct: incPct,
        lifestyleCreepPct: round2(expPct - incPct),
      };
    }
  }

  return {
    hasTtm: Boolean(ttm),
    hasYoy: Boolean(yoy),
    monthsAvailable: monthsAvailable,
    ttm: ttm,
    yoy: yoy,
  };
}

function computeAssetAllocation(silosBase, avgMonthlyExp, configMap) {
  const emergencyBalance = round2(Math.max(0, Number(silosBase.bbva) || 0));
  const investmentsBalance = round2(Math.max(0, Number(silosBase.pac) || 0));
  const webankCash = round2(Math.max(0, Number(silosBase.webank) || 0) + Math.max(0, Number(silosBase.contanti) || 0));
  const operationalBalance = round2(webankCash + Math.max(0, Number(silosBase.revolut50) || 0));
  const totalWealth = round2(emergencyBalance + investmentsBalance + operationalBalance);

  const operationalPct = totalWealth > 0 ? round2((operationalBalance / totalWealth) * 100) : 0;
  const emergencyPct = totalWealth > 0 ? round2((emergencyBalance / totalWealth) * 100) : 0;
  const investmentsPct = totalWealth > 0 ? round2(Math.max(0, 100 - operationalPct - emergencyPct)) : 0;

  const rawTargetM = Number(configMap && configMap.fondo_emergenza_mesi);
  const emergencyTargetMonths = (Number.isFinite(rawTargetM) && rawTargetM >= 1 && rawTargetM <= 24) ? Math.round(rawTargetM) : 6;
  const monthlyExp = round2(Math.max(0, Number(avgMonthlyExp) || 0));
  const customTargetEur = round2(Number(configMap && configMap.fondo_emergenza_target_eur) || 0);
  const emergencyTargetIsCustom = customTargetEur > 0;
  const emergencyTargetEur = emergencyTargetIsCustom ? customTargetEur : round2(monthlyExp * emergencyTargetMonths);
  const rawTargetDate = String((configMap && configMap.fondo_emergenza_data_obiettivo) || '');
  const emergencyTargetDate = /^\d{4}-\d{2}-\d{2}$/.test(rawTargetDate) ? rawTargetDate : '';
  const emergencyCoverageMonths = monthlyExp > 0 ? round2(emergencyBalance / monthlyExp) : 0;
  const emergencyProgressPct = emergencyTargetEur > 0 ? round2(Math.min(100, (emergencyBalance / emergencyTargetEur) * 100)) : 0;
  const emergencyGapEur = round2(Math.max(0, emergencyTargetEur - emergencyBalance));

  const operationalBufferEur = round2(monthlyExp * 1.5);
  const operationalExcessEur = round2(Math.max(0, webankCash - operationalBufferEur));
  const suggestedToEmergencyEur = emergencyGapEur > 0 ? round2(Math.min(operationalExcessEur, emergencyGapEur)) : 0;
  const cashDragEur = emergencyGapEur <= 0
    ? round2(Math.max(0, (emergencyBalance - emergencyTargetEur) + operationalExcessEur))
    : 0;

  return {
    totalWealth: totalWealth,
    operationalBalance: operationalBalance,
    emergencyBalance: emergencyBalance,
    investmentsBalance: investmentsBalance,
    operationalPct: operationalPct,
    emergencyPct: emergencyPct,
    investmentsPct: investmentsPct,
    emergencyTargetMonths: emergencyTargetMonths,
    emergencyTargetEur: emergencyTargetEur,
    emergencyTargetIsCustom: emergencyTargetIsCustom,
    emergencyTargetDate: emergencyTargetDate,
    monthlyExpenses: monthlyExp,
    emergencyCoverageMonths: emergencyCoverageMonths,
    emergencyProgressPct: emergencyProgressPct,
    emergencyGapEur: emergencyGapEur,
    operationalBufferEur: operationalBufferEur,
    operationalExcessEur: operationalExcessEur,
    suggestedToEmergencyEur: suggestedToEmergencyEur,
    cashDragEur: cashDragEur,
  };
}

function computeCategoryTrendsAndMonthlyAlerts(sortedAll, lastDate, revFactorOrWeights, refundMatching) {
  const byMonthCat = {};
  const weights = (revFactorOrWeights && typeof revFactorOrWeights === 'object')
    ? revFactorOrWeights
    : (revFactorOrWeights < 0.75 ? DEFAULT_PERSONAL_WEIGHTS : DEFAULT_COUPLE_WEIGHTS);
  const earliestYm = sortedAll.length > 0 ? sortedAll[0].Data.slice(0, 7) : lastDate.slice(0, 7);
  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    const w = getAccountWeight(t.Conto, weights);
    if (w <= 0) return;
    const eff = refundMatching
      ? getEffectiveExpenseAmount(t, weights, refundMatching)
      : { amount: round2(Math.abs(t.Importo_Netto) * w), fullyRefunded: false };
    if (eff.fullyRefunded) return;
    const ym = t.Data.slice(0, 7);
    const amt = eff.amount;
    if (!byMonthCat[ym]) byMonthCat[ym] = {};
    byMonthCat[ym][t.Categoria] = round2((byMonthCat[ym][t.Categoria] || 0) + amt);
  });

  const lastDay = Number(String(lastDate || '').slice(8, 10)) || 1;
  const lastCompleteMonth = lastDay >= 25
    ? lastDate.slice(0, 7)
    : addMonthsIso(lastDate.slice(0, 7) + '-01', -1).slice(0, 7);

  const months12 = [];
  let cur = lastCompleteMonth;
  for (let i = 0; i < 12; i++) {
    if (cur < earliestYm) break;
    months12.unshift(cur);
    cur = addMonthsIso(cur + '-01', -1).slice(0, 7);
  }
  const months6 = months12.slice(-6);

  const monthlyAlerts = [];
  if (months12.length >= 3) {
    const priorMonths = months12.slice(0, -1);
    const lastMap = byMonthCat[lastCompleteMonth] || {};
    const catSet = {};
    months12.forEach((ym) => {
      Object.keys(byMonthCat[ym] || {}).forEach((c) => { catSet[c] = true; });
    });
    Object.keys(catSet).forEach((cat) => {
      const lastVal = round2(lastMap[cat] || 0);
      const priorSum = priorMonths.reduce((s, ym) => s + ((byMonthCat[ym] && byMonthCat[ym][cat]) || 0), 0);
      const priorAvg = round2(priorSum / priorMonths.length);
      if (priorAvg < 20 || Math.abs(lastVal - priorAvg) < 20) return;
      const deltaPct = round2(((lastVal - priorAvg) / priorAvg) * 100);
      if (deltaPct >= 25 || deltaPct <= -25) {
        const direction = deltaPct > 0 ? 'up' : 'down';
        const severity = direction === 'up' ? (deltaPct >= 50 ? 'high' : 'medium') : 'low';
        monthlyAlerts.push({
          category: cat,
          direction: direction,
          severity: severity,
          lastMonth: lastCompleteMonth,
          lastAmount: lastVal,
          avgAmount: priorAvg,
          deltaPct: deltaPct,
          message: `${cat}: ${deltaPct > 0 ? '+' : ''}${Math.round(deltaPct)}% nel mese ${lastCompleteMonth} (${lastVal.toFixed(0)}€ vs ${priorAvg.toFixed(0)}€/mese)`,
        });
      }
    });
    monthlyAlerts.sort((a, b) => Math.abs(b.deltaPct) - Math.abs(a.deltaPct));
  }

  function analyzeWindow(monthsList, minMonths) {
    const n = monthsList.length;
    if (n < minMonths) return [];
    const half = Math.floor(n / 2);
    const catSet = {};
    monthsList.forEach((ym) => {
      Object.keys(byMonthCat[ym] || {}).forEach((c) => { catSet[c] = true; });
    });
    const out = [];
    const xMean = (n - 1) / 2;
    let denom = 0;
    for (let i = 0; i < n; i++) denom += (i - xMean) * (i - xMean);

    Object.keys(catSet).forEach((cat) => {
      const vals = monthsList.map((ym) => round2((byMonthCat[ym] && byMonthCat[ym][cat]) || 0));
      const overallAvg = vals.reduce((s, v) => s + v, 0) / n;
      if (overallAvg < 15) return;
      const firstHalf = vals.slice(0, half);
      const secondHalf = vals.slice(half);
      const firstHalfAvg = firstHalf.reduce((s, v) => s + v, 0) / Math.max(1, firstHalf.length);
      const secondHalfAvg = secondHalf.reduce((s, v) => s + v, 0) / Math.max(1, secondHalf.length);
      if (Math.abs(secondHalfAvg - firstHalfAvg) < 15) return;

      let numer = 0;
      for (let i = 0; i < n; i++) numer += (i - xMean) * (vals[i] - overallAvg);
      const slope = denom > 0 ? (numer / denom) : 0;
      const deltaPct = firstHalfAvg > 0
        ? round2(((secondHalfAvg - firstHalfAvg) / firstHalfAvg) * 100)
        : (secondHalfAvg > 0 ? 100 : 0);

      let direction = '';
      if (deltaPct >= 18 && slope > 0) direction = 'up';
      else if (deltaPct <= -18 && slope < 0) direction = 'down';
      if (!direction) return;

      out.push({
        category: cat,
        direction: direction,
        deltaPct: deltaPct,
        firstHalfAvg: round2(firstHalfAvg),
        secondHalfAvg: round2(secondHalfAvg),
        overallAvg: round2(overallAvg),
        slopePerMonth: round2(slope),
        monthsAnalyzed: n,
        message: `${cat}: ${direction === 'up' ? 'in aumento' : 'in calo'} (${deltaPct > 0 ? '+' : ''}${Math.round(deltaPct)}%, da ${Math.round(firstHalfAvg)}€ a ${Math.round(secondHalfAvg)}€/mese)`,
      });
    });
    out.sort((a, b) => Math.abs(b.deltaPct) - Math.abs(a.deltaPct));
    return out.slice(0, 8);
  }

  return {
    lastCompleteMonth: months12.length > 0 ? lastCompleteMonth : '',
    completeMonthsCount: months12.length,
    monthlyAlerts: monthlyAlerts.slice(0, 6),
    window6m: analyzeWindow(months6, 4),
    window12m: analyzeWindow(months12, 6),
  };
}

function computeCategoryFutureEstimates(sortedAll, lastDate, refundMatching) {
  const byMonthCat50 = {};
  const byMonthCat100 = {};
  const catMeta = {};
  const allMonthsSet = {};

  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    const cat = String(t.Categoria || 'Altro').trim();
    if (!cat || cat === 'Altro') return;
    const ym = String(t.Data || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const eff100 = refundMatching
      ? getEffectiveExpenseAmount(t, '100', refundMatching)
      : { amount: Math.abs(t.Importo_Netto), fullyRefunded: false };
    const eff50 = refundMatching
      ? getEffectiveExpenseAmount(t, '50', refundMatching)
      : { amount: Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? 0.5 : 1.0), fullyRefunded: false };
    if (eff100.fullyRefunded && eff50.fullyRefunded) return;
    allMonthsSet[ym] = true;
    if (!byMonthCat50[ym]) byMonthCat50[ym] = {};
    if (!byMonthCat100[ym]) byMonthCat100[ym] = {};
    byMonthCat50[ym][cat] = round2((byMonthCat50[ym][cat] || 0) + eff50.amount);
    byMonthCat100[ym][cat] = round2((byMonthCat100[ym][cat] || 0) + eff100.amount);
    if (!catMeta[cat]) {
      catMeta[cat] = { count: 0, lastDate: t.Data, accounts: {}, merchants: {} };
    }
    catMeta[cat].count++;
    if (t.Data > catMeta[cat].lastDate) catMeta[cat].lastDate = t.Data;
    catMeta[cat].accounts[t.Conto] = (catMeta[cat].accounts[t.Conto] || 0) + 1;
  });

  const lastDay = Number(String(lastDate || '').slice(8, 10)) || 1;
  const lastCompleteMonth = lastDay >= 25
    ? lastDate.slice(0, 7)
    : addMonthsIso(`${lastDate.slice(0, 7)}-01`, -1).slice(0, 7);

  const sortedAllMonths = Object.keys(allMonthsSet).sort();
  const earliestYm = sortedAllMonths.length > 0 ? sortedAllMonths[0] : lastCompleteMonth;
  let windowMonths = [];
  let cur = lastCompleteMonth;
  for (let i = 0; i < 6; i++) {
    if (cur < earliestYm) break;
    windowMonths.unshift(cur);
    cur = addMonthsIso(`${cur}-01`, -1).slice(0, 7);
  }
  if (windowMonths.length < 3) {
    windowMonths = sortedAllMonths.slice(-6);
  }
  if (windowMonths.length === 0) return [];

  const winSet = {};
  windowMonths.forEach((ym) => { winSet[ym] = true; });
  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    if (refundMatching && getEffectiveExpenseAmount(t, '100', refundMatching).fullyRefunded) return;
    const cat = String(t.Categoria || 'Altro').trim();
    if (!catMeta[cat] || !winSet[String(t.Data || '').slice(0, 7)]) return;
    const mName = String(t.Descrizione || '').trim().slice(0, 28);
    if (mName) {
      catMeta[cat].merchants[mName] = (catMeta[cat].merchants[mName] || 0) + 1;
    }
  });

  const nextMonthDate = addMonthsIso(`${String(lastDate || todayIso()).slice(0, 7)}-01`, 1);
  const minActiveMonths = windowMonths.length >= 4 ? 3 : Math.max(2, windowMonths.length - 1);
  const results = [];

  Object.keys(catMeta).forEach((cat) => {
    const vals50 = windowMonths.map((ym) => (byMonthCat50[ym] && byMonthCat50[ym][cat]) || 0);
    const vals100 = windowMonths.map((ym) => (byMonthCat100[ym] && byMonthCat100[ym][cat]) || 0);
    const monthsActive = vals100.filter((v) => v > 0).length;
    if (monthsActive < minActiveMonths) return;

    const med50 = round2(median(vals50));
    const med100 = round2(median(vals100));
    if (med100 < 15) return;

    const meta = catMeta[cat];
    const accKeys = Object.keys(meta.accounts).sort((a, b) => meta.accounts[b] - meta.accounts[a]);
    const topMerchants = Object.keys(meta.merchants)
      .sort((a, b) => meta.merchants[b] - meta.merchants[a])
      .slice(0, 3);

    results.push({
      patternKey: 'cat:' + normalizeDesc(cat),
      titolo: cat,
      isCategoryEstimate: true,
      account: accKeys.length === 1 ? accKeys[0] : 'Tutti',
      category: cat,
      rawMedianAmount: med100,
      medianAmount50: med50,
      medianAmount100: med100,
      count: meta.count,
      monthsCount: monthsActive,
      windowMonths: windowMonths.length,
      topMerchants: topMerchants,
      ricorrenza: 'mensile',
      lastDate: meta.lastDate,
      nextDate: nextMonthDate,
    });
  });

  results.sort((a, b) => b.rawMedianAmount - a.rawMedianAmount);
  return results;
}

function parseJsonObjectConfig(raw) {
  try {
    const obj = JSON.parse(String(raw || '{}'));
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch (e) {
    return {};
  }
}

function isForfaitDec31Tx(tx, customIdsMap) {
  if (!tx || tx.Tipo !== 'Uscita' || !(Number(tx.Importo_Netto) < 0)) return false;
  if (customIdsMap && customIdsMap[tx.ID_Hash]) return true;
  const dateStr = String(tx.Data || '').slice(0, 10);
  if (dateStr.slice(-6) !== '-12-31') return false;
  const desc = String(tx.Descrizione || '');
  const isCashDec31 = tx.Conto === 'Contanti';
  const isKeywordMatch = /\b(forfait|allineamento|pregress|rettifica|stima\s*ann|chiusura\s*ann)\b/i.test(desc);
  return isCashDec31 || isKeywordMatch;
}

function applyForfaitAdjustment(sortedAll, configMap) {
  const rawMode = String((configMap && configMap.forfait_mode) || 'spread').toLowerCase();
  const mode = (rawMode === 'exclude' || rawMode === 'raw') ? rawMode : 'spread';
  const customIdsMap = {};
  try {
    const arr = JSON.parse(String((configMap && configMap.forfait_tx_ids) || '[]'));
    if (Array.isArray(arr)) arr.forEach((id) => { customIdsMap[id] = true; });
  } catch (e) {}

  const detectedItems = [];
  const adjusted = [];
  let totalAmount50 = 0;
  let totalAmount100 = 0;

  (sortedAll || []).forEach((t) => {
    if (!isForfaitDec31Tx(t, customIdsMap)) {
      adjusted.push(t);
      return;
    }
    const absAmt = Math.abs(Number(t.Importo_Netto) || 0);
    const amt50 = round2(absAmt * (t.Conto === 'Revolut' ? 0.5 : 1.0));
    const amt100 = round2(absAmt);
    totalAmount50 = round2(totalAmount50 + amt50);
    totalAmount100 = round2(totalAmount100 + amt100);
    detectedItems.push({
      id: t.ID_Hash,
      date: t.Data,
      desc: t.Descrizione,
      account: t.Conto,
      category: t.Categoria || 'Altro',
      amount50: amt50,
      amount100: amt100,
    });

    if (mode === 'raw') {
      adjusted.push(t);
    } else if (mode === 'spread') {
      const yr = String(t.Data || '').slice(0, 4);
      const sliceNet = round2(Number(t.Importo_Netto) / 12);
      const sliceGross = round2((Number(t.Importo_Lordo) || Number(t.Importo_Netto)) / 12);
      for (let m = 1; m <= 12; m++) {
        const mm = m < 10 ? ('0' + m) : String(m);
        const sliceDate = yr + '-' + mm + '-15';
        adjusted.push(Object.assign({}, t, {
          ID_Hash: t.ID_Hash + '__forfait_' + mm,
          Data: sliceDate,
          Timestamp: sliceDate + 'T12:00:00',
          Importo_Netto: sliceNet,
          Importo_Lordo: sliceGross,
          _isForfaitSlice: true,
        }));
      }
    }
  });

  if (mode === 'spread' && detectedItems.length > 0) {
    adjusted.sort(cmpTxAsc);
  }
  return {
    analyticsTx: adjusted,
    forfaitInfo: {
      mode: mode,
      count: detectedItems.length,
      totalAmount50: totalAmount50,
      totalAmount100: totalAmount100,
      items: detectedItems,
    },
  };
}

function computeCurrentMonthBudget(sortedAll, futureExpenses, categoryEstimates, lastDate, shareMode, activeOutCats, refundMatching, configMap, options) {
  const mode = String(shareMode) === '100' ? '100' : '50';
  const weights = normalizeAccountWeights(options && options.accountWeights, mode);
  const coupleOnly = isCoupleOnlyWeights(weights);
  const includePersonal = !coupleOnly;
  const isCustomWeights = !isDefaultPersonalWeights(weights) && !isDefaultCoupleWeights(weights);
  const refDate = String(lastDate || todayIso()).slice(0, 10);
  const ym = refDate.slice(0, 7);
  const yr = parseInt(ym.slice(0, 4), 10) || 2026;
  const mo = parseInt(ym.slice(5, 7), 10) || 1;
  const daysInMonth = new Date(Date.UTC(yr, mo, 0)).getUTCDate() || 30;
  const dayOfMonth = Math.max(1, Math.min(daysInMonth, parseInt(refDate.slice(8, 10), 10) || 1));
  const daysRemaining = Math.max(0, daysInMonth - dayOfMonth);
  const pacePct = round2((dayOfMonth / daysInMonth) * 100);

  const hasCfg = (k) => configMap && Object.prototype.hasOwnProperty.call(configMap, k) && String(configMap[k] || '').trim() !== '' && String(configMap[k] || '').trim() !== '{}';
  const customBudgets = isCustomWeights
    ? {}
    : (coupleOnly
      ? parseJsonObjectConfig(configMap && configMap.budget_mensili_custom_100)
      : parseJsonObjectConfig(hasCfg('budget_mensili_custom_50') ? configMap.budget_mensili_custom_50 : (configMap && configMap.budget_mensili_custom)));
  const estByCat = {};
  (categoryEstimates || []).forEach((e) => {
    const key = normalizeDesc(e.category || e.titolo);
    if (key) estByCat[key] = e;
  });

  const outCatNormSet = {};
  (activeOutCats || CATEGORIES_OUT).forEach((c) => { outCatNormSet[normalizeDesc(c)] = c; });

  const yrStr = String(yr);
  const yearMonthsMap = {};
  const yearTotalsByCat = {};
  const last12Start = addMonthsIso(ym + '-01', -12).slice(0, 7);
  const m12MonthsMap = {};
  const m12TotalsByCat = {};

  const spentByCat = {};
  let totalSpent = 0;
  (sortedAll || []).forEach((t) => {
    const w = getAccountWeight(t.Conto, weights);
    if (w <= 0) return;
    const txYm = String(t.Data || '').slice(0, 7);
    let amt = 0;
    let cat = 'Altro';
    if (t.Tipo === 'Uscita') {
      const eff = refundMatching
        ? getEffectiveExpenseAmount(t, weights, refundMatching)
        : { amount: round2(Math.abs(t.Importo_Netto) * w), fullyRefunded: false };
      if (eff.fullyRefunded) return;
      amt = eff.amount;
      cat = String(t.Categoria || 'Altro').trim() || 'Altro';
    } else if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti' && t.Costo > 0) {
      amt = round2(t.Costo * w);
      cat = 'Altro';
    } else {
      return;
    }
    if (amt <= 0) return;

    if (txYm === ym) {
      spentByCat[cat] = round2((spentByCat[cat] || 0) + amt);
      totalSpent = round2(totalSpent + amt);
    }
    // Esclude il mese corrente incompleto (txYm < ym) per non abbassare la media storica
    if (txYm.indexOf(yrStr) === 0 && txYm < ym) {
      yearMonthsMap[txYm] = true;
      yearTotalsByCat[cat] = round2((yearTotalsByCat[cat] || 0) + amt);
    }
    if (txYm >= last12Start && txYm < ym) {
      m12MonthsMap[txYm] = true;
      m12TotalsByCat[cat] = round2((m12TotalsByCat[cat] || 0) + amt);
    }
  });

  const yearMonthsCount = Object.keys(yearMonthsMap).length;
  const m12MonthsCount = Object.keys(m12MonthsMap).length;
  const useYearBasis = yearMonthsCount >= 2;
  const hasCompletedHistory = useYearBasis || m12MonthsCount >= 1;
  const basisMonths = hasCompletedHistory ? Math.max(1, useYearBasis ? yearMonthsCount : m12MonthsCount) : 1;
  const basisTotals = useYearBasis ? yearTotalsByCat : (m12MonthsCount >= 1 ? m12TotalsByCat : spentByCat);
  const proposedByCat = {};
  (activeOutCats || CATEGORIES_OUT).forEach((c) => {
    const avg = round2((basisTotals[c] || 0) / basisMonths);
    if (avg >= 10) proposedByCat[c] = avg;
  });
  Object.keys(basisTotals).forEach((c) => {
    if (!proposedByCat[c]) {
      const avg = round2((basisTotals[c] || 0) / basisMonths);
      if (avg >= 10) proposedByCat[c] = avg;
    }
  });

  const budgetByCat = {};
  Object.keys(proposedByCat).forEach((cat) => {
    budgetByCat[cat] = {
      budget: proposedByCat[cat],
      proposedBudget: proposedByCat[cat],
      source: 'avg_year',
      isFallback: true,
    };
  });

  if (!isCustomWeights) {
    (futureExpenses || []).forEach((f) => {
      if (f.attiva === false || f.stato === 'Avvenuta' || f.stato === 'Scartata') return;
      const fConto = String(f.conto || f.contoPrevisto || '').trim();
      if (coupleOnly && fConto !== 'Revolut') return;
      if (fConto && getAccountWeight(fConto, weights) <= 0) return;
      if (normalizeRecurrence(f.ricorrenza) !== 'mensile') return;
      const pm = String(f.patternMatch || '').trim();
      const pmNorm = normalizeDesc(pm);
      const titoloNorm = normalizeDesc(f.titolo || '');
      const isCatOrigin = f.origine === 'Stima_Categoria' || pmNorm.indexOf('cat:') === 0;
      const isCatTitle = Boolean(outCatNormSet[titoloNorm]);
      if (!isCatOrigin && !isCatTitle) return;

      const rawCatKey = pmNorm.indexOf('cat:') === 0 ? pmNorm.slice(4).trim() : titoloNorm;
      const catLabel = outCatNormSet[rawCatKey] || outCatNormSet[titoloNorm] || String(f.titolo || '').trim();
      if (!catLabel) return;
      if (coupleOnly && !proposedByCat[catLabel] && fConto !== 'Revolut') return;

      const rawAmt = round2(Math.abs(Number(f.importo) || 0));
      if (rawAmt <= 0) return;

      let scaledBudget = rawAmt;
      const est = estByCat[normalizeDesc(catLabel)];
      if (!coupleOnly && est && est.medianAmount50 > 0 && est.medianAmount100 > est.medianAmount50 * 1.15) {
        const savedAs100 = Math.abs(rawAmt - est.medianAmount100) < Math.abs(rawAmt - est.medianAmount50);
        if (weights.Revolut === 0.5 && savedAs100) {
          scaledBudget = round2(rawAmt * (est.medianAmount50 / est.medianAmount100));
        }
      }

      budgetByCat[catLabel] = {
        budget: scaledBudget,
        proposedBudget: proposedByCat[catLabel] || scaledBudget,
        source: 'confirmed',
        isFallback: false,
      };
    });
  }

  Object.keys(customBudgets).forEach((rawCat) => {
    const val = round2(Number(customBudgets[rawCat]));
    if (!isFinite(val) || val < 0) return;
    const catLabel = outCatNormSet[normalizeDesc(rawCat)] || rawCat;
    if (val === 0) {
      delete budgetByCat[catLabel];
      return;
    }
    budgetByCat[catLabel] = {
      budget: val,
      proposedBudget: proposedByCat[catLabel] || 0,
      source: 'custom',
      isFallback: false,
    };
  });

  let totalBudget = 0;
  let totalBudgetedSpent = 0;
  const items = [];
  Object.keys(budgetByCat).forEach((cat) => {
    const entry = budgetByCat[cat];
    const budget = round2(entry.budget);
    const spent = round2(spentByCat[cat] || 0);
    const remaining = round2(budget - spent);
    const pct = budget > 0 ? round2((spent / budget) * 100) : 0;
    let status = 'ok';
    if (pct >= 100) status = 'over';
    else if (pct >= Math.min(99, pacePct + 15) && spent >= 25) status = 'warn';
    totalBudget = round2(totalBudget + budget);
    totalBudgetedSpent = round2(totalBudgetedSpent + spent);
    items.push({
      category: cat,
      spent: spent,
      budget: budget,
      proposedBudget: round2(entry.proposedBudget || 0),
      source: entry.source || 'avg_year',
      remaining: remaining,
      pct: pct,
      status: status,
      isFallback: Boolean(entry.isFallback),
    });
  });

  items.sort((a, b) => (b.pct - a.pct) || (b.spent - a.spent));

  const monthlyAlerts = items
    .filter((it) => it.status === 'over' || it.status === 'warn')
    .sort((a, b) => {
      const sevA = a.status === 'over' ? 2 : 1;
      const sevB = b.status === 'over' ? 2 : 1;
      if (sevB !== sevA) return sevB - sevA;
      const excessA = Math.max(0, a.spent - a.budget);
      const excessB = Math.max(0, b.spent - b.budget);
      return (excessB - excessA) || (b.pct - a.pct);
    })
    .slice(0, 5)
    .map((it) => {
      const srcLbl = it.source === 'custom' ? 'Budget tuo' : (useYearBasis ? ('Media ' + yrStr) : 'Media 12M');
      return {
        category: it.category,
        severity: it.status === 'over' ? 'high' : 'medium',
        spent: it.spent,
        budget: it.budget,
        pct: it.pct,
        source: it.source,
        message: it.status === 'over'
          ? (it.category + ': superato budget mese (' + it.spent.toFixed(0) + '€ / ' + it.budget.toFixed(0) + '€ · ' + Math.round(it.pct) + '% · ' + srcLbl + ')')
          : (it.category + ': ritmo alto nel mese (' + it.spent.toFixed(0) + '€ / ' + it.budget.toFixed(0) + '€ · ' + Math.round(it.pct) + '% al giorno ' + dayOfMonth + ' · ' + srcLbl + ')'),
      };
    });

  const unbudgeted = [];
  let totalUnbudgetedSpent = 0;
  Object.keys(spentByCat).forEach((cat) => {
    if (budgetByCat[cat]) return;
    const spent = round2(spentByCat[cat] || 0);
    if (spent <= 0) return;
    totalUnbudgetedSpent = round2(totalUnbudgetedSpent + spent);
    unbudgeted.push({ category: cat, spent: spent });
  });
  unbudgeted.sort((a, b) => b.spent - a.spent);

  const remaining = round2(totalBudget - totalBudgetedSpent);
  const dailyRecommended = daysRemaining > 0 ? round2(Math.max(0, remaining) / daysRemaining) : 0;
  const overallPct = totalBudget > 0 ? round2((totalBudgetedSpent / totalBudget) * 100) : 0;
  const usingEstimatesFallback = items.length > 0 && items.every((it) => it.source === 'avg_year');

  // Proiezione realistica di fine mese (separa spese fisse/ricorrenti da variabili)
  const recInfo = (options && options.recurringInfo) || { recurringKeySet: {}, patterns: [] };
  const recKeySet = recInfo.recurringKeySet || {};
  const recPatterns = Array.isArray(recInfo.patterns) ? recInfo.patterns : [];
  let fixedSpentThisMonth = 0;
  const seenRecKeysThisMonth = {};
  sortedAll.forEach((t) => {
    if (String(t.Data || '').slice(0, 7) !== ym) return;
    if (t.Tipo !== 'Uscita') return;
    const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
    if (eff.fullyRefunded || eff.amount <= 0) return;
    const nk = normalizeDesc(t.Descrizione);
    if (recKeySet[nk] || t.Categoria === 'Casa') {
      fixedSpentThisMonth = round2(fixedSpentThisMonth + eff.amount);
      if (nk) seenRecKeysThisMonth[nk] = true;
    }
  });
  const variableSpentThisMonth = round2(Math.max(0, totalSpent - fixedSpentThisMonth));
  let expectedRemainingFixed = 0;
  if (daysRemaining > 0) {
    recPatterns.forEach((p) => {
      if (p.ricorrenza !== 'mensile') return;
      const pk = normalizeDesc(p.patternKey || p.titolo);
      if (!pk || seenRecKeysThisMonth[pk]) return;
      const factor = getAccountWeight(p.account, weights);
      if (factor <= 0) return;
      const amt = round2((Number(p.lastAmount) || Number(p.rawMedianAmount) || 0) * factor);
      if (amt > 0) expectedRemainingFixed = round2(expectedRemainingFixed + amt);
    });
    const endOfMonthIso = ym + '-' + String(daysInMonth).padStart(2, '0');
    (futureExpenses || []).forEach((f) => {
      if (!f || !f.attiva || f.stato === 'Scartata' || f.origine === 'Stima_Categoria') return;
      if (f.dataPrevista <= refDate || f.dataPrevista > endOfMonthIso) return;
      const pk = normalizeDesc(f.patternMatch || f.titolo);
      if (pk && (seenRecKeysThisMonth[pk] || recKeySet[pk])) return;
      const acc = f.contoPrevisto || 'BBVA';
      const factor = getAccountWeight(acc, weights);
      if (factor <= 0) return;
      const amt = round2(Math.abs(Number(f.importo) || 0) * (acc === 'Revolut' ? factor : 1));
      if (amt > 0) expectedRemainingFixed = round2(expectedRemainingFixed + amt);
    });
  }
  const projectedVariableRemaining = daysRemaining > 0
    ? round2((variableSpentThisMonth / Math.max(1, dayOfMonth)) * daysRemaining)
    : 0;
  const projectedMonthEnd = round2(totalSpent + expectedRemainingFixed + projectedVariableRemaining);
  const projectedDeltaVsBudget = totalBudget > 0 ? round2(projectedMonthEnd - totalBudget) : 0;
  const projectedStatus = totalBudget > 0
    ? (projectedMonthEnd > totalBudget * 1.03 ? 'over' : (projectedMonthEnd >= totalBudget * 0.92 ? 'warn' : 'ok'))
    : 'ok';

  return {
    month: ym,
    referenceDate: refDate,
    dayOfMonth: dayOfMonth,
    daysInMonth: daysInMonth,
    daysRemaining: daysRemaining,
    pacePct: pacePct,
    includePersonal: includePersonal,
    coupleOnly: coupleOnly,
    basisLabel: useYearBasis ? ('Media ' + yrStr + ' (' + basisMonths + ' mesi)') : ('Media 12M (' + basisMonths + ' mesi)'),
    usingEstimatesFallback: usingEstimatesFallback,
    totalBudget: totalBudget,
    totalBudgetedSpent: totalBudgetedSpent,
    totalUnbudgetedSpent: totalUnbudgetedSpent,
    totalSpent: totalSpent,
    remaining: remaining,
    dailyRecommended: dailyRecommended,
    overallPct: overallPct,
    forecast: {
      spentSoFar: totalSpent,
      fixedSpentThisMonth: fixedSpentThisMonth,
      variableSpentThisMonth: variableSpentThisMonth,
      expectedRemainingFixed: expectedRemainingFixed,
      projectedVariableRemaining: projectedVariableRemaining,
      projectedMonthEnd: projectedMonthEnd,
      projectedDeltaVsBudget: projectedDeltaVsBudget,
      projectedStatus: projectedStatus,
    },
    items: items,
    monthlyAlerts: monthlyAlerts,
    unbudgeted: unbudgeted,
  };
}

function computeNetWorthHistory(sortedAll, pacCanonicalEvents, cashEvents, silosBase, pacInit, cashInit, earliestDate, lastDate, webankInit) {
  const startYm = String(earliestDate || todayIso()).slice(0, 7);
  const endYm = String(lastDate || todayIso()).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startYm) || !/^\d{4}-\d{2}$/.test(endYm)) return [];

  const bbvaAll = sortedAll.filter((t) => t.Conto === 'BBVA');
  const webankAll = sortedAll.filter((t) => t.Conto === 'Webank');
  const revByDay = sortedAll.filter((t) => t.Conto === 'Revolut' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined);
  const cashSorted = (cashEvents || []).slice().sort((a, b) => String(a.Data).localeCompare(String(b.Data)));
  const pacSorted = (pacCanonicalEvents || []).slice().sort((a, b) => String(a.Data).localeCompare(String(b.Data)));

  const history = [];
  let bbvaIdx = 0;
  let webankIdx = 0;
  let revIdx = 0;
  let cashIdx = 0;
  let pacIdx = 0;
  let lastBbva = 0;
  let lastWebank = round2(webankInit || 0);
  let lastRev = 0;
  let cumCash = round2(cashInit || 0);
  let cumPac = round2(pacInit || 0);

  let curYm = startYm;
  let guard = 0;
  while (curYm <= endYm && guard < 240) {
    const isLast = curYm === endYm;
    const cutoff = isLast ? lastDate : lastDayOfMonthIso(curYm);

    while (bbvaIdx < bbvaAll.length && bbvaAll[bbvaIdx].Data <= cutoff) {
      const tb = bbvaAll[bbvaIdx];
      if (tb.Saldo_Dopo !== null && tb.Saldo_Dopo !== undefined) lastBbva = tb.Saldo_Dopo;
      else lastBbva = round2(lastBbva + (Number(tb.Importo_Netto) || 0));
      bbvaIdx++;
    }
    while (webankIdx < webankAll.length && webankAll[webankIdx].Data <= cutoff) {
      const tw = webankAll[webankIdx];
      if (tw.Saldo_Dopo !== null && tw.Saldo_Dopo !== undefined) lastWebank = tw.Saldo_Dopo;
      else lastWebank = round2(lastWebank + (Number(tw.Importo_Netto) || 0));
      webankIdx++;
    }
    while (revIdx < revByDay.length && revByDay[revIdx].Data <= cutoff) {
      lastRev = revByDay[revIdx].Saldo_Dopo;
      revIdx++;
    }
    while (cashIdx < cashSorted.length && cashSorted[cashIdx].Data <= cutoff) {
      cumCash = round2(cumCash + cashSorted[cashIdx]._cashDelta);
      cashIdx++;
    }
    while (pacIdx < pacSorted.length && pacSorted[pacIdx].Data <= cutoff) {
      cumPac = round2(cumPac + pacSorted[pacIdx].amount);
      pacIdx++;
    }

    const bbva = isLast ? silosBase.bbva : round2(lastBbva);
    const webank = isLast ? (silosBase.webank || 0) : round2(lastWebank);
    const rev100 = isLast ? silosBase.revolut100 : round2(lastRev);
    const cash = isLast ? silosBase.contanti : round2(cumCash);
    const pac = isLast ? silosBase.pac : round2(cumPac);
    const liquidity50 = round2(bbva + webank + rev100 * 0.5 + cash);
    const liquidity100 = round2(rev100);

    history.push({
      month: curYm,
      date: cutoff,
      bbva: bbva,
      webank: webank,
      rev100: rev100,
      cash: cash,
      pac: pac,
      liquidity50: liquidity50,
      liquidity100: liquidity100,
      netWorth50: round2(liquidity50 + pac),
      netWorth100: round2(liquidity100),
    });

    curYm = addMonthsIso(`${curYm}-01`, 1).slice(0, 7);
    guard++;
  }

  return history;
}

const REFUND_STOP_WORDS = {
  pagamento: true, rimborso: true, refund: true, acquisto: true, ordine: true,
  carta: true, pos: true, bonifico: true, spesa: true, online: true,
  com: true, srl: true, spa: true, the: true, per: true, del: true, con: true,
  reso: true, storno: true, accredito: true, transfer: true, from: true,
};

function refundMerchantTokensFromNorm(clean) {
  const raw = clean.split(/[^a-z0-9]+/);
  const seen = {};
  const out = [];
  for (let i = 0; i < raw.length; i++) {
    const w = raw[i];
    if (w.length >= 3 && !REFUND_STOP_WORDS[w] && !seen[w]) {
      seen[w] = true;
      out.push(w);
    }
  }
  return out;
}

function refundMerchantsMatchPre(aNorm, aTokens, bNorm, bTokenSet) {
  if (!aNorm || !bNorm) return { exact: false, shared: 0 };
  if (aNorm === bNorm) return { exact: true, shared: 2 };
  if (aNorm.length >= 4 && bNorm.length >= 4 && (aNorm.indexOf(bNorm) !== -1 || bNorm.indexOf(aNorm) !== -1)) {
    return { exact: false, shared: 2 };
  }
  let shared = 0;
  for (let i = 0; i < aTokens.length; i++) {
    if (bTokenSet[aTokens[i]]) shared++;
  }
  return { exact: false, shared: shared };
}

function getEffectiveExpenseAmount(tx, shareModeOrWeights, refundMatching) {
  const absRaw = round2(Math.abs(Number(tx.Importo_Netto) || 0));
  const factor = (shareModeOrWeights && typeof shareModeOrWeights === 'object')
    ? getAccountWeight(tx.Conto, shareModeOrWeights)
    : ((String(shareModeOrWeights) === '50' && tx.Conto === 'Revolut') ? 0.5 : 1.0);
  if (factor <= 0) {
    return { amount: 0, refundedAmt: 0, fullyRefunded: true, excludedByWeight: true };
  }
  const info = refundMatching && refundMatching.expenseRefundedMap
    ? refundMatching.expenseRefundedMap[tx.ID_Hash]
    : null;
  if (!info || info.totalRefunded <= 0) {
    return { amount: round2(absRaw * factor), refundedAmt: 0, fullyRefunded: false };
  }
  const scaledRefund = round2(info.sameAccountRefunded * factor + info.crossAccountRefunded);
  const remaining = Math.max(0, round2((absRaw - info.sameAccountRefunded) * factor - info.crossAccountRefunded));
  return {
    amount: remaining,
    refundedAmt: round2(Math.min(round2(absRaw * factor), scaledRefund)),
    fullyRefunded: remaining <= 0.01,
  };
}

function computeRefundMatching(sortedAll, refundLinks) {
  const linksByRefund = {};
  (refundLinks || []).forEach((lnk) => {
    if (lnk && lnk.refundId) {
      linksByRefund[String(lnk.refundId)] = lnk;
    }
  });

  const txById = {};
  const expenses = [];
  const refunds = [];
  const list = sortedAll || [];
  for (let i = 0; i < list.length; i++) {
    const t = list[i];
    txById[t.ID_Hash] = t;
    if (t.Tipo === 'Uscita' && t.Importo_Netto < 0) {
      expenses.push(t);
    } else if ((t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) && t.Importo_Netto > 0) {
      refunds.push(t);
    }
  }

  const expenseRefundedMap = {};
  const verifiedRefundIdSet = {};
  const verified = [];
  const ignored = [];
  const pending = [];

  function registerRefundAlloc(refTx, expTx, allocAmt) {
    if (!expTx || allocAmt <= 0) return;
    if (!expenseRefundedMap[expTx.ID_Hash]) {
      expenseRefundedMap[expTx.ID_Hash] = {
        totalRefunded: 0,
        sameAccountRefunded: 0,
        crossAccountRefunded: 0,
        refundIds: [],
      };
    }
    const rec = expenseRefundedMap[expTx.ID_Hash];
    const isSame = expTx.Conto === refTx.Conto;
    rec.totalRefunded = round2(rec.totalRefunded + allocAmt);
    if (isSame) rec.sameAccountRefunded = round2(rec.sameAccountRefunded + allocAmt);
    else rec.crossAccountRefunded = round2(rec.crossAccountRefunded + allocAmt);
    if (rec.refundIds.indexOf(refTx.ID_Hash) === -1) rec.refundIds.push(refTx.ID_Hash);
  }

  function getRemainingRaw(expTx) {
    const rec = expenseRefundedMap[expTx.ID_Hash];
    return Math.max(0, round2(Math.abs(expTx.Importo_Netto) - (rec ? rec.totalRefunded : 0)));
  }

  // Fase 1: decisioni esplicite dell'utente
  const undecidedRefunds = [];
  for (let i = 0; i < refunds.length; i++) {
    const r = refunds[i];
    const refAmt = round2(Math.abs(r.Importo_Netto));
    const lnk = linksByRefund[r.ID_Hash];
    if (lnk && lnk.status === 'ignored') {
      ignored.push({
        refundId: r.ID_Hash,
        date: r.Data,
        account: r.Conto,
        desc: r.Descrizione,
        amount: refAmt,
        status: 'ignored',
        autoVerified: false,
      });
      continue;
    }
    if (lnk && lnk.status === 'verified') {
      verifiedRefundIdSet[r.ID_Hash] = true;
      let remToAlloc = refAmt;
      const linkedExpenses = [];
      const eids = lnk.expenseIds || [];
      for (let j = 0; j < eids.length; j++) {
        const expTx = txById[String(eids[j])];
        if (!expTx || remToAlloc <= 0.009) continue;
        const avail = getRemainingRaw(expTx);
        const alloc = Math.min(remToAlloc, avail > 0 ? avail : Math.abs(expTx.Importo_Netto));
        registerRefundAlloc(r, expTx, round2(alloc));
        remToAlloc = round2(Math.max(0, remToAlloc - alloc));
        linkedExpenses.push({
          id: expTx.ID_Hash,
          date: expTx.Data,
          account: expTx.Conto,
          desc: expTx.Descrizione,
          category: expTx.Categoria,
          amount: round2(Math.abs(expTx.Importo_Netto)),
          allocated: round2(alloc),
        });
      }
      verified.push({
        refundId: r.ID_Hash,
        date: r.Data,
        account: r.Conto,
        desc: r.Descrizione,
        amount: refAmt,
        status: 'verified',
        autoVerified: false,
        expenses: linkedExpenses,
      });
      continue;
    }
    undecidedRefunds.push(r);
  }

  // Fase 2: matching automatico esatto + candidati ambigui (con pre-tokenizzazione e binary search)
  if (undecidedRefunds.length > 0 && expenses.length > 0) {
    const expMeta = new Array(expenses.length);
    for (let i = 0; i < expenses.length; i++) {
      const e = expenses[i];
      const norm = normalizeDesc(e.Descrizione || '');
      expMeta[i] = {
        e: e,
        date: e.Data,
        ms: parseIsoToUtcMs(e.Data),
        absAmt: round2(Math.abs(e.Importo_Netto)),
        norm: norm,
        tokens: refundMerchantTokensFromNorm(norm),
      };
    }

    const lowerBoundDate = (target) => {
      let lo = 0;
      let hi = expMeta.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (expMeta[mid].date < target) lo = mid + 1;
        else hi = mid;
      }
      return lo;
    };

    for (let ri = 0; ri < undecidedRefunds.length; ri++) {
      const r = undecidedRefunds[ri];
      const refAmt = round2(Math.abs(r.Importo_Netto));
      const rMs = parseIsoToUtcMs(r.Data);
      const minDate = addDaysIso(r.Data, -60);
      const maxDate = addDaysIso(r.Data, 7);
      const rNorm = normalizeDesc(r.Descrizione || '');
      const rTokens = refundMerchantTokensFromNorm(rNorm);
      const rTokenSet = {};
      for (let k = 0; k < rTokens.length; k++) rTokenSet[rTokens[k]] = true;

      const exactMatches = [];
      const scoredCandidates = [];

      const startIdx = lowerBoundDate(minDate);
      for (let ei = startIdx; ei < expMeta.length; ei++) {
        const em = expMeta[ei];
        if (em.date > maxDate) break;
        const e = em.e;
        const rem = getRemainingRaw(e);
        if (rem <= 0.01) continue;
        const sameAcc = e.Conto === r.Conto;
        const mInfo = refundMerchantsMatchPre(em.norm, em.tokens, rNorm, rTokenSet);
        const rawDiff = Math.abs(rem - refAmt);
        const dayDist = Math.round((rMs - em.ms) / 86400000);

        if (sameAcc && (mInfo.exact || mInfo.shared >= 1) && rawDiff <= 0.02) {
          exactMatches.push({ exp: e, dayDist: Math.abs(dayDist), exactDesc: mInfo.exact });
        }

        let score = 0;
        if (mInfo.exact) score += 60;
        else if (mInfo.shared >= 2) score += 45;
        else if (mInfo.shared >= 1) score += 32;
        if (rawDiff <= 0.05) score += 45;
        else if (rem >= refAmt && (mInfo.exact || mInfo.shared >= 1)) score += 20;
        if (sameAcc) score += 10;
        if (dayDist >= 0 && dayDist <= 30) score += 10;
        else if (dayDist >= -3 && dayDist <= 60) score += 4;

        if ((mInfo.exact || mInfo.shared >= 1 || rawDiff <= 0.05) && score >= 35) {
          scoredCandidates.push({
            id: e.ID_Hash,
            date: e.Data,
            account: e.Conto,
            desc: e.Descrizione,
            category: e.Categoria,
            amount: em.absAmt,
            remaining: rem,
            sameAccount: sameAcc,
            exactAmount: rawDiff <= 0.05,
            sameMerchant: mInfo.exact || mInfo.shared >= 1,
            score: score,
            dayDist: dayDist,
          });
        }
      }

      if (exactMatches.length === 1) {
        const winner = exactMatches[0].exp;
        const alloc = round2(Math.min(refAmt, getRemainingRaw(winner)));
        verifiedRefundIdSet[r.ID_Hash] = true;
        registerRefundAlloc(r, winner, alloc);
        verified.push({
          refundId: r.ID_Hash,
          date: r.Data,
          account: r.Conto,
          desc: r.Descrizione,
          amount: refAmt,
          status: 'verified',
          autoVerified: true,
          expenses: [{
            id: winner.ID_Hash,
            date: winner.Data,
            account: winner.Conto,
            desc: winner.Descrizione,
            category: winner.Categoria,
            amount: round2(Math.abs(winner.Importo_Netto)),
            allocated: alloc,
          }],
        });
        continue;
      }

      scoredCandidates.sort((a, b) => (b.score - a.score) || (Math.abs(a.dayDist) - Math.abs(b.dayDist)));
      const topCandidates = scoredCandidates.slice(0, 8);

      let suggestedIds = [];
      for (let i = 0; i < topCandidates.length && suggestedIds.length === 0; i++) {
        const aMs = parseIsoToUtcMs(topCandidates[i].date);
        for (let j = i + 1; j < topCandidates.length; j++) {
          const a = topCandidates[i];
          const b = topCandidates[j];
          if (!a.sameMerchant || !b.sameMerchant) continue;
          const dGap = Math.abs(aMs - parseIsoToUtcMs(b.date)) / 86400000;
          if (dGap <= 14 && Math.abs((a.remaining + b.remaining) - refAmt) <= 0.05) {
            suggestedIds = [a.id, b.id];
            break;
          }
        }
      }
      if (suggestedIds.length === 0 && topCandidates.length > 0 && topCandidates[0].exactAmount && topCandidates[0].sameMerchant) {
        suggestedIds = [topCandidates[0].id];
      }

      pending.push({
        refundId: r.ID_Hash,
        date: r.Data,
        account: r.Conto,
        desc: r.Descrizione,
        amount: refAmt,
        suggestedIds: suggestedIds,
        candidates: topCandidates,
      });
    }
  } else {
    for (let ri = 0; ri < undecidedRefunds.length; ri++) {
      const r = undecidedRefunds[ri];
      pending.push({
        refundId: r.ID_Hash,
        date: r.Data,
        account: r.Conto,
        desc: r.Descrizione,
        amount: round2(Math.abs(r.Importo_Netto)),
        suggestedIds: [],
        candidates: [],
      });
    }
  }

  let totalExcludedEur50 = 0;
  let totalExcludedEur100 = 0;
  Object.keys(expenseRefundedMap).forEach((eid) => {
    const expTx = txById[eid];
    if (!expTx) return;
    const e50 = getEffectiveExpenseAmount(expTx, '50', { expenseRefundedMap: expenseRefundedMap });
    const e100 = getEffectiveExpenseAmount(expTx, '100', { expenseRefundedMap: expenseRefundedMap });
    totalExcludedEur50 = round2(totalExcludedEur50 + e50.refundedAmt);
    totalExcludedEur100 = round2(totalExcludedEur100 + e100.refundedAmt);
  });
  verified.forEach((v) => {
    if (!v.expenses || v.expenses.length === 0) {
      const f50 = v.account === 'Revolut' ? 0.5 : 1.0;
      totalExcludedEur50 = round2(totalExcludedEur50 + (v.amount * f50));
      totalExcludedEur100 = round2(totalExcludedEur100 + v.amount);
    }
  });

  pending.sort((a, b) => cmpStrDesc(a.date, b.date));
  verified.sort((a, b) => cmpStrDesc(a.date, b.date));
  ignored.sort((a, b) => cmpStrDesc(a.date, b.date));

  return {
    expenseRefundedMap: expenseRefundedMap,
    verifiedRefundIdSet: verifiedRefundIdSet,
    pending: pending,
    verified: verified,
    ignored: ignored,
    totalExcludedEur50: totalExcludedEur50,
    totalExcludedEur100: totalExcludedEur100,
  };
}

function computeCurrentMonthCoupleBalance(sortedAll, lastDate, configMap) {
  const refDate = String(lastDate || todayIso()).slice(0, 10);
  const ym = refDate.slice(0, 7);
  const monthStart = ym + '-01';
  const nextYm = addMonthsIso(monthStart, 1).slice(0, 7);
  const overrides = parseJsonObjectConfig(configMap && configMap.couple_transfer_month_overrides);

  let userRevolutIn = 0;
  let userCount = 0;
  let partnerRevolutIn = 0;
  let partnerCount = 0;
  let otherCardIn = 0;
  let flowToRevolut = 0;
  const transfers = [];
  let deferredToNextCount = 0;
  let deferredToNextTotal = 0;

  (sortedAll || []).forEach((t) => {
    const rawYm = String(t.Data || '').slice(0, 7);
    const effYm = overrides[t.ID_Hash] || rawYm;
    const isDeferred = Boolean(overrides[t.ID_Hash] && overrides[t.ID_Hash] !== rawYm);
    const isCoupleTransfer = (
      (t.Tipo === 'Giroconto_In' && t.Conto === 'Revolut' && t.Importo_Netto > 0) ||
      (t.Tipo === 'Entrata_Partner' && t.Importo_Netto > 0) ||
      (t.Tipo === 'Giroconto' && t.Conto === 'BBVA' && t.Conto_Destinazione === 'Revolut')
    );

    if (isCoupleTransfer && (rawYm === ym || effYm === ym)) {
      const who = t.Tipo === 'Entrata_Partner' ? 'partner' : 'user';
      if (t.Tipo !== 'Giroconto') {
        transfers.push({
          id: t.ID_Hash,
          date: t.Data,
          desc: t.Descrizione,
          amount: round2(Math.abs(t.Importo_Netto)),
          who: who,
          rawMonth: rawYm,
          effectiveMonth: effYm,
          isDeferred: isDeferred,
        });
      }
      if (rawYm === ym && effYm !== ym) {
        deferredToNextCount++;
        deferredToNextTotal = round2(deferredToNextTotal + Math.abs(t.Importo_Netto));
      }
    }

    if (effYm !== ym) return;
    if (t.Tipo === 'Giroconto' && t.Conto === 'BBVA' && t.Conto_Destinazione === 'Revolut') {
      flowToRevolut = round2(flowToRevolut + Math.abs(t.Importo_Netto));
    } else if (t.Tipo === 'Giroconto_In' && t.Conto === 'Revolut' && t.Importo_Netto > 0) {
      userRevolutIn = round2(userRevolutIn + Math.abs(t.Importo_Netto));
      userCount++;
    } else if (t.Tipo === 'Entrata_Partner' && t.Importo_Netto > 0) {
      partnerRevolutIn = round2(partnerRevolutIn + Math.abs(t.Importo_Netto));
      partnerCount++;
    } else if (t.Tipo === 'Entrata_AltraCarta' && t.Importo_Netto > 0) {
      otherCardIn = round2(otherCardIn + Math.abs(t.Importo_Netto));
    }
  });

  const userTotal = userRevolutIn > 0 ? userRevolutIn : flowToRevolut;
  const partnerTotal = partnerRevolutIn;
  const combinedTotal = round2(userTotal + partnerTotal);
  const diff = round2(userTotal - partnerTotal);

  return {
    month: ym,
    nextMonth: nextYm,
    startDate: monthStart,
    endDate: refDate,
    userRevolutIn: userRevolutIn,
    userCount: userCount,
    partnerRevolutIn: partnerRevolutIn,
    partnerCount: partnerCount,
    otherCardIn: otherCardIn,
    userTotal: userTotal,
    partnerTotal: partnerTotal,
    combinedTotal: combinedTotal,
    userSharePct: combinedTotal > 0 ? round2((userTotal / combinedTotal) * 100) : 50,
    partnerSharePct: combinedTotal > 0 ? round2((partnerTotal / combinedTotal) * 100) : 50,
    diff: diff,
    equalizeDirect: round2(Math.abs(diff) / 2),
    source: userRevolutIn > 0 ? 'revolut' : 'bbva_fallback',
    transfers: transfers.sort((a, b) => b.date.localeCompare(a.date)),
    deferredToNextCount: deferredToNextCount,
    deferredToNextTotal: deferredToNextTotal,
  };
}

function computeCurrentYearCoupleBalance(sortedAll, lastDate, configMap) {
  const refDate = String(lastDate || todayIso()).slice(0, 10);
  const yr = refDate.slice(0, 4);
  const overrides = parseJsonObjectConfig(configMap && configMap.couple_transfer_month_overrides);

  let userRevolutIn = 0;
  let userCount = 0;
  let partnerRevolutIn = 0;
  let partnerCount = 0;
  let flowToRevolut = 0;

  (sortedAll || []).forEach((t) => {
    const rawYm = String(t.Data || '').slice(0, 7);
    const effYm = overrides[t.ID_Hash] || rawYm;
    if (String(effYm).slice(0, 4) !== yr) return;
    if (t.Tipo === 'Giroconto' && (t.Conto === 'BBVA' || t.Conto === 'Webank') && t.Conto_Destinazione === 'Revolut') {
      flowToRevolut = round2(flowToRevolut + Math.abs(t.Importo_Netto));
    } else if (t.Tipo === 'Giroconto_In' && t.Conto === 'Revolut' && t.Importo_Netto > 0) {
      userRevolutIn = round2(userRevolutIn + Math.abs(t.Importo_Netto));
      userCount++;
    } else if (t.Tipo === 'Entrata_Partner' && t.Importo_Netto > 0) {
      partnerRevolutIn = round2(partnerRevolutIn + Math.abs(t.Importo_Netto));
      partnerCount++;
    }
  });

  const userTotal = userRevolutIn > 0 ? userRevolutIn : flowToRevolut;
  const partnerTotal = partnerRevolutIn;
  const combinedTotal = round2(userTotal + partnerTotal);
  const diff = round2(userTotal - partnerTotal);

  return {
    year: yr,
    userTotal: userTotal,
    partnerTotal: partnerTotal,
    combinedTotal: combinedTotal,
    userCount: userCount,
    partnerCount: partnerCount,
    userSharePct: combinedTotal > 0 ? round2((userTotal / combinedTotal) * 100) : 50,
    partnerSharePct: combinedTotal > 0 ? round2((partnerTotal / combinedTotal) * 100) : 50,
    diff: diff,
    equalizeDirect: round2(Math.abs(diff) / 2),
  };
}

function computeDashboardPayload(allTx, configMap, futureExpenses, reports, rules, lastSyncStats, customWeights) {
  const rawCustomWeights = customWeights ? normalizeAccountWeights(customWeights, '50') : null;
  const hasCustomWeights = Boolean(
    rawCustomWeights
    && !isDefaultPersonalWeights(rawCustomWeights)
    && !isDefaultCoupleWeights(rawCustomWeights)
  );
  const pacInit = round2(parseNumberEU(configMap.pac_capitale_iniziale || 0));
  const cashInit = round2(parseNumberEU(configMap.contanti_iniziali || 0));
  const webankInit = round2(parseNumberEU(configMap.webank_iniziale || 0));
  const overrideBbva = configMap.override_saldo_bbva !== '' && configMap.override_saldo_bbva !== undefined
    ? round2(parseNumberEU(configMap.override_saldo_bbva))
    : null;
  const overrideWebank = configMap.override_saldo_webank !== '' && configMap.override_saldo_webank !== undefined
    ? round2(parseNumberEU(configMap.override_saldo_webank))
    : null;
  const overrideRev = configMap.override_saldo_revolut !== '' && configMap.override_saldo_revolut !== undefined
    ? round2(parseNumberEU(configMap.override_saldo_revolut))
    : null;

  const sortedAll = allTx.slice().sort(cmpTxAsc);
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  const refundLinks = getRefundLinks(configMap);
  const refundMatching = computeRefundMatching(sortedAll, refundLinks);

  // Deduplica automatica BBVA <-> Trade Republic (zero doppi conteggi)
  const pacCanonical = computeCanonicalPacTransfers(sortedAll);
  const pacContribTotal = round2(pacCanonical.canonicalEvents.reduce((s, e) => s + e.amount, 0));
  const recurringInfo = detectRecurringPatterns(sortedAll);

  // Saldi attuali dei 5 silos (BBVA/Webank con continuazione delta quando manca Saldo_Dopo)
  let bbvaTip = 0;
  let webankTip = round2(webankInit);
  let revTip = 0;
  const cashEvents = [];
  const yearsMap = {};

  sortedAll.forEach((t) => {
    if (t.Data && /^\d{4}/.test(t.Data)) yearsMap[t.Data.slice(0, 4)] = true;
    if (t.Conto === 'BBVA') {
      if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) bbvaTip = t.Saldo_Dopo;
      else bbvaTip = round2(bbvaTip + (Number(t.Importo_Netto) || 0));
    }
    if (t.Conto === 'Webank') {
      if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) webankTip = t.Saldo_Dopo;
      else webankTip = round2(webankTip + (Number(t.Importo_Netto) || 0));
    }
    if (t.Conto === 'Revolut') {
      if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) revTip = t.Saldo_Dopo;
      else if (String(t.ID_Hash || '').indexOf('push_') === 0) revTip = round2(revTip + (Number(t.Importo_Netto) || 0));
    }
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      // L'importo prelevato fisicamente in banconote è Importo_Lordo (al lordo di eventuali commissioni ATM)
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

  const savedCurrentReturnPct = round2(parseNumberEU(configMap.pac_rendimento_attuale_pct || 0));
  const pacUseCurrentReturn = String(configMap.pac_usa_rendimento_attuale || 'false').toLowerCase() === 'true';

  const availableYears = Object.keys(yearsMap).sort().reverse();
  const bbvaBalance = overrideBbva !== null ? overrideBbva : round2(bbvaTip);
  const webankBalance = overrideWebank !== null ? overrideWebank : round2(webankTip);
  const revFullBalance = overrideRev !== null ? overrideRev : round2(revTip);
  const pacContributed = round2(pacInit + pacContribTotal);
  const pacMarketValue = round2(pacContributed * (1 + savedCurrentReturnPct / 100));
  const pacGain = round2(pacMarketValue - pacContributed);
  const pacBalance = pacUseCurrentReturn ? pacMarketValue : pacContributed;
  const cashBalance = round2(cashInit + cashEvents.reduce((s, e) => s + e._cashDelta, 0));

  const silosBase = {
    bbva: bbvaBalance,
    webank: webankBalance,
    revolut100: revFullBalance,
    revolut50: round2(revFullBalance * 0.5),
    pac: pacBalance,
    pacContributed: pacContributed,
    pacMarketValue: pacMarketValue,
    pacGain: pacGain,
    pacUseCurrentReturn: pacUseCurrentReturn,
    pacCurrentReturnPct: savedCurrentReturnPct,
    contanti: cashBalance,
    netWorth50: round2(bbvaBalance + webankBalance + revFullBalance * 0.5 + pacBalance + cashBalance),
    netWorth100: round2(revFullBalance),
    liquidity50: round2(bbvaBalance + webankBalance + revFullBalance * 0.5 + cashBalance),
    liquidity100: round2(revFullBalance),
  };

  const salaryInfo = computeSalarySplit(sortedAll);
  const bbvaTxAll = [];
  const webankTxAll = [];
  const revTxAll = [];
  for (let i = 0; i < sortedAll.length; i++) {
    const t = sortedAll[i];
    if (t.Conto === 'BBVA') bbvaTxAll.push(t);
    else if (t.Conto === 'Webank') webankTxAll.push(t);
    else if (t.Conto === 'Revolut') revTxAll.push(t);
  }
  const latestYear = lastDate.slice(0, 4);

  // Extra annuale (anno più recente nei dati) + elenco completo entrate
  let extraAnnual13_14 = 0;
  let extraAnnualOther = 0;
  const incomeItems = [];

  sortedAll.forEach((t) => {
    const isCoupleOwnTopup = t.Tipo === 'Giroconto_In' && t.Conto === 'Revolut' && Number(t.Importo_Netto) > 0;
    if (t.Tipo === 'Entrata' || t.Tipo === 'Entrata_Rimborso' || t.Tipo === 'Entrata_Partner' || isCoupleOwnTopup) {
      const isPartner = t.Tipo === 'Entrata_Partner';
      const isRefund = t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi');
      const isVerifiedRefund = isRefund && Boolean(refundMatching.verifiedRefundIdSet[t.ID_Hash]);
      const isSalary = !isPartner && !isCoupleOwnTopup && !isRefund && t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base';
      const basePart = isSalary ? (salaryInfo.totalBaseByHash[t.ID_Hash] || t.Importo_Netto) : 0;
      const extraPart = isSalary ? (salaryInfo.extraByHash[t.ID_Hash] || 0) : 0;
      incomeItems.push({
        id: t.ID_Hash,
        date: t.Data,
        account: t.Conto,
        type: t.Tipo,
        category: isPartner ? 'Versamenti Partner' : (isCoupleOwnTopup ? 'Versamenti Tuoi' : t.Categoria),
        desc: t.Descrizione,
        amount: round2(Math.abs(t.Importo_Netto)),
        isSalary: isSalary,
        isPartner: isPartner,
        isCoupleOwnTopup: isCoupleOwnTopup,
        isRefund: isRefund,
        isVerifiedRefund: isVerifiedRefund,
        basePart: round2(basePart),
        extraPart: round2(extraPart),
      });
    }
    if (t.Data.slice(0, 4) !== latestYear) return;
    if (t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base') {
      extraAnnual13_14 = round2(extraAnnual13_14 + (salaryInfo.extraByHash[t.ID_Hash] || 0));
    } else if (t.Tipo === 'Entrata' && (t.Categoria === 'Extra (13ª / 14ª / Regali)' || t.Categoria === 'Extra (Interessi/Cashback)')) {
      extraAnnualOther = round2(extraAnnualOther + Math.max(0, t.Importo_Netto));
    }
  });
  incomeItems.sort((a, b) => cmpStrDesc(a.date, b.date));
  const extraAnnualTotal = round2(extraAnnual13_14 + extraAnnualOther);

  const forfaitRes = applyForfaitAdjustment(sortedAll, configMap);
  const analyticsTx = forfaitRes.analyticsTx;
  const forfaitInfo = forfaitRes.forfaitInfo;

  // Precalcola le serie giornaliere UNA sola volta su [earliestDate..lastDate] per tutte le viste
  const fullRange = buildIsoDayRange(earliestDate, lastDate);
  const bbvaFullVals = computeDailyValuesArray(bbvaTxAll, fullRange.isoDays, false, 0, true).values;
  const webankFullVals = computeDailyValuesArray(webankTxAll, fullRange.isoDays, false, webankInit, true).values;
  const revFullVals = computeDailyValuesArray(revTxAll, fullRange.isoDays, false, 0, true).values;
  const cashFullVals = computeDailyValuesArray(cashEvents, fullRange.isoDays, true, cashInit, true).values;
  const lastDateMs = fullRange.endMs;
  const earliestMs = fullRange.startMs;

  function computeModeShared(weights) {
    const weekStart = addDaysIso(lastDate, -6);
    const prev8Start = addDaysIso(weekStart, -56);
    const prev8End = addDaysIso(weekStart, -1);
    const last7ByCat = {};
    const prev8ByCat = {};
    const recent14Tx = [];
    const recent14Start = addDaysIso(lastDate, -13);
    const allAmountsByCat = {};

    for (let i = 0; i < sortedAll.length; i++) {
      const t = sortedAll[i];
      if (t.Tipo !== 'Uscita') continue;
      if (getAccountWeight(t.Conto, weights) <= 0) continue;
      const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
      if (eff.fullyRefunded) continue;
      const amt = eff.amount;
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
    }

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
      if (avgW > 0 && w7 >= 15 && deltaPct >= 25 && cat !== 'Casa') {
        alerts.push({
          type: 'spike',
          severity: deltaPct >= 60 ? 'high' : 'medium',
          category: cat,
          message: `${cat}: +${Math.round(deltaPct)}% negli ultimi 7 giorni rispetto alla media (${w7.toFixed(0)}€ vs ${avgW.toFixed(0)}€/sett)`,
        });
      }
    });
    weeklyComparison.sort((a, b) => b.last7 - a.last7);

    const catMedianCache = {};
    for (let i = 0; i < recent14Tx.length; i++) {
      const { tx, amt } = recent14Tx[i];
      const pKey = normalizeDesc(tx.Descrizione);
      if (recurringInfo.recurringKeySet[pKey] || tx.Categoria === 'Casa') continue;
      if (catMedianCache[tx.Categoria] === undefined) {
        catMedianCache[tx.Categoria] = median(allAmountsByCat[tx.Categoria] || []);
      }
      const medCat = catMedianCache[tx.Categoria];
      if (amt >= 100 && ((medCat > 0 && amt >= medCat * 2.5) || amt >= 250)) {
        alerts.push({
          type: 'outlier',
          severity: amt >= 250 ? 'high' : 'medium',
          category: tx.Categoria,
          message: `Spesa elevata: ${tx.Descrizione} (${amt.toFixed(2)}€ il ${tx.Data}, ${tx.Conto})`,
        });
      }
    }

    return {
      alerts: alerts.slice(0, 6),
      weeklyComparison: weeklyComparison,
      categoryTrends: computeCategoryTrendsAndMonthlyAlerts(analyticsTx, lastDate, weights, refundMatching),
    };
  }

  const sharedByKey = {
    '50': computeModeShared(DEFAULT_PERSONAL_WEIGHTS),
    '100': computeModeShared(DEFAULT_COUPLE_WEIGHTS),
  };
  if (hasCustomWeights) {
    sharedByKey.custom = computeModeShared(rawCustomWeights);
  }

  function buildPeriodView(weights, periodKey, sharedKey) {
    const coupleOnly = isCoupleOnlyWeights(weights);
    let startIso = earliestDate;
    if (periodKey === '3m') startIso = addMonthsIso(lastDate, -3);
    else if (periodKey === '6m') startIso = addMonthsIso(lastDate, -6);
    else if (periodKey === '12m') startIso = addMonthsIso(lastDate, -12);
    if (startIso < earliestDate) startIso = earliestDate;

    const pTx = analyticsTx.filter((t) => t.Data >= startIso && t.Data <= lastDate);
    const startMs = parseIsoToUtcMs(startIso);
    const daysSpan = Math.max(1, Math.round((lastDateMs - startMs) / 86400000) + 1);
    const monthsSpan = Math.max(1, daysSpan / 30.4375);

    const startIdx = (!isNaN(earliestMs) && !isNaN(startMs))
      ? Math.max(0, Math.round((startMs - earliestMs) / 86400000))
      : 0;
    const bbvaAvgBal = avgDailyValuesSlice(bbvaFullVals, startIdx);
    const webankAvgBal = avgDailyValuesSlice(webankFullVals, startIdx);
    const revAvgBal = avgDailyValuesSlice(revFullVals, startIdx);
    const cashAvgBal = avgDailyValuesSlice(cashFullVals, startIdx);

    let sumCombined = 0;
    let daysCombined = 0;
    const totalLen = fullRange.isoDays.length;
    for (let i = startIdx; i < totalLen; i++) {
      const bv = bbvaFullVals[i];
      const wv = webankFullVals[i];
      const rv = revFullVals[i];
      const cv = cashFullVals[i];
      const hasAny = (weights.BBVA > 0 && bv !== null)
        || (weights.Webank > 0 && wv !== null)
        || (weights.Revolut > 0 && rv !== null)
        || (weights.Contanti > 0 && cv !== null);
      if (!hasAny) continue;
      sumCombined += (bv || 0) * weights.BBVA
        + (wv || 0) * weights.Webank
        + (rv || 0) * weights.Revolut
        + (cv !== null ? cv : cashInit) * weights.Contanti;
      daysCombined++;
    }
    const avgAll = daysCombined > 0 ? round2(sumCombined / daysCombined) : 0;

    // Aggregazioni entrate, uscite, flussi e categorie
    let totalExpenses = 0;
    let totalRefunds = 0;
    let totalIncome = 0;
    let partnerIncome = 0;
    let totalBaseIncome = 0;
    let totalExtraPeriod = 0;
    let flowToRevolut = 0;
    let flowToWebank = 0;
    let flowToPac = 0;
    let bbvaToPac = 0;
    let flowToCash = 0;
    let bbvaDirectOut = 0;
    let userRevolutIn = 0;
    let userRevolutCount = 0;
    let partnerRevolutIn = 0;
    let partnerRevolutCount = 0;
    let otherCardIn = 0;
    let refundedExpensesCount = 0;

    const catMap = {};
    const monthlyFlows = {};

    function ensureMonth(ym) {
      if (!monthlyFlows[ym]) {
        monthlyFlows[ym] = { month: ym, toRevolut: 0, toWebank: 0, toPac: 0, toCash: 0, expenses: 0, income: 0 };
      }
      return monthlyFlows[ym];
    }

    if (weights.PAC > 0) {
      pacCanonical.canonicalEvents.forEach((ev) => {
        if (ev.Data >= startIso && ev.Data <= lastDate) {
          flowToPac = round2(flowToPac + ev.amount);
          const mp = ensureMonth(ev.Data.slice(0, 7));
          mp.toPac = round2(mp.toPac + ev.amount);
        }
      });
    }

    const accountStats = {
      all: { avgBalance: avgAll, expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      BBVA: { avgBalance: round2(bbvaAvgBal * weights.BBVA), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Webank: { avgBalance: round2(webankAvgBal * weights.Webank), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Revolut: { avgBalance: round2(revAvgBal * weights.Revolut), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Contanti: { avgBalance: round2(cashAvgBal * weights.Contanti), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
    };

    pTx.forEach((t) => {
      const ym = t.Data.slice(0, 7);
      const m = ensureMonth(ym);
      const factor = getAccountWeight(t.Conto, weights);

      if (t.Tipo === 'Versamento_PAC') {
        return;
      }

      if (t.Tipo === 'Giroconto') {
        const absAmt = round2(Math.abs(t.Importo_Netto));
        if ((t.Conto === 'BBVA' || t.Conto === 'Webank') && t.Conto_Destinazione === 'Revolut') {
          flowToRevolut = round2(flowToRevolut + absAmt);
          m.toRevolut = round2(m.toRevolut + absAmt);
        } else if (t.Conto === 'BBVA' && t.Conto_Destinazione === 'Webank') {
          flowToWebank = round2(flowToWebank + absAmt);
          m.toWebank = round2(m.toWebank + absAmt);
        } else if (t.Conto_Destinazione === 'PAC') {
          if (t.Conto === 'BBVA' && weights.PAC > 0) bbvaToPac = round2(bbvaToPac + absAmt);
        } else if (t.Conto_Destinazione === 'Contanti') {
          const atmLordo = round2(Math.abs(t.Importo_Lordo));
          flowToCash = round2(flowToCash + atmLordo);
          m.toCash = round2(m.toCash + atmLordo);
          if (t.Costo > 0 && factor > 0) {
            const feeScaled = round2(t.Costo * factor);
            totalExpenses = round2(totalExpenses + feeScaled);
            catMap['Altro'] = round2((catMap['Altro'] || 0) + feeScaled);
            if (accountStats[t.Conto]) accountStats[t.Conto].expenses = round2(accountStats[t.Conto].expenses + feeScaled);
            accountStats.all.expenses = round2(accountStats.all.expenses + feeScaled);
            m.expenses = round2(m.expenses + feeScaled);
          }
        }
        return;
      }

      if (t.Tipo === 'Entrata_Partner') {
        const pAmt = round2(Math.max(0, t.Importo_Netto));
        if (pAmt > 0) {
          partnerRevolutIn = round2(partnerRevolutIn + pAmt);
          partnerRevolutCount++;
        }
        if (weights.Revolut >= 1) {
          totalIncome = round2(totalIncome + pAmt);
          partnerIncome = round2(partnerIncome + pAmt);
          m.income = round2(m.income + pAmt);
        }
        return;
      }

      if (t.Tipo === 'Giroconto_In') {
        if (t.Conto === 'Revolut' && t.Importo_Netto > 0) {
          const gAmt = round2(Math.abs(t.Importo_Netto));
          userRevolutIn = round2(userRevolutIn + gAmt);
          userRevolutCount++;
          if (coupleOnly) {
            totalIncome = round2(totalIncome + gAmt);
            m.income = round2(m.income + gAmt);
          }
        }
        return;
      }

      if (t.Tipo === 'Entrata_AltraCarta') {
        if (t.Importo_Netto > 0) {
          otherCardIn = round2(otherCardIn + Math.abs(t.Importo_Netto));
        }
        return;
      }

      if (factor <= 0) return;

      if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
        if (refundMatching.verifiedRefundIdSet[t.ID_Hash]) {
          return;
        }
        const refAmt = round2(Math.abs(t.Importo_Netto) * factor);
        totalRefunds = round2(totalRefunds + refAmt);
        if (accountStats[t.Conto]) accountStats[t.Conto].refunds = round2(accountStats[t.Conto].refunds + refAmt);
        accountStats.all.refunds = round2(accountStats.all.refunds + refAmt);
        return;
      }

      if (t.Tipo === 'Entrata') {
        const incAmt = round2(Math.max(0, t.Importo_Netto) * factor);
        totalIncome = round2(totalIncome + incAmt);
        m.income = round2(m.income + incAmt);
        if (t.Categoria === 'Stipendio Base') {
          totalBaseIncome = round2(totalBaseIncome + round2((salaryInfo.totalBaseByHash[t.ID_Hash] || Math.max(0, t.Importo_Netto)) * factor));
          totalExtraPeriod = round2(totalExtraPeriod + round2((salaryInfo.extraByHash[t.ID_Hash] || 0) * factor));
        } else if (t.Categoria === 'Extra (13ª / 14ª / Regali)' || t.Categoria === 'Extra (Interessi/Cashback)') {
          totalExtraPeriod = round2(totalExtraPeriod + incAmt);
        }
        return;
      }

      if (t.Tipo === 'Uscita') {
        const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
        if (eff.fullyRefunded) {
          if (!eff.excludedByWeight) refundedExpensesCount++;
          return;
        }
        const expAmt = eff.amount;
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
            partialRefund: eff.refundedAmt > 0 ? eff.refundedAmt : 0,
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
          partialRefund: eff.refundedAmt > 0 ? eff.refundedAmt : 0,
        });
      }
    });

    const bbvaBal = round2(silosBase.bbva * weights.BBVA);
    const webankBal = round2(silosBase.webank * weights.Webank);
    const revBal = round2(silosBase.revolut100 * weights.Revolut);
    const pacBal = round2(silosBase.pac * weights.PAC);
    const cashBal = round2(silosBase.contanti * weights.Contanti);
    const liquidity = round2(bbvaBal + webankBal + revBal + cashBal);
    const netWorth = round2(liquidity + pacBal);

    const netExpenses = round2(Math.max(0, totalExpenses - totalRefunds));
    const avgMonthlyExp = round2(netExpenses / monthsSpan);
    const avgMonthlyIncome = round2(totalIncome / monthsSpan);
    const savingsRate = totalIncome > 0 ? round2(((totalIncome - netExpenses) / totalIncome) * 100) : 0;
    const ordinaryIncome = round2(Math.max(0, totalIncome - totalExtraPeriod));
    const ordinarySavingsRate = ordinaryIncome > 0 ? round2(((ordinaryIncome - netExpenses) / ordinaryIncome) * 100) : 0;
    const investmentRate = (totalIncome > 0 && !coupleOnly && weights.PAC > 0) ? round2((flowToPac / totalIncome) * 100) : 0;
    const runwayMonths = avgMonthlyExp > 0 ? round2(liquidity / avgMonthlyExp) : 0;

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
    ['all', 'BBVA', 'Webank', 'Revolut', 'Contanti'].forEach((k) => {
      accountStats[k].netExpenses = round2(Math.max(0, accountStats[k].expenses - accountStats[k].refunds));
      accountStats[k].categories = formatCats(accountStats[k].categories, accountStats[k].expenses);
      accountStats[k].topExpenses.sort((a, b) => b.amount - a.amount);
      accountStats[k].topExpenses = accountStats[k].topExpenses.slice(0, 10);
    });

    const monthlySeries = Object.keys(monthlyFlows)
      .sort()
      .map((ym) => monthlyFlows[ym]);

    const bbvaInTotal = round2(
      pTx
        .filter((t) => t.Conto === 'BBVA' && t.Tipo === 'Entrata')
        .reduce((s, t) => s + Math.max(0, t.Importo_Netto), 0)
    );
    const bbvaOutTotal = round2(flowToRevolut + flowToWebank + bbvaToPac + flowToCash + bbvaDirectOut);
    const bbvaRetained = round2(Math.max(0, bbvaInTotal - bbvaOutTotal));
    const sankeyLinks = [];
    if (flowToRevolut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Revolut', value: flowToRevolut });
    if (flowToWebank > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Webank', value: flowToWebank });
    if (bbvaToPac > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Conto Titoli', value: bbvaToPac });
    if (flowToCash > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Contanti', value: flowToCash });
    if (bbvaDirectOut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Spese dirette BBVA', value: bbvaDirectOut });
    if (bbvaRetained > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Risparmio su BBVA', value: bbvaRetained });

    const modeShared = sharedByKey[sharedKey];

    const userTotalCouple = userRevolutIn > 0 ? userRevolutIn : flowToRevolut;
    const partnerTotalCouple = partnerRevolutIn;
    const combinedCouple = round2(userTotalCouple + partnerTotalCouple);
    const diffCouple = round2(userTotalCouple - partnerTotalCouple);
    const coupleBalance = {
      userRevolutIn: userRevolutIn,
      userCount: userRevolutCount,
      partnerRevolutIn: partnerRevolutIn,
      partnerCount: partnerRevolutCount,
      otherCardIn: otherCardIn,
      userTotal: userTotalCouple,
      partnerTotal: partnerTotalCouple,
      combinedTotal: combinedCouple,
      userSharePct: combinedCouple > 0 ? round2((userTotalCouple / combinedCouple) * 100) : 50,
      partnerSharePct: combinedCouple > 0 ? round2((partnerTotalCouple / combinedCouple) * 100) : 50,
      diff: diffCouple,
      equalizeDirect: round2(Math.abs(diffCouple) / 2),
      source: userRevolutIn > 0 ? 'revolut' : 'bbva_fallback',
    };

    return {
      periodKey: periodKey,
      startDate: startIso,
      endDate: lastDate,
      monthsSpan: round2(monthsSpan),
      accountWeights: { BBVA: weights.BBVA, Webank: weights.Webank, Revolut: weights.Revolut, PAC: weights.PAC, Contanti: weights.Contanti },
      silos: {
        bbva: bbvaBal,
        webank: webankBal,
        revolut: revBal,
        pac: pacBal,
        contanti: cashBal,
        total: netWorth,
      },
      kpis: {
        netWorth: netWorth,
        liquidity: liquidity,
        baseMonthlySalary: (weights.BBVA > 0 || weights.Webank > 0) ? salaryInfo.baseMonthly : 0,
        extraAnnual: coupleOnly ? 0 : extraAnnualTotal,
        extraAnnual13_14: coupleOnly ? 0 : extraAnnual13_14,
        extraAnnualOther: coupleOnly ? 0 : extraAnnualOther,
        extraPeriod: totalExtraPeriod,
        totalIncome: totalIncome,
        ordinaryIncome: ordinaryIncome,
        partnerIncome: partnerIncome,
        avgMonthlyPartnerIncome: round2(partnerIncome / monthsSpan),
        totalBaseIncome: totalBaseIncome,
        totalExpenses: totalExpenses,
        totalRefunds: totalRefunds,
        netExpenses: netExpenses,
        refundedExpensesCount: refundedExpensesCount,
        avgMonthlyExpenses: avgMonthlyExp,
        avgMonthlyIncome: avgMonthlyIncome,
        savingsRate: savingsRate,
        ordinarySavingsRate: ordinarySavingsRate,
        investmentRate: investmentRate,
        flowToPac: flowToPac,
        personalSavingsRate: savingsRate,
        runwayMonths: runwayMonths,
        essentialRunwayMonths: 0,
      },
      flows: {
        toRevolut: flowToRevolut,
        toWebank: flowToWebank,
        toPac: flowToPac,
        bbvaToPac: bbvaToPac,
        toCash: flowToCash,
        bbvaDirectOut: bbvaDirectOut,
        bbvaInTotal: bbvaInTotal,
        bbvaRetained: bbvaRetained,
        monthly: monthlySeries,
        sankeyLinks: sankeyLinks,
      },
      coupleBalance: coupleBalance,
      categories: categoriesSorted,
      accountDetails: accountStats,
      alerts: modeShared.alerts,
      weeklyComparison: modeShared.weeklyComparison,
      categoryTrends: modeShared.categoryTrends,
    };
  }

  const views = {
    '50': {
      '3m': buildPeriodView(DEFAULT_PERSONAL_WEIGHTS, '3m', '50'),
      '6m': buildPeriodView(DEFAULT_PERSONAL_WEIGHTS, '6m', '50'),
      '12m': buildPeriodView(DEFAULT_PERSONAL_WEIGHTS, '12m', '50'),
      all: buildPeriodView(DEFAULT_PERSONAL_WEIGHTS, 'all', '50'),
    },
    '100': {
      '3m': buildPeriodView(DEFAULT_COUPLE_WEIGHTS, '3m', '100'),
      '6m': buildPeriodView(DEFAULT_COUPLE_WEIGHTS, '6m', '100'),
      '12m': buildPeriodView(DEFAULT_COUPLE_WEIGHTS, '12m', '100'),
      all: buildPeriodView(DEFAULT_COUPLE_WEIGHTS, 'all', '100'),
    },
  };
  if (hasCustomWeights) {
    views.custom = {
      '3m': buildPeriodView(rawCustomWeights, '3m', 'custom'),
      '6m': buildPeriodView(rawCustomWeights, '6m', 'custom'),
      '12m': buildPeriodView(rawCustomWeights, '12m', 'custom'),
      all: buildPeriodView(rawCustomWeights, 'all', 'custom'),
    };
  }

  ['3m', '6m', '12m', 'all'].forEach((pk) => {
    views['100'][pk].kpis.personalSavingsRate = views['50'][pk].kpis.savingsRate;
    if (views.custom) {
      views.custom[pk].kpis.personalSavingsRate = views['50'][pk].kpis.savingsRate;
    }
  });

  const pacAvgByPeriod = {};
  ['3m', '6m', '12m', 'all'].forEach((pk) => {
    const vv = views['50'][pk];
    const mSpan = Math.max(1, vv.monthsSpan);
    pacAvgByPeriod[pk] = {
      monthly: round2(vv.flows.toPac / mSpan),
      total: round2(vv.flows.toPac),
      months: round2(mSpan),
    };
  });
  availableYears.forEach((yr) => {
    const yrStart = `${yr}-01-01` < earliestDate ? earliestDate : `${yr}-01-01`;
    const yrEnd = `${yr}-12-31` > lastDate ? lastDate : `${yr}-12-31`;
    const yrDays = Math.max(1, Math.round((parseIsoToUtcMs(yrEnd) - parseIsoToUtcMs(yrStart)) / 86400000) + 1);
    const yrMonths = Math.max(1, yrDays / 30.4375);
    const yrTotal = round2(
      pacCanonical.canonicalEvents
        .filter((ev) => ev.Data >= yrStart && ev.Data <= yrEnd)
        .reduce((s, ev) => s + ev.amount, 0)
    );
    pacAvgByPeriod['year:' + yr] = {
      monthly: round2(yrTotal / yrMonths),
      total: yrTotal,
      months: round2(yrMonths),
    };
  });

  const savedPacMonthly = (configMap.pac_mensile_prospetto !== '' && configMap.pac_mensile_prospetto !== undefined)
    ? round2(parseNumberEU(configMap.pac_mensile_prospetto))
    : 200;
  const savedSalaryOverride = (configMap.stipendio_prospetto !== '' && configMap.stipendio_prospetto !== undefined)
    ? round2(parseNumberEU(configMap.stipendio_prospetto))
    : null;
  const savedOtherIncomeOverride = (configMap.altre_entrate_prospetto !== '' && configMap.altre_entrate_prospetto !== undefined)
    ? round2(parseNumberEU(configMap.altre_entrate_prospetto))
    : null;
  const savedExpensesOverride = (configMap.spese_mensili_prospetto !== '' && configMap.spese_mensili_prospetto !== undefined)
    ? round2(parseNumberEU(configMap.spese_mensili_prospetto))
    : null;
  const savedExpectedReturnPct = round2(parseNumberEU(configMap.pac_rendimento_atteso_pct || 0));
  const start12Iso = addMonthsIso(lastDate, -12) < earliestDate ? earliestDate : addMonthsIso(lastDate, -12);

  function buildProjectionBase(shareMode) {
    const v12 = views[shareMode]['12m'];
    const m = Math.max(1, v12.monthsSpan);
    const revFactor = shareMode === '50' ? 0.5 : 1.0;
    const pacMonthlyHist = round2(v12.flows.toPac / m);
    const effPacMonthly = savedPacMonthly >= 0 ? savedPacMonthly : 200;

    const defaultSalary = round2(salaryInfo.lastBaseSalary || salaryInfo.baseMonthly || 0);
    let otherIncome12m = 0;
    sortedAll.forEach((t) => {
      if (t.Data < start12Iso || t.Data > lastDate) return;
      if (t.Tipo === 'Entrata' && t.Importo_Netto > 0) {
        if (t.Categoria === 'Stipendio Base') return;
        if (t.Categoria === 'Rimborsi') return;
        const scale = t.Conto === 'Revolut' ? revFactor : 1.0;
        otherIncome12m = round2(otherIncome12m + Math.abs(t.Importo_Netto) * scale);
      } else if (shareMode === '100' && t.Tipo === 'Entrata_Partner' && t.Importo_Netto > 0) {
        otherIncome12m = round2(otherIncome12m + Math.abs(t.Importo_Netto));
      }
    });
    const avgOtherMonthlyIncome = round2(otherIncome12m / m);

    const effSalary = savedSalaryOverride !== null ? savedSalaryOverride : defaultSalary;
    const effOtherIncome = savedOtherIncomeOverride !== null ? savedOtherIncomeOverride : avgOtherMonthlyIncome;
    const effExpenses = savedExpensesOverride !== null ? savedExpensesOverride : v12.kpis.avgMonthlyExpenses;
    const effIncome = round2(effSalary + effOtherIncome);
    const netLiquidSavingsMonthly = round2(effIncome - effExpenses - effPacMonthly);
    return {
      referenceDate: lastDate,
      // Sempre capitale versato per evitare doppio conteggio quando pacUseCurrentReturn=true
      pacCurrent: silosBase.pacContributed,
      liquidityCurrent: shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100,
      pacMonthly: effPacMonthly,
      pacMonthlyHistorical12m: pacMonthlyHist,
      pacAvgByPeriod: pacAvgByPeriod,
      baseMonthlySalary: salaryInfo.baseMonthly,
      lastBaseSalary: defaultSalary,
      avgOtherMonthlyIncome: avgOtherMonthlyIncome,
      savedPacMonthly: effPacMonthly,
      savedSalaryOverride: savedSalaryOverride,
      savedOtherIncomeOverride: savedOtherIncomeOverride,
      savedExpensesOverride: savedExpensesOverride,
      savedCurrentReturnPct: savedCurrentReturnPct,
      savedUseCurrentReturn: pacUseCurrentReturn,
      savedExpectedReturnPct: savedExpectedReturnPct,
      netLiquidSavingsMonthly: netLiquidSavingsMonthly,
      avgMonthlyIncome: round2(defaultSalary + avgOtherMonthlyIncome),
      avgMonthlyIncomeTotalRaw: v12.kpis.avgMonthlyIncome,
      avgMonthlyExpenses: v12.kpis.avgMonthlyExpenses,
      partnerMonthlyIncome: round2(v12.kpis.partnerIncome / m),
    };
  }

  // Stime future: categorie mensili aggregate + spese ricorrenti annuali (es. assicurazione/bollo)
  const dismissedList = getDismissedPredictions(configMap);
  const dismissedMap = {};
  dismissedList.forEach((k) => { dismissedMap[k] = true; });
  const confirmedPatterns = futureExpenses
    .filter((f) => f.stato !== 'Scartata')
    .map((f) => normalizeDesc(f.patternMatch || f.titolo))
    .filter(Boolean);
  const categoryEstimates = computeCategoryFutureEstimates(analyticsTx, lastDate, refundMatching);
  const activeOutCats = getActiveOutCategories(configMap);
  const budget50 = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '50', activeOutCats, refundMatching, configMap, { accountWeights: DEFAULT_PERSONAL_WEIGHTS, recurringInfo: recurringInfo });
  const budget100 = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '100', activeOutCats, refundMatching, configMap, { accountWeights: DEFAULT_COUPLE_WEIGHTS, recurringInfo: recurringInfo });
  const currentMonthBudget = {
    '50': budget50,
    '100': budget100,
    '100_all': budget100,
  };
  if (hasCustomWeights) {
    currentMonthBudget.custom = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '50', activeOutCats, refundMatching, configMap, { accountWeights: rawCustomWeights, recurringInfo: recurringInfo });
  }

  const incRef50 = (views['50']['12m'].kpis.baseMonthlySalary > 0)
    ? views['50']['12m'].kpis.baseMonthlySalary
    : views['50']['12m'].kpis.avgMonthlyIncome;
  const incRef100 = views['100']['12m'].kpis.avgMonthlyIncome;
  const fixedExpenses = {
    '50': computeFixedExpensesSummary(recurringInfo.patterns, configMap, DEFAULT_PERSONAL_WEIGHTS, incRef50),
    '100': computeFixedExpensesSummary(recurringInfo.patterns, configMap, DEFAULT_COUPLE_WEIGHTS, incRef100),
  };
  if (hasCustomWeights) {
    const incRefCust = views.custom['12m'].kpis.baseMonthlySalary > 0
      ? views.custom['12m'].kpis.baseMonthlySalary
      : views.custom['12m'].kpis.avgMonthlyIncome;
    fixedExpenses.custom = computeFixedExpensesSummary(recurringInfo.patterns, configMap, rawCustomWeights, incRefCust);
  }
  ['3m', '6m', '12m', 'all'].forEach((pk) => {
    const f50 = fixedExpenses['50'].totalMonthly;
    const f100 = fixedExpenses['100'].totalMonthly;
    views['50'][pk].kpis.essentialRunwayMonths = f50 > 0 ? round2(views['50'][pk].kpis.liquidity / f50) : 0;
    views['100'][pk].kpis.essentialRunwayMonths = f100 > 0 ? round2(views['100'][pk].kpis.liquidity / f100) : 0;
    if (views.custom && fixedExpenses.custom) {
      const fC = fixedExpenses.custom.totalMonthly;
      views.custom[pk].kpis.essentialRunwayMonths = fC > 0 ? round2(views.custom[pk].kpis.liquidity / fC) : 0;
    }
  });

  const yoyComparison = {
    '50': computeYoyAndTtmComparison(analyticsTx, lastDate, DEFAULT_PERSONAL_WEIGHTS, refundMatching),
    '100': computeYoyAndTtmComparison(analyticsTx, lastDate, DEFAULT_COUPLE_WEIGHTS, refundMatching),
  };
  if (hasCustomWeights) {
    yoyComparison.custom = computeYoyAndTtmComparison(analyticsTx, lastDate, rawCustomWeights, refundMatching);
  }

  const assetAllocation = computeAssetAllocation(silosBase, views['50']['12m'].kpis.avgMonthlyExpenses, configMap);

  const currentMonthCoupleBalance = computeCurrentMonthCoupleBalance(sortedAll, lastDate, configMap);
  const currentYearCoupleBalance = computeCurrentYearCoupleBalance(sortedAll, lastDate, configMap);
  const netWorthHistory = computeNetWorthHistory(
    sortedAll,
    pacCanonical.canonicalEvents,
    cashEvents,
    silosBase,
    pacInit,
    cashInit,
    earliestDate,
    lastDate,
    webankInit
  );
  const annualPatterns = recurringInfo.patterns
    .filter((p) => p.ricorrenza === 'annuale')
    .map((p) => ({
      patternKey: p.patternKey,
      titolo: p.titolo,
      isCategoryEstimate: false,
      account: p.account,
      category: p.category,
      rawMedianAmount: p.rawMedianAmount,
      medianAmount50: p.medianAmount50,
      medianAmount100: p.medianAmount100,
      count: p.count,
      monthsCount: p.monthsCount,
      windowMonths: 12,
      topMerchants: [],
      ricorrenza: p.ricorrenza,
      lastDate: p.lastDate,
      nextDate: p.nextDate,
    }));
  const predictedFutureExpenses = categoryEstimates.concat(annualPatterns).filter((p) => {
    const pk = normalizeDesc(p.patternKey);
    if (dismissedMap[pk]) return false;
    if (p.isCategoryEstimate) {
      return confirmedPatterns.indexOf(pk) === -1;
    }
    return !confirmedPatterns.some((cp) => cp === pk || pk.indexOf(cp) !== -1 || cp.indexOf(pk) !== -1);
  });

  // Conteggi precisi categorizzazione (solo uscite)
  const expenseRows = sortedAll.filter((t) => t.Tipo === 'Uscita' && t.Importo_Netto < 0);
  const pendingAICount = expenseRows.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare').length;
  const totalExpensesCount = expenseRows.length;
  const categorizedExpenses = Math.max(0, totalExpensesCount - pendingAICount);
  const catPct = totalExpensesCount > 0 ? Math.round((categorizedExpenses / totalExpensesCount) * 100) : 100;
  const verificaOnlyCount = sortedAll.filter((t) => t.Flag_Verifica === 'Verifica').length;
  const aiOnlyCount = sortedAll.filter((t) => t.Fonte_Categoria === 'AI').length;
  const reviewCount = sortedAll.filter(
    (t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || (t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0)
  ).length;

  const pushStatus = computePushStatus(sortedAll, configMap);
  silosBase.pushPending = pushStatus.byAccount;

  return {
    meta: {
      version: APP_VERSION,
      mode: 'live',
      earliestDate: earliestDate,
      lastDate: lastDate,
      latestYear: latestYear,
      availableYears: availableYears,
      totalTransactions: sortedAll.length,
      pendingAICount: pendingAICount,
      reviewCount: reviewCount,
      verificaOnlyCount: verificaOnlyCount,
      pendingRefundCount: refundMatching.pending.length,
      pendingPushCount: pushStatus.totalPendingCount,
      pushAttentionCount: pushStatus.orphanCount + pushStatus.ambiguousCount,
      forfaitInfo: forfaitInfo,
      counts: {
        pendingAI: pendingAICount,
        verifica: verificaOnlyCount,
        ai: aiOnlyCount,
        review: reviewCount,
        pendingRefunds: refundMatching.pending.length,
        pendingPush: pushStatus.totalPendingCount,
        total: sortedAll.length,
      },
      categorizationProgress: {
        totalExpenses: totalExpensesCount,
        categorizedExpenses: categorizedExpenses,
        pendingAI: pendingAICount,
        pct: catPct,
      },
      tokenUsage: readTokenUsage(configMap),
      lastSync: configMap.ultimo_sync || '',
      lastSyncStats: lastSyncStats || null,
      customWeights: hasCustomWeights ? { BBVA: rawCustomWeights.BBVA, Webank: rawCustomWeights.Webank, Revolut: rawCustomWeights.Revolut, PAC: rawCustomWeights.PAC, Contanti: rawCustomWeights.Contanti } : null,
      customWeightsSig: hasCustomWeights ? weightsSignature(rawCustomWeights) : null,
    },
    silosBase: silosBase,
    pushStatus: pushStatus,
    views: views,
    currentMonthBudget: currentMonthBudget,
    fixedExpenses: fixedExpenses,
    yoyComparison: yoyComparison,
    assetAllocation: assetAllocation,
    currentMonthCoupleBalance: currentMonthCoupleBalance,
    currentYearCoupleBalance: currentYearCoupleBalance,
    netWorthHistory: netWorthHistory,
    refundMatching: {
      pending: refundMatching.pending,
      verified: refundMatching.verified,
      ignored: refundMatching.ignored,
      totalExcludedEur50: refundMatching.totalExcludedEur50,
      totalExcludedEur100: refundMatching.totalExcludedEur100,
    },
    projectionBase: {
      '50': buildProjectionBase('50'),
      '100': buildProjectionBase('100'),
    },
    config: {
      pac_capitale_iniziale: pacInit,
      contanti_iniziali: cashInit,
      webank_iniziale: webankInit,
      override_saldo_bbva: configMap.override_saldo_bbva || '',
      override_saldo_webank: configMap.override_saldo_webank || '',
      override_saldo_revolut: configMap.override_saldo_revolut || '',
      pac_mensile_prospetto: savedPacMonthly,
      stipendio_prospetto: savedSalaryOverride === null ? '' : savedSalaryOverride,
      altre_entrate_prospetto: savedOtherIncomeOverride === null ? '' : savedOtherIncomeOverride,
      spese_mensili_prospetto: savedExpensesOverride === null ? '' : savedExpensesOverride,
      pac_rendimento_attuale_pct: savedCurrentReturnPct,
      pac_usa_rendimento_attuale: pacUseCurrentReturn,
      pac_rendimento_atteso_pct: savedExpectedReturnPct,
      forfait_mode: forfaitInfo.mode,
      forfait_tx_ids: parseJsonArrayConfigSafe(configMap.forfait_tx_ids),
      fondo_emergenza_mesi: assetAllocation.emergencyTargetMonths,
      spese_fisse_manuali: parseJsonArrayConfigSafe(configMap.spese_fisse_manuali),
      spese_fisse_escluse: parseJsonArrayConfigSafe(configMap.spese_fisse_escluse),
      budget_mensili_custom: parseJsonObjectConfig(configMap.budget_mensili_custom),
      budget_mensili_custom_50: parseJsonObjectConfig(
        (Object.prototype.hasOwnProperty.call(configMap, 'budget_mensili_custom_50') && String(configMap.budget_mensili_custom_50 || '').trim() !== '')
          ? configMap.budget_mensili_custom_50
          : configMap.budget_mensili_custom
      ),
      budget_mensili_custom_100: parseJsonObjectConfig(configMap.budget_mensili_custom_100),
      budget_mensili_custom_100_all: parseJsonObjectConfig(configMap.budget_mensili_custom_100_all),
      budget_100_include_personal: String(configMap.budget_100_include_personal || '').toLowerCase() === 'true',
      couple_transfer_month_overrides: parseJsonObjectConfig(configMap.couple_transfer_month_overrides),
    },
    customCategories: getCustomCategories(configMap),
    categoryProposals: getCategoryProposals(configMap),
    predictedFutureExpenses: predictedFutureExpenses,
    incomeItems: incomeItems,
    futureExpenses: futureExpenses,
    reports: reports,
    rules: rules.map((r) => ({
      id: r.id,
      pattern: r.pattern,
      categoria: r.categoria,
      origine: r.origine,
    })),
    categories: {
      out: activeOutCats,
      in: CATEGORIES_IN,
      internal: CATEGORIES_INTERNAL,
    },
  };
}
