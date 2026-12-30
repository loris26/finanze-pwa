import { round2 } from './utils.js';

/**
 * Dataset completamente fittizio e anonimizzato per la modalità Demo.
 * Nessun nome reale, nessun dato bancario o aziendale reale.
 */

function seededRandom(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function makeIso(year, month, day) {
  const maxDay = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const safeDay = Math.max(1, Math.min(maxDay, day));
  return `${year}-${pad2(month)}-${pad2(safeDay)}`;
}

export function createInitialDemoState() {
  const rand = seededRandom(20261214);
  const txs = [];
  let seq = 1;

  let bbvaSaldo = 1480.00;
  let revSaldo = 1220.00;

  const pushTx = (obj) => {
    const id = `DEMO_${String(seq++).padStart(4, '0')}`;
    txs.push({
      ID_Hash: id,
      Data: obj.Data,
      Timestamp: obj.Timestamp || `${obj.Data} ${obj.Time || '12:00:00'}`,
      Conto: obj.Conto,
      Tipo: obj.Tipo,
      Conto_Destinazione: obj.Conto_Destinazione || '',
      Descrizione: obj.Descrizione,
      Dettaglio_Raw: obj.Dettaglio_Raw || obj.Descrizione,
      Importo_Lordo: round2(obj.Importo_Lordo),
      Costo: round2(obj.Costo || 0),
      Importo_Netto: round2(obj.Importo_Netto !== undefined ? obj.Importo_Netto : obj.Importo_Lordo),
      Saldo_Dopo: (obj.Saldo_Dopo !== undefined && obj.Saldo_Dopo !== null) ? round2(obj.Saldo_Dopo) : null,
      Categoria: obj.Categoria,
      Fonte_Categoria: obj.Fonte_Categoria || 'Regola',
      Flag_Verifica: obj.Flag_Verifica || '',
    });
  };

  // Genera 13 mesi sintetici: Nov 2025 -> Dic 2026 (fino al 14/12/2026)
  const months = [];
  for (let i = 0; i < 14; i++) {
    const d = new Date(Date.UTC(2025, 10 + i, 1));
    months.push({ y: d.getUTCFullYear(), m: d.getUTCMonth() + 1 });
  }

  const demoMerchants = [
    { desc: 'Supermercato Verde', cat: 'Supermercato', min: 28, max: 78 },
    { desc: 'Bottega Alimentari Centro', cat: 'Alimentari & Botteghe', min: 14, max: 38 },
    { desc: 'Caffè Centrale', cat: 'Bar & Caffè', min: 3.5, max: 14 },
    { desc: 'Trattoria del Corso', cat: 'Ristoranti & Delivery', min: 28, max: 66 },
    { desc: 'Bistrot Piazza', cat: 'Ristoranti & Delivery', min: 18, max: 44 },
    { desc: 'Stazione Carburante Nord', cat: 'Carburante', min: 25, max: 58 },
    { desc: 'Telepass e Parcheggi', cat: 'Auto & Moto', min: 10, max: 32 },
    { desc: 'Trasporti Urbani Card', cat: 'Trasporti Pubblici', min: 8, max: 24 },
    { desc: 'Store Online Alpha', cat: 'Shopping & Tech', min: 19, max: 79 },
    { desc: 'Farmacia Comunale', cat: 'Salute & Farmacia', min: 12, max: 34 },
    { desc: 'Abbonamento Musica Stream', cat: 'Abbonamenti Digitali', min: 10.99, max: 10.99 },
    { desc: 'Abbonamento Cloud Extra', cat: 'Abbonamenti Digitali', min: 2.99, max: 2.99 },
    { desc: 'Cinema Multisala', cat: 'Svago & Uscite', min: 16, max: 28 },
    { desc: 'Abbigliamento Centro', cat: 'Abbigliamento & Scarpe', min: 29, max: 85 },
    { desc: 'Palestra Fitness Demo', cat: 'Sport & Fitness', min: 25, max: 45 },
    { desc: 'Barbiere Piazza', cat: 'Cura Personale', min: 15, max: 28 },
    { desc: 'Fiorista Centro Demo', cat: 'Regali', min: 18, max: 42 },
  ];

  months.forEach(({ y, m }, idx) => {
    const isLast = (y === 2026 && m === 12);
    const maxDay = isLast ? 14 : new Date(Date.UTC(y, m, 0)).getUTCDate();

    // 1. Interessi BBVA inizio mese
    const interest = round2(2.8 + rand() * 2.2);
    bbvaSaldo = round2(bbvaSaldo + interest);
    pushTx({
      Data: makeIso(y, m, 1),
      Time: '08:15:00',
      Conto: 'BBVA',
      Tipo: 'Entrata',
      Descrizione: 'Liquidazione interessi mensile',
      Importo_Lordo: interest,
      Saldo_Dopo: bbvaSaldo,
      Categoria: 'Extra (Interessi/Cashback)',
      Fonte_Categoria: 'Regola_BBVA',
    });

    // 2. Giroconto ricorrente BBVA -> Revolut (inizio mese)
    const revTopup = isLast ? 450 : round2(780 + Math.round(rand() * 3) * 50);
    bbvaSaldo = round2(bbvaSaldo - revTopup);
    pushTx({
      Data: makeIso(y, m, 2),
      Time: '09:30:00',
      Conto: 'BBVA',
      Tipo: 'Giroconto',
      Conto_Destinazione: 'Revolut',
      Descrizione: 'Ricarica conto cointestato Revolut',
      Importo_Lordo: -revTopup,
      Saldo_Dopo: bbvaSaldo,
      Categoria: 'Giroconto Revolut',
      Fonte_Categoria: 'Regola_BBVA',
    });

    revSaldo = round2(revSaldo + revTopup);
    pushTx({
      Data: makeIso(y, m, 2),
      Time: '09:35:00',
      Conto: 'Revolut',
      Tipo: 'Giroconto_In',
      Conto_Destinazione: 'Revolut',
      Descrizione: 'Ricarica da carta personale *0000',
      Importo_Lordo: revTopup,
      Saldo_Dopo: revSaldo,
      Categoria: 'Giroconto Revolut',
      Fonte_Categoria: 'Regola_Revolut',
    });

    // Versamento partner al 50%
    const partnerAmt = isLast ? 400 : round2(revTopup - 40 + Math.round(rand() * 2) * 20);
    revSaldo = round2(revSaldo + partnerAmt);
    pushTx({
      Data: makeIso(y, m, 3),
      Time: '11:05:00',
      Conto: 'Revolut',
      Tipo: 'Entrata_Partner',
      Descrizione: 'Quota cointestato Partner *9999',
      Importo_Lordo: partnerAmt,
      Saldo_Dopo: revSaldo,
      Categoria: 'Rimborsi',
      Fonte_Categoria: 'Regola_Revolut',
    });

    // 3. Affitto e bollette su Revolut
    const rent = 680.00;
    revSaldo = round2(revSaldo - rent);
    pushTx({
      Data: makeIso(y, m, 5),
      Time: '10:00:00',
      Conto: 'Revolut',
      Tipo: 'Uscita',
      Descrizione: 'Canone locazione mensile',
      Importo_Lordo: -rent,
      Saldo_Dopo: revSaldo,
      Categoria: 'Casa',
      Fonte_Categoria: 'Regola',
    });

    if (maxDay >= 11) {
      const utility = round2(62 + rand() * 34);
      revSaldo = round2(revSaldo - utility);
      pushTx({
        Data: makeIso(y, m, 11),
        Time: '09:00:00',
        Conto: 'Revolut',
        Tipo: 'Uscita',
        Descrizione: 'Fornitore Energia Domestica',
        Importo_Lordo: -utility,
        Saldo_Dopo: revSaldo,
        Categoria: 'Casa',
        Fonte_Categoria: 'Regola',
      });
    }

    // 4. PAC ricorrente BBVA -> PAC (4 versamenti/mese o 2 nell'ultimo mese parziale)
    const pacDays = isLast ? [4, 11] : [6, 13, 20, 27];
    pacDays.forEach((pd) => {
      if (pd > maxDay) return;
      bbvaSaldo = round2(bbvaSaldo - 50);
      pushTx({
        Data: makeIso(y, m, pd),
        Time: '10:15:00',
        Conto: 'BBVA',
        Tipo: 'Giroconto',
        Conto_Destinazione: 'PAC',
        Descrizione: 'Bonifico ricorrente PAC ETF',
        Importo_Lordo: -50,
        Saldo_Dopo: bbvaSaldo,
        Categoria: 'Versamento PAC',
        Fonte_Categoria: 'Regola_BBVA',
      });
    });

    // Versamenti extra PAC in Gennaio e Luglio
    if (y === 2026 && (m === 1 || m === 7)) {
      const extraPac = m === 1 ? 800 : 500;
      bbvaSaldo = round2(bbvaSaldo - extraPac);
      pushTx({
        Data: makeIso(y, m, 15),
        Time: '14:20:00',
        Conto: 'BBVA',
        Tipo: 'Giroconto',
        Conto_Destinazione: 'PAC',
        Descrizione: 'Versamento extra conto titoli',
        Importo_Lordo: -extraPac,
        Saldo_Dopo: bbvaSaldo,
        Categoria: 'Versamento PAC',
        Fonte_Categoria: 'Regola_BBVA',
      });
    }

    // 5. Cashback BBVA
    if (maxDay >= 12 && rand() > 0.45) {
      const cb = round2(3.5 + rand() * 5.2);
      bbvaSaldo = round2(bbvaSaldo + cb);
      pushTx({
        Data: makeIso(y, m, 12),
        Time: '07:45:00',
        Conto: 'BBVA',
        Tipo: 'Entrata',
        Descrizione: 'Cashback promozione mensile',
        Importo_Lordo: cb,
        Saldo_Dopo: bbvaSaldo,
        Categoria: 'Extra (Interessi/Cashback)',
        Fonte_Categoria: 'Regola_BBVA',
      });
    }

    // 6. Prelievo ATM ogni due mesi
    if (idx % 2 === 1 && maxDay >= 10) {
      const atm = 60;
      revSaldo = round2(revSaldo - atm);
      pushTx({
        Data: makeIso(y, m, 10),
        Time: '18:10:00',
        Conto: 'Revolut',
        Tipo: 'Giroconto',
        Conto_Destinazione: 'Contanti',
        Descrizione: 'Prelievo ATM sportello bancario',
        Importo_Lordo: -atm,
        Saldo_Dopo: revSaldo,
        Categoria: 'Prelievo Contanti',
        Fonte_Categoria: 'Regola_Revolut',
      });
    }

    // 7. Spese quotidiane Revolut (14-20 transazioni/mese, meno nell'ultimo parziale)
    const txCount = isLast ? 10 : Math.floor(14 + rand() * 6);
    for (let k = 0; k < txCount; k++) {
      const day = Math.max(1, Math.min(maxDay, Math.floor(1 + rand() * maxDay)));
      const pick = demoMerchants[Math.floor(rand() * demoMerchants.length)];
      const amt = round2(pick.min + rand() * (pick.max - pick.min));
      revSaldo = round2(revSaldo - amt);
      pushTx({
        Data: makeIso(y, m, day),
        Time: `${pad2(9 + (k % 12))}:${pad2(Math.floor(rand() * 59))}:00`,
        Conto: 'Revolut',
        Tipo: 'Uscita',
        Descrizione: pick.desc,
        Importo_Lordo: -amt,
        Saldo_Dopo: revSaldo,
        Categoria: pick.cat,
        Fonte_Categoria: 'Regola',
      });
    }

    // Tendenze 6M/12M realistiche in Demo: Ristoranti in aumento, Shopping & Tech in calo
    if (idx >= 7 && !isLast) {
      const extraDin = round2(62 + rand() * 28);
      revSaldo = round2(revSaldo - extraDin);
      pushTx({
        Data: makeIso(y, m, 19),
        Time: '21:00:00',
        Conto: 'Revolut',
        Tipo: 'Uscita',
        Descrizione: 'Cena Osteria Demo',
        Importo_Lordo: -extraDin,
        Saldo_Dopo: revSaldo,
        Categoria: 'Ristoranti & Delivery',
        Fonte_Categoria: 'Regola',
      });
    } else if (idx <= 6) {
      const extraShop = round2(68 + rand() * 35);
      revSaldo = round2(revSaldo - extraShop);
      pushTx({
        Data: makeIso(y, m, 17),
        Time: '15:20:00',
        Conto: 'Revolut',
        Tipo: 'Uscita',
        Descrizione: 'Ordine Marketplace Demo',
        Importo_Lordo: -extraShop,
        Saldo_Dopo: revSaldo,
        Categoria: 'Shopping & Tech',
        Fonte_Categoria: 'Regola',
      });
    }

    // Piccolo picco bar negli ultimi 7 giorni per mostrare alert reali in Demo
    if (isLast) {
      [9, 11, 14].forEach((d) => {
        const barAmt = round2(28 + rand() * 18);
        revSaldo = round2(revSaldo - barAmt);
        pushTx({
          Data: makeIso(y, m, d),
          Time: '21:15:00',
          Conto: 'Revolut',
          Tipo: 'Uscita',
          Descrizione: 'Aperitivo Bistrot Demo',
          Importo_Lordo: -barAmt,
          Saldo_Dopo: revSaldo,
          Categoria: 'Bar & Caffè',
          Fonte_Categoria: 'AI',
          Flag_Verifica: 'AI',
        });
      });

      // Qualche voce demo in revisione
      bbvaSaldo = round2(bbvaSaldo - 250);
      pushTx({
        Data: makeIso(y, m, 8),
        Time: '16:10:00',
        Conto: 'BBVA',
        Tipo: 'Uscita',
        Descrizione: 'Bonifico eseguito — Causale generica',
        Importo_Lordo: -250,
        Saldo_Dopo: bbvaSaldo,
        Categoria: 'Altro',
        Fonte_Categoria: 'Da_Categorizzare',
        Flag_Verifica: 'Verifica',
      });

      revSaldo = round2(revSaldo - 42.5);
      pushTx({
        Data: makeIso(y, m, 12),
        Time: '15:40:00',
        Conto: 'Revolut',
        Tipo: 'Uscita',
        Descrizione: 'Esercente Locale Demo SRL',
        Importo_Lordo: -42.5,
        Saldo_Dopo: revSaldo,
        Categoria: 'Altro',
        Fonte_Categoria: 'AI',
        Flag_Verifica: 'AI',
      });
    }

    // 8. Qualche spesa contanti manuale
    if (idx % 2 === 0 && maxDay >= 9) {
      pushTx({
        Data: makeIso(y, m, 9),
        Time: '13:05:00',
        Conto: 'Contanti',
        Tipo: 'Uscita',
        Descrizione: 'Mercatino rionale',
        Importo_Lordo: -18,
        Categoria: 'Supermercato',
        Fonte_Categoria: 'Manuale',
      });
    }

    // 9. Stipendio mensile BBVA (con 13ª e 14ª simulate in Giu e Dic)
    if (!isLast && maxDay >= 27) {
      const isBonus = (m === 6 || m === 12);
      const salary = isBonus ? round2(2520 + rand() * 80) : round2(1680 + rand() * 65);
      bbvaSaldo = round2(bbvaSaldo + salary);
      pushTx({
        Data: makeIso(y, m, 27),
        Time: '08:00:00',
        Conto: 'BBVA',
        Tipo: 'Entrata',
        Descrizione: 'Accredito stipendio — Azienda Demo S.p.A.',
        Importo_Lordo: salary,
        Saldo_Dopo: bbvaSaldo,
        Categoria: 'Stipendio Base',
        Fonte_Categoria: 'Regola_BBVA',
      });
    }
  });

  // Coppia rimborso esatto auto-verificato (escluso da spese e rimborsi)
  revSaldo = round2(revSaldo - 120.0);
  pushTx({
    Data: '2026-10-08',
    Time: '11:20:00',
    Conto: 'Revolut',
    Tipo: 'Uscita',
    Descrizione: 'Booking.com soggiorno hotel',
    Importo_Lordo: -120.0,
    Saldo_Dopo: revSaldo,
    Categoria: 'Viaggi & Vacanze',
    Fonte_Categoria: 'Regola',
  });
  revSaldo = round2(revSaldo + 120.0);
  pushTx({
    Data: '2026-10-10',
    Time: '15:10:00',
    Conto: 'Revolut',
    Tipo: 'Entrata_Rimborso',
    Descrizione: 'Rimborso su carta Booking.com',
    Importo_Lordo: 120.0,
    Saldo_Dopo: revSaldo,
    Categoria: 'Rimborsi',
    Fonte_Categoria: 'Regola_Revolut',
  });

  // Spesa precedente simile per testare rimborso parziale ambiguo (in attesa di verifica)
  revSaldo = round2(revSaldo - 54.9);
  pushTx({
    Data: '2026-11-12',
    Time: '10:30:00',
    Conto: 'Revolut',
    Tipo: 'Uscita',
    Descrizione: 'Reso ordine online Store Demo',
    Importo_Lordo: -54.9,
    Saldo_Dopo: revSaldo,
    Categoria: 'Shopping & Tech',
    Fonte_Categoria: 'Regola',
  });

  // Rimborso demo parziale su Revolut (da verificare)
  revSaldo = round2(revSaldo + 34.9);
  pushTx({
    Data: '2026-11-18',
    Time: '17:20:00',
    Conto: 'Revolut',
    Tipo: 'Entrata_Rimborso',
    Descrizione: 'Rimborso reso ordine online',
    Importo_Lordo: 34.9,
    Saldo_Dopo: revSaldo,
    Categoria: 'Rimborsi',
    Fonte_Categoria: 'Regola_Revolut',
  });

  // Entrata contanti regalo famiglia
  pushTx({
    Data: '2026-12-06',
    Time: '14:00:00',
    Conto: 'Contanti',
    Tipo: 'Entrata',
    Descrizione: 'Regalo compleanno contanti',
    Importo_Lordo: 100,
    Categoria: 'Extra (13ª / 14ª / Regali)',
    Fonte_Categoria: 'Manuale',
  });

  // Webank (5° silos, terzo conto personale): trasferimenti da BBVA e piccole spese demo
  const wbTransfers = [
    { Data: '2026-11-22', Time: '10:10:00', amount: 450.00, desc: 'Trasferimenti tra conti' },
    { Data: '2026-12-10', Time: '09:40:00', amount: 550.00, desc: 'Giroconto personale' },
  ];
  wbTransfers.forEach((wt) => {
    bbvaSaldo = round2(bbvaSaldo - wt.amount);
    pushTx({
      Data: wt.Data,
      Time: wt.Time,
      Conto: 'BBVA',
      Tipo: 'Giroconto',
      Conto_Destinazione: 'Webank',
      Descrizione: `Bonifico eseguito — ${wt.desc}`,
      Importo_Lordo: -wt.amount,
      Saldo_Dopo: bbvaSaldo,
      Categoria: 'Giroconto Webank',
      Fonte_Categoria: 'Regola_BBVA',
    });
    pushTx({
      Data: wt.Data,
      Time: '14:20:00',
      Conto: 'Webank',
      Tipo: 'Giroconto_In',
      Conto_Destinazione: 'Webank',
      Descrizione: `BON.DA CONTO PERSONALE ${wt.desc.toUpperCase()}`,
      Importo_Lordo: wt.amount,
      Saldo_Dopo: null,
      Categoria: 'Giroconto Webank',
      Fonte_Categoria: 'Regola_Webank',
    });
  });
  pushTx({
    Data: '2026-12-11',
    Time: '16:05:00',
    Conto: 'Webank',
    Tipo: 'Uscita',
    Descrizione: 'Carta servizio demo Webank',
    Importo_Lordo: -12.50,
    Saldo_Dopo: null,
    Categoria: 'Altro',
    Fonte_Categoria: 'Regola_Webank',
  });
  pushTx({
    Data: '2026-12-12',
    Time: '18:30:00',
    Conto: 'Webank',
    Tipo: 'Uscita',
    Descrizione: 'Libreria demo Webank',
    Importo_Lordo: -18.00,
    Saldo_Dopo: null,
    Categoria: 'Shopping & Tech',
    Fonte_Categoria: 'Regola_Webank',
  });

  return {
    transactions: txs,
    config: {
      pac_capitale_iniziale: '0',
      contanti_iniziali: '0',
      webank_iniziale: '0',
      override_saldo_bbva: '',
      override_saldo_webank: '',
      override_saldo_revolut: '',
      pac_mensile_prospetto: '200',
      stipendio_prospetto: '',
      pac_rendimento_attuale_pct: '6.4',
      pac_rendimento_atteso_pct: '0',
      pac_usa_rendimento_attuale: 'false',
      rimborsi_links: '[]',
      categorie_out_config: '',
      ultimo_sync: '2026-12-14T20:15:00.000Z',
      categorie_custom: '[]',
      proposte_categorie_ai: JSON.stringify([
        {
          id: 'PROP_DEMO_1',
          nome: 'Animali Domestici',
          motivo: 'Esempio di proposta AI: se hai spese ricorrenti per animali puoi approvarla.',
          esempi: ['Esercente Locale Demo SRL'],
          txHashes: [],
        },
      ]),
      stime_scartate: '[]',
      ai_token_usage: JSON.stringify({
        total: 4280,
        input: 3120,
        output: 1160,
        bySource: { categorizzazione: 2450, chat: 620, report: 1210 },
        calls: 5,
        updatedAt: '2026-12-14T20:16:00.000Z',
      }),
      ultimo_sync_stats: JSON.stringify({
        filesProcessed: 2,
        fileNames: ['demo_bbva.xlsx', 'demo_revolut.csv'],
        imported: 24,
        duplicatesSkipped: 142,
        cancelledSkipped: 1,
        categorizedByRules: 18,
        categorizedByAI: 4,
        pendingAI: 1,
        reportGenerated: true,
        warnings: [],
      }),
    },
    futureExpenses: [
      {
        id: 'SF_DEMO_1',
        titolo: 'Assicurazione auto',
        importo: 620,
        dataPrevista: '2027-03-15',
        ricorrenza: 'annuale',
        note: 'Rinnovo annuale RC + furto/incendio',
        attiva: true,
        origine: 'Manuale',
        stato: 'Confermata',
        patternMatch: '',
        contoPrevisto: 'BBVA',
      },
      {
        id: 'SF_DEMO_2',
        titolo: 'Tagliando e revisione',
        importo: 340,
        dataPrevista: '2027-05-10',
        ricorrenza: 'singola',
        note: 'Manutenzione programmata',
        attiva: true,
        origine: 'Manuale',
        stato: 'Confermata',
        patternMatch: '',
        contoPrevisto: 'Revolut',
      },
      {
        id: 'SF_DEMO_3',
        titolo: 'Viaggio estivo',
        importo: 950,
        dataPrevista: '2027-08-05',
        ricorrenza: 'singola',
        note: 'Quota personale stimata voli e alloggio',
        attiva: true,
        origine: 'Manuale',
        stato: 'Confermata',
        patternMatch: '',
        contoPrevisto: 'Revolut',
      },
    ],
    reports: [
      {
        id: 'REPM_DEMO_1',
        tipoReport: 'mensile',
        dataGenerazione: '2026-12-01 09:00:00',
        periodoDa: '2026-11-01',
        periodoA: '2026-11-30',
        riepilogo: 'Novembre equilibrato: entrate ordinarie regolari, Casa stabile (affitto + utenze) e versamenti PAC costanti. Negli ultimi 6 mesi si nota una crescita su Ristoranti & Delivery compensata dal calo su Shopping & Tech.',
        consigli: [
          'Fissa un tetto mensile su Ristoranti & Delivery per riportare la categoria verso la media del primo semestre.',
          'Mantieni l’ottimo trend di riduzione degli acquisti su Shopping & Tech.',
          'Verifica le stime ricorrenti nella scheda Cash & Future per confermare affitto e bollette.',
        ],
        alertAi: [
          'Ristoranti & Delivery in aumento negli ultimi 6 mesi.',
          'Shopping & Tech in calo costante rispetto al semestre precedente.',
        ],
      },
      {
        id: 'REP_DEMO_3',
        tipoReport: 'settimanale',
        dataGenerazione: '2026-12-14 20:16:00',
        periodoDa: '2026-12-08',
        periodoA: '2026-12-14',
        riepilogo: 'Settimana in leggera accelerazione sulle uscite serali (Bar & Caffè sopra media), mentre i versamenti PAC da 50€ procedono con regolarità. La liquidità resta ampia e il savings rate medio rimane solido.',
        consigli: [
          'Rientra nelle uscite aperitivi/colazioni fuori per riallineare Bar & Caffè alla media mobile.',
          'Verifica il bonifico generico da 250€ in Revisione così da mantenere pulito il calcolo del budget.',
          'Mantieni l’accantonamento settimanale PAC e accantona parte della 13ª per l’assicurazione di marzo.',
        ],
        alertAi: [
          'Bar & Caffè sopra media negli ultimi 7 giorni.',
          '1 movimento da verificare manualmente nella sezione Revisione.',
        ],
      },
      {
        id: 'REP_DEMO_2',
        tipoReport: 'settimanale',
        dataGenerazione: '2026-12-07 20:12:00',
        periodoDa: '2026-12-01',
        periodoA: '2026-12-07',
        riepilogo: 'Inizio dicembre ordinato: spese quotidiane sotto controllo e ricarica del conto cointestato allineata al piano mensile. Il saldo contanti è aumentato grazie al regalo registrato manualmente.',
        consigli: [
          'Evita acquisti impulsivi online prima delle festività fissando un tetto settimanale.',
          'Usa parte dei contanti per le piccole spese giornaliere invece di nuovi prelievi.',
        ],
        alertAi: [],
      },
      {
        id: 'REP_DEMO_1',
        tipoReport: 'settimanale',
        dataGenerazione: '2026-11-30 20:08:00',
        periodoDa: '2026-11-24',
        periodoA: '2026-11-30',
        riepilogo: 'Chiusura di novembre positiva grazie allo stipendio regolare e al rimborso online di 34,90€. Nessuno sforamento rilevante sulle principali categorie di spesa.',
        consigli: [
          'Ottima costanza sul PAC settimanale: capitale versato in crescita lineare.',
          'Controlla il rinnovo annuale dell’assicurazione previsto in primavera.',
        ],
        alertAi: [],
      },
    ],
    rules: [
      { id: 'R_D1', pattern: 'supermercato verde', categoria: 'Supermercato', origine: 'Default' },
      { id: 'R_D1B', pattern: 'bottega alimentari', categoria: 'Alimentari & Botteghe', origine: 'Default' },
      { id: 'R_D2', pattern: 'caffè', categoria: 'Bar & Caffè', origine: 'Default' },
      { id: 'R_D2B', pattern: 'trattoria|bistrot|osteria', categoria: 'Ristoranti & Delivery', origine: 'Default' },
      { id: 'R_D3', pattern: 'fornitore energia|canone locazione|affitto', categoria: 'Casa', origine: 'Default' },
      { id: 'R_D4', pattern: 'carburante', categoria: 'Carburante', origine: 'Default' },
      { id: 'R_D4B', pattern: 'trasporti urbani', categoria: 'Trasporti Pubblici', origine: 'Default' },
      { id: 'R_D5', pattern: 'fiorist|regalo', categoria: 'Regali', origine: 'Default' },
    ],
  };
}
