/**
 * Auto-Retrain ML Pipeline — weekly retrain, quality gate, auto-deploy, rollback.
 *
 * Modes:
 *   - Scheduler: `node bot/src/autoRetrain.ts` (long-running, sleeps until RETRAIN_DAY/HOUR)
 *   - Manual:    `node bot/src/autoRetrain.ts --force` (immediate retrain + deploy)
 *   - Dry-run:   `node bot/src/autoRetrain.ts --force --dry-run` (train + gate, no deploy)
 *   - Rollback:  `node bot/src/autoRetrain.ts --rollback` (restore last backup)
 *
 * Pipeline:
 *   1. Read current model metrics (baseline)
 *   2. node fetchFreshMarkets.mts (discover fresh markets + enrich CLOB tick prices)
 *   3. node generateTrainingData.mts --days N (fresh CSV)
 *   4. python trainXGBoost_v3.py --tune --tune-trials N (train XGB + LGB)
 *   5. Quality gate (absolute + relative checks)
 *   6. Backup current → deploy new → PM2 restart bot
 *   7. Write deploy marker for rollback monitor
 *
 * Requires: --env-file=./bot/.env (loaded by PM2 ecosystem or manually)
 */

import { execSync } from 'child_process';
import {
  readFileSync, writeFileSync, copyFileSync, appendFileSync,
  existsSync, mkdirSync, readdirSync, unlinkSync, rmSync,
} from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { createLogger } from './logger.ts';
import { notify } from './monitoring/notifier.ts';
import { resetDriftState } from './monitoring/driftDetector.ts';
import { qualityGate as runQualityGate, type ModelMetrics } from './retrainGate.ts';
import {
  registerModel, appendEvent, renderModelsMd, ensureRegistered, journalDeployment,
} from './modelRegistry.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const log = createLogger('AutoRetrain');

// ── Paths ──
const ROOT = resolve(__dirname, '..', '..');                    // frontend/
const ML_DIR = resolve(ROOT, 'public', 'ml');                  // deployed models
const BACKUP_DIR = resolve(ML_DIR, 'backups');                  // timestamped backups
const TRAINING_DIR = resolve(ROOT, 'backtest', 'ml_training');  // training scripts
const OUTPUT_DIR = resolve(TRAINING_DIR, 'output');             // training output
const DATA_DIR = resolve(__dirname, '..', 'data');              // bot/data/
const LOCK_FILE = resolve(DATA_DIR, 'retrain.lock');
const LOG_FILE = resolve(DATA_DIR, 'retrain_log.jsonl');
const DEPLOY_MARKER = resolve(DATA_DIR, 'last_deploy.json');
// Every trained model + its data and every deploy/rollback is kept here (tracked in git).
const REGISTRY_DIR = resolve(ROOT, 'ml_registry');

const MODEL_FILES = ['xgboost_model.json', 'lightgbm_model.json', 'norm_browser.json'];
const HYBRID_OVERLAY_FILE = 'hybrid_residual_v4.json';

// ── Config from env ──
function envNum(key, def, min = -Infinity, max = Infinity) {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v >= min && v <= max ? v : def;
}

