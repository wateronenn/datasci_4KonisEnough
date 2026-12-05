"""Collect Landometer CityMETER RoadDNA aggregates for Bangkok's 50 districts.

This is an interactive-page scraper: district values are rendered by JavaScript.
It writes one wide CSV (one row per district), one long CSV (one row per
district/archetype), and a metadata JSON file.

Run from the project root:
    pip install playwright
    playwright install chromium
    python scrape_landometer_roaddna_by_district.py

Important: rows are district-level aggregates shown by CityMETER. They are not
individual road points, camera locations, or documented grid-cell records.
"""
from __future__ import annotations

import argparse
import asyncio
import csv
import json
import re
import sys
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

from playwright.async_api import TimeoutError as PlaywrightTimeoutError
from playwright.async_api import async_playwright


BASE_URL = "https://landometer.com/v3/citymeter/BKK/D/{code}?d=roadDna"
SOURCE = "Landometer CityMETER RoadDNA"
BANGKOK = ZoneInfo("Asia/Bangkok")
HERE = Path(__file__).resolve().parent
PROJECT_DIR = HERE / "cctv_road_dashboard"
if not PROJECT_DIR.exists():
    PROJECT_DIR = HERE
DEFAULT_OUTPUT_DIR = PROJECT_DIR / "analysis_ready"

DISTRICTS = {
    1001: "พระนคร", 1002: "ดุสิต", 1003: "หนองจอก", 1004: "บางรัก",
    1005: "บางเขน", 1006: "บางกะปิ", 1007: "ปทุมวัน",
    1008: "ป้อมปราบศัตรูพ่าย", 1009: "พระโขนง", 1010: "มีนบุรี",
    1011: "ลาดกระบัง", 1012: "ยานนาวา", 1013: "สัมพันธวงศ์",
    1014: "พญาไท", 1015: "ธนบุรี", 1016: "บางกอกใหญ่",
    1017: "ห้วยขวาง", 1018: "คลองสาน", 1019: "ตลิ่งชัน",
    1020: "บางกอกน้อย", 1021: "บางขุนเทียน", 1022: "ภาษีเจริญ",
    1023: "หนองแขม", 1024: "ราษฎร์บูรณะ", 1025: "บางพลัด",
    1026: "ดินแดง", 1027: "บึงกุ่ม", 1028: "สาทร", 1029: "บางซื่อ",
    1030: "จตุจักร", 1031: "บางคอแหลม", 1032: "ประเวศ",
    1033: "คลองเตย", 1034: "สวนหลวง", 1035: "จอมทอง",
    1036: "ดอนเมือง", 1037: "ราชเทวี", 1038: "ลาดพร้าว",
    1039: "วัฒนา", 1040: "บางแค", 1041: "หลักสี่", 1042: "สายไหม",
    1043: "คันนายาว", 1044: "สะพานสูง", 1045: "วังทองหลาง",
    1046: "คลองสามวา", 1047: "บางนา", 1048: "ทวีวัฒนา",
    1049: "ทุ่งครุ", 1050: "บางบอน",
}
ARCHETYPES = [
    "Soi Maze", "Collector Spine", "Cul De Sac Enclave", "Mixed",
    "Linear Village Road", "Arterial Edge", "Barrier Corridor", "Urban Grid",
]
ARCHETYPE_RE = re.compile(
    r"(?P<name>Soi Maze|Collector Spine|Cul De Sac Enclave|Mixed|"
    r"Linear Village Road|Arterial Edge|Barrier Corridor|Urban Grid)\s*:\s*"
    r"(?P<share>\d+(?:\.\d+)?)%\s*\(\s*"
    r"(?P<base>\d+(?:\.\d+)?)%\s*\+\s*"
    r"(?P<low>\d+(?:\.\d+)?)%\s*LC\s*\)", re.IGNORECASE,
)


def number(text: str, pattern: str, label: str) -> float:
    match = re.search(pattern, text, flags=re.IGNORECASE)
    if not match:
        raise ValueError(f"Missing {label} in rendered district page")
    return float(match.group(1).replace(",", ""))


