"""Build the CCTV analysis and accident-watch CSVs from existing exports.

Run ``python build_analysis_ready.py`` from the project folder. Requires NumPy
and scikit-learn. Use ``--verify-images`` to check that the indexed files exist.
"""

from __future__ import annotations

import argparse
import csv
import math
import shutil
from collections import Counter, defaultdict
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from pathlib import Path, PurePosixPath, PureWindowsPath

import numpy as np
from sklearn.cluster import KMeans
from sklearn.metrics import silhouette_score
from threadpoolctl import threadpool_limits


BANGKOK = timezone(timedelta(hours=7))
ONE_HOUR = timedelta(hours=1)
BANDWIDTH_M = 500
REPORT_RADIUS_M = 500
HISTORY_DAYS = 90
PROFILE_HOURS = tuple(range(6, 21))
SUMMARY = 'camera_hourly_summary.csv'
FRAME_INDEX = 'cctv_frame_index.csv'
DIMENSION = 'camera_dimension.csv'
HOURLY_EVENTS = 'camera_hourly_events.csv'
ACCIDENT_WATCH = 'camera_accident_watch_score.csv'

# Longdo Event API tags. Codes 18–20 are also identified in the local archive.
# https://traffic.longdo.com/feed/api.php
EVENT_TYPES = {
    '1': ('รถเสีย', 'Vehicle breakdown'),
    '2': ('ก่อสร้าง', 'Construction'),
    '3': ('อุบัติเหตุ', 'Accident'),
    '5': ('ฝนตก', 'Rain'),
    '6': ('น้ำท่วม', 'Flooding'),
    '7': ('การชุมนุม', 'Crowd or gathering'),
    '8': ('ประกาศ', 'Announcement'),
    '9': ('ด่านตรวจ', 'Checkpoint'),
    '10': ('รถติด', 'Heavy traffic'),
    '11': ('จิปาถะ', 'Miscellaneous'),
    '12': ('ระวัง', 'Warning'),
    '13': ('การจัดงาน', 'Organized event'),
    '14': ('ลดราคา', 'Sale'),
    '15': ('เพลิงไหม้', 'Fire'),
    '16': ('ร้องเรียน', 'Complaint'),
    '18': ('เบี่ยงจราจร', 'Traffic diversion'),
    '19': ('ถนนปิด', 'Road closure'),
    '20': ('แผ่นดินไหว', 'Earthquake'),
}
RESTRICTION_TYPES = {'2', '18', '19'}
CONSTRUCTION_TERMS = ('ก่อสร้าง', 'ซ่อมผิวจราจร', 'ปรับปรุงผิวจราจร', 'construction', 'roadwork', 'road works', 'road work')
FACTOR_WEIGHTS = {'crash_history': 40, 'traffic': 25, 'road_layout': 20, 'road_restriction': 15}
TRAFFIC_FEATURES = {'mean_daily_vehicles_per_usable_frame': .65, 'truck_share': .35}
ROAD_FEATURES = {'intersection_density_per_km2': .60, 'road_length_density_km_per_km2': .15, 'road_class_entropy': .25}

FRAME_COLUMNS = (
    'camera_id', 'captured_at_bangkok', 'hour_bangkok', 'image_file', 'image_relpath',
    'width', 'height', 'vehicle_count', 'car_count', 'motorcycle_count', 'bus_count',
    'truck_count', 'mean_detection_confidence', 'quality_flags', 'analysis_eligible',
)
CAMERA_COLUMNS = (
    'camera_id', 'location', 'location_detail', 'location_en', 'location_detail_en',
    'latitude', 'longitude', 'image_count',
)
ROAD_COLUMNS = (
    'buffer_m', 'intersection_count', 'intersection_density_per_km2', 'dead_end_count',
    'dead_end_ratio', 'mean_node_street_count', 'road_length_km',
    'road_length_density_km_per_km2', 'road_class_count', 'road_class_entropy',
    'osm_retrieved_at_utc',
)


