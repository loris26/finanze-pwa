import { STORAGE_KEYS, CATEGORIES_IN, CATEGORIES_OUT, LEGACY_CATEGORY_MAP } from './constants.js';
import { createInitialDemoState } from './demo-data.js';
import { computeDashboardFromState, computeAccountDetail } from './analytics.js';
import { round2, todayIso, addDaysIso, addMonthsIso } from './utils.js';

function normalizeDesc(s) {
  let out = String(s || '');
  try {
    out = out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  } catch (_) {}
  return out.trim().toLowerCase().replace(/\s+/g, ' ');
}

function lastDayOfMonthIso(ym) {
  const parts = String(ym || '').split('-');
  if (parts.length !== 2) return todayIso();
  const d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]), 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function parseDemoJsonArr(raw) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    return Array.isArray(arr) ? arr : [];
  } catch (_) {
    return [];
  }
}

function addDemoTokenUsage(state, source, inputTokens, outputTokens) {
  let usage = { total: 0, input: 0, output: 0, bySource: { categorizzazione: 0, chat: 0, report: 0 }, calls: 0, updatedAt: '' };
  try {
    const parsed = JSON.parse(String((state.config && state.config.ai_token_usage) || '{}'));
    if (parsed && typeof parsed === 'object') {
      usage = {
        total: Number(parsed.total) || 0,
        input: Number(parsed.input) || 0,
        output: Number(parsed.output) || 0,
        bySource: {
          categorizzazione: Number(parsed.bySource && parsed.bySource.categorizzazione) || 0,
          chat: Number(parsed.bySource && parsed.bySource.chat) || 0,
          report: Number(parsed.bySource && parsed.bySource.report) || 0,
        },
        calls: Number(parsed.calls) || 0,
        updatedAt: String(parsed.updatedAt || ''),
      };
    }
  } catch (_) {}
  const delta = inputTokens + outputTokens;
  usage.input += inputTokens;
  usage.output += outputTokens;
  usage.total += delta;
  usage.bySource[source] = (usage.bySource[source] || 0) + delta;
  usage.calls += 1;
  usage.updatedAt = new Date().toISOString();
  state.config.ai_token_usage = JSON.stringify(usage);
  return { usage, delta };
}

function migrateDemoState(state) {
  let dirty = false;
  if (state && Array.isArray(state.transactions)) {
    state.transactions.forEach((tx) => {
      if (tx && LEGACY_CATEGORY_MAP[tx.Categoria]) {
        tx.Categoria = LEGACY_CATEGORY_MAP[tx.Categoria];
        dirty = true;
      }
    });
  }
  if (state && Array.isArray(state.rules)) {
    state.rules.forEach((r) => {
      if (r && LEGACY_CATEGORY_MAP[r.categoria]) {
        r.categoria = LEGACY_CATEGORY_MAP[r.categoria];
        dirty = true;
      }
    });
  }
  if (state && state.config) {
    if (state.config.pac_mensile_prospetto === undefined) { state.config.pac_mensile_prospetto = '200'; dirty = true; }
    if (state.config.stipendio_prospetto === undefined) { state.config.stipendio_prospetto = ''; dirty = true; }
    if (state.config.pac_rendimento_attuale_pct === undefined) { state.config.pac_rendimento_attuale_pct = '0'; dirty = true; }
    if (state.config.pac_rendimento_atteso_pct === undefined) { state.config.pac_rendimento_atteso_pct = '0'; dirty = true; }
    if (state.config.pac_usa_rendimento_attuale === undefined) { state.config.pac_usa_rendimento_attuale = 'false'; dirty = true; }
    if (state.config.rimborsi_links === undefined) { state.config.rimborsi_links = '[]'; dirty = true; }
    if (state.config.categorie_out_config === undefined) { state.config.categorie_out_config = ''; dirty = true; }
  }
  if (state && Array.isArray(state.reports)) {
    state.reports.forEach((r) => {
      if (r && !r.tipoReport) { r.tipoReport = 'settimanale'; dirty = true; }
    });
  }
  if (dirty) saveDemoState(state);
  return state;
}

let _demoStateCache = null;
let _demoSaveTimer = null;
let _pendingLiveCache = null;
let _liveCacheTimer = null;

const DETAIL_CACHE_MAX = 40;
const DETAIL_CACHE_TTL_MS = 5 * 60 * 1000;
const TX_CACHE_MAX = 20;
const TX_CACHE_TTL_MS = 3 * 60 * 1000;
const _detailCache = new Map();
const _txListCache = new Map();

const READ_ONLY_ACTIONS = new Set(['getDashboard', 'getAccountDetail', 'getTransactions', 'aiChat']);

export function invalidateClientCaches() {
  _detailCache.clear();
  _txListCache.clear();
}

function lruGet(map, key, ttlMs) {
  const entry = map.get(key);
  if (!entry) return null;
  if (Date.now() - entry.ts > ttlMs) {
    map.delete(key);
    return null;
  }
  // Refresh LRU order
  map.delete(key);
  map.set(key, entry);
  return entry.value;
}

function lruSet(map, key, value, maxSize) {
  if (map.has(key)) map.delete(key);
  map.set(key, { value, ts: Date.now() });
  while (map.size > maxSize) {
    const oldest = map.keys().next().value;
    map.delete(oldest);
  }
}

function buildDetailCacheKey(settings, params = {}) {
  const mode = settings && settings.mode === 'live' ? 'live' : 'demo';
  const url = mode === 'live' ? String(settings.apiUrl || '').trim() : 'demo';
  const w = params.accountWeights && typeof params.accountWeights === 'object'
    ? `B${params.accountWeights.BBVA}_W${params.accountWeights.Webank}_R${params.accountWeights.Revolut}_P${params.accountWeights.PAC}_C${params.accountWeights.Contanti}`
    : '';
  return [
    mode,
    url,
    String(params.account || 'all'),
    String(params.preset || '12m'),
    String(params.startDate || ''),
    String(params.endDate || ''),
    String(params.category || 'all'),
    String(params.shareMode || '50'),
    w,
  ].join('|');
}

function buildTxCacheKey(settings, params = {}) {
  const mode = settings && settings.mode === 'live' ? 'live' : 'demo';
  const url = mode === 'live' ? String(settings.apiUrl || '').trim() : 'demo';
  return [
    mode,
    url,
    String(params.filter || 'pending'),
    String(params.account || 'all'),
    String(params.search || '').trim().toLowerCase(),
    String(params.page || 1),
    String(params.pageSize || 40),
  ].join('|');
}

export function hydrateDashboardPayload(dash) {
  if (!dash || !dash._sharedByMode || !dash.views) return dash;
  const modes = ['50', '100', 'custom'];
  const periods = ['3m', '6m', '12m', 'all'];
  for (let mi = 0; mi < modes.length; mi++) {
    const m = modes[mi];
    const shared = dash._sharedByMode[m];
    const modeViews = dash.views[m];
    if (!shared || !modeViews) continue;
    for (let pi = 0; pi < periods.length; pi++) {
      const v = modeViews[periods[pi]];
      if (!v) continue;
      if (v.alerts === undefined) v.alerts = shared.alerts || [];
      if (v.weeklyComparison === undefined) v.weeklyComparison = shared.weeklyComparison || null;
      if (v.categoryTrends === undefined) v.categoryTrends = shared.categoryTrends || null;
    }
  }
  return dash;
}

function flushDemoStateSave() {
  if (_demoSaveTimer) {
    clearTimeout(_demoSaveTimer);
    _demoSaveTimer = null;
  }
  if (_demoStateCache) {
    try {
      localStorage.setItem(STORAGE_KEYS.DEMO_STATE, JSON.stringify(_demoStateCache));
    } catch (_) {}
  }
}

function flushLiveCacheSave() {
  if (_liveCacheTimer) {
    clearTimeout(_liveCacheTimer);
    _liveCacheTimer = null;
  }
  if (_pendingLiveCache) {
    const payload = _pendingLiveCache;
    _pendingLiveCache = null;
    try {
      localStorage.setItem(STORAGE_KEYS.LIVE_CACHE, JSON.stringify(payload));
    } catch (_) {}
  }
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('pagehide', () => {
    flushDemoStateSave();
    flushLiveCacheSave();
  });
  window.addEventListener('beforeunload', () => {
    flushDemoStateSave();
    flushLiveCacheSave();
  });
}

function loadDemoState() {
  if (_demoStateCache) return _demoStateCache;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DEMO_STATE);
    if (raw) {
      _demoStateCache = migrateDemoState(JSON.parse(raw));
      return _demoStateCache;
    }
  } catch (_) {}
  const fresh = createInitialDemoState();
  _demoStateCache = fresh;
  saveDemoState(fresh, true);
  return fresh;
}

