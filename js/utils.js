import { DEFAULT_LIVE_API_URL, MONTHS_SHORT_IT, STORAGE_KEYS } from './constants.js';

export function escapeHtml(str) {
  return String(str === null || str === undefined ? '' : str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function round2(n) {
  const num = Number(n);
  if (!Number.isFinite(num)) return 0;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

const eurFormatter = new Intl.NumberFormat('it-IT', {
  style: 'currency',
  currency: 'EUR',
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});

const eurCompactFormatter = new Intl.NumberFormat('it-IT', {
  style: 'currency',
  currency: 'EUR',
  minimumFractionDigits: 0,
  maximumFractionDigits: 0,
});

export function formatEur(amount, { compact = false, signed = false } = {}) {
  const val = round2(amount);
  const abs = Math.abs(val);
  const base = compact ? eurCompactFormatter.format(abs) : eurFormatter.format(abs);
  if (val < 0) return `-${base}`;
  if (signed && val > 0) return `+${base}`;
  return base;
}

export function moneySpan(amount, opts = {}) {
  const { compact = false, signed = false, className = '' } = opts;
  const cls = ['money', className].filter(Boolean).join(' ');
  return `<span class="${cls}">${escapeHtml(formatEur(amount, { compact, signed }))}</span>`;
}

export function formatPct(val, { signed = false, decimals = 1 } = {}) {
  const n = Number(val) || 0;
  const fixed = n.toFixed(decimals).replace('.', ',');
  if (signed && n > 0) return `+${fixed}%`;
  return `${fixed}%`;
}

export function formatDateIT(iso) {
  if (!iso) return '—';
  const m = String(iso).match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return String(iso);
  return `${m[3]}/${m[2]}/${m[1]}`;
}

export function formatMonthLabel(ym) {
  const m = String(ym || '').match(/^(\d{4})-(\d{2})/);
  if (!m) return String(ym || '');
  const monthIdx = Math.max(0, Math.min(11, parseInt(m[2], 10) - 1));
  return `${MONTHS_SHORT_IT[monthIdx]} ${m[1].slice(2)}`;
}

export function todayIso() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

export function parseIsoToUtcMs(iso) {
  const p = String(iso || '').slice(0, 10).split('-');
  if (p.length !== 3) return NaN;
  return Date.UTC(Number(p[0]), Number(p[1]) - 1, Number(p[2]));
}

export function msToIsoUtc(ms) {
  const d = new Date(ms);
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function addDaysIso(iso, days) {
  const ms = parseIsoToUtcMs(iso);
  if (Number.isNaN(ms)) return iso;
  return msToIsoUtc(ms + days * 86400000);
}

export function addMonthsIso(iso, months) {
  const p = String(iso || '').slice(0, 10).split('-');
  const d = new Date(Date.UTC(Number(p[0]), Number(p[1]) - 1 + months, Number(p[2])));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

export function median(arr) {
  if (!arr || arr.length === 0) return 0;
  const s = arr.slice().sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 !== 0 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

export function escapeRegexLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function suggestRulePattern(desc) {
  const clean = String(desc || '')
    .replace(/^(pagamento\s+(con\s+carta|a\s+favore\s+di)|bonifico\s+(eseguito|ricevuto))\s*[—|-]?\s*/i, '')
    .replace(/\s+\d{4,}.*$/, '')
    .trim();
  const tokens = clean.split(/\s+/).filter((t) => t.length >= 2).slice(0, 2);
  const candidate = tokens.join(' ').trim() || clean.slice(0, 18);
  return escapeRegexLiteral(candidate.toLowerCase());
}

export function loadJsonStorage(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    return { ...fallback, ...JSON.parse(raw) };
  } catch (_) {
    return fallback;
  }
}

export function saveJsonStorage(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch (_) {
    // Ignora errori quota localStorage
  }
}

export function loadSettings() {
  const s = loadJsonStorage(STORAGE_KEYS.SETTINGS, {
    mode: 'demo', // 'demo' | 'live'
    apiUrl: DEFAULT_LIVE_API_URL,
    appToken: '',
  });
  if (!String(s.apiUrl || '').trim()) {
    s.apiUrl = DEFAULT_LIVE_API_URL;
  }
  return s;
}

export function saveSettings(settings) {
  saveJsonStorage(STORAGE_KEYS.SETTINGS, settings);
}

export function loadUiPrefs() {
  const prefs = loadJsonStorage(STORAGE_KEYS.UI, {
    activeTab: 'panoramica',
    shareMode: '50',
    period: '12m',
    wealthViewMode: 'liquid', // 'liquid' | 'total'
    exploreMode: 'cashflow',
    flowsChartType: 'bars',
    categoryChartType: 'donut',
    privacyMode: false,
    horizonMonths: 12,
    projExpectedReturn: 0,
    projTargetYear: '',
    detailAccount: 'all',
    detailPreset: 'this_month',
    pacCardWindow: '12m',
    detailCategory: 'all',
    detailSubTab: 'transactions',
    detailTopLimit: 5,
    detailTrendMode: 'both',
    detailTrendChartType: 'bar',
    detailTxSort: 'date',
    detailStartDate: '',
    detailEndDate: '',
    trendAlertWindow: '3m',
    trendCustomStart: '',
    trendCustomEnd: '',
    pacAvgWindow: '12m',
    incomeFilter: 'all',
    futureSubTab: 'confirmed',
    coachTab: 'weekly',
    reviewFilter: 'pending',
    rulesModalTab: 'rules',
    settingsTab: 'sync',
    collapsedSections: {
      coupleBalance: true,
    },
    theme: 'dark',
  });
  if (prefs.detailAccount === 'couple100') {
    prefs.detailAccount = 'Revolut';
  }
  return prefs;
}

export function formatTokenCount(n) {
  const num = Number(n) || 0;
  if (num >= 1000000) return `${(num / 1000000).toFixed(2).replace('.', ',')}M`;
  if (num >= 1000) return `${(num / 1000).toFixed(1).replace('.', ',')}k`;
  return String(Math.round(num));
}

let uiPrefsTimer = null;
let pendingUiPrefs = null;
export function flushUiPrefs() {
  if (uiPrefsTimer) {
    clearTimeout(uiPrefsTimer);
    uiPrefsTimer = null;
  }
  if (pendingUiPrefs !== null) {
    const toSave = pendingUiPrefs;
    pendingUiPrefs = null;
    saveJsonStorage(STORAGE_KEYS.UI, toSave);
  }
}

export function saveUiPrefs(prefs) {
  pendingUiPrefs = prefs;
  if (uiPrefsTimer) clearTimeout(uiPrefsTimer);
  uiPrefsTimer = setTimeout(flushUiPrefs, 120);
}

if (typeof window !== 'undefined' && window.addEventListener) {
  window.addEventListener('pagehide', flushUiPrefs);
  window.addEventListener('beforeunload', flushUiPrefs);
}

let toastTimer = null;
export function showToast(message, type = 'info') {
  const el = document.getElementById('toast');
  if (!el) return;
  el.textContent = message;
  el.className = `toast visible toast-${type}`;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    el.classList.remove('visible');
  }, 3200);
}