def parse_district_text(text: str) -> tuple[dict, list[dict]]:
    if "ไม่มีข้อมูล Road DNA ในพื้นที่ที่เลือก" in text:
        raise ValueError("Landometer reports no RoadDNA data for this district")
    metrics = {
        "good_location_ratio_pct": number(
            text, r"Good Location Ratio\s*(\d+(?:\.\d+)?)\s*%", "Good Location Ratio"
        ),
        "dead_end_ratio_pct": number(
            text, r"Dead[- ]end Ratio\s*:\s*(\d+(?:\.\d+)?)\s*%", "Dead-end Ratio"
        ),
        "intersection_density": number(
            text, r"Intersection Density\s*:\s*([\d,]+(?:\.\d+)?)", "Intersection Density"
        ),
        "four_way_ratio_pct": number(
            text, r"Four[- ]way Ratio\s*:\s*(\d+(?:\.\d+)?)\s*%", "Four-way Ratio"
        ),
    }
    found = {}
    for match in ARCHETYPE_RE.finditer(text):
        name = match.group("name")
        found[name] = {
            "archetype": name,
            "share_pct": float(match.group("share")),
            "base_share_pct": float(match.group("base")),
            "low_confidence_share_pct": float(match.group("low")),
        }
    if not found:
        raise ValueError("No archetype distribution found in rendered page")
    # Some pages omit archetypes whose share is exactly zero; preserve them as 0.
    archetypes = [found.get(name, {
        "archetype": name, "share_pct": 0.0,
        "base_share_pct": 0.0, "low_confidence_share_pct": 0.0,
    }) for name in ARCHETYPES]
    return metrics, archetypes


async def scrape_one(page, code: int, timeout_ms: int) -> tuple[dict, list[dict]]:
    url = BASE_URL.format(code=code)
    await page.goto(url, wait_until="domcontentloaded", timeout=timeout_ms)
    # Exact matching avoids strict-mode collisions between the label chip and
    # the metric paragraph (for example, "Intersection Density" and its value).
    await page.get_by_text("Good Location Ratio", exact=True).wait_for(
        state="visible", timeout=timeout_ms
    )
    # Wait for the client-rendered detail metrics, rather than parsing the shell.
    await page.get_by_text("Intersection Density", exact=True).wait_for(
        state="visible", timeout=timeout_ms
    )
    return parse_district_text(await page.locator("body").inner_text())


async def collect(codes: list[int], timeout_ms: int, delay: float, retries: int) -> list[dict]:
    rows = []
    async with async_playwright() as p:
        browser = await p.chromium.launch(headless=True)
        page = await browser.new_page(locale="en-US")
        try:
            for i, code in enumerate(codes):
                last_error = None
                for attempt in range(retries + 1):
                    try:
                        metrics, archetypes = await scrape_one(page, code, timeout_ms)
                        rows.append({"code": code, "district": DISTRICTS[code],
                                     "status": "ok", "metrics": metrics,
                                     "archetypes": archetypes,
                                     "source_url": BASE_URL.format(code=code)})
                        print(f"[{i + 1}/{len(codes)}] {code} {DISTRICTS[code]}: ok")
                        break
                    except Exception as exc:  # Keep going; retain failed district in output.
                        last_error = exc
                        if attempt < retries:
                            await asyncio.sleep(1.0)
                else:
                    rows.append({"code": code, "district": DISTRICTS[code],
                                 "status": "error", "error": str(last_error),
                                 "source_url": BASE_URL.format(code=code)})
                    print(f"[{i + 1}/{len(codes)}] {code} {DISTRICTS[code]}: ERROR {last_error}",
                          file=sys.stderr)
                if i + 1 < len(codes):
                    await asyncio.sleep(delay)
        finally:
            await browser.close()
    return rows