function saveDemoState(state, immediate = false) {
  _demoStateCache = state;
  invalidateClientCaches();
  if (immediate) {
    flushDemoStateSave();
    return;
  }
  if (_demoSaveTimer) clearTimeout(_demoSaveTimer);
  _demoSaveTimer = setTimeout(flushDemoStateSave, 150);
}

export function resetDemoState() {
  const fresh = createInitialDemoState();
  _demoStateCache = fresh;
  saveDemoState(fresh, true);
  return fresh;
}

export function loadLiveDashboardCache(settings) {
  if (!settings || settings.mode !== 'live' || !settings.apiUrl) return null;
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.LIVE_CACHE);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.apiUrl !== String(settings.apiUrl).trim() || !parsed.dashboard) return null;
    return { dashboard: hydrateDashboardPayload(parsed.dashboard), savedAt: parsed.savedAt || '' };
  } catch (_) {
    return null;
  }
}

export function saveLiveDashboardCache(settings, dashboard) {
  if (!settings || settings.mode !== 'live' || !settings.apiUrl || !dashboard) return;
  _pendingLiveCache = {
    apiUrl: String(settings.apiUrl).trim(),
    savedAt: new Date().toISOString(),
    dashboard,
  };
  if (_liveCacheTimer) clearTimeout(_liveCacheTimer);
  if (typeof requestIdleCallback === 'function') {
    requestIdleCallback(() => flushLiveCacheSave(), { timeout: 600 });
  } else {
    _liveCacheTimer = setTimeout(flushLiveCacheSave, 150);
  }
}

export function clearLiveDashboardCache() {
  _pendingLiveCache = null;
  if (_liveCacheTimer) {
    clearTimeout(_liveCacheTimer);
    _liveCacheTimer = null;
  }
  invalidateClientCaches();
  try {
    localStorage.removeItem(STORAGE_KEYS.LIVE_CACHE);
  } catch (_) {}
}

async function callBackendPost(settings, action, payload = {}, opts = {}) {
  const url = String(settings.apiUrl || '').trim();
  const token = String(settings.appToken || '').trim();
  if (!url || !token) {
    throw new Error('Configura URL Web App e App Token nelle Impostazioni.');
  }

  const wirePayload = (payload && typeof payload === 'object') ? { ...payload } : {};
  delete wirePayload.signal;
  if (action !== 'getAccountDetail' && action !== 'getTransactions' && action !== 'aiChat') {
    wirePayload.compact = true;
  }

  // Content-Type text/plain evita il preflight CORS OPTIONS su Google Apps Script
  const fetchOpts = {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({ action, token, payload: wirePayload }),
  };
  if (opts && opts.signal) fetchOpts.signal = opts.signal;

  const resp = await fetch(url, fetchOpts);

  if (!resp.ok) {
    throw new Error(`Errore HTTP ${resp.status} dal backend.`);
  }

  const data = await resp.json();
  if (!data || data.ok === false) {
    throw new Error((data && data.error) || 'Operazione rifiutata dal backend.');
  }
  if (!READ_ONLY_ACTIONS.has(action)) {
    invalidateClientCaches();
  }
  if (data.dashboard) {
    hydrateDashboardPayload(data.dashboard);
    saveLiveDashboardCache(settings, data.dashboard);
  }
  return data;
}

export async function pingBackend(apiUrl) {
  const url = String(apiUrl || '').trim();
  if (!url) throw new Error('Inserisci prima l’URL della Web App.');
  const resp = await fetch(url, { method: 'GET', redirect: 'follow' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const data = await resp.json();
  if (!data || !data.ok) throw new Error('Risposta healthcheck non valida.');
  return data;
}

export async function fetchDashboard(settings, { forceRefresh = false, accountWeights = null } = {}) {
  if (forceRefresh) invalidateClientCaches();
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    return computeDashboardFromState(state, 'demo', accountWeights ? { accountWeights } : {});
  }
  const reqPayload = {};
  if (forceRefresh) reqPayload.forceRefresh = true;
  if (accountWeights && typeof accountWeights === 'object') reqPayload.accountWeights = accountWeights;
  const res = await callBackendPost(settings, 'getDashboard', reqPayload);
  return res.dashboard;
}

export function getCachedAccountDetailSync(settings, params = {}) {
  const key = buildDetailCacheKey(settings, params);
  return lruGet(_detailCache, key, DETAIL_CACHE_TTL_MS);
}

export async function fetchAccountDetail(settings, params = {}, opts = {}) {
  const signal = (opts && opts.signal) || (params && params.signal);
  const cleanParams = { ...params };
  delete cleanParams.signal;
  const key = buildDetailCacheKey(settings, cleanParams);
  const cached = lruGet(_detailCache, key, DETAIL_CACHE_TTL_MS);
  if (cached) return cached;

  let detail;
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    detail = computeAccountDetail(state, cleanParams);
  } else {
    const res = await callBackendPost(settings, 'getAccountDetail', cleanParams, { signal });
    detail = res.detail;
  }
  if (detail) lruSet(_detailCache, key, detail, DETAIL_CACHE_MAX);
  return detail;
}

export async function syncDrive(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const pendingAI = state.transactions.filter(
      (t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0
    ).length;
    const sync = {
      filesProcessed: 2,
      fileNames: ['demo_bbva_domenica.xlsx', 'demo_revolut_domenica.csv'],
      imported: 0,
      duplicatesSkipped: 166,
      cancelledSkipped: 1,
      categorizedByRules: 0,
      categorizedByAI: 0,
      pendingAI,
      reportGenerated: false,
      warnings: ['Modalità Demo attiva: collega Google Apps Script per sincronizzare file reali da Drive.'],
    };
    state.config.ultimo_sync = new Date().toISOString();
    state.config.ultimo_sync_stats = JSON.stringify(sync);
    saveDemoState(state);
    return { sync, dashboard: computeDashboardFromState(state, 'demo') };
  }
  const res = await callBackendPost(settings, 'syncDrive');
  return { sync: res.sync, dashboard: res.dashboard };
}

export async function categorizePendingAI(settings, maxChunks = 1) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const pending = state.transactions.filter(
      (t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0
    );
    const batch = pending.slice(0, 6);
    batch.forEach((t) => {
      t.Fonte_Categoria = 'AI';
      t.Flag_Verifica = 'AI';
    });
    if (batch.length > 0) {
      addDemoTokenUsage(state, 'categorizzazione', batch.length * 48, batch.length * 14);
    }
    saveDemoState(state);
    const dash = computeDashboardFromState(state, 'demo');
    return {
      categorized: batch.length,
      remaining: dash.meta.categorizationProgress.pendingAI,
      totalExpenses: dash.meta.categorizationProgress.totalExpenses,
      categorizedExpenses: dash.meta.categorizationProgress.categorizedExpenses,
      pctComplete: dash.meta.categorizationProgress.pct,
      newProposals: 0,
      tokenUsage: dash.meta.tokenUsage,
      warning: batch.length > 0 ? 'Simulazione Demo chunk completata.' : 'Nessun movimento in attesa.',
      dashboard: dash,
    };
  }
  return callBackendPost(settings, 'categorizePendingAI', { maxChunks });
}

export async function resolveCategoryProposal(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const proposals = parseDemoJsonArr(state.config.proposte_categorie_ai);
    const target = proposals.find((p) => p.id === payload.id);
    if (!target) throw new Error('Proposta non trovata.');
    let updatedTx = 0;
    let approvedName = '';
    if (payload.decision === 'approve') {
      approvedName = String(payload.customName || target.nome || '').trim();
      const custom = parseDemoJsonArr(state.config.categorie_custom);
      if (!custom.some((c) => normalizeDesc(c) === normalizeDesc(approvedName))) {
        custom.push(approvedName);
        state.config.categorie_custom = JSON.stringify(custom);
      }
      const activeCfg = parseDemoJsonArr(state.config.categorie_out_config);
      if (activeCfg.length > 0 && !activeCfg.some((c) => normalizeDesc(c) === normalizeDesc(approvedName))) {
        activeCfg.push(approvedName);
        state.config.categorie_out_config = JSON.stringify(activeCfg);
      }
      const hashes = new Set((target.txHashes || []).map(String));
      state.transactions.forEach((tx) => {
        if (hashes.has(tx.ID_Hash)) {
          tx.Categoria = approvedName;
          tx.Fonte_Categoria = 'AI_Approvata';
          tx.Flag_Verifica = '';
          updatedTx++;
        }
      });
    }
    state.config.proposte_categorie_ai = JSON.stringify(proposals.filter((p) => p.id !== payload.id));
    saveDemoState(state);
    return { decision: payload.decision, approvedName, updatedTx, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'resolveCategoryProposal', payload);
}