@dataclass(frozen=True)
class Event:
    start: datetime
    stop: datetime
    longitude: float
    latitude: float
    type_code: str

    def overlaps(self, hour: datetime) -> bool:
        end = hour + ONE_HOUR
        if self.start == self.stop:
            return hour <= self.start < end
        return self.start < end and self.stop > hour


def read_csv(path):
    with path.open(encoding='utf-8-sig', newline='') as stream:
        reader = csv.DictReader(stream)
        if not reader.fieldnames:
            raise ValueError(f'CSV has no header: {path}')
        reader.fieldnames = [field.lstrip('\ufeff') for field in reader.fieldnames]
        return list(reader)


def write_csv(path, rows):
    with path.open('w', encoding='utf-8-sig', newline='') as stream:
        writer = csv.DictWriter(stream, fieldnames=list(rows[0]))
        writer.writeheader()
        writer.writerows(rows)


def index_unique(rows, key, source):
    indexed = {key(row): row for row in rows}
    if len(indexed) != len(rows):
        raise ValueError(f'Duplicate keys in {source}.')
    return indexed


def local_time(value):
    parsed = datetime.fromisoformat(value)
    return parsed.astimezone(BANGKOK) if parsed.tzinfo else parsed.replace(tzinfo=BANGKOK)


def floor_hour(timestamp):
    return timestamp.replace(minute=0, second=0, microsecond=0)


def hour_key(row):
    return row['camera_id'], local_time(row['hour_bangkok'])


def image_relative_path(row):
    # The clean CSV stores paths relative to the original CCTV archive.
    source = row['image_relpath'].replace('\\', '/')
    relative = PurePosixPath(source)
    if PureWindowsPath(source).anchor or '..' in relative.parts:
        raise ValueError(f'Expected a relative image path: {source}')
    if relative.parts and relative.parts[0] == 'raw_images':
        return relative.as_posix()
    if relative.parts and relative.parts[0] == 'cctv_images':
        return (PurePosixPath('raw_images') / relative).as_posix()
    return f"raw_images/cctv_images/{row['camera_id']}/{row['image_file']}"


def build_frame_index(project, observations, hourly, verify_images):
    frames = []
    totals = Counter()
    usable = Counter()
    capture_times = []
    for row in observations:
        if row.get('record_valid', 'true').casefold() != 'true':
            continue
        key = hour_key(row)
        captured = local_time(row['captured_at_bangkok'])
        if floor_hour(captured) != key[1]:
            raise ValueError(f'Frame time does not match its hour: {row["image_file"]}')
        path = image_relative_path(row)
        if verify_images and not (project / path).is_file():
            raise FileNotFoundError(f'Indexed image does not exist: {path}')
        frame = {field: row[field] for field in FRAME_COLUMNS}
        frame['image_relpath'] = path
        frames.append(frame)
        capture_times.append(captured)
        totals[key] += 1
        usable[key] += row['analysis_eligible'].casefold() == 'true'

    if not frames:
        raise ValueError('The clean observations contain no valid frames.')
    index_unique(frames, lambda row: row['image_relpath'], FRAME_INDEX)
    if set(totals) != set(hourly):
        raise ValueError('The frame index and hourly summary cover different camera-hours.')
    for key, row in hourly.items():
        if totals[key] != int(row['total_images']) or usable[key] != int(float(row['usable_images'] or 0)):
            raise ValueError(f'Frame counts disagree with the hourly summary at {key}.')
    frames.sort(key=lambda row: (int(row['camera_id']), row['captured_at_bangkok'], row['image_file']))
    return frames, min(capture_times), max(capture_times)


