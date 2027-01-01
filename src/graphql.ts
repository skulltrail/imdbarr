import { cached, ServiceError } from './cache.js';
import { request } from './http.js';
import type { IMDBItem, ListId, ListPage } from './types.js';

const fields = `
  id lastModifiedDate author { userId }
  titleListItemSearch(first: 250, after: $after, sort: { by: LIST_ORDER, order: ASC }) {
    total pageInfo { hasNextPage endCursor }
    edges {
      node { absolutePosition createdDate }
      title { id titleText { text } originalTitleText { text } titleType { id } releaseYear { year } }
    }
  }`;

const queries = {
  user: `query Watchlist($userId: ID!, $after: String) {
    predefinedList(classType: WATCH_LIST, userId: $userId) { ${fields} }
  }`,
  list: `query List($id: ID!, $after: String) { list(id: $id) { ${fields} } }`,
};

export function titleType(value: string | undefined): IMDBItem['type'] {
  switch (value?.toLowerCase()) {
    case 'tvseries':
      return 'tvSeries';
    case 'tvminiseries':
      return 'tvMiniSeries';
    case 'tvepisode':
      return 'tvEpisode';
    case 'tvspecial':
      return 'tvSpecial';
    case 'movie':
    case 'feature':
    case 'tvmovie':
      return 'movie';
    case 'tvshort':
    case 'short':
      return 'short';
    case 'video':
    case 'videogame':
      return 'video';
    default:
      return 'unknown';
  }
}

interface Edge {
  node?: { absolutePosition?: number; createdDate?: string };
  title: {
    id: string;
    titleText?: { text: string };
    originalTitleText?: { text: string };
    titleType?: { id: string };
    releaseYear?: { year: number };
  };
}
interface ListNode {
  id?: string;
  author?: { userId?: string };
  lastModifiedDate?: string;
  titleListItemSearch: {
    total: number;
    edges: Edge[];
    pageInfo?: { hasNextPage: boolean; endCursor?: string };
  };
}

export function parseConnection(list: ListNode, source?: ListId, graphql = false): ListPage {
  const { edges, total, pageInfo } = list.titleListItemSearch;
  if (source?.type === 'list' && (list.id || graphql) && list.id !== source.id)
    throw Error('Wrong list');
  if (source?.type === 'user' && list.author?.userId && list.author.userId !== source.id)
    throw Error('Wrong owner');
  if (!Array.isArray(edges) || !Number.isSafeInteger(total) || total < 0)
    throw Error('Malformed list');
  if (
    graphql &&
    (typeof pageInfo?.hasNextPage !== 'boolean' ||
      (pageInfo.hasNextPage && (typeof pageInfo.endCursor !== 'string' || !pageInfo.endCursor)))
  )
    throw Error('Broken pagination');
  const items = edges.map(({ node, title }) => {
    if (graphql && !title.titleType?.id?.trim()) throw Error('Missing title type');
    const year = title.releaseYear?.year;
    return {
      imdbId: title.id,
      title: title.titleText?.text || title.originalTitleText?.text || title.id,
      type: titleType(title.titleType?.id),
      year: Number.isInteger(year) ? year : undefined,
      position: node?.absolutePosition ?? undefined,
      added: node?.createdDate ?? undefined,
    };
  });
  return {
    id: list.id,
    revision: list.lastModifiedDate,
    total,
    items,
    next: pageInfo?.hasNextPage ? pageInfo.endCursor : undefined,
  };
}

async function queryRoot(root: string, query: string, variables: Record<string, string | null>) {
  const body = await request('imdb', 'https://api.graphql.imdb.com/', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'x-imdb-client-name': 'imdbarr',
    },
    body: JSON.stringify({ query, variables }),
  });
  const { data, errors } = JSON.parse(body);
  const list = data?.[root];
  if (errors?.length) {
    // A nested author or title failure says nothing about list visibility.
    const denied = errors.some(
      (e: { path?: unknown[]; message?: string; extensions?: { code?: string } }) => {
        if (e.path && (e.path.length !== 1 || e.path[0] !== root)) return false;
        if (!e.path && /\(\/(?:predefinedList|list)\//.test(e.message ?? '')) return false;
        return /RESOURCE_NOT_FOUND|FORBIDDEN|Permission denied/i.test(
          `${e.extensions?.code ?? ''} ${e.message ?? ''}`
        );
      }
    );
    if (list == null && denied) {
      throw new ServiceError(404, 'List missing or private');
    }
    throw Error('Incomplete GraphQL result');
  }
  if (list === null) throw new ServiceError(404, 'List missing or private');
  return list;
}

export async function profileUser(profileId: string): Promise<string> {
  const result = await cached(
    `profile-${profileId.slice(2)}`,
    {
      fresh: 86400,
      maxAge: 86400,
      valid: (value: unknown): value is string =>
        typeof value === 'string' && /^ur\d{1,20}$/.test(value),
    },
    async () => {
      const profile = await queryRoot(
        'userProfile',
        'query Profile($profileId: ID!) { userProfile(input: { profileId: $profileId }) { userId } }',
        { profileId }
      );
      return profile.userId;
    }
  );
  return result.value;
}

export async function graphqlPage(source: ListId, after?: string): Promise<ListPage> {
  const watch = source.type === 'user';
  const list = await queryRoot(watch ? 'predefinedList' : 'list', queries[source.type], {
    [watch ? 'userId' : 'id']: source.id,
    after: after ?? null,
  });
  return parseConnection(list, source, true);
}