const CFG = {
  dayOfWeek:      envNum('RETRAIN_DAY_OF_WEEK', 0, 0, 6),       // 0=Sunday
  hourUtc:        envNum('RETRAIN_HOUR_UTC', 3, 0, 23),          // 3 AM UTC
  days:           envNum('RETRAIN_DAYS', 180, 30, 1500),
  enrichDays:     envNum('RETRAIN_ENRICH_DAYS', 60, 1, 1500),    // recent Polymarket tick-price refresh window
  fetchPrices:    process.env.RETRAIN_FETCH_PRICES !== 'false',
  requireFreshData: process.env.RETRAIN_REQUIRE_FRESH_DATA !== 'false',
  quantFeatures: process.env.RETRAIN_QUANT_FEATURES !== 'false',
  maxLookupStaleDays: envNum('RETRAIN_LOOKUP_MAX_STALE_DAYS', 7, 1, 180),
  tuneTrials:     envNum('RETRAIN_TUNE_TRIALS', 100, 10, 500),
  minAccuracy:    envNum('RETRAIN_MIN_ACCURACY', 0.70, 0.50, 0.99),
  minAuc:         envNum('RETRAIN_MIN_AUC', 0.80, 0.50, 0.99),
  minHighConfAccuracy: envNum('RETRAIN_MIN_HIGH_CONF_ACCURACY', 0.78, 0.50, 0.99),
  minHighConfCoverage: envNum('RETRAIN_MIN_HIGH_CONF_COVERAGE', 5, 0, 100),
  maxHighConfCoverage: envNum('RETRAIN_MAX_HIGH_CONF_COVERAGE', 98, 1, 100),
  maxCalibrationEce: envNum('RETRAIN_MAX_CALIBRATION_ECE', 0.08, 0, 0.50),
  maxCvTestAccGap: envNum('RETRAIN_MAX_CV_TEST_ACC_GAP', 0.04, 0, 0.30),
  maxTestHoldoutAccGap: envNum('RETRAIN_MAX_TEST_HOLDOUT_ACC_GAP', 0.08, 0, 0.50),
  maxAccDrop:     envNum('RETRAIN_MAX_ACC_DROP', 0.02, 0, 0.20),
  maxAucDrop:     envNum('RETRAIN_MAX_AUC_DROP', 0.01, 0, 0.10),
  requireStrictHoldout: process.env.RETRAIN_REQUIRE_STRICT_HOLDOUT !== 'false',
  // The model must beat the Polymarket price at the same instant (Brier skill > this).
  minMarketSkill: envNum('RETRAIN_MIN_MARKET_SKILL', 0, -1, 1),
};

// ── CLI args ──
const args = process.argv.slice(2);
const FORCE = args.includes('--force');
const DRY_RUN = args.includes('--dry-run');
const ROLLBACK = args.includes('--rollback');
const HELP = args.includes('--help') || args.includes('-h');

if (HELP) {
  console.log(`
Auto-Retrain ML Pipeline

Usage:
  node bot/src/autoRetrain.ts                 Scheduler (long-running, weekly)
  node bot/src/autoRetrain.ts --force         Immediate retrain + deploy
  node bot/src/autoRetrain.ts --force --dry-run  Train + gate check, no deploy
  node bot/src/autoRetrain.ts --rollback      Restore last backup

Env vars (in bot/.env):
  RETRAIN_DAY_OF_WEEK=0   RETRAIN_HOUR_UTC=3    RETRAIN_DAYS=180
  RETRAIN_ENRICH_DAYS=60  RETRAIN_FETCH_PRICES=true
  RETRAIN_REQUIRE_FRESH_DATA=true  RETRAIN_LOOKUP_MAX_STALE_DAYS=7
  RETRAIN_TUNE_TRIALS=100  RETRAIN_MIN_ACCURACY=0.70  RETRAIN_MIN_AUC=0.80
  RETRAIN_MAX_ACC_DROP=0.02  RETRAIN_MAX_AUC_DROP=0.01
`);
  process.exit(0);
}

// ── Lock ──
function acquireLock() {
  if (existsSync(LOCK_FILE)) {
    const lockData = JSON.parse(readFileSync(LOCK_FILE, 'utf-8'));
    const age = Date.now() - lockData.ts;
    if (age < 8 * 60 * 60 * 1000) {  // <8hr: still active (training can take up to 3hr + data gen 10min)
      log.warn(`Retrain already running (locked ${Math.round(age / 60000)}min ago). Skipping.`);
      return false;
    }
    log.warn('Stale lock detected (>6hr). Overriding.');
  }
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  writeFileSync(LOCK_FILE, JSON.stringify({ ts: Date.now(), pid: process.pid }));
  return true;
}

function releaseLock() {
  try { unlinkSync(LOCK_FILE); } catch { /* ignore */ }
}

// ── Audit log ──
function logEntry(entry) {
  if (!existsSync(DATA_DIR)) mkdirSync(DATA_DIR, { recursive: true });
  appendFileSync(LOG_FILE, JSON.stringify({ ...entry, _ts: Date.now() }) + '\n');
}

// ── Read current model metrics ──
/** norm_browser.json feature_pipeline in `dir`; 1 (legacy) when absent or unreadable. */
function readFeaturePipeline(dir: string): number {
  try {
    const v = JSON.parse(readFileSync(resolve(dir, 'norm_browser.json'), 'utf-8')).feature_pipeline;
    return Number.isInteger(v) && v >= 1 ? v : 1;
  } catch {
    return 1;
  }
}