def build_profiles(camera_ids, hourly):
    counts = defaultdict(list)
    for (camera, timestamp), row in hourly.items():
        clock_hour = timestamp.hour
        if clock_hour in PROFILE_HOURS and float(row['usable_images'] or 0) >= 3 and row['mean_vehicle_count']:
            counts[camera, clock_hour].append(float(row['mean_vehicle_count']))

    rows = {}
    complete_ids = []
    normalized = []
    for camera in camera_ids:
        typical = {
            hour: float(np.median(samples))
            for hour in PROFILE_HOURS if len(samples := counts[camera, hour]) >= 3
        }
        rows[camera] = {
            'traffic_cluster_id': '',
            'traffic_cluster_peak_hour_bangkok': '',
            'typical_peak_hour_bangkok': f'{max(typical, key=typical.get):02d}:00' if typical else '',
            **{f'typical_vehicles_per_frame_{hour:02d}h': round(typical[hour], 4) if hour in typical else ''
               for hour in PROFILE_HOURS},
        }
        if len(typical) == len(PROFILE_HOURS):
            profile = np.array(list(typical.values()))
            spread = profile.std()
            if spread > 0:
                complete_ids.append(camera)
                normalized.append((profile - profile.mean()) / spread)

    if len(normalized) < 3:
        return rows, None
    features = np.array(normalized)
    max_clusters = min(6, len(features) - 1, len(np.unique(features, axis=0)))
    best_score, best_model = -math.inf, None
    with threadpool_limits(limits=1):
        for k in range(2, max_clusters + 1):
            model = KMeans(n_clusters=k, random_state=42, n_init=30).fit(features)
            if len(np.unique(model.labels_)) < 2:
                continue
            score = silhouette_score(features, model.labels_)
            if score > best_score:
                best_score, best_model = score, model
    if best_model is None:
        return rows, None

    peaks = best_model.cluster_centers_.argmax(axis=1)
    by_peak = sorted(range(best_model.n_clusters), key=lambda label: (peaks[label], label))
    cluster_ids = {label: i for i, label in enumerate(by_peak, start=1)}
    for camera, label in zip(complete_ids, best_model.labels_):
        rows[camera]['traffic_cluster_id'] = cluster_ids[label]
        rows[camera]['traffic_cluster_peak_hour_bangkok'] = f'{PROFILE_HOURS[peaks[label]]:02d}:00'
    return rows, best_score


def index_events(matches, cameras):
    events = {}
    by_camera = defaultdict(set)
    for row in matches:
        camera = row['matched_camera_id']
        if camera not in cameras:
            raise ValueError(f'Event match refers to an unknown camera: {camera}')
        event_id = row['matched_event_id']
        start = local_time(row['event_start_bangkok'])
        stop = local_time(row['event_stop_bangkok']) if row['event_stop_bangkok'] else start
        if stop < start:
            raise ValueError(f'Event {event_id} stops before it starts.')
        event = Event(start, stop, float(row['longitude']), float(row['latitude']), row['type'])
        if events.setdefault(event_id, event) != event:
            raise ValueError(f'Conflicting data for event {event_id}.')
        by_camera[camera].add(event_id)
    return events, by_camera


def density_weights(cameras, events, study_ids):
    # Approximate a local metric projection around the cameras. Each Gaussian
    # kernel represents one distinct report and integrates to one event.
    lon0 = float(np.mean([float(row['longitude']) for row in cameras.values()]))
    lat0 = float(np.mean([float(row['latitude']) for row in cameras.values()]))
    earth_radius_m = 6_371_000
    longitude_scale = math.cos(math.radians(lat0))

    def project(lon, lat):
        x = earth_radius_m * math.radians(lon - lon0) * longitude_scale
        y = earth_radius_m * math.radians(lat - lat0)
        return x, y

    event_points = {event_id: project(events[event_id].longitude, events[event_id].latitude) for event_id in study_ids}
    weights = {}
    denominator = 2 * BANDWIDTH_M**2
    for camera, row in cameras.items():
        x, y = project(float(row['longitude']), float(row['latitude']))
        weights[camera] = {event_id: math.exp(-((x - ex)**2 + (y - ey)**2) / denominator)
                           for event_id, (ex, ey) in event_points.items()}
    return weights


def density(weights, event_ids):
    per_km2 = 1_000_000 / (2 * math.pi * BANDWIDTH_M**2)
    return round(per_km2 * math.fsum(weights[event_id] for event_id in event_ids), 6)


