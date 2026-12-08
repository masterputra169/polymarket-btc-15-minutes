/**
 * Lightweight multi-asset 1 Hz market tape recorder for alt 15m series (ETH, SOL).
 *
 * Isolates alt-asset L2 orderbook + trade prints + Chainlink 60s TWAP/spot + Binance spot
 * recording into per-asset local directories (`bot/data/tape-eth`, `bot/data/tape-sol`) and
 * per-asset R2 prefixes (`eth15/tape/`, `sol15/tape/`). Never touches `btc15/tape/` or the
 * BTC bot's state directory.
 *
 * Shares ONE Binance combined bookTicker WS and ONE authenticated PolyBolt WS across all
 * configured alt assets to keep memory and connection counts minimal on small VPS hosts.
 */

import { readFileSync } from 'fs';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { WebSocket } from 'ws';
import { ASSET_PROFILES, resolveAssetProfile, type AssetCode, type AssetProfile } from '../../../src/config.ts';
import { flattenEventMarkets, pickLatestLiveMarket, type GammaMarket } from '../../../src/data/polymarket.ts';
import { createLogger } from '../logger.ts';
import { envInt } from '../utils/env.ts';
import { fetchJsonWithPolymarketDoh } from '../services/polymarketHttp.ts';
import { fetchTwapWindowPrice, type TwapWindowPrice } from '../adapters/twapWindowPrice.ts';
import { resolveExactPtb } from '../engines/ptbResolver.ts';
import {
  POLYBOLT_CRYPTO_CHANNEL,
  POLYBOLT_DEFAULT_URL,
  POLYBOLT_TWAP_CHANNEL,
  backoffDelayMs,
  buildAuthFrame,
  buildSubscribeFrame,
  extractPolyBoltTicks,
  pickCredentials,
} from '../streams/polyboltWs.ts';
import { TickStore } from '../streams/tickStore.ts';
import { ClobTapeSocket, type TradeEvent } from './clobTapeSocket.ts';
import { createS3Store, describeStore, readS3Config, type S3Config, type S3Store } from './s3Store.ts';
import { hourStamp, makeBootId, type SnapshotLine } from './tapeFormat.ts';
import { TapeWriter } from './tapeWriter.ts';

const log = createLogger('AltTape');
const __dirname = dirname(fileURLToPath(import.meta.url));

const DEFAULT_DATA_ROOT = resolve(__dirname, '..', '..', 'data');
const GAMMA_BASE = 'https://gamma-api.polymarket.com';
const BINANCE_COMBINED_BASE = 'wss://data-stream.binance.vision/stream?streams=';
const BINANCE_HEARTBEAT_DEAD_MS = 25_000;
const BINANCE_HEARTBEAT_CHECK_MS = 5_000;
const POLYBOLT_STALL_MS = 35_000;
const DISCOVERY_INTERVAL_MS = 10_000;
const UPLOAD_BACKOFF_MAX_MS = 60 * 60_000;
const TICK_KEEP_MS = 20 * 60_000;

export interface AltTapeMarket {
  slug: string;
  conditionId: string | null;
  upTokenId: string;
  downTokenId: string;
  startMs: number | null;
  endMs: number | null;
}

export interface AltFeedSnapshot {
  binance: number | null;
  polyLive: number | null;
  twap: number | null;
  twapTs: number | null;
}

export interface AltTapeChannelConfig {
  profile: AssetProfile;
  dir: string;
  intervalMs: number;
  depth: number;
  flushMs: number;
  uploadEveryMs: number;
  maxLocalBytes: number;
  minFreeBytes: number;
  s3: S3Config | null;
  s3Problem: string | null;
}

export interface AltTapeChannelDeps {
  config: AltTapeChannelConfig;
  getFeeds: () => AltFeedSnapshot;
  replayTwap: (reason: string) => void;
  getTwapAt: (ts: number) => number | null;
  fetchWindow?: (startMs: number, endMs: number, symbol: string) => Promise<TwapWindowPrice | null>;
  store?: S3Store | null;
  socket?: ClobTapeSocket;
  now?: () => number;
}

export interface AltTapeStatus {
  asset: AssetCode;
  market: string | null;
  bookLive: boolean;
  ptb: number | null;
  ptbSource: string | null;
  snaps: number;
  liveSnaps: number;
  trades: number;
  uploaded: number;
  uploadedBytes: number;
  lastUploadError: string | null;
  errors: number;
}

