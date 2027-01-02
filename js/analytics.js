import { CATEGORIES_OUT, CATEGORIES_IN, CATEGORIES_INTERNAL, REQUIRED_BACKEND_VERSION } from './constants.js';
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
  let out = String(s || '');
  try {
    out = out.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  } catch (_) {}
  return out.trim().toLowerCase().replace(/\s+/g, ' ');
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
  let sourceList = null;
  const rawCfg = String((configMap && configMap.categorie_out_config) || '').trim();
  if (rawCfg) {
    try {
      const parsed = JSON.parse(rawCfg);
      if (Array.isArray(parsed) && parsed.length > 0) sourceList = parsed;
    } catch (_) {}
  }
  const base = sourceList ? sourceList : [...CATEGORIES_OUT, ...getCustomCategoriesFromConfig(configMap)];
  base.forEach((c) => {
    const clean = String(c || '').trim();
    const k = clean.toLowerCase();
    if (clean && !seen.has(k)) {
      seen.add(k);
      out.push(clean);
    }
  });
  if (!seen.has('altro')) out.push('Altro');
  return out;
}

function getRefundLinksFromConfig(configMap) {
  try {
    const arr = JSON.parse(String((configMap && configMap.rimborsi_links) || '[]'));
    return Array.isArray(arr)
      ? arr.filter((x) => x && x.refundId && (x.status === 'verified' || x.status === 'ignored'))
      : [];
  } catch (_) {
    return [];
  }
}

const REFUND_STOP_WORDS = {
  pagamento: true, rimborso: true, refund: true, acquisto: true, ordine: true,
  carta: true, pos: true, bonifico: true, spesa: true, online: true,
  com: true, srl: true, spa: true, the: true, per: true, del: true, con: true,
  reso: true, storno: true, accredito: true, transfer: true, from: true,
};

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
  return { exact: false, shared };
}

export const DEFAULT_PERSONAL_WEIGHTS = Object.freeze({
  BBVA: 1,
  Webank: 1,
  Revolut: 0.5,
  PAC: 1,
  Contanti: 1,
});

export const DEFAULT_COUPLE_WEIGHTS = Object.freeze({
  BBVA: 0,
  Webank: 0,
  Revolut: 1,
  PAC: 0,
  Contanti: 0,
});

export function normalizeAccountWeights(raw, fallbackMode = '50') {
  const base = String(fallbackMode) === '100' ? DEFAULT_COUPLE_WEIGHTS : DEFAULT_PERSONAL_WEIGHTS;
  if (!raw || typeof raw !== 'object') return { ...base };
  const clamp01 = (v, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    return n > 0 ? 1 : 0;
  };
  const clampRev = (v, def) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return def;
    if (n <= 0) return 0;
    if (n >= 0.75) return 1;
    return 0.5;
  };
  return {
    BBVA: clamp01(raw.BBVA ?? raw.bbva, base.BBVA),
    Webank: clamp01(raw.Webank ?? raw.webank, base.Webank),
    Revolut: clampRev(raw.Revolut ?? raw.revolut, base.Revolut),
    PAC: clamp01(raw.PAC ?? raw.pac, base.PAC),
    Contanti: clamp01(raw.Contanti ?? raw.contanti, base.Contanti),
  };
}

export function getAccountWeight(account, weights) {
  if (!weights || typeof weights !== 'object') return 1;
  const k = String(account || '');
  if (k === 'BBVA') return Number(weights.BBVA) || 0;
  if (k === 'Webank') return Number(weights.Webank) || 0;
  if (k === 'Revolut') return Number(weights.Revolut) || 0;
  if (k === 'PAC') return Number(weights.PAC) || 0;
  if (k === 'Contanti') return Number(weights.Contanti) || 0;
  return 1;
}

export function isCoupleOnlyWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 0
    && (Number(w.Webank) || 0) === 0
    && (Number(w.Contanti) || 0) === 0
    && (Number(w.PAC) || 0) === 0
    && (Number(w.Revolut) || 0) > 0;
}

export function isDefaultPersonalWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 1
    && (Number(w.Webank) || 0) === 1
    && (Number(w.Revolut) || 0) === 0.5
    && (Number(w.PAC) || 0) === 1
    && (Number(w.Contanti) || 0) === 1;
}

export function isDefaultCoupleWeights(w) {
  if (!w || typeof w !== 'object') return false;
  return (Number(w.BBVA) || 0) === 0
    && (Number(w.Webank) || 0) === 0
    && (Number(w.Revolut) || 0) === 1
    && (Number(w.PAC) || 0) === 0
    && (Number(w.Contanti) || 0) === 0;
}

export function weightsSignature(w) {
  const n = normalizeAccountWeights(w, '50');
  return `B${n.BBVA}_W${n.Webank}_R${n.Revolut}_P${n.PAC}_C${n.Contanti}`;
}

export function getEffectiveExpenseAmount(tx, shareModeOrWeights, refundMatching) {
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

export function computeRefundMatching(sortedAll, refundLinks) {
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

  // Precompute normalized desc, tokens, and UTC ms only when undecided refunds exist
  if (undecidedRefunds.length > 0 && expenses.length > 0) {
    const expMeta = new Array(expenses.length);
    for (let i = 0; i < expenses.length; i++) {
      const e = expenses[i];
      const norm = normalizeDesc(e.Descrizione || '');
      expMeta[i] = {
        e,
        date: e.Data,
        ms: parseIsoToUtcMs(e.Data),
        absAmt: round2(Math.abs(e.Importo_Netto)),
        norm,
        tokens: refundMerchantTokensFromNorm(norm),
      };
    }

    // Binary search lowerBound on sorted expMeta by date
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
            score,
            dayDist,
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
        suggestedIds,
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
    const e50 = getEffectiveExpenseAmount(expTx, '50', { expenseRefundedMap });
    const e100 = getEffectiveExpenseAmount(expTx, '100', { expenseRefundedMap });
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
    expenseRefundedMap,
    verifiedRefundIdSet,
    pending,
    verified,
    ignored,
    totalExcludedEur50,
    totalExcludedEur100,
  };
}

function parseJsonObjectConfig(raw) {
  try {
    const obj = JSON.parse(String(raw || '{}'));
    return (obj && typeof obj === 'object' && !Array.isArray(obj)) ? obj : {};
  } catch (_) {
    return {};
  }
}

export function isForfaitDec31Tx(tx, customIdsSet = null) {
  if (!tx || tx.Tipo !== 'Uscita' || !(Number(tx.Importo_Netto) < 0)) return false;
  if (customIdsSet && customIdsSet.has(tx.ID_Hash)) return true;
  const dateStr = String(tx.Data || '').slice(0, 10);
  if (!dateStr.endsWith('-12-31')) return false;
  const desc = String(tx.Descrizione || '');
  const isCashDec31 = tx.Conto === 'Contanti';
  const isKeywordMatch = /\b(forfait|allineamento|pregress|rettifica|stima\s*ann|chiusura\s*ann)\b/i.test(desc);
  return isCashDec31 || isKeywordMatch;
}

function applyForfaitAdjustment(sortedAll, configMap) {
  const rawMode = String((configMap && configMap.forfait_mode) || 'spread').toLowerCase();
  const mode = (rawMode === 'exclude' || rawMode === 'raw') ? rawMode : 'spread';
  const customIds = new Set(parseJsonArrayConfig(configMap && configMap.forfait_tx_ids));
  const detectedItems = [];
  const adjusted = [];
  let totalAmount50 = 0;
  let totalAmount100 = 0;

  (sortedAll || []).forEach((t) => {
    if (!isForfaitDec31Tx(t, customIds)) {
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
        const mm = String(m).padStart(2, '0');
        const sliceDate = `${yr}-${mm}-15`;
        adjusted.push({
          ...t,
          ID_Hash: `${t.ID_Hash}__forfait_${mm}`,
          Data: sliceDate,
          Timestamp: `${sliceDate}T12:00:00`,
          Importo_Netto: sliceNet,
          Importo_Lordo: sliceGross,
          _isForfaitSlice: true,
        });
      }
    }
    // mode === 'exclude': omit from analyticsTx
  });

  if (mode === 'spread' && detectedItems.length > 0) {
    adjusted.sort(cmpTxAsc);
  }
  return {
    analyticsTx: adjusted,
    forfaitInfo: {
      mode,
      count: detectedItems.length,
      totalAmount50,
      totalAmount100,
      items: detectedItems,
    },
  };
}

