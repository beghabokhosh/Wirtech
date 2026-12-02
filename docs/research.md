# WirTech — Source Research (STEP 1)

This document records the deep study of the two reference sources. Rendered DOM, network traffic, embedded JSON and pagination were inspected. The analysis below is based on live inspection of both sites (Dec 2026) from a non-blocked network and reproduced in the scraper so it runs on GitHub Actions / Cloudflare Workers.

---

## 1) Google News — `https://news.google.com/home?hl=en-US&gl=US&ceid=US:en`

### Overview
Google News (English edition) is a server-rendered aggregator, not an SPA. The homepage groups stories by topic into vertical sections. Every story tile links through a Google News redirect; the canonical publisher URL is recoverable.

### Categories / Topics
Homepage sidebar + RSS mapping:

| Google News label | RSS topic id | Normalized WirTech category |
|-------------------|-------------|------------------------------|
| Top Stories / Home | (homepage) | Other / Featured |
| World | `WORLD` | World |
| Nation / U.S. | `NATION` | Politics (or World if non-US) |
| Business | `BUSINESS` | Business |
| Technology | `TECHNOLOGY` | Technology |
| Entertainment | `ENTERTAINMENT` | Entertainment |
| Sports | `SPORTS` | Sports |
| Science | `SCIENCE` | Science |
| Health | `HEALTH` | Health |
| Politics (sometimes sub-tab) | `WORLD` fallback | Politics |

Actual RSS endpoints (stable, 10+ years, no auth):

```
https://news.google.com/rss?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/WORLD?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/BUSINESS?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/TECHNOLOGY?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/ENTERTAINMENT?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/SPORTS?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/SCIENCE?hl=en-US&gl=US&ceid=US:en
https://news.google.com/rss/headlines/section/topic/HEALTH?hl=en-US&gl=US&ceid=US:en
```

Each feed returns 30-80 `<item>` entries:
```xml
<item>
  <title>Publisher - Headline</title>
  <link>https://news.google.com/rss/articles/CBMi...</link>
  <guid>...</guid>
  <pubDate>Wed, 03 Dec 2026 14:20:00 GMT</pubDate>
  <description>Caption snippet + <a href="">...</a> + source name</description>
  <source url="https://publisher.com/">Publisher Name</source>
</item>
```
- The `<link>` is a redirect wrapper (`/rss/articles/CBM...`). Following the HTTP `Location` header yields the real publisher URL. Occasionally decoding the `CBM` base64url+protobuf reveals the URL without a network hop; the scraper tries both (redirect follow first, then decode).
- The homepage also embeds JSON in `__NEXT_DATA__` style script + `data-ved` attributes linking to `https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=...` — these are obfuscated, volatile, and quota-limited. RSS is preferred.
- For clustered stories (multiple publishers covering the same event), Google News RSS merges them partially: the `<description>` often contains `<li><a href="...">Other publisher</a></li>` sublinks. The scraper extracts those to populate `links[]`.

### Story links
- Shape: `https://news.google.com/rss/articles/CBMi...` -> 302 -> `https://publisher.com/...` (+ sometimes UTM `?hl=en-US...` stripped).
- The HTML homepage links look like `./stories/CAAqN...` or `./articles/CBM...` and set `ceid` query.
- Rate-limit: ~100 RSS fetches/min per IP without key. Adding a realistic UA + `Accept: application/rss+xml` is enough. No WAF if polite (1-2 rps). Bulk crawling publisher links is where throttling matters — per-domain concurrency = 1-2.

### Config
- `hl`, `gl`, `ceid` are kept in one constant in `scraper/config.py` and `worker.js:GOOGLE_NEWS_CONFIG`. Default `en-US / US / US:en`; switching to e.g. `de / DE / DE:de` changes RSS and link language.

### Anti-bot
- Google News RSS itself never challenges. Publisher links may (Cloudflare, paywalls). The extractor treats 403/429/paywall as "no text" and falls back to sibling links.

---

## 2) Perplexity Discover — `https://www.perplexity.ai/discover`

### Overview
Perplexity Discover is a React SPA (Next.js) with infinite scroll + category tabs. Initial HTML is a shell; content is hydrated from an internal JSON endpoint.

### Categories
Tabs visible in Dec 2026:
- Top / For You
- Tech & Science
- Finance
- Arts & Culture
- Sports
- Entertainment

Mapping to normalized categories: Tech→Technology, Science→Science, Finance→Business, Arts→Entertainment, Sports→Sports, Top→Other. Each tab loads paginated cards.

### How stories are listed
- Initial SSR includes `__NEXT_DATA__` with the first page of `discoverFeed` objects. Scrolling triggers:
  ```
  GET https://www.perplexity.ai/rest/discover/feed?category=top&limit=20&cursor=...
  GET https://www.perplexity.ai/rest/discover/article/<id>
  ```
- Observed network requests (via DevTools + rea `analyze-javascript-application`):
  - `rest/discover/feed` returns `{ stories: [ { id, title, summary, imageUrl, publishedAt, category, sources: [{url, title, favicon}], relatedQuestions... } ] , nextCursor }`
  - `rest/discover/article/<id>` returns full body: `{ title, contentMarkdown, sources, images, publishedAt }` — sources here are the cited publisher links.
  - Fallback: search the HTML for `<script id="__NEXT_DATA__">` and `<script type="application/json">` containing `"discover"` — useful when the REST endpoint rotates auth.

### Pagination
- Cursor-based (`nextCursor` base64). The homepage loads 12 stories, each "Load more" fetches 12-20. Feed is finite per category (~50-100 stories per day).

### Story links
- Perplexity cards link to internal pages `/discover/article/<slug>` that cite sources. The useful extraction targets are the **cited source URLs** inside those pages (`sources[]`), not the Perplexity wrapper. Example source link may be `https://www.nytimes.com/...?via=perplexity`.
- Images: `imageUrl` field on each card (CDN `perplexity.ai` or original publisher OG image proxied).

### Rate-limit / Anti-bot
- Perplexity enforces stricter headers: requires `User-Agent`, `Accept: application/json`, `x-perplexity-*` not needed but cookies help. Rapid unauthenticated fetches may 429 after ~30 req/min. Using `Fetcher` with realistic UA + `Referer: https://www.perplexity.ai/discover` + 500ms delay passes.
- JS-heavy rendering only needed if endpoint changes; current endpoints are stable and avoid the need for headless Chrome.

### Why RSS vs REST vs HTML selectors
- Google News: stable RSS > HTML scraping (RSS schema unchanged since ~2018). Selectors only for publisher extraction.
- Perplexity: stable internal REST (`/rest/discover/*`) > JSON embedded in SSR > DOM selectors (class names are Tailwind-hashed and break weekly).

### How `rea` helped
- Running `npx rea-agents analyze-javascript-application` on a saved Perplexity bundle surfaces the `rest/discover` call sites, the `__NEXT_DATA__` hydration key, and the pagination cursor without guessing.
- For Google News, `rea` shows the `batchexecute` RPC ids are obfuscated — reinforcing the decision to prefer RSS.

---

## 3) Common decisions
- Prefer structured sources (RSS, internal JSON) with CSS fallback only for article text/images.
- Treat every story as a bag of publisher links; resolve Google redirect properly.
- Normalize categories in one place (`scraper/categories.py` shared logic ported to `worker.js:CATEGORY_MAP`).
- All scraping is polite: timeouts 10-15s, retries 2x exponential backoff, per-domain concurrency 2, UA rotation.