export function roundDp(x: number | null | undefined, dp = 4): number | null {
  if (x === null || x === undefined || !Number.isFinite(x)) return null;
  const f = 10 ** dp;
  return Math.round(x * f) / f;
}

/**
 * Parse comma-separated alt asset list (e.g. `ETH,SOL`). Always excludes `BTC`
 * so the alt recorder never competes with or overwrites `polybtc15-bot`.
 */
export function parseAltAssetList(raw?: string): AssetProfile[] {
  const tokens = String(raw ?? 'ETH,SOL')
    .split(',')
    .map(s => s.trim().toUpperCase())
    .filter(Boolean);
  const seen = new Set<AssetCode>();
  const out: AssetProfile[] = [];
  for (const tok of tokens) {
    if (tok !== 'ETH' && tok !== 'SOL') continue;
    const p = resolveAssetProfile(tok);
    if (!seen.has(p.code)) {
      seen.add(p.code);
      out.push(p);
    }
  }
  return out.length > 0 ? out : [ASSET_PROFILES.ETH, ASSET_PROFILES.SOL];
}

/**
 * Build isolated per-asset tape configuration. Explicitly pins `s3.prefix` to
 * `profile.tapePrefix` (`eth15/tape/` or `sol15/tape/`) and refuses `btc15/tape/`.
 */
export function buildAltChannelConfig(
  profile: AssetProfile,
  env: Record<string, string | undefined> = process.env,
  dataRoot = DEFAULT_DATA_ROOT,
): AltTapeChannelConfig {
  if (profile.tapePrefix === 'btc15/tape/' || profile.code === 'BTC') {
    throw new Error(`Alt tape recorder refuses BTC prefix (${profile.tapePrefix})`);
  }
  const { config: baseS3, problem } = readS3Config({ ...env, TAPE_S3_PREFIX: profile.tapePrefix });
  const s3 = baseS3 ? { ...baseS3, prefix: profile.tapePrefix } : null;
  const resolvedDataRoot = env.ALT_TAPE_DATA_ROOT ? resolve(env.ALT_TAPE_DATA_ROOT) : dataRoot;
  return {
    profile,
    dir: resolve(resolvedDataRoot, `tape-${profile.code.toLowerCase()}`),
    intervalMs: envInt(env.TAPE_INTERVAL_MS, 1_000, 250, 60_000),
    depth: envInt(env.TAPE_DEPTH, 10, 1, 50),
    flushMs: envInt(env.TAPE_FLUSH_MS, 60_000, 5_000, 600_000),
    uploadEveryMs: envInt(env.TAPE_UPLOAD_EVERY_MS, 300_000, 30_000, 3_600_000),
    maxLocalBytes: envInt(env.ALT_TAPE_MAX_LOCAL_MB, 500, 50, 50_000) * 1024 * 1024,
    minFreeBytes: envInt(env.TAPE_MIN_FREE_MB, 500, 50, 100_000) * 1024 * 1024,
    s3,
    s3Problem: problem,
  };
}

