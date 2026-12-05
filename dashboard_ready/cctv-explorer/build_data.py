"""Build the Explorer's catalog, per-camera/day bundles, and offline road map."""

import csv
import json
import math
import re
import xml.etree.ElementTree as ET
from collections import defaultdict
from datetime import datetime, timedelta, timezone
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw
from sklearn.decomposition import PCA


APP = Path(__file__).resolve().parent
PROJECT = APP.parent
INPUT = PROJECT / 'analysis_ready'
BANGKOK = timezone(timedelta(hours=7))


def read(name, directory=INPUT):
    with (directory / name).open(encoding='utf-8-sig', newline='') as file:
        reader = csv.DictReader(file)
        reader.fieldnames = [field.lstrip('\ufeff') for field in reader.fieldnames]
        return list(reader)


def number(value, precision=4):
    return round(float(value), precision) if value else None


def hour(timestamp):
    return timestamp[:13].replace(' ', 'T')


def bangkok_time(timestamp):
    value = datetime.fromisoformat(timestamp)
    return value.astimezone(BANGKOK) if value.tzinfo else value.replace(tzinfo=BANGKOK)


def write_asset(name, assignment, data):
    payload = json.dumps(data, ensure_ascii=False, separators=(',', ':'), allow_nan=False)
    path = APP / 'dist' / name
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(f'{assignment} = {payload};\n', encoding='utf-8')


def write_bundle(kind, key, data):
    name = f'{kind}/{key}'
    write_asset(f'data/{name}.js', f'window.CCTV_CONTENT[{json.dumps(name)}]', data)


def camera_data():
    rows = read('camera_dimension.csv')
    return [{
        'id': row['camera_id'],
        'name': row['location_en'] if row['location_en'] not in ('', 'connect BMAcctv') else row['location'],
        'location': row['location'],
        'lat': float(row['latitude']), 'lon': float(row['longitude']),
        'intersections': int(row['intersection_count']), 'density': number(row['intersection_density_per_km2']),
        'deadEnds': number(row['dead_end_ratio']), 'length': number(row['road_length_km']),
        'classes': int(row['road_class_count']), 'radius': int(row['buffer_m']),
        'cluster': row['traffic_cluster_id'], 'peak': row['traffic_cluster_peak_hour_bangkok'],
        'profile': [number(row[f'typical_vehicles_per_frame_{h:02d}h']) for h in range(6, 21)],
        'studyKde': number(row['study_event_start_kde_per_km2_500m'], 6),
    } for row in rows]


def cluster_projection(cameras):
    """Project the stored traffic profiles while preserving the assigned labels."""
    members = []
    profiles = []
    for camera in cameras:
        if not camera['cluster'] or any(value is None for value in camera['profile']):
            continue
        profile = np.array(camera['profile'])
        spread = profile.std()
        if spread > 0:
            members.append(camera)
            profiles.append((profile - profile.mean()) / spread)
    if len(profiles) < 2 or np.allclose(profiles, profiles[0]):
        return {'points': {}, 'centers': {}, 'variance': []}

    model = PCA(n_components=2)
    projected = model.fit_transform(profiles)
    group_positions = defaultdict(list)
    points = {}
    for camera, point in zip(members, projected):
        points[camera['id']] = point.round(4).tolist()
        group_positions[camera['cluster']].append(point)
    return {
        'points': points,
        'centers': {cluster: np.mean(points_in_group, axis=0).round(4).tolist()
                    for cluster, points_in_group in group_positions.items()},
        'variance': (model.explained_variance_ratio_ * 100).round(1).tolist(),
    }


def traffic_data():
    return [[
        row['camera_id'], hour(row['hour_bangkok']), int(row['total_images']), int(float(row['usable_images'] or 0)),
        number(row['mean_vehicle_count']), number(row['median_vehicle_count']), number(row['relative_congestion_score']),
        int(row['flagged_images']),
        *[number(row[f'mean_{vehicle}_count']) for vehicle in ('car', 'motorcycle', 'bus', 'truck')],
    ] for row in read('camera_hourly_summary.csv')]


def events_data():
    records = read('camera_hourly_events.csv')
    type_names = {}
    for row in records:
        codes = row['active_event_type_codes'].split('|')
        english = row.get('active_event_type_names_en', '').split('|')
        thai = row.get('active_event_type_names_th', '').split('|')
        for code, en, th in zip(codes, english, thai):
            if code and en:
                if type_names.setdefault(code, [en, th]) != [en, th]:
                    raise ValueError(f'Inconsistent label for event type {code}')
    rows = [[
        row['camera_id'], hour(row['hour_bangkok']), int(row['active_event_count']), int(row['new_event_count']),
        row['active_event_ids'].split('|') if row['active_event_ids'] else [],
        row['new_event_ids'].split('|') if row['new_event_ids'] else [], row['active_event_type_codes'],
        float(row['new_event_kde_per_km2_500m']),
    ] for row in records]
    return rows, type_names


