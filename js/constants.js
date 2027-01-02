export const REQUIRED_BACKEND_VERSION = '3.1.0';
export const DEFAULT_LIVE_API_URL = 'https://script.google.com/macros/s/AKfycbxskAS3IlgkSXwEAU7eGIEUhFiIVlGMqWIki0XOio03foEaqsAY9ve3VZ1qtSFJoXeNjg/exec';

export const CATEGORIES_OUT = [
  'Casa',
  'Supermercato',
  'Alimentari & Botteghe',
  'Bar & Caffè',
  'Ristoranti & Delivery',
  'Carburante',
  'Auto & Moto',
  'Trasporti Pubblici',
  'Abbigliamento & Scarpe',
  'Cura Personale',
  'Salute & Farmacia',
  'Sport & Fitness',
  'Viaggi & Vacanze',
  'Svago & Uscite',
  'Shopping & Tech',
  'Abbonamenti Digitali',
  'Regali',
  'Altro',
];

export const LEGACY_CATEGORY_MAP = {
  'Casa & Bollette': 'Casa',
  'Regali & Altro': 'Altro',
  'Salute': 'Salute & Farmacia',
  'Bar & Ristoranti': 'Ristoranti & Delivery',
  'Auto & Trasporti': 'Auto & Moto',
  'Shopping Online': 'Shopping & Tech',
  'Abbigliamento & Cura': 'Abbigliamento & Scarpe',
  'Svago & Viaggi': 'Svago & Uscite',
  'Abbonamenti & Tech': 'Abbonamenti Digitali',
};

export const CATEGORIES_IN = [
  'Stipendio Base',
  'Extra (13ª / 14ª / Regali)',
  'Extra (Interessi/Cashback)',
  'Rimborsi',
];

export const CATEGORIES_INTERNAL = [
  'Giroconto Revolut',
  'Giroconto Webank',
  'Giroconto BBVA',
  'Versamento PAC',
  'Prelievo Contanti',
];

export const ALL_CATEGORIES = [
  ...CATEGORIES_OUT,
  ...CATEGORIES_INTERNAL,
  ...CATEGORIES_IN,
];

export const CATEGORY_COLORS = {
  'Casa': '#0ea5e9',
  'Supermercato': '#34d399',
  'Alimentari & Botteghe': '#10b981',
  'Bar & Caffè': '#f59e0b',
  'Ristoranti & Delivery': '#fb923c',
  'Carburante': '#60a5fa',
  'Auto & Moto': '#3b82f6',
  'Trasporti Pubblici': '#6366f1',
  'Abbigliamento & Scarpe': '#f472b6',
  'Cura Personale': '#ec4899',
  'Salute & Farmacia': '#fb7185',
  'Sport & Fitness': '#22c55e',
  'Viaggi & Vacanze': '#14b8a6',
  'Svago & Uscite': '#2dd4bf',
  'Shopping & Tech': '#f5c451',
  'Abbonamenti Digitali': '#a78bfa',
  'Regali': '#f43f5e',
  'Altro': '#94a3b8',
  'Giroconto Revolut': '#2dd4bf',
  'Giroconto Webank': '#818cf8',
  'Giroconto BBVA': '#38bdf8',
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
    sublabel: 'Fondo emergenza',
    color: '#38bdf8',
    bgGrad: 'linear-gradient(180deg, rgba(56,189,248,0.92) 0%, rgba(14,165,233,0.78) 100%)',
  },
  webank: {
    label: 'Webank',
    sublabel: 'Conto principale',
    color: '#818cf8',
    bgGrad: 'linear-gradient(180deg, rgba(129,140,248,0.92) 0%, rgba(99,102,241,0.78) 100%)',
  },
  revolut: {
    label: 'Revolut',
    sublabel: 'Cointestato',
    color: '#2dd4bf',
    bgGrad: 'linear-gradient(180deg, rgba(45,212,191,0.92) 0%, rgba(20,184,166,0.78) 100%)',
  },
  pac: {
    label: 'Conto Titoli',
    sublabel: 'Investimenti',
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
  LIVE_CACHE: 'finanze_silos_live_cache_v1',
  CHAT_HISTORY: 'finanze_silos_chat_v1',
};

export const MONTHS_SHORT_IT = [
  'Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu',
  'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic',
];
