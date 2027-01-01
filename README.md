# imdbarr

A lightweight API that converts public IMDb watchlists and lists into Sonarr Custom Lists and Radarr Steven Lu lists.

## Features

- 📺 **Sonarr Integration** - TV shows with TVDB IDs in Sonarr-compatible format
- 🔄 **On-demand sync** - Refreshes expired public lists when requested
- 🌐 **Multi-user Support** - Works with any public IMDB watchlist or list
- 💾 **Persistent cache** - Shares complete snapshots across routes and restarts
- **Sorting** - Keep IMDb list order or sort by date added, title, or release year
- 🎯 **Direct Integration** - Returns exactly what Sonarr expects
- 📊 **Complete Metadata** - Access full IMDB data via base endpoints
- 📑 **Large List Support** - Automatically fetches all pages for lists with 250+ items

## Quick Start

### 1. Get a TMDB API Key (Free, only needed for `/tv`)

1. Create a free account at [TMDB](https://www.themoviedb.org/signup)
2. Go to [API Settings](https://www.themoviedb.org/settings/api)
3. Request an API key (choose "Developer" for personal use)

### 2. Clone and Setup

```bash
git clone https://github.com/skulltrail/imdbarr.git
cd imdbarr

# Install dependencies
bun install

# Configure environment
cp .env.example .env
# Edit .env and add your TMDB_API_KEY
```

### 3. Run the API

```bash
# Development mode (with hot reload)
bun run dev

# Production mode
bun run build
bun start
```

## API Endpoints

### Endpoint Structure

All endpoints follow a consistent pattern:

- **Base endpoints** (`/watchlist/:userId`, `/list/:listId`) - Return complete IMDB metadata for all content types
- **`/tv` filter** - Returns only TV shows in Sonarr-compatible format (TVDB IDs)
- **`/movies` filter** - Returns movies and TV movies in Radarr's Steven Lu format (`imdb_id` and `title`)

### Watchlist Endpoints

| Endpoint                    | Description                       | Format         |
| --------------------------- | --------------------------------- | -------------- |
| `GET /watchlist/:userId`    | All items with complete metadata  | JSON (wrapped) |
| `GET /watchlist/:userId/tv` | TV shows only (Sonarr-compatible) | JSON array     |

### List Endpoints

| Endpoint               | Description                       | Format         |
| ---------------------- | --------------------------------- | -------------- |
| `GET /list/:listId`    | All items with complete metadata  | JSON (wrapped) |
| `GET /list/:listId/tv` | TV shows only (Sonarr-compatible) | JSON array     |

### Admin Endpoints

| Endpoint                  | Description                                                                 |
| ------------------------- | --------------------------------------------------------------------------- |
| `GET /`                   | API documentation                                                           |
| `GET /health`             | Health check with cache stats                                               |
| `POST /admin/cache/clear` | Clear list snapshots and TVDB mappings; upstream cooldowns remain in effect |

### User IDs and List IDs

- **Profile ID**: A `p.` handle from a watchlist URL. imdbarr resolves it to the user ID through IMDb GraphQL and caches that lookup for one day.
- **User ID** (watchlist): Starts with `ur` followed by digits
- **List ID** (custom list): Starts with `ls` followed by digits

Find your User ID by going to your IMDB profile - it's in the URL.

### Output Formats

- **Base Format** (`/watchlist/:userId`, `/list/:listId`): JSON object with metadata including `totalItems`, `offset`, `limit`, `items[]`
- **Sonarr Format** (`/tv`): JSON array with `TvdbId`, `Title`, `TmdbId`, `ImdbId`

## Using one source for Sonarr and Radarr

Set `IMDBARR_SOURCE_ID` to the public watchlist or list ID on the server. This keeps the ID out of the import URLs. The feeds still contain your titles; keep them on a trusted network. Both routes return `503` until the source is configured.

| Manager | Import list type | URL when sharing a Docker network |
| ------- | ---------------- | --------------------------------- |
| Sonarr  | Custom List      | `http://imdbarr:3000/feed/tv`     |
| Radarr  | Steven Lu        | `http://imdbarr:3000/feed/movies` |

In each manager, open **Settings → Import Lists**, add the specified type, enter the URL, choose a root folder and quality profile, then **Test** and **Save**. Radarr resolves movie IMDb IDs itself. For individual lists, append `/movies` or `/tv` to either base endpoint instead.

## Configuring Sonarr

1. Open Sonarr → **Settings** → **Import Lists**
1. Click **+** to add a new list
1. Choose **Custom List**
1. Configure:
   - **Name**: IMDB Watchlist
   - **URL**: `http://your-server:3000/watchlist/{userId}/tv` (your user ID)
   - **Monitor**: Your preference
   - **Quality Profile**: Your preference
1. Click **Save**

Sonarr will now automatically import TV shows from your IMDB watchlist!

## How It Works

```text
Public IMDb list → Validate all pages → Save snapshot → Sort → Filter TV shows → TVDB IDs → Sonarr JSON
```

1. Read the public list or watchlist in IMDb order. The default reader uses IMDb's undocumented web GraphQL API, following cursors for up to 40 pages. `IMDB_SOURCE=html` explicitly selects the HTML reader instead. It reads list-specific embedded data, scoped rows or a matching JSON-LD list. There is no automatic switching on errors.
2. Verify the source total and list revision across pages, then keep each IMDb ID's earliest position. If IMDb omits the revision on a multi-page list, imdbarr reads the list twice and checks that the IDs and positions match. A repeated page, inconsistent list, broken cursor, challenge or incomplete response never replaces a good snapshot.
3. Sort and select the requested entries locally. `/tv` keeps series and miniseries, checks ambiguous types with TMDB, then resolves TVDB IDs. Confirmed missing matches are omitted. Temporary errors never return a partially resolved array.

See [the source comparison](docs/research.md) for background on Watcharr, NZBGet and Sonarr.

### Output Format Examples

**Base Format** (`/watchlist/:userId`, `/list/:listId`):

```json
{
  "userId": "{userId}",
  "totalItems": 42,
  "offset": 0,
  "limit": null,
  "items": [
    {
      "imdbId": "{titleId}",
      "title": "Fight Club",
      "type": "movie",
      "year": 1999
    },
    {
      "imdbId": "{titleId}",
      "title": "The Bear",
      "type": "tvSeries",
      "year": 2022
    }
  ]
}
```

**Sonarr Custom List Format** (`/tv`):

```json
[
  {
    "TvdbId": 121361,
    "Title": "The Bear",
    "TmdbId": 194764,
    "ImdbId": "{titleId}"
  }
]
```

## Environment Variables

| Variable               | Required   | Default                 | Description                                                                       |
| ---------------------- | ---------- | ----------------------- | --------------------------------------------------------------------------------- |
| `TMDB_API_KEY`         | `/tv` only | -                       | Your TMDB API key                                                                 |
| `IMDB_SOURCE`          | No         | `graphql`               | `graphql` or `html`                                                               |
| `IMDB_TTL_SECONDS`     | No         | `1800`                  | Refresh on the first request after this age                                       |
| `IMDB_MAX_AGE_SECONDS` | No         | `86400`                 | Maximum age from last success, including stale use                                |
| `CACHE_DIR`            | No         | `.cache/imdbarr`        | Writable storage for one server process; Compose mounts a named volume at `/data` |
| `PORT`                 | No         | `3000`                  | Server port                                                                       |
| `BASE_URL`             | No         | `http://localhost:3000` | Base URL for docs                                                                 |

## Query Parameters

### Sorting and paging

All list routes use the same complete, deduplicated snapshot. A cold request fetches all source pages even for a small slice. Changing the sort, page, or result limit reuses the snapshot. Ties retain ascending list position, then IMDb ID. Missing years and dates sort last in either direction; the HTML reader may lack dates.

| Parameter  | Default    | Description                                                          |
| ---------- | ---------- | -------------------------------------------------------------------- |
| `sort`     | `position` | `position` (IMDb list order), `added`, `title` or `year`             |
| `order`    | `asc`      | `asc` or `desc`                                                      |
| `fetchAll` | `true`     | Set to `false` to select one logical page of 250 entries             |
| `maxItems` | -          | Cap sorted entries **before** TV filtering; requires `fetchAll=true` |
| `page`     | `1`        | 1-based logical page of sorted entries; requires `fetchAll=false`    |

**Examples:**

```bash
# Fetch entire list - all pages merged (default)
GET /list/{listId}

# Select the first 500 items
GET /list/{listId}?maxItems=500

# 20 most recently added series; use limit, not maxItems, to filter first
GET /watchlist/{userId}/tv?sort=added&order=desc&limit=20

# Get only the first page (250 items max)
GET /list/{listId}?fetchAll=false

# Get page 3 specifically
GET /list/{listId}?fetchAll=false&page=3
```

### Result Slicing

After selecting the sorted page or capped list and filtering for TV, use `offset` and `limit` independently. On the original list and watchlist endpoints (metadata and `/tv`), `limit=0` means no limit. TVDB resolution can omit unmapped shows. Metadata `totalItems` counts selected entries before this slice. Invalid options return `400`.

| Parameter | Description                       |
| --------- | --------------------------------- |
| `limit`   | Maximum number of items to return |
| `offset`  | Number of items to skip           |

**Examples:**

```bash
# Get items 51-100 from the full list
GET /watchlist/{userId}?limit=50&offset=50

# Combine with maxItems: select up to 1000, return items 101-200
GET /list/{listId}?maxItems=1000&limit=100&offset=100
```

## Refreshes and outages

Concurrent requests share a refresh. `X-IMDb-Cache` is `miss` (new snapshot), `hit` (fresh), or `stale` (refresh unavailable). `X-IMDb-Age` is seconds since the last successful fetch. The defaults allow 30 minutes of freshness and 24 hours total age. TVDB mappings are fresh for 24 hours and usable for up to seven days during an outage; `/tv` sets `X-TMDB-Stale: true` when using stale mappings.

Requests are paced separately for IMDb and TMDB. A throttle or challenge pauses requests to that provider across lists, including after restart. imdbarr respects `Retry-After` and otherwise backs off with jitter from one minute to one hour. A later client request retries after the cooldown. If no safe copy exists, clients get `503` with `Retry-After`. A confirmed missing or private list returns `404` and invalidates the snapshot. A verified empty list is a successful response.

## Deployment

### Docker

From the repository root, build with the included [Dockerfile](Dockerfile). It compiles the TypeScript source inside the image. Run with the `.env` file from Quick Start:

```bash
docker build -t imdbarr .
docker run -d -p 3000:3000 --env-file .env -e CACHE_DIR=/data -v imdbarr-data:/data imdbarr
```

### Docker Compose

Use the provided Compose files.

Local build (from this repo):

```bash
docker compose up -d --build
```

Production (pull prebuilt image):

```bash
TMDB_API_KEY=your_key \
BASE_URL=https://yourserver.com/imdb \
docker compose -f docker-compose.prod.yml up -d
```

### Reverse Proxy (nginx)

```nginx
location /imdb/ {
    proxy_pass http://localhost:3000/;
    proxy_http_version 1.1;
    proxy_set_header Host $host;
}
```

Then use:

- Sonarr: `https://yourserver.com/imdb/watchlist/{userId}/tv`

## Requirements

- **Public Watchlist**: Your IMDB watchlist must be set to PUBLIC
  - Go to IMDB → Account Settings → Privacy → Watchlist → Public
- **TMDB API Key**: Required for `/tv` only
- **Bun Runtime**: This project uses [Bun](https://bun.sh) instead of npm/Node.js for faster installs, builds, and runtime performance. Bun is a drop-in replacement that's significantly faster while maintaining full npm compatibility

## Troubleshooting

### Testing Locally

To test IMDb parsing without starting the server, replace `ls123456789` with your public list ID, watchlist user ID, or IMDb URL:

```bash
bun scripts/check.ts ls123456789
```

The script uses the same reader and cache as the API. It reports cache age, type counts and series titles. For offline tests run `bun test`.

### "TMDB API key not configured"

Set the `TMDB_API_KEY` environment variable.

### Empty results

- Check that your watchlist is public
- Verify your user ID is correct (starts with `ur`)
- Try the base endpoint (`/watchlist/:userId`) to see all parsed items
- Ensure you're using the `/tv` endpoint for Sonarr

### Missing shows or movies

Some very new or obscure titles may not have TVDB/TMDB IDs. Use the base endpoint to see what was found from IMDB, then check if those titles exist on TMDB.

## License

MIT
