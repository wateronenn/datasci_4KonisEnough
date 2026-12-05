# image_to_csv.py

import argparse
import re
from datetime import datetime
from pathlib import Path
from zoneinfo import ZoneInfo

import cv2
import numpy as np
import pandas as pd
from PIL import Image, ImageOps


IMAGE_EXTENSIONS = {".jpg", ".jpeg", ".png", ".webp"}

# Example: 11_location_20260825_093508.jpg
CAMERA_ID_RE = re.compile(r"^(\d+)_")
TIMESTAMP_RE = re.compile(r"_(20\d{6})_(\d{6})(?:_|$)")

# COCO class IDs for the standard YOLO model
VEHICLE_CLASSES = {
    2: "car",
    3: "motorcycle",
    5: "bus",
    7: "truck",
}
folder_stats = {}

found_folders = set()

def parse_camera_id(image_path, image_root, camera_ids):
    for folder in image_path.parents:
        if folder == image_root.parent:
            break

        if folder.name.isdigit():
            camera_id = int(folder.name)

            if camera_id in camera_ids:
                folder_key = str(folder.resolve())

                if folder_key not in found_folders:
                    print(
                        f"[FOUND] Folder '{folder.name}' "
                        f"matched camera_id={camera_id}"
                    )
                    found_folders.add(folder_key)

                return camera_id

    # Fallback: try the number at the start of the filename.
    match = CAMERA_ID_RE.search(image_path.name)
    if match:
        camera_id = int(match.group(1))
        if camera_id in camera_ids:
            print(f"[FOUND] Camera ID {camera_id} matched from filename")
            return camera_id

    print(f"[WARNING] Could not match camera for: {image_path}")
    return None


def parse_timestamp(filename):
    match = TIMESTAMP_RE.search(Path(filename).stem)
    if not match:
        return None

    date_part, time_part = match.groups()
    naive_time = datetime.strptime(date_part + time_part, "%Y%m%d%H%M%S")

    # The CCTV timestamps are treated as Bangkok local time.
    return naive_time.replace(
        tzinfo=ZoneInfo("Asia/Bangkok")
    ).isoformat()


def inspect_image(image_path):
    """Return dimensions and simple brightness/blur indicators."""
    with Image.open(image_path) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")
        rgb = np.array(image)

    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)

    return {
        "width": int(image.width),
        "height": int(image.height),
        "brightness_mean": round(float(gray.mean()), 2),
        "blur_score": round(float(cv2.Laplacian(gray, cv2.CV_64F).var()), 2),
        "rgb": rgb,
    }


