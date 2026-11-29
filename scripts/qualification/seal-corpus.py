#!/usr/bin/env python3
"""Read-only, stdlib-only R2 corpus preservation. Never deletes local/remote data.

A partial manifest is a resumable inventory, not a qualified sealed day. The
service clock is GTFS noon-minus-12h (elapsed seconds), including DST/29:xx.
All remote requests are GET; cf auth whoami only refreshes the local OAuth.
"""
import argparse
import concurrent.futures
import csv
import datetime as dt
import fcntl
import hashlib
import io
import json
import math
import os
from pathlib import Path
import struct
import subprocess
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import zipfile
from zoneinfo import ZoneInfo

TZ = ZoneInfo('Europe/Zagreb')
UTC = dt.timezone.utc
ACCOUNT = '8c662765d8a5778fee4feb508fc6832c'
BUCKET = 'vidikovac-feed'
FRESH_SECONDS = 30
MIN_COVERAGE = .95
MIN_JOINS = .98
MAX_INCOMPLETE_SHARE = .01


def sha(data):
    return hashlib.sha256(data).hexdigest()


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(mode='w', encoding='utf-8', dir=path.parent, delete=False) as output:
        tmp = Path(output.name)
        try:
            output.write(json.dumps(value, indent=2, ensure_ascii=False) + '\n')
            output.close()
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)


def iso(sec):
    return dt.datetime.fromtimestamp(sec, UTC).isoformat()


def service_anchor(day):
    return dt.datetime.combine(day, dt.time(12), TZ).timestamp() - 12 * 3600


def timetable(archive, day):
    with zipfile.ZipFile(archive) as z:
        def rows(name):
            if name not in z.namelist():
                return []
            return csv.DictReader(io.TextIOWrapper(z.open(name), encoding='utf-8-sig'))
        compact = day.strftime('%Y%m%d')
        weekday = ('monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday')[day.weekday()]
        active = {r['service_id'] for r in rows('calendar.txt')
                  if r['start_date'] <= compact <= r['end_date'] and r[weekday] == '1'}
        for r in rows('calendar_dates.txt'):
            if r['date'] == compact:
                if r['exception_type'] == '1':
                    active.add(r['service_id'])
                elif r['exception_type'] == '2':
                    active.discard(r['service_id'])
        trams = {r['route_id'] for r in rows('routes.txt') if r['route_type'] == '0'}
        trips = {r['trip_id']: r for r in rows('trips.txt')
                 if r['service_id'] in active and r['route_id'] in trams}
        first, last = None, None
        for r in rows('stop_times.txt'):
            if r['trip_id'] not in trips:
                continue
            for field in ('arrival_time', 'departure_time'):
                if not r[field]:
                    continue
                h, m, s = map(int, r[field].split(':'))
                seconds = h * 3600 + m * 60 + s
                first = seconds if first is None else min(first, seconds)
                last = seconds if last is None else max(last, seconds)
        if first is None or last <= first:
            raise ValueError('no-tram-service-window')
        info = next(iter(rows('feed_info.txt')))
        anchor = service_anchor(day)
        start, end = anchor + first, anchor + last
        window = {'timezone': 'Europe/Zagreb', 'basis': 'all active tram trips: earliest arrival/departure through latest arrival/departure; GTFS noon minus 12 elapsed hours',
                  'gtfsStartSeconds': first, 'gtfsEndSeconds': last,
                  'start': iso(start), 'end': iso(end),
                  'localStart': dt.datetime.fromtimestamp(start, TZ).isoformat(),
                  'localEnd': dt.datetime.fromtimestamp(end, TZ).isoformat(),
                  'durationSeconds': end - start, 'activeTramTrips': len(trips)}
        return window, trips, trams, info['feed_version']


