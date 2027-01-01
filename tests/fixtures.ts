import { beforeEach, afterEach, mock, spyOn } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

export function spyFetch() {
  // Mock the request signature only; Bun also exposes fetch.preconnect.
  const web: { fetch: (...args: Parameters<typeof fetch>) => Promise<Response> } = globalThis;
  return spyOn(web, 'fetch');
}

export function isolate() {
  const keys = [
    'IMDBARR_SOURCE_ID',
    'CACHE_DIR',
    'IMDB_SOURCE',
    'TMDB_API_KEY',
    'IMDB_TTL_SECONDS',
    'IMDB_MAX_AGE_SECONDS',
  ];
  const env = new Map(keys.map((k) => [k, process.env[k]]));
  beforeEach(() => {
    delete process.env.IMDBARR_SOURCE_ID;
    process.env.CACHE_DIR = mkdtempSync(join(tmpdir(), 'imdbarr-'));
    process.env.IMDB_SOURCE = 'graphql';
    process.env.TMDB_API_KEY = 'test';
    delete process.env.IMDB_TTL_SECONDS;
    delete process.env.IMDB_MAX_AGE_SECONDS;
  });
  afterEach(() => {
    mock.restore();
    rmSync(process.env.CACHE_DIR!, { recursive: true, force: true });
    for (const [key, value] of env)
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
}

export function edge(id: number, position = id, type = 'tvSeries') {
  return {
    node: { absolutePosition: position, createdDate: '2024-01-01' },
    title: {
      id: `tt${id}`,
      titleText: { text: `Title ${id}` },
      titleType: { id: type },
      releaseYear: { year: 2020 + id },
    },
  };
}
export function page(
  edges: unknown[],
  total = edges.length,
  cursor: string | null = null,
  watch = false
) {
  const list = {
    id: 'ls123',
    lastModifiedDate: '2024-01-01T00:00:00Z',
    author: { userId: 'ur123' },
    titleListItemSearch: {
      total,
      edges,
      pageInfo: { hasNextPage: cursor !== null, endCursor: cursor },
    },
  };
  return { data: { [watch ? 'predefinedList' : 'list']: list } };
}