def accident_watch_data(cameras):
    records = read('camera_accident_watch_score.csv')
    camera_ids = {camera['id'] for camera in cameras}
    scores = {}
    for row in records:
        camera = row['camera_id']
        if camera in scores or camera not in camera_ids:
            raise ValueError(f'Invalid camera in the accident-watch dataset: {camera}')
        scores[camera] = {
            'score': number(row['accident_watch_score_0_100'], 2),
            'band': row['priority_band'],
            'top': row['top_factor'],
            'coverage': number(row['factor_weight_coverage_pct']),
            'crashes': number(row['historical_crash_count']),
            'vehicles': number(row['mean_daily_vehicles_per_usable_frame']),
            'cars': number(row['mean_cars_per_usable_frame']),
            'trucks': number(row['mean_trucks_per_usable_frame']),
            'truckShare': number(row['truck_share']),
            'usableFrames': int(row['usable_frames']),
            'intersectionDensity': number(row['intersection_density_per_km2']),
            'roadDensity': number(row['road_length_density_km_per_km2']),
            'roadClassEntropy': number(row['road_class_entropy']),
            'observedHours': int(row['observed_camera_hours']),
            'restrictionHours': int(row['road_restriction_camera_hours']),
            'restrictions': int(row['nearby_road_restriction_event_count']),
            'construction': int(row['nearby_construction_event_count']),
            'roadRadius': number(row['road_feature_radius_m']),
            'factors': {factor: {
                'score': number(row[f'{factor}_score_0_100']),
                'points': number(row[f'{factor}_contribution_points']),
                'weight': number(row[f'{factor}_effective_weight_pct']),
            } for factor in ('crash_history', 'traffic', 'road_layout', 'road_restriction')},
        }
    if set(scores) != camera_ids:
        raise ValueError('The accident-watch dataset does not cover all cameras.')
    return {
        'studyStart': records[0]['study_capture_start_bangkok'][:10],
        'studyEnd': records[0]['study_capture_end_bangkok'][:10],
        'historyDays': int(records[0]['history_lookback_days']),
        'reportRadius': int(records[0]['report_radius_m']),
        'scores': scores,
    }


def incident_starts(first_capture, last_capture):
    """Keep one source location per event for the hourly KDE surface."""
    seen = set()
    locations = defaultdict(lambda: defaultdict(list))
    for row in read('event_camera_matches.csv', PROJECT / 'data/processed'):
        start = bangkok_time(row['event_start_bangkok'])
        event_id = row['matched_event_id']
        if event_id not in seen and first_capture <= start <= last_capture:
            seen.add(event_id)
            locations[start.date().isoformat()][start.strftime('%H')].append([
                float(row['longitude']), float(row['latitude']),
            ])
    return locations


def frame_data(camera_ids):
    files = defaultdict(lambda: {'prefixes': [], 'groups': defaultdict(list)})
    prefix_ids = defaultdict(dict)
    first_capture = last_capture = None
    for row in read('cctv_frame_index.csv'):
        camera = row['camera_id']
        captured = bangkok_time(row['captured_at_bangkok'])
        first_capture = min(first_capture, captured) if first_capture else captured
        last_capture = max(last_capture, captured) if last_capture else captured
        file = row['image_file']
        key = hour(row['hour_bangkok'])
        path = row['image_relpath']
        if not path.endswith('/' + file):
            raise ValueError(f'Unexpected frame path: {path}')
        parts = re.split(r'(?=20\d{6}_\d{6})', file, maxsplit=1)
        stem, suffix = parts if len(parts) == 2 else ('', file)
        prefix = path[:-len(file)] + stem
        bundle = files[camera]
        if prefix not in prefix_ids[camera]:
            prefix_ids[camera][prefix] = len(bundle['prefixes'])
            bundle['prefixes'].append(prefix)
        bundle['groups'][key].append([
            row['captured_at_bangkok'][14:19], prefix_ids[camera][prefix], suffix, int(row['vehicle_count']),
            row['quality_flags'], int(row['width']), int(row['height']),
        ])
    camera_indices = {camera: index for index, camera in enumerate(camera_ids)}
    coverage = {}
    count = 0
    for camera, bundle in files.items():
        for key, rows in bundle['groups'].items():
            rows.sort()
            if key not in coverage:
                coverage[key] = [0] * len(camera_ids)
            coverage[key][camera_indices[camera]] = len(rows)
            count += len(rows)
        write_bundle('frames', camera, bundle)
    return count, coverage, first_capture, last_capture


