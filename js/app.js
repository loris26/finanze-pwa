import {
  ALL_CATEGORIES,
  CATEGORIES_IN,
  CATEGORIES_OUT,
  CATEGORY_COLORS,
  SILO_META,
} from './constants.js';
import {
  escapeHtml,
  formatDateIT,
  formatEur,
  formatPct,
  loadSettings,
  loadUiPrefs,
  moneySpan,
  saveSettings,
  saveUiPrefs,
  showToast,
  suggestRulePattern,
  todayIso,
} from './utils.js';
import {
  addCashTransaction,
  categorizePendingAI,
  deleteFutureExpense,
  fetchDashboard,
  fetchTransactions,
  generateWeeklyReport,
  pingBackend,
  reconcileCashBalance,
  resetDemoState,
  saveConfigValues,
  saveFutureExpense,
  syncDrive,
  updateTransactionCategory,
} from './api.js';
import { computeFutureProjection } from './analytics.js';
import {
  renderCategoriesChart,
  renderFlowsBarChart,
  renderFlowsSankeyChart,
  resizeAllCharts,
} from './charts.js';

const state = {
  settings: loadSettings(),
  ui: loadUiPrefs(),
  dashboard: null,
  reportIndex: 0,
  cashDirection: 'Uscita',
  reviewItems: [],
  reviewTotal: 0,
  reviewSearch: '',
  pendingRuleChange: null,
  recentCashItems: [],
};

function currentView() {
  if (!state.dashboard) return null;
  const share = state.ui.shareMode === '100' ? '100' : '50';
  const period = state.dashboard.views[share][state.ui.period] ? state.ui.period : '12m';
  return state.dashboard.views[share][period];
}

