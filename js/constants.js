export const CATEGORIES_OUT = [
  'Supermercato',
  'Bar & Ristoranti',
  'Casa',
  'Casa & Bollette',
  'Auto & Trasporti',
  'Shopping Online',
  'Abbigliamento & Cura',
  'Svago & Viaggi',
  'Salute',
  'Abbonamenti & Tech',
  'Regali & Altro',
];

export const CATEGORIES_IN = [
  'Stipendio Base',
  'Extra (13ª / 14ª / Regali)',
  'Extra (Interessi/Cashback)',
  'Rimborsi',
];

export const CATEGORIES_INTERNAL = [
  'Giroconto Revolut',
  'Versamento PAC',
  'Prelievo Contanti',
];

export const ALL_CATEGORIES = [
  ...CATEGORIES_OUT,
  ...CATEGORIES_INTERNAL,
  ...CATEGORIES_IN,
];

export const CATEGORY_COLORS = {
  'Supermercato': '#34d399',
  'Bar & Ristoranti': '#fb923c',
  'Casa': '#0ea5e9',
  'Casa & Bollette': '#38bdf8',
  'Auto & Trasporti': '#60a5fa',
  'Shopping Online': '#f5c451',
  'Abbigliamento & Cura': '#f472b6',
  'Svago & Viaggi': '#2dd4bf',
  'Salute': '#fb7185',
  'Abbonamenti & Tech': '#94a3b8',
  'Regali & Altro': '#cbd5e1',
  'Giroconto Revolut': '#2dd4bf',
  'Versamento PAC': '#f5c451',
  'Prelievo Contanti': '#34d399',
  'Stipendio Base': '#38bdf8',
  'Extra (13ª / 14ª / Regali)': '#f5c451',
  'Extra (Interessi/Cashback)': '#34d399',
  'Rimborsi': '#94a3b8',
};

const EXTRA_PALETTE = ['#14b8a6', '#eab308', '#f97316', '#ec4899', '#22c55e', '#3b82f6', '#ef4444', '#64748b'];

export function getCategoryColor(name) {
  if (CATEGORY_COLORS[name]) return CATEGORY_COLORS[name];
  let hash = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i++) hash = ((hash << 5) - hash) + s.charCodeAt(i);
  return EXTRA_PALETTE[Math.abs(hash) % EXTRA_PALETTE.length];
}

export const SILO_META = {
  bbva: {
    label: 'BBVA',
    sublabel: 'Conto personale',
    color: '#38bdf8',
    bgGrad: 'linear-gradient(180deg, rgba(56,189,248,0.92) 0%, rgba(14,165,233,0.78) 100%)',
  },
  revolut: {
    label: 'Revolut',
    sublabel: 'Cointestato',
    color: '#2dd4bf',
    bgGrad: 'linear-gradient(180deg, rgba(45,212,191,0.92) 0%, rgba(20,184,166,0.78) 100%)',
  },
  pac: {
    label: 'PAC / Titoli',
    sublabel: 'Solo versato',
    color: '#f5c451',
    bgGrad: 'linear-gradient(180deg, rgba(245,196,81,0.92) 0%, rgba(217,155,38,0.78) 100%)',
  },
  contanti: {
    label: 'Contanti',
    sublabel: 'Portafoglio',
    color: '#34d399',
    bgGrad: 'linear-gradient(180deg, rgba(52,211,153,0.92) 0%, rgba(16,185,129,0.78) 100%)',
  },
};

export const STORAGE_KEYS = {
  SETTINGS: 'finanze_silos_settings_v2',
  UI: 'finanze_silos_ui_v2',
  DEMO_STATE: 'finanze_silos_demo_v2',
};

export const MONTHS_SHORT_IT = [
  'Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu',
  'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic',
];
