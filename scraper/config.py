"""
WirTech global config.
All tunable constants live here so region/language can be changed in one place.
"""

from dataclasses import dataclass

# ---------------------------------------------------------------------------
# Google News — change these to fetch another edition
# hl = host language, gl = geo, ceid = country:language
# ---------------------------------------------------------------------------
GOOGLE_NEWS_CONFIG = {
    "hl": "en-US",
    "gl": "US",
    "ceid": "US:en",
    # RSS base — stable for 10+ years
    "rss_base": "https://news.google.com/rss",
    "rss_topic_base": "https://news.google.com/rss/headlines/section/topic",
    "batch_size": 40,  # max items to keep per category (keeps worker under 50 subrequests)
}

# Google News topics to scrape — each maps to a RSS topic id
GOOGLE_NEWS_TOPICS: dict[str, str | None] = {
    "World": "WORLD",
    "Business": "BUSINESS",
    "Technology": "TECHNOLOGY",
    "Science": "SCIENCE",
    "Health": "HEALTH",
    "Sports": "SPORTS",
    "Entertainment": "ENTERTAINMENT",
    # Home / Top Stories has no topic param — uses rss_base directly
    "Top": None,
}

# ---------------------------------------------------------------------------
# Perplexity Discover
# ---------------------------------------------------------------------------
PERPLEXITY_CONFIG = {
    "base": "https://www.perplexity.ai",
    "rest_feed": "https://www.perplexity.ai/rest/discover/feed",
    "rest_article": "https://www.perplexity.ai/rest/discover/article",
    "discover_url": "https://www.perplexity.ai/discover",
    "limit_per_category": 20,
    "categories": ["top", "tech", "finance", "arts", "sports", "entertainment"],
}

# ---------------------------------------------------------------------------
# General scraping
# ---------------------------------------------------------------------------
SCRAPER_CONFIG = {
    "timeout_sec": 15,
    "retries": 2,
    "per_domain_concurrency": 2,
    "user_agents": [
        # Rotated realistic UAs — modern Chrome/Firefox on Linux/Mac
        "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/132.0.0.0 Safari/537.36",
        "Mozilla/5.0 (X11; Ubuntu; Linux x86_64; rv:134.0) Gecko/20100101 Firefox/134.0",
    ],
    # Max full-text fetches per run (keeps CI fast, respects publisher rate-limits)
    "max_article_fetches": 120,
    # Min chars for text to be considered "full"
    "min_full_text_chars": 300,
    # Max stories kept globally (deduped) — prevents news.json bloat
    "max_stories": 100,
    # Output
    "output_path": "docs/data/news.json",
    # Timezone for Jalali display (Asia/Tehran)
    "jalali_tz": "Asia/Tehran",
}

# Output dirs
DATA_DIR = "docs/data"
NEWS_JSON = "docs/data/news.json"
