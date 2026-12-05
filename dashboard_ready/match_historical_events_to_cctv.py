import argparse
import io
import math
import re
import sys
from pathlib import Path

import pandas as pd
import requests

TIMEZONE = "Asia/Bangkok"
ARCHIVE_URL = "https://event.longdo.com/feed/{year}"


def normalize_name(value):
    return re.sub(r"[^a-z0-9ก-๙]", "", str(value).casefold())


def find_column(df, aliases):
    """Find a column using common English/Thai header aliases."""
    normalized = {normalize_name(col): col for col in df.columns}

    for alias in aliases:
        key = normalize_name(alias)
        if key in normalized:
            return normalized[key]

    return None


def parse_bangkok(value):
    """Parse a value as Bangkok time; assume naive timestamps are already local."""
    if pd.isna(value) or str(value).strip() == "":
        return pd.NaT

    try:
        timestamp = pd.to_datetime(value, errors="coerce")
        if pd.isna(timestamp):
            return pd.NaT

        if timestamp.tzinfo is None:
            return timestamp.tz_localize(TIMEZONE)

        return timestamp.tz_convert(TIMEZONE)
    except (TypeError, ValueError):
        return pd.NaT


def haversine_m(lat1, lon1, lat2, lon2):
    """Distance between two WGS84 coordinates in meters."""
    earth_radius_m = 6_371_000
    lat1, lon1, lat2, lon2 = map(
        math.radians, [lat1, lon1, lat2, lon2]
    )
    dlat = lat2 - lat1
    dlon = lon2 - lon1

    a = (
        math.sin(dlat / 2) ** 2
        + math.cos(lat1) * math.cos(lat2) * math.sin(dlon / 2) ** 2
    )
    return 2 * earth_radius_m * math.asin(math.sqrt(a))


def download_year(year, raw_dir):
    url = ARCHIVE_URL.format(year=year)
    print(f"Downloading historical event archive for {year}: {url}")

    response = requests.get(
        url,
        timeout=60,
        headers={"User-Agent": "CCTV-Traffic-Research-Project/1.0"},
    )
    response.raise_for_status()

    content = response.content
    if content.lstrip().startswith(b"<"):
        raise ValueError(
            f"The archive URL returned HTML instead of CSV for {year}. "
            "Check whether that year is available."
        )

    raw_dir.mkdir(parents=True, exist_ok=True)
    raw_path = raw_dir / f"longdo_event_history_{year}.csv"
    raw_path.write_bytes(content)
    print(f"Saved raw yearly archive: {raw_path}")

    try:
        events = pd.read_csv(
            io.BytesIO(content),
            encoding="utf-8-sig",
            sep=None,
            engine="python",
        )
    except Exception as exc:
        raise ValueError(
            f"Could not parse the {year} archive as CSV: {exc}"
        ) from exc

    print(f"Archive columns: {list(events.columns)}")
    print(f"Archive rows: {len(events):,}")
    return events


