import { describe, test, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveRegistryDir } from '../ml/modelProfiles.ts';

const ROOT = resolve(fileURLToPath(import.meta.url), '..', '..', '..', '..');

function probeEnv(envOverrides: Record<string, string>) {
  const code = `
    import { ASSET_PROFILES, CONFIG, BOT_CONFIG } from './bot/src/config.ts';
    import { POLY_TAKER_FEE_RATE } from './src/config.ts';
    console.log(JSON.stringify({
      symbol: CONFIG.symbol,
      seriesId: CONFIG.polymarket.seriesId,
      seriesSlug: CONFIG.polymarket.seriesSlug,
      fee: POLY_TAKER_FEE_RATE,
      agg: CONFIG.chainlink.btcUsdAggregator,
      dataDir: BOT_CONFIG.dataDir,
      stateFile: BOT_CONFIG.stateFile,
      modelPath: BOT_CONFIG.modelPath,
      normPath: BOT_CONFIG.normPath,
      hasProfiles: Boolean(ASSET_PROFILES.ETH && ASSET_PROFILES.SOL),
    }));
  `;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: ROOT,
    env: { ...process.env, ...envOverrides },
    encoding: 'utf8',
    timeout: 10_000,
  });
  return JSON.parse(out.trim().split('\n').pop()!);
}

describe('multi-asset bot config overrides', () => {
  test('ETH ASSET profile + BOT_DATA_DIR + ML_MODEL_DIR isolate bot paths and fee rate cleanly', () => {
    const ethDir = resolve(ROOT, 'bot', 'data-eth');
    const ethMl = resolve(ROOT, 'public', 'ml-eth');
    const res = probeEnv({
      ASSET: 'ETH',
      DRY_RUN: 'true',
      BOT_DATA_DIR: ethDir,
      ML_MODEL_DIR: ethMl,
    });
    expect(res).toMatchObject({
      symbol: 'ETHUSDT',
      seriesId: '10191',
      seriesSlug: 'eth-updown-15m',
      fee: 0.01,
      agg: '',
      dataDir: ethDir,
      stateFile: resolve(ethDir, 'state.json'),
      modelPath: resolve(ethMl, 'xgboost_model.json'),
      normPath: resolve(ethMl, 'norm_browser.json'),
      hasProfiles: true,
    });
  });

  test('SOL ASSET profile sets 0.01 taker fee and sol-updown-15m', () => {
    const res = probeEnv({ ASSET: 'sol', DRY_RUN: 'true' });
    expect(res).toMatchObject({
      symbol: 'SOLUSDT',
      seriesId: '10423',
      seriesSlug: 'sol-updown-15m',
      fee: 0.01,
      agg: '',
    });
  });

  test('resolveRegistryDir isolates ETH and SOL registries and honors ML_REGISTRY_DIR override', () => {
    expect(resolveRegistryDir(ROOT, {})).toBe(resolve(ROOT, 'ml_registry'));
    expect(resolveRegistryDir(ROOT, { ASSET: 'BTC' })).toBe(resolve(ROOT, 'ml_registry'));
    expect(resolveRegistryDir(ROOT, { ASSET: 'ETH' })).toBe(resolve(ROOT, 'ml_registry_eth'));
    expect(resolveRegistryDir(ROOT, { ASSET: 'sol' })).toBe(resolve(ROOT, 'ml_registry_sol'));
    const custom = resolve(ROOT, 'custom_reg');
    expect(resolveRegistryDir(ROOT, { ASSET: 'ETH', ML_REGISTRY_DIR: custom })).toBe(custom);
  });
});