export async function addCustomCategory(settings, name) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const clean = String(name || '').trim().slice(0, 32);
    if (clean.length < 2) throw new Error('Nome categoria non valido.');
    const custom = parseDemoJsonArr(state.config.categorie_custom);
    const active = getDemoActiveOutCategories(state);
    let changed = false;
    if (!custom.some((c) => normalizeDesc(c) === normalizeDesc(clean))) {
      custom.push(clean);
      state.config.categorie_custom = JSON.stringify(custom);
      changed = true;
    }
    if (String(state.config.categorie_out_config || '').trim() && !active.some((c) => normalizeDesc(c) === normalizeDesc(clean))) {
      active.push(clean);
      state.config.categorie_out_config = JSON.stringify(active);
      changed = true;
    }
    if (changed) saveDemoState(state);
    return { name: clean, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'addCustomCategory', { name });
}

export async function generateWeeklyReport(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    addDemoTokenUsage(state, 'report', 420, 190);
    const dash = computeDashboardFromState(state, 'demo');
    const view = dash.views['50']['3m'];
    const rep = {
      id: `REP_DEMO_${Date.now()}`,
      tipoReport: 'settimanale',
      dataGenerazione: `${todayIso()} ${new Date().toTimeString().slice(0, 8)}`,
      periodoDa: dash.meta.lastDate,
      periodoA: dash.meta.lastDate,
      riepilogo: `Report settimanale rigenerato in Demo: patrimonio netto personale ${view.kpis.netWorth.toFixed(0)}€, savings rate ${view.kpis.savingsRate.toFixed(1)}% e runway di ${view.kpis.runwayMonths.toFixed(1)} mesi.`,
      consigli: [
        'Controlla le categorie con variazioni positive negli ultimi 7 giorni.',
        'Mantieni regolare il versamento settimanale sul PAC.',
      ],
      alertAi: view.alerts.slice(0, 2).map((a) => a.message),
    };
    state.reports.unshift(rep);
    saveDemoState(state);
    return { report: rep, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'generateWeeklyReport');
}

export async function generateMonthlyReport(settings, payload = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    addDemoTokenUsage(state, 'report', 580, 240);
    const dash = computeDashboardFromState(state, 'demo');
    const v12 = dash.views['50']['12m'];
    const ct = v12.categoryTrends || { lastCompleteMonth: '', monthlyAlerts: [], window6m: [], window12m: [] };
    const ym = payload.month || ct.lastCompleteMonth || dash.meta.lastDate.slice(0, 7);
    const topUp = (ct.window6m || []).find((t) => t.direction === 'up');
    const topDown = (ct.window6m || []).find((t) => t.direction === 'down');
    const rep = {
      id: `REPM_DEMO_${Date.now()}`,
      tipoReport: 'mensile',
      dataGenerazione: `${todayIso()} ${new Date().toTimeString().slice(0, 8)}`,
      periodoDa: `${ym}-01`,
      periodoA: `${ym}-28`,
      riepilogo: `Report mensile ${ym} (Demo, vista 50%): patrimonio netto ${v12.kpis.netWorth.toFixed(0)}€, savings rate ${v12.kpis.savingsRate.toFixed(1)}%. ${topUp ? `${topUp.category} mostra una tendenza in aumento su 6 mesi (+${Math.round(topUp.deltaPct)}%).` : 'Spese bilanciate rispetto ai mesi precedenti.'}${topDown ? ` ${topDown.category} è invece in calo (${Math.round(topDown.deltaPct)}%).` : ''}`,
      consigli: [
        topUp ? `Rivedi il budget mensile per ${topUp.category}.` : 'Mantieni l’attuale disciplina di spesa mensile.',
        'Aggiorna manualmente il rendimento attuale da Trade Republic nel Prospetto Futuro.',
        'Controlla le spese ricorrenti in Cash & Future prima del mese prossimo.',
      ],
      alertAi: [...(ct.monthlyAlerts || []).slice(0, 2), ...(ct.window6m || []).slice(0, 2)].map((a) => a.message),
    };
    state.reports.unshift(rep);
    saveDemoState(state);
    return { report: rep, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'generateMonthlyReport', payload);
}

export async function reclassifyTransactions(settings, payload = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    let migrated = 0;
    state.transactions.forEach((tx) => {
      if (LEGACY_CATEGORY_MAP[tx.Categoria]) {
        tx.Categoria = LEGACY_CATEGORY_MAP[tx.Categoria];
        migrated++;
      }
    });
    state.rules.forEach((r) => {
      if (LEGACY_CATEGORY_MAP[r.categoria]) r.categoria = LEGACY_CATEGORY_MAP[r.categoria];
    });
    saveDemoState(state);
    return {
      ok: true,
      partnerFixed: 0,
      reclassifiedByRules: migrated,
      queuedForAI: state.transactions.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0).length,
      manualMigrated: 0,
      dashboard: computeDashboardFromState(state, 'demo'),
    };
  }
  return callBackendPost(settings, 'reclassifyTransactions', payload);
}

export async function requeueAltroForSearch(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const protectedSrc = new Set(['Manuale', 'Regola', 'Regola_BBVA', 'Regola_Webank', 'Regola_Revolut', 'Regola_Affitto', 'Regola_TR']);
    let queuedForAI = 0;
    state.transactions.forEach((tx) => {
      if (tx.Tipo === 'Uscita' && tx.Importo_Netto < 0 && (tx.Categoria === 'Altro' || tx.Categoria === 'Regali & Altro') && !protectedSrc.has(tx.Fonte_Categoria)) {
        tx.Categoria = 'Altro';
        tx.Fonte_Categoria = 'Da_Categorizzare';
        tx.Flag_Verifica = '';
        queuedForAI++;
      }
    });
    saveDemoState(state);
    return { ok: true, queuedForAI, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'requeueAltroForSearch');
}