def detect_vehicles(model, rgb_image, confidence_threshold):
    """Count cars, motorcycles, buses, and trucks in one image."""
    result = model.predict(
        source=rgb_image,
        imgsz=640,
        conf=confidence_threshold,
        verbose=False,
    )[0]

    counts = {"car": 0, "motorcycle": 0, "bus": 0, "truck": 0}
    confidences = []

    if result.boxes is not None:
        for class_id, confidence in zip(
            result.boxes.cls.cpu().tolist(),
            result.boxes.conf.cpu().tolist(),
        ):
            vehicle_type = VEHICLE_CLASSES.get(int(class_id))
            if vehicle_type:
                counts[vehicle_type] += 1
                confidences.append(float(confidence))

    counts["vehicle_count"] = sum(counts.values())
    counts["mean_detection_confidence"] = (
        round(float(np.mean(confidences)), 3) if confidences else None
    )
    return counts


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--images", required=True, help="Folder containing CCTV images")
    parser.add_argument("--camera-csv", required=True, help="Path to cctv_info.csv")
    parser.add_argument("--output", default="camera_observations.csv")
    parser.add_argument("--detect", action="store_true", help="Run vehicle detection")
    parser.add_argument("--model", default="yolo11n.pt")
    parser.add_argument("--confidence", type=float, default=0.25)
    parser.add_argument("--limit", type=int, default=0, help="Process only the first N images")
    args = parser.parse_args()

    camera_df = pd.read_csv(args.camera_csv)
    camera_df.columns = camera_df.columns.str.strip()
    camera_df["camera_id"] = pd.to_numeric(
        camera_df["camera_id"], errors="coerce"
    )
    camera_df = camera_df.dropna(subset=["camera_id"])
    camera_df["camera_id"] = camera_df["camera_id"].astype(int)

    camera_lookup = camera_df.set_index("camera_id").to_dict("index")
    camera_ids = set(camera_lookup.keys())

    image_folder = Path(args.images)
    image_paths = sorted(
        path for path in image_folder.rglob("*")
        if path.is_file() and path.suffix.lower() in IMAGE_EXTENSIONS
    )

    if args.limit > 0:
        image_paths = image_paths[:args.limit]

    model = None
    if args.detect:
        from ultralytics import YOLO
        model = YOLO(args.model)

    rows = []

    for number, image_path in enumerate(image_paths, start=1):
        filename = image_path.name
        camera_id = parse_camera_id(image_path, image_folder, camera_ids)
        camera = camera_lookup.get(camera_id, {}) if camera_id is not None else {}

        row = {
            "image_file": filename,
            "image_path": str(image_path),
            "camera_id": camera_id,
            "location": camera.get("location"),
            "latitude": camera.get("latitude"),
            "longitude": camera.get("longitude"),
            "captured_at_bangkok": parse_timestamp(filename),
            "camera_match_status": "matched" if camera_id is not None else "unmatched",
            "width": None,
            "height": None,
            "brightness_mean": None,
            "blur_score": None,
            "quality_flags": None,
            "detector_status": "skipped",
            "vehicle_count": None,
            "car_count": None,
            "motorcycle_count": None,
            "bus_count": None,
            "truck_count": None,
            "mean_detection_confidence": None,
        }

        flags = []

        if row["captured_at_bangkok"] is None:
            flags.append("timestamp_not_found")

        try:
            image_info = inspect_image(image_path)
            row["width"] = image_info["width"]
            row["height"] = image_info["height"]
            row["brightness_mean"] = image_info["brightness_mean"]
            row["blur_score"] = image_info["blur_score"]

            # These are simple review flags; tune the thresholds for your cameras.
            if row["brightness_mean"] < 35:
                flags.append("possibly_dark")
            if row["blur_score"] < 30:
                flags.append("possibly_blurry")

            if model is not None:
                counts = detect_vehicles(
                    model, image_info["rgb"], args.confidence
                )
                row["detector_status"] = "completed"
                row["vehicle_count"] = counts["vehicle_count"]
                row["car_count"] = counts["car"]
                row["motorcycle_count"] = counts["motorcycle"]
                row["bus_count"] = counts["bus"]
                row["truck_count"] = counts["truck"]
                row["mean_detection_confidence"] = counts[
                    "mean_detection_confidence"
                ]
            folder_name = image_path.parent.name
            stats = folder_stats.setdefault(folder_name, {"processed": 0, "errors": 0})
            stats["processed"] += 1

            if "image_read_error" in flags:
                stats["errors"] += 1
        except Exception as error:
            flags.append("image_read_error")
            row["detector_status"] = f"error: {type(error).__name__}"

        row["quality_flags"] = ";".join(flags) if flags else "ok"
        rows.append(row)

        if number % 100 == 0:
            print(f"Processed {number}/{len(image_paths)} images")

    output_path = Path(args.output)
    pd.DataFrame(rows).to_csv(output_path, index=False, encoding="utf-8-sig")
    print(f"Saved {len(rows)} rows to {output_path.resolve()}")
    for folder_name, stats in sorted(folder_stats.items()):
        if stats["errors"] == 0:
            print(f"[OK] Folder '{folder_name}': processed {stats['processed']} images")
        else:
            print(
                f"[WARNING] Folder '{folder_name}': processed {stats['processed']} images, "
                f"{stats['errors']} image errors"
            )


if __name__ == "__main__":
    main()

#"""
# py image_to_csv.py --images "D:\path\to\images" --camera-csv "C:/cedt/y2/datasci/project/cctv_info.csv" --output "preview.csv" --limit 20
# py image_to_csv.py --images "D:\path\to\images" --camera-csv "C:/cedt/y2/datasci/project/cctv_info.csv" --output "camera_observations.csv" --detect
# 
#
#py image_to_csv.py --images "C:/cedt/y2/datasci/project/cctv_images" --camera-csv "C:/cedt/y2/datasci/project/cctv_info.csv" --output "C:/cedt/y2/datasci/project/camera_observations.csv" --limit 20
#py image_to_csv.py --images "C:/cedt/y2/datasci/project/cctv_images" --camera-csv "C:/cedt/y2/datasci/project/cctv_info.csv" --output "C:/cedt/y2/datasci/project/camera_observations.csv" --detect
# 
# py image_to_csv.py --images "C:\cedt\y2\datasci\project\cctv_images" --camera-csv "C:\cedt\y2\datasci\project\cctv_info.csv" --output "C:\cedt\y2\datasci\project\camera_observations.csv" --detect