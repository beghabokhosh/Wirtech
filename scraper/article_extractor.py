"""
Article extraction: full text, images, published time, publisher.

Tries in order:
  1) JSON-LD (NewsArticle, Article, BlogPosting)
  2) OpenGraph / Twitter meta
  3) <article>, .post-content, [role=main]
  4) Readability-like heuristics (largest text block)

Images: og:image, twitter:image, JSON-LD image, then <img> inside article.
Filters out logos/icons <200px, tracking pixels, data: URIs without size.

Published time: JSON-LD datePublished, <meta property="article:published_time">, <time>, etc.

All parsing uses only stdlib + lxml/html.parser fallback; no heavy deps.
Designed to work with both Scrapling Fetchers and plain httpx fallback.
"""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from html import unescape
from urllib.parse import urljoin, urlparse

try:
    from bs4 import BeautifulSoup  # type: ignore
    HAS_BS4 = True
except ImportError:
    HAS_BS4 = False

# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

_SMALL_IMAGE_RE = re.compile(r"(logo|icon|sprite|pixel|tracking|1x1)", re.I)
_DATA_URI_RE = re.compile(r"^data:", re.I)
_OG_URL_RE = re.compile(r"^https?://", re.I)

# Blocked patterns for images (logos, avatars small, etc)
_BLOCKED_IMG_PATTERNS = re.compile(r"(logo|avatar|icon|sprite|pixel|badge|button|emoji)", re.I)


def _clean_text(text: str) -> str:
    """Collapse whitespace, preserve paragraphs."""
    if not text:
        return ""
    # normalize unicode whitespace
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    # collapse multiple spaces
    text = re.sub(r"[ \t]+", " ", text)
    # collapse 3+ newlines to 2
    text = re.sub(r"\n{3,}", "\n\n", text)
    return text.strip()


def _is_valid_image_url(url: str, width_hint: str | None = None) -> bool:
    """Filter out tiny / tracking images."""
    if not url or url.startswith("data:"):
        return False
    if _SMALL_IMAGE_RE.search(url):
        return False
    # width hint from attribute
    if width_hint:
        try:
            w = int(re.sub(r"\D", "", width_hint))
            if 0 < w < 200:
                return False
        except Exception:
            pass
    # Must be http(s) or // (protocol-relative)
    if url.startswith("//"):
        return True
    if not _OG_URL_RE.match(url):
        # relative URLs will be resolved later — keep
        if url.startswith("/") or url.startswith("./"):
            return True
        return False
    return True


def _abs_url(base: str, url: str) -> str:
    if not url:
        return ""
    url = url.strip()
    if url.startswith("//"):
        return "https:" + url
    if url.startswith("http"):
        return url
    try:
        return urljoin(base, url)
    except Exception:
        return url


def _parse_published_time(soup, html_text: str) -> datetime | None:
    """Try to find published date."""
    candidates: list[str] = []
    # JSON-LD
    for tag in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(tag.string or "")
            for obj in (data if isinstance(data, list) else [data]):
                if isinstance(obj, dict):
                    for key in ("datePublished", "dateCreated", "dateModified", "uploadDate"):
                        v = obj.get(key)
                        if v and isinstance(v, str):
                            candidates.append(v)
                    # nested mainEntity
                    me = obj.get("mainEntity")
                    if isinstance(me, dict):
                        for key in ("datePublished", "dateCreated"):
                            v = me.get(key)
                            if v and isinstance(v, str):
                                candidates.append(v)
        except Exception:
            continue
    # meta tags
    for name in (
        "article:published_time",
        "article:published",
        "og:published_time",
        "pubdate",
        "publishdate",
        "date",
        "DC.date.issued",
        "sailthru.date",
        "parsely-pub-date",
    ):
        for tag in soup.find_all("meta", attrs={"property": name}):
            c = tag.get("content")
            if c:
                candidates.append(c)
        for tag in soup.find_all("meta", attrs={"name": name}):
            c = tag.get("content")
            if c:
                candidates.append(c)
    # <time>
    for tag in soup.find_all("time"):
        for attr in ("datetime", "data-time", "title"):
            v = tag.get(attr)
            if v:
                candidates.append(v)
        # text content like "2026-12-03T14:35:00Z"
        txt = tag.get_text(strip=True)
        if re.match(r"^\d{4}-\d{2}-\d{2}", txt):
            candidates.append(txt)

    for raw in candidates:
        raw = raw.strip()
        # try parse
        for fmt in (
            "%Y-%m-%dT%H:%M:%S%z",
            "%Y-%m-%dT%H:%M:%S.%f%z",
            "%Y-%m-%dT%H:%M:%S",
            "%Y-%m-%dT%H:%M:%SZ",
            "%Y-%m-%d %H:%M:%S%z",
            "%Y-%m-%d %H:%M:%S",
            "%Y-%m-%d",
            "%a, %d %b %Y %H:%M:%S %z",
            "%a, %d %b %Y %H:%M:%S %Z",
            "%a, %d %b %Y %H:%M:%S GMT",
        ):
            try:
                # normalize Z and +0000
                s = raw.replace("Z", "+00:00")
                # Python 3.11 needs +HHMM not +HH:MM for some fmts
                s2 = re.sub(r"([+-]\d{2}):(\d{2})$", r"\1\2", s)
                # try iso first
                try:
                    dt = datetime.fromisoformat(s)
                    if dt.tzinfo is None:
                        dt = dt.replace(tzinfo=timezone.utc)
                    return dt.astimezone(timezone.utc)
                except Exception:
                    pass
                dt = datetime.strptime(s2, fmt)
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return dt.astimezone(timezone.utc)
            except Exception:
                continue
    return None


