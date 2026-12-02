"""
Perplexity Discover fetcher — REST feed + article detail.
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
        s = raw.replace("Z", "+00:00")
        dt = datetime.fromisoformat(s)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        try:
            if str(raw).isdigit():
                return datetime.fromtimestamp(int(raw) / 1000, tz=timezone.utc)
        except Exception:
            pass
        return datetime.now(timezone.utc)

def _extract_image_candidates(raw: dict) -> str:
    """Try many possible image keys from Perplexity API."""
    for key in ("imageUrl", "image_url", "image", "thumbnail", "thumbnailUrl", "thumbnail_url", "banner", "bannerImage", "banner_image", "coverImage", "cover_image", "heroImage", "hero_image", "photo", "picture", "img", "ogImage"):
        v = raw.get(key)
        if not v:
            continue
        if isinstance(v, str) and v.startswith("http"):
            return v.strip()
        if isinstance(v, dict):
            url = v.get("url") or v.get("src") or v.get("imageUrl")
            if url and isinstance(url, str) and url.startswith("http"):
                return url.strip()
        if isinstance(v, list) and len(v) > 0:
            first = v[0]
            if isinstance(first, str) and first.startswith("http"):
                return first.strip()
            if isinstance(first, dict) and first.get("url"):
                return first["url"].strip()
    # Check nested objects
    for key in ("images", "media", "assets"):
        v = raw.get(key)
        if isinstance(v, list) and len(v) > 0:
            first = v[0]
            if isinstance(first, str) and first.startswith("http"):
                return first
            if isinstance(first, dict):
                url = first.get("url") or first.get("src")
                if url:
                    return url
    return ""

def _fetch_rest_category(client: httpx.Client, category: str, limit: int = 20, cursor: str | None = None) -> tuple[list[dict], str | None]:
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

def _fetch_article_detail(client: httpx.Client, article_id: str) -> dict | None:
    """Fetch full article to get publisher sources and complete text."""
    for base in (PERPLEXITY_CONFIG["rest_article"], "https://www.perplexity.ai/rest/discover/article"):
        url = f"{base}/{article_id}"
        try:
            resp = client.get(url, headers=_PERPLEXITY_HEADERS, timeout=12)
            if resp.status_code == 200:
                data = resp.json()
                # Unwrap if nested
                if isinstance(data, dict) and "data" in data:
                    data = data["data"]
                return data
        except Exception:
            continue
    return None

def _fetch_html_fallback(client: httpx.Client) -> list[dict]:
    url = PERPLEXITY_CONFIG["discover_url"]
    try:
        resp = client.get(url, headers=_HTML_HEADERS, timeout=15)
        resp.raise_for_status()
        html = resp.text
    except Exception as e:
        print(f"[perplexity] HTML fallback fetch failed: {e}")
        return []
    stories: list[dict] = []
    for m in re.finditer(r'<script[^>]*id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S):
        try:
            data = json.loads(m.group(1))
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
    seen = set()
    uniq = []
    for s in stories:
        sid = s.get("id") or s.get("slug") or s.get("title")
        if sid and sid not in seen:
            seen.add(sid)
            uniq.append(s)
    print(f"[perplexity] HTML fallback extracted {len(uniq)} stories")
    return uniq

def _normalize_rest_story(raw: dict, category: str, client: httpx.Client | None = None) -> dict | None:
    try:
        title = (raw.get("title") or raw.get("headline") or "").strip()
        summary = (raw.get("summary") or raw.get("description") or raw.get("caption") or raw.get("excerpt") or "").strip()
        if not title:
            return None
        content_hint = (raw.get("content") or raw.get("body") or raw.get("contentMarkdown") or raw.get("markdown") or raw.get("text") or "").strip()
        pub_raw = raw.get("publishedAt") or raw.get("published_at") or raw.get("pubDate") or raw.get("date") or raw.get("createdAt") or raw.get("timestamp")
        pub_date = _parse_date(pub_raw if isinstance(pub_raw, str) else str(pub_raw) if pub_raw else None)

        # Try many source keys
        sources = None
        for key in ("sources", "citedSources", "cited_sources", "references", "citations", "links", "publisherLinks", "sourceUrls"):
            v = raw.get(key)
            if v:
                sources = v
                break
        if sources is None:
            sources = []
        if isinstance(sources, dict):
            sources = sources.get("items") or sources.get("sources") or []
        if not isinstance(sources, list):
            sources = []

        links = []
        for src in sources:
            if isinstance(src, str):
                if src.startswith("http"):
                    links.append({"url": src, "publisher": "", "has_full_text": False})
            elif isinstance(src, dict):
                url = src.get("url") or src.get("link") or src.get("href") or src.get("sourceUrl") or src.get("publisherUrl") or ""
                if url and isinstance(url, str) and url.startswith("http"):
                    links.append({
                        "url": url.strip(),
                        "publisher": (src.get("publisher") or src.get("source") or src.get("title") or src.get("name") or "").strip(),
                        "has_full_text": False,
                    })

        # If no links, try to fetch article detail for full sources
        article_id = raw.get("id") or raw.get("slug") or raw.get("entityId")
        if not links and article_id and client:
            try:
                detail = _fetch_article_detail(client, article_id)
                if detail:
                    # Detail may have richer sources
                    for key in ("sources", "citations", "references", "publisherSources"):
                        v = detail.get(key)
                        if isinstance(v, list) and len(v) > 0:
                            for src in v:
                                if isinstance(src, dict):
                                    url = src.get("url") or src.get("link") or ""
                                    if url and url.startswith("http"):
                                        links.append({"url": url, "publisher": src.get("publisher") or src.get("title") or "", "has_full_text": False})
                            break
                    # Also try to get full content from detail
                    for key in ("content", "contentMarkdown", "markdown", "body", "text", "fullText"):
                        v = detail.get(key)
                        if isinstance(v, str) and len(v) > len(content_hint):
                            content_hint = v.strip()
                            break
                    # Image from detail
                    detail_img = _extract_image_candidates(detail)
                    if detail_img:
                        raw["_detail_image"] = detail_img
            except Exception as e:
                print(f"[perplexity] detail fetch failed for {article_id}: {e}")

        image = _extract_image_candidates(raw)
        # Also check detail image fallback
        if not image and raw.get("_detail_image"):
            image = raw["_detail_image"]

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
        print(f"[perplexity] normalize error: {e} raw={str(raw)[:300]}")
        return None

def hashlib_safe(s: str) -> str:
    import hashlib
    return hashlib.sha256(s.encode("utf-8")).hexdigest()[:16]

def fetch_perplexity(client: httpx.Client | None = None) -> list[dict]:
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
                norm = _normalize_rest_story(raw, cat, client)
                if norm:
                    all_stories.append(norm)
            if next_cursor and len(all_stories) < 80:
                time.sleep(0.6)
                stories2, _ = _fetch_rest_category(client, cat, limit=12, cursor=next_cursor)
                for raw in stories2:
                    norm = _normalize_rest_story(raw, cat, client)
                    if norm:
                        all_stories.append(norm)
        else:
            print(f"[perplexity] no REST stories for {cat}, will try HTML fallback later")
        time.sleep(0.7)
    if total_rest_ok == 0 or len(all_stories) < 5:
        print("[perplexity] REST low, trying HTML fallback")
        html_stories = _fetch_html_fallback(client)
        for raw in html_stories:
            norm = _normalize_rest_story(raw, raw.get("category") or "top", client)
            if norm:
                all_stories.append(norm)
    seen_title = set()
    uniq: list[dict] = []
    for s in all_stories:
        key = s["title"].lower().strip()
        if key not in seen_title:
            seen_title.add(key)
            uniq.append(s)
    # Log image/link stats
    # Debug: log first item keys to understand image/source shape
    if uniq:
        sample = uniq[0]
        raw_keys = list(sample.keys())
        print(f"[perplexity] sample keys={raw_keys} image={sample.get('image')!r} links={len(sample.get('links') or [])} summary_len={len(sample.get('summary') or '')}")
        # Also log raw REST example first story keys from API (if available)
    with_img = sum(1 for s in uniq if s.get("image"))
    with_links = sum(1 for s in uniq if len(s.get("links") or []) > 0)
    with_text = sum(1 for s in uniq if len(s.get("content_hint") or "") > 100)
    print(f"[perplexity] fetched {len(uniq)} unique stories across {len(PERPLEXITY_CONFIG['categories'])} categories (rest_ok={total_rest_ok}) — with_image={with_img} with_links={with_links} with_text={with_text}")
    if close_client:
        client.close()
    return uniq
