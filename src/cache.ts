import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';

export class ServiceError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfter?: number
  ) {
    super(message);
  }
}

export interface CacheResult<T> {
  value: T;
  state: 'hit' | 'miss' | 'stale';
  age: number;
  assertCurrent: () => void;
}

interface Policy<T> {
  fresh: number;
  maxAge: number;
  valid: (value: unknown) => value is T;
  allowStale?: (value: T) => boolean;
  invalidateWith?: string[];
}

interface Entry {
  saved?: number;
  value?: unknown;
  failures?: number;
  until?: number;
  expires: number;
}

const pending = new Map<string, Promise<CacheResult<unknown>>>();
let generation = 0;
let hits = 0;
let misses = 0;
let stale = 0;
let writes = 0;

function directory() {
  const dir = process.env.CACHE_DIR || '.cache/imdbarr';
  mkdirSync(dir, { recursive: true });
  return dir;
}

function file(key: string) {
  if (!/^[a-zA-Z0-9_-]+$/.test(key)) throw Error('Invalid cache key');
  return join(directory(), `v1-${key}.json`);
}

function read(path: string): Entry | undefined {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (
      Number.isFinite(data?.expires) &&
      data.expires > Date.now() &&
      (data.until === undefined || Number.isFinite(data.until)) &&
      (data.failures === undefined || Number.isSafeInteger(data.failures))
    )
      return data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    if (!(error instanceof SyntaxError)) throw error;
  }
  rmSync(path, { force: true });
}

function files() {
  const dir = directory();
  return readdirSync(dir)
    .filter((name) => /^v1-(?!provider-)[\w-]+\.json$/.test(name))
    .map((name) => join(dir, name));
}

function prune() {
  const entries = files().map((path) => ({ path, modified: statSync(path).mtimeMs }));
  entries.sort((a, b) => b.modified - a.modified);
  let lists = 0,
    mappings = 0;
  for (const { path } of entries) {
    if (!read(path)) continue;
    if (path.endsWith('.json') && (path.includes('/v1-tv-') ? ++mappings > 10000 : ++lists > 128)) {
      rmSync(path, { force: true });
    }
  }
}

function save(path: string, data: Entry) {
  const temp = `${path}.tmp`;
  writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  renameSync(temp, path);
  if (writes++ % 128 === 0) prune();
}

function failure(previous: Entry | undefined, retryAfter = 0) {
  const failures = (previous?.failures ?? 0) + 1;
  const delay = Math.min(
    3600,
    Math.ceil(60 * 2 ** Math.min(6, failures - 1) * (1 + Math.random() * 0.25))
  );
  const until = Math.max(previous?.until ?? 0, Date.now() + Math.max(delay, retryAfter) * 1000);
  return { failures, until, expires: Math.max(previous?.expires ?? 0, until + 3600_000) };
}

function remaining(entry?: Entry) {
  return Math.max(0, Math.ceil(((entry?.until ?? 0) - Date.now()) / 1000));
}

export function checkProvider(provider: string) {
  const retry = remaining(read(file(`provider-${provider}`)));
  if (retry) throw new ServiceError(503, `${provider} is cooling down`, retry);
}

export function pauseProvider(provider: string, seconds?: number): never {
  const path = file(`provider-${provider}`);
  const entry = failure(read(path), seconds);
  save(path, entry);
  throw new ServiceError(503, `${provider} temporarily unavailable`, remaining(entry));
}

export function providerRecovered(provider: string) {
  const path = file(`provider-${provider}`);
  const entry = read(path);
  if (entry && !remaining(entry)) rmSync(path, { force: true });
}

export function cached<T>(
  key: string,
  policy: Policy<T>,
  load: () => Promise<T>
): Promise<CacheResult<T>> {
  const path = file(key);
  const active = pending.get(path);
  if (active) return active as Promise<CacheResult<T>>;
  const started = generation;
  const task = refresh()
    .then((result) => {
      checkGeneration();
      return result;
    })
    .finally(() => {
      if (pending.get(path) === task) pending.delete(path);
    });
  pending.set(path, task);
  return task;

  function checkGeneration() {
    if (started !== generation) throw new ServiceError(503, 'Cache was cleared', 1);
  }

  function snapshot(value: T, state: CacheResult<T>['state'], saved: number): CacheResult<T> {
    return {
      value,
      state,
      age: Math.floor((Date.now() - saved) / 1000),
      assertCurrent() {
        checkGeneration();
        if (read(path)?.saved !== saved || Date.now() - saved >= policy.maxAge * 1000)
          throw new ServiceError(503, 'Snapshot no longer available', 1);
      },
    };
  }

  async function refresh(): Promise<CacheResult<T>> {
    const entry = read(path);
    const value = entry?.value;
    const age = () => Math.floor((Date.now() - (entry?.saved ?? NaN)) / 1000);
    const valid = typeof entry?.saved === 'number' && age() >= 0 && policy.valid(value);
    if (valid && age() < Math.min(policy.fresh, policy.maxAge)) {
      hits++;
      return snapshot(value, 'hit', entry.saved!);
    }
    misses++;
    const retry = remaining(entry);
    let result: T;
    try {
      if (retry) throw new ServiceError(503, 'Refresh deferred', retry);
      result = await load();
      if (!policy.valid(result)) throw Error('Invalid result');
    } catch (error) {
      if (error instanceof ServiceError && error.status !== 503) {
        if (started === generation) {
          rmSync(path, { force: true });
          for (const related of policy.invalidateWith ?? []) rmSync(file(related), { force: true });
        }
        throw error;
      }
      const next = retry
        ? entry!
        : failure(entry, error instanceof ServiceError ? error.retryAfter : undefined);
      if (!retry && started === generation) save(path, { ...entry, ...next });
      if (valid && age() < policy.maxAge && (policy.allowStale?.(value) ?? true)) {
        stale++;
        return snapshot(value, 'stale', entry.saved!);
      }
      throw new ServiceError(503, 'No complete cached result available', remaining(next));
    }
    const saved = Date.now();
    if (started === generation)
      save(path, { saved, value: result, expires: saved + policy.maxAge * 1000 });
    return snapshot(result, 'miss', saved);
  }
}

export function getCacheStats() {
  return { keys: files().length, hits, misses, stale, pending: pending.size };
}

export function clearCache() {
  generation++;
  pending.clear();
  for (const path of files()) rmSync(path, { force: true });
  hits = misses = stale = 0;
}
