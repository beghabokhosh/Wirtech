"""
Google News fetcher — uses stable RSS endpoints.
Prefers RSS over HTML/batchexecute because RSS is stable, no auth, no WAF.

Each RSS <item> may contain a redirect link (news.google.com/rss/articles/CBM...).
We resolve it to the real publisher URL via:
  1) HEAD request Location header
  2) decode of the CBM protobuf base64url (best-effort fallback)
  3) original link as last fallback

For clustered stories, <description> contains sub-links to other publishers —
we extract them to populate links[] per story.
"""

from __future__ import annotations

import base64
import hashlib
import re
import time
import urllib.parse
import xml.etree.ElementTree as ET
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime

import httpx

from scraper.categories import normalize_category
from scraper.config import GOOGLE_NEWS_CONFIG, GOOGLE_NEWS_TOPICS

# ---------------------------------------------------------------------------
# Redirect resolution
# ---------------------------------------------------------------------------

_CBM_RE = re.compile(r"/rss/articles/(CBM[^?&#]+)")
_GOOGLE_NEWS_HOST_RE = re.compile(r"news\.google\.com", re.I)
_SLEEP_BETWEEN_RSS = 0.4  # polite


def _decode_google_news_url(google_url: str) -> str | None:
    """
    Best-effort decode of news.google.com/rss/articles/CBM... URL.
    The CBM payload is a base64url-encoded protobuf containing the article URL.
    We try two strategies:
      a) extract any http URL inside the decoded bytes
      b) return None if not decodable
    """
    m = _CBM_RE.search(google_url)
    if not m:
        return None
    cbm = m.group(1)
    # base64url decode with padding
    for pad in ("", "=", "==", "==="):
        try:
            raw = base64.urlsafe_b64decode(cbm + pad)
            # Find http URL inside raw bytes
            # protobuf stores it as length-delimited string
            for enc in ("utf-8", "latin-1"):
                try:
                    txt = raw.decode(enc, errors="ignore")
                except Exception:
                    continue
                # look for URLs
                for match in re.finditer(r"https?://[^\s\"'<>\\x00-\\x1F]+", txt):
                    url = match.group(0)
                    # strip trailing protobuf junk
                    url = url.rstrip("0123456789\x00")
                    # basic validation
                    if "." in url and len(url) > 12 and "google.com" not in url:
                        return url
            break
        except Exception:
            continue
    return None


def resolve_google_news_url(client: httpx.Client, google_url: str, timeout: int = 10) -> str:
    """
    Resolve a Google News redirect to publisher URL.
    Tries HEAD Location, then decode, then fallback.
    """
    if not _GOOGLE_NEWS_HOST_RE.search(google_url):
        return google_url
    # 1) HEAD request
    try:
        # Some redirects require GET not HEAD; try HEAD first, then GET with stream
        resp = client.head(google_url, follow_redirects=True, timeout=timeout)
        # If final URL is not google, we got it
        final = str(resp.url)
        if "news.google.com" not in final and final != google_url:
            return final
        # Try header location manually (no follow)
        resp2 = client.head(google_url, follow_redirects=False, timeout=timeout)
        loc = resp2.headers.get("Location") or resp2.headers.get("location")
        if loc and "news.google.com" not in loc:
            return loc
    except Exception:
        pass
    # 2) GET with redirect (sometimes HEAD is blocked)
    try:
        resp = client.get(google_url, follow_redirects=True, timeout=timeout)
        final = str(resp.url)
        if "news.google.com" not in final:
            return final
    except Exception:
        pass
    # 3) decode
    decoded = _decode_google_news_url(google_url)
    if decoded:
        return decoded
    return google_url


# ---------------------------------------------------------------------------
# RSS fetching
# ---------------------------------------------------------------------------

def _rss_url_for_topic(topic: str | None) -> str:
    hl = GOOGLE_NEWS_CONFIG["hl"]
    gl = GOOGLE_NEWS_CONFIG["gl"]
    ceid = GOOGLE_NEWS_CONFIG["ceid"]
    if topic is None:
        return f"{GOOGLE_NEWS_CONFIG['rss_base']}?hl={hl}&gl={gl}&ceid={ceid}"
    return f"{GOOGLE_NEWS_CONFIG['rss_topic_base']}/{topic}?hl={hl}&gl={gl}&ceid={ceid}"


def _parse_pubdate(raw: str) -> datetime:
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    except Exception:
        try:
            # ISO fallback
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            return datetime.now(timezone.utc)


def _extract_sublinks(description_html: str) -> list[str]:
    """Extract extra publisher links from description HTML (clustered stories)."""
    links: list[str] = []
    if not description_html:
        return links
    # description contains <a href="https://news.google.com/..."> or direct publisher URLs
    for m in re.finditer(r'href="([^"]+)"', description_html):
        href = m.group(1)
        if href and href.startswith("http"):
            links.append(href)
    return links[:5]  # cap