function runDemoChatQueries(state, dash, mode, message) {
  const q = normalizeDesc(message);
  const queriesExecuted = [];
  const v = dash.views[mode]['12m'];
  const pb = dash.projectionBase[mode];
  const revFactor = mode === '50' ? 0.5 : 1.0;

  const yearMatch = q.match(/\b(202\d)\b/);
  const targetYear = yearMatch ? yearMatch[1] : '';
  const matchedCat = (dash.categories.out || []).find((c) => {
    const cn = normalizeDesc(c);
    return cn.length >= 3 && (q.includes(cn) || cn.split(/\s*&\s*|\s+/).some((tok) => tok.length >= 4 && q.includes(tok)));
  });

  if (matchedCat) {
    const args = { category: matchedCat, type: 'Uscita', ...(targetYear ? { startDate: `${targetYear}-01-01`, endDate: `${targetYear}-12-31` } : {}) };
    queriesExecuted.push({ name: 'query_transactions', args });
    queriesExecuted.push({ name: 'aggregate_by', args: { groupBy: 'month', category: matchedCat } });

    const rows = state.transactions.filter((t) =>
      t.Tipo === 'Uscita'
      && normalizeDesc(t.Categoria) === normalizeDesc(matchedCat)
      && (!targetYear || String(t.Data || '').startsWith(targetYear))
    );
    const total = round2(rows.reduce((s, t) => s + Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0), 0));
    const topRows = rows
      .slice()
      .sort((a, b) => Math.abs(b.Importo_Netto) - Math.abs(a.Importo_Netto))
      .slice(0, 4)
      .map((t) => `• ${t.Data} · ${t.Descrizione}: ${(Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0)).toFixed(2)}€ (${t.Conto})`)
      .join('\n');
    return {
      queriesExecuted,
      reply: `Query su "${matchedCat}"${targetYear ? ` (${targetYear})` : ''} — vista ${mode}%:\n• Movimenti trovati: ${rows.length}\n• Totale lordo categoria: ${total.toFixed(2)}€\n${topRows ? `\nPrincipali movimenti:\n${topRows}` : ''}\n\nCollega Apps Script + GEMINI_API_KEY per analisi libere con Gemini function calling.`,
    };
  }

  if (q.includes('budget') || q.includes('coppia') || q.includes('partner') || q.includes('rimbors')) {
    queriesExecuted.push({ name: 'query_future_and_budget', args: {} });
    const b = dash.currentMonthBudget[mode];
    const cb = dash.currentMonthCoupleBalance;
    const pend = (dash.refundMatching && dash.refundMatching.pending) ? dash.refundMatching.pending.length : 0;
    return {
      queriesExecuted,
      reply: `Riepilogo Budget & Coppia (Demo, vista ${mode}%):\n• Budget mese ${b.month}: speso ${b.totalBudgetedSpent.toFixed(0)}€ / ${b.totalBudget.toFixed(0)}€ (${b.overallPct.toFixed(0)}%) — residuo giornaliero consigliato ${b.dailyRecommended.toFixed(2)}€\n• Bilancio Coppia ${cb.month} (Revolut): Tu ${cb.userTotal.toFixed(0)}€ vs Partner ${cb.partnerTotal.toFixed(0)}€ (diff ${cb.diff >= 0 ? '+' : ''}${cb.diff.toFixed(0)}€)\n• Rimborsi in attesa di verifica: ${pend}`,
    };
  }

  if (q.includes('ricorr') || q.includes('affitt') || q.includes('fiss')) {
    queriesExecuted.push({ name: 'query_future_and_budget', args: {} });
    const rec = (dash.predictedFutureExpenses || []).slice(0, 4).map((p) => {
      const amt = mode === '50' ? p.medianAmount50 : p.medianAmount100;
      return `• ${p.titolo} (${p.ricorrenza}): ${amt.toFixed(2)}€ — prossima ${p.nextDate}`;
    }).join('\n');
    return {
      queriesExecuted,
      reply: `Ecco le principali spese ricorrenti rilevate (Demo, vista ${mode}%):\n${rec || '• Nessuna ricorrenza attiva rilevata.'}\n\nNota: l'affitto in categoria Casa è automaticamente escluso dagli alert "Spesa elevata".`,
    };
  }

  if (q.includes('prospett') || q.includes('futur') || q.includes('pac') || q.includes('203')) {
    queriesExecuted.push({ name: 'get_cashflow_summary', args: {} });
    return {
      queriesExecuted,
      reply: `Stima sintetica (Demo, vista ${mode}%):\n• Entrate medie mensili: ${pb.avgMonthlyIncome.toFixed(0)}€\n• Spese medie mensili: ${pb.avgMonthlyExpenses.toFixed(0)}€\n• Versamento PAC medio: ${pb.pacMonthly.toFixed(0)}€/mese\n• Flusso liquido residuo: ${pb.netLiquidSavingsMonthly.toFixed(0)}€/mese\n• PAC attuale (versato): ${dash.silosBase.pacContributed.toFixed(0)}€ · valore attivo: ${dash.silosBase.pac.toFixed(0)}€`,
    };
  }

  queriesExecuted.push({ name: 'get_cashflow_summary', args: { startDate: v.startDate, endDate: v.endDate } });
  queriesExecuted.push({ name: 'aggregate_by', args: { groupBy: 'category', topN: 4 } });
  const topCats = v.categories.slice(0, 4).map((c) => `• ${c.name}: ${c.amount.toFixed(0)}€ (${c.pct.toFixed(1)}%)`).join('\n');
  if (q.includes('consigl') || q.includes('risparm')) {
    return {
      queriesExecuted,
      reply: `Analisi budget Demo (vista ${mode}%):\n• Savings Rate (${mode === '100' ? 'Coppia, incl. Partner' : 'personale 50%'}): ${v.kpis.savingsRate.toFixed(1)}%\n• Autonomia liquidità: ${v.kpis.runwayMonths.toFixed(1)} mesi\n• Top categorie uscite (12M):\n${topCats}\n\nSuggerimento: prova a fissare un tetto settimanale su Bar & Caffè, Ristoranti & Delivery e Shopping & Tech.`,
    };
  }

  return {
    queriesExecuted,
    reply: `Risposta Demo (vista ${mode}%, ultimi 12 mesi):\n• Patrimonio Netto: ${v.kpis.netWorth.toFixed(0)}€ (Liquidità ${v.kpis.liquidity.toFixed(0)}€ + PAC ${dash.silosBase.pac.toFixed(0)}€)\n• Spese nette totali: ${v.kpis.netExpenses.toFixed(0)}€ (BBVA ${v.accountDetails.BBVA.netExpenses.toFixed(0)}€, Webank ${v.accountDetails.Webank.netExpenses.toFixed(0)}€, Revolut ${v.accountDetails.Revolut.netExpenses.toFixed(0)}€, Contanti ${v.accountDetails.Contanti.netExpenses.toFixed(0)}€)\n• Giroconti BBVA→Webank: ${(v.flows.toWebank || 0).toFixed(0)}€\n• Categorie principali:\n${topCats}\n\nCollega Google Apps Script + GEMINI_API_KEY per interrogare i tuoi movimenti reali con Gemini.`,
  };
}

export async function sendAiChat(settings, { message, history = [], shareMode = '50' } = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const dash = computeDashboardFromState(state, 'demo');
    const mode = shareMode === '100' ? '100' : '50';
    const { reply, queriesExecuted } = runDemoChatQueries(state, dash, mode, message);

    const q = normalizeDesc(message);
    const inTok = Math.max(240, 320 + q.length * 2 + history.length * 60);
    const outTok = Math.max(70, Math.round(reply.length / 3.5));
    const { usage } = addDemoTokenUsage(state, 'chat', inTok, outTok);
    saveDemoState(state);
    return {
      reply,
      queriesExecuted,
      usage: { promptTokenCount: inTok, candidatesTokenCount: outTok, totalTokenCount: inTok + outTok },
      tokenUsage: usage,
      isDemo: true,
    };
  }
  return callBackendPost(settings, 'aiChat', { message, history, shareMode });
}

export async function fetchTransactions(settings, { filter = 'pending', account = 'all', search = '', page = 1, pageSize = 40 } = {}, opts = {}) {
  const cleanParams = { filter, account, search, page, pageSize };
  const key = buildTxCacheKey(settings, cleanParams);
  const cached = lruGet(_txListCache, key, TX_CACHE_TTL_MS);
  if (cached) return cached;

  let res;
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    let list = state.transactions.slice();
    const q = String(search || '').trim().toLowerCase();

    if (account !== 'all') list = list.filter((t) => t.Conto === account);
    if (filter === 'review') {
      list = list.filter((t) =>
        t.Flag_Verifica === 'Verifica' ||
        t.Flag_Verifica === 'AI' ||
        t.Fonte_Categoria === 'AI' ||
        (t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0)
      );
    } else if (filter === 'pending') {
      list = list.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0);
    } else if (filter === 'verifica') {
      list = list.filter((t) => t.Flag_Verifica === 'Verifica');
    } else if (filter === 'ai') {
      list = list.filter((t) => t.Fonte_Categoria === 'AI');
    } else if (filter === 'cash') {
      list = list.filter((t) => t.Conto === 'Contanti');
    } else if (filter === 'out') {
      list = list.filter((t) => t.Tipo === 'Uscita');
    } else if (filter === 'in') {
      list = list.filter((t) =>
        t.Tipo === 'Entrata' ||
        t.Tipo === 'Entrata_Partner' ||
        t.Tipo === 'Entrata_Rimborso' ||
        t.Tipo === 'Entrata_AltraCarta'
      );
    } else if (filter === 'transfers') {
      list = list.filter((t) =>
        t.Tipo === 'Giroconto' ||
        t.Tipo === 'Giroconto_In' ||
        t.Tipo === 'Versamento_PAC'
      );
    }
    if (q) {
      list = list.filter((t) =>
        String(t.Descrizione || '').toLowerCase().includes(q) ||
        String(t.Categoria || '').toLowerCase().includes(q) ||
        String(t.Conto || '').toLowerCase().includes(q) ||
        String(t.Data || '').toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => {
      const ka = String(a.Timestamp || a.Data || '');
      const kb = String(b.Timestamp || b.Data || '');
      return kb < ka ? -1 : (kb > ka ? 1 : 0);
    });
    const total = list.length;
    const start = (page - 1) * pageSize;
    res = { items: list.slice(start, start + pageSize), total, page, pageSize };
  } else {
    res = await callBackendPost(settings, 'getTransactions', cleanParams, opts);
  }
  if (res) lruSet(_txListCache, key, res, TX_CACHE_MAX);
  return res;
}

export async function addCashTransaction(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const amountAbs = round2(Math.abs(Number(payload.amount)));
    if (amountAbs <= 0) throw new Error('Inserisci un importo valido maggiore di zero.');
    const signed = payload.direction === 'Entrata' ? amountAbs : -amountAbs;
    const tx = {
      ID_Hash: `DEMO_CASH_${Date.now()}`,
      Data: payload.date || todayIso(),
      Timestamp: `${payload.date || todayIso()} ${new Date().toTimeString().slice(0, 8)}`,
      Conto: 'Contanti',
      Tipo: payload.direction === 'Entrata' ? 'Entrata' : 'Uscita',
      Conto_Destinazione: '',
      Descrizione: payload.note || (payload.direction === 'Entrata' ? 'Entrata contanti' : 'Spesa contanti'),
      Dettaglio_Raw: 'Manuale',
      Importo_Lordo: signed,
      Costo: 0,
      Importo_Netto: signed,
      Saldo_Dopo: null,
      Categoria: payload.category,
      Fonte_Categoria: 'Manuale',
      Flag_Verifica: '',
    };
    state.transactions.push(tx);
    saveDemoState(state);
    return { idHash: tx.ID_Hash, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'addCashTransaction', payload);
}