function readCurrentMetrics() {
  const result: ModelMetrics = { xgb: null, lgb: null, ensemble: null };

  for (const [key, file] of [['xgb', 'xgboost_model.json'], ['lgb', 'lightgbm_model.json']]) {
    const p = resolve(ML_DIR, file);
    if (!existsSync(p)) continue;
    try {
      const d = JSON.parse(readFileSync(p, 'utf-8'));
      result[key] = d.metrics ? { ...d.metrics, validation: d.validation } : null;
    } catch { /* skip */ }
  }

  // Ensemble = weighted average using norm_browser weights
  if (result.xgb && result.lgb) {
    const normPath = resolve(ML_DIR, 'norm_browser.json');
    let w = { xgb: 0.45, lgb: 0.55 };
    let norm = null;
    try {
      norm = JSON.parse(readFileSync(normPath, 'utf-8'));
      if (norm.ensemble_weights) w = norm.ensemble_weights;
    } catch { /* use defaults */ }
    result.ensemble = norm?.ensemble_metrics || {
      accuracy: w.xgb * result.xgb.accuracy + w.lgb * result.lgb.accuracy,
      auc: w.xgb * result.xgb.auc + w.lgb * result.lgb.auc,
    };
  } else if (result.xgb) {
    result.ensemble = {
      accuracy: result.xgb.accuracy,
      auc: result.xgb.auc,
      brier_skill_vs_market: result.xgb.brier_skill_vs_market,
    };
  }

  result.featurePipeline = readFeaturePipeline(ML_DIR);
  return result;
}

// ── Read new model metrics (from training output) ──
function readNewMetrics() {
  return readMetricsFrom(OUTPUT_DIR);
}

function readMetricsFrom(dir) {
  const result: ModelMetrics = { xgb: null, lgb: null, ensemble: null };

  for (const [key, file] of [['xgb', 'xgboost_model.json'], ['lgb', 'lightgbm_model.json']]) {
    const p = resolve(dir, file);
    if (!existsSync(p)) continue;
    try {
      const d = JSON.parse(readFileSync(p, 'utf-8'));
      result[key] = d.metrics ? { ...d.metrics, validation: d.validation } : null;
    } catch { /* skip */ }
  }

  if (result.xgb && result.lgb) {
    const normPath = resolve(dir, 'norm_browser.json');
    let w = { xgb: 0.45, lgb: 0.55 };
    let norm = null;
    try {
      norm = JSON.parse(readFileSync(normPath, 'utf-8'));
      if (norm.ensemble_weights) w = norm.ensemble_weights;
    } catch { /* defaults */ }
    result.ensemble = norm?.ensemble_metrics || {
      accuracy: w.xgb * result.xgb.accuracy + w.lgb * result.lgb.accuracy,
      auc: w.xgb * result.xgb.auc + w.lgb * result.lgb.auc,
    };
  } else if (result.xgb) {
    result.ensemble = {
      accuracy: result.xgb.accuracy,
      auc: result.xgb.auc,
      brier_skill_vs_market: result.xgb.brier_skill_vs_market,
    };
  }

  result.featurePipeline = readFeaturePipeline(dir);
  return result;
}

// ── Quality Gate ── (pure logic lives in retrainGate.ts, where it is unit-tested)
function qualityGate(current, fresh) {
  return runQualityGate(current, fresh, CFG);
}

// ── Backup & Deploy ──
function backupCurrent(tag) {
  if (!existsSync(BACKUP_DIR)) mkdirSync(BACKUP_DIR, { recursive: true });

  for (const file of [...MODEL_FILES, HYBRID_OVERLAY_FILE]) {
    const src = resolve(ML_DIR, file);
    if (!existsSync(src)) continue;
    // Timestamped backup
    copyFileSync(src, resolve(BACKUP_DIR, `${tag}_${file}`));
    // Quick-rollback copy
    copyFileSync(src, resolve(BACKUP_DIR, `rollback_${file}`));
  }
  log.info(`Backup saved: ${tag}`);
}

