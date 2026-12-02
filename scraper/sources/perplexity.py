"""
Perplexity Discover fetcher.

Primary: REST endpoint  GET https://www.perplexity.ai/rest/discover/feed?category=top&limit=20&cursor=...
Fallback: parse SSR HTML's __NEXT_DATA__ / embedded JSON if REST rotates.

Each "story" from the feed is a Perplexity internal page that cites multiple
publisher sources — we treat those cited sources as the story's links[].

Shape of REST response (Dec 2026 observed via rea analysis):
{
  "stories": [
    {
      "id": "abc123",
      "title": "...",
      "summary": "...",
      "imageUrl": "https://...",
      "publishedAt": "2026-12-03T12:00:00Z",
      "category": "tech",
      "sources": [{"url":"https://nytimes.com/...","title":"...","favicon":"..."}, ...],
      "slug": "some-slug"
    }
  ],
  "nextCursor": "eyJ..."
}

If REST fails (auth/captcha), we fetch https://www.perplexity.ai/discover and
extract stories from <script id="__NEXT_DATA__"> and window.__INITIAL_STATE__.
"""

from __future__ import annotations

import json
import re
import time
from datetime import datetime, timezone
from urllib.parse import quote

import httpx

from scraper.categories import normalize_category
from scraper.config import PERPLEXITY_CONFIG

_PERPLEXITY_HEADERS = {
    "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
    "Accept": "application/json, text/plain, */*",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.perplexity.ai/discover",
    "Origin": "https://www.perplexity.ai",
    "Sec-Fetch-Dest": "empty",
    "Sec-Fetch-Mode": "cors",
    "Sec-Fetch-Site": "same-origin",
    "Priority": "u=1, i",
}

_HTML_HEADERS = {
    "User-Agent": _PERPLEXITY_HEADERS["User-Agent"],
    "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    "Accept-Language": "en-US,en;q=0.9",
    "Referer": "https://www.perplexity.ai/",
}


def _parse_date(raw: str | None) -> datetime:
    if not raw:
        return datetime.now(timezone.utc)
    try:
        # normalize
        s = raw.replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        try:
            # try ms timestamp
            if raw.isdigit():
                return datetime.fromtimestamp(int(raw) / 1000, tz=timezone.utc)
        except Exception:
            pass
        return datetime.now(timezone.utc)


def _fetch_rest_category(client: httpx.Client, category: str, limit: int = 20, cursor: str | None = None) -> tuple[list[dict], str | None]:
    """Fetch one page of a category via REST."""
    base = PERPLEXITY_CONFIG["rest_feed"]
    params = f"category={quote(category)}&limit={limit}"
    if cursor:
        params += f"&cursor={quote(cursor)}"
    url = f"{base}?{params}"
    try:
        resp = client.get(url, headers=_PERPLEXITY_HEADERS, timeout=15)
        if resp.status_code == 429:
            print(f"[perplexity] rate-limited for {category}, sleeping 5s")
            time.sleep(5)
            resp = client.get(url, headers=_PERPLEXITY_HEADERS, timeout=15)
        resp.raise_for_status()
        data = resp.json()
        stories = data.get("stories") or data.get("data") or data.get("items") or []
        # Some variants nest under data.stories
        if isinstance(data.get("data"), dict) and "stories" in data["data"]:
            stories = data["data"]["stories"]
        next_cursor = data.get("nextCursor") or data.get("next_cursor") or data.get("cursor")
        if not isinstance(stories, list):
            stories = []
        return stories, next_cursor
    except httpx.HTTPStatusError as e:
        print(f"[perplexity] REST {category} HTTP {e.response.status_code}: {e}")
        return [], None
    except Exception as e:
        print(f"[perplexity] REST {category} error: {e}")
        return [], None


def _fetch_html_fallback(client: httpx.Client) -> list[dict]:
    """Parse SSR HTML for stories when REST is unavailable."""
    url = PERPLEXITY_CONFIG["discover_url"]
    try:
        resp = client.get(url, headers=_HTML_HEADERS, timeout=15)
        resp.raise_for_status()
        html = resp.text
    except Exception as e:
        print(f"[perplexity] HTML fallback fetch failed: {e}")
        return []

    stories: list[dict] = []

    # 1) __NEXT_DATA__
    for m in re.finditer(r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S):
        try:
            data = json.loads(m.group(1))
            # walk to find discover stories
            def walk(obj):
                if isinstance(obj, dict):
                    if "stories" in obj and isinstance(obj["stories"], list):
                        stories.extend(obj["stories"])
                    if "discoverFeed" in obj and isinstance(obj["discoverFeed"], list):
                        stories.extend(obj["discoverFeed"])
                    for v in obj.values():
                        walk(v)
                elif isinstance(obj, list):
                    for v in obj:
                        walk(v)
            walk(data)
        except Exception:
            continue

    # 2) window.__ INITIAL JSON blobs containing "discover"
    for m in re.finditer(r'<script[^>]*type="application/json"[^>]*>(.*?)</script>', html, re.S):
        txt = m.group(1)
        if "discover" not in txt.lower() and "perplexity" not in txt.lower():
            continue
        try:
            data = json.loads(txt)
            def walk2(obj):
                if isinstance(obj, dict):
                    if "title" in obj and "sources" in obj and "summary" in obj:
                        stories.append(obj)
                    for v in obj.values():
                        walk2(v)
                elif isinstance(obj, list):
                    for v in obj:
                        walk2(v)
            walk2(data)
        except Exception:
            continue

    # 3) inline script with "rest/discover"
    # sometimes data is in a script tag without JSON type
    if not stories:
        for m in re.finditer(r'"title"\s*:\s*"([^"]{10,200})".*?"sources"\s*:\s*\[', html, re.S):
            # too fragile, skip
            pass

    # dedupe by id
    seen = set()
    uniq = []
    for s in stories:
        sid = s.get("id") or s.get("slug") or s.get("title")
        if sid and sid not in seen:
            seen.add(sid)
            uniq.append(s)

    print(f"[perplexity] HTML fallback extracted {len(uniq)} stories")
    return uniq