export async function reconcileCashBalance(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const target = round2(Number(payload.targetBalance));
    if (!Number.isFinite(target) || target < 0) {
      throw new Error('Inserisci un saldo reale valido (0 o superiore).');
    }
    const dash = computeDashboardFromState(state, 'demo');
    const currentCash = dash.silosBase.contanti;
    const delta = round2(target - currentCash);
    if (Math.abs(delta) < 0.01) {
      return { adjusted: 0, newBalance: currentCash, dashboard: dash };
    }
    const dateIso = payload.date || todayIso();
    const note = String(payload.note || 'Spese generiche pregresse (allineamento saldo contanti)').trim();
    const category = String(payload.category || (delta < 0 ? 'Altro' : 'Extra (13ª / 14ª / Regali)')).trim();
    state.transactions.push({
      ID_Hash: `DEMO_RECON_${Date.now()}`,
      Data: dateIso,
      Timestamp: `${dateIso} ${new Date().toTimeString().slice(0, 8)}`,
      Conto: 'Contanti',
      Tipo: delta < 0 ? 'Uscita' : 'Entrata',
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
    });
    saveDemoState(state);
    return { adjusted: delta, newBalance: target, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'reconcileCashBalance', payload);
}

export async function updateTransactionCategory(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const target = state.transactions.find((t) => t.ID_Hash === payload.idHash);
    if (!target) throw new Error('Movimento non trovato.');

    const applyChange = (tx, cat) => {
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
      } else if (CATEGORIES_IN.includes(cat)) {
        tx.Tipo = tx.Conto === 'Revolut' && tx.Tipo === 'Entrata_Partner' ? 'Entrata_Partner' : 'Entrata';
        tx.Conto_Destinazione = '';
      } else {
        tx.Tipo = 'Uscita';
        tx.Conto_Destinazione = '';
      }
    };

    applyChange(target, payload.category);
    let updatedCount = 1;

    if (payload.saveRule && payload.saveRule.pattern) {
      const pattern = String(payload.saveRule.pattern).trim();
      const re = new RegExp(pattern, 'i');
      state.rules.push({
        id: `M_DEMO_${Date.now()}`,
        pattern,
        categoria: payload.category,
        origine: 'Manuale',
      });
      if (payload.saveRule.applyExisting) {
        state.transactions.forEach((tx) => {
          if (tx.ID_Hash !== target.ID_Hash && tx.Fonte_Categoria !== 'Manuale' && re.test(tx.Descrizione)) {
            applyChange(tx, payload.category);
            updatedCount++;
          }
        });
      }
    }

    saveDemoState(state);
    return { updatedCount, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'updateTransaction', payload);
}

export async function saveFutureExpense(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const ricRaw = String(payload.ricorrenza || 'singola').toLowerCase();
    const ric = ['mensile', 'bimestrale', 'annuale'].includes(ricRaw) ? ricRaw : 'singola';
    const existing = payload.id ? state.futureExpenses.find((x) => x.id === payload.id) : null;
    const clean = {
      id: payload.id || `SF_DEMO_${Date.now()}`,
      titolo: String(payload.titolo || '').trim(),
      importo: round2(Math.abs(Number(payload.importo))),
      dataPrevista: payload.dataPrevista,
      ricorrenza: ric,
      note: String(payload.note || '').trim(),
      attiva: payload.attiva !== false,
      origine: payload.origine || (existing && existing.origine) || 'Manuale',
      stato: payload.stato || (existing && existing.stato) || (payload.attiva === false ? 'Avvenuta' : 'Confermata'),
      patternMatch: payload.patternMatch !== undefined ? payload.patternMatch : ((existing && existing.patternMatch) || ''),
      contoPrevisto: payload.contoPrevisto !== undefined ? payload.contoPrevisto : ((existing && existing.contoPrevisto) || ''),
    };
    if (!clean.titolo || clean.importo <= 0 || !clean.dataPrevista) {
      throw new Error('Compila titolo, importo e data prevista.');
    }
    const idx = state.futureExpenses.findIndex((x) => x.id === clean.id);
    if (idx >= 0) state.futureExpenses[idx] = clean;
    else state.futureExpenses.push(clean);
    saveDemoState(state);
    return { id: clean.id, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'saveFutureExpense', payload);
}

export async function deleteFutureExpense(settings, id) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    state.futureExpenses = state.futureExpenses.filter((x) => x.id !== id);
    saveDemoState(state);
    return { dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'deleteFutureExpense', { id });
}

export async function confirmPredictedExpense(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const patternKey = normalizeDesc(payload.patternKey || payload.titolo);
    const exists = state.futureExpenses.find(
      (x) => x.stato !== 'Scartata' && normalizeDesc(x.patternMatch || x.titolo) === patternKey
    );
    if (!exists) {
      const isCatEst = patternKey.startsWith('cat:');
      state.futureExpenses.push({
        id: `${isCatEst ? 'SF_CAT_DEMO_' : 'SF_AUTO_DEMO_'}${Date.now()}`,
        titolo: String(payload.titolo || '').trim(),
        importo: round2(Math.abs(Number(payload.importo))),
        dataPrevista: payload.dataPrevista || todayIso(),
        ricorrenza: ['mensile', 'bimestrale', 'annuale'].includes(String(payload.ricorrenza).toLowerCase())
          ? String(payload.ricorrenza).toLowerCase()
          : 'mensile',
        note: isCatEst
          ? `Budget mensile stimato per categoria (${payload.titolo})`
          : `Stima confermata da storico (${payload.category || 'Ricorrente'})`,
        attiva: true,
        origine: isCatEst ? 'Stima_Categoria' : 'Stima_Auto',
        stato: 'Confermata',
        patternMatch: patternKey,
        contoPrevisto: isCatEst ? '' : String(payload.account || ''),
      });
      saveDemoState(state);
    }
    return { dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'confirmPredictedExpense', payload);
}

export async function dismissPredictedExpense(settings, patternKey) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const key = normalizeDesc(patternKey);
    const dismissed = parseDemoJsonArr(state.config.stime_scartate);
    if (key && !dismissed.includes(key)) {
      dismissed.push(key);
      state.config.stime_scartate = JSON.stringify(dismissed);
      saveDemoState(state);
    }
    return { dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'dismissPredictedExpense', { patternKey });
}

