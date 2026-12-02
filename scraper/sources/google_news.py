"""
Google News fetcher — uses stable RSS endpoints.
Resolves CBM redirect to real publisher URL via:
  1) batchexecute RPC (current 2024+ format, data-n-a-sg/ts/id)
  2) direct redirect / HTML interstitial
  3) legacy base64 protobuf fallback
"""
from __future__ import annotations

import base64
import hashlib
import json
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

# --- RSS image helper (most GN RSS items have no image, but some do) ---
def _extract_rss_image(item: ET.Element) -> str | None:
    for child in item:
        tag = child.tag.lower()
        attrib = {k.lower(): v for k, v in child.attrib.items()}
        if "content" in tag or "thumbnail" in tag or "enclosure" in tag:
            url = attrib.get("url") or attrib.get("src") or child.text
            if url and url.startswith("http"):
                return url.strip()
        if "image" in tag:
            url = child.text or attrib.get("url")
            if url and url.startswith("http"):
                return url.strip()
    desc = item.findtext("description") or ""
    m = re.search(r'<img[^>]+src=["\']([^"\']+)["\']', desc)
    if m and m.group(1).startswith("http"):
        return m.group(1)
    return None

def _decode_google_news_url_legacy(google_url: str) -> str | None:
    """Legacy base64 protobuf decode — works pre-2024, now rarely."""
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
    if not html:
        return None
    m = re.search(r'<meta[^>]+http-equiv=["\']refresh["\'][^>]*content=["\'][^"\']*url\s*=\s*([^"\']+)["\']', html, re.I)
    if m:
        url = m.group(1).strip().replace("&amp;", "&")
        if url.startswith("http") and "google.com" not in url:
            return url
    m = re.search(r'content=["\']0;\s*url=([^"\']+)["\']', html, re.I)
    if m:
        url = m.group(1).strip().replace("&amp;", "&")
        if url.startswith("http") and "google.com" not in url:
            return url
    m = re.search(r'data-n-a=["\']([^"\']+)["\']', html)
    if m and m.group(1).startswith("http"):
        return m.group(1).replace("&amp;", "&")
    m = re.search(r'window\.location(?:\.href)?\s*=\s*["\'](https?://[^"\']+)["\']', html)
    if m and "google.com" not in m.group(1):
        return m.group(1).replace("&amp;", "&")
    # First non-google href often is publisher
    for href in re.findall(r'href=["\'](https?://[^"\']+)["\']', html):
        href = href.replace("&amp;", "&")
        if "google.com" not in href and "gstatic.com" not in href and "." in href and len(href) > 20 and not href.endswith(".ico"):
            return href
    m = re.search(r'<link[^>]+rel=["\']canonical["\'][^>]*href=["\']([^"\']+)["\']', html, re.I)
    if m and "google.com" not in m.group(1):
        return m.group(1).replace("&amp;", "&")
    return None

# --- New batchexecute resolver (2024+) ---
def _extract_batchexecute_params(html: str) -> tuple[str, str, str] | None:
    """
    Extract data-n-a-id, ts, sg from interstitial HTML.
    These are near byte 590k offset, so we must have full HTML (up to 1MB).
    Returns (id, ts, sg) or None.
    """
    try:
        # The attributes are data-n-a-sg, data-n-a-ts, data-n-a-id
        # They may appear as data-n-a-sg="..." etc
        sg = None
        ts = None
        nid = None
        m = re.search(r'data-n-a-sg=["\']([^"\']+)["\']', html)
        if m:
            sg = m.group(1)
        m = re.search(r'data-n-a-ts=["\'](\d+)["\']', html)
        if m:
            ts = m.group(1)
        m = re.search(r'data-n-a-id=["\']([^"\']+)["\']', html)
        if m:
            nid = m.group(1)
        if sg and ts and nid:
            return (nid, ts, sg)
        # Fallback: try to find inside JSON-like string for garturlreq
        # Sometimes encoded differently
        if not sg:
            # Try alternative encoding: sg may be inside jsdata
            pass
    except Exception:
        pass
    return None

