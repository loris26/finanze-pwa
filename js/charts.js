import { CATEGORY_COLORS } from './constants.js';
import { escapeHtml, formatEur, formatMonthLabel, formatPct } from './utils.js';

const chartInstances = new Map();
let resizeObserver = null;

function ensureInstance(el) {
  if (!el || typeof window.echarts === 'undefined') return null;
  let inst = chartInstances.get(el);
  if (!inst || inst.isDisposed()) {
    inst = window.echarts.init(el, null, { renderer: 'canvas' });
    chartInstances.set(el, inst);
    if (!resizeObserver && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver((entries) => {
        entries.forEach((entry) => {
          const chart = chartInstances.get(entry.target);
          if (chart && !chart.isDisposed()) chart.resize();
        });
      });
    }
    if (resizeObserver) resizeObserver.observe(el);
  }
  return inst;
}

function moneyLabel(val, privacyMode) {
  return privacyMode ? '•••• €' : formatEur(val, { compact: true });
}

function moneyExactLabel(val, privacyMode) {
  return privacyMode ? '•••• €' : formatEur(val);
}

export function renderFlowsBarChart(el, monthlySeries, privacyMode) {
  const chart = ensureInstance(el);
  if (!chart) {
    el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!monthlySeries || monthlySeries.length === 0) {
    chart.clear();
    return;
  }

  const labels = monthlySeries.map((m) => formatMonthLabel(m.month));
  const revData = monthlySeries.map((m) => m.toRevolut);
  const pacData = monthlySeries.map((m) => m.toPac);
  const cashData = monthlySeries.map((m) => m.toCash);

  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'axis',
      axisPointer: { type: 'shadow' },
      backgroundColor: '#131922',
      borderColor: 'rgba(255,255,255,0.1)',
      textStyle: { color: '#e6edf3', fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (params) => {
        const title = escapeHtml(params[0]?.axisValue || '');
        const rows = params.map((p) => {
          const valStr = privacyMode ? '•••• €' : formatEur(p.value);
          return `<div style="display:flex;justify-content:space-between;gap:14px;margin-top:4px;">
            <span><span style="display:inline-block;width:8px;height:8px;border-radius:50%;background:${escapeHtml(p.color)};margin-right:6px;"></span>${escapeHtml(p.seriesName)}</span>
            <strong style="font-family:JetBrains Mono,monospace;">${escapeHtml(valStr)}</strong>
          </div>`;
        }).join('');
        return `<div><div style="color:#8b98a8;font-size:11px;">${title}</div>${rows}</div>`;
      },
    },
    legend: {
      bottom: 0,
      itemWidth: 10,
      itemHeight: 10,
      textStyle: { color: '#9aa8b8', fontSize: 11, fontFamily: 'Plus Jakarta Sans, sans-serif' },
    },
    grid: { top: 14, left: 8, right: 8, bottom: 38, containLabel: true },
    xAxis: {
      type: 'category',
      data: labels,
      axisLine: { lineStyle: { color: 'rgba(255,255,255,0.08)' } },
      axisTick: { show: false },
      axisLabel: { color: '#8b98a8', fontSize: 10 },
    },
    yAxis: {
      type: 'value',
      splitLine: { lineStyle: { color: 'rgba(255,255,255,0.05)' } },
      axisLabel: {
        color: '#6b7a8c',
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
        name: '→ PAC',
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
  }, true);
}

