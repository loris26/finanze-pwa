import { getCategoryColor } from './constants.js';
import { escapeHtml, formatDateIT, formatEur, formatMonthLabel, formatPct } from './utils.js';

const chartInstances = new Map();
const chartLastSig = new WeakMap();
const pendingResizeEls = new Set();
let resizeObserver = null;
let resizeRafId = 0;

function isElementVisible(el) {
  return Boolean(el && el.isConnected && el.offsetParent !== null && el.clientWidth > 0 && el.clientHeight > 0);
}

function flushPendingResizes() {
  resizeRafId = 0;
  pendingResizeEls.forEach((el) => {
    if (!isElementVisible(el)) return;
    const chart = chartInstances.get(el);
    if (chart && !chart.isDisposed()) chart.resize();
  });
  pendingResizeEls.clear();
}

function ensureInstance(el) {
  if (!el || typeof window.echarts === 'undefined') return null;
  if (!isElementVisible(el)) return null;
  let inst = chartInstances.get(el);
  if (!inst || inst.isDisposed()) {
    inst = window.echarts.init(el, null, { renderer: 'canvas' });
    chartInstances.set(el, inst);
    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        for (let i = 0; i < entries.length; i++) {
          pendingResizeEls.add(entries[i].target);
        }
        if (!resizeRafId) {
          resizeRafId = requestAnimationFrame(flushPendingResizes);
        }
      });
    }
    if (resizeObserver) resizeObserver.observe(el);
  }
  return inst;
}

function applyChartOption(el, chart, sig, optionBuilder, notMerge = true) {
  if (sig && chartLastSig.get(el) === sig) return;
  const opt = optionBuilder();
  if (opt.animation === undefined) {
    opt.animationDuration = opt.animationDuration !== undefined ? Math.min(opt.animationDuration, 220) : 180;
    opt.animationDurationUpdate = opt.animationDurationUpdate !== undefined ? Math.min(opt.animationDurationUpdate, 160) : 140;
  }
  chart.setOption(opt, notMerge);
  if (sig) chartLastSig.set(el, sig);
}

function moneyLabel(val, privacyMode) {
  return privacyMode ? '•••• €' : formatEur(val, { compact: true });
}

function moneyExactLabel(val, privacyMode) {
  return privacyMode ? '•••• €' : formatEur(val);
}

function getChartTheme() {
  const isLight = document.documentElement.dataset.theme === 'light';
  return isLight
    ? {
        themeKey: 'light',
        tooltipBg: '#ffffff',
        tooltipBorder: 'rgba(15,23,42,0.12)',
        tooltipText: '#0f172a',
        tooltipSub: '#475569',
        legendText: '#475569',
        axisLine: 'rgba(15,23,42,0.12)',
        axisLabel: '#475569',
        yAxisLabel: '#64748b',
        splitLine: 'rgba(15,23,42,0.08)',
        sankeyLabel: '#0f172a',
        donutBorder: '#ffffff',
        donutTitle: '#0f172a',
        donutSub: '#64748b',
        hbarText: '#0f172a',
        hbarPct: '#475569',
      }
    : {
        themeKey: 'dark',
        tooltipBg: '#131922',
        tooltipBorder: 'rgba(255,255,255,0.1)',
        tooltipText: '#e6edf3',
        tooltipSub: '#8b98a8',
        legendText: '#9aa8b8',
        axisLine: 'rgba(255,255,255,0.08)',
        axisLabel: '#8b98a8',
        yAxisLabel: '#6b7a8c',
        splitLine: 'rgba(255,255,255,0.05)',
        sankeyLabel: '#dce4ee',
        donutBorder: '#131922',
        donutTitle: '#f1f5f9',
        donutSub: '#8b98a8',
        hbarText: '#cfd9e5',
        hbarPct: '#8b98a8',
      };
}

export function renderFlowsBarChart(el, monthlySeries, privacyMode) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!monthlySeries || monthlySeries.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }

  const t = getChartTheme();
  const sig = `flowsBar|${t.themeKey}|${privacyMode ? 1 : 0}|${monthlySeries.length}|${monthlySeries[0].month}|${monthlySeries[monthlySeries.length - 1].month}|${monthlySeries.reduce((s, m) => s + (m.toRevolut || 0) + (m.toWebank || 0) + (m.toPac || 0) + (m.toCash || 0), 0)}`;
  if (chartLastSig.get(el) === sig) return;
  const labels = monthlySeries.map((m) => formatMonthLabel(m.month));
  const revData = monthlySeries.map((m) => m.toRevolut);
  const webankData = monthlySeries.map((m) => m.toWebank || 0);
  const pacData = monthlySeries.map((m) => m.toPac);
  const cashData = monthlySeries.map((m) => m.toCash);

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const title = escapeHtml(params[0]?.axisValue || '');
        const rows = params.map((p) => {
          const valStr = privacyMode ? '•••• €' : formatEur(p.value);
          return `<div style="display:flex;justify-content:space-between;gap:14px;margin-top:4px;">
            <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeHtml(p.color)};margin-right:6px;"></span>${escapeHtml(p.seriesName)}</span>
            <strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(valStr)}</strong>
          </div>`;
        }).join('');
        return `<div><div style="color:${t.tooltipSub};font-size:11px;">${title}</div>${rows}</div>`;
      },
    },
    legend: {
      bottom: 0,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { color: t.legendText, fontSize: 11, fontFamily: 'Plus Jakarta Sans, sans-serif' },
    },
    grid: { top: 14, left: 8, right: 8, bottom: 38, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10 },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : `${Math.round(v)}€`),
      },
    },
    series: [
      {
        name: '→ Revolut',
        type: 'bar',
        stack: 'flows',
        data: revData,
        barMaxWidth: 26,
        itemStyle: { color: '#2dd4bf', borderRadius: [0, 0, 2, 2] },
      },
      {
        name: '→ Webank',
        type: 'bar',
        stack: 'flows',
        data: webankData,
        barMaxWidth: 26,
        itemStyle: { color: '#818cf8' },
      },
      {
        name: '→ Conto Titoli',
        type: 'bar',
        stack: 'flows',
        data: pacData,
        barMaxWidth: 26,
        itemStyle: { color: '#f5c451' },
      },
      {
        name: '→ Contanti',
        type: 'bar',
        stack: 'flows',
        data: cashData,
        barMaxWidth: 26,
        itemStyle: { color: '#34d399', borderRadius: [4, 4, 0, 0] },
      },
    ],
  }), true);
}