function refreshHybridOverlay() {
  const tapeDir = resolve(TRAINING_DIR, 'tape');
  const buildScript = resolve(TRAINING_DIR, 'buildTapeV4Dataset.mts');
  const exportScript = resolve(TRAINING_DIR, 'exportHybridResidualV4.py');
  if (!existsSync(tapeDir) || !existsSync(buildScript) || !existsSync(exportScript)) {
    log.info('  Hybrid v4 overlay refresh skipped (tape/ or Stage-2 scripts not present)');
    return false;
  }
  try {
    log.info('  Refreshing Pipeline v4 Hybrid Residual overlay against new base model...');
    run(`node "${buildScript}" --skip-network`, { timeout: 15 * 60 * 1000 });
    run(`python "${exportScript}"`, { timeout: 10 * 60 * 1000 });
    log.info('  Hybrid Residual v4 overlay refreshed and parity-verified');
    return true;
  } catch (err) {
    log.warn(`  Hybrid v4 overlay refresh skipped after error (safe fallback active): ${err.message.slice(0, 200)}`);
    return false;
  }
}

function deployNew() {
  for (const file of MODEL_FILES) {
    const src = resolve(OUTPUT_DIR, file);
    const dst = resolve(ML_DIR, file);
    if (!existsSync(src)) {
      log.warn(`Training output missing: ${file} — skipping`);
      continue;
    }
    copyFileSync(src, dst);
    log.info(`Deployed: ${file}`);
  }
}

function pruneBackups(keep = 5) {
  if (!existsSync(BACKUP_DIR)) return;
  const files = readdirSync(BACKUP_DIR).filter(f => f.startsWith('2') && f.includes('_xgboost'));
  const tags = [...new Set(files.map(f => f.split('_xgboost')[0]))].sort();
  if (tags.length <= keep) return;

  const toRemove = tags.slice(0, tags.length - keep);
  for (const tag of toRemove) {
    for (const file of [...MODEL_FILES, HYBRID_OVERLAY_FILE]) {
      const p = resolve(BACKUP_DIR, `${tag}_${file}`);
      try { unlinkSync(p); } catch { /* ignore */ }
    }
  }
  log.info(`Pruned ${toRemove.length} old backup(s)`);
}

function writeDeployMarker(metrics) {
  const marker = {
    deployedAt: Date.now(),
    metrics,
    tradesAtDeploy: 0,  // rollback monitor fills from positionTracker
    accepted: false,
  };
  writeFileSync(DEPLOY_MARKER, JSON.stringify(marker, null, 2));
  log.info('Deploy marker written');
}

// ── Rollback ──
function rollback() {
  log.info('Rolling back to last backup...');
  let restored = 0;
  for (const file of MODEL_FILES) {
    const src = resolve(BACKUP_DIR, `rollback_${file}`);
    const dst = resolve(ML_DIR, file);
    if (!existsSync(src)) {
      log.warn(`Rollback file missing: rollback_${file}`);
      continue;
    }
    copyFileSync(src, dst);
    restored++;
  }
  if (restored === 0) {
    log.error('No rollback files found! Cannot rollback.');
    return false;
  }
  const overlayBak = resolve(BACKUP_DIR, `rollback_${HYBRID_OVERLAY_FILE}`);
  if (existsSync(overlayBak)) {
    copyFileSync(overlayBak, resolve(ML_DIR, HYBRID_OVERLAY_FILE));
    log.info(`Rolled back ${HYBRID_OVERLAY_FILE}`);
  }
  log.info(`Rolled back ${restored} model file(s)`);
  try {
    const id = ensureRegistered(REGISTRY_DIR, ML_DIR, 'autoRetrain rollback', 'live');
    appendEvent(REGISTRY_DIR, { event: 'rolled_back', id, actor: 'autoRetrain' });
    renderModelsMd(REGISTRY_DIR);
  } catch (err) {
    log.warn(`Rollback done, but the model registry could not record it: ${err.message}`);
  }
  return true;
}

function restartBot() {
  if (process.platform === 'linux') {
    try {
      execSync('systemctl is-active --quiet polybtc15-bot.service', { timeout: 5_000, stdio: 'ignore' });
      log.info('Restarting polybtc15-bot.service via systemd...');
      execSync('sudo -n systemctl restart polybtc15-bot.service', { cwd: ROOT, timeout: 30_000, stdio: 'pipe' });
      log.info('Bot restarted via systemd');
      return;
    } catch (err) {
      log.warn(`systemd restart unavailable (${err.message.split('\n')[0]}), trying PM2...`);
    }
  }
  try {
    log.info('Restarting polymarket-bot via PM2...');
    execSync('npx pm2 restart polymarket-bot', { cwd: ROOT, timeout: 30_000, stdio: 'pipe' });
    log.info('Bot restarted');
  } catch (err) {
    log.error(`PM2 restart failed: ${err.message}`);
  }
}