def event_type_fields(event_ids, events, prefix):
    codes = sorted({events[event_id].type_code for event_id in event_ids if events[event_id].type_code}, key=int)
    labels = [EVENT_TYPES.get(code, (f'ไม่ทราบประเภท ({code})', f'Unknown type ({code})')) for code in codes]
    return {
        f'{prefix}_event_type_codes': '|'.join(codes),
        f'{prefix}_event_type_names_th': '|'.join(thai for thai, _ in labels),
        f'{prefix}_event_type_names_en': '|'.join(english for _, english in labels),
    }


def build_hourly_events(hourly, cameras, matches, capture_start, capture_end):
    events, by_camera = index_events(matches, cameras)
    starts = defaultdict(set)
    study_ids = set()
    for event_id, event in events.items():
        if capture_start <= event.start <= capture_end:
            study_ids.add(event_id)
            starts[floor_hour(event.start)].add(event_id)

    weights = density_weights(cameras, events, study_ids)
    weekly_density = {camera: density(camera_weights, study_ids) for camera, camera_weights in weights.items()}
    rows = []
    for camera, hour in sorted(hourly, key=lambda key: (int(key[0]), key[1])):
        nearby = by_camera[camera]
        hour_starts = starts.get(hour, set())
        active = {event_id for event_id in nearby if events[event_id].overlaps(hour)}
        new = nearby & hour_starts
        rows.append({
            'camera_id': camera,
            'hour_bangkok': hourly[camera, hour]['hour_bangkok'],
            'active_event_count': len(active),
            'new_event_count': len(new),
            'active_event_ids': '|'.join(sorted(active, key=int)),
            **event_type_fields(active, events, 'active'),
            'new_event_ids': '|'.join(sorted(new, key=int)),
            **event_type_fields(new, events, 'new'),
            'new_event_kde_per_km2_500m': density(weights[camera], hour_starts),
        })
    return rows, weekly_density


def build_dimension(cameras, roads, profiles, weekly_density):
    result = []
    for camera in sorted(cameras, key=int):
        row = cameras[camera]
        road = roads.get(camera, {})
        if road and any(float(road[field]) != float(row[field]) for field in ('latitude', 'longitude')):
            raise ValueError(f'Coordinate mismatch for camera {camera}.')
        result.append({
            **{field: row[field] for field in CAMERA_COLUMNS},
            **{field: road.get(field, '') for field in ROAD_COLUMNS},
            **profiles[camera],
            'study_event_start_kde_per_km2_500m': weekly_density[camera],
        })
    return result


def historical_crashes(archives, cameras, start, end):
    points_by_id = {}
    report_dates = set()
    for archive in archives:
        for row in read_csv(archive):
            if not row['start']:
                continue
            timestamp = local_time(row['start'])
            if not start <= timestamp < end:
                continue
            report_dates.add(timestamp.date())
            if row['type'] != '3' or not all(row[field] for field in ('eid', 'latitude', 'longitude')):
                continue
            latitude = float(row['latitude'])
            longitude = float(row['longitude'])
            if -90 <= latitude <= 90 and -180 <= longitude <= 180:
                points_by_id.setdefault(row['eid'], (latitude, longitude))

    if not report_dates:
        return dict.fromkeys(cameras), 0

    latitudes, longitudes = np.radians(np.array(list(points_by_id.values())).reshape(-1, 2)).T
    radius = math.sin(REPORT_RADIUS_M / (2 * 6_371_000)) ** 2
    counts = {}
    for camera, row in cameras.items():
        latitude, longitude = np.radians([float(row['latitude']), float(row['longitude'])])
        distance = (np.sin((latitudes - latitude) / 2) ** 2
                    + np.cos(latitudes) * np.cos(latitude) * np.sin((longitudes - longitude) / 2) ** 2)
        counts[camera] = int(np.count_nonzero(distance <= radius))
    return counts, len(report_dates)


