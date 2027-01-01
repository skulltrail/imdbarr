import { expect, spyOn, test } from 'bun:test';
import request from 'supertest';
import app from '../src/index';
import { edge, isolate, page, spyFetch } from './fixtures';

isolate();
test('profile handles resolve once without appearing in either manager feed', async () => {
  process.env.IMDBARR_SOURCE_ID = 'p.testprofile';
  let profiles = 0,
    lists = 0;
  spyFetch().mockImplementation(async (_, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    if (query.includes('userProfile')) {
      profiles++;
      expect(variables.profileId).toBe('p.testprofile');
      return Response.json({ data: { userProfile: { userId: 'ur123' } } });
    }
    lists++;
    expect(variables.userId).toBe('ur123');
    return Response.json(page([edge(1, 1, 'movie')], 1, null, true));
  });
  const movie = await request(app).get('/feed/movies').expect(200);
  expect(movie.body).toEqual([{ title: 'Title 1', imdb_id: 'tt1' }]);
  expect((await request(app).get('/feed/tv').expect(200)).body).toEqual([]);
  await request(app).get('/watchlist/ur123').expect(200);
  expect([profiles, lists]).toEqual([1, 1]);
});
test('one configured source supplies anonymous Sonarr and Radarr URLs without exposing its ID', async () => {
  let reads = 0;
  spyFetch().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      reads++;
      return Response.json(
        page(
          [edge(1), edge(2, 2, 'movie'), edge(3, 3, 'tvMovie'), edge(4, 4, 'tvEpisode')],
          4,
          null,
          true
        )
      );
    }
    if (String(url).includes('/find/'))
      return Response.json({ tv_results: [{ id: 55, name: 'One' }] });
    return Response.json({ tvdb_id: 123 });
  });
  for (const path of ['/feed/tv', '/feed/movies']) await request(app).get(path).expect(503);
  expect(reads).toBe(0);
  process.env.IMDBARR_SOURCE_ID = 'ur123';
  const tv = await request(app).get('/feed/tv').expect(200);
  expect(tv.body).toEqual([{ ImdbId: 'tt1', TmdbId: 55, TvdbId: 123, Title: 'One' }]);
  const movies = await request(app).get('/feed/movies?sort=year&order=desc&limit=1').expect(200);
  expect(movies.body).toEqual([{ imdb_id: 'tt3', title: 'Title 3' }]);
  expect(movies.headers['x-imdb-cache']).toBe('hit');
  expect(reads).toBe(1);
  for (const path of ['/', '/health'])
    expect((await request(app).get(path)).text).not.toContain('ur123');
});

test('movie lists filter before slicing and require no TMDB key', async () => {
  delete process.env.TMDB_API_KEY;
  spyFetch().mockImplementation(async (_, init) =>
    Response.json(
      page(
        [edge(1), edge(2, 2, 'movie'), edge(3, 3, 'movie')],
        3,
        null,
        !!JSON.parse(String(init?.body)).variables.userId
      )
    )
  );
  for (const path of ['/watchlist/ur123/movies', '/list/ls123/movies']) {
    expect((await request(app).get(`${path}?offset=1`)).body).toEqual([
      { imdb_id: 'tt3', title: 'Title 3' },
    ]);
  }
});
test('routes share a snapshot and sort before raw caps, TV filtering and offset-only slicing', async () => {
  let reads = 0;
  spyFetch().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      reads++;
      return Response.json(page([edge(1), edge(2, 2, 'movie'), edge(3, 3, 'tvMiniSeries')]));
    }
    if (String(url).includes('/find/'))
      return Response.json({ tv_results: [{ id: 55, name: 'One' }] });
    return Response.json({ tvdb_id: 123 });
  });
  const base = await request(app).get('/list/ls123?sort=year&order=desc&offset=1');
  expect(base.status).toBe(200);
  expect(base.headers['x-imdb-cache']).toBe('miss');
  expect(base.body).toMatchObject({
    listId: 'ls123',
    totalItems: 3,
    limit: null,
    offset: 1,
    items: [{ imdbId: 'tt2' }, { imdbId: 'tt1' }],
  });
  const tv = await request(app).get('/watchlist/ls123/tv?sort=year&order=desc&offset=1');
  expect(tv.headers['x-imdb-cache']).toBe('hit');
  expect(tv.body).toEqual([{ ImdbId: 'tt1', TvdbId: 123, Title: 'One', TmdbId: 55 }]);
  expect((await request(app).get('/list/ls123/tv?maxItems=2&offset=1')).body).toEqual([]);
  expect(reads).toBe(1);
  expect((await request(app).get('/health')).body.cache.keys).toBe(2);
  expect((await request(app).post('/admin/cache/clear')).body.stats.keys).toBe(0);
});

test('legacy list and watchlist URLs treat limit=0 as unlimited', async () => {
  spyFetch().mockImplementation(async (url, init) => {
    if (init?.method === 'POST') {
      const watch = !!JSON.parse(String(init.body)).variables.userId;
      return Response.json(page([edge(1)], 1, null, watch));
    }
    if (String(url).includes('/find/')) return Response.json({ tv_results: [{ id: 55 }] });
    return Response.json({ tvdb_id: 123 });
  });
  for (const path of ['/list/ls123', '/watchlist/ur123']) {
    const tv = await request(app).get(`${path}/tv?limit=0`).expect(200);
    expect(tv.body).toEqual([{ ImdbId: 'tt1', TvdbId: 123, Title: 'Title 1', TmdbId: 55 }]);
    const metadata = await request(app).get(`${path}?limit=0`).expect(200);
    expect(metadata.body).toMatchObject({ limit: null, items: [{ imdbId: 'tt1' }] });
  }
});