export function renderFlowsSankeyChart(el, sankeyLinks, privacyMode) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!sankeyLinks || sankeyLinks.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }

  const t = getChartTheme();
  const totalIn = sankeyLinks.reduce((s, l) => s + l.value, 0);
  const sig = `flowsSankey|${t.themeKey}|${privacyMode ? 1 : 0}|${sankeyLinks.length}|${totalIn.toFixed(2)}|${sankeyLinks.map((l) => `${l.target}:${l.value}`).join(',')}`;
  if (chartLastSig.get(el) === sig) return;

  const nodeColors = {
    'Entrate BBVA': '#38bdf8',
    'Revolut': '#2dd4bf',
    'Webank': '#818cf8',
    'Conto Titoli': '#f5c451',
    'PAC (Versato)': '#f5c451',
    'Contanti': '#34d399',
    'Spese dirette BBVA': '#fb923c',
    'Risparmio su BBVA': '#60a5fa',
  };

  const nodeSet = new Set();
  sankeyLinks.forEach((l) => {
    nodeSet.add(l.source);
    nodeSet.add(l.target);
  });
  const nodes = Array.from(nodeSet).map((name) => ({
    name,
    itemStyle: { color: nodeColors[name] || '#94a3b8', borderColor: 'transparent' },
  }));

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (p) => {
        if (p.dataType === 'edge') {
          const pct = totalIn > 0 ? (p.data.value / totalIn) * 100 : 0;
          return `<div><strong>${escapeHtml(p.data.source)} → ${escapeHtml(p.data.target)}</strong><br/>
            <span>${escapeHtml(moneyExactLabel(p.data.value, privacyMode))} (${escapeHtml(formatPct(pct))})</span></div>`;
        }
        const pct = totalIn > 0 ? (p.value / totalIn) * 100 : 0;
        return `<div><strong>${escapeHtml(p.name)}</strong><br/>
          <span>${escapeHtml(moneyExactLabel(p.value, privacyMode))} (${escapeHtml(formatPct(pct))})</span></div>`;
      },
    },
    series: [{
      type: 'sankey',
      left: 8,
      right: 128,
      top: 14,
      bottom: 14,
      nodeWidth: 14,
      nodeGap: 14,
      nodeAlign: 'justify',
      draggable: false,
      animationDuration: 200,
      emphasis: { focus: 'adjacency' },
      lineStyle: { color: 'source', curveness: 0.5, opacity: 0.42 },
      label: {
        color: t.sankeyLabel,
        fontSize: 11,
        fontFamily: 'Plus Jakarta Sans, sans-serif',
        formatter: (p) => {
          const pct = totalIn > 0 ? Math.round((p.value / totalIn) * 100) : 0;
          return `${p.name} ${pct}%`;
        },
      },
      data: nodes,
      links: sankeyLinks,
    }],
  }), true);
}

export function renderCategoriesChart(el, categories, chartType, privacyMode, onCategoryClick) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!categories || categories.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }

  const t = getChartTheme();
  const total = categories.reduce((s, c) => s + c.amount, 0);
  const clickable = typeof onCategoryClick === 'function';
  const sig = `cats|${chartType}|${t.themeKey}|${privacyMode ? 1 : 0}|${clickable ? 1 : 0}|${categories.length}|${total.toFixed(2)}|${categories[0]?.name}:${categories[0]?.amount}`;
  if (chartLastSig.get(el) === sig) return;

  if (chartType === 'hbar') {
    const revCats = categories.slice(0, 10).reverse();
    applyChartOption(el, chart, sig, () => ({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        textStyle: { color: t.tooltipText, fontSize: 12 },
        formatter: (params) => {
          const p = params[0];
          const cat = revCats[p.dataIndex];
          const hint = clickable ? '<div style="margin-top:3px;font-size:10px;opacity:0.75;">Tocca per dettagli</div>' : '';
          return `<div><strong>${escapeHtml(cat.name)}</strong><br/>
            <span>${escapeHtml(moneyExactLabel(cat.amount, privacyMode))} · ${escapeHtml(formatPct(cat.pct))}</span>${hint}</div>`;
        },
      },
      grid: { top: 8, bottom: 16, left: 8, right: 44, containLabel: true },
      xAxis: {
        type: 'value',
        show: false,
      },
      yAxis: {
        type: 'category',
        data: revCats.map((c) => c.name),
        axisLine: { show: false },
        axisTick: { show: false },
        axisLabel: { color: t.hbarText, fontSize: 11 },
      },
      series: [{
        type: 'bar',
        barMaxWidth: 18,
        cursor: clickable ? 'pointer' : 'default',
        data: revCats.map((c) => ({
          value: c.amount,
          name: c.name,
          itemStyle: { color: getCategoryColor(c.name), borderRadius: [0, 6, 6, 0] },
        })),
        label: {
          show: true,
          position: 'right',
          color: t.hbarPct,
          fontSize: 10,
          fontFamily: 'JetBrains Mono, monospace',
          formatter: (p) => formatPct(revCats[p.dataIndex].pct, { decimals: 0 }),
        },
      }],
    }), true);
    chart.off('click');
    if (clickable) {
      chart.on('click', (p) => {
        const cat = p && (p.name || (revCats[p.dataIndex] && revCats[p.dataIndex].name));
        if (cat) onCategoryClick(cat);
      });
    }
    return;
  }

  // Donut interattivo
  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (p) => {
        const hint = clickable ? '<div style="margin-top:3px;font-size:10px;opacity:0.75;">Tocca per dettagli</div>' : '';
        return `<div><strong>${escapeHtml(p.name)}</strong><br/>
          <span>${escapeHtml(moneyExactLabel(p.value, privacyMode))} · ${escapeHtml(formatPct(p.percent))}</span>${hint}</div>`;
      },
    },
    series: [{
      name: 'Spese',
      type: 'pie',
      radius: ['58%', '82%'],
      center: ['50%', '50%'],
      cursor: clickable ? 'pointer' : 'default',
      avoidLabelOverlap: true,
      itemStyle: { borderRadius: 6, borderColor: t.donutBorder, borderWidth: 3 },
      label: { show: false },
      emphasis: {
        scale: true,
        scaleSize: 5,
        label: {
          show: true,
          position: 'center',
          formatter: (p) => `${formatPct(p.percent, { decimals: 0 })}\n${p.name.split(' ')[0]}`,
          color: t.donutTitle,
          fontSize: 13,
          fontWeight: 600,
          lineHeight: 18,
        },
      },
      data: categories.map((c) => ({
        name: c.name,
        value: c.amount,
        itemStyle: { color: getCategoryColor(c.name) },
      })),
    }],
    graphic: [{
      type: 'group',
      left: 'center',
      top: 'center',
      silent: true,
      children: [
        {
          type: 'text',
          style: {
            text: moneyLabel(total, privacyMode),
            fill: t.donutTitle,
            font: '600 18px "JetBrains Mono", monospace',
            textAlign: 'center',
          },
          top: -10,
        },
        {
          type: 'text',
          style: {
            text: 'Totale uscite',
            fill: t.donutSub,
            font: '500 11px "Plus Jakarta Sans, sans-serif',
            textAlign: 'center',
          },
          top: 14,
        },
      ],
    }],
  }), true);
  chart.off('click');
  if (clickable) {
    chart.on('click', (p) => {
      if (p && p.name) onCategoryClick(p.name);
    });
  }
}

