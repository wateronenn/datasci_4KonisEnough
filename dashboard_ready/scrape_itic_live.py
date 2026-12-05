import argparse
import csv
import json
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import requests

FEED_URL = "https://event.longdo.com/feed/json"
BANGKOK = ZoneInfo("Asia/Bangkok")

COLUMNS = [
    "source",
    "source_url",
    "scraped_at_bangkok",
    "event_id",
    "title",
    "description",
    "type",
    "latitude",
    "longitude",
    "start",
    "stop",
    "severity",
    "raw_json",
]


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--output", default="data/raw/itic_live.csv")
    args = parser.parse_args()

    print(f"Requesting iTIC incident JSON feed: {FEED_URL}")
    response = requests.get(FEED_URL, timeout=30)
    response.raise_for_status()
    payload = response.json()

    if isinstance(payload, list):
        events = payload
    elif isinstance(payload, dict):
        events = payload.get("events") or payload.get("data") or []
    else:
        events = []

    scraped_at = datetime.now(BANGKOK).isoformat(timespec="seconds")
    rows = []

    for event in events:
        if not isinstance(event, dict):
            continue

        rows.append({
            "source": "itic_live_incidents",
            "source_url": FEED_URL,
            "scraped_at_bangkok": scraped_at,
            "event_id": event.get("eid") or event.get("id", ""),
            "title": event.get("title") or event.get("name", ""),
            "description": event.get("description") or event.get("detail", ""),
            "type": event.get("type", ""),
            "latitude": event.get("latitude") or event.get("lat", ""),
            "longitude": (
                event.get("longitude")
                or event.get("lon")
                or event.get("lng", "")
            ),
            "start": event.get("start", ""),
            "stop": event.get("stop", ""),
            "severity": event.get("severity", ""),
            "raw_json": json.dumps(event, ensure_ascii=False),
        })

    output = Path(args.output)
    output.parent.mkdir(parents=True, exist_ok=True)

    with output.open("w", newline="", encoding="utf-8-sig") as file:
        writer = csv.DictWriter(file, fieldnames=COLUMNS)
        writer.writeheader()
        writer.writerows(rows)

    print(f"Saved {len(rows)} incident rows to {output.resolve()}")


if __name__ == "__main__":
    main()