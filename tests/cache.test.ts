import { afterEach, beforeEach, expect, spyOn, test, mock } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cached, clearCache, getCacheStats, ServiceError } from '../src/cache';
import { request } from '../src/http';
import { spyFetch } from './fixtures';

const policy = {
  fresh: 10,
  maxAge: 120,
  valid: (v: unknown): v is string => typeof v === 'string',
};
const original = process.env.CACHE_DIR;
let dir: string;
let now: number;
beforeEach(() => {
  dir = process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), 'imdbarr-'));
  now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
});
afterEach(() => {
  mock.restore();
  rmSync(dir, { recursive: true, force: true });
  if (original === undefined) delete process.env.CACHE_DIR;
  else process.env.CACHE_DIR = original;
});

test('coalesces, reads the saved result on restart and never extends its age on failure', async () => {
  const load = mock(async () => 'first');
  await Promise.all([cached('one', policy, load), cached('one', policy, load)]);
  expect(load).toHaveBeenCalledTimes(1);
  const freshModule = '../src/cache.ts?restart';
  const restarted: typeof import('../src/cache') = await import(freshModule);
  expect((await restarted.cached('one', policy, load)).state).toBe('hit');
  now += 11_000;
  const fail = mock(async () => {
    throw new Error('timeout');
  });
  expect(await cached('one', policy, fail)).toMatchObject({
    state: 'stale',
    age: 11,
    value: 'first',
  });
  await cached('one', policy, fail);
  expect(fail).toHaveBeenCalledTimes(1);
  now += 110_000;
  await expect(cached('one', policy, fail)).rejects.toMatchObject({ status: 503 });
});

test('a cooldown cannot extend a snapshot past its maximum age during conversion', async () => {
  await cached('one', policy, async () => 'first');
  now += 119_000;
  const stale = await cached('one', policy, async () => {
    throw Error('timeout');
  });
  stale.assertCurrent();
  now += 1_000;
  expect(stale.assertCurrent).toThrow('Snapshot no longer available');
  await expect(cached('one', policy, async () => 'next')).rejects.toMatchObject({ status: 503 });
});

test('a corrupt file is a miss, and clear fences pending writes', async () => {
  await cached('one', policy, async () => 'first');
  writeFileSync(join(dir, readdirSync(dir)[0]), '{');
  expect((await cached('one', policy, async () => 'next')).value).toBe('next');
  const pending = cached('two', policy, async () => 'late');
  clearCache();
  await expect(pending).rejects.toMatchObject({ status: 503 });
  expect(getCacheStats().keys).toBe(0);
});

test('throttling headers apply even if the response body fails', async () => {
  const upstream = spyFetch().mockImplementation(
    async () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.error(Error('reset'));
          },
        }),
        { status: 429, headers: { 'Retry-After': '300' } }
      )
  );
  await expect(request('imdb', 'https://www.imdb.com/list/ls1/')).rejects.toMatchObject({
    retryAfter: 300,
  });
  await expect(request('imdb', 'https://www.imdb.com/list/ls2/')).rejects.toMatchObject({
    retryAfter: 300,
  });
  expect(upstream).toHaveBeenCalledTimes(1);
});

test('a confirmed private list invalidates its previous content', async () => {
  await cached('one', policy, async () => 'first');
  now += 11_000;
  await expect(
    cached('one', policy, async () => {
      throw new ServiceError(404, 'private');
    })
  ).rejects.toMatchObject({ status: 404 });
  await expect(
    cached('one', policy, async () => {
      throw Error();
    })
  ).rejects.toMatchObject({ status: 503 });
});

test('ordinary list text cannot trigger a provider cooldown', async () => {
  const html = '<html><h1>CAPTCHA research</h1><p>Robot Check</p></html>';
  spyFetch().mockImplementation(async () => new Response(html));
  for (const id of ['ls1', 'ls2']) {
    expect(await request('imdb', `https://www.imdb.com/list/${id}/`)).toBe(html);
  }
});

for (const script of [
  '<script src="https://example.captcha.awswaf.com/key/captcha.js"></script>',
  '<script>AwsWafCaptcha.renderCaptcha(document.querySelector("#verify"), {})</script>',
]) {
  test(`AWS CAPTCHA pauses requests even with a custom container: ${script}`, async () => {
    const upstream = spyFetch().mockResolvedValueOnce(
      new Response(`<div id="verify"></div>${script}`)
    );
    for (const id of ['ls1', 'ls2']) {
      await expect(request('imdb', `https://www.imdb.com/list/${id}/`)).rejects.toMatchObject({
        status: 503,
      });
    }
    expect(upstream).toHaveBeenCalledTimes(1);
  });
}

for (const status of [202, 403, 429, 200]) {
  test(`provider cooldown survives clear after ${status} challenge or throttle`, async () => {
    const upstream = spyFetch().mockImplementation(
      async () =>
        new Response('<html><form action="/errors/validateCaptcha"></form></html>', {
          status,
          headers: {
            'Retry-After': status === 429 ? new Date(now + 300_000).toUTCString() : '300',
          },
        })
    );
    await expect(request('imdb', 'https://www.imdb.com/list/ls1/')).rejects.toMatchObject({
      status: 503,
    });
    clearCache();
    await expect(request('imdb', 'https://www.imdb.com/list/ls2/')).rejects.toMatchObject({
      status: 503,
      retryAfter: 300,
    });
    expect(upstream).toHaveBeenCalledTimes(1);
  });
}
