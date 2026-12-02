"""
Google News fetcher — uses stable RSS endpoints.
Resolves CBM redirect to real publisher URL via multiple strategies.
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

_CBM_RE = re.compile(r"/rss/articles/(CBM[^?&#]+)")
_GOOGLE_NEWS_HOST_RE = re.compile(r"news\.google\.com", re.I)
_SLEEP_BETWEEN_RSS = 0.4

# --- helpers to parse RSS images ---
def _extract_rss_image(item: ET.Element) -> str | None:
    """Try to find image URL in RSS item (media:content, enclosure, etc)."""
    # Try namespaced tags: media:content, media:thumbnail, enclosure
    # ET handles namespaces via {uri}tag, but we can search by string
    for child in item:
        tag = child.tag.lower()
        attrib = {k.lower(): v for k, v in child.attrib.items()}
        # media:content or media:thumbnail or enclosure
        if "content" in tag or "thumbnail" in tag or "enclosure" in tag:
            url = attrib.get("url") or attrib.get("src") or child.text
            if url and url.startswith("http"):
                return url.strip()
        # Also check <image> or <media:group> children
        if "image" in tag:
            url = child.text or attrib.get("url")
            if url and url.startswith("http"):
                return url.strip()
    # Check description for <img src>
    desc = item.findtext("description") or ""
    m = re.search(r'<img[^>]+src=["\']([^"\']+)["\']', desc)
    if m and m.group(1).startswith("http"):
        return m.group(1)
    return None

def _decode_google_news_url(google_url: str) -> str | None:
    m = _CBM_RE.search(google_url)
    if not m:
        return None
    cbm = m.group(1)
    for pad in ("", "=", "==", "==="):
        try:
            raw = base64.urlsafe_b64decode(cbm + pad)
            for enc in ("utf-8", "latin-1"):
                try:
                    txt = raw.decode(enc, errors="ignore")
                except Exception:
                    continue
                for match in re.finditer(r"https?://[^\s\"'<>\\x00-\\x1F]+", txt):
                    url = match.group(0).rstrip("0123456789\x00")
                    if "." in url and len(url) > 12 and "google.com" not in url:
                        return url
            break
        except Exception:
            continue
    return None

def _extract_redirect_from_html(html: str) -> str | None:
    """Parse Google News interstitial HTML for redirect URL."""
    if not html:
        return None
    # 1) meta refresh
    m = re.search(r'<meta[^>]+http-equiv=["\']refresh["\'][^>]*content=["\'][^"\']*url\s*=\s*([^"\']+)["\']', html, re.I)
    if m:
        url = m.group(1).strip().strip("'\"")
        url = url.replace("&amp;", "&")
        if url.startswith("http") and "google.com" not in url:
            return url
    # 2) meta refresh with nested content
    m = re.search(r'content=["\']0;\s*url=([^"\']+)["\']', html, re.I)
    if m:
        url = m.group(1).strip()
        url = url.replace("&amp;", "&")
        if url.startswith("http") and "google.com" not in url:
            return url
    # 3) data-n-a or data-url attribute
    m = re.search(r'data-n-a=["\']([^"\']+)["\']', html)
    if m and m.group(1).startswith("http"):
        return m.group(1).replace("&amp;", "&")
    # 4) window.location or location.href = "url"
    m = re.search(r'window\.location(?:\.href)?\s*=\s*["\'](https?://[^"\']+)["\']', html)
    if m and "google.com" not in m.group(1):
        return m.group(1).replace("&amp;", "&")
    # 5) <a href> to publisher (often the first non-google link)
    for href in re.findall(r'href=["\'](https?://[^"\']+)["\']', html):
        href = href.replace("&amp;", "&")
        if "google.com" not in href and "gstatic.com" not in href:
            # Validate it's a publisher link (has dot, not too short)
            if "." in href and len(href) > 20 and not href.endswith(".ico"):
                return href
    # 6) <link rel="canonical" href="...">
    m = re.search(r'<link[^>]+rel=["\']canonical["\'][^>]*href=["\']([^"\']+)["\']', html, re.I)
    if m and "google.com" not in m.group(1):
        return m.group(1).replace("&amp;", "&")
    return None

def resolve_google_news_url(client: httpx.Client, google_url: str, timeout: int = 12) -> str:
    if not _GOOGLE_NEWS_HOST_RE.search(google_url):
        return google_url
    # 1) Try HEAD with redirect follow
    try:
        resp = client.head(google_url, follow_redirects=True, timeout=timeout)
        final = str(resp.url)
        if "news.google.com" not in final and final != google_url and final.startswith("http"):
            return final
    except Exception:
        pass
    # 2) GET with redirect follow (real browser headers)
    try:
        resp = client.get(google_url, follow_redirects=True, timeout=timeout, headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Referer": "https://news.google.com/",
        })
        final = str(resp.url)
        if "news.google.com" not in final and final.startswith("http"):
            return final
        # Try to parse HTML interstitial
        html = resp.text
        if html and len(html) < 50000:  # avoid huge publisher pages
            # Check if it's still a google interstitial (contains google.com)
            if "news.google.com" in html or "accounts.google" in html or len(html) < 15000:
                extracted = _extract_redirect_from_html(html)
                if extracted:
                    return extracted
    except Exception:
        pass
    # 3) Manual GET without follow to check Location
    try:
        resp = client.get(google_url, follow_redirects=False, timeout=timeout)
        loc = resp.headers.get("Location") or resp.headers.get("location")
        if loc and "news.google.com" not in loc and loc.startswith("http"):
            return loc
        # Also check HTML even without redirect
        if resp.text:
            extracted = _extract_redirect_from_html(resp.text)
            if extracted:
                return extracted
    except Exception:
        pass
    # 4) Decode protobuf
    decoded = _decode_google_news_url(google_url)
    if decoded:
        return decoded
    return google_url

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
            dt = datetime.fromisoformat(raw.replace("Z", "+00:00"))
            if dt.tzinfo is None:
                dt = dt.replace(tzinfo=timezone.utc)
            return dt.astimezone(timezone.utc)
        except Exception:
            return datetime.now(timezone.utc)

def _extract_sublinks(description_html: str) -> list[str]:
    links: list[str] = []
    if not description_html:
        return links
    for m in re.finditer(r'href="([^"]+)"', description_html):
        href = m.group(1)
        if href and href.startswith("http"):
            links.append(href)
    return links[:5]

def fetch_google_news(client: httpx.Client | None = None) -> list[dict]:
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
                title = title_raw
                if " - " in title_raw:
                    maybe_pub, maybe_title = title_raw.split(" - ", 1)
                    if len(maybe_pub) < 60 and maybe_pub.strip():
                        if not publisher:
                            publisher = maybe_pub.strip()
                        title = maybe_title.strip()
                pub_date = _parse_pubdate(pub_raw) if pub_raw else datetime.now(timezone.utc)
                sublinks = _extract_sublinks(desc_raw)
                # Extract RSS image if present
                rss_image = _extract_rss_image(item)
                stories.append(
                    {
                        "title": title or title_raw,
                        "title_raw": title_raw,
                        "link_google": link_raw,
                        "link_resolved": None,
                        "guid": guid,
                        "publisher": publisher,
                        "pubDate": pub_date,
                        "category": cat_label,
                        "category_normalized": normalize_category(cat_label),
                        "description": re.sub(r"<[^>]+>", " ", desc_raw).strip()[:600],
                        "sublinks_google": sublinks,
                        "rss_image": rss_image,
                        "source": "google_news",
                    }
                )
            except Exception as e:
                print(f"[google_news] item parse error: {e}")
                continue
        time.sleep(_SLEEP_BETWEEN_RSS)

    max_resolve = 80
    to_resolve = stories[:max_resolve]
    cache: dict[str, str] = {}
    resolved_count = 0
    for s in to_resolve:
        gurl = s["link_google"]
        if gurl in cache:
            s["link_resolved"] = cache[gurl]
            continue
        try:
            resolved = resolve_google_news_url(client, gurl, timeout=12)
            s["link_resolved"] = resolved
            cache[gurl] = resolved
            if "news.google.com" not in resolved:
                resolved_count += 1
            else:
                print(f"[google_news] still google after resolve: {gurl[:80]} -> {resolved[:80]}")
        except Exception as e:
            print(f"[google_news] resolve failed for {gurl}: {e}")
            s["link_resolved"] = gurl
            cache[gurl] = gurl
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
        if len(cache) % 10 == 0:
            time.sleep(0.5)

    print(f"[google_news] resolved {resolved_count}/{len(to_resolve)} to publisher URLs")

    for s in stories[max_resolve:]:
        decoded = _decode_google_news_url(s["link_google"])
        s["link_resolved"] = decoded or s["link_google"]
        s["sublinks_resolved"] = [_decode_google_news_url(x) or x for x in s.get("sublinks_google", [])]
        if s.get("rss_image") and not s.get("sublinks_resolved"):
            s["sublinks_resolved"] = []

    if close_client:
        client.close()

    print(f"[google_news] fetched {len(stories)} raw items across {len(GOOGLE_NEWS_TOPICS)} topics")
    return stories
