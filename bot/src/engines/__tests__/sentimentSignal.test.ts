import { describe, expect, test, vi, afterEach } from 'vitest';
import { BOT_CONFIG } from '../../config.ts';
import { checkExtremeSentiment, fetchSentiment } from '../sentimentSignal.ts';

describe('checkExtremeSentiment', () => {
  const origEnabled = BOT_CONFIG.ai.sentimentEnabled;

  afterEach(() => {
    BOT_CONFIG.ai.sentimentEnabled = origEnabled;
    vi.restoreAllMocks();
  });

  test('returns null when BOT_CONFIG.ai.sentimentEnabled is false even if cached FnG is <= 5', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).includes('alternative.me')) {
        return new Response(JSON.stringify({ data: [{ value: '5' }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: { market_cap_percentage: { btc: 58.2 } } }), { status: 200 });
    }));

    BOT_CONFIG.ai.sentimentEnabled = true;
    await fetchSentiment();
    expect(checkExtremeSentiment()).toEqual({
      block: true,
      reason: 'Extreme fear (FnG=5) — panic selling, unpredictable',
    });

    BOT_CONFIG.ai.sentimentEnabled = false;
    expect(checkExtremeSentiment()).toBeNull();
  });
});