def fetch_google_news(client: httpx.Client | None = None) -> list[dict]:
    """
    Fetch all Google News topics via RSS.
    Returns list of raw story dicts (before article extraction):
      { title, link_google, link_resolved, publisher, pubDate, category, description, sublinks }
    """
    close_client = False
    if client is None:
        client = httpx.Client(
            headers={
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
                "Accept": "application/rss+xml, application/xml;q=0.9, */*;q=0.8",
            },
            timeout=15,
            follow_redirects=True,
        )
        close_client = True

    stories: list[dict] = []
    for cat_label, topic_id in GOOGLE_NEWS_TOPICS.items():
        url = _rss_url_for_topic(topic_id)
        try:
            resp = client.get(url, timeout=15)
            resp.raise_for_status()
            xml_text = resp.text
        except Exception as e:
            print(f"[google_news] RSS fetch failed for {cat_label} ({url}): {e}")
            continue

        try:
            root = ET.fromstring(xml_text)
        except Exception as e:
            print(f"[google_news] XML parse failed for {cat_label}: {e}")
            continue

        # RSS structure: <rss><channel><item>...
        for item in root.findall("./channel/item"):
            try:
                title_raw = (item.findtext("title") or "").strip()
                link_raw = (item.findtext("link") or "").strip()
                guid = (item.findtext("guid") or link_raw).strip()
                pub_raw = (item.findtext("pubDate") or "").strip()
                desc_raw = (item.findtext("description") or "").strip()
                source_el = item.find("source")
                publisher = ""
                if source_el is not None:
                    publisher = (source_el.text or "").strip()
                    # source url attribute sometimes has publisher domain
                # title often "Publisher - Headline" — split
                title = title_raw
                if " - " in title_raw and publisher and title_raw.startswith(publisher):
                    # rare
                    pass
                # common pattern: publisher prefix before " - "
                if " - " in title_raw:
                    # heuristic: if first part is short (<40 chars) treat as publisher prefix
                    maybe_pub, maybe_title = title_raw.split(" - ", 1)
                    if len(maybe_pub) < 50 and maybe_pub.lower() not in title_raw.lower().split(" - ")[-1][:20].lower():
                        # Use maybe_title as cleaner title, keep publisher
                        if not publisher:
                            publisher = maybe_pub.strip()
                        title = maybe_title.strip()

                pub_date = _parse_pubdate(pub_raw) if pub_raw else datetime.now(timezone.utc)
                # sublinks from description
                sublinks = _extract_sublinks(desc_raw)

                # Resolve primary link (with caching per unique google URL)
                # We resolve lazily in batch after collecting to allow per-domain throttling
                stories.append(
                    {
                        "title": title or title_raw,
                        "title_raw": title_raw,
                        "link_google": link_raw,
                        "link_resolved": None,  # filled below
                        "guid": guid,
                        "publisher": publisher,
                        "pubDate": pub_date,
                        "category": cat_label,
                        "category_normalized": normalize_category(cat_label),
                        "description": re.sub(r"<[^>]+>", " ", desc_raw).strip()[:600],
                        "sublinks_google": sublinks,
                        "source": "google_news",
                    }
                )
            except Exception as e:
                print(f"[google_news] item parse error: {e}")
                continue

        time.sleep(_SLEEP_BETWEEN_RSS)

    # Now resolve each google link to publisher URL (batched, with sleep)
    # To keep CI fast, resolve only first N per category, and cap total
    max_resolve = 60
    to_resolve = stories[:max_resolve]
    cache: dict[str, str] = {}
    for s in to_resolve:
        gurl = s["link_google"]
        if gurl in cache:
            s["link_resolved"] = cache[gurl]
            continue
        try:
            resolved = resolve_google_news_url(client, gurl, timeout=10)
            s["link_resolved"] = resolved
            cache[gurl] = resolved
        except Exception as e:
            print(f"[google_news] resolve failed for {gurl}: {e}")
            s["link_resolved"] = gurl
            cache[gurl] = gurl
        # resolve sublinks too
        resolved_subs = []
        for sub in s.get("sublinks_google", []):
            if sub in cache:
                resolved_subs.append(cache[sub])
            else:
                try:
                    r = resolve_google_news_url(client, sub, timeout=10)
                    cache[sub] = r
                    resolved_subs.append(r)
                except Exception:
                    resolved_subs.append(sub)
        s["sublinks_resolved"] = resolved_subs
        # polite delay every 10
        if len(cache) % 10 == 0:
            time.sleep(0.5)

    # For remaining stories beyond cap, just decode without network
    for s in stories[max_resolve:]:
        decoded = _decode_google_news_url(s["link_google"])
        s["link_resolved"] = decoded or s["link_google"]
        s["sublinks_resolved"] = [_decode_google_news_url(x) or x for x in s.get("sublinks_google", [])]

    if close_client:
        client.close()

    print(f"[google_news] fetched {len(stories)} raw items across {len(GOOGLE_NEWS_TOPICS)} topics")
    return stories