def write_outputs(rows: list[dict], output_dir: Path, fetched_at: str) -> None:
    output_dir.mkdir(parents=True, exist_ok=True)
    wide_path = output_dir / "landometer_road_dna_by_district.csv"
    long_path = output_dir / "landometer_road_dna_district_archetypes.csv"
    metadata_path = output_dir / "landometer_road_dna_district_metadata.json"
    common = ["source", "source_url", "scraped_at_bangkok", "district_code", "district", "status"]
    metric_names = ["good_location_ratio_pct", "dead_end_ratio_pct", "intersection_density", "four_way_ratio_pct"]
    wide_fields = common + metric_names + [f"{a.lower().replace(' ', '_')}_share_pct" for a in ARCHETYPES] + ["dominant_archetype", "scope_note", "error"]
    long_fields = common + metric_names + ["archetype", "share_pct", "base_share_pct", "low_confidence_share_pct", "scope_note"]
    scope = "District-level aggregate shown by Landometer; not an individual road point or camera-level record."
    with wide_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=wide_fields)
        writer.writeheader()
        for row in rows:
            out = {"source": SOURCE, "source_url": row["source_url"], "scraped_at_bangkok": fetched_at,
                   "district_code": row["code"], "district": row["district"], "status": row["status"],
                   "scope_note": scope, "error": row.get("error", "")}
            if row["status"] == "ok":
                out.update(row["metrics"])
                shares = {a["archetype"]: a["share_pct"] for a in row["archetypes"]}
                out.update({f"{a.lower().replace(' ', '_')}_share_pct": shares[a] for a in ARCHETYPES})
                out["dominant_archetype"] = max(row["archetypes"], key=lambda a: a["share_pct"])["archetype"]
            writer.writerow(out)
    with long_path.open("w", newline="", encoding="utf-8-sig") as f:
        writer = csv.DictWriter(f, fieldnames=long_fields)
        writer.writeheader()
        for row in rows:
            if row["status"] != "ok":
                continue
            common_values = {"source": SOURCE, "source_url": row["source_url"],
                             "scraped_at_bangkok": fetched_at, "district_code": row["code"],
                             "district": row["district"], "status": row["status"],
                             **row["metrics"], "scope_note": scope}
            for archetype in row["archetypes"]:
                writer.writerow({**common_values, **archetype})
    metadata = {
        "dataset": "Landometer CityMETER RoadDNA — Bangkok district aggregates",
        "source": SOURCE,
        "district_route_template": BASE_URL,
        "scraped_at_bangkok": fetched_at,
        "district_count_requested": len(rows),
        "district_count_successful": sum(r["status"] == "ok" for r in rows),
        "district_count_failed": sum(r["status"] != "ok" for r in rows),
        "scope": scope,
        "limitations": [
            "CityMETER does not publicly explain its basic spatial unit or provide point coordinates in this view.",
            "These are district aggregates; do not assign a district's dominant type to every road or camera in it.",
            "LC is the source's low-confidence share and is retained separately.",
            "Percentages may differ slightly from 100 due to rounding.",
            "Treat outputs as diagnostic archetype signals, not traffic or road-quality scores.",
        ],
        "files": [wide_path.name, long_path.name],
    }
    metadata_path.write_text(json.dumps(metadata, ensure_ascii=False, indent=2), encoding="utf-8")
    print(f"Wide district table: {wide_path.resolve()}")
    print(f"District/archetype table: {long_path.resolve()}")
    print(f"Metadata: {metadata_path.resolve()}")


async def main_async() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output-dir", type=Path, default=DEFAULT_OUTPUT_DIR)
    parser.add_argument("--timeout", type=int, default=60000, help="Per-page timeout in milliseconds")
    parser.add_argument("--delay", type=float, default=0.8, help="Seconds between district requests")
    parser.add_argument("--retries", type=int, default=2)
    parser.add_argument("--district-codes", nargs="+", type=int, choices=sorted(DISTRICTS),
                        help="Optional subset of Bangkok district codes")
    args = parser.parse_args()
    codes = args.district_codes or list(DISTRICTS)
    try:
        rows = await collect(codes, args.timeout, args.delay, args.retries)
    except PlaywrightTimeoutError as exc:
        print(f"Timed out while loading Landometer: {exc}", file=sys.stderr)
        return 1
    fetched_at = datetime.now(BANGKOK).isoformat(timespec="seconds")
    write_outputs(rows, args.output_dir, fetched_at)
    return 0 if all(r["status"] == "ok" for r in rows) else 2


if __name__ == "__main__":
    raise SystemExit(asyncio.run(main_async()))