function parseJsonArray(raw: unknown): unknown[] {
  if (Array.isArray(raw)) return raw;
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

function parseMs(v: unknown): number | null {
  if (!v) return null;
  if (typeof v !== 'string' && typeof v !== 'number') return null;
  const ms = new Date(v).getTime();
  return Number.isFinite(ms) ? ms : null;
}

/** Extract the current live UP/DOWN market tokens from a Gamma `/events` array. */
export function extractMarketFromGammaEvents(events: unknown, nowMs = Date.now()): AltTapeMarket | null {
  const markets = flattenEventMarkets(events);
  const market = pickLatestLiveMarket(markets, nowMs) as GammaMarket | null;
  if (!market || typeof market.slug !== 'string' || !market.slug) return null;

  const outcomes = parseJsonArray(market.outcomes);
  const tokenIds = parseJsonArray(market.clobTokenIds);
  let upTokenId = '';
  let downTokenId = '';
  for (let i = 0; i < outcomes.length; i++) {
    const label = String(outcomes[i] ?? '').trim().toLowerCase();
    const id = tokenIds[i] ? String(tokenIds[i]).trim() : '';
    if (!id) continue;
    if (label === 'up') upTokenId = id;
    else if (label === 'down') downTokenId = id;
  }
  if (!upTokenId || !downTokenId) return null;

  const startMs = parseMs(market.eventStartTime ?? market.startTime ?? market.startDate);
  const endMs = parseMs(market.endDate);
  const conditionId = typeof market.conditionId === 'string' && market.conditionId ? market.conditionId : null;
  return { slug: market.slug, conditionId, upTokenId, downTokenId, startMs, endMs };
}

export class AltTapeChannel {
  readonly profile: AssetProfile;
  private readonly cfg: AltTapeChannelConfig;
  private readonly writer: TapeWriter;
  private readonly socket: ClobTapeSocket;
  private readonly store: S3Store | null;
  private readonly now: () => number;
  private readonly getFeeds: () => AltFeedSnapshot;
  private readonly replayTwap: (reason: string) => void;
  private readonly getTwapAt: (ts: number) => number | null;
  private readonly fetchWindow: (startMs: number, endMs: number, symbol: string) => Promise<TwapWindowPrice | null>;

  private timers: ReturnType<typeof setInterval>[] = [];
  private market: AltTapeMarket | null = null;
  private ptb: number | null = null;
  private ptbSource: string | null = null;
  private ptbRunId = 0;
  private hour: string;
  private snaps = 0;
  private okSnaps = 0;
  private trades = 0;
  private resyncs = 0;
  private uploaded = 0;
  private uploadedBytes = 0;
  private lastUploadError: string | null = null;
  private errors = 0;
  private lastErrLogMs = 0;
  private uploading = false;
  private uploadBackoffMs = 0;
  private nextUploadAt = 0;
  private started = false;

  constructor(deps: AltTapeChannelDeps) {
    this.cfg = deps.config;
    this.profile = deps.config.profile;
    this.now = deps.now ?? Date.now;
    this.getFeeds = deps.getFeeds;
    this.replayTwap = deps.replayTwap;
    this.getTwapAt = deps.getTwapAt;
    this.fetchWindow = deps.fetchWindow ?? ((s, e, sym) => fetchTwapWindowPrice(s, e, { symbol: sym }));
    this.writer = new TapeWriter({
      dir: this.cfg.dir,
      bootId: makeBootId(this.now()),
      maxLocalBytes: this.cfg.maxLocalBytes,
      minFreeBytes: this.cfg.minFreeBytes,
      now: this.now,
    });
    this.store = deps.store !== undefined ? deps.store : this.cfg.s3 ? createS3Store(this.cfg.s3) : null;
    this.socket = deps.socket ?? new ClobTapeSocket({
      onTrade: (t) => this.onTrade(t),
      onEvent: (ev, note) => this.onEvent(ev, note),
      now: this.now,
    });
    this.hour = hourStamp(this.now());
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    const every = (ms: number, fn: () => void) => {
      const t = setInterval(fn, ms);
      t.unref?.();
      this.timers.push(t);
    };
    every(this.cfg.intervalMs, () => this.sample());
    every(this.cfg.flushMs, () => this.flushNow());
    every(this.cfg.uploadEveryMs, () => { void this.uploadRound(); });
    this.socket.start();
    const dest = this.store && this.cfg.s3 ? describeStore(this.cfg.s3) : 'local only';
    log.info(`[${this.profile.code}] tape started: ${this.cfg.intervalMs}ms depth=${this.cfg.depth} dir=${this.cfg.dir} -> ${dest}`);
    const bootUpload = setTimeout(() => { void this.uploadRound(); }, 30_000);
    bootUpload.unref?.();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.ptbRunId++;
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.socket.stop();
    this.flushNow();
  }

  setMarket(m: AltTapeMarket): void {
    try {
      if (!m.upTokenId || !m.downTokenId) return;
      if (this.market && this.market.slug === m.slug && this.market.upTokenId === m.upTokenId && this.market.downTokenId === m.downTokenId) {
        return;
      }
      this.market = { ...m };
      this.ptb = null;
      this.ptbSource = null;
      this.writer.push({
        k: 'm',
        t: this.now(),
        m: m.slug,
        cid: m.conditionId,
        up: m.upTokenId,
        dn: m.downTokenId,
        start: m.startMs,
        end: m.endMs,
      });
      this.socket.setTokens(m.upTokenId, m.downTokenId);

      const runId = ++this.ptbRunId;
      if (m.startMs != null && m.endMs != null) {
        void resolveExactPtb(m.startMs, m.endMs, {
          tickAt: (ts) => this.getTwapAt(ts),
          replay: (reason) => this.replayTwap(`${this.profile.code}: ${reason}`),
          fetchWindow: (s, e) => this.fetchWindow(s, e, this.profile.twapApiSymbol),
          isCurrent: () => this.started && this.ptbRunId === runId && this.market?.slug === m.slug,
          onExact: (value, source) => {
            if (!this.started || this.ptbRunId !== runId || this.market?.slug !== m.slug) return;
            this.ptb = value;
            this.ptbSource = source;
            log.info(`[${this.profile.code}] PTB resolved ${m.slug}: ${value} (${source})`);
          },
          onGiveUp: (reason) => {
            log.warn(`[${this.profile.code}] PTB unresolved for ${m.slug}: ${reason}`);
          },
        });
      }
    } catch (err) {
      this.recordError('setMarket', err);
    }
  }

  /** Trigger a manual upload pass (used on rollover or shutdown tests). */
  async uploadRound(): Promise<void> {
    if (!this.store || !this.cfg.s3 || this.uploading) return;
    if (this.now() < this.nextUploadAt) return;
    this.uploading = true;
    try {
      this.flushNow();
      for (const f of this.writer.completedFiles()) {
        let body: Buffer;
        try {
          body = readFileSync(f.path);
        } catch (err) {
          if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') continue;
          throw err;
        }
        try {
          await this.store.put(`${this.cfg.s3.prefix}${f.rel}`, body);
          this.writer.remove(f);
          this.uploaded++;
          this.uploadedBytes += f.bytes;
          this.uploadBackoffMs = 0;
          this.lastUploadError = null;
          log.info(`[${this.profile.code}] Tape uploaded ${this.cfg.s3.prefix}${f.rel}`);
        } catch (err) {
          this.uploadBackoffMs = this.uploadBackoffMs ? Math.min(UPLOAD_BACKOFF_MAX_MS, this.uploadBackoffMs * 2) : 60_000;
          this.nextUploadAt = this.now() + this.uploadBackoffMs;
          this.lastUploadError = (err as Error)?.message ?? String(err);
          log.warn(`[${this.profile.code}] Tape upload failed for ${f.rel}: ${this.lastUploadError}`);
          return;
        }
      }
    } catch (err) {
      this.recordError('upload', err);
    } finally {
      this.uploading = false;
    }
  }

  status(): AltTapeStatus {
    return {
      asset: this.profile.code,
      market: this.market?.slug ?? null,
      bookLive: this.socket.live && this.socket.up.valid && this.socket.down.valid,
      ptb: this.ptb,
      ptbSource: this.ptbSource,
      snaps: this.snaps,
      liveSnaps: this.okSnaps,
      trades: this.trades,
      uploaded: this.uploaded,
      uploadedBytes: this.uploadedBytes,
      lastUploadError: this.lastUploadError,
      errors: this.errors,
    };
  }

  private onTrade(t: TradeEvent): void {
    try {
      this.trades++;
      this.writer.push({
        k: 'x',
        t: t.recvMs,
        m: this.market?.slug ?? null,
        o: t.side,
        p: t.price,
        q: t.size,
        sd: t.orderSide,
        st: t.serverTs,
      });
    } catch (err) {
      this.recordError('onTrade', err);
    }
  }

  private onEvent(ev: string, note?: string): void {
    try {
      if (ev === 'resync') this.resyncs++;
      this.writer.push(note ? { k: 'i', t: this.now(), ev, note: note.slice(0, 200) } : { k: 'i', t: this.now(), ev });
    } catch (err) {
      this.recordError('onEvent', err);
    }
  }

  private sample(): void {
    try {
      const now = this.now();
      const hr = hourStamp(now);
      if (hr !== this.hour) this.closeHour(hr);

      const feeds = this.getFeeds();
      const ok = this.socket.live && this.socket.up.valid && this.socket.down.valid;
      const line: SnapshotLine = {
        k: 's',
        t: now,
        m: this.market?.slug ?? null,
        ok: ok ? 1 : 0,
        btc: roundDp(feeds.binance, 4),
        cl: null,
        pl: roundDp(feeds.polyLive, 4),
        ptb: roundDp(this.ptb, 4),
        ps: this.ptbSource,
      };
      if (feeds.twap != null) {
        line.tw = roundDp(feeds.twap, 4);
        line.twt = feeds.twapTs ?? null;
      }
      if (this.socket.up.valid) {
        line.u = this.socket.up.top(this.cfg.depth);
        line.ua = now - this.socket.up.updatedMs;
      }
      if (this.socket.down.valid) {
        line.d = this.socket.down.top(this.cfg.depth);
        line.da = now - this.socket.down.updatedMs;
      }
      this.writer.push(line);
      this.snaps++;
      if (ok) this.okSnaps++;
    } catch (err) {
      this.recordError('sample', err);
    }
  }

  private closeHour(next: string): void {
    const pct = this.snaps ? ((this.okSnaps / this.snaps) * 100).toFixed(1) : '0.0';
    log.info(`[${this.profile.code}] Tape ${this.hour}Z: ${this.snaps} snaps (${pct}% live), ${this.trades} trades, ${this.resyncs} resyncs`);
    this.hour = next;
    this.snaps = 0;
    this.okSnaps = 0;
    this.trades = 0;
    this.resyncs = 0;
    this.flushNow();
    void this.uploadRound();
  }

  private flushNow(): void {
    try {
      this.writer.flush();
    } catch (err) {
      this.recordError('flush', err);
    }
  }

  private recordError(where: string, err: unknown): void {
    this.errors++;
    const now = this.now();
    if (now - this.lastErrLogMs > 60_000) {
      this.lastErrLogMs = now;
      log.warn(`[${this.profile.code}] ${where} failed (${this.errors} errors): ${(err as Error)?.message ?? err}`);
    }
  }
}

/** Shared Binance combined bookTicker stream for all alt assets. */
class SharedBinanceTickerStream {
  private readonly prices = new Map<string, number>();
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private hbTimer: ReturnType<typeof setInterval> | null = null;
  private lastMsgMs = 0;
  private reconnectMs = 1_000;
  private stopped = true;
  private readonly url: string;

  constructor(profiles: AssetProfile[]) {
    const streams = profiles.map(p => `${p.binanceStream}@bookTicker`).join('/');
    this.url = `${BINANCE_COMBINED_BASE}${streams}`;
  }

  getPrice(binanceStream: string): number | null {
    return this.prices.get(binanceStream.toLowerCase()) ?? null;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
    if (this.ws) { try { this.ws.close(); } catch { /* noop */ } this.ws = null; }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = this.reconnectMs;
    this.reconnectMs = Math.min(15_000, this.reconnectMs * 2);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.open(); }, delay);
    this.reconnectTimer.unref?.();
  }

  private open(): void {
    if (this.stopped) return;
    let socket: WebSocket;
    try {
      socket = new WebSocket(this.url);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.lastMsgMs = Date.now();
    socket.on('open', () => {
      if (this.ws !== socket) return;
      this.reconnectMs = 1_000;
      this.lastMsgMs = Date.now();
      log.info(`Binance combined ticker connected: ${this.url}`);
      if (this.hbTimer) clearInterval(this.hbTimer);
      this.hbTimer = setInterval(() => {
        if (this.ws === socket && Date.now() - this.lastMsgMs > BINANCE_HEARTBEAT_DEAD_MS) {
          log.warn('Binance combined ticker silent — reconnecting');
          try { socket.terminate(); } catch { /* noop */ }
        }
      }, BINANCE_HEARTBEAT_CHECK_MS);
      this.hbTimer.unref?.();
    });
    socket.on('message', (raw) => {
      this.lastMsgMs = Date.now();
      try {
        const msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString());
        const d = msg?.data ?? msg;
        const sym = typeof d?.s === 'string' ? d.s.toLowerCase() : '';
        const b = Number(d?.b);
        const a = Number(d?.a);
        if (sym && Number.isFinite(b) && Number.isFinite(a) && b > 0 && a >= b) {
          this.prices.set(sym, (b + a) / 2);
        }
      } catch { /* ignore malformed frame */ }
    });
    socket.on('close', () => {
      if (this.ws === socket) {
        this.ws = null;
        if (this.hbTimer) { clearInterval(this.hbTimer); this.hbTimer = null; }
        this.scheduleReconnect();
      }
    });
    socket.on('error', () => { try { socket.close(); } catch { /* noop */ } });
  }
}