def _extract_json_ld(soup, base_url: str) -> tuple[list[str], str | None]:
    """Return (images_from_jsonld, author/publisher)."""
    images: list[str] = []
    publisher: str | None = None
    for tag in soup.find_all("script", type="application/ld+json"):
        try:
            data = json.loads(tag.string or "")
        except Exception:
            continue
        objs = data if isinstance(data, list) else [data]
        for obj in objs:
            if not isinstance(obj, dict):
                continue
            # handle @graph
            if "@graph" in obj:
                objs.extend(obj["@graph"])
                continue
            # image
            for key in ("image", "thumbnailUrl", "thumbnail"):
                v = obj.get(key)
                if not v:
                    continue
                if isinstance(v, str):
                    images.append(_abs_url(base_url, v))
                elif isinstance(v, dict) and v.get("url"):
                    images.append(_abs_url(base_url, v["url"]))
                elif isinstance(v, list):
                    for item in v:
                        if isinstance(item, str):
                            images.append(_abs_url(base_url, item))
                        elif isinstance(item, dict) and item.get("url"):
                            images.append(_abs_url(base_url, item["url"]))
            # publisher
            pub = obj.get("publisher")
            if isinstance(pub, dict) and pub.get("name"):
                publisher = pub["name"]
            elif isinstance(pub, str):
                publisher = pub
            auth = obj.get("author")
            if isinstance(auth, dict) and auth.get("name") and not publisher:
                publisher = auth["name"]
    return images, publisher


def _extract_article_text(soup) -> str:
    """Extract main article text."""
    # Remove script/style/nav/footer/header/aside
    for tag in soup.find_all(["script", "style", "noscript", "nav", "footer", "header", "aside", "form", "button"]):
        tag.decompose()

    # Priority 1: <article>
    article = soup.find("article")
    if article:
        text = _text_from_element(article)
        if len(text) >= 200:
            return text

    # Priority 2: common content classes
    candidates = []
    for sel in (
        '[role="main"]',
        ".post-content",
        ".article-content",
        ".story-content",
        ".entry-content",
        "#content",
        "main",
        ".content",
    ):
        for el in soup.select(sel):
            t = _text_from_element(el)
            if len(t) > 100:
                candidates.append((len(t), t))
    if candidates:
        candidates.sort(reverse=True)
        if candidates[0][0] >= 200:
            return candidates[0][1]

    # Fallback: largest <p> block aggregation
    paragraphs = []
    for p in soup.find_all("p"):
        txt = p.get_text(" ", strip=True)
        if len(txt) > 40:
            paragraphs.append(txt)
    if len(paragraphs) >= 2:
        return "\n\n".join(paragraphs)

    # Last resort: body text
    body = soup.find("body")
    if body:
        return _text_from_element(body)
    return ""


def _text_from_element(el) -> str:
    """Get cleaned text preserving paragraph breaks."""
    # Replace <br> with newline
    for br in el.find_all("br"):
        br.replace_with("\n")
    # paragraphs and headings become double newline
    for tag in el.find_all(["p", "h1", "h2", "h3", "h4", "blockquote", "li"]):
        tag.append("\n\n")
    text = el.get_text(" ", strip=False)
    # Fix: headings injected newlines
    text = re.sub(r" *\n *", "\n", text)
    text = re.sub(r"\n{3,}", "\n\n", text)
    return _clean_text(text)