export function renderIncomeBarChart(el, monthlySeries, privacyMode) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!monthlySeries || monthlySeries.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const vals = monthlySeries.map((m) => m.amount);
  const sig = `incBar|${t.themeKey}|${privacyMode ? 1 : 0}|${monthlySeries.length}|${monthlySeries[0].month}|${monthlySeries[monthlySeries.length - 1].month}|${vals.reduce((s, v) => s + v, 0).toFixed(2)}`;
  if (chartLastSig.get(el) === sig) return;
  const labels = monthlySeries.map((m) => formatMonthLabel(m.month));

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const p = params[0];
        return `<div><div style="color:${t.tooltipSub};font-size:11px;">${escapeHtml(p?.axisValue || '')}</div>
          <strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(p?.value || 0, privacyMode))}</strong></div>`;
      },
    },
    grid: { top: 14, left: 8, right: 8, bottom: 24, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10 },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : `${Math.round(v)}€`),
      },
    },
    series: [{
      name: 'Entrate',
      type: 'bar',
      data: vals,
      barMaxWidth: 26,
      itemStyle: { color: '#34d399', borderRadius: [4, 4, 0, 0] },
    }],
  }), true);
}

function trendBucketLabel(key, granularity, multiYear) {
  if (granularity === 'month') return formatMonthLabel(key);
  const full = formatDateIT(key); // GG/MM/AAAA
  const short = multiYear ? `${full.slice(0, 6)}${full.slice(8)}` : full.slice(0, 5);
  return granularity === 'week' ? `Sett ${short}` : short;
}

/**
 * Grafico trend per Dettaglio Conti.
 * mode: 'spending' | 'income' -> barre per bucket (giorno/settimana/mese)
 * mode: 'balance' -> linea giornaliera del saldo
 */
