"""Download and normalize the public Longdo event JSON feed to CSV.

Usage:
    python scrape_longdo_events.py
    python scrape_longdo_events.py --output data/raw/longdo_events.csv

This is a snapshot of the feed at run time. Run it on a schedule and retain
scraped_at_bangkok if you need to build a time series of feed changes.
"""
from __future__ import annotations

import argparse
import csv
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

FEED_URL = "https://event.longdo.com/feed/json"
BANGKOK = ZoneInfo("Asia/Bangkok")
CSV_COLUMNS = [
    "source", "source_url", "scraped_at_bangkok", "event_id", "type_code",
    "event_group", "title_th", "title_en", "description_th", "description_en",
    "latitude", "longitude", "start", "stop", "severity", "contributor",
    "showlevel", "images_json", "raw_json",
]

KEYWORDS = {
    "rain": ("ฝนตก", "ฝน", "rain", "rainfall"),
    "flood": ("น้ำท่วม", "น้ำขัง", "flood", "flooding"),
    "earthquake": ("แผ่นดินไหว", "earthquake", "seismic"),
    "traffic_congestion": ("รถติด", "การจราจรติดขัด", "traffic jam", "traffic congestion"),
    "accident": ("อุบัติเหตุ", "ชน", "accident", "crash"),
}


def classify_event(event: dict) -> str:
    text = " ".join(str(event.get(k) or "") for k in (
        "title", "title_en", "description", "description_en", "name", "detail"
    )).casefold()
    for label, words in KEYWORDS.items():
        if any(word.casefold() in text for word in words):
            return label
    return "other"


def scalar(value):
    if value is None or isinstance(value, (str, int, float)):
        return value
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"))


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", default="data/raw/longdo_events.csv", help="CSV output path")
    parser.add_argument("--timeout", type=int, default=30, help="HTTP timeout in seconds")
    args = parser.parse_args()

    print(f"Requesting Longdo event feed: {FEED_URL}")
    try:
        response = requests.get(FEED_URL, timeout=args.timeout, headers={"User-Agent": "RoadDashboardStudentProject/1.0"})
        response.raise_for_status()
        payload = response.json()
    except (requests.RequestException, ValueError) as exc:
        print(f"Could not download or decode the Longdo feed: {exc}", file=sys.stderr)
        return 1

    if isinstance(payload, dict):
        events = payload.get("events") or payload.get("data") or []
    elif isinstance(payload, list):
        events = payload
    else:
        events = []
    if not isinstance(events, list):
        print("Unexpected JSON shape: expected a list of events.", file=sys.stderr)
        return 1

    scraped_at = datetime.now(BANGKOK).isoformat(timespec="seconds")
    rows = []
    for event in events:
        if not isinstance(event, dict):
            continue
        rows.append({
            "source": "longdo_event_json",
            "source_url": FEED_URL,
            "scraped_at_bangkok": scraped_at,
            "event_id": scalar(event.get("eid") or event.get("id")),
            "type_code": scalar(event.get("type")),
            "event_group": classify_event(event),
            "title_th": scalar(event.get("title") or event.get("name")),
            "title_en": scalar(event.get("title_en")),
            "description_th": scalar(event.get("description") or event.get("detail")),
            "description_en": scalar(event.get("description_en")),
            "latitude": scalar(event.get("latitude") or event.get("lat")),
            "longitude": scalar(event.get("longitude") or event.get("lon") or event.get("lng")),
            "start": scalar(event.get("start")),
            "stop": scalar(event.get("stop")),
            "severity": scalar(event.get("severity")),
            "contributor": scalar(event.get("contributor")),
            "showlevel": scalar(event.get("showlevel")),
            "images_json": json.dumps(event.get("images"), ensure_ascii=False) if event.get("images") is not None else "",
            "raw_json": json.dumps(event, ensure_ascii=False, separators=(",", ":")),
        })

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)
    with output.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=CSV_COLUMNS, extrasaction="ignore")
        writer.writeheader()
        writer.writerows(rows)
    print(f"Saved {len(rows)} Longdo event rows to {output.resolve()}")
    if rows:
        print("event_group counts:")
        for group in sorted({row["event_group"] for row in rows}):
            print(f"  {group}: {sum(row['event_group'] == group for row in rows)}")
    else:
        print("The feed returned zero events in this snapshot.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
