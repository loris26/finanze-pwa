import { STORAGE_KEYS, CATEGORIES_IN } from './constants.js';
import { createInitialDemoState } from './demo-data.js';
import { computeDashboardFromState } from './analytics.js';
import { round2, todayIso } from './utils.js';

function loadDemoState() {
  try {
    const raw = localStorage.getItem(STORAGE_KEYS.DEMO_STATE);
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  const fresh = createInitialDemoState();
  saveDemoState(fresh);
  return fresh;
}

function saveDemoState(state) {
  try {
    localStorage.setItem(STORAGE_KEYS.DEMO_STATE, JSON.stringify(state));
  } catch (_) {}
}

export function resetDemoState() {
  const fresh = createInitialDemoState();
  saveDemoState(fresh);
  return fresh;
}

async function callBackendPost(settings, action, payload = {}) {
  const url = String(settings.apiUrl || '').trim();
  const token = String(settings.appToken || '').trim();
  if (!url || !token) {
    throw new Error('Configura URL Web App e App Token nelle Impostazioni.');
  }

  // Content-Type text/plain evita il preflight CORS OPTIONS su Google Apps Script
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    redirect: 'follow',
    body: JSON.stringify({ action, token, payload }),
  });

  if (!resp.ok) {
    throw new Error(`Errore HTTP ${resp.status} dal backend.`);
  }

  const data = await resp.json();
  if (!data || data.ok === false) {
    throw new Error((data && data.error) || 'Operazione rifiutata dal backend.');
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

export async function fetchDashboard(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    return computeDashboardFromState(state, 'demo');
  }
  const res = await callBackendPost(settings, 'getDashboard');
  return res.dashboard;
}

export async function syncDrive(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const sync = {
      filesProcessed: 2,
      fileNames: ['demo_bbva_domenica.xlsx', 'demo_revolut_domenica.csv'],
      imported: 0,
      duplicatesSkipped: 166,
      cancelledSkipped: 1,
      categorizedByRules: 0,
      categorizedByAI: 0,
      pendingAI: state.transactions.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare').length,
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

export async function categorizePendingAI(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    let count = 0;
    state.transactions.forEach((t) => {
      if (t.Fonte_Categoria === 'Da_Categorizzare') {
        t.Fonte_Categoria = 'AI';
        t.Flag_Verifica = 'AI';
        count++;
      }
    });
    saveDemoState(state);
    return {
      categorized: count,
      remaining: 0,
      warning: count > 0 ? 'Simulazione Demo completata.' : 'Nessun movimento in attesa.',
      dashboard: computeDashboardFromState(state, 'demo'),
    };
  }
  return callBackendPost(settings, 'categorizePendingAI');
}

export async function generateWeeklyReport(settings) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    const dash = computeDashboardFromState(state, 'demo');
    const view = dash.views['50']['3m'];
    const rep = {
      id: `REP_DEMO_${Date.now()}`,
      dataGenerazione: `${todayIso()} ${new Date().toTimeString().slice(0, 8)}`,
      periodoDa: dash.meta.lastDate,
      periodoA: dash.meta.lastDate,
      riepilogo: `Report rigenerato in modalità Demo: patrimonio netto personale ${view.kpis.netWorth.toFixed(0)}€, savings rate ${view.kpis.savingsRate.toFixed(1)}% e runway di ${view.kpis.runwayMonths.toFixed(1)} mesi.`,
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

export async function fetchTransactions(settings, { filter = 'review', account = 'all', search = '', page = 1, pageSize = 40 } = {}) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    let list = state.transactions.slice();
    const q = String(search || '').trim().toLowerCase();

    if (account !== 'all') list = list.filter((t) => t.Conto === account);
    if (filter === 'review') {
      list = list.filter((t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || t.Fonte_Categoria === 'Da_Categorizzare');
    } else if (filter === 'pending') {
      list = list.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare');
    } else if (filter === 'verifica') {
      list = list.filter((t) => t.Flag_Verifica === 'Verifica');
    } else if (filter === 'ai') {
      list = list.filter((t) => t.Fonte_Categoria === 'AI');
    } else if (filter === 'cash') {
      list = list.filter((t) => t.Conto === 'Contanti');
    }
    if (q) {
      list = list.filter((t) =>
        String(t.Descrizione || '').toLowerCase().includes(q) ||
        String(t.Categoria || '').toLowerCase().includes(q)
      );
    }
    list.sort((a, b) => String(b.Timestamp || b.Data).localeCompare(String(a.Timestamp || a.Data)));
    const total = list.length;
    const start = (page - 1) * pageSize;
    return { items: list.slice(start, start + pageSize), total, page, pageSize };
  }
  return callBackendPost(settings, 'getTransactions', { filter, account, search, page, pageSize });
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
    const category = String(payload.category || (delta < 0 ? 'Regali & Altro' : 'Extra (13ª / 14ª / Regali)')).trim();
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
    const clean = {
      id: payload.id || `SF_DEMO_${Date.now()}`,
      titolo: String(payload.titolo || '').trim(),
      importo: round2(Math.abs(Number(payload.importo))),
      dataPrevista: payload.dataPrevista,
      ricorrenza: payload.ricorrenza === 'annuale' ? 'annuale' : 'singola',
      note: String(payload.note || '').trim(),
      attiva: payload.attiva !== false,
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

export async function saveConfigValues(settings, payload) {
  if (settings.mode !== 'live') {
    const state = loadDemoState();
    ['pac_capitale_iniziale', 'contanti_iniziali', 'override_saldo_bbva', 'override_saldo_revolut'].forEach((k) => {
      if (Object.prototype.hasOwnProperty.call(payload, k)) {
        state.config[k] = payload[k] === '' ? '' : String(payload[k]);
      }
    });
    saveDemoState(state);
    return { dashboard: computeDashboardFromState(state, 'demo') };
  }
  return callBackendPost(settings, 'saveConfig', payload);
}