export function renderDetailTrendChart(el, {
  mode = 'spending',
  chartType = 'bar',
  granularity = 'month',
  series = [],
  incomeSeries = [],
  spendingSeries = [],
  spendingLabel = 'Spese',
  avgLine = 0,
  color = '#f87171',
  label = '',
  privacyMode = false,
} = {}) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  const t = getChartTheme();

  if (mode === 'both') {
    const keySet = new Set();
    const incMap = {};
    const spMap = {};
    (incomeSeries || []).forEach((p) => { keySet.add(p.key); incMap[p.key] = Number(p.value) || 0; });
    (spendingSeries || []).forEach((p) => { keySet.add(p.key); spMap[p.key] = Number(p.value) || 0; });
    const keys = Array.from(keySet).sort();
    if (keys.length === 0) {
      chartLastSig.delete(el);
      chart.clear();
      return;
    }
    const incVals = keys.map((k) => incMap[k] || 0);
    const spVals = keys.map((k) => spMap[k] || 0);
    const spName = spendingLabel || 'Spese';
    const sig = `detBoth|${granularity}|${t.themeKey}|${privacyMode ? 1 : 0}|${spName}|${keys.length}|${keys[0]}|${keys[keys.length - 1]}|${incVals.reduce((s, v) => s + v, 0).toFixed(2)}|${spVals.reduce((s, v) => s + v, 0).toFixed(2)}`;
    if (chartLastSig.get(el) === sig) return;
    const years = new Set(keys.map((k) => String(k || '').slice(0, 4)));
    const multiYear = years.size > 1;
    const labels = keys.map((k) => trendBucketLabel(k, granularity, multiYear));

    applyChartOption(el, chart, sig, () => ({
      backgroundColor: 'transparent',
      legend: {
        top: 0,
        left: 'center',
        itemWidth: 12,
        itemHeight: 8,
        textStyle: { color: t.axisLabel, fontSize: 11, fontFamily: 'Plus Jakarta Sans, sans-serif' },
        data: ['Entrate', spName],
      },
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: t.tooltipBg,
        borderColor: t.tooltipBorder,
        textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
        formatter: (params) => {
          const idx = params && params[0] ? params[0].dataIndex : 0;
          const rawKey = keys[idx] || '';
          let periodLabel = params && params[0] ? params[0].axisValue : '';
          if (granularity === 'day') periodLabel = formatDateIT(rawKey);
          else if (granularity === 'week') periodLabel = `Settimana dal ${formatDateIT(rawKey)}`;
          const inc = incVals[idx] || 0;
          const sp = spVals[idx] || 0;
          const net = inc - sp;
          const netColor = net >= 0 ? '#34d399' : '#f87171';
          const netSign = net > 0 ? '+' : '';
          return `<div>
            <div style="color:${t.tooltipSub};font-size:11px;margin-bottom:4px;">${escapeHtml(periodLabel)}</div>
            <div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#34d399;">● Entrate</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(inc, privacyMode))}</strong></div>
            <div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#f87171;">● ${escapeHtml(spName)}</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(sp, privacyMode))}</strong></div>
            <div style="display:flex;justify-content:space-between;gap:14px;margin-top:4px;padding-top:4px;border-top:1px solid ${t.tooltipBorder};"><span>Netto</span><strong style="color:${netColor};font-family:JetBrains Mono,monospace;">${privacyMode ? '•••• €' : `${netSign}${escapeHtml(moneyExactLabel(net, false))}`}</strong></div>
          </div>`;
        },
      },
      grid: { top: 30, left: 8, right: 10, bottom: 24, containLabel: true },
      xAxis: {
        type: 'category',
        data: labels,
        boundaryGap: true,
        axisLine: { lineStyle: { color: t.axisLine } },
        axisTick: { show: false },
        axisLabel: { color: t.axisLabel, fontSize: 10, hideOverlap: true },
      },
      yAxis: {
        type: 'value',
        splitLine: { lineStyle: { color: t.splitLine } },
        axisLabel: {
          color: t.yAxisLabel,
          fontSize: 10,
          formatter: (v) => (privacyMode ? '••' : `${Math.round(v)}€`),
        },
      },
      series: [
        {
          name: 'Entrate',
          type: 'bar',
          data: incVals,
          barMaxWidth: 18,
          barGap: '14%',
          itemStyle: { color: 'rgba(52, 211, 153, 0.48)', borderColor: '#34d399', borderWidth: 1, borderRadius: [4, 4, 0, 0] },
          z: 2,
        },
        {
          name: spName,
          type: 'bar',
          data: spVals,
          barMaxWidth: 18,
          itemStyle: { color: 'rgba(248, 113, 113, 0.48)', borderColor: '#f87171', borderWidth: 1, borderRadius: [4, 4, 0, 0] },
          z: 2,
        },
        {
          name: 'Entrate',
          type: 'line',
          data: incVals,
          smooth: 0.3,
          showSymbol: keys.length <= 24,
          symbolSize: 5,
          lineStyle: { width: 2.3, color: '#10b981' },
          itemStyle: { color: '#10b981' },
          z: 5,
        },
        {
          name: spName,
          type: 'line',
          data: spVals,
          smooth: 0.3,
          showSymbol: keys.length <= 24,
          symbolSize: 5,
          lineStyle: { width: 2.3, color: '#ef4444' },
          itemStyle: { color: '#ef4444' },
          z: 6,
        },
      ],
    }), true);
    return;
  }

  if (!series || series.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const isBalance = mode === 'balance';
  const useLine = isBalance || chartType === 'line';
  const keys = series.map((p) => (isBalance ? p.date : p.key));
  const vals = series.map((p) => p.value);
  const sig = `det|${mode}|${chartType}|${granularity}|${t.themeKey}|${privacyMode ? 1 : 0}|${color}|${label}|${avgLine}|${keys.length}|${keys[0]}|${keys[keys.length - 1]}|${vals.reduce((s, v) => s + (Number(v) || 0), 0).toFixed(2)}`;
  if (chartLastSig.get(el) === sig) return;
  const years = new Set(keys.map((k) => String(k || '').slice(0, 4)));
  const multiYear = years.size > 1;
  const labels = keys.map((k) => trendBucketLabel(k, isBalance ? 'day' : granularity, multiYear));

  const markLine = (avgLine && (isBalance || avgLine > 0)) ? {
    silent: true,
    symbol: 'none',
    lineStyle: { type: 'dashed', color: t.axisLabel, width: 1, opacity: 0.8 },
    label: {
      color: t.axisLabel,
      fontSize: 10,
      position: 'insideEndTop',
      formatter: () => `Media ${moneyLabel(avgLine, privacyMode)}`,
    },
    data: [{ yAxis: avgLine }],
  } : undefined;

  const baseSeries = useLine ? {
    name: label || (isBalance ? 'Saldo' : (mode === 'income' ? 'Entrate' : 'Spese')),
    type: 'line',
    data: vals,
    smooth: true,
    showSymbol: series.length <= 28,
    symbolSize: 5,
    lineStyle: { width: 2, color },
    itemStyle: { color },
    areaStyle: {
      color: {
        type: 'linear', x: 0, y: 0, x2: 0, y2: 1,
        colorStops: [{ offset: 0, color: `${color}55` }, { offset: 1, color: `${color}00` }],
      },
    },
    markLine,
  } : {
    name: label || (mode === 'income' ? 'Entrate' : 'Spese'),
    type: 'bar',
    data: vals,
    barMaxWidth: 26,
    itemStyle: { color, borderRadius: [4, 4, 0, 0] },
    markLine,
  };

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: useLine ? 'line' : 'shadow' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const p = params[0];
        const idx = p ? p.dataIndex : 0;
        const rawKey = keys[idx] || '';
        let periodLabel = p?.axisValue || '';
        if (isBalance || granularity === 'day') periodLabel = formatDateIT(rawKey);
        else if (granularity === 'week') periodLabel = `Settimana dal ${formatDateIT(rawKey)}`;
        return `<div><div style="color:${t.tooltipSub};font-size:11px;">${escapeHtml(periodLabel)}</div>
          <strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(p?.value || 0, privacyMode))}</strong></div>`;
      },
    },
    grid: { top: 18, left: 8, right: 10, bottom: 24, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: !useLine,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      scale: isBalance,
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : `${Math.round(v)}€`),
      },
    },
    series: [baseSeries],
  }), true);
}

/**
 * Grafico storico ad area impilata del Patrimonio Netto (Liquidità + PAC versato).
 */
export function renderNetWorthHistoryChart(el, points, shareMode = '50', privacyMode = false) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!points || points.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const is100 = String(shareMode) === '100';
  const lastPt = points[points.length - 1];
  const sig = `nw|${t.themeKey}|${is100 ? '100' : '50'}|${privacyMode ? 1 : 0}|${points.length}|${points[0].month}|${lastPt.month}|${is100 ? lastPt.netWorth100 : lastPt.netWorth50}|${lastPt.pac}`;
  if (chartLastSig.get(el) === sig) return;
  const labels = points.map((p) => formatMonthLabel(p.month));
  const liqVals = points.map((p) => (is100 ? p.liquidity100 : p.liquidity50));
  const pacVals = points.map((p) => p.pac);
  const totVals = points.map((p) => (is100 ? p.netWorth100 : p.netWorth50));

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    legend: {
      bottom: 0,
      textStyle: { color: t.legendText, fontSize: 11 },
      itemWidth: 10,
      itemHeight: 10,
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const idx = params && params[0] ? params[0].dataIndex : 0;
        const pt = points[idx];
        if (!pt) return '';
        const prevTot = idx > 0 ? totVals[idx - 1] : null;
        const delta = prevTot !== null ? totVals[idx] - prevTot : null;
        const deltaHtml = delta !== null
          ? `<div style="margin-top:4px;font-size:11px;color:${delta >= 0 ? '#34d399' : '#f87171'};">vs mese prec.: ${escapeHtml(privacyMode ? '•••• €' : `${delta >= 0 ? '+' : ''}${moneyExactLabel(delta, false)}`)}</div>`
          : '';
        return `<div>
          <div style="color:${t.tooltipSub};font-size:11px;margin-bottom:4px;">${escapeHtml(formatMonthLabel(pt.month))} (${escapeHtml(formatDateIT(pt.date))})</div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span>Liquidità</span><strong style="font-family:JetBrains Mono,monospace;color:#38bdf8;">${escapeHtml(moneyExactLabel(liqVals[idx], privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span>Conto Titoli</span><strong style="font-family:JetBrains Mono,monospace;color:#f5c451;">${escapeHtml(moneyExactLabel(pacVals[idx], privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;border-top:1px solid ${t.tooltipBorder};margin-top:4px;padding-top:4px;"><span>Totale</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(totVals[idx], privacyMode))}</strong></div>
          ${deltaHtml}
        </div>`;
      },
    },
    grid: { top: 14, left: 8, right: 12, bottom: 42, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
    },
    series: [
      {
        name: 'Liquidità',
        type: 'line',
        stack: 'nw',
        smooth: true,
        showSymbol: points.length <= 16,
        symbolSize: 4,
        data: liqVals,
        lineStyle: { width: 2, color: '#38bdf8' },
        itemStyle: { color: '#38bdf8' },
        areaStyle: { color: 'rgba(56,189,248,0.28)' },
      },
      {
        name: 'Conto Titoli',
        type: 'line',
        stack: 'nw',
        smooth: true,
        showSymbol: points.length <= 16,
        symbolSize: 4,
        data: pacVals,
        lineStyle: { width: 2, color: '#f5c451' },
        itemStyle: { color: '#f5c451' },
        areaStyle: { color: 'rgba(245,196,81,0.30)' },
      },
    ],
  }), true);
}

