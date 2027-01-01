import 'dotenv/config';
import express, { Request, Response, NextFunction } from 'express';
import { clearCache, getCacheStats, ServiceError } from './cache.js';
import { getList, parseListId, selectItems } from './imdb.js';
import { isTMDBConfigured, sonarrView } from './tvdb.js';

const app = express();
const PORT = parseInt(process.env.PORT || '3000', 10);
app.use(express.json());

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', tmdbConfigured: isTMDBConfigured(), cache: getCacheStats() });
});

app.get('/', (_req, res) => {
  const base = process.env.BASE_URL || `http://localhost:${PORT}`;
  function endpoint(path: string, kind: 'tv' | 'movies' | 'metadata' = 'metadata') {
    const url = `${base}/${path}${kind === 'metadata' ? '' : `/${kind}`}`;
    return {
      url,
      description:
        kind === 'tv'
          ? 'TV series in Sonarr format'
          : kind === 'movies'
            ? 'Movies for Radarr (Steven Lu)'
            : 'Public IMDb titles with metadata',
      sonarrCompatible: kind === 'tv',
    };
  }
  res.json({
    name: 'IMDB API for Sonarr',
    version: '0.8.0',
    description: 'Convert public IMDb lists to Sonarr and Radarr import lists',
    endpoints: {
      watchlist: endpoint('watchlist/{userId}'),
      watchlistTV: endpoint('watchlist/{userId}', 'tv'),
      watchlistMovies: endpoint('watchlist/{userId}', 'movies'),
      list: endpoint('list/{listId}'),
      listTV: endpoint('list/{listId}', 'tv'),
      listMovies: endpoint('list/{listId}', 'movies'),
      feedTV: endpoint('feed', 'tv'),
      feedMovies: endpoint('feed', 'movies'),
    },
    requirements: { imdb: 'Public list or watchlist', tmdb: 'TMDB_API_KEY required for /tv' },
    notes: {
      formats: { base: 'Metadata object with items[]', sonarr: 'Bare JSON array with TVDB IDs' },
      sorting: 'sort=position|added|title|year and order=asc|desc (default position ascending)',
      pagination: {
        fetchAll: 'false selects a 250-item page of the sorted snapshot',
        page: '1-based, requires fetchAll=false',
        maxItems: 'Cap sorted entries before TV filtering',
        legacy: 'offset and limit slice the filtered result',
      },
      cache:
        'X-IMDb-Cache and X-IMDb-Age (seconds) describe the last complete snapshot. Retry 503 responses after Retry-After.',
    },
  });
});

function options(query: Request['query']) {
  function integer(key: string, min: number) {
    const value = query[key];
    if (value === undefined) return;
    if (
      typeof value !== 'string' ||
      !/^\d+$/.test(value) ||
      !Number.isSafeInteger(Number(value)) ||
      Number(value) < min
    )
      throw new ServiceError(400, `Invalid ${key}`);
    return Number(value);
  }
  function choice<T extends string>(key: string, values: readonly T[]): T {
    const value = query[key];
    if (value === undefined) return values[0];
    const match = values.find((option) => option === value);
    if (!match) throw new ServiceError(400, `Invalid ${key}`);
    return match;
  }
  const fetchAll = choice('fetchAll', ['true', 'false']) === 'true';
  const page = integer('page', 1);
  const maxItems = integer('maxItems', 1);
  if ((fetchAll && page !== undefined) || (!fetchAll && maxItems !== undefined))
    throw new ServiceError(400, 'Use page with fetchAll=false or maxItems with fetchAll=true');
  return {
    fetchAll,
    page,
    maxItems,
    sort: choice('sort', ['position', 'added', 'title', 'year']),
    order: choice('order', ['asc', 'desc']),
    offset: integer('offset', 0) ?? 0,
    limit: integer('limit', 0),
  };
}

function listRoute(kind: 'metadata' | 'tv' | 'movies') {
  return async (req: Request, res: Response, next: NextFunction) => {
    try {
      const { userId, listId } = req.params;
      const id = userId ?? listId ?? process.env.IMDBARR_SOURCE_ID;
      const opts = options(req.query);
      if (!userId && !listId && (!id || !parseListId(id)))
        throw new ServiceError(503, 'No valid feed source configured');
      if (!parseListId(id)) throw new ServiceError(400, 'Invalid IMDb list or watchlist ID');
      if (kind === 'tv' && !isTMDBConfigured())
        throw new ServiceError(503, 'TMDB API key not configured');
      const snapshot = await getList(id);
      const items = selectItems(snapshot.value, opts);
      const { offset } = opts;
      const legacy = (userId || listId) && kind !== 'movies';
      const limit = legacy && opts.limit === 0 ? undefined : opts.limit;
      res.set({
        'X-IMDb-Cache': snapshot.state,
        'X-IMDb-Age': String(snapshot.age),
        'Cache-Control': 'no-store',
      });
      if (kind === 'tv') {
        const view = await sonarrView(items, offset, limit);
        snapshot.assertCurrent();
        res.set('X-TMDB-Stale', String(view.stale));
        res.json(view.series);
      } else if (kind === 'movies') {
        const movies = items.filter((item) => item.type === 'movie');
        res.json(
          movies
            .slice(offset, limit === undefined ? undefined : offset + limit)
            .map((item) => ({ imdb_id: item.imdbId, title: item.title }))
        );
      } else {
        res.json({
          userId,
          listId,
          totalItems: items.length,
          offset,
          limit: limit ?? null,
          items: items.slice(offset, limit === undefined ? undefined : offset + limit),
        });
      }
    } catch (error) {
      next(error);
    }
  };
}

app.get(['/watchlist/:userId', '/list/:listId'], listRoute('metadata'));
app.get(['/watchlist/:userId/tv', '/list/:listId/tv', '/feed/tv'], listRoute('tv'));
app.get(['/watchlist/:userId/movies', '/list/:listId/movies', '/feed/movies'], listRoute('movies'));
app.post('/admin/cache/clear', (_req, res) => {
  clearCache();
  res.json({ message: 'Cache cleared', stats: getCacheStats() });
});
app.use((error: unknown, _req: Request, res: Response, _next: NextFunction) => {
  if (error instanceof ServiceError) {
    if (error.retryAfter) res.set('Retry-After', String(error.retryAfter));
    res.status(error.status).json({ error: error.message });
  } else {
    res.status(500).json({ error: 'Internal server error' });
  }
});

if (require.main === module)
  app.listen(PORT, () => console.log(`imdbarr listening on port ${PORT}`));
export default app;