export async function reconcileFutureExpenses(settings, autoDeleteManual = false) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const bankTx = state.transactions.filter((t) => t.Conto === 'BBVA' || t.Conto === 'Webank' || t.Conto === 'Revolut');
    const refDate = bankTx.reduce((m, t) => (t.Data > m ? t.Data : m), '');
    let verifiedCount = 0;
    let removedCount = 0;
    let missedManualCount = 0;
    const kept = [];

    state.futureExpenses.forEach((f) => {
      if (f.attiva === false || f.stato !== 'Confermata' || !refDate) {
        kept.push(f);
        return;
      }
      const isCatEst = f.origine === 'Stima_Categoria' || normalizeDesc(f.patternMatch || '').startsWith('cat:');
      if (isCatEst) {
        const ym = f.dataPrevista.slice(0, 7);
        if (refDate < addDaysIso(lastDayOfMonthIso(ym), 2)) {
          kept.push(f);
          return;
        }
        const catNorm = normalizeDesc(String(f.patternMatch || f.titolo).replace(/^cat:/i, ''));
        let a50 = 0;
        let a100 = 0;
        state.transactions.forEach((t) => {
          if (t.Tipo !== 'Uscita' || t.Data.slice(0, 7) !== ym) return;
          if (normalizeDesc(t.Categoria) !== catNorm) return;
          const abs = Math.abs(t.Importo_Netto);
          a100 = round2(a100 + abs);
          a50 = round2(a50 + abs * (t.Conto === 'Revolut' ? 0.5 : 1.0));
        });
        if (a100 > 0) {
          const cleanNote = String(f.note || '').replace(/\s*·?\s*✓\s*Mese\s+\d{4}-\d{2}.*$/i, '').trim();
          let nextDate = addMonthsIso(`${ym}-01`, 1);
          let guard = 0;
          while (refDate >= addDaysIso(lastDayOfMonthIso(nextDate.slice(0, 7)), 2) && guard < 24) {
            nextDate = addMonthsIso(nextDate, 1);
            guard++;
          }
          f.dataPrevista = nextDate;
          f.note = [cleanNote, `✓ Mese ${ym}: ${a50.toFixed(0)}€ (50%) / ${a100.toFixed(0)}€ (100%)`].filter(Boolean).join(' · ');
          verifiedCount++;
          kept.push(f);
        } else {
          removedCount++;
        }
        return;
      }
      if (refDate < addDaysIso(f.dataPrevista, 3)) {
        kept.push(f);
        return;
      }
      const winStart = addDaysIso(f.dataPrevista, -4);
      const winEnd = addDaysIso(f.dataPrevista, 4);
      const pat = normalizeDesc(f.patternMatch || f.titolo);
      const tol = Math.max(5, round2(f.importo * 0.15));
      const match = state.transactions.find((t) => {
        if (t.Tipo !== 'Uscita' || t.Data < winStart || t.Data > winEnd) return false;
        if (f.contoPrevisto && t.Conto !== f.contoPrevisto) return false;
        const amtAbs = Math.abs(t.Importo_Netto);
        const amtMatch = Math.abs(amtAbs - f.importo) <= tol ||
          (t.Conto === 'Revolut' && Math.abs(round2(amtAbs * 0.5) - f.importo) <= tol);
        if (!amtMatch) return false;
        const d = normalizeDesc(t.Descrizione);
        return d.includes(pat) || pat.includes(d);
      });
      if (match) {
        const cleanNote = String(f.note || '').replace(/\s*·?\s*✓\s*(Verificata|Avvenuta).*$/i, '').trim();
        if (['mensile', 'bimestrale', 'annuale'].includes(f.ricorrenza)) {
          const step = f.ricorrenza === 'mensile' ? 1 : (f.ricorrenza === 'bimestrale' ? 2 : 12);
          let nextDate = addMonthsIso(f.dataPrevista, step);
          while (nextDate <= refDate) nextDate = addMonthsIso(nextDate, step);
          f.dataPrevista = nextDate;
          f.note = [cleanNote, `✓ Verificata il ${match.Data}`].filter(Boolean).join(' · ');
        } else {
          f.attiva = false;
          f.stato = 'Avvenuta';
          f.note = [cleanNote, `✓ Avvenuta il ${match.Data}`].filter(Boolean).join(' · ');
        }
        verifiedCount++;
        kept.push(f);
      } else if (f.origine === 'Stima_Auto' || autoDeleteManual) {
        removedCount++;
      } else {
        missedManualCount++;
        kept.push(f);
      }
    });
    state.futureExpenses = kept;
    saveDemoState(state);
    return { verifiedCount, removedCount, missedManualCount, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'reconcileFutureExpenses', { autoDeleteManual });
}

export async function saveConfigValues(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    [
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
      'fondo_emergenza_data_obiettivo',
    ].forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(payload, k)) {
        state.config[k] = payload[k] === '' ? '' : String(payload[k]);
      }
    });
    if (Object.prototype.hasOwnProperty.call(payload, 'pac_usa_rendimento_attuale')) {
      const bv = payload.pac_usa_rendimento_attuale;
      state.config.pac_usa_rendimento_attuale = (bv === true || String(bv).toLowerCase() === 'true') ? 'true' : 'false';
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'budget_100_include_personal')) {
      const bv = payload.budget_100_include_personal;
      state.config.budget_100_include_personal = (bv === true || String(bv).toLowerCase() === 'true') ? 'true' : 'false';
    }
    if (Object.prototype.hasOwnProperty.call(payload, 'forfait_mode')) {
      const m = String(payload.forfait_mode || 'spread').toLowerCase();
      state.config.forfait_mode = (m === 'exclude' || m === 'raw') ? m : 'spread';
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
        state.config[jk] = typeof val === 'string' ? val : JSON.stringify(val || {});
      }
    });
    saveDemoState(state);
    return { dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'saveConfig', payload);
}

function applyCategoryChangeDemo(tx, cat) {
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
  } else if (CATEGORIES_IN.includes(cat)) {
    tx.Tipo = tx.Conto === 'Revolut' && tx.Tipo === 'Entrata_Partner' ? 'Entrata_Partner' : 'Entrata';
    tx.Conto_Destinazione = '';
  } else {
    tx.Tipo = 'Uscita';
    tx.Conto_Destinazione = '';
  }
}

export async function updateCashTransaction(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const target = state.transactions.find((t) => t.ID_Hash === payload.idHash);
    if (!target) throw new Error('Movimento non trovato.');
    if (target.Conto !== 'Contanti') throw new Error('Solo i movimenti Contanti possono essere modificati qui.');
    const amountAbs = round2(Math.abs(Number(payload.amount)));
    if (amountAbs <= 0) throw new Error('Inserisci un importo valido maggiore di zero.');
    const direction = payload.direction === 'Entrata' ? 'Entrata' : 'Uscita';
    const dateIso = payload.date || target.Data || todayIso();
    const signed = direction === 'Entrata' ? amountAbs : -amountAbs;
    const note = String(payload.note || (direction === 'Entrata' ? 'Entrata contanti' : 'Spesa contanti')).trim();
    const category = String(payload.category || (direction === 'Entrata' ? 'Extra (13ª / 14ª / Regali)' : 'Altro')).trim();
    target.Data = dateIso;
    target.Timestamp = `${dateIso} ${String(target.Timestamp || '').slice(11, 19) || new Date().toTimeString().slice(0, 8)}`;
    target.Tipo = direction;
    target.Descrizione = note;
    target.Dettaglio_Raw = 'Manuale | ' + note;
    target.Importo_Lordo = signed;
    target.Costo = 0;
    target.Importo_Netto = signed;
    target.Categoria = category;
    target.Fonte_Categoria = 'Manuale';
    target.Flag_Verifica = '';
    saveDemoState(state);
    return { idHash: target.ID_Hash, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'updateCashTransaction', payload);
}

export async function deleteCashTransaction(settings, idHash) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const idx = state.transactions.findIndex((t) => t.ID_Hash === idHash);
    if (idx === -1) throw new Error('Movimento non trovato.');
    if (state.transactions[idx].Conto !== 'Contanti') {
      throw new Error('Solo i movimenti Contanti possono essere eliminati.');
    }
    state.transactions.splice(idx, 1);
    saveDemoState(state);
    return { deleted: true, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'deleteCashTransaction', { idHash });
}

export async function saveRule(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const rawPattern = String(payload.pattern || '').trim();
    const categoria = String(payload.categoria || payload.category || '').trim();
    if (!rawPattern) throw new Error('Inserisci un pattern regex valido.');
    if (!categoria) throw new Error('Seleziona una categoria.');
    const re = new RegExp(rawPattern, 'i');
    const existing = payload.id ? state.rules.find((r) => r.id === payload.id) : null;
    let ruleId = payload.id || `M_DEMO_${Date.now()}`;
    if (existing) {
      existing.pattern = rawPattern;
      existing.categoria = categoria;
    } else {
      state.rules.push({ id: ruleId, pattern: rawPattern, categoria, origine: 'Manuale' });
    }
    let updatedCount = 0;
    if (payload.applyExisting) {
      state.transactions.forEach((tx) => {
        if (tx.Fonte_Categoria === 'Manuale') return;
        if (re.test(tx.Descrizione) || re.test(tx.Dettaglio_Raw || '')) {
          applyCategoryChangeDemo(tx, categoria);
          updatedCount++;
        }
      });
    }
    saveDemoState(state);
    return { id: ruleId, updatedCount, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'saveRule', payload);
}

export async function deleteRule(settings, id) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    state.rules = (state.rules || []).filter((r) => r.id !== id);
    saveDemoState(state);
    return { deleted: true, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'deleteRule', { id });
}

function getDemoActiveOutCategories(state) {
  const raw = String((state.config && state.config.categorie_out_config) || '').trim();
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        if (!parsed.some((c) => normalizeDesc(c) === 'altro')) parsed.push('Altro');
        return parsed;
      }
    } catch (_) {}
  }
  const seen = new Set();
  const out = [];
  [...CATEGORIES_OUT, ...parseDemoJsonArr(state.config && state.config.categorie_custom)].forEach((c) => {
    const clean = String(c || '').trim();
    const k = normalizeDesc(clean);
    if (clean && !seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  });
  if (!seen.has('altro')) out.push('Altro');
  return out;
}

export async function resolveRefundMatch(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const refundId = String((payload && payload.refundId) || '').trim();
    const status = String((payload && payload.status) || '').trim().toLowerCase();
    if (!refundId) throw new Error('ID rimborso mancante.');
    if (!['verified', 'ignored', 'reset'].includes(status)) {
      throw new Error('Stato rimborso non valido.');
    }
    const expenseIds = Array.isArray(payload.expenseIds)
      ? payload.expenseIds.map((x) => String(x || '').trim()).filter(Boolean)
      : [];
    const links = parseDemoJsonArr(state.config.rimborsi_links).filter((l) => String(l.refundId) !== refundId);
    if (status === 'verified') {
      links.push({ refundId, status: 'verified', expenseIds, updatedAt: new Date().toISOString() });
    } else if (status === 'ignored') {
      links.push({ refundId, status: 'ignored', expenseIds: [], updatedAt: new Date().toISOString() });
    }
    state.config.rimborsi_links = JSON.stringify(links);
    saveDemoState(state);
    return { ok: true, refundId, status, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'resolveRefundMatch', payload);
}