export function computeCurrentMonthCoupleBalance(sortedAll, lastDate, configMap = null) {
  const refDate = String(lastDate || todayIso()).slice(0, 10);
  const ym = refDate.slice(0, 7);
  const monthStart = `${ym}-01`;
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
          who,
          rawMonth: rawYm,
          effectiveMonth: effYm,
          isDeferred,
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
    userRevolutIn,
    userCount,
    partnerRevolutIn,
    partnerCount,
    otherCardIn,
    userTotal,
    partnerTotal,
    combinedTotal,
    userSharePct: combinedTotal > 0 ? round2((userTotal / combinedTotal) * 100) : 50,
    partnerSharePct: combinedTotal > 0 ? round2((partnerTotal / combinedTotal) * 100) : 50,
    diff,
    equalizeDirect: round2(Math.abs(diff) / 2),
    source: userRevolutIn > 0 ? 'revolut' : 'bbva_fallback',
    transfers: transfers.sort((a, b) => cmpStrDesc(a.date, b.date)),
    deferredToNextCount,
    deferredToNextTotal,
  };
}

export function computeCurrentYearCoupleBalance(sortedAll, lastDate, configMap = null) {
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
    userTotal,
    partnerTotal,
    combinedTotal,
    userCount,
    partnerCount,
    userSharePct: combinedTotal > 0 ? round2((userTotal / combinedTotal) * 100) : 50,
    partnerSharePct: combinedTotal > 0 ? round2((partnerTotal / combinedTotal) * 100) : 50,
    diff,
    equalizeDirect: round2(Math.abs(diff) / 2),
  };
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
  const salaryTx = allTx
    .filter((t) => t.Tipo === 'Entrata' && t.Categoria === 'Stipendio Base' && t.Importo_Netto > 0)
    .sort((a, b) => cmpStrAsc(a.Data, b.Data));
  if (salaryTx.length === 0) {
    return { baseMonthly: 0, lastBaseSalary: 0, extraByHash: {}, totalBaseByHash: {} };
  }
  const amounts = salaryTx.map((t) => t.Importo_Netto);
  const med = median(amounts);
  const ordinary = amounts.filter((a) => a <= med * 1.25);
  const baseMonthly = ordinary.length > 0
    ? round2(ordinary.reduce((s, v) => s + v, 0) / ordinary.length)
    : round2(med);

  // Ultimo stipendio ordinario (escluse 13a/14a)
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
  return { baseMonthly, lastBaseSalary, extraByHash, totalBaseByHash };
}

function buildIsoDayRange(startIso, endIso) {
  const startMs = parseIsoToUtcMs(startIso);
  const endMs = parseIsoToUtcMs(endIso);
  if (Number.isNaN(startMs) || Number.isNaN(endMs) || startMs > endMs) {
    return { startMs: NaN, endMs: NaN, isoDays: [] };
  }
  const totalDays = Math.round((endMs - startMs) / 86400000) + 1;
  const isoDays = new Array(totalDays);
  for (let i = 0, ms = startMs; i < totalDays; i++, ms += 86400000) {
    isoDays[i] = msToIsoUtc(ms);
  }
  return { startMs, endMs, isoDays };
}