export function renderSpendingSankeyChart(el, links, privacyMode, onCategoryClick) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!links || links.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }

  const t = getChartTheme();
  const totalOut = links.reduce((s, l) => s + l.value, 0);
  const clickable = typeof onCategoryClick === 'function';
  const linksHash = links.map((l) => `${l.source}>${l.target}:${l.value}`).join('|');
  const sig = `spSankey|${t.themeKey}|${privacyMode ? 1 : 0}|${clickable ? 1 : 0}|${links.length}|${totalOut.toFixed(2)}|${linksHash}`;
  if (chartLastSig.get(el) === sig) return;

  const accountColors = {
    BBVA: '#38bdf8',
    Webank: '#818cf8',
    Revolut: '#2dd4bf',
    Contanti: '#34d399',
    'Tutti i conti': '#a78bfa',
  };
  const sourceSet = new Set();
  const targetSet = new Set();
  links.forEach((l) => {
    sourceSet.add(l.source);
    targetSet.add(l.target);
  });

  const nodes = [];
  sourceSet.forEach((name) => {
    nodes.push({
      name,
      itemStyle: { color: accountColors[name] || '#94a3b8', borderColor: 'transparent' },
    });
  });
  targetSet.forEach((name) => {
    if (sourceSet.has(name)) return;
    nodes.push({
      name,
      itemStyle: { color: getCategoryColor(name), borderColor: 'transparent' },
    });
  });

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (p) => {
        if (p.dataType === 'edge') {
          const pct = totalOut > 0 ? (p.data.value / totalOut) * 100 : 0;
          return `<div><strong>${escapeHtml(p.data.source)} → ${escapeHtml(p.data.target)}</strong><br/>
            <span>${escapeHtml(moneyExactLabel(p.data.value, privacyMode))} (${escapeHtml(formatPct(pct))})</span></div>`;
        }
        const pct = totalOut > 0 ? (p.value / totalOut) * 100 : 0;
        const hint = clickable && !sourceSet.has(p.name) && p.name !== 'Altre categorie'
          ? '<div style="margin-top:3px;font-size:10px;opacity:0.75;">Tocca per dettagli</div>'
          : '';
        return `<div><strong>${escapeHtml(p.name)}</strong><br/>
          <span>${escapeHtml(moneyExactLabel(p.value, privacyMode))} (${escapeHtml(formatPct(pct))})</span>${hint}</div>`;
      },
    },
    series: [{
      type: 'sankey',
      left: 6,
      right: 138,
      top: 12,
      bottom: 12,
      nodeWidth: 13,
      nodeGap: 11,
      nodeAlign: 'justify',
      draggable: false,
      animationDuration: 200,
      emphasis: { focus: 'adjacency' },
      lineStyle: { color: 'source', curveness: 0.5, opacity: 0.42 },
      label: {
        color: t.sankeyLabel,
        fontSize: 10.5,
        fontFamily: 'Plus Jakarta Sans, sans-serif',
        formatter: (p) => {
          const pct = totalOut > 0 ? (p.value / totalOut) * 100 : 0;
          const pctStr = pct >= 99.95 ? '100%' : formatPct(pct);
          const shortName = p.name.length > 16 ? `${p.name.slice(0, 15)}…` : p.name;
          return `${shortName} ${pctStr}`;
        },
      },
      data: nodes,
      links,
    }],
  }), true);

  chart.off('click');
  if (clickable) {
    chart.on('click', (p) => {
      if (p && p.dataType === 'node' && !sourceSet.has(p.name) && p.name !== 'Altre categorie') {
        onCategoryClick(p.name);
      } else if (p && p.dataType === 'edge' && p.data && p.data.target && p.data.target !== 'Altre categorie') {
        onCategoryClick(p.data.target);
      }
    });
  }
}

/**
 * Grafico area impilata per il Prospetto Futuro (Liquidità stimata + PAC stimato).
 */
export function renderProjectionTimelineChart(el, timeline, privacyMode = false) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!timeline || timeline.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const lastPt = timeline[timeline.length - 1];
  const sig = `proj|${t.themeKey}|${privacyMode ? 1 : 0}|${timeline.length}|${timeline[0].month}|${lastPt.month}|${lastPt.total}|${lastPt.pac}`;
  if (chartLastSig.get(el) === sig) return;
  const labels = timeline.map((p) => formatMonthLabel(p.month));
  const liqVals = timeline.map((p) => p.liquidity);
  const pacVals = timeline.map((p) => p.pac);
  const totVals = timeline.map((p) => p.total);

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    legend: {
      bottom: 0,
      textStyle: { color: t.legendText, fontSize: 11 },
      itemWidth: 10,
      itemHeight: 10,
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const idx = params && params[0] ? params[0].dataIndex : 0;
        const pt = timeline[idx];
        if (!pt) return '';
        return `<div>
          <div style="color:${t.tooltipSub};font-size:11px;margin-bottom:4px;">${escapeHtml(formatMonthLabel(pt.month))}</div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span>Liquidità</span><strong style="font-family:JetBrains Mono,monospace;color:#38bdf8;">${escapeHtml(moneyExactLabel(liqVals[idx], privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span>Conto Titoli stimato</span><strong style="font-family:JetBrains Mono,monospace;color:#f5c451;">${escapeHtml(moneyExactLabel(pacVals[idx], privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;border-top:1px solid ${t.tooltipBorder};margin-top:4px;padding-top:4px;"><span>Totale</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(totVals[idx], privacyMode))}</strong></div>
        </div>`;
      },
    },
    grid: { top: 14, left: 8, right: 26, bottom: 42, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: false,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
    },
    series: [
      {
        name: 'Liquidità',
        type: 'line',
        stack: 'proj',
        smooth: true,
        showSymbol: timeline.length <= 16,
        symbolSize: 4,
        data: liqVals,
        lineStyle: { width: 2, color: '#38bdf8' },
        itemStyle: { color: '#38bdf8' },
        areaStyle: { color: 'rgba(56,189,248,0.26)' },
      },
      {
        name: 'Conto Titoli stimato',
        type: 'line',
        stack: 'proj',
        smooth: true,
        showSymbol: timeline.length <= 16,
        symbolSize: 4,
        data: pacVals,
        lineStyle: { width: 2, color: '#f5c451' },
        itemStyle: { color: '#f5c451' },
        areaStyle: { color: 'rgba(245,196,81,0.30)' },
      },
    ],
  }), true);
}

