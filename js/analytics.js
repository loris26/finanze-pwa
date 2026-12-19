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

  const sorted = accountTx.slice().sort((a, b) => a.Timestamp.localeCompare(b.Timestamp));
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

  let bbvaTip = 0;
  let revTip = 0;
  const cashEvents = [];

  sortedAll.forEach((t) => {
    if (t.Conto === 'BBVA' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) bbvaTip = t.Saldo_Dopo;
    if (t.Conto === 'Revolut' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined) revTip = t.Saldo_Dopo;
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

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
  sortedAll.forEach((t) => {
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
      all: { avgBalance: daysCombined > 0 ? round2(sumCombined / daysCombined) : 0, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      BBVA: { avgBalance: bbvaDaily.avgBalance, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Revolut: { avgBalance: round2(revDaily.avgBalance * revFactor), expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Contanti: { avgBalance: cashDaily.avgBalance, expenses: 0, txCount: 0, categories: {}, topExpenses: [] },
    };

    pTx.forEach((t) => {
      const m = ensureMonth(t.Data.slice(0, 7));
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
        totalRefunds = round2(totalRefunds + Math.abs(t.Importo_Netto) * factor);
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

    // Alert automatici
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
        totalBaseIncome,
        totalExpenses,
        totalRefunds,
        netExpenses,
        avgMonthlyExpenses: avgMonthlyExp,
        avgMonthlyIncome,
        savingsRate,
        runwayMonths,
      },
      flows: {
        toRevolut: flowToRevolut,
        toPac: flowToPac,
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
    };
  };

  let lastSyncStats = null;
  if (configMap.ultimo_sync_stats) {
    try { lastSyncStats = JSON.parse(configMap.ultimo_sync_stats); } catch (_) {}
  }

  return {
    meta: {
      version: '2.0.0',
      mode,
      earliestDate,
      lastDate,
      latestYear,
      totalTransactions: sortedAll.length,
      pendingAICount: sortedAll.filter((t) => t.Fonte_Categoria === 'Da_Categorizzare').length,
      reviewCount: sortedAll.filter((t) => t.Flag_Verifica === 'Verifica' || t.Flag_Verifica === 'AI' || t.Fonte_Categoria === 'AI' || t.Fonte_Categoria === 'Da_Categorizzare').length,
      verificaOnlyCount: sortedAll.filter((t) => t.Flag_Verifica === 'Verifica').length,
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
    futureExpenses,
    reports,
    rules,
    categories: {
      out: CATEGORIES_OUT,
      in: CATEGORIES_IN,
      internal: CATEGORIES_INTERNAL,
    },
  };
}

/**
 * Calcola la proiezione futura (PAC strettamente lineare = solo capitale versato, nessun rendimento).
 */
export function computeFutureProjection(projBase, futureExpenses, horizonMonths) {
  const refDate = projBase.referenceDate || todayIso();
  const endDate = addMonthsIso(refDate, horizonMonths);

  // Calcola totale spese future attive che cadono nell'intervallo (refDate, endDate]
  let futureTotal = 0;
  const matched = [];
  (futureExpenses || []).forEach((exp) => {
    if (exp.attiva === false) return;
    const amt = Math.abs(Number(exp.importo) || 0);
    if (amt <= 0 || !exp.dataPrevista) return;

    if (exp.ricorrenza === 'annuale') {
      let occDate = exp.dataPrevista;
      // Riporta al primo evento futuro > refDate
      let guard = 0;
      while (occDate <= refDate && guard < 30) {
        occDate = addMonthsIso(occDate, 12);
        guard++;
      }
      let occurrences = 0;
      while (occDate <= endDate && guard < 60) {
        futureTotal = round2(futureTotal + amt);
        occurrences++;
        occDate = addMonthsIso(occDate, 12);
        guard++;
      }
      if (occurrences > 0) {
        matched.push({ titolo: exp.titolo, total: round2(amt * occurrences), occurrences, ricorrenza: 'annuale' });
      }
    } else if (exp.dataPrevista > refDate && exp.dataPrevista <= endDate) {
      futureTotal = round2(futureTotal + amt);
      matched.push({ titolo: exp.titolo, total: round2(amt), occurrences: 1, ricorrenza: 'singola' });
    }
  });

  // PAC strettamente lineare (solo capitale versato)
  const pacEstimated = round2(projBase.pacCurrent + projBase.pacMonthly * horizonMonths);
  const pacAdded = round2(projBase.pacMonthly * horizonMonths);

  // Liquidità stimata = attuale + risparmio liquido medio * mesi - spese future previste
  const liquidityEstimated = round2(
    projBase.liquidityCurrent + projBase.netLiquidSavingsMonthly * horizonMonths - futureTotal
  );
  const liquidityDeltaPct = projBase.liquidityCurrent > 0
    ? round2(((liquidityEstimated - projBase.liquidityCurrent) / projBase.liquidityCurrent) * 100)
    : 0;

  return {
    horizonMonths,
    endDate,
    pacEstimated,
    pacAdded,
    pacMonthly: projBase.pacMonthly,
    liquidityCurrent: projBase.liquidityCurrent,
    liquidityEstimated,
    liquidityDeltaPct,
    futureTotal,
    matched,
    netWorthEstimated: round2(pacEstimated + liquidityEstimated),
  };
}
