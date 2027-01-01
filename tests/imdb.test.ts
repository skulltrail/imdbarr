import { expect, spyOn, test } from 'bun:test';
import * as imdb from '../src/imdb';
const {
  parseListId,
  fetchIMDBList,
  parseIMDBListPage,
  parseIMDBType,
  filterTVShows,
  filterPotentialTVShows,
  selectItems,
} = imdb;
import { edge, page, isolate, spyFetch } from './fixtures';

isolate();
test('profile URLs normalize to a watchlist handle, never a caller-supplied host', () => {
  expect(parseListId('https://www.imdb.com/user/p.testprofile/watchlist/?ref_=test')).toEqual({
    type: 'profile',
    id: 'p.testprofile',
  });
  expect(parseListId('p.test/other')).toBeNull();
});
test('explicit null watchlist is unavailable rather than empty', async () => {
  spyFetch().mockResolvedValueOnce(Response.json({ data: { predefinedList: null } }));
  await expect(fetchIMDBList('ur123')).rejects.toMatchObject({ status: 404 });
});

test('unpositioned overlapping HTML pages cannot establish continuity', async () => {
  process.env.IMDB_SOURCE = 'html';
  spyFetch().mockImplementation(async (url) => {
    const ids = String(url).includes('page=2') ? [2, 3] : [1, 2];
    return new Response(
      `<div data-testid="list-page-mc-total-items">4 titles</div>${ids.map((id) => `<li data-testid="list-page-mc-list-item"><a href="/title/tt${id}/">Show ${id}</a></li>`).join('')}`
    );
  });
  await expect(fetchIMDBList('ls123')).rejects.toMatchObject({ status: 503 });
});
test('canonical IDs for lists, watchlists and their IMDb URLs only', () => {
  expect(parseListId('ls123')).toEqual({ type: 'list', id: 'ls123' });
  expect(parseListId('https://www.imdb.com/user/ur123/watchlist/?ref_=abc')).toEqual({
    type: 'user',
    id: 'ur123',
  });
  expect(parseListId('https://m.imdb.com/list/ls123/')).toEqual({ type: 'list', id: 'ls123' });
  for (const invalid of [
    '123',
    'https://imdb.com.example/list/ls123',
    'https://imdb.com/title/tt11',
    'ls-1',
  ])
    expect(parseListId(invalid)).toBeNull();
});

test('uses list edges and cursor pagination; counts raw entries before deduplication', async () => {
  const seen: unknown[] = [];
  spyFetch().mockImplementation(async (_, init) => {
    const { variables, query } = JSON.parse(String(init?.body));
    seen.push(variables.after);
    expect(query).toContain('LIST_ORDER');
    return Response.json(
      variables.after ? page([edge(1, 2), edge(2, 3)], 3) : page([edge(1)], 3, 'next')
    );
  });
  const items = await fetchIMDBList('ls123');
  expect(items.map((i) => i.imdbId)).toEqual(['tt1', 'tt2']);
  expect(items[0]).toMatchObject({
    position: 1,
    added: '2024-01-01',
    year: 2021,
    title: 'Title 1',
    type: 'tvSeries',
  });
  expect(seen).toEqual([null, 'next']);
  expect(await fetchIMDBList('https://www.imdb.com/list/ls123/', { maxItems: 1 })).toEqual(
    items.slice(0, 1)
  );
  expect(seen).toHaveLength(2);
});

test('a stable revision cannot prove continuity of overlapping unpositioned GraphQL pages', async () => {
  const unpositioned = (id: number) => ({ title: edge(id).title });
  spyFetch()
    .mockResolvedValueOnce(Response.json(page([1, 2].map(unpositioned), 4, 'next')))
    .mockResolvedValueOnce(Response.json(page([2, 3].map(unpositioned), 4)));
  await expect(fetchIMDBList('ls123')).rejects.toMatchObject({ status: 503 });
});

test('predefined watchlist accepts explicit zero; absent content is not zero', async () => {
  spyFetch().mockImplementation(async (_, init) => {
    const { query, variables } = JSON.parse(String(init?.body));
    expect(query).toContain('WATCH_LIST');
    return Response.json(variables.userId === 'ur123' ? page([], 0, null, true) : { data: {} });
  });
  expect(await fetchIMDBList('ur123')).toEqual([]);
  await expect(fetchIMDBList('ur456')).rejects.toMatchObject({ status: 503 });
});