# Minimal strict GTFS-RT wire reader; unknown fields are safely skipped. These
# are protobuf field numbers, not guesses based on byte layout or trip names.
def wire(data):
    at = 0
    def varint():
        nonlocal at
        n = 0
        for shift in range(0, 70, 7):
            if at >= len(data):
                raise ValueError('truncated-protobuf-varint')
            b = data[at]; at += 1; n |= (b & 127) << shift
            if b < 128:
                return n
        raise ValueError('oversized-protobuf-varint')
    while at < len(data):
        tag = varint(); field, kind = tag >> 3, tag & 7
        if not field:
            raise ValueError('invalid-protobuf-field')
        if kind == 0:
            yield field, varint()
        elif kind in (1, 2, 5):
            size = varint() if kind == 2 else (8 if kind == 1 else 4)
            end = at + size
            if end > len(data):
                raise ValueError('truncated-protobuf-field')
            yield field, data[at:end]
            at = end
        else:
            raise ValueError('unsupported-protobuf-wire-type')


def decode_raw(data):
    header, vehicles = None, []
    for field, body in wire(data):
        if field == 1:
            header = dict(wire(body)).get(3)
        if field != 2:
            continue
        entity = dict(wire(body))
        if 4 not in entity:
            continue
        v = dict(wire(entity[4])); trip = dict(wire(v.get(1, b'')))
        position = dict(wire(v.get(2, b''))); descriptor = dict(wire(v.get(8, b'')))
        if 1 not in position or 2 not in position:
            continue
        vehicles.append({'id': descriptor.get(1, entity.get(1, b'')).decode(),
                         'trip': trip.get(1, b'').decode(), 'route': trip.get(5, b'').decode(),
                         'serviceDate': trip.get(3, b'').decode(), 'at': v.get(5),
                         'lat': struct.unpack('<f', position[1])[0], 'lon': struct.unpack('<f', position[2])[0]})
    return header, vehicles


def in_depot(lon, lat):
    # Same physical boxes/margins as shared/motion/depots.ts (also frozen).
    for a, b, c, d, margin in [(45.81971, 16.03815, 45.82114, 16.04175, 60),
                               (45.79587, 15.93776, 45.79649, 15.93944, 25)]:
        dx = max(b - lon, 0, lon - d) * 111320 * math.cos(math.radians(lat))
        dy = max(a - lat, 0, lat - c) * 111320
        if math.hypot(dx, dy) <= margin:
            return True
    return False


class API:
    def __init__(self, account, auth, interval=0.4):
        self.base = f'https://api.cloudflare.com/client/v4/accounts/{account}/r2/buckets/{BUCKET}/'
        self.auth, self.interval = auth, interval
        self.lock, self.auth_lock = threading.Lock(), threading.Lock()
        self.next_at = 0.0

    def get(self, path):
        for attempt in range(9):
            with self.lock:
                now = time.monotonic(); delay = max(0, self.next_at - now)
                self.next_at = max(now, self.next_at) + self.interval
            if delay:
                time.sleep(delay)
            token = json.loads(self.auth.read_text())['oauth_token']
            request = urllib.request.Request(self.base + path, method='GET', headers={'Authorization': 'Bearer ' + token})
            try:
                with urllib.request.urlopen(request, timeout=45) as response:
                    return response.read()
            except urllib.error.HTTPError as error:
                if error.code == 404:
                    return None
                if error.code == 401:
                    with self.auth_lock:
                        subprocess.run(['cf', 'auth', 'whoami'], stdout=subprocess.DEVNULL,
                                       stderr=subprocess.DEVNULL, check=True, timeout=45)
                    continue
                if error.code not in (429, 500, 502, 503, 504):
                    raise RuntimeError(f'R2 GET HTTP {error.code}') from None
                retry = error.headers.get('Retry-After', '')
                time.sleep(max(min(60, 2 ** attempt), float(retry) if retry.isdigit() else 0))
            except (TimeoutError, OSError):
                time.sleep(min(30, 2 ** attempt))
        raise RuntimeError('R2 GET retry budget exhausted')

    def listing(self, prefix):
        after, seen = '', set()
        while True:
            params = {'prefix': prefix, 'per_page': 1000}
            if after:
                params['start_after'] = after
            response = json.loads(self.get('objects?' + urllib.parse.urlencode(params)))
            if response.get('success') is False:
                raise RuntimeError('R2 listing failed')
            batch = response.get('result', [])
            if isinstance(batch, dict):
                batch = batch.get('objects', [])
            for row in batch:
                if row['key'] not in seen:
                    yield row; seen.add(row['key'])
            if not batch or (len(batch) < 1000 and not response.get('result_info', {}).get('is_truncated', False)):
                break
            next_after = max(r['key'] for r in batch)
            if next_after <= after:
                raise RuntimeError('R2 listing stalled')
            after = next_after