def summarize_traffic(hourly):
    usable_hours = defaultdict(list)
    for (camera, hour), row in hourly.items():
        usable = int(float(row['usable_images'] or 0))
        if usable and row['mean_vehicle_count']:
            usable_hours[camera].append((hour.date(), usable, row))

    traffic = {}
    for camera, hours in usable_hours.items():
        daily = defaultdict(lambda: [0, 0.0])
        car_frames = truck_frames = 0
        cars = trucks = vehicles_with_truck_data = 0.0
        for day, count, row in hours:
            vehicles = count * float(row['mean_vehicle_count'])
            daily[day][0] += count
            daily[day][1] += vehicles
            if row['mean_car_count']:
                car_frames += count
                cars += count * float(row['mean_car_count'])
            if row['mean_truck_count']:
                truck_frames += count
                trucks += count * float(row['mean_truck_count'])
                vehicles_with_truck_data += vehicles
        traffic[camera] = {
            'days_with_usable_traffic': len(daily),
            'usable_frames': sum(count for count, _ in daily.values()),
            'mean_daily_vehicles_per_usable_frame': math.fsum(vehicles / count for count, vehicles in daily.values()) / len(daily),
            'mean_cars_per_usable_frame': cars / car_frames if car_frames else None,
            'mean_trucks_per_usable_frame': trucks / truck_frames if truck_frames else None,
            'truck_share': (trucks / vehicles_with_truck_data if vehicles_with_truck_data else 0.0) if truck_frames else None,
        }
    return traffic


def summarize_road_restrictions(matches, hourly_events):
    nearby = defaultdict(set)
    confirmed_construction = set()
    for row in matches:
        code = row['type']
        if code not in RESTRICTION_TYPES or float(row['distance_to_camera_m']) > REPORT_RADIUS_M:
            continue
        event_id = row['matched_event_id']
        nearby[row['matched_camera_id']].add(event_id)
        text = ' '.join(row.get(field, '') for field in ('title', 'title_en', 'description', 'description_en')).casefold()
        if code == '2' or any(term in text for term in CONSTRUCTION_TERMS):
            confirmed_construction.add(event_id)

    observed_hours = Counter()
    affected_hours = Counter()
    restriction_ids = defaultdict(set)
    for row in hourly_events:
        camera = row['camera_id']
        observed_hours[camera] += 1
        incidents = nearby[camera].intersection(row['active_event_ids'].split('|'))
        if incidents:
            affected_hours[camera] += 1
            restriction_ids[camera].update(incidents)

    return {
        camera: {
            'observed_camera_hours': hours,
            'road_restriction_camera_hours': affected_hours[camera],
            'road_restriction_hour_share': affected_hours[camera] / hours,
            'nearby_road_restriction_event_count': len(restriction_ids[camera]),
            'nearby_construction_event_count': len(restriction_ids[camera] & confirmed_construction),
            'road_restriction_event_ids': '|'.join(sorted(restriction_ids[camera], key=int)),
        }
        for camera, hours in observed_hours.items()
    }


def normalization_caps(rows, fields):
    caps = {}
    for field in fields:
        values = [row[field] for row in rows if row[field] is not None]
        if values:
            percentile = float(np.percentile(values, 95))
            caps[field] = percentile if percentile > 0 else max(values)
        else:
            caps[field] = None
    return caps


def feature_score(row, caps, features):
    weighted_scores = []
    for feature, weight in features.items():
        value = row[feature]
        if value is not None:
            cap = caps[feature]
            scaled = 100 * min(max(value, 0) / cap, 1) if cap else 0.0
            weighted_scores.append((weight, scaled))
    if not weighted_scores:
        return None
    return sum(weight * score for weight, score in weighted_scores) / sum(weight for weight, _ in weighted_scores)


