/**
 * Telegram inline buttons: extracted links, View Profile, optional View Web.
 *
 * 2026-10-19 — the old Railway default is gone (the VPS dashboard URL is
 * set through DASHBOARD_URL). Links in the message become buttons; a bad
 * DASHBOARD_URL drops only the Web button, never the alert.
 */

import { describe, test, expect, afterEach, vi } from 'vitest';

const ORIGINAL_ENV = { ...process.env };
const MARKET_LINK = '\n<a href="https://polymarket.com/event/btc-updown-15m-1788980400">View Market</a>';

async function loadNotifier(env: Record<string, string | undefined> = {}) {
  vi.resetModules();
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  return import('../notifier.ts');
}

type Button = { text: string; url: string };
const rowsOf = (kb: { inline_keyboard: Button[][] }) => kb.inline_keyboard.map(row => row.map(b => b.text));
const flat = (kb: { inline_keyboard: Button[][] }) => kb.inline_keyboard.flat();

afterEach(() => {
  process.env = { ...ORIGINAL_ENV };
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('inline keyboard layout', () => {
  test('market link + profile + web when DASHBOARD_URL is set', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: 'https://dash.example.com' });
    const { cleanText, inlineKeyboard } = extractInlineButton(`ENTRY UP @ $0.630${MARKET_LINK}`);

    expect(cleanText).toBe('ENTRY UP @ $0.630');
    expect(rowsOf(inlineKeyboard)).toEqual([
      ['🔗 View Market'],
      ['📊 View Profile'],
      ['🌐 View Web'],
    ]);
  });

  test('without DASHBOARD_URL the Web button is omitted (no stale Railway default)', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: undefined });
    expect(rowsOf(extractInlineButton(`x${MARKET_LINK}`).inlineKeyboard)).toEqual([
      ['🔗 View Market'],
      ['📊 View Profile'],
    ]);
  });

  test('multiple links become multiple buttons, capped at three', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: undefined });
    const text = [
      'two links',
      '<a href="https://polymarket.com/event/a">Market A</a>',
      '<a href="https://polymarket.com/event/b">Market B</a>',
      '<a href="https://example.com/c">Report</a>',
      '<a href="https://example.com/d">Fourth</a>',
    ].join('\n');
    const { inlineKeyboard } = extractInlineButton(text);
    const marketButtons = flat(inlineKeyboard).filter(b => b.text.startsWith('🔗'));
    expect(marketButtons).toHaveLength(3);
    expect(marketButtons.map(b => b.url)).toEqual([
      'https://polymarket.com/event/a',
      'https://polymarket.com/event/b',
      'https://example.com/c',
    ]);
  });
});

describe('DASHBOARD_URL', () => {
  test('overrides the default', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: 'https://dash.example.com/' });
    const web = flat(extractInlineButton('x').inlineKeyboard).find(b => b.text === '🌐 View Web');
    expect(web?.url).toBe('https://dash.example.com/');
  });

  test('is read at send time, so env loaded after import still applies', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: undefined });
    process.env.DASHBOARD_URL = 'https://late.example.com';
    const web = flat(extractInlineButton('x').inlineKeyboard).find(b => b.text === '🌐 View Web');
    expect(web?.url).toBe('https://late.example.com');
  });

  test.each([
    ['not a url', 'frontend-production-d0bf1'],
    ['wrong scheme', 'javascript:alert(1)'],
    ['ftp', 'ftp://dash.example.com'],
  ])('an invalid value (%s) drops the Web button but keeps the others', async (_label, value) => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: value });
    expect(rowsOf(extractInlineButton(`x${MARKET_LINK}`).inlineKeyboard)).toEqual([
      ['🔗 View Market'],
      ['📊 View Profile'],
    ]);
  });

  test('a bare host without a scheme is accepted as https', async () => {
    const { extractInlineButton } = await loadNotifier({ DASHBOARD_URL: 'dash.example.com' });
    const web = flat(extractInlineButton('x').inlineKeyboard).find(b => b.text === '🌐 View Web');
    expect(web?.url).toBe('https://dash.example.com');
  });
});

describe('the dashboard link never carries the status token', () => {
  test('STATUS_AUTH_TOKEN stays out of every button URL', async () => {
    const token = 'a'.repeat(64);
    const { extractInlineButton } = await loadNotifier({ STATUS_AUTH_TOKEN: token, DASHBOARD_URL: 'https://dash.example.com' });
    const urls = flat(extractInlineButton(`x${MARKET_LINK}`).inlineKeyboard).map(b => b.url);
    for (const url of urls) {
      expect(url).not.toContain(token);
      expect(url).not.toContain('botStatusToken');
    }
  });
});