def union_length(intervals):
    end, total = -math.inf, 0
    for a, b in sorted(intervals):
        total += max(0, b - max(a, end)); end = max(end, b)
    return total


def checked_file(root, relative):
    path = (root / relative).resolve()
    if not path.is_relative_to(root.resolve()):
        raise ValueError('unsafe-object-key')
    return path


def assess_evidence(root, day, objects, by_key, release_id, start, end, cutoff, active_trips, tram_routes, trip_ids):
    intervals, receipts, accepted, frames = [], [], [], []
    eligible, joined, routes, excluded = 0, 0, {}, {}
    issues = []
    def exclude(reason):
        excluded[reason] = excluded.get(reason, 0) + 1
    for key, item in by_key.items():
        if '/capture/' not in key or not key.endswith('.json') or key.endswith('.processing.json'):
            continue
        receipt = json.loads((root / item['file']).read_text())
        received = receipt.get('receivedAtMs')
        if received is None or not start <= received / 1000 <= min(end, cutoff):
            continue
        at = received / 1000; receipts.append(at)
        raw_key = receipt.get('rawKey'); raw = by_key.get(raw_key)
        processing_item = by_key.get(key[:-5] + '.processing.json')
        processing = json.loads((root / processing_item['file']).read_text()) if processing_item else None
        if not raw:
            if raw_key:
                issues.append('missing-raw:' + key)
            continue
        if raw['sha256'] != receipt.get('rawSha256') or raw['bytes'] != receipt.get('rawBytes'):
            raise ValueError('acquisition-sha256-mismatch:' + key)
        if not processing:
            issues.append('missing-processing:' + key); continue
        # Preserve error responses and rejected payloads without interpreting
        # them as fresh evidence or failing a whole seal on invalid protobuf.
        if processing.get('accepted') is not True:
            continue
        header, vehicles = decode_raw((root / raw['file']).read_bytes())
        if processing.get('headerSec') != header:
            issues.append('processing-header-mismatch:' + key); continue
        fresh = header is not None and 0 <= at - header <= FRESH_SECONDS
        frames.append({'receiptKey': key, 'rawKey': raw_key, 'processingKey': processing_item['key'],
                       'receivedAtMs': received, 'headerSec': header, 'accepted': True, 'fresh': fresh,
                       'releaseId': release_id, 'recordedArtifactFeedVersion': receipt.get('artifactFeedVersion')})
        if not fresh:
            continue
        accepted.append(at); intervals.append((max(start, at), min(end, cutoff, header + FRESH_SECONDS)))
        unique = {}
        for v in vehicles:
            if not v['id'] or v['at'] is None or not all(math.isfinite(v[k]) for k in ('lon', 'lat')):
                exclude('invalid'); continue
            if v['at'] > at or at - v['at'] > 180:
                exclude('future-or-stale'); continue
            old_v = unique.get(v['id'])
            if not old_v or v['at'] > old_v['at']:
                unique[v['id']] = v
        for v in unique.values():
            if v['route'] not in tram_routes:
                exclude('not-tram-or-unknown-route'); continue
            if not v['trip'] or in_depot(v['lon'], v['lat']):
                exclude('no-trip-or-depot'); continue
            if v['serviceDate'] and v['serviceDate'] != day.strftime('%Y%m%d'):
                exclude('other-service-day'); continue
            # Unknown trips remain denominator failures; they cannot disappear
            # merely because the pinned release does not know them.
            match = v['trip'] in trip_ids and active_trips.get(v['trip'], {}).get('route_id') == v['route']
            eligible += 1; joined += int(match)
            cell = routes.setdefault(v['route'], {'eligible': 0, 'joined': 0})
            cell['eligible'] += 1; cell['joined'] += int(match)
    receipts.sort(); accepted.sort(); frames.sort(key=lambda r: (r['receivedAtMs'], r['receiptKey']))
    boundaries = [start] + accepted + [end]
    gaps = [{'from': iso(a), 'to': iso(b), 'seconds': b - a} for a, b in zip(boundaries, boundaries[1:]) if b - a > 30]
    coverage = union_length(intervals) / (end - start)
    joins = joined / eligible if eligible else None
    reasons = []
    if cutoff < end + 120:
        reasons.append('partial-service-day')
    if coverage < MIN_COVERAGE:
        reasons.append('fresh-feed-coverage-below-0.95')
    if joins is None or joins < MIN_JOINS:
        reasons.append('trip-join-fraction-below-0.98')
    # D12 uses captured receipts as its denominator. An incomplete copy of
    # the listed inventory can be missing receipts themselves.
    if any(r['status'] != 'preserved' for r in objects):
        reasons.append('objects-expired-before-copy')
    share = len(issues) / len(receipts) if receipts else None
    if issues and (share > MAX_INCOMPLETE_SHARE or coverage < MIN_COVERAGE):
        reasons.append('incomplete-receipt-evidence')
    receipt_fields = {'firstReceiptTime': iso(receipts[0]) if receipts else None,
                      'lastReceiptTime': iso(receipts[-1]) if receipts else None,
                      'receiptCount': len(receipts), 'acceptedFreshFrames': len(accepted),
                      'gapsOver30Seconds': gaps, 'frames': frames}
    qualification = {
        'freshFeedCoverage': coverage,
        'coverageDefinition': 'union of [receipt, header+30s], clipped to the FULL declared service window; accepted frames with complete evidence only, future headers excluded',
        'tripJoinFraction': joins, 'joins': {'eligible': eligible, 'joined': joined, 'routes': routes, 'excluded': excluded},
        'thresholds': {'freshFeedCoverage': MIN_COVERAGE, 'tripJoinFraction': MIN_JOINS,
                       'maxIncompleteFrameShare': MAX_INCOMPLETE_SHARE},
        'qualified': not reasons, 'reasons': reasons, 'evidenceIssues': issues,
        'incompleteFrames': {'count': len(issues), 'share': share},
    }
    return receipt_fields, qualification


