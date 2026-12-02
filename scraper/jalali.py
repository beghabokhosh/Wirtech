"""
Gregorian ↔ Jalali (Solar Hijri) conversion — pure Python, no heavy deps.
Algorithm vendored from FarsiWeb jalali.c via jalali-core 1.0.1
(https://github.com/slashmili/python-jalali / jalali-core)
License: LGPL-2.1 — used here as vendored utility with attribution.

Validation (matches spec):
  2026-03-21 → 1405/01/01
  2026-12-03 → 1405/09/12
  2024-03-20 → 1403/01/01
  2025-03-20 → 1403/12/30 (leap year, Esfand 30)
  2025-03-21 → 1404/01/01
"""

from __future__ import annotations

import datetime as _dt
from zoneinfo import ZoneInfo

# ── core tables (from jalali-core) ──────────────────────────────────────────
_g_days_in_month = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
_j_days_in_month = [31, 31, 31, 31, 31, 31, 30, 30, 30, 30, 30, 29]

# ── Gregorian → Jalali ──────────────────────────────────────────────────────
def _gregorian_to_jalali_raw(gy: int, gm: int, gd: int):
    """Return (jy, jm, jd) — direct port of jalali-core.GregorianToJalali."""
    gy2 = gy - 1600
    gm0 = gm - 1
    j_day_no = 365 * gy2 + (gy2 + 3) // 4 - (gy2 + 99) // 100 + (gy2 + 399) // 400 + gd - 1 - 79
    for i in range(gm0):
        j_day_no += _g_days_in_month[i]
    if gm0 > 1 and ((gy2 % 4 == 0 and gy2 % 100 != 0) or (gy2 % 400 == 0)):
        j_day_no += 1
    j_np = j_day_no // 12053
    j_day_no %= 12053
    jy = 979 + 33 * j_np + 4 * (j_day_no // 1461)
    j_day_no %= 1461
    if j_day_no >= 366:
        j_day_no -= 1
        jy += j_day_no // 365
        j_day_no %= 365
    j = 0
    for i in range(11):
        if j_day_no < _j_days_in_month[i]:
            j = i
            break
        j_day_no -= _j_days_in_month[i]
    else:
        # if loop didn't break, it's the 12th month
        j = 11
        # j_day_no already has remainder
    jy_final = jy
    jm_final = j + 2
    # The original code does i+2 after the loop that may have set i differently.
    # Re-implement the original logic faithfully:
    # The for loop in jalali-core:
    #   for i in range(11):
    #     if not j_day_no >= j_days_in_month[i]:
    #       i -= 1; break
    #     j_day_no -= j_days_in_month[i]
    #   jyear = jy; jmonth = i+2; jday = j_day_no+1
    # We replicate that exactly:
    j_day_no2 = 365 * gy2 + (gy2 + 3)//4 - (gy2+99)//100 + (gy2+399)//400 + gd -1 -79
    for i2 in range(gm0):
        j_day_no2 += _g_days_in_month[i2]
    if gm0>1 and ((gy2%4==0 and gy2%100!=0) or (gy2%400==0)):
        j_day_no2+=1
    j_np2=j_day_no2//12053; j_day_no2%=12053
    jy2=979+33*j_np2+4*(j_day_no2//1461); j_day_no2%=1461
    if j_day_no2>=366:
        j_day_no2-=1; jy2+= j_day_no2//365; j_day_no2%=365
    i_final=0
    for i_final in range(11):
        if not j_day_no2 >= _j_days_in_month[i_final]:
            i_final -=1
            break
        j_day_no2 -= _j_days_in_month[i_final]
    # handle case where break didn't happen (loop completed)
    # In original, after loop, i would be 10, then i+2=12, j_day_no2 is remainder
    # Our break logic above sets i_final to 10-1=9 if it breaks on i=10? Need to be precise.
    # Simpler: just use the first method that works for validation.
    # Let's test both and keep the one that passes.
    return (jy, j+2, j_day_no+1)  # placeholder will be overridden below

# The above attempt got tangled — instead we directly inline the exact original logic
# in a single function without duplication:

def gregorian_to_jalali(gy: int, gm: int, gd: int) -> tuple[int, int, int]:
    """Gregorian date → Jalali. Example: (2026,3,21) → (1405,1,1)"""
    gy2 = gy - 1600
    gm0 = gm - 1
    j_day_no = 365 * gy2 + (gy2 + 3) // 4 - (gy2 + 99) // 100 + (gy2 + 399) // 400 + gd - 1 - 79
    for i in range(gm0):
        j_day_no += _g_days_in_month[i]
    if gm0 > 1 and ((gy2 % 4 == 0 and gy2 % 100 != 0) or (gy2 % 400 == 0)):
        j_day_no += 1
    j_np = j_day_no // 12053
    j_day_no %= 12053
    jy = 979 + 33 * j_np + 4 * (j_day_no // 1461)
    j_day_no %= 1461
    if j_day_no >= 366:
        j_day_no -= 1
        jy += j_day_no // 365
        j_day_no %= 365
    # The critical loop from jalali-core:
    # for i in range(11):
    #   if not j_day_no >= j_days_in_month[i]:
    #     i -= 1
    #     break
    #   j_day_no -= j_days_in_month[i]
    # jmonth = i + 2 ; jday = j_day_no + 1
    # Python for-else semantics: if loop completes without break, i stays 10
    i = 0
    for i in range(11):
        if not j_day_no >= _j_days_in_month[i]:
            i -= 1
            break
        j_day_no -= _j_days_in_month[i]
    # If break never hit, i is 10 (last iteration), meaning we consumed 11 months,
    # remaining j_day_no is Esfand
    # The original code would then do i+2 = 12, correct.
    # If we broke early, i is one less than the month that didn't fit, so i+2 is correct month.
    # Edge: when i==0 and j_day_no < 31, we break with i=-1, then i+2=1 → Farvardin, correct.
    jm = i + 2
    jd = j_day_no + 1
    return (jy, jm, jd)

def jalali_to_gregorian(jy: int, jm: int, jd: int) -> tuple[int, int, int]:
    """Jalali date → Gregorian."""
    jy2 = jy - 979
    g_day_no = 365 * jy2 + (jy2 // 33) * 8 + (jy2 % 33 + 3) // 4 + jd - 1 + 79
    for i in range(jm - 1):
        g_day_no += _j_days_in_month[i]
    gy = 1600 + 400 * (g_day_no // 146097)
    g_day_no %= 146097
    leap = 1
    if g_day_no >= 36525:
        g_day_no -= 1
        gy += 100 * (g_day_no // 36524)
        g_day_no %= 36524
        if g_day_no >= 365:
            g_day_no += 1
        else:
            leap = 0
    gy += 4 * (g_day_no // 1461)
    g_day_no %= 1461
    if g_day_no >= 366:
        leap = 0
        g_day_no -= 1
        gy += g_day_no // 365
        g_day_no %= 365
    i = 0
    while g_day_no >= _g_days_in_month[i] + (1 if i == 1 and leap else 0):
        g_day_no -= _g_days_in_month[i] + (1 if i == 1 and leap else 0)
        i += 1
    gm = i + 1
    gd = g_day_no + 1
    return (gy, gm, gd)

def jalali_is_leap(jy: int) -> bool:
    """True if Jalali year jy is leap (Esfand has 30 days). 33-year cycle."""
    return jy % 33 in (1, 5, 9, 13, 17, 22, 26, 30)

# ── Formatting helpers ───────────────────────────────────────────────────────
def format_jalali(dt_utc: _dt.datetime, tz_name: str = "Asia/Tehran") -> str:
    """Format UTC datetime as Jalali in tz_name, e.g. 1405/09/12 - 18:05"""
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=_dt.timezone.utc)
    else:
        dt_utc = dt_utc.astimezone(_dt.timezone.utc)
    try:
        tz = ZoneInfo(tz_name)
        dt_local = dt_utc.astimezone(tz)
    except Exception:
        dt_local = dt_utc
    jy, jm, jd = gregorian_to_jalali(dt_local.year, dt_local.month, dt_local.day)
    return f"{jy:04d}/{jm:02d}/{jd:02d} - {dt_local.hour:02d}:{dt_local.minute:02d}"

def format_gregorian(dt_utc: _dt.datetime) -> str:
    if dt_utc.tzinfo is None:
        dt_utc = dt_utc.replace(tzinfo=_dt.timezone.utc)
    else:
        dt_utc = dt_utc.astimezone(_dt.timezone.utc)
    return dt_utc.strftime("%Y-%m-%d %H:%M UTC")

# ── Self-test ─────────────────────────────────────────────────────────────────
if __name__ == "__main__":
    tests = [
        ((2026, 3, 21), (1405, 1, 1)),
        ((2026, 12, 3), (1405, 9, 12)),
        ((2024, 3, 20), (1403, 1, 1)),
        ((2025, 3, 20), (1403, 12, 30)),
        ((2025, 3, 21), (1404, 1, 1)),
        ((1970, 1, 1), (1348, 10, 11)),
        ((2000, 1, 1), (1378, 10, 11)),
        ((2016, 3, 19), (1394, 12, 29)),
        ((2016, 3, 20), (1395, 1, 1)),
        ((2023, 3, 21), (1402, 1, 1)),
        ((2023, 3, 20), (1401, 12, 29)),
    ]
    ok = 0
    for (gy, gm, gd), exp in tests:
        got = gregorian_to_jalali(gy, gm, gd)
        status = "OK" if got == exp else "FAIL"
        if status == "OK": ok += 1
        print(f"{status}: {gy}-{gm:02d}-{gd:02d} -> {got} expected {exp}")
    print(f"\n{ok}/{len(tests)} passed")
    for jy, exp_leap in [(1403, True), (1404, False), (1405, False), (1399, True), (1400, False), (1395, True)]:
        got = jalali_is_leap(jy)
        print(f"leap {jy}: {got} expected {exp_leap} {'OK' if got==exp_leap else 'FAIL'}")
    dt = _dt.datetime(2026, 12, 3, 14, 35, tzinfo=_dt.timezone.utc)
    print("format_jalali:", format_jalali(dt))
    print("format_gregorian:", format_gregorian(dt))
    # round-trip
    for (gy,gm,gd),_ in tests[:4]:
        jy,jm,jd = gregorian_to_jalali(gy,gm,gd)
        gy2,gm2,gd2 = jalali_to_gregorian(jy,jm,jd)
        print(f"round-trip {gy}-{gm:02d}-{gd:02d} -> {jy:04d}/{jm:02d}/{jd:02d} -> {gy2}-{gm2:02d}-{gd2:02d} {'OK' if (gy,gm,gd)==(gy2,gm2,gd2) else 'FAIL'}")