export function renderPacMonthlyTrendChart(el, monthlySeries, privacyMode = false) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (el && typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline</div>';
    return;
  }
  if (!monthlySeries || monthlySeries.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const vals = monthlySeries.map((m) => Number(m.amount) || 0);
  const total = vals.reduce((s, v) => s + v, 0);
  const sig = `pacTrend|${t.themeKey}|${privacyMode ? 1 : 0}|${monthlySeries.length}|${monthlySeries[0].month}|${monthlySeries[monthlySeries.length - 1].month}|${total.toFixed(2)}`;
  if (chartLastSig.get(el) === sig) return;

  const labels = monthlySeries.map((m) => formatMonthLabel(m.month));
  const avg = vals.length > 0 ? total / vals.length : 0;

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    animationDuration: 200,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const p = Array.isArray(params) ? params[0] : params;
        if (!p) return '';
        const valStr = privacyMode ? '•••• €' : formatEur(p.value);
        const avgStr = privacyMode ? '•••• €' : formatEur(avg);
        return `<strong>${p.axisValue}</strong><br/>Versato Conto Titoli: <strong>${valStr}</strong><br/><span style="opacity:0.75;">Media periodo: ${avgStr}/mese</span>`;
      },
    },
    grid: { top: 28, left: 8, right: 16, bottom: 26, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10.5, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
    },
    series: [
      {
        name: 'Conto Titoli',
        type: 'bar',
        barMaxWidth: 28,
        data: vals,
        itemStyle: {
          color: '#f5c451',
          borderRadius: [6, 6, 0, 0],
        },
        markLine: avg > 0
          ? {
              silent: true,
              symbol: 'none',
              lineStyle: { color: '#38bdf8', width: 2, type: 'dashed' },
              label: {
                show: true,
                position: 'insideStartTop',
                formatter: () => (privacyMode ? 'Media ••' : `Media ${formatEur(avg, { compact: true })}/mese`),
                color: '#38bdf8',
                fontSize: 11,
                fontWeight: 600,
                backgroundColor: t.tooltipBg,
                padding: [3, 7],
                borderRadius: 6,
              },
              data: [{ yAxis: avg }],
            }
          : undefined,
      },
    ],
  }), true);
}

/**
 * Grafico a linea per il trend mese per mese (Spese personali/coppia o Entrate)
 * con linea orizzontale tratteggiata della media del periodo.
 */
export function renderMonthlyLineTrendChart(el, {
  series = [],
  avgLine = 0,
  color = '#f87171',
  seriesName = 'Spese',
  privacyMode = false,
} = {}) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (el && typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline</div>';
    return;
  }
  if (!series || series.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const vals = series.map((m) => Number(m.amount) || 0);
  const total = vals.reduce((s, v) => s + v, 0);
  const avgVal = Number.isFinite(avgLine) && avgLine > 0 ? avgLine : (vals.length > 0 ? total / vals.length : 0);
  const sig = `mLine|${seriesName}|${color}|${t.themeKey}|${privacyMode ? 1 : 0}|${series.length}|${series[0].month}|${series[series.length - 1].month}|${total.toFixed(2)}|${avgVal.toFixed(2)}`;
  if (chartLastSig.get(el) === sig) return;

  const labels = series.map((m) => formatMonthLabel(m.month));
  const isGreen = color === '#34d399' || color === '#10b981';
  const fillTop = isGreen ? 'rgba(52, 211, 153, 0.22)' : 'rgba(248, 113, 113, 0.20)';
  const fillBot = isGreen ? 'rgba(52, 211, 153, 0.01)' : 'rgba(248, 113, 113, 0.01)';
  const avgColor = isGreen ? '#38bdf8' : '#f5c451';

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    animationDuration: 220,
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: t.axisLine, type: 'dashed' } },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const p = Array.isArray(params) ? params[0] : params;
        if (!p) return '';
        const val = Number(p.value) || 0;
        const delta = avgVal > 0 ? val - avgVal : 0;
        const deltaSign = delta > 0 ? '+' : '';
        const deltaHtml = avgVal > 0 && !privacyMode
          ? `<div style="font-size:11px;opacity:0.8;margin-top:2px;">Media: ${escapeHtml(formatEur(avgVal))}/m (${deltaSign}${escapeHtml(formatEur(delta))})</div>`
          : (avgVal > 0 ? `<div style="font-size:11px;opacity:0.8;margin-top:2px;">Media: •••• €</div>` : '');
        return `<div>
          <div style="color:${t.tooltipSub};font-size:11px;margin-bottom:2px;">${escapeHtml(p.axisValue || '')}</div>
          <div><span style="color:${color};">● ${escapeHtml(seriesName)}</span>: <strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(val, privacyMode))}</strong></div>
          ${deltaHtml}
        </div>`;
      },
    },
    grid: { top: 24, left: 8, right: 16, bottom: 24, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: series.length === 1,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10.5, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
    },
    series: [
      {
        name: seriesName,
        type: 'line',
        data: vals,
        smooth: 0.28,
        showSymbol: series.length <= 24,
        symbol: 'circle',
        symbolSize: 6,
        lineStyle: { width: 2.6, color },
        itemStyle: { color, borderColor: t.tooltipBg, borderWidth: 1.5 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: fillTop },
              { offset: 1, color: fillBot },
            ],
          },
        },
        markLine: avgVal > 0
          ? {
              silent: true,
              symbol: 'none',
              lineStyle: { color: avgColor, width: 1.8, type: 'dashed' },
              label: {
                show: true,
                position: 'insideStartTop',
                formatter: () => (privacyMode ? 'Media ••' : `Media ${formatEur(avgVal, { compact: true })}/m`),
                color: avgColor,
                fontSize: 10.5,
                fontWeight: 600,
                backgroundColor: t.tooltipBg,
                padding: [2, 6],
                borderRadius: 6,
              },
              data: [{ yAxis: avgVal }],
            }
          : undefined,
      },
    ],
  }), true);
}