def read_trip_ids(path):
    index = json.loads(path.read_text())
    trip_ids, previous = set(), ''
    for common, suffix in zip(index['trips']['idCommon'], index['trips']['idSuffix'], strict=True):
        previous = previous[:common] + suffix; trip_ids.add(previous)
    return trip_ids


def verify_inventory(root, day, old):
    preserved = [item for item in old['objects'] if item['status'] == 'preserved']
    listing = ''.join(f"{item['sha256']}  {item['key']}\n" for item in preserved)
    if (old['serviceDate'] != str(day) or len(preserved) != old['objectCount'] or
            len({item['key'] for item in old['objects']}) != len(old['objects']) or
            sum(item['bytes'] for item in preserved) != old['bytes'] or
            sha(listing.encode()) != old['sha256ListDigest']):
        raise ValueError('manifest-inventory-verification-failed')
    for item in [*preserved, *old['releaseArtifacts']]:
        data = checked_file(root, item['file']).read_bytes()
        if len(data) != item['bytes'] or sha(data) != item['sha256']:
            raise ValueError('local-object-verification-failed:' + item['file'])
    return {item['key']: item for item in preserved}


def requalify_locked(day, root):
    path = root / 'manifest.json'
    if not path.exists():
        raise ValueError('requalify-requires-complete-seal')
    old = json.loads(path.read_bytes())
    if old.get('schema') != 1 or old.get('complete') is not True:
        raise ValueError('requalify-requires-complete-seal')
    by_key = verify_inventory(root, day, old)
    artifacts = {item['file']: item for item in old['releaseArtifacts']}
    archive, trips = 'release/source.zip', 'release/zet-trips.json'
    if artifacts[archive]['sha256'] != old['sourceZipSha256']:
        raise ValueError('sealed-archive-sha256-mismatch')
    window, active_trips, tram_routes, version = timetable(root / archive, day)
    if window != old['serviceWindow'] or version != old['feedVersion']:
        raise ValueError('sealed-service-window-or-feed-mismatch')
    start, end = (dt.datetime.fromisoformat(window[k]).timestamp() for k in ('start', 'end'))
    cutoff = dt.datetime.fromisoformat(old['sealedAt']).timestamp()
    _, qualification = assess_evidence(root, day, old['objects'], by_key, old['releaseId'],
                                       start, end, cutoff, active_trips, tram_routes, read_trip_ids(root / artifacts[trips]['file']))
    new = {**old, **qualification}
    if new != old:
        # Keep the exact original bytes. Link before replacing the current manifest
        # so an interruption cannot lose the last version of either file.
        backup = root / 'manifest.v1.json'
        try:
            os.link(path, backup)
        except FileExistsError:
            pass  # Already backed up by a previous requalification.
        atomic_json(path, new)
    print_qualification(new)
    return new


