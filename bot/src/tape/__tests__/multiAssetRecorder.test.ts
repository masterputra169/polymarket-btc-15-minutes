import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ASSET_PROFILES, resolveAssetProfile } from '../../../../src/config.ts';
import { BookState } from '../bookState.ts';
import { decodeTape, type SnapshotLine } from '../tapeFormat.ts';
import {
  AltTapeChannel,
  buildAltChannelConfig,
  extractMarketFromGammaEvents,
  parseAltAssetList,
} from '../multiAssetRecorder.ts';

const H3 = Date.UTC(2026, 11, 8, 3, 59, 0);

let dir: string;
let puts: Array<{ key: string; body: Uint8Array }>;

function fakeSocket() {
  const up = new BookState();
  const down = new BookState();
  return {
    up,
    down,
    live: true,
    resyncs: 0,
    repairs: 0,
    start: vi.fn(),
    stop: vi.fn(),
    setTokens: vi.fn(),
    fill() {
      up.applySnapshot([{ price: '0.52', size: '15' }], [{ price: '0.54', size: '18' }], Date.now());
      down.applySnapshot([{ price: '0.46', size: '12' }], [{ price: '0.48', size: '14' }], Date.now());
    },
  };
}

function allLines() {
  const out: any[] = [];
  for (const day of existsSync(dir) ? readdirSync(dir) : []) {
    for (const f of readdirSync(join(dir, day))) {
      out.push(...decodeTape(readFileSync(join(dir, day, f))).lines);
    }
  }
  for (const p of puts) out.push(...decodeTape(p.body).lines);
  return out.sort((a, b) => a.t - b.t);
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(H3);
  dir = mkdtempSync(join(tmpdir(), 'alt-tape-'));
  puts = [];
});

afterEach(() => {
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

describe('multi-asset profile and tape isolation', () => {
  test('resolveAssetProfile preserves BTC defaults and sets 0.01 taker fee for ETH/SOL', () => {
    expect(resolveAssetProfile(undefined)).toEqual(ASSET_PROFILES.BTC);
    expect(resolveAssetProfile('btc').takerFeeRate).toBe(0.05);
    expect(resolveAssetProfile('eth')).toMatchObject({ code: 'ETH', seriesId: '10191', takerFeeRate: 0.01, tapePrefix: 'eth15/tape/' });
    expect(resolveAssetProfile('SOL')).toMatchObject({ code: 'SOL', seriesId: '10423', takerFeeRate: 0.01, tapePrefix: 'sol15/tape/' });
  });

  test('parseAltAssetList excludes BTC and buildAltChannelConfig pins asset prefix', () => {
    const list = parseAltAssetList('BTC,ETH,SOL,eth');
    expect(list.map(p => p.code)).toEqual(['ETH', 'SOL']);

    expect(() => buildAltChannelConfig(ASSET_PROFILES.BTC, {})).toThrow(/refuses BTC/);

    const solCfg = buildAltChannelConfig(ASSET_PROFILES.SOL, {
      TAPE_S3_ENDPOINT: 'https://acct.r2.cloudflarestorage.com',
      TAPE_S3_BUCKET: 'poly-tape',
      TAPE_S3_ACCESS_KEY_ID: 'key',
      TAPE_S3_SECRET_ACCESS_KEY: 'secret',
      TAPE_S3_PREFIX: 'btc15/tape/', // must be overridden cleanly
    });
    expect(solCfg.s3?.prefix).toBe('sol15/tape/');
    expect(solCfg.dir).toContain('tape-sol');
  });

  test('extractMarketFromGammaEvents pulls active ETH/SOL tokens', () => {
    const m = extractMarketFromGammaEvents([
      {
        markets: [
          {
            slug: 'sol-updown-15m-1796684400',
            conditionId: '0xcond',
            eventStartTime: new Date(H3 - 10_000).toISOString(),
            endDate: new Date(H3 + 890_000).toISOString(),
            outcomes: JSON.stringify(['Up', 'Down']),
            clobTokenIds: JSON.stringify(['tok-up', 'tok-dn']),
          },
        ],
      },
    ], H3);
    expect(m).toMatchObject({
      slug: 'sol-updown-15m-1796684400',
      conditionId: '0xcond',
      upTokenId: 'tok-up',
      downTokenId: 'tok-dn',
    });
  });

  test('records 1 Hz sub-$100 SOL snapshots, resolves exact PTB, and uploads under sol15/tape/', async () => {
    const socket = fakeSocket();
    const cfg = {
      ...buildAltChannelConfig(ASSET_PROFILES.SOL, {
        TAPE_S3_ENDPOINT: 'https://x.r2.cloudflarestorage.com',
        TAPE_S3_BUCKET: 'poly-tape',
        TAPE_S3_ACCESS_KEY_ID: 'accesskey',
        TAPE_S3_SECRET_ACCESS_KEY: 'secretkey',
      }),
      dir,
      intervalMs: 1_000,
      flushMs: 10_000,
      uploadEveryMs: 300_000,
      minFreeBytes: 0,
    };
    const store = {
      put: vi.fn(async (key: string, body: Uint8Array) => { puts.push({ key, body }); }),
      get: vi.fn(),
      list: vi.fn(),
    };
    const ch = new AltTapeChannel({
      config: cfg,
      store: store as any,
      socket: socket as any,
      now: () => Date.now(),
      getFeeds: () => ({ binance: 59.72349, polyLive: 59.71123, twap: 59.68891, twapTs: H3 }),
      replayTwap: vi.fn(),
      getTwapAt: (ts) => (ts === H3 ? 59.6889 : null),
      fetchWindow: async () => null,
    });

    ch.start();
    ch.setMarket({
      slug: 'sol-updown-15m-1',
      conditionId: '0x1',
      upTokenId: 'UP',
      downTokenId: 'DN',
      startMs: H3,
      endMs: H3 + 900_000,
    });
    socket.fill();
    await vi.advanceTimersByTimeAsync(61_000); // crosses 04:00:00 -> rollover upload
    ch.stop();

    expect(store.put).toHaveBeenCalledTimes(1);
    expect(puts[0].key.startsWith('sol15/tape/')).toBe(true);
    const snaps = allLines().filter(l => l.k === 's') as SnapshotLine[];
    expect(snaps.length).toBeGreaterThanOrEqual(60);
    expect(snaps[0]).toMatchObject({
      m: 'sol-updown-15m-1',
      ok: 1,
      btc: 59.7235,
      pl: 59.7112,
      ptb: 59.6889,
      ps: 'chainlink_twap',
      tw: 59.6889,
    });
  });
});
