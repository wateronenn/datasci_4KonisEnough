"""Clean CCTV image observations and create an hourly camera summary.

This script does not run vehicle detection. It processes the CSV produced by
image_to_csv.py and writes:
  1. camera_observations_clean.csv
  2. camera_hourly_summary.csv
  3. data_quality_report.txt

Example:
  py process_camera_observations.py --input camera_observations.csv --output-dir processed
"""

from __future__ import annotations

import argparse
from pathlib import Path

import numpy as np
import pandas as pd


COUNT_COLUMNS = ["car_count", "motorcycle_count", "bus_count", "truck_count"]
NUMERIC_COLUMNS = [
    "camera_id", "latitude", "longitude", "width", "height",
    "brightness_mean", "blur_score", "vehicle_count", *COUNT_COLUMNS,
    "mean_detection_confidence",
]
REQUIRED_COLUMNS = [
    "image_path", "camera_id", "location", "latitude", "longitude",
    "captured_at_bangkok", "camera_match_status", "quality_flags",
    "detector_status", "vehicle_count", *COUNT_COLUMNS,
    "mean_detection_confidence",
]


def make_relative_image_path(value: object) -> str:
    """Return a portable path beginning at cctv_images when present."""
    path_text = str(value).replace("\\", "/")
    marker = "/cctv_images/"
    index = path_text.lower().find(marker)
    if index >= 0:
        return path_text[index + 1:]
    return Path(path_text).name