for (const [name, bad] of Object.entries({
  'premature end': page([edge(2)], 3),
  'changed total': page([edge(2)], 2),
  'repeated cursor': page([edge(2)], 3, 'next'),
  'repeated page': page([edge(1)], 3, 'more'),
  'empty middle': page([], 3, 'more'),
  'malformed ID': page([edge(2), { title: { id: 'xx' } }], 3),
  'partial error': { ...page([edge(2), edge(3)], 3), errors: [{ message: 'internal error' }] },
  'wrong list': { data: { list: { ...page([edge(2), edge(3)], 3).data.list, id: 'ls12' } } },
}))
  test(`rejects ${name} instead of serving page one`, async () => {
    spyFetch()
      .mockResolvedValueOnce(Response.json(page([edge(1)], 3, 'next')))
      .mockImplementation(async () => Response.json(bad));
    await expect(fetchIMDBList('ls123')).rejects.toMatchObject({ status: 503 });
  });

test('HTML scope excludes recommendations and unrelated links and handles watchlists', async () => {
  process.env.IMDB_SOURCE = 'html';
  const list = page([edge(1), edge(2)], 2).data.list;
  const html = `<script id="__NEXT_DATA__">${JSON.stringify({ props: { pageProps: { mainColumnData: { list }, recommendation: edge(5).title } } })}</script><a href="/title/tt7">Other</a>`;
  const upstream = spyFetch().mockImplementation(async () => new Response(html));
  for (const id of ['ls123', 'ur123'])
    expect((await fetchIMDBList(id)).map((i) => i.imdbId)).toEqual(['tt1', 'tt2']);
  expect(upstream.mock.calls[1][0].toString()).toContain('/user/ur123/watchlist');
  expect(parseIMDBListPage('<a href="/title/tt7">Other</a>')).toEqual([]);
});

test('a same-size reorder between unversioned pages preserves the complete snapshot', async () => {
  process.env.IMDB_SOURCE = 'html';
  let now = Date.now();
  spyOn(Date, 'now').mockImplementation(() => now);
  let refreshing = false;
  let order = [1, 2, 3];
  spyFetch().mockImplementation(async (url) => {
    const second = String(url).includes('page=2');
    if (refreshing && second) order = [2, 3, 1];
    const rows = order.map(
      (id, i) =>
        `<li data-testid="list-page-mc-list-item"><a href="/title/tt${id}/">${i + 1}. Show ${id}</a></li>`
    );
    const visible = !refreshing ? rows : second ? rows.slice(2) : rows.slice(0, 2);
    return new Response(
      `<div data-testid="list-page-mc-total-items">3 titles</div>${visible.join('')}`
    );
  });
  const original = await imdb.getList('ls123');
  refreshing = true;
  now += 1800_000;
  const result = await imdb.getList('ls123');
  expect(result.state).toBe('stale');
  expect(result.value).toEqual(original.value);
  expect((await fetchIMDBList('ls123')).map((item) => item.imdbId)).toEqual(['tt1', 'tt2', 'tt3']);
});

test('a temporary reorder affecting only the last page cannot drop a title', async () => {
  process.env.IMDB_SOURCE = 'html';
  let moved = true;
  spyFetch().mockImplementation(async (url) => {
    const second = String(url).includes('page=2');
    const id = second && !moved ? 2 : 1;
    if (second) moved = false;
    return new Response(`<div data-testid="list-page-mc-total-items">2 titles</div>
      <li data-testid="list-page-mc-list-item"><a href="/title/tt${id}/">${second ? 2 : 1}. Show ${id}</a></li>`);
  });
  await expect(fetchIMDBList('ls123')).rejects.toMatchObject({ status: 503 });
});

