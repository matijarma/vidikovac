#!/usr/bin/env python3
"""Read the pinned GTFS for occurrence/pickup metadata; no remote access."""
import csv
import datetime as dt
import importlib.util
import io
import json
from pathlib import Path
import sys
import zipfile

spec = importlib.util.spec_from_file_location('seal', Path(__file__).with_name('seal-corpus.py'))
seal = importlib.util.module_from_spec(spec)
spec.loader.exec_module(seal)
archive, date = sys.argv[1:]
day = dt.date.fromisoformat(date)
window, trips, routes, version = seal.timetable(archive, day)
with zipfile.ZipFile(archive) as z:
    for row in csv.DictReader(io.TextIOWrapper(z.open('stop_times.txt'), encoding='utf-8-sig')):
        trip = trips.get(row['trip_id'])
        if trip is None:
            continue
        trip.setdefault('stops', []).append({'platformId': row['stop_id'], 'sequence': int(row['stop_sequence']),
                                             'pickupAllowed': row.get('pickup_type', '') in ('', '0'),
                                             'arrival': row['arrival_time'], 'departure': row['departure_time']})
for trip in trips.values():
    trip['stops'].sort(key=lambda row: row['sequence'])
print(json.dumps({'serviceDate': date, 'trips': trips, 'feedVersion': version}))
