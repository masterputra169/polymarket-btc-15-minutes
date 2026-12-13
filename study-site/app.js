import { renderMarkdown } from './markdown.js';
import {
  drawEquityChart,
  drawMetricBars,
  drawTierCurve,
  drawPhaseThetaChart,
  drawEvolutionChart,
  drawCalibrationCurve,
  drawConfidenceBuckets,
  drawPhaseResponseCurve,
  drawFeatureImportanceBars,
  drawTapeCoverageChart,
  drawStage2WindowBars,
  drawMonteCarloFanChart,
  drawMonteCarloHistogram,
} from './charts.js';
import { runMonteCarloScenario } from './mc-engine.js';

const VALID_ASSETS = ['BTC', 'ETH', 'SOL'];
const ASSET_STORAGE_KEY = 'poly15_study_asset';

function normalizeAsset(raw) {
  const up = String(raw || '').trim().toUpperCase();
  return VALID_ASSETS.includes(up) ? up : 'BTC';
}

function assetSuffix(asset) {
  return asset === 'ETH' ? '-eth' : asset === 'SOL' ? '-sol' : '';
}

function getInitialAsset() {
  try {
    const q = new URLSearchParams(location.search).get('market');
    if (q) {
      const n = normalizeAsset(q);
      localStorage.setItem(ASSET_STORAGE_KEY, n);
      return n;
    }
    const saved = localStorage.getItem(ASSET_STORAGE_KEY);
    if (saved) return normalizeAsset(saved);
  } catch { /* ignore storage restrictions */ }
  return 'BTC';
}

let loadSeq = 0;

const state = {
  activeAsset: getInitialAsset(),
  selectedArchiveId: 'active',
  site: null,
  models: null,
  studies: null,
  updates: null,
  stage2: null,
  mc: null,
  activeTab: 'overview',
  mcScenarioId: 'live_bayesian_adaptive',
  mcHorizon: 5000,
  mcCustomScenario: null,
  mcBankrollEdited: false,
  metricKey: 'accuracy',
  selectedModelId: null,
  featMode: 'xgbSplits',
  featStatus: 'ALL',
  featGroup: 'ALL',
  featQuery: '',
  presetSlice: 'fullOos',
  showLegacyModels: false,
  selectedReportId: null,
  studyQuery: '',
  studyTag: 'ALL',
  updateQuery: '',
  updateTag: 'ALL',
};

const h = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

