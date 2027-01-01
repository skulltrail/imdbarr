import { cached, ServiceError } from './cache.js';
import { graphqlPage, profileUser } from './graphql.js';
import { htmlPage } from './html.js';
import type { IMDBItem, ListId } from './types.js';
export { parseIMDBType, parseIMDBListPage, extractListMetadata } from './html.js';

export function parseListId(input: string): ListId | { type: 'profile'; id: string } | null {
  let id = input.trim();
  if (/^https?:\/\//i.test(id)) {
    let url: URL;
    try {
      url = new URL(id);
    } catch {
      return null;
    }
    if (url.username || url.password || !/^(?:www\.|m\.)?imdb\.com$/.test(url.host)) return null;
    id =
      url.pathname.match(/^\/list\/(ls\d+)\/?$/)?.[1] ??
      url.pathname.match(/^\/user\/(ur\d+|p\.[a-zA-Z0-9]+)\/watchlist\/?$/)?.[1] ??
      '';
  }
  if (/^p\.[a-zA-Z0-9]{1,100}$/.test(id)) return { type: 'profile', id };
  if (!/^(?:ur|ls)\d{1,20}$/.test(id)) return null;
  return { type: id.startsWith('ur') ? 'user' : 'list', id };
}

const types = new Set([
  'movie',
  'tvSeries',
  'tvMiniSeries',
  'tvEpisode',
  'tvSpecial',
  'short',
  'video',
  'unknown',
]);
function validItem(item: IMDBItem) {
  return (
    typeof item?.imdbId === 'string' &&
    /^tt\d+$/.test(item.imdbId) &&
    typeof item.title === 'string' &&
    !!item.title.trim() &&
    types.has(item.type) &&
    (item.year === undefined || Number.isInteger(item.year)) &&
    (item.added === undefined ||
      (typeof item.added === 'string' && Number.isFinite(Date.parse(item.added)))) &&
    Number.isSafeInteger(item.position) &&
    item.position! > 0
  );
}

async function collect(source: ListId, reader: string) {
  const items = new Map<string, IMDBItem>();
  const cursors = new Set<string>();
  const pages = new Set<string>();
  let next: string | undefined;
  let identity: string | undefined;
  let count = 0;

  async function readPage(number: number, cursor?: string) {
    const page =
      reader === 'graphql' ? await graphqlPage(source, cursor) : await htmlPage(source, number);
    const current = JSON.stringify([page.id, page.revision, page.total]);
    if (identity && current !== identity) throw Error('List changed during refresh');
    identity = current;
    if (source.type === 'list' && page.id && page.id !== source.id) throw Error('Wrong list');
    if (!Number.isSafeInteger(page.total) || page.total < 0 || (page.total && !page.items.length))
      throw Error('Missing list data');
    if (
      reader === 'html' &&
      (number > 1 || page.total > page.items.length) &&
      page.items.some((item) => item.position === undefined)
    ) {
      throw Error('Cannot verify HTML page boundaries');
    }
    const signature = JSON.stringify(page.items.map((item) => [item.imdbId, item.position]));
    return { page, signature };
  }

  for (let number = 1; number <= 40; number++) {
    const { page, signature } = await readPage(number, next);
    if (pages.has(signature)) throw Error('Repeated page');
    pages.add(signature);
    for (const item of page.items) {
      count++;
      item.position ??= count;
      if (!validItem(item) || item.position !== count) throw Error('Invalid or out-of-order entry');
      if (!items.has(item.imdbId)) items.set(item.imdbId, item);
    }
    if (count > page.total) throw Error('Too many entries');
    if (count === page.total && !page.next) {
      // Without a revision, require two matching passes before publishing. Compare
      // raw positions and IDs because duplicate titles are valid list entries.
      if (number > 1 && !page.revision?.trim()) {
        let cursor: string | undefined;
        let index = 0;
        for (const expected of pages) {
          const check = await readPage(++index, cursor);
          if (check.signature !== expected) throw Error('List changed during refresh');
          cursor = check.page.next;
          const more = index < number;
          if (reader === 'graphql' && !!cursor !== more) throw Error('Incomplete pagination');
        }
      }
      return [...items.values()];
    }
    if (reader === 'graphql') {
      next = page.next;
      if (count === page.total || !next || cursors.has(next)) throw Error('Incomplete pagination');
      cursors.add(next);
    }
  }
  throw Error('List exceeds 40 pages');
}

function seconds(name: string, fallback: number) {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

export async function getList(input: string) {
  const parsed = parseListId(input);
  if (!parsed) throw new ServiceError(400, 'Expected a public IMDb list or watchlist ID');
  const reader = process.env.IMDB_SOURCE || 'graphql';
  if (!['graphql', 'html'].includes(reader)) throw new ServiceError(503, 'Invalid IMDB_SOURCE');
  const source: ListId =
    parsed.type === 'profile' ? { type: 'user', id: await profileUser(parsed.id) } : parsed;
  return cached(
    `${reader}-${source.id}`,
    {
      fresh: seconds('IMDB_TTL_SECONDS', 1800),
      maxAge: seconds('IMDB_MAX_AGE_SECONDS', 86400),
      invalidateWith: [`${reader === 'html' ? 'graphql' : 'html'}-${source.id}`],
      valid: (value: unknown): value is IMDBItem[] =>
        Array.isArray(value) && value.every(validItem),
    },
    () => collect(source, reader)
  );
}

export interface FetchIMDBListOptions {
  fetchAll?: boolean;
  maxItems?: number;
  page?: number;
  sort?: 'position' | 'title' | 'year' | 'added';
  order?: 'asc' | 'desc';
}

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
export function selectItems(items: IMDBItem[], options: FetchIMDBListOptions = {}) {
  const { sort = 'position', order = 'asc', fetchAll = true, page = 1, maxItems } = options;
  const sorted = [...items].sort((a, b) => {
    const x = a[sort],
      y = b[sort];
    if ((x === undefined) !== (y === undefined)) return x === undefined ? 1 : -1;
    let result = 0;
    if (x !== undefined && y !== undefined) {
      if (sort === 'title') result = collator.compare(a.title, b.title);
      else if (sort === 'added') result = Date.parse(a.added!) - Date.parse(b.added!);
      else result = Number(x) - Number(y);
    }
    return (
      (order === 'desc' ? -result : result) ||
      (a.position ?? 0) - (b.position ?? 0) ||
      a.imdbId.localeCompare(b.imdbId, 'en')
    );
  });
  return fetchAll ? sorted.slice(0, maxItems) : sorted.slice((page - 1) * 250, page * 250);
}

export async function fetchIMDBList(input: string, options: FetchIMDBListOptions = {}) {
  return selectItems((await getList(input)).value, options);
}

export function filterTVShows(items: IMDBItem[]) {
  return items.filter((item) => item.type === 'tvSeries' || item.type === 'tvMiniSeries');
}
export function filterPotentialTVShows(items: IMDBItem[]) {
  return items.filter(
    (item) => item.type === 'tvSeries' || item.type === 'tvMiniSeries' || item.type === 'unknown'
  );
}