def build_accident_watch(cameras, roads, hourly, matches, hourly_events, archives, capture_start, capture_end):
    history_start = capture_start - timedelta(days=HISTORY_DAYS)
    crash_counts, archive_days = historical_crashes(archives, cameras, history_start, capture_start)
    traffic = summarize_traffic(hourly)
    restrictions = summarize_road_restrictions(matches, hourly_events)
    factor_features = {
        'crash_history': {'historical_crash_count': 1},
        'traffic': TRAFFIC_FEATURES,
        'road_layout': ROAD_FEATURES,
        'road_restriction': {'road_restriction_hour_share': 1},
    }

    rows = []
    for camera in sorted(cameras, key=int):
        row = cameras[camera]
        road = roads.get(camera, {})
        traffic_data = traffic.get(camera, {})
        road_restrictions = restrictions.get(camera, {})
        rows.append({
            'camera_id': camera,
            'location': row['location'],
            'location_en': row['location_en'],
            'latitude': row['latitude'],
            'longitude': row['longitude'],
            'accident_watch_score_0_100': None,
            'priority_band': None,
            'top_factor': None,
            'score_reason': None,
            'study_capture_start_bangkok': capture_start.isoformat(sep=' '),
            'study_capture_end_bangkok': capture_end.isoformat(sep=' '),
            'history_start_bangkok': history_start.isoformat(sep=' '),
            'history_end_exclusive_bangkok': capture_start.isoformat(sep=' '),
            'history_lookback_days': HISTORY_DAYS,
            'history_archive_calendar_dates_with_reports': archive_days,
            'report_radius_m': REPORT_RADIUS_M,
            'road_feature_radius_m': road.get('buffer_m', ''),
            'historical_crash_count': crash_counts[camera],
            'days_with_usable_traffic': traffic_data.get('days_with_usable_traffic', 0),
            'usable_frames': traffic_data.get('usable_frames', 0),
            'mean_daily_vehicles_per_usable_frame': traffic_data.get('mean_daily_vehicles_per_usable_frame'),
            'mean_cars_per_usable_frame': traffic_data.get('mean_cars_per_usable_frame'),
            'mean_trucks_per_usable_frame': traffic_data.get('mean_trucks_per_usable_frame'),
            'truck_share': traffic_data.get('truck_share'),
            **{field: float(road[field]) if road.get(field) else None for field in ROAD_FEATURES},
            'observed_camera_hours': road_restrictions.get('observed_camera_hours', 0),
            'road_restriction_camera_hours': road_restrictions.get('road_restriction_camera_hours', 0),
            'road_restriction_hour_share': road_restrictions.get('road_restriction_hour_share'),
            'nearby_road_restriction_event_count': road_restrictions.get('nearby_road_restriction_event_count', 0),
            'nearby_construction_event_count': road_restrictions.get('nearby_construction_event_count', 0),
            'road_restriction_event_ids': road_restrictions.get('road_restriction_event_ids', ''),
        })

    fields = [field for features in factor_features.values() for field in features]
    caps = normalization_caps(rows, fields)
    for row in rows:
        components = {factor: feature_score(row, caps, features) for factor, features in factor_features.items()}
        coverage = sum(FACTOR_WEIGHTS[factor] for factor, score in components.items() if score is not None)
        contributions = {}
        for factor, score in components.items():
            weight = FACTOR_WEIGHTS[factor]
            effective = 100 * weight / coverage if score is not None else 0
            points = score * effective / 100 if score is not None else None
            row[f'{factor}_score_0_100'] = score
            row[f'{factor}_weight_pct'] = weight
            row[f'{factor}_effective_weight_pct'] = effective
            row[f'{factor}_contribution_points'] = points
            if points is not None:
                contributions[factor] = points
        total = round(sum(contributions.values()), 2) if contributions else None
        top_factor = max(contributions, key=contributions.get) if total else ''
        band = '' if total is None else 'high' if total >= 65 else 'medium' if total >= 35 else 'low'
        row.update({
            'accident_watch_score_0_100': total,
            'priority_band': band,
            'factor_weight_coverage_pct': coverage,
            'missing_factors': '|'.join(factor for factor, score in components.items() if score is None),
            'missing_scoring_features': '|'.join(field for field in fields if row[field] is None),
            'top_factor': top_factor,
            'score_reason': f'{top_factor.replace("_", " ")} contributed {contributions[top_factor]:.1f} points' if top_factor else '',
            'score_method': 'weighted_relative_index_with_95th_percentile_caps',
            **{f'{field}_normalization_cap': cap for field, cap in caps.items()},
            **{f'{field}_within_factor_weight_pct': 100 * weight
               for features in factor_features.values() for field, weight in features.items()},
        })
        for key, value in row.items():
            if isinstance(value, float):
                row[key] = round(value, 8)
    return rows