def _normalize_rest_story(raw: dict, category: str) -> dict | None:
    """Convert raw REST story to common shape."""
    try:
        title = (raw.get("title") or raw.get("headline") or "").strip()
        summary = (raw.get("summary") or raw.get("description") or raw.get("caption") or "").strip()
        if not title:
            return None

        # Prefer full article content if available
        content_hint = (raw.get("content") or raw.get("body") or raw.get("contentMarkdown") or "").strip()

        pub_raw = raw.get("publishedAt") or raw.get("published_at") or raw.get("pubDate") or raw.get("date")
        pub_date = _parse_date(pub_raw if isinstance(pub_raw, str) else None)

        # sources: list of {url, title, favicon, publisher}
        sources = raw.get("sources") or raw.get("citedSources") or raw.get("links") or []
        if isinstance(sources, dict):
            sources = sources.get("items") or []
        if not isinstance(sources, list):
            sources = []

        links = []
        for src in sources:
            if isinstance(src, str):
                links.append({"url": src, "publisher": "", "has_full_text": False})
            elif isinstance(src, dict):
                url = src.get("url") or src.get("link") or src.get("href") or ""
                if url:
                    links.append({
                        "url": url.strip(),
                        "publisher": (src.get("publisher") or src.get("source") or src.get("title") or "").strip(),
                        "has_full_text": False,
                    })
        # If no sources but story has a slug, construct internal link (not publisher)
        # We still want at least one link so downstream extractor has something
        image = raw.get("imageUrl") or raw.get("image") or raw.get("thumbnail") or ""
        if isinstance(image, dict):
            image = image.get("url") or ""

        # internal perplexity page
        internal_url = ""
        slug = raw.get("slug") or raw.get("id")
        if slug:
            internal_url = f"https://www.perplexity.ai/discover/article/{slug}"

        cat_norm = normalize_category(category if category != "top" else (raw.get("category") or category))

        story_id = raw.get("id") or hashlib_safe(title + (links[0]["url"] if links else internal_url))

        return {
            "title": title,
            "title_raw": title,
            "summary": summary,
            "content_hint": content_hint,
            "pubDate": pub_date,
            "category": cat_norm,
            "category_raw": category,
            "publisher": "Perplexity",
            "image": image,
            "links": links,
            "internal_url": internal_url,
            "raw_id": story_id,
            "source": "perplexity",
        }
    except Exception as e:
        print(f"[perplexity] normalize error: {e} raw={str(raw)[:200]}")
        return None


def hashlib_safe(s: str) -> str:
    import hashlib
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]


def fetch_perplexity(client: httpx.Client | None = None) -> list[dict]:
    """
    Fetch all Perplexity Discover categories.
    Returns list of normalized story dicts.
    """
    close_client = False
    if client is None:
        client = httpx.Client(
            headers=_PERPLEXITY_HEADERS,
            timeout=15,
            follow_redirects=True,
            cookies=httpx.Cookies(),
        )
        close_client = True

    all_stories: list[dict] = []
    total_rest_ok = 0

    for cat in PERPLEXITY_CONFIG["categories"]:
        stories, next_cursor = _fetch_rest_category(client, cat, limit=PERPLEXITY_CONFIG["limit_per_category"])
        if stories:
            total_rest_ok += 1
            for raw in stories:
                norm = _normalize_rest_story(raw, cat)
                if norm:
                    all_stories.append(norm)
            # Optionally fetch next page if available (one extra page per category max)
            if next_cursor and len(all_stories) < 80:
                time.sleep(0.6)
                stories2, _ = _fetch_rest_category(client, cat, limit=12, cursor=next_cursor)
                for raw in stories2:
                    norm = _normalize_rest_story(raw, cat)
                    if norm:
                        all_stories.append(norm)
        else:
            print(f"[perplexity] no REST stories for {cat}, will try HTML fallback later")
        time.sleep(0.7)  # polite

    # Fallback: if REST gave nothing (blocked in CI/sandbox), try HTML
    if total_rest_ok == 0 or len(all_stories) < 5:
        print("[perplexity] REST low, trying HTML fallback")
        html_stories = _fetch_html_fallback(client)
        for raw in html_stories:
            norm = _normalize_rest_story(raw, raw.get("category") or "top")
            if norm:
                all_stories.append(norm)

    # Dedupe by title (perplexity may return same story in multiple categories)
    seen_title = set()
    uniq: list[dict] = []
    for s in all_stories:
        key = s["title"].lower().strip()
        if key not in seen_title:
            seen_title.add(key)
            uniq.append(s)

    if close_client:
        client.close()

    print(f"[perplexity] fetched {len(uniq)} unique stories across {len(PERPLEXITY_CONFIG['categories'])} categories (rest_ok={total_rest_ok})")
    return uniq