test('no upstream request for invalid IDs, options, or missing TV credentials', async () => {
  const upstream = spyFetch().mockImplementation(async () => new Response(''));
  for (const path of [
    'watchlist/error',
    'list/ls123?sort=bad',
    'list/ls123?order=DESC',
    'list/ls123?offset=1a',
    'list/ls123?limit=-1',
    'list/ls123?fetchAll=maybe',
    'list/ls123?fetchAll=false&page=0',
    'list/ls123?maxItems=NaN',
    'list/ls123?sort=title&sort=year',
  ]) {
    expect((await request(app).get(`/${path}`)).status).toBe(400);
  }
  delete process.env.TMDB_API_KEY;
  expect((await request(app).get('/watchlist/ur123/tv')).status).toBe(503);
  expect(upstream).not.toHaveBeenCalled();
});

test('later-page failure serves a stale complete watchlist; cooldown protects other IDs', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  const upstream = spyFetch()
    .mockResolvedValueOnce(Response.json(page([edge(1), edge(2)], 2, null, true)))
    .mockResolvedValueOnce(Response.json(page([edge(1)], 2, 'next', true)))
    .mockImplementation(
      async () => new Response('slow down', { status: 429, headers: { 'Retry-After': '360' } })
    );
  const initial = await request(app).get('/watchlist/ur123');
  expect(initial.body.items).toHaveLength(2);
  now += 1800_000;
  const stale = await request(app).get('/watchlist/ur123');
  expect(stale.headers['x-imdb-cache']).toBe('stale');
  expect(stale.headers['x-imdb-age']).toBe('1800');
  expect(stale.body).toEqual(initial.body);
  const cold = await request(app).get('/list/ls234');
  expect(cold.status).toBe(503);
  expect(cold.headers['retry-after']).toBe('360');
  expect(upstream).toHaveBeenCalledTimes(3);
});

test('private list invalidates metadata and TV access', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  spyFetch()
    .mockResolvedValueOnce(Response.json(page([edge(1)])))
    .mockResolvedValueOnce(Response.json({ errors: [{ extensions: { code: 'FORBIDDEN' } }] }))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  expect((await request(app).get('/list/ls123')).status).toBe(200);
  now += 1800_000;
  expect((await request(app).get('/list/ls123')).status).toBe(404);
  expect((await request(app).get('/list/ls123/tv')).status).toBe(503);
});

test('a confirmed private list cannot reappear by changing readers', async () => {
  spyFetch()
    .mockResolvedValueOnce(Response.json(page([edge(1)])))
    .mockResolvedValueOnce(new Response('<div data-testid="list-private"></div>'))
    .mockImplementation(async () => new Response(null, { status: 503 }));
  await request(app).get('/list/ls123').expect(200);
  process.env.IMDB_SOURCE = 'html';
  await request(app).get('/list/ls123').expect(404);
  process.env.IMDB_SOURCE = 'graphql';
  await request(app).get('/list/ls123').expect(503);
});

test('a list-level permission message overrides a generic error code', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  spyFetch()
    .mockResolvedValueOnce(Response.json(page([edge(1)])))
    .mockResolvedValueOnce(
      Response.json({
        data: { list: null },
        errors: [
          { path: ['list'], extensions: { code: 'UNAUTHORIZED' }, message: 'Permission denied' },
        ],
      })
    );
  await request(app).get('/list/ls123').expect(200);
  now += 1800_000;
  await request(app).get('/list/ls123').expect(404);
});

for (const failure of ['endpoint 404', 'missing title type']) {
  test(`a GraphQL ${failure} preserves the last complete Radarr feed`, async () => {
    let now = Date.now();
    spyOn(Date, 'now').mockImplementation(() => now);
    const movie = edge(1, 1, 'movie');
    spyFetch()
      .mockResolvedValueOnce(Response.json(page([movie])))
      .mockResolvedValueOnce(
        failure === 'endpoint 404'
          ? new Response('Not found', { status: 404 })
          : Response.json(page([{ ...movie, title: { ...movie.title, titleType: null } }]))
      );
    const original = await request(app).get('/list/ls123/movies').expect(200);
    expect(original.body).toEqual([{ imdb_id: 'tt1', title: 'Title 1' }]);
    now += 1800_000;
    const result = await request(app).get('/list/ls123/movies').expect(200);
    expect(result.headers['x-imdb-cache']).toBe('stale');
    expect(result.body).toEqual(original.body);
  });
}

test('a nested GraphQL field error preserves the complete list', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  spyFetch()
    .mockResolvedValueOnce(Response.json(page([edge(1)])))
    .mockResolvedValueOnce(
      Response.json({
        ...page([]),
        errors: [{ path: ['list', 'author'], extensions: { code: 'RESOURCE_NOT_FOUND' } }],
      })
    );
  const original = await request(app).get('/list/ls123');
  now += 1800_000;
  const result = await request(app).get('/list/ls123');
  expect(result.headers['x-imdb-cache']).toBe('stale');
  expect(result.body).toEqual(original.body);
});

test('a TV response cannot publish a snapshot invalidated during conversion', async () => {
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  let reads = 0;
  spyFetch().mockImplementation(async (url, init) => {
    if (init?.method === 'POST')
      return Response.json(
        reads++ ? { data: { list: null }, errors: [{ message: 'FORBIDDEN' }] } : page([edge(1)])
      );
    if (String(url).includes('find')) {
      now += 1800_000;
      await request(app).get('/list/ls123').expect(404);
      return Response.json({ tv_results: [{ id: 1, name: 'Example' }] });
    }
    return Response.json({ tvdb_id: 2 });
  });
  const tv = await request(app).get('/list/ls123/tv');
  expect(reads).toBe(2);
  expect(tv.status).toBe(503);
});