test('numbered HTML pages follow the list total and preserve types', async () => {
  process.env.IMDB_SOURCE = 'html';
  const upstream = spyFetch().mockImplementation(async (url) => {
    const n = new URL(String(url)).searchParams.has('page') ? 2 : 1;
    return new Response(
      `<h1>Shows</h1><div data-testid="list-page-mc-total-items">2 titles</div><li data-testid="list-page-mc-list-item"><a href="/title/tt${n}/">${n}. Show ${n}</a> 2020 TV Mini Series</li>`
    );
  });
  const items = await fetchIMDBList('ls123');
  expect(items.map((i) => i.title)).toEqual(['Show 1', 'Show 2']);
  expect(items[0].type).toBe('tvMiniSeries');
  expect(upstream).toHaveBeenCalledTimes(4);
});

test('only matching JSON-LD types enrich unknown HTML rows without adding titles', async () => {
  process.env.IMDB_SOURCE = 'html';
  const html = `<div data-testid="list-page-mc-total-items">2 titles</div>
    <li data-testid="list-page-mc-list-item"><a href="/title/tt1/">1. One</a> 2020 59m</li>
    <li data-testid="list-page-mc-list-item"><a href="/title/tt2/">2. Two</a> TV Series</li>
    <script type="application/ld+json">{"@type":"ItemList","url":"/list/ls999/","itemListElement":[
      {"item":{"url":"/title/tt1/","@type":"TVSeries"}}
    ]}</script>
    <script type="application/ld+json">{"@type":"ItemList","url":"/list/ls123/","itemListElement":[
      {"item":{"url":"/title/tt3/","@type":"Movie"}},
      {"item":{"url":"/title/tt2/","@type":"Movie"}},
      {"item":{"url":"/title/tt1/","name":"Other","@type":"Movie"}}
    ]}</script>`;
  spyFetch().mockResolvedValueOnce(new Response(html));
  expect(await fetchIMDBList('ls123')).toEqual([
    { imdbId: 'tt1', position: 1, title: 'One', type: 'movie', year: 2020 },
    { imdbId: 'tt2', position: 2, title: 'Two', type: 'tvSeries', year: undefined },
  ]);
});

test('JSON-LD requires the identified list and valid total', async () => {
  process.env.IMDB_SOURCE = 'html';
  const list = {
    '@type': 'ItemList',
    url: 'https://www.imdb.com/list/ls123/',
    numberOfItems: 1,
    itemListElement: [
      { position: 1, item: { url: '/title/tt1/', name: 'One', '@type': 'TVSeries' } },
    ],
  };
  spyFetch().mockImplementation(
    async () => new Response(`<script type="application/ld+json">${JSON.stringify(list)}</script>`)
  );
  expect((await fetchIMDBList('ls123'))[0].title).toBe('One');
  await expect(fetchIMDBList('ls124')).rejects.toMatchObject({ status: 503 });
});

test('sorts globally before logical paging or caps without mutating the cached order', () => {
  const items = Array.from({ length: 1000 }, (_, i) => ({
    imdbId: `tt${i + 1}`,
    title: `Title ${i + 1}`,
    type: 'movie' as const,
    position: i + 1,
    year: i < 3 ? 2022 : undefined,
    added: i === 1 ? '2024-01-01' : undefined,
  }));
  expect(
    selectItems(items, { fetchAll: false, page: 2, sort: 'title', order: 'desc' })[0].imdbId
  ).toBe('tt750');
  expect(selectItems(items, { maxItems: 2, sort: 'year', order: 'desc' })).toEqual(
    items.slice(0, 2)
  );
  expect(selectItems(items, { sort: 'added', maxItems: 1 })).toEqual([items[1]]);
  expect(selectItems(items, { fetchAll: false })).toHaveLength(250);
  expect(items[0].imdbId).toBe('tt1');
});

test('series and mini-series are distinct from episodes, specials and unknowns', () => {
  const items = [
    'TV Series',
    'TV Mini-Series',
    'TV Special',
    'TV Episode',
    '1h 22m',
    '12 eps',
    '',
  ].map((label, i) => ({ imdbId: `tt${i}`, title: label, type: parseIMDBType(label) }));
  expect(filterTVShows(items).map((i) => i.imdbId)).toEqual(['tt0', 'tt1', 'tt5']);
  expect(filterPotentialTVShows(items).map((i) => i.imdbId)).toEqual(['tt0', 'tt1', 'tt5', 'tt6']);
});