/** Single multiplexed PolyBolt WebSocket carrying TWAP + Chainlink spot for all alt assets. */
class SharedPolyBoltStream {
  private readonly twapStores = new Map<string, TickStore>();
  private readonly spotStores = new Map<string, TickStore>();
  private readonly profiles: AssetProfile[];
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private checkTimer: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;
  private lastReplayMs = 0;
  private backoffAttempt = 0;
  private running = false;
  private subscribed = false;

  constructor(profiles: AssetProfile[]) {
    this.profiles = profiles;
    for (const p of profiles) {
      this.twapStores.set(p.polyboltSymbol, new TickStore(TICK_KEEP_MS));
      this.spotStores.set(p.polyboltSymbol, new TickStore(TICK_KEEP_MS));
    }
  }

  getTwapAt(polyboltSymbol: string, ts: number): number | null {
    return this.twapStores.get(polyboltSymbol)?.at(ts) ?? null;
  }

  getLatestTwap(polyboltSymbol: string): { ts: number; value: number } | null {
    return this.twapStores.get(polyboltSymbol)?.latest() ?? null;
  }

  getLatestSpot(polyboltSymbol: string): number | null {
    return this.spotStores.get(polyboltSymbol)?.latest()?.value ?? null;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.open();
  }

  stop(): void {
    this.running = false;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    if (this.checkTimer) { clearInterval(this.checkTimer); this.checkTimer = null; }
    if (this.ws) { try { this.ws.terminate(); } catch { /* noop */ } this.ws = null; }
  }