describe('notify() sends the keyboard to Telegram', () => {
  test('the sendMessage payload carries the buttons in order and a clean body', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const { notify } = await loadNotifier({
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '12345',
      DISCORD_WEBHOOK_URL: undefined,
      DASHBOARD_URL: 'https://dash.example.com',
    });

    const sent = await notify('info', `SETTLED WIN +$0.37${MARKET_LINK}`, { key: 'test:buttons' });
    expect(sent).toBe(true);

    const telegramCall = fetchMock.mock.calls.find(([url]) => String(url).includes('api.telegram.org'));
    expect(telegramCall).toBeDefined();
    const payload = JSON.parse(String((telegramCall![1] as RequestInit).body));
    expect(payload.parse_mode).toBe('HTML');
    expect(payload.text).not.toContain('<a href');
    expect(rowsOf(payload.reply_markup)).toEqual([
      ['🔗 View Market'],
      ['📊 View Profile'],
      ['🌐 View Web'],
    ]);
    expect(payload.reply_markup.inline_keyboard[2][0].url).toBe('https://dash.example.com');
  });

  test('retries transient fetch/5xx errors and rolls back rate-limit when all attempts fail', async () => {
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('fetch failed', { cause: Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' }) }))
      .mockResolvedValueOnce(new Response('{"ok":false}', { status: 502 }))
      .mockResolvedValueOnce(new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const mod = await loadNotifier({
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '12345',
      DISCORD_WEBHOOK_URL: undefined,
    });
    mod.resetNotifierRateLimitsForTests();
    mod.setNotifierRetryBaseMsForTests(0);

    const recovered = await mod.notify('info', 'ENTRY UP @ 60c', { key: 'trade:entry' });
    expect(recovered).toBe(true);
    expect(fetchMock).toHaveBeenCalledTimes(3);

    // Next distinct key: fail all 3 attempts -> returns false and does NOT consume cooldown for next alert
    const failFetch = vi.fn()
      .mockRejectedValue(new TypeError('fetch failed'));
    vi.stubGlobal('fetch', failFetch);
    const failed = await mod.notify('info', 'ENTRY DOWN @ 61c', { key: 'trade:entry2' });
    expect(failed).toBe(false);
    expect(failFetch).toHaveBeenCalledTimes(3);

    const recoverNext = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', recoverNext);
    const retriedAfterFail = await mod.notify('info', 'ENTRY DOWN RETRY @ 61c', { key: 'trade:entry2' });
    expect(retriedAfterFail).toBe(true);
    expect(recoverNext).toHaveBeenCalledTimes(1);
  });

  test('fails fast without retrying permanent 400 errors', async () => {
    const fetchMock = vi.fn(async () => new Response('Bad Request: can\'t parse entities', { status: 400 }));
    vi.stubGlobal('fetch', fetchMock);
    const mod = await loadNotifier({
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '12345',
      DISCORD_WEBHOOK_URL: undefined,
    });
    mod.resetNotifierRateLimitsForTests();
    mod.setNotifierRetryBaseMsForTests(0);

    const sent = await mod.notify('warn', 'bad <b>html', { key: 'test:400' });
    expect(sent).toBe(false);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test('uses dynamic ASSET header tag and ?market= query on View Web for ETH/SOL', async () => {
    const fetchMock = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    const mod = await loadNotifier({
      ASSET: 'ETH',
      TELEGRAM_BOT_TOKEN: 'test-token',
      TELEGRAM_CHAT_ID: '12345',
      DISCORD_WEBHOOK_URL: undefined,
      DASHBOARD_URL: 'https://dash.example.com',
    });
    mod.resetNotifierRateLimitsForTests();
    const sent = await mod.notify('info', 'ETH alert', { key: 'test:eth' });
    expect(sent).toBe(true);
    const payload = JSON.parse(String((fetchMock.mock.calls[0]![1] as RequestInit).body));
    expect(payload.text).toMatch(/^ℹ️ <b>ETH15m<\/b>\nETH alert$/);
    const webBtn = flat(payload.reply_markup).find(b => b.text === '🌐 View Web');
    expect(webBtn?.url).toBe('https://dash.example.com/?market=ETH');

    const prevAsset = process.env.ASSET;
    process.env.ASSET = 'SOL';
    const solKb = mod.extractInlineButton('sol');
    process.env.ASSET = prevAsset;
    const solWeb = flat(solKb.inlineKeyboard).find(b => b.text === '🌐 View Web');
    expect(solWeb?.url).toBe('https://dash.example.com/?market=SOL');
  });
});