def _batchexecute_decode(client: httpx.Client, html: str, google_url: str) -> str | None:
    """
    Given interstitial HTML, call Google batchexecute to get real URL.
    Batches single token (can be extended to batch 5).
    """
    params = _extract_batchexecute_params(html)
    if not params:
        return None
    nid, ts, sg = params
    # Extract CBM token id from URL for fallback? Use nid directly
    # The RPC expects: garturlreq + [nested structure] + id, ts, sg
    # Minimal inner payload that still works per dev.to guide:
    # Filter out image-proxy URLs that are not publisher articles
    _IMAGE_PROXY_RE = re.compile(r"googleusercontent|gstatic|ggpht", re.I)
    try:
        # Build inner as per wonderpick/dev.to
        inner = json.dumps([
            'garturlreq',
            [['X','X',['X','X'],None,None,1,1,'US:en',None,1,None,None,None,None,None,0,1],'X','X',1,[1,1,1],1,1,None,0,0,None,0],
            nid, int(ts), sg,
        ])
        body = 'f.req=' + urllib.parse.quote(json.dumps([[['Fbv4je', inner, None, 'generic']]]))
        headers = {
            "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8",
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
            "Accept": "*/*",
            "Origin": "https://news.google.com",
            "Referer": google_url,
            "X-Same-Domain": "1",
        }
        resp = client.post(
            "https://news.google.com/_/DotsSplashUi/data/batchexecute?rpcids=Fbv4je&source-path=%2F&hl=en-US&gl=US&ceid=US%3Aen&bl=boq_dotssplashui_20241202.12_p0&soc-app=1&soc-platform=1&soc-device=1&rt=c",
            content=body,
            headers=headers,
            timeout=12,
        )
        if resp.status_code != 200:
            # Try alternative endpoint variant
            resp2 = client.post(
                "https://news.google.com/_/DotsSplashUi/data/batchexecute",
                content=body,
                headers=headers,
                timeout=12,
            )
            if resp2.status_code == 200:
                resp = resp2
            else:
                return None
        txt = resp.text
        # Response is )]}'\n then JSON with url inside
        # Look for publisher URL
        # Extract first https://... not google.com
        candidates = re.findall(r"https://[^\"'\\s<>]+", txt)
        for c in candidates:
            # Unescape
            c = c.replace("\\u003d", "=").replace("\\u0026", "&").replace("\\/", "/").replace("\\u003c", "<").replace("\\u003e", ">")
            # Remove trailing escaping
            c = c.rstrip('"').rstrip("'").rstrip("\\")
            if "google.com" not in c and "gstatic.com" not in c and "googleusercontent" not in c and "." in c and len(c) > 15:
                # Filter image-proxy URLs (lh3.googleusercontent) — not articles
                if "googleusercontent" in c or "/images/" in c and c.endswith((".jpg",".png",".webp")):
                    continue
                if re.match(r"https://[a-z0-9.-]+\.[a-z]{2,}/", c) or "://" in c:
                    return c
        # Alternative: parse JSON structure
        try:
            # Strip XSSI prefix
            if txt.startswith(")]}'"):
                txt = txt[4:].strip()
            data = json.loads(txt)
            # Walk to find URL
            def walk(o):
                if isinstance(o, str) and o.startswith("http") and "google.com" not in o:
                    return o
                if isinstance(o, list):
                    for x in o:
                        r = walk(x)
                        if r:
                            return r
                elif isinstance(o, dict):
                    for v in o.values():
                        r = walk(v)
                        if r:
                            return r
                return None
            found = walk(data)
            if found:
                return found
        except Exception:
            pass
    except Exception as e:
        # Debug print but not fail
        print(f"[google_news] batchexecute exception: {e}")
    return None