export function renderFlowsSankeyChart(el, sankeyLinks, privacyMode) {
  const chart = ensureInstance(el);
  if (!chart) {
    el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!sankeyLinks || sankeyLinks.length === 0) {
    chart.clear();
    return;
  }

  const nodeColors = {
    'Entrate BBVA': '#38bdf8',
    'Revolut': '#2dd4bf',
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

  const totalIn = sankeyLinks.reduce((s, l) => s + l.value, 0);

  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: '#131922',
      borderColor: 'rgba(255,255,255,0.1)',
      textStyle: { color: '#e6edf3', fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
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
      animationDuration: 320,
      emphasis: { focus: 'adjacency' },
      lineStyle: { color: 'source', curveness: 0.5, opacity: 0.42 },
      label: {
        color: '#dce4ee',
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
  }, true);
}

export function renderCategoriesChart(el, categories, chartType, privacyMode) {
  const chart = ensureInstance(el);
  if (!chart) {
    el.innerHTML = '<div class="chart-empty">Grafico non disponibile offline.</div>';
    return;
  }
  if (!categories || categories.length === 0) {
    chart.clear();
    return;
  }

  const total = categories.reduce((s, c) => s + c.amount, 0);

  if (chartType === 'hbar') {
    const revCats = categories.slice(0, 10).reverse();
    chart.setOption({
      backgroundColor: 'transparent',
      tooltip: {
        trigger: 'axis',
        axisPointer: { type: 'shadow' },
        backgroundColor: '#131922',
        borderColor: 'rgba(255,255,255,0.1)',
        textStyle: { color: '#e6edf3', fontSize: 12 },
        formatter: (params) => {
          const p = params[0];
          const cat = revCats[p.dataIndex];
          return `<div><strong>${escapeHtml(cat.name)}</strong><br/>
            <span>${escapeHtml(moneyExactLabel(cat.amount, privacyMode))} · ${escapeHtml(formatPct(cat.pct))}</span></div>`;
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
        axisLabel: { color: '#cfd9e5', fontSize: 11 },
      },
      series: [{
        type: 'bar',
        barMaxWidth: 18,
        data: revCats.map((c) => ({
          value: c.amount,
          itemStyle: { color: CATEGORY_COLORS[c.name] || '#94a3b8', borderRadius: [0, 6, 6, 0] },
        })),
        label: {
          show: true,
          position: 'right',
          color: '#8b98a8',
          fontSize: 10,
          fontFamily: 'JetBrains Mono, monospace',
          formatter: (p) => formatPct(revCats[p.dataIndex].pct, { decimals: 0 }),
        },
      }],
    }, true);
    return;
  }

  // Donut interattivo
  chart.setOption({
    backgroundColor: 'transparent',
    tooltip: {
      trigger: 'item',
      backgroundColor: '#131922',
      borderColor: 'rgba(255,255,255,0.1)',
      textStyle: { color: '#e6edf3', fontFamily: 'Plus Jakarta Sans, sans-serif', fontSize: 12 },
      formatter: (p) => `<div><strong>${escapeHtml(p.name)}</strong><br/>
        <span>${escapeHtml(moneyExactLabel(p.value, privacyMode))} · ${escapeHtml(formatPct(p.percent))}</span></div>`,
    },
    series: [{
      name: 'Spese',
      type: 'pie',
      radius: ['58%', '82%'],
      center: ['50%', '50%'],
      avoidLabelOverlap: true,
      itemStyle: { borderRadius: 6, borderColor: '#10151c', borderWidth: 3 },
      label: { show: false },
      emphasis: {
        scale: true,
        scaleSize: 5,
        label: {
          show: true,
          position: 'center',
          formatter: (p) => `${formatPct(p.percent, { decimals: 0 })}\n${p.name.split(' ')[0]}`,
          color: '#e6edf3',
          fontSize: 13,
          fontWeight: 600,
          lineHeight: 18,
        },
      },
      data: categories.map((c) => ({
        name: c.name,
        value: c.amount,
        itemStyle: { color: CATEGORY_COLORS[c.name] || '#94a3b8' },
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
            fill: '#f1f5f9',
            font: '600 18px "JetBrains Mono", monospace',
            textAlign: 'center',
          },
          top: -10,
        },
        {
          type: 'text',
          style: {
            text: 'Totale uscite',
            fill: '#8b98a8',
            font: '500 11px "Plus Jakarta Sans", sans-serif',
            textAlign: 'center',
          },
          top: 14,
        },
      ],
    }],
  }, true);
}

export function resizeAllCharts() {
  chartInstances.forEach((chart) => {
    if (chart && !chart.isDisposed()) chart.resize();
  });
}
