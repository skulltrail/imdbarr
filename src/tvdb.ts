import { cached, ServiceError } from './cache.js';
import { request } from './http.js';
import type { IMDBItem, SonarrSeries, TMDBFindResponse, TMDBExternalIds } from './types.js';

export { clearCache, getCacheStats } from './cache.js';

interface Mapping {
  tvdbId: number | null;
  tmdbId: number;
  title: string;
}

export function isTMDBConfigured() {
  return !!process.env.TMDB_API_KEY;
}

function validId(id: unknown): id is number {
  return typeof id === 'number' && Number.isSafeInteger(id) && id > 0;
}

async function lookup(imdbId: string): Promise<Mapping | null> {
  const key = encodeURIComponent(process.env.TMDB_API_KEY!);
  const api = 'https://api.themoviedb.org/3';
  const find: TMDBFindResponse = JSON.parse(
    await request('tmdb', `${api}/find/${imdbId}?api_key=${key}&external_source=imdb_id`)
  );
  if (!Array.isArray(find.tv_results)) throw Error('Invalid TMDB search');
  if (!find.tv_results.length) return null;
  const show = find.tv_results[0];
  if (!validId(show.id)) throw Error('Invalid TMDB ID');
  const external: TMDBExternalIds = JSON.parse(
    await request('tmdb', `${api}/tv/${show.id}/external_ids?api_key=${key}`)
  );
  if (external.id != null && external.id !== show.id) throw Error('Mismatched TMDB ID');
  if (external.imdb_id != null && external.imdb_id !== imdbId) throw Error('Mismatched IMDb ID');
  if (external.tvdb_id !== null && !validId(external.tvdb_id)) throw Error('Invalid TVDB ID');
  return { tvdbId: external.tvdb_id, tmdbId: show.id, title: show.name || '' };
}

function mapping(id: string) {
  if (!isTMDBConfigured()) throw new ServiceError(503, 'TMDB API key not configured');
  if (!/^tt\d+$/.test(id)) throw new ServiceError(400, 'Invalid IMDb title ID');
  return cached(
    `tv-${id}`,
    {
      fresh: 86400,
      maxAge: 7 * 86400,
      allowStale: (value) => validId(value?.tvdbId),
      valid: (value: unknown): value is Mapping | null =>
        value === null ||
        (typeof value === 'object' &&
          'tvdbId' in value &&
          (value.tvdbId === null || validId(value.tvdbId)) &&
          'tmdbId' in value &&
          validId(value.tmdbId) &&
          'title' in value &&
          typeof value.title === 'string'),
    },
    () => lookup(id)
  );
}

export async function resolveIMDBToTVDB(id: string) {
  const { value } = await mapping(id);
  return value?.tvdbId ? value : null;
}

// Keep the batch in source order even when lookups finish out of order.
async function batches<T, U>(items: T[], run: (item: T) => Promise<U>): Promise<U[]> {
  const out: U[] = [];
  for (let start = 0; start < items.length; start += 5) {
    const results = await Promise.allSettled(items.slice(start, start + 5).map(run));
    for (const result of results) {
      if (result.status === 'rejected') throw result.reason;
      out.push(result.value);
    }
  }
  return out;
}

export async function sonarrView(items: IMDBItem[], offset: number, limit?: number) {
  let stale = false;
  const resolved = new Map<string, Mapping | null>();
  async function resolve(item: IMDBItem) {
    const result = await mapping(item.imdbId);
    if (result.state === 'stale') stale = true;
    resolved.set(item.imdbId, result.value);
    return result.value;
  }
  await batches(
    items.filter((item) => item.type === 'unknown'),
    resolve
  );
  const shows = items.filter(
    (item) => item.type === 'tvSeries' || item.type === 'tvMiniSeries' || resolved.get(item.imdbId)
  );
  const selected = shows.slice(offset, limit === undefined ? undefined : offset + limit);
  const rows = await batches(selected, async (item): Promise<SonarrSeries | null> => {
    const match = resolved.get(item.imdbId) ?? (await resolve(item));
    if (!match?.tvdbId) return null;
    return {
      TvdbId: match.tvdbId,
      TmdbId: match.tmdbId,
      Title: match.title || item.title,
      ImdbId: item.imdbId,
    };
  });
  return { series: rows.filter((row): row is SonarrSeries => row !== null), stale };
}

export async function convertToSonarrFormat(items: IMDBItem[]) {
  return (await sonarrView(items, 0)).series;
}
