import 'dotenv/config';
import { getList, filterTVShows } from '../src/imdb.js';

async function main() {
  const id = process.argv[2];
  if (!id) throw new Error('Usage: bun scripts/check.ts <list or watchlist ID or URL>');

  try {
    const { value: items, state, age } = await getList(id);
    const tv = filterTVShows(items);

    const typeCounts = items.reduce<Record<string, number>>((acc, it) => {
      acc[it.type] = (acc[it.type] || 0) + 1;
      return acc;
    }, {});

    console.log(
      JSON.stringify(
        {
          source: process.env.IMDB_SOURCE || 'graphql',
          cache: state,
          ageSeconds: age,
          totalItems: items.length,
          tvShowCount: tv.length,
          typeCounts,
          tvTitles: tv.map((t) => t.title),
        },
        null,
        2
      )
    );
  } catch (error) {
    console.error('Error:', error);
    process.exit(1);
  }
}

main();