def publish(output_dir, summary_path, tables):
    output_dir.mkdir(parents=True, exist_ok=True)
    stage = output_dir / '.build-analysis-ready'
    try:
        stage.mkdir()
    except FileExistsError as error:
        raise ValueError(f'Another build is running, or a prior build left staging files at {stage}.') from error

    names = (SUMMARY, *tables)
    previous = stage / 'previous'
    restore_failed = False
    try:
        previous.mkdir()
        shutil.copyfile(summary_path, stage / SUMMARY)
        for name, rows in tables.items():
            write_csv(stage / name, rows)
        for name in names:
            target = output_dir / name
            if target.exists():
                shutil.copyfile(target, previous / name)

        installed = []
        try:
            for name in names:
                (stage / name).replace(output_dir / name)
                installed.append(name)
        except OSError:
            try:
                for name in reversed(installed):
                    backup = previous / name
                    if backup.exists():
                        backup.replace(output_dir / name)
                    else:
                        (output_dir / name).unlink()
            except OSError as error:
                restore_failed = True
                raise OSError(f'Could not restore all previous outputs. Backups are in {previous}.') from error
            raise
    finally:
        if not restore_failed:
            for name in names:
                (stage / name).unlink(missing_ok=True)
                (previous / name).unlink(missing_ok=True)
            if previous.exists():
                previous.rmdir()
            stage.rmdir()


def main():
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument('--project-root', type=Path, default=Path(__file__).resolve().parent,
                        help='Folder containing the input CSVs. Defaults to the script folder.')
    parser.add_argument('--output-dir', type=Path, default=Path('analysis_ready'),
                        help='Destination folder. Relative paths are resolved from the project root.')
    parser.add_argument('--verify-images', action='store_true', help='Check the indexed image files on disk.')
    args = parser.parse_args()
    project = args.project_root.resolve()
    output = (project / args.output_dir).resolve()

    try:
        summary = project / 'processed' / SUMMARY
        observations = read_csv(project / 'processed' / 'camera_observations_clean.csv')
        hourly = index_unique(read_csv(summary), hour_key, SUMMARY)
        cameras = index_unique(read_csv(project / 'cctv_info.csv'), lambda row: row['camera_id'], 'cctv_info.csv')
        road_path = project / 'data/processed/road_complexity_by_camera.csv'
        roads = index_unique(read_csv(road_path), lambda row: row['camera_id'], road_path.name)
        if not {camera for camera, _ in hourly}.issubset(cameras):
            raise ValueError('The hourly summary contains cameras missing from cctv_info.csv.')
        frames, capture_start, capture_end = build_frame_index(project, observations, hourly, args.verify_images)
        profiles, score = build_profiles(sorted(cameras, key=int), hourly)
        matches = read_csv(project / 'data/processed/event_camera_matches.csv')
        event_rows, weekly_density = build_hourly_events(hourly, cameras, matches, capture_start, capture_end)
        dimensions = build_dimension(cameras, roads, profiles, weekly_density)
        archives = sorted((project / 'data/raw').glob('longdo_event_history_*.csv'))
        if not archives:
            raise FileNotFoundError('Expected a Longdo history CSV in data/raw for the accident-watch score.')
        accident_watch = build_accident_watch(cameras, roads, hourly, matches, event_rows, archives, capture_start, capture_end)
        publish(output, summary, {
            FRAME_INDEX: frames, DIMENSION: dimensions, HOURLY_EVENTS: event_rows, ACCIDENT_WATCH: accident_watch,
        })
    except (OSError, KeyError, ValueError) as error:
        parser.exit(1, f'Error: {error}\n')

    print(f'Wrote five CSVs to {output}')
    for name, size in ((SUMMARY, len(hourly)), (FRAME_INDEX, len(frames)),
                       (DIMENSION, len(dimensions)), (HOURLY_EVENTS, len(event_rows)), (ACCIDENT_WATCH, len(accident_watch))):
        print(f'  {name}: {size:,} rows')
    if score is not None:
        print(f'Traffic profile silhouette score: {score:.3f}')


if __name__ == '__main__':
    main()
