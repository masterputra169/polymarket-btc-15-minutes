/**
 * Shared helpers for connecting to the bot status WebSocket.
 *
 * Token resolution order: URL query param (persisted to localStorage) →
 * localStorage → VITE_BOT_STATUS_TOKEN / VITE_BOT_CONTROL_TOKEN env.
 */

export type MarketAsset = 'BTC' | 'ETH' | 'SOL';
export const MARKET_ASSETS: readonly MarketAsset[] = ['BTC', 'ETH', 'SOL'];
const MARKET_STORAGE_KEY = 'poly15.market';

export function normalizeMarketAsset(raw?: string | null): MarketAsset {
  const s = String(raw ?? '').trim().toUpperCase();
  if (s === 'ETH' || s === 'ETHUSDT') return 'ETH';
  if (s === 'SOL' || s === 'SOLUSDT') return 'SOL';
  return 'BTC';
}

export function getInitialMarketAsset(): MarketAsset {
  try {
    const params = new URLSearchParams(window.location.search);
    const fromUrl = params.get('market') || params.get('asset');
    if (fromUrl) return normalizeMarketAsset(fromUrl);
    const stored = localStorage.getItem(MARKET_STORAGE_KEY);
    if (stored) return normalizeMarketAsset(stored);
  } catch { /* ignore storage/query failures */ }
  return 'BTC';
}

export function persistMarketAsset(asset: MarketAsset): void {
  try {
    localStorage.setItem(MARKET_STORAGE_KEY, asset);
  } catch { /* ignore storage failures */ }
  try {
    const url = new URL(window.location.href);
    url.searchParams.delete('asset');
    if (asset === 'BTC') url.searchParams.delete('market');
    else url.searchParams.set('market', asset);
    window.history.replaceState(null, '', url.pathname + url.search + url.hash);
  } catch { /* non-critical */ }
}

export function getBotStatusToken() {
  try {
    const params = new URLSearchParams(window.location.search);
    const tokenFromUrl = params.get('botStatusToken') || params.get('botToken') || params.get('statusToken');
    if (tokenFromUrl) {
      localStorage.setItem('botStatusToken', tokenFromUrl);
      // The token also authorises control commands: once stored, take it out of the address
      // bar so it does not stay in history, screenshots, shared links or Referer headers.
      try {
        const clean = new URL(window.location.href);
        for (const k of ['botStatusToken', 'botToken', 'statusToken']) clean.searchParams.delete(k);
        window.history.replaceState(null, '', clean.pathname + clean.search + clean.hash);
      } catch (_e) { /* non-critical */ }
      return tokenFromUrl;
    }
    const tokenFromStorage = localStorage.getItem('botStatusToken');
    if (tokenFromStorage) return tokenFromStorage;
  } catch (_e) { /* ignore storage/query failures */ }

  return (
    import.meta.env.VITE_BOT_STATUS_TOKEN ||
    import.meta.env.VITE_BOT_CONTROL_TOKEN ||
    ''
  ).trim();
}

export function buildBotWsUrl(asset: MarketAsset = 'BTC') {
  const normalized = normalizeMarketAsset(asset);
  const configuredUrl = normalized === 'BTC' ? (import.meta.env.VITE_BOT_WS_URL || '').trim() : '';
  const devPort = normalized === 'ETH' ? 3199 : normalized === 'SOL' ? 3299 : 3099;
  const prodPath = normalized === 'ETH' ? '/ws-eth' : normalized === 'SOL' ? '/ws-sol' : '/ws';
  const baseUrl = configuredUrl || (import.meta.env.DEV ? `ws://${window.location.hostname}:${devPort}` : prodPath);
  const wsProtocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  const resolvedUrl = baseUrl.startsWith('/')
    ? new URL(baseUrl, `${wsProtocol}//${window.location.host}`).toString()
    : baseUrl;
  const token = getBotStatusToken();
  if (!token) return resolvedUrl;

  try {
    const url = new URL(resolvedUrl);
    url.searchParams.set('token', token);
    return url.toString();
  } catch (_e) {
    return resolvedUrl;
  }
}
