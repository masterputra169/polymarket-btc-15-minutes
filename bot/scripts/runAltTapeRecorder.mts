#!/usr/bin/env node
/**
 * Standalone lightweight 1 Hz Market Tape recorder for alt 15m assets (ETH, SOL).
 * Runs alongside polybtc15-bot without sharing state or touching btc15/tape/.
 *
 * Usage:
 *   node --env-file=./bot/.env bot/scripts/runAltTapeRecorder.mts
 *   ALT_TAPE_ASSETS=SOL node --env-file=./bot/.env bot/scripts/runAltTapeRecorder.mts
 */

import { config as dotenvConfig } from 'dotenv';
import { setDefaultResultOrder } from 'node:dns';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '../src/logger.ts';
import { parseAltAssetList, startMultiAssetTapeRecorder } from '../src/tape/multiAssetRecorder.ts';

setDefaultResultOrder('ipv4first');
const HERE = dirname(fileURLToPath(import.meta.url));
dotenvConfig({ path: resolve(HERE, '..', '.env'), quiet: true });

const log = createLogger('AltTapeMain');
const profiles = parseAltAssetList(process.env.ALT_TAPE_ASSETS);
log.info(`Starting multi-asset 1 Hz tape recorder for: ${profiles.map(p => `${p.code}(${p.seriesId})`).join(', ')}`);

const recorder = startMultiAssetTapeRecorder(process.env, profiles);

const heartbeat = setInterval(() => {
  const parts = recorder.statuses().map(s =>
    `${s.asset}[${s.market ?? 'none'} book=${s.bookLive ? 'OK' : 'WAIT'} ptb=${s.ptb ?? 'pending'} snaps=${s.liveSnaps}/${s.snaps} trades=${s.trades} up=${s.uploaded}]`
  );
  log.info(parts.join(' | '));
}, 60_000);
heartbeat.unref?.();

// Keep the event loop alive cleanly until SIGINT/SIGTERM.
const keepAlive = setInterval(() => {}, 60_000);

function shutdown(sig: string): void {
  log.info(`Received ${sig}, flushing alt tapes and stopping...`);
  clearInterval(heartbeat);
  clearInterval(keepAlive);
  recorder.stop();
  process.exit(0);
}

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