function computeDailyValuesArray(accountTx, isoDays, isCumulativeCash, initialBal, alreadySorted = false) {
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
    values,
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

  const usedTr = new Set();
  const pairedBbvaHashes = new Set();
  const unmatchedBbva = [];

  for (let bi = 0; bi < bbvaPacEvents.length; bi++) {
    const b = bbvaPacEvents[bi];
    const bMs = parseIsoToUtcMs(b.Data);
    let bestIdx = -1;
    let bestDelta = 999;
    for (let i = 0; i < trEvents.length; i++) {
      if (usedTr.has(i) || trEvents[i].amount <= 0) continue;
      if (Math.abs(trEvents[i].amount - b.amount) >= 0.02) continue;
      const deltaDays = Math.round((trMs[i] - bMs) / 86400000);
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
  }

  const canonicalEvents = [...trEvents, ...unmatchedBbva].sort(cmpTxAsc);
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
    const items = groups[key]; // already sorted chronologically by Data via sortedAll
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
    const annualSpanDays = monthsCount >= 2
      ? Math.round((parseIsoToUtcMs(byMonth[monthsKeys[monthsKeys.length - 1]].maxTx.Data) - parseIsoToUtcMs(byMonth[monthsKeys[0]].maxTx.Data)) / 86400000) / (monthsCount - 1)
      : 0;
    const annualRecurring = monthsCount >= 2 && annualSpanDays >= 300 && annualSpanDays <= 420 && med >= 40 && minM > 0 && (maxM / minM) <= 1.35;

    if (!((monthsCount >= 3 && varianceOk) || tightLargeRecurring || annualRecurring)) return;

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
      lastAmount,
      prevMedian,
      priceDeltaEur,
      priceDeltaPct,
      hasPriceIncrease,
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

function computeFixedExpensesSummary(recurringPatterns, configMap, weights, monthlyIncomeRef) {
  const excludedList = parseJsonArrayConfig(configMap && configMap.spese_fisse_escluse)
    .map((k) => normalizeDesc(k))
    .filter(Boolean);
  const excludedSet = new Set(excludedList);
  const manualList = parseJsonArrayConfig(configMap && configMap.spese_fisse_manuali);
  const coupleOnly = isCoupleOnlyWeights(weights);
  const items = [];
  let autoCount = 0;
  let manualCount = 0;
  let priceIncreaseCount = 0;

  const toMonthlyEq = (amt, ric) => {
    const r = String(ric || 'mensile').toLowerCase();
    if (r === 'annuale') return round2(amt / 12);
    if (r === 'bimestrale') return round2(amt / 2);
    return round2(amt);
  };

  (recurringPatterns || []).forEach((p) => {
    const pk = normalizeDesc(p.patternKey || p.titolo);
    if (!pk || excludedSet.has(pk)) return;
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
      id: `auto:${pk}`,
      patternKey: pk,
      titolo: p.titolo,
      account: p.account,
      category: p.category || 'Altro',
      ricorrenza: p.ricorrenza || 'mensile',
      amount: scaledAmt,
      monthlyAmount,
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
    const baseAmt = round2(Math.abs(Number(m.importo ?? m.amount ?? 0) || 0));
    if (baseAmt <= 0) return;
    const scaledAmt = round2(baseAmt * factor);
    const ric = String(m.ricorrenza || 'mensile').toLowerCase();
    const monthlyAmount = toMonthlyEq(scaledAmt, ric);
    manualCount++;
    items.push({
      id: String(m.id || `mf_${Math.random().toString(36).slice(2, 9)}`),
      patternKey: '',
      titolo: String(m.titolo || 'Spesa fissa').trim(),
      account: scope === 'couple' ? 'Revolut' : 'Webank',
      category: String(m.categoria || m.category || 'Casa'),
      ricorrenza: (ric === 'annuale' || ric === 'bimestrale') ? ric : 'mensile',
      amount: scaledAmt,
      rawAmount: baseAmt,
      monthlyAmount,
      annualAmount: round2(monthlyAmount * 12),
      source: 'manual',
      scope,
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
    totalMonthly,
    totalAnnual,
    monthlyIncomeRef: incRef,
    commitRatioPct,
    freeMonthlyIncome,
    priceIncreaseCount,
    autoCount,
    manualCount,
    excludedCount: excludedList.length,
    items,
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
      currentRange: `${recent12[0]} → ${recent12[recent12.length - 1]}`,
      priorRange: `${prior12[0]} → ${prior12[prior12.length - 1]}`,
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
    const curYrMonths = months.filter((ym) => ym.startsWith(`${latestYr}-`));
    const matchedPairs = curYrMonths.filter((ym) => Boolean(byMonth[`${prevYr}${ym.slice(4)}`]));
    if (matchedPairs.length >= 1) {
      let curExp = 0;
      let prevExp = 0;
      let curInc = 0;
      let prevInc = 0;
      matchedPairs.forEach((ym) => {
        const mc = byMonth[ym];
        const mp = byMonth[`${prevYr}${ym.slice(4)}`];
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
    monthsAvailable,
    ttm,
    yoy,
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
    totalWealth,
    operationalBalance,
    emergencyBalance,
    investmentsBalance,
    operationalPct,
    emergencyPct,
    investmentsPct,
    emergencyTargetMonths,
    emergencyTargetEur,
    emergencyTargetIsCustom,
    emergencyTargetDate,
    monthlyExpenses: monthlyExp,
    emergencyCoverageMonths,
    emergencyProgressPct,
    emergencyGapEur,
    operationalBufferEur,
    operationalExcessEur,
    suggestedToEmergencyEur,
    cashDragEur,
  };
}

function computeCategoryTrendsAndMonthlyAlerts(sortedAll, lastDate, revFactorOrWeights, refundMatching = null) {
  const weights = (revFactorOrWeights && typeof revFactorOrWeights === 'object')
    ? revFactorOrWeights
    : (revFactorOrWeights === 0.5 ? DEFAULT_PERSONAL_WEIGHTS : DEFAULT_COUPLE_WEIGHTS);
  const byMonthCat = {};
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
    : addMonthsIso(`${lastDate.slice(0, 7)}-01`, -1).slice(0, 7);

  const months12 = [];
  let cur = lastCompleteMonth;
  for (let i = 0; i < 12; i++) {
    if (cur < earliestYm) break;
    months12.unshift(cur);
    cur = addMonthsIso(`${cur}-01`, -1).slice(0, 7);
  }
  const months6 = months12.slice(-6);

  const monthlyAlerts = [];
  if (months12.length >= 3) {
    const priorMonths = months12.slice(0, -1);
    const lastMap = byMonthCat[lastCompleteMonth] || {};
    const catSet = new Set();
    months12.forEach((ym) => {
      Object.keys(byMonthCat[ym] || {}).forEach((c) => catSet.add(c));
    });
    catSet.forEach((cat) => {
      const lastVal = round2(lastMap[cat] || 0);
      const priorSum = priorMonths.reduce((acc, ym) => acc + ((byMonthCat[ym] && byMonthCat[ym][cat]) || 0), 0);
      const priorAvg = round2(priorSum / priorMonths.length);
      if (priorAvg < 20 || Math.abs(lastVal - priorAvg) < 20) return;
      const deltaPct = round2(((lastVal - priorAvg) / priorAvg) * 100);
      if (deltaPct >= 25 || deltaPct <= -25) {
        const direction = deltaPct > 0 ? 'up' : 'down';
        const severity = direction === 'up' ? (deltaPct >= 50 ? 'high' : 'medium') : 'low';
        monthlyAlerts.push({
          category: cat,
          direction,
          severity,
          lastMonth: lastCompleteMonth,
          lastAmount: lastVal,
          avgAmount: priorAvg,
          deltaPct,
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
    const catSet = new Set();
    monthsList.forEach((ym) => {
      Object.keys(byMonthCat[ym] || {}).forEach((c) => catSet.add(c));
    });
    const out = [];
    const xMean = (n - 1) / 2;
    let denom = 0;
    for (let i = 0; i < n; i++) denom += (i - xMean) * (i - xMean);

    catSet.forEach((cat) => {
      const vals = monthsList.map((ym) => round2((byMonthCat[ym] && byMonthCat[ym][cat]) || 0));
      const overallAvg = vals.reduce((acc, v) => acc + v, 0) / n;
      if (overallAvg < 15) return;
      const firstHalf = vals.slice(0, half);
      const secondHalf = vals.slice(half);
      const firstHalfAvg = firstHalf.reduce((acc, v) => acc + v, 0) / Math.max(1, firstHalf.length);
      const secondHalfAvg = secondHalf.reduce((acc, v) => acc + v, 0) / Math.max(1, secondHalf.length);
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
        direction,
        deltaPct,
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

function computeCategoryFutureEstimates(sortedAll, lastDate, refundMatching = null) {
  const byMonthCat50 = {};
  const byMonthCat100 = {};
  const catMeta = {};
  const allMonthsSet = new Set();

  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    const cat = String(t.Categoria || 'Altro').trim();
    if (!cat || cat === 'Altro') return;
    const ym = String(t.Data || '').slice(0, 7);
    if (!/^\d{4}-\d{2}$/.test(ym)) return;
    const eff100 = refundMatching
      ? getEffectiveExpenseAmount(t, '100', refundMatching)
      : { amount: Math.abs(t.Importo_Netto), fullyRefunded: false };
    if (eff100.fullyRefunded) return;
    const eff50 = refundMatching
      ? getEffectiveExpenseAmount(t, '50', refundMatching)
      : { amount: Math.abs(t.Importo_Netto) * (t.Conto === 'Revolut' ? 0.5 : 1.0), fullyRefunded: false };
    allMonthsSet.add(ym);
    const amt100 = eff100.amount;
    const amt50 = eff50.amount;
    if (!byMonthCat50[ym]) byMonthCat50[ym] = {};
    if (!byMonthCat100[ym]) byMonthCat100[ym] = {};
    byMonthCat50[ym][cat] = round2((byMonthCat50[ym][cat] || 0) + amt50);
    byMonthCat100[ym][cat] = round2((byMonthCat100[ym][cat] || 0) + amt100);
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

  const sortedAllMonths = Array.from(allMonthsSet).sort();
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

  const winSet = new Set(windowMonths);
  sortedAll.forEach((t) => {
    if (t.Tipo !== 'Uscita') return;
    if (refundMatching && getEffectiveExpenseAmount(t, '100', refundMatching).fullyRefunded) return;
    const cat = String(t.Categoria || 'Altro').trim();
    if (!catMeta[cat] || !winSet.has(String(t.Data || '').slice(0, 7))) return;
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
      patternKey: `cat:${normalizeDesc(cat)}`,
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
      topMerchants,
      ricorrenza: 'mensile',
      lastDate: meta.lastDate,
      nextDate: nextMonthDate,
    });
  });

  results.sort((a, b) => b.rawMedianAmount - a.rawMedianAmount);
  return results;
}

function lastDayOfMonthIso(ym) {
  const parts = String(ym || '').split('-');
  if (parts.length !== 2) return todayIso();
  const d = new Date(Date.UTC(Number(parts[0]), Number(parts[1]), 0));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
}

function computeCurrentMonthBudget(sortedAll, futureExpenses, categoryEstimates, lastDate, shareMode, activeOutCats, refundMatching = null, configMap = null, options = null) {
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
  // In modalità filtro silos personalizzato non forziamo i budget custom di un'altra vista, usiamo la media storica filtrata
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
  (activeOutCats || []).forEach((c) => { outCatNormSet[normalizeDesc(c)] = c; });

  // Media mensile storica per categoria basata sui mesi COMPLETATI dell'anno corrente (fallback 12M completati se inizio anno)
  const yrStr = String(yr);
  const yearMonthsSet = new Set();
  const yearTotalsByCat = {};
  const last12Start = addMonthsIso(`${ym}-01`, -12).slice(0, 7);
  const m12MonthsSet = new Set();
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
    if (txYm.startsWith(yrStr) && txYm < ym) {
      yearMonthsSet.add(txYm);
      yearTotalsByCat[cat] = round2((yearTotalsByCat[cat] || 0) + amt);
    }
    if (txYm >= last12Start && txYm < ym) {
      m12MonthsSet.add(txYm);
      m12TotalsByCat[cat] = round2((m12TotalsByCat[cat] || 0) + amt);
    }
  });

  const useYearBasis = yearMonthsSet.size >= 2;
  const hasCompletedHistory = useYearBasis || m12MonthsSet.size >= 1;
  const basisMonths = hasCompletedHistory ? Math.max(1, useYearBasis ? yearMonthsSet.size : m12MonthsSet.size) : 1;
  const basisTotals = useYearBasis ? yearTotalsByCat : (m12MonthsSet.size >= 1 ? m12TotalsByCat : spentByCat);
  const proposedByCat = {};
  (activeOutCats || []).forEach((c) => {
    const avg = round2((basisTotals[c] || 0) / basisMonths);
    if (avg >= 10) proposedByCat[c] = avg;
  });
  Object.keys(basisTotals).forEach((c) => {
    if (!proposedByCat[c]) {
      const avg = round2((basisTotals[c] || 0) / basisMonths);
      if (avg >= 10) proposedByCat[c] = avg;
    }
  });

  // 1) Base: media mensile storica (mesi completati)
  const budgetByCat = {};
  Object.keys(proposedByCat).forEach((cat) => {
    budgetByCat[cat] = {
      budget: proposedByCat[cat],
      proposedBudget: proposedByCat[cat],
      source: 'avg_year',
      isFallback: true,
    };
  });

  // 2) Override da stime mensili confermate in Spese Future (solo per i preset standard)
  if (!isCustomWeights) {
    (futureExpenses || []).forEach((f) => {
      if (f.attiva === false || f.stato === 'Avvenuta' || f.stato === 'Scartata') return;
      const fConto = String(f.conto || f.contoPrevisto || '').trim();
      if (coupleOnly && fConto !== 'Revolut') return;
      if (fConto && getAccountWeight(fConto, weights) <= 0) return;
      const ric = String(f.ricorrenza || 'singola').toLowerCase();
      if (ric !== 'mensile') return;
      const pm = String(f.patternMatch || '').trim();
      const pmNorm = normalizeDesc(pm);
      const titoloNorm = normalizeDesc(f.titolo || '');
      const isCatOrigin = f.origine === 'Stima_Categoria' || pmNorm.startsWith('cat:');
      const isCatTitle = Boolean(outCatNormSet[titoloNorm]);
      if (!isCatOrigin && !isCatTitle) return;

      const rawCatKey = pmNorm.startsWith('cat:') ? pmNorm.slice(4).trim() : titoloNorm;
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

  // 3) Override diretti dell'utente (budget_mensili_custom) — massima priorità
  Object.keys(customBudgets).forEach((rawCat) => {
    const val = round2(Number(customBudgets[rawCat]));
    if (!Number.isFinite(val) || val < 0) return;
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
      spent,
      budget,
      proposedBudget: round2(entry.proposedBudget || 0),
      source: entry.source || 'avg_year',
      remaining,
      pct,
      status,
      isFallback: Boolean(entry.isFallback),
    });
  });

  items.sort((a, b) => (b.pct - a.pct) || (b.spent - a.spent));

  // MAX 5 allarmi mensili (mese calendario corrente, ordinati per gravità e sforamento €)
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
      const srcLbl = it.source === 'custom' ? 'Budget tuo' : (useYearBasis ? `Media ${yrStr}` : 'Media 12M');
      return {
        category: it.category,
        severity: it.status === 'over' ? 'high' : 'medium',
        spent: it.spent,
        budget: it.budget,
        pct: it.pct,
        source: it.source,
        message: it.status === 'over'
          ? `${it.category}: superato budget mese (${it.spent.toFixed(0)}€ / ${it.budget.toFixed(0)}€ · ${Math.round(it.pct)}% · ${srcLbl})`
          : `${it.category}: ritmo alto nel mese (${it.spent.toFixed(0)}€ / ${it.budget.toFixed(0)}€ · ${Math.round(it.pct)}% al giorno ${dayOfMonth} · ${srcLbl})`,
      };
    });

  const unbudgeted = [];
  let totalUnbudgetedSpent = 0;
  Object.keys(spentByCat).forEach((cat) => {
    if (budgetByCat[cat]) return;
    const spent = round2(spentByCat[cat] || 0);
    if (spent <= 0) return;
    totalUnbudgetedSpent = round2(totalUnbudgetedSpent + spent);
    unbudgeted.push({ category: cat, spent });
  });
  unbudgeted.sort((a, b) => b.spent - a.spent);

  const remaining = round2(totalBudget - totalBudgetedSpent);
  const dailyRecommended = daysRemaining > 0 ? round2(Math.max(0, remaining) / daysRemaining) : 0;
  const overallPct = totalBudget > 0 ? round2((totalBudgetedSpent / totalBudget) * 100) : 0;
  const usingEstimatesFallback = items.length > 0 && items.every((it) => it.source === 'avg_year');

  const recInfo = (options && options.recurringInfo) || { recurringKeySet: new Set(), patterns: [] };
  const recKeySet = recInfo.recurringKeySet instanceof Set ? recInfo.recurringKeySet : new Set(Object.keys(recInfo.recurringKeySet || {}));
  const recPatterns = Array.isArray(recInfo.patterns) ? recInfo.patterns : [];
  let fixedSpentThisMonth = 0;
  const seenRecKeysThisMonth = new Set();
  sortedAll.forEach((t) => {
    if (String(t.Data || '').slice(0, 7) !== ym) return;
    if (t.Tipo !== 'Uscita') return;
    const eff = getEffectiveExpenseAmount(t, weights, refundMatching);
    if (eff.fullyRefunded || eff.amount <= 0) return;
    const nk = normalizeDesc(t.Descrizione);
    if (recKeySet.has(nk) || t.Categoria === 'Casa') {
      fixedSpentThisMonth = round2(fixedSpentThisMonth + eff.amount);
      if (nk) seenRecKeysThisMonth.add(nk);
    }
  });
  const variableSpentThisMonth = round2(Math.max(0, totalSpent - fixedSpentThisMonth));
  let expectedRemainingFixed = 0;
  if (daysRemaining > 0) {
    recPatterns.forEach((p) => {
      if (p.ricorrenza !== 'mensile') return;
      const pk = normalizeDesc(p.patternKey || p.titolo);
      if (!pk || seenRecKeysThisMonth.has(pk)) return;
      const factor = getAccountWeight(p.account, weights);
      if (factor <= 0) return;
      const amt = round2((Number(p.lastAmount) || Number(p.rawMedianAmount) || 0) * factor);
      if (amt > 0) expectedRemainingFixed = round2(expectedRemainingFixed + amt);
    });
    const endOfMonthIso = `${ym}-${String(daysInMonth).padStart(2, '0')}`;
    (futureExpenses || []).forEach((f) => {
      if (!f || !f.attiva || f.stato === 'Scartata' || f.origine === 'Stima_Categoria') return;
      if (f.dataPrevista <= refDate || f.dataPrevista > endOfMonthIso) return;
      const pk = normalizeDesc(f.patternMatch || f.titolo);
      if (pk && (seenRecKeysThisMonth.has(pk) || recKeySet.has(pk))) return;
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
    dayOfMonth,
    daysInMonth,
    daysRemaining,
    pacePct,
    includePersonal,
    coupleOnly,
    basisLabel: useYearBasis ? `Media ${yrStr} (${basisMonths} mesi)` : `Media 12M (${basisMonths} mesi)`,
    usingEstimatesFallback,
    totalBudget,
    totalBudgetedSpent,
    totalUnbudgetedSpent,
    totalSpent,
    remaining,
    dailyRecommended,
    overallPct,
    forecast: {
      spentSoFar: totalSpent,
      fixedSpentThisMonth,
      variableSpentThisMonth,
      expectedRemainingFixed,
      projectedVariableRemaining,
      projectedMonthEnd,
      projectedDeltaVsBudget,
      projectedStatus,
    },
    items,
    monthlyAlerts,
    unbudgeted,
  };
}

function computeNetWorthHistory(sortedAll, pacCanonicalEvents, cashEvents, silosBase, pacInit, cashInit, earliestDate, lastDate, webankInit) {
  const startYm = String(earliestDate || todayIso()).slice(0, 7);
  const endYm = String(lastDate || todayIso()).slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(startYm) || !/^\d{4}-\d{2}$/.test(endYm)) return [];

  const bbvaAll = sortedAll.filter((t) => t.Conto === 'BBVA');
  const webankAll = sortedAll.filter((t) => t.Conto === 'Webank');
  const revByDay = sortedAll.filter((t) => t.Conto === 'Revolut' && t.Saldo_Dopo !== null && t.Saldo_Dopo !== undefined);
  const cashSorted = (cashEvents || []).slice().sort((a, b) => cmpStrAsc(a.Data, b.Data));
  const pacSorted = (pacCanonicalEvents || []).slice().sort((a, b) => cmpStrAsc(a.Data, b.Data));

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
      bbva,
      webank,
      rev100,
      cash,
      pac,
      liquidity50,
      liquidity100,
      netWorth50: round2(liquidity50 + pac),
      netWorth100: round2(liquidity100),
    });

    curYm = addMonthsIso(`${curYm}-01`, 1).slice(0, 7);
    guard++;
  }

  return history;
}

export function computeDashboardFromState(state, mode = 'demo', options = {}) {
  const rawCustomWeights = options && options.accountWeights ? normalizeAccountWeights(options.accountWeights, '50') : null;
  const hasCustomWeights = Boolean(
    rawCustomWeights
    && !isDefaultPersonalWeights(rawCustomWeights)
    && !isDefaultCoupleWeights(rawCustomWeights)
  );
  const allTx = (state.transactions || []).map((t) => {
    if (t.Categoria === 'Casa & Bollette') return { ...t, Categoria: 'Casa' };
    if (t.Categoria === 'Regali & Altro') return { ...t, Categoria: 'Altro' };
    return t;
  });
  const configMap = state.config || {};
  const futureExpenses = state.futureExpenses || [];
  const reports = (state.reports || []).map((r) => ({
    ...r,
    tipoReport: String(r.tipoReport || 'settimanale').toLowerCase() === 'mensile' ? 'mensile' : 'settimanale',
  })).sort((a, b) => cmpStrDesc(a.dataGenerazione, b.dataGenerazione));
  const rules = state.rules || [];

  const pacInit = round2(Number(configMap.pac_capitale_iniziale || 0));
  const cashInit = round2(Number(configMap.contanti_iniziali || 0));
  const webankInit = round2(Number(configMap.webank_iniziale || 0));
  const overrideBbva = configMap.override_saldo_bbva !== '' && configMap.override_saldo_bbva !== undefined
    ? round2(Number(configMap.override_saldo_bbva))
    : null;
  const overrideWebank = configMap.override_saldo_webank !== '' && configMap.override_saldo_webank !== undefined
    ? round2(Number(configMap.override_saldo_webank))
    : null;
  const overrideRev = configMap.override_saldo_revolut !== '' && configMap.override_saldo_revolut !== undefined
    ? round2(Number(configMap.override_saldo_revolut))
    : null;

  const sortedAll = allTx.slice().sort(cmpTxAsc);
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();

  const refundLinks = getRefundLinksFromConfig(configMap);
  const refundMatching = computeRefundMatching(sortedAll, refundLinks);

  const pacCanonical = computeCanonicalPacTransfers(sortedAll);
  const pacContribTotal = round2(pacCanonical.canonicalEvents.reduce((s, e) => s + e.amount, 0));
  const recurringInfo = detectRecurringPatterns(sortedAll);

  let bbvaTip = 0;
  let webankTip = round2(webankInit);
  let revTip = 0;
  const cashEvents = [];
  const yearsSet = new Set();

  sortedAll.forEach((t) => {
    if (t.Data && /^\d{4}/.test(t.Data)) yearsSet.add(t.Data.slice(0, 4));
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
      else if (String(t.ID_Hash || '').startsWith('push_')) revTip = round2(revTip + (Number(t.Importo_Netto) || 0));
    }
    if (t.Tipo === 'Giroconto' && t.Conto_Destinazione === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: Math.abs(t.Importo_Lordo) });
    } else if (t.Conto === 'Contanti') {
      cashEvents.push({ Data: t.Data, Timestamp: t.Timestamp, _cashDelta: t.Importo_Netto });
    }
  });

  const availableYears = Array.from(yearsSet).sort().reverse();
  const bbvaBalance = overrideBbva !== null && Number.isFinite(overrideBbva) ? overrideBbva : round2(bbvaTip);
  const webankBalance = overrideWebank !== null && Number.isFinite(overrideWebank) ? overrideWebank : round2(webankTip);
  const revFullBalance = overrideRev !== null && Number.isFinite(overrideRev) ? overrideRev : round2(revTip);
  const pacContributed = round2(pacInit + pacContribTotal);
  const pacCurrentReturnPct = round2(Number(configMap.pac_rendimento_attuale_pct || 0));
  const pacUseCurrentReturn = String(configMap.pac_usa_rendimento_attuale || '').toLowerCase() === 'true';
  const pacMarketValue = round2(pacContributed * (1 + (Number.isFinite(pacCurrentReturnPct) ? pacCurrentReturnPct : 0) / 100));
  const pacGain = round2(pacMarketValue - pacContributed);
  const pacBalance = pacUseCurrentReturn ? pacMarketValue : pacContributed;
  const cashBalance = round2(cashInit + cashEvents.reduce((s, e) => s + e._cashDelta, 0));

  const silosBase = {
    bbva: bbvaBalance,
    webank: webankBalance,
    revolut100: revFullBalance,
    revolut50: round2(revFullBalance * 0.5),
    pac: pacBalance,
    pacContributed,
    pacMarketValue,
    pacGain,
    pacUseCurrentReturn,
    pacCurrentReturnPct: Number.isFinite(pacCurrentReturnPct) ? pacCurrentReturnPct : 0,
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
        isSalary,
        isPartner,
        isCoupleOwnTopup,
        isRefund,
        isVerifiedRefund,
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
  incomeItems.sort((a, b) => cmpStrDesc(a.date, b.date));
  const extraAnnualTotal = round2(extraAnnual13_14 + extraAnnualOther);

  const { analyticsTx, forfaitInfo } = applyForfaitAdjustment(sortedAll, configMap);

  // Precompute daily balance arrays ONCE over [earliestDate..lastDate] for all views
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
    const recent14Start = addDaysIso(lastDate, -13);
    const last7ByCat = {};
    const prev8ByCat = {};
    const recent14Tx = [];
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
        recent14Tx.push({ tx: t, amt });
      }
    }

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

    const catMedianCache = {};
    for (let i = 0; i < recent14Tx.length; i++) {
      const { tx, amt } = recent14Tx[i];
      const pKey = normalizeDesc(tx.Descrizione);
      if (recurringInfo.recurringKeySet.has(pKey) || tx.Categoria === 'Casa') continue;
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
      weeklyComparison,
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

    const startIdx = (!Number.isNaN(earliestMs) && !Number.isNaN(startMs))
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

    let totalExpenses = 0;
    let totalRefunds = 0;
    let refundedExpensesCount = 0;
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

    const catMap = {};
    const monthlyFlows = {};
    const ensureMonth = (ym) => {
      if (!monthlyFlows[ym]) {
        monthlyFlows[ym] = { month: ym, toRevolut: 0, toWebank: 0, toPac: 0, toCash: 0, expenses: 0, income: 0 };
      }
      return monthlyFlows[ym];
    };

    if (weights.PAC > 0) {
      pacCanonical.canonicalEvents.forEach((ev) => {
        if (ev.Data >= startIso && ev.Data <= lastDate) {
          flowToPac = round2(flowToPac + ev.amount);
          ensureMonth(ev.Data.slice(0, 7)).toPac = round2(ensureMonth(ev.Data.slice(0, 7)).toPac + ev.amount);
        }
      });
    }

    const accountStats = {
      all: { avgBalance: daysCombined > 0 ? round2(sumCombined / daysCombined) : 0, expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      BBVA: { avgBalance: round2(bbvaAvgBal * weights.BBVA), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Webank: { avgBalance: round2(webankAvgBal * weights.Webank), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Revolut: { avgBalance: round2(revAvgBal * weights.Revolut), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
      Contanti: { avgBalance: round2(cashAvgBal * weights.Contanti), expenses: 0, refunds: 0, netExpenses: 0, txCount: 0, categories: {}, topExpenses: [] },
    };

    pTx.forEach((t) => {
      const m = ensureMonth(t.Data.slice(0, 7));
      const factor = getAccountWeight(t.Conto, weights);

      if (t.Tipo === 'Versamento_PAC') return;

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
            partialRefund: eff.refundedAmt,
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
          partialRefund: eff.refundedAmt,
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

    const formatCats = (obj, totalRef) =>
      Object.keys(obj)
        .map((k) => ({
          name: k,
          amount: obj[k],
          pct: totalRef > 0 ? round2((obj[k] / totalRef) * 100) : 0,
        }))
        .sort((a, b) => b.amount - a.amount);

    const categoriesSorted = formatCats(catMap, totalExpenses);
    ['all', 'BBVA', 'Webank', 'Revolut', 'Contanti'].forEach((k) => {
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
    const bbvaRetained = round2(Math.max(0, bbvaInTotal - flowToRevolut - flowToWebank - bbvaToPac - flowToCash - bbvaDirectOut));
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
      userRevolutIn,
      userCount: userRevolutCount,
      partnerRevolutIn,
      partnerCount: partnerRevolutCount,
      otherCardIn,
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
      periodKey,
      startDate: startIso,
      endDate: lastDate,
      monthsSpan: round2(monthsSpan),
      accountWeights: { ...weights },
      silos: {
        bbva: bbvaBal,
        webank: webankBal,
        revolut: revBal,
        pac: pacBal,
        contanti: cashBal,
        total: netWorth,
      },
      kpis: {
        netWorth,
        liquidity,
        baseMonthlySalary: (weights.BBVA > 0 || weights.Webank > 0) ? salaryInfo.baseMonthly : 0,
        extraAnnual: coupleOnly ? 0 : extraAnnualTotal,
        extraAnnual13_14: coupleOnly ? 0 : extraAnnual13_14,
        extraAnnualOther: coupleOnly ? 0 : extraAnnualOther,
        extraPeriod: totalExtraPeriod,
        totalIncome,
        ordinaryIncome,
        partnerIncome,
        avgMonthlyPartnerIncome: round2(partnerIncome / monthsSpan),
        totalBaseIncome,
        totalExpenses,
        totalRefunds,
        refundedExpensesCount,
        netExpenses,
        avgMonthlyExpenses: avgMonthlyExp,
        avgMonthlyIncome,
        savingsRate,
        ordinarySavingsRate,
        investmentRate,
        flowToPac,
        personalSavingsRate: savingsRate,
        runwayMonths,
        essentialRunwayMonths: 0,
      },
      flows: {
        toRevolut: flowToRevolut,
        toWebank: flowToWebank,
        toPac: flowToPac,
        bbvaToPac,
        toCash: flowToCash,
        bbvaDirectOut,
        bbvaInTotal,
        bbvaRetained,
        monthly: Object.keys(monthlyFlows).sort().map((ym) => monthlyFlows[ym]),
        sankeyLinks,
      },
      coupleBalance,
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

  // Mantiene personalSavingsRate coerente sulla quota personale (50%) anche in vista Coppia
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
        .reduce((sum, ev) => sum + ev.amount, 0)
    );
    pacAvgByPeriod[`year:${yr}`] = {
      monthly: round2(yrTotal / yrMonths),
      total: yrTotal,
      months: round2(yrMonths),
    };
  });

  const savedPacMonthly = (configMap.pac_mensile_prospetto !== '' && configMap.pac_mensile_prospetto !== undefined)
    ? round2(Number(configMap.pac_mensile_prospetto))
    : 200;
  const savedSalaryOverride = (configMap.stipendio_prospetto !== '' && configMap.stipendio_prospetto !== undefined)
    ? round2(Number(configMap.stipendio_prospetto))
    : null;
  const savedOtherIncomeOverride = (configMap.altre_entrate_prospetto !== '' && configMap.altre_entrate_prospetto !== undefined)
    ? round2(Number(configMap.altre_entrate_prospetto))
    : null;
  const savedExpensesOverride = (configMap.spese_mensili_prospetto !== '' && configMap.spese_mensili_prospetto !== undefined)
    ? round2(Number(configMap.spese_mensili_prospetto))
    : null;
  const savedCurrentReturnPct = round2(Number(configMap.pac_rendimento_attuale_pct || 0));
  const savedExpectedReturnPct = round2(Number(configMap.pac_rendimento_atteso_pct || 0));
  const savedUseCurrentReturn = String(configMap.pac_usa_rendimento_attuale || '').toLowerCase() === 'true';

  const start12Iso = addMonthsIso(lastDate, -12) < earliestDate ? earliestDate : addMonthsIso(lastDate, -12);

  const buildProjectionBase = (shareMode) => {
    const v12 = views[shareMode]['12m'];
    const m = Math.max(1, v12.monthsSpan);
    const revFactor = shareMode === '50' ? 0.5 : 1.0;
    const pacMonthlyHist = round2(v12.flows.toPac / m);
    const effPacMonthly = Number.isFinite(savedPacMonthly) && savedPacMonthly >= 0 ? savedPacMonthly : 200;

    // Separa stipendio base (ultimo stipendio ordinario, escluse 13a/14a) da altre entrate mensili
    const defaultSalary = round2(salaryInfo.lastBaseSalary || salaryInfo.baseMonthly || 0);
    let otherIncome12m = 0;
    sortedAll.forEach((t) => {
      if (t.Data < start12Iso || t.Data > lastDate) return;
      if (t.Tipo === 'Entrata' && t.Importo_Netto > 0) {
        if (t.Categoria === 'Stipendio Base') return; // escluso stipendio base + 13a/14a
        if (t.Categoria === 'Rimborsi') return;
        const scale = t.Conto === 'Revolut' ? revFactor : 1.0;
        otherIncome12m = round2(otherIncome12m + Math.abs(t.Importo_Netto) * scale);
      } else if (shareMode === '100' && t.Tipo === 'Entrata_Partner' && t.Importo_Netto > 0) {
        otherIncome12m = round2(otherIncome12m + Math.abs(t.Importo_Netto));
      }
    });
    const avgOtherMonthlyIncome = round2(otherIncome12m / m);

    const effSalary = savedSalaryOverride !== null && Number.isFinite(savedSalaryOverride) ? savedSalaryOverride : defaultSalary;
    const effOtherIncome = savedOtherIncomeOverride !== null && Number.isFinite(savedOtherIncomeOverride) ? savedOtherIncomeOverride : avgOtherMonthlyIncome;
    const effExpenses = savedExpensesOverride !== null && Number.isFinite(savedExpensesOverride) ? savedExpensesOverride : v12.kpis.avgMonthlyExpenses;
    const effIncome = round2(effSalary + effOtherIncome);

    return {
      referenceDate: lastDate,
      pacCurrent: silosBase.pacContributed,
      liquidityCurrent: shareMode === '50' ? silosBase.liquidity50 : silosBase.liquidity100,
      pacMonthly: effPacMonthly,
      pacMonthlyHistorical12m: pacMonthlyHist,
      pacAvgByPeriod,
      baseMonthlySalary: salaryInfo.baseMonthly,
      lastBaseSalary: defaultSalary,
      avgOtherMonthlyIncome,
      savedPacMonthly: effPacMonthly,
      savedSalaryOverride: Number.isFinite(savedSalaryOverride) ? savedSalaryOverride : null,
      savedOtherIncomeOverride: Number.isFinite(savedOtherIncomeOverride) ? savedOtherIncomeOverride : null,
      savedExpensesOverride: Number.isFinite(savedExpensesOverride) ? savedExpensesOverride : null,
      savedCurrentReturnPct: Number.isFinite(savedCurrentReturnPct) ? savedCurrentReturnPct : 0,
      savedExpectedReturnPct: Number.isFinite(savedExpectedReturnPct) ? savedExpectedReturnPct : 0,
      savedUseCurrentReturn,
      netLiquidSavingsMonthly: round2(effIncome - effExpenses - effPacMonthly),
      avgMonthlyIncome: round2(defaultSalary + avgOtherMonthlyIncome),
      avgMonthlyIncomeTotalRaw: v12.kpis.avgMonthlyIncome,
      avgMonthlyExpenses: v12.kpis.avgMonthlyExpenses,
      partnerMonthlyIncome: round2(v12.kpis.partnerIncome / m),
    };
  };

  // Stime future: categorie mensili aggregate + spese ricorrenti annuali (es. assicurazione/bollo)
  const dismissedSet = new Set(parseJsonArrayConfig(configMap.stime_scartate).map((x) => normalizeDesc(x)));
  const confirmedPatterns = new Set(
    futureExpenses
      .filter((f) => f.stato !== 'Scartata')
      .map((f) => normalizeDesc(f.patternMatch || f.titolo))
      .filter(Boolean)
  );
  const categoryEstimates = computeCategoryFutureEstimates(analyticsTx, lastDate, refundMatching);
  const activeOutCats = getActiveOutCategories(configMap);
  const budget50 = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '50', activeOutCats, refundMatching, configMap, { accountWeights: DEFAULT_PERSONAL_WEIGHTS, recurringInfo });
  const budget100 = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '100', activeOutCats, refundMatching, configMap, { accountWeights: DEFAULT_COUPLE_WEIGHTS, recurringInfo });
  const currentMonthBudget = {
    '50': budget50,
    '100': budget100,
    '100_all': budget100,
  };
  if (hasCustomWeights) {
    currentMonthBudget.custom = computeCurrentMonthBudget(analyticsTx, futureExpenses, categoryEstimates, lastDate, '50', activeOutCats, refundMatching, configMap, { accountWeights: rawCustomWeights, recurringInfo });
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
  const predictedFutureExpenses = [...categoryEstimates, ...annualPatterns].filter((p) => {
    const pk = normalizeDesc(p.patternKey);
    if (dismissedSet.has(pk)) return false;
    if (p.isCategoryEstimate) {
      return !confirmedPatterns.has(pk);
    }
    if (confirmedPatterns.has(pk)) return false;
    for (const cp of confirmedPatterns) {
      if (cp && (pk.includes(cp) || cp.includes(pk))) return false;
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

  const pushLog = parseJsonArrayConfig(configMap.notifiche_push_log);
  const lastOfficialByAccount = {};
  const pushRows = [];
  sortedAll.forEach((t) => {
    const isPush = String(t.ID_Hash || '').startsWith('push_');
    if (isPush) {
      pushRows.push(t);
    } else if (t.Conto && t.Data) {
      if (!lastOfficialByAccount[t.Conto] || t.Data > lastOfficialByAccount[t.Conto]) {
        lastOfficialByAccount[t.Conto] = t.Data;
      }
    }
  });
  const pushByAccount = {
    BBVA: { count: 0, delta: 0 },
    Webank: { count: 0, delta: 0 },
    Revolut: { count: 0, delta: 0 },
    PAC: { count: 0, delta: 0 },
  };
  const pushPending = [];
  const pushOrphans = [];
  const pushAmbiguous = [];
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
      isOrphan,
      isAmbiguous,
    };
    pushPending.push(item);
    if (isOrphan) pushOrphans.push(item);
    if (isAmbiguous) pushAmbiguous.push(item);
    if (pushByAccount[t.Conto]) {
      pushByAccount[t.Conto].count += 1;
      pushByAccount[t.Conto].delta = round2(pushByAccount[t.Conto].delta + (Number(t.Importo_Netto) || 0));
    }
  });
  pushPending.sort((a, b) => cmpStrDesc(a.timestamp, b.timestamp));
  const pushStatus = {
    totalPendingCount: pushPending.length,
    orphanCount: pushOrphans.length,
    ambiguousCount: pushAmbiguous.length,
    pending: pushPending,
    orphans: pushOrphans,
    ambiguous: pushAmbiguous,
    byAccount: pushByAccount,
    log: pushLog,
  };
  silosBase.pushPending = pushByAccount;

  return {
    meta: {
      version: REQUIRED_BACKEND_VERSION,
      mode,
      earliestDate,
      lastDate,
      latestYear,
      availableYears,
      totalTransactions: sortedAll.length,
      pendingAICount: pendingAI,
      pendingRefundCount: refundMatching.pending.length,
      pendingPushCount: pushStatus.totalPendingCount,
      pushAttentionCount: pushStatus.orphanCount + pushStatus.ambiguousCount,
      reviewCount,
      verificaOnlyCount,
      forfaitInfo,
      counts: {
        pendingAI,
        verifica: verificaOnlyCount,
        ai: aiOnlyCount,
        review: reviewCount,
        total: sortedAll.length,
        pendingRefunds: refundMatching.pending.length,
        pendingPush: pushStatus.totalPendingCount,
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
      customWeights: hasCustomWeights ? { ...rawCustomWeights } : null,
      customWeightsSig: hasCustomWeights ? weightsSignature(rawCustomWeights) : null,
    },
    silosBase,
    pushStatus,
    views,
    currentMonthBudget,
    fixedExpenses,
    yoyComparison,
    assetAllocation,
    currentMonthCoupleBalance,
    currentYearCoupleBalance,
    refundMatching: {
      pending: refundMatching.pending,
      verified: refundMatching.verified,
      ignored: refundMatching.ignored,
      totalExcludedEur50: refundMatching.totalExcludedEur50,
      totalExcludedEur100: refundMatching.totalExcludedEur100,
    },
    netWorthHistory,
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
      pac_mensile_prospetto: Number.isFinite(savedPacMonthly) ? savedPacMonthly : 200,
      stipendio_prospetto: (savedSalaryOverride !== null && Number.isFinite(savedSalaryOverride)) ? savedSalaryOverride : '',
      altre_entrate_prospetto: (savedOtherIncomeOverride !== null && Number.isFinite(savedOtherIncomeOverride)) ? savedOtherIncomeOverride : '',
      spese_mensili_prospetto: (savedExpensesOverride !== null && Number.isFinite(savedExpensesOverride)) ? savedExpensesOverride : '',
      pac_rendimento_attuale_pct: Number.isFinite(savedCurrentReturnPct) ? savedCurrentReturnPct : 0,
      pac_rendimento_atteso_pct: Number.isFinite(savedExpectedReturnPct) ? savedExpectedReturnPct : 0,
      pac_usa_rendimento_attuale: savedUseCurrentReturn,
      forfait_mode: forfaitInfo.mode,
      forfait_tx_ids: parseJsonArrayConfig(configMap.forfait_tx_ids),
      fondo_emergenza_mesi: assetAllocation.emergencyTargetMonths,
      spese_fisse_manuali: parseJsonArrayConfig(configMap.spese_fisse_manuali),
      spese_fisse_escluse: parseJsonArrayConfig(configMap.spese_fisse_escluse),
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
    customCategories: getCustomCategoriesFromConfig(configMap),
    categoryProposals: parseJsonArrayConfig(configMap.proposte_categorie_ai),
    predictedFutureExpenses,
    incomeItems,
    futureExpenses,
    reports,
    rules,
    categories: {
      out: activeOutCats,
      in: CATEGORIES_IN,
      internal: CATEGORIES_INTERNAL,
    },
  };
}

export function computeAccountDetail(state, { startDate, endDate, account = 'all', shareMode = '50', category = 'all', accountWeights = null } = {}) {
  const allTx = (state.transactions || []).map((t) => (t.Categoria === 'Casa & Bollette' ? { ...t, Categoria: 'Casa' } : (t.Categoria === 'Regali & Altro' ? { ...t, Categoria: 'Altro' } : t)));
  const configMap = state.config || {};
  const cashInit = round2(Number(configMap.contanti_iniziali || 0));
  const sortedAll = allTx.sort(cmpTxAsc);
  const lastDate = sortedAll.length > 0 ? sortedAll[sortedAll.length - 1].Data : todayIso();
  const earliestDate = sortedAll.length > 0 ? sortedAll[0].Data : todayIso();

  let startIso = startDate || earliestDate;
  let endIso = endDate || lastDate;
  if (startIso > endIso) {
    const tmp = startIso;
    startIso = endIso;
    endIso = tmp;
  }
  const weights = normalizeAccountWeights(accountWeights, shareMode);
  const coupleOnly = isCoupleOnlyWeights(weights);
  const refundLinks = getRefundLinksFromConfig(configMap);
  const refundMatching = computeRefundMatching(sortedAll, refundLinks);

  const range = buildIsoDayRange(startIso, endIso);
  const sMs = range.startMs;
  const eMs = range.endMs;
  const isoDays = range.isoDays;
  const daysSpan = (!Number.isNaN(sMs) && !Number.isNaN(eMs))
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
    if (Number.isNaN(ms)) return clean;
    const d = new Date(ms);
    const dow = (d.getUTCDay() + 6) % 7;
    const res = msToIsoUtc(ms - dow * 86400000);
    weekBucketCache[clean] = res;
    return res;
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
    } else if (granularity === 'day') {
      for (let i = 0; i < isoDays.length; i++) ensureBucket(isoDays[i]);
    } else {
      for (let i = 0; i < isoDays.length; i++) ensureBucket(bucketKeyForDate(isoDays[i]));
    }
  }

  const webankInit = round2(Number(configMap.webank_iniziale || 0));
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

  const { analyticsTx } = applyForfaitAdjustment(sortedAll, configMap);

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
      rawAmount,
      partialRefund,
      isFee,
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

  const topSankeySet = new Set(categories.slice(0, 8).map((c) => c.name));
  const sankeyGrouped = {};
  Object.keys(accCatMap).forEach((accName) => {
    const cObj = accCatMap[accName];
    Object.keys(cObj).forEach((cName) => {
      const val = cObj[cName];
      if (val <= 0) return;
      const target = topSankeySet.has(cName) ? cName : 'Altre categorie';
      const k = `${accName}|||${target}`;
      sankeyGrouped[k] = round2((sankeyGrouped[k] || 0) + val);
    });
  });
  const sankeyLinks = Object.keys(sankeyGrouped)
    .map((k) => {
      const [source, target] = k.split('|||');
      return { source, target, value: sankeyGrouped[k] };
    })
    .filter((l) => l.value > 0);

  const totalTransactionsCount = matchingTx.length;
  const txLimit = category !== 'all' ? 5000 : 500;
  const topExpenses = matchingTx.slice().sort((a, b) => b.amount - a.amount).slice(0, 100);
  const transactions = matchingTx.slice().sort((a, b) => cmpStrDesc(a.date, b.date)).slice(0, txLimit);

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
    refundedExcludedCount,
    perAccountNet,
    categories,
    sankeyLinks,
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
export function computeFutureProjection(projBase, futureExpenses, horizonMonths, expectedReturnPct = 0, overrides = {}) {
  const refDate = projBase.referenceDate || todayIso();
  const n = Math.max(1, Number(horizonMonths) || 12);
  const endDate = addMonthsIso(refDate, n);

  const annualRateRaw = Number(expectedReturnPct);
  const annualRate = Number.isFinite(annualRateRaw) ? Math.max(-0.99, annualRateRaw / 100) : 0;

  const ov = overrides && typeof overrides === 'object' ? overrides : {};
  const rawPacOv = ov.pacMonthly !== undefined && ov.pacMonthly !== null && ov.pacMonthly !== '' ? Number(ov.pacMonthly) : NaN;
  const effectivePacMonthly = Number.isFinite(rawPacOv)
    ? Math.max(0, round2(rawPacOv))
    : round2(Number.isFinite(Number(projBase.savedPacMonthly)) ? Number(projBase.savedPacMonthly) : (Number(projBase.pacMonthly) || 200));

  const defaultSalary = round2(Number(projBase.lastBaseSalary !== undefined ? projBase.lastBaseSalary : projBase.baseMonthlySalary) || 0);
  const defaultOtherIncome = round2(Number(projBase.avgOtherMonthlyIncome) || 0);
  const defaultExpenses = round2(Number(projBase.avgMonthlyExpenses) || 0);

  const rawSalOv = ov.monthlySalary !== undefined && ov.monthlySalary !== null && ov.monthlySalary !== '' ? Number(ov.monthlySalary) : NaN;
  const rawOtherOv = ov.monthlyOtherIncome !== undefined && ov.monthlyOtherIncome !== null && ov.monthlyOtherIncome !== '' ? Number(ov.monthlyOtherIncome) : NaN;
  const rawExpOv = ov.monthlyExpenses !== undefined && ov.monthlyExpenses !== null && ov.monthlyExpenses !== '' ? Number(ov.monthlyExpenses) : NaN;
  const rawIncOv = ov.monthlyIncome !== undefined && ov.monthlyIncome !== null && ov.monthlyIncome !== '' ? Number(ov.monthlyIncome) : NaN;

  const isCustomSalary = Number.isFinite(rawSalOv);
  const isCustomOtherIncome = Number.isFinite(rawOtherOv);
  const isCustomExpenses = Number.isFinite(rawExpOv);

  let effectiveSalary = isCustomSalary ? Math.max(0, round2(rawSalOv)) : defaultSalary;
  let effectiveOtherIncome = isCustomOtherIncome ? Math.max(0, round2(rawOtherOv)) : defaultOtherIncome;
  const effectiveExpenses = isCustomExpenses ? Math.max(0, round2(rawExpOv)) : defaultExpenses;

  let isCustomIncome = isCustomSalary || isCustomOtherIncome;
  let effectiveIncome = round2(effectiveSalary + effectiveOtherIncome);
  if (!isCustomIncome && Number.isFinite(rawIncOv)) {
    isCustomIncome = true;
    effectiveIncome = Math.max(0, round2(rawIncOv));
    effectiveSalary = effectiveIncome;
    effectiveOtherIncome = 0;
  }

  const rawCurRet = ov.currentReturnPct !== undefined && ov.currentReturnPct !== null && ov.currentReturnPct !== '' ? Number(ov.currentReturnPct) : NaN;
  const currentRetPct = Number.isFinite(rawCurRet)
    ? Math.max(-99, round2(rawCurRet))
    : round2(Number(projBase.savedCurrentReturnPct) || 0);

  const hasExplicitCurRet = ov.currentReturnPct !== undefined && ov.currentReturnPct !== null && ov.currentReturnPct !== '';
  const useCurrentReturn = ov.useCurrentReturn !== undefined
    ? Boolean(ov.useCurrentReturn)
    : (hasExplicitCurRet ? true : Boolean(projBase.savedUseCurrentReturn));

  let futureTotal = 0;
  const futureByMonth = {};
  const refStartMs = parseIsoToUtcMs(refDate);
  const addFutureAtMonth = (dateIso, amt) => {
    const dMs = parseIsoToUtcMs(dateIso);
    if (Number.isNaN(refStartMs) || Number.isNaN(dMs)) return;
    const mIdx = Math.max(1, Math.min(n, Math.ceil((dMs - refStartMs) / (30.4375 * 86400000))));
    futureByMonth[mIdx] = round2((futureByMonth[mIdx] || 0) + amt);
  };

  const matched = [];
  const includedInAvg = [];

  (futureExpenses || []).forEach((exp) => {
    if (exp.attiva === false || exp.stato === 'Avvenuta' || exp.stato === 'Scartata') return;
    const isCoupleExp = String(exp.contoPrevisto || exp.conto || '').trim() === 'Revolut';
    const rawAmt = Math.abs(Number(exp.importo) || 0);
    const amt = round2(rawAmt * (isCoupleExp ? 0.5 : 1.0));
    if (amt <= 0 || !exp.dataPrevista) return;

    const ric = String(exp.ricorrenza || 'singola').toLowerCase();
    // Le stime automatiche mensili/bimestrali sono già dentro la media spese storiche (evitiamo doppio conteggio)
    if ((exp.origine === 'Stima_Auto' || exp.origine === 'Stima_Categoria') && (ric === 'mensile' || ric === 'bimestrale')) {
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
        addFutureAtMonth(occDate, amt);
        occurrences++;
        occDate = addMonthsIso(occDate, stepMonths);
        guard++;
      }
      if (occurrences > 0) {
        matched.push({ titolo: exp.titolo, total: round2(amt * occurrences), occurrences, ricorrenza: ric });
      }
    } else if (exp.dataPrevista > refDate && exp.dataPrevista <= endDate) {
      futureTotal = round2(futureTotal + amt);
      addFutureAtMonth(exp.dataPrevista, amt);
      matched.push({ titolo: exp.titolo, total: round2(amt), occurrences: 1, ricorrenza: 'singola' });
    }
  });

  const pacCurrentMarketValue = round2(projBase.pacCurrent * (1 + currentRetPct / 100));
  const pacCurrentGain = round2(pacCurrentMarketValue - projBase.pacCurrent);
  const pacStartVal = useCurrentReturn ? pacCurrentMarketValue : round2(projBase.pacCurrent);
  const pacAdded = round2(effectivePacMonthly * n);
  const pacContributedTotal = round2(projBase.pacCurrent + pacAdded);
  const monthlyRate = Math.abs(annualRate) >= 1e-6 ? (Math.pow(1 + annualRate, 1 / 12) - 1) : 0;

  let pacEstimated = round2(pacStartVal + pacAdded);
  if (monthlyRate !== 0) {
    const growth = Math.pow(1 + monthlyRate, n);
    pacEstimated = round2(
      pacStartVal * growth +
      effectivePacMonthly * ((growth - 1) / monthlyRate)
    );
  }
  const pacYield = round2(pacEstimated - pacContributedTotal);
  const netLiquidSavingsMonthly = round2(effectiveIncome - effectiveExpenses - effectivePacMonthly);

  const liquidityEstimated = round2(
    projBase.liquidityCurrent + netLiquidSavingsMonthly * n - futureTotal
  );
  const liquidityDeltaPct = projBase.liquidityCurrent > 0
    ? round2(((liquidityEstimated - projBase.liquidityCurrent) / projBase.liquidityCurrent) * 100)
    : 0;

  // Timeline mensile per grafico area stacked (Liquidità + PAC)
  const rawTimeline = [];
  let tlPac = pacStartVal;
  let tlLiq = round2(projBase.liquidityCurrent);
  rawTimeline.push({
    month: refDate.slice(0, 7),
    liquidity: tlLiq,
    pac: tlPac,
    total: round2(tlLiq + tlPac),
  });
  for (let m = 1; m <= n; m++) {
    if (monthlyRate !== 0) {
      tlPac = round2(tlPac * (1 + monthlyRate) + effectivePacMonthly);
    } else {
      tlPac = round2(tlPac + effectivePacMonthly);
    }
    const fOut = futureByMonth[m] || 0;
    tlLiq = round2(tlLiq + netLiquidSavingsMonthly - fOut);
    rawTimeline.push({
      month: addMonthsIso(refDate, m).slice(0, 7),
      liquidity: tlLiq,
      pac: tlPac,
      total: round2(tlLiq + tlPac),
    });
  }
  // Allinea ultimo punto esattamente al calcolo analitico closed-form
  rawTimeline[rawTimeline.length - 1] = {
    month: endDate.slice(0, 7),
    liquidity: liquidityEstimated,
    pac: pacEstimated,
    total: round2(pacEstimated + liquidityEstimated),
  };

  let monthlyTimeline = rawTimeline;
  if (rawTimeline.length > 62) {
    const step = Math.ceil(rawTimeline.length / 60);
    monthlyTimeline = rawTimeline.filter((_, idx) => idx === 0 || idx === rawTimeline.length - 1 || idx % step === 0);
  }

  return {
    horizonMonths: n,
    endDate,
    expectedReturnPct: round2(annualRate * 100),
    currentReturnPct: currentRetPct,
    useCurrentReturn,
    pacCurrent: projBase.pacCurrent,
    pacCurrentMarketValue,
    pacCurrentGain,
    pacStartVal,
    pacContributedTotal,
    pacEstimated,
    pacAdded,
    pacYield,
    pacMonthly: effectivePacMonthly,
    monthlySalary: effectiveSalary,
    monthlyOtherIncome: effectiveOtherIncome,
    avgMonthlyIncome: effectiveIncome,
    avgMonthlyExpenses: effectiveExpenses,
    isCustomIncome,
    isCustomExpenses,
    partnerMonthlyIncome: projBase.partnerMonthlyIncome || 0,
    netLiquidSavingsMonthly,
    liquidityCurrent: projBase.liquidityCurrent,
    liquidityEstimated,
    liquidityDeltaPct,
    futureTotal,
    matched,
    includedInAvg,
    monthlyTimeline,
    netWorthEstimated: round2(pacEstimated + liquidityEstimated),
  };
}