/**
 * Grafico ad area sovrapposta Entrate vs Spese in un determinato lasso di tempo.
 */
export function renderCashflowAreaChart(el, {
  series = [],
  granularity = 'month',
  privacyMode = false,
} = {}) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureInstance(el);
  if (!chart) {
    if (el && typeof window.echarts === 'undefined') el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline</div>';
    return;
  }
  if (!series || series.length === 0) {
    chartLastSig.delete(el);
    chart.clear();
    return;
  }
  const t = getChartTheme();
  const keys = series.map((p) => p.key);
  const incVals = series.map((p) => Number(p.income) || 0);
  const expVals = series.map((p) => Number(p.expenses) || 0);
  const totInc = incVals.reduce((s, v) => s + v, 0);
  const totExp = expVals.reduce((s, v) => s + v, 0);
  const sig = `cfArea|${granularity}|${t.themeKey}|${privacyMode ? 1 : 0}|${keys.length}|${keys[0]}|${keys[keys.length - 1]}|${totInc.toFixed(2)}|${totExp.toFixed(2)}`;
  if (chartLastSig.get(el) === sig) return;

  const years = new Set(keys.map((k) => String(k || '').slice(0, 4)));
  const multiYear = years.size > 1;
  const labels = keys.map((k) => trendBucketLabel(k, granularity, multiYear));

  applyChartOption(el, chart, sig, () => ({
    backgroundColor: 'transparent',
    animationDuration: 240,
    legend: {
      top: 0,
      left: 'center',
      itemWidth: 14,
      itemHeight: 8,
      textStyle: { color: t.axisLabel, fontSize: 11.5, fontFamily: 'Plus Jakarta Sans, sans-serif' },
      data: ['Entrate', 'Spese'],
    },
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'line', lineStyle: { color: t.axisLine, type: 'dashed' } },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const idx = params && params[0] ? params[0].dataIndex : 0;
        const rawKey = keys[idx] || '';
        let periodLabel = params && params[0] ? params[0].axisValue : '';
        if (granularity === 'day') periodLabel = formatDateIT(rawKey);
        else if (granularity === 'week') periodLabel = `Settimana dal ${formatDateIT(rawKey)}`;
        const inc = incVals[idx] || 0;
        const sp = expVals[idx] || 0;
        const net = inc - sp;
        const netColor = net >= 0 ? '#34d399' : '#f87171';
        const netSign = net > 0 ? '+' : '';
        return `<div>
          <div style="color:${t.tooltipSub};font-size:11px;margin-bottom:4px;">${escapeHtml(periodLabel)}</div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#34d399;">● Entrate</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(inc, privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#f87171;">● Spese</span><strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(moneyExactLabel(sp, privacyMode))}</strong></div>
          <div style="display:flex;justify-content:space-between;gap:14px;margin-top:4px;padding-top:4px;border-top:1px solid ${t.tooltipBorder};"><span>Netto</span><strong style="color:${netColor};font-family:JetBrains Mono,monospace;">${privacyMode ? '•••• €' : `${netSign}${escapeHtml(moneyExactLabel(net, false))}`}</strong></div>
        </div>`;
      },
    },
    grid: { top: 34, left: 8, right: 14, bottom: 26, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      boundaryGap: keys.length === 1,
      axisLine: { lineStyle: { color: t.axisLine } },
      axisTick: { show: false },
      axisLabel: { color: t.axisLabel, fontSize: 10.5, hideOverlap: true },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: t.splitLine } },
      axisLabel: {
        color: t.yAxisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (Math.abs(v) >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
    },
    series: [
      {
        name: 'Entrate',
        type: 'line',
        data: incVals,
        smooth: 0.34,
        showSymbol: keys.length <= 24,
        symbol: 'circle',
        symbolSize: 5.5,
        lineStyle: { width: 2.5, color: '#34d399' },
        itemStyle: { color: '#34d399', borderColor: t.tooltipBg, borderWidth: 1.5 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(52, 211, 153, 0.36)' },
              { offset: 1, color: 'rgba(52, 211, 153, 0.03)' },
            ],
          },
        },
        z: 2,
      },
      {
        name: 'Spese',
        type: 'line',
        data: expVals,
        smooth: 0.34,
        showSymbol: keys.length <= 24,
        symbol: 'circle',
        symbolSize: 5.5,
        lineStyle: { width: 2.5, color: '#f87171' },
        itemStyle: { color: '#f87171', borderColor: t.tooltipBg, borderWidth: 1.5 },
        areaStyle: {
          color: {
            type: 'linear',
            x: 0,
            y: 0,
            x2: 0,
            y2: 1,
            colorStops: [
              { offset: 0, color: 'rgba(248, 113, 113, 0.34)' },
              { offset: 1, color: 'rgba(248, 113, 113, 0.03)' },
            ],
          },
        },
        z: 3,
      },
    ],
  }), true);
}

export function renderAssetAllocationPieChart(el, allocation, privacyMode) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureChart(el);
  if (!chart) return;
  const t = getChartTheme();
  const aa = allocation || {};
  const op = Math.max(0, Number(aa.operationalBalance) || 0);
  const ef = Math.max(0, Number(aa.emergencyBalance) || 0);
  const inv = Math.max(0, Number(aa.investmentsBalance) || 0);
  const total = op + ef + inv;

  const sig = `aaPie|${t.isLight ? 'L' : 'D'}|${privacyMode ? 1 : 0}|${op.toFixed(1)}|${ef.toFixed(1)}|${inv.toFixed(1)}`;
  if (chartLastSig.get(el) === sig) return;
  chartLastSig.set(el, sig);

  if (total <= 0) {
    chart.clear();
    return;
  }

  const data = [
    { name: 'Operativo', value: op, itemStyle: { color: '#818cf8' } },
    { name: 'Fondo Emergenza', value: ef, itemStyle: { color: '#38bdf8' } },
    { name: 'Conto Titoli', value: inv, itemStyle: { color: '#f5c451' } },
  ].filter((d) => d.value > 0);

  chart.setOption(applyChartOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontSize: 12 },
      formatter: (p) => {
        const pct = total > 0 ? ((p.value / total) * 100).toFixed(1).replace('.', ',') : '0';
        return `<strong>${escapeHtml(p.name)}</strong><br/>${escapeHtml(moneyExactLabel(p.value, privacyMode))} (${pct}%)`;
      },
    },
    graphic: [
      {
        type: 'text',
        left: 'center',
        top: '40%',
        style: {
          text: 'Totale',
          fill: t.donutSub,
          font: '500 10.5px "Plus Jakarta Sans", sans-serif',
          textAlign: 'center',
        },
      },
      {
        type: 'text',
        left: 'center',
        top: '51%',
        style: {
          text: privacyMode ? '•••• €' : formatEur(total, { compact: true }),
          fill: t.donutTitle,
          font: '700 14px "JetBrains Mono", monospace',
          textAlign: 'center',
        },
      },
    ],
    series: [
      {
        type: 'pie',
        radius: ['58%', '84%'],
        center: ['50%', '50%'],
        avoidLabelOverlap: true,
        itemStyle: {
          borderRadius: 5,
          borderColor: t.donutBorder,
          borderWidth: 2,
        },
        label: { show: false },
        emphasis: {
          scale: true,
          scaleSize: 4,
        },
        data,
      },
    ],
  }), true);
}

