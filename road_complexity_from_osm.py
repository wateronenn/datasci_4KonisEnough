import argparse
import math
from datetime import datetime, timezone
from pathlib import Path

import osmnx as ox
import pandas as pd
import geopandas as gpd


def load_bangkok_graph(cache_path: Path):
    """Load a cached road graph, or download it once and cache it."""
    cache_path.parent.mkdir(parents=True, exist_ok=True)

    if cache_path.exists():
        print(f"Using cached road network: {cache_path}")
        graph = ox.io.load_graphml(cache_path)
    else:
        print("Downloading Bangkok driving-road network from OpenStreetMap...")
        graph = ox.graph.graph_from_place(
            "Bangkok, Thailand",
            network_type="drive",
            simplify=True,
        )
        ox.io.save_graphml(graph, filepath=cache_path)
        print(f"Saved road-network cache: {cache_path}")

    return ox.projection.project_graph(graph)


def get_road_class(value):
    if isinstance(value, list):
        return str(value[0]) if value else "unknown"
    if value is None or pd.isna(value):
        return "unknown"
    return str(value)


def calculate_features(camera, nodes, edges, radius_m):
    point = camera.geometry
    area_km2 = math.pi * (radius_m / 1000) ** 2
    buffer = point.buffer(radius_m)

    # Use spatial indexes to select only nearby graph elements.
    node_positions = nodes.sindex.query(buffer, predicate="intersects")
    edge_positions = edges.sindex.query(buffer, predicate="intersects")

    local_nodes = nodes.iloc[node_positions].copy()
    local_edges = edges.iloc[edge_positions].copy()

    if not local_nodes.empty and "street_count" in local_nodes.columns:
        street_count = pd.to_numeric(
            local_nodes["street_count"], errors="coerce"
        )

        intersection_count = int((street_count >= 3).sum())
        valid_node_count = int(street_count.notna().sum())
        dead_end_count = int((street_count == 1).sum())

        dead_end_ratio = (
            dead_end_count / valid_node_count
            if valid_node_count
            else None
        )
        mean_node_street_count = (
            float(street_count.mean())
            if valid_node_count
            else None
        )
    else:
        intersection_count = 0
        dead_end_count = 0
        dead_end_ratio = None
        mean_node_street_count = None

    if local_edges.empty:
        road_length_m = 0.0
        class_entropy = None
        road_class_count = 0
    else:
        # Clip each road segment at the camera buffer boundary before
        # measuring its length.
        clipped_geometries = local_edges.geometry.intersection(buffer)
        clipped_lengths = clipped_geometries.length
        road_length_m = float(clipped_lengths.sum())

        # Calculate road-class diversity, weighted by clipped road length.
        class_lengths = {}
        for (_, edge), length_m in zip(local_edges.iterrows(), clipped_lengths):
            if length_m <= 0:
                continue
            road_class = get_road_class(edge.get("highway"))
            class_lengths[road_class] = (
                class_lengths.get(road_class, 0.0) + float(length_m)
            )

        road_class_count = len(class_lengths)
        total_class_length = sum(class_lengths.values())

        if total_class_length > 0 and road_class_count > 1:
            proportions = [
                length / total_class_length
                for length in class_lengths.values()
            ]
            class_entropy = -sum(
                p * math.log(p) for p in proportions if p > 0
            )
        elif total_class_length > 0:
            class_entropy = 0.0
        else:
            class_entropy = None

    return {
        "camera_id": camera["camera_id"],
        "location_en": camera.get("location_en", ""),
        "latitude": camera["latitude"],
        "longitude": camera["longitude"],
        "buffer_m": radius_m,
        "intersection_count": intersection_count,
        "intersection_density_per_km2": intersection_count / area_km2,
        "dead_end_count": dead_end_count,
        "dead_end_ratio": dead_end_ratio,
        "mean_node_street_count": mean_node_street_count,
        "road_length_km": road_length_m / 1000,
        "road_length_density_km_per_km2": (road_length_m / 1000) / area_km2,
        "road_class_count": road_class_count,
        "road_class_entropy": class_entropy,
        "osm_retrieved_at_utc": datetime.now(timezone.utc).isoformat(
            timespec="seconds"
        ),
    }


def main():
    parser = argparse.ArgumentParser(
        description="Create structured road-complexity features around CCTV cameras."
    )
    parser.add_argument(
        "--cameras",
        default="cctv_info.csv",
        help="Camera metadata CSV with camera_id, latitude, longitude",
    )
    parser.add_argument(
        "--output",
        default="data/processed/road_complexity_by_camera.csv",
        help="Output feature CSV",
    )
    parser.add_argument(
        "--radius",
        type=int,
        default=250,
        help="Radius around each camera in meters (default: 250)",
    )
    parser.add_argument(
        "--graph-cache",
        default="data/raw/bangkok_drive.graphml",
        help="Cached OpenStreetMap graph file",
    )
    args = parser.parse_args()

    cameras_path = Path(args.cameras)
    output_path = Path(args.output)
    cache_path = Path(args.graph_cache)

    if not cameras_path.exists():
        raise FileNotFoundError(f"Camera CSV not found: {cameras_path}")

    cameras = pd.read_csv(cameras_path)
    required = {"camera_id", "latitude", "longitude"}
    missing = required - set(cameras.columns)
    if missing:
        raise ValueError(f"Camera CSV is missing columns: {sorted(missing)}")

    cameras["latitude"] = pd.to_numeric(cameras["latitude"], errors="coerce")
    cameras["longitude"] = pd.to_numeric(cameras["longitude"], errors="coerce")
    cameras = cameras.dropna(subset=["latitude", "longitude"])

    if cameras.empty:
        raise ValueError("No cameras have valid latitude and longitude values.")

    graph = load_bangkok_graph(cache_path)
    nodes, edges = ox.convert.graph_to_gdfs(graph)

    camera_points = gpd.GeoDataFrame(   
        cameras.copy(),
        geometry=gpd.points_from_xy(
            cameras["longitude"],
            cameras["latitude"],
        ),
        crs="EPSG:4326",
    )

    camera_points = ox.projection.project_gdf(
        camera_points,
        to_crs=nodes.crs,
)

    rows = []
    for index, camera in camera_points.iterrows():
        print(
            f"Processing camera {camera['camera_id']} "
            f"({index + 1}/{len(camera_points)})"
        )
        rows.append(
            calculate_features(camera, nodes, edges, args.radius)
        )

    output_path.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(rows).to_csv(
        output_path,
        index=False,
        encoding="utf-8-sig",
    )
    print(f"Saved {len(rows)} camera feature rows to {output_path.resolve()}")


if __name__ == "__main__":
    main()