  replay(reason: string): void {
    if (!this.running) return;
    const t = Date.now();
    if (t - this.lastReplayMs < 15_000) return;
    this.lastReplayMs = t;
    log.info(`PolyBolt replay requested (${reason})`);
    if (this.ws) { try { this.ws.terminate(); } catch { /* noop */ } }
  }

  private scheduleReconnect(): void {
    if (!this.running || this.reconnectTimer) return;
    const delay = backoffDelayMs(this.backoffAttempt++);
    this.reconnectTimer = setTimeout(() => { this.reconnectTimer = null; this.open(); }, delay);
    this.reconnectTimer.unref?.();
  }

  private open(): void {
    if (!this.running || this.ws) return;
    const creds = pickCredentials(process.env);
    if (!creds) {
      log.error('No CLOB L2 credentials (POLYMARKET_API_KEY/SECRET/PASSPHRASE) — PolyBolt TWAP unavailable');
      return;
    }
    let socket: WebSocket;
    try {
      socket = new WebSocket(POLYBOLT_DEFAULT_URL);
    } catch {
      this.scheduleReconnect();
      return;
    }
    this.ws = socket;
    this.subscribed = false;
    this.lastTickMs = Date.now();

    socket.on('open', () => {
      if (this.ws !== socket) return;
      this.backoffAttempt = 0;
      socket.send(JSON.stringify(buildAuthFrame(creds, 'alt_auth')));
      if (this.checkTimer) clearInterval(this.checkTimer);
      this.checkTimer = setInterval(() => {
        if (this.ws === socket && this.subscribed && Date.now() - this.lastTickMs > POLYBOLT_STALL_MS) {
          log.warn('PolyBolt shared socket stalled — reconnecting');
          try { socket.terminate(); } catch { /* noop */ }
        }
      }, 5_000);
      this.checkTimer.unref?.();
    });

    socket.on('message', (raw) => {
      if (this.ws !== socket) return;
      let msg: any;
      try { msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString()); } catch { return; }
      if (msg?.op === 'authed') {
        const subs = this.profiles.flatMap(p => [
          { channel: POLYBOLT_TWAP_CHANNEL, filter: { symbol: p.polyboltSymbol, window_seconds: 60 } },
          { channel: POLYBOLT_CRYPTO_CHANNEL, filter: { symbol: p.polyboltSymbol, provider: 'chainlink' } },
        ]);
        socket.send(JSON.stringify(buildSubscribeFrame(subs, 'alt_sub')));
        return;
      }
      if (msg?.op === 'subscribed') {
        this.subscribed = true;
        log.info(`PolyBolt subscribed (${this.profiles.map(p => p.polyboltSymbol).join(', ')})`);
        return;
      }
      if (msg?.op === 'error') {
        log.warn(`PolyBolt error frame: ${msg.message ?? msg.code ?? 'unknown'}`);
        return;
      }
      for (const p of this.profiles) {
        const tw = extractPolyBoltTicks(msg, { channel: POLYBOLT_TWAP_CHANNEL, symbol: p.polyboltSymbol });
        if (tw && tw.ticks.length) {
          const st = this.twapStores.get(p.polyboltSymbol)!;
          for (const t of tw.ticks) st.add(t.ts, t.value);
          this.lastTickMs = Date.now();
          return;
        }
        const sp = extractPolyBoltTicks(msg, { channel: POLYBOLT_CRYPTO_CHANNEL, symbol: p.polyboltSymbol });
        if (sp && sp.ticks.length) {
          const st = this.spotStores.get(p.polyboltSymbol)!;
          for (const t of sp.ticks) st.add(t.ts, t.value);
          this.lastTickMs = Date.now();
          return;
        }
      }
    });

