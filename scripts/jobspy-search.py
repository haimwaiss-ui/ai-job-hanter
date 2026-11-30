#!/usr/bin/env python3
"""Bounded JSON adapter for the open-source python-jobspy package."""

import json
import math
import sys
from datetime import date, datetime

MAX_INPUT_BYTES = 16_384
ALLOWED_SITES = {"linkedin", "indeed", "google"}


def clean(value, limit=8000):
    if value is None:
        return None
    try:
        if isinstance(value, float) and math.isnan(value):
            return None
    except (TypeError, ValueError):
        pass
    if isinstance(value, (datetime, date)):
        return value.isoformat()
    text = str(value).strip()
    return text[:limit] if text else None


def main():
    raw = sys.stdin.buffer.read(MAX_INPUT_BYTES + 1)
    if len(raw) > MAX_INPUT_BYTES:
        raise ValueError("input too large")
    request = json.loads(raw.decode("utf-8"))
    query = request.get("query")
    location = request.get("location")
    if not isinstance(query, str) or not query.strip():
        raise ValueError("query required")
    if not isinstance(location, str) or not location.strip():
        location = "Israel"

    from jobspy import scrape_jobs

    frame = scrape_jobs(
        site_name=sorted(ALLOWED_SITES),
        search_term=query[:300],
        google_search_term=(query + " jobs " + location)[:400],
        location=location[:120],
        results_wanted=5,
        hours_old=168,
        country_indeed="Israel",
        fetch_description=False,
        verbose=0,
    )

    results = []
    for row in frame.to_dict(orient="records"):
        site = clean(row.get("site"), 40)
        if site not in ALLOWED_SITES:
            continue
        source_url = clean(row.get("job_url"), 2048) or clean(row.get("job_url_direct"), 2048)
        application_url = clean(row.get("job_url_direct"), 2048) or source_url
        title = clean(row.get("title"), 300)
        company = clean(row.get("company"), 200)
        if not all((source_url, application_url, title, company)):
            continue
        results.append({
            "site": site,
            "title": title,
            "company": company,
            "location": clean(row.get("location"), 240),
            "description": clean(row.get("description"), 8000),
            "source_url": source_url,
            "application_url": application_url,
            "date_posted": clean(row.get("date_posted"), 80),
            "job_type": clean(row.get("job_type"), 80),
            "is_remote": row.get("is_remote") if isinstance(row.get("is_remote"), bool) else None,
        })
        if len(results) >= 15:
            break

    sys.stdout.write(json.dumps(results, ensure_ascii=False, separators=(",", ":")))


if __name__ == "__main__":
    try:
        main()
    except Exception:
        # Never echo upstream exception text or request data into worker logs.
        sys.stderr.write("JOBSPY_ADAPTER_FAILED")
        sys.exit(1)
