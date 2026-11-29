"""Offline oracle for the real seal entry point: no credentials/network."""
import argparse
import datetime as dt
import importlib.util
import json
from pathlib import Path
import struct
import subprocess
import sys
import tempfile
import urllib.parse
import zipfile

spec = importlib.util.spec_from_file_location('seal', Path(__file__).parents[2] / 'scripts/qualification/seal-corpus.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)


def varint(n):
    result = bytearray()
    while n > 127:
        result.append((n & 127) | 128); n >>= 7
    return bytes(result + bytes([n]))


def field(n, value):
    return varint(n * 8 + 2) + varint(len(value)) + value


def scalar(n, value):
    return varint(n * 8) + varint(value)


with tempfile.TemporaryDirectory() as temp:
    root = Path(temp); release = root / 'release'; release.mkdir()
    archive = root / 'source.zip'
    files = {
        'feed_info.txt': 'feed_version\n000398\n',
        'routes.txt': 'route_id,route_type\n17,0\n',
        'calendar_dates.txt': 'service_id,date,exception_type\ns,20261127,1\n',
        'trips.txt': 'trip_id,route_id,service_id\nt,17,s\n',
        'stop_times.txt': 'trip_id,arrival_time,departure_time\nt,09:00:00,09:00:00\nt,09:01:00,09:01:00\n'
    }
    with zipfile.ZipFile(archive, 'w') as z:
        for name, body in files.items(): z.writestr(name, body)
    for name in ['zet-network.json', 'zet-expect.json', 'stop-dwell-overrides.json']:
        (release / name).write_text('{}')
    (release / 'zet-trips.json').write_text(json.dumps({'trips': {'idCommon': [0], 'idSuffix': ['t']}}))
    descriptor = {'releaseId': 'fixture', 'feedVersion': '000398', 'sourceZipSha256': m.sha(archive.read_bytes()),
                  'calendar': {'start': '2026-11-27', 'end': '2026-11-28'},
                  'motion': {f + 'Sha256': m.sha((release / ('zet-' + f + '.json')).read_bytes()) for f in ['network', 'trips', 'expect']}}
    (release / 'transit-release.json').write_text(json.dumps(descriptor))
    day = dt.date(2026, 11, 27); start = int(m.service_anchor(day) + 9 * 3600)
    m.time.time = lambda: start + 1000
    data = {}
    def frame(i, offset):
        stamp = start + offset
        base = f'zet-rt/capture/2026/11/27/{stamp * 1000}-{i}-source'
        trip = field(1, b't') + field(3, b'20261127') + field(5, b'17')
        position = bytes([13]) + struct.pack('<f', 45.81) + bytes([21]) + struct.pack('<f', 15.97)
        vehicle = field(1, trip) + field(2, position) + scalar(5, stamp) + field(8, field(1, b'v'))
        raw = field(1, scalar(3, stamp)) + field(2, field(1, b'e') + field(4, vehicle))
        data[base + '.pb'] = raw
        data[base + '.json'] = json.dumps({'receivedAtMs': stamp * 1000, 'rawKey': base + '.pb', 'rawSha256': m.sha(raw), 'rawBytes': len(raw)}).encode()
        data[base + '.processing.json'] = json.dumps({'accepted': True, 'headerSec': stamp}).encode()
        return base
    for i in range(3):
        frame(i + 1, i * 20)
    class FakeAPI:
        gets = 0
        def __init__(self, *args): pass
        def listing(self, prefix):
            return [{'key': k, 'size': len(v)} for k, v in data.items() if k.startswith(prefix)]
        def get(self, path):
            FakeAPI.gets += 1
            return data[urllib.parse.unquote(path.removeprefix('objects/'))]
    m.API = FakeAPI
    args = argparse.Namespace(output=root / 'corpus', release_dir=release, gtfs=archive, requalify=None,
                              wait_for_service_end=False, account='', auth=root / 'unused', interval=.4, reuse=None, offline=False)
    first = m.seal(args, day)
    args.offline = True
    second = m.seal(args, day)
    raw = args.output / str(day) / first['objects'][1]['file']
    raw.write_bytes(b'corrupt')
    corrupt_refused = False
    try:
        m.seal(args, day)
    except ValueError as e:
        corrupt_refused = 'verification-failed' in str(e)
    print('RESULT:' + json.dumps({'qualified': first['qualified'], 'coverage': first['freshFeedCoverage'],
                                 'joins': first['tripJoinFraction'], 'objects': first['objectCount'],
                                 'sameManifest': first == second, 'gets': FakeAPI.gets, 'corruptRefused': corrupt_refused}))

    # Ninety-six no-body receipts (e.g. HTTP 304) count as receipts, never as incomplete frames.
    for i in range(100, 196):
        data[f'zet-rt/capture/2026/11/27/{(start + 5) * 1000}-{i}-source.json'] = json.dumps({
            'receivedAtMs': (start + 5) * 1000, 'rawKey': None, 'httpStatus': 304,
        }).encode()
    missing = frame(5, 35)
    del data[missing + '.processing.json']
    args.offline = False
    args.output = root / 'd12'
    at_threshold = m.seal(args, day)

    missing_raw = frame(6, 25)
    del data[missing_raw + '.pb']
    args.output = root / 'over-threshold'
    over_threshold = m.seal(args, day)
    for key in list(data):
        if key.startswith(missing_raw) or key.startswith(f'zet-rt/capture/2026/11/27/{(start + 40) * 1000}-3-source'):
            del data[key]
    args.output = root / 'poor-coverage'
    frame(7, 26)
    low_coverage = m.seal(args, day)

    # Simulate the original outcome under the previous any-issue rule, then
    # use the real CLI without artifact arguments or a copy index.
    day_dir = root / 'd12' / str(day)
    manifest_path = day_dir / 'manifest.json'
    old = {**at_threshold, 'qualified': False, 'reasons': ['incomplete-receipt-evidence']}
    del old['incompleteFrames']
    old_bytes = json.dumps(old).encode()
    manifest_path.write_bytes(old_bytes)
    (day_dir / 'index.json').unlink()
    command = [sys.executable, spec.origin, '--requalify', str(day), '--output', str(day_dir.parent)]
    subprocess.run(command, check=True)
    new_bytes = manifest_path.read_bytes()
    new = json.loads(new_bytes)
    subprocess.run(command, check=True)
    backup = day_dir / 'manifest.v1.json'
    idempotent = manifest_path.read_bytes() == new_bytes and backup.read_bytes() == old_bytes
    (day_dir / 'release/zet-trips.json').write_text('{}')
    refused = subprocess.run(command, capture_output=True, text=True)
    untouched = manifest_path.read_bytes() == new_bytes and backup.read_bytes() == old_bytes and not (day_dir / 'index.json').exists()

    def summary(manifest):
        return {k: manifest[k] for k in ['qualified', 'reasons', 'freshFeedCoverage', 'incompleteFrames', 'evidenceIssues', 'receiptCount', 'acceptedFreshFrames']}
    print('D12:' + json.dumps({'atThreshold': summary(at_threshold), 'overThreshold': summary(over_threshold),
                              'lowCoverage': summary(low_coverage), 'changedFields': [k for k in new if new[k] != old.get(k)],
                              'requalified': summary(new), 'idempotent': idempotent, 'untouched': untouched,
                              'corruptRefused': refused.returncode != 0 and 'local-object-verification-failed' in refused.stderr}))