export function renderSalaryBudgetChart(el, { salary = 0, fixedMonthly = 0, variableSpent = 0, remaining = 0, overAmount = 0 } = {}, privacyMode) {
  if (!el || !isElementVisible(el)) return;
  const chart = ensureChart(el);
  if (!chart) return;
  const t = getChartTheme();

  const sal = Math.max(0, Number(salary) || 0);
  const fix = Math.max(0, Number(fixedMonthly) || 0);
  const vari = Math.max(0, Number(variableSpent) || 0);
  const rem = Math.max(0, Number(remaining) || 0);
  const over = Math.max(0, Number(overAmount) || 0);

  const sig = `salBud|${t.isLight ? 'L' : 'D'}|${privacyMode ? 1 : 0}|${sal.toFixed(1)}|${fix.toFixed(1)}|${vari.toFixed(1)}|${rem.toFixed(1)}|${over.toFixed(1)}`;
  if (chartLastSig.get(el) === sig) return;
  chartLastSig.set(el, sig);

  if (sal <= 0) {
    chart.clear();
    return;
  }

  const maxX = Math.max(sal, fix + vari);
  const series = [
    {
      name: 'Spese Fisse',
      type: 'bar',
      stack: 'sal',
      barWidth: 34,
      data: [fix],
      itemStyle: { color: '#818cf8', borderRadius: [8, 0, 0, 8] },
    },
    {
      name: 'Variabili mese',
      type: 'bar',
      stack: 'sal',
      barWidth: 34,
      data: [vari],
      itemStyle: { color: '#f87171', borderRadius: rem > 0 || over > 0 ? [0, 0, 0, 0] : [0, 8, 8, 0] },
    },
  ];

  if (rem > 0) {
    series.push({
      name: 'Budget libero residuo',
      type: 'bar',
      stack: 'sal',
      barWidth: 34,
      data: [rem],
      itemStyle: { color: '#34d399', borderRadius: [0, 8, 8, 0] },
    });
  } else if (over > 0) {
    series.push({
      name: 'Oltre stipendio',
      type: 'bar',
      stack: 'sal',
      barWidth: 34,
      data: [0],
      itemStyle: { color: '#ef4444' },
    });
  }

  // Aggiungi linea verticale sullo Stipendio Base se sforato
  if (over > 0 && series.length > 0) {
    series[0].markLine = {
      silent: true,
      symbol: 'none',
      lineStyle: { color: '#f5c451', type: 'dashed', width: 2 },
      label: {
        show: true,
        position: 'end',
        color: '#f5c451',
        fontSize: 10.5,
        formatter: () => (privacyMode ? 'Stipendio' : `Stipendio ${formatEur(sal, { compact: true })}`),
      },
      data: [{ xAxis: sal }],
    };
  }

  chart.setOption(applyChartOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'none' },
      backgroundColor: t.tooltipBg,
      borderColor: t.tooltipBorder,
      textStyle: { color: t.tooltipText, fontSize: 12 },
      formatter: () => {
        const pct = (v) => (sal > 0 ? `${((v / sal) * 100).toFixed(0)}%` : '0%');
        const rows = [
          `<div style="margin-bottom:4px;font-weight:600;">Stipendio base: ${escapeHtml(moneyExactLabel(sal, privacyMode))}</div>`,
          `<div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#818cf8;">● Spese Fisse</span><strong class="mono">${escapeHtml(moneyExactLabel(fix, privacyMode))} (${pct(fix)})</strong></div>`,
          `<div style="display:flex;justify-content:space-between;gap:14px;"><span style="color:#f87171;">● Variabili mese</span><strong class="mono">${escapeHtml(moneyExactLabel(vari, privacyMode))} (${pct(vari)})</strong></div>`,
          rem > 0
            ? `<div style="display:flex;justify-content:space-between;gap:14px;border-top:1px solid ${t.tooltipBorder};margin-top:4px;padding-top:4px;"><span style="color:#34d399;">● Budget residuo</span><strong class="mono">${escapeHtml(moneyExactLabel(rem, privacyMode))} (${pct(rem)})</strong></div>`
            : `<div style="display:flex;justify-content:space-between;gap:14px;border-top:1px solid ${t.tooltipBorder};margin-top:4px;padding-top:4px;"><span style="color:#ef4444;">● Oltre stipendio</span><strong class="mono">-${escapeHtml(moneyExactLabel(over, privacyMode))}</strong></div>`,
        ];
        return rows.join('');
      },
    },
    legend: {
      bottom: 2,
      textStyle: { color: t.legendText, fontSize: 11 },
      itemWidth: 10,
      itemHeight: 10,
    },
    grid: { top: 24, left: 10, right: 14, bottom: 34, containLabel: false },
    xAxis: {
      type: 'value',
      max: Math.ceil(maxX * 1.02),
      axisLabel: {
        color: t.axisLabel,
        fontSize: 10,
        formatter: (v) => (privacyMode ? '••' : (v >= 1000 ? `${(v / 1000).toFixed(1)}k` : `${Math.round(v)}€`)),
      },
      splitLine: { lineStyle: { color: t.splitLine } },
    },
    yAxis: {
      type: 'category',
      data: ['Mese'],
      show: false,
    },
    series,
  }), true);
}

export function resizeAllCharts() {
  chartInstances.forEach((chart, el) => {
    if (chart && !chart.isDisposed() && isElementVisible(el)) {
      chart.resize();
    }
  });
}
