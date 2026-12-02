"""
Category normalization — maps each source's raw categories to a shared set.

Shared set (display order):
World, Business, Technology, Science, Health, Sports, Entertainment, Politics, Other
"""

from __future__ import annotations

SHARED_CATEGORIES: list[str] = [
    "World",
    "Business",
    "Technology",
    "Science",
    "Health",
    "Sports",
    "Entertainment",
    "Politics",
    "Other",
]

# Aliases lower-cased → shared
_ALIAS_MAP: dict[str, str] = {
    # Google News
    "world": "World",
    "nation": "Politics",
    "u.s.": "Politics",
    "us": "Politics",
    "politics": "Politics",
    "business": "Business",
    "technology": "Technology",
    "tech": "Technology",
    "science": "Science",
    "health": "Health",
    "sports": "Sports",
    "sport": "Sports",
    "entertainment": "Entertainment",
    "arts & culture": "Entertainment",
    "arts": "Entertainment",
    "top stories": "Other",
    "top": "Other",
    "home": "Other",
    "for you": "Other",
    "headlines": "Other",
    # Perplexity
    "tech & science": "Technology",
    "finance": "Business",
    "arts and culture": "Entertainment",
    # fallback
    "other": "Other",
}


def normalize_category(raw: str | None) -> str:
    """Map raw category string to shared set, default Other."""
    if not raw:
        return "Other"
    key = raw.strip().lower()
    if key in _ALIAS_MAP:
        return _ALIAS_MAP[key]
    # fuzzy: if raw contains a known word
    for alias, shared in _ALIAS_MAP.items():
        if alias in key:
            return shared
    # Capitalize if unknown but in shared already
    cap = raw.strip().capitalize()
    if cap in SHARED_CATEGORIES:
        return cap
    return "Other"


def category_sort_key(cat: str) -> int:
    """For stable ordering of tabs."""
    try:
        return SHARED_CATEGORIES.index(cat)
    except ValueError:
        return 99