def road_map(cameras):
    west, east = min(c['lon'] for c in cameras) - .05, max(c['lon'] for c in cameras) + .05
    south, north = min(c['lat'] for c in cameras) - .045, max(c['lat'] for c in cameras) + .045
    major = {'trunk', 'motorway', 'primary', 'motorway_link', 'trunk_link'}
    medium = {'secondary', 'tertiary', 'primary_link', 'secondary_link', 'tertiary_link'}
    local = {'residential', 'unclassified', 'living_street'}
    classes = {**dict.fromkeys(major, 2), **dict.fromkeys(medium, 1), **dict.fromkeys(local, 0)}
    width = 2200
    height = round(width * (north - south) / ((east - west) * math.cos(math.radians((south + north) / 2))))
    image = Image.new('RGB', (width, height), '#102333')
    drawing = ImageDraw.Draw(image)
    paths = [[], [], []]
    seen = set()
    graph = None
    nodes = {}
    for action, element in ET.iterparse(PROJECT / 'data/raw/bangkok_drive.graphml', events=('start', 'end')):
        tag = element.tag.rsplit('}', 1)[-1]
        if tag == 'graph' and action == 'start':
            graph = element
        if action != 'end' or tag not in ('node', 'edge'):
            continue
        values = {child.attrib['key']: child.text for child in element}
        if tag == 'node':
            nodes[element.get('id')] = (float(values['d5']), float(values['d4']))
        else:
            road_types = re.findall(r'[a-z_]+', values.get('d12', ''))
            level = max((classes.get(road_type, -1) for road_type in road_types), default=-1)
            if level > 0 or (level == 0 and float(values.get('d18', 0)) >= 65):
                geometry = values.get('d19')
                points = ([tuple(map(float, coord.split())) for coord in geometry.split('(', 1)[1][:-1].split(',')]
                          if geometry else [nodes[element.get('source')], nodes[element.get('target')]])
                x_values, y_values = zip(*points)
                if min(x_values) <= east and max(x_values) >= west and min(y_values) <= north and max(y_values) >= south:
                    pairs = tuple((round(x * 10000), round(y * 10000)) for x, y in points)
                    key = (level, min(pairs, pairs[::-1]))
                    if key not in seen:
                        seen.add(key)
                        paths[level].append([((x - west) / (east - west) * width,
                                              (north - y) / (north - south) * height) for x, y in points])
        graph.remove(element)
    for paths_in_level, color, thickness in zip(paths, ('#244355', '#365b70', '#628499'), (2, 3, 5)):
        for path in paths_in_level:
            drawing.line(path, fill=color, width=thickness, joint='curve')
    image.save(APP / 'dist' / 'bangkok-roads.webp', 'WEBP', quality=83, method=6)
    return {'west': west, 'east': east, 'south': south, 'north': north}


if __name__ == '__main__':
    cameras = camera_data()
    traffic = traffic_data()
    events, type_names = events_data()
    watch = accident_watch_data(cameras)
    enriched = {r['camera_id']: r for r in read('camera_dimension.csv')}
    for cam in cameras:
        row = enriched[cam['id']]
        score = watch['scores'][cam['id']]
        context = dict(district=row['district'], type=row['landometer_dominant_archetype'],
                       share=number(row['landometer_dominant_share_pct']),
                       group=row['intersection_cluster_id'], score=score['score'])
        cam['roadContext'] = context
        score['roadContext'] = context
    frame_count, frame_coverage, first_capture, last_capture = frame_data([camera['id'] for camera in cameras])
    starts = incident_starts(first_capture, last_capture)
    traffic_days = defaultdict(list)
    event_days = defaultdict(list)
    for row in traffic:
        traffic_days[row[1][:10]].append(row)
    for row in events:
        event_days[row[1][:10]].append(row)
    for day, rows in traffic_days.items():
        write_bundle('traffic', day, rows)
    for day, rows in event_days.items():
        write_bundle('events', day, {'rows': rows, 'starts': starts[day], 'typeNames': type_names})
    write_bundle('watch', 'scores', watch)
    write_asset('data/catalog.js', 'window.CCTV_CATALOG', {
        'cameras': cameras,
        'days': sorted({row[1][:10] for row in traffic}),
        'hours': sorted({row[1][11:] for row in traffic}),
        'trafficCount': len(traffic), 'eventCount': len(events), 'frameCount': frame_count,
        'frameCoverage': frame_coverage,
        'clusterProjection': cluster_projection(cameras),
        'mapBounds': road_map(cameras),
    })
    print(f"Prepared {len(cameras)} cameras, {len(traffic):,} traffic hours, {len(events):,} event hours, "
          f"{frame_count:,} frames, and {len(watch['scores'])} accident-watch scores.")
