import { CATEGORIES_OUT, CATEGORIES_IN, CATEGORIES_INTERNAL } from './constants.js';
import {
  round2,
  todayIso,
  parseIsoToUtcMs,
  msToIsoUtc,
  addDaysIso,
  addMonthsIso,
  median,
} from './utils.js';

function normalizeDesc(s) {
  return String(s || '').trim().toLowerCase().replace(/\s+/g, ' ');
}

function getCustomCategoriesFromConfig(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.categorie_custom) || '[]'));
    return Array.isArray(arr) ? arr.map((x) => String(x || '').trim()).filter(Boolean) : [];
  } catch (_) {
    return [];
  }
}

function getActiveOutCategories(configMap) {
  const seen = new Set();
  const out = [];
  [...CATEGORIES_OUT, ...getCustomCategoriesFromConfig(configMap)].forEach((c) => {
    const clean = String(c || '').trim();
    const k = clean.toLowerCase();
    if (clean && !seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  });
  return out;
}

function parseJsonArrayConfig(raw) {
  try {
    const arr = JSON.parse(String(raw || '[]'));
    return Array.isArray(arr) ? arr : [];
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

function computeSalarySplit(allTx) {
  const salaryTx = allTx.filter(
    (t) => t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base' && t.Importo_Netto > 0
  );
  if (salaryTx.length === 0) {
    return { baseMonthly: 0, extraByHash: {}, totalBaseByHash: {} };
  }
  const amounts = salaryTx.map((t) => t.Importo_Netto);
  const med = median(amounts);
  const ordinary = amounts.filter((a) => a <= med * 1.25);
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
  return { baseMonthly, extraByHash, totalBaseByHash };
}

function computeAccountDailySeries(accountTx, startIso, endIso, isCumulativeCash, cashInitial) {
  const endMs = parseIsoToUtcMs(endIso);
  const startMs = parseIsoToUtcMs(startIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) {
    return { avgBalance: isCumulativeCash ? round2(cashInitial) : 0, dailyMap: {} };
  }

  const sorted = accountTx.slice().sort((a, b) => String(a.Timestamp || a.Data).localeCompare(String(b.Timestamp || b.Data)));
  let ptr = 0;
  let currentBal = isCumulativeCash ? round2(cashInitial) : null;

  while (ptr < sorted.length && sorted[ptr].Data < startIso) {
    const t = sorted[ptr];
    if (isCumulativeCash) {
      currentBal = round2(currentBal + t._cashDelta);
    } else if (t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) {
      currentBal = t.Saldo_Dopo;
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
    dailyMap,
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

  const usedTr = new Set();
  const pairedBbvaHashes = new Set();
  const unmatchedBbva = [];

  bbvaPacEvents.forEach((b) => {
    const bMs = parseIsoToUtcMs(b.Data);
    let bestIdx = -1;
    let bestDelta = 999;
    for (let i = 0; i < trEvents.length; i++) {
      if (usedTr.has(i) || trEvents[i].amount <= 0) continue;
      if (Math.abs(trEvents[i].amount - b.amount) >= 0.02) continue;
      const deltaDays = Math.round((parseIsoToUtcMs(trEvents[i].Data) - bMs) / 86400000);
      if (deltaDays >= -2 && deltaDays <= 5 && Math.abs(deltaDays) < Math.abs(bestDelta)) {
        bestDelta = deltaDays;
        bestIdx = i;
      }
    }
    if (bestIdx !== -1) {
      usedTr.add(bestIdx);
      pairedBbvaHashes.add(b.ID_Hash);
    } else {
      unmatchedBbva.push(b);
    }
  });

  const canonicalEvents = [...trEvents, ...unmatchedBbva].sort((a, b) =>
    String(a.Timestamp || a.Data).localeCompare(String(b.Timestamp || b.Data))
  );
  return { canonicalEvents, pairedBbvaHashes };
}

export function detectRecurringPatterns(sortedAll) {
  const groups = {};
  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    const key = normalizeDesc(t.Descrizione);
    if (!key) return;
    if (!groups[key]) groups[key] = [];
    groups[key].push(t);
  });

  const recurringKeySet = new Set();
  const patterns = [];
  const lastGlobalDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  Object.keys(groups).forEach((key) => {
    const items = groups[key].slice().sort((a, b) => a.Data.localeCompare(b.Data));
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
    const monthsSet = new Set(monthsKeys);
    const monthlyAmounts = monthsKeys.map((ym) => byMonth[ym].sum);
    const med = median(monthlyAmounts);
    if (med <= 0) return;

    const minM = Math.min(...monthlyAmounts);
    const maxM = Math.max(...monthlyAmounts);
    const withinBandMonths = monthlyAmounts.filter((a) => a >= med * 0.55 && a <= med * 1.85).length;
    const varianceOk = (minM > 0 && (maxM / minM) <= 2.2) || withinBandMonths >= 3;
    const tightLargeRecurring = monthsCount >= 2 && med >= 300 && minM > 0 && (maxM / minM) <= 1.25;

    if (!((monthsCount >= 3 && varianceOk) || tightLargeRecurring)) return;

    recurringKeySet.add(key);

    // Calcola intervallo medio tra mesi/occorrenze distinte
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
      // Spese troppo frequenti (es. caffè quotidiano) restano fuori dalle stime future, ma senza falso alert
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

    // Non suggerire come spesa futura ricorrente le piccole abitudini da bar < 15€
    if (med < 15 && latest.Categoria === 'Bar & Ristoranti') return;

    patterns.push({
      patternKey: key,
      titolo: latest.Descrizione,
      account: topAccount,
      category: latest.Categoria,
      rawMedianAmount: round2(med),
      medianAmount50: round2(med * (topAccount === 'Revolut' ? 0.5 : 1.0)),
      medianAmount100: round2(med),
      count: items.length,
      monthsCount: monthsSet.size,
      avgIntervalDays,
      ricorrenza,
      lastDate: latest.Data,
      nextDate,
    });
  });

  patterns.sort((a, b) => b.rawMedianAmount - a.rawMedianAmount);
  return { recurringKeySet, patterns };
}

export function computeDashboardFromState(state, mode = 'demo') {
  const allTx = state.transactions || [];
  const configMap = state.config || {};
  const futureExpenses = state.futureExpenses || [];
  const reports = (state.reports || []).slice().sort((a, b) =>
    String(b.dataGenerazione || '').localeCompare(String(a.dataGenerazione || ''))
  );
  const rules = state.rules || [];

  const pacInit = round2(Number(configMap.pac_capitale_iniziale || 0));
  const cashInit = round2(Number(configMap.contanti_iniziali || 0));
  const overrideBbva = configMap.override_saldo_bbva !== '' && configMap.override_saldo_bbva !== undefined
    ? round2(Number(configMap.override_saldo_bbva))
    : null;
  const overrideRev = configMap.override_saldo_revolut !== '' && configMap.override_saldo_revolut !== undefined
    ? round2(Number(configMap.override_saldo_revolut))
    : null;

  const sortedAll = allTx.slice().sort((a, b) => String(a.Timestamp || a.Data).localeCompare(String(b.Timestamp || b.Data)));
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  const pacCanonical = computeCanonicalPacTransfers(sortedAll);
  const pacContribTotal = round2(pacCanonical.canonicalEvents.reduce((s, e) => s + e.amount, 0));
  const recurringInfo = detectRecurringPatterns(sortedAll);

  let bbvaTip = 0;
  let revTip = 0;
  const cashEvents = [];
  const yearsSet = new Set();

  sortedAll.forEach((t) => {
    if (t.Data && /^\d{4}/.test(t.Data)) yearsSet.add(t.Data.slice(0, 4));
    if (t.Conto === 'BBVA' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) bbvaTip = t.Saldo_Dopo;
    if (t.Conto === 'Revolut' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) revTip = t.Saldo_Dopo;
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

  const availableYears = Array.from(yearsSet).sort().reverse();
  const bbvaBalance = overrideBbva !== null && Number.isFinite(overrideBbva) ? overrideBbva : round2(bbvaTip);
  const revFullBalance = overrideRev !== null && Number.isFinite(overrideRev) ? overrideRev : round2(revTip);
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

  let extraAnnual13_14 = 0;
  let extraAnnualOther = 0;
  const incomeItems = [];

  sortedAll.forEach((t) => {
    if (t.Tipo === 'Entrata' || t.Tipo === 'Entrata_Rimborso' || t.Tipo === 'Entrata_Partner') {
      const isPartner = t.Tipo === 'Entrata_Partner';
      const isSalary = !isPartner && t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base';
      const basePart = isSalary ? (salaryInfo.totalBaseByHash[t.ID_Hash] || t.Importo_Netto) : 0;
      const extraPart = isSalary ? (salaryInfo.extraByHash[t.ID_Hash] || 0) : 0;
      incomeItems.push({
        id: t.ID_Hash,
        date: t.Data,
        account: t.Conto,
        type: t.Tipo,
        category: isPartner ? 'Versamenti Partner' : t.Categoria,
        desc: t.Descrizione,
        amount: round2(Math.abs(t.Importo_Netto)),
        isSalary,
        isPartner,
        basePart: round2(basePart),
        extraPart: round2(extraPart),
      });
    }
    if (t.Data.slice(0, 4) !== latestYear) return;
    if (t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base') {
      extraAnnual13_14 = round2(extraAnnual13_14 + (salaryInfo.extraByHash[t.ID_Hash] || 0));
    } else if (
      t.Tipo === 'Entrata' &&
      (t.Categoria === 'Extra (13ª / 14ª / Regali)' || t.Categoria === 'Extra (Interessi/Cashback)')
    ) {
      extraAnnualOther = round2(extraAnnualOther + Math.max(0, t.Importo_Netto));
    }
  });
  incomeItems.sort((a, b) => b.date.localeCompare(a.date));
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

    const bbvaDaily = computeAccountDailySeries(bbvaTxAll, startIso, lastDate, false, 0);
    const revDaily = computeAccountDailySeries(revTxAll, startIso, lastDate, false, 0);
    const cashDaily = computeAccountDailySeries(cashEvents, startIso, lastDate, true, cashInit);

    let sumCombined = 0;
    let daysCombined = 0;
    for (let ms = parseIsoToUtcMs(startIso); ms <= parseIsoToUtcMs(lastDate); ms += 86400000) {
      const iso = msToIsoUtc(ms);
      if (bbvaDaily.dailyMap[iso] === undefined && revDaily.dailyMap[iso] === undefined) continue;
      sumCombined += (bbvaDaily.dailyMap[iso] || 0)
        + ((revDaily.dailyMap[iso] || 0) * revFactor)
        + (cashDaily.dailyMap[iso] !== undefined ? cashDaily.dailyMap[iso] : cashInit);
      daysCombined++;
    }

    let totalExpenses = 0;
    let totalRefunds = 0;
    let totalIncome = 0;
    let partnerIncome = 0;
    let totalBaseIncome = 0;
    let totalExtraPeriod = 0;
    let flowToRevolut = 0;
    let flowToPac = 0;
    let bbvaToPac = 0;
    let flowToCash = 0;
    let bbvaDirectOut = 0;

    const catMap = {};
    const monthlyFlows = {};
    const ensureMonth = (ym) => {
      if (!monthlyFlows[ym]) {
        monthlyFlows[ym] = { month: ym, toRevolut: 0, toPac: 0, toCash: 0, expenses: 0, income: 0 };
      }
      return monthlyFlows[ym];
    };

    pacCanonical.canonicalEvents.forEach((ev) => {
      if (ev.Data >= startIso && ev.Data <= lastDate) {
        flowToPac = round2(flowToPac + ev.amount);
        ensureMonth(ev.Data.slice(0, 7)).toPac = round2(ensureMonth(ev.Data.slice(0, 7)).toPac + ev.amount);
      }
    });

    const accountStats = {
      all: { avgBalance: daysCombined > 0 ? round2(sumCombined / daysCombined) : 0, expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      BBVA: { avgBalance: bbvaDaily.avgBalance, expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Revolut: { avgBalance: round2(revDaily.avgBalance * revFactor), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Contanti: { avgBalance: cashDaily.avgBalance, expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
    };

    pTx.forEach((t) => {
      const m = ensureMonth(t.Data.slice(0, 7));
      const factor = t.Conto === 'Revolut' ? revFactor : 1.0;

      if (t.Tipo === 'Versamento_PAC') return;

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

      if (t.Tipo === 'Entrata_Partner') {
        if (shareMode === '100') {
          const pAmt = round2(Math.max(0, t.Importo_Netto));
          totalIncome = round2(totalIncome + pAmt);
          partnerIncome = round2(partnerIncome + pAmt);
          m.income = round2(m.income + pAmt);
        }
        return;
      }

      if (t.Tipo === 'Giroconto_In' || t.Tipo === 'Entrata_AltraCarta') return;

      if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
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
    const savingsRate = totalIncome > 0 ? round2(((totalIncome - netExpenses) / totalIncome) * 100) : 0;
    const liquidity = shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100;
    const runwayMonths = avgMonthlyExp > 0 ? round2(liquidity / avgMonthlyExp) : 0;

    const formatCats = (obj, totalRef) =>
      Object.keys(obj)
        .map((k) => ({
          name: k,
          amount: obj[k],
          pct: totalRef > 0 ? round2((obj[k] / totalRef) * 100) : 0,
        }))
        .sort((a, b) => b.amount - a.amount);

    const categoriesSorted = formatCats(catMap, totalExpenses);
    ['all', 'BBVA', 'Revolut', 'Contanti'].forEach((k) => {
      accountStats[k].netExpenses = round2(Math.max(0, accountStats[k].expenses - accountStats[k].refunds));
      accountStats[k].categories = formatCats(accountStats[k].categories, accountStats[k].expenses);
      accountStats[k].topExpenses.sort((a, b) => b.amount - a.amount);
      accountStats[k].topExpenses = accountStats[k].topExpenses.slice(0, 10);
    });

    const bbvaInTotal = round2(
      pTx
        .filter((t) => t.Conto === 'BBVA' && t.Tipo === 'Entrata')
        .reduce((s, t) => s + Math.max(0, t.Importo_Netto), 0)
    );
    const bbvaRetained = round2(Math.max(0, bbvaInTotal - flowToRevolut - bbvaToPac - flowToCash - bbvaDirectOut));
    const sankeyLinks = [];
    if (flowToRevolut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Revolut', value: flowToRevolut });
    if (bbvaToPac > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'PAC (Versato)', value: bbvaToPac });
    if (flowToCash > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Contanti', value: flowToCash });
    if (bbvaDirectOut > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Spese dirette BBVA', value: bbvaDirectOut });
    if (bbvaRetained > 0) sankeyLinks.push({ source: 'Entrate BBVA', target: 'Risparmio su BBVA', value: bbvaRetained });

    // Alert automatici (escludendo spese ricorrenti come l'affitto!)
    const weekStart = addDaysIso(lastDate, -6);
    const prev8Start = addDaysIso(weekStart, -56);
    const prev8End = addDaysIso(weekStart, -1);
    const recent14Start = addDaysIso(lastDate, -13);
    const last7ByCat = {};
    const prev8ByCat = {};
    const recent14Tx = [];
    const allAmountsByCat = {};

    sortedAll.forEach((t) => {
      if (t.Tipo !== 'Uscita') return;
      const amt = round2(Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? revFactor : 1.0));
      if (!allAmountsByCat[t.Categoria]) allAmountsByCat[t.Categoria] = [];
      allAmountsByCat[t.Categoria].push(amt);
      if (t.Data >= weekStart && t.Data <= lastDate) {
        last7ByCat[t.Categoria] = round2((last7ByCat[t.Categoria] || 0) + amt);
      } else if (t.Data >= prev8Start && t.Data <= prev8End) {
        prev8ByCat[t.Categoria] = round2((prev8ByCat[t.Categoria] || 0) + amt);
      }
      if (t.Data >= recent14Start && t.Data <= lastDate) {
        recent14Tx.push({ tx: t, amt });
      }
    });

    const weeklyComparison = [];
    const alerts = [];
    const allCats = new Set([...Object.keys(last7ByCat), ...Object.keys(prev8ByCat)]);
    allCats.forEach((cat) => {
      const w7 = round2(last7ByCat[cat] || 0);
      const avgW = round2((prev8ByCat[cat] || 0) / 8);
      const deltaPct = avgW > 0 ? round2(((w7 - avgW) / avgW) * 100) : (w7 > 0 ? 100 : 0);
      weeklyComparison.push({ category: cat, last7: w7, weeklyAvg8: avgW, deltaPct });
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

    recent14Tx.forEach(({ tx, amt }) => {
      const pKey = normalizeDesc(tx.Descrizione);
      if (recurringInfo.recurringKeySet.has(pKey) || tx.Categoria === 'Casa') return;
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
      periodKey,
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
        netWorth,
        liquidity,
        baseMonthlySalary: salaryInfo.baseMonthly,
        extraAnnual: extraAnnualTotal,
        extraAnnual13_14,
        extraAnnualOther,
        extraPeriod: totalExtraPeriod,
        totalIncome,
        partnerIncome,
        avgMonthlyPartnerIncome: round2(partnerIncome / monthsSpan),
        totalBaseIncome,
        totalExpenses,
        totalRefunds,
        netExpenses,
        avgMonthlyExpenses: avgMonthlyExp,
        avgMonthlyIncome,
        savingsRate,
        personalSavingsRate: savingsRate, // sovrascritto sotto per '100'
        runwayMonths,
      },
      flows: {
        toRevolut: flowToRevolut,
        toPac: flowToPac,
        bbvaToPac,
        toCash: flowToCash,
        bbvaDirectOut,
        bbvaInTotal,
        bbvaRetained,
        monthly: Object.keys(monthlyFlows).sort().map((ym) => monthlyFlows[ym]),
        sankeyLinks,
      },
      categories: categoriesSorted,
      accountDetails: accountStats,
      alerts: alerts.slice(0, 6),
      weeklyComparison,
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

  // Mantiene personalSavingsRate coerente sulla quota personale (50%) anche in vista 100% Coppia
  ['3m', '6m', '12m', 'all'].forEach((pk) => {
    views['100'][pk].kpis.personalSavingsRate = views['50'][pk].kpis.savingsRate;
  });

  const buildProjectionBase = (shareMode) => {
    const v12 = views[shareMode]['12m'];
    const m = Math.max(1, v12.monthsSpan);
    return {
      referenceDate: lastDate,
      pacCurrent: silosBase.pac,
      liquidityCurrent: shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100,
      pacMonthly: round2(v12.flows.toPac / m),
      netLiquidSavingsMonthly: round2((v12.kpis.totalIncome - v12.kpis.netExpenses - v12.flows.toPac) / m),
      avgMonthlyIncome: v12.kpis.avgMonthlyIncome,
      avgMonthlyExpenses: v12.kpis.avgMonthlyExpenses,
      partnerMonthlyIncome: round2(v12.kpis.partnerIncome / m),
    };
  };

  // Stime future ricorrenti non ancora confermate né scartate
  const dismissedSet = new Set(parseJsonArrayConfig(configMap.stime_scartate).map((x) => normalizeDesc(x)));
  const confirmedPatterns = new Set(
    futureExpenses
      .filter((f) => f.stato !== 'Scartata')
      .map((f) => normalizeDesc(f.patternMatch || f.titolo))
  );
  const predictedFutureExpenses = recurringInfo.patterns.filter((p) => {
    if (dismissedSet.has(p.patternKey)) return false;
    if (confirmedPatterns.has(p.patternKey)) return false;
    for (const cp of confirmedPatterns) {
      if (cp && (p.patternKey.includes(cp) || cp.includes(p.patternKey))) return false;
    }
    return true;
  });

  // Conteggi precisi categorizzazione (solo uscite)
  const expenseRows = sortedAll.filter((t) => t.Tipo === 'Uscita' && t.Importo_Netto < 0);
  const pendingAI = expenseRows.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare').length;
  const totalExpensesCount = expenseRows.length;
  const categorizedExpenses = Math.max(0, totalExpensesCount - pendingAI);
  const catPct = totalExpensesCount > 0 ? Math.round((categorizedExpenses / totalExpensesCount) * 100) : 100;
  const verificaOnlyCount = sortedAll.filter((t) => t.Flag_Verifica === 'Verifica').length;
  const aiOnlyCount = sortedAll.filter((t) => t.Fonte_Categoria === 'AI').length;
  const reviewCount = sortedAll.filter(
    (t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || (t.Fonte_Categoria === 'Da_Categorizzare' && t.Importo_Netto < 0)
  ).length;

  let lastSyncStats = null;
  if (configMap.ultimo_sync_stats) {
    try { lastSyncStats = JSON.parse(configMap.ultimo_sync_stats); } catch (_) {}
  }

  return {
    meta: {
      version: '2.1.0',
      mode,
      earliestDate,
      lastDate,
      latestYear,
      availableYears,
      totalTransactions: sortedAll.length,
      pendingAICount: pendingAI,
      reviewCount,
      verificaOnlyCount,
      counts: {
        pendingAI,
        verifica: verificaOnlyCount,
        ai: aiOnlyCount,
        review: reviewCount,
        total: sortedAll.length,
      },
      categorizationProgress: {
        totalExpenses: totalExpensesCount,
        categorizedExpenses,
        pendingAI,
        pct: catPct,
      },
      tokenUsage: readTokenUsage(configMap),
      lastSync: configMap.ultimo_sync || '',
      lastSyncStats,
    },
    silosBase,
    views,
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
    customCategories: getCustomCategoriesFromConfig(configMap),
    categoryProposals: parseJsonArrayConfig(configMap.proposte_categorie_ai),
    predictedFutureExpenses,
    incomeItems,
    futureExpenses,
    reports,
    rules,
    categories: {
      out: getActiveOutCategories(configMap),
      in: CATEGORIES_IN,
      internal: CATEGORIES_INTERNAL,
    },
  };
}

export function computeAccountDetail(state, { startDate, endDate, account = 'all', shareMode = '50', category = 'all' } = {}) {
  const allTx = state.transactions || [];
  const configMap = state.config || {};
  const cashInit = round2(Number(configMap.contanti_iniziali || 0));
  const sortedAll = allTx.slice().sort((a, b) => String(a.Timestamp || a.Data).localeCompare(String(b.Timestamp || b.Data)));
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();

  let startIso = startDate || earliestDate;
  let endIso = endDate || lastDate;
  if (startIso > endIso) {
    const tmp = startIso;
    startIso = endIso;
    endIso = tmp;
  }
  const revFactor = shareMode === '50' ? 0.5 : 1.0;

  const sMs = parseIsoToUtcMs(startIso);
  const eMs = parseIsoToUtcMs(endIso);
  const daysSpan = (!Number.isNaN(sMs) && !Number.isNaN(eMs))
    ? Math.max(1, Math.round((eMs - sMs) / 86400000) + 1)
    : 1;
  const granularity = daysSpan <= 45 ? 'day' : (daysSpan <= 130 ? 'week' : 'month');

  function bucketKeyForDate(iso) {
    const clean = String(iso || '').slice(0, 10);
    if (granularity === 'day') return clean;
    if (granularity === 'month') return clean.slice(0, 7);
    const ms = parseIsoToUtcMs(clean);
    if (Number.isNaN(ms)) return clean;
    const d = new Date(ms);
    const dow = (d.getUTCDay() + 6) % 7;
    return msToIsoUtc(ms - dow * 86400000);
  }

  const bucketKeys = [];
  const bucketSeen = new Set();
  const spendOverallMap = {};
  const spendCatMap = {};
  const incomeMap = {};

  function ensureBucket(k) {
    if (!bucketSeen.has(k)) {
      bucketSeen.add(k);
      bucketKeys.push(k);
      spendOverallMap[k] = 0;
      spendCatMap[k] = 0;
      incomeMap[k] = 0;
    }
  }

  if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
    if (granularity === 'month') {
      let curYm = startIso.slice(0, 7);
      const endYm = endIso.slice(0, 7);
      let guard = 0;
      while (curYm <= endYm && guard < 240) {
        ensureBucket(curYm);
        curYm = addMonthsIso(`${curYm}-01`, 1).slice(0, 7);
        guard++;
      }
    } else {
      for (let ms = sMs; ms <= eMs; ms += 86400000) {
        ensureBucket(bucketKeyForDate(msToIsoUtc(ms)));
      }
    }
  }

  const bbvaTxAll = sortedAll.filter((t) => t.Conto === 'BBVA');
  const revTxAll = sortedAll.filter((t) => t.Conto === 'Revolut');
  const cashEvents = [];
  sortedAll.forEach((t) => {
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

  const bbvaDaily = computeAccountDailySeries(bbvaTxAll, startIso, endIso, false, 0);
  const revDaily = computeAccountDailySeries(revTxAll, startIso, endIso, false, 0);
  const cashDaily = computeAccountDailySeries(cashEvents, startIso, endIso, true, cashInit);

  let avgBalance = 0;
  let balanceSeriesRaw = [];
  if (account === 'BBVA') {
    avgBalance = bbvaDaily.avgBalance;
    if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
      for (let ms = sMs; ms <= eMs; ms += 86400000) {
        const iso = msToIsoUtc(ms);
        if (bbvaDaily.dailyMap[iso] !== undefined) {
          balanceSeriesRaw.push({ date: iso, value: round2(bbvaDaily.dailyMap[iso]) });
        }
      }
    }
  } else if (account === 'Revolut') {
    avgBalance = round2(revDaily.avgBalance * revFactor);
    if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
      for (let ms = sMs; ms <= eMs; ms += 86400000) {
        const iso = msToIsoUtc(ms);
        if (revDaily.dailyMap[iso] !== undefined) {
          balanceSeriesRaw.push({ date: iso, value: round2(revDaily.dailyMap[iso] * revFactor) });
        }
      }
    }
  } else if (account === 'Contanti') {
    avgBalance = cashDaily.avgBalance;
    if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
      for (let ms = sMs; ms <= eMs; ms += 86400000) {
        const iso = msToIsoUtc(ms);
        if (cashDaily.dailyMap[iso] !== undefined) {
          balanceSeriesRaw.push({ date: iso, value: round2(cashDaily.dailyMap[iso]) });
        }
      }
    }
  } else {
    let sum = 0;
    let days = 0;
    if (!Number.isNaN(sMs) && !Number.isNaN(eMs)) {
      for (let ms = sMs; ms <= eMs; ms += 86400000) {
        const iso = msToIsoUtc(ms);
        if (bbvaDaily.dailyMap[iso] === undefined && revDaily.dailyMap[iso] === undefined) continue;
        const val = round2(
          (bbvaDaily.dailyMap[iso] || 0)
          + ((revDaily.dailyMap[iso] || 0) * revFactor)
          + (cashDaily.dailyMap[iso] !== undefined ? cashDaily.dailyMap[iso] : cashInit)
        );
        balanceSeriesRaw.push({ date: iso, value: val });
        sum += val;
        days++;
      }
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
    Revolut: { gross: 0, refunds: 0, net: 0, count: 0 },
    Contanti: { gross: 0, refunds: 0, net: 0, count: 0 },
  };

  let grossExpenses = 0;
  let refunds = 0;
  let totalIncome = 0;
  let txCount = 0;
  const catMap = {};
  const matchingTx = [];

  sortedAll.forEach((t) => {
    if (t.Data < startIso || t.Data > endIso) return;
    if (t.Tipo === 'Versamento_PAC' || t.Tipo === 'Giroconto_In' || t.Tipo === 'Entrata_AltraCarta') return;
    const factor = t.Conto === 'Revolut' ? revFactor : 1.0;

    if (t.Tipo === 'Entrata_Partner') {
      if (shareMode === '100' && (account === 'all' || account === 'Revolut')) {
        const pAmt = round2(Math.max(0, t.Importo_Netto));
        totalIncome = round2(totalIncome + pAmt);
        const bk = bucketKeyForDate(t.Data);
        ensureBucket(bk);
        incomeMap[bk] = round2((incomeMap[bk] || 0) + pAmt);
      }
      return;
    }

    if (t.Tipo === 'Entrata_Rimborso' || (t.Tipo === 'Entrata' && t.Categoria === 'Rimborsi')) {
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
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti' && t.Costo > 0) {
      effAmt = round2(t.Costo * factor);
      effCat = 'Regali & Altro';
    } else if (t.Tipo === 'Uscita') {
      effAmt = round2(Math.abs(t.Importo_Netto) * factor);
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
    });
  });

  ['BBVA', 'Revolut', 'Contanti'].forEach((k) => {
    perAccountNet[k].net = round2(Math.max(0, perAccountNet[k].gross - perAccountNet[k].refunds));
  });

  const netExpenses = round2(Math.max(0, grossExpenses - refunds));
  const totalCatRef = Object.keys(catMap).reduce((s, k) => s + catMap[k], 0);
  const categories = Object.keys(catMap)
    .map((k) => ({ name: k, amount: catMap[k], pct: totalCatRef > 0 ? round2((catMap[k] / totalCatRef) * 100) : 0 }))
    .sort((a, b) => b.amount - a.amount);

  const totalTransactionsCount = matchingTx.length;
  const txLimit = category !== 'all' ? 1000 : 250;
  const topExpenses = matchingTx.slice().sort((a, b) => b.amount - a.amount).slice(0, 15);
  const transactions = matchingTx.slice().sort((a, b) => b.date.localeCompare(a.date)).slice(0, txLimit);

  return {
    startDate: startIso,
    endDate: endIso,
    account,
    category,
    shareMode,
    avgBalance,
    totalIncome,
    grossExpenses,
    refunds,
    netExpenses,
    txCount,
    totalTransactionsCount,
    perAccountNet,
    categories,
    topExpenses,
    transactions,
    trends: {
      granularity,
      spendingOverall: bucketKeys.map((k) => ({ key: k, value: round2(spendOverallMap[k] || 0) })),
      spendingCategory: bucketKeys.map((k) => ({ key: k, value: round2(spendCatMap[k] || 0) })),
      income: bucketKeys.map((k) => ({ key: k, value: round2(incomeMap[k] || 0) })),
      balance: balanceSeries,
    },
  };
}

/**
 * Calcola la proiezione futura supportando:
 * - rendimento annuo atteso PAC (anche negativo, es. -5% o +7%; 0% = lineare solo capitale versato)
 * - orizzonti liberi (6M/12M/24M/36M o anno target es. 2037)
 * - ricorrenze singola / mensile / bimestrale / annuale
 */
export function computeFutureProjection(projBase, futureExpenses, horizonMonths, expectedReturnPct = 0) {
  const refDate = projBase.referenceDate || todayIso();
  const n = Math.max(1, Number(horizonMonths) || 12);
  const endDate = addMonthsIso(refDate, n);

  const annualRateRaw = Number(expectedReturnPct);
  const annualRate = Number.isFinite(annualRateRaw) ? Math.max(-0.99, annualRateRaw / 100) : 0;

  let futureTotal = 0;
  const matched = [];
  const includedInAvg = [];

  (futureExpenses || []).forEach((exp) => {
    if (exp.attiva === false || exp.stato === 'Avvenuta' || exp.stato === 'Scartata') return;
    const amt = Math.abs(Number(exp.importo) || 0);
    if (amt <= 0 || !exp.dataPrevista) return;

    const ric = String(exp.ricorrenza || 'singola').toLowerCase();
    // Le stime automatiche mensili/bimestrali sono già dentro la media spese storiche (evitiamo doppio conteggio)
    if (exp.origine === 'Stima_Auto' && (ric === 'mensile' || ric === 'bimestrale')) {
      includedInAvg.push({ titolo: exp.titolo, importo: amt, ricorrenza: ric });
      return;
    }

    if (ric === 'mensile' || ric === 'bimestrale' || ric === 'annuale') {
      const stepMonths = ric === 'mensile' ? 1 : (ric === 'bimestrale' ? 2 : 12);
      let occDate = exp.dataPrevista;
      let guard = 0;
      while (occDate <= refDate && guard < 120) {
        occDate = addMonthsIso(occDate, stepMonths);
        guard++;
      }
      let occurrences = 0;
      while (occDate <= endDate && guard < 600) {
        futureTotal = round2(futureTotal + amt);
        occurrences++;
        occDate = addMonthsIso(occDate, stepMonths);
        guard++;
      }
      if (occurrences > 0) {
        matched.push({ titolo: exp.titolo, total: round2(amt * occurrences), occurrences, ricorrenza: ric });
      }
    } else if (exp.dataPrevista > refDate && exp.dataPrevista <= endDate) {
      futureTotal = round2(futureTotal + amt);
      matched.push({ titolo: exp.titolo, total: round2(amt), occurrences: 1, ricorrenza: 'singola' });
    }
  });

  const pacAdded = round2(projBase.pacMonthly * n);
  const pacContributedTotal = round2(projBase.pacCurrent + pacAdded);
  let pacEstimated = pacContributedTotal;
  if (Math.abs(annualRate) >= 1e-6) {
    const monthlyRate = Math.pow(1 + annualRate, 1 / 12) - 1;
    const growth = Math.pow(1 + monthlyRate, n);
    pacEstimated = round2(
      projBase.pacCurrent * growth +
      projBase.pacMonthly * ((growth - 1) / monthlyRate)
    );
  }
  const pacYield = round2(pacEstimated - pacContributedTotal);

  const liquidityEstimated = round2(
    projBase.liquidityCurrent + projBase.netLiquidSavingsMonthly * n - futureTotal
  );
  const liquidityDeltaPct = projBase.liquidityCurrent > 0
    ? round2(((liquidityEstimated - projBase.liquidityCurrent) / projBase.liquidityCurrent) * 100)
    : 0;

  return {
    horizonMonths: n,
    endDate,
    expectedReturnPct: round2(annualRate * 100),
    pacCurrent: projBase.pacCurrent,
    pacContributedTotal,
    pacEstimated,
    pacAdded,
    pacYield,
    pacMonthly: projBase.pacMonthly,
    avgMonthlyIncome: projBase.avgMonthlyIncome,
    avgMonthlyExpenses: projBase.avgMonthlyExpenses,
    partnerMonthlyIncome: projBase.partnerMonthlyIncome || 0,
    netLiquidSavingsMonthly: projBase.netLiquidSavingsMonthly,
    liquidityCurrent: projBase.liquidityCurrent,
    liquidityEstimated,
    liquidityDeltaPct,
    futureTotal,
    matched,
    includedInAvg,
    netWorthEstimated: round2(pacEstimated + liquidityEstimated),
  };
}