function registerServiceWorker() {
  if ('serviceWorker' in navigator && (location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1')) {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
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
      : '<circle cx="12" cy="12" r="4"></circle><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"></path>';
  }

  document.querySelectorAll('[data-theme-pref]').forEach((el) => {
    el.classList.toggle('active', el.dataset.themePref === pref);
  });

  if (redrawCharts && state.dashboard && state.ui.activeTab === 'silos') {
    renderSilosView();
  }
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

function renderHeader() {
  const dash = state.dashboard;
  const view = currentView();
  const badge = document.getElementById('connBadge');
  const isLive = state.settings.mode === 'live' && dash && dash.meta.mode === 'live';
  if (badge) {
    badge.className = `conn-badge ${isLive ? 'live' : 'demo'}`;
    badge.textContent = isLive ? 'Live' : 'Demo';
  }
  const dateLbl = document.getElementById('lastDateLabel');
  if (dateLbl && dash) {
    dateLbl.textContent = `Saldo al ${formatDateIT(dash.meta.lastDate)}`;
  }
  const nw = document.getElementById('headerNetWorth');
  if (nw && view) {
    nw.textContent = formatEur(view.kpis.netWorth);
  }
  document.getElementById('share50Btn')?.classList.toggle('active', state.ui.shareMode === '50');
  document.getElementById('share100Btn')?.classList.toggle('active', state.ui.shareMode === '100');

  const dot = document.getElementById('navReviewDot');
  if (dot && dash) {
    const cnt = dash.meta.verificaOnlyCount + dash.meta.pendingAICount;
    if (cnt > 0) {
      dot.style.display = 'inline-flex';
      dot.textContent = cnt > 99 ? '99+' : String(cnt);
    } else {
      dot.style.display = 'none';
    }
  }
}

function renderPeriodButtons() {
  document.querySelectorAll('[data-period]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.period === state.ui.period);
  });
}

function renderSilosView() {
  const view = currentView();
  if (!view) return;

  const totalEl = document.getElementById('silosTotalValue');
  if (totalEl) totalEl.textContent = formatEur(view.silos.total);

  const grid = document.getElementById('silosGrid');
  if (grid) {
    const keys = ['bbva', 'revolut', 'pac', 'contanti'];
    const totalPos = keys.reduce((s, k) => s + Math.max(0, view.silos[k]), 0);
    const maxVal = Math.max(1, ...keys.map((k) => Math.max(0, view.silos[k])));

    grid.innerHTML = keys.map((k) => {
      const meta = SILO_META[k];
      const val = view.silos[k];
      const pct = totalPos > 0 ? Math.max(0, (Math.max(0, val) / totalPos) * 100) : 0;
      const heightPct = val > 0 ? Math.max(8, Math.round((val / maxVal) * 92)) : 0;
      const sub = k === 'revolut'
        ? (state.ui.shareMode === '50' ? 'Quota 50%' : 'Totale 100%')
        : meta.sublabel;

      return `
        <div class="silo-col">
          <div class="silo-vessel">
            <span class="silo-pct">${escapeHtml(formatPct(pct, { decimals: 0 }))}</span>
            <div class="silo-fill" data-target-height="${heightPct}" style="background:${meta.bgGrad};height:${heightPct}%;"></div>
          </div>
          <div class="silo-meta">
            <div class="silo-name">${escapeHtml(meta.label)}</div>
            <div class="silo-sub">${escapeHtml(sub)}</div>
            <div class="silo-val money" style="color:var(--${k});">${escapeHtml(formatEur(val, { compact: Math.abs(val) >= 1000 }))}</div>
          </div>
        </div>
      `;
    }).join('');
  }

  // Toggle esplorazione
  const isFlows = state.ui.exploreMode === 'flows';
  document.getElementById('exploreFlowsBtn')?.classList.toggle('active', isFlows);
  document.getElementById('exploreSpendingBtn')?.classList.toggle('active', !isFlows);
  document.getElementById('flowsSection').style.display = isFlows ? 'block' : 'none';
  document.getElementById('spendingSection').style.display = isFlows ? 'none' : 'block';
  document.getElementById('flowsChartToggle').style.display = isFlows ? 'inline-flex' : 'none';
  document.getElementById('catChartToggle').style.display = isFlows ? 'none' : 'inline-flex';

  document.querySelectorAll('[data-flow-chart]').forEach((b) => {
    b.classList.toggle('active', b.dataset.flowChart === state.ui.flowsChartType);
  });
  document.querySelectorAll('[data-cat-chart]').forEach((b) => {
    b.classList.toggle('active', b.dataset.catChart === state.ui.categoryChartType);
  });

  if (isFlows) {
    const fGrid = document.getElementById('flowsSummaryGrid');
    if (fGrid) {
      fGrid.innerHTML = `
        <div class="mini-stat">
          <div class="mini-stat-label"><span class="dot" style="background:var(--revolut);"></span>BBVA → Revolut</div>
          <div class="mini-stat-val">${moneySpan(view.flows.toRevolut)}</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-label"><span class="dot" style="background:var(--pac);"></span>BBVA → PAC</div>
          <div class="mini-stat-val">${moneySpan(view.flows.toPac)}</div>
        </div>
        <div class="mini-stat">
          <div class="mini-stat-label"><span class="dot" style="background:var(--contanti);"></span>Prelievi Contanti</div>
          <div class="mini-stat-val">${moneySpan(view.flows.toCash)}</div>
        </div>
      `;
    }
    const chartEl = document.getElementById('flowsChartEl');
    if (chartEl && state.ui.activeTab === 'silos') {
      requestAnimationFrame(() => {
        if (state.ui.flowsChartType === 'sankey') {
          renderFlowsSankeyChart(chartEl, view.flows.sankeyLinks, state.ui.privacyMode);
        } else {
          renderFlowsBarChart(chartEl, view.flows.monthly, state.ui.privacyMode);
        }
      });
    }
  } else {
    const chartEl = document.getElementById('categoriesChartEl');
    if (chartEl && state.ui.activeTab === 'silos') {
      requestAnimationFrame(() => {
        renderCategoriesChart(chartEl, view.categories, state.ui.categoryChartType, state.ui.privacyMode);
      });
    }
    const listEl = document.getElementById('categoriesListEl');
    if (listEl) {
      listEl.innerHTML = renderCategoryBarsHtml(view.categories);
    }
  }
}

function renderCategoryBarsHtml(categories) {
  if (!categories || categories.length === 0) {
    return '<div class="empty-state">Nessuna spesa nel periodo selezionato.</div>';
  }
  return categories.map((c) => {
    const color = CATEGORY_COLORS[c.name] || '#94a3b8';
    return `
      <div class="cat-row">
        <div class="cat-row-top">
          <span class="cat-row-name">
            <span class="dot" style="background:${escapeHtml(color)};"></span>
            <span>${escapeHtml(c.name)}</span>
          </span>
          <span class="cat-row-right">
            ${moneySpan(c.amount)}
            <span class="cat-row-pct">${escapeHtml(formatPct(c.pct, { decimals: 1 }))}</span>
          </span>
        </div>
        <div class="progress-track">
          <div class="progress-fill" style="width:${Math.min(100, c.pct)}%;background:${escapeHtml(color)};"></div>
        </div>
      </div>
    `;
  }).join('');
}

function renderAnalisiView() {
  const dash = state.dashboard;
  const view = currentView();
  if (!dash || !view) return;

  const pLbl = document.getElementById('analisiPeriodLabel');
  if (pLbl) {
    pLbl.textContent = `Dal ${formatDateIT(view.startDate)} al ${formatDateIT(view.endDate)} (${state.ui.shareMode === '50' ? '50% Mio' : '100% Coppia'})`;
  }

  const kpiGrid = document.getElementById('kpiGrid');
  if (kpiGrid) {
    kpiGrid.innerHTML = `
      <div class="kpi-tile wide">
        <div>
          <div class="kpi-label">Patrimonio Netto (PAC solo versato)</div>
          <div class="kpi-value">${moneySpan(view.kpis.netWorth)}</div>
          <div class="kpi-note">Liquidità disponibile: ${moneySpan(view.kpis.liquidity)}</div>
        </div>
        <span class="badge ${state.ui.shareMode === '50' ? 'ai' : 'manuale'}" style="font-size:11px;padding:4px 9px;">
          Revolut ${escapeHtml(state.ui.shareMode)}%
        </span>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Stipendio mensile base</div>
        <div class="kpi-value" style="color:var(--bbva);">${moneySpan(view.kpis.baseMonthlySalary)}</div>
        <div class="kpi-note">Escluse 13ª e 14ª</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Extra ${escapeHtml(dash.meta.latestYear)}</div>
        <div class="kpi-value" style="color:var(--pac);">${moneySpan(view.kpis.extraAnnual)}</div>
        <div class="kpi-note">13ª/14ª: ${moneySpan(view.kpis.extraAnnual13_14)} · Altro: ${moneySpan(view.kpis.extraAnnualOther)}</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Savings Rate</div>
        <div class="kpi-value" style="color:${view.kpis.savingsRate >= 0 ? 'var(--contanti)' : 'var(--danger)'};">${escapeHtml(formatPct(view.kpis.savingsRate))}</div>
        <div class="kpi-note">Spese nette: ${moneySpan(view.kpis.netExpenses)}</div>
      </div>
      <div class="kpi-tile">
        <div class="kpi-label">Autonomia / Runway</div>
        <div class="kpi-value" style="color:var(--revolut);">${escapeHtml(view.kpis.runwayMonths.toFixed(1).replace('.', ','))} mesi</div>
        <div class="kpi-note">Media: ${moneySpan(view.kpis.avgMonthlyExpenses)}/mese</div>
      </div>
    `;
  }

  // Alerts
  const alertsEl = document.getElementById('alertsContainer');
  if (alertsEl) {
    if (!view.alerts || view.alerts.length === 0) {
      alertsEl.innerHTML = '<div class="alert-ok">Nessuno sforamento rilevato negli ultimi 7 giorni rispetto alla media mobile.</div>';
    } else {
      alertsEl.innerHTML = `<div class="alert-list">${view.alerts.map((a) => `
        <div class="alert-item ${a.severity === 'high' ? 'high' : ''}">
          <span aria-hidden="true">⚠️</span>
          <span>${escapeHtml(a.message)}</span>
        </div>
      `).join('')}</div>`;
    }
  }

  // AI Coach Reports
  const coachBox = document.getElementById('aiCoachBox');
  const reports = dash.reports || [];
  if (coachBox) {
    if (reports.length === 0) {
      coachBox.innerHTML = '<div class="empty-state">Nessun report AI ancora generato. Esegui un sync domenicale o premi "Rigenera Report AI".</div>';
    } else {
      state.reportIndex = Math.max(0, Math.min(reports.length - 1, state.reportIndex));
      const rep = reports[state.reportIndex];
      coachBox.innerHTML = `
        <div class="ai-coach-head">
          <div>
            <strong style="font-size:13px;">Gemini AI Coach</strong>
            <div class="ai-coach-date">${escapeHtml(formatDateIT(rep.periodoDa))} → ${escapeHtml(formatDateIT(rep.periodoA))}</div>
          </div>
          <div class="ai-nav-btns">
            <button id="prevReportBtn" class="btn btn-secondary btn-sm" type="button" ${state.reportIndex >= reports.length - 1 ? 'disabled' : ''}>←</button>
            <button id="nextReportBtn" class="btn btn-secondary btn-sm" type="button" ${state.reportIndex <= 0 ? 'disabled' : ''}>→</button>
          </div>
        </div>
        <p class="ai-summary">${escapeHtml(rep.riepilogo)}</p>
        ${rep.consigli && rep.consigli.length > 0 ? `<ul class="ai-tips">${rep.consigli.map((t) => `<li>${escapeHtml(t)}</li>`).join('')}</ul>` : ''}
      `;
      document.getElementById('prevReportBtn')?.addEventListener('click', () => {
        state.reportIndex++;
        renderAnalisiView();
      });
      document.getElementById('nextReportBtn')?.addEventListener('click', () => {
        state.reportIndex--;
        renderAnalisiView();
      });
    }
  }

  // Prospetto Futuro
  document.querySelectorAll('[data-horizon]').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.horizon) === state.ui.horizonMonths);
  });
  const projBase = dash.projectionBase[state.ui.shareMode];
  const proj = computeFutureProjection(projBase, dash.futureExpenses, state.ui.horizonMonths);
  const projGrid = document.getElementById('projectionGrid');
  if (projGrid) {
    const deltaCls = proj.liquidityDeltaPct >= 0 ? 'pos' : 'neg';
    projGrid.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--pac);"></span>PAC accumulato stimato</div>
        <div class="mini-stat-val" style="color:var(--pac);">${moneySpan(proj.pacEstimated)}</div>
        <div class="kpi-note">+${moneySpan(proj.pacAdded)} solo versati</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--bbva);"></span>Liquidità stimata</div>
        <div class="mini-stat-val">${moneySpan(proj.liquidityEstimated)}</div>
        <span class="delta-pill ${deltaCls}">${escapeHtml(formatPct(proj.liquidityDeltaPct, { signed: true }))} vs oggi</span>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label"><span class="dot" style="background:var(--danger);"></span>Spese future detratte</div>
        <div class="mini-stat-val" style="color:var(--danger);">${moneySpan(proj.futureTotal)}</div>
        <div class="kpi-note">Orizzonte fino al ${escapeHtml(formatDateIT(proj.endDate))}</div>
      </div>
    `;
  }
  const projMatched = document.getElementById('projectionMatched');
  if (projMatched) {
    if (proj.matched.length === 0) {
      projMatched.innerHTML = '<p class="helper-text">Nessuna spesa futura programmata in questo orizzonte.</p>';
    } else {
      projMatched.innerHTML = `<p class="helper-text">Incluse: ${proj.matched.map((m) => `${escapeHtml(m.titolo)} (${moneySpan(m.total)})`).join(' · ')}</p>`;
    }
  }

  // Dettaglio Conti
  document.querySelectorAll('[data-detail-account]').forEach((b) => {
    b.classList.toggle('active', b.dataset.detailAccount === state.ui.detailAccount);
  });
  const accStats = view.accountDetails[state.ui.detailAccount] || view.accountDetails.all;
  const detSummary = document.getElementById('detailAccountSummary');
  if (detSummary) {
    detSummary.innerHTML = `
      <div class="mini-stat">
        <div class="mini-stat-label">Saldo medio ponderato</div>
        <div class="mini-stat-val">${moneySpan(accStats.avgBalance)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Totale uscite</div>
        <div class="mini-stat-val">${moneySpan(accStats.expenses)}</div>
      </div>
      <div class="mini-stat">
        <div class="mini-stat-label">Movimenti spesa</div>
        <div class="mini-stat-val mono">${escapeHtml(String(accStats.txCount))}</div>
      </div>
    `;
  }
  const detCats = document.getElementById('detailCategoryList');
  if (detCats) detCats.innerHTML = renderCategoryBarsHtml(accStats.categories);

  const detTop = document.getElementById('detailTopExpenses');
  if (detTop) {
    if (!accStats.topExpenses || accStats.topExpenses.length === 0) {
      detTop.innerHTML = '<div class="empty-state">Nessuna spesa nel conto selezionato.</div>';
    } else {
      detTop.innerHTML = accStats.topExpenses.map((e) => `
        <div class="tx-row">
          <div class="tx-main">
            <div class="tx-desc">${escapeHtml(e.desc)}</div>
            <div class="tx-meta">
              <span class="mono">${escapeHtml(formatDateIT(e.date))}</span>
              <span class="badge">${escapeHtml(e.account)}</span>
              <span class="badge">${escapeHtml(e.category)}</span>
            </div>
          </div>
          <div class="tx-amt neg">${moneySpan(-e.amount)}</div>
        </div>
      `).join('');
    }
  }
}

function populateCashCategorySelect() {
  const sel = document.getElementById('cashCategory');
  if (sel) {
    const list = state.cashDirection === 'Entrata' ? CATEGORIES_IN : CATEGORIES_OUT;
    sel.innerHTML = list.map((c) => `<option value="${escapeHtml(c)}">${escapeHtml(c)}</option>`).join('');
  }
  const reconSel = document.getElementById('reconcileCashCategory');
  if (reconSel && reconSel.options.length === 0) {
    reconSel.innerHTML = CATEGORIES_OUT.map((c) =>
      `<option value="${escapeHtml(c)}" ${c === 'Regali & Altro' ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');
  }
}

