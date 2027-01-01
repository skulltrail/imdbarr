import * as cheerio from 'cheerio';
import { ServiceError } from './cache.js';
import { parseConnection, titleType } from './graphql.js';
import { request } from './http.js';
import type { IMDBItem, ListId, ListPage } from './types.js';

export function parseIMDBType(metadata: string): IMDBItem['type'] {
  if (/\bTV Episode\b/i.test(metadata)) return 'tvEpisode';
  if (/\bmini[ -]?series\b/i.test(metadata)) return 'tvMiniSeries';
  if (/\bTV Special\b/i.test(metadata)) return 'tvSpecial';
  if (/\bTV Series\b|\b\d+\s*(?:eps?|episodes?|seasons?)\b/i.test(metadata)) return 'tvSeries';
  if (/\bshort\b/i.test(metadata)) return 'short';
  if (/\bvideo\b/i.test(metadata)) return 'video';
  if (/\bmovie\b|\b\d+h\b/i.test(metadata)) return 'movie';
  return 'unknown';
}

function json(text: string) {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function parseHtml(html: string, source?: ListId): ListPage {
  const $ = cheerio.load(html);
  const props = json($('#__NEXT_DATA__').first().text())?.props?.pageProps;
  const main = props?.mainColumnData;
  const list = main?.list ?? main?.predefinedList ?? main?.watchlist;
  if (list?.isPublic === false || $('[data-testid="list-private"]').length)
    throw new ServiceError(404, 'List is private');
  const connection = list?.titleListItemSearch;
  if (connection?.edges) return parseConnection(list, source);
  const count = $('[data-testid="list-page-mc-total-items"]')
    .first()
    .text()
    .replace(/,/g, '')
    .match(/\b(\d+)\s+titles?\b/i);
  const total = connection?.total ?? (count ? Number(count[1]) : NaN);
  const items: IMDBItem[] = [];
  const rows = $('[data-testid="list-page-mc-list-item"], .lister-list > .lister-item');
  rows.each((_, row) => {
    const link = $(row)
      .find('a[href*="/title/tt"]')
      .filter((_, a) => !!$(a).text().trim())
      .first();
    const label = link.text().trim();
    const imdbId = link.attr('href')?.match(/\/title\/(tt\d+)\b/)?.[1];
    if (!imdbId) throw Error('Missing title link');
    const info =
      $(row).find('.cli-title-metadata, .lister-item-year, .runtime').text() ||
      $(row).text().replace(label, '');
    const year = info.match(/\b(?:18|19|20)\d{2}\b/);
    items.push({
      imdbId,
      title: label.replace(/^\d+\.\s+/, ''),
      type: parseIMDBType(info),
      year: year ? Number(year[0]) : undefined,
      position: Number(label.match(/^(\d+)\.\s+/)?.[1]) || undefined,
    });
  });
  const page = { items, total, id: list?.id, revision: list?.lastModifiedDate };
  if (!source || total === 0 || (items.length && !items.some((row) => row.type === 'unknown')))
    return page;
  const path = source.type === 'user' ? `/user/${source.id}/watchlist` : `/list/${source.id}`;
  for (const script of $('script[type="application/ld+json"]').toArray()) {
    const data = json($(script).text());
    if (data?.['@type'] !== 'ItemList' || !Array.isArray(data.itemListElement)) continue;
    if (typeof data.url !== 'string' || !URL.canParse(data.url, 'https://www.imdb.com')) continue;
    const url = new URL(data.url, 'https://www.imdb.com');
    if (url.hostname !== 'www.imdb.com' || url.pathname.replace(/\/$/, '') !== path) continue;
    if (items.length) {
      const types = new Map<string, IMDBItem['type']>();
      for (const entry of data.itemListElement) {
        const item = entry?.item;
        const id = typeof item?.url === 'string' && item.url.match(/\/title\/(tt\d+)\b/)?.[1];
        if (id && typeof item['@type'] === 'string') types.set(id, titleType(item['@type']));
      }
      for (const row of items) {
        if (row.type === 'unknown') row.type = types.get(row.imdbId) ?? row.type;
      }
      return page;
    }
    for (const { item, position } of data.itemListElement) {
      const imdbId = item.url.match(/\/title\/(tt\d+)\b/)?.[1];
      items.push({
        imdbId,
        title: item.name,
        type: titleType(item['@type']),
        position,
        year: Number(item.datePublished?.slice(0, 4)) || undefined,
      });
    }
    return { ...page, total: Number.isSafeInteger(total) ? total : data.numberOfItems };
  }
  return page;
}

export function parseIMDBListPage(html: string) {
  return parseHtml(html).items;
}
export function extractListMetadata(html: string) {
  const { total } = parseHtml(html);
  return {
    totalItems: Number.isSafeInteger(total) ? total : 0,
    listTitle: cheerio.load(html)('h1').first().text().trim() || undefined,
  };
}

export async function htmlPage(source: ListId, page: number) {
  const path = source.type === 'list' ? `list/${source.id}` : `user/${source.id}/watchlist`;
  const url = new URL(`https://www.imdb.com/${path}/?view=detail&sort=list_order,asc`);
  if (page > 1) url.searchParams.set('page', String(page));
  return parseHtml(
    await request('imdb', url.href, {
      headers: { Accept: 'text/html', 'Accept-Language': 'en-US' },
    }),
    source
  );
}