def main():
    parser = argparse.ArgumentParser(
        description=(
            "Download historical Longdo event records for the CCTV date range "
            "and match nearby events to cameras."
        )
    )
    parser.add_argument(
        "--observations",
        default="camera_observations.csv",
        help="CCTV observations CSV",
    )
    parser.add_argument(
        "--radius-m",
        type=float,
        default=500,
        help="Maximum event-to-camera distance in meters (default: 500)",
    )
    parser.add_argument(
        "--point-window-minutes",
        type=int,
        default=30,
        help=(
            "For events with no end time, count CCTV observations within "
            "this many minutes of the event time."
        ),
    )
    parser.add_argument(
        "--raw-dir",
        default="data/raw",
        help="Folder for downloaded yearly archive files",
    )
    parser.add_argument(
        "--output-dir",
        default="data/processed",
        help="Folder for filtered event and camera-match CSVs",
    )
    args = parser.parse_args()

    observations_path = Path(args.observations)
    if not observations_path.exists():
        raise FileNotFoundError(f"CCTV observations file not found: {observations_path}")

    observations = pd.read_csv(observations_path)

    required_obs = {"camera_id", "latitude", "longitude"}
    missing = required_obs - set(observations.columns)
    if missing:
        raise ValueError(
            f"CCTV observations CSV is missing required columns: {sorted(missing)}"
        )

    timestamp_col = find_column(
        observations,
        ["captured_at_bangkok", "captured_at", "timestamp", "datetime"],
    )
    if not timestamp_col:
        raise ValueError(
            "Could not find the CCTV timestamp column. "
            f"Available columns: {list(observations.columns)}"
        )

    observations["_camera_key"] = observations["camera_id"].astype(str).str.strip()
    observations["_captured_at"] = observations[timestamp_col].map(parse_bangkok)
    observations["latitude"] = pd.to_numeric(
        observations["latitude"], errors="coerce"
    )
    observations["longitude"] = pd.to_numeric(
        observations["longitude"], errors="coerce"
    )
    observations = observations.dropna(
        subset=["_captured_at", "latitude", "longitude"]
    )

    if observations.empty:
        raise ValueError("No CCTV rows have valid timestamps and coordinates.")

    cctv_start = observations["_captured_at"].min()
    cctv_end = observations["_captured_at"].max()
    years = range(cctv_start.year, cctv_end.year + 1)

    print(f"CCTV time range: {cctv_start} to {cctv_end}")
    print(f"Valid CCTV observations: {len(observations):,}")

    raw_dir = Path(args.raw_dir)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    yearly_events = [
        download_year(year, raw_dir)
        for year in years
    ]
    events = pd.concat(yearly_events, ignore_index=True)

    start_col = find_column(
        events,
        [
            "start", "start_time", "event_start", "event_start_time",
            "reported_date", "reported_at", "report_date", "date", "datetime",
        ],
    )
    stop_col = find_column(
        events,
        ["stop", "stop_time", "end", "end_time", "event_end", "event_end_time"],
    )
    latitude_col = find_column(events, ["latitude", "lat", "ละติจูด"])
    longitude_col = find_column(events, ["longitude", "lon", "lng", "ลองจิจูด"])
    event_id_col = find_column(events, ["eid", "event_id", "id"])
    contributor_col = find_column(events, ["contributor", "creator", "source", "ผู้รายงาน"])

    if not start_col and not stop_col:
        raise ValueError(
            "Could not identify a date/time column in the event archive. "
            f"Archive columns were: {list(events.columns)}"
        )

    if not latitude_col or not longitude_col:
        print(
            "Warning: the archive has no recognizable latitude/longitude columns. "
            "The script can filter by date, but cannot match incidents to cameras."
        )

    events["_event_start"] = (
        events[start_col].map(parse_bangkok)
        if start_col
        else pd.NaT
    )
    events["_event_stop"] = (
        events[stop_col].map(parse_bangkok)
        if stop_col
        else pd.NaT
    )

    # If only a stop time exists, use it as the event time.
    events["_event_start"] = events["_event_start"].fillna(events["_event_stop"])

    # If stop is missing or earlier than start, treat it as a point-in-time event.
    events["_event_stop"] = events["_event_stop"].fillna(events["_event_start"])
    invalid_interval = events["_event_stop"] < events["_event_start"]
    events.loc[invalid_interval, "_event_stop"] = events.loc[
        invalid_interval, "_event_start"
    ]

    date_match = (
        events["_event_start"].notna()
        & (events["_event_start"] <= cctv_end)
        & (events["_event_stop"] >= cctv_start)
    )
    matching_events = events.loc[date_match].copy()

    print(f"Events overlapping the CCTV date range: {len(matching_events):,}")

    matching_events["event_start_bangkok"] = matching_events["_event_start"]
    matching_events["event_stop_bangkok"] = matching_events["_event_stop"]
    matching_events["cctv_range_start_bangkok"] = cctv_start
    matching_events["cctv_range_end_bangkok"] = cctv_end

    filtered_path = output_dir / "events_in_cctv_date_range.csv"
    matching_events.drop(
        columns=["_event_start", "_event_stop"], errors="ignore"
    ).to_csv(filtered_path, index=False, encoding="utf-8-sig")
    print(f"Saved date-filtered events: {filtered_path.resolve()}")

    if not latitude_col or not longitude_col:
        print("Skipping camera matching because event coordinates were not found.")
        return

    cameras = (
        observations[
            ["_camera_key", "camera_id", "latitude", "longitude"]
        ]
        .drop_duplicates("_camera_key")
        .copy()
    )

    observations_by_camera = {
        key: group.copy()
        for key, group in observations.groupby("_camera_key")
    }

    match_rows = []
    for _, event in matching_events.iterrows():
        try:
            event_lat = float(event[latitude_col])
            event_lon = float(event[longitude_col])
        except (TypeError, ValueError):
            continue

        if pd.isna(event_lat) or pd.isna(event_lon):
            continue

        start_time = event["_event_start"]
        stop_time = event["_event_stop"]
        has_duration = pd.notna(stop_time) and stop_time > start_time

        if has_duration:
            observation_start = start_time
            observation_end = stop_time
        else:
            tolerance = pd.Timedelta(minutes=args.point_window_minutes)
            observation_start = start_time - tolerance
            observation_end = start_time + tolerance

        for _, camera in cameras.iterrows():
            distance = haversine_m(
                event_lat,
                event_lon,
                camera["latitude"],
                camera["longitude"],
            )
            if distance > args.radius_m:
                continue

            camera_obs = observations_by_camera[camera["_camera_key"]]
            during = camera_obs[
                camera_obs["_captured_at"].between(
                    observation_start, observation_end, inclusive="both"
                )
            ]

            row = event.drop(
                labels=["_event_start", "_event_stop"], errors="ignore"
            ).to_dict()
            row.update({
                "matched_camera_id": camera["camera_id"],
                "distance_to_camera_m": round(distance, 1),
                "matching_cctv_observation_count": len(during),
                "event_start_bangkok": start_time,
                "event_stop_bangkok": stop_time,
            })

            if "vehicle_count" in during.columns and not during.empty:
                row["mean_vehicle_count_during_event"] = pd.to_numeric(
                    during["vehicle_count"], errors="coerce"
                ).mean()
            else:
                row["mean_vehicle_count_during_event"] = None

            if event_id_col:
                row["matched_event_id"] = event[event_id_col]
            if contributor_col:
                row["event_contributor"] = event[contributor_col]

            match_rows.append(row)

    matches_path = output_dir / "event_camera_matches.csv"
    pd.DataFrame(match_rows).to_csv(
        matches_path, index=False, encoding="utf-8-sig"
    )

    print(f"Saved {len(match_rows):,} nearby event-camera matches: {matches_path.resolve()}")
    print(
        "Remember: the event archive can contain reports from multiple contributors. "
        "Check the contributor column before describing records as iTIC-only."
    )


if __name__ == "__main__":
    try:
        main()
    except requests.RequestException as exc:
        print(f"Download failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
    except Exception as exc:
        print(f"Error: {exc}", file=sys.stderr)
        raise SystemExit(1)