function renderContantiView() {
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
        <div class="tx-row">
          <div class="tx-main">
            <div class="tx-desc">${escapeHtml(t.Descrizione)}</div>
            <div class="tx-meta">
              <span class="mono">${escapeHtml(formatDateIT(t.Data))}</span>
              <span class="badge">${escapeHtml(t.Categoria)}</span>
            </div>
          </div>
          <div class="tx-amt ${t.Importo_Netto >= 0 ? 'pos' : 'neg'}">${moneySpan(t.Importo_Netto, { signed: true })}</div>
        </div>
      `).join('');
    }
  }

  // Lista Spese Future
  const fList = document.getElementById('futureExpensesList');
  const expenses = (dash.futureExpenses || []).slice().sort((a, b) => a.dataPrevista.localeCompare(b.dataPrevista));
  if (fList) {
    if (expenses.length === 0) {
      fList.innerHTML = '<div class="empty-state">Nessuna spesa futura configurata.</div>';
    } else {
      fList.innerHTML = expenses.map((e) => `
        <div class="tx-row">
          <div class="tx-main">
            <div class="tx-desc">${escapeHtml(e.titolo)}</div>
            <div class="tx-meta">
              <span class="mono">${escapeHtml(formatDateIT(e.dataPrevista))}</span>
              <span class="badge ${e.ricorrenza === 'annuale' ? 'annuale' : ''}">${e.ricorrenza === 'annuale' ? 'Annuale' : 'Singola'}</span>
              ${e.note ? `<span>${escapeHtml(e.note)}</span>` : ''}
            </div>
          </div>
          <div style="display:flex;align-items:center;gap:6px;">
            <span class="tx-amt neg">${moneySpan(e.importo)}</span>
            <button class="btn btn-secondary btn-sm" type="button" data-edit-future="${escapeHtml(e.id)}" aria-label="Modifica ${escapeHtml(e.titolo)}">Mod</button>
            <button class="btn btn-danger btn-sm" type="button" data-del-future="${escapeHtml(e.id)}" aria-label="Elimina ${escapeHtml(e.titolo)}">✕</button>
          </div>
        </div>
      `).join('');

      fList.querySelectorAll('[data-edit-future]').forEach((btn) => {
        btn.addEventListener('click', () => {
          const item = expenses.find((x) => x.id === btn.dataset.editFuture);
          if (!item) return;
          document.getElementById('futureEditId').value = item.id;
          document.getElementById('futureTitle').value = item.titolo;
          document.getElementById('futureAmount').value = String(item.importo);
          document.getElementById('futureDate').value = item.dataPrevista;
          document.getElementById('futureRecurrence').value = item.ricorrenza;
          document.getElementById('futureNote').value = item.note || '';
          document.getElementById('futureSubmitBtn').textContent = 'Aggiorna spesa';
          document.getElementById('futureCancelBtn').style.display = 'inline-flex';
          document.getElementById('futureTitle').focus();
        });
      });

      fList.querySelectorAll('[data-del-future]').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const res = await deleteFutureExpense(state.settings, btn.dataset.delFuture);
            state.dashboard = res.dashboard;
            renderAll();
            showToast('Spesa futura eliminata.', 'success');
          } catch (err) {
            showToast(err.message, 'error');
          }
        });
      });
    }
  }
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
      Report AI: <strong>${stats.reportGenerated ? 'Generato' : 'No'}</strong>${trInfo}
    </p>
    ${warns}
  `;
}

