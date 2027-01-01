import { expect, test, spyOn } from 'bun:test';
import * as tv from '../src/tvdb';
import { isolate, spyFetch } from './fixtures';

isolate();
test('an expired negative result cannot cover a TMDB outage', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  spyFetch()
    .mockResolvedValueOnce(Response.json({ tv_results: [] }))
    .mockResolvedValueOnce(new Response(null, { status: 503 }));
  expect(await tv.resolveIMDBToTVDB('tt1')).toBeNull();
  now += 86400_000;
  await expect(tv.sonarrView([show], 0)).rejects.toMatchObject({ status: 503 });
});

test('an unknown confirmed as a series without a TVDB ID still occupies its offset', async () => {
  spyFetch().mockImplementation(async (url) => {
    if (String(url).includes('tt2'))
      return Response.json({ tv_results: [{ id: 42, name: 'Other' }] });
    if (String(url).includes('/tv/42')) return Response.json({ tvdb_id: null });
    return success(url);
  });
  const result = await tv.sonarrView([{ ...show, type: 'unknown', imdbId: 'tt2' }, show], 1);
  expect(result.series.map((i) => i.ImdbId)).toEqual(['tt1']);
});
const show = { imdbId: 'tt1', title: 'One', type: 'tvSeries' as const };
function success(url: string | URL | Request) {
  return Response.json(
    String(url).includes('/find/')
      ? { tv_results: [{ id: 1001, name: 'Test Show' }] }
      : { tvdb_id: 2001 }
  );
}

test('a failed lookup cannot truncate the Sonarr array', async () => {
  spyFetch().mockImplementation(async (url) =>
    String(url).includes('tt2') ? new Response(null, { status: 503 }) : success(url)
  );
  await expect(tv.convertToSonarrFormat([show, { ...show, imdbId: 'tt2' }])).rejects.toMatchObject({
    status: 503,
  });
});

test('cached mappings survive an outage for seven days but are marked stale after 24 hours', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  const upstream = spyFetch().mockImplementation(async (url) => success(url));
  expect(await tv.convertToSonarrFormat([show])).toEqual([
    { Title: 'Test Show', TvdbId: 2001, TmdbId: 1001, ImdbId: 'tt1' },
  ]);
  expect(await tv.resolveIMDBToTVDB('tt1')).toMatchObject({ tvdbId: 2001 });
  expect(upstream).toHaveBeenCalledTimes(2);
  now += 86400_000;
  upstream.mockImplementation(async () => new Response(null, { status: 429 }));
  expect(await tv.sonarrView([show], 0)).toMatchObject({ stale: true, series: [{ TvdbId: 2001 }] });
  now += 6 * 86400_000;
  await expect(tv.sonarrView([show], 0)).rejects.toMatchObject({ status: 503 });
});

test('unknowns checked before offset; confirmed missing results omitted, episodes never queried', async () => {
  const upstream = spyFetch().mockImplementation(async (url) =>
    String(url).includes('tt2') ? Response.json({ tv_results: [] }) : success(url)
  );
  const result = await tv.sonarrView(
    [
      { ...show, type: 'tvEpisode', imdbId: 'tt4' },
      { ...show, type: 'unknown', imdbId: 'tt2' },
      show,
      { ...show, type: 'unknown', imdbId: 'tt3' },
    ],
    1
  );
  expect(result.series.map((r) => r.ImdbId)).toEqual(['tt3']);
  expect(upstream).toHaveBeenCalledTimes(3);
});

for (const mismatch of [{ id: 43 }, { imdb_id: 'tt2' }]) {
  test(`rejects a TVDB mapping for a different ${Object.keys(mismatch)[0]}`, async () => {
    spyFetch()
      .mockResolvedValueOnce(Response.json({ tv_results: [{ id: 42, name: 'One' }] }))
      .mockResolvedValueOnce(Response.json({ id: 42, imdb_id: 'tt1', tvdb_id: 99, ...mismatch }));
    await expect(tv.sonarrView([show], 0)).rejects.toMatchObject({ status: 503 });
  });
}

test('missing external ID is distinct from malformed data', async () => {
  spyFetch().mockImplementation(async (url) =>
    String(url).includes('tt2')
      ? Response.json({})
      : String(url).includes('external_ids')
        ? Response.json({ tvdb_id: null })
        : success(url)
  );
  expect(await tv.resolveIMDBToTVDB('tt1')).toBeNull();
  await expect(tv.resolveIMDBToTVDB('tt2')).rejects.toMatchObject({ status: 503 });
});
