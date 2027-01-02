import {
  CATEGORIES_IN,
  CATEGORIES_INTERNAL,
  CATEGORIES_OUT,
  DEFAULT_LIVE_API_URL,
  REQUIRED_BACKEND_VERSION,
  SILO_META,
  STORAGE_KEYS,
  getCategoryColor,
} from './constants.js';
import {
  addDaysIso,
  addMonthsIso,
  escapeHtml,
  formatDateIT,
  formatEur,
  formatPct,
  formatTokenCount,
  loadSettings,
  loadUiPrefs,
  moneySpan,
  round2,
  saveSettings,
  saveUiPrefs,
  showToast,
  suggestRulePattern,
  todayIso,
} from './utils.js';
import {
  addCashTransaction,
  addCustomCategory,
  categorizePendingAI,
  clearLiveDashboardCache,
  confirmPredictedExpense,
  deleteCashTransaction,
  deleteCategory,
  deleteFutureExpense,
  deleteRule,
  dismissPredictedExpense,
  fetchAccountDetail,
  fetchDashboard,
  fetchTransactions,
  generateMonthlyReport,
  generateWeeklyReport,
  getCachedAccountDetailSync,
  invalidateClientCaches,
  loadLiveDashboardCache,
  pingBackend,
  reclassifyTransactions,
  requeueAltroForSearch,
  reconcileCashBalance,
  reconcileFutureExpenses,
  renameCategory,
  resetDemoState,
  resolveCategoryProposal,
  resolveRefundMatch,
  ingestNotification,
  resolvePushTransaction,
  clearPushLog,
  saveConfigValues,
  saveFutureExpense,
  saveLiveDashboardCache,
  saveRule,
  sendAiChat,
  syncDrive,
  updateCashTransaction,
  updateTransactionCategory,
} from './api.js';
import {
  DEFAULT_COUPLE_WEIGHTS,
  DEFAULT_PERSONAL_WEIGHTS,
  computeFutureProjection,
  getAccountWeight,
  isCoupleOnlyWeights,
  isDefaultPersonalWeights,
  weightsSignature,
} from './analytics.js';
import {
  renderAssetAllocationPieChart,
  renderCashflowAreaChart,
  renderCategoriesChart,
  renderDetailTrendChart,
  renderFlowsBarChart,
  renderFlowsSankeyChart,
  renderIncomeBarChart,
  renderMonthlyLineTrendChart,
  renderNetWorthHistoryChart,
  renderPacMonthlyTrendChart,
  renderProjectionTimelineChart,
  renderSalaryBudgetChart,
  renderSpendingSankeyChart,
  resizeAllCharts,
} from './charts.js';

function debounce(fn, waitMs) {
  let timer = null;
  return function debounced(...args) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      fn.apply(this, args);
    }, waitMs);
  };
}

function isAbortError(err) {
  return Boolean(err && (err.name === 'AbortError' || /abort/i.test(String(err.message || ''))));
}

function loadChatHistory() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.CHAT_HISTORY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.slice(-30) : [];
  } catch (_) {
    return [];
  }
}

function saveChatHistory() {
  try {
    localStorage.setItem(STORAGE_KEYS.CHAT_HISTORY, JSON.stringify((state.chatHistory || []).slice(-30)));
  } catch (_) {}
}

const DETAIL_TX_INITIAL_LIMIT = 40;
const DETAIL_TX_PAGE_STEP = 50;

const initialUi = loadUiPrefs();
// All'avvio l'app parte sempre in Modalità Personale (tutti i conti 100% + Revolut 50%)
initialUi.shareMode = '50';
initialUi.exploreMode = 'cashflow';
initialUi.detailPreset = 'this_month';

const state = {
  settings: loadSettings(),
  ui: initialUi,
  accountWeights: { ...DEFAULT_PERSONAL_WEIGHTS },
  dashboard: null,
  dirty: {
    panoramica: true,
    prospetto: true,
    contanti: true,
    settings: true,
  },
  reportIndexWeekly: 0,
  reportIndexMonthly: 0,
  cashDirection: 'Uscita',
  reviewItems: [],
  reviewTotal: 0,
  reviewPage: 1,
  reviewPageSize: 40,
  reviewSearch: '',
  reviewLoadedOnce: false,
  reviewDirty: true,
  reviewRenderedCount: 0,
  pendingRuleChange: null,
  catPickerTarget: null,
  recentCashItems: [],
  cashLoadedOnce: false,
  cashDirty: true,
  detailResult: null,
  detailSortedRows: [],
  detailTxSearch: '',
  detailVisibleCount: DETAIL_TX_INITIAL_LIMIT,
  allTxItems: [],
  allTxTotal: 0,
  allTxPage: 1,
  allTxExpandedCount: 5,
  incomeExpanded: false,
  fixedExpanded: false,
  aiDrawerOpen: false,
  allTxPageSize: 60,
  allTxFilter: 'all',
  allTxAccount: 'all',
  allTxSearch: '',
  allTxLoading: false,
  allTxLoadedKey: '',
  allTxSeq: 0,
  allTxAbortCtrl: null,
  detailParamsKey: '',
  detailAbortCtrl: null,
  detailSeq: 0,
  detailLoading: false,
  detailFetchedOnce: false,
  detailFilterOpen: false,
  scrollToDetailTx: false,
  trendPeriodResult: null,
  trendAbortCtrl: null,
  trendPeriodSeq: 0,
  trendPeriodLoading: false,
  editingCategoryName: '',
  projDraftInitialized: false,
  projDraft: {
    pacMonthly: 200,
    salaryOverride: '',
    otherIncomeOverride: '',
    expensesOverride: '',
    currentReturnPct: 0,
    expectedReturnPct: 0,
  },
  chatHistory: loadChatHistory(),
  chatSending: false,
  aiLoopRunning: false,
  aiStopRequested: false,
  liveCacheStatus: 'none',
  liveCacheSavedAt: '',
  isRefreshingLive: false,
  ruleMgrFilter: 'mine',
  ruleMgrSearch: '',
};

function isCoupleMode() {
  return state.ui.shareMode === '100';
}

function hasCustomSiloWeights() {
  return !isCoupleMode() && !isDefaultPersonalWeights(state.accountWeights);
}

function activeViewKey() {
  if (hasCustomSiloWeights() && state.dashboard && state.dashboard.views && state.dashboard.views.custom) {
    return 'custom';
  }
  return isCoupleMode() ? '100' : '50';
}

function activeModeShortLabel() {
  if (isCoupleMode()) return 'Modalità Coppia';
  if (hasCustomSiloWeights()) return 'Personale (filtro conti)';
  return 'Modalità Personale';
}

function describeCustomSiloWeights(w) {
  const parts = [];
  if ((w.BBVA || 0) === 0) parts.push('BBVA escluso');
  if ((w.Webank || 0) === 0) parts.push('Webank escluso');
  if ((w.Contanti || 0) === 0) parts.push('Contanti esclusi');
  if ((w.PAC || 0) === 0) parts.push('PAC escluso');
  if (w.Revolut === 1) parts.push('Revolut 100%');
  else if ((w.Revolut || 0) === 0) parts.push('Revolut escluso');
  return parts.length > 0 ? parts.join(' · ') : 'Filtro conti attivo';
}

function ensureValidDetailAccount() {
  const cur = state.ui.detailAccount || 'all';
  if (cur === 'couple100') {
    state.ui.detailAccount = isCoupleMode() ? 'Revolut' : 'all';
    return;
  }
  if (cur !== 'all' && getAccountWeight(cur, state.accountWeights) <= 0) {
    state.ui.detailAccount = isCoupleMode() ? 'Revolut' : 'all';
  }
}

function markAllTabsDirty({ cash = false, review = false } = {}) {
  state.dirty.panoramica = true;
  state.dirty.prospetto = true;
  state.dirty.contanti = true;
  state.dirty.settings = true;
  if (cash) state.cashDirty = true;
  if (review) state.reviewDirty = true;
}

function activeOutCategories() {
  return (state.dashboard && state.dashboard.categories && Array.isArray(state.dashboard.categories.out))
    ? state.dashboard.categories.out
    : CATEGORIES_OUT;
}

function activeAllCategories() {
  return [...activeOutCategories(), ...CATEGORIES_IN, ...CATEGORIES_INTERNAL];
}

function currentView(shareOverride = null) {
  if (!state.dashboard) return null;
  const share = shareOverride || activeViewKey();
  const byShare = (state.dashboard.views && state.dashboard.views[share])
    || (state.dashboard.views && state.dashboard.views[isCoupleMode() ? '100' : '50']);
  if (!byShare) return null;
  const period = byShare[state.ui.period] ? state.ui.period : '12m';
  return byShare[period];
}

function allPeriodView(shareOverride = null) {
  if (!state.dashboard) return null;
  const share = shareOverride || activeViewKey();
  const byShare = (state.dashboard.views && state.dashboard.views[share])
    || (state.dashboard.views && state.dashboard.views[isCoupleMode() ? '100' : '50']);
  if (!byShare) return null;
  return byShare.all || byShare['12m'] || currentView(shareOverride);
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    let refreshing = false;
    if (navigator.serviceWorker.controller) {
      navigator.serviceWorker.addEventListener('controllerchange', () => {
        if (refreshing) return;
        refreshing = true;
        window.location.reload();
      });
    }
    navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
      .then((reg) => { reg.update().catch(() => {}); })
      .catch(() => {});
  }
}

function resolveTheme(pref) {
  if (pref === 'auto') {
    return window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
      ? 'light'
      : 'dark';
  }
  return pref === 'light' ? 'light' : 'dark';
}

function redrawVisibleChartsOnly() {
  if (!state.dashboard) return;
  const view = currentView();
  if (!view) return;
  if (state.ui.activeTab === 'panoramica') {
    const rawMode = state.ui.exploreMode;
    const mode = ['flows', 'income', 'cashflow', 'fixed'].includes(rawMode) ? rawMode : 'spending';
    if (mode === 'spending') {
      const det = state.detailResult;
      const activeCats = (det && Array.isArray(det.categories)) ? det.categories : view.categories;
      const chartEl = document.getElementById('categoriesChartEl');
      if (chartEl) {
        requestAnimationFrame(() => {
          if (state.ui.categoryChartType === 'sankey') {
            const links = resolveSpendingSankeyLinks(det, view);
            renderSpendingSankeyChart(chartEl, links, state.ui.privacyMode, (cat) => drillDownToCategory(cat, null, { scroll: false }));
          } else {
            renderCategoriesChart(chartEl, activeCats, state.ui.categoryChartType, state.ui.privacyMode, (cat) => drillDownToCategory(cat, null, { scroll: false }));
          }
        });
      }
      renderSpendingMonthlyLineSection();
    } else if (mode === 'flows') {
      renderFlowsExploreSection(view);
    } else if (mode === 'income') {
      renderIncomeSection(view);
    } else if (mode === 'cashflow') {
      renderCashflowSection(view);
    }
    if (state.ui.detailSubTab === 'trend') {
      renderDetailTrendChartSection(state.detailResult);
    }
    renderAssetAllocationCard();
    renderNetWorthHistoryCard();
  } else if (state.ui.activeTab === 'prospetto') {
    renderProjectionSection();
  }
}

function applyTheme({ redrawCharts = false } = {}) {
  const pref = state.ui.theme || 'dark';
  const resolved = resolveTheme(pref);
  document.documentElement.dataset.theme = resolved;

  const meta = document.getElementById('themeColorMeta');
  if (meta) meta.setAttribute('content', resolved === 'light' ? '#f4f6f9' : '#090c10');

  const btn = document.getElementById('themeToggleBtn');
  const icon = document.getElementById('themeIcon');
  if (btn) {
    btn.title = resolved === 'light' ? 'Passa al tema scuro' : 'Passa al tema chiaro';
    btn.setAttribute('aria-label', btn.title);
  }
  if (icon) {
    icon.innerHTML = resolved === 'light'
      ? '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"></path>'
      : '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l1.41-1.41M19.07 4.93l-1.41 1.41"></path>';
  }

  document.querySelectorAll('[data-theme-pref]').forEach((el) => {
    el.classList.toggle('active', el.dataset.themePref === pref);
  });

  if (redrawCharts && state.dashboard) {
    requestAnimationFrame(() => redrawVisibleChartsOnly());
  }
}

function isSectionCollapsed(key) {
  const map = (state.ui && state.ui.collapsedSections && typeof state.ui.collapsedSections === 'object')
    ? state.ui.collapsedSections
    : { coupleBalance: true };
  return Boolean(map[key]);
}

function setSectionCollapsed(key, collapsed) {
  if (!state.ui.collapsedSections || typeof state.ui.collapsedSections !== 'object') {
    state.ui.collapsedSections = { coupleBalance: true };
  }
  state.ui.collapsedSections[key] = Boolean(collapsed);
  saveUiPrefs(state.ui);
  applyCollapsedSections();
  if (!collapsed) {
    requestAnimationFrame(() => {
      if (key === 'detailConti' || key === 'detailInspector') {
        if (state.ui.detailSubTab === 'trend') renderDetailTrendChartSection(state.detailResult);
      } else if (key === 'spendingCats' || key === 'netWorthHistory') {
        redrawVisibleChartsOnly();
      }
      resizeAllCharts();
    });
  }
}

function applyCollapsedSections() {
  document.querySelectorAll('[data-collapse]').forEach((btn) => {
    const key = btn.dataset.collapse;
    const targetId = btn.getAttribute('aria-controls');
    const collapsed = isSectionCollapsed(key);
    btn.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    if (targetId) {
      const target = document.getElementById(targetId);
      if (target) target.classList.toggle('collapsed', collapsed);
    }
  });
}

function applyPrivacyClass() {
  document.body.classList.toggle('privacy-mode', Boolean(state.ui.privacyMode));
  const btn = document.getElementById('privacyToggleBtn');
  const icon = document.getElementById('privacyIcon');
  if (btn) btn.classList.toggle('active', Boolean(state.ui.privacyMode));
  if (icon) {
    icon.innerHTML = state.ui.privacyMode
      ? '<path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-6.5 0-10-8-10-8a18.45 18.45 0 0 1 5.06-5.94"></path><path d="M9.9 4.24A9.12 9.12 0 0 1 12 4c6.5 0 10 8 10 8a18.5 18.5 0 0 1-2.16 3.19"></path><line x1="1" y1="1" x2="23" y2="23"></line>'
      : '<path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z"></path><circle cx="12" cy="12" r="3"></circle>';
  }
}

function renderCatPickerList(query = '') {
  const listEl = document.getElementById('catPickerList');
  if (!listEl) return;
  const q = String(query || '').trim().toLowerCase();
  const currentCat = state.catPickerTarget ? state.catPickerTarget.currentCategory : '';
  const groups = [
    { label: 'Spese', items: activeOutCategories() },
    { label: 'Entrate', items: CATEGORIES_IN },
    { label: 'Giroconti & PAC', items: CATEGORIES_INTERNAL },
  ];
  let html = '';
  for (let gi = 0; gi < groups.length; gi++) {
    const g = groups[gi];
    const filtered = q ? g.items.filter((c) => c.toLowerCase().includes(q)) : g.items;
    if (filtered.length === 0) continue;
    html += `<div class="cat-picker-group-title">${escapeHtml(g.label)}</div><div class="cat-picker-grid">`;
    for (let i = 0; i < filtered.length; i++) {
      const c = filtered[i];
      const color = getCategoryColor(c);
      const isCur = c === currentCat;
      html += `<button type="button" class="cat-picker-opt${isCur ? ' active' : ''}" data-cat-choice="${escapeHtml(c)}"><span class="dot" style="background:${escapeHtml(color)};"></span><span>${escapeHtml(c)}</span></button>`;
    }
    html += '</div>';
  }
  listEl.innerHTML = html || '<div class="empty-state">Nessuna categoria trovata.</div>';
}

function openCatPickerModal({ idHash, currentCategory, desc, source }) {
  state.catPickerTarget = { idHash, currentCategory, desc, source };
  const subEl = document.getElementById('catPickerSubtitle');
  if (subEl) subEl.textContent = `${desc || 'Movimento'} · attuale: ${currentCategory || 'Altro'}`;
  const searchEl = document.getElementById('catPickerSearch');
  if (searchEl) searchEl.value = '';
  renderCatPickerList('');
  document.getElementById('catPickerModal')?.classList.add('open');
}

function closeCatPickerModal() {
  state.catPickerTarget = null;
  document.getElementById('catPickerModal')?.classList.remove('open');
}

function openRuleModalForCategoryChange({ idHash, newCategory, desc, oldCategory, source }) {
  if (!idHash || !newCategory || newCategory === oldCategory) return;
  state.pendingRuleChange = {
    idHash,
    newCategory,
    tx: { ID_Hash: idHash, Descrizione: desc, Categoria: oldCategory },
    source,
  };
  document.getElementById('ruleModalDesc').textContent =
    `Vuoi salvare una regola permanente per "${desc}" → "${newCategory}"?`;
  document.getElementById('rulePatternInput').value = suggestRulePattern(desc);
  document.getElementById('ruleApplyExisting').checked = true;
  document.getElementById('ruleModal').classList.add('open');
}

function renderTokenUsageBar(tokenUsageOverride) {
  const usage = tokenUsageOverride || (state.dashboard && state.dashboard.meta && state.dashboard.meta.tokenUsage) || {
    total: 0,
    bySource: { categorizzazione: 0, chat: 0, report: 0 },
  };
  const cat = Number((usage.bySource && usage.bySource.categorizzazione) || 0);
  const chat = Number((usage.bySource && usage.bySource.chat) || 0);
  const rep = Number((usage.bySource && usage.bySource.report) || 0);
  const tot = Math.max(Number(usage.total) || 0, cat + chat + rep);

  const txt = document.getElementById('tokenUsageText');
  if (txt) {
    txt.textContent = `AI Token: ${formatTokenCount(tot)} (Cat ${formatTokenCount(cat)} · Chat ${formatTokenCount(chat)} · Report ${formatTokenCount(rep)})`;
  }
  const segCat = document.getElementById('tokSegCat');
  const segChat = document.getElementById('tokSegChat');
  const segRep = document.getElementById('tokSegRep');
  if (segCat && segChat && segRep) {
    if (tot <= 0) {
      segCat.style.width = '0%';
      segChat.style.width = '0%';
      segRep.style.width = '0%';
    } else {
      segCat.style.width = `${(cat / tot) * 100}%`;
      segChat.style.width = `${(chat / tot) * 100}%`;
      segRep.style.width = `${(rep / tot) * 100}%`;
    }
  }
}

function isVersionOlder(actual, required) {
  const parse = (v) => String(v || '0.0.0').split('.').map((n) => parseInt(n, 10) || 0);
  const a = parse(actual);
  const r = parse(required);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) < (r[i] || 0)) return true;
    if ((a[i] || 0) > (r[i] || 0)) return false;
  }
  return false;
}

function renderBackendVersionBanner() {
  const el = document.getElementById('backendVersionBanner');
  if (!el) return;
  const dash = state.dashboard;
  const isLive = state.settings.mode === 'live' && dash && dash.meta.mode === 'live';
  if (!isLive || !isVersionOlder(dash.meta.version, REQUIRED_BACKEND_VERSION)) {
    el.style.display = 'none';
    return;
  }
  el.style.display = 'block';
  el.innerHTML = `⚠️ Backend Apps Script non aggiornato (v${escapeHtml(dash.meta.version || 'vecchia')} vs v${escapeHtml(REQUIRED_BACKEND_VERSION)}). Per attivare <strong>Budget Mese Corrente</strong>, <strong>Storico Patrimonio Netto</strong>, <strong>Bilancio Coppia</strong>, <strong>Modifica Contanti &amp; Regole</strong> e <strong>LockService</strong>: incolla il nuovo <code>backend/Code.gs</code>, salva e fai <strong>Esegui il deployment → Gestisci deployment → Modifica → Nuova versione → Esegui deployment</strong>, poi ricarica l’app.`;
}

function renderHeader() {
  const dash = state.dashboard;
  const view = currentView();
  const badge = document.getElementById('connBadge');
  const isLive = state.settings.mode === 'live' && dash && dash.meta.mode === 'live';
  if (badge) {
    if (isLive && state.liveCacheStatus === 'refreshing') {
      badge.className = 'conn-badge refreshing';
      badge.textContent = 'Live · Aggiornamento…';
    } else if (isLive && state.liveCacheStatus === 'offline') {
      badge.className = 'conn-badge offline';
      badge.textContent = 'Offline (cache)';
    } else {
      badge.className = `conn-badge ${isLive ? 'live' : 'demo'}`;
      badge.textContent = isLive ? 'Live' : 'Demo';
    }
  }
  const refreshBtn = document.getElementById('refreshLiveBtn');
  if (refreshBtn) {
    refreshBtn.style.display = state.settings.mode === 'live' ? '' : 'none';
  }
  const dateLbl = document.getElementById('lastDateLabel');
  if (dateLbl && dash) {
    dateLbl.textContent = `Saldo al ${formatDateIT(dash.meta.lastDate)}`;
  }
  const nw = document.getElementById('headerNetWorth');
  const nwChip = document.getElementById('headerNetChipBtn');
  if (nw && view) {
    const isTotal = state.ui.wealthViewMode === 'total';
    nw.textContent = formatEur(isTotal ? view.kpis.netWorth : view.kpis.liquidity);
    const lblSpan = nwChip ? nwChip.querySelector('span') : null;
    if (lblSpan) lblSpan.textContent = isTotal ? 'Totale' : 'Liquido';
  }
  const isCouple = isCoupleMode();
  const isCustom = hasCustomSiloWeights();
  const modeBtn = document.getElementById('modeSwitcherBtn');
  if (modeBtn) {
    modeBtn.classList.toggle('personal', !isCouple);
    modeBtn.classList.toggle('couple', isCouple);
  }
  const modeLbl = document.getElementById('modeSwitcherLabel');
  if (modeLbl) {
    modeLbl.textContent = isCouple ? 'Modalità Coppia' : 'Modalità Personale';
  }
  const modeBadge = document.getElementById('modeSwitcherBadge');
  if (modeBadge) {
    modeBadge.style.display = isCustom ? 'inline-flex' : 'none';
  }
  document.querySelectorAll('[data-mode-select]').forEach((item) => {
    const active = (item.dataset.modeSelect === 'couple') === isCouple;
    item.classList.toggle('active', active);
    item.setAttribute('aria-checked', active ? 'true' : 'false');
  });

  const syncCnt = dash ? ((dash.meta.verificaOnlyCount || 0) + (dash.meta.pendingAICount || 0) + (dash.meta.pendingRefundCount || 0)) : 0;
  ['settingsSyncDot', 'settingsTabSyncBadge'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (syncCnt > 0) {
      el.style.display = 'inline-flex';
      el.textContent = syncCnt > 99 ? '99+' : String(syncCnt);
    } else {
      el.style.display = 'none';
    }
  });
  const pCnt = dash ? (dash.predictedFutureExpenses || []).length : 0;
  ['navFutureDot', 'dnavFutureDot'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    if (pCnt > 0) {
      el.style.display = 'inline-flex';
      el.textContent = pCnt > 99 ? '99+' : String(pCnt);
    } else {
      el.style.display = 'none';
    }
  });
  renderBackendVersionBanner();
  renderTokenUsageBar();
}

function renderPeriodButtons() {
  document.querySelectorAll('[data-period]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.period === state.ui.period);
  });
}

function renderCategoryBarsHtml(categories, { clickable = false, activeCategory = 'all' } = {}) {
  if (!categories || categories.length === 0) {
    return '<div class="empty-state">Nessuna spesa nel periodo selezionato.</div>';
  }
  return categories.map((c) => {
    const color = getCategoryColor(c.name);
    const isActive = clickable && activeCategory !== 'all' && activeCategory === c.name;
    const attrs = clickable
      ? ` role="button" tabindex="0" data-select-detail-cat="${escapeHtml(c.name)}" aria-pressed="${isActive ? 'true' : 'false'}" title="${isActive ? 'Mostra tutte le categorie' : 'Vedi trend e movimenti'}"`
      : '';
    const chevron = clickable ? `<span class="cat-row-chevron">${isActive ? '✕' : '›'}</span>` : '';
    return `
      <div class="cat-row${clickable ? ' clickable' : ''}${isActive ? ' active' : ''}"${attrs}>
        <div class="cat-row-top">
          <span class="cat-row-name">
            <span class="dot" style="background:${escapeHtml(color)};"></span>
            <span>${escapeHtml(c.name)}</span>
          </span>
          <span class="cat-row-right">
            ${moneySpan(c.amount)}
            <span class="cat-row-pct">${escapeHtml(formatPct(c.pct, { decimals: 1 }))}</span>
            ${chevron}
          </span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${Math.min(100, c.pct)}%;background:${escapeHtml(color)};"></div>
        </div>
      </div>
    `;
  }).join('');
}

function buildContinuousMonths(startYm, endYm) {
  const out = [];
  if (!/^\d{4}-\d{2}$/.test(startYm) || !/^\d{4}-\d{2}$/.test(endYm) || startYm > endYm) return out;
  let cur = `${startYm}-01`;
  let guard = 0;
  while (cur.slice(0, 7) <= endYm && guard < 180) {
    out.push(cur.slice(0, 7));
    cur = addMonthsIso(cur, 1);
    guard++;
  }
  return out;
}

function renderIncomeSection(view) {
  const dash = state.dashboard;
  if (!dash || !view) return;

  const weights = state.accountWeights;
  const coupleOnly = isCoupleOnlyWeights(weights);
  const allowPartner = (weights.Revolut || 0) >= 1;
  let filter = state.ui.incomeFilter || 'all';
  if (!allowPartner && filter === 'partner') {
    filter = 'all';
    state.ui.incomeFilter = 'all';
  }
  const partnerBtn = document.getElementById('incomeFilterPartnerBtn');
  if (partnerBtn) partnerBtn.style.display = allowPartner ? '' : 'none';

  document.querySelectorAll('[data-income-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.incomeFilter === filter);
  });

  const range = resolveDetailDateRange();
  const periodInfo = resolveDetailPeriodMonths(range, state.ui.detailPreset);

  const allInc = (dash.incomeItems || []).filter((it) => {
    if (it.date < range.startDate || it.date > range.endDate) return false;
    if (it.isCoupleOwnTopup) return coupleOnly;
    if (it.isPartner) return allowPartner;
    return getAccountWeight(it.account, weights) > 0;
  });

  const filtered = allInc.filter((it) => {
    if (filter === 'salary_only') return it.isSalary;
    if (filter === 'no_salary') return !it.isSalary;
    if (filter === 'partner') return Boolean(it.isPartner);
    if (filter === 'extra') {
      return !it.isPartner && !it.isCoupleOwnTopup && (
        (it.isSalary && it.extraPart > 0) ||
        it.category === 'Extra (13ª / 14ª / Regali)' ||
        it.category === 'Extra (Interessi/Cashback)'
      );
    }
    if (filter === 'refunds') {
      return !it.isPartner && !it.isCoupleOwnTopup && (it.type === 'Entrata_Rimborso' || it.category === 'Rimborsi');
    }
    return true;
  }).map((it) => {
    const scale = (it.isPartner || it.isCoupleOwnTopup) ? 1.0 : getAccountWeight(it.account, weights);
    const rawAmt = (filter === 'extra' && it.isSalary) ? it.extraPart : it.amount;
    return { ...it, displayAmount: round2(rawAmt * scale) };
  });

  const totalAmt = round2(filtered.reduce((s, it) => s + it.displayAmount, 0));
  const byMonth = {};
  filtered.forEach((it) => {
    const ym = it.date.slice(0, 7);
    byMonth[ym] = round2((byMonth[ym] || 0) + it.displayAmount);
  });
  const monthKeys = buildContinuousMonths(String(range.startDate || '').slice(0, 7), String(range.endDate || '').slice(0, 7));
  const monthlySeries = monthKeys.length > 0
    ? monthKeys.map((ym) => ({ month: ym, amount: byMonth[ym] || 0 }))
    : Object.keys(byMonth).sort().map((ym) => ({ month: ym, amount: byMonth[ym] }));

  const divisorMonths = Math.max(1, periodInfo.isSubMonth ? 1 : (periodInfo.months || monthlySeries.length || 1));
  const monthlyAvg = round2(totalAmt / divisorMonths);

  const sumGrid = document.getElementById('incomeSummaryGrid');
  if (sumGrid) {
    sumGrid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--contanti);"></span>Totale filtrato</div>
        <div class="mini-stat-val" style="color:var(--contanti);">${moneySpan(totalAmt)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Movimenti</div>
        <div class="mini-stat-val mono">${escapeHtml(String(filtered.length))}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Media mensile</div>
        <div class="mini-stat-val" style="color:var(--contanti);">${moneySpan(monthlyAvg)}</div>
        <div class="kpi-note">Su ${escapeHtml(periodInfo.label)}</div>
      </div>
    `;
  }

  const titleEl = document.getElementById('incomeMonthlyLineTitle');
  if (titleEl) {
    const scopeSuffix = isCoupleMode() ? ' (Coppia)' : (hasCustomSiloWeights() ? ' (Custom)' : ' (Personale)');
    titleEl.textContent = `Trend mensile entrate${scopeSuffix}`;
  }
  const avgBadge = document.getElementById('incomeMonthlyLineAvgBadge');
  if (avgBadge) {
    avgBadge.innerHTML = `Media ${moneySpan(monthlyAvg)}/m`;
  }

  const chartEl = document.getElementById('incomeChartEl');
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderMonthlyLineTrendChart(chartEl, {
      series: monthlySeries,
      avgLine: monthlyAvg,
      color: '#34d399',
      seriesName: 'Entrate',
      privacyMode: state.ui.privacyMode,
    }));
  }

  const incMoreWrap = document.getElementById('incomeShowMoreWrap');
  const incMoreBtn = document.getElementById('incomeShowMoreBtn');
  if (incMoreWrap) incMoreWrap.style.display = filtered.length > 2 ? '' : 'none';
  if (incMoreBtn) incMoreBtn.textContent = state.incomeExpanded ? 'Mostra solo ultime 2' : `Mostra altre (${Math.min(filtered.length, 60) - 2})`;
  const listEl = document.getElementById('incomeListEl');
  if (listEl) {
    if (filtered.length === 0) {
      const extraHint = filter === 'partner'
        ? '<br/><small style="color:var(--text-muted);">Verifica le Script Properties <code>PARTNER_CARD_LAST4</code> / <code>PARTNER_NAME_MATCH</code> su Apps Script e assicurati di aver pubblicato la <strong>Nuova versione</strong> di <code>Code.gs</code> (poi premi “Ricategorizza storico” in Impostazioni → Sync).</small>'
        : '';
      listEl.innerHTML = `<div class="empty-state">Nessuna entrata corrisponde al filtro selezionato.${extraHint}</div>`;
    } else {
      listEl.innerHTML = filtered.slice(0, state.incomeExpanded ? 60 : 2).map((it) => {
        const isRef = Boolean(it.isRefund || it.type === 'Entrata_Rimborso' || it.category === 'Rimborsi');
        const amtCls = isRef ? 'refund' : 'pos';
        const catBadgeCls = isRef ? 'refund' : 'manuale';
        const verifiedTag = it.isVerifiedRefund
          ? '<span class="badge refund-verified">Escluso</span>'
          : (isRef ? '<span class="badge refund">Da verificare</span>' : '');
        const extraTag = it.isSalary && it.extraPart > 0
          ? `<span class="badge annuale">Quota extra ${moneySpan(it.extraPart)}</span>`
          : '';
        return `
          <div class="tx-row">
            <div class="tx-main">
              <div class="tx-desc">${escapeHtml(it.desc)}</div>
              <div class="tx-meta">
                <span class="mono">${escapeHtml(formatDateIT(it.date))}</span>
                <span class="badge">${escapeHtml(it.account)}</span>
                <span class="badge ${catBadgeCls}">${escapeHtml(it.category)}</span>
                ${verifiedTag}
                ${extraTag}
              </div>
            </div>
            <div class="tx-amt ${amtCls}">${moneySpan(it.displayAmount, { signed: true })}</div>
          </div>
        `;
      }).join('');
    }
  }
}

function resolveSpendingSankeyLinks(det, view) {
  if (det && Array.isArray(det.sankeyLinks) && det.sankeyLinks.length > 0) {
    return det.sankeyLinks;
  }
  const accFilter = (state.ui.detailAccount && state.ui.detailAccount !== 'couple100') ? state.ui.detailAccount : 'all';
  if (det && Array.isArray(det.categories) && det.categories.length > 0) {
    const topSet = new Set(det.categories.slice(0, 8).map((c) => c.name));
    if (det.account && det.account !== 'all') {
      const grouped = {};
      det.categories.forEach((c) => {
        if (!(c.amount > 0)) return;
        const target = topSet.has(c.name) ? c.name : 'Altre categorie';
        grouped[target] = round2((grouped[target] || 0) + c.amount);
      });
      return Object.keys(grouped)
        .map((target) => ({ source: det.account, target, value: grouped[target] }))
        .filter((l) => l.value > 0);
    }
    if (det.category === 'all' && Array.isArray(det.transactions) && det.transactions.length === det.totalTransactionsCount) {
      const grouped = {};
      det.transactions.forEach((tx) => {
        if (!(tx.amount > 0)) return;
        const target = topSet.has(tx.category) ? tx.category : 'Altre categorie';
        const k = `${tx.account}|||${target}`;
        grouped[k] = round2((grouped[k] || 0) + tx.amount);
      });
      return Object.keys(grouped)
        .map((k) => {
          const [source, target] = k.split('|||');
          return { source, target, value: grouped[k] };
        })
        .filter((l) => l.value > 0);
    }
    const grouped = {};
    det.categories.forEach((c) => {
      if (!(c.amount > 0)) return;
      const target = topSet.has(c.name) ? c.name : 'Altre categorie';
      grouped[target] = round2((grouped[target] || 0) + c.amount);
    });
    return Object.keys(grouped)
      .map((target) => ({ source: 'Tutti i conti', target, value: grouped[target] }))
      .filter((l) => l.value > 0);
  }
  const accDetails = (view && view.accountDetails) || {};
  const accounts = accFilter === 'all' ? ['BBVA', 'Webank', 'Revolut', 'Contanti'] : [accFilter];
  const catTotals = {};
  accounts.forEach((acc) => {
    const cats = (accDetails[acc] && accDetails[acc].categories) || [];
    cats.forEach((c) => {
      if (c.amount > 0) catTotals[c.name] = round2((catTotals[c.name] || 0) + c.amount);
    });
  });
  const topCats = new Set(
    Object.keys(catTotals)
      .sort((a, b) => catTotals[b] - catTotals[a])
      .slice(0, 8)
  );
  const grouped = {};
  accounts.forEach((acc) => {
    const cats = (accDetails[acc] && accDetails[acc].categories) || [];
    cats.forEach((c) => {
      if (c.amount <= 0) return;
      const target = topCats.has(c.name) ? c.name : 'Altre categorie';
      const key = `${acc}|||${target}`;
      grouped[key] = round2((grouped[key] || 0) + c.amount);
    });
  });
  return Object.keys(grouped).map((key) => {
    const [source, target] = key.split('|||');
    return { source, target, value: grouped[key] };
  }).filter((l) => l.value > 0);
}

function drillDownToCategory(categoryName, presetOverride = null, { scroll = false } = {}) {
  if (!categoryName || categoryName === 'Altre categorie') return;
  const curPeriod = presetOverride || state.ui.period || '12m';
  const nextCat = (state.ui.detailCategory === categoryName && !presetOverride) ? 'all' : categoryName;
  state.ui.detailCategory = nextCat;
  state.ui.exploreMode = 'spending';
  if (presetOverride) {
    state.ui.detailPreset = ['15d', 'this_month', 'last_month', '30d', '1m', '3m', '6m', '12m', 'all'].includes(curPeriod) ? curPeriod : '12m';
    const r = resolveDetailDateRange();
    state.ui.detailStartDate = r.startDate;
    state.ui.detailEndDate = r.endDate;
  }
  if (nextCat !== 'all' && state.ui.detailSubTab !== 'trend') {
    state.ui.detailSubTab = 'transactions';
  }
  saveUiPrefs(state.ui);
  if (isSectionCollapsed('detailConti')) {
    setSectionCollapsed('detailConti', false);
  }
  state.scrollToDetailTx = Boolean(scroll);
  if (state.ui.activeTab !== 'panoramica') {
    switchTab('panoramica');
  } else {
    loadDetailAccountData();
  }
}

function renderFlowsExploreSection(view) {
  const dash = state.dashboard;
  if (!dash || !view) return;
  const range = resolveDetailDateRange();
  const startYm = String(range.startDate || '').slice(0, 7);
  const endYm = String(range.endDate || '').slice(0, 7);

  const share = activeViewKey();
  const byShare = (dash.views && dash.views[share]) || (dash.views && dash.views[isCoupleMode() ? '100' : '50']);
  const preset = state.ui.detailPreset || '12m';
  let flowsData = null;

  if (byShare && byShare[preset] && byShare[preset].flows) {
    flowsData = byShare[preset].flows;
  } else {
    const allV = allPeriodView();
    const rawMonthly = (allV && allV.flows && Array.isArray(allV.flows.monthly)) ? allV.flows.monthly : [];
    const filteredMonthly = rawMonthly.filter((m) => (!startYm || m.month >= startYm) && (!endYm || m.month <= endYm));
    const toRevolut = round2(filteredMonthly.reduce((s, m) => s + (Number(m.toRevolut) || 0), 0));
    const toWebank = round2(filteredMonthly.reduce((s, m) => s + (Number(m.toWebank) || 0), 0));
    const toPac = round2(filteredMonthly.reduce((s, m) => s + (Number(m.toPac) || 0), 0));
    const toCash = round2(filteredMonthly.reduce((s, m) => s + (Number(m.toCash) || 0), 0));
    const sankeyLinks = [];
    if (toRevolut > 0) sankeyLinks.push({ source: 'BBVA', target: 'Revolut', value: toRevolut });
    if (toWebank > 0) sankeyLinks.push({ source: 'BBVA', target: 'Webank', value: toWebank });
    if (toPac > 0) sankeyLinks.push({ source: 'BBVA', target: 'PAC', value: toPac });
    if (toCash > 0) sankeyLinks.push({ source: 'BBVA', target: 'Contanti', value: toCash });
    flowsData = { toRevolut, toWebank, toPac, toCash, monthly: filteredMonthly, sankeyLinks };
  }

  const fGrid = document.getElementById('flowsSummaryGrid');
  if (fGrid) {
    fGrid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--revolut);"></span>BBVA → Revolut</div>
        <div class="mini-stat-val">${moneySpan(flowsData.toRevolut || 0)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--webank);"></span>BBVA → Webank</div>
        <div class="mini-stat-val">${moneySpan(flowsData.toWebank || 0)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--pac);"></span>BBVA → PAC</div>
        <div class="mini-stat-val">${moneySpan(flowsData.toPac || 0)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--contanti);"></span>Prelievi Contanti</div>
        <div class="mini-stat-val">${moneySpan(flowsData.toCash || 0)}</div>
      </div>
    `;
  }
  const chartEl = document.getElementById('flowsChartEl');
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => {
      if (state.ui.flowsChartType === 'sankey') {
        renderFlowsSankeyChart(chartEl, flowsData.sankeyLinks || [], state.ui.privacyMode);
      } else {
        renderFlowsBarChart(chartEl, flowsData.monthly || [], state.ui.privacyMode);
      }
    });
  }
}

function renderSpendingMonthlyLineSection() {
  const dash = state.dashboard;
  const chartEl = document.getElementById('spendingMonthlyLineChartEl');
  if (!dash || !chartEl) return;

  const range = resolveDetailDateRange();
  const startYm = String(range.startDate || '').slice(0, 7);
  const endYm = String(range.endDate || '').slice(0, 7);
  const monthKeys = buildContinuousMonths(startYm, endYm);

  const accKey = (state.ui.detailAccount && state.ui.detailAccount !== 'couple100') ? state.ui.detailAccount : 'all';
  const activeCat = state.ui.detailCategory || 'all';
  const det = state.detailResult;
  const isCouple = isCoupleMode();
  const isCustom = hasCustomSiloWeights();
  const revW = Number(state.accountWeights.Revolut) || 0;

  const byMonth = {};
  const canUseGlobalFlows = accKey === 'all' && activeCat === 'all' && (!det || !det.trends || det.trends.granularity === 'month');

  if (canUseGlobalFlows) {
    const allV = allPeriodView();
    const rawMonthly = (allV && allV.flows && Array.isArray(allV.flows.monthly)) ? allV.flows.monthly : [];
    rawMonthly.forEach((m) => {
      if ((!startYm || m.month >= startYm) && (!endYm || m.month <= endYm)) {
        byMonth[m.month] = round2((byMonth[m.month] || 0) + (Number(m.expenses) || 0));
      }
    });
  }

  // If filtering by specific account/category or sub-month detailResult is available, aggregate det.trends by month
  if ((!canUseGlobalFlows || Object.keys(byMonth).length === 0) && det && det.trends) {
    const src = activeCat !== 'all' ? (det.trends.spendingCategory || []) : (det.trends.spendingOverall || []);
    src.forEach((p) => {
      const ym = String(p.key || '').slice(0, 7);
      if (/^\d{4}-\d{2}$/.test(ym)) {
        byMonth[ym] = round2((byMonth[ym] || 0) + (Number(p.value) || 0));
      }
    });
  }

  const series = monthKeys.length > 0
    ? monthKeys.map((ym) => ({ month: ym, amount: byMonth[ym] || 0 }))
    : Object.keys(byMonth).sort().map((ym) => ({ month: ym, amount: byMonth[ym] || 0 }));

  const total = round2(series.reduce((s, p) => s + p.amount, 0));
  const avg = series.length > 0 ? round2(total / series.length) : 0;

  const titleEl = document.getElementById('spendingMonthlyLineTitle');
  if (titleEl) {
    let scopeTxt = isCouple
      ? 'Coppia'
      : (accKey === 'all'
        ? (isCustom ? 'Custom' : 'Personale')
        : (accKey === 'Revolut' ? (revW >= 1 ? 'Revolut 100%' : 'Revolut 50%') : accKey));
    if (activeCat !== 'all') scopeTxt += ` · ${activeCat}`;
    titleEl.textContent = `Trend mensile spese (${scopeTxt})`;
  }
  const avgBadge = document.getElementById('spendingMonthlyLineAvgBadge');
  if (avgBadge) {
    avgBadge.innerHTML = `Media ${moneySpan(avg)}/m`;
  }

  if (state.ui.activeTab === 'panoramica' && state.ui.exploreMode === 'spending') {
    requestAnimationFrame(() => renderMonthlyLineTrendChart(chartEl, {
      series,
      avgLine: avg,
      color: '#f87171',
      seriesName: isCouple ? 'Spese coppia' : 'Spese personali',
      privacyMode: state.ui.privacyMode,
    }));
  }
}

function buildDailyPaceStatsHtml() {
  const dash = state.dashboard;
  const budget = getActiveBudgetObj();
  const fc = budget && budget.forecast;
  if (!dash || !budget || !fc) return '';
  const ym = budget.month;
  const allV = allPeriodView();
  const rawMonthly = (allV && allV.flows && Array.isArray(allV.flows.monthly)) ? allV.flows.monthly : [];
  const monthIncome = round2(rawMonthly.filter((m) => m.month === ym).reduce((sum, m) => sum + (Number(m.income) || 0), 0));
  const v12 = dash.views && dash.views['50'] && dash.views['50']['12m'];
  const baseSalary = isCoupleMode() ? 0 : round2((v12 && v12.kpis && v12.kpis.baseMonthlySalary) || 0);
  const usingSalaryRef = baseSalary > monthIncome;
  const incomeRef = Math.max(monthIncome, baseSalary);
  const spent = round2(fc.spentSoFar || 0);
  const future = round2(fc.expectedRemainingFixed || 0);
  const daysElapsed = Math.max(1, budget.dayOfMonth || 1);
  const daysLeft = Math.max(0, budget.daysRemaining || 0);
  const currentPerDay = round2(spent / daysElapsed);
  const room = round2(incomeRef - spent - future);
  const allowedPerDay = daysLeft > 0 ? round2(room / daysLeft) : 0;
  const over = room < 0;
  const allowedColor = over ? 'var(--expense)' : (currentPerDay > allowedPerDay ? 'var(--warn)' : 'var(--contanti)');
  const mLbl = `${ym.slice(5, 7)}/${ym.slice(0, 4)}`;
  return `
      <div class="mini-stat">
        <div class="mini-stat-label">Consumo attuale / giorno</div>
        <div class="mini-stat-val" style="color:var(--expense);">${moneySpan(currentPerDay)}</div>
        <div class="kpi-note">Media ${escapeHtml(mLbl)} su ${daysElapsed} gg${future > 0 ? ` · +${moneySpan(future, { compact: true })} spese future` : ''}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Disponibile / giorno per pareggiare</div>
        <div class="mini-stat-val" style="color:${allowedColor};">${daysLeft > 0 ? moneySpan(allowedPerDay) : '—'}</div>
        <div class="kpi-note">${over ? 'Già oltre le entrate del mese' : `${daysLeft} gg rimasti · ${usingSalaryRef ? 'su stipendio base' : 'su entrate mese'} ${moneySpan(incomeRef, { compact: true })}`}</div>
      </div>`;
}

function renderCashflowSection(view) {
  const dash = state.dashboard;
  if (!dash || !view) return;

  const range = resolveDetailDateRange();
  const periodInfo = resolveDetailPeriodMonths(range, state.ui.detailPreset);
  const startYm = String(range.startDate || '').slice(0, 7);
  const endYm = String(range.endDate || '').slice(0, 7);
  const monthKeys = buildContinuousMonths(startYm, endYm);

  let granularity = 'month';
  let series = [];

  const det = state.detailResult;
  const detMatchesRange = det && det.startDate === range.startDate && det.endDate === range.endDate && det.account === 'all';
  const useFineGranularity = (monthKeys.length <= 1 || periodInfo.days <= 45) && detMatchesRange && det.trends && det.trends.granularity !== 'month';

  if (useFineGranularity) {
    granularity = det.trends.granularity || 'day';
    const keySet = new Set();
    const incMap = {};
    const expMap = {};
    (det.trends.income || []).forEach((p) => { keySet.add(p.key); incMap[p.key] = Number(p.value) || 0; });
    (det.trends.spendingOverall || []).forEach((p) => { keySet.add(p.key); expMap[p.key] = Number(p.value) || 0; });
    series = Array.from(keySet).sort().map((k) => ({
      key: k,
      income: round2(incMap[k] || 0),
      expenses: round2(expMap[k] || 0),
    }));
  } else {
    granularity = 'month';
    const allV = allPeriodView();
    const rawMonthly = (allV && allV.flows && Array.isArray(allV.flows.monthly)) ? allV.flows.monthly : [];
    const byMonth = {};
    rawMonthly.forEach((m) => {
      if ((!startYm || m.month >= startYm) && (!endYm || m.month <= endYm)) {
        byMonth[m.month] = {
          income: round2((byMonth[m.month]?.income || 0) + (Number(m.income) || 0)),
          expenses: round2((byMonth[m.month]?.expenses || 0) + (Number(m.expenses) || 0)),
        };
      }
    });
    series = monthKeys.length > 0
      ? monthKeys.map((ym) => ({
          key: ym,
          income: byMonth[ym] ? byMonth[ym].income : 0,
          expenses: byMonth[ym] ? byMonth[ym].expenses : 0,
        }))
      : Object.keys(byMonth).sort().map((ym) => ({
          key: ym,
          income: byMonth[ym].income,
          expenses: byMonth[ym].expenses,
        }));
  }

  const totalInc = round2(series.reduce((s, p) => s + p.income, 0));
  const totalExp = round2(series.reduce((s, p) => s + p.expenses, 0));
  const net = round2(totalInc - totalExp);
  const savingsRate = totalInc > 0 ? round2((net / totalInc) * 100) : 0;
  const divisor = Math.max(1, periodInfo.isSubMonth ? 1 : (periodInfo.months || series.length || 1));

  // Conteggio Mesi / Periodi in verde vs in rosso
  const activePeriods = series.filter((p) => p.income > 0 || p.expenses > 0);
  const greenCount = activePeriods.filter((p) => (p.income - p.expenses) >= -0.01).length;
  const redCount = activePeriods.length - greenCount;
  const greenRatio = activePeriods.length > 0 ? greenCount / activePeriods.length : 1;
  const greenColor = greenRatio >= 0.7 ? 'var(--contanti)' : (greenRatio >= 0.5 ? 'var(--warn)' : 'var(--expense)');
  const periodUnit = granularity === 'month' ? 'Mesi in verde' : (granularity === 'week' ? 'Settimane in verde' : 'Giorni in verde');

  const grid = document.getElementById('cashflowSummaryGrid');
  if (grid) {
    const netColor = net >= 0 ? 'var(--contanti)' : 'var(--expense)';
    grid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--contanti);"></span>Entrate nel periodo</div>
        <div class="mini-stat-val" style="color:var(--contanti);">${moneySpan(totalInc)}</div>
        <div class="kpi-note">Media ${moneySpan(round2(totalInc / divisor))}/m</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--expense);"></span>Spese nel periodo</div>
        <div class="mini-stat-val" style="color:var(--expense);">${moneySpan(totalExp)}</div>
        <div class="kpi-note">Media ${moneySpan(round2(totalExp / divisor))}/m</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Saldo netto</div>
        <div class="mini-stat-val" style="color:${netColor};">${moneySpan(net, { signed: true })}</div>
        <div class="kpi-note">${totalInc > 0 ? `Risparmio ${escapeHtml(formatPct(savingsRate, { decimals: 1 }))}` : `Su ${escapeHtml(periodInfo.label)}`}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">${escapeHtml(periodUnit)}</div>
        <div class="mini-stat-val" style="color:${greenColor};">${activePeriods.length > 0 ? `${greenCount} / ${activePeriods.length}` : '—'}</div>
        <div class="kpi-note">${activePeriods.length === 0 ? 'Nessun movimento' : (redCount === 0 ? 'Tutti chiusi in verde ✓' : `${redCount} in rosso`)}</div>
      </div>
      ${buildDailyPaceStatsHtml()}
    `;
  }

  const pillsEl = document.getElementById('cashflowMonthlyPills');
  if (pillsEl) {
    if (granularity === 'month' && activePeriods.length > 0) {
      pillsEl.style.display = 'flex';
      pillsEl.innerHTML = series
        .filter((p) => p.income > 0 || p.expenses > 0)
        .map((p) => {
          const diff = round2(p.income - p.expenses);
          const isPos = diff >= -0.01;
          const lbl = `${p.key.slice(5, 7)}/${p.key.slice(2, 4)}`;
          return `
            <span class="cf-month-pill ${isPos ? 'pos' : 'neg'}" title="Entrate ${formatEur(p.income)} · Spese ${formatEur(p.expenses)}">
              <span class="cf-month-lbl">${escapeHtml(lbl)}</span>
              <strong class="mono">${moneySpan(diff, { signed: true, compact: true })}</strong>
            </span>
          `;
        })
        .join('');
    } else {
      pillsEl.style.display = 'none';
      pillsEl.innerHTML = '';
    }
  }

  const chartEl = document.getElementById('cashflowAreaChartEl');
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderCashflowAreaChart(chartEl, {
      series,
      granularity,
      privacyMode: state.ui.privacyMode,
    }));
  }
}

function getActiveFixedExpensesObj() {
  const dash = state.dashboard;
  if (!dash || !dash.fixedExpenses) return null;
  const key = activeViewKey();
  return dash.fixedExpenses[key] || dash.fixedExpenses[state.ui.shareMode === '100' ? '100' : '50'] || null;
}

function populateFixedCategorySelect() {
  const sel = document.getElementById('fixedCategory');
  if (!sel) return;
  const cur = sel.value || 'Casa';
  const cats = activeOutCategories();
  sel.innerHTML = cats.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  if (cats.includes(cur)) sel.value = cur;
}

function renderFixedExpensesSection() {
  const dash = state.dashboard;
  if (!dash) return;
  populateFixedCategorySelect();

  const fe = getActiveFixedExpensesObj();
  const isCouple = isCoupleMode();
  const scopeSel = document.getElementById('fixedScope');
  if (scopeSel && !document.getElementById('fixedExpenseForm')?.dataset.userTouched) {
    scopeSel.value = isCouple ? 'couple' : 'personal';
  }

  const grid = document.getElementById('fixedExpensesSummaryGrid');
  const listEl = document.getElementById('fixedExpensesList');
  const hintEl = document.getElementById('fixedExpensesHint');
  const restoreBtn = document.getElementById('restoreExcludedFixedBtn');

  if (!fe) {
    if (grid) grid.innerHTML = '';
    if (listEl) listEl.innerHTML = '<div class="empty-state">Nessuna spesa fissa rilevata. Aggiungine una con <strong>+ Aggiungi spesa fissa</strong>.</div>';
    return;
  }

  if (restoreBtn) {
    restoreBtn.style.display = fe.excludedCount > 0 ? 'inline-flex' : 'none';
    restoreBtn.textContent = `Ripristina nascoste (${fe.excludedCount})`;
  }
  if (hintEl) {
    hintEl.textContent = isCouple
      ? `Modalità Coppia (Revolut 100%) · ${fe.autoCount} auto + ${fe.manualCount} manuali`
      : `Modalità Personale (conti 100% + Revolut 50%) · ${fe.autoCount} auto + ${fe.manualCount} manuali`;
  }

  const ratioColor = fe.commitRatioPct >= 65 ? 'var(--danger)' : (fe.commitRatioPct >= 50 ? 'var(--warn)' : 'var(--contanti)');
  const incColor = fe.priceIncreaseCount > 0 ? 'var(--warn)' : 'var(--contanti)';

  if (grid) {
    grid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label">Impegnati / mese</div>
        <div class="mini-stat-val">${moneySpan(fe.totalMonthly)}</div>
        <div class="kpi-note">${moneySpan(fe.totalAnnual)} / anno</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Reddito impegnato</div>
        <div class="mini-stat-val" style="color:${ratioColor};">${fe.monthlyIncomeRef > 0 ? escapeHtml(formatPct(fe.commitRatioPct, { decimals: 0 })) : '—'}</div>
        <div class="kpi-note">${fe.monthlyIncomeRef > 0 ? `Su ${moneySpan(fe.monthlyIncomeRef)}/m` : 'Reddito base n/d'}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Reddito libero / mese</div>
        <div class="mini-stat-val" style="color:var(--contanti);">${fe.monthlyIncomeRef > 0 ? moneySpan(fe.freeMonthlyIncome) : '—'}</div>
        <div class="kpi-note">Prima delle spese variabili</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Alert aumenti</div>
        <div class="mini-stat-val" style="color:${incColor};">${fe.priceIncreaseCount > 0 ? `${fe.priceIncreaseCount} ↑` : '0 ✓'}</div>
        <div class="kpi-note">${fe.priceIncreaseCount > 0 ? 'Rincari rilevati su ricorrenti' : 'Prezzi stabili'}</div>
      </div>
    `;
  }

  if (listEl) {
    if (!fe.items || fe.items.length === 0) {
      listEl.innerHTML = '<div class="empty-state">Nessuna spesa fissa attiva in questa modalità. Premi <strong>+ Aggiungi spesa fissa</strong> per inserirne una.</div>';
    } else {
      const feShown = state.fixedExpanded ? fe.items : fe.items.slice(0, 2);
      const feWrap = document.getElementById('fixedShowMoreWrap');
      const feBtn = document.getElementById('fixedShowMoreBtn');
      if (feWrap) feWrap.style.display = fe.items.length > 2 ? '' : 'none';
      if (feBtn) feBtn.textContent = state.fixedExpanded ? 'Mostra solo prime 2' : `Mostra altre (${fe.items.length - 2})`;
      listEl.innerHTML = feShown.map((it) => {
        const ricLbl = it.ricorrenza === 'annuale' ? 'Annuale' : (it.ricorrenza === 'bimestrale' ? 'Bimestrale' : 'Mensile');
        const eqNote = it.ricorrenza !== 'mensile' ? ` · ${moneySpan(it.amount)}/${it.ricorrenza === 'annuale' ? 'anno' : '2m'}` : '';
        const incBadge = it.hasPriceIncrease
          ? `<span class="badge verifica" title="Media precedente ${formatEur(it.prevAmount)} → ultimo ${formatEur(it.amount)}">↑ +${Math.round(it.priceDeltaPct)}%</span>`
          : '';
        const srcBadge = it.source === 'manual'
          ? '<span class="badge manuale">Manuale</span>'
          : '<span class="badge ai">Auto</span>';
        const actionBtn = it.source === 'manual'
          ? `<button type="button" class="btn btn-secondary btn-sm" data-fixed-delete="${escapeHtml(it.id)}" title="Elimina spesa fissa manuale">✕</button>`
          : `<button type="button" class="btn btn-secondary btn-sm" data-fixed-hide="${escapeHtml(it.patternKey)}" title="Nascondi dalle spese fisse">✕</button>`;
        return `
          <div class="tx-row">
            <div class="tx-main">
              <div class="tx-desc">${escapeHtml(it.titolo)}</div>
              <div class="tx-meta">
                <span class="badge">${escapeHtml(it.category)}</span>
                <span class="badge">${escapeHtml(ricLbl)}</span>
                <span class="badge">${escapeHtml(it.account)}</span>
                ${srcBadge}
                ${incBadge}
              </div>
            </div>
            <div class="detail-tx-right">
              <div style="text-align:right;">
                <div class="tx-amt neg">${moneySpan(-it.monthlyAmount)}<small style="font-weight:400;opacity:0.7;">/m</small></div>
                ${eqNote ? `<div class="helper-text" style="margin:0;font-size:10.5px;">${eqNote}</div>` : ''}
              </div>
              ${actionBtn}
            </div>
          </div>
        `;
      }).join('');
    }
  }
}

function renderAssetAllocationCard() {
  const dash = state.dashboard;
  const wrap = document.getElementById('silosAssetAllocWrap');
  const gridWrap = document.querySelector('.silos-and-pie-grid');
  if (!dash || !wrap) return;

  if (isCoupleMode() || !dash.assetAllocation) {
    wrap.style.display = 'none';
    if (gridWrap) gridWrap.classList.add('couple-only');
    return;
  }
  wrap.style.display = 'flex';
  if (gridWrap) gridWrap.classList.remove('couple-only');

  const aa = dash.assetAllocation;

  const pieEl = document.getElementById('assetAllocPieChartEl');
  if (pieEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderAssetAllocationPieChart(pieEl, aa, state.ui.privacyMode));
  }

  const legendEl = document.getElementById('assetAllocLegend');
  if (legendEl) {
    legendEl.innerHTML = `
      <div class="alloc-pie-legend-row">
        <span class="dot" style="background:var(--webank);"></span>
        <span class="alloc-lbl">Operativo</span>
        <strong class="mono">${moneySpan(aa.operationalBalance, { compact: true })}</strong>
        <span class="alloc-pct mono">${escapeHtml(formatPct(aa.operationalPct, { decimals: 0 }))}</span>
      </div>
      <div class="alloc-pie-legend-row">
        <span class="dot" style="background:var(--bbva);"></span>
        <span class="alloc-lbl">Emergenza (BBVA)</span>
        <strong class="mono">${moneySpan(aa.emergencyBalance, { compact: true })}</strong>
        <span class="alloc-pct mono">${escapeHtml(formatPct(aa.emergencyPct, { decimals: 0 }))}</span>
      </div>
      <div class="alloc-pie-legend-row">
        <span class="dot" style="background:var(--pac);"></span>
        <span class="alloc-lbl">Conto Titoli</span>
        <strong class="mono">${moneySpan(aa.investmentsBalance, { compact: true })}</strong>
        <span class="alloc-pct mono">${escapeHtml(formatPct(aa.investmentsPct, { decimals: 0 }))}</span>
      </div>
    `;
  }

  const noteEl = document.getElementById('assetAllocActionNote');
  if (noteEl) {
    let actionLine = '';
    if (aa.emergencyGapEur > 0) {
      const plan = efMonthlyPlan(aa, aa.emergencyTargetEur, aa.emergencyTargetDate);
      if (plan.monthly > 0) {
        actionLine = `Obiettivo ${moneySpan(aa.emergencyTargetEur, { compact: true })} entro ${escapeHtml(formatDateIT(aa.emergencyTargetDate))}: versa <strong>${moneySpan(plan.monthly, { compact: true })}/mese</strong> su BBVA (mancano ${moneySpan(aa.emergencyGapEur, { compact: true })}).`;
      } else {
        actionLine = `Mancano <strong>${moneySpan(aa.emergencyGapEur, { compact: true })}</strong> al fondo emergenza. <a href="#" data-silo-action="ef-goal">Imposta una data</a> per la quota mensile.`;
      }
    } else if (aa.cashDragEur >= 100) {
      actionLine = `Fondo Emergenza ✓ · <strong>Cash Drag ${moneySpan(aa.cashDragEur, { compact: true })}</strong> valutabile per Conto Titoli.`;
    } else {
      actionLine = `Fondo Emergenza completo (${aa.emergencyCoverageMonths.toFixed(1).replace('.', ',')}m) · allocazione equilibrata ✓`;
    }
    noteEl.innerHTML = actionLine;
  }
}

function renderPacTrendSection(view) {
  const dash = state.dashboard;
  const wrapGrid = document.getElementById('wealthAndTitoliGrid');
  if (!dash || !view) return;
  if (isCoupleMode()) {
    if (wrapGrid) wrapGrid.style.display = 'none';
    return;
  }
  if (wrapGrid) wrapGrid.style.display = '';

  const years = Array.isArray(dash.meta && dash.meta.availableYears) ? [...dash.meta.availableYears].map(String).sort().reverse() : [];
  let win = state.ui.pacCardWindow || '12m';
  if (win !== '12m' && !(win.startsWith('year:') && years.includes(win.slice(5)))) win = '12m';
  state.ui.pacCardWindow = win;
  const grpEl = document.getElementById('pacCardWindowGroup');
  if (grpEl) {
    grpEl.innerHTML = ['12m', ...years.map((y) => `year:${y}`)].map((w) => (
      `<button type="button" class="${w === win ? 'active' : ''}" data-pac-window="${escapeHtml(w)}">${w === '12m' ? '12M' : escapeHtml(w.slice(5))}</button>`
    )).join('');
  }
  const lastYm = String(dash.meta.lastDate || todayIso()).slice(0, 7);
  let startYm;
  let endYm;
  if (win === '12m') {
    endYm = lastYm;
    startYm = addMonthsIso(`${lastYm}-01`, -11).slice(0, 7);
  } else {
    const y = win.slice(5);
    startYm = `${y}-01`;
    endYm = `${y}-12`;
    if (y === lastYm.slice(0, 4)) endYm = lastYm;
  }
  const allV = allPeriodView();
  const rawMonthly = (allV && allV.flows && Array.isArray(allV.flows.monthly)) ? allV.flows.monthly : [];
  const byMonth = {};
  rawMonthly.forEach((m) => {
    if (m.month >= startYm && m.month <= endYm) {
      byMonth[m.month] = round2((byMonth[m.month] || 0) + (Number(m.toPac) || 0));
    }
  });

  const monthKeys = buildContinuousMonths(startYm, endYm);
  const series = monthKeys.length > 0
    ? monthKeys.map((ym) => ({ month: ym, amount: byMonth[ym] || 0 }))
    : Object.keys(byMonth).sort().map((ym) => ({ month: ym, amount: byMonth[ym] || 0 }));

  const total = round2(series.reduce((s, p) => s + p.amount, 0));
  const avg = series.length > 0 ? round2(total / series.length) : 0;
  const activeMonths = series.filter((p) => p.amount > 0).length;
  const lastVal = series.length > 0 ? series[series.length - 1].amount : 0;

  const grid = document.getElementById('pacTrendSummaryGrid');
  if (grid) {
    grid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--pac);"></span>Totale versato</div>
        <div class="mini-stat-val" style="color:var(--pac);">${moneySpan(total)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--bbva);"></span>Media mensile</div>
        <div class="mini-stat-val" style="color:var(--bbva);">${moneySpan(avg)}</div>
        <div class="kpi-note">Su ${escapeHtml(String(series.length))} mesi</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Mesi con versamento</div>
        <div class="mini-stat-val mono">${escapeHtml(String(activeMonths))}/${escapeHtml(String(series.length))}</div>
        <div class="kpi-note">Ultimo mese: ${moneySpan(lastVal)}</div>
      </div>
    `;
  }

  const chartEl = document.getElementById('pacTrendChartEl');
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderPacMonthlyTrendChart(chartEl, series, state.ui.privacyMode));
  }
}

function renderSilosHeroAndGrid() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;

  const weights = state.accountWeights;
  const isCouple = isCoupleMode();
  const isCustom = hasCustomSiloWeights();
  const isTotalWealth = !isCouple && state.ui.wealthViewMode === 'total';
  const liquidVal = round2(view.kpis.liquidity || 0);
  const pacVal = round2(view.silos.pac || 0);
  const totalVal = round2(view.kpis.netWorth || view.silos.total || 0);

  document.getElementById('wealthLiquidBtn')?.classList.toggle('active', !isTotalWealth);
  document.getElementById('wealthTotalBtn')?.classList.toggle('active', isTotalWealth);
  const wealthTotalBtn = document.getElementById('wealthTotalBtn');
  if (wealthTotalBtn) wealthTotalBtn.disabled = isCouple || (weights.PAC || 0) === 0;

  const heroLbl = document.getElementById('silosHeroLabel');
  if (heroLbl) {
    if (isCouple) {
      heroLbl.textContent = 'Saldo Coppia (Revolut 100%)';
    } else if (isCustom) {
      heroLbl.textContent = isTotalWealth
        ? 'Patrimonio Totale (conti selezionati)'
        : 'Patrimonio Liquido (conti selezionati)';
    } else {
      heroLbl.textContent = isTotalWealth
        ? 'Patrimonio Totale (Liquido + PAC)'
        : 'Patrimonio Liquido (4 Silos)';
    }
  }
  const totalEl = document.getElementById('silosTotalValue');
  if (totalEl) totalEl.textContent = formatEur(isTotalWealth ? totalVal : liquidVal);

  const customBar = document.getElementById('silosCustomBar');
  const customSummary = document.getElementById('silosCustomSummary');
  if (customBar) {
    customBar.style.display = isCustom ? 'flex' : 'none';
    if (isCustom && customSummary) {
      customSummary.textContent = `Filtro conti: ${describeCustomSiloWeights(weights)}`;
    }
  }
  const hintBar = document.getElementById('silosHintBar');
  if (hintBar) {
    hintBar.textContent = isCouple
      ? 'Modalità Coppia attiva · Solo Revolut cointestato (100%). Passa a Personale per personalizzare i silos.'
      : 'Tieni premuto (o tasto destro) su un silos per escluderlo o cambiare la quota Revolut';
  }

  const pacUsingRet = Boolean(dash.silosBase && dash.silosBase.pacUseCurrentReturn);
  const pacRetPct = (dash.silosBase && Number(dash.silosBase.pacCurrentReturnPct)) || 0;
  const trBtn = document.getElementById('silosTrBadgeBtn');
  if (trBtn) {
    trBtn.style.display = isCouple ? 'none' : '';
    trBtn.textContent = pacUsingRet
      ? `Rend. Titoli: ${formatPct(pacRetPct, { signed: true })}`
      : 'Rend. Titoli: 0%';
    trBtn.className = `badge ${pacUsingRet ? 'manuale' : 'ai'} clickable-badge`;
  }

  const breakdown = document.getElementById('wealthBreakdownStrip');
  if (breakdown) {
    if (isCouple) {
      breakdown.innerHTML = `
        <span class="wealth-breakdown-item"><span class="dot" style="background:var(--revolut);"></span>Revolut 100%: <strong class="mono">${moneySpan(liquidVal)}</strong></span>
        <span class="wealth-breakdown-item" style="color:var(--text-muted);">Conti personali esclusi in Modalità Coppia</span>
      `;
    } else {
      breakdown.innerHTML = `
        <span class="wealth-breakdown-item"><span class="dot" style="background:var(--bbva);"></span>Liquido: <strong class="mono">${moneySpan(liquidVal)}</strong></span>
        <span class="wealth-breakdown-item"><span class="dot" style="background:var(--pac);"></span>Conto Titoli: <strong class="mono">${moneySpan(pacVal)}</strong></span>
        <span class="wealth-breakdown-item"><span class="dot" style="background:var(--contanti);"></span>Totale: <strong class="mono">${moneySpan(totalVal)}</strong></span>
      `;
    }
  }

  const grid = document.getElementById('silosGrid');
  if (grid) {
    const keys = ['bbva', 'webank', 'revolut', 'pac', 'contanti'];
    const accNameMap = { bbva: 'BBVA', webank: 'Webank', revolut: 'Revolut', pac: 'PAC', contanti: 'Contanti' };
    const totalPos = keys.reduce((s, k) => s + Math.max(0, view.silos[k] || 0), 0);
    const aa = (!isCouple && dash.assetAllocation) ? dash.assetAllocation : null;
    // Usa i saldi base per la sagoma visiva anche quando un silos è spento (grigio)
    const rawVals = {
      bbva: dash.silosBase ? (dash.silosBase.bbva || 0) : 0,
      webank: dash.silosBase ? (dash.silosBase.webank || 0) : 0,
      revolut: dash.silosBase ? (dash.silosBase.revolut100 || 0) : 0,
      pac: dash.silosBase ? (dash.silosBase.pac || 0) : 0,
      contanti: dash.silosBase ? (dash.silosBase.contanti || 0) : 0,
    };
    const maxVal = Math.max(1, ...keys.map((k) => {
      const w = getAccountWeight(accNameMap[k], weights);
      return Math.max(0, w > 0 ? (view.silos[k] || 0) : rawVals[k]);
    }));

    grid.innerHTML = keys.map((k) => {
      const accName = accNameMap[k];
      const meta = SILO_META[k];
      const weight = getAccountWeight(accName, weights);
      const isDisabled = weight <= 0;
      const isHalf = k === 'revolut' && weight === 0.5;
      const activeVal = view.silos[k] || 0;
      const displayVal = isDisabled ? rawVals[k] : activeVal;
      const pct = (!isDisabled && totalPos > 0) ? Math.max(0, (Math.max(0, activeVal) / totalPos) * 100) : 0;
      const isBbvaEf = k === 'bbva' && !isDisabled && aa && aa.emergencyTargetEur > 0;
      const heightPct = isBbvaEf
        ? Math.max(6, Math.min(100, Math.round(aa.emergencyProgressPct)))
        : (displayVal > 0 ? Math.max(8, Math.round((displayVal / maxVal) * 92)) : 0);
      const scaleY = (heightPct / 100).toFixed(3);
      const topPctLabel = isDisabled
        ? '0%'
        : (isBbvaEf ? `${Math.round(aa.emergencyProgressPct)}%` : formatPct(pct, { decimals: 0 }));
      const isPac = k === 'pac';
      const sub = isDisabled
        ? 'Escluso (0%)'
        : (k === 'revolut'
          ? (weight === 0.5 ? 'Quota 50%' : 'Totale 100%')
          : (isPac ? (pacUsingRet ? 'Con rend.' : 'Solo versato') : meta.sublabel));
      const efNote = isBbvaEf
        ? (aa.emergencyGapEur > 0
          ? `<div class="silo-ef-note">Rimanente ${moneySpan(aa.emergencyGapEur, { compact: true })} · Tocca per obiettivo</div>`
          : '<div class="silo-ef-note" style="color:var(--contanti);">Target ✓</div>')
        : '';
      const retBadge = (!isDisabled && isPac && pacUsingRet)
        ? `<span class="silo-return-badge${pacRetPct < 0 ? ' neg' : ''}">${escapeHtml(formatPct(pacRetPct, { signed: true }))}</span>`
        : '';
      const pushAccKey = k === 'bbva' ? 'BBVA' : (k === 'webank' ? 'Webank' : (k === 'revolut' ? 'Revolut' : (k === 'pac' ? 'PAC' : '')));
      const pushInfo = (!isDisabled && pushAccKey && dash.silosBase && dash.silosBase.pushPending) ? dash.silosBase.pushPending[pushAccKey] : null;
      const pushDeltaVal = pushInfo ? pushInfo.delta * weight : 0;
      const pushBadge = (pushInfo && pushInfo.count > 0)
        ? `<span class="silo-return-badge" title="Include ${pushInfo.count} moviment${pushInfo.count === 1 ? 'o' : 'i'} da notifica push (${formatEur(pushDeltaVal, { signed: true })}) in attesa di estratto conto">⚡ ${pushInfo.count} push</span>`
        : '';
      const colClasses = [
        'silo-col',
        isPac && !isDisabled ? 'silo-card clickable' : '',
        isHalf ? 'silo-half' : '',
        isDisabled ? 'silo-disabled' : '',
      ].filter(Boolean).join(' ');
      const pacAttrs = (isPac && !isDisabled)
        ? ' data-silo-action="pac-return" role="button" tabindex="0" title="Tocca per rendimento · Tieni premuto per escludere"'
        : (isBbvaEf && !isCouple)
        ? ' data-silo-action="ef-goal" role="button" tabindex="0" title="Tocca per impostare l\'obiettivo Fondo Emergenza · Tieni premuto per escludere"'
        : ` title="${isCouple ? (isDisabled ? 'Escluso in Modalità Coppia' : 'Attivo al 100% in Modalità Coppia') : (isBbvaEf ? `Fondo Emergenza: ${formatEur(aa.emergencyBalance)} su ${formatEur(aa.emergencyTargetEur)}` : 'Tieni premuto per escludere o cambiare quota')}"`;

      return `
        <div class="${colClasses}" data-silo-key="${escapeHtml(accName)}"${pacAttrs}>
          <div class="silo-vessel">
            <span class="silo-pct">${escapeHtml(topPctLabel)}</span>
            <div class="silo-fill" data-target-height="${heightPct}" style="background:${meta.bgGrad};transform:scaleY(${scaleY});"></div>
          </div>
          <div class="silo-meta">
            <div class="silo-name">${escapeHtml(meta.label)}</div>
            <div class="silo-sub">${escapeHtml(sub)}</div>
            <div class="silo-val money" style="color:var(--${k});">${escapeHtml(formatEur(displayVal, { compact: Math.abs(displayVal) >= 1000 }))}</div>
            ${efNote}${retBadge}${pushBadge}
          </div>
        </div>
      `;
    }).join('');
  }
  renderAssetAllocationCard();
}

function renderExploreSection() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;

  const isCouple = isCoupleMode();
  const flowsBtn = document.getElementById('exploreFlowsBtn');
  if (flowsBtn) flowsBtn.style.display = isCouple ? 'none' : '';
  const cardTitle = document.getElementById('detailContiTitle');
  if (cardTitle) {
    cardTitle.textContent = isCouple ? 'Analisi Spese di Coppia' : 'Analisi Spese & Flussi';
  }

  let rawMode = state.ui.exploreMode;
  if (isCouple && rawMode === 'flows') rawMode = 'cashflow';
  const mode = ['flows', 'income', 'spending', 'cashflow', 'fixed'].includes(rawMode) ? rawMode : 'cashflow';
  state.ui.exploreMode = mode;

  document.getElementById('exploreSpendingBtn')?.classList.toggle('active', mode === 'spending');
  document.getElementById('exploreFlowsBtn')?.classList.toggle('active', mode === 'flows');
  document.getElementById('exploreIncomeBtn')?.classList.toggle('active', mode === 'income');
  document.getElementById('exploreCashflowBtn')?.classList.toggle('active', mode === 'cashflow');
  document.getElementById('exploreFixedBtn')?.classList.toggle('active', mode === 'fixed');

  document.getElementById('spendingSection').style.display = mode === 'spending' ? 'block' : 'none';
  document.getElementById('flowsSection').style.display = mode === 'flows' ? 'block' : 'none';
  document.getElementById('incomeSection').style.display = mode === 'income' ? 'block' : 'none';
  const cfSec = document.getElementById('cashflowSection');
  if (cfSec) cfSec.style.display = mode === 'cashflow' ? 'block' : 'none';
  const fixedSec = document.getElementById('fixedExpensesSection');
  if (fixedSec) fixedSec.style.display = mode === 'fixed' ? 'block' : 'none';

  const periodBar = document.querySelector('#detailContiBody .detail-period-bar');
  if (periodBar) periodBar.style.display = mode === 'fixed' ? 'none' : '';

  document.getElementById('flowsChartToggle').style.display = mode === 'flows' ? 'inline-flex' : 'none';
  document.getElementById('catChartToggle').style.display = mode === 'spending' ? 'inline-flex' : 'none';

  document.querySelectorAll('[data-flow-chart]').forEach((b) => {
    b.classList.toggle('active', b.dataset.flowChart === state.ui.flowsChartType);
  });
  document.querySelectorAll('[data-cat-chart]').forEach((b) => {
    b.classList.toggle('active', b.dataset.catChart === state.ui.categoryChartType);
  });

  if (mode === 'flows') {
    renderFlowsExploreSection(view);
  } else if (mode === 'spending') {
    const det = state.detailResult;
    const activeCats = (det && Array.isArray(det.categories)) ? det.categories : view.categories;
    const chartEl = document.getElementById('categoriesChartEl');
    if (chartEl && state.ui.activeTab === 'panoramica') {
      requestAnimationFrame(() => {
        if (state.ui.categoryChartType === 'sankey') {
          const links = resolveSpendingSankeyLinks(det, view);
          renderSpendingSankeyChart(chartEl, links, state.ui.privacyMode, (cat) => drillDownToCategory(cat, null, { scroll: false }));
        } else {
          renderCategoriesChart(chartEl, activeCats, state.ui.categoryChartType, state.ui.privacyMode, (cat) => drillDownToCategory(cat, null, { scroll: false }));
        }
      });
    }
    const catCnt = document.getElementById('spendingCatCount');
    if (catCnt) catCnt.textContent = `(${(activeCats || []).length})`;
    const listEl = document.getElementById('categoriesListEl');
    if (listEl) {
      listEl.innerHTML = renderCategoryBarsHtml(activeCats, { clickable: true, activeCategory: state.ui.detailCategory || 'all' });
    }
    renderSpendingMonthlyLineSection();
  } else if (mode === 'cashflow') {
    renderCashflowSection(view);
  } else if (mode === 'fixed') {
    renderFixedExpensesSection();
  } else {
    renderIncomeSection(view);
  }
}

function ensureAllTxLoaded() {
  const isCouple = isCoupleMode();
  const accBar = document.getElementById('allTxAccountBar');
  if (accBar) accBar.style.display = isCouple ? 'none' : 'inline-flex';
  const effAcc = isCouple ? 'Revolut' : (state.allTxAccount || 'all');
  const reqKey = `${state.settings.mode}|${effAcc}|${state.allTxFilter}|${state.allTxSearch}`;
  if (state.allTxLoadedKey !== reqKey && !state.allTxLoading) {
    state.allTxExpandedCount = 5;
    loadAllTxList({ resetPage: true });
  } else {
    renderAllTxList();
  }
}

function buildAllTxRowHtml(tx) {
  const isOut = tx.Tipo === 'Uscita';
  const isTransfer = tx.Tipo === 'Giroconto' || tx.Tipo === 'Giroconto_In' || tx.Tipo === 'Versamento_PAC';
  const amtVal = Number(tx.Importo_Netto) || 0;
  const amtCls = isTransfer ? '' : (amtVal >= 0 ? 'pos' : 'neg');
  const accLabel = tx.Conto === 'PAC' ? 'Conto Titoli' : (tx.Conto || '');
  const catColor = getCategoryColor(tx.Categoria || 'Altro');
  const canPickCat = isOut && !/commiss/i.test(String(tx.Descrizione || ''));
  const catHtml = canPickCat
    ? `<button type="button" class="cat-pill-btn" data-alltx-pick-cat="${escapeHtml(tx.ID_Hash)}" title="Cambia categoria"><span class="dot" style="background:${escapeHtml(catColor)};"></span><span class="cat-pill-label">${escapeHtml(tx.Categoria || 'Altro')}</span></button>`
    : `<span class="badge">${escapeHtml(tx.Categoria || tx.Tipo || '')}</span>`;
  return `
    <div class="tx-row">
      <div class="tx-main">
        <div class="tx-desc">${escapeHtml(tx.Descrizione || '')}</div>
        <div class="tx-meta">
          <span class="mono">${escapeHtml(formatDateIT(tx.Data))}</span>
          <span class="badge">${escapeHtml(accLabel)}</span>
          ${catHtml}
        </div>
      </div>
      <div class="tx-amt ${amtCls}">${moneySpan(amtVal, { signed: true })}</div>
    </div>
  `;
}

function renderAllTxList({ appendFrom = -1 } = {}) {
  const listEl = document.getElementById('allTxList');
  const cntEl = document.getElementById('allTxCountBadge');
  const moreWrap = document.getElementById('allTxLoadMoreWrap');
  const moreBtn = document.getElementById('allTxLoadMoreBtn');
  if (!listEl) return;

  const isCouple = isCoupleMode();
  const accBar = document.getElementById('allTxAccountBar');
  if (accBar) accBar.style.display = isCouple ? 'none' : 'inline-flex';
  document.querySelectorAll('[data-alltx-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.alltxFilter === state.allTxFilter);
  });
  document.querySelectorAll('[data-alltx-account]').forEach((b) => {
    b.classList.toggle('active', b.dataset.alltxAccount === state.allTxAccount);
  });

  if (cntEl) {
    cntEl.textContent = `${Math.min(state.allTxExpandedCount, state.allTxItems.length)} / ${state.allTxTotal}`;
  }

  if (state.allTxLoading && state.allTxItems.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Caricamento movimenti...</div>';
    if (moreWrap) moreWrap.style.display = 'none';
    return;
  }

  if (state.allTxItems.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Nessun movimento trovato con questi filtri.</div>';
    if (moreWrap) moreWrap.style.display = 'none';
    return;
  }

  if (appendFrom >= 0 && appendFrom < state.allTxItems.length) {
    const html = state.allTxItems.slice(appendFrom, state.allTxExpandedCount).map(buildAllTxRowHtml).join('');
    listEl.insertAdjacentHTML('beforeend', html);
  } else {
    listEl.innerHTML = state.allTxItems.slice(0, state.allTxExpandedCount).map(buildAllTxRowHtml).join('');
  }

  const shown = Math.min(state.allTxExpandedCount, state.allTxItems.length);
  const remaining = Math.max(0, state.allTxTotal - shown);
  if (moreWrap) moreWrap.style.display = remaining > 0 ? 'block' : 'none';
  if (moreBtn && remaining > 0) {
    moreBtn.textContent = `Mostra altri (${remaining} rimanenti)`;
  }
}

async function loadAllTxList({ resetPage = false } = {}) {
  if (!state.dashboard) return;
  if (resetPage) {
    state.allTxPage = 1;
    state.allTxExpandedCount = 5;
    state.allTxItems = [];
  }
  if (state.allTxAbortCtrl) {
    try { state.allTxAbortCtrl.abort(); } catch (_) {}
  }
  const ctrl = new AbortController();
  state.allTxAbortCtrl = ctrl;
  const seq = ++state.allTxSeq;
  const isCouple = isCoupleMode();
  const effAccount = isCouple ? 'Revolut' : (state.allTxAccount || 'all');
  const reqKey = `${state.settings.mode}|${effAccount}|${state.allTxFilter}|${state.allTxSearch}`;

  state.allTxLoading = true;
  if (resetPage) renderAllTxList();

  try {
    const res = await fetchTransactions(
      state.settings,
      {
        filter: state.allTxFilter || 'all',
        account: effAccount,
        search: state.allTxSearch || '',
        page: state.allTxPage,
        pageSize: state.allTxPageSize,
      },
      { signal: ctrl.signal }
    );
    if (seq !== state.allTxSeq) return;
    const prevLen = state.allTxItems.length;
    const incoming = Array.isArray(res.items) ? res.items : [];
    state.allTxItems = resetPage ? incoming : [...state.allTxItems, ...incoming];
    state.allTxTotal = Number(res.total) || state.allTxItems.length;
    state.allTxLoadedKey = reqKey;
    state.allTxLoading = false;
    renderAllTxList({ appendFrom: resetPage ? -1 : prevLen });
  } catch (err) {
    if (isAbortError(err) || seq !== state.allTxSeq) return;
    state.allTxLoading = false;
    showToast(`Errore caricamento movimenti: ${err.message}`, 'error');
  }
}

function renderSilosView() {
  renderSilosHeroAndGrid();
  renderExploreSection();
  ensureAllTxLoaded();
}

function renderAiChatMessages() {
  const box = document.getElementById('aiChatMessages');
  if (!box) return;
  if (state.chatHistory.length === 0) {
    box.innerHTML = `
      <div class="chat-msg model">
        Ciao! Sono l'assistente di <strong>Finanze Silos</strong>. Posso eseguire query in tempo reale su tutto il tuo storico (totali per categoria, esercente, mese o anno, budget corrente e bilancio coppia). Fammi pure una domanda!
      </div>
    `;
    return;
  }
  box.innerHTML = state.chatHistory.map((m) => {
    const qCnt = Array.isArray(m.queriesExecuted) ? m.queriesExecuted.length : 0;
    const qPill = qCnt > 0 ? `<div class="chat-query-pill">🔍 ${qCnt} query</div>` : '';
    const meta = m.tokens ? `<span class="chat-msg-meta">${escapeHtml(formatTokenCount(m.tokens))} tok${m.isDemo ? ' · Demo' : ''}</span>` : '';
    return `<div class="chat-msg ${m.role === 'user' ? 'user' : 'model'}">${escapeHtml(m.text)}${qPill}${meta}</div>`;
  }).join('');
  box.scrollTop = box.scrollHeight;
}

function formatDetailPresetLabel(preset, range) {
  const p = preset || '12m';
  if (p === '15d') return 'Ultimi 15 giorni';
  if (p === 'this_month') return 'Questo mese';
  if (p === 'last_month') return 'Lo scorso mese';
  if (p === '30d' || p === '1m') return 'Ultimi 30 giorni';
  if (p === '3m') return 'Ultimi 3 mesi';
  if (p === '6m') return 'Ultimi 6 mesi';
  if (p === '12m') return 'Ultimi 12 mesi';
  if (p === 'all') return 'Tutto lo storico';
  if (/^year:\d{4}$/.test(p)) return `Anno ${p.slice(5)}`;
  if (range && range.startDate && range.endDate) {
    return `${formatDateIT(range.startDate)} – ${formatDateIT(range.endDate)}`;
  }
  return p.toUpperCase();
}

function resolveDetailDateRange() {
  const dash = state.dashboard;
  const lastDate = (dash && dash.meta.lastDate) || todayIso();
  const earliestDate = (dash && dash.meta.earliestDate) || lastDate;
  const preset = state.ui.detailPreset || '12m';

  if (preset === 'custom') {
    return {
      startDate: state.ui.detailStartDate || earliestDate,
      endDate: state.ui.detailEndDate || lastDate,
    };
  }
  if (/^year:\d{4}$/.test(preset)) {
    const yr = preset.slice(5);
    return { startDate: `${yr}-01-01`, endDate: `${yr}-12-31` };
  }
  if (preset === 'this_month') {
    let start = `${lastDate.slice(0, 7)}-01`;
    if (start < earliestDate) start = earliestDate;
    return { startDate: start, endDate: lastDate };
  }
  if (preset === 'last_month') {
    const y = parseInt(lastDate.slice(0, 4), 10);
    const m = parseInt(lastDate.slice(5, 7), 10);
    const pm = m === 1 ? 12 : m - 1;
    const py = m === 1 ? y - 1 : y;
    const lastDay = new Date(Date.UTC(py, pm, 0)).getUTCDate();
    const ymStr = `${py}-${String(pm).padStart(2, '0')}`;
    let start = `${ymStr}-01`;
    const end = `${ymStr}-${String(lastDay).padStart(2, '0')}`;
    if (start < earliestDate) start = earliestDate;
    return { startDate: start, endDate: end };
  }
  let start = earliestDate;
  if (preset === '3d') start = addDaysIso(lastDate, -2);
  else if (preset === '7d') start = addDaysIso(lastDate, -6);
  else if (preset === '15d') start = addDaysIso(lastDate, -14);
  else if (preset === '30d') start = addDaysIso(lastDate, -29);
  else if (preset === '1m') start = addMonthsIso(lastDate, -1);
  else if (preset === '3m') start = addMonthsIso(lastDate, -3);
  else if (preset === '6m') start = addMonthsIso(lastDate, -6);
  else if (preset === '12m') start = addMonthsIso(lastDate, -12);
  if (start < earliestDate) start = earliestDate;
  return { startDate: start, endDate: lastDate };
}

function buildDetailRequestParams() {
  ensureValidDetailAccount();
  const range = resolveDetailDateRange();
  const acc = (state.ui.detailAccount && state.ui.detailAccount !== 'couple100') ? state.ui.detailAccount : 'all';
  return {
    startDate: range.startDate,
    endDate: range.endDate,
    account: acc,
    shareMode: state.ui.shareMode || '50',
    category: state.ui.detailCategory || 'all',
    accountWeights: { ...state.accountWeights },
  };
}

function detailParamsSignature(p) {
  const wSig = p.accountWeights ? weightsSignature(p.accountWeights) : '';
  return `${p.startDate}|${p.endDate}|${p.account}|${p.shareMode}|${p.category}|${wSig}`;
}

let _lastYearPillsSig = '';
let _lastDetailCatOptsSig = '';

function setDetailPeriodPopoverOpen(open) {
  state.detailFilterOpen = Boolean(open);
  const pop = document.getElementById('detailPeriodPopover');
  const btn = document.getElementById('detailPeriodBtn');
  if (pop) pop.style.display = state.detailFilterOpen ? 'block' : 'none';
  if (btn) {
    btn.setAttribute('aria-expanded', state.detailFilterOpen ? 'true' : 'false');
    btn.classList.toggle('open', state.detailFilterOpen);
  }
}

function populateDetailFilterControls() {
  const dash = state.dashboard;
  if (!dash) return;

  // Dynamic year pills inside the calendar popover
  const yearWrap = document.getElementById('detailYearPills');
  const yearSec = document.getElementById('detailYearSection');
  const years = dash.meta.availableYears || [];
  if (yearWrap) {
    const yearsSig = years.join(',');
    if (yearsSig !== _lastYearPillsSig) {
      _lastYearPillsSig = yearsSig;
      yearWrap.innerHTML = years.map((yr) => {
        const key = `year:${yr}`;
        return `<button type="button" class="period-preset-btn" data-detail-preset="${escapeHtml(key)}">${escapeHtml(yr)}</button>`;
      }).join('');
    }
    if (yearSec) yearSec.style.display = years.length > 0 ? '' : 'none';
  }

  const curPreset = state.ui.detailPreset === '1m' ? '30d' : (state.ui.detailPreset || '12m');
  document.querySelectorAll('#detailPeriodPopover [data-detail-preset]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.detailPreset === curPreset);
  });

  const range = resolveDetailDateRange();
  const lblEl = document.getElementById('detailPeriodBtnLabel');
  if (lblEl) lblEl.textContent = formatDetailPresetLabel(state.ui.detailPreset, range);

  const sEl = document.getElementById('detailStartDate');
  const eEl = document.getElementById('detailEndDate');
  if (sEl && document.activeElement !== sEl && sEl.value !== range.startDate) sEl.value = range.startDate;
  if (eEl && document.activeElement !== eEl && eEl.value !== range.endDate) eEl.value = range.endDate;

  const catSel = document.getElementById('detailCategorySelect');
  if (catSel) {
    const seen = new Set(activeOutCategories());
    if (state.detailResult && Array.isArray(state.detailResult.categories)) {
      state.detailResult.categories.forEach((c) => { if (c && c.name) seen.add(c.name); });
    }
    const cur = state.ui.detailCategory || 'all';
    if (cur !== 'all') seen.add(cur);
    const allOpts = Array.from(seen);
    const optsSig = allOpts.join('|');
    if (optsSig !== _lastDetailCatOptsSig) {
      _lastDetailCatOptsSig = optsSig;
      catSel.innerHTML = `<option value="all">Tutte le categorie</option>` +
        allOpts.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    }
    if (catSel.value !== cur) catSel.value = cur;
  }
}

function buildDetailTxRowHtml(e, manualForfaitSet) {
  const isSlice = String(e.id || '').includes('__forfait_');
  const isManualForfait = manualForfaitSet.has(e.id);
  const catColor = getCategoryColor(e.category);
  const catControl = (e.isFee || isSlice)
    ? `<span class="badge">${escapeHtml(e.category)}</span>`
    : `<button type="button" class="cat-pill-btn" data-pick-cat="${escapeHtml(e.id)}" data-pick-source="detail" aria-label="Cambia categoria per ${escapeHtml(e.desc)}"><span class="dot" style="background:${escapeHtml(catColor)};"></span><span class="cat-pill-label">${escapeHtml(e.category)}</span><span class="cat-pill-caret" aria-hidden="true">▾</span></button>`;
  const partialBadge = e.partialRefund > 0
    ? `<span class="badge refund">Netto (rimb. ${moneySpan(e.partialRefund)})</span>`
    : '';
  const sliceBadge = isSlice ? '<span class="badge ai">Quota forfait 1/12</span>' : '';
  const pushBadge = String(e.id || '').startsWith('push_')
    ? '<span class="badge ai" title="Inserito da notifica push Android — verrà riconciliato al prossimo Sync">⚡ Push</span>'
    : '';
  const forfaitBtn = (!e.isFee && !isSlice)
    ? `<button type="button" class="forfait-row-btn${isManualForfait ? ' active' : ''}" data-toggle-forfait-tx="${escapeHtml(e.id)}" title="${isManualForfait ? 'Rimuovi etichetta rettifica/forfait' : 'Aggiungi a rettifiche / forfait annuali'}">${isManualForfait ? '✓ Forfait' : '+ Forfait'}</button>`
    : '';
  return `
    <div class="tx-row">
      <div class="tx-main">
        <div class="tx-desc">${escapeHtml(e.desc)}</div>
        <div class="tx-meta">
          <span class="mono">${escapeHtml(formatDateIT(e.date))}</span>
          <span class="badge">${escapeHtml(e.account)}</span>
          ${e.isFee ? '<span class="badge">Commissione</span>' : ''}
          ${pushBadge}
          ${sliceBadge}
          ${partialBadge}
          ${forfaitBtn}
        </div>
      </div>
      <div class="detail-tx-right">
        <div class="tx-amt neg">${moneySpan(-e.amount)}</div>
        ${catControl}
      </div>
    </div>
  `;
}

function renderDetailTopExpenses() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;
  const det = state.detailResult;
  const accKey = (state.ui.detailAccount && state.ui.detailAccount !== 'couple100') ? state.ui.detailAccount : 'all';
  const fallbackAcc = view.accountDetails[accKey] || view.accountDetails.all;
  const topExpensesAll = det ? det.topExpenses : fallbackAcc.topExpenses;

  const topLimRaw = state.ui.detailTopLimit;
  const topLimKey = topLimRaw === 'all' ? 'all' : String(Number(topLimRaw) || 5);
  document.querySelectorAll('[data-top-limit]').forEach((b) => {
    b.classList.toggle('active', b.dataset.topLimit === topLimKey);
  });
  const topExpenses = topLimKey === 'all'
    ? (topExpensesAll || [])
    : (topExpensesAll || []).slice(0, Number(topLimKey) || 5);

  const detTop = document.getElementById('detailTopExpenses');
  if (!detTop) return;
  if (!topExpenses || topExpenses.length === 0) {
    detTop.innerHTML = '<div class="empty-state">Nessuna spesa nel filtro selezionato.</div>';
    return;
  }
  detTop.innerHTML = topExpenses.map((e, idx) => `
    <div class="tx-row top-ranked">
      <span class="tx-rank-badge${idx < 3 ? ' top3' : ''}">#${idx + 1}</span>
      <div class="tx-main">
        <div class="tx-desc">${escapeHtml(e.desc)}</div>
        <div class="tx-meta">
          <span class="mono">${escapeHtml(formatDateIT(e.date))}</span>
          <span class="badge">${escapeHtml(e.account)}</span>
          <span class="badge">${escapeHtml(e.category)}</span>
          ${e.partialRefund > 0 ? `<span class="badge refund">Rimb. parz. ${moneySpan(e.partialRefund)}</span>` : ''}
        </div>
      </div>
      <div class="tx-amt neg">${moneySpan(-e.amount)}</div>
    </div>
  `).join('');
}

function renderDetailTxList({ appendOnly = false, prevCount = 0 } = {}) {
  const dash = state.dashboard;
  const txListEl = document.getElementById('detailTxList');
  if (!dash || !txListEl) return;

  const sortMode = state.ui.detailTxSort === 'amount' ? 'amount' : 'date';
  document.querySelectorAll('[data-detail-sort]').forEach((b) => {
    b.classList.toggle('active', b.dataset.detailSort === sortMode);
  });

  const det = state.detailResult;
  const txRows = det ? (det.transactions || []) : [];
  const searchQuery = String(state.detailTxSearch || '').trim().toLowerCase();

  if (state.detailLoading && txRows.length === 0) {
    txListEl.innerHTML = '<div class="empty-state">Aggiornamento dettaglio...</div>';
    return;
  }
  if (!txRows || txRows.length === 0) {
    state.detailSortedRows = [];
    const txCntLbl = document.getElementById('detailTxCountLabel');
    if (txCntLbl) txCntLbl.textContent = '0';
    txListEl.innerHTML = '<div class="empty-state">Nessun movimento di spesa in questo intervallo.</div>';
    return;
  }

  const manualForfaitSet = new Set((dash.config && Array.isArray(dash.config.forfait_tx_ids)) ? dash.config.forfait_tx_ids : []);

  if (!appendOnly) {
    const filtered = searchQuery
      ? txRows.filter((r) => {
          const hay = `${r.desc || ''} ${r.category || ''} ${r.account || ''} ${r.date || ''} ${formatDateIT(r.date || '')} ${r.amount || ''}`.toLowerCase();
          return hay.includes(searchQuery);
        })
      : txRows;
    state.detailSortedRows = filtered.slice().sort((a, b) => {
      if (sortMode === 'amount') {
        if (b.amount !== a.amount) return b.amount - a.amount;
        return b.date < a.date ? -1 : (b.date > a.date ? 1 : 0);
      }
      if (b.date !== a.date) return b.date < a.date ? -1 : 1;
      return b.amount - a.amount;
    });
  }

  const sortedRows = state.detailSortedRows;
  const txCntLbl = document.getElementById('detailTxCountLabel');
  if (txCntLbl) {
    const totalCnt = det && Number.isFinite(det.totalTransactionsCount) ? det.totalTransactionsCount : txRows.length;
    if (searchQuery) {
      txCntLbl.textContent = `${sortedRows.length}/${txRows.length}`;
    } else {
      txCntLbl.textContent = totalCnt > txRows.length ? `${txRows.length}/${totalCnt}` : String(txRows.length);
    }
  }

  if (sortedRows.length === 0) {
    txListEl.innerHTML = '<div class="empty-state">Nessun movimento trovato per questa ricerca.</div>';
    return;
  }
  const limit = Math.min(sortedRows.length, state.detailVisibleCount || DETAIL_TX_INITIAL_LIMIT);
  const remaining = sortedRows.length - limit;
  const moreHtml = remaining > 0
    ? `<div class="detail-load-more-wrap" data-detail-more-wrap="1"><button type="button" class="btn btn-secondary btn-sm" data-detail-load-more="1" style="width:100%;">Mostra altri ${Math.min(DETAIL_TX_PAGE_STEP, remaining)} movimenti (${remaining} rimanenti)</button></div>`
    : '';

  if (appendOnly && prevCount > 0) {
    const oldWrap = txListEl.querySelector('[data-detail-more-wrap]');
    if (oldWrap) oldWrap.remove();
    const sliceHtml = sortedRows.slice(prevCount, limit).map((e) => buildDetailTxRowHtml(e, manualForfaitSet)).join('');
    txListEl.insertAdjacentHTML('beforeend', sliceHtml + moreHtml);
    return;
  }

  const initialHtml = sortedRows.slice(0, limit).map((e) => buildDetailTxRowHtml(e, manualForfaitSet)).join('');
  txListEl.innerHTML = initialHtml + moreHtml;
}

function renderDetailActiveSubpanel() {
  const subTab = ['transactions', 'top', 'trend'].includes(state.ui.detailSubTab) ? state.ui.detailSubTab : 'transactions';
  document.querySelectorAll('[data-detail-subtab]').forEach((b) => {
    b.classList.toggle('active', b.dataset.detailSubtab === subTab);
  });
  const pTx = document.getElementById('detailPanelTransactions');
  const pTop = document.getElementById('detailPanelTop');
  const pTrend = document.getElementById('detailPanelTrend');
  if (pTx) pTx.style.display = subTab === 'transactions' ? '' : 'none';
  if (pTop) pTop.style.display = subTab === 'top' ? '' : 'none';
  if (pTrend) pTrend.style.display = subTab === 'trend' ? '' : 'none';

  if (subTab === 'transactions') {
    renderDetailTxList({ appendOnly: false });
  } else if (subTab === 'top') {
    renderDetailTopExpenses();
  } else if (subTab === 'trend') {
    renderDetailTrendChartSection(state.detailResult);
  }
}

function parseIsoDateUtcMs(iso) {
  const p = String(iso || '').slice(0, 10).split('-').map(Number);
  if (p.length !== 3 || p.some((n) => !Number.isFinite(n))) return NaN;
  return Date.UTC(p[0], p[1] - 1, p[2]);
}

function resolveDetailPeriodMonths(range, preset) {
  const earliest = (state.dashboard && state.dashboard.meta.earliestDate) || range.startDate;
  const last = (state.dashboard && state.dashboard.meta.lastDate) || range.endDate;
  const startMs = parseIsoDateUtcMs(range.startDate);
  const endMs = parseIsoDateUtcMs(range.endDate);
  const daysSpan = (Number.isFinite(startMs) && Number.isFinite(endMs) && endMs >= startMs)
    ? Math.max(1, Math.round((endMs - startMs) / 86400000) + 1)
    : 30;
  if (preset === '15d') {
    return { months: daysSpan / 30.4375, days: daysSpan, isSubMonth: true, label: `${daysSpan} giorni` };
  }
  if (preset === 'last_month') {
    return { months: 1, days: daysSpan, isSubMonth: false, label: '1 mese' };
  }
  if (preset === '30d') {
    return { months: 1, days: daysSpan, isSubMonth: false, label: '30 giorni' };
  }
  if (preset === 'this_month') {
    if (daysSpan < 28) {
      return { months: daysSpan / 30.4375, days: daysSpan, isSubMonth: true, label: `${daysSpan} giorni` };
    }
    return { months: 1, days: daysSpan, isSubMonth: false, label: '1 mese' };
  }
  const presetMap = { '1m': 1, '3m': 3, '6m': 6, '12m': 12 };
  if (presetMap[preset]) {
    const exactM = presetMap[preset];
    const rawStart = addMonthsIso(last, -exactM);
    if (rawStart >= earliest) {
      return { months: exactM, days: daysSpan, isSubMonth: false, label: exactM === 1 ? '1 mese' : `${exactM} mesi` };
    }
  }
  if (/^year:\d{4}$/.test(preset || '')) {
    const yr = preset.slice(5);
    if (earliest <= `${yr}-01-01` && last >= `${yr}-12-31`) {
      return { months: 12, days: daysSpan, isSubMonth: false, label: '12 mesi' };
    }
  }
  if (daysSpan < 28) {
    return { months: daysSpan / 30.4375, days: daysSpan, isSubMonth: true, label: `${daysSpan} giorni` };
  }
  const m = Math.max(1, round2(daysSpan / 30.4375));
  return { months: m, days: daysSpan, isSubMonth: false, label: `${m.toFixed(1).replace('.', ',')} mesi` };
}

function renderDetailSection() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;

  populateDetailFilterControls();
  ensureValidDetailAccount();
  const weights = state.accountWeights;
  const accKey = (state.ui.detailAccount && state.ui.detailAccount !== 'couple100') ? state.ui.detailAccount : 'all';
  document.querySelectorAll('[data-detail-account]').forEach((b) => {
    const key = b.dataset.detailAccount;
    const isExcluded = key !== 'all' && getAccountWeight(key, weights) <= 0;
    b.disabled = isExcluded;
    b.classList.toggle('active', !isExcluded && key === accKey);
  });

  const det = state.detailResult;
  const range = resolveDetailDateRange();
  const isCouple = isCoupleMode();
  const isCustom = hasCustomSiloWeights();
  const revW = Number(weights.Revolut) || 0;
  const activeCat = state.ui.detailCategory || 'all';
  const isCustomFilter = state.ui.detailPreset !== '12m' || activeCat !== 'all';
  const dot = document.getElementById('detailFilterDot');
  if (dot) dot.style.display = isCustomFilter ? 'inline-block' : 'none';

  const subEl = document.getElementById('detailRangeSubtitle');
  if (subEl) {
    const scopeLabel = accKey === 'Revolut'
      ? (revW >= 1 ? 'Revolut 100% (cointestato)' : 'Revolut 50% (mia quota)')
      : (accKey === 'all'
        ? (isCouple
          ? 'Modalità Coppia: solo Revolut 100%'
          : (isCustom ? `Modalità Personale (${describeCustomSiloWeights(weights)})` : 'Modalità Personale: conti 100% + Revolut 50%'))
        : `${accKey} (100%)`);
    subEl.textContent = `Dal ${formatDateIT(range.startDate)} al ${formatDateIT(range.endDate)} (${scopeLabel})`;
  }

  // Active chips strip (period picker button sits right before this strip)
  const chipsEl = document.getElementById('detailActiveChips');
  if (chipsEl) {
    const refExclCnt = det && det.refundedExcludedCount ? det.refundedExcludedCount : 0;
    const modeChipTxt = isCouple
      ? '💑 Modalità Coppia'
      : (isCustom ? '⚙️ Personale (Custom)' : '👤 Modalità Personale');
    const scopeChip = `<span class="active-chip accent">${modeChipTxt}${accKey !== 'all' ? ` · ${escapeHtml(accKey)}` : ''}</span>`;
    const catChip = activeCat !== 'all'
      ? `<span class="active-chip accent">${escapeHtml(activeCat)} <button type="button" id="chipClearCatBtn" aria-label="Rimuovi filtro categoria">×</button></span>`
      : '';
    const refChip = refExclCnt > 0
      ? `<span class="active-chip refund">✓ ${refExclCnt} ${refExclCnt === 1 ? 'spesa rimborsata esclusa' : 'spese rimborsate escluse'}</span>`
      : '';
    chipsEl.innerHTML = `${scopeChip}${catChip}${refChip}`;
  }

  // Fallback immediato alla vista precalcolata mentre carica
  const fallbackAcc = view.accountDetails[accKey] || view.accountDetails.all;
  const perAcc = det ? det.perAccountNet : {
    BBVA: { gross: view.accountDetails.BBVA.expenses, refunds: view.accountDetails.BBVA.refunds || 0, net: view.accountDetails.BBVA.netExpenses || view.accountDetails.BBVA.expenses, count: view.accountDetails.BBVA.txCount },
    Webank: view.accountDetails.Webank
      ? { gross: view.accountDetails.Webank.expenses, refunds: view.accountDetails.Webank.refunds || 0, net: view.accountDetails.Webank.netExpenses || view.accountDetails.Webank.expenses, count: view.accountDetails.Webank.txCount }
      : { gross: 0, refunds: 0, net: 0, count: 0 },
    Revolut: { gross: view.accountDetails.Revolut.expenses, refunds: view.accountDetails.Revolut.refunds || 0, net: view.accountDetails.Revolut.netExpenses || view.accountDetails.Revolut.expenses, count: view.accountDetails.Revolut.txCount },
    Contanti: { gross: view.accountDetails.Contanti.expenses, refunds: view.accountDetails.Contanti.refunds || 0, net: view.accountDetails.Contanti.netExpenses || view.accountDetails.Contanti.expenses, count: view.accountDetails.Contanti.txCount },
  };

  const strip = document.getElementById('detailPerAccountNet');
  if (strip) {
    strip.innerHTML = ['BBVA', 'Webank', 'Revolut', 'Contanti'].map((acc) => {
      const d = perAcc[acc] || { gross: 0, refunds: 0, net: 0, count: 0 };
      const refNote = d.refunds > 0 ? `Lordo ${formatEur(d.gross)} · Rimb. ${formatEur(d.refunds)}` : `${d.count} mov.`;
      const colorVar = acc === 'BBVA' ? 'var(--bbva)' : (acc === 'Webank' ? 'var(--webank)' : (acc === 'Revolut' ? 'var(--revolut)' : 'var(--contanti)'));
      return `
        <div class="net-acc-chip">
          <span>Spese nette ${escapeHtml(acc)}</span>
          <strong style="color:${colorVar};">${moneySpan(d.net)}</strong>
          <small>${escapeHtml(refNote)}</small>
        </div>
      `;
    }).join('');
  }

  const avgBalance = det ? det.avgBalance : fallbackAcc.avgBalance;
  const netExpenses = det ? det.netExpenses : (fallbackAcc.netExpenses || fallbackAcc.expenses);
  const grossExpenses = det ? det.grossExpenses : fallbackAcc.expenses;
  const refunds = det ? det.refunds : (fallbackAcc.refunds || 0);
  const txCount = det ? det.txCount : fallbackAcc.txCount;

  const periodInfo = resolveDetailPeriodMonths(range, state.ui.detailPreset);
  const monthlyAvgExp = periodInfo.isSubMonth
    ? round2(netExpenses / periodInfo.days)
    : round2(netExpenses / periodInfo.months);

  const detSummary = document.getElementById('detailAccountSummary');
  if (detSummary) {
    const isRev = accKey === 'Revolut' || isCouple;
    const isRev100 = revW >= 1;
    const balLabel = isRev
      ? (isRev100 ? 'Saldo medio Revolut (100%)' : 'Saldo medio Revolut (50%)')
      : 'Saldo medio nel periodo';
    const expLabel = isCouple
      ? 'Spese Coppia (Revolut 100%)'
      : (accKey === 'Revolut'
        ? (isRev100 ? 'Spese Revolut (100%)' : 'Spese Revolut (50%)')
        : (accKey === 'all' ? (isCustom ? 'Spese totali (filtro conti)' : 'Spese totali (Personale)') : `Spese ${accKey}`));
    const netNote = isRev && isRev100
      ? `<div class="kpi-note">50% a testa: <strong>${moneySpan(netExpenses / 2)}</strong>${refunds > 0 ? ` · Lordi ${moneySpan(grossExpenses)}` : ''}</div>`
      : (refunds > 0 ? `<div class="kpi-note">Lordi ${moneySpan(grossExpenses)} − Rimb. non verif. ${moneySpan(refunds)}</div>` : '');

    let avgLabel;
    let avgValHtml;
    let avgNoteHtml;
    if (periodInfo.isSubMonth) {
      avgLabel = isCouple ? 'Spesa media / giorno (Coppia)' : 'Spesa media / giorno (Personale)';
      avgValHtml = `${moneySpan(monthlyAvgExp)}<span style="font-size:12px;font-weight:500;color:var(--text-secondary);">/g</span>`;
      const monthlyProj = round2(monthlyAvgExp * 30.4375);
      avgNoteHtml = `Su ${escapeHtml(periodInfo.label)} · proiez. ${moneySpan(monthlyProj)}/m`;
    } else {
      avgLabel = isCouple
        ? 'Spesa media mensile coppia'
        : (accKey === 'all'
          ? (isCustom ? 'Spesa media mensile (Custom)' : 'Spesa media mensile (Personale)')
          : (accKey === 'Revolut' ? (isRev100 ? 'Spesa media mensile (100%)' : 'Spesa media mensile (50%)') : 'Spesa media mensile'));
      avgValHtml = `${moneySpan(monthlyAvgExp)}<span style="font-size:12px;font-weight:500;color:var(--text-secondary);">/m</span>`;
      if (isRev && isRev100) {
        avgNoteHtml = `50% a testa: <strong>${moneySpan(round2(monthlyAvgExp / 2))}/m</strong> · su ${escapeHtml(periodInfo.label)}`;
      } else if (accKey === 'all') {
        avgNoteHtml = `${isCustom ? escapeHtml(describeCustomSiloWeights(weights)) : 'Personali 100% + Revolut 50%'} · su ${escapeHtml(periodInfo.label)}`;
      } else if (accKey === 'Revolut') {
        avgNoteHtml = `50% Revolut · su ${escapeHtml(periodInfo.label)}`;
      } else {
        avgNoteHtml = `${escapeHtml(accKey)} · su ${escapeHtml(periodInfo.label)}`;
      }
    }

    const txScopeNote = isCouple
      ? 'Solo Revolut · 100% Coppia'
      : (accKey === 'all'
        ? (isCustom ? 'Personale · Filtro conti' : 'Personale · 100% + 50% Revolut')
        : (accKey === 'Revolut' ? (isRev100 ? 'Revolut 100%' : 'Revolut 50%') : escapeHtml(accKey)));

    detSummary.innerHTML = `
      <div class="mini-stat" title="Media giornaliera della liquidità presente nel periodo selezionato">
        <div class="mini-stat-label">${escapeHtml(balLabel)}</div>
        <div class="mini-stat-val">${moneySpan(avgBalance)}</div>
        <div class="kpi-note">Giacenza media giornaliera</div>
      </div>
      <div class="mini-stat" title="Totale delle uscite reali nel periodo, al netto di eventuali rimborsi">
        <div class="mini-stat-label">${escapeHtml(expLabel)}</div>
        <div class="mini-stat-val" style="color:var(--expense);">${moneySpan(netExpenses)}</div>
        ${netNote || '<div class="kpi-note">Al netto di rimborsi e giroconti</div>'}
      </div>
      <div class="mini-stat" title="Media mensile delle spese nel periodo selezionato">
        <div class="mini-stat-label">${escapeHtml(avgLabel)}</div>
        <div class="mini-stat-val" style="color:var(--expense);">${avgValHtml}</div>
        <div class="kpi-note">${avgNoteHtml}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">N. spese</div>
        <div class="mini-stat-val mono">${escapeHtml(String(txCount))}</div>
        <div class="kpi-note">${txScopeNote}</div>
      </div>
    `;
  }

  const inspTitle = document.getElementById('detailInspectorTitle');
  if (inspTitle) {
    inspTitle.textContent = activeCat !== 'all'
      ? `Movimenti «${activeCat}»`
      : 'Tutte le uscite nel periodo';
  }
  const clearCatBtn = document.getElementById('clearDetailCatBtn');
  if (clearCatBtn) clearCatBtn.style.display = activeCat !== 'all' ? '' : 'none';

  renderDetailActiveSubpanel();
}

async function loadDetailAccountData({ skipExploreUpdate = false } = {}) {
  if (!state.dashboard) return;
  const params = buildDetailRequestParams();
  const paramsKey = detailParamsSignature(params);
  const seq = ++state.detailSeq;
  state.detailVisibleCount = DETAIL_TX_INITIAL_LIMIT;

  // Fast synchronous cache hit (0ms, no loading flicker, no double render)
  const cached = getCachedAccountDetailSync(state.settings, params);
  if (cached) {
    if (state.detailAbortCtrl) {
      state.detailAbortCtrl.abort();
      state.detailAbortCtrl = null;
    }
    state.detailResult = cached;
    state.detailParamsKey = paramsKey;
    state.detailLoading = false;
    state.detailFetchedOnce = true;
    renderDetailSection();
    if (!skipExploreUpdate && state.ui.activeTab === 'panoramica') {
      renderExploreSection();
    }
    if (state.scrollToDetailTx) {
      state.scrollToDetailTx = false;
      document.getElementById('detailContiCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
    return;
  }

  if (state.detailAbortCtrl) {
    state.detailAbortCtrl.abort();
  }
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.detailAbortCtrl = ctrl;

  state.detailLoading = true;
  if (state.settings.mode === 'live') {
    // Show immediate fallback summary while waiting for GAS network round-trip
    renderDetailSection();
  }
  try {
    const res = await fetchAccountDetail(state.settings, params, ctrl ? { signal: ctrl.signal } : {});
    if (seq !== state.detailSeq) return;
    state.detailResult = res;
    state.detailParamsKey = paramsKey;
  } catch (err) {
    if (isAbortError(err)) return;
    if (seq === state.detailSeq) showToast(err.message, 'error');
  } finally {
    if (seq === state.detailSeq) {
      if (state.detailAbortCtrl === ctrl) state.detailAbortCtrl = null;
      state.detailLoading = false;
      state.detailFetchedOnce = true;
      renderDetailSection();
      if (!skipExploreUpdate && state.ui.activeTab === 'panoramica') {
        renderExploreSection();
      }
      if (state.scrollToDetailTx) {
        state.scrollToDetailTx = false;
        document.getElementById('detailContiCard')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  }
}

const DETAIL_ACCOUNT_HEX = { all: '#a78bfa', BBVA: '#38bdf8', Webank: '#818cf8', Revolut: '#2dd4bf', Contanti: '#34d399' };
const GRANULARITY_LABEL = { day: 'giornaliero', week: 'settimanale', month: 'mensile' };
const GRANULARITY_UNIT = { day: 'giorno', week: 'settimana', month: 'mese' };

function renderDetailTrendChartSection(det) {
  const mode = ['both', 'spending', 'income', 'balance'].includes(state.ui.detailTrendMode) ? state.ui.detailTrendMode : 'both';
  const chartType = state.ui.detailTrendChartType === 'line' ? 'line' : 'bar';
  document.querySelectorAll('[data-detail-trend]').forEach((b) => {
    b.classList.toggle('active', b.dataset.detailTrend === mode);
  });
  const typeToggle = document.getElementById('detailTrendTypeToggle');
  if (typeToggle) typeToggle.style.display = (mode === 'balance' || mode === 'both') ? 'none' : 'inline-flex';
  document.querySelectorAll('[data-detail-trend-type]').forEach((b) => {
    b.classList.toggle('active', b.dataset.detailTrendType === chartType);
  });
  const el = document.getElementById('detailTrendChartEl');
  const metaEl = document.getElementById('detailTrendMeta');
  if (!el || state.ui.activeTab !== 'panoramica') return;
  if (!det || !det.trends) {
    if (metaEl) {
      if (!state.detailFetchedOnce || state.detailLoading) {
        metaEl.textContent = 'Caricamento trend...';
      } else {
        metaEl.textContent = 'Trend non disponibile: aggiorna backend/Code.gs su Apps Script (Nuova versione) e ricarica l’app.';
      }
    }
    return;
  }

  const tr = det.trends;
  const gran = tr.granularity || 'month';
  const cat = det.category && det.category !== 'all' ? det.category : 'all';
  const is100 = state.ui.shareMode === '100';
  const accLbl = det.account === 'all'
    ? 'tutti i conti'
    : (det.account === 'Revolut' ? (is100 ? 'Revolut 100%' : 'Revolut 50%') : det.account);
  const privacy = Boolean(state.ui.privacyMode);
  const eur = (v) => (privacy ? '•••• €' : formatEur(v));

  if (mode === 'both') {
    const incomeSeries = Array.isArray(tr.income) ? tr.income : [];
    const spendingSeries = cat !== 'all' ? (tr.spendingCategory || []) : (tr.spendingOverall || []);
    const totIn = incomeSeries.reduce((s, p) => s + (Number(p.value) || 0), 0);
    const totOut = spendingSeries.reduce((s, p) => s + (Number(p.value) || 0), 0);
    const nBuckets = Math.max(incomeSeries.length, spendingSeries.length, 1);
    const net = totIn - totOut;
    const unit = GRANULARITY_UNIT[gran] || gran;
    const spLabel = cat !== 'all' ? `Spese «${cat}»` : 'Spese';
    const hasData = incomeSeries.length > 0 || spendingSeries.length > 0;
    if (metaEl) {
      metaEl.textContent = hasData
        ? `Entrate ${eur(totIn)} (media ${eur(totIn / nBuckets)}/${unit}) vs ${spLabel} ${eur(totOut)} (media ${eur(totOut / nBuckets)}/${unit}) · Netto ${privacy ? '••' : formatEur(net, { signed: true })} · ${accLbl}`
        : 'Nessun dato nel periodo selezionato.';
    }
    requestAnimationFrame(() => {
      renderDetailTrendChart(el, {
        mode: 'both',
        granularity: gran,
        incomeSeries,
        spendingSeries,
        spendingLabel: cat !== 'all' ? cat : 'Spese',
        privacyMode: privacy,
      });
    });
    return;
  }

  let series = [];
  let color = '#f87171';
  let label = '';
  let avgLine = 0;
  let metaTxt = '';

  if (mode === 'balance') {
    series = Array.isArray(tr.balance) ? tr.balance : [];
    color = DETAIL_ACCOUNT_HEX[det.account] || DETAIL_ACCOUNT_HEX.all;
    label = 'Saldo';
    avgLine = Number(det.avgBalance) || 0;
    if (series.length > 0) {
      const first = series[0].value;
      const last = series[series.length - 1].value;
      const vals = series.map((p) => p.value);
      const delta = last - first;
      metaTxt = `Saldo ${accLbl === 'tutti i conti' ? 'liquido (BBVA + Webank + Revolut + Contanti)' : accLbl}: ${eur(first)} → ${eur(last)} (${privacy ? '••' : formatEur(delta, { signed: true })}) · Min ${eur(Math.min(...vals))} · Max ${eur(Math.max(...vals))} · Media ${eur(avgLine)}`;
    }
  } else {
    const isIncome = mode === 'income';
    series = isIncome
      ? (tr.income || [])
      : (cat !== 'all' ? (tr.spendingCategory || []) : (tr.spendingOverall || []));
    color = isIncome ? '#34d399' : (cat !== 'all' ? getCategoryColor(cat) : '#f87171');
    if (!/^#[0-9a-f]{6}$/i.test(color)) color = isIncome ? '#34d399' : '#f87171';
    label = isIncome ? 'Entrate' : (cat !== 'all' ? cat : 'Spese');
    const total = series.reduce((s, p) => s + (Number(p.value) || 0), 0);
    avgLine = series.length > 0 ? total / series.length : 0;
    const subject = isIncome
      ? `Entrate${is100 && (det.account === 'all' || det.account === 'Revolut') ? ' (incl. partner)' : ''}`
      : (cat !== 'all' ? `Spese «${cat}»` : 'Spese totali');
    metaTxt = `${subject} · ${accLbl} · trend ${GRANULARITY_LABEL[gran] || gran}: totale ${eur(total)} · media ${eur(avgLine)}/${GRANULARITY_UNIT[gran] || gran}`;
  }

  if (metaEl) metaEl.textContent = series.length > 0 ? metaTxt : 'Nessun dato nel periodo selezionato.';
  requestAnimationFrame(() => {
    renderDetailTrendChart(el, { mode, chartType, granularity: gran, series, avgLine, color, label, privacyMode: privacy });
  });
}

function syncProjDraftFromDashboard() {
  const dash = state.dashboard;
  if (!dash) return;
  const cfg = dash.config || {};
  const pacSaved = Number(cfg.pac_mensile_prospetto);
  state.projDraft = {
    pacMonthly: Number.isFinite(pacSaved) && pacSaved >= 0 ? pacSaved : 200,
    salaryOverride: (cfg.stipendio_prospetto !== '' && cfg.stipendio_prospetto !== null && cfg.stipendio_prospetto !== undefined)
      ? String(cfg.stipendio_prospetto)
      : '',
    otherIncomeOverride: (cfg.altre_entrate_prospetto !== '' && cfg.altre_entrate_prospetto !== null && cfg.altre_entrate_prospetto !== undefined)
      ? String(cfg.altre_entrate_prospetto)
      : '',
    expensesOverride: (cfg.spese_mensili_prospetto !== '' && cfg.spese_mensili_prospetto !== null && cfg.spese_mensili_prospetto !== undefined)
      ? String(cfg.spese_mensili_prospetto)
      : '',
    currentReturnPct: Number.isFinite(Number(cfg.pac_rendimento_attuale_pct)) ? Number(cfg.pac_rendimento_attuale_pct) : 0,
    expectedReturnPct: Number.isFinite(Number(cfg.pac_rendimento_atteso_pct)) ? Number(cfg.pac_rendimento_atteso_pct) : (Number(state.ui.projExpectedReturn) || 0),
  };
  state.projDraftInitialized = true;
}

function populatePacAvgOptions(projBase) {
  const sel = document.getElementById('projPacAvgSelect');
  const valEl = document.getElementById('projPacAvgValue');
  if (!sel || !valEl) return;
  const dash = state.dashboard;
  const avgMap = (projBase && projBase.pacAvgByPeriod) || {};
  const years = (dash && dash.meta && dash.meta.availableYears) || [];
  const opts = [
    { key: '3m', label: 'Ultimi 3 mesi' },
    { key: '6m', label: 'Ultimi 6 mesi' },
    { key: '12m', label: 'Ultimi 12 mesi' },
    { key: 'all', label: 'Tutto lo storico' },
    ...years.map((y) => ({ key: `year:${y}`, label: `Anno ${y}` })),
  ];
  const curKey = avgMap[state.ui.pacAvgWindow] ? state.ui.pacAvgWindow : '12m';
  state.ui.pacAvgWindow = curKey;
  sel.innerHTML = opts
    .filter((o) => avgMap[o.key] || o.key === '12m')
    .map((o) => `<option value="${escapeHtml(o.key)}"${o.key === curKey ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
    .join('');

  const info = avgMap[curKey];
  if (info) {
    valEl.innerHTML = `${moneySpan(info.monthly)}/mese <small style="color:var(--text-muted);font-weight:400;">(${moneySpan(info.total)} in ${escapeHtml(String(info.months).replace('.', ','))} mesi)</small>`;
  } else {
    const fb = Number(projBase.pacMonthlyHistorical12m) || 0;
    valEl.innerHTML = `${moneySpan(fb)}/mese`;
  }
}

function renderProjectionSection() {
  const dash = state.dashboard;
  if (!dash) return;
  if (!state.projDraftInitialized) syncProjDraftFromDashboard();

  const isDefaultPersonal = !isCoupleMode() && isDefaultPersonalWeights(state.accountWeights);
  const noticeEl = document.getElementById('prospettoPersonalOnlyNotice');
  const noticeText = document.getElementById('prospettoNoticeText');
  const switchBtn = document.getElementById('switchPersonalFromProspettoBtn');
  const simBody = document.getElementById('prospettoSimulatorBody');
  if (!isDefaultPersonal) {
    if (noticeEl) noticeEl.style.display = 'flex';
    if (simBody) simBody.style.display = 'none';
    if (noticeText) {
      noticeText.innerHTML = isCoupleMode()
        ? '⚠️ Il <strong>Prospetto Futuro</strong> è disponibile solo in <strong>Modalità Personale</strong> (conti 100% + Revolut 50%). Puoi comunque aggiungere o modificare spese previste personali o di coppia qui accanto.'
        : '⚠️ Hai un <strong>filtro silos personalizzato</strong> attivo. Il Prospetto Futuro si calcola sulla <strong>Modalità Personale standard</strong> (tutti i conti 100% + Revolut 50%). Puoi comunque gestire le spese previste qui accanto.';
    }
    if (switchBtn) {
      switchBtn.textContent = isCoupleMode() ? 'Passa a Personale' : 'Ripristina default';
    }
    return;
  }
  if (noticeEl) noticeEl.style.display = 'none';
  if (simBody) simBody.style.display = '';

  const projBase = dash.projectionBase['50'];
  const refYear = parseInt(String(projBase.referenceDate || todayIso()).slice(0, 4), 10) || 2026;
  const targetYearRaw = String(state.ui.projTargetYear || '').trim();
  const targetYearNum = targetYearRaw ? parseInt(targetYearRaw, 10) : NaN;
  const useYear = Number.isFinite(targetYearNum) && targetYearNum > refYear;
  const horizonMonths = useYear
    ? Math.max(1, Math.min(600, (targetYearNum - refYear) * 12))
    : Math.max(1, Number(state.ui.horizonMonths) || 12);

  document.querySelectorAll('[data-horizon]').forEach((b) => {
    b.classList.toggle('active', !useYear && Number(b.dataset.horizon) === horizonMonths);
  });

  const targetEl = document.getElementById('projTargetYear');
  if (targetEl && document.activeElement !== targetEl) targetEl.value = useYear ? String(targetYearNum) : '';

  const pacEl = document.getElementById('projPacMonthly');
  if (pacEl && document.activeElement !== pacEl) pacEl.value = String(state.projDraft.pacMonthly);

  const defSalary = round2(Number(projBase.lastBaseSalary !== undefined ? projBase.lastBaseSalary : projBase.baseMonthlySalary) || 0);
  const defOther = round2(Number(projBase.avgOtherMonthlyIncome) || 0);
  const defExp = round2(Number(projBase.avgMonthlyExpenses) || 0);

  const salEl = document.getElementById('projSalaryOverride');
  if (salEl && document.activeElement !== salEl) {
    salEl.value = state.projDraft.salaryOverride;
    salEl.placeholder = `Auto (${Math.round(defSalary)}€)`;
  }

  const othEl = document.getElementById('projOtherIncomeOverride');
  if (othEl && document.activeElement !== othEl) {
    othEl.value = state.projDraft.otherIncomeOverride;
    othEl.placeholder = `Auto (${Math.round(defOther)}€)`;
  }

  const isCustomExp = state.projDraft.expensesOverride !== '';
  const expEl = document.getElementById('projExpensesOverride');
  if (expEl && document.activeElement !== expEl) {
    expEl.value = isCustomExp ? state.projDraft.expensesOverride : String(defExp);
    expEl.placeholder = `Proposto (${Math.round(defExp)}€)`;
  }
  const expHintEl = document.getElementById('projExpensesHint');
  if (expHintEl) {
    expHintEl.innerHTML = isCustomExp
      ? `Modificato · Proposto (personali + 50% Revolut): <strong>${moneySpan(defExp)}/m</strong>`
      : `Proposto (personali + 50% Revolut): <strong>${moneySpan(defExp)}/m</strong>`;
  }

  const curRetEl = document.getElementById('projCurrentReturn');
  if (curRetEl && document.activeElement !== curRetEl) curRetEl.value = String(state.projDraft.currentReturnPct);

  const expectedReturnPct = Number.isFinite(Number(state.projDraft.expectedReturnPct))
    ? Number(state.projDraft.expectedReturnPct)
    : 0;
  const retEl = document.getElementById('projExpectedReturn');
  if (retEl && document.activeElement !== retEl) retEl.value = String(expectedReturnPct);

  populatePacAvgOptions(projBase);

  const useCurrentReturn = Boolean(dash.silosBase && dash.silosBase.pacUseCurrentReturn);
  const overrides = {
    pacMonthly: state.projDraft.pacMonthly,
    monthlySalary: state.projDraft.salaryOverride === '' ? null : Number(state.projDraft.salaryOverride),
    monthlyOtherIncome: state.projDraft.otherIncomeOverride === '' ? null : Number(state.projDraft.otherIncomeOverride),
    monthlyExpenses: state.projDraft.expensesOverride === '' ? null : Number(state.projDraft.expensesOverride),
    currentReturnPct: state.projDraft.currentReturnPct,
    useCurrentReturn,
  };
  const proj = computeFutureProjection(projBase, dash.futureExpenses, horizonMonths, expectedReturnPct, overrides);

  const sumBar = document.getElementById('projIncomeSumBar');
  if (sumBar) {
    sumBar.innerHTML = `
      <span>Stipendio base <strong>${moneySpan(proj.monthlySalary)}</strong> + Altre entrate <strong>${moneySpan(proj.monthlyOtherIncome)}</strong> = Totale entrate <strong style="color:var(--contanti);">${moneySpan(proj.avgMonthlyIncome)}/mese</strong></span>
      <span>Spese medie (${isCustomExp ? 'modificate' : 'personali + 50% Revolut'}): <strong style="color:var(--expense);">${moneySpan(proj.avgMonthlyExpenses)}/mese</strong></span>
    `;
  }

  const trNote = document.getElementById('projTrValueNote');
  if (trNote) {
    const flagTxt = useCurrentReturn ? 'attivo nel Patrimonio' : 'non applicato al Patrimonio (solo versato)';
    trNote.innerHTML = `Conto Titoli attuale (rend. accumulato <strong>${escapeHtml(formatPct(proj.currentReturnPct, { signed: true }))}</strong> · ${flagTxt}): versato ${moneySpan(proj.pacCurrent)} → valore stimato <strong>${moneySpan(proj.pacCurrentMarketValue)}</strong> (${moneySpan(proj.pacCurrentGain, { signed: true })})`;
  }

  const sub = document.getElementById('projectionSubtitle');
  if (sub) {
    const yrsText = useYear ? `Fino al ${targetYearNum} (${horizonMonths} mesi)` : `${horizonMonths} mesi`;
    sub.textContent = Math.abs(expectedReturnPct) < 1e-6
      ? `${yrsText} · Conto Titoli ${formatEur(proj.pacMonthly)}/mese, rendimento futuro 0%`
      : `${yrsText} · Conto Titoli ${formatEur(proj.pacMonthly)}/mese, atteso ${formatPct(expectedReturnPct, { signed: true })}/anno`;
  }

  const projGrid = document.getElementById('projectionGrid');
  if (projGrid) {
    const deltaCls = proj.liquidityDeltaPct >= 0 ? 'pos' : 'neg';
    const yieldNote = (Math.abs(proj.expectedReturnPct) < 1e-6 && (!useCurrentReturn || Math.abs(proj.currentReturnPct) < 1e-6))
      ? `+${moneySpan(proj.pacAdded)} versati nel periodo`
      : `Versato ${moneySpan(proj.pacContributedTotal)} · Plus/Minus ${moneySpan(proj.pacYield, { signed: true })}`;

    projGrid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--pac);"></span>Conto Titoli stimato</div>
        <div class="mini-stat-val" style="color:var(--pac);">${moneySpan(proj.pacEstimated)}</div>
        <div class="kpi-note">${yieldNote}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--bbva);"></span>Liquidità stimata</div>
        <div class="mini-stat-val">${moneySpan(proj.liquidityEstimated)}</div>
        <span class="delta-pill ${deltaCls}">${escapeHtml(formatPct(proj.liquidityDeltaPct, { signed: true }))} vs oggi</span>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--expense);"></span>Spese future detratte</div>
        <div class="mini-stat-val" style="color:var(--expense);">${moneySpan(proj.futureTotal)}</div>
        <div class="kpi-note">Orizzonte fino al ${escapeHtml(formatDateIT(proj.endDate))}</div>
      </div>
    `;
  }

  const projChartEl = document.getElementById('projectionChartEl');
  if (projChartEl && state.ui.activeTab === 'prospetto') {
    requestAnimationFrame(() => renderProjectionTimelineChart(projChartEl, proj.monthlyTimeline || [], state.ui.privacyMode));
  }

  const formulaEl = document.getElementById('projectionFormula');
  if (formulaEl) {
    formulaEl.innerHTML = `Entrate <strong>${moneySpan(proj.avgMonthlyIncome)}</strong> (${moneySpan(proj.monthlySalary)} + ${moneySpan(proj.monthlyOtherIncome)}) − Spese <strong>${moneySpan(proj.avgMonthlyExpenses)}</strong> − PAC <strong>${moneySpan(proj.pacMonthly)}</strong> = Flusso liquido <strong>${moneySpan(proj.netLiquidSavingsMonthly, { signed: true })}/mese</strong> · Totale stimato (PAC + Liquidità): <strong>${moneySpan(proj.netWorthEstimated)}</strong>`;
  }

  const projMatched = document.getElementById('projectionMatched');
  if (projMatched) {
    const parts = [];
    if (proj.matched.length === 0) {
      parts.push('Nessuna spesa extra programmata in questo orizzonte.');
    } else {
      parts.push(`Spese detratte: ${proj.matched.map((m) => `${escapeHtml(m.titolo)} (${moneySpan(m.total)})`).join(' · ')}`);
    }
    if (proj.includedInAvg && proj.includedInAvg.length > 0) {
      parts.push(`Già incluse nella media mensile (zero doppio conteggio): ${proj.includedInAvg.map((x) => escapeHtml(x.titolo)).join(', ')}`);
    }
    projMatched.innerHTML = `<p class="helper-text">${parts.join('<br/>')}</p>`;
  }

  const goFutBtn = document.getElementById('goToFutureExpensesBtn');
  if (goFutBtn) {
    const predCnt = (dash.predictedFutureExpenses || []).length;
    const confCnt = (dash.futureExpenses || []).filter((e) => e.attiva !== false && e.stato !== 'Avvenuta' && e.stato !== 'Scartata').length;
    goFutBtn.textContent = predCnt > 0
      ? `Vedi spese future & stime (${predCnt} da confermare · ${confCnt} confermate)`
      : `Vedi spese future & stime (${confCnt} confermate)`;
  }
}

function getActiveBudgetKey() {
  return state.ui.shareMode === '100' ? '100' : '50';
}

function getActiveBudgetObj(modeOverride = null) {
  const dash = state.dashboard;
  if (!dash || !dash.currentMonthBudget) return null;
  if (!modeOverride && hasCustomSiloWeights() && dash.currentMonthBudget.custom) {
    return dash.currentMonthBudget.custom;
  }
  const key = (modeOverride === '100' || modeOverride === '50') ? modeOverride : getActiveBudgetKey();
  if (key === '100') {
    return dash.currentMonthBudget['100'] || dash.currentMonthBudget['100_all'] || null;
  }
  return dash.currentMonthBudget['50'] || null;
}

function renderCurrentMonthBudgetCard() {
  const dash = state.dashboard;
  if (!dash) return;
  const isCouple = isCoupleMode();
  const isCustom = hasCustomSiloWeights();

  const budget = getActiveBudgetObj();
  const subEl = document.getElementById('budgetSubtitle');
  const boxEl = document.getElementById('budgetContent');
  if (!boxEl) return;

  if (!budget || !Array.isArray(budget.items) || budget.items.length === 0) {
    if (subEl) subEl.textContent = 'Nessun budget mensile attivo';
    boxEl.innerHTML = '<div class="empty-state">Nessun budget mensile per categoria ancora disponibile. Premi <strong>Modifica budget</strong> per impostare i tuoi limiti mensili.</div>';
    return;
  }

  const monthLabel = budget.month ? `${budget.month.slice(5, 7)}/${budget.month.slice(0, 4)}` : '';
  const scopeTag = isCouple
    ? ' · Modalità Coppia (Revolut 100%)'
    : (isCustom ? ` · Filtro conti (${describeCustomSiloWeights(state.accountWeights)})` : ' · Modalità Personale');
  if (subEl) {
    subEl.textContent = `${monthLabel} · Giorno ${budget.dayOfMonth}/${budget.daysInMonth} (${Math.round(budget.pacePct)}% del mese)${scopeTag}${budget.usingEstimatesFallback ? ' · media storica' : ''}`;
  }

  const overallCls = budget.overallPct >= 100 ? 'over' : (budget.overallPct >= Math.min(99, budget.pacePct + 15) ? 'warn' : 'ok');
  const fillW = Math.min(100, Math.max(0, budget.overallPct));
  const paceW = Math.min(98, Math.max(2, budget.pacePct));

  const rowsHtml = budget.items.map((it) => {
    const color = getCategoryColor(it.category);
    const barW = Math.min(100, Math.max(0, it.pct));
    const pillLbl = it.status === 'over' ? `Over ${Math.round(it.pct)}%` : `${Math.round(it.pct)}%`;
    return `
      <div class="budget-row" role="button" tabindex="0" data-budget-cat="${escapeHtml(it.category)}" title="Vedi movimenti di ${escapeHtml(it.category)} del mese corrente">
        <div class="budget-row-top">
          <div class="budget-row-left">
            <span class="dot" style="background:${escapeHtml(color)};"></span>
            <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(it.category)}</span>
          </div>
          <div class="budget-row-right">
            <span class="mono">${moneySpan(it.spent)} / ${moneySpan(it.budget)}</span>
            <span class="budget-status-pill ${it.status}">${escapeHtml(pillLbl)}</span>
          </div>
        </div>
        <div class="budget-pace-track" style="height:7px;">
          <div class="budget-pace-fill ${it.status}" style="width:${barW}%;"></div>
          <div class="budget-pace-marker" style="left:${paceW}%;"></div>
        </div>
      </div>
    `;
  }).join('');

  const unbudgetedHtml = (budget.unbudgeted && budget.unbudgeted.length > 0)
    ? `<div class="budget-unbudgeted-note">Spese fuori budget nel mese: <strong>${moneySpan(budget.totalUnbudgetedSpent)}</strong> (${budget.unbudgeted.slice(0, 4).map((u) => `${escapeHtml(u.category)} ${moneySpan(u.spent)}`).join(' · ')})</div>`
    : '';

  const fc = budget.forecast;
  const fcHtml = (fc && fc.projectedMonthEnd > 0 && budget.daysRemaining > 0)
    ? `<div class="budget-forecast-line">Stima chiusura mese: <strong class="mono" style="color:${fc.projectedStatus === 'over' ? 'var(--danger)' : (fc.projectedStatus === 'warn' ? 'var(--warn)' : 'var(--contanti)')};">${moneySpan(fc.projectedMonthEnd)}</strong>${budget.totalBudget > 0 ? ` <span style="color:var(--text-muted);">(${fc.projectedDeltaVsBudget > 0 ? '+' : ''}${moneySpan(fc.projectedDeltaVsBudget)} vs budget)</span>` : ''}</div>`
    : '';

  boxEl.innerHTML = `
    <div class="budget-summary-grid">
      <div class="mini-stat">
        <div class="mini-stat-label">Speso (budget)</div>
        <div class="mini-stat-val">${moneySpan(budget.totalBudgetedSpent)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Budget totale</div>
        <div class="mini-stat-val">${moneySpan(budget.totalBudget)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">${budget.remaining >= 0 ? 'Residuo' : 'Sforamento'}</div>
        <div class="mini-stat-val" style="color:${budget.remaining >= 0 ? 'var(--contanti)' : 'var(--danger)'};">${moneySpan(budget.remaining, { signed: budget.remaining < 0 })}</div>
      </div>
    </div>
    <div class="budget-pace-wrap">
      <div class="budget-pace-meta">
        <span>Ritmo spese: <strong class="mono">${escapeHtml(formatPct(budget.overallPct, { decimals: 0 }))}</strong> vs giorno <strong class="mono">${escapeHtml(formatPct(budget.pacePct, { decimals: 0 }))}</strong></span>
        <span>${budget.daysRemaining > 0 ? `Disponibile: <strong>${moneySpan(budget.dailyRecommended)}/g</strong> (${budget.daysRemaining}g)` : 'Ultimo giorno del mese'}</span>
      </div>
      <div class="budget-pace-track">
        <div class="budget-pace-fill ${overallCls}" style="width:${fillW}%;"></div>
        <div class="budget-pace-marker" style="left:${paceW}%;" title="Giorno ${budget.dayOfMonth} di ${budget.daysInMonth}"></div>
      </div>
      ${fcHtml}
    </div>
    <div id="budgetListCollapse" class="collapsible-body${isSectionCollapsed('budgetList') ? ' collapsed' : ''}" style="margin-top:0;">
      <div class="budget-list">${rowsHtml}</div>
      ${unbudgetedHtml}
    </div>
  `;
}

function renderNetWorthHistoryCard() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;
  const isCouple = isCoupleMode();
  const titleEl = document.getElementById('netWorthHistoryTitle');
  const pill = document.getElementById('netWorthDeltaPill');
  const subEl = document.getElementById('netWorthHistorySub');
  const chartEl = document.getElementById('netWorthHistoryChartEl');

  renderTopSpendingSankeyCard();
  renderSalaryBudgetCard();
  if (isCouple) {
    renderPacTrendSection(view);
    return;
  }

  if (titleEl) titleEl.textContent = 'Evoluzione Patrimonio';
  const allPts = Array.isArray(dash.netWorthHistory) ? dash.netWorthHistory : [];
  const startYm = String(view.startDate || '').slice(0, 7);
  const endYm = String(view.endDate || '').slice(0, 7);
  const weights = state.accountWeights;
  const isCustom = hasCustomSiloWeights();
  const rawPts = allPts.filter((p) => p.month >= startYm && p.month <= endYm);
  const pts = isCustom
    ? rawPts.map((p) => {
      const liq = round2(
        (p.bbva || 0) * weights.BBVA
        + (p.webank || 0) * weights.Webank
        + (p.rev100 || 0) * weights.Revolut
        + (p.cash || 0) * weights.Contanti
      );
      const pac = round2((p.pac || 0) * weights.PAC);
      return {
        ...p,
        pac,
        liquidity50: liq,
        netWorth50: round2(liq + pac),
      };
    })
    : rawPts;
  const pacLabel = (dash.silosBase && dash.silosBase.pacUseCurrentReturn) ? 'Conto Titoli (con rend.)' : 'Conto Titoli';

  if (subEl) {
    subEl.textContent = `Liquidità + ${pacLabel} (${isCustom ? 'Filtro conti' : 'Modalità Personale'}) · ${pts.length} mesi`;
  }
  if (pill) {
    if (pts.length >= 2) {
      const firstVal = pts[0].netWorth50;
      const lastVal = pts[pts.length - 1].netWorth50;
      const delta = round2(lastVal - firstVal);
      const pct = firstVal > 0 ? round2((delta / firstVal) * 100) : 0;
      pill.style.display = 'inline-flex';
      pill.className = `nw-delta-pill ${delta >= 0 ? 'pos' : 'neg'}`;
      pill.textContent = state.ui.privacyMode
        ? `••• (${formatPct(pct, { signed: true })})`
        : `${formatEur(delta, { signed: true })} (${formatPct(pct, { signed: true })})`;
    } else {
      pill.style.display = 'none';
    }
  }
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderNetWorthHistoryChart(chartEl, pts, '50', state.ui.privacyMode));
  }
  renderPacTrendSection(view);
}

function renderTopSpendingSankeyCard() {
  const view = currentView();
  const el = document.getElementById('topSpendingSankeyChartEl');
  const grid = document.getElementById('topChartsGrid');
  if (!view || !el) return;
  const isCouple = isCoupleMode();
  if (grid) grid.classList.toggle('couple-only', isCouple);
  const subEl = document.getElementById('spendingSankeySub');
  if (subEl) subEl.textContent = `Dal ${formatDateIT(view.startDate)} al ${formatDateIT(view.endDate)}`;
  if (state.ui.activeTab !== 'panoramica') return;
  let links;
  if (isCouple) {
    const cats = Array.isArray(view.categories) ? view.categories : [];
    const top = cats.slice(0, 8).filter((c) => c.amount > 0);
    const restSum = round2(cats.slice(8).reduce((sum, c) => sum + (Number(c.amount) || 0), 0));
    links = top.map((c) => ({ source: 'Revolut', target: c.name, value: round2(c.amount) }));
    if (restSum > 0) links.push({ source: 'Revolut', target: 'Altre categorie', value: restSum });
  } else {
    links = resolveSpendingSankeyLinks(null, view);
  }
  requestAnimationFrame(() => renderSpendingSankeyChart(el, links, state.ui.privacyMode, (cat) => drillDownToCategory(cat, null, { scroll: false })));
}

function renderSalaryBudgetCard() {
  const dash = state.dashboard;
  const card = document.getElementById('salaryBudgetCard');
  if (!dash || !card) return;

  if (isCoupleMode()) {
    card.style.display = 'none';
    return;
  }
  card.style.display = 'block';

  const v12 = dash.views && dash.views['50'] && dash.views['50']['12m'];
  const salary = round2((v12 && v12.kpis && v12.kpis.baseMonthlySalary) || 0);
  const fe = (dash.fixedExpenses && (dash.fixedExpenses[activeViewKey()] || dash.fixedExpenses['50'])) || { totalMonthly: 0 };
  const fixedMonthly = round2(fe.totalMonthly || 0);
  const budget = getActiveBudgetObj();
  const fc = budget && budget.forecast;
  const variableSpent = round2(fc ? (fc.variableSpentThisMonth || 0) : Math.max(0, ((budget && budget.totalSpent) || 0) - fixedMonthly));

  const committed = round2(fixedMonthly + variableSpent);
  const remaining = round2(Math.max(0, salary - committed));
  const overAmount = round2(Math.max(0, committed - salary));

  const pill = document.getElementById('salaryBudgetRemPill');
  if (pill) {
    if (salary > 0) {
      pill.style.display = 'inline-flex';
      pill.className = `nw-delta-pill ${overAmount > 0 ? 'neg' : 'pos'}`;
      pill.textContent = state.ui.privacyMode
        ? '•••• €'
        : (overAmount > 0 ? `-${formatEur(overAmount)}` : `Restano ${formatEur(remaining, { compact: true })}`);
    } else {
      pill.style.display = 'none';
    }
  }

  const sumEl = document.getElementById('salaryBudgetSummary');
  if (sumEl) {
    sumEl.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label">Stipendio base</div>
        <div class="mini-stat-val" style="color:var(--bbva);">${moneySpan(salary)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Fisse + Variabili mese</div>
        <div class="mini-stat-val">${moneySpan(committed)}</div>
        <div class="kpi-note">Fisse ${moneySpan(fixedMonthly, { compact: true })} · Var. ${moneySpan(variableSpent, { compact: true })}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">${overAmount > 0 ? 'Oltre stipendio' : 'Ti restano'}</div>
        <div class="mini-stat-val" style="color:${overAmount > 0 ? 'var(--danger)' : 'var(--contanti)'};">${overAmount > 0 ? moneySpan(-overAmount) : moneySpan(remaining)}</div>
      </div>
    `;
  }

  const chartEl = document.getElementById('salaryBudgetChartEl');
  if (chartEl && state.ui.activeTab === 'panoramica') {
    requestAnimationFrame(() => renderSalaryBudgetChart(chartEl, {
      salary,
      fixedMonthly,
      variableSpent,
      remaining,
      overAmount,
    }, state.ui.privacyMode));
  }
}

function renderCoupleBalanceCard() {
  const dash = state.dashboard;
  const boxEl = document.getElementById('kpiCoupleBalanceBox');
  if (!dash || !boxEl) return;

  if (!isCoupleMode()) {
    boxEl.style.display = 'none';
    boxEl.innerHTML = '';
    return;
  }
  boxEl.style.display = 'flex';

  const cb = dash.currentMonthCoupleBalance || {
    month: String(dash.meta.lastDate || todayIso()).slice(0, 7),
    nextMonth: addMonthsIso(`${String(dash.meta.lastDate || todayIso()).slice(0, 7)}-01`, 1).slice(0, 7),
    userTotal: 0,
    partnerTotal: 0,
    combinedTotal: 0,
    userSharePct: 50,
    partnerSharePct: 50,
    diff: 0,
    equalizeDirect: 0,
    transfers: [],
    deferredToNextCount: 0,
    deferredToNextTotal: 0,
  };
  const cy = dash.currentYearCoupleBalance || {
    year: String(dash.meta.latestYear || new Date().getFullYear()),
    userTotal: 0,
    partnerTotal: 0,
    combinedTotal: 0,
    diff: 0,
    equalizeDirect: 0,
  };

  const mLbl = cb.month ? `${cb.month.slice(5, 7)}/${cb.month.slice(0, 4)}` : '';
  const monthEqTxt = Math.abs(cb.diff) <= 0.5
    ? 'In equilibrio 50/50 ✓'
    : `${cb.diff > 0 ? 'Tu' : 'Partner'} +${moneySpan(Math.abs(cb.diff), { compact: true })} · Conguaglio <strong>${moneySpan(cb.equalizeDirect, { compact: true })}</strong>`;
  const yearEqTxt = Math.abs(cy.diff) <= 0.5
    ? 'In equilibrio 50/50 ✓'
    : `${cy.diff > 0 ? 'Tu' : 'Partner'} +${moneySpan(Math.abs(cy.diff), { compact: true })} · Conguaglio <strong>${moneySpan(cy.equalizeDirect, { compact: true })}</strong>`;

  const transfers = Array.isArray(cb.transfers) ? cb.transfers : [];
  const nextLbl = cb.nextMonth ? `${cb.nextMonth.slice(5, 7)}/${cb.nextMonth.slice(0, 4)}` : 'mese succ.';
  const transfersDetails = transfers.length > 0
    ? `
      <details class="settings-details" style="margin-top:4px;">
        <summary>Gestisci anticipi del mese (${transfers.length})</summary>
        <div class="settings-details-body">
          <div class="tx-list">
            ${transfers.map((tr) => `
              <div class="couple-transfer-row${tr.isDeferred ? ' deferred' : ''}">
                <div class="tx-main">
                  <div style="font-weight:600;color:var(--text);">
                    ${tr.who === 'partner' ? 'Partner' : 'Tu'} · ${moneySpan(tr.amount)}
                    ${tr.isDeferred ? `<span class="badge ai" style="margin-left:4px;">Anticipo ${escapeHtml(tr.effectiveMonth)}</span>` : ''}
                  </div>
                  <div class="tx-meta"><span class="mono">${escapeHtml(formatDateIT(tr.date))}</span><span>${escapeHtml(tr.desc)}</span></div>
                </div>
                <button class="btn btn-secondary btn-sm" type="button" data-defer-couple-tx="${escapeHtml(tr.id)}" data-defer-next="${tr.isDeferred ? '' : escapeHtml(cb.nextMonth || '')}">
                  ${tr.isDeferred ? '← Riporta qui' : `Anticipo ${escapeHtml(nextLbl)} →`}
                </button>
              </div>
            `).join('')}
          </div>
        </div>
      </details>
    `
    : '';

  boxEl.innerHTML = `
    <div class="kpi-couple-year-bar">
      <div class="kpi-couple-row">
        <strong>Bilancio Mese (${escapeHtml(mLbl)})</strong>
        <span>${monthEqTxt}</span>
      </div>
      <div class="couple-bar" aria-label="Ripartizione versamenti mese">
        <div class="couple-bar-seg user" style="width:${Math.min(100, Math.max(0, cb.userSharePct))}%;"></div>
        <div class="couple-bar-seg partner" style="width:${Math.min(100, Math.max(0, cb.partnerSharePct))}%;"></div>
      </div>
      <div class="kpi-couple-row" style="font-size:11px;color:var(--text-secondary);">
        <span><span class="dot" style="background:var(--bbva);"></span>Tu: <strong class="mono">${moneySpan(cb.userTotal)}</strong></span>
        <span><span class="dot" style="background:var(--revolut);"></span>Partner: <strong class="mono">${moneySpan(cb.partnerTotal)}</strong></span>
        <span>Totale: <strong class="mono">${moneySpan(cb.combinedTotal)}</strong></span>
      </div>
    </div>
    <div class="kpi-couple-year-bar">
      <div class="kpi-couple-row">
        <strong>Cumulativo Versato ${escapeHtml(cy.year)}</strong>
        <strong class="mono" style="color:var(--revolut);">${moneySpan(cy.combinedTotal)}</strong>
      </div>
      <div class="kpi-couple-row" style="font-size:11px;color:var(--text-secondary);">
        <span>Tu: <strong class="mono">${moneySpan(cy.userTotal)}</strong> · Partner: <strong class="mono">${moneySpan(cy.partnerTotal)}</strong></span>
        <span>${yearEqTxt}</span>
      </div>
    </div>
    ${transfersDetails}
  `;
}

function getCustomBudgetMapForMode(mode) {
  const cfg = (state.dashboard && state.dashboard.config) || {};
  if (mode === '100') {
    const mAll = cfg.budget_mensili_custom_100_all;
    if (mAll && typeof mAll === 'object' && Object.keys(mAll).length > 0) return mAll;
    return cfg.budget_mensili_custom_100 || {};
  }
  const m50 = cfg.budget_mensili_custom_50;
  if (m50 && typeof m50 === 'object' && Object.keys(m50).length > 0) return m50;
  return cfg.budget_mensili_custom || {};
}

function updateBudgetEditorSum() {
  const listEl = document.getElementById('budgetEditorList');
  const sumEl = document.getElementById('budgetEditorCurrentSum');
  const totalInp = document.getElementById('budgetEditorTotalInput');
  if (!listEl || !sumEl) return 0;
  let sum = 0;
  let activeCount = 0;
  listEl.querySelectorAll('[data-budget-edit-cat]').forEach((inp) => {
    const raw = String(inp.value || '').trim();
    const proposed = Number(inp.dataset.proposed || 0);
    const val = raw === '' ? proposed : (parseFloat(raw) || 0);
    if (val > 0) {
      sum = round2(sum + val);
      activeCount++;
    }
  });
  sumEl.textContent = `${formatEur(sum)} / mese (${activeCount} cat.)`;
  if (totalInp && document.activeElement !== totalInp) {
    totalInp.placeholder = sum > 0 ? `${Math.round(sum)} €` : 'Nuovo totale €';
  }
  return sum;
}

function spreadBudgetTotalToInputs(targetTotal) {
  const listEl = document.getElementById('budgetEditorList');
  const hintEl = document.getElementById('budgetEditorSpreadHint');
  if (!listEl) return;
  const target = round2(Number(targetTotal));
  if (!Number.isFinite(target) || target < 0) {
    showToast('Inserisci un totale valido (≥ 0).', 'error');
    return;
  }

  const rows = Array.from(listEl.querySelectorAll('[data-budget-edit-cat]')).map((inp) => {
    const raw = String(inp.value || '').trim();
    const proposed = Number(inp.dataset.proposed || 0);
    const cur = raw === '' ? proposed : (parseFloat(raw) || 0);
    return { inp, raw, proposed, cur };
  });

  const activeRows = rows.filter((r) => r.cur > 0);
  const currentSum = round2(activeRows.reduce((s, r) => s + r.cur, 0));

  if (target === 0) {
    activeRows.forEach((r) => { r.inp.value = '0'; });
    updateBudgetEditorSum();
    if (hintEl) hintEl.textContent = 'Tutte le categorie attive impostate a 0 €. Premi Salva per confermare.';
    return;
  }

  if (activeRows.length === 0 || currentSum <= 0) {
    const eligible = rows.filter((r) => r.raw !== '0');
    if (eligible.length === 0) return;
    const each = Math.floor(target / eligible.length);
    let rem = round2(target - each * eligible.length);
    eligible.forEach((r, idx) => {
      const v = idx === 0 ? round2(each + rem) : each;
      r.inp.value = String(v);
    });
    updateBudgetEditorSum();
    if (hintEl) hintEl.textContent = `${formatEur(target)} distribuiti equamente su ${eligible.length} categorie.`;
    return;
  }

  const factor = target / currentSum;
  const scaled = activeRows.map((r) => ({
    inp: r.inp,
    val: Math.max(1, Math.round(r.cur * factor)),
  }));
  const scaledSum = scaled.reduce((s, x) => s + x.val, 0);
  const residual = round2(target - scaledSum);
  if (Math.abs(residual) >= 0.01 && scaled.length > 0) {
    let maxIdx = 0;
    for (let i = 1; i < scaled.length; i++) {
      if (scaled[i].val > scaled[maxIdx].val) maxIdx = i;
    }
    scaled[maxIdx].val = Math.max(0, round2(scaled[maxIdx].val + residual));
  }
  scaled.forEach((x) => { x.inp.value = String(x.val); });

  const delta = round2(target - currentSum);
  const pct = currentSum > 0 ? round2((delta / currentSum) * 100) : 0;
  const sign = delta >= 0 ? '+' : '';
  updateBudgetEditorSum();
  if (hintEl) {
    hintEl.textContent = `Variazione ${sign}${formatEur(delta)} (${sign}${pct.toFixed(1)}%) spalmata su ${scaled.length} categorie. Premi Salva per confermare.`;
  }
}

function renderBudgetEditorForMode(mode) {
  const dash = state.dashboard;
  if (!dash) return;
  const validMode = (mode === '100' || mode === '50') ? mode : getActiveBudgetKey();
  state.ui.budgetEditorMode = validMode;

  const scopeChipEl = document.getElementById('budgetEditorActiveScope');
  if (scopeChipEl) {
    scopeChipEl.innerHTML = validMode === '100'
      ? '<span class="active-chip accent">💑 Profilo attivo: Modalità Coppia (solo Revolut 100%)</span>'
      : '<span class="active-chip accent">👤 Profilo attivo: Modalità Personale (conti 100% + Revolut 50%)</span>';
  }

  const budget = getActiveBudgetObj(validMode);
  const customMap = getCustomBudgetMapForMode(validMode);
  const listEl = document.getElementById('budgetEditorList');
  const descEl = document.getElementById('budgetEditorDesc');
  const totalInp = document.getElementById('budgetEditorTotalInput');
  const hintEl = document.getElementById('budgetEditorSpreadHint');
  if (totalInp) totalInp.value = '';
  if (hintEl) hintEl.textContent = 'Modifica il totale o usa ±% per spalmare su tutte le categorie';

  if (descEl) {
    const basisTxt = budget && budget.basisLabel ? budget.basisLabel : 'Media storica';
    descEl.textContent = `Base auto: ${basisTxt} (mesi completati). Modifica singole categorie o spalma un nuovo totale (0 = escludi). Per modificare l’altro profilo cambia 50%/100% in alto.`;
  }
  if (!listEl) return;

  const byCat = {};
  (budget && Array.isArray(budget.items) ? budget.items : []).forEach((it) => {
    byCat[it.category] = it;
  });
  const cats = activeOutCategories();
  listEl.innerHTML = cats.map((cat) => {
    const it = byCat[cat];
    const proposed = it ? round2(it.proposedBudget || it.budget || 0) : 0;
    const customVal = Object.prototype.hasOwnProperty.call(customMap, cat) ? customMap[cat] : '';
    const color = getCategoryColor(cat);
    const metaTxt = proposed > 0 ? `Media auto: ${formatEur(proposed)}/mese` : 'Nessuna media rilevante';
    return `
      <div class="budget-editor-row">
        <div class="budget-editor-cat">
          <div class="budget-editor-cat-name">
            <span class="dot" style="background:${escapeHtml(color)};"></span>
            <span>${escapeHtml(cat)}</span>
          </div>
          <div class="budget-editor-cat-meta">${escapeHtml(metaTxt)}</div>
        </div>
        <input class="input input-sm mono" type="number" min="0" step="5" data-budget-edit-cat="${escapeHtml(cat)}" data-proposed="${escapeHtml(String(proposed))}" value="${customVal === '' ? '' : escapeHtml(String(customVal))}" placeholder="${proposed > 0 ? Math.round(proposed) : 'Auto'}" aria-label="Budget mensile per ${escapeHtml(cat)}" />
        <button class="btn btn-secondary btn-sm" type="button" data-budget-reset-cat="${escapeHtml(cat)}" title="Usa media automatica">Auto</button>
      </div>
    `;
  }).join('');

  updateBudgetEditorSum();
}

function openBudgetEditorModal(modeOverride = null) {
  const dash = state.dashboard;
  if (!dash) return;
  const targetMode = (modeOverride === '50' || modeOverride === '100')
    ? modeOverride
    : getActiveBudgetKey();
  renderBudgetEditorForMode(targetMode);
  document.getElementById('budgetEditorModal')?.classList.add('open');
}

function resolveTrendPeriodRange() {
  const dash = state.dashboard;
  const lastDate = (dash && dash.meta.lastDate) || todayIso();
  const earliestDate = (dash && dash.meta.earliestDate) || lastDate;
  const win = state.ui.trendAlertWindow || '3m';
  if (win === 'custom') {
    const s = state.ui.trendCustomStart || addMonthsIso(lastDate, -3);
    const e = state.ui.trendCustomEnd || lastDate;
    return { startDate: s <= e ? s : e, endDate: s <= e ? e : s };
  }
  let start = addMonthsIso(lastDate, -3);
  if (win === '15d') start = addDaysIso(lastDate, -14);
  else if (win === '1m') start = addMonthsIso(lastDate, -1);
  else if (win === '3m') start = addMonthsIso(lastDate, -3);
  else if (win === '6m') start = addMonthsIso(lastDate, -6);
  else if (win === '12m') start = addMonthsIso(lastDate, -12);
  if (start < earliestDate) start = earliestDate;
  return { startDate: start, endDate: lastDate };
}

async function loadPeriodTrends() {
  const dash = state.dashboard;
  if (!dash) return;
  const win = state.ui.trendAlertWindow || '3m';
  const viewKey = activeViewKey();
  const shareKey = isCoupleMode() ? '100' : '50';

  // Local 0ms computation for standard periods already precomputed in dashboard.views!
  if ((win === '3m' || win === '6m' || win === '12m') && dash.views && dash.views[viewKey] && dash.views[viewKey][win]) {
    if (state.trendAbortCtrl) {
      state.trendAbortCtrl.abort();
      state.trendAbortCtrl = null;
    }
    ++state.trendPeriodSeq;
    state.trendPeriodLoading = false;
    state.trendPeriodResult = { categories: dash.views[viewKey][win].categories || [] };
    renderPeriodTrendsBox();
    return;
  }

  const range = resolveTrendPeriodRange();
  const params = {
    startDate: range.startDate,
    endDate: range.endDate,
    account: 'all',
    shareMode: shareKey,
    category: 'all',
    accountWeights: { ...state.accountWeights },
  };
  const seq = ++state.trendPeriodSeq;

  const cached = getCachedAccountDetailSync(state.settings, params);
  if (cached) {
    if (state.trendAbortCtrl) {
      state.trendAbortCtrl.abort();
      state.trendAbortCtrl = null;
    }
    state.trendPeriodLoading = false;
    state.trendPeriodResult = cached;
    renderPeriodTrendsBox();
    return;
  }

  if (state.trendAbortCtrl) state.trendAbortCtrl.abort();
  const ctrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
  state.trendAbortCtrl = ctrl;

  state.trendPeriodLoading = true;
  if (state.settings.mode === 'live') renderPeriodTrendsBox();
  try {
    const res = await fetchAccountDetail(state.settings, params, ctrl ? { signal: ctrl.signal } : {});
    if (seq !== state.trendPeriodSeq) return;
    state.trendPeriodResult = res;
  } catch (err) {
    if (isAbortError(err)) return;
  } finally {
    if (seq === state.trendPeriodSeq) {
      if (state.trendAbortCtrl === ctrl) state.trendAbortCtrl = null;
      state.trendPeriodLoading = false;
      renderPeriodTrendsBox();
    }
  }
}

function renderPeriodTrendsBox() {
  const dash = state.dashboard;
  const view = currentView();
  const trendsBox = document.getElementById('categoryTrendsSection');
  if (!dash || !view || !trendsBox) return;

  const validWins = ['15d', '1m', '3m', '6m', '12m', 'custom'];
  const win = validWins.includes(state.ui.trendAlertWindow) ? state.ui.trendAlertWindow : '3m';
  const range = resolveTrendPeriodRange();

  // Calcola variazioni rispetto alla media mensile storica (12M)
  const shareKey = state.ui.shareMode === '100' ? '100' : '50';
  const baseView12 = dash.views && dash.views[shareKey] && dash.views[shareKey]['12m'];
  const baseMonths12 = Math.max(1, (baseView12 && baseView12.monthsSpan) || 12);
  const baseMonthlyByCat = {};
  ((baseView12 && baseView12.categories) || []).forEach((c) => {
    baseMonthlyByCat[c.name] = round2(c.amount / baseMonths12);
  });

  let chips = [];
  let res = state.trendPeriodResult;
  if ((!res || !Array.isArray(res.categories)) && (win === '3m' || win === '6m' || win === '12m') && dash.views && dash.views[shareKey] && dash.views[shareKey][win]) {
    res = { categories: dash.views[shareKey][win].categories || [] };
  }
  if (res && Array.isArray(res.categories)) {
    const sMs = Date.parse(range.startDate);
    const eMs = Date.parse(range.endDate);
    const days = (!Number.isNaN(sMs) && !Number.isNaN(eMs)) ? Math.max(1, Math.round((eMs - sMs) / 86400000) + 1) : 30;
    const monthsFactor = Math.max(0.25, days / 30.4375);

    res.categories.forEach((c) => {
      if (c.name === 'Casa') return;
      const baseM = baseMonthlyByCat[c.name] || 0;
      if (baseM < 15) return;
      const periodMonthly = round2(c.amount / monthsFactor);
      const deltaPct = round2(((periodMonthly - baseM) / baseM) * 100);
      if (Math.abs(deltaPct) >= 18 && Math.abs(periodMonthly - baseM) >= 15) {
        chips.push({
          category: c.name,
          direction: deltaPct > 0 ? 'up' : 'down',
          deltaPct,
          periodMonthly,
          baseMonthly: baseM,
        });
      }
    });
    chips.sort((a, b) => Math.abs(b.deltaPct) - Math.abs(a.deltaPct));
    chips = chips.slice(0, 8);
  } else {
    // Fallback immediato prima del caricamento async
    const ct = view.categoryTrends || { window6m: [], window12m: [] };
    chips = (win === '12m' ? ct.window12m : ct.window6m) || [];
    chips = chips.slice(0, 8);
  }

  const customDatesHtml = win === 'custom'
    ? `
      <div class="trend-custom-dates">
        <div class="field">
          <label for="trendStartInput">Da</label>
          <input id="trendStartInput" class="input input-sm mono" type="date" value="${escapeHtml(range.startDate)}" />
        </div>
        <div class="field">
          <label for="trendEndInput">A</label>
          <input id="trendEndInput" class="input input-sm mono" type="date" value="${escapeHtml(range.endDate)}" />
        </div>
      </div>
    `
    : '';

  const chipsHtml = state.trendPeriodLoading && !res
    ? '<div class="helper-text" style="margin-top:6px;">Calcolo tendenze periodo...</div>'
    : (chips.length > 0
      ? `<div class="trend-chips">${chips.map((it) => `
          <button type="button" class="trend-chip ${it.direction === 'up' ? 'up' : 'down'}" data-jump-trend-cat="${escapeHtml(it.category)}" title="${it.periodMonthly ? `${formatEur(it.periodMonthly)}/m vs media ${formatEur(it.baseMonthly)}/m` : ''}">
            <span>${it.direction === 'up' ? '↑' : '↓'}</span>
            <strong>${escapeHtml(it.category)}</strong>
            <span class="mono">${escapeHtml(formatPct(it.deltaPct, { signed: true, decimals: 0 }))}</span>
          </button>
        `).join('')}</div>`
      : '<div class="helper-text" style="margin-top:6px;">Nessuno scostamento rilevante rispetto alla media storica nel periodo scelto.</div>');

  const yoyMap = dash.yoyComparison || {};
  const yoyObj = yoyMap[activeViewKey()] || yoyMap[state.ui.shareMode === '100' ? '100' : '50'] || null;
  let yoyHtml = '';
  if (yoyObj) {
    if (yoyObj.hasTtm || yoyObj.hasYoy) {
      const blocks = [];
      if (yoyObj.hasTtm && yoyObj.ttm) {
        const t = yoyObj.ttm;
        const creepCls = t.lifestyleCreepPct > 3 ? 'up' : (t.lifestyleCreepPct < -3 ? 'down' : '');
        blocks.push(`
          <div class="yoy-mini-card">
            <span class="yoy-label">Ultimi 12M vs 12M prec. (TTM)</span>
            <div class="yoy-vals">
              <span>Spese <strong class="mono ${t.expensesDeltaPct > 0 ? 'neg' : 'pos'}">${escapeHtml(formatPct(t.expensesDeltaPct, { signed: true, decimals: 1 }))}</strong></span>
              <span>Entrate <strong class="mono ${t.incomeDeltaPct >= 0 ? 'pos' : 'neg'}">${escapeHtml(formatPct(t.incomeDeltaPct, { signed: true, decimals: 1 }))}</strong></span>
              <span class="yoy-creep ${creepCls}" title="Differenza crescita spese − crescita entrate">Lifestyle ${escapeHtml(formatPct(t.lifestyleCreepPct, { signed: true, decimals: 1 }))}</span>
            </div>
          </div>
        `);
      }
      if (yoyObj.hasYoy && yoyObj.yoy) {
        const y = yoyObj.yoy;
        blocks.push(`
          <div class="yoy-mini-card">
            <span class="yoy-label">Anno su Anno (${escapeHtml(y.currentYear)} vs ${escapeHtml(y.priorYear)} · ${y.monthsCompared}m)</span>
            <div class="yoy-vals">
              <span>Spese <strong class="mono ${y.expensesDeltaPct > 0 ? 'neg' : 'pos'}">${escapeHtml(formatPct(y.expensesDeltaPct, { signed: true, decimals: 1 }))}</strong> (${moneySpan(y.currentExpenses, { compact: true })})</span>
              <span>Entrate <strong class="mono ${y.incomeDeltaPct >= 0 ? 'pos' : 'neg'}">${escapeHtml(formatPct(y.incomeDeltaPct, { signed: true, decimals: 1 }))}</strong></span>
            </div>
          </div>
        `);
      }
      yoyHtml = `<div class="yoy-strip">${blocks.join('')}</div>`;
    } else {
      yoyHtml = `<div class="yoy-pending-note">Confronto Anno su Anno (YoY / TTM): si attiva automaticamente al raggiungimento di 2 anni di storico (${yoyObj.monthsAvailable || 0} mesi completi disponibili).</div>`;
    }
  }

  trendsBox.innerHTML = `
    <div class="trend-alerts-head">
      <span class="trend-alerts-title">Tendenze Periodo <small style="font-weight:400;color:var(--text-muted);">(${escapeHtml(formatDateIT(range.startDate))} – ${escapeHtml(formatDateIT(range.endDate))})</small></span>
      <div class="segmented compact wrap-pills" role="group" aria-label="Periodo tendenze">
        <button type="button" class="${win === '15d' ? 'active' : ''}" data-trend-window="15d">15G</button>
        <button type="button" class="${win === '1m' ? 'active' : ''}" data-trend-window="1m">1M</button>
        <button type="button" class="${win === '3m' ? 'active' : ''}" data-trend-window="3m">3M</button>
        <button type="button" class="${win === '6m' ? 'active' : ''}" data-trend-window="6m">6M</button>
        <button type="button" class="${win === '12m' ? 'active' : ''}" data-trend-window="12m">1A</button>
        <button type="button" class="${win === 'custom' ? 'active' : ''}" data-trend-window="custom">Custom</button>
      </div>
    </div>
    ${customDatesHtml}
    ${chipsHtml}
    ${yoyHtml}
  `;
}

async function toggleForfaitTx(txId, btn = null) {
  const dash = state.dashboard;
  if (!dash || !txId) return;
  const prevList = (dash.config && Array.isArray(dash.config.forfait_tx_ids)) ? dash.config.forfait_tx_ids.slice() : [];
  const exists = prevList.includes(txId);
  const nextList = exists ? prevList.filter((x) => x !== txId) : [...prevList, txId];

  // Optimistic UI: update immediately on tap
  if (!dash.config) dash.config = {};
  dash.config.forfait_tx_ids = nextList;
  if (btn && btn.hasAttribute('data-toggle-forfait-tx')) {
    btn.classList.toggle('active', !exists);
    btn.textContent = !exists ? '✓ Forfait' : '+ Forfait';
  }
  renderForfaitBanner();

  try {
    const res = await saveConfigValues(state.settings, { forfait_tx_ids: nextList });
    applyFreshDashboard(res.dashboard);
    renderAll({ skipDetail: true });
    await Promise.all([loadDetailAccountData(), loadPeriodTrends()]);
    showToast(exists ? 'Movimento rimosso dai forfait/rettifiche.' : 'Movimento etichettato come rettifica/forfait annuale.', 'success');
  } catch (err) {
    // Rollback on failure
    if (state.dashboard && state.dashboard.config) state.dashboard.config.forfait_tx_ids = prevList;
    if (btn && btn.hasAttribute('data-toggle-forfait-tx')) {
      btn.classList.toggle('active', exists);
      btn.textContent = exists ? '✓ Forfait' : '+ Forfait';
    }
    renderForfaitBanner();
    showToast(err.message, 'error');
  }
}

async function setForfaitModeOptimistic(nextMode) {
  const dash = state.dashboard;
  if (!dash) return;
  const fi = (dash.meta && dash.meta.forfaitInfo) || { mode: 'spread' };
  const prevMode = fi.mode || 'spread';
  if (nextMode === prevMode) return;

  // Optimistic UI
  if (dash.meta && dash.meta.forfaitInfo) dash.meta.forfaitInfo.mode = nextMode;
  renderForfaitBanner();

  try {
    const res = await saveConfigValues(state.settings, { forfait_mode: nextMode });
    applyFreshDashboard(res.dashboard);
    renderAll({ skipDetail: true });
    loadDetailAccountData();
    loadPeriodTrends();
    showToast(
      nextMode === 'spread' ? 'Rettifiche/Forfait spalmati sui 12 mesi.' : (nextMode === 'exclude' ? 'Rettifiche/Forfait esclusi da savings rate e analisi.' : 'Rettifiche/Forfait mostrati reali.'),
      'success'
    );
  } catch (err) {
    if (state.dashboard && state.dashboard.meta && state.dashboard.meta.forfaitInfo) {
      state.dashboard.meta.forfaitInfo.mode = prevMode;
    }
    renderForfaitBanner();
    showToast(err.message, 'error');
  }
}

function renderForfaitBanner() {
  const dash = state.dashboard;
  const el = document.getElementById('forfaitBannerEl');
  if (!dash || !el) return;
  const fi = (dash.meta && dash.meta.forfaitInfo) || { mode: 'spread', count: 0, totalAmount50: 0, totalAmount100: 0, items: [] };
  const amt = state.ui.shareMode === '100' ? (fi.totalAmount100 || 0) : (fi.totalAmount50 || 0);
  const mode = fi.mode || 'spread';
  const manualSet = new Set((dash.config && Array.isArray(dash.config.forfait_tx_ids)) ? dash.config.forfait_tx_ids : []);
  const items = Array.isArray(fi.items) ? fi.items : [];
  const itemsHtml = items.length > 0
    ? `
      <details class="settings-details" style="width:100%;margin-top:8px;">
        <summary>Vedi voci isolate (${escapeHtml(String(items.length))})</summary>
        <div class="settings-details-body">
          <div class="tx-list">
            ${items.map((it) => {
              const val = state.ui.shareMode === '100' ? it.amount100 : it.amount50;
              const isMan = manualSet.has(it.id);
              return `
                <div class="tx-row">
                  <div class="tx-main">
                    <div class="tx-desc">${escapeHtml(it.desc)}</div>
                    <div class="tx-meta">
                      <span class="mono">${escapeHtml(formatDateIT(it.date))}</span>
                      <span class="badge">${escapeHtml(it.account)}</span>
                      <span class="badge">${escapeHtml(it.category)}</span>
                      <span class="badge ${isMan ? 'manuale' : 'ai'}">${isMan ? 'Manuale' : 'Auto 31/12'}</span>
                    </div>
                  </div>
                  <div style="display:flex;align-items:center;gap:6px;">
                    <span class="tx-amt neg">${moneySpan(-val)}</span>
                    ${isMan ? `<button type="button" class="btn btn-secondary btn-sm" data-unflag-forfait="${escapeHtml(it.id)}" title="Rimuovi da forfait">✕</button>` : ''}
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          <p class="helper-text" style="margin-top:8px;">Puoi etichettare qualsiasi altra spesa cliccando <strong>Forfait</strong> nella lista <strong>Movimenti</strong> in Analisi Spese.</p>
        </div>
      </details>
    `
    : '<p class="helper-text" style="margin-top:6px;">Nessun forfait 31/12 rilevato automaticamente. Puoi marcare qualsiasi spesa cliccando <strong>Forfait</strong> nella lista <strong>Movimenti</strong> in Analisi Spese.</p>';

  el.style.display = 'flex';
  el.innerHTML = `
    <div style="width:100%;display:flex;align-items:center;justify-content:space-between;gap:8px;flex-wrap:wrap;">
      <div>
        <strong>Rettifiche / Forfait (${escapeHtml(String(fi.count || 0))})</strong>${fi.count > 0 ? `: ${moneySpan(amt)}` : ''}
        <div class="helper-text">${mode === 'spread' ? 'Default: spalmati su 12 mesi per categoria' : (mode === 'exclude' ? 'Esclusi da savings rate, medie e grafici' : 'Conteggiati reali nella data originale')}</div>
      </div>
      <div class="segmented compact" role="group" aria-label="Gestione forfait e rettifiche">
        <button type="button" class="${mode === 'spread' ? 'active' : ''}" data-forfait-mode="spread">Spalma 12M</button>
        <button type="button" class="${mode === 'exclude' ? 'active' : ''}" data-forfait-mode="exclude">Escludi</button>
        <button type="button" class="${mode === 'raw' ? 'active' : ''}" data-forfait-mode="raw">Reale</button>
      </div>
    </div>
    ${itemsHtml}
  `;
}

function renderAiCoachSection() {
  const dash = state.dashboard;
  if (!dash) return;
  const rawCoachTab = state.ui.coachTab;
  const coachTab = rawCoachTab === 'chat' ? 'chat' : (rawCoachTab === 'monthly' ? 'monthly' : 'weekly');
  document.getElementById('coachWeeklyTabBtn')?.classList.toggle('active', coachTab === 'weekly');
  document.getElementById('coachMonthlyTabBtn')?.classList.toggle('active', coachTab === 'monthly');
  document.getElementById('coachChatTabBtn')?.classList.toggle('active', coachTab === 'chat');
  const coachBox = document.getElementById('aiCoachBox');
  const chatBox = document.getElementById('aiChatBox');
  if (coachBox) coachBox.style.display = coachTab === 'chat' ? 'none' : 'block';
  if (chatBox) chatBox.style.display = coachTab === 'chat' ? 'flex' : 'none';

  const allReports = dash.reports || [];
  const filteredReports = allReports.filter((r) => (
    coachTab === 'monthly' ? r.tipoReport === 'mensile' : r.tipoReport !== 'mensile'
  ));
  if (coachBox && coachTab !== 'chat') {
    if (filteredReports.length === 0) {
      if (coachTab === 'monthly') {
        coachBox.innerHTML = `<div class="empty-state">Nessun report mensile ancora generato.<div style="margin-top:10px;"><button id="emptyGenMonthlyBtn" class="btn btn-primary btn-sm" type="button">Genera Report Mensile ora</button></div></div>`;
      } else {
        coachBox.innerHTML = '<div class="empty-state">Nessun report settimanale ancora generato. Apri <strong>Impostazioni → Sync</strong> per generarlo.</div>';
      }
    } else {
      const idxKey = coachTab === 'monthly' ? 'reportIndexMonthly' : 'reportIndexWeekly';
      state[idxKey] = Math.max(0, Math.min(filteredReports.length - 1, state[idxKey] || 0));
      const rep = filteredReports[state[idxKey]];
      const titleTxt = coachTab === 'monthly' ? 'Gemini AI Coach · Mensile' : 'Gemini AI Coach · Settimanale';
      const alertNotes = (rep.alertAi && rep.alertAi.length > 0)
        ? `<div class="helper-text" style="margin-top:8px;"><strong>Note trend:</strong> ${rep.alertAi.map((x) => escapeHtml(x)).join(' · ')}</div>`
        : '';
      coachBox.innerHTML = `
        <div class="ai-coach-head">
          <div>
            <strong style="font-size:13px;">${titleTxt}</strong>
            <div class="ai-coach-date">${escapeHtml(formatDateIT(rep.periodoDa))} → ${escapeHtml(formatDateIT(rep.periodoA))}</div>
          </div>
          <div class="ai-nav-btns">
            <button id="prevReportBtn" class="btn btn-secondary btn-sm" type="button" data-report-dir="prev" data-report-key="${idxKey}" ${state[idxKey] >= filteredReports.length - 1 ? 'disabled' : ''}>←</button>
            <button id="nextReportBtn" class="btn btn-secondary btn-sm" type="button" data-report-dir="next" data-report-key="${idxKey}" ${state[idxKey] <= 0 ? 'disabled' : ''}>→</button>
          </div>
        </div>
        <p class="ai-summary">${escapeHtml(rep.riepilogo)}</p>
        ${rep.consigli && rep.consigli.length > 0 ? `<ul class="ai-tips">${rep.consigli.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>` : ''}
        ${alertNotes}
      `;
    }
  }
  if (coachTab === 'chat') {
    renderAiChatMessages();
  }
}

function renderAnalisiKpisAndAlerts() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;

  const budget = getActiveBudgetObj();

  const pLbl = document.getElementById('analisiPeriodLabel');
  if (pLbl) {
    pLbl.textContent = `Dal ${formatDateIT(view.startDate)} al ${formatDateIT(view.endDate)} (${activeModeShortLabel()})`;
  }

  const isCouple = state.ui.shareMode === '100';
  const srVal = view.kpis.savingsRate;
  const srOrd = Number.isFinite(view.kpis.ordinarySavingsRate) ? view.kpis.ordinarySavingsRate : srVal;
  const invRate = Number.isFinite(view.kpis.investmentRate) ? view.kpis.investmentRate : 0;
  const srLabel = isCouple ? 'Savings Rate (Coppia)' : 'Savings Rate';
  const srNote = isCouple
    ? `Ordinario: <strong>${escapeHtml(formatPct(srOrd, { decimals: 0 }))}</strong> · Partner ${moneySpan(view.kpis.partnerIncome || 0)}`
    : `Ordinario: <strong title="Senza 13ª/14ª ed extra">${escapeHtml(formatPct(srOrd, { decimals: 0 }))}</strong> · Investito: <strong style="color:var(--pac);" title="Quota entrate versata sul Conto Titoli">${escapeHtml(formatPct(invRate, { decimals: 0 }))}</strong>`;

  // KPI 1: Ritmo mese corrente + Stima realistica di fine mese
  let paceTitle = 'Ritmo Mese Corrente';
  let paceValueHtml = moneySpan(view.kpis.avgMonthlyExpenses);
  let paceNoteHtml = 'Media mensile spese nel periodo';
  let paceStatusCls = '';
  let paceColor = 'var(--text)';
  if (budget && Array.isArray(budget.items) && budget.items.length > 0) {
    const overallStatus = budget.overallPct >= 100
      ? 'over'
      : (budget.overallPct >= Math.min(99, budget.pacePct + 15) ? 'warn' : 'ok');
    paceStatusCls = overallStatus === 'over' ? ' kpi-status-over' : (overallStatus === 'warn' ? ' kpi-status-warn' : '');
    paceColor = overallStatus === 'over' ? 'var(--danger)' : (overallStatus === 'warn' ? 'var(--warn)' : 'var(--contanti)');
    const overCats = budget.items.filter((x) => x.status === 'over').length;
    paceTitle = overCats > 0 ? `Mese Corrente · ${overCats} over` : 'Ritmo Mese Corrente';
    paceValueHtml = `${escapeHtml(formatPct(budget.overallPct, { decimals: 0 }))} <span style="font-size:12px;font-weight:500;color:var(--text-secondary);">vs ${escapeHtml(formatPct(budget.pacePct, { decimals: 0 }))}</span>`;
    const fc = budget.forecast;
    if (fc && fc.projectedMonthEnd > 0 && budget.daysRemaining > 0) {
      const fcClr = fc.projectedStatus === 'over' ? 'var(--danger)' : (fc.projectedStatus === 'warn' ? 'var(--warn)' : 'var(--contanti)');
      paceNoteHtml = `Stima fine mese: <strong style="color:${fcClr};">${moneySpan(fc.projectedMonthEnd, { compact: true })}</strong> · ${moneySpan(budget.dailyRecommended, { compact: true })}/g`;
    } else {
      paceNoteHtml = budget.remaining >= 0
        ? `Residuo ${moneySpan(budget.remaining)} (${moneySpan(budget.dailyRecommended)}/g)`
        : `Sforamento ${moneySpan(budget.remaining, { signed: true })} sul budget`;
    }
  }

  const essRunway = Number(view.kpis.essentialRunwayMonths) || 0;
  const runwayNoteHtml = essRunway > 0
    ? `Media: ${moneySpan(view.kpis.avgMonthlyExpenses, { compact: true })}/m · Solo fisse: <strong>${escapeHtml(essRunway.toFixed(1).replace('.', ','))}m</strong>`
    : `Media: ${moneySpan(view.kpis.avgMonthlyExpenses)}/mese`;

  const mSpan = Math.max(1, Number(view.monthsSpan) || 1);
  const cbPeriod = view.coupleBalance || {};
  const userAvgM = round2((Number(cbPeriod.userTotal) || 0) / mSpan);
  const partnerAvgM = round2((Number(cbPeriod.partnerTotal) || 0) / mSpan);
  const kpi4Html = isCouple
    ? `
      <div class="kpi-tile">
        <div class="kpi-label">Versato medio / mese</div>
        <div class="kpi-value" style="color:var(--revolut);">${moneySpan(view.kpis.avgMonthlyIncome)}</div>
        <div class="kpi-note">Tu: ${moneySpan(userAvgM, { compact: true })}/m · Partner: ${moneySpan(partnerAvgM, { compact: true })}/m</div>
      </div>
    `
    : `
      <div class="kpi-tile">
        <div class="kpi-label">Stipendio base · Extra ${escapeHtml(dash.meta.latestYear)}</div>
        <div class="kpi-value" style="color:var(--bbva);">${moneySpan(view.kpis.baseMonthlySalary)}</div>
        <div class="kpi-note">Extra anno: <strong style="color:var(--pac);">${moneySpan(view.kpis.extraAnnual)}</strong> (13ª/14ª ${moneySpan(view.kpis.extraAnnual13_14)})</div>
      </div>
    `;

  const kpiGrid = document.getElementById('kpiGrid');
  if (kpiGrid) {
    kpiGrid.innerHTML = `
      <div class="kpi-tile${paceStatusCls}">
        <div class="kpi-label">${escapeHtml(paceTitle)}</div>
        <div class="kpi-value" style="color:${paceColor};">${paceValueHtml}</div>
        <div class="kpi-note">${paceNoteHtml}</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">${escapeHtml(srLabel)}</div>
        <div class="kpi-value" style="color:${srVal >= 0 ? 'var(--contanti)' : 'var(--danger)'};">${escapeHtml(formatPct(srVal))}</div>
        <div class="kpi-note">${srNote}</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Autonomia / Runway</div>
        <div class="kpi-value" style="color:var(--revolut);">${escapeHtml(view.kpis.runwayMonths.toFixed(1).replace('.', ','))} mesi</div>
        <div class="kpi-note">${runwayNoteHtml}</div>
      </div>
      ${kpi4Html}
    `;
  }

  renderAssetAllocationCard();
  renderCurrentMonthBudgetCard();
  renderNetWorthHistoryCard();
  renderCoupleBalanceCard();
  renderForfaitBanner();

  // ALLARMI MESE CORRENTE: strettamente MAX 5 (basati sul Budget Ibrido del mese calendario)
  const monthlyAlerts = (budget && Array.isArray(budget.monthlyAlerts))
    ? budget.monthlyAlerts.slice(0, 5)
    : ((budget && Array.isArray(budget.items))
      ? budget.items
          .filter((it) => it.status === 'over' || it.status === 'warn')
          .slice(0, 5)
          .map((it) => ({
            category: it.category,
            severity: it.status === 'over' ? 'high' : 'medium',
            message: `${it.category}: ${formatEur(it.spent)} / ${formatEur(it.budget)} (${Math.round(it.pct)}%)`,
          }))
      : []);

  const highCount = monthlyAlerts.filter((a) => a.severity === 'high').length;
  const totalAlertCount = monthlyAlerts.length;

  const basisBadge = document.getElementById('alertsBasisBadge');
  if (basisBadge) {
    basisBadge.textContent = (budget && budget.basisLabel) ? `Base: ${budget.basisLabel}` : '';
  }

  const anomCard = document.getElementById('anomaliesCard');
  const anomPill = document.getElementById('anomaliesCountPill');
  const anomSub = document.getElementById('anomaliesSubtitle');
  if (anomCard) {
    anomCard.classList.toggle('has-high', highCount > 0);
    anomCard.classList.toggle('has-warn', highCount === 0 && totalAlertCount > 0);
  }
  if (anomPill) {
    if (highCount > 0) {
      anomPill.className = 'anomaly-pill high';
      anomPill.textContent = `${totalAlertCount} ${totalAlertCount === 1 ? 'allarme' : 'allarmi'}`;
    } else if (totalAlertCount > 0) {
      anomPill.className = 'anomaly-pill warn';
      anomPill.textContent = `${totalAlertCount} ${totalAlertCount === 1 ? 'avviso' : 'avvisi'}`;
    } else {
      anomPill.className = 'anomaly-pill ok';
      anomPill.textContent = 'Nella media ✓';
    }
  }
  if (anomSub) {
    anomSub.textContent = totalAlertCount > 0
      ? 'Mese corrente: tocca un allarme per vedere i movimenti della categoria'
      : 'Nessuno sforamento sui budget mensili · modifica le soglie con il pulsante Budget';
  }

  const alertsEl = document.getElementById('alertsContainer');
  if (alertsEl) {
    if (monthlyAlerts.length === 0) {
      alertsEl.innerHTML = '<div class="alert-ok">Tutto sotto controllo nel mese corrente rispetto ai budget mensili.</div>';
    } else {
      alertsEl.innerHTML = `<div class="alert-list">${monthlyAlerts.map((a) => `
        <div class="alert-item ${a.severity === 'high' ? 'high' : ''} clickable-alert" role="button" tabindex="0" data-jump-alert-cat="${escapeHtml(a.category)}">
          <span aria-hidden="true">${a.severity === 'high' ? '🚨' : '⚠️'}</span>
          <span>${escapeHtml(a.message)}</span>
          <span class="alert-item-action">Vedi →</span>
        </div>
      `).join('')}</div>`;
    }
  }

  renderPeriodTrendsBox();
}

function renderAnalisiView({ skipDetail = false } = {}) {
  renderAnalisiKpisAndAlerts();
  renderAiCoachSection();
  if (!skipDetail) {
    renderDetailSection();
  }
}

function populateCashCategorySelect() {
  const outCats = activeOutCategories();
  const sel = document.getElementById('cashCategory');
  if (sel) {
    const prev = sel.value;
    const list = state.cashDirection === 'Entrata' ? CATEGORIES_IN : outCats;
    sel.innerHTML = list.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
    if (prev && list.includes(prev)) sel.value = prev;
  }
  const reconSel = document.getElementById('reconcileCashCategory');
  if (reconSel) {
    const prev = reconSel.value || 'Altro';
    reconSel.innerHTML = outCats.map((c) =>
      `<option value="${escapeHtml(c)}" ${c === prev ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
  }
}

function recurrenceLabel(ric) {
  const r = String(ric || 'singola').toLowerCase();
  if (r === 'mensile') return 'Mensile';
  if (r === 'bimestrale') return 'Bimestrale';
  if (r === 'annuale') return 'Annuale';
  return 'Singola';
}

function resetCashForm() {
  const editEl = document.getElementById('cashEditId');
  if (editEl) editEl.value = '';
  const amtEl = document.getElementById('cashAmount');
  if (amtEl) amtEl.value = '';
  const noteEl = document.getElementById('cashNote');
  if (noteEl) noteEl.value = '';
  const dateEl = document.getElementById('cashDate');
  if (dateEl) dateEl.value = todayIso();
  const submitBtn = document.getElementById('cashSubmitBtn');
  if (submitBtn) submitBtn.textContent = 'Aggiungi movimento contanti';
  const cancelBtn = document.getElementById('cashCancelEditBtn');
  if (cancelBtn) cancelBtn.style.display = 'none';
}

function renderCashSection() {
  const dash = state.dashboard;
  if (!dash) return;

  const pill = document.getElementById('cashBalancePill');
  if (pill) pill.innerHTML = `Saldo: ${moneySpan(dash.silosBase.contanti)}`;

  document.getElementById('cashDirOutBtn')?.classList.toggle('active', state.cashDirection === 'Uscita');
  document.getElementById('cashDirInBtn')?.classList.toggle('active', state.cashDirection === 'Entrata');
  populateCashCategorySelect();

  const dateInput = document.getElementById('cashDate');
  if (dateInput && !dateInput.value) dateInput.value = todayIso();

  const cashList = document.getElementById('recentCashList');
  if (cashList) {
    if (!state.recentCashItems || state.recentCashItems.length === 0) {
      cashList.innerHTML = '<div class="empty-state">Nessun movimento contanti registrato.</div>';
    } else {
      cashList.innerHTML = state.recentCashItems.map((t) => `
        <div class="tx-row stacked">
          <div class="review-row-top">
            <div class="tx-main">
              <div class="tx-desc">${escapeHtml(t.Descrizione)}</div>
              <div class="tx-meta">
                <span class="mono">${escapeHtml(formatDateIT(t.Data))}</span>
                <span class="badge">${escapeHtml(t.Categoria)}</span>
              </div>
            </div>
            <div class="tx-amt ${t.Importo_Netto >= 0 ? 'pos' : 'neg'}">${moneySpan(t.Importo_Netto, { signed: true })}</div>
          </div>
          <div class="cash-tx-actions">
            <button class="btn btn-secondary btn-sm" type="button" data-edit-cash="${escapeHtml(t.ID_Hash)}">Mod</button>
            <button class="btn btn-danger btn-sm" type="button" data-del-cash="${escapeHtml(t.ID_Hash)}" aria-label="Elimina movimento contanti">✕</button>
          </div>
        </div>
      `).join('');
    }
  }
}

function renderFutureExpensesSection() {
  const dash = state.dashboard;
  if (!dash) return;

  // Sub-tabs Spese Future
  const allFuture = dash.futureExpenses || [];
  const confirmed = allFuture.filter((e) => e.attiva !== false && e.stato !== 'Avvenuta' && e.stato !== 'Scartata')
    .sort((a, b) => (a.dataPrevista < b.dataPrevista ? -1 : (a.dataPrevista > b.dataPrevista ? 1 : 0)));
  const verified = allFuture.filter((e) => e.attiva === false || e.stato === 'Avvenuta')
    .sort((a, b) => (b.dataPrevista < a.dataPrevista ? -1 : (b.dataPrevista > a.dataPrevista ? 1 : 0)));
  const predicted = dash.predictedFutureExpenses || [];

  const subTab = ['predicted', 'verified'].includes(state.ui.futureSubTab) ? state.ui.futureSubTab : 'confirmed';
  const btnConf = document.getElementById('futureTabConfirmedBtn');
  const btnPred = document.getElementById('futureTabPredictedBtn');
  const btnVer = document.getElementById('futureTabVerifiedBtn');
  if (btnConf) { btnConf.textContent = `Confermate (${confirmed.length})`; btnConf.classList.toggle('active', subTab === 'confirmed'); }
  if (btnPred) { btnPred.textContent = `Stime da confermare (${predicted.length})`; btnPred.classList.toggle('active', subTab === 'predicted'); }
  if (btnVer) { btnVer.textContent = `Storico verificate (${verified.length})`; btnVer.classList.toggle('active', subTab === 'verified'); }

  const fList = document.getElementById('futureExpensesList');
  if (!fList) return;

  if (subTab === 'predicted') {
    if (predicted.length === 0) {
      fList.innerHTML = '<div class="empty-state">Nessuna nuova spesa ricorrente stimata dallo storico.</div>';
      return;
    }
    fList.innerHTML = predicted.map((p) => {
      const amt = state.ui.shareMode === '50' ? p.medianAmount50 : p.medianAmount100;
      if (p.isCategoryEstimate) {
        const dotColor = getCategoryColor(p.category || p.titolo);
        const merchHint = Array.isArray(p.topMerchants) && p.topMerchants.length > 0
          ? `<span>es. ${escapeHtml(p.topMerchants.join(', '))}</span>`
          : '';
        return `
          <div class="tx-row stacked">
            <div class="review-row-top">
              <div class="tx-main">
                <div class="tx-desc" style="display:flex;align-items:center;gap:6px;">
                  <span class="dot" style="background:${escapeHtml(dotColor)};"></span>
                  <span>${escapeHtml(p.titolo)}</span>
                </div>
                <div class="tx-meta">
                  <span class="badge ai">Stima mensile categoria</span>
                  <span class="mono">Prossimo: ${escapeHtml(formatDateIT(p.nextDate))}</span>
                  <span>in ${escapeHtml(String(p.monthsCount))}/${escapeHtml(String(p.windowMonths || 6))} mesi · ${escapeHtml(String(p.count))} mov.</span>
                  ${merchHint}
                </div>
              </div>
              <div class="tx-amt neg">${moneySpan(amt)}<small style="display:block;font-size:10px;color:var(--text-muted);font-weight:400;">/mese</small></div>
            </div>
            <div class="btn-row">
              <button class="btn btn-primary btn-sm" type="button" data-confirm-pred="${escapeHtml(p.patternKey)}">Conferma budget</button>
              <button class="btn btn-secondary btn-sm" type="button" data-dismiss-pred="${escapeHtml(p.patternKey)}">Scarta</button>
            </div>
          </div>
        `;
      }
      return `
        <div class="tx-row stacked">
          <div class="review-row-top">
            <div class="tx-main">
              <div class="tx-desc">${escapeHtml(p.titolo)}</div>
              <div class="tx-meta">
                <span class="mono">Prossima: ${escapeHtml(formatDateIT(p.nextDate))}</span>
                <span class="badge annuale">${escapeHtml(recurrenceLabel(p.ricorrenza))}</span>
                <span class="badge">${escapeHtml(p.account)}</span>
                <span class="badge ai">${escapeHtml(p.category)}</span>
                <span>(${escapeHtml(String(p.count))} mov. in ${escapeHtml(String(p.monthsCount))} mesi)</span>
              </div>
            </div>
            <div class="tx-amt neg">${moneySpan(amt)}</div>
          </div>
          <div class="btn-row">
            <button class="btn btn-primary btn-sm" type="button" data-confirm-pred="${escapeHtml(p.patternKey)}">Conferma</button>
            <button class="btn btn-secondary btn-sm" type="button" data-dismiss-pred="${escapeHtml(p.patternKey)}">Scarta</button>
          </div>
        </div>
      `;
    }).join('');
    return;
  }

  const targetList = subTab === 'verified' ? verified : confirmed;
  if (targetList.length === 0) {
    fList.innerHTML = `<div class="empty-state">${subTab === 'verified' ? 'Nessuna spesa verificata nello storico.' : 'Nessuna spesa futura confermata.'}</div>`;
    return;
  }

  const editIdEl = document.getElementById('futureEditId');
  const scopeEl = document.getElementById('futureScope');
  if (scopeEl && (!editIdEl || !editIdEl.value) && document.activeElement !== scopeEl) {
    scopeEl.value = isCoupleMode() ? 'couple' : 'personal';
  }

  fList.innerHTML = targetList.map((e) => {
    const autoBadge = e.origine === 'Stima_Categoria' ? '<span class="badge ai">Budget categoria</span>' : (e.origine === 'Stima_Auto' ? '<span class="badge ai">Stima auto</span>' : '');
    const stateBadge = e.stato === 'Avvenuta' ? '<span class="badge manuale">Avvenuta</span>' : '';
    const isCoupleExp = String(e.contoPrevisto || e.conto || '').trim() === 'Revolut';
    const scopeBadge = isCoupleExp
      ? '<span class="badge" style="background:rgba(168,85,247,0.16);color:#c084fc;border:1px solid rgba(168,85,247,0.38);">Coppia · Revolut</span>'
      : '<span class="badge" style="background:rgba(56,189,248,0.12);color:#38bdf8;border:1px solid rgba(56,189,248,0.3);">Personale</span>';
    return `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-desc">${escapeHtml(e.titolo)}</div>
          <div class="tx-meta">
            <span class="mono">${escapeHtml(formatDateIT(e.dataPrevista))}</span>
            <span class="badge ${e.ricorrenza !== 'singola' ? 'annuale' : ''}">${escapeHtml(recurrenceLabel(e.ricorrenza))}</span>
            ${scopeBadge}${autoBadge}${stateBadge}
            ${e.note ? `<span>${escapeHtml(e.note)}</span>` : ''}
          </div>
        </div>
        <div style="display:flex;align-items:center;gap:6px;">
          <span class="tx-amt neg">${moneySpan(e.importo)}</span>
          ${subTab === 'confirmed' ? `<button class="btn btn-secondary btn-sm" type="button" data-edit-future="${escapeHtml(e.id)}" aria-label="Modifica ${escapeHtml(e.titolo)}">Mod</button>` : ''}
          <button class="btn btn-danger btn-sm" type="button" data-del-future="${escapeHtml(e.id)}" aria-label="Elimina ${escapeHtml(e.titolo)}">✕</button>
        </div>
      </div>
    `;
  }).join('');
}

function renderContantiView() {
  if (state.ui.activeTab === 'prospetto') {
    renderFutureExpensesSection();
  } else if (state.ui.activeTab === 'contanti') {
    renderCashSection();
  } else {
    renderCashSection();
    renderFutureExpensesSection();
  }
}

function renderAiProgressBar() {
  const dash = state.dashboard;
  if (!dash) return;
  const prog = dash.meta.categorizationProgress || {
    totalExpenses: 0,
    categorizedExpenses: 0,
    pendingAI: dash.meta.pendingAICount || 0,
    pct: 100,
  };
  const pct = Math.max(0, Math.min(100, Number(prog.pct) || 0));
  const lbl = document.getElementById('aiProgressLabel');
  const pctEl = document.getElementById('aiProgressPct');
  const fill = document.getElementById('aiProgressFill');
  if (lbl) {
    lbl.textContent = prog.pendingAI === 0
      ? `Categorizzazione completata ✓ (${prog.categorizedExpenses}/${prog.totalExpenses} uscite)`
      : `Categorizzazione: ${prog.categorizedExpenses}/${prog.totalExpenses} uscite · ${prog.pendingAI} in attesa AI`;
  }
  if (pctEl) pctEl.textContent = `${pct}%`;
  if (fill) {
    fill.style.width = `${pct}%`;
    fill.classList.toggle('done', prog.pendingAI === 0);
  }
}

function renderCategoryProposals() {
  const box = document.getElementById('categoryProposalsBox');
  if (!box) return;
  const proposals = (state.dashboard && state.dashboard.categoryProposals) || [];
  if (proposals.length === 0) {
    box.style.display = 'none';
    box.innerHTML = '';
    return;
  }
  box.style.display = 'block';
  box.innerHTML = `
    <div class="card-header">
      <div>
        <h2 class="card-title">Proposte Nuove Categorie AI (${proposals.length})</h2>
        <p class="card-subtitle">Approva per creare la categoria personalizzata e riassignare i movimenti</p>
      </div>
    </div>
    <div class="tx-list">
      ${proposals.map((p) => `
        <div class="proposal-item">
          <div style="flex:1;min-width:200px;">
            <strong style="font-size:13px;">${escapeHtml(p.nome)}</strong>
            <p class="helper-text" style="margin-top:2px;">${escapeHtml(p.motivo || '')}</p>
            ${p.esempi && p.esempi.length ? `<div class="tx-meta" style="margin-top:5px;">${p.esempi.map((ex) => `<span class="badge">${escapeHtml(ex)}</span>`).join('')}</div>` : ''}
          </div>
          <div class="btn-row">
            <button class="btn btn-primary btn-sm" type="button" data-prop-approve="${escapeHtml(p.id)}">Approva</button>
            <button class="btn btn-secondary btn-sm" type="button" data-prop-reject="${escapeHtml(p.id)}">Rifiuta</button>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderSyncStatsBox(stats, targetEl) {
  if (!targetEl) return;
  if (!stats) {
    targetEl.innerHTML = '';
    return;
  }
  const warns = (stats.warnings || []).map((w) => `<div class="alert-item" style="margin-top:10px;margin-bottom:0;"><span>ℹ️</span><span>${escapeHtml(w)}</span></div>`).join('');
  const trInfo = stats.trNonDepositSkipped > 0
    ? ` · Righe TR trading/interessi ignorate: <strong>${escapeHtml(String(stats.trNonDepositSkipped))}</strong>`
    : '';
  const futInfo = (stats.futureVerified || stats.futureRemoved)
    ? ` · Spese future verificate: <strong>${escapeHtml(String(stats.futureVerified || 0))}</strong>, rimosse: <strong>${escapeHtml(String(stats.futureRemoved || 0))}</strong>`
    : '';
  targetEl.innerHTML = `
    <div class="sync-stats-grid">
      <div class="sync-stat"><span>File</span><strong>${escapeHtml(String(stats.filesProcessed || 0))}</strong></div>
      <div class="sync-stat"><span>Nuovi</span><strong>${escapeHtml(String(stats.imported || 0))}</strong></div>
      <div class="sync-stat"><span>Annullati scartati</span><strong>${escapeHtml(String(stats.cancelledSkipped || 0))}</strong></div>
      <div class="sync-stat"><span>Cat. AI</span><strong>${escapeHtml(String(stats.categorizedByAI || 0))}</strong></div>
    </div>
    <p class="helper-text" style="margin-top:8px;">
      Duplicati saltati: <strong>${escapeHtml(String(stats.duplicatesSkipped || 0))}</strong> ·
      In attesa AI: <strong>${escapeHtml(String(stats.pendingAI || 0))}</strong> ·
      Report AI: <strong>${stats.reportGenerated ? 'Generato' : 'No'}</strong>${trInfo}${futInfo}
    </p>
    ${warns}
  `;
}

function openRulesManagerModal() {
  state.editingCategoryName = '';
  renderRulesManagerModal();
  document.getElementById('rulesManagerModal')?.classList.add('open');
}

function renderRulesManagerModal() {
  const dash = state.dashboard;
  if (!dash) return;
  const rules = dash.rules || [];
  const allCats = activeAllCategories();
  const outCats = activeOutCategories();
  const tab = state.ui.rulesModalTab === 'categories' ? 'categories' : 'rules';

  document.getElementById('rulesMgrTabRulesBtn')?.classList.toggle('active', tab === 'rules');
  document.getElementById('rulesMgrTabCatsBtn')?.classList.toggle('active', tab === 'categories');
  const rulesPanel = document.getElementById('rulesTabPanel');
  const catsPanel = document.getElementById('categoriesTabPanel');
  if (rulesPanel) rulesPanel.style.display = tab === 'rules' ? '' : 'none';
  if (catsPanel) catsPanel.style.display = tab === 'categories' ? '' : 'none';

  const catSel = document.getElementById('ruleMgrCategory');
  if (catSel) {
    const prev = catSel.value || 'Altro';
    catSel.innerHTML = allCats.map((c) =>
      `<option value="${escapeHtml(c)}" ${c === prev ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
  }

  const filter = state.ruleMgrFilter === 'all' ? 'all' : 'mine';
  document.getElementById('ruleFilterMineBtn')?.classList.toggle('active', filter === 'mine');
  document.getElementById('ruleFilterAllBtn')?.classList.toggle('active', filter === 'all');

  const mineCount = rules.filter((r) => r.origine !== 'Default').length;
  const btnMine = document.getElementById('ruleFilterMineBtn');
  const btnAll = document.getElementById('ruleFilterAllBtn');
  if (btnMine) btnMine.textContent = `Solo mie (${mineCount})`;
  if (btnAll) btnAll.textContent = `Tutte (${rules.length})`;

  const q = String(state.ruleMgrSearch || '').trim().toLowerCase();
  const visible = rules.filter((r) => {
    if (filter === 'mine' && r.origine === 'Default') return false;
    if (!q) return true;
    return String(r.pattern || '').toLowerCase().includes(q) || String(r.categoria || '').toLowerCase().includes(q);
  });

  const listEl = document.getElementById('rulesManagerList');
  if (listEl) {
    if (visible.length === 0) {
      listEl.innerHTML = `<div class="empty-state">${filter === 'mine' && !q ? 'Nessuna regola personalizzata salvata.' : 'Nessuna regola trovata.'}</div>`;
    } else {
      listEl.innerHTML = visible.map((r) => `
        <div class="rule-item">
          <div class="rule-item-main">
            <div class="rule-pattern" title="${escapeHtml(r.pattern)}">${escapeHtml(r.pattern)}</div>
            <div class="rule-meta">
              <span class="badge ai">${escapeHtml(r.categoria)}</span>
              <span class="badge ${r.origine === 'Default' ? '' : 'manuale'}">${escapeHtml(r.origine || 'Manuale')}</span>
            </div>
          </div>
          <button class="btn btn-danger btn-sm" type="button" data-del-rule="${escapeHtml(r.id)}" aria-label="Elimina regola">✕</button>
        </div>
      `).join('');
    }
  }

  // Tab Categorie: rinomina / elimina QUALSIASI categoria di spesa tranne "Altro"
  const catListEl = document.getElementById('allCategoriesList');
  if (catListEl) {
    const customSet = new Set((dash.customCategories || []).map((c) => c.toLowerCase()));
    const ruleCntByCat = {};
    rules.forEach((r) => {
      const k = String(r.categoria || '').toLowerCase();
      ruleCntByCat[k] = (ruleCntByCat[k] || 0) + 1;
    });

    catListEl.innerHTML = outCats.map((name) => {
      const isAltro = name.toLowerCase() === 'altro';
      const isCustom = customSet.has(name.toLowerCase());
      const color = getCategoryColor(name);
      const rCnt = ruleCntByCat[name.toLowerCase()] || 0;
      const isEditing = state.editingCategoryName === name;

      if (isEditing) {
        return `
          <div class="cat-mgr-item editing">
            <div class="cat-mgr-edit-row">
              <input class="input input-sm" type="text" maxlength="32" data-rename-cat-input="${escapeHtml(name)}" value="${escapeHtml(name)}" aria-label="Nuovo nome per ${escapeHtml(name)}" style="flex:1;" />
              <button class="btn btn-primary btn-sm" type="button" data-save-rename-cat="${escapeHtml(name)}">Salva</button>
              <button class="btn btn-secondary btn-sm" type="button" data-cancel-rename-cat="1">✕</button>
            </div>
          </div>
        `;
      }

      const badges = `${isCustom ? '<span class="badge manuale">Custom</span>' : ''}${isAltro ? '<span class="badge">Sistema</span>' : ''}${rCnt > 0 ? `<span class="badge">${rCnt} reg.</span>` : ''}`;
      const actions = isAltro
        ? ''
        : `<button class="btn btn-secondary btn-sm" type="button" data-edit-cat="${escapeHtml(name)}" title="Rinomina categoria" aria-label="Rinomina ${escapeHtml(name)}">✎</button>
           <button class="btn btn-danger btn-sm" type="button" data-del-cat="${escapeHtml(name)}" title="Elimina categoria" aria-label="Elimina ${escapeHtml(name)}">🗑</button>`;

      return `
        <div class="cat-mgr-item">
          <div class="cat-mgr-left">
            <span class="cat-mgr-dot" style="background:${escapeHtml(color)};"></span>
            <span class="cat-mgr-name">${escapeHtml(name)}</span>
            ${badges}
          </div>
          <div class="cat-mgr-actions">${actions}</div>
        </div>
      `;
    }).join('');
  }
}

function refreshRefundSum(refundId) {
  const card = document.getElementById('refundVerificationCard');
  if (!card) return;
  const box = card.querySelector(`[data-refund-box="${refundId}"]`);
  const sumEl = card.querySelector(`[data-refund-sum="${refundId}"]`);
  const confirmBtn = box ? box.querySelector(`[data-refund-confirm="${refundId}"]`) : null;
  if (!box || !sumEl) return;
  const target = Number(box.dataset.refundTarget) || 0;
  const checked = Array.from(box.querySelectorAll(`[data-refund-cand="${refundId}"]:checked`));
  const sum = round2(checked.reduce((s, el) => s + (Number(el.dataset.candAmt) || 0), 0));
  const exact = checked.length > 0 && Math.abs(sum - target) <= 0.05;
  sumEl.className = `refund-sum-bar${exact ? ' exact' : ''}`;
  sumEl.textContent = checked.length === 0
    ? `Rimborso da ${formatEur(target)}: seleziona le spese collegate (opzionale) oppure conferma direttamente`
    : `Totale spese selezionate: ${formatEur(sum)} vs rimborso ${formatEur(target)}${exact ? ' ✓ Match esatto' : (sum > target ? ' (rimborso parziale)' : '')}`;
  if (confirmBtn) {
    confirmBtn.textContent = checked.length > 0 ? 'Conferma e collega spesa' : 'Conferma rimborso';
  }
}

async function handleRefundAction(refundId, status, expenseIds = [], btn = null) {
  const dash = state.dashboard;
  if (!dash) return;
  const prevRm = dash.refundMatching ? JSON.parse(JSON.stringify(dash.refundMatching)) : null;

  // Optimistic UI: immediately move refund item out of pending/verified/ignored
  if (dash.refundMatching) {
    const rm = dash.refundMatching;
    const all = [...(rm.pending || []), ...(rm.verified || []), ...(rm.ignored || [])];
    const item = all.find((x) => x.refundId === refundId);
    if (item) {
      rm.pending = (rm.pending || []).filter((x) => x.refundId !== refundId);
      rm.verified = (rm.verified || []).filter((x) => x.refundId !== refundId);
      rm.ignored = (rm.ignored || []).filter((x) => x.refundId !== refundId);
      if (status === 'verified') rm.verified.unshift({ ...item, autoVerified: false, expenses: expenseIds });
      else if (status === 'ignored') rm.ignored.unshift(item);
      else if (status === 'reset') rm.pending.unshift(item);
      if (dash.meta) dash.meta.pendingRefundCount = rm.pending.length;
      renderRefundVerificationCard();
      renderHeader();
    }
  } else if (btn) {
    btn.disabled = true;
  }

  try {
    const res = await resolveRefundMatch(state.settings, { refundId, status, expenseIds });
    applyFreshDashboard(res.dashboard);
    renderAll({ skipDetail: true });
    await loadDetailAccountData();
    showToast(
      status === 'verified'
        ? (expenseIds.length > 0 ? 'Rimborso verificato, collegato e salvato.' : 'Rimborso confermato e salvato.')
        : (status === 'ignored' ? 'Scelta salvata: movimento segnato come non rimborso.' : 'Rimborso ripristinato in attesa di verifica.'),
      'success'
    );
  } catch (err) {
    if (prevRm && state.dashboard) {
      state.dashboard.refundMatching = prevRm;
      if (state.dashboard.meta) state.dashboard.meta.pendingRefundCount = (prevRm.pending || []).length;
      renderRefundVerificationCard();
      renderHeader();
    }
    showToast(err.message, 'error');
    if (btn) btn.disabled = false;
  }
}

function getMacroDroidTemplateJson() {
  return JSON.stringify({
    action: 'ingestNotification',
    token: 'IL_TUO_APP_TOKEN',
    payload: {
      appPackage: '[not_app_package]',
      title: '[not_title]',
      text: '[notification]',
      notificationKey: '[not_key]',
    },
  }, null, 2);
}

async function runPushSimulator(dryRun, btn) {
  const dash = state.dashboard;
  const acc = document.getElementById('pushSimAccount')?.value || 'BBVA';
  const title = document.getElementById('pushSimTitle')?.value || '';
  const text = document.getElementById('pushSimText')?.value || '';
  const outEl = document.getElementById('pushSimResult');
  if (btn) btn.disabled = true;
  try {
    const res = await ingestNotification(state.settings, {
      account: acc,
      title,
      text,
      dryRun,
      timestamp: new Date().toISOString(),
      dateIso: (dash && dash.meta && dash.meta.lastDate) || todayIso(),
    });
    if (dryRun) {
      if (res.parsed) {
        const p = res.parsed;
        if (outEl) {
          outEl.innerHTML = `<strong>Anteprima:</strong> ${escapeHtml(p.Conto)} · ${escapeHtml(p.Tipo)} · <strong>${escapeHtml(formatEur(p.Importo_Netto, { signed: true }))}</strong> · «${escapeHtml(p.Descrizione)}» · Cat. <em>${escapeHtml(p.Categoria)}</em>`;
        }
      } else if (outEl) {
        outEl.textContent = `Scartata (${res.status}): ${res.message || ''}`;
      }
    } else {
      if (res.dashboard) {
        applyFreshDashboard(res.dashboard);
        renderAll({ skipDetail: true });
        loadDetailAccountData();
      }
      showToast(res.status === 'imported' ? 'Notifica simulata inserita! Controlla silos e movimenti.' : (res.message || `Stato: ${res.status}`), res.status === 'imported' ? 'success' : 'info');
    }
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    if (btn) btn.disabled = false;
  }
}

function renderRefundVerificationCard() {
  const dash = state.dashboard;
  const card = document.getElementById('refundVerificationCard');
  if (!dash || !card) return;
  const rm = dash.refundMatching || { pending: [], verified: [], ignored: [], totalExcludedEur50: 0, totalExcludedEur100: 0 };
  const pending = rm.pending || [];
  const verified = rm.verified || [];
  const ignored = rm.ignored || [];
  if (pending.length === 0 && verified.length === 0 && ignored.length === 0) {
    card.style.display = 'none';
    card.innerHTML = '';
    return;
  }
  card.style.display = 'block';
  const exclEur = state.ui.shareMode === '100' ? rm.totalExcludedEur100 : rm.totalExcludedEur50;

  const pendingHtml = pending.length === 0
    ? '<div class="alert-ok" style="margin-bottom:8px;">Nessun rimborso dubbio in attesa di conferma.</div>'
    : pending.map((r) => {
      const sugSet = new Set(r.suggestedIds || []);
      const candsHtml = (r.candidates || []).length === 0
        ? '<p class="helper-text" style="margin:0;">Nessuna spesa simile trovata negli ultimi 60 giorni. Puoi comunque confermarlo come rimborso verificato o segnarlo come non rimborso.</p>'
        : (r.candidates || []).map((c) => `
            <label class="refund-cand-row">
              <input type="checkbox" data-refund-cand="${escapeHtml(r.refundId)}" data-cand-amt="${c.remaining}" value="${escapeHtml(c.id)}"${sugSet.has(c.id) ? ' checked' : ''} />
              <div class="refund-cand-main">
                <div style="font-weight:600;color:var(--text);">${escapeHtml(c.desc)}</div>
                <div class="tx-meta">
                  <span class="mono">${escapeHtml(formatDateIT(c.date))}</span>
                  <span class="badge">${escapeHtml(c.account)}</span>
                  <span class="badge">${escapeHtml(c.category)}</span>
                  ${c.sameMerchant ? '<span class="badge refund">Esercente simile</span>' : ''}
                  ${c.exactAmount ? '<span class="badge refund-verified">Importo esatto</span>' : ''}
                </div>
              </div>
              <div class="tx-amt neg">${moneySpan(-c.remaining)}</div>
            </label>
          `).join('');
      return `
        <div class="refund-item" data-refund-box="${escapeHtml(r.refundId)}" data-refund-target="${r.amount}">
          <div class="refund-item-head">
            <div class="tx-main">
              <div class="tx-desc">${escapeHtml(r.desc)}</div>
              <div class="tx-meta">
                <span class="mono">${escapeHtml(formatDateIT(r.date))}</span>
                <span class="badge">${escapeHtml(r.account)}</span>
                <span class="badge refund">Rimborso proposto</span>
              </div>
            </div>
            <div class="tx-amt refund">${moneySpan(r.amount, { signed: true })}</div>
          </div>
          <div class="refund-candidates">${candsHtml}</div>
          <div class="refund-sum-bar" data-refund-sum="${escapeHtml(r.refundId)}"></div>
          <div class="btn-row">
            <button class="btn btn-primary btn-sm" type="button" data-refund-confirm="${escapeHtml(r.refundId)}">Conferma rimborso</button>
            <button class="btn btn-secondary btn-sm" type="button" data-refund-ignore="${escapeHtml(r.refundId)}">Non è un rimborso</button>
          </div>
        </div>
      `;
    }).join('');

  const verifiedListHtml = verified.map((v) => {
    const linkedCnt = Array.isArray(v.expenses) ? v.expenses.length : 0;
    const statusBadge = v.autoVerified
      ? 'Auto-verificato'
      : (linkedCnt > 0 ? `Verificato (${linkedCnt} spesa${linkedCnt > 1 ? 'e' : ''})` : 'Verificato (rimborso diretto)');
    return `
      <div class="tx-row">
        <div class="tx-main">
          <div class="tx-desc">${escapeHtml(v.desc)}</div>
          <div class="tx-meta">
            <span class="mono">${escapeHtml(formatDateIT(v.date))}</span>
            <span class="badge">${escapeHtml(v.account)}</span>
            <span class="badge refund-verified">${escapeHtml(statusBadge)}</span>
          </div>
        </div>
        <div class="detail-tx-right">
          <div class="tx-amt refund">${moneySpan(v.amount, { signed: true })}</div>
          ${v.autoVerified
            ? `<button class="btn btn-secondary btn-sm" type="button" data-refund-ignore="${escapeHtml(v.refundId)}" title="Segna come non rimborso">Ignora</button>`
            : `<button class="btn btn-secondary btn-sm" type="button" data-refund-reset="${escapeHtml(v.refundId)}">Ripristina</button>`}
        </div>
      </div>
    `;
  }).join('');

  const ignoredListHtml = ignored.map((ig) => `
    <div class="tx-row">
      <div class="tx-main">
        <div class="tx-desc">${escapeHtml(ig.desc)}</div>
        <div class="tx-meta">
          <span class="mono">${escapeHtml(formatDateIT(ig.date))}</span>
          <span class="badge">${escapeHtml(ig.account)}</span>
          <span class="badge">Ignorato</span>
        </div>
      </div>
      <div class="detail-tx-right">
        <div class="tx-amt refund">${moneySpan(ig.amount, { signed: true })}</div>
        <button class="btn btn-secondary btn-sm" type="button" data-refund-reset="${escapeHtml(ig.refundId)}">Ripristina</button>
      </div>
    </div>
  `).join('');

  card.innerHTML = `
    <div class="card-header">
      <div>
        <h2 class="card-title">Verifica Rimborsi (${pending.length} da verificare)</h2>
        <p class="card-subtitle">I rimborsi verificati vengono esclusi sia dalle spese sia dalle entrate (netto escluso: ${moneySpan(exclEur)})</p>
      </div>
    </div>
    <div class="tx-list">${pendingHtml}</div>
    ${(verified.length > 0 || ignored.length > 0) ? `
      <details class="settings-details" style="margin-top:12px;">
        <summary>Storico rimborsi (${verified.length} verificati · ${ignored.length} ignorati)</summary>
        <div class="settings-details-body">
          <div class="tx-list">${verifiedListHtml}${ignoredListHtml}</div>
        </div>
      </details>
    ` : ''}
  `;

  pending.forEach((r) => refreshRefundSum(r.refundId));
}

function renderPushNotificationsCard() {
  const dash = state.dashboard;
  const card = document.getElementById('pushNotificationsCard');
  if (!dash || !card) return;
  const ps = dash.pushStatus || { totalPendingCount: 0, orphanCount: 0, ambiguousCount: 0, pending: [], orphans: [], ambiguous: [], byAccount: {}, log: [] };
  const pending = ps.pending || [];
  const log = ps.log || [];
  const apiUrl = (state.settings && state.settings.apiUrl) || DEFAULT_LIVE_API_URL;
  const macroJson = getMacroDroidTemplateJson();

  const pendingHtml = pending.length === 0
    ? '<p class="helper-text" style="margin:0;">Nessun movimento push in attesa di estratto conto. Quando riceverai notifiche dalle app bancarie appariranno qui e verranno sostituite automaticamente al prossimo Sync Drive.</p>'
    : pending.map((p) => {
      const warnBadge = p.isAmbiguous
        ? '<span class="badge verifica">Match ambiguo</span>'
        : (p.isOrphan ? '<span class="badge verifica">Orfano (&gt;3gg da CSV)</span>' : '<span class="badge ai">In attesa di CSV</span>');
      return `
        <div class="tx-row">
          <div class="tx-main">
            <div class="tx-desc">${escapeHtml(p.desc)}</div>
            <div class="tx-meta">
              <span class="mono">${escapeHtml(formatDateIT(p.date))}</span>
              <span class="badge">${escapeHtml(p.account)}</span>
              <span class="badge">${escapeHtml(p.category)}</span>
              ${warnBadge}
            </div>
          </div>
          <div class="detail-tx-right">
            <div class="tx-amt ${p.amount >= 0 ? 'pos' : 'neg'}">${moneySpan(p.amount, { signed: true })}</div>
            <div style="display:flex;gap:4px;">
              <button type="button" class="btn btn-secondary btn-sm" data-push-action="promote" data-push-id="${escapeHtml(p.id)}" title="Conferma come movimento definitivo">✓</button>
              <button type="button" class="btn btn-secondary btn-sm" data-push-action="delete" data-push-id="${escapeHtml(p.id)}" title="Elimina movimento push">✕</button>
            </div>
          </div>
        </div>
      `;
    }).join('');

  const logHtml = log.length === 0
    ? '<p class="helper-text" style="margin:0;">Nessuna notifica ricevuta nel log.</p>'
    : log.slice(0, 20).map((l) => {
      const stCls = l.status === 'imported' ? 'manuale' : (l.status === 'duplicate' || l.status === 'ignored' ? '' : 'verifica');
      return `
        <div class="tx-row">
          <div class="tx-main">
            <div class="tx-desc">${escapeHtml(l.title || l.merchant || l.account || 'Notifica')}</div>
            <div class="tx-meta">
              <span class="mono">${escapeHtml(String(l.at || '').slice(0, 16).replace('T', ' '))}</span>
              ${l.account ? `<span class="badge">${escapeHtml(l.account)}</span>` : ''}
              <span class="badge ${stCls}">${escapeHtml(l.status || '')}</span>
            </div>
            <div class="helper-text" style="margin-top:2px;">${escapeHtml(l.text || l.message || '')}</div>
          </div>
          ${l.amount ? `<div class="tx-amt ${l.amount >= 0 ? 'pos' : 'neg'}">${moneySpan(l.amount, { signed: true })}</div>` : ''}
        </div>
      `;
    }).join('');

  const attBadge = (ps.orphanCount + ps.ambiguousCount) > 0
    ? `<span class="badge verifica">${ps.orphanCount + ps.ambiguousCount} da verificare</span>`
    : '';

  card.innerHTML = `
    <div class="card-header" style="margin-bottom:10px;">
      <div>
        <h3 class="card-title">Notifiche Push Android (${pending.length} in attesa di CSV) ${attBadge}</h3>
        <p class="card-subtitle">Aggiornano subito spese, budget e saldi silos · sostituite senza duplicati al Sync Drive</p>
      </div>
    </div>
    <div class="tx-list" style="margin-bottom:10px;">${pendingHtml}</div>

    <details class="settings-details">
      <summary>Simulatore Notifica (testa parser senza acquisti reali)</summary>
      <div class="settings-details-body">
        <div class="form-grid">
          <div class="field">
            <label for="pushSimAccount">App bancaria</label>
            <select id="pushSimAccount" class="select">
              <option value="BBVA">BBVA</option>
              <option value="Webank">Webank</option>
              <option value="Revolut">Revolut</option>
              <option value="PAC">Conto Titoli</option>
            </select>
          </div>
          <div class="field">
            <label for="pushSimTitle">Titolo notifica</label>
            <input id="pushSimTitle" class="input" type="text" placeholder="es. Pagamento con carta" value="Pagamento con carta" />
          </div>
          <div class="field full">
            <label for="pushSimText">Testo notifica</label>
            <input id="pushSimText" class="input" type="text" placeholder="es. Hai pagato 18,50 € presso Esselunga" value="Hai pagato 18,50 € presso Esselunga" />
          </div>
        </div>
        <div class="btn-row" style="margin-top:8px;">
          <button id="pushSimPreviewBtn" class="btn btn-secondary btn-sm" type="button">Testa parser (anteprima)</button>
          <button id="pushSimSendBtn" class="btn btn-primary btn-sm" type="button">Simula invio reale</button>
        </div>
        <div id="pushSimResult" class="helper-text" style="margin-top:8px;"></div>
      </div>
    </details>

    <details class="settings-details" style="margin-top:8px;">
      <summary>Guida Setup MacroDroid (Android)</summary>
      <div class="settings-details-body">
        <ol class="helper-text" style="margin:0 0 8px;padding-left:18px;line-height:1.55;">
          <li>Installa <strong>MacroDroid</strong> su Android e concedi <em>Accesso alle notifiche</em> (disattiva ottimizzazione batteria per MacroDroid).</li>
          <li>Crea una Macro → Trigger: <strong>Notifica ricevuta</strong> → seleziona le app <code>BBVA</code>, <code>Webank</code>, <code>Revolut</code> e l'app del tuo <code>Conto Titoli</code>.</li>
          <li>Azione: <strong>Richiesta HTTP</strong> → Metodo <code>POST</code> · Content-Type <code>application/json</code> · URL:<br/><code class="mono" style="word-break:break-all;">${escapeHtml(apiUrl)}</code></li>
          <li>Incolla il corpo JSON qui sotto sostituendo <code>IL_TUO_APP_TOKEN</code> col tuo App Token:</li>
        </ol>
        <pre class="mono" style="font-size:11px;padding:8px;border-radius:8px;background:var(--bg);border:1px solid var(--border);overflow-x:auto;margin:0 0 8px;">${escapeHtml(macroJson)}</pre>
        <button id="copyMacroJsonBtn" class="btn btn-secondary btn-sm" type="button">Copia JSON MacroDroid</button>
      </div>
    </details>

    <details class="settings-details" style="margin-top:8px;">
      <summary>Log ultime notifiche (${log.length})</summary>
      <div class="settings-details-body">
        <div class="tx-list">${logHtml}</div>
        ${log.length > 0 ? '<button id="clearPushLogBtn" class="btn btn-secondary btn-sm" type="button" style="margin-top:8px;">Svuota log</button>' : ''}
      </div>
    </details>
  `;
}

function buildReviewRowHtml(tx) {
  const isRef = tx.Tipo === 'Entrata_Rimborso' || (tx.Tipo === 'Entrata' && tx.Categoria === 'Rimborsi');
  const amtCls = isRef ? 'refund' : (tx.Importo_Netto >= 0 ? 'pos' : 'neg');
  const flagBadge = tx.Flag_Verifica === 'Verifica'
    ? '<span class="badge verifica">Verifica</span>'
    : (isRef
      ? '<span class="badge refund">Rimborso</span>'
      : (tx.Fonte_Categoria === 'AI'
        ? '<span class="badge ai">AI</span>'
        : (tx.Fonte_Categoria === 'Da_Categorizzare'
          ? '<span class="badge verifica">Da cat.</span>'
          : (tx.Fonte_Categoria === 'Manuale' ? '<span class="badge manuale">Manuale</span>' : ''))));
  const catColor = getCategoryColor(tx.Categoria);

  return `
    <div class="tx-row stacked">
      <div class="review-row-top">
        <div class="tx-main">
          <div class="tx-desc">${escapeHtml(tx.Descrizione)}</div>
          <div class="tx-meta">
            <span class="mono">${escapeHtml(formatDateIT(tx.Data))}</span>
            <span class="badge">${escapeHtml(tx.Conto)}</span>
            ${flagBadge}
          </div>
        </div>
        <div class="tx-amt ${amtCls}">${moneySpan(tx.Importo_Netto, { signed: true })}</div>
      </div>
      <div class="review-row-actions">
        <button type="button" class="cat-pill-btn cat-pill-full" data-pick-cat="${escapeHtml(tx.ID_Hash)}" data-pick-source="review" aria-label="Cambia categoria per ${escapeHtml(tx.Descrizione)}">
          <span class="dot" style="background:${escapeHtml(catColor)};"></span>
          <span class="cat-pill-label">${escapeHtml(tx.Categoria)}</span>
          <span class="cat-pill-caret" aria-hidden="true">▾</span>
        </button>
      </div>
    </div>
  `;
}

function renderSyncView({ appendReviewFrom = -1 } = {}) {
  const dash = state.dashboard;
  if (!dash) return;

  const lbl = document.getElementById('lastSyncLabel');
  if (lbl) {
    lbl.textContent = dash.meta.lastSync
      ? `Ultimo sync: ${formatDateIT(dash.meta.lastSync)} · ${dash.meta.totalTransactions} movimenti in storico`
      : `${dash.meta.totalTransactions} movimenti in storico`;
  }

  const openRulesBtn = document.getElementById('openRulesManagerBtn');
  if (openRulesBtn) {
    const rCnt = (dash.rules || []).length;
    const cCnt = activeOutCategories().length;
    openRulesBtn.textContent = `Regole (${rCnt}) · Cat. (${cCnt})`;
  }

  if (appendReviewFrom < 0) {
    renderAiProgressBar();
    renderPushNotificationsCard();
    renderRefundVerificationCard();
    renderCategoryProposals();
    renderSyncStatsBox(dash.meta.lastSyncStats, document.getElementById('syncFeedbackBox'));
  }

  const counts = dash.meta.counts || {
    pendingAI: dash.meta.pendingAICount || 0,
    verifica: dash.meta.verificaOnlyCount || 0,
    ai: 0,
    total: dash.meta.totalTransactions || 0,
  };
  const labelMap = {
    pending: `In attesa AI (${counts.pendingAI})`,
    verifica: `Solo Verifica (${counts.verifica})`,
    ai: `Da AI (${counts.ai})`,
    all: `Tutti (${counts.total})`,
  };
  document.querySelectorAll('[data-review-filter]').forEach((b) => {
    const k = b.dataset.reviewFilter;
    if (labelMap[k]) b.textContent = labelMap[k];
    b.classList.toggle('active', k === state.ui.reviewFilter);
  });

  const moreWrap = document.getElementById('reviewLoadMoreWrap');
  if (moreWrap) {
    moreWrap.style.display = state.reviewItems.length < state.reviewTotal ? 'block' : 'none';
  }

  const listEl = document.getElementById('reviewList');
  if (!listEl) return;

  if (!state.reviewItems || state.reviewItems.length === 0) {
    state.reviewRenderedCount = 0;
    listEl.innerHTML = '<div class="empty-state">Nessun movimento corrisponde a questo filtro.</div>';
    return;
  }

  if (appendReviewFrom > 0 && appendReviewFrom === state.reviewRenderedCount) {
    const newHtml = state.reviewItems.slice(appendReviewFrom).map(buildReviewRowHtml).join('');
    listEl.insertAdjacentHTML('beforeend', newHtml);
    state.reviewRenderedCount = state.reviewItems.length;
    return;
  }

  listEl.innerHTML = state.reviewItems.map(buildReviewRowHtml).join('');
  state.reviewRenderedCount = state.reviewItems.length;
}

function renderActiveTab({ skipDetail = false } = {}) {
  const tab = state.ui.activeTab || 'panoramica';
  if (tab === 'panoramica') {
    renderSilosView();
    renderAnalisiView({ skipDetail });
    state.dirty.panoramica = false;
  } else if (tab === 'prospetto') {
    renderProjectionSection();
    renderFutureExpensesSection();
    state.dirty.prospetto = false;
  } else if (tab === 'contanti') {
    renderCashSection();
    state.dirty.contanti = false;
  }
  const settingsOpen = document.getElementById('settingsModal')?.classList.contains('open');
  if (settingsOpen && state.ui.settingsTab !== 'app') {
    renderSyncView();
    state.dirty.settings = false;
  }
  const rulesOpen = document.getElementById('rulesManagerModal')?.classList.contains('open');
  if (rulesOpen) {
    renderRulesManagerModal();
  }
}

function renderAll({ skipDetail = false } = {}) {
  markAllTabsDirty();
  applyPrivacyClass();
  renderHeader();
  renderPeriodButtons();
  renderActiveTab({ skipDetail });
  applyCollapsedSections();
}

function switchTab(tab) {
  const normalized = (tab === 'silos' || tab === 'analisi' || tab === 'sync') ? 'panoramica' : tab;
  const safeTab = ['panoramica', 'prospetto', 'contanti'].includes(normalized) ? normalized : 'panoramica';
  const changed = state.ui.activeTab !== safeTab;
  state.ui.activeTab = safeTab;

  saveUiPrefs(state.ui);
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `view-${safeTab}`);
  });
  document.querySelectorAll('.nav-btn, .desktop-nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === safeTab);
  });
  if (!state.dashboard) return;

  if (safeTab === 'panoramica') {
    const params = buildDetailRequestParams();
    const expectedKey = detailParamsSignature(params);
    const needDetailLoad = !state.detailFetchedOnce || state.detailParamsKey !== expectedKey;
    if (state.dirty.panoramica) {
      renderSilosView();
      renderAnalisiView({ skipDetail: needDetailLoad });
      state.dirty.panoramica = false;
    }
    if (needDetailLoad) {
      loadDetailAccountData();
    } else if (changed) {
      requestAnimationFrame(() => resizeAllCharts());
    }
  } else if (safeTab === 'prospetto') {
    if (state.dirty.prospetto) {
      renderProjectionSection();
      renderFutureExpensesSection();
      state.dirty.prospetto = false;
    } else if (changed) {
      renderProjectionSection();
      requestAnimationFrame(() => resizeAllCharts());
    }
  } else if (safeTab === 'contanti') {
    if (state.dirty.contanti) {
      renderCashSection();
      state.dirty.contanti = false;
    }
    if (!state.cashLoadedOnce || state.cashDirty) {
      loadRecentCash();
    }
  }
}

async function loadReviewList({ resetPage = false } = {}) {
  try {
    if (resetPage) state.reviewPage = 1;
    const prevLen = state.reviewPage === 1 ? 0 : state.reviewItems.length;
    const res = await fetchTransactions(state.settings, {
      filter: state.ui.reviewFilter || 'pending',
      search: state.reviewSearch,
      page: state.reviewPage,
      pageSize: state.reviewPageSize,
    });
    if (state.reviewPage === 1) {
      state.reviewItems = res.items || [];
    } else {
      const seen = new Set(state.reviewItems.map((x) => x.ID_Hash));
      (res.items || []).forEach((it) => {
        if (!seen.has(it.ID_Hash)) state.reviewItems.push(it);
      });
    }
    state.reviewTotal = res.total || 0;
    state.reviewLoadedOnce = true;
    state.reviewDirty = false;
    const settingsOpen = document.getElementById('settingsModal')?.classList.contains('open');
    if (settingsOpen && state.ui.settingsTab !== 'app') {
      renderSyncView({ appendReviewFrom: state.reviewPage > 1 ? prevLen : -1 });
      state.dirty.settings = false;
    } else {
      state.dirty.settings = true;
    }
  } catch (err) {
    showToast(err.message, 'error');
  }
}

function applyFreshDashboard(dash) {
  if (!dash) return;
  state.dashboard = dash;
  state.detailParamsKey = '';
  state.allTxLoadedKey = '';
  markAllTabsDirty({ cash: true, review: true });
  if (state.settings.mode === 'live' && dash.meta && dash.meta.mode === 'live') {
    saveLiveDashboardCache(state.settings, dash);
    state.liveCacheStatus = 'live';
    state.liveCacheSavedAt = new Date().toISOString();
  }
}

async function refreshLiveFromServer({ forceRefresh = false, showDoneToast = false } = {}) {
  state.isRefreshingLive = true;
  document.getElementById('refreshLiveBtn')?.classList.add('spinning');
  if (state.liveCacheStatus !== 'live') state.liveCacheStatus = 'refreshing';
  renderHeader();
  try {
    const fresh = await fetchDashboard(state.settings, { forceRefresh });
    applyFreshDashboard(fresh);
    state.liveCacheStatus = 'live';
    state.liveCacheSavedAt = new Date().toISOString();
    syncProjDraftFromDashboard();
    const isPanoramica = (state.ui.activeTab || 'panoramica') === 'panoramica';
    renderAll({ skipDetail: isPanoramica });
    const bgTasks = [];
    if (isPanoramica) {
      bgTasks.push(loadDetailAccountData());
      bgTasks.push(loadPeriodTrends());
    } else if (state.ui.activeTab === 'contanti') {
      bgTasks.push(loadRecentCash());
    }
    if (document.getElementById('settingsModal')?.classList.contains('open') && state.ui.settingsTab !== 'app') {
      bgTasks.push(loadReviewList({ resetPage: true }));
    }
    if (bgTasks.length > 0) await Promise.all(bgTasks);
    if (showDoneToast) showToast('Dati aggiornati dal server.', 'success');
    return true;
  } catch (err) {
    if (state.dashboard && state.dashboard.meta && state.dashboard.meta.mode === 'live') {
      state.liveCacheStatus = 'offline';
      renderHeader();
      showToast(`Offline / errore rete: mostro dati salvati (${err.message}).`, 'info');
    } else {
      showToast(`Errore caricamento: ${err.message}`, 'error');
      const demoDash = await fetchDashboard({ mode: 'demo' });
      applyFreshDashboard(demoDash);
      state.liveCacheStatus = 'none';
      syncProjDraftFromDashboard();
      const isPanoramica = (state.ui.activeTab || 'panoramica') === 'panoramica';
      renderAll({ skipDetail: isPanoramica });
      if (isPanoramica) {
        loadDetailAccountData();
        loadPeriodTrends();
      }
    }
    return false;
  } finally {
    state.isRefreshingLive = false;
    document.getElementById('refreshLiveBtn')?.classList.remove('spinning');
    renderHeader();
  }
}

async function loadRecentCash() {
  try {
    const res = await fetchTransactions(state.settings, {
      filter: 'cash',
      page: 1,
      pageSize: 30,
    });
    state.recentCashItems = res.items || [];
    state.cashLoadedOnce = true;
    state.cashDirty = false;
    if (state.ui.activeTab === 'contanti') {
      renderContantiView();
      state.dirty.contanti = false;
    } else {
      state.dirty.contanti = true;
    }
  } catch (_) {}
}

async function loadAllData() {
  if (state.settings.mode === 'live') {
    const cached = loadLiveDashboardCache(state.settings);
    if (cached && cached.dashboard) {
      state.dashboard = cached.dashboard;
      state.liveCacheStatus = 'refreshing';
      state.liveCacheSavedAt = cached.savedAt || '';
      syncProjDraftFromDashboard();
      renderAll();
    }
    await refreshLiveFromServer({ forceRefresh: false, showDoneToast: false });
    return;
  }
  state.liveCacheStatus = 'none';
  try {
    const dash = await fetchDashboard(state.settings);
    applyFreshDashboard(dash);
    syncProjDraftFromDashboard();
    const isPanoramica = (state.ui.activeTab || 'panoramica') === 'panoramica';
    renderAll({ skipDetail: isPanoramica });
    const bgTasks = [];
    if (isPanoramica) {
      bgTasks.push(loadDetailAccountData());
      bgTasks.push(loadPeriodTrends());
    } else if (state.ui.activeTab === 'contanti') {
      bgTasks.push(loadRecentCash());
    }
    if (bgTasks.length > 0) await Promise.all(bgTasks);
  } catch (err) {
    showToast(`Errore caricamento: ${err.message}`, 'error');
  }
}

function updatePacModalPreview() {
  const dash = state.dashboard;
  if (!dash) return;
  const contributed = Number(dash.silosBase.pacContributed !== undefined ? dash.silosBase.pacContributed : dash.silosBase.pac) || 0;
  const pctVal = parseFloat(document.getElementById('pacModalReturnPct')?.value);
  const pct = Number.isFinite(pctVal) ? Math.max(-95, Math.min(500, pctVal)) : 0;
  const useRet = Boolean(document.getElementById('pacModalUseReturn')?.checked);
  const estVal = useRet ? round2(contributed * (1 + pct / 100)) : round2(contributed);
  const gain = round2(estVal - contributed);
  const cEl = document.getElementById('pacModalContributed');
  const vEl = document.getElementById('pacModalPreviewVal');
  const gEl = document.getElementById('pacModalPreviewGain');
  if (cEl) cEl.textContent = formatEur(contributed);
  if (vEl) vEl.textContent = formatEur(estVal);
  if (gEl) {
    gEl.textContent = formatEur(gain, { signed: true });
    gEl.style.color = gain > 0 ? 'var(--contanti)' : (gain < 0 ? 'var(--expense)' : 'var(--text-secondary)');
  }
}

function efMonthsUntil(dateIso) {
  if (!dateIso) return 0;
  const days = (new Date(`${dateIso}T12:00:00`).getTime() - new Date(`${todayIso()}T12:00:00`).getTime()) / 86400000;
  if (!Number.isFinite(days) || days <= 0) return 0;
  return Math.max(1, Math.ceil(days / 30.4375));
}

function efMonthlyPlan(aa, targetEur, dateIso) {
  const gap = round2(Math.max(0, targetEur - aa.emergencyBalance));
  const months = efMonthsUntil(dateIso);
  return { gap, months, monthly: (gap > 0 && months > 0) ? round2(gap / months) : 0 };
}

function updateEfGoalPreview() {
  const aa = state.dashboard && state.dashboard.assetAllocation;
  if (!aa) return;
  const raw = parseFloat(document.getElementById('efModalTarget')?.value);
  const tgt = Number.isFinite(raw) && raw > 0 ? raw : aa.emergencyTargetEur;
  const date = document.getElementById('efModalDate')?.value || '';
  const plan = efMonthlyPlan(aa, tgt, date);
  document.getElementById('efModalSaved').textContent = formatEur(aa.emergencyBalance);
  document.getElementById('efModalGap').textContent = formatEur(plan.gap);
  document.getElementById('efModalMonthly').textContent = plan.gap <= 0 ? 'Raggiunto ✓' : (plan.months > 0 ? `${formatEur(plan.monthly)}/mese` : '—');
  const hint = document.getElementById('efModalHint');
  if (hint) {
    hint.textContent = plan.gap <= 0
      ? 'Obiettivo già raggiunto.'
      : (plan.months > 0 ? `${plan.months} mesi alla data scelta.` : 'Scegli una data futura per ottenere la quota mensile suggerita.');
  }
}

function openEfGoalModal() {
  const aa = state.dashboard && state.dashboard.assetAllocation;
  if (!aa) return;
  document.getElementById('efModalTarget').value = String(Math.round(aa.emergencyTargetEur || 0));
  document.getElementById('efModalDate').value = aa.emergencyTargetDate || '';
  updateEfGoalPreview();
  document.getElementById('efGoalModal')?.classList.add('open');
}

function closeEfGoalModal() {
  document.getElementById('efGoalModal')?.classList.remove('open');
}

function openPacReturnModal() {
  const dash = state.dashboard;
  if (!dash) return;
  const cfg = dash.config || {};
  const pctEl = document.getElementById('pacModalReturnPct');
  const flagEl = document.getElementById('pacModalUseReturn');
  if (pctEl) pctEl.value = String(cfg.pac_rendimento_attuale_pct !== undefined ? cfg.pac_rendimento_attuale_pct : 0);
  if (flagEl) flagEl.checked = Boolean(cfg.pac_usa_rendimento_attuale);
  updatePacModalPreview();
  document.getElementById('pacReturnModal')?.classList.add('open');
}

function setSettingsModalTab(tab) {
  const safe = tab === 'app' ? 'app' : 'sync';
  state.ui.settingsTab = safe;
  saveUiPrefs(state.ui);
  document.getElementById('settingsTabSyncBtn')?.classList.toggle('active', safe === 'sync');
  document.getElementById('settingsTabAppBtn')?.classList.toggle('active', safe === 'app');
  const syncPanel = document.getElementById('settingsSyncPanel');
  const appPanel = document.getElementById('settingsAppPanel');
  if (syncPanel) syncPanel.style.display = safe === 'sync' ? 'flex' : 'none';
  if (appPanel) appPanel.style.display = safe === 'app' ? 'flex' : 'none';
  if (safe === 'sync') {
    if (state.dirty.settings) {
      renderSyncView();
      state.dirty.settings = false;
    }
    if (!state.reviewLoadedOnce || state.reviewDirty) {
      loadReviewList({ resetPage: true });
    }
  }
}

function openSettingsModal(tabOverride = null) {
  const s = state.settings;
  document.getElementById('modeDemoBtn').classList.toggle('active', s.mode !== 'live');
  document.getElementById('modeLiveBtn').classList.toggle('active', s.mode === 'live');
  document.getElementById('cfgApiUrl').value = s.apiUrl || DEFAULT_LIVE_API_URL;
  document.getElementById('cfgAppToken').value = s.appToken || '';
  document.getElementById('testConnStatus').textContent = '';
  populateCashCategorySelect();
  setSettingsModalTab(tabOverride || state.ui.settingsTab || 'sync');
  document.getElementById('settingsModal').classList.add('open');
}

async function handleSendChatMessage(textOverride) {
  if (state.chatSending) return;
  const input = document.getElementById('aiChatInput');
  const sendBtn = document.getElementById('aiChatSendBtn');
  const message = String(textOverride !== undefined ? textOverride : (input ? input.value : '')).trim();
  if (!message) return;
  if (input && textOverride === undefined) input.value = '';

  const historySnapshot = state.chatHistory.slice(-8).map((m) => ({ role: m.role, text: m.text }));
  state.chatHistory.push({ role: 'user', text: message });
  saveChatHistory();
  state.chatSending = true;
  if (sendBtn) { sendBtn.disabled = true; sendBtn.textContent = '...'; }
  renderAiChatMessages();

  try {
    const res = await sendAiChat(state.settings, {
      message,
      history: historySnapshot,
      shareMode: state.ui.shareMode || '50',
    });
    const tok = (res.usage && res.usage.totalTokenCount) || 0;
    state.chatHistory.push({
      role: 'model',
      text: res.reply,
      tokens: tok,
      queriesExecuted: Array.isArray(res.queriesExecuted) ? res.queriesExecuted : [],
      isDemo: Boolean(res.isDemo),
    });
    if (state.chatHistory.length > 30) state.chatHistory = state.chatHistory.slice(-30);
    saveChatHistory();
    if (res.tokenUsage && state.dashboard) {
      state.dashboard.meta.tokenUsage = res.tokenUsage;
      renderTokenUsageBar(res.tokenUsage);
    }
  } catch (err) {
    state.chatHistory.push({ role: 'model', text: `Errore: ${err.message}` });
    saveChatHistory();
    showToast(err.message, 'error');
  } finally {
    state.chatSending = false;
    if (sendBtn) { sendBtn.disabled = false; sendBtn.textContent = 'Invia'; }
    renderAiChatMessages();
  }
}

async function runCategorizeAILoop() {
  if (state.aiLoopRunning) return;
  const btn = document.getElementById('categorizeAIBtn');
  const stopBtn = document.getElementById('stopAIBtn');
  state.aiLoopRunning = true;
  state.aiStopRequested = false;
  if (btn) { btn.disabled = true; btn.textContent = 'Categorizzazione...'; }
  if (stopBtn) stopBtn.style.display = 'inline-flex';

  let totalCat = 0;
  let lastWarning = '';
  try {
    for (let step = 0; step < 30; step++) {
      if (state.aiStopRequested) {
        lastWarning = 'Interrotto dall’utente.';
        break;
      }
      const res = await categorizePendingAI(state.settings, 1);
      totalCat += res.categorized || 0;
      if (res.dashboard) applyFreshDashboard(res.dashboard);
      renderHeader();
      renderAiProgressBar();
      renderCategoryProposals();
      if (res.warning) lastWarning = res.warning;
      if (!res.remaining || res.remaining <= 0) break;
      if (!res.categorized || res.categorized <= 0) break;
      if (res.warning && /errore/i.test(res.warning)) break;
    }
    await loadReviewList({ resetPage: true });
    renderAll();
    const rem = (state.dashboard && state.dashboard.meta.pendingAICount) || 0;
    const msg = rem === 0
      ? `Categorizzazione completata! (${totalCat} movimenti aggiornati)`
      : `AI: ${totalCat} categorizzati (${rem} residui). ${lastWarning || ''}`.trim();
    showToast(msg, rem === 0 ? 'success' : 'info');
  } catch (err) {
    showToast(err.message, 'error');
  } finally {
    state.aiLoopRunning = false;
    state.aiStopRequested = false;
    if (btn) { btn.disabled = false; btn.textContent = 'Categorizza residui AI'; }
    if (stopBtn) stopBtn.style.display = 'none';
  }
}

function closeModeSwitcherMenu() {
  const menu = document.getElementById('modeSwitcherMenu');
  const btn = document.getElementById('modeSwitcherBtn');
  if (menu) menu.style.display = 'none';
  if (btn) btn.setAttribute('aria-expanded', 'false');
}

function refreshViewAfterWeightOrModeChange() {
  ensureValidDetailAccount();
  markAllTabsDirty();
  const isPanoramica = (state.ui.activeTab || 'panoramica') === 'panoramica';
  if (isPanoramica && state.dashboard) {
    const params = buildDetailRequestParams();
    const cached = getCachedAccountDetailSync(state.settings, params);
    if (cached) {
      state.detailResult = cached;
      state.detailParamsKey = detailParamsSignature(params);
      state.detailVisibleCount = DETAIL_TX_INITIAL_LIMIT;
      state.detailLoading = false;
      state.detailFetchedOnce = true;
      renderAll({ skipDetail: false });
    } else {
      renderAll({ skipDetail: true });
      loadDetailAccountData();
    }
    loadPeriodTrends();
  } else {
    renderAll();
  }
}

function setAppMode(nextMode) {
  closeModeSwitcherMenu();
  const wantCouple = nextMode === 'couple';
  const nextShare = wantCouple ? '100' : '50';
  const nextWeights = wantCouple ? { ...DEFAULT_COUPLE_WEIGHTS } : { ...DEFAULT_PERSONAL_WEIGHTS };
  const changedMode = state.ui.shareMode !== nextShare;
  const changedWeights = weightsSignature(state.accountWeights) !== weightsSignature(nextWeights);
  if (!changedMode && !changedWeights) return;

  state.ui.shareMode = nextShare;
  state.accountWeights = nextWeights;
  ensureValidDetailAccount();
  refreshViewAfterWeightOrModeChange();
  showToast(
    wantCouple
      ? 'Modalità Coppia attiva (solo Revolut 100%).'
      : 'Modalità Personale attiva (conti 100% + Revolut 50%).',
    'info'
  );
}

let _customWeightsReqSeq = 0;
async function applySiloWeightChange(accountKey, newWeight) {
  if (isCoupleMode()) {
    showToast('In Modalità Coppia è attivo solo Revolut (100%). Passa a Personale per personalizzare i silos.', 'warn');
    return;
  }
  const nextWeights = { ...state.accountWeights, [accountKey]: newWeight };
  const allZero = (nextWeights.BBVA || 0) === 0
    && (nextWeights.Webank || 0) === 0
    && (nextWeights.Revolut || 0) === 0
    && (nextWeights.PAC || 0) === 0
    && (nextWeights.Contanti || 0) === 0;
  if (allZero) {
    showToast('Devi lasciare almeno un silos attivo.', 'warn');
    return;
  }
  if (weightsSignature(nextWeights) === weightsSignature(state.accountWeights)) return;

  state.accountWeights = nextWeights;
  ensureValidDetailAccount();

  if (isDefaultPersonalWeights(nextWeights)) {
    refreshViewAfterWeightOrModeChange();
    showToast('Ripristinata Modalità Personale default (conti 100% + Revolut 50%).', 'info');
    return;
  }

  const reqSeq = ++_customWeightsReqSeq;
  renderHeader();
  renderSilosHeroAndGrid();
  try {
    const fresh = await fetchDashboard(state.settings, { accountWeights: nextWeights });
    if (reqSeq !== _customWeightsReqSeq) return;
    state.dashboard = fresh;
    refreshViewAfterWeightOrModeChange();
    const label = newWeight === 0
      ? `${accountKey} escluso dalla vista`
      : (accountKey === 'Revolut' ? `Quota Revolut impostata al ${Math.round(newWeight * 100)}%` : `${accountKey} riattivato (100%)`);
    showToast(label, 'info');
  } catch (err) {
    if (reqSeq !== _customWeightsReqSeq) return;
    showToast(`Errore aggiornamento filtro conti: ${err.message}`, 'error');
  }
}

function resetSiloWeightsToDefault() {
  setAppMode('personal');
}

function closeSiloActionMenu() {
  const ov = document.getElementById('siloActionOverlay');
  if (ov) ov.style.display = 'none';
}

function openSiloActionMenu(accountKey) {
  if (isCoupleMode()) {
    showToast('In Modalità Coppia solo Revolut (100%) è attivo. Passa a Personale per modificare i silos.', 'info');
    return;
  }
  const ov = document.getElementById('siloActionOverlay');
  const titleEl = document.getElementById('siloActionTitle');
  const subEl = document.getElementById('siloActionSub');
  const optsEl = document.getElementById('siloActionOptions');
  if (!ov || !optsEl) return;

  const curW = getAccountWeight(accountKey, state.accountWeights);
  if (titleEl) titleEl.textContent = accountKey === 'PAC' ? 'Conto Titoli' : accountKey;
  if (subEl) {
    subEl.textContent = accountKey === 'Revolut'
      ? 'Scegli la quota di Revolut in Modalità Personale'
      : 'Includi o escludi questo conto da spese, entrate e saldo';
  }

  const opts = [];
  if (accountKey === 'Revolut') {
    opts.push({
      label: 'Quota 50% (Default)',
      desc: 'Metà delle spese/entrate e saldo Revolut',
      weight: 0.5,
      active: curW === 0.5,
    });
    opts.push({
      label: 'Quota 100% (Tutto Revolut)',
      desc: 'Includi il 100% di Revolut + entrate partner',
      weight: 1,
      active: curW === 1,
    });
    opts.push({
      label: 'Escludi Revolut (0%)',
      desc: 'Nascondi tutte le spese, entrate e saldo Revolut',
      weight: 0,
      active: curW === 0,
    });
  } else {
    opts.push({
      label: `Includi ${accountKey} (100%)`,
      desc: 'Default in Modalità Personale',
      weight: 1,
      active: curW === 1,
    });
    opts.push({
      label: `Escludi ${accountKey} (0%)`,
      desc: `Nascondi spese, entrate e saldo di ${accountKey}`,
      weight: 0,
      active: curW === 0,
    });
  }

  optsEl.innerHTML = opts.map((o) => `
    <button type="button" class="silo-menu-opt${o.active ? ' active' : ''}" data-silo-set-account="${escapeHtml(accountKey)}" data-silo-set-weight="${o.weight}">
      <span>
        ${escapeHtml(o.label)}
        <small>${escapeHtml(o.desc)}</small>
      </span>
      <span>${o.active ? '✓' : ''}</span>
    </button>
  `).join('') + (accountKey === 'PAC'
    ? `<button type="button" class="silo-menu-opt" data-silo-open-pac-return="1">
        <span>Modifica rendimento Conto Titoli<small>Aggiorna % rendimento accumulato</small></span>
        <span>›</span>
      </button>`
    : '');

  ov.style.display = 'flex';
}

function openAiDrawer() {
  state.aiDrawerOpen = true;
  const d = document.getElementById('aiCoachDrawer');
  d?.classList.add('open');
  d?.setAttribute('aria-hidden', 'false');
  const bd = document.getElementById('aiCoachBackdrop');
  if (bd) bd.style.display = '';
  document.getElementById('aiCoachSideTab')?.setAttribute('aria-expanded', 'true');
  renderAiCoachSection();
}

function closeAiDrawer() {
  state.aiDrawerOpen = false;
  const d = document.getElementById('aiCoachDrawer');
  d?.classList.remove('open');
  d?.setAttribute('aria-hidden', 'true');
  const bd = document.getElementById('aiCoachBackdrop');
  if (bd) bd.style.display = 'none';
  document.getElementById('aiCoachSideTab')?.setAttribute('aria-expanded', 'false');
}

function bindEvents() {
  bindDelegatedEvents();

  // Desktop & Mobile Nav
  document.querySelectorAll('.nav-btn, .desktop-nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Collapsible section chevron buttons
  document.querySelectorAll('[data-collapse]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const key = btn.dataset.collapse;
      setSectionCollapsed(key, !isSectionCollapsed(key));
    });
  });

  // Silos Hero PAC TR badge
  document.getElementById('silosTrBadgeBtn')?.addEventListener('click', openPacReturnModal);

  // Header shortcut Chat AI
  document.getElementById('openChatBtn')?.addEventListener('click', () => {
    state.ui.coachTab = 'chat';
    saveUiPrefs(state.ui);
    renderAiCoachSection();
    openAiDrawer();
    setTimeout(() => document.getElementById('aiChatInput')?.focus(), 80);
  });
  document.getElementById('aiCoachSideTab')?.addEventListener('click', () => {
    if (state.aiDrawerOpen) closeAiDrawer(); else openAiDrawer();
  });
  document.getElementById('closeAiDrawerBtn')?.addEventListener('click', closeAiDrawer);
  document.getElementById('aiCoachBackdrop')?.addEventListener('click', closeAiDrawer);
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && state.aiDrawerOpen) closeAiDrawer(); });

  document.getElementById('incomeShowMoreBtn')?.addEventListener('click', () => {
    state.incomeExpanded = !state.incomeExpanded;
    renderIncomeSection(currentView());
  });
  document.getElementById('fixedShowMoreBtn')?.addEventListener('click', () => {
    state.fixedExpanded = !state.fixedExpanded;
    renderFixedExpensesSection();
  });
  document.getElementById('pacCardWindowGroup')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-pac-window]');
    if (!b) return;
    state.ui.pacCardWindow = b.dataset.pacWindow;
    saveUiPrefs(state.ui);
    renderPacTrendSection(currentView());
  });

  // Header Mode Switcher dropdown events
  document.getElementById('modeSwitcherBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const menu = document.getElementById('modeSwitcherMenu');
    const btn = document.getElementById('modeSwitcherBtn');
    if (!menu || !btn) return;
    const isOpen = menu.style.display !== 'none';
    menu.style.display = isOpen ? 'none' : 'flex';
    btn.setAttribute('aria-expanded', isOpen ? 'false' : 'true');
  });

  document.querySelectorAll('[data-mode-select]').forEach((item) => {
    item.addEventListener('click', (e) => {
      e.stopPropagation();
      setAppMode(item.dataset.modeSelect === 'couple' ? 'couple' : 'personal');
    });
  });

  document.addEventListener('click', (e) => {
    const wrap = document.getElementById('modeSwitcherWrap');
    if (wrap && !wrap.contains(e.target)) closeModeSwitcherMenu();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      closeModeSwitcherMenu();
      closeSiloActionMenu();
    }
  });

  document.getElementById('resetSilosWeightsBtn')?.addEventListener('click', resetSiloWeightsToDefault);
  document.getElementById('switchPersonalFromProspettoBtn')?.addEventListener('click', () => setAppMode('personal'));

  document.getElementById('siloActionCloseBtn')?.addEventListener('click', closeSiloActionMenu);
  document.getElementById('siloActionOverlay')?.addEventListener('click', (e) => {
    if (e.target && e.target.id === 'siloActionOverlay') closeSiloActionMenu();
  });
  document.getElementById('siloActionOptions')?.addEventListener('click', (e) => {
    const pacBtn = e.target.closest('[data-silo-open-pac-return]');
    if (pacBtn) {
      closeSiloActionMenu();
      openPacReturnModal();
      return;
    }
    const optBtn = e.target.closest('[data-silo-set-account]');
    if (!optBtn) return;
    const acc = optBtn.dataset.siloSetAccount;
    const w = Number(optBtn.dataset.siloSetWeight);
    closeSiloActionMenu();
    applySiloWeightChange(acc, w);
  });

  // Theme toggle
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const next = resolveTheme(state.ui.theme) === 'light' ? 'dark' : 'light';
    state.ui.theme = next;
    saveUiPrefs(state.ui);
    applyTheme({ redrawCharts: true });
  });

  document.querySelectorAll('[data-theme-pref]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.theme = btn.dataset.themePref;
      saveUiPrefs(state.ui);
      applyTheme({ redrawCharts: true });
    });
  });

  if (window.matchMedia) {
    window.matchMedia('(prefers-color-scheme: light)').addEventListener('change', () => {
      if (state.ui.theme === 'auto') applyTheme({ redrawCharts: true });
    });
  }

  // Privacy Mode — instant class toggle + lightweight visible-charts-only redraw
  document.getElementById('privacyToggleBtn')?.addEventListener('click', () => {
    state.ui.privacyMode = !state.ui.privacyMode;
    saveUiPrefs(state.ui);
    applyPrivacyClass();
    requestAnimationFrame(() => redrawVisibleChartsOnly());
  });

  // Period buttons (global header -> syncs Panoramica & Analisi Spese) — single pass
  document.querySelectorAll('[data-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextPeriod = btn.dataset.period;
      if (state.ui.period === nextPeriod && state.ui.detailPreset === nextPeriod) return;
      state.ui.period = nextPeriod;
      state.ui.detailPreset = nextPeriod;
      const r = resolveDetailDateRange();
      state.ui.detailStartDate = r.startDate;
      state.ui.detailEndDate = r.endDate;
      saveUiPrefs(state.ui);
      const isPanoramica = (state.ui.activeTab || 'panoramica') === 'panoramica';
      if (isPanoramica && state.dashboard) {
        const params = buildDetailRequestParams();
        const cached = getCachedAccountDetailSync(state.settings, params);
        if (cached) {
          state.detailResult = cached;
          state.detailParamsKey = detailParamsSignature(params);
          state.detailVisibleCount = DETAIL_TX_INITIAL_LIMIT;
          state.detailLoading = false;
          state.detailFetchedOnce = true;
          renderAll({ skipDetail: false });
        } else {
          renderAll({ skipDetail: true });
          loadDetailAccountData();
        }
      } else {
        renderAll();
      }
    });
  });

  // Explore toggle (flows / spending / income / pac / cashflow) — targeted render only
  document.querySelectorAll('[data-explore]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextMode = btn.dataset.explore;
      if (state.ui.exploreMode === nextMode) return;
      state.ui.exploreMode = nextMode;
      saveUiPrefs(state.ui);
      renderExploreSection();
      if (nextMode === 'cashflow' && state.dashboard) {
        const params = buildDetailRequestParams();
        if (state.detailParamsKey !== detailParamsSignature(params)) {
          loadDetailAccountData();
        }
      }
      requestAnimationFrame(() => resizeAllCharts());
    });
  });

  // Income filters
  document.querySelectorAll('[data-income-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.incomeFilter = btn.dataset.incomeFilter;
      saveUiPrefs(state.ui);
      renderIncomeSection(currentView());
    });
  });

  // Chart toggles — targeted render only
  document.querySelectorAll('[data-flow-chart]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.flowsChartType = btn.dataset.flowChart;
      saveUiPrefs(state.ui);
      renderExploreSection();
    });
  });
  document.querySelectorAll('[data-cat-chart]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.categoryChartType = btn.dataset.catChart;
      saveUiPrefs(state.ui);
      renderExploreSection();
    });
  });

  // AI Coach Tabs (Report vs Chat) — targeted render only
  document.querySelectorAll('[data-coach-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.coachTab = btn.dataset.coachTab;
      saveUiPrefs(state.ui);
      renderAiCoachSection();
    });
  });

  document.querySelectorAll('[data-quick-prompt]').forEach((btn) => {
    btn.addEventListener('click', () => handleSendChatMessage(btn.dataset.quickPrompt));
  });

  document.getElementById('aiChatForm')?.addEventListener('submit', (e) => {
    e.preventDefault();
    handleSendChatMessage();
  });

  // Projection horizon, target year & expected return (debounced inputs)
  const debouncedRenderProjection = debounce(() => renderProjectionSection(), 90);

  document.querySelectorAll('[data-horizon]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.horizonMonths = Number(btn.dataset.horizon);
      state.ui.projTargetYear = '';
      saveUiPrefs(state.ui);
      renderProjectionSection();
    });
  });

  document.getElementById('projTargetYear')?.addEventListener('input', (e) => {
    state.ui.projTargetYear = String(e.target.value || '').trim();
    saveUiPrefs(state.ui);
    debouncedRenderProjection();
  });

  document.getElementById('projPacMonthly')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    state.projDraft.pacMonthly = Number.isFinite(val) && val >= 0 ? val : 0;
    debouncedRenderProjection();
  });

  document.getElementById('projSalaryOverride')?.addEventListener('input', (e) => {
    state.projDraft.salaryOverride = String(e.target.value || '').trim();
    debouncedRenderProjection();
  });

  document.getElementById('projOtherIncomeOverride')?.addEventListener('input', (e) => {
    state.projDraft.otherIncomeOverride = String(e.target.value || '').trim();
    debouncedRenderProjection();
  });

  document.getElementById('projExpensesOverride')?.addEventListener('input', (e) => {
    const raw = String(e.target.value || '').trim();
    const pb50 = state.dashboard && state.dashboard.projectionBase && state.dashboard.projectionBase['50'];
    const defExp = pb50 ? round2(Number(pb50.avgMonthlyExpenses) || 0) : NaN;
    const num = parseFloat(raw);
    if (raw === '' || (Number.isFinite(num) && Number.isFinite(defExp) && Math.abs(num - defExp) < 0.01)) {
      state.projDraft.expensesOverride = '';
    } else {
      state.projDraft.expensesOverride = raw;
    }
    debouncedRenderProjection();
  });
  document.getElementById('projExpensesOverride')?.addEventListener('blur', (e) => {
    if (String(e.target.value || '').trim() === '') {
      const pb50 = state.dashboard && state.dashboard.projectionBase && state.dashboard.projectionBase['50'];
      if (pb50) e.target.value = String(round2(Number(pb50.avgMonthlyExpenses) || 0));
    }
  });

  document.getElementById('projCurrentReturn')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    state.projDraft.currentReturnPct = Number.isFinite(val) ? val : 0;
    debouncedRenderProjection();
  });

  document.getElementById('projExpectedReturn')?.addEventListener('input', (e) => {
    const val = parseFloat(e.target.value);
    state.projDraft.expectedReturnPct = Number.isFinite(val) ? val : 0;
    state.ui.projExpectedReturn = state.projDraft.expectedReturnPct;
    saveUiPrefs(state.ui);
    debouncedRenderProjection();
  });

  document.getElementById('saveProjParamsBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('saveProjParamsBtn');
    btn.disabled = true;
    try {
      const res = await saveConfigValues(state.settings, {
        pac_mensile_prospetto: String(state.projDraft.pacMonthly),
        stipendio_prospetto: state.projDraft.salaryOverride,
        altre_entrate_prospetto: state.projDraft.otherIncomeOverride,
        spese_mensili_prospetto: state.projDraft.expensesOverride,
        pac_rendimento_attuale_pct: String(state.projDraft.currentReturnPct),
        pac_rendimento_atteso_pct: String(state.projDraft.expectedReturnPct),
      });
      applyFreshDashboard(res.dashboard);
      syncProjDraftFromDashboard();
      renderProjectionSection();
      showToast('Parametri Prospetto Futuro salvati.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('resetProjIncomeBtn')?.addEventListener('click', () => {
    state.projDraft.salaryOverride = '';
    state.projDraft.otherIncomeOverride = '';
    state.projDraft.expensesOverride = '';
    ['projSalaryOverride', 'projOtherIncomeOverride', 'projExpensesOverride'].forEach((id) => {
      const el = document.getElementById(id);
      if (el) el.value = '';
    });
    renderProjectionSection();
    showToast('Valori automatici ripristinati (premi "Salva parametri" per confermare).', 'info');
  });

  document.getElementById('projPacAvgSelect')?.addEventListener('change', (e) => {
    state.ui.pacAvgWindow = e.target.value || '12m';
    saveUiPrefs(state.ui);
    renderProjectionSection();
  });

  document.getElementById('applyPacAvgBtn')?.addEventListener('click', () => {
    const dash = state.dashboard;
    if (!dash) return;
    const pb = dash.projectionBase['50'];
    const info = pb && pb.pacAvgByPeriod && pb.pacAvgByPeriod[state.ui.pacAvgWindow];
    const val = info ? info.monthly : (pb ? pb.pacMonthlyHistorical12m : 200);
    state.projDraft.pacMonthly = round2(val);
    const pacEl = document.getElementById('projPacMonthly');
    if (pacEl) pacEl.value = String(state.projDraft.pacMonthly);
    renderProjectionSection();
    showToast(`Applicata media PAC (${formatEur(state.projDraft.pacMonthly)}/mese). Premi "Salva parametri" per mantenerla.`, 'info');
  });

  document.getElementById('goToFutureExpensesBtn')?.addEventListener('click', () => {
    const hasPred = ((state.dashboard && state.dashboard.predictedFutureExpenses) || []).length > 0;
    state.ui.futureSubTab = hasPred ? 'predicted' : 'confirmed';
    saveUiPrefs(state.ui);
    switchTab('contanti');
    renderContantiView();
    setTimeout(() => {
      document.getElementById('futureForm')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }, 60);
  });

  // Dettaglio Conti account, quick presets, calendar & category
  document.querySelectorAll('[data-detail-account]').forEach((btn) => {
    btn.addEventListener('click', () => {
      if (state.ui.detailAccount === btn.dataset.detailAccount) return;
      state.ui.detailAccount = btn.dataset.detailAccount;
      saveUiPrefs(state.ui);
      loadDetailAccountData();
    });
  });

  document.getElementById('detailPeriodBtn')?.addEventListener('click', (e) => {
    e.stopPropagation();
    setDetailPeriodPopoverOpen(!state.detailFilterOpen);
  });

  document.getElementById('detailPeriodPopover')?.addEventListener('click', (e) => {
    e.stopPropagation();
    const btn = e.target.closest('[data-detail-preset]');
    if (!btn) return;
    state.ui.detailPreset = btn.dataset.detailPreset;
    const r = resolveDetailDateRange();
    state.ui.detailStartDate = r.startDate;
    state.ui.detailEndDate = r.endDate;
    saveUiPrefs(state.ui);
    setDetailPeriodPopoverOpen(false);
    loadDetailAccountData();
  });

  document.addEventListener('click', (e) => {
    if (!state.detailFilterOpen) return;
    const wrap = document.getElementById('detailPeriodWrap');
    if (wrap && !wrap.contains(e.target)) {
      setDetailPeriodPopoverOpen(false);
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && state.detailFilterOpen) {
      setDetailPeriodPopoverOpen(false);
    }
  });

  document.getElementById('detailStartDate')?.addEventListener('change', (e) => {
    state.ui.detailPreset = 'custom';
    state.ui.detailStartDate = e.target.value;
    if (!state.ui.detailEndDate) state.ui.detailEndDate = (state.dashboard && state.dashboard.meta.lastDate) || todayIso();
    saveUiPrefs(state.ui);
    loadDetailAccountData();
  });

  document.getElementById('detailEndDate')?.addEventListener('change', (e) => {
    state.ui.detailPreset = 'custom';
    state.ui.detailEndDate = e.target.value;
    if (!state.ui.detailStartDate) state.ui.detailStartDate = (state.dashboard && state.dashboard.meta.earliestDate) || todayIso();
    saveUiPrefs(state.ui);
    loadDetailAccountData();
  });

  document.getElementById('detailCategorySelect')?.addEventListener('change', (e) => {
    const next = e.target.value || 'all';
    state.ui.detailCategory = next;
    saveUiPrefs(state.ui);
    state.scrollToDetailTx = next !== 'all';
    loadDetailAccountData();
  });

  document.querySelectorAll('[data-detail-sort]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextSort = btn.dataset.detailSort === 'amount' ? 'amount' : 'date';
      if (state.ui.detailTxSort === nextSort) return;
      state.ui.detailTxSort = nextSort;
      state.detailVisibleCount = DETAIL_TX_INITIAL_LIMIT;
      saveUiPrefs(state.ui);
      renderDetailTxList({ appendOnly: false });
    });
  });

  // Dettaglio Conti: tipo di trend (Spese / Entrate / Saldo) + stile (Barre / Linea)
  document.querySelectorAll('[data-detail-trend]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.detailTrendMode = btn.dataset.detailTrend;
      saveUiPrefs(state.ui);
      renderDetailTrendChartSection(state.detailResult);
    });
  });

  document.querySelectorAll('[data-detail-trend-type]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.detailTrendChartType = btn.dataset.detailTrendType === 'line' ? 'line' : 'bar';
      saveUiPrefs(state.ui);
      renderDetailTrendChartSection(state.detailResult);
    });
  });

  document.getElementById('clearDetailCatBtn')?.addEventListener('click', () => {
    state.ui.detailCategory = 'all';
    saveUiPrefs(state.ui);
    loadDetailAccountData();
  });

  // Quick-Add Cash (with Optimistic UI & rollback)
  document.querySelectorAll('[data-cash-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.cashDirection = btn.dataset.cashDir;
      document.getElementById('cashDirOutBtn')?.classList.toggle('active', state.cashDirection === 'Uscita');
      document.getElementById('cashDirInBtn')?.classList.toggle('active', state.cashDirection === 'Entrata');
      populateCashCategorySelect();
    });
  });

  document.getElementById('cashCancelEditBtn')?.addEventListener('click', () => {
    resetCashForm();
  });

  document.getElementById('cashForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('cashSubmitBtn');
    const editId = (document.getElementById('cashEditId')?.value || '').trim();
    const payload = {
      direction: state.cashDirection,
      amount: document.getElementById('cashAmount').value,
      date: document.getElementById('cashDate').value,
      category: document.getElementById('cashCategory').value,
      note: document.getElementById('cashNote').value.trim(),
    };
    const amtAbs = round2(Math.abs(Number(payload.amount)));
    if (!Number.isFinite(amtAbs) || amtAbs <= 0) {
      showToast('Inserisci un importo valido maggiore di zero.', 'error');
      return;
    }

    // Optimistic UI update
    const prevCashItems = state.recentCashItems.slice();
    const prevCashBal = state.dashboard && state.dashboard.silosBase ? state.dashboard.silosBase.contanti : 0;
    const signed = payload.direction === 'Entrata' ? amtAbs : -amtAbs;
    const tempId = editId || `OPT_CASH_${Date.now()}`;
    const optItem = {
      ID_Hash: tempId,
      Data: payload.date || todayIso(),
      Conto: 'Contanti',
      Tipo: payload.direction,
      Descrizione: payload.note || (payload.direction === 'Entrata' ? 'Entrata contanti' : 'Spesa contanti'),
      Importo_Netto: signed,
      Categoria: payload.category,
    };
    let deltaCash = signed;
    if (editId) {
      const idx = state.recentCashItems.findIndex((x) => x.ID_Hash === editId);
      if (idx >= 0) {
        deltaCash = round2(signed - (Number(state.recentCashItems[idx].Importo_Netto) || 0));
        state.recentCashItems[idx] = { ...state.recentCashItems[idx], ...optItem };
      }
    } else {
      state.recentCashItems.unshift(optItem);
    }
    if (state.dashboard && state.dashboard.silosBase) {
      state.dashboard.silosBase.contanti = round2(prevCashBal + deltaCash);
    }
    resetCashForm();
    renderContantiView();
    renderHeader();

    btn.disabled = true;
    try {
      const res = editId
        ? await updateCashTransaction(state.settings, { idHash: editId, ...payload })
        : await addCashTransaction(state.settings, payload);
      applyFreshDashboard(res.dashboard);
      await loadRecentCash();
      renderAll();
      showToast(editId ? 'Movimento contanti aggiornato.' : 'Movimento contanti salvato.', 'success');
    } catch (err) {
      state.recentCashItems = prevCashItems;
      if (state.dashboard && state.dashboard.silosBase) state.dashboard.silosBase.contanti = prevCashBal;
      renderContantiView();
      renderHeader();
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('reconcileCashForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('reconcileCashBtn');
    const targetVal = document.getElementById('reconcileCashTarget').value;
    btn.disabled = true;
    try {
      const payload = {
        targetBalance: targetVal,
        category: document.getElementById('reconcileCashCategory').value || 'Altro',
        note: document.getElementById('reconcileCashNote').value.trim() || 'Spese generiche pregresse (allineamento contanti)',
        date: todayIso(),
      };
      const res = await reconcileCashBalance(state.settings, payload);
      applyFreshDashboard(res.dashboard);
      document.getElementById('reconcileCashTarget').value = '';
      await loadRecentCash();
      renderAll();
      if (Math.abs(res.adjusted || 0) < 0.01) {
        showToast('Saldo contanti già allineato.', 'info');
      } else {
        showToast(`Saldo allineato a ${formatEur(res.newBalance)} (rettifica ${formatEur(res.adjusted, { signed: true })}).`, 'success');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Future Expenses CRUD & Sub-tabs
  document.querySelectorAll('[data-future-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.futureSubTab = btn.dataset.futureTab;
      saveUiPrefs(state.ui);
      renderContantiView();
    });
  });

  document.getElementById('reconcileFutureBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('reconcileFutureBtn');
    btn.disabled = true;
    try {
      const res = await reconcileFutureExpenses(state.settings, false);
      applyFreshDashboard(res.dashboard);
      renderAll();
      showToast(`Verifica: ${res.verifiedCount} confermate, ${res.removedCount} stime rimosse, ${res.missedManualCount} manuali scadute.`, 'info');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('futureCancelBtn')?.addEventListener('click', () => {
    document.getElementById('futureEditId').value = '';
    document.getElementById('futureForm').reset();
    const scopeEl = document.getElementById('futureScope');
    if (scopeEl) scopeEl.value = isCoupleMode() ? 'couple' : 'personal';
    document.getElementById('futureSubmitBtn').textContent = 'Salva spesa futura';
    document.getElementById('futureCancelBtn').style.display = 'none';
  });

  document.getElementById('futureForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('futureSubmitBtn');
    const scopeVal = document.getElementById('futureScope')?.value || (isCoupleMode() ? 'couple' : 'personal');
    const contoPrevisto = scopeVal === 'couple' ? 'Revolut' : '';
    const payload = {
      id: document.getElementById('futureEditId').value || undefined,
      titolo: document.getElementById('futureTitle').value.trim(),
      importo: document.getElementById('futureAmount').value,
      dataPrevista: document.getElementById('futureDate').value,
      ricorrenza: document.getElementById('futureRecurrence').value,
      note: document.getElementById('futureNote').value.trim(),
      contoPrevisto,
      attiva: true,
    };
    const amt = round2(Math.abs(Number(payload.importo)));
    if (!payload.titolo || !Number.isFinite(amt) || amt <= 0 || !payload.dataPrevista) {
      showToast('Compila titolo, importo e data prevista.', 'error');
      return;
    }

    // Optimistic UI upsert
    const prevFuture = state.dashboard && Array.isArray(state.dashboard.futureExpenses)
      ? state.dashboard.futureExpenses.slice()
      : [];
    if (state.dashboard) {
      if (!Array.isArray(state.dashboard.futureExpenses)) state.dashboard.futureExpenses = [];
      const optEntry = {
        id: payload.id || `OPT_FUT_${Date.now()}`,
        titolo: payload.titolo,
        importo: amt,
        dataPrevista: payload.dataPrevista,
        ricorrenza: payload.ricorrenza || 'singola',
        note: payload.note || '',
        contoPrevisto,
        attiva: true,
        origine: 'Manuale',
        stato: 'Confermata',
      };
      const idx = payload.id ? state.dashboard.futureExpenses.findIndex((x) => x.id === payload.id) : -1;
      if (idx >= 0) state.dashboard.futureExpenses[idx] = { ...state.dashboard.futureExpenses[idx], ...optEntry };
      else state.dashboard.futureExpenses.push(optEntry);
    }
    document.getElementById('futureEditId').value = '';
    document.getElementById('futureForm').reset();
    const scopeEl = document.getElementById('futureScope');
    if (scopeEl) scopeEl.value = isCoupleMode() ? 'couple' : 'personal';
    document.getElementById('futureSubmitBtn').textContent = 'Salva spesa futura';
    document.getElementById('futureCancelBtn').style.display = 'none';
    state.ui.futureSubTab = 'confirmed';
    saveUiPrefs(state.ui);
    renderContantiView();

    btn.disabled = true;
    try {
      const res = await saveFutureExpense(state.settings, payload);
      applyFreshDashboard(res.dashboard);
      renderAll();
      showToast(contoPrevisto === 'Revolut' ? 'Spesa futura di coppia salvata.' : 'Spesa futura personale salvata.', 'success');
    } catch (err) {
      if (state.dashboard) state.dashboard.futureExpenses = prevFuture;
      renderContantiView();
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Sync & AI buttons
  document.getElementById('syncDriveBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('syncDriveBtn');
    btn.disabled = true;
    const prevText = btn.textContent;
    btn.textContent = 'Sincronizzazione...';
    try {
      const res = await syncDrive(state.settings);
      applyFreshDashboard(res.dashboard);
      const tasks = [loadReviewList({ resetPage: true })];
      if (state.ui.activeTab === 'panoramica') tasks.push(loadDetailAccountData());
      else if (state.ui.activeTab === 'contanti') tasks.push(loadRecentCash());
      await Promise.all(tasks);
      renderAll({ skipDetail: state.ui.activeTab === 'panoramica' });
      showToast(`Sync completato: ${res.sync.imported} nuovi movimenti.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  document.getElementById('categorizeAIBtn')?.addEventListener('click', runCategorizeAILoop);
  document.getElementById('stopAIBtn')?.addEventListener('click', () => {
    state.aiStopRequested = true;
  });

  document.getElementById('regenReportBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('regenReportBtn');
    btn.disabled = true;
    try {
      const res = await generateWeeklyReport(state.settings);
      applyFreshDashboard(res.dashboard);
      state.reportIndexWeekly = 0;
      state.ui.coachTab = 'weekly';
      saveUiPrefs(state.ui);
      renderAll();
      showToast('Nuovo report settimanale pronto.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('genMonthlyReportBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('genMonthlyReportBtn');
    btn.disabled = true;
    const prevTxt = btn.textContent;
    btn.textContent = 'Generazione...';
    try {
      const res = await generateMonthlyReport(state.settings);
      applyFreshDashboard(res.dashboard);
      state.reportIndexMonthly = 0;
      state.ui.coachTab = 'monthly';
      saveUiPrefs(state.ui);
      renderAll();
      showToast('Nuovo report mensile pronto.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevTxt;
    }
  });

  document.getElementById('reclassifyBtn')?.addEventListener('click', async () => {
    const ok = window.confirm('Vuoi aggiornare le regole alle 18 categorie (Casa unificata, Regali e Altro separati), riallineare i movimenti Partner e rimandare all’AI (con Google Search) solo le voci non coperte dalle regole? Le tue modifiche manuali saranno conservate.');
    if (!ok) return;
    const btn = document.getElementById('reclassifyBtn');
    btn.disabled = true;
    const prevTxt = btn.textContent;
    btn.textContent = 'Ricategorizzazione...';
    try {
      const res = await reclassifyTransactions(state.settings, { includeManual: false });
      applyFreshDashboard(res.dashboard);
      await Promise.all([loadReviewList({ resetPage: true }), loadDetailAccountData()]);
      renderAll();
      showToast(`Fatto: ${res.reclassifiedByRules || 0} da regole, ${res.partnerFixed || 0} Partner riallineati, ${res.queuedForAI || 0} in attesa AI.`, 'success');
      if (res.queuedForAI > 0 && state.settings.mode === 'live') {
        await runCategorizeAILoop();
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevTxt;
    }
  });

  document.getElementById('refineAltroBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('refineAltroBtn');
    btn.disabled = true;
    const prevTxt = btn.textContent;
    btn.textContent = 'Preparazione...';
    try {
      const res = await requeueAltroForSearch(state.settings);
      applyFreshDashboard(res.dashboard);
      await loadReviewList({ resetPage: true });
      renderAll();
      if (res.queuedForAI > 0) {
        showToast(`${res.queuedForAI} voci “Altro” rimesse in coda per ricerca Google Search AI.`, 'info');
        if (state.settings.mode === 'live') {
          await runCategorizeAILoop();
        }
      } else {
        showToast('Nessuna voce AI in “Altro” da riesaminare.', 'info');
      }
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevTxt;
    }
  });

  // Review Filters, Search & Pagination
  document.querySelectorAll('[data-review-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.reviewFilter = btn.dataset.reviewFilter;
      saveUiPrefs(state.ui);
      loadReviewList({ resetPage: true });
    });
  });

  document.getElementById('reviewLoadMoreBtn')?.addEventListener('click', () => {
    state.reviewPage++;
    loadReviewList({ resetPage: false });
  });

  let searchTimer = null;
  document.getElementById('reviewSearchInput')?.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.reviewSearch = e.target.value;
      loadReviewList({ resetPage: true });
    }, 220);
  });

  // Settings & Sync Modal
  document.getElementById('settingsBtn')?.addEventListener('click', () => openSettingsModal());
  document.querySelectorAll('[data-settings-tab]').forEach((btn) => {
    btn.addEventListener('click', () => setSettingsModalTab(btn.dataset.settingsTab));
  });
  document.getElementById('headerNetChipBtn')?.addEventListener('click', openPacReturnModal);
  document.getElementById('refreshLiveBtn')?.addEventListener('click', async () => {
    if (state.settings.mode !== 'live' || state.isRefreshingLive) return;
    await refreshLiveFromServer({ forceRefresh: true, showDoneToast: true });
  });
  // Liquid vs Total (+PAC) wealth toggle — targeted header + silos hero only
  document.querySelectorAll('[data-wealth-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.wealthMode === 'total' ? 'total' : 'liquid';
      if (state.ui.wealthViewMode === next) return;
      state.ui.wealthViewMode = next;
      saveUiPrefs(state.ui);
      renderHeader();
      renderSilosHeroAndGrid();
    });
  });

  // Hybrid Monthly Budget Editor Modal (follows global 50% Mio / 100% Coppia + Total Spread)
  document.getElementById('editBudgetBtn')?.addEventListener('click', () => openBudgetEditorModal());
  document.getElementById('openBudgetEditorTopBtn')?.addEventListener('click', () => openBudgetEditorModal());
  const closeBudgetModal = () => document.getElementById('budgetEditorModal')?.classList.remove('open');
  document.getElementById('closeBudgetEditorBtn')?.addEventListener('click', closeBudgetModal);
  document.getElementById('budgetEditorModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'budgetEditorModal') closeBudgetModal();
  });
  document.getElementById('budgetEditorSpreadBtn')?.addEventListener('click', () => {
    const inp = document.getElementById('budgetEditorTotalInput');
    const raw = String((inp && inp.value) || '').trim();
    if (!raw) {
      showToast('Inserisci il nuovo totale mensile da spalmare.', 'info');
      return;
    }
    spreadBudgetTotalToInputs(parseFloat(raw));
  });
  document.getElementById('budgetEditorTotalInput')?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      document.getElementById('budgetEditorSpreadBtn')?.click();
    }
  });
  document.querySelectorAll('#budgetEditorModal [data-budget-scale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const factor = Number(btn.dataset.budgetScale) || 1;
      const curSum = updateBudgetEditorSum();
      if (curSum <= 0) {
        showToast('Nessuna categoria attiva su cui applicare la variazione.', 'info');
        return;
      }
      const nextTarget = Math.max(0, Math.round(curSum * factor));
      const inp = document.getElementById('budgetEditorTotalInput');
      if (inp) inp.value = String(nextTarget);
      spreadBudgetTotalToInputs(nextTarget);
    });
  });
  document.getElementById('resetAllBudgetsBtn')?.addEventListener('click', () => {
    document.querySelectorAll('#budgetEditorList [data-budget-edit-cat]').forEach((inp) => {
      inp.value = '';
    });
    updateBudgetEditorSum();
    showToast('Tutti i campi riportati su media automatica. Premi "Salva" per applicare.', 'info');
  });
  document.getElementById('saveBudgetEditorBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('saveBudgetEditorBtn');
    const editMode = getActiveBudgetKey();
    const nextMap = {};
    document.querySelectorAll('#budgetEditorList [data-budget-edit-cat]').forEach((inp) => {
      const raw = String(inp.value || '').trim();
      if (raw === '') return;
      const num = parseFloat(raw);
      if (Number.isFinite(num) && num >= 0) {
        nextMap[inp.dataset.budgetEditCat] = round2(num);
      }
    });
    const payload = editMode === '100'
      ? { budget_mensili_custom_100: nextMap, budget_mensili_custom_100_all: nextMap }
      : { budget_mensili_custom_50: nextMap, budget_mensili_custom: nextMap };

    // Optimistic UI: close modal immediately and patch config in memory
    const cfg = state.dashboard && state.dashboard.config ? state.dashboard.config : null;
    const prevSnapshot = cfg ? {
      budget_mensili_custom: cfg.budget_mensili_custom,
      budget_mensili_custom_50: cfg.budget_mensili_custom_50,
      budget_mensili_custom_100: cfg.budget_mensili_custom_100,
      budget_mensili_custom_100_all: cfg.budget_mensili_custom_100_all,
    } : null;
    if (cfg) {
      Object.assign(cfg, payload);
    }
    closeBudgetModal();

    btn.disabled = true;
    try {
      const res = await saveConfigValues(state.settings, payload);
      applyFreshDashboard(res.dashboard);
      renderAnalisiKpisAndAlerts();
      renderHeader();
      const lbl = editMode === '100' ? 'Modalità Coppia' : 'Modalità Personale';
      showToast(`Budget mensili (${lbl}) salvati.`, 'success');
    } catch (err) {
      if (cfg && prevSnapshot) {
        Object.assign(cfg, prevSnapshot);
      }
      renderAnalisiKpisAndAlerts();
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('closeSettingsBtn')?.addEventListener('click', () => {
    document.getElementById('settingsModal').classList.remove('open');
  });
  document.getElementById('settingsModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'settingsModal') e.currentTarget.classList.remove('open');
  });
  document.getElementById('restoreDefaultUrlBtn')?.addEventListener('click', () => {
    const urlEl = document.getElementById('cfgApiUrl');
    if (urlEl) urlEl.value = DEFAULT_LIVE_API_URL;
    showToast('URL Backend predefinito ripristinato.', 'info');
  });

  // PAC Return Modal
  const closePacModal = () => document.getElementById('pacReturnModal')?.classList.remove('open');
  document.getElementById('closePacReturnBtn')?.addEventListener('click', closePacModal);
  document.getElementById('cancelPacReturnBtn')?.addEventListener('click', closePacModal);
  document.getElementById('pacReturnModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'pacReturnModal') closePacModal();
  });
  document.getElementById('pacModalReturnPct')?.addEventListener('input', updatePacModalPreview);
  document.getElementById('pacModalUseReturn')?.addEventListener('change', updatePacModalPreview);
  document.getElementById('savePacReturnBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('savePacReturnBtn');
    const pctVal = parseFloat(document.getElementById('pacModalReturnPct').value);
    const pct = Number.isFinite(pctVal) ? Math.max(-95, Math.min(500, round2(pctVal))) : 0;
    const useRet = Boolean(document.getElementById('pacModalUseReturn').checked);
    btn.disabled = true;
    try {
      const res = await saveConfigValues(state.settings, {
        pac_rendimento_attuale_pct: String(pct),
        pac_usa_rendimento_attuale: useRet,
      });
      applyFreshDashboard(res.dashboard);
      syncProjDraftFromDashboard();
      renderAll({ skipDetail: true });
      closePacModal();
      showToast(useRet ? `Rendimento TR (${formatPct(pct, { signed: true })}) applicato al Patrimonio.` : 'Patrimonio impostato sul solo capitale versato.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Mobile horizontal swipe gestures on main content (3 tabs)
  const mainEl = document.querySelector('main.app-main');
  if (mainEl) {
    let sx = 0;
    let sy = 0;
    let ignoreSwipe = false;
    mainEl.addEventListener('touchstart', (e) => {
      if (!e.touches || e.touches.length !== 1) { ignoreSwipe = true; return; }
      const tgt = e.target;
      ignoreSwipe = Boolean(tgt && tgt.closest && tgt.closest('.chart-box, input, select, textarea, .detail-top-bar, .wrap-pills, .chat-messages'));
      sx = e.touches[0].clientX;
      sy = e.touches[0].clientY;
    }, { passive: true });
    mainEl.addEventListener('touchend', (e) => {
      if (ignoreSwipe || !e.changedTouches || e.changedTouches.length !== 1) return;
      const dx = e.changedTouches[0].clientX - sx;
      const dy = e.changedTouches[0].clientY - sy;
      if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 1.6) return;
      const tabs = ['panoramica', 'prospetto', 'contanti'];
      const curIdx = tabs.indexOf(state.ui.activeTab);
      if (curIdx === -1) return;
      if (dx < 0 && curIdx < tabs.length - 1) switchTab(tabs[curIdx + 1]);
      else if (dx > 0 && curIdx > 0) switchTab(tabs[curIdx - 1]);
    }, { passive: true });
  }

  // Detail sub-tabs & Top limit (targeted sub-panel renders only!)
  document.querySelectorAll('[data-detail-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextSub = btn.dataset.detailSubtab;
      if (state.ui.detailSubTab === nextSub) return;
      state.ui.detailSubTab = nextSub;
      saveUiPrefs(state.ui);
      renderDetailActiveSubpanel();
    });
  });
  document.querySelectorAll('[data-top-limit]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const raw = btn.dataset.topLimit;
      state.ui.detailTopLimit = raw === 'all' ? 'all' : (parseInt(raw, 10) || 5);
      saveUiPrefs(state.ui);
      renderDetailTopExpenses();
    });
  });

  // Clear AI Chat
  document.getElementById('clearChatBtn')?.addEventListener('click', () => {
    state.chatHistory = [];
    saveChatHistory();
    renderAiChatMessages();
    showToast('Cronologia chat pulita.', 'info');
  });

  // Rules & Categories Manager Modal (debounced search)
  const debouncedRenderRulesModal = debounce(() => renderRulesManagerModal(), 120);
  document.getElementById('openRulesManagerBtn')?.addEventListener('click', openRulesManagerModal);
  document.getElementById('closeRulesManagerBtn')?.addEventListener('click', () => {
    state.editingCategoryName = '';
    document.getElementById('rulesManagerModal').classList.remove('open');
  });
  document.getElementById('rulesManagerModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'rulesManagerModal') {
      state.editingCategoryName = '';
      e.currentTarget.classList.remove('open');
    }
  });
  document.querySelectorAll('[data-rules-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.rulesModalTab = btn.dataset.rulesTab === 'categories' ? 'categories' : 'rules';
      state.editingCategoryName = '';
      saveUiPrefs(state.ui);
      renderRulesManagerModal();
    });
  });
  document.querySelectorAll('[data-rule-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ruleMgrFilter = btn.dataset.ruleFilter === 'all' ? 'all' : 'mine';
      renderRulesManagerModal();
    });
  });
  document.getElementById('ruleMgrSearch')?.addEventListener('input', (e) => {
    state.ruleMgrSearch = e.target.value || '';
    debouncedRenderRulesModal();
  });
  document.getElementById('ruleMgrForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('ruleMgrSubmitBtn');
    const pattern = document.getElementById('ruleMgrPattern').value.trim();
    const categoria = document.getElementById('ruleMgrCategory').value;
    const applyExisting = document.getElementById('ruleMgrApplyExisting').checked;
    if (!pattern) {
      showToast('Inserisci un pattern valido.', 'error');
      return;
    }
    btn.disabled = true;
    try {
      const res = await saveRule(state.settings, { pattern, categoria, applyExisting });
      applyFreshDashboard(res.dashboard);
      document.getElementById('ruleMgrPattern').value = '';
      renderRulesManagerModal();
      const tasks = [];
      if (document.getElementById('settingsModal')?.classList.contains('open')) tasks.push(loadReviewList({ resetPage: false }));
      if (state.ui.activeTab === 'panoramica') tasks.push(loadDetailAccountData());
      if (tasks.length > 0) await Promise.all(tasks);
      renderAll({ skipDetail: state.ui.activeTab === 'panoramica' });
      showToast(
        applyExisting
          ? `Regola salvata (${res.updatedCount || 0} movimenti aggiornati).`
          : 'Regola salvata.',
        'success'
      );
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
  document.getElementById('customCategoryForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const input = document.getElementById('customCategoryInput');
    const btn = document.getElementById('customCategorySubmitBtn');
    const name = input.value.trim();
    if (!name || name.length < 2) {
      showToast('Inserisci un nome categoria valido (almeno 2 caratteri).', 'error');
      return;
    }
    btn.disabled = true;
    try {
      const res = await addCustomCategory(state.settings, name);
      applyFreshDashboard(res.dashboard);
      input.value = '';
      renderRulesManagerModal();
      populateCashCategorySelect();
      renderAll({ skipDetail: true });
      showToast(`Categoria "${name}" aggiunta.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const tempMode = btn.dataset.mode;
      document.getElementById('modeDemoBtn').classList.toggle('active', tempMode === 'demo');
      document.getElementById('modeLiveBtn').classList.toggle('active', tempMode === 'live');
    });
  });

  document.getElementById('testConnBtn')?.addEventListener('click', async () => {
    const status = document.getElementById('testConnStatus');
    const url = (document.getElementById('cfgApiUrl')?.value || '').trim() || DEFAULT_LIVE_API_URL;
    status.textContent = 'Verifica...';
    try {
      const res = await pingBackend(url);
      status.textContent = `OK (v${res.version || '2.6.0'})`;
      status.style.color = 'var(--contanti)';
    } catch (err) {
      status.textContent = `Errore: ${err.message}`;
      status.style.color = 'var(--danger)';
    }
  });

  document.getElementById('saveSettingsBtn')?.addEventListener('click', async () => {
    const prevMode = state.settings.mode;
    const prevUrl = state.settings.apiUrl;
    const modeActive = document.getElementById('modeLiveBtn').classList.contains('active') ? 'live' : 'demo';
    const rawUrl = (document.getElementById('cfgApiUrl')?.value || '').trim();
    const nextSettings = {
      mode: modeActive,
      apiUrl: rawUrl || DEFAULT_LIVE_API_URL,
      appToken: document.getElementById('cfgAppToken').value.trim(),
    };
    if (prevMode !== nextSettings.mode || prevUrl !== nextSettings.apiUrl) {
      clearLiveDashboardCache();
      invalidateClientCaches();
      state.liveCacheStatus = 'none';
      state.liveCacheSavedAt = '';
      state.detailParamsKey = '';
      state.cashLoadedOnce = false;
      state.reviewLoadedOnce = false;
    }
    state.settings = nextSettings;
    saveSettings(nextSettings);

    try {
      document.getElementById('settingsModal').classList.remove('open');
      await loadAllData();
      showToast('Impostazioni salvate.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('resetDemoBtn')?.addEventListener('click', async () => {
    resetDemoState();
    clearLiveDashboardCache();
    invalidateClientCaches();
    state.liveCacheStatus = 'none';
    state.liveCacheSavedAt = '';
    state.detailParamsKey = '';
    state.cashLoadedOnce = false;
    state.reviewLoadedOnce = false;
    state.chatHistory = [];
    saveChatHistory();
    state.settings = { ...state.settings, mode: 'demo' };
    saveSettings(state.settings);
    document.getElementById('settingsModal').classList.remove('open');
    await loadAllData();
    showToast('Dati Demo ripristinati.', 'success');
  });

  // Rule Modal (with Optimistic UI category patch + rollback)
  const closeRuleModal = () => {
    document.getElementById('ruleModal').classList.remove('open');
    state.pendingRuleChange = null;
  };
  document.getElementById('closeRuleModalBtn')?.addEventListener('click', closeRuleModal);
  document.getElementById('ruleModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'ruleModal') closeRuleModal();
  });

  const applyCategoryChangeOptimistic = async ({ saveRuleObj = null } = {}) => {
    if (!state.pendingRuleChange) return;
    const { idHash, newCategory, tx, source } = state.pendingRuleChange;
    const oldCategory = tx ? tx.Categoria : '';
    document.getElementById('ruleModal').classList.remove('open');
    state.pendingRuleChange = null;

    // Optimistic UI: patch local detail row & review row immediately
    const detRow = state.detailResult && Array.isArray(state.detailResult.transactions)
      ? state.detailResult.transactions.find((x) => x.id === idHash && !x.isFee)
      : null;
    const revRow = state.reviewItems.find((x) => x.ID_Hash === idHash);
    if (detRow) detRow.category = newCategory;
    if (revRow) {
      revRow.Categoria = newCategory;
      revRow.Fonte_Categoria = 'Manuale';
      revRow.Flag_Verifica = '';
    }
    // Immediate pill update in DOM
    document.querySelectorAll(`[data-pick-cat="${CSS.escape(idHash)}"]`).forEach((btn) => {
      const lbl = btn.querySelector('.cat-pill-label');
      const dot = btn.querySelector('.dot');
      if (lbl) lbl.textContent = newCategory;
      if (dot) dot.style.background = getCategoryColor(newCategory);
    });

    try {
      const payload = saveRuleObj
        ? { idHash, category: newCategory, saveRule: saveRuleObj }
        : { idHash, category: newCategory };
      const res = await updateTransactionCategory(state.settings, payload);
      applyFreshDashboard(res.dashboard);
      const tasks = [];
      if (source === 'review' || document.getElementById('settingsModal')?.classList.contains('open')) {
        tasks.push(loadReviewList({ resetPage: false }));
      }
      if (state.ui.activeTab === 'panoramica') {
        tasks.push(loadDetailAccountData());
      }
      if (tasks.length > 0) await Promise.all(tasks);
      renderAll({ skipDetail: state.ui.activeTab === 'panoramica' });
      showToast(
        saveRuleObj ? `Regola salvata (${res.updatedCount} movimenti aggiornati).` : 'Categoria aggiornata.',
        'success'
      );
    } catch (err) {
      // Rollback on failure
      if (detRow && oldCategory) detRow.category = oldCategory;
      if (revRow && oldCategory) revRow.Categoria = oldCategory;
      document.querySelectorAll(`[data-pick-cat="${CSS.escape(idHash)}"]`).forEach((btn) => {
        const lbl = btn.querySelector('.cat-pill-label');
        const dot = btn.querySelector('.dot');
        if (lbl && oldCategory) lbl.textContent = oldCategory;
        if (dot && oldCategory) dot.style.background = getCategoryColor(oldCategory);
      });
      showToast(err.message, 'error');
    }
  };

  document.getElementById('skipSaveRuleBtn')?.addEventListener('click', () => {
    applyCategoryChangeOptimistic({ saveRuleObj: null });
  });

  document.getElementById('confirmSaveRuleBtn')?.addEventListener('click', () => {
    const pattern = document.getElementById('rulePatternInput').value.trim();
    const applyExisting = document.getElementById('ruleApplyExisting').checked;
    if (!pattern) {
      showToast('Inserisci un pattern valido.', 'error');
      return;
    }
    applyCategoryChangeOptimistic({ saveRuleObj: { pattern, applyExisting } });
  });

  // Ricerca testuale diretta nell'Ispettore Movimenti
  const debouncedDetailSearch = debounce((val) => {
    state.detailTxSearch = String(val || '');
    state.detailVisibleCount = DETAIL_TX_INITIAL_LIMIT;
    renderDetailTxList();
  }, 120);
  document.getElementById('detailTxSearchInput')?.addEventListener('input', (e) => {
    debouncedDetailSearch(e.target.value);
  });

  // Obiettivo Fondo Emergenza (BBVA)
  document.getElementById('efGoalBtn')?.addEventListener('click', openEfGoalModal);
  document.getElementById('assetAllocActionNote')?.addEventListener('click', (e) => {
    if (e.target.closest('[data-silo-action="ef-goal"]')) { e.preventDefault(); openEfGoalModal(); }
  });
  document.getElementById('closeEfGoalBtn')?.addEventListener('click', closeEfGoalModal);
  document.getElementById('efGoalModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'efGoalModal') closeEfGoalModal();
  });
  document.getElementById('efModalTarget')?.addEventListener('input', updateEfGoalPreview);
  document.getElementById('efModalDate')?.addEventListener('input', updateEfGoalPreview);
  document.getElementById('efMonthsPresets')?.addEventListener('click', (e) => {
    const b = e.target.closest('[data-ef-preset]');
    const aa = state.dashboard && state.dashboard.assetAllocation;
    if (!b || !aa) return;
    document.getElementById('efModalTarget').value = String(Math.round((aa.monthlyExpenses || 0) * Number(b.dataset.efPreset)));
    updateEfGoalPreview();
  });
  const saveEfGoal = async (reset) => {
    const btn = document.getElementById(reset ? 'resetEfGoalBtn' : 'saveEfGoalBtn');
    const tgt = reset ? '' : String(Math.max(0, round2(parseFloat(document.getElementById('efModalTarget').value) || 0)));
    const date = reset ? '' : (document.getElementById('efModalDate').value || '');
    btn.disabled = true;
    try {
      const res = await saveConfigValues(state.settings, {
        fondo_emergenza_target_eur: tgt === '0' ? '' : tgt,
        fondo_emergenza_data_obiettivo: date,
      });
      applyFreshDashboard(res.dashboard);
      renderAll({ skipDetail: true });
      closeEfGoalModal();
      showToast(reset ? 'Obiettivo Fondo Emergenza in automatico.' : 'Obiettivo Fondo Emergenza salvato.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  };
  document.getElementById('saveEfGoalBtn')?.addEventListener('click', () => saveEfGoal(false));
  document.getElementById('resetEfGoalBtn')?.addEventListener('click', () => saveEfGoal(true));

  // Form aggiunta Spesa Fissa manuale
  const fixedForm = document.getElementById('fixedExpenseForm');
  const toggleFixedFormBtn = document.getElementById('toggleFixedFormBtn');
  toggleFixedFormBtn?.addEventListener('click', () => {
    if (!fixedForm) return;
    const isOpen = fixedForm.style.display !== 'none';
    fixedForm.style.display = isOpen ? 'none' : 'grid';
    if (!isOpen) {
      populateFixedCategorySelect();
      document.getElementById('fixedTitle')?.focus();
    }
  });
  document.getElementById('fixedCancelBtn')?.addEventListener('click', () => {
    if (fixedForm) {
      fixedForm.reset();
      delete fixedForm.dataset.userTouched;
      fixedForm.style.display = 'none';
    }
  });
  document.getElementById('fixedScope')?.addEventListener('change', () => {
    if (fixedForm) fixedForm.dataset.userTouched = '1';
  });
  fixedForm?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const dash = state.dashboard;
    if (!dash) return;
    const titolo = String(document.getElementById('fixedTitle')?.value || '').trim();
    const importo = round2(Number(document.getElementById('fixedAmount')?.value || 0));
    const ricorrenza = String(document.getElementById('fixedRecurrence')?.value || 'mensile');
    const scope = String(document.getElementById('fixedScope')?.value || 'personal');
    const categoria = String(document.getElementById('fixedCategory')?.value || 'Casa');
    if (!titolo || !Number.isFinite(importo) || importo <= 0) {
      showToast('Inserisci nome e importo validi.', 'error');
      return;
    }
    const saveBtn = document.getElementById('fixedSaveBtn');
    if (saveBtn) saveBtn.disabled = true;
    try {
      const prev = (dash.config && Array.isArray(dash.config.spese_fisse_manuali)) ? dash.config.spese_fisse_manuali.slice() : [];
      const next = [...prev, {
        id: `mf_${Date.now().toString(36)}`,
        titolo,
        importo,
        ricorrenza,
        scope,
        categoria,
      }];
      const res = await saveConfigValues(state.settings, { spese_fisse_manuali: next });
      applyFreshDashboard(res.dashboard);
      fixedForm.reset();
      delete fixedForm.dataset.userTouched;
      fixedForm.style.display = 'none';
      renderAll({ skipDetail: true });
      showToast('Spesa fissa aggiunta.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      if (saveBtn) saveBtn.disabled = false;
    }
  });

  document.getElementById('restoreExcludedFixedBtn')?.addEventListener('click', async (e) => {
    const btn = e.currentTarget;
    btn.disabled = true;
    try {
      const res = await saveConfigValues(state.settings, { spese_fisse_escluse: [] });
      applyFreshDashboard(res.dashboard);
      renderAll({ skipDetail: true });
      showToast('Spese fisse nascoste ripristinate.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });
}

function bindDelegatedEvents() {
  // 1. Shared Category Picker Modal
  document.getElementById('closeCatPickerBtn')?.addEventListener('click', closeCatPickerModal);
  document.getElementById('catPickerModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'catPickerModal') closeCatPickerModal();
  });
  const debouncedCatPickerFilter = debounce((val) => renderCatPickerList(val), 80);
  document.getElementById('catPickerSearch')?.addEventListener('input', (e) => {
    debouncedCatPickerFilter(e.target.value);
  });
  document.getElementById('catPickerList')?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-cat-choice]');
    if (!btn || !state.catPickerTarget) return;
    const chosen = btn.dataset.catChoice;
    const { idHash, currentCategory, desc, source } = state.catPickerTarget;
    closeCatPickerModal();
    if (chosen && chosen !== currentCategory) {
      openRuleModalForCategoryChange({ idHash, newCategory: chosen, desc, oldCategory: currentCategory, source });
    }
  });

  // 2. Silos Grid (PAC click + long-press / tasto destro mini-menu su ogni silos)
  const silosGrid = document.getElementById('silosGrid');
  let _siloPressTimer = null;
  let _siloPressStartX = 0;
  let _siloPressStartY = 0;
  let _siloPressCol = null;
  let _siloSuppressNextClick = false;

  const cancelSiloPress = () => {
    if (_siloPressTimer) {
      clearTimeout(_siloPressTimer);
      _siloPressTimer = null;
    }
    if (_siloPressCol) {
      _siloPressCol.classList.remove('silo-pressing');
      _siloPressCol = null;
    }
  };

  silosGrid?.addEventListener('pointerdown', (e) => {
    if (e.button && e.button !== 0) return;
    const col = e.target.closest('.silo-col[data-silo-key]');
    if (!col) return;
    cancelSiloPress();
    _siloPressCol = col;
    _siloPressStartX = e.clientX || 0;
    _siloPressStartY = e.clientY || 0;
    col.classList.add('silo-pressing');
    const siloKey = col.dataset.siloKey;
    _siloPressTimer = setTimeout(() => {
      _siloPressTimer = null;
      if (_siloPressCol) _siloPressCol.classList.remove('silo-pressing');
      _siloPressCol = null;
      _siloSuppressNextClick = true;
      setTimeout(() => { _siloSuppressNextClick = false; }, 350);
      if (navigator.vibrate) {
        try { navigator.vibrate(18); } catch (_) {}
      }
      openSiloActionMenu(siloKey);
    }, 450);
  });

  silosGrid?.addEventListener('pointermove', (e) => {
    if (!_siloPressTimer) return;
    const dx = Math.abs((e.clientX || 0) - _siloPressStartX);
    const dy = Math.abs((e.clientY || 0) - _siloPressStartY);
    if (dx > 10 || dy > 10) cancelSiloPress();
  });

  silosGrid?.addEventListener('pointerup', cancelSiloPress);
  silosGrid?.addEventListener('pointercancel', cancelSiloPress);
  silosGrid?.addEventListener('pointerleave', cancelSiloPress);

  silosGrid?.addEventListener('contextmenu', (e) => {
    const col = e.target.closest('.silo-col[data-silo-key]');
    if (!col) return;
    e.preventDefault();
    cancelSiloPress();
    openSiloActionMenu(col.dataset.siloKey);
  });

  silosGrid?.addEventListener('click', (e) => {
    if (_siloSuppressNextClick) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.target.closest('[data-silo-action="pac-return"]')) openPacReturnModal();
    if (e.target.closest('[data-silo-action="ef-goal"]')) { e.preventDefault(); openEfGoalModal(); }
  });
  silosGrid?.addEventListener('keydown', (e) => {
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-silo-action="pac-return"]')) {
      e.preventDefault();
      openPacReturnModal();
    }
    if ((e.key === 'Enter' || e.key === ' ') && e.target.closest('[data-silo-action="ef-goal"]')) {
      e.preventDefault();
      openEfGoalModal();
    }
  });

  // 3. Categories List (Explore Spending drill-down)
  const catList = document.getElementById('categoriesListEl');
  catList?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-select-detail-cat]');
    if (row) drillDownToCategory(row.dataset.selectDetailCat, null, { scroll: false });
  });
  catList?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const row = e.target.closest('[data-select-detail-cat]');
      if (row) {
        e.preventDefault();
        drillDownToCategory(row.dataset.selectDetailCat, null, { scroll: false });
      }
    }
  });

  // 4. Detail Active Chips (clear category chip)
  document.getElementById('detailActiveChips')?.addEventListener('click', (e) => {
    if (e.target.closest('#chipClearCatBtn')) {
      state.ui.detailCategory = 'all';
      saveUiPrefs(state.ui);
      loadDetailAccountData();
    }
  });

  // 6. Detail Transactions List (category picker, forfait toggle, incremental load more)
  document.getElementById('detailTxList')?.addEventListener('click', (e) => {
    const moreBtn = e.target.closest('[data-detail-load-more]');
    if (moreBtn) {
      const prevCount = state.detailVisibleCount;
      state.detailVisibleCount = prevCount + DETAIL_TX_PAGE_STEP;
      renderDetailTxList({ appendOnly: true, prevCount });
      return;
    }
    const forfaitBtn = e.target.closest('[data-toggle-forfait-tx]');
    if (forfaitBtn) {
      toggleForfaitTx(forfaitBtn.dataset.toggleForfaitTx, forfaitBtn);
      return;
    }
    const pickBtn = e.target.closest('[data-pick-cat]');
    if (pickBtn) {
      const idHash = pickBtn.dataset.pickCat;
      const rowObj = (state.detailSortedRows || []).find((x) => x.id === idHash && !x.isFee);
      if (!rowObj) return;
      openCatPickerModal({
        idHash,
        currentCategory: rowObj.category,
        desc: rowObj.desc,
        source: 'detail',
      });
    }
  });

  // 7. Budget Content (drill-down to current month category)
  const budgetBox = document.getElementById('budgetContent');
  const activateBudgetRow = (row) => {
    const budget = getActiveBudgetObj();
    if (!budget || !row) return;
    const cat = row.dataset.budgetCat;
    const monthStart = `${budget.month}-01`;
    state.ui.exploreMode = 'spending';
    state.ui.detailCategory = cat;
    state.ui.detailAccount = 'all';
    state.ui.detailPreset = 'custom';
    state.ui.detailStartDate = monthStart;
    state.ui.detailEndDate = budget.referenceDate || todayIso();
    state.ui.detailSubTab = 'transactions';
    saveUiPrefs(state.ui);
    if (isSectionCollapsed('detailConti')) setSectionCollapsed('detailConti', false);
    if (isSectionCollapsed('detailInspector')) setSectionCollapsed('detailInspector', false);
    state.scrollToDetailTx = true;
    loadDetailAccountData();
  };
  budgetBox?.addEventListener('click', (e) => {
    const row = e.target.closest('[data-budget-cat]');
    if (row) activateBudgetRow(row);
  });
  budgetBox?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const row = e.target.closest('[data-budget-cat]');
      if (row) { e.preventDefault(); activateBudgetRow(row); }
    }
  });

  // 8. Budget Editor List (delegated input + auto reset)
  const budgetEdList = document.getElementById('budgetEditorList');
  budgetEdList?.addEventListener('input', (e) => {
    if (e.target.matches('[data-budget-edit-cat]')) updateBudgetEditorSum();
  });
  budgetEdList?.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-budget-reset-cat]');
    if (!btn) return;
    const cat = btn.dataset.budgetResetCat;
    const inp = budgetEdList.querySelector(`[data-budget-edit-cat="${CSS.escape(cat)}"]`);
    if (inp) inp.value = '';
    updateBudgetEditorSum();
  });

  // 9. Couple Balance Content (Optimistic defer toggle)
  document.getElementById('kpiCoupleBalanceBox')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-defer-couple-tx]');
    if (!btn || !state.dashboard) return;
    const dash = state.dashboard;
    const txId = btn.dataset.deferCoupleTx;
    const targetYm = btn.dataset.deferNext || '';
    const prevMap = { ...((dash.config && dash.config.couple_transfer_month_overrides) || {}) };
    const nextMap = { ...prevMap };
    if (targetYm) nextMap[txId] = targetYm;
    else delete nextMap[txId];

    // Optimistic UI
    if (!dash.config) dash.config = {};
    dash.config.couple_transfer_month_overrides = nextMap;
    const tr = dash.currentMonthCoupleBalance && Array.isArray(dash.currentMonthCoupleBalance.transfers)
      ? dash.currentMonthCoupleBalance.transfers.find((x) => x.id === txId)
      : null;
    const prevDeferred = tr ? tr.isDeferred : false;
    if (tr) {
      tr.isDeferred = Boolean(targetYm);
      tr.effectiveMonth = targetYm || dash.currentMonthCoupleBalance.month;
    }
    renderCoupleBalanceCard();

    try {
      const res = await saveConfigValues(state.settings, { couple_transfer_month_overrides: nextMap });
      applyFreshDashboard(res.dashboard);
      renderCoupleBalanceCard();
      renderHeader();
      showToast(targetYm ? `Versamento spostato come anticipo per ${targetYm}.` : 'Versamento riportato nel mese corrente.', 'success');
    } catch (err) {
      if (state.dashboard && state.dashboard.config) state.dashboard.config.couple_transfer_month_overrides = prevMap;
      if (tr) tr.isDeferred = prevDeferred;
      renderCoupleBalanceCard();
      showToast(err.message, 'error');
    }
  });

  // 10. Forfait Banner (mode switch + unflag)
  document.getElementById('forfaitBannerEl')?.addEventListener('click', (e) => {
    const modeBtn = e.target.closest('[data-forfait-mode]');
    if (modeBtn) {
      setForfaitModeOptimistic(modeBtn.dataset.forfaitMode);
      return;
    }
    const unflagBtn = e.target.closest('[data-unflag-forfait]');
    if (unflagBtn) {
      toggleForfaitTx(unflagBtn.dataset.unflagForfait, unflagBtn);
    }
  });

  // 11. Monthly Alerts Container
  const alertsEl = document.getElementById('alertsContainer');
  alertsEl?.addEventListener('click', (e) => {
    const item = e.target.closest('[data-jump-alert-cat]');
    if (item) drillDownToCategory(item.dataset.jumpAlertCat, '1m', { scroll: true });
  });
  alertsEl?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      const item = e.target.closest('[data-jump-alert-cat]');
      if (item) { e.preventDefault(); drillDownToCategory(item.dataset.jumpAlertCat, '1m', { scroll: true }); }
    }
  });

  // 12. Period Trends Box (window pills, jump cat, custom dates)
  const trendsBox = document.getElementById('categoryTrendsSection');
  trendsBox?.addEventListener('click', (e) => {
    const winBtn = e.target.closest('[data-trend-window]');
    if (winBtn) {
      state.ui.trendAlertWindow = winBtn.dataset.trendWindow;
      saveUiPrefs(state.ui);
      loadPeriodTrends();
      return;
    }
    const jumpBtn = e.target.closest('[data-jump-trend-cat]');
    if (jumpBtn) {
      const win = state.ui.trendAlertWindow || '3m';
      drillDownToCategory(jumpBtn.dataset.jumpTrendCat, win === 'custom' ? '3m' : win, { scroll: true });
    }
  });
  trendsBox?.addEventListener('change', (e) => {
    if (e.target.id === 'trendStartInput') {
      state.ui.trendCustomStart = e.target.value;
      saveUiPrefs(state.ui);
      loadPeriodTrends();
    } else if (e.target.id === 'trendEndInput') {
      state.ui.trendCustomEnd = e.target.value;
      saveUiPrefs(state.ui);
      loadPeriodTrends();
    }
  });

  // 13. AI Coach Box (prev/next report & empty generate monthly)
  document.getElementById('aiCoachBox')?.addEventListener('click', async (e) => {
    const navBtn = e.target.closest('[data-report-dir]');
    if (navBtn) {
      const key = navBtn.dataset.reportKey;
      if (navBtn.dataset.reportDir === 'prev') state[key]++;
      else state[key]--;
      renderAiCoachSection();
      return;
    }
    const genBtn = e.target.closest('#emptyGenMonthlyBtn');
    if (genBtn) {
      genBtn.disabled = true;
      genBtn.textContent = 'Generazione...';
      try {
        const res = await generateMonthlyReport(state.settings);
        applyFreshDashboard(res.dashboard);
        state.reportIndexMonthly = 0;
        renderAiCoachSection();
        renderHeader();
        showToast('Report mensile pronto.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        genBtn.disabled = false;
        genBtn.textContent = 'Genera Report Mensile ora';
      }
    }
  });

  // 14. Recent Cash List (edit & optimistic delete)
  document.getElementById('recentCashList')?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-cash]');
    if (editBtn) {
      const tx = state.recentCashItems.find((x) => x.ID_Hash === editBtn.dataset.editCash);
      if (!tx) return;
      state.cashDirection = tx.Importo_Netto >= 0 ? 'Entrata' : 'Uscita';
      document.getElementById('cashDirOutBtn')?.classList.toggle('active', state.cashDirection === 'Uscita');
      document.getElementById('cashDirInBtn')?.classList.toggle('active', state.cashDirection === 'Entrata');
      populateCashCategorySelect();
      document.getElementById('cashEditId').value = tx.ID_Hash;
      document.getElementById('cashAmount').value = String(Math.abs(tx.Importo_Netto));
      document.getElementById('cashDate').value = tx.Data || todayIso();
      const catSel = document.getElementById('cashCategory');
      if (catSel && tx.Categoria) catSel.value = tx.Categoria;
      document.getElementById('cashNote').value = tx.Descrizione || '';
      document.getElementById('cashSubmitBtn').textContent = 'Aggiorna movimento contanti';
      document.getElementById('cashCancelEditBtn').style.display = 'inline-flex';
      document.getElementById('cashForm')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
      return;
    }
    const delBtn = e.target.closest('[data-del-cash]');
    if (delBtn) {
      const tx = state.recentCashItems.find((x) => x.ID_Hash === delBtn.dataset.delCash);
      if (!tx) return;
      const ok = window.confirm(`Eliminare "${tx.Descrizione}" (${formatEur(tx.Importo_Netto, { signed: true })} del ${formatDateIT(tx.Data)})?`);
      if (!ok) return;

      const prevItems = state.recentCashItems.slice();
      const prevBal = state.dashboard && state.dashboard.silosBase ? state.dashboard.silosBase.contanti : 0;
      state.recentCashItems = state.recentCashItems.filter((x) => x.ID_Hash !== tx.ID_Hash);
      if (state.dashboard && state.dashboard.silosBase) {
        state.dashboard.silosBase.contanti = round2(prevBal - (Number(tx.Importo_Netto) || 0));
      }
      if (document.getElementById('cashEditId')?.value === tx.ID_Hash) resetCashForm();
      renderContantiView();
      renderHeader();

      try {
        const res = await deleteCashTransaction(state.settings, tx.ID_Hash);
        applyFreshDashboard(res.dashboard);
        await loadRecentCash();
        renderAll();
        showToast('Movimento contanti eliminato.', 'info');
      } catch (err) {
        state.recentCashItems = prevItems;
        if (state.dashboard && state.dashboard.silosBase) state.dashboard.silosBase.contanti = prevBal;
        renderContantiView();
        renderHeader();
        showToast(err.message, 'error');
      }
    }
  });

  // 15. Future Expenses List (confirm/dismiss predicted, edit, optimistic delete)
  document.getElementById('futureExpensesList')?.addEventListener('click', async (e) => {
    const dash = state.dashboard;
    if (!dash) return;

    const confBtn = e.target.closest('[data-confirm-pred]');
    if (confBtn) {
      const predicted = dash.predictedFutureExpenses || [];
      const p = predicted.find((x) => x.patternKey === confBtn.dataset.confirmPred);
      if (!p) return;
      const amt = state.ui.shareMode === '50' ? p.medianAmount50 : p.medianAmount100;
      const prevPred = predicted.slice();
      const prevFut = (dash.futureExpenses || []).slice();
      dash.predictedFutureExpenses = predicted.filter((x) => x.patternKey !== p.patternKey);
      renderContantiView();
      renderHeader();
      try {
        const res = await confirmPredictedExpense(state.settings, {
          patternKey: p.patternKey,
          titolo: p.titolo,
          importo: amt,
          dataPrevista: p.nextDate,
          ricorrenza: p.ricorrenza,
          account: p.account,
          category: p.category,
        });
        applyFreshDashboard(res.dashboard);
        renderAll();
        showToast(`"${p.titolo}" aggiunta alle confermate.`, 'success');
      } catch (err) {
        if (state.dashboard) {
          state.dashboard.predictedFutureExpenses = prevPred;
          state.dashboard.futureExpenses = prevFut;
        }
        renderContantiView();
        renderHeader();
        showToast(err.message, 'error');
      }
      return;
    }

    const disBtn = e.target.closest('[data-dismiss-pred]');
    if (disBtn) {
      const key = disBtn.dataset.dismissPred;
      const prevPred = (dash.predictedFutureExpenses || []).slice();
      dash.predictedFutureExpenses = prevPred.filter((x) => x.patternKey !== key);
      renderContantiView();
      renderHeader();
      try {
        const res = await dismissPredictedExpense(state.settings, key);
        applyFreshDashboard(res.dashboard);
        renderAll();
        showToast('Stima scartata.', 'info');
      } catch (err) {
        if (state.dashboard) state.dashboard.predictedFutureExpenses = prevPred;
        renderContantiView();
        renderHeader();
        showToast(err.message, 'error');
      }
      return;
    }

    const editBtn = e.target.closest('[data-edit-future]');
    if (editBtn) {
      const item = (dash.futureExpenses || []).find((x) => x.id === editBtn.dataset.editFuture);
      if (!item) return;
      document.getElementById('futureEditId').value = item.id;
      document.getElementById('futureTitle').value = item.titolo;
      document.getElementById('futureAmount').value = String(item.importo);
      document.getElementById('futureDate').value = item.dataPrevista;
      document.getElementById('futureRecurrence').value = item.ricorrenza;
      document.getElementById('futureNote').value = item.note || '';
      const scopeEl = document.getElementById('futureScope');
      if (scopeEl) {
        scopeEl.value = String(item.contoPrevisto || item.conto || '').trim() === 'Revolut' ? 'couple' : 'personal';
      }
      document.getElementById('futureSubmitBtn').textContent = 'Aggiorna spesa';
      document.getElementById('futureCancelBtn').style.display = 'inline-flex';
      document.getElementById('futureTitle').focus();
      return;
    }

    const delBtn = e.target.closest('[data-del-future]');
    if (delBtn) {
      const id = delBtn.dataset.delFuture;
      const prevFut = (dash.futureExpenses || []).slice();
      dash.futureExpenses = prevFut.filter((x) => x.id !== id);
      renderContantiView();
      try {
        const res = await deleteFutureExpense(state.settings, id);
        applyFreshDashboard(res.dashboard);
        renderAll();
        showToast('Spesa futura eliminata.', 'success');
      } catch (err) {
        if (state.dashboard) state.dashboard.futureExpenses = prevFut;
        renderContantiView();
        showToast(err.message, 'error');
      }
    }
  });

  // 16. Category Proposals Box
  document.getElementById('categoryProposalsBox')?.addEventListener('click', async (e) => {
    const appBtn = e.target.closest('[data-prop-approve]');
    if (appBtn) {
      appBtn.disabled = true;
      try {
        const res = await resolveCategoryProposal(state.settings, { id: appBtn.dataset.propApprove, decision: 'approve' });
        applyFreshDashboard(res.dashboard);
        await loadReviewList({ resetPage: true });
        renderAll();
        showToast(`Categoria "${res.approvedName}" approvata (${res.updatedTx} mov.).`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        appBtn.disabled = false;
      }
      return;
    }
    const rejBtn = e.target.closest('[data-prop-reject]');
    if (rejBtn) {
      rejBtn.disabled = true;
      try {
        const res = await resolveCategoryProposal(state.settings, { id: rejBtn.dataset.propReject, decision: 'reject' });
        applyFreshDashboard(res.dashboard);
        renderAll();
        showToast('Proposta rifiutata.', 'info');
      } catch (err) {
        showToast(err.message, 'error');
        rejBtn.disabled = false;
      }
    }
  });

  // 17. Rules Manager List & All Categories List
  document.getElementById('rulesManagerList')?.addEventListener('click', async (e) => {
    const btn = e.target.closest('[data-del-rule]');
    if (!btn || !state.dashboard) return;
    const id = btn.dataset.delRule;
    const rObj = (state.dashboard.rules || []).find((x) => x.id === id);
    if (!rObj) return;
    if (!window.confirm(`Eliminare la regola "${rObj.pattern}" → "${rObj.categoria}"?`)) return;
    btn.disabled = true;
    try {
      const res = await deleteRule(state.settings, id);
      applyFreshDashboard(res.dashboard);
      renderRulesManagerModal();
      renderSyncView();
      showToast('Regola eliminata.', 'info');
    } catch (err) {
      showToast(err.message, 'error');
      btn.disabled = false;
    }
  });

  const catMgrList = document.getElementById('allCategoriesList');
  catMgrList?.addEventListener('click', async (e) => {
    const editBtn = e.target.closest('[data-edit-cat]');
    if (editBtn) {
      state.editingCategoryName = editBtn.dataset.editCat;
      renderRulesManagerModal();
      const inp = catMgrList.querySelector('[data-rename-cat-input]');
      if (inp) { inp.focus(); inp.select(); }
      return;
    }
    const cancelBtn = e.target.closest('[data-cancel-rename-cat]');
    if (cancelBtn) {
      state.editingCategoryName = '';
      renderRulesManagerModal();
      return;
    }
    const saveBtn = e.target.closest('[data-save-rename-cat]');
    if (saveBtn) {
      const oldName = saveBtn.dataset.saveRenameCat;
      const inp = catMgrList.querySelector('[data-rename-cat-input]');
      const newName = inp ? inp.value.trim() : '';
      if (!newName || newName.length < 2) {
        showToast('Inserisci un nome categoria valido (almeno 2 caratteri).', 'error');
        return;
      }
      saveBtn.disabled = true;
      try {
        const res = await renameCategory(state.settings, { oldName, newName });
        state.editingCategoryName = '';
        if (state.ui.detailCategory === oldName) {
          state.ui.detailCategory = newName;
          saveUiPrefs(state.ui);
        }
        applyFreshDashboard(res.dashboard);
        renderRulesManagerModal();
        populateCashCategorySelect();
        const tasks = [];
        if (document.getElementById('settingsModal')?.classList.contains('open')) tasks.push(loadReviewList({ resetPage: false }));
        if (state.ui.activeTab === 'panoramica') tasks.push(loadDetailAccountData());
        if (tasks.length > 0) await Promise.all(tasks);
        renderAll({ skipDetail: state.ui.activeTab === 'panoramica' });
        showToast(`Rinominata "${oldName}" → "${newName}" (${res.updatedTx || 0} mov., ${res.updatedRules || 0} reg.).`, 'success');
      } catch (err) {
        showToast(err.message, 'error');
        saveBtn.disabled = false;
      }
      return;
    }
    const delBtn = e.target.closest('[data-del-cat]');
    if (delBtn) {
      const name = delBtn.dataset.delCat;
      if (!window.confirm(`Eliminare la categoria "${name}"? I movimenti e le regole collegati saranno spostati su "Altro" (e gli eventuali budget mensili rimossi).`)) return;
      delBtn.disabled = true;
      try {
        const res = await deleteCategory(state.settings, { name, reassignTo: 'Altro' });
        if (state.ui.detailCategory === name) {
          state.ui.detailCategory = 'all';
          saveUiPrefs(state.ui);
        }
        applyFreshDashboard(res.dashboard);
        renderRulesManagerModal();
        populateCashCategorySelect();
        const tasks = [];
        if (document.getElementById('settingsModal')?.classList.contains('open')) tasks.push(loadReviewList({ resetPage: false }));
        if (state.ui.activeTab === 'panoramica') tasks.push(loadDetailAccountData());
        if (tasks.length > 0) await Promise.all(tasks);
        renderAll({ skipDetail: state.ui.activeTab === 'panoramica' });
        showToast(`Categoria "${name}" eliminata (${res.reassignedCount || 0} mov. → ${res.reassignTo || 'Altro'}).`, 'info');
      } catch (err) {
        showToast(err.message, 'error');
        delBtn.disabled = false;
      }
    }
  });

  // 18. Refund Verification Card
  const refundCard = document.getElementById('refundVerificationCard');
  refundCard?.addEventListener('change', (e) => {
    if (e.target.matches('[data-refund-cand]')) {
      refreshRefundSum(e.target.dataset.refundCand);
    }
  });
  refundCard?.addEventListener('click', (e) => {
    const confBtn = e.target.closest('[data-refund-confirm]');
    if (confBtn) {
      const refundId = confBtn.dataset.refundConfirm;
      const box = refundCard.querySelector(`[data-refund-box="${refundId}"]`);
      const expenseIds = box
        ? Array.from(box.querySelectorAll(`[data-refund-cand="${refundId}"]:checked`)).map((el) => el.value)
        : [];
      handleRefundAction(refundId, 'verified', expenseIds, confBtn);
      return;
    }
    const ignBtn = e.target.closest('[data-refund-ignore]');
    if (ignBtn) {
      handleRefundAction(ignBtn.dataset.refundIgnore, 'ignored', [], ignBtn);
      return;
    }
    const resBtn = e.target.closest('[data-refund-reset]');
    if (resBtn) {
      handleRefundAction(resBtn.dataset.refundReset, 'reset', [], resBtn);
    }
  });

  // 19. Push Notifications Card
  document.getElementById('pushNotificationsCard')?.addEventListener('click', async (e) => {
    const actionBtn = e.target.closest('[data-push-action]');
    if (actionBtn) {
      const idHash = actionBtn.dataset.pushId;
      const action = actionBtn.dataset.pushAction;
      actionBtn.disabled = true;
      try {
        const res = await resolvePushTransaction(state.settings, { idHash, action });
        applyFreshDashboard(res.dashboard);
        renderAll({ skipDetail: true });
        loadDetailAccountData();
        showToast(action === 'delete' ? 'Movimento push eliminato.' : 'Movimento push confermato come definitivo.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        actionBtn.disabled = false;
      }
      return;
    }
    const prevBtn = e.target.closest('#pushSimPreviewBtn');
    if (prevBtn) { runPushSimulator(true, prevBtn); return; }
    const sendBtn = e.target.closest('#pushSimSendBtn');
    if (sendBtn) { runPushSimulator(false, sendBtn); return; }
    const copyBtn = e.target.closest('#copyMacroJsonBtn');
    if (copyBtn) {
      try {
        await navigator.clipboard.writeText(getMacroDroidTemplateJson());
        showToast('Template JSON MacroDroid copiato negli appunti.', 'success');
      } catch (_) {
        showToast('Copia manuale: seleziona il blocco JSON sopra.', 'info');
      }
      return;
    }
    const clearBtn = e.target.closest('#clearPushLogBtn');
    if (clearBtn) {
      clearBtn.disabled = true;
      try {
        const res = await clearPushLog(state.settings);
        applyFreshDashboard(res.dashboard);
        renderPushNotificationsCard();
        showToast('Log notifiche svuotato.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
        clearBtn.disabled = false;
      }
    }
  });

  // 20. Review List (category picker)
  document.getElementById('reviewList')?.addEventListener('click', (e) => {
    const pickBtn = e.target.closest('[data-pick-cat]');
    if (!pickBtn) return;
    const idHash = pickBtn.dataset.pickCat;
    const tx = state.reviewItems.find((x) => x.ID_Hash === idHash);
    if (!tx) return;
    openCatPickerModal({
      idHash,
      currentCategory: tx.Categoria,
      desc: tx.Descrizione,
      source: 'review',
    });
  });

  // 21. Fixed Expenses List (delete manual / hide auto)
  document.getElementById('fixedExpensesList')?.addEventListener('click', async (e) => {
    const dash = state.dashboard;
    if (!dash) return;
    const delBtn = e.target.closest('[data-fixed-delete]');
    if (delBtn) {
      const id = delBtn.dataset.fixedDelete;
      delBtn.disabled = true;
      try {
        const prev = (dash.config && Array.isArray(dash.config.spese_fisse_manuali)) ? dash.config.spese_fisse_manuali : [];
        const next = prev.filter((x) => String(x.id) !== String(id));
        const res = await saveConfigValues(state.settings, { spese_fisse_manuali: next });
        applyFreshDashboard(res.dashboard);
        renderAll({ skipDetail: true });
        showToast('Spesa fissa rimossa.', 'success');
      } catch (err) {
        delBtn.disabled = false;
        showToast(err.message, 'error');
      }
      return;
    }
    const hideBtn = e.target.closest('[data-fixed-hide]');
    if (hideBtn) {
      const pk = hideBtn.dataset.fixedHide;
      if (!pk) return;
      hideBtn.disabled = true;
      try {
        const prev = (dash.config && Array.isArray(dash.config.spese_fisse_escluse)) ? dash.config.spese_fisse_escluse : [];
        const next = prev.includes(pk) ? prev : [...prev, pk];
        const res = await saveConfigValues(state.settings, { spese_fisse_escluse: next });
        applyFreshDashboard(res.dashboard);
        renderAll({ skipDetail: true });
        showToast('Spesa nascosta dalle spese fisse.', 'info');
      } catch (err) {
        hideBtn.disabled = false;
        showToast(err.message, 'error');
      }
    }
  });

  // 22. Tutti i movimenti (ricerca, filtri tipo/conto, paginazione, category picker)
  const debouncedAllTxSearch = debounce((val) => {
    state.allTxSearch = String(val || '').trim();
    loadAllTxList({ resetPage: true });
  }, 160);
  document.getElementById('allTxSearchInput')?.addEventListener('input', (e) => {
    debouncedAllTxSearch(e.target.value);
  });
  document.querySelectorAll('[data-alltx-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.alltxFilter || 'all';
      if (state.allTxFilter === next) return;
      state.allTxFilter = next;
      loadAllTxList({ resetPage: true });
    });
  });
  document.querySelectorAll('[data-alltx-account]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const next = btn.dataset.alltxAccount || 'all';
      if (state.allTxAccount === next) return;
      state.allTxAccount = next;
      loadAllTxList({ resetPage: true });
    });
  });
  document.getElementById('allTxLoadMoreBtn')?.addEventListener('click', () => {
    if (state.allTxLoading) return;
    if (state.allTxExpandedCount < state.allTxItems.length) {
      state.allTxExpandedCount += 25;
      renderAllTxList();
      return;
    }
    state.allTxPage += 1;
    state.allTxExpandedCount += 25;
    loadAllTxList({ resetPage: false });
  });
  document.getElementById('allTxList')?.addEventListener('click', (e) => {
    const pickBtn = e.target.closest('[data-alltx-pick-cat]');
    if (!pickBtn) return;
    const idHash = pickBtn.dataset.alltxPickCat;
    const tx = state.allTxItems.find((x) => x.ID_Hash === idHash);
    if (!tx) return;
    openCatPickerModal({
      idHash,
      currentCategory: tx.Categoria,
      desc: tx.Descrizione,
      source: 'review',
    });
  });
}

async function init() {
  registerServiceWorker();
  bindEvents();
  applyTheme();
  applyCollapsedSections();
  switchTab(state.ui.activeTab || 'panoramica');
  applyPrivacyClass();
  populateCashCategorySelect();
  const dateInput = document.getElementById('cashDate');
  if (dateInput) dateInput.value = todayIso();
  const futureDate = document.getElementById('futureDate');
  if (futureDate) futureDate.value = todayIso();
  await loadAllData();
}

init();
