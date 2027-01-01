import { setTimeout as wait } from 'node:timers/promises';
import { load } from 'cheerio';
import { checkProvider, pauseProvider, providerRecovered, ServiceError } from './cache.js';

type Provider = 'imdb' | 'tmdb';
const queues = {
  imdb: { interval: 300, slots: 1, next: 0, waiting: [] as Array<() => void> },
  tmdb: { interval: 75, slots: 5, next: 0, waiting: [] as Array<() => void> },
};

function retrySeconds(header: string | null) {
  if (!header) return;
  const seconds = /^\d+$/.test(header)
    ? Number(header)
    : Math.ceil((Date.parse(header) - Date.now()) / 1000);
  if (Number.isSafeInteger(seconds) && seconds > 0) return seconds;
}

function isChallenge(body: string) {
  if (!body.trimStart().startsWith('<')) return false;
  const $ = load(body.slice(0, 8000));
  const captcha = $(
    'form[action*="/validateCaptcha" i], #captcha, #captcha-container, #captchacharacters, #awswaf-captcha'
  );
  if (captcha.length) return true;
  return $('script:not([type]), script[type$="javascript"], script[type="module"]')
    .toArray()
    .some((script) => {
      const src = $(script).attr('src');
      return src
        ? /\.awswaf\.com\/.*\b(?:challenge|captcha)\.js\b/i.test(src)
        : /\bAwsWafCaptcha\.renderCaptcha\s*\(/.test($(script).text());
    });
}

export async function request(
  provider: Provider,
  url: string,
  init?: RequestInit
): Promise<string> {
  checkProvider(provider);
  const queue = queues[provider];
  if (queue.slots) queue.slots--;
  else await new Promise<void>((resolve) => queue.waiting.push(resolve));
  try {
    const now = performance.now();
    const delay = Math.max(0, queue.next - now);
    queue.next = now + delay + queue.interval;
    if (delay) await wait(delay);
    checkProvider(provider);
    const response = await fetch(url, {
      ...init,
      redirect: 'error',
      signal: AbortSignal.timeout(15000),
    });
    const retry = retrySeconds(response.headers.get('retry-after'));
    if (
      [202, 403, 429].includes(response.status) ||
      response.headers.has('x-amzn-waf-action') ||
      (response.status === 503 && retry)
    ) {
      void response.body?.cancel().catch(() => {});
      pauseProvider(provider, retry);
    }
    const body = await response.text();
    if (isChallenge(body)) pauseProvider(provider, retry);
    // Only HTML GETs address a specific list. The GraphQL endpoint is shared.
    if (response.status === 404 && provider === 'imdb' && (init?.method ?? 'GET') === 'GET')
      throw new ServiceError(404, 'List missing or private');
    if (response.status !== 200)
      throw new ServiceError(503, `${provider} returned HTTP ${response.status}`, retry);
    providerRecovered(provider);
    return body;
  } finally {
    const next = queue.waiting.shift();
    if (next) next();
    else queue.slots++;
  }
}