function renderSyncView() {
  const dash = state.dashboard;
  if (!dash) return;

  const lbl = document.getElementById('lastSyncLabel');
  if (lbl) {
    lbl.textContent = dash.meta.lastSync
      ? `Ultimo sync: ${formatDateIT(dash.meta.lastSync)} · ${dash.meta.totalTransactions} movimenti in storico`
      : `${dash.meta.totalTransactions} movimenti in storico`;
  }

  renderSyncStatsBox(dash.meta.lastSyncStats, document.getElementById('syncFeedbackBox'));

  document.querySelectorAll('[data-review-filter]').forEach((b) => {
    b.classList.toggle('active', b.dataset.reviewFilter === state.ui.reviewFilter);
  });

  const listEl = document.getElementById('reviewList');
  if (!listEl) return;

  if (!state.reviewItems || state.reviewItems.length === 0) {
    listEl.innerHTML = '<div class="empty-state">Nessun movimento corrisponde a questo filtro.</div>';
    return;
  }

  listEl.innerHTML = state.reviewItems.map((tx) => {
    const flagBadge = tx.Flag_Verifica === 'Verifica'
      ? '<span class="badge verifica">Verifica</span>'
      : (tx.Fonte_Categoria === 'AI'
        ? '<span class="badge ai">AI</span>'
        : (tx.Fonte_Categoria === 'Da_Categorizzare'
          ? '<span class="badge verifica">Da cat.</span>'
          : (tx.Fonte_Categoria === 'Manuale' ? '<span class="badge manuale">Manuale</span>' : '')));

    const opts = ALL_CATEGORIES.map((c) =>
      `<option value="${escapeHtml(c)}" ${c === tx.Categoria ? 'selected' : ''}>${escapeHtml(c)}</option>`
    ).join('');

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
          <div class="tx-amt ${tx.Importo_Netto >= 0 ? 'pos' : 'neg'}">${moneySpan(tx.Importo_Netto, { signed: true })}</div>
        </div>
        <div class="review-row-actions">
          <select class="select" data-tx-cat="${escapeHtml(tx.ID_Hash)}" aria-label="Categoria per ${escapeHtml(tx.Descrizione)}">${opts}</select>
        </div>
      </div>
    `;
  }).join('');

  listEl.querySelectorAll('[data-tx-cat]').forEach((sel) => {
    sel.addEventListener('change', () => {
      const idHash = sel.dataset.txCat;
      const newCategory = sel.value;
      const tx = state.reviewItems.find((x) => x.ID_Hash === idHash);
      if (!tx || tx.Categoria === newCategory) return;

      state.pendingRuleChange = { idHash, newCategory, tx };
      document.getElementById('ruleModalDesc').textContent =
        `Vuoi salvare una regola permanente per "${tx.Descrizione}" → "${newCategory}"?`;
      document.getElementById('rulePatternInput').value = suggestRulePattern(tx.Descrizione);
      document.getElementById('ruleApplyExisting').checked = true;
      document.getElementById('ruleModal').classList.add('open');
    });
  });
}

function renderAll() {
  applyPrivacyClass();
  renderHeader();
  renderPeriodButtons();
  renderSilosView();
  renderAnalisiView();
  renderContantiView();
  renderSyncView();
}

function switchTab(tab) {
  state.ui.activeTab = tab;
  saveUiPrefs(state.ui);
  document.querySelectorAll('.view-panel').forEach((p) => {
    p.classList.toggle('active', p.id === `view-${tab}`);
  });
  document.querySelectorAll('.nav-btn').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tab);
  });
  if (tab === 'silos') {
    renderSilosView();
    setTimeout(resizeAllCharts, 40);
  } else if (tab === 'contanti') {
    loadRecentCash();
  } else if (tab === 'sync') {
    loadReviewList();
  }
}

async function loadReviewList() {
  try {
    const res = await fetchTransactions(state.settings, {
      filter: state.ui.reviewFilter,
      search: state.reviewSearch,
      page: 1,
      pageSize: 60,
    });
    state.reviewItems = res.items || [];
    state.reviewTotal = res.total || 0;
    renderSyncView();
  } catch (err) {
    showToast(err.message, 'error');
  }
}

async function loadRecentCash() {
  try {
    const res = await fetchTransactions(state.settings, {
      filter: 'cash',
      page: 1,
      pageSize: 15,
    });
    state.recentCashItems = res.items || [];
    renderContantiView();
  } catch (_) {}
}

async function loadAllData() {
  try {
    state.dashboard = await fetchDashboard(state.settings);
    renderAll();
    await Promise.all([loadRecentCash(), loadReviewList()]);
  } catch (err) {
    showToast(`Errore caricamento: ${err.message}`, 'error');
    if (state.settings.mode === 'live') {
      // Fallback visivo chiaro alla Demo senza sovrascrivere le credenziali salvate
      const demoDash = await fetchDashboard({ mode: 'demo' });
      state.dashboard = demoDash;
      renderAll();
    }
  }
}

function updateSettingsConfigLockState(selectedMode) {
  const switchingDemoToLive = state.settings.mode !== 'live' && selectedMode === 'live';
  const ids = ['cfgPacInit', 'cfgCashInit', 'cfgOverrideBbva', 'cfgOverrideRev'];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.disabled = switchingDemoToLive;
  });
  const hint = document.getElementById('settingsConfigHint');
  if (hint) {
    hint.innerHTML = switchingDemoToLive
      ? 'I saldi iniziali Live vengono letti dal Google Sheet dopo il salvataggio della connessione (riapri ⚙️ per modificarli).'
      : 'Saldi iniziali e override (salvati in <strong>Config</strong> su Google Sheets in modalità Live).';
  }
}

function openSettingsModal() {
  const s = state.settings;
  const cfg = state.dashboard ? state.dashboard.config : {};
  document.getElementById('modeDemoBtn').classList.toggle('active', s.mode !== 'live');
  document.getElementById('modeLiveBtn').classList.toggle('active', s.mode === 'live');
  document.getElementById('cfgApiUrl').value = s.apiUrl || '';
  document.getElementById('cfgAppToken').value = s.appToken || '';
  document.getElementById('cfgPacInit').value = cfg.pac_capitale_iniziale !== undefined ? cfg.pac_capitale_iniziale : 0;
  document.getElementById('cfgCashInit').value = cfg.contanti_iniziali !== undefined ? cfg.contanti_iniziali : 0;
  document.getElementById('cfgOverrideBbva').value = cfg.override_saldo_bbva || '';
  document.getElementById('cfgOverrideRev').value = cfg.override_saldo_revolut || '';
  document.getElementById('testConnStatus').textContent = '';
  updateSettingsConfigLockState(s.mode);
  document.getElementById('settingsModal').classList.add('open');
}

function bindEvents() {
  // Bottom Nav
  document.querySelectorAll('.nav-btn').forEach((btn) => {
    btn.addEventListener('click', () => switchTab(btn.dataset.tab));
  });

  // Switch 50% / 100%
  document.querySelectorAll('[data-share]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.shareMode = btn.dataset.share;
      saveUiPrefs(state.ui);
      renderAll();
    });
  });

  // Theme toggle rapido in header
  document.getElementById('themeToggleBtn')?.addEventListener('click', () => {
    const next = resolveTheme(state.ui.theme) === 'light' ? 'dark' : 'light';
    state.ui.theme = next;
    saveUiPrefs(state.ui);
    applyTheme({ redrawCharts: true });
  });

  // Theme selector in Settings modal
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

  // Privacy Mode
  document.getElementById('privacyToggleBtn')?.addEventListener('click', () => {
    state.ui.privacyMode = !state.ui.privacyMode;
    saveUiPrefs(state.ui);
    applyPrivacyClass();
    renderSilosView();
  });

  // Period buttons (shared between Silos and Analisi)
  document.querySelectorAll('[data-period]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.period = btn.dataset.period;
      saveUiPrefs(state.ui);
      renderAll();
    });
  });

  // Explore toggle
  document.querySelectorAll('[data-explore]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.exploreMode = btn.dataset.explore;
      saveUiPrefs(state.ui);
      renderSilosView();
      setTimeout(resizeAllCharts, 40);
    });
  });

  // Chart toggles
  document.querySelectorAll('[data-flow-chart]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.flowsChartType = btn.dataset.flowChart;
      saveUiPrefs(state.ui);
      renderSilosView();
    });
  });
  document.querySelectorAll('[data-cat-chart]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.categoryChartType = btn.dataset.catChart;
      saveUiPrefs(state.ui);
      renderSilosView();
    });
  });

  // Horizon selector
  document.querySelectorAll('[data-horizon]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.horizonMonths = Number(btn.dataset.horizon);
      saveUiPrefs(state.ui);
      renderAnalisiView();
    });
  });

  // Detail Account filter
  document.querySelectorAll('[data-detail-account]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.detailAccount = btn.dataset.detailAccount;
      saveUiPrefs(state.ui);
      renderAnalisiView();
    });
  });

  // Quick-Add Cash
  document.querySelectorAll('[data-cash-dir]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.cashDirection = btn.dataset.cashDir;
      document.getElementById('cashDirOutBtn')?.classList.toggle('active', state.cashDirection === 'Uscita');
      document.getElementById('cashDirInBtn')?.classList.toggle('active', state.cashDirection === 'Entrata');
      populateCashCategorySelect();
    });
  });

  document.getElementById('cashForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('cashSubmitBtn');
    btn.disabled = true;
    try {
      const payload = {
        direction: state.cashDirection,
        amount: document.getElementById('cashAmount').value,
        date: document.getElementById('cashDate').value,
        category: document.getElementById('cashCategory').value,
        note: document.getElementById('cashNote').value.trim(),
      };
      const res = await addCashTransaction(state.settings, payload);
      state.dashboard = res.dashboard;
      document.getElementById('cashAmount').value = '';
      document.getElementById('cashNote').value = '';
      await loadRecentCash();
      renderAll();
      showToast('Movimento contanti salvato.', 'success');
    } catch (err) {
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
        category: document.getElementById('reconcileCashCategory').value || 'Regali & Altro',
        note: document.getElementById('reconcileCashNote').value.trim() || 'Spese generiche pregresse (allineamento contanti)',
        date: todayIso(),
      };
      const res = await reconcileCashBalance(state.settings, payload);
      state.dashboard = res.dashboard;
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

  // Future Expenses CRUD
  document.getElementById('futureCancelBtn')?.addEventListener('click', () => {
    document.getElementById('futureEditId').value = '';
    document.getElementById('futureForm').reset();
    document.getElementById('futureSubmitBtn').textContent = 'Salva spesa futura';
    document.getElementById('futureCancelBtn').style.display = 'none';
  });

  document.getElementById('futureForm')?.addEventListener('submit', async (e) => {
    e.preventDefault();
    const btn = document.getElementById('futureSubmitBtn');
    btn.disabled = true;
    try {
      const payload = {
        id: document.getElementById('futureEditId').value || undefined,
        titolo: document.getElementById('futureTitle').value.trim(),
        importo: document.getElementById('futureAmount').value,
        dataPrevista: document.getElementById('futureDate').value,
        ricorrenza: document.getElementById('futureRecurrence').value,
        note: document.getElementById('futureNote').value.trim(),
        attiva: true,
      };
      const res = await saveFutureExpense(state.settings, payload);
      state.dashboard = res.dashboard;
      document.getElementById('futureEditId').value = '';
      document.getElementById('futureForm').reset();
      document.getElementById('futureSubmitBtn').textContent = 'Salva spesa futura';
      document.getElementById('futureCancelBtn').style.display = 'none';
      renderAll();
      showToast('Spesa futura salvata.', 'success');
    } catch (err) {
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
      state.dashboard = res.dashboard;
      await Promise.all([loadReviewList(), loadRecentCash()]);
      renderAll();
      showToast(`Sync completato: ${res.sync.imported} nuovi movimenti.`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = prevText;
    }
  });

  document.getElementById('categorizeAIBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('categorizeAIBtn');
    btn.disabled = true;
    try {
      const res = await categorizePendingAI(state.settings);
      state.dashboard = res.dashboard;
      await loadReviewList();
      renderAll();
      showToast(`AI: ${res.categorized} movimenti categorizzati (${res.remaining} residui).`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  document.getElementById('regenReportBtn')?.addEventListener('click', async () => {
    const btn = document.getElementById('regenReportBtn');
    btn.disabled = true;
    try {
      const res = await generateWeeklyReport(state.settings);
      state.dashboard = res.dashboard;
      state.reportIndex = 0;
      renderAll();
      showToast('Nuovo report settimanale pronto.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  // Review Filters & Search
  document.querySelectorAll('[data-review-filter]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.ui.reviewFilter = btn.dataset.reviewFilter;
      saveUiPrefs(state.ui);
      loadReviewList();
    });
  });

  let searchTimer = null;
  document.getElementById('reviewSearchInput')?.addEventListener('input', (e) => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      state.reviewSearch = e.target.value;
      loadReviewList();
    }, 220);
  });

  // Settings Modal
  document.getElementById('settingsBtn')?.addEventListener('click', openSettingsModal);
  document.getElementById('closeSettingsBtn')?.addEventListener('click', () => {
    document.getElementById('settingsModal').classList.remove('open');
  });
  document.getElementById('settingsModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'settingsModal') e.currentTarget.classList.remove('open');
  });

  let tempMode = state.settings.mode;
  document.querySelectorAll('[data-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      tempMode = btn.dataset.mode;
      document.getElementById('modeDemoBtn').classList.toggle('active', tempMode === 'demo');
      document.getElementById('modeLiveBtn').classList.toggle('active', tempMode === 'live');
      updateSettingsConfigLockState(tempMode);
    });
  });

  document.getElementById('testConnBtn')?.addEventListener('click', async () => {
    const status = document.getElementById('testConnStatus');
    const url = document.getElementById('cfgApiUrl').value.trim();
    status.textContent = 'Verifica...';
    try {
      const res = await pingBackend(url);
      status.textContent = `OK (v${res.version || '2'})`;
      status.style.color = 'var(--contanti)';
    } catch (err) {
      status.textContent = `Errore: ${err.message}`;
      status.style.color = 'var(--danger)';
    }
  });

  document.getElementById('saveSettingsBtn')?.addEventListener('click', async () => {
    const prevMode = state.settings.mode;
    const modeActive = document.getElementById('modeLiveBtn').classList.contains('active') ? 'live' : 'demo';
    const nextSettings = {
      mode: modeActive,
      apiUrl: document.getElementById('cfgApiUrl').value.trim(),
      appToken: document.getElementById('cfgAppToken').value.trim(),
    };
    state.settings = nextSettings;
    saveSettings(nextSettings);

    try {
      // Evita di sovrascrivere i saldi Live del foglio Config con i valori precompilati della modalità Demo
      if (prevMode === nextSettings.mode) {
        const configPayload = {
          pac_capitale_iniziale: document.getElementById('cfgPacInit').value,
          contanti_iniziali: document.getElementById('cfgCashInit').value,
          override_saldo_bbva: document.getElementById('cfgOverrideBbva').value.trim(),
          override_saldo_revolut: document.getElementById('cfgOverrideRev').value.trim(),
        };
        if (nextSettings.mode === 'demo' || (nextSettings.apiUrl && nextSettings.appToken)) {
          const res = await saveConfigValues(nextSettings, configPayload);
          state.dashboard = res.dashboard;
        }
      }
      document.getElementById('settingsModal').classList.remove('open');
      await loadAllData();
      showToast('Impostazioni salvate.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('resetDemoBtn')?.addEventListener('click', async () => {
    resetDemoState();
    state.settings = { ...state.settings, mode: 'demo' };
    saveSettings(state.settings);
    document.getElementById('settingsModal').classList.remove('open');
    await loadAllData();
    showToast('Dati Demo ripristinati.', 'success');
  });

  // Rule Modal
  const closeRuleModal = () => {
    document.getElementById('ruleModal').classList.remove('open');
    state.pendingRuleChange = null;
    loadReviewList();
  };
  document.getElementById('closeRuleModalBtn')?.addEventListener('click', closeRuleModal);
  document.getElementById('ruleModal')?.addEventListener('click', (e) => {
    if (e.target.id === 'ruleModal') closeRuleModal();
  });

  document.getElementById('skipSaveRuleBtn')?.addEventListener('click', async () => {
    if (!state.pendingRuleChange) return;
    const { idHash, newCategory } = state.pendingRuleChange;
    try {
      const res = await updateTransactionCategory(state.settings, { idHash, category: newCategory });
      state.dashboard = res.dashboard;
      document.getElementById('ruleModal').classList.remove('open');
      state.pendingRuleChange = null;
      await loadReviewList();
      renderAll();
      showToast('Categoria aggiornata.', 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });

  document.getElementById('confirmSaveRuleBtn')?.addEventListener('click', async () => {
    if (!state.pendingRuleChange) return;
    const { idHash, newCategory } = state.pendingRuleChange;
    const pattern = document.getElementById('rulePatternInput').value.trim();
    const applyExisting = document.getElementById('ruleApplyExisting').checked;
    if (!pattern) {
      showToast('Inserisci un pattern valido.', 'error');
      return;
    }
    try {
      const res = await updateTransactionCategory(state.settings, {
        idHash,
        category: newCategory,
        saveRule: { pattern, applyExisting },
      });
      state.dashboard = res.dashboard;
      document.getElementById('ruleModal').classList.remove('open');
      state.pendingRuleChange = null;
      await loadReviewList();
      renderAll();
      showToast(`Regola salvata (${res.updatedCount} movimenti aggiornati).`, 'success');
    } catch (err) {
      showToast(err.message, 'error');
    }
  });
}

async function init() {
  registerServiceWorker();
  bindEvents();
  applyTheme();
  switchTab(state.ui.activeTab || 'silos');
  applyPrivacyClass();
  populateCashCategorySelect();
  const dateInput = document.getElementById('cashDate');
  if (dateInput) dateInput.value = todayIso();
  const futureDate = document.getElementById('futureDate');
  if (futureDate) futureDate.value = todayIso();
  await loadAllData();
}

init();