// ── Run shell command ──
function run(cmd, opts: { cwd?: string; timeout?: number } = {}) {
  const { cwd = TRAINING_DIR, timeout = 30 * 60 * 1000 } = opts;
  log.info(`> ${cmd}`);
  const output = execSync(cmd, {
    cwd,
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    encoding: 'utf-8',
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  return output;
}

function assertFreshLookup(path) {
  if (!CFG.requireFreshData) return;
  if (!existsSync(path)) throw new Error(`Polymarket lookup missing: ${path}`);

  const raw = JSON.parse(readFileSync(path, 'utf-8'));
  const rows = Object.entries(raw)
    .map(([ts, entry]: [string, any]) => ({
      ts: Number(ts),
      prices: Array.isArray(entry?.prices) ? entry.prices.length : 0,
    }))
    .filter((x) => Number.isFinite(x.ts) && x.ts > 0);

  if (rows.length === 0) throw new Error('Polymarket lookup has no timestamped markets');
  const latest = Math.max(...rows.map((x) => x.ts));

  const priced = rows.filter((x) => x.prices > 0);
  if (priced.length === 0) throw new Error('Polymarket lookup has no tick-price-enriched markets');
  const latestPriced = Math.max(...priced.map((x) => x.ts));

  const nowSec = Math.floor(Date.now() / 1000);
  const latestAgeDays = (nowSec - latest) / 86400;
  const pricedAgeDays = (nowSec - latestPriced) / 86400;

  log.info(
    `  Lookup freshness: latest=${new Date(latest * 1000).toISOString()} ` +
    `(${latestAgeDays.toFixed(1)}d), latest_with_prices=${new Date(latestPriced * 1000).toISOString()} ` +
    `(${pricedAgeDays.toFixed(1)}d), priced=${priced.length}/${rows.length}`
  );

  if (latestAgeDays > CFG.maxLookupStaleDays) {
    throw new Error(
      `Polymarket lookup stale: latest market is ${latestAgeDays.toFixed(1)}d old ` +
      `(max ${CFG.maxLookupStaleDays}d).`
    );
  }
  if (CFG.fetchPrices && pricedAgeDays > CFG.maxLookupStaleDays) {
    throw new Error(
      `Polymarket lookup tick prices stale: latest priced market is ${pricedAgeDays.toFixed(1)}d old ` +
      `(max ${CFG.maxLookupStaleDays}d).`
    );
  }
}

// ── Main Pipeline ──
async function runPipeline() {
  const startTime = Date.now();
  const tag = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);

  log.info('');
  log.info('='.repeat(50));
  log.info(`  Auto-Retrain Pipeline — ${tag}`);
  log.info(`  Mode: ${DRY_RUN ? 'DRY-RUN' : 'LIVE'}`);
  log.info('='.repeat(50));

  // Step 1: Read current metrics
  log.info('Step 1/7: Reading current model metrics...');
  const currentMetrics = readCurrentMetrics();
  if (currentMetrics.ensemble) {
    log.info(`  Current: acc=${(currentMetrics.ensemble.accuracy * 100).toFixed(2)}% AUC=${currentMetrics.ensemble.auc.toFixed(4)}`);
  } else {
    log.info('  No current model metrics (first deploy)');
  }

  // Step 2: Refresh Polymarket lookup and recent CLOB tick prices.
  log.info('Step 2/7: Refreshing Polymarket lookup + tick prices...');
  const polyLookup = resolve(TRAINING_DIR, 'polymarket_lookup.json');
  let effectiveEnrichDays = CFG.enrichDays;
  if (existsSync(polyLookup)) {
    try {
      const existingRaw = JSON.parse(readFileSync(polyLookup, 'utf-8')) as Record<string, any>;
      let latestPriced = 0;
      for (const [k, entry] of Object.entries(existingRaw)) {
        const ts = Number(k);
        if (Number.isFinite(ts) && ts > latestPriced && Array.isArray(entry?.prices) && entry.prices.length > 0) {
          latestPriced = ts;
        }
      }
      if (latestPriced > 0) {
        const pricedAgeDays = Math.max(0, (Date.now() / 1000 - latestPriced) / 86400);
        effectiveEnrichDays = Math.min(1500, Math.max(CFG.enrichDays, Math.ceil(pricedAgeDays) + 3));
      }
    } catch { /* fallback to CFG.enrichDays */ }
  }
  try {
    const noPricesFlag = CFG.fetchPrices ? '' : ' --no-prices';
    run(`node "${resolve(TRAINING_DIR, 'fetchFreshMarkets.mts')}" --days ${effectiveEnrichDays} --lookup "${polyLookup}"${noPricesFlag}`, {
      timeout: 45 * 60 * 1000,
    });
    log.info('  Lookup labels and tick prices refreshed');
  } catch (err) {
    const msg = `Polymarket data refresh failed: ${err.message.slice(0, 200)}`;
    if (CFG.requireFreshData) throw new Error(msg);
    log.warn(`${msg} (non-fatal because RETRAIN_REQUIRE_FRESH_DATA=false)`);
  }

  assertFreshLookup(polyLookup);

  // Step 3: Generate training data
  log.info('Step 3/7: Generating training data...');
  const polyFlag = existsSync(polyLookup) ? `--polymarket-lookup "${polyLookup}"` : '';
  const quantFlag = CFG.quantFeatures ? '--quant-features' : '';
  run(`node "${resolve(TRAINING_DIR, 'generateTrainingData.mts')}" --days ${CFG.days} ${polyFlag} ${quantFlag}`.trim(), { timeout: 30 * 60 * 1000 });

  // Step 4: Train
  log.info('Step 4/7: Training models (XGB + LGB)...');
  const trainCmd = [
    `python "${resolve(TRAINING_DIR, 'trainXGBoost_v3.py')}"`,
    `--input "${resolve(TRAINING_DIR, 'training_data.csv')}"`,
    `--output-dir "${OUTPUT_DIR}"`,
    '--tune',
    `--tune-trials ${CFG.tuneTrials}`,
    '--holdout-frac 0.125',
    '--recency',
  ].join(' ');
  run(trainCmd, { timeout: 180 * 60 * 1000 });  // 3hr — 100 Optuna trials takes 60-120min on this machine

  // Step 4c: Register the result — every trained model is kept with its data,
  // whether or not it passes the gate. Fails closed: a model that cannot be
  // recorded is not deployed.
  const { manifest: candidate } = registerModel({
    root: REGISTRY_DIR, sourceDir: OUTPUT_DIR, source: `autoRetrain ${tag}`, actor: 'autoRetrain',
    status: 'candidate',
    trainingCsv: resolve(TRAINING_DIR, 'training_data.csv'),
    trainingMeta: resolve(TRAINING_DIR, 'training_data.meta.json'),
    trainingReport: resolve(OUTPUT_DIR, 'training_report.txt'),
    stampSource: true,
    notes: [DRY_RUN ? 'dry-run retrain (not deployed by this run)' : 'retrain'],
  });
  log.info(`  Registered as ${candidate.id} in ml_registry/`);

  // Step 5: Quality gate
  log.info('Step 5/7: Quality gate...');
  const newMetrics = readNewMetrics();
  const gate = qualityGate(currentMetrics, newMetrics);

  for (const c of gate.checks) {
    log.info(`  [${c.pass ? 'PASS' : 'FAIL'}] ${c.name}: ${c.detail}`);
  }
  appendEvent(REGISTRY_DIR, {
    event: 'gate', id: candidate.id, actor: 'autoRetrain', pass: gate.pass,
    checks: gate.checks.map(c => ({ name: c.name, pass: c.pass, detail: c.detail })),
  });
  renderModelsMd(REGISTRY_DIR);

  if (!gate.pass) {
    const msg = `Retrain BLOCKED by quality gate — ${gate.checks.filter(c => !c.pass).map(c => c.name).join(', ')}`;
    log.warn(msg);
    await notify('warn', msg, { key: 'retrain' });
    logEntry({ run: tag, outcome: 'GATE_FAIL', currentMetrics: currentMetrics.ensemble, newMetrics: newMetrics.ensemble, gate: gate.checks, durationMs: Date.now() - startTime });
    return;
  }

  if (DRY_RUN) {
    log.info('DRY-RUN: Quality gate PASSED. Skipping deploy.');
    logEntry({ run: tag, outcome: 'DRY_RUN_PASS', currentMetrics: currentMetrics.ensemble, newMetrics: newMetrics.ensemble, gate: gate.checks, durationMs: Date.now() - startTime });
    return;
  }

  // Step 6: Backup + Deploy + Restart
  log.info('Step 6/7: Backing up current model...');
  backupCurrent(tag);
  pruneBackups(5);

  log.info('Step 6/7: Deploying new model...');
  const previousId = ensureRegistered(REGISTRY_DIR, ML_DIR, 'autoRetrain', 'live');
  deployNew();
  refreshHybridOverlay();
  journalDeployment(REGISTRY_DIR, { id: candidate.id, previousId, actor: 'autoRetrain', target: ML_DIR, backupTag: tag });
  renderModelsMd(REGISTRY_DIR);

  restartBot();

  // Step 7: Deploy marker + reset drift state
  log.info('Step 7/7: Writing deploy marker...');
  writeDeployMarker(newMetrics.ensemble);
  try { resetDriftState(); } catch { /* non-fatal */ }

  const elapsed = Math.round((Date.now() - startTime) / 1000);
  const msg = `Retrain SUCCESS — acc: ${(newMetrics.ensemble.accuracy * 100).toFixed(1)}% AUC: ${newMetrics.ensemble.auc.toFixed(4)} (${elapsed}s)`;
  log.info(msg);
  await notify('info', msg, { key: 'retrain' });
  logEntry({ run: tag, outcome: 'DEPLOYED', currentMetrics: currentMetrics.ensemble, newMetrics: newMetrics.ensemble, gate: gate.checks, durationMs: Date.now() - startTime });
}

// ── Scheduler ──
function msUntilNext() {
  const now = new Date();
  const target = new Date(now);
  target.setUTCHours(CFG.hourUtc, 0, 0, 0);

  // Find next occurrence of target day of week
  const daysAhead = (CFG.dayOfWeek - target.getUTCDay() + 7) % 7;
  target.setUTCDate(target.getUTCDate() + daysAhead);

  // If today is the day but we're past the hour, skip to next week
  if (target <= now) {
    target.setUTCDate(target.getUTCDate() + 7);
  }

  return target.getTime() - now.getTime();
}

async function schedulerLoop() {
  log.info(`Scheduler started: retrain every ${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][CFG.dayOfWeek]} at ${CFG.hourUtc}:00 UTC`);

  while (true) {
    const waitMs = msUntilNext();
    log.info(`Next retrain in ${Math.round(waitMs / 3600000)}h ${Math.round((waitMs % 3600000) / 60000)}m`);

    await new Promise(r => setTimeout(r, waitMs));

    if (!acquireLock()) continue;
    try {
      await runPipeline();
    } catch (err) {
      log.error(`Pipeline failed: ${err.message}`);
      await notify('critical', `Retrain FAILED: ${err.message.slice(0, 200)}`, { key: 'retrain' });
      logEntry({ run: new Date().toISOString(), outcome: 'ERROR', error: err.message.slice(0, 500) });
    } finally {
      releaseLock();
    }
  }
}

// ── Entrypoint ──
async function main() {
  if (ROLLBACK) {
    const ok = rollback();
    if (ok) {
      restartBot();
      await notify('critical', 'ML model ROLLED BACK (manual)', { key: 'retrain' });
      logEntry({ run: new Date().toISOString(), outcome: 'MANUAL_ROLLBACK' });
    }
    process.exit(ok ? 0 : 1);
  }

  if (FORCE) {
    if (!acquireLock()) process.exit(1);
    let ok = true;
    try {
      await runPipeline();
    } catch (err) {
      ok = false;
      log.error(`Pipeline failed: ${err.message}`);
      await notify('critical', `Retrain FAILED: ${err.message.slice(0, 200)}`, { key: 'retrain' });
      logEntry({ run: new Date().toISOString(), outcome: 'ERROR', error: err.message.slice(0, 500) });
    } finally {
      releaseLock();
    }
    process.exit(ok ? 0 : 1);
  }

  // Default: scheduler mode
  await schedulerLoop();
}

main().catch(err => {
  log.error(`Fatal: ${err.message}`);
  releaseLock();
  process.exit(1);
});

// Export for testing
export { readCurrentMetrics, readNewMetrics, qualityGate, rollback, DEPLOY_MARKER };