def resolve_google_news_url(client: httpx.Client, google_url: str, timeout: int = 15) -> str:
    if not _GOOGLE_NEWS_HOST_RE.search(google_url):
        return google_url
    # 1) Try HEAD redirect
    try:
        resp = client.head(google_url, follow_redirects=True, timeout=timeout)
        final = str(resp.url)
        if "news.google.com" not in final and final != google_url and final.startswith("http"):
            return final
    except Exception:
        pass
    # 2) GET interstitial (need full HTML up to 1MB for data-n-a)
    html = ""
    try:
        resp = client.get(google_url, follow_redirects=True, timeout=timeout, headers={
            "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
            "Accept": "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
            "Accept-Language": "en-US,en;q=0.9",
            "Referer": "https://news.google.com/",
        })
        final = str(resp.url)
        if "news.google.com" not in final and final.startswith("http"):
            return final
        html = resp.text or ""
        # If response is direct publisher page (rare, no google.com in html), already resolved
        # Try batchexecute first if we have params
        if len(html) > 1000:
            be = _batchexecute_decode(client, html, google_url)
            if be:
                return be
            # Fallback html redirect extraction
            extracted = _extract_redirect_from_html(html)
            if extracted:
                return extracted
    except Exception as e:
        print(f"[google_news] GET interstitial failed: {e}")
    # 3) Manual no-redirect check
    try:
        resp = client.get(google_url, follow_redirects=False, timeout=timeout)
        loc = resp.headers.get("Location") or resp.headers.get("location")
        if loc and "news.google.com" not in loc and loc.startswith("http"):
            return loc
        if resp.text:
            be = _batchexecute_decode(client, resp.text, google_url)
            if be:
                return be
            extracted = _extract_redirect_from_html(resp.text)
            if extracted:
                return extracted
    except Exception:
        pass
    # 4) Legacy decode
    decoded = _decode_google_news_url_legacy(google_url)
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
    legacy_count = 0
    failed_count = 0
    for s in to_resolve:
        gurl = s["link_google"]
        if gurl in cache:
            s["link_resolved"] = cache[gurl]
            if "news.google.com" not in cache[gurl]:
                resolved_count += 1
            continue
        try:
            resolved = resolve_google_news_url(client, gurl, timeout=15)
            s["link_resolved"] = resolved
            cache[gurl] = resolved
            if "news.google.com" not in resolved:
                resolved_count += 1
                if _decode_google_news_url_legacy(gurl) == resolved:
                    legacy_count += 1
            else:
                failed_count += 1
                # Log first few failures for debugging
                if failed_count <= 3:
                    print(f"[google_news] still google after resolve: {gurl[:90]}")
        except Exception as e:
            print(f"[google_news] resolve failed for {gurl}: {e}")
            s["link_resolved"] = gurl
            cache[gurl] = gurl
            failed_count += 1
        resolved_subs = []
        for sub in s.get("sublinks_google", []):
            if sub in cache:
                resolved_subs.append(cache[sub])
            else:
                try:
                    r = resolve_google_news_url(client, sub, timeout=10)
                    cache[sub] = r
                    resolved_subs.append(r)
                    if "news.google.com" not in r:
                        resolved_count += 1
                except Exception:
                    resolved_subs.append(sub)
        s["sublinks_resolved"] = resolved_subs
        if len(cache) % 10 == 0:
            time.sleep(0.6)

    print(f"[google_news] resolved {resolved_count}/{len(to_resolve)} to publisher URLs (legacy={legacy_count} failed={failed_count})")

    for s in stories[max_resolve:]:
        decoded = _decode_google_news_url_legacy(s["link_google"])
        s["link_resolved"] = decoded or s["link_google"]
        s["sublinks_resolved"] = [_decode_google_news_url_legacy(x) or x for x in s.get("sublinks_google", [])]

    if close_client:
        client.close()

    print(f"[google_news] fetched {len(stories)} raw items across {len(GOOGLE_NEWS_TOPICS)} topics")
    return stories