    socket.on('close', () => {
      if (this.ws === socket) {
        this.ws = null;
        this.subscribed = false;
        if (this.checkTimer) { clearInterval(this.checkTimer); this.checkTimer = null; }
        this.scheduleReconnect();
      }
    });

    socket.on('error', () => { try { socket.close(); } catch { /* noop */ } });
  }
}

export interface MultiAssetTapeRecorder {
  start(): void;
  stop(): void;
  statuses(): AltTapeStatus[];
}

export function startMultiAssetTapeRecorder(
  env: Record<string, string | undefined> = process.env,
  profiles: AssetProfile[] = parseAltAssetList(env.ALT_TAPE_ASSETS),
): MultiAssetTapeRecorder {
  const binance = new SharedBinanceTickerStream(profiles);
  const polybolt = new SharedPolyBoltStream(profiles);
  const channels = profiles.map((p) => {
    const cfg = buildAltChannelConfig(p, env);
    return new AltTapeChannel({
      config: cfg,
      getFeeds: () => {
        const latestTwap = polybolt.getLatestTwap(p.polyboltSymbol);
        return {
          binance: binance.getPrice(p.binanceStream),
          polyLive: polybolt.getLatestSpot(p.polyboltSymbol),
          twap: latestTwap?.value ?? null,
          twapTs: latestTwap?.ts ?? null,
        };
      },
      replayTwap: (reason) => polybolt.replay(reason),
      getTwapAt: (ts) => polybolt.getTwapAt(p.polyboltSymbol, ts),
    });
  });

  let discoveryTimer: ReturnType<typeof setInterval> | null = null;
  let running = false;

  const discoverOnce = async () => {
    await Promise.all(channels.map(async (ch) => {
      try {
        const url = `${GAMMA_BASE}/events?series_id=${ch.profile.seriesId}&active=true&closed=false&order=endDate&ascending=true&limit=5`;
        const events = await fetchJsonWithPolymarketDoh(url, { timeoutMs: 10_000, label: `Gamma ${ch.profile.code}` });
        const market = extractMarketFromGammaEvents(events);
        if (market) ch.setMarket(market);
      } catch (err) {
        log.debug(`[${ch.profile.code}] market discovery failed: ${(err as Error)?.message ?? err}`);
      }
    }));
  };

  const controller: MultiAssetTapeRecorder = {
    start() {
      if (running) return;
      running = true;
      binance.start();
      polybolt.start();
      for (const ch of channels) ch.start();
      void discoverOnce();
      discoveryTimer = setInterval(() => { void discoverOnce(); }, DISCOVERY_INTERVAL_MS);
      discoveryTimer.unref?.();
    },
    stop() {
      if (!running) return;
      running = false;
      if (discoveryTimer) { clearInterval(discoveryTimer); discoveryTimer = null; }
      for (const ch of channels) ch.stop();
      polybolt.stop();
      binance.stop();
    },
    statuses() {
      return channels.map(c => c.status());
    },
  };

  controller.start();
  return controller;
}