def print_qualification(manifest):
    keys = ['serviceDate', 'objectCount', 'bytes', 'receiptCount', 'acceptedFreshFrames', 'freshFeedCoverage',
            'tripJoinFraction', 'incompleteFrames', 'qualified', 'reasons']
    print(json.dumps({k: manifest[k] for k in keys}), flush=True)


def seal(args, day):
    root = args.output / day.isoformat()
    if args.requalify:
        if not (root / 'manifest.json').is_file():
            raise ValueError('requalify-requires-complete-seal')
    else:
        root.mkdir(parents=True, exist_ok=True)
    with (root / '.seal.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        if args.requalify:
            return requalify_locked(day, root)
        return seal_locked(args, day, root)


def seal_locked(args, day, root):
    manifest_path, index_path = root / 'manifest.json', root / 'index.json'
    old = json.loads(manifest_path.read_text()) if manifest_path.exists() else {}
    if args.offline or old.get('complete'):
        if not old:
            raise ValueError('offline-requires-existing-manifest')
        verify_inventory(root, day, old)
        print(day, 'reverified immutable inventory of', old['objectCount'], 'objects', flush=True)
        return old
    # A rerun pins the original archive/release, never silently takes today's.
    pin = root / 'release'; pin.mkdir(exist_ok=True)
    def pin_copy(name):
        dest = pin / name
        if not dest.exists():
            src = args.release_dir / name
            if not src.exists():
                src = args.release_dir / 'artefacts' / name
            if not src.exists():
                raise ValueError('missing-release-artifact:' + name)
            tmp = dest.with_name(dest.name + '.partial')
            tmp.write_bytes(src.read_bytes()); tmp.replace(dest)

    names = ['transit-release.json', 'zet-network.json', 'zet-trips.json', 'zet-expect.json']
    for name in names + ['stop-dwell-overrides.json']:
        pin_copy(name)
    release = json.loads((pin / names[0]).read_text())
    assets = [('networkSha256', names[1]), ('tripsSha256', names[2]), ('expectSha256', names[3])]
    for field, name in [('crossingsSha256', 'zet-crossings.json'), ('observationTimetableSha256', 'zet-observation-timetable.json')]:
        if field in release['motion']:
            pin_copy(name)
            names.append(name)
            assets.append((field, name))
    archive = pin / 'source.zip'
    if not archive.exists():
        tmp = archive.with_name('source.zip.partial')
        tmp.write_bytes(args.gtfs.read_bytes()); tmp.replace(archive)
    if sha(archive.read_bytes()) != release['sourceZipSha256']:
        raise ValueError('archive-release-sha256-mismatch')
    for field, name in assets:
        if sha((pin / name).read_bytes()) != release['motion'][field]:
            raise ValueError('release-artifact-sha256-mismatch:' + name)
    window, active_trips, tram_routes, version = timetable(archive, day)
    if version != release['feedVersion'] or not release['calendar']['start'] <= day.isoformat() <= release['calendar']['end']:
        raise ValueError('release-invalid-for-service-day')
    trip_ids = read_trip_ids(pin / 'zet-trips.json')
    start, end = (dt.datetime.fromisoformat(window[k]).timestamp() for k in ('start', 'end'))
    index = json.loads(index_path.read_text()) if index_path.exists() else None
    if args.wait_for_service_end and time.time() < end + 120:
        print('Waiting for service window and receipt grace to end at', iso(end + 120), flush=True)
        while time.time() < end + 120:
            time.sleep(min(30, end + 120 - time.time()))
    cutoff = time.time()
    previous_objects = {r['key']: r for r in old.get('objects', [])}
    # The journal preserves verification evidence even if the first run was
    # interrupted before it could write its manifest.
    journal_path = root / 'copy-journal.ndjson'
    if journal_path.exists():
        for line in journal_path.read_text().splitlines():
            try:
                item = json.loads(line)
            except json.JSONDecodeError:
                continue  # an interrupted trailing write, never accepted as evidence
            if item.get('status') == 'preserved':
                previous_objects.setdefault(item['key'], item)
    api = API(args.account, args.auth, args.interval)
    rows = {r['key']: r for r in old.get('objects', [])}
    if index:
        for item in index['objects']:
            rows.setdefault(item['key'], item)
    utc_day = dt.datetime.fromtimestamp(start - 120, UTC).date()
    through = dt.datetime.fromtimestamp(min(end + 120, cutoff), UTC).date()
    while utc_day <= through:
        for prefix in [f'zet-rt/capture/{utc_day:%Y/%m/%d}/', f'zet-rt/{utc_day:%Y/%m/%d}/']:
            for row in api.listing(prefix):
                name = row['key'].rsplit('/', 1)[-1]
                stamp = int(name.split('-')[0]) / 1000 if '/capture/' in prefix else int(name.split('-')[-1].split('.')[0])
                if start - 120 <= stamp <= min(end + 120, cutoff):
                    rows[row['key']] = row
        utc_day += dt.timedelta(days=1)
    atomic_json(index_path, {'listedAt': iso(cutoff), 'objects': list(rows.values())})
    print(day, 'indexed', len(rows), 'objects', flush=True)
    def copy(row):
        key = row['key']; dest = checked_file(root / 'objects', key)
        previous = previous_objects.get(key)
        source = args.reuse / 'recordings' / key.removeprefix('zet-rt/') if args.reuse else None
        body = dest.read_bytes() if dest.exists() else source.read_bytes() if source and source.exists() else None
        expected_size = row.get('size', row.get('bytes'))
        if body is not None and (len(body) != expected_size or (previous and previous.get('sha256') and sha(body) != previous['sha256'])):
            raise ValueError('local-object-verification-failed:' + key)
        if body is None:
            body = api.get('objects/' + urllib.parse.quote(key, safe='/'))
        if body is None:
            return {'key': key, 'status': 'expired-before-copy', 'size': expected_size}
        if len(body) != expected_size:
            raise ValueError('remote-object-size-mismatch:' + key)
        etag = row.get('etag', '').strip('"')
        if len(etag) == 32 and hashlib.md5(body).hexdigest() != etag:
            raise ValueError('remote-object-etag-mismatch:' + key)
        if not dest.exists():
            dest.parent.mkdir(parents=True, exist_ok=True)
            tmp = dest.with_name(dest.name + '.partial'); tmp.write_bytes(body); tmp.replace(dest)
        digest = sha(body)
        if sha(dest.read_bytes()) != digest:
            raise ValueError('written-sha256-mismatch:' + key)
        return {'key': key, 'file': str(dest.relative_to(root)), 'bytes': len(body), 'sha256': digest,
                'etag': etag, 'status': 'preserved'}
    objects = []
    with concurrent.futures.ThreadPoolExecutor(max_workers=4) as pool, (root / 'copy-journal.ndjson').open('a', buffering=1) as journal:
        for n, item in enumerate(pool.map(copy, sorted(rows.values(), key=lambda r: r['key'])), 1):
            objects.append(item)
            if item != previous_objects.get(item['key']):
                journal.write(json.dumps(item) + '\n')
            if n % 250 == 0:
                print(day, 'verified', n, '/', len(rows), flush=True)
    by_key = {r['key']: r for r in objects if r['status'] == 'preserved'}
    receipt_fields, qualification = assess_evidence(
        root, day, objects, by_key, release['releaseId'], start, end, cutoff, active_trips, tram_routes, trip_ids)
    hashes = ''.join(f"{r['sha256']}  {r['key']}\n" for r in objects if r['status'] == 'preserved')
    artifacts = [{'file': 'release/' + p.name, 'bytes': p.stat().st_size, 'sha256': sha(p.read_bytes())}
                 for p in sorted(pin / name for name in [*names, 'source.zip', 'stop-dwell-overrides.json'])]
    manifest = {'schema': 1, 'serviceDate': str(day), 'sealedAt': iso(cutoff), 'complete': cutoff >= end + 120,
                'bucket': BUCKET, 'releaseId': release['releaseId'], 'feedVersion': version,
                'sourceZipSha256': release['sourceZipSha256'], 'releaseArtifacts': artifacts,
                'serviceWindow': window, 'objectCount': len(by_key), 'bytes': sum(r['bytes'] for r in by_key.values()),
                'sha256ListDigest': sha(hashes.encode()), 'objects': objects,
                **receipt_fields, **qualification}
    # Preserve each inventory revision; only the latest pointer is replaced.
    revision = root / 'manifests' / (sha(json.dumps(manifest, sort_keys=True).encode()) + '.json')
    atomic_json(revision, manifest); atomic_json(root / 'manifest.json', manifest)
    print_qualification(manifest)
    return manifest


def main():
    p = argparse.ArgumentParser(description=__doc__)
    dates = p.add_mutually_exclusive_group(required=True)
    dates.add_argument('--date', type=dt.date.fromisoformat)
    dates.add_argument('--previous-service-day', action='store_true')
    dates.add_argument('--backfill', nargs=2, type=dt.date.fromisoformat, metavar=('FROM', 'TO'))
    dates.add_argument('--requalify', type=dt.date.fromisoformat, metavar='DATE',
                       help='recompute qualification for a complete seal using only verified local objects')
    p.add_argument('--output', type=Path, required=True)
    p.add_argument('--gtfs', type=Path)
    p.add_argument('--release-dir', type=Path)
    p.add_argument('--account', default=ACCOUNT)
    p.add_argument('--auth', type=Path, default=Path.home() / '.config/cloudflare/config/default.json')
    p.add_argument('--reuse', type=Path, help='optional preserve_r2.py destination for locally preserved legacy bytes')
    p.add_argument('--interval', type=float, default=.4, help='minimum seconds between account requests')
    p.add_argument('--offline', action='store_true', help='reverify existing manifest without remote reads')
    p.add_argument('--wait-for-service-end', action='store_true', help='timer: wait through timetable overnight service + 120s metadata grace')
    args = p.parse_args()
    if not (args.requalify or args.offline) and not (args.gtfs and args.release_dir):
        p.error('--gtfs and --release-dir are required when sealing')
    if args.interval < .36:
        p.error('interval must be >=0.36s')
    day = args.requalify or args.date
    first, last = args.backfill or (day, day)
    if args.previous_service_day:
        first = last = dt.datetime.now(TZ).date() - dt.timedelta(days=1)
    if first > last:
        p.error('backfill FROM is after TO')
    while first <= last:
        seal(args, first); first += dt.timedelta(days=1)


if __name__ == '__main__':
    main()