export async function renameCategory(settings, { oldName, newName } = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const oldClean = String(oldName || '').trim();
    const newClean = String(newName || '').trim().slice(0, 32);
    if (!oldClean || newClean.length < 2) {
      throw new Error('Specificare nome attuale e nuovo nome categoria valido.');
    }
    const oldNorm = normalizeDesc(oldClean);
    const newNorm = normalizeDesc(newClean);
    if (oldNorm === 'altro') {
      throw new Error('La categoria di sistema "Altro" non può essere rinominata.');
    }
    if (oldNorm === newNorm) {
      return { ok: true, renamed: false, dashboard: computeDashboardFromState(state, 'demo') };
    }
    const active = getDemoActiveOutCategories(state);
    const idx = active.findIndex((c) => normalizeDesc(c) === oldNorm);
    if (idx === -1) throw new Error(`Categoria non trovata: ${oldClean}`);
    if (active.some((c, i) => i !== idx && normalizeDesc(c) === newNorm)) {
      throw new Error(`Esiste già una categoria con questo nome: ${newClean}`);
    }
    const nextActive = active.map((c, i) => (i === idx ? newClean : c));
    const custom = parseDemoJsonArr(state.config.categorie_custom).map((c) => (normalizeDesc(c) === oldNorm ? newClean : c));
    state.config.categorie_out_config = JSON.stringify(nextActive);
    state.config.categorie_custom = JSON.stringify(custom);

    let updatedTx = 0;
    (state.transactions || []).forEach((tx) => {
      if (normalizeDesc(tx.Categoria) === oldNorm) {
        tx.Categoria = newClean;
        updatedTx++;
      }
    });
    let updatedRules = 0;
    (state.rules || []).forEach((r) => {
      if (normalizeDesc(r.categoria) === oldNorm) {
        r.categoria = newClean;
        updatedRules++;
      }
    });
    let updatedFuture = 0;
    const oldPattern = `cat:${oldNorm}`;
    const newPattern = `cat:${newNorm}`;
    (state.futureExpenses || []).forEach((f) => {
      const isCatBudget = String(f.origine || '') === 'Stima_Categoria' || normalizeDesc(f.patternMatch || '') === oldPattern;
      if (isCatBudget && (normalizeDesc(f.titolo) === oldNorm || normalizeDesc(f.patternMatch || '') === oldPattern)) {
        f.titolo = newClean;
        f.note = `Budget mensile stimato per categoria (${newClean})`;
        f.patternMatch = newPattern;
        updatedFuture++;
      }
    });
    saveDemoState(state);
    return { ok: true, renamed: true, oldName: oldClean, newName: newClean, updatedTx, updatedRules, updatedFuture, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'renameCategory', { oldName, newName });
}

export async function deleteCategory(settings, { name, reassignTo = 'Altro' } = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const clean = String(name || '').trim();
    if (!clean) throw new Error('Nome categoria mancante.');
    const targetNorm = normalizeDesc(clean);
    if (targetNorm === 'altro') {
      throw new Error('La categoria di sistema "Altro" non può essere eliminata.');
    }
    const active = getDemoActiveOutCategories(state);
    if (!active.some((c) => normalizeDesc(c) === targetNorm)) {
      throw new Error(`Categoria non trovata: ${clean}`);
    }
    let nextTarget = String(reassignTo || 'Altro').trim();
    if (!nextTarget || normalizeDesc(nextTarget) === targetNorm) nextTarget = 'Altro';
    const matchedTarget = active.find((c) => normalizeDesc(c) === normalizeDesc(nextTarget));
    nextTarget = matchedTarget || 'Altro';

    const nextActive = active.filter((c) => normalizeDesc(c) !== targetNorm);
    if (!nextActive.some((c) => normalizeDesc(c) === 'altro')) nextActive.push('Altro');
    const custom = parseDemoJsonArr(state.config.categorie_custom).filter((c) => normalizeDesc(c) !== targetNorm);
    state.config.categorie_out_config = JSON.stringify(nextActive);
    state.config.categorie_custom = JSON.stringify(custom);

    let reassignedCount = 0;
    (state.transactions || []).forEach((tx) => {
      if (normalizeDesc(tx.Categoria) === targetNorm) {
        tx.Categoria = nextTarget;
        reassignedCount++;
      }
    });
    let updatedRules = 0;
    (state.rules || []).forEach((r) => {
      if (normalizeDesc(r.categoria) === targetNorm) {
        r.categoria = nextTarget;
        updatedRules++;
      }
    });
    const catPattern = `cat:${targetNorm}`;
    const beforeFut = (state.futureExpenses || []).length;
    state.futureExpenses = (state.futureExpenses || []).filter((f) => !(
      (String(f.origine || '') === 'Stima_Categoria' && normalizeDesc(f.titolo) === targetNorm)
      || normalizeDesc(f.patternMatch || '') === catPattern
    ));
    const deletedFuture = beforeFut - state.futureExpenses.length;

    saveDemoState(state);
    return { ok: true, deleted: true, name: clean, reassignTo: nextTarget, reassignedCount, updatedRules, deletedFuture, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'deleteCategory', { name, reassignTo });
}

export async function deleteCustomCategory(settings, name) {
  return deleteCategory(settings, { name, reassignTo: 'Altro' });
}

const DEMO_PUSH_NOISE_RE = /\b(otp|codice\s+di\s+verifica|verification\s+code|3ds|3d\s*secure|password\s+monouso|accedi\s+all['’]?app|accesso\s+rilevato|login\s+detected|promozion|offerta|sconto\s+esclusivo|invita\s+un\s+amico|refer\s+a\s+friend|aggiornamento\s+app|termini\s+e\s+condizioni|sicurezza|conferma\s+l['’]?accesso)\b/i;