const fmtPct = (v, mult100 = true) => (typeof v === 'number' && Number.isFinite(v) ? `${(mult100 ? v * 100 : v).toFixed(2)}%` : '—');
const fmtNum = (v, d = 4) => (typeof v === 'number' && Number.isFinite(v) ? v.toFixed(d) : '—');
const fmtUsd = (v, signed = false) => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return '—';
  const sign = signed ? (v > 0 ? '+' : v < 0 ? '-' : '') : (v < 0 ? '-' : '');
  return `${sign}$${Math.abs(v).toFixed(2)}`;
};
const fmtTime = (ms) => {
  if (!ms) return '—';
  try {
    return new Date(ms).toLocaleString('en-GB', { timeZone: 'Asia/Jakarta', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' }) + ' WIB';
  } catch { return String(ms); }
};

function makeTable(headers, rows) {
  const table = h('table');
  const thead = h('thead');
  const hr = h('tr');
  for (const col of headers) hr.appendChild(h('th', null, col));
  thead.appendChild(hr);
  table.appendChild(thead);
  const tbody = h('tbody');
  for (const row of rows) {
    const tr = h('tr');
    for (const cell of row) {
      if (cell instanceof Node) {
        const td = h('td');
        td.appendChild(cell);
        tr.appendChild(td);
      } else if (cell && typeof cell === 'object' && 'text' in cell) {
        tr.appendChild(h('td', cell.cls || null, cell.text));
      } else {
        tr.appendChild(h('td', null, cell == null ? '—' : String(cell)));
      }
    }
    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  return table;
}

function setTab(tabName) {
  const valid = ['overview', 'montecarlo', 'models', 'stage2', 'studies', 'updates'];
  state.activeTab = valid.includes(tabName) ? tabName : 'overview';
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.classList.toggle('is-active', btn.dataset.tab === state.activeTab);
  });
  document.querySelectorAll('.view').forEach((sec) => {
    sec.classList.toggle('is-hidden', sec.dataset.view !== state.activeTab);
  });
  if (location.hash.replace('#', '') !== state.activeTab) {
    history.replaceState(null, '', `#${state.activeTab}`);
  }
}

function setAsset(nextAsset) {
  const target = normalizeAsset(nextAsset);
  try { localStorage.setItem(ASSET_STORAGE_KEY, target); } catch { /* ignore */ }
  try {
    const u = new URL(location.href);
    if (target === 'BTC') u.searchParams.delete('market');
    else u.searchParams.set('market', target);
    history.replaceState(null, '', u.pathname + u.search + u.hash);
  } catch { /* ignore */ }
  if (state.activeAsset === target && state.site) return;
  state.activeAsset = target;
  state.selectedArchiveId = 'active';
  state.selectedModelId = null;
  state.mcCustomScenario = null;
  state.mcBankrollEdited = false;
  state.showLegacyModels = false;
  syncAssetSwitcherUi();
  loadAll();
}

function syncAssetSwitcherUi() {
  document.querySelectorAll('#asset-switcher .seg').forEach((btn) => {
    const active = btn.dataset.asset === state.activeAsset;
    btn.classList.toggle('is-active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function renderHeader() {
  const { site } = state;
  if (!site) return;
  syncAssetSwitcherUi();
  document.getElementById('hdr-meta').textContent =
    `${state.activeAsset} 15m · commit ${site.git?.sha || '—'} · updated ${fmtTime(site.generatedAt)}`;
  const modePill = document.getElementById('pill-mode');
  modePill.textContent = site.botMode || 'PAPER';
  modePill.className = `pill ${site.botMode === 'LIVE' ? 'badge--emerald' : 'badge--amber'}`;
  document.getElementById('pill-model').textContent = site.activeModelId || 'no model';
  const termLink = document.getElementById('link-terminal');
  if (termLink) {
    termLink.href = state.activeAsset === 'BTC'
      ? 'https://poly15.dollarkilat.xyz/'
      : `https://poly15.dollarkilat.xyz/?market=${state.activeAsset}`;
  }
  document.getElementById('footer-build').textContent =
    `Build: ${site.generatedAt} · ${state.activeAsset} 15m · Git ${site.git?.branch || 'main'}@${site.git?.sha || '?'} · Models ${site.counts?.models ?? 0} · Studies ${site.counts?.studies ?? 0}`;
}

function renderAssetStrip(assets) {
  const wrap = document.getElementById('multi-asset-strip');
  if (!wrap) return;
  wrap.replaceChildren();
  if (!Array.isArray(assets) || assets.length === 0) return;

  for (const a of assets) {
    const isAct = a.code === state.activeAsset;
    const btn = h('button', `asset-card ${isAct ? 'is-active' : ''}`);
    const top = h('div', 'asset-card__top');
    top.appendChild(h('span', isAct ? 'c-cyan' : null, `${a.code} 15m`));
    const rec = a.winRatePct != null ? `${a.wins}W–${a.losses}L (${a.winRatePct}%)` : `${a.totalTrades || 0} tr`;
    top.appendChild(h('span', (a.netPnl ?? 0) >= 0 ? 'c-pos' : 'c-neg', rec));
    btn.appendChild(top);
    const valCls = (a.netPnl ?? 0) >= 0 ? 'c-pos' : 'c-neg';
    btn.appendChild(h('div', `asset-card__val ${valCls}`, `${fmtUsd(a.bankroll)} (${fmtUsd(a.netPnl, true)})`));
    const mlTxt = a.ensembleAcc != null ? `ML ${(a.ensembleAcc * 100).toFixed(1)}% · Skill ${a.brierSkillVsMarket >= 0 ? '+' : ''}${(a.brierSkillVsMarket * 100).toFixed(1)}%` : (a.activeModelId || 'no model');
    const ptbTxt = a.ptbExactPct != null ? ` · PTB ${a.ptbExactPct}%` : '';
    btn.appendChild(h('div', 'asset-card__sub', `${mlTxt}${ptbTxt}`));
    btn.addEventListener('click', () => setAsset(a.code));
    wrap.appendChild(btn);
  }
}

function renderOverview() {
  const { site } = state;
  const ev = site.eval;
  const am = site.activeModelSummary;
  renderAssetStrip(site.assets);

  const archives = Array.isArray(ev.archives) ? ev.archives : [];
  const selectedArch = state.selectedArchiveId !== 'active'
    ? (archives.find((a) => a.id === state.selectedArchiveId) ?? null)
    : null;
  if (state.selectedArchiveId !== 'active' && !selectedArch) {
    state.selectedArchiveId = 'active';
  }
  const view = selectedArch || ev;
  const isArchiveView = Boolean(selectedArch);

  // Interactive Dataset / Strategy Epoch Switcher
  const swBar = document.getElementById('archive-switcher-bar');
  swBar?.replaceChildren();
  if (archives.length > 0 && swBar) {
    const wrap = h('div', 'card');
    wrap.style.cssText = 'padding:10px 14px;margin-bottom:14px;display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;';
    const left = h('div');
    left.style.cssText = 'display:flex;align-items:center;gap:8px;flex-wrap:wrap;flex:1;min-width:220px;';
    const lbl = h('span', 'mono-dim', 'STRATEGY DATASET');
    lbl.style.cssText = 'font-size:11px;letter-spacing:0.06em;text-transform:uppercase;';
    const sel = document.createElement('select');
    sel.setAttribute('aria-label', 'Strategy dataset selector');
    sel.style.cssText = 'flex:1;min-width:220px;max-width:520px;padding:6px 10px;border-radius:6px;background:rgba(15,23,42,0.85);color:#e2e8f0;border:1px solid rgba(148,163,184,0.28);font-size:12px;';
    const optActive = document.createElement('option');
    optActive.value = 'active';
    optActive.textContent = `Active Session (${ev.totalTrades ?? 0} tr${ev.winRatePct != null ? ` · ${ev.winRatePct}% WR · ${fmtUsd(ev.netPnl, true)}` : ' · Fresh $100 Start'})`;
    sel.appendChild(optActive);
    for (const a of archives) {
      const opt = document.createElement('option');
      opt.value = a.id;
      opt.textContent = `Archive: ${a.label} (${a.totalTrades ?? 0} tr${a.winRatePct != null ? ` · ${a.winRatePct}% WR` : ''} · ${fmtUsd(a.netPnl, true)})`;
      sel.appendChild(opt);
    }
    sel.value = isArchiveView ? selectedArch.id : 'active';
    sel.addEventListener('change', (e) => {
      state.selectedArchiveId = e.target.value || 'active';
      renderOverview();
    });
    left.appendChild(lbl);
    left.appendChild(sel);
    wrap.appendChild(left);

    if (isArchiveView) {
      const backBtn = h('button', 'btn btn--small', '← Back to Active Session');
      backBtn.type = 'button';
      backBtn.addEventListener('click', () => {
        state.selectedArchiveId = 'active';
        renderOverview();
      });
      wrap.appendChild(backBtn);
      if (selectedArch.note || selectedArch.modelId) {
        const noteLine = h('div', 'mono-dim');
        noteLine.style.cssText = 'width:100%;font-size:11px;padding-top:4px;border-top:1px solid rgba(148,163,184,0.14);';
        noteLine.textContent = [
          selectedArch.modelId ? `Model ${selectedArch.modelId}` : null,
          selectedArch.startBankroll != null && selectedArch.endBankroll != null
            ? `Bankroll ${fmtUsd(selectedArch.startBankroll)} → ${fmtUsd(selectedArch.endBankroll)}`
            : null,
          selectedArch.note || null,
        ].filter(Boolean).join(' · ');
        wrap.appendChild(noteLine);
      }
    }
    swBar.appendChild(wrap);
  }

  const equityTitle = document.getElementById('equity-title');
  if (equityTitle) {
    equityTitle.textContent = isArchiveView
      ? `${state.activeAsset} 15m · Archive: ${selectedArch.label} — Equity & PnL Curve`
      : `${state.activeAsset} 15m · $100 Fresh Evaluation — Equity & PnL Curve`;
  }
  const eqBadge = document.getElementById('equity-badge');
  if (eqBadge) {
    eqBadge.textContent = isArchiveView ? 'ARCHIVE' : 'LIVE SYNC';
    eqBadge.className = isArchiveView ? 'badge badge--cyan' : 'badge badge--emerald';
  }
  const bdSub = document.getElementById('breakdown-sub');
  if (bdSub) bdSub.textContent = `Settled trades win rate & PnL split (CLOB V2 taker fee ${ev.takerFeeRate ?? 0.05}·p·(1−p))`;

  const kpiWrap = document.getElementById('overview-kpis');
  kpiWrap?.replaceChildren();
  const retUsd = (view.bankroll ?? 100) - (view.startBankroll ?? 100);
  const retPct = view.startBankroll ? (retUsd / view.startBankroll) * 100 : 0;

  const cards = [
    {
      k: isArchiveView ? 'Archived Final Capital' : 'Fresh Eval Capital',
      v: fmtUsd(view.bankroll),
      cls: retUsd >= 0 ? 'c-pos' : 'c-neg',
      hint: `Start ${fmtUsd(view.startBankroll)} · Net ${fmtUsd(retUsd, true)} (${retPct >= 0 ? '+' : ''}${retPct.toFixed(2)}%)`,
    },
    {
      k: isArchiveView ? 'Archive Record & Margin' : 'Eval Record & Margin',
      v: view.winRatePct != null ? `${view.wins}W–${view.losses}L (${view.winRatePct}%)` : '0W–0L',
      cls: (view.marginVsBreakevenPp ?? 0) >= 0 ? 'c-pos' : 'c-neg',
      hint: view.breakevenWrPct != null ? `BE ${view.breakevenWrPct}% · Margin ${(view.marginVsBreakevenPp >= 0 ? '+' : '') + view.marginVsBreakevenPp}pp` : 'Awaiting first settled trades',
    },
    {
      k: 'Active ML Model',
      v: am ? `${fmtPct(am.ensembleAcc)} Acc` : '—',
      cls: 'c-cyan',
      hint: am ? `${am.id} · AUC ${fmtNum(am.ensembleAuc)} · Skill ${fmtPct(am.brierSkillVsMarket)}` : '—',
    },
    {
      k: 'Risk & Execution',
      v: view.profitFactor != null ? `PF ${view.profitFactor}` : '—',
      cls: (view.profitFactor ?? 0) >= 1 ? 'c-pos' : 'c-neg',
      hint: `Max DD ${fmtUsd(view.maxDrawdownUsd)} · Avg ${view.avgEntryCents != null ? view.avgEntryCents + '¢' : '—'} · PTB Exact ${ev.ptbHealth ? ev.ptbHealth.exactPct + '%' : '—'}`,
    },
  ];
  for (const c of cards) {
    const box = h('div', 'kpi');
    box.appendChild(h('div', 'kpi__label', c.k));
    box.appendChild(h('div', `kpi__val ${c.cls}`, c.v));
    box.appendChild(h('div', 'kpi__hint', c.hint));
    kpiWrap.appendChild(box);
  }

  drawEquityChart(document.getElementById('chart-equity'), view.equityCurve);
  document.getElementById('equity-sub').textContent = isArchiveView
    ? `${view.totalTrades} archived trade(s) · peak ${fmtUsd(view.peakBankroll)}${selectedArch.createdAt ? ` · archived ${fmtTime(Date.parse(selectedArch.createdAt))}` : ''}`
    : (ev.hasLiveData
      ? `${ev.totalTrades} trade(s) in current window · peak ${fmtUsd(ev.peakBankroll)}${ev.evalWindowStart ? ` · since ${ev.evalWindowStart}` : ''}`
      : 'Local static preview (no VPS bot/data attached — synced live when published on VPS)');

  const amp = document.getElementById('active-model-panel');
  amp?.replaceChildren();
  if (am) {
    const grid = h('div', 'stat-pair-grid');
    const pairs = [
      ['Model ID', am.id],
      ['Pipeline', `v${am.featurePipeline} · ${am.rows ? am.rows.toLocaleString() + ' mkts' : '—'}`],
      ['Ensemble Acc', fmtPct(am.ensembleAcc)],
      ['Ensemble AUC', fmtNum(am.ensembleAuc)],
      ['Brier / ECE', `${fmtNum(am.ensembleBrier)} / ${fmtNum(am.calibrationEce)}`],
      ['Skill vs Mkt', fmtPct(am.brierSkillVsMarket)],
      ['Pruned Feats', am.prunedCount != null ? `${am.prunedCount} pruned` : '0 pruned'],
      ['Calibration', am.hasPhaseCalibration ? '4-Phase Power-θ' : 'Global Platt'],
    ];
    for (const [k, v] of pairs) {
      const m = h('div', 'stat-mini');
      m.appendChild(h('div', 'stat-mini__k', k));
      m.appendChild(h('div', 'stat-mini__v', v));
      grid.appendChild(m);
    }
    amp.appendChild(grid);
    if (am.hybridOverlay?.activeMatch) {
      const ov = am.hybridOverlay;
      amp.appendChild(h('p', 'mono-dim',
        `Hybrid Residual v4 LIVE: ${ov.id} (${ov.numTrees} depth-2 trees · Val Acc ${ov.valAcc != null ? (ov.valAcc * 100).toFixed(2) + '%' : '—'} · Val ECE ${fmtNum(ov.valEce)})`));
    }
    if (am.profileLabel) amp.appendChild(h('p', 'mono-dim', `Live Profile: ${am.profileLabel}`));
  }

  // Breakdown
  const bd = document.getElementById('eval-breakdown');
  bd?.replaceChildren();
  const bdRows = [];
  const pushMap = (groupName, map) => {
    for (const [k, v] of Object.entries(map || {})) {
      const wr = v.trades > 0 ? ((v.wins / v.trades) * 100).toFixed(1) + '%' : '—';
      bdRows.push([groupName, k, `${v.wins}W–${v.losses}L (${v.trades})`, wr, { text: fmtUsd(v.pnl, true), cls: v.pnl >= 0 ? 'c-pos' : 'c-neg' }]);
    }
  };
  pushMap('Phase', view.byPhase);
  pushMap('Side', view.bySide);
  pushMap('Model', view.byModel);
  if (bdRows.length) bd.appendChild(makeTable(['Group', 'Bucket', 'Record', 'WR', 'PnL'], bdRows));
  else bd.appendChild(h('div', 'empty-state', 'Breakdown populates automatically once trades settle.'));

  // PTB & Strategy Archives
  const ha = document.getElementById('health-archive-panel');
  ha?.replaceChildren();
  const haGrid = h('div', 'stat-pair-grid');
  if (ev.ptbHealth) {
    const s1 = h('div', 'stat-mini');
    s1.appendChild(h('div', 'stat-mini__k', 'PTB TWAP Exact'));
    s1.appendChild(h('div', 'stat-mini__v c-pos', `${ev.ptbHealth.exactPct}%`));
    haGrid.appendChild(s1);
  }
  const cf = h('div', 'stat-mini');
  cf.appendChild(h('div', 'stat-mini__k', 'Cross-Feed Telemetry'));
  cf.appendChild(h('div', 'stat-mini__v', ev.crossFeed?.trackedTrades > 0 ? `${ev.crossFeed.trackedTrades} tr` : 'Ready'));
  haGrid.appendChild(cf);

  const ac = h('div', 'stat-mini');
  ac.appendChild(h('div', 'stat-mini__k', 'Saved Epochs'));
  ac.appendChild(h('div', 'stat-mini__v c-cyan', `${archives.length} archive${archives.length === 1 ? '' : 's'}`));
  haGrid.appendChild(ac);
  ha.appendChild(haGrid);

  if (archives.length > 0) {
    const archRows = archives.map((a) => {
      const activeThis = isArchiveView && selectedArch.id === a.id;
      const btn = h('button', `btn btn--small ${activeThis ? 'btn--primary' : ''}`, activeThis ? 'Viewing' : 'Inspect');
      btn.type = 'button';
      btn.addEventListener('click', () => {
        state.selectedArchiveId = activeThis ? 'active' : a.id;
        renderOverview();
      });
      return [
        a.label,
        `${a.wins ?? 0}W–${a.losses ?? 0}L (${a.winRatePct != null ? a.winRatePct + '%' : '—'})`,
        a.profitFactor != null ? `PF ${a.profitFactor}` : '—',
        { text: fmtUsd(a.netPnl, true), cls: (a.netPnl ?? 0) >= 0 ? 'c-pos' : 'c-neg' },
        fmtUsd(a.endBankroll),
        btn,
      ];
    });
    const tblWrap = h('div', 'table-wrap');
    tblWrap.style.marginTop = '10px';
    tblWrap.appendChild(makeTable(['Strategy Epoch', 'Record (WR)', 'PF', 'Net PnL', 'End', ''], archRows));
    ha.appendChild(tblWrap);
  }

  // Recent trades
  const rtt = document.getElementById('recent-trades-table');
  rtt?.replaceChildren();
  const shownTrades = Array.isArray(view.recentTrades) ? view.recentTrades : [];
  document.getElementById('trades-count').textContent = `${shownTrades.length} shown${isArchiveView ? ' (archive)' : ''}`;
  if (shownTrades.length === 0) {
    rtt.appendChild(h('div', 'empty-state', isArchiveView ? 'No individual trade rows stored in this archive.' : 'No settled trades in the current dataset yet.'));
  } else {
    const rows = shownTrades.map((t) => {
      const slugLink = t.slug ? h('a', null, t.slug.replace(/^(btc|eth|sol)-updown-15m-/i, (_, a) => `${a.toLowerCase()}-15m-`)) : h('span', null, '—');
      if (t.slug) { slugLink.href = `https://polymarket.com/event/${t.slug}`; slugLink.target = '_blank'; slugLink.rel = 'noopener noreferrer'; }
      return [
        fmtTime(t.exitedAt ?? t.ts),
        slugLink,
        t.side || '—',
        t.phase || '—',
        t.tokenPrice != null ? `${(t.tokenPrice * 100).toFixed(1)}¢` : '—',
        t.mlConfidence != null ? `${(t.mlConfidence * 100).toFixed(0)}%` : '—',
        t.bestEdge != null ? `${(t.bestEdge * 100).toFixed(1)}%` : '—',
        t.liveBasisUsd != null ? fmtUsd(t.liveBasisUsd, true) : '—',
        t.modelId || '—',
        { text: t.outcome || '—', cls: t.outcome === 'WIN' ? 'c-pos' : t.outcome === 'LOSS' ? 'c-neg' : '' },
        { text: fmtUsd(t.pnl, true), cls: (t.pnl ?? 0) >= 0 ? 'c-pos' : 'c-neg' },
      ];
    });
    rtt.appendChild(makeTable(['Settled (WIB)', 'Market', 'Side', 'Phase', 'Entry', 'ML Conf', 'Edge', 'Basis', 'Model', 'Result', 'PnL'], rows));
  }

  // Current status from UPDATES.md
  document.getElementById('status-updated-at').textContent = site.currentStatus?.lastUpdated ? `Snapshot: ${site.currentStatus.lastUpdated}` : '';
  const cst = document.getElementById('current-status-table');
  cst?.replaceChildren();
  const sRows = (site.currentStatus?.rows || []).map((r) => [r.area, r.state.replace(/`/g, '').replace(/\*\*/g, '')]);
  cst.appendChild(makeTable(['Area', 'Current State'], sRows));

  renderOverviewMcCard();
  renderEdgeProofCard();
  renderQuantStackSection();
}

function renderEdgeProofCard() {
  const body = document.getElementById('edge-proof-body');
  const sub = document.getElementById('edge-proof-sub');
  const badge = document.getElementById('edge-proof-badge');
  if (!body) return;
  body.replaceChildren();

  const ep = state.site?.edgeProof;
  if (!ep?.available) {
    if (badge) { badge.textContent = 'COLLECTING'; badge.className = 'badge badge--amber'; }
    body.appendChild(h('div', 'empty-state', '6-Check Edge Proof populates automatically once ≥6 settled trades are recorded.'));
    return;
  }

  if (badge) {
    badge.textContent = `${ep.checksPassed}/${ep.checksTotal} PASS`;
    badge.className = `badge ${ep.checksPassed >= 5 ? 'badge--emerald' : ep.checksPassed >= 3 ? 'badge--cyan' : 'badge--amber'}`;
  }
  if (sub) {
    sub.textContent =
      `Live audit on ${ep.nTrades} trades (${ep.wrPct}% WR · Net ${fmtUsd(ep.netPnlUsd, true)}) — separates real statistical edge from luck & overfitting`;
  }

  const grid = h('div', 'stat-pair-grid');
  const sh = ep.shuffle || {};
  const hs = ep.halfSplit || {};
  const br = ep.breakIt || {};
  const pills = [
    ['t-stat (Signal / Noise)', `t = ${ep.tStat} (p=${ep.oneSidedPVal})`, ep.tStat >= 2 ? 'c-pos' : ep.tStat >= 1.25 ? 'c-cyan' : 'c-warn'],
    ['Market-Null Shuffle', `p = ${sh.pVal} (${sh.beatCount}/${sh.trials})`, sh.pVal < 0.05 ? 'c-pos' : 'c-warn'],
    ['Half-Split (H1 vs H2)', `${fmtUsd(hs.first?.netPnl, true)} / ${fmtUsd(hs.second?.netPnl, true)}`, hs.bothPositive ? 'c-pos' : 'c-warn'],
    ['Break-It (Drop Top 3 / 5%)', `${fmtUsd(br.drop3?.netPnl, true)} / ${fmtUsd(br.drop5Pct?.netPnl, true)}`, (br.drop5Pct?.netPnl ?? -1) > 0 ? 'c-pos' : 'c-warn'],
  ];
  for (const [k, v, cls] of pills) {
    const m = h('div', 'stat-mini');
    m.appendChild(h('div', 'stat-mini__k', k));
    m.appendChild(h('div', `stat-mini__v ${cls}`, v));
    grid.appendChild(m);
  }
  body.appendChild(grid);

  const tableWrap = h('div', 'table-wrap');
  tableWrap.style.marginTop = '12px';
  const rows = (ep.checks || []).map((c) => {
    const cls = c.status === 'PASS' ? 'badge--emerald' : c.status === 'WARN' ? 'badge--amber' : 'badge--rose';
    return [
      c.name,
      h('span', `badge ${cls}`, c.status),
      { text: c.metric, cls: 'mono' },
      c.detail,
    ];
  });
  tableWrap.appendChild(makeTable(['Edge Check', 'Status', 'Key Metric', 'Audit Evidence'], rows));
  body.appendChild(tableWrap);
}

function renderQuantStackSection() {
  const qs = state.site?.quantStack;
  const qTable = document.getElementById('quant-stack-table');
  const cTable = document.getElementById('commit-breakdown-table');
  const sub = document.getElementById('quant-stack-sub');
  if (!qTable || !cTable || !qs) return;
  qTable.replaceChildren();
  cTable.replaceChildren();

  const j = qs.jevV5 || {};
  const oc = qs.onlineCalibration || {};
  const ml = qs.metaLabeler || {};
  if (sub) {
    sub.textContent =
      `JEV v5: ${j.windows ?? 0}/${j.target ?? 150} win (skill ${j.skillPct != null ? (j.skillPct >= 0 ? '+' : '') + j.skillPct + '%' : '—'}, dir ${j.dirAccPct != null ? j.dirAccPct + '%' : '—'}) · ` +
      `OnlineCal: ${oc.windows ?? 0}w · Meta-Labeler: ${ml.trades ?? 0}/${ml.target ?? 100}t`;
  }

  const engineRows = (qs.engines || []).map((e) => {
    const badge = h('span', `badge ${e.status === 'ACTIVE' ? 'badge--emerald' : 'badge--amber'}`, e.status);
    return [e.name, badge, e.detail];
  });
  qTable.appendChild(makeTable(['Quant Module', 'Mode', 'Live Telemetry / Coverage'], engineRows));

  const cRows = (qs.commitBreakdown || []).map((c) => [
    { text: c.commit, cls: 'mono' },
    c.trades,
    `${c.wins}W–${c.losses}L`,
    { text: `${c.winRatePct}%`, cls: c.winRatePct >= 65 ? 'c-pos' : 'c-neg' },
    { text: fmtUsd(c.pnlUsd, true), cls: c.pnlUsd >= 0 ? 'c-pos' : 'c-neg' },
  ]);
  if (cRows.length > 0) {
    cTable.appendChild(makeTable(['Git Commit', 'Trades', 'Record', 'Win Rate', 'Net PnL'], cRows));
  } else {
    cTable.appendChild(h('div', 'empty-state', 'No settled trades recorded yet.'));
  }
}

function renderOverviewMcCard() {
  const body = document.getElementById('overview-mc-body');
  const sub = document.getElementById('overview-mc-sub');
  const titleEl = document.getElementById('overview-mc-title');
  const openBtn = document.getElementById('btn-open-mc');
  const tabBtn = document.getElementById('tab-btn-mc');
  if (!body) return;
  body.replaceChildren();

  const summary = state.site?.monteCarloSummary;
  const nPaths = summary?.nPaths || 1_000_000;
  const shortLabel = nPaths >= 1_000_000
    ? `${(nPaths / 1_000_000).toFixed(nPaths % 1_000_000 === 0 ? 0 : 1)}M`
    : `${Math.round(nPaths / 1000)}k`;
  if (titleEl) titleEl.textContent = `Adaptive Monte Carlo (${nPaths.toLocaleString()} Trials · Live Sync)`;
  if (openBtn) openBtn.textContent = `Open Monte Carlo ${shortLabel} Lab →`;
  if (tabBtn) tabBtn.textContent = `Monte Carlo ${shortLabel}`;

  if (!summary?.available) {
    if (sub) sub.textContent = `Awaiting settled live bot trades before running ${nPaths.toLocaleString()}-trial adaptive projection.`;
    body.appendChild(h('div', 'empty-state', `Adaptive Monte Carlo ${nPaths.toLocaleString()} trials populates automatically as soon as settled trades are recorded.`));
    return;
  }

  const st = summary.stats || {};
  if (sub) {
    sub.textContent =
      `Calibrated on ${st.nTrades} live settled trades (${st.wins}W–${st.losses}L · Empirical WR ${st.empiricalWrPct}% · Bayesian Post. WR ${st.bayesianWrPct}% · Start ${fmtUsd(summary.currentBankroll)})`;
  }

  const grid = h('div', 'stat-pair-grid');
  const snaps = summary.snapshots || {};
  const cards = [
    ['Bayesian Post. WR', `${st.bayesianWrPct}% (CI ${st.wrCiLoPct}–${st.wrCiHiPct}%)`, 'c-cyan'],
    ['Live EV / Half-Kelly', `${fmtUsd(st.evPerTradeUsd, true)}/tr · ${st.halfKellyPct}%`, (st.evPerTradeUsd ?? 0) >= 0 ? 'c-pos' : 'c-neg'],
  ];
  for (const hz of [1000, 5000, 10000]) {
    const s = snaps[hz];
    if (!s) continue;
    cards.push([
      `Horizon ${hz.toLocaleString()}t Median`,
      `${fmtUsd(s.p50)} (P5 ${fmtUsd(s.p5)} · P95 ${fmtUsd(s.p95)})`,
      s.p50 >= summary.currentBankroll ? 'c-pos' : 'c-neg',
    ]);
    cards.push([
      `${hz.toLocaleString()}t Profit / Tail DD`,
      `${s.probProfitPct}% Profit · P95 ${s.p95MaxDdPct}% / CVaR95 ${s.cvar95MaxDdPct ?? s.p95MaxDdPct}%`,
      s.probProfitPct >= 90 ? 'c-pos' : 'c-warn',
    ]);
  }
  for (const [k, v, cls] of cards) {
    const m = h('div', 'stat-mini');
    m.appendChild(h('div', 'stat-mini__k', k));
    m.appendChild(h('div', `stat-mini__v ${cls}`, v));
    grid.appendChild(m);
  }
  body.appendChild(grid);
}

function renderModelKpis(m) {
  const badges = document.getElementById('ml-selected-badges');
  badges?.replaceChildren();
  badges.appendChild(h('span', `badge ${m.isActive ? 'badge--emerald' : 'badge--cyan'}`, `${m.status}${m.isActive ? ' ★ LIVE' : ''}`));
  badges.appendChild(h('span', 'badge badge--cyan', `Pipeline v${m.featurePipeline}`));
  if (m.trainingMeta?.rows) {
    badges.appendChild(h('span', 'badge', `${m.trainingMeta.rows.toLocaleString()} mkts · ${m.trainingMeta.days || '?'}d`));
  }
  const activeCount = m.featureCatalog ? m.featureCatalog.filter((f) => f.status === 'active').length : m.calibration?.xgb?.numFeatures;
  const totalFeats = m.featureCatalog?.length || activeCount;
  if (activeCount != null) badges.appendChild(h('span', 'badge', `${activeCount}/${totalFeats} features`));
  if (m.gate) {
    badges.appendChild(h('span', `badge ${m.gate.pass ? 'badge--emerald' : 'badge--rose'}`, `Gates ${m.gate.checks?.length || 0}/${m.gate.checks?.length || 0} ${m.gate.pass ? 'PASS' : 'FAIL'}`));
  }

  const ens = m.metrics?.ensemble;
  const xgb = m.metrics?.xgb;
  const primary = ens || xgb || {};
  const prunedCnt = m.reportSummary?.prunedCount ?? m.calibration?.xgb?.prunedFeatures?.length ?? 0;

  const kpiWrap = document.getElementById('ml-kpi-grid');
  kpiWrap?.replaceChildren();
  const cards = [
    {
      k: 'Ensemble Test Acc',
      v: fmtPct(primary.accuracy),
      cls: 'c-cyan',
      hint: `XGB ${fmtPct(xgb?.accuracy)} · LGB ${fmtPct(m.metrics?.lgb?.accuracy)}`,
    },
    {
      k: 'Ensemble ROC-AUC',
      v: fmtNum(primary.auc),
      cls: 'c-pos',
      hint: `XGB ${fmtNum(xgb?.auc)} · LGB ${fmtNum(m.metrics?.lgb?.auc)}`,
    },
    {
      k: 'Skill vs Market',
      v: primary.brier_skill_vs_market != null ? `${primary.brier_skill_vs_market >= 0 ? '+' : ''}${(primary.brier_skill_vs_market * 100).toFixed(2)}%` : '—',
      cls: (primary.brier_skill_vs_market ?? 0) >= 0 ? 'c-pos' : 'c-neg',
      hint: `Model Brier ${fmtNum(primary.brier)} vs Mkt ${fmtNum(primary.market_brier)}`,
    },
    {
      k: 'Calibration ECE / MCE',
      v: `${fmtNum(primary.calibration_ece)} / ${fmtNum(primary.calibration_mce)}`,
      cls: (primary.calibration_ece ?? 1) <= 0.03 ? 'c-pos' : 'c-warn',
      hint: m.calibration?.xgb?.plattByPhase ? '4-Phase Power-θ (Holdout Cal)' : 'Global Platt Sigmoid',
    },
    {
      k: 'CV → Holdout Audit',
      v: xgb?.holdout_auc != null ? `${fmtNum(xgb.cv_auc)} → ${fmtNum(xgb.holdout_auc)}` : fmtNum(xgb?.cv_auc),
      cls: 'c-cyan',
      hint: xgb?.test_holdout_acc_gap != null
        ? `CV Acc ${fmtPct(xgb.cv_acc)} · Holdout ${fmtPct(xgb.holdout_accuracy)} · Gap ${(xgb.test_holdout_acc_gap * 100).toFixed(2)}pp`
        : `${primary.test_samples ? primary.test_samples.toLocaleString() + ' test samples' : 'Temporal split'}`,
    },
    {
      k: 'Feature Disposition',
      v: `${activeCount ?? '—'} Active / ${prunedCnt} Pruned`,
      cls: 'c-warn',
      hint: `${m.calibration?.xgb?.numTrees ?? m.reportSummary?.trees ?? '—'} XGB trees + ${m.calibration?.lgb?.numTrees ?? '—'} LGB trees`,
    },
  ];
  for (const c of cards) {
    const box = h('div', 'kpi');
    box.appendChild(h('div', 'kpi__label', c.k));
    box.appendChild(h('div', `kpi__val ${c.cls}`, c.v));
    box.appendChild(h('div', 'kpi__hint', c.hint));
    kpiWrap.appendChild(box);
  }
}

function renderSubmodelMatrix(m) {
  const wrap = document.getElementById('ml-submodel-table');
  wrap?.replaceChildren();
  const xgb = m.metrics?.xgb;
  const lgb = m.metrics?.lgb;
  const ens = m.metrics?.ensemble;
  const w = m.calibration?.ensembleWeights;

  const weightStr = (k) => (w && typeof w[k] === 'number' ? `${(w[k] * 100).toFixed(1)}%` : '—');
  const mktBrier = ens?.market_brier ?? xgb?.market_brier ?? null;

  const cols = [
    { name: `Ensemble (${w ? `${weightStr('xgb')}/${weightStr('lgb')}` : 'Blend'})`, src: ens, meta: ens?.weight_source || 'oof_blend' },
    { name: `XGBoost (${m.calibration?.xgb?.numTrees ?? '—'} trees)`, src: xgb, meta: `w=${weightStr('xgb')}` },
    { name: `LightGBM (${m.calibration?.lgb?.numTrees ?? '—'} trees)`, src: lgb, meta: `w=${weightStr('lgb')}` },
  ];

  const rows = [
    ['Test Accuracy', ...cols.map((c) => fmtPct(c.src?.accuracy))],
    ['Test ROC-AUC', ...cols.map((c) => fmtNum(c.src?.auc))],
    ['5-Fold CV Accuracy', fmtPct(xgb?.cv_acc ?? lgb?.cv_acc), fmtPct(xgb?.cv_acc), fmtPct(lgb?.cv_acc)],
    ['5-Fold CV AUC', fmtNum(xgb?.cv_auc ?? lgb?.cv_auc), fmtNum(xgb?.cv_auc), fmtNum(lgb?.cv_auc)],
    ['Strict Holdout Acc / AUC', 'Holdout Cal Source', xgb?.holdout_accuracy != null ? `${fmtPct(xgb.holdout_accuracy)} / ${fmtNum(xgb.holdout_auc)}` : '—', 'Blended via OOF'],
    ['LogLoss / Brier Score', ...cols.map((c) => `${fmtNum(c.src?.logloss)} / ${fmtNum(c.src?.brier)}`)],
    ['Calib ECE / MCE', ...cols.map((c) => `${fmtNum(c.src?.calibration_ece)} / ${fmtNum(c.src?.calibration_mce)}`)],
    ['Brier Skill vs Market', ...cols.map((c) => fmtPct(c.src?.brier_skill_vs_market))],
    ['High-Conf Precision', `${m.calibration?.xgb?.numFeatures ?? '—'} features`, xgb?.high_conf_accuracy != null ? `${fmtPct(xgb.high_conf_accuracy)} (${xgb.high_conf_count} @ ≥${((xgb.high_conf_threshold ?? 0.65) * 100).toFixed(0)}%)` : '—', 'Leaf-wise gain'],
    ['Market Baseline Brier', fmtNum(mktBrier), `${ens?.test_samples ?? xgb?.test_samples ?? '—'} test rows`, `${ens?.holdout_samples ?? xgb?.holdout_samples ?? '—'} holdout`],
  ];
  wrap.appendChild(makeTable(['Metric', cols[0].name, cols[1].name, cols[2].name], rows));
}

function renderAuditPanel(m) {
  const wrap = document.getElementById('ml-audit-panel');
  wrap?.replaceChildren();
  const xgb = m.metrics?.xgb || {};
  const val = m.validation || {};
  const p = m.xgbParams || {};

  const gapGrid = h('div', 'stat-pair-grid');
  const auditPairs = [
    ['CV → Test Acc Gap', xgb.cv_test_acc_gap != null ? `${(xgb.cv_test_acc_gap * 100).toFixed(2)} pp` : '—'],
    ['CV → Test AUC Gap', xgb.cv_test_auc_gap != null ? `${xgb.cv_test_auc_gap.toFixed(4)}` : '—'],
    ['Test → Holdout Acc Gap', xgb.test_holdout_acc_gap != null ? `${(xgb.test_holdout_acc_gap * 100).toFixed(2)} pp` : '—'],
    ['Optimal Thr (OOF)', fmtNum(m.calibration?.xgb?.optimalThreshold ?? m.reportSummary?.optimalThreshold, 3)],
    ['Split / Samples', `${val.split || 'temporal'} · ${val.test_samples ?? xgb.test_samples ?? '—'} test`],
    ['Recency Weighting', m.calibration?.xgb?.recencyWeighting ? `${m.calibration.xgb.recencyWeighting.half_life_days || m.calibration.xgb.recencyWeighting.halfLifeDays || '?'}d half-life` : (m.reportSummary?.recency || '—')],
  ];
  for (const [k, v] of auditPairs) {
    const d = h('div', 'stat-mini');
    d.appendChild(h('div', 'stat-mini__k', k));
    d.appendChild(h('div', 'stat-mini__v', v));
    gapGrid.appendChild(d);
  }
  wrap.appendChild(gapGrid);

  if (Object.keys(p).length > 0) {
    const sec = h('div', 'audit-section');
    sec.appendChild(h('h4', null, 'Optuna Tuned XGBoost Hyperparameters'));
    const chips = h('div', 'chip-list');
    const keys = ['max_depth', 'learning_rate', 'min_child_weight', 'subsample', 'colsample_bytree', 'gamma', 'reg_alpha', 'reg_lambda', 'scale_pos_weight'];
    for (const k of keys) {
      if (p[k] == null) continue;
      const num = Number(p[k]);
      const valTxt = Number.isFinite(num) && !Number.isInteger(num) ? num.toFixed(4) : String(p[k]);
      chips.appendChild(h('span', 'badge badge--cyan', `${k}=${valTxt}`));
    }
    sec.appendChild(chips);
    wrap.appendChild(sec);
  }

  const mod = m.calibration?.signalModifiers;
  const pt = m.calibration?.phaseThresholds;
  if (mod || pt) {
    const sec = h('div', 'audit-section');
    sec.appendChild(h('h4', null, 'Learned Signal Modifiers & Phase Thresholds'));
    const chips = h('div', 'chip-list');
    if (pt) {
      for (const [ph, cfg] of Object.entries(pt)) {
        chips.appendChild(h('span', 'badge badge--emerald', `${ph}: edge≥${(cfg.minEdge * 100).toFixed(0)}% prob≥${(cfg.minProb * 100).toFixed(0)}%`));
      }
    }
    if (mod) {
      for (const [k, v] of Object.entries(mod)) {
        chips.appendChild(h('span', 'badge', `${k}=${typeof v === 'number' ? v.toFixed(2) : v}`));
      }
    }
    sec.appendChild(chips);
    wrap.appendChild(sec);
  }
}

function renderCalibrationSection(m) {
  drawCalibrationCurve(document.getElementById('chart-calib-bins'), m.calibrationBins);
  const cWrap = document.getElementById('ml-calib-table');
  cWrap?.replaceChildren();
  if (m.calibrationBins?.length) {
    cWrap.appendChild(makeTable(
      ['Decile', 'Pred Avg', 'Emp UP Rate', 'Abs Gap', 'Samples (Cov)'],
      m.calibrationBins.map((b) => [
        `[${(b.min_prob * 100).toFixed(0)}–${(b.max_prob * 100).toFixed(0)}%]`,
        fmtPct(b.avg_predicted),
        fmtPct(b.observed_rate),
        { text: `${(b.gap * 100).toFixed(2)} pp`, cls: Math.abs(b.gap) <= 0.025 ? 'c-pos' : 'c-warn' },
        `${b.count} (${b.coverage_pct}%)`,
      ]),
    ));
  }

  drawConfidenceBuckets(document.getElementById('chart-conf-buckets'), m.confidenceBuckets);
  const bWrap = document.getElementById('ml-buckets-table');
  bWrap?.replaceChildren();
  if (m.confidenceBuckets?.length) {
    bWrap.appendChild(makeTable(
      ['Conf Band', 'Test Accuracy', 'Count', 'Coverage'],
      m.confidenceBuckets.map((b) => [
        `${Math.round(b.min_confidence * 100)}%–${Math.round(b.max_confidence * 100)}%`,
        { text: fmtPct(b.accuracy), cls: b.accuracy >= 0.78 ? 'c-pos' : b.accuracy >= 0.60 ? 'c-cyan' : 'c-neg' },
        String(b.count),
        `${b.coverage_pct}%`,
      ]),
    ));
  }

  const xgbP = m.calibration?.xgb?.plattByPhase;
  const lgbP = m.calibration?.lgb?.plattByPhase;
  drawPhaseThetaChart(document.getElementById('chart-phase-theta'), xgbP, lgbP);
  drawPhaseResponseCurve(document.getElementById('chart-phase-response'), xgbP, lgbP);

  const pWrap = document.getElementById('ml-phase-table');
  pWrap?.replaceChildren();
  if (xgbP || lgbP) {
    const phases = ['EARLY', 'MID', 'LATE', 'VERY_LATE'];
    pWrap.appendChild(makeTable(
      ['Phase', 'XGB θ (a, b)', 'LGB θ (a, b)', 'Calibration Action'],
      phases.map((ph) => {
        const xp = xgbP?.[ph];
        const lp = lgbP?.[ph];
        const avgTheta = xp && lp ? (xp.theta + lp.theta) / 2 : (xp?.theta ?? lp?.theta);
        return [
          ph,
          xp ? `${xp.theta.toFixed(4)} (${xp.a.toFixed(3)}, ${xp.b >= 0 ? '+' : ''}${xp.b.toFixed(3)})` : '—',
          lp ? `${lp.theta.toFixed(4)} (${lp.a.toFixed(3)}, ${lp.b >= 0 ? '+' : ''}${lp.b.toFixed(3)})` : '—',
          avgTheta == null ? '—' : avgTheta < 0.98 ? 'Soften overconfidence' : avgTheta > 1.03 ? 'Sharpen late certainty' : 'Near identity (θ≈1)',
        ];
      }),
    ));
  }
}

function renderFeatureExplorer(m) {
  const catalog = m?.featureCatalog || [];
  drawFeatureImportanceBars(document.getElementById('chart-feat-importance'), catalog, state.featMode);

  const counts = { ALL: catalog.length, active: 0, pruned: 0, pre_excluded: 0, zero_split: 0 };
  const groups = new Set(['ALL']);
  for (const f of catalog) {
    counts[f.status] = (counts[f.status] || 0) + 1;
    if (f.group) groups.add(f.group);
  }

  const stChips = document.getElementById('feat-status-chips');
  stChips?.replaceChildren();
  const statusLabels = [
    ['ALL', `All (${counts.ALL})`],
    ['active', `Active (${counts.active})`],
    ['pruned', `Fold-Pruned (${counts.pruned})`],
    ['pre_excluded', `Pre-Excluded (${counts.pre_excluded})`],
    ['zero_split', `0 Splits (${counts.zero_split})`],
  ];
  for (const [key, label] of statusLabels) {
    if (key !== 'ALL' && !counts[key]) continue;
    const b = h('button', `filter-chip ${state.featStatus === key ? 'is-active' : ''}`, label);
    b.addEventListener('click', () => { state.featStatus = key; renderFeatureExplorer(m); });
    stChips.appendChild(b);
  }

  const grChips = document.getElementById('feat-group-chips');
  grChips?.replaceChildren();
  for (const g of groups) {
    const b = h('button', `filter-chip ${state.featGroup === g ? 'is-active' : ''}`, g);
    b.addEventListener('click', () => { state.featGroup = g; renderFeatureExplorer(m); });
    grChips.appendChild(b);
  }

  const q = state.featQuery.trim().toLowerCase();
  const filtered = catalog.filter((f) => {
    if (state.featStatus !== 'ALL' && f.status !== state.featStatus) return false;
    if (state.featGroup !== 'ALL' && f.group !== state.featGroup) return false;
    if (q && !f.name.toLowerCase().includes(q) && !String(f.idx).includes(q)) return false;
    return true;
  });

  const metricOf = (f) => (state.featMode === 'lgbGainPct' ? (f.lgbGainPct ?? 0) : state.featMode === 'xgbRootSplits' ? (f.xgbRootSplits ?? 0) : (f.xgbSplits ?? 0));
  filtered.sort((a, b) => (metricOf(b) - metricOf(a)) || (a.idx - b.idx));

  const tWrap = document.getElementById('ml-features-table');
  tWrap?.replaceChildren();
  if (filtered.length === 0) {
    tWrap.appendChild(h('div', 'empty-state', 'No features match this filter.'));
    return;
  }

  const statusBadge = (s) => {
    const cls = s === 'active' ? 'c-pos' : s === 'pruned' || s === 'pre_excluded' ? 'c-warn' : 'mono-dim';
    return { text: s, cls };
  };
  tWrap.appendChild(makeTable(
    ['#', 'Feature Name', 'Group', 'Status', 'XGB Splits', 'XGB Share', 'Root', 'LGB Splits', 'LGB Gain %', 'Norm μ ± σ'],
    filtered.map((f) => [
      String(f.idx),
      { text: `${f.name}${f.isEngineered ? ' *' : ''}`, cls: f.status === 'active' ? 'c-cyan' : 'mono-dim' },
      f.group || '—',
      statusBadge(f.status),
      f.xgbSplits != null ? String(f.xgbSplits) : '—',
      f.xgbSharePct != null ? `${f.xgbSharePct.toFixed(2)}%` : '—',
      f.xgbRootSplits != null ? String(f.xgbRootSplits) : '—',
      f.lgbSplits != null ? String(f.lgbSplits) : '—',
      f.lgbGainPct != null ? `${f.lgbGainPct.toFixed(2)}%` : '—',
      f.mean != null ? `${f.mean.toFixed(3)} ± ${f.std?.toFixed(3) ?? '?'}` : '—',
    ]),
  ));
}

function renderGatesAndReport(m) {
  const wrap = document.getElementById('ml-gates-report');
  wrap?.replaceChildren();

  if (m.gate?.checks?.length) {
    const gTitle = h('div', 'mono-dim', `Quality Gates (${m.gate.pass ? 'ALL PASSED' : 'FAILED'}):`);
    wrap.appendChild(gTitle);
    const chips = h('div', 'chip-list');
    for (const c of m.gate.checks) {
      const label = typeof c === 'string' ? c : `${c.name}: ${c.pass ? 'PASS' : 'FAIL'}`;
      const ok = /pass|true/i.test(label);
      chips.appendChild(h('span', `badge ${ok ? 'badge--emerald' : 'badge--rose'}`, label));
    }
    wrap.appendChild(chips);
  }

  if (m.notes?.length) {
    for (const n of m.notes) {
      const p = h('p', 'card__sub', n);
      p.style.marginTop = '10px';
      wrap.appendChild(p);
    }
  }

  if (m.reportText) {
    const rTitle = h('div', 'mono-dim', 'Raw training_report.txt:');
    rTitle.style.marginTop = '12px';
    wrap.appendChild(rTitle);
    wrap.appendChild(h('pre', 'report-pre', m.reportText));
  }
}

function renderModelInspector() {
  const m = state.models?.models?.find((x) => x.id === state.selectedModelId) || state.models?.models?.[0];
  if (!m) return;
  renderModelKpis(m);
  renderSubmodelMatrix(m);
  renderAuditPanel(m);
  renderCalibrationSection(m);
  renderFeatureExplorer(m);
  renderGatesAndReport(m);
}

function renderOosSection() {
  const { models } = state;
  const richEval = [...(models?.oosBenchmarks || [])].reverse().find((e) => e.fullOos && typeof e.fullOos === 'object');
  const sliceKey = state.presetSlice === 'exact2175' ? 'exact2175' : 'fullOos';
  const sliceObj = richEval?.[sliceKey] || richEval?.fullOos;

  const tierSeries = [];
  const presetRows = [];

  if (sliceObj) {
    document.getElementById('oos-slice-sub').textContent =
      `Benchmark slice ${sliceObj.slice || 'shared OOS'} (official CLOB V2 taker fee · Market Brier ${fmtNum(sliceObj.brierMkt)})`;

    for (const [k, obj] of Object.entries(sliceObj)) {
      if (!obj || typeof obj !== 'object' || !obj.tiers) continue;
      tierSeries.push({ label: `${obj.name || k} (${k.slice(-6)})`, tiers: obj.tiers });
      const list = Array.isArray(obj.topPresets) && obj.topPresets.length
        ? obj.topPresets
        : [obj.preset_45_72_06, obj.preset_55_58_06, obj.preset_45_65_06].filter(Boolean);
      for (const pr of list) {
        presetRows.push([
          `${obj.name || k}`,
          `≥${Math.round((pr.confMin ?? 0) * 100)}% / ≤${Math.round((pr.cap ?? 0) * 100)}¢ / ${(pr.minEdge * 100).toFixed(0)}%`,
          String(pr.trades),
          `${pr.wr}%`,
          { text: fmtUsd(pr.pnl, true), cls: pr.pnl >= 0 ? 'c-pos' : 'c-neg' },
          { text: `${pr.roiPct >= 0 ? '+' : ''}${pr.roiPct}%`, cls: pr.roiPct >= 0 ? 'c-pos' : 'c-neg' },
          `${pr.pf} · DD ${fmtUsd(pr.maxDd)}`,
        ]);
      }
    }
  }
  drawTierCurve(document.getElementById('chart-oos-tiers'), tierSeries);

  const opWrap = document.getElementById('oos-presets-table');
  opWrap?.replaceChildren();
  const latestAgentEval = models?.models?.find((m) => m.latestEval?.fullOos_acc != null);
  if (latestAgentEval) {
    const e = latestAgentEval.latestEval;
    opWrap.appendChild(h('p', 'mono-dim',
      `Latest Live Model (${latestAgentEval.id}) vs ${e.vs_previous}: `
      + `Full OOS Acc ${e.fullOos_acc}% · AUC ${e.fullOos_auc} · Skill +${e.fullOos_skillPct}% · ECE ${e.fullOos_ece} · `
      + `Exact2175 AUC ${e.exact2175_auc} (+${e.exact2175_skillPct}% skill)`));
  }
  if (presetRows.length) {
    opWrap.appendChild(makeTable(['Model Config', 'Conf / Cap / Edge', 'Trades', 'WR', 'PnL', 'ROI', 'PF · Max DD'], presetRows));
  } else {
    if (!sliceObj) {
      document.getElementById('oos-slice-sub').textContent = 'No shared offline OOS sweep recorded for this asset yet.';
    }
    opWrap.appendChild(h('div', 'empty-state', 'No preset sweep rows in this slice.'));
  }
}

function renderModelsLedger() {
  const { models } = state;
  const allTimeline = models.timelineModels || [];
  const v1Count = allTimeline.filter((m) => (m.featurePipeline ?? 1) < 2).length;
  const detailedMap = new Map((models.models || []).map((m) => [m.id, m]));
  const srcList = state.showLegacyModels || v1Count === 0
    ? [...allTimeline].reverse()
    : [...allTimeline].reverse().filter((m) => (m.featurePipeline ?? 1) >= 2);

  const evoTitle = document.getElementById('models-evo-title');
  if (evoTitle) {
    evoTitle.textContent = `${state.activeAsset} Model Evolution Timeline (${allTimeline.length} ${allTimeline.length === 1 ? 'Model' : 'Models'})`;
  }
  const ledgerTitle = document.getElementById('models-ledger-title');
  if (ledgerTitle) {
    ledgerTitle.textContent = `Full ${state.activeAsset} Model Registry Ledger (${allTimeline.length} Registered)`;
  }

  const btn = document.getElementById('btn-toggle-legacy');
  if (btn) {
    btn.classList.toggle('is-hidden', v1Count === 0);
    if (v1Count > 0) {
      btn.textContent = state.showLegacyModels
        ? `Hide v1 Archive (${allTimeline.length} total)`
        : `Show All ${allTimeline.length} Incl. v1 Archive`;
    }
  }

  const led = document.getElementById('models-ledger-table');
  led?.replaceChildren();
  const lRows = srcList.map((t) => {
    const d = detailedMap.get(t.id);
    const acc = d?.metrics?.ensemble?.accuracy ?? d?.metrics?.xgb?.accuracy ?? t.accuracy;
    const auc = d?.metrics?.ensemble?.auc ?? d?.metrics?.xgb?.auc ?? t.auc;
    const brier = d?.metrics?.ensemble?.brier ?? d?.metrics?.xgb?.brier;
    const ece = d?.metrics?.ensemble?.calibration_ece ?? d?.metrics?.xgb?.calibration_ece ?? t.ece;
    const skill = d?.metrics?.ensemble?.brier_skill_vs_market ?? d?.metrics?.xgb?.brier_skill_vs_market ?? t.skill;
    return [
      { text: t.isActive ? `${t.id} ★` : t.id, cls: t.isActive ? 'c-cyan' : '' },
      t.status,
      `v${t.featurePipeline ?? 1}`,
      d?.trainingMeta?.rows ? `${d.trainingMeta.rows.toLocaleString()} (${d.trainingMeta.days || '?'}d)` : (t.dataRange || '—'),
      fmtPct(acc),
      fmtNum(auc),
      fmtNum(brier),
      fmtNum(ece),
      skill != null ? { text: `${skill >= 0 ? '+' : ''}${(skill * 100).toFixed(2)}%`, cls: skill >= 0 ? 'c-pos' : 'c-neg' } : '—',
      d?.reportSummary?.prunedCount != null ? `${d.reportSummary.prunedCount} pruned` : '—',
      d?.gate ? (d.gate.pass ? `${d.gate.checks.length}/${d.gate.checks.length} PASS` : 'FAIL') : '—',
    ];
  });
  led.appendChild(makeTable(['Model ID', 'Status', 'Pipe', 'Dataset', 'Test Acc', 'AUC', 'Brier', 'ECE', 'Skill', 'Pruning', 'Gate'], lRows));
}

function renderModelsTab() {
  const { models } = state;
  if (!models) return;

  const list = models.models || [];
  drawEvolutionChart(document.getElementById('chart-model-evolution'), models.timelineModels);

  const specs = {
    accuracy: { title: 'Test Accuracy', minFloor: 0.72, format: (v) => `${(v * 100).toFixed(2)}%`, pick: (m) => m.metrics?.ensemble?.accuracy ?? m.metrics?.xgb?.accuracy ?? null },
    auc: { title: 'Test ROC-AUC', minFloor: 0.82, format: (v) => v.toFixed(4), pick: (m) => m.metrics?.ensemble?.auc ?? m.metrics?.xgb?.auc ?? null },
    skill: { title: 'Brier Skill vs Market', minFloor: -0.02, format: (v) => `${v >= 0 ? '+' : ''}${(v * 100).toFixed(2)}%`, pick: (m) => m.metrics?.ensemble?.brier_skill_vs_market ?? m.metrics?.xgb?.brier_skill_vs_market ?? null },
    brier: { title: 'Test Brier Score (↓ better)', minFloor: 0.14, format: (v) => v.toFixed(4), pick: (m) => m.metrics?.ensemble?.brier ?? m.metrics?.xgb?.brier ?? null },
    ece: { title: 'Calibration ECE (↓ better)', minFloor: 0, format: (v) => v.toFixed(4), pick: (m) => m.metrics?.ensemble?.calibration_ece ?? m.metrics?.xgb?.calibration_ece ?? null },
  };
  const spec = specs[state.metricKey] || specs.accuracy;
  const items = list.map((m) => ({
    label: m.id,
    value: spec.pick(m),
    isActive: m.isActive,
    highlight: m.latestEval?.fullOos_skillPct != null,
    sub: `${m.trainingMeta?.rows ? m.trainingMeta.rows.toLocaleString() + ' mkts' : ''} · ${m.status}`,
  }));
  drawMetricBars(document.getElementById('chart-models-bar'), items, spec);

  const sel = document.getElementById('model-inspector-select');
  sel?.replaceChildren();
  for (const m of list) {
    const opt = h('option', null, `${m.id} (${m.status}${m.isActive ? ' ★' : ''})`);
    opt.value = m.id;
    sel.appendChild(opt);
  }
  if (!state.selectedModelId || !list.some((m) => m.id === state.selectedModelId)) {
    state.selectedModelId = models.activeModelId || list[0]?.id || null;
  }
  sel.value = state.selectedModelId || '';

  renderModelInspector();
  renderOosSection();

  const expWrap = document.getElementById('ml-experiments-table');
  expWrap?.replaceChildren();
  const exps = models.experiments || [];
  if (exps.length === 0) {
    expWrap.appendChild(h('div', 'empty-state', 'No offline experiment summaries found.'));
  } else {
    expWrap.appendChild(makeTable(
      ['Date', 'Model', 'Experiment & Outcome', 'Key Metrics'],
      exps.map((e) => [
        e.date || '—',
        e.modelId || '—',
        e.verdict ? `${e.title} [${e.verdict}]` : e.title,
        (e.highlights || []).join(' | ') || '—',
      ]),
    ));
  }

  renderModelsLedger();
}

function renderStudiesTab() {
  const { studies } = state;
  if (!studies) return;

  // Quant JSON studies cards
  const qGrid = document.getElementById('quant-studies-grid');
  qGrid?.replaceChildren();
  const qs = studies.quantStudies || {};
  if (qs.calibration?.data) {
    const d = qs.calibration.data;
    const box = h('div', 'quant-box');
    box.appendChild(h('h3', null, qs.calibration.title));
    box.appendChild(h('p', 'mono-dim', `${d.rows} settled · best shrink ${d.bestShrinkWeight} · Test Brier: Model ${d.test?.model?.brier} → Market ${d.test?.market?.brier} → Shrunk ${d.test?.shrunk?.brier}`));
    qGrid.appendChild(box);
  }
  if (qs.shadowDecision?.data) {
    const d = qs.shadowDecision.data;
    const box = h('div', 'quant-box');
    box.appendChild(h('h3', null, qs.shadowDecision.title));
    box.appendChild(h('p', 'mono-dim', `${d.totalSettled} settled (${d.currentModelRows} current) · baseline vs Europe/MID filter split evaluated`));
    qGrid.appendChild(box);
  }
  if (qs.jevStack?.data) {
    const d = qs.jevStack.data;
    const box = h('div', 'quant-box');
    box.appendChild(h('h3', null, qs.jevStack.title));
    const lines = (d.skillVsMarket || []).map((s) => `${s.name}: ${(s.skill * 100).toFixed(2)}% skill`).join(' · ');
    box.appendChild(h('p', 'mono-dim', `${d.samples} mkts (${d.train}/${d.test}) · ${lines || 'evaluated'}`));
    qGrid.appendChild(box);
  }
  if (qs.jevTarget?.data) {
    const d = qs.jevTarget.data;
    const box = h('div', 'quant-box');
    box.appendChild(h('h3', null, qs.jevTarget.title));
    box.appendChild(h('p', 'mono-dim', `${d.samples} samples · ${d.folds} walk-forward folds · market Brier ${d.models?.market?.brier?.toFixed(4)} vs stack3 ${d.models?.stack3?.brier?.toFixed(4)}`));
    qGrid.appendChild(box);
  }
  if (qGrid.children.length === 0) {
    qGrid.appendChild(h('div', 'empty-state', 'VPS quant JSON studies will populate here automatically when synced from bot/data.'));
  }

  // Combine analysis markdown + registry research notes as readable items
  const allReports = [
    ...(studies.reports || []),
    ...(studies.registryNotes || []).map((n, idx) => ({
      id: `note-${idx}`,
      date: n.date || 'note',
      file: `ml_registry (${n.modelId || 'note'})`,
      title: `Research Note · ${n.modelId || ''} (${n.date || ''})`,
      excerpt: n.text.slice(0, 180),
      tags: ['ML'],
      markdown: `# Research Note (${n.date || 'ML Registry'})\n\n**Model:** \`${n.modelId || '—'}\` · **Actor:** \`${n.actor}\`\n\n${n.text}`,
    })),
  ];

  // Tags
  const tagSet = new Set(['ALL']);
  for (const r of allReports) for (const t of r.tags || []) tagSet.add(t);
  const tagWrap = document.getElementById('study-tag-filters');
  tagWrap?.replaceChildren();
  for (const t of tagSet) {
    const btn = h('button', `filter-chip ${state.studyTag === t ? 'is-active' : ''}`, t);
    btn.addEventListener('click', () => { state.studyTag = t; renderStudiesTab(); });
    tagWrap.appendChild(btn);
  }

  const q = state.studyQuery.trim().toLowerCase();
  const filtered = allReports.filter((r) => {
    if (state.studyTag !== 'ALL' && !(r.tags || []).includes(state.studyTag)) return false;
    if (!q) return true;
    return `${r.title}\n${r.date}\n${r.markdown}`.toLowerCase().includes(q);
  });

  const listEl = document.getElementById('reports-list');
  listEl?.replaceChildren();
  if (filtered.length === 0) {
    listEl.appendChild(h('div', 'empty-state', 'No matching reports.'));
  } else {
    if (!state.selectedReportId || !filtered.some((r) => r.id === state.selectedReportId)) {
      state.selectedReportId = filtered[0].id;
    }
    for (const r of filtered) {
      const btn = h('button', `report-item ${r.id === state.selectedReportId ? 'is-active' : ''}`);
      btn.appendChild(h('div', 'report-item__date', `${r.date} · ${r.file}`));
      btn.appendChild(h('div', 'report-item__title', r.title));
      btn.appendChild(h('div', 'report-item__excerpt', r.excerpt));
      btn.addEventListener('click', () => { state.selectedReportId = r.id; renderStudiesTab(); });
      listEl.appendChild(btn);
    }
  }

  const viewer = document.getElementById('report-viewer');
  const active = filtered.find((r) => r.id === state.selectedReportId) || filtered[0];
  if (active) renderMarkdown(active.markdown, viewer);
  else viewer?.replaceChildren(h('div', 'empty-state', 'Select a study report to view.'));
}

function renderUpdatesTab() {
  const { updates } = state;
  if (!updates) return;

  const tagSet = new Set(['ALL']);
  for (const e of updates.entries || []) for (const t of e.tags || []) tagSet.add(t);
  const tagWrap = document.getElementById('update-tag-filters');
  tagWrap?.replaceChildren();
  for (const t of tagSet) {
    const btn = h('button', `filter-chip ${state.updateTag === t ? 'is-active' : ''}`, t);
    btn.addEventListener('click', () => { state.updateTag = t; renderUpdatesTab(); });
    tagWrap.appendChild(btn);
  }

  const q = state.updateQuery.trim().toLowerCase();
  const filtered = (updates.entries || []).filter((e) => {
    if (state.updateTag !== 'ALL' && !(e.tags || []).includes(state.updateTag)) return false;
    if (!q) return true;
    return `${e.heading}\n${e.body}`.toLowerCase().includes(q);
  });

  const tl = document.getElementById('updates-timeline');
  tl?.replaceChildren();
  if (filtered.length === 0) {
    tl.appendChild(h('div', 'empty-state', 'No matching changelog entries.'));
    return;
  }

  for (const e of filtered.slice(0, 60)) {
    const card = h('article', 'timeline-card');
    const top = h('div', 'timeline-card__top');
    top.appendChild(h('h3', 'timeline-card__title', e.heading));
    const tags = h('div', 'chip-list');
    for (const t of e.tags || []) tags.appendChild(h('span', 'badge badge--cyan', t));
    top.appendChild(tags);
    card.appendChild(top);
    const bodyWrap = h('div');
    renderMarkdown(e.body, bodyWrap);
    card.appendChild(bodyWrap);
    tl.appendChild(card);
  }
}

async function fetchJson(url) {
  const res = await fetch(`${url}?t=${Date.now()}`, { cache: 'no-store' });
  if (!res.ok) throw new Error(`${url} → HTTP ${res.status}`);
  return res.json();
}

function renderStage2Tab() {
  const s2 = state.stage2;
  const kpiWrap = document.getElementById('stage2-kpis');
  const detailsWrap = document.getElementById('stage2-details');
  const badge = document.getElementById('stage2-dataset-badge');
  kpiWrap?.replaceChildren();
  if (!s2 || !s2.available || (!s2.coverage && !s2.study)) {
    detailsWrap?.classList.add('is-hidden');
    if (badge) badge.textContent = `${state.activeAsset} · Collecting 1 Hz Tape`;
    const card = h('div', 'card');
    card.style.gridColumn = '1 / -1';
    card.appendChild(h('div', 'empty-state', `Pipeline v4 Hybrid Residual study & 54-day L2 replay are BTC-only right now. ${state.activeAsset} is actively collecting 1 Hz market tape.`));
    if (state.activeAsset !== 'BTC') {
      const act = h('div');
      act.style.textAlign = 'center';
      const sw = h('button', 'btn btn--primary btn--small', 'Switch to BTC Stage 2 →');
      sw.addEventListener('click', () => setAsset('BTC'));
      act.appendChild(sw);
      card.appendChild(act);
    }
    kpiWrap?.appendChild(card);
    return;
  }
  detailsWrap?.classList.remove('is-hidden');

  const cov = s2.coverage || {};
  const tot = cov.totals || {};
  const bDiag = cov.basisDiagnostics || {};
  const st = s2.study || {};
  const ds = st.dataset || {};
  const norm = st.normalWindow || {};
  const fin = st.final15_45sWindow || {};
  const hybArt = s2.liveHybridArtifact || null;

  if (badge && cov.dateRange) {
    badge.textContent = hybArt?.activeMatch
      ? `${cov.dateRange.totalDays}d Tape · ${hybArt.id} LIVE`
      : `${cov.dateRange.totalDays}d Tape · ${ds.featuresTotal || 88}f (v4)`;
  }

  const v2N = norm.v2_prob_up;
  const hybN = norm.v4_hybrid;
  const v2F = fin.v2_prob_up;
  const stF = fin.v4_standalone;
  const stkF = fin.v4_stack;

  const kpis = [
    {
      k: '1 Hz Market Tape',
      v: tot.snapshots ? `${(tot.snapshots / 1e6).toFixed(2)}M snaps` : '—',
      cls: 'c-cyan',
      hint: `${cov.dateRange?.start || ''} → ${cov.dateRange?.end || ''} · ${tot.files || 0} files (${tot.totalSizeMb || 0} MB)`,
    },
    {
      k: 'Resolved & Exact PTB',
      v: tot.resolvedMarkets ? `${tot.resolvedMarkets.toLocaleString()} mkts` : '—',
      cls: 'c-pos',
      hint: `${tot.exactPtbMarkets?.toLocaleString() || 0} exact TWAP PTB · ${tot.liveBookPct ?? '—'}% live L2 book`,
    },
    {
      k: 'Median Basis (Bin − CL)',
      v: bDiag.medianUsd != null ? `+$${bDiag.medianUsd.toFixed(2)}` : '—',
      cls: 'c-amber',
      hint: `P05–P95: $${bDiag.p05Usd ?? '—'}–$${bDiag.p95Usd ?? '—'} · Near-PTB skew $${bDiag.nearPtbAbsSkewMedianUsd ?? '—'}`,
    },
    {
      k: 'Normal Window (12m→2m)',
      v: hybN ? `${hybN.accuracyPct}% Acc` : '—',
      cls: 'c-cyan',
      hint: v2N && hybN ? `Brier ${v2N.brier} (v2) → ${hybN.brier} (v4 Hyb) · AUC ${v2N.auc} → ${hybN.auc}` : 'OOS 1,237 mkts',
    },
    {
      k: 'Final 15–45s Brier',
      v: stkF ? `${stkF.brier} (${stkF.skillVsMktPct >= 0 ? '+' : ''}${stkF.skillVsMktPct}%)` : '—',
      cls: 'c-pos',
      hint: v2F && stF ? `v2: ${v2F.brier} → v4 Standalone: ${stF.brier} (${stF.accuracyPct}% Acc)` : 'TWAP physics zone',
    },
  ];

  for (const c of kpis) {
    const box = h('div', 'kpi');
    box.appendChild(h('div', 'kpi__label', c.k));
    box.appendChild(h('div', `kpi__val ${c.cls}`, c.v));
    box.appendChild(h('div', 'kpi__hint', c.hint));
    kpiWrap?.appendChild(box);
  }

  drawTapeCoverageChart(document.getElementById('chart-stage2-tape'), cov.daily || []);

  const bp = document.getElementById('stage2-basis-panel');
  bp?.replaceChildren();
  if (bp) {
    const grid = h('div', 'stat-pair-grid');
    const items = [
      ['OOS Split', ds.testMarkets ? `${ds.testMarkets} mkts` : '—'],
      ['OOS Range', ds.testStart ? `${ds.testStart.slice(0, 10)} → ${ds.testEnd?.slice(0, 10)}` : '—'],
      ['Oracle Coverage', tot.hasOraclePct != null ? `${tot.hasOraclePct}%` : '—'],
      ['TWAP 60s Cov', tot.hasTwapPct != null ? `${tot.hasTwapPct}%` : '—'],
      ['Decision Lines', tot.decisions ? tot.decisions.toLocaleString() : '—'],
      ['Cross-Feed Blocks', tot.crossFeedBlocked != null ? `${tot.crossFeedBlocked} (${tot.crossFeedFlips || 0} flips)` : '—'],
      ['Near-PTB P95 Skew', bDiag.nearPtbAbsSkewP95Usd != null ? `$${bDiag.nearPtbAbsSkewP95Usd}` : '—'],
      ['Baseline v2 ECE→v4', v2N && hybN ? `${v2N.ece} → ${hybN.ece}` : '—'],
    ];
    for (const [k, v] of items) {
      const m = h('div', 'stat-mini');
      m.appendChild(h('div', 'stat-mini__k', k));
      m.appendChild(h('div', 'stat-mini__v', v));
      grid.appendChild(m);
    }
    if (hybArt?.metrics) {
      const hm = hybArt.metrics;
      const liveCards = [
        ['Live Overlay', `${hybArt.id} (${hybArt.numTrees} trees)`],
        ['Val Acc (999 mkts)', `${(hm.v2_val_acc * 100).toFixed(2)}% → ${(hm.hybrid_val_acc * 100).toFixed(2)}%`],
        ['Val Brier / AUC', `${hm.v2_val_brier}→${hm.hybrid_val_brier} · AUC ${hm.hybrid_val_auc}`],
        ['Val ECE / Parity', `${hm.v2_val_ece} → ${hm.hybrid_val_ece} (${hm.max_inference_diff})`],
      ];
      for (const [k, v] of liveCards) {
        const m = h('div', 'stat-mini');
        m.appendChild(h('div', 'stat-mini__k', k));
        m.appendChild(h('div', 'stat-mini__v c-cyan', v));
        grid.appendChild(m);
      }
    }
    bp.appendChild(grid);
    if (s2.findings) {
      for (const txt of [s2.findings.normalWindow, s2.findings.finalMinute, s2.findings.executionReplay]) {
        if (!txt) continue;
        const p = h('p', 'card__sub', txt);
        p.style.marginTop = '10px';
        bp.appendChild(p);
      }
    }
  }

  const ft = document.getElementById('stage2-features-table');
  ft?.replaceChildren();
  if (ft && Array.isArray(s2.v4Features)) {
    ft.appendChild(makeTable(
      ['Idx', 'Feature Key', 'Formula', 'Quantitative Purpose'],
      s2.v4Features.map((f) => [
        `f${f.idx}`,
        { text: f.name, cls: 'c-cyan' },
        { text: f.formula, cls: 'mono-dim' },
        f.role,
      ]),
    ));
  }

  drawStage2WindowBars(document.getElementById('chart-stage2-windows'), norm, fin);

  const wt = document.getElementById('stage2-windows-table');
  wt?.replaceChildren();
  const order = ['up_mid', 'microprice', 'mkt_recal', 'v2_prob_up', 'twap_physics', 'v4_standalone', 'v4_hybrid', 'v4_stack'];
  const wRows = [];
  for (const k of order) {
    const rn = norm[k];
    const rf = fin[k];
    if (!rn) continue;
    wRows.push([
      { text: rn.label, cls: k.startsWith('v4') ? 'c-cyan' : '' },
      `${rn.accuracyPct}%`,
      String(rn.auc),
      String(rn.brier),
      { text: `${rn.skillVsMktPct >= 0 ? '+' : ''}${rn.skillVsMktPct}%`, cls: rn.skillVsMktPct >= 0 ? 'c-pos' : 'c-neg' },
      rf ? `${rf.accuracyPct}%` : '—',
      rf ? String(rf.brier) : '—',
      rf ? { text: `${rf.skillVsMktPct >= 0 ? '+' : ''}${rf.skillVsMktPct}%`, cls: rf.skillVsMktPct >= 0 ? 'c-pos' : 'c-neg' } : '—',
    ]);
  }
  wt?.appendChild(makeTable(
    ['Model', 'Norm Acc', 'Norm AUC', 'Norm Brier', 'Norm Skill', '15–45s Acc', '15–45s Brier', '15–45s Skill'],
    wRows,
  ));

  const rt = document.getElementById('stage2-replay-table');
  rt?.replaceChildren();
  const rRows = [];
  for (const pr of st.tradingReplay || []) {
    for (const [k, mlbl] of [['v2NoGate20f', 'v2 (no Gate 20f)'], ['v2WithGate20f', 'v2 + Gate 20f'], ['v4Standalone', 'v4 Standalone + 20f'], ['v4Hybrid', 'v4 Hybrid + 20f']]) {
      const r = pr[k];
      if (!r) continue;
      rRows.push([
        pr.label,
        mlbl,
        String(r.trades),
        String(r.blockedMarketsBy20f ?? 0),
        r.wrPct != null ? `${r.wrPct}% (BE ${r.breakevenWrPct}%)` : '—',
        r.marginPp != null ? { text: `${r.marginPp >= 0 ? '+' : ''}${r.marginPp}pp`, cls: r.marginPp >= 0 ? 'c-pos' : 'c-neg' } : '—',
        { text: fmtUsd(r.pnlUsd, true), cls: r.pnlUsd >= 0 ? 'c-pos' : 'c-neg' },
        { text: `${r.roiPct >= 0 ? '+' : ''}${r.roiPct}%`, cls: r.roiPct >= 0 ? 'c-pos' : 'c-neg' },
        `${r.pf ?? '—'} · ${fmtUsd(r.maxDdUsd)}`,
      ]);
    }
  }
  rt?.appendChild(makeTable(
    ['Execution Preset', 'Model / Gate', 'Trades', '20f Blk', 'WR (vs BE)', 'Margin', 'PnL ($2/tr)', 'ROI', 'PF · Max DD'],
    rRows,
  ));

  const nrt = document.getElementById('stage2-native-ranks-table');
  nrt?.replaceChildren();
  const ranks = st.featureImportance?.v4NativeAndMicroRanks || [];
  nrt?.appendChild(makeTable(
    ['Rank / 88', 'Feature', 'XGB Gain', 'Share', 'Splits'],
    ranks.map((r) => [
      `#${r.rank}`,
      { text: r.name, cls: r.isChainlinkNative ? 'c-cyan' : '' },
      String(r.gain),
      `${r.gainSharePct}%`,
      String(r.splits),
    ]),
  ));

  const ht = document.getElementById('stage2-hybrid-table');
  ht?.replaceChildren();
  if (ht) {
    const hRows = (st.featureImportance?.v4HybridTop || []).map((r) => [
      { text: r.name, cls: r.isChainlinkNative ? 'c-cyan' : '' },
      r.isChainlinkNative ? 'Chainlink v4' : 'Residual/L2',
      String(r.gain),
      `${r.gainSharePct}%`,
      String(r.splits),
    ]);
    ht.appendChild(makeTable(['Hybrid Feature', 'Type', 'Gain', 'Share', 'Splits'], hRows));
    if (st.stackWeights) {
      const w = st.stackWeights;
      const p = h('p', 'mono-dim',
        `Calibrated Stack Weights: intercept=${w.intercept} · logit(mid)=${w.logitMarketMid} · logit(v2)=${w.logitV2Prod} · basisDrift*100=${w.basisDriftPct100} · crossFeedLead*100=${w.crossFeedLeadPct100} · obImb=${w.orderbookImbalance}`);
      p.style.marginTop = '10px';
      ht.appendChild(p);
    }
  }
}

function renderMonteCarloTab() {
  const mc = state.mc;
  const kpiWrap = document.getElementById('mc-kpis');
  const hdrSub = document.getElementById('mc-hdr-sub');
  const liveBadge = document.getElementById('mc-live-badge');
  const sel = document.getElementById('mc-scenario-select');
  const fanBox = document.getElementById('chart-mc-fan');
  const finalHistBox = document.getElementById('chart-mc-final-hist');
  const ddHistBox = document.getElementById('chart-mc-dd-hist');
  const hzTableBox = document.getElementById('mc-horizons-table');
  const scTableBox = document.getElementById('mc-scenarios-table');
  const methBox = document.getElementById('mc-methodology-panel');

  kpiWrap?.replaceChildren();
  hzTableBox?.replaceChildren();
  scTableBox?.replaceChildren();
  methBox?.replaceChildren();

  if (!mc || !mc.available || !Array.isArray(mc.scenarios) || mc.scenarios.length === 0) {
    const nPaths = mc?.nPaths || 1_000_000;
    if (hdrSub) hdrSub.textContent = `Awaiting settled bot trades before generating ${nPaths.toLocaleString()}-trial simulations.`;
    if (liveBadge) liveBadge.textContent = 'WAITING TRADES';
    fanBox?.replaceChildren(h('div', 'empty-state', 'Adaptive Monte Carlo populates automatically once settled trades are available.'));
    finalHistBox?.replaceChildren();
    ddHistBox?.replaceChildren();
    return;
  }

  const allScenarios = state.mcCustomScenario ? [...mc.scenarios, state.mcCustomScenario] : [...mc.scenarios];
  if (!allScenarios.some((s) => s.id === state.mcScenarioId)) {
    state.mcScenarioId = mc.defaultScenarioId || allScenarios[0].id;
  }
  const activeScenario = allScenarios.find((s) => s.id === state.mcScenarioId) || allScenarios[0];

  if (sel) {
    sel.replaceChildren();
    for (const sc of allScenarios) {
      const opt = h('option', null, sc.label);
      opt.value = sc.id;
      if (sc.id === activeScenario.id) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  document.querySelectorAll('#mc-horizon-switcher .seg').forEach((btn) => {
    btn.classList.toggle('is-active', Number(btn.dataset.horizon) === state.mcHorizon);
  });

  const bankrollIn = document.getElementById('mc-in-bankroll');
  if (bankrollIn && !state.mcBankrollEdited && mc.currentBankroll) {
    bankrollIn.value = String(mc.currentBankroll);
  }

  const st = mc.stats || {};
  const trialStr = activeScenario.nPaths.toLocaleString();
  const hdrTitle = document.getElementById('mc-hdr-title');
  if (hdrTitle) hdrTitle.textContent = `Adaptive Monte Carlo ${(mc.nPaths || activeScenario.nPaths).toLocaleString()}-Trial Simulator`;
  if (hdrSub) {
    hdrSub.textContent =
      `Live data: ${st.nTrades} trades (${st.wins}W–${st.losses}L · WR ${st.empiricalWrPct}% · Post. ${st.bayesianWrPct}% · Avg $${st.avgCostUsd}/tr) · Updated ${fmtTime(mc.generatedAt)}`;
  }
  if (liveBadge) {
    liveBadge.textContent = `${trialStr} TRIALS · ${st.nTrades} TR`;
  }
  const fanTitle = document.getElementById('mc-fan-title');
  if (fanTitle) fanTitle.textContent = `Equity Fan Projection (P5 / P25 / Median / P75 / P95 across ${trialStr} Trials)`;
  const finalHistTitle = document.getElementById('mc-final-hist-title');
  if (finalHistTitle) finalHistTitle.textContent = `Final Bankroll Distribution (${trialStr} Trials)`;
  const ddHistTitle = document.getElementById('mc-dd-hist-title');
  if (ddHistTitle) ddHistTitle.textContent = `Maximum Drawdown Distribution (${trialStr} Trials)`;

  const hData = activeScenario.horizons?.[state.mcHorizon]
    || activeScenario.horizons?.[mc.defaultHorizon]
    || Object.values(activeScenario.horizons || {})[0];
  if (!hData) return;

  const daysHint = st.tradesPerDay && st.tradesPerDay > 0
    ? `~${Math.max(1, Math.round(state.mcHorizon / st.tradesPerDay))} hari (${st.tradesPerDay} tr/hari)`
    : `horizon ${state.mcHorizon.toLocaleString()} trades`;

  const kpiCards = [
    {
      k: `Median Saldo (${state.mcHorizon.toLocaleString()}t)`,
      v: fmtUsd(hData.p50),
      cls: hData.p50 >= activeScenario.startBankroll ? 'c-pos' : 'c-neg',
      hint: `Return ${hData.medianReturnPct >= 0 ? '+' : ''}${hData.medianReturnPct}% · ${daysHint}`,
    },
    {
      k: 'Mean Saldo (Expected)',
      v: fmtUsd(hData.mean),
      cls: hData.mean >= activeScenario.startBankroll ? 'c-cyan' : 'c-neg',
      hint: `Mean Return ${hData.meanReturnPct >= 0 ? '+' : ''}${hData.meanReturnPct}% (Start ${fmtUsd(activeScenario.startBankroll)})`,
    },
    {
      k: 'P5 – P95 Range',
      v: `${fmtUsd(hData.p5)} – ${fmtUsd(hData.p95)}`,
      cls: 'c-cyan',
      hint: `IQR P25–P75: ${fmtUsd(hData.p25)} – ${fmtUsd(hData.p75)} · ES/CVaR95: ${hData.cvar95Final != null ? fmtUsd(hData.cvar95Final) : '—'}`,
    },
    {
      k: 'Prob. Profit / ≥2×',
      v: `${hData.probProfitPct}% / ${hData.probDoublePct}%`,
      cls: hData.probProfitPct >= 85 ? 'c-pos' : hData.probProfitPct >= 60 ? 'c-warn' : 'c-neg',
      hint: `≥5× Capital: ${hData.probFiveXPct}% across ${activeScenario.nPaths.toLocaleString()} trials`,
    },
    {
      k: 'Max Drawdown Risk',
      v: `Med ${hData.medianMaxDdPct}% · P95 ${hData.p95MaxDdPct}%`,
      cls: hData.p95MaxDdPct < 35 ? 'c-pos' : hData.p95MaxDdPct < 55 ? 'c-warn' : 'c-neg',
      hint: `CVaR95 (ES) ${hData.cvar95MaxDdPct ?? '—'}% · P99 ${hData.p99MaxDdPct}% · P(DD≥25%) ${hData.probDdOver25Pct}%`,
    },
    {
      k: 'Ruin Risk (<50% / Blowup)',
      v: `${hData.probRuinHalfPct}% / ${hData.probBankruptPct}%`,
      cls: hData.probRuinHalfPct <= 5 ? 'c-pos' : hData.probRuinHalfPct <= 15 ? 'c-warn' : 'c-neg',
      hint: `Assumed WR ${activeScenario.assumedWrPct}% · Empirical ${st.empiricalWrPct}% (Wilson ${st.wrCiLoPct}–${st.wrCiHiPct}%)`,
    },
  ];
  for (const c of kpiCards) {
    const box = h('div', 'kpi');
    box.appendChild(h('div', 'kpi__label', c.k));
    box.appendChild(h('div', `kpi__val ${c.cls}`, c.v));
    box.appendChild(h('div', 'kpi__hint', c.hint));
    kpiWrap?.appendChild(box);
  }

  const fanSub = document.getElementById('mc-fan-sub');
  if (fanSub) fanSub.textContent = `${activeScenario.description || activeScenario.label} (${daysHint})`;
  const modeBadge = document.getElementById('mc-mode-badge');
  if (modeBadge) {
    modeBadge.textContent = activeScenario.mode === 'compounding'
      ? `COMPOUND ${activeScenario.riskPct}%`
      : activeScenario.mode.toUpperCase();
  }

  drawMonteCarloFanChart(fanBox, activeScenario, state.mcHorizon, st.tradesPerDay);
  drawMonteCarloHistogram(finalHistBox, hData.finalHist, {
    mode: 'bankroll',
    startValue: activeScenario.startBankroll,
    p5: hData.p5,
    p50: hData.p50,
    p95: hData.p95,
    totalPaths: activeScenario.nPaths,
  });
  drawMonteCarloHistogram(ddHistBox, hData.ddHist, {
    mode: 'drawdown',
    p50: hData.medianMaxDdPct,
    p95: hData.p95MaxDdPct,
    totalPaths: activeScenario.nPaths,
  });

  // Horizon scaling table (clickable rows)
  const hTable = makeTable(
    ['Trades', 'Est. Waktu', 'P5', 'Median P50', 'P95', 'Profit %', 'P95 DD %', 'CVaR95 DD %', 'Ruin <50%'],
    (mc.horizons || []).map((hz) => {
      const r = activeScenario.horizons?.[hz];
      if (!r) return [`${hz}`, '—', '—', '—', '—', '—', '—', '—', '—'];
      const estDays = st.tradesPerDay && st.tradesPerDay > 0
        ? `~${Math.max(1, Math.round(hz / st.tradesPerDay))} hari`
        : '—';
      return [
        `${hz.toLocaleString()}t`,
        estDays,
        fmtUsd(r.p5),
        { text: fmtUsd(r.p50), cls: r.p50 >= activeScenario.startBankroll ? 'c-pos' : 'c-neg' },
        fmtUsd(r.p95),
        { text: `${r.probProfitPct}%`, cls: r.probProfitPct >= 85 ? 'c-pos' : 'c-warn' },
        `${r.p95MaxDdPct}%`,
        r.cvar95MaxDdPct != null ? `${r.cvar95MaxDdPct}%` : '—',
        `${r.probRuinHalfPct}%`,
      ];
    }),
  );
  hTable.querySelectorAll('tbody tr').forEach((tr, idx) => {
    const hz = (mc.horizons || [])[idx];
    if (!hz) return;
    tr.style.cursor = 'pointer';
    if (hz === state.mcHorizon) tr.classList.add('mc-row-active');
    tr.addEventListener('click', () => {
      state.mcHorizon = hz;
      renderMonteCarloTab();
    });
  });
  hzTableBox?.appendChild(hTable);

  // Scenarios comparison table (clickable rows)
  const sTable = makeTable(
    ['Scenario', 'WR %', 'Median P50', 'P5 – P95', 'Profit %', 'P95 DD %', 'CVaR95 DD %', 'Ruin <50%'],
    allScenarios.map((sc) => {
      const r = sc.horizons?.[state.mcHorizon];
      if (!r) return [sc.label, '—', '—', '—', '—', '—', '—', '—'];
      return [
        sc.label,
        `${sc.assumedWrPct}%`,
        { text: fmtUsd(r.p50), cls: r.p50 >= sc.startBankroll ? 'c-pos' : 'c-neg' },
        `${fmtUsd(r.p5)} – ${fmtUsd(r.p95)}`,
        { text: `${r.probProfitPct}%`, cls: r.probProfitPct >= 85 ? 'c-pos' : 'c-warn' },
        `${r.p95MaxDdPct}%`,
        r.cvar95MaxDdPct != null ? `${r.cvar95MaxDdPct}%` : '—',
        `${r.probRuinHalfPct}%`,
      ];
    }),
  );
  sTable.querySelectorAll('tbody tr').forEach((tr, idx) => {
    const sc = allScenarios[idx];
    if (!sc) return;
    tr.style.cursor = 'pointer';
    if (sc.id === activeScenario.id) tr.classList.add('mc-row-active');
    tr.addEventListener('click', () => {
      state.mcScenarioId = sc.id;
      renderMonteCarloTab();
    });
  });
  scTableBox?.appendChild(sTable);

  // Methodology & live sync stats grid
  if (methBox) {
    const grid = h('div', 'stat-pair-grid');
    const items = [
      ['Empirical Sample', `${st.nTrades} trades (${st.wins}W–${st.losses}L)`],
      ['Wilson 95% WR CI', `${st.wrCiLoPct}% – ${st.wrCiHiPct}%`],
      ['Bayesian Posterior', `Beta(${st.bayesianAlpha}, ${st.bayesianBeta}) = ${st.bayesianWrPct}%`],
      ['Avg Win / Avg Loss', `+${fmtUsd(st.avgWinUsd)} / -${fmtUsd(st.avgLossUsd)}`],
      ['Avg Cost / Entry', `${fmtUsd(st.avgCostUsd)} (${st.avgEntryCents}¢)`],
      ['Full / Half Kelly', `${st.fullKellyPct}% / ${st.halfKellyPct}%`],
      ['Maker Fill Share', st.makerSharePct != null ? `${st.makerSharePct}% (0 maker fee)` : '—'],
      ['Live Velocity', st.tradesPerDay != null ? `${st.tradesPerDay} trades / 24h` : 'Collecting…'],
    ];
    for (const [k, v] of items) {
      const m = h('div', 'stat-mini');
      m.appendChild(h('div', 'stat-mini__k', k));
      m.appendChild(h('div', 'stat-mini__v', v));
      grid.appendChild(m);
    }
    methBox.appendChild(grid);
    const engNote = mc.engine === 'native-c11' ? ' (C11 native multi-thread · xorshift64* · cached per trade settle)' : '';
    const p = h(
      'p',
      'card__sub',
      `Adaptif otomatis: setiap trade baru yang settled memperbarui bot/data/trade_journal.jsonl -> systemd timer merebuild montecarlo.json (${(mc.nPaths || 1_000_000).toLocaleString()} percobaan × hingga 10.000 trade${engNote}) saat trade baru masuk, dan halaman ini melakukan auto-sync tiap 60 detik. Form Custom What-If di atas menjalankan 10.000 percobaan cepat langsung di browser.`,
    );
    p.style.marginTop = '12px';
    methBox.appendChild(p);
  }
}

function runCustomMonteCarlo() {
  const mc = state.mc;
  if (!mc?.available || !Array.isArray(mc.tradePool) || mc.tradePool.length === 0) return;

  const btn = document.getElementById('btn-mc-run');
  const statusEl = document.getElementById('mc-run-status');
  const bankroll = Math.max(5, Math.min(1_000_000, Number(document.getElementById('mc-in-bankroll')?.value) || mc.currentBankroll || 100));
  const mode = document.getElementById('mc-in-mode')?.value || 'bayesian';
  const riskPct = Math.max(0.5, Math.min(20, Number(document.getElementById('mc-in-risk')?.value) || 3)) / 100;
  const wrShiftPp = Math.max(-15, Math.min(15, Number(document.getElementById('mc-in-shift')?.value) || 0));

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Running 10k…';
  }
  if (statusEl) statusEl.textContent = 'Simulating 10,000 × 10,000 trades…';

  setTimeout(() => {
    try {
      const t0 = performance.now();
      const customSeed = (Date.now() ^ ((Math.random() * 1e9) | 0)) | 0;
      const custom = runMonteCarloScenario({
        id: 'custom_live',
        label: `Custom Live 10k (${mode} · $${bankroll}${mode === 'compounding' ? ` · ${(riskPct * 100).toFixed(1)}%` : ''}${wrShiftPp !== 0 ? ` · ${wrShiftPp >= 0 ? '+' : ''}${wrShiftPp}pp WR` : ''})`,
        description: `Browser-executed 10,000-trial live simulation over ${mc.tradePool.length} settled bot trades (start $${bankroll}, mode=${mode}).`,
        mode: wrShiftPp !== 0 && mode === 'bootstrap' ? 'stress' : mode,
        tradePool: mc.tradePool,
        startBankroll: bankroll,
        nPaths: 10000,
        bayesianAlpha: mc.stats?.bayesianAlpha,
        bayesianBeta: mc.stats?.bayesianBeta,
        riskPct,
        wrShiftPp,
        seed: customSeed,
      });
      const ms = Math.round(performance.now() - t0);
      state.mcCustomScenario = custom;
      state.mcScenarioId = 'custom_live';
      if (statusEl) statusEl.textContent = `10,000 trials × 10,000 trades selesai dalam ${ms}ms`;
      renderMonteCarloTab();
    } catch (err) {
      if (statusEl) statusEl.textContent = `Error: ${err.message}`;
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'Run Custom 10,000 Trials (Browser)';
      }
    }
  }, 20);
}

async function loadAll() {
  const seq = ++loadSeq;
  const asset = state.activeAsset;
  const sfx = assetSuffix(asset);
  const errBox = document.getElementById('banner-error');
  try {
    errBox.classList.add('is-hidden');
    const [site, models, studies, updates, stage2, mc] = await Promise.all([
      fetchJson(`./data/site${sfx}.json`),
      fetchJson(`./data/models${sfx}.json`),
      fetchJson('./data/studies.json'),
      fetchJson('./data/updates.json'),
      asset === 'BTC' ? fetchJson('./data/stage2.json').catch(() => null) : Promise.resolve(null),
      fetchJson(`./data/montecarlo${sfx}.json`).catch(() => null),
    ]);
    if (seq !== loadSeq) return;
    const prevTrades = state.mc?.stats?.nTrades;
    state.site = site;
    state.models = models;
    state.studies = studies;
    state.updates = updates;
    state.stage2 = stage2;
    state.mc = mc;
    if (prevTrades != null && mc?.stats?.nTrades != null && prevTrades !== mc.stats.nTrades) {
      state.mcCustomScenario = null;
    }
    const syncPill = document.getElementById('pill-autosync');
    if (syncPill) {
      syncPill.textContent = `LIVE ${fmtTime(site.generatedAt).replace(/ WIB$/, '')}`;
      syncPill.title = `Auto-sync active (every 60s) · Last build ${site.generatedAt}`;
    }
    renderHeader();
    renderOverview();
    renderMonteCarloTab();
    renderModelsTab();
    renderStage2Tab();
    renderStudiesTab();
    renderUpdatesTab();
  } catch (err) {
    errBox.textContent = `Failed to load study bundle: ${err.message}`;
    errBox.classList.remove('is-hidden');
  }
}

function wireEvents() {
  document.querySelectorAll('#asset-switcher .seg').forEach((btn) => {
    btn.addEventListener('click', () => setAsset(btn.dataset.asset));
  });
  document.querySelectorAll('.tab').forEach((btn) => {
    btn.addEventListener('click', () => setTab(btn.dataset.tab));
  });
  document.getElementById('brand-link')?.addEventListener('click', (e) => {
    e.preventDefault();
    setTab('overview');
  });
  document.getElementById('btn-open-models')?.addEventListener('click', () => setTab('models'));
  document.getElementById('btn-open-mc')?.addEventListener('click', () => setTab('montecarlo'));
  document.getElementById('btn-refresh')?.addEventListener('click', loadAll);
  document.getElementById('mc-scenario-select')?.addEventListener('change', (e) => {
    state.mcScenarioId = e.target.value;
    renderMonteCarloTab();
  });
  document.querySelectorAll('#mc-horizon-switcher .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mcHorizon = Number(btn.dataset.horizon) || 5000;
      renderMonteCarloTab();
    });
  });
  document.getElementById('mc-in-bankroll')?.addEventListener('input', () => {
    state.mcBankrollEdited = true;
  });
  document.getElementById('btn-mc-run')?.addEventListener('click', runCustomMonteCarlo);
  document.getElementById('btn-mc-reset')?.addEventListener('click', () => {
    state.mcCustomScenario = null;
    state.mcBankrollEdited = false;
    state.mcScenarioId = state.mc?.defaultScenarioId || 'live_bayesian_adaptive';
    state.mcHorizon = state.mc?.defaultHorizon || 5000;
    const shiftEl = document.getElementById('mc-in-shift');
    const riskEl = document.getElementById('mc-in-risk');
    const statusEl = document.getElementById('mc-run-status');
    if (shiftEl) shiftEl.value = '0';
    if (riskEl) riskEl.value = '3.0';
    if (statusEl) statusEl.textContent = '';
    renderMonteCarloTab();
  });
  document.querySelectorAll('#metric-switcher .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#metric-switcher .seg').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      state.metricKey = btn.dataset.metric;
      renderModelsTab();
    });
  });
  document.getElementById('model-inspector-select')?.addEventListener('change', (e) => {
    state.selectedModelId = e.target.value;
    renderModelInspector();
  });
  document.querySelectorAll('#feat-mode-switcher .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#feat-mode-switcher .seg').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      state.featMode = btn.dataset.featMode;
      const m = state.models?.models?.find((x) => x.id === state.selectedModelId) || state.models?.models?.[0];
      if (m) renderFeatureExplorer(m);
    });
  });
  document.getElementById('feat-search')?.addEventListener('input', (e) => {
    state.featQuery = e.target.value;
    const m = state.models?.models?.find((x) => x.id === state.selectedModelId) || state.models?.models?.[0];
    if (m) renderFeatureExplorer(m);
  });
  document.querySelectorAll('#preset-slice-switcher .seg').forEach((btn) => {
    btn.addEventListener('click', () => {
      document.querySelectorAll('#preset-slice-switcher .seg').forEach((b) => b.classList.remove('is-active'));
      btn.classList.add('is-active');
      state.presetSlice = btn.dataset.presetSlice;
      renderOosSection();
    });
  });
  document.getElementById('btn-toggle-legacy')?.addEventListener('click', () => {
    state.showLegacyModels = !state.showLegacyModels;
    renderModelsLedger();
  });
  document.getElementById('study-search')?.addEventListener('input', (e) => {
    state.studyQuery = e.target.value;
    renderStudiesTab();
  });
  document.getElementById('update-search')?.addEventListener('input', (e) => {
    state.updateQuery = e.target.value;
    renderUpdatesTab();
  });
  window.addEventListener('hashchange', () => setTab(location.hash.replace('#', '')));
}

setInterval(async () => {
  if (document.hidden) return;
  try {
    const fresh = await fetchJson(`./data/site${assetSuffix(state.activeAsset)}.json`);
    if (fresh?.generatedAt && fresh.generatedAt !== state.site?.generatedAt) {
      await loadAll();
    }
  } catch { /* retry next 60s tick */ }
}, 60_000);

syncAssetSwitcherUi();
wireEvents();
setTab(location.hash.replace('#', '') || 'overview');
loadAll();