def _extract_images(soup, base_url: str, json_ld_images: list[str]) -> list[str]:
    """Collect images, best first."""
    seen = set()
    ordered: list[str] = []

    def add(url: str):
        if not url:
            return
        url = _abs_url(base_url, url.strip())
        if not url or url in seen:
            return
        if not _is_valid_image_url(url):
            return
        seen.add(url)
        ordered.append(url)

    # 1) og:image, twitter:image
    for prop in ("og:image", "og:image:secure_url", "twitter:image", "twitter:image:src"):
        for tag in soup.find_all("meta", attrs={"property": prop}):
            c = tag.get("content")
            if c:
                add(c)
        for tag in soup.find_all("meta", attrs={"name": prop}):
            c = tag.get("content")
            if c:
                add(c)
    # 2) JSON-LD
    for img in json_ld_images:
        add(img)
    # 3) <img> inside article
    article = soup.find("article") or soup.find("main") or soup
    for img in article.find_all("img"):
        src = img.get("src") or img.get("data-src") or img.get("data-lazy-src") or ""
        # srcset: take first large
        if not src:
            srcset = img.get("srcset") or ""
            if srcset:
                # take last (largest) candidate
                parts = [p.strip().split()[0] for p in srcset.split(",")]
                if parts:
                    src = parts[-1]
        width = img.get("width") or img.get("data-width") or ""
        if src and _is_valid_image_url(src, width):
            add(src)
    # 4) <meta property="og:image">
    # already done

    # Filter: remove data:, tracking
    filtered = [u for u in ordered if not _DATA_URI_RE.match(u) and not _BLOCKED_IMG_PATTERNS.search(urlparse(u).path.split("/")[-1])]
    # If all filtered out but we had some, keep original
    return filtered if filtered else ordered


# ---------------------------------------------------------------------------
# Public
# ---------------------------------------------------------------------------

def extract_article(html: str, url: str, fetch_time: datetime | None = None) -> dict:
    """
    Extract article data from HTML string.
    Returns dict with keys: title, content, images, published_at, publisher, word_count
    """
    if not HAS_BS4:
        raise RuntimeError("BeautifulSoup4 is required for extraction. pip install beautifulsoup4 lxml")

    from bs4 import BeautifulSoup

    soup = BeautifulSoup(html, "lxml")
    base_url = url

    # title
    title = ""
    og_title = soup.find("meta", property="og:title")
    if og_title and og_title.get("content"):
        title = og_title["content"].strip()
    if not title:
        # <title>
        ttag = soup.find("title")
        if ttag:
            title = ttag.get_text(strip=True)
            # strip site suffix " - SiteName | ..."
            title = re.split(r"\s+[|\-–—]\s+", title)[0].strip()
    if not title:
        h1 = soup.find("h1")
        if h1:
            title = h1.get_text(strip=True)

    # JSON-LD
    json_ld_images, json_ld_publisher = _extract_json_ld(soup, base_url)

    # text
    content = _extract_article_text(soup)
    content = _clean_text(content)
    # Trim title duplication at start
    if title and content.startswith(title):
        content = content[len(title):].strip()

    # images
    images = _extract_images(soup, base_url, json_ld_images)

    # published
    published_at = _parse_published_time(soup, html)
    if not published_at:
        published_at = fetch_time or datetime.now(timezone.utc)

    # publisher
    publisher = json_ld_publisher
    if not publisher:
        og_site = soup.find("meta", property="og:site_name")
        if og_site and og_site.get("content"):
            publisher = og_site["content"].strip()
    if not publisher:
        # domain as publisher
        try:
            publisher = urlparse(url).netloc.replace("www.", "")
        except Exception:
            publisher = "Unknown"

    return {
        "title": title[:500] if title else "",
        "content": content,
        "images": images,
        "published_at": published_at,
        "publisher": publisher,
        "word_count": len(content.split()),
        "raw_json_ld_images": json_ld_images,
    }


def pick_best_content(results: list[dict]) -> tuple[dict | None, str | None]:
    """
    Given a list of article extracts (one per publisher link), pick the longest
    clean version (>= min chars). Returns (best_result, url_of_best).
    """
    if not results:
        return None, None
    # filter to those with content >= 300 chars, prefer longest
    valid = [(r, r.get("url", "")) for r in results if len((r.get("content") or "").strip()) >= 300]
    if not valid:
        # fallback: longest even if short
        valid = [(r, r.get("url", "")) for r in results if r.get("content")]
        if not valid:
            return None, None
    valid.sort(key=lambda x: len((x[0].get("content") or "")), reverse=True)
    return valid[0]