def add_issue(issues: pd.Series, mask: pd.Series, label: str) -> pd.Series:
    """Append a validation issue to rows selected by mask."""
    mask = mask.fillna(True)
    old = issues.astype(str)
    updated = np.where(old.eq(""), label, old + ";" + label)
    return pd.Series(np.where(mask, updated, old), index=issues.index, dtype="string")


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Validate CCTV observations and create hourly summaries."
    )
    parser.add_argument(
        "--input", default="camera_observations.csv",
        help="Input CSV created by image_to_csv.py",
    )
    parser.add_argument(
        "--output-dir", default="processed",
        help="Folder where processed CSV files and the report will be saved",
    )
    args = parser.parse_args()

    input_path = Path(args.input)
    output_dir = Path(args.output_dir)
    output_dir.mkdir(parents=True, exist_ok=True)

    if not input_path.exists():
        raise FileNotFoundError(f"Input CSV not found: {input_path.resolve()}")

    df = pd.read_csv(input_path)
    df.columns = df.columns.astype(str).str.strip()

    missing_columns = [column for column in REQUIRED_COLUMNS if column not in df.columns]
    if missing_columns:
        raise ValueError(
            "The input CSV is missing required columns: " + ", ".join(missing_columns)
        )

    input_rows = len(df)

    # Normalize text and numeric columns before applying validation rules.
    for column in ["image_path", "camera_match_status", "quality_flags", "detector_status"]:
        df[column] = df[column].fillna("").astype(str).str.strip()

    for column in NUMERIC_COLUMNS:
        df[column] = pd.to_numeric(df[column], errors="coerce")

    # Keep the Bangkok timezone when parsing capture timestamps.
    timestamps_utc = pd.to_datetime(
        df["captured_at_bangkok"], errors="coerce", utc=True
    )
    df["captured_at_bangkok"] = timestamps_utc.dt.tz_convert("Asia/Bangkok")
    df["image_relpath"] = df["image_path"].map(make_relative_image_path)

    # Remove repeated copies of the exact same image path; keep the first row.
    duplicate_path_mask = df["image_path"].duplicated(keep="first")
    duplicate_paths_removed = int(duplicate_path_mask.sum())
    df = df.loc[~duplicate_path_mask].copy()

    # Validate camera, time, coordinates, image status, and detector outputs.
    camera_ok = df["camera_id"].notna() & df["camera_match_status"].eq("matched")
    timestamp_ok = df["captured_at_bangkok"].notna()
    coordinates_ok = (
        df["latitude"].between(-90, 90)
        & df["longitude"].between(-180, 180)
    )
    counts_present = df[["vehicle_count", *COUNT_COLUMNS]].notna().all(axis=1)
    counts_nonnegative = df[["vehicle_count", *COUNT_COLUMNS]].ge(0).all(axis=1)
    class_counts_match = (
        df["vehicle_count"].eq(df[COUNT_COLUMNS].sum(axis=1))
    )
    detector_ok = df["detector_status"].eq("completed")
    image_read_ok = ~df["quality_flags"].str.contains("image_read_error", na=True)
    confidence_ok = (
        (df["vehicle_count"].eq(0) & df["mean_detection_confidence"].isna())
        | (
            df["vehicle_count"].gt(0)
            & df["mean_detection_confidence"].between(0, 1)
        )
    )
    path_ok = df["image_path"].ne("")

    issues = pd.Series("", index=df.index, dtype="string")
    checks = [
        (~path_ok, "missing_image_path"),
        (~camera_ok, "camera_unmatched"),
        (~timestamp_ok, "invalid_timestamp"),
        (~coordinates_ok, "invalid_coordinates"),
        (~counts_present, "missing_vehicle_counts"),
        (~counts_nonnegative, "negative_vehicle_count"),
        (~class_counts_match, "vehicle_count_sum_mismatch"),
        (~detector_ok, "detector_not_completed"),
        (~image_read_ok, "image_read_error"),
        (~confidence_ok, "invalid_detection_confidence"),
    ]
    for mask, label in checks:
        issues = add_issue(issues, mask, label)

    df["validation_issues"] = issues
    df["record_valid"] = issues.eq("")
    df["analysis_eligible"] = (
        df["record_valid"] & df["quality_flags"].eq("ok")
    )

    # Create hour buckets from Bangkok-local capture time.
    df["hour_bangkok"] = df["captured_at_bangkok"].dt.floor("h")

    clean_path = output_dir / "camera_observations_clean.csv"
    df.to_csv(clean_path, index=False, encoding="utf-8-sig")

    # Keep flagged images visible in the summary's capture/quality counts, but
    # calculate traffic metrics using only analysis-eligible observations.
    valid_rows = df.loc[df["record_valid"] & df["hour_bangkok"].notna()].copy()
    eligible_rows = df.loc[df["analysis_eligible"] & df["hour_bangkok"].notna()].copy()
    group_columns = [
        "camera_id", "location", "latitude", "longitude", "hour_bangkok"
    ]

    if not valid_rows.empty:
        capture_summary = (
            valid_rows.groupby(group_columns, dropna=False)
            .agg(
                total_images=("image_path", "size"),
                flagged_images=("analysis_eligible", lambda values: int((~values).sum())),
            )
            .reset_index()
        )
    else:
        capture_summary = pd.DataFrame(columns=[*group_columns, "total_images", "flagged_images"])

    if not eligible_rows.empty:
        metrics = (
            eligible_rows.groupby(group_columns, dropna=False)
            .agg(
                usable_images=("vehicle_count", "size"),
                mean_vehicle_count=("vehicle_count", "mean"),
                median_vehicle_count=("vehicle_count", "median"),
                max_vehicle_count=("vehicle_count", "max"),
                mean_car_count=("car_count", "mean"),
                mean_motorcycle_count=("motorcycle_count", "mean"),
                mean_bus_count=("bus_count", "mean"),
                mean_truck_count=("truck_count", "mean"),
                mean_detection_confidence=("mean_detection_confidence", "mean"),
            )
            .reset_index()
        )
        summary = capture_summary.merge(metrics, on=group_columns, how="left")
        summary["relative_congestion_score"] = (
            summary.groupby("camera_id")["mean_vehicle_count"]
            .rank(pct=True)
            .mul(100)
            .round(1)
        )
    else:
        summary = capture_summary.copy()
        for column in [
            "usable_images", "mean_vehicle_count", "median_vehicle_count",
            "max_vehicle_count", "mean_car_count", "mean_motorcycle_count",
            "mean_bus_count", "mean_truck_count", "mean_detection_confidence",
            "relative_congestion_score",
        ]:
            summary[column] = pd.NA

    if not summary.empty:
        summary = summary.sort_values(["camera_id", "hour_bangkok"])

    summary_path = output_dir / "camera_hourly_summary.csv"
    summary.to_csv(summary_path, index=False, encoding="utf-8-sig")

    # Build a concise, reproducible data-quality report.
    quality_counts = df["quality_flags"].replace("", "missing_quality_flag").value_counts()
    issue_counts = {
        label: int(mask.sum())
        for mask, label in checks
    }
    valid_timestamps = df["captured_at_bangkok"].dropna()
    date_start = valid_timestamps.min().isoformat() if not valid_timestamps.empty else "N/A"
    date_end = valid_timestamps.max().isoformat() if not valid_timestamps.empty else "N/A"
    zero_detection_rows = int(df["vehicle_count"].eq(0).sum())
    null_confidence_zero_count = int(
        (df["vehicle_count"].eq(0) & df["mean_detection_confidence"].isna()).sum()
    )

    report_lines = [
        "CCTV observation processing report",
        "===================================",
        f"Input file: {input_path.resolve()}",
        f"Input rows: {input_rows:,}",
        f"Duplicate image paths removed: {duplicate_paths_removed:,}",
        f"Rows written to clean file: {len(df):,}",
        f"Unique cameras: {df['camera_id'].nunique(dropna=True):,}",
        f"Valid records: {int(df['record_valid'].sum()):,}",
        f"Analysis-eligible records: {int(df['analysis_eligible'].sum()):,}",
        f"Rows excluded from traffic metrics: {int((~df['analysis_eligible']).sum()):,}",
        f"Capture range: {date_start} to {date_end}",
        f"Zero-vehicle detections: {zero_detection_rows:,}",
        f"Zero detections with expected blank confidence: {null_confidence_zero_count:,}",
        "",
        "Validation issue counts (overlap is possible):",
    ]
    report_lines.extend(f"  {label}: {count:,}" for label, count in issue_counts.items())
    report_lines.extend(["", "Original image quality flags:"])
    report_lines.extend(f"  {flag}: {count:,}" for flag, count in quality_counts.items())
    report_lines.extend([
        "",
        "Notes:",
        "  - Rows with quality flags are retained in the clean file but excluded from traffic metrics.",
        "  - A blank mean_detection_confidence is expected when vehicle_count is zero.",
        "  - relative_congestion_score ranks hourly mean counts within each camera; it is not an absolute cross-camera score.",
    ])

    report_path = output_dir / "data_quality_report.txt"
    report_path.write_text("\n".join(report_lines) + "\n", encoding="utf-8")

    print(f"Saved cleaned observations: {clean_path.resolve()}")
    print(f"Saved hourly summary:       {summary_path.resolve()}")
    print(f"Saved quality report:       {report_path.resolve()}")
    print(
        f"Done: {len(df):,} rows, {df['camera_id'].nunique(dropna=True):,} cameras, "
        f"{int(df['analysis_eligible'].sum()):,} analysis-eligible observations."
    )


if __name__ == "__main__":
    main()


#py process_camera_observations.py --input camera_observations.csv --output-dir processed