function parseDemoNumberEU(raw) {
  let s = String(raw || '').trim().replace(/\s/g, '');
  if (!s) return 0;
  if (s.includes(',') && s.includes('.')) {
    if (s.lastIndexOf(',') > s.lastIndexOf('.')) s = s.replace(/\./g, '').replace(',', '.');
    else s = s.replace(/,/g, '');
  } else if (s.includes(',')) {
    s = s.replace(',', '.');
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : 0;
}

function parseDemoPushNotification(payload) {
  const appPackage = String((payload && payload.appPackage) || '').trim();
  const hint = String((payload && payload.account) || '').trim();
  const title = String((payload && payload.title) || '').trim();
  const text = String((payload && payload.text) || '').trim();
  const combined = [title, text].filter(Boolean).join(' · ').trim();
  const hay = [appPackage, hint, title, text].join(' ').toLowerCase();
  let account = ['BBVA', 'Webank', 'Revolut', 'PAC'].includes(hint) ? hint : '';
  if (!account) {
    if (hay.includes('bbva')) account = 'BBVA';
    else if (hay.includes('webank') || hay.includes('it.bpm') || hay.includes('bancobpm')) account = 'Webank';
    else if (hay.includes('revolut')) account = 'Revolut';
    else if (hay.includes('traderepublic') || hay.includes('trade republic')) account = 'PAC';
  }
  if (!account) return { ok: false, reason: 'unknown_account', message: 'App bancaria non riconosciuta.' };
  if (!combined) return { ok: false, reason: 'empty', message: 'Testo notifica vuoto.' };
  if (DEMO_PUSH_NOISE_RE.test(combined) && !/(hai\s+speso|ha\s+speso|spesa\s+di|hai\s+pagato|ha\s+pagato|pagamento\s+di|addebito\s+di|bonifico|paid|spent|ricevuto)/i.test(combined)) {
    return { ok: false, reason: 'noise', account, message: 'Notifica non transazionale (OTP/promo/sicurezza) scartata.' };
  }
  if (/\b(rifiutat[oaie]|declined|fallit[oaie]|failed|annullat[oaie]|cancelled|canceled|non\s+riuscit[oa]|insufficient)\b/i.test(combined)) {
    return { ok: false, reason: 'declined', account, message: 'Transazione rifiutata o annullata scartata.' };
  }
  const cleanForAmt = combined.replace(/(?:saldo(?:\s+del\s+pocket|\s+disponibile)?|balance)[^\r\n]*/gi, ' ');
  const m1 = cleanForAmt.match(/(?:€|\bEUR)\s*([+-]?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|[+-]?\d+(?:[.,]\d{1,2})?)/i)
    || cleanForAmt.match(/([+-]?\d{1,3}(?:[.,]\d{3})*(?:[.,]\d{1,2})?|[+-]?\d+(?:[.,]\d{1,2})?)\s*(?:€|EUR\b)/i);
  const absAmt = m1 ? Math.round(Math.abs(parseDemoNumberEU(m1[1])) * 100) / 100 : 0;
  if (absAmt <= 0) return { ok: false, reason: 'no_amount', account, message: 'Nessun importo in € rilevato nella notifica.' };

  const lower = combined.toLowerCase();
  const isRefund = /\b(rimborso|refund|storno|cashback)\b/i.test(lower);
  const isIncomeWord = /\b(hai\s+ricevuto|ha\s+ricevuto|ricevut[oaie]|accredito|accreditat[oa]|stipendio|bonifico\s+in\s+ingresso|bonifico\s+ricevuto|received|added\s+money|ha\s+aggiunto|ricarica\s+ricevuta|interessi|interest|dividendo)\b/i.test(lower);
  const isOutgoingWord = /\b(hai\s+speso|ha\s+speso|spesa\s+di|hai\s+pagato|ha\s+pagato|pagamento|acquisto|addebito|prelievo|bonifico\s+inviato|hai\s+inviato|paid|spent|purchase|sent|withdrew|card\s+payment)\b/i.test(lower);
  const isPacWord = account === 'PAC' && /\b(piano\s+di\s+accumulo|savings\s+plan|pac|ordine\s+eseguito|versamento|eseguito|investit)\b/i.test(lower);

  let Tipo = 'Uscita';
  let signedAmt = -absAmt;
  let Categoria = 'Altro';
  let Fonte_Categoria = 'Da_Categorizzare';
  let Conto_Destinazione = '';
  if (isPacWord || (account === 'PAC' && !isIncomeWord)) {
    Tipo = 'Versamento_PAC';
    signedAmt = absAmt;
    Categoria = 'Versamento PAC';
    Fonte_Categoria = 'Regola_Push';
    Conto_Destinazione = 'PAC';
  } else if (isRefund) {
    Tipo = 'Entrata_Rimborso';
    signedAmt = absAmt;
    Categoria = 'Rimborsi';
    Fonte_Categoria = 'Regola_Push';
  } else if (isIncomeWord && !isOutgoingWord) {
    Tipo = 'Entrata';
    signedAmt = absAmt;
    Categoria = /\b(stipendio|emolument|salary)\b/i.test(lower) ? 'Stipendio Base' : 'Extra (Interessi/Cashback)';
    Fonte_Categoria = 'Regola_Push';
  }

  const jointMatch = title.match(/^(?:conto\s+cointestato|joint\s+account)\s*[·•\-:|]\s*(.+)$/i);
  const cleanTextForMerch = text.replace(/(?:saldo(?:\s+del\s+pocket|\s+disponibile)?|balance)[^\r\n]*/gi, ' ');
  const merchMatch = cleanTextForMerch.match(/(?:presso|da|a|su|in|at|to|from)\s+([A-Za-z0-9À-ÿ&'’.,\-\/ ]{2,60}?)(?:\s*(?:con\s+carta|con\s+la\s+carta|carta|card|saldo|balance|il\s+\d|\.|!|\(|$))/i);
  const merchant = (jointMatch && jointMatch[1] && jointMatch[1].trim().length >= 2)
    ? jointMatch[1].trim().slice(0, 80)
    : ((merchMatch && merchMatch[1] && merchMatch[1].trim().length >= 2)
      ? merchMatch[1].trim().replace(/[,.\-:;]+$/, '').slice(0, 80)
      : (title && !/^(bbva|webank|revolut|trade\s*republic|conto\s+cointestato|joint\s+account|pagamento|notifica)$/i.test(title) ? title.slice(0, 80) : `Movimento ${account}`));

  const nowIso = new Date().toISOString();
  const dataIso = (payload && payload.dateIso) || nowIso.slice(0, 10);
  return {
    ok: true,
    parsed: {
      Data: dataIso,
      Timestamp: `${dataIso}T${nowIso.slice(11, 19)}Z`,
      Conto: account,
      Tipo,
      Conto_Destinazione,
      Descrizione: merchant,
      Dettaglio_Raw: `[PUSH] ${combined}`.slice(0, 260),
      Importo_Lordo: signedAmt,
      Costo: 0,
      Importo_Netto: signedAmt,
      Saldo_Dopo: null,
      Categoria,
      Fonte_Categoria,
      Flag_Verifica: 'Push',
    },
  };
}

export async function ingestNotification(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const dryRun = Boolean(payload && payload.dryRun);
    const parsedRes = parseDemoPushNotification(payload || {});
    if (!parsedRes.ok) {
      if (!dryRun) {
        const log = parseDemoJsonArr(state.config.notifiche_push_log);
        log.unshift({
          at: new Date().toISOString(),
          account: parsedRes.account || '',
          title: String((payload && payload.title) || '').slice(0, 80),
          text: String((payload && payload.text) || '').slice(0, 140),
          status: (parsedRes.reason === 'noise' || parsedRes.reason === 'declined') ? 'ignored' : 'unparsed',
          message: parsedRes.message,
        });
        state.config.notifiche_push_log = JSON.stringify(log.slice(0, 40));
        saveDemoState(state);
      }
      return { ok: true, status: parsedRes.reason, skipped: true, dryRun, message: parsedRes.message };
    }
    const tx = parsedRes.parsed;
    // Applica regole demo
    if (tx.Tipo === 'Uscita') {
      const rule = (state.rules || []).find((r) => {
        try { return new RegExp(r.pattern, 'i').test(tx.Descrizione); } catch (_) { return false; }
      });
      if (rule && rule.categoria) {
        tx.Categoria = rule.categoria;
        tx.Fonte_Categoria = 'Regola';
      }
    }
    if (dryRun) {
      return { ok: true, status: 'preview', dryRun: true, parsed: tx };
    }
    // Dedup Push vs Push
    const dup = (state.transactions || []).find((e) => (
      String(e.ID_Hash || '').startsWith('push_')
      && e.Conto === tx.Conto
      && Math.abs(Math.abs(e.Importo_Netto) - Math.abs(tx.Importo_Netto)) <= 0.01
      && (e.Importo_Netto >= 0) === (tx.Importo_Netto >= 0)
      && e.Data === tx.Data
      && normalizeDesc(e.Descrizione) === normalizeDesc(tx.Descrizione)
    ));
    if (dup) {
      const log = parseDemoJsonArr(state.config.notifiche_push_log);
      log.unshift({
        at: new Date().toISOString(),
        account: tx.Conto,
        title: String((payload && payload.title) || '').slice(0, 80),
        text: String((payload && payload.text) || '').slice(0, 140),
        amount: tx.Importo_Netto,
        status: 'duplicate',
        message: 'Duplicato push scartato (già registrato).',
      });
      state.config.notifiche_push_log = JSON.stringify(log.slice(0, 40));
      saveDemoState(state);
      return { ok: true, status: 'duplicate', skipped: true, message: 'Notifica già registrata.' };
    }
    tx.ID_Hash = `push_demo_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    state.transactions.push(tx);
    const log = parseDemoJsonArr(state.config.notifiche_push_log);
    log.unshift({
      at: new Date().toISOString(),
      account: tx.Conto,
      title: String((payload && payload.title) || '').slice(0, 80),
      text: String((payload && payload.text) || '').slice(0, 140),
      amount: tx.Importo_Netto,
      merchant: tx.Descrizione,
      category: tx.Categoria,
      txId: tx.ID_Hash,
      status: 'imported',
      message: 'Movimento provvisorio inserito.',
    });
    state.config.notifiche_push_log = JSON.stringify(log.slice(0, 40));
    saveDemoState(state);
    return { ok: true, status: 'imported', transaction: tx, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'ingestNotification', payload);
}

export async function resolvePushTransaction(settings, { idHash, action } = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const idx = (state.transactions || []).findIndex((t) => t.ID_Hash === idHash);
    if (idx === -1) throw new Error('Movimento push non trovato.');
    if (action === 'delete') {
      state.transactions.splice(idx, 1);
    } else if (action === 'promote') {
      state.transactions[idx].ID_Hash = `man_${String(idHash).slice(5)}`;
      state.transactions[idx].Flag_Verifica = '';
    }
    saveDemoState(state);
    return { ok: true, idHash, action, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'resolvePushTransaction', { idHash, action });
}

export async function clearPushLog(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    state.config.notifiche_push_log = '[]';
    saveDemoState(state);
    return { ok: true, dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'clearPushLog', {});
}

