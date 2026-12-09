#!/usr/bin/env python3
"""Adopt an already-published old timetable. Never builds a GTFS release or pushes Git.

The operator stages and gates NEW in its isolated worktree, then pushes only
rework/2026-12 through Workers Builds. --watch is read-only and suitable for a timer.
"""
from __future__ import annotations

import argparse
import dataclasses
import datetime as dt
import fcntl
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
import tempfile
import urllib.request
from pathlib import Path

OLD_ORIGIN = 'https://zagreb.aningfilm.hr'
NEW_ORIGIN = 'https://kajima.924732.xyz'
OLD_ACCOUNT = '8c662765d8a5778fee4feb508fc6832c'
NEW_ACCOUNT = 'cbcfcc733b1860a92f408a35c2808bf6'
OLD_BUCKET = 'vidikovac-maps'
NEW_BUCKET = 'kajima-maps'
REMOTE = 'https://github.com/matijarma/vidikovac.git'
TARGET_REF = 'refs/heads/rework/2026-12'
RELEASE_LOCK = Path('/data/projects/kajima/rework-private/kajima-release.lock')
MANIFEST_PATH = 'app/public/data/transit-release.json'
MOTION = {'networkSha256': 'app/public/data/zet-network.json', 'tripsSha256': 'app/public/data/zet-trips.json',
          'expectSha256': 'app/public/data/zet-expect.json', 'crossingsSha256': 'app/public/data/zet-crossings.json',
          'observationTimetableSha256': 'app/public/data/zet-observation-timetable.json'}
# Same allowlist as transit-maintenance.py, but this tool never invokes that publisher.
GENERATED = frozenset([*MOTION.values(), 'app/src/data/zet-routes.json', 'app/src/motion/network-meta.ts',
                       'app/src/data/zet-line-colours.json', 'worker/data/zet-stops.json',
                       'app/public/data/stops.json', 'app/public/data/zet-schema.json', MANIFEST_PATH])
LASTRUN = re.compile(r'app/public/data/lastrun/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.json')
RELEASE_ID = re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]{0,31}-[a-f0-9]{16}')
COMMIT = re.compile(r'[a-f0-9]{40}')
SHA = re.compile(r'[a-f0-9]{64}')
TAR_LIMIT = 128 * 1024 * 1024
FILE_LIMIT = 32 * 1024 * 1024
RECEIPT_LIMIT = 2 * 1024 * 1024
MAX_ASSETS = 12_000
MAX_OBJECTS = 256


def sha(data):
    return hashlib.sha256(data).hexdigest()


def identity(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def generated_path(path):
    return isinstance(path, str) and (path in GENERATED or LASTRUN.fullmatch(path) is not None)


def path_below(root, rel):
    if not isinstance(rel, str) or not rel or any(part in ('', '.', '..') for part in rel.split('/')):
        raise ValueError('unsafe package or asset path')
    path = root
    for part in rel.split('/'):
        path = path / part
        if path.is_symlink():
            raise ValueError('symlink in package or asset path')
    return path


def private_read(path, limit=FILE_LIMIT):
    if not stat.S_ISREG(path.lstat().st_mode) or path.stat().st_size > limit:
        raise ValueError(f'not a bounded regular file: {path.name}')
    with path.open('rb') as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError(f'file exceeds bound: {path.name}')
    return data


def date_time(value):
    if not isinstance(value, str):
        raise ValueError('missing release timestamp')
    at = dt.datetime.fromisoformat(value.replace('Z', '+00:00'))
    if at.tzinfo is None:
        raise ValueError('release timestamp lacks timezone')
    return at


def indexed(rows, name, limit):
    if not isinstance(rows, list) or not 0 < len(rows) <= limit:
        raise ValueError(f'invalid {name} inventory size')
    found = {}
    for row in rows:
        if not isinstance(row, dict) or not isinstance(row.get(name), str) or row[name] in found \
           or type(row.get('bytes')) is not int or not 0 < row['bytes'] <= FILE_LIMIT or not identity(SHA, row.get('sha256')):
            raise ValueError(f'invalid or duplicate {name} inventory entry')
        found[row[name]] = row
    return found


def match_bytes(data, size, digest, what):
    if data is None or len(data) != size or sha(data) != digest:
        raise ValueError(f'{what} hash/size mismatch')


@dataclasses.dataclass(frozen=True)
class Object:
    key: str
    source: Path
    size: int
    digest: str


@dataclasses.dataclass(frozen=True)
class Package:
    release_id: str
    commit: str
    graph_hash: str
    receipt_sha: str
    manifest_sha: str
    valid_until: dt.datetime
    objects: tuple[Object, ...]
    generated: dict[str, bytes]


def load_package(root, expected_sha, *, now=None):
    root = Path(root).resolve(strict=True)
    now = now or dt.datetime.now(dt.timezone.utc)
    receipt_bytes = private_read(path_below(root, 'RELEASE-READY.json'), RECEIPT_LIMIT)
    if not identity(SHA, expected_sha) or sha(receipt_bytes) != expected_sha:
        raise ValueError('RELEASE-READY receipt hash mismatch')
    receipt = json.loads(receipt_bytes)
    release = receipt.get('releaseId')
    commit = receipt.get('commit')
    if receipt.get('schema') != 1 or receipt.get('signal') != 'RELEASE-READY' or receipt.get('oldOrigin') != OLD_ORIGIN \
       or not identity(RELEASE_ID, release) or not identity(COMMIT, commit):
        raise ValueError('invalid release receipt identity')
    if date_time(receipt.get('publishedAt')) > date_time(receipt.get('verifiedAt')) or date_time(receipt['verifiedAt']) > now:
        raise ValueError('release has no current publication receipt')
    prefix = f'.cache/transit-releases/{release}/'
    if receipt.get('manifestPath') != prefix + 'transit-release.json':
        raise ValueError('invalid release manifest location')
    manifest_path = path_below(root, receipt['manifestPath'])
    manifest_bytes = private_read(manifest_path, RECEIPT_LIMIT)
    if sha(manifest_bytes) != receipt.get('manifestSha256'):
        raise ValueError('manifest hash mismatch')
    manifest = json.loads(manifest_bytes)
    if manifest.get('schema') != 1 or any(manifest.get(key) != receipt.get(key) for key in
            ('releaseId', 'graphHash', 'builderVersion', 'sourceZipSha256', 'motion', 'departures')):
        raise ValueError('manifest identity does not match receipt')
    until = date_time(manifest['departures']['validUntil'])
    if until <= now:
        raise ValueError('source release expired')
    motion = manifest['motion']
    if set(motion) != MOTION.keys() or not all(identity(SHA, value) for value in motion.values()):
        raise ValueError('manifest motion hashes incomplete')
    for rel, key, cap in [('source.zip', 'sourceZipSha256', TAR_LIMIT), ('stop-dwell-overrides.json', 'dwellSha256', RECEIPT_LIMIT)]:
        if sha(private_read(path_below(root, rel), cap)) != receipt.get(key):
            raise ValueError(f'{rel} hash mismatch')

    inventory = indexed(receipt.get('generatedAssets'), 'path', MAX_ASSETS)
    if not GENERATED <= inventory.keys() or not all(generated_path(p) for p in inventory) \
       or not any(LASTRUN.fullmatch(p) for p in inventory):
        raise ValueError('generated asset closure/allowlist mismatch')
    tar_path = path_below(root, 'generated-assets.tar')
    archive_bytes = private_read(tar_path, TAR_LIMIT)
    if sha(archive_bytes) != receipt.get('generatedTarSha256'):
        raise ValueError('generated tar hash mismatch')
    generated = {}
    ancestors = {str(p) for rel in inventory for p in Path(rel).parents if str(p) != '.'}
    seen = set()
    import io
    # Read individual regular members, never extract a tar tree or follow an archive link.
    with tarfile.open(fileobj=io.BytesIO(archive_bytes), mode='r:') as tar:
        for member in tar:
            name = member.name
            if name in seen or len(seen) > MAX_ASSETS + len(ancestors):
                raise ValueError('duplicate or excessive tar member')
            seen.add(name)
            if member.isdir() and name in ancestors:
                continue
            if not member.isreg() or name not in inventory or member.size != inventory[name]['bytes']:
                raise ValueError('unapproved tar member')
            with tar.extractfile(member) as handle:
                data = handle.read(member.size + 1)
            match_bytes(data, inventory[name]['bytes'], inventory[name]['sha256'], 'generated asset')
            generated[name] = data
    if generated.keys() != inventory.keys() or generated[MANIFEST_PATH] != manifest_bytes:
        raise ValueError('generated asset closure mismatch')

    object_index = indexed(receipt.get('r2Objects'), 'key', MAX_OBJECTS)
    expected = {}
    for key, path in MOTION.items():
        payload = generated[path]
        digest = motion[key]
        match_bytes(payload, inventory[path]['bytes'], digest, 'generated motion')
        expected[f'transit/releases/artefacts/{release}/{Path(path).name}'] = (len(payload), digest)
    chunks = manifest['zet']['chunks']
    if not isinstance(chunks, list) or not chunks or len(chunks) > MAX_OBJECTS - len(MOTION):
        raise ValueError('manifest chunks incomplete')
    for chunk in chunks:
        digest = chunk.get('hash')
        size = chunk.get('bytes')
        key = f'city/v1/chunks/{digest}.json'
        if not identity(SHA, digest) or type(size) is not int or not 0 < size <= FILE_LIMIT:
            raise ValueError('invalid manifest chunk')
        if key in expected and expected[key] != (size, digest):
            raise ValueError('conflicting manifest chunk sizes')
        expected[key] = (size, digest)
    if object_index.keys() != expected.keys():
        raise ValueError('release object closure mismatch')
    objects = []
    for key, (size, digest) in expected.items():
        entry = object_index[key]
        rel = entry.get('file')
        if not isinstance(rel, str) or not rel.startswith(prefix) or (entry['bytes'], entry['sha256']) != (size, digest):
            raise ValueError('object receipt differs from manifest')
        source = path_below(root, rel)
        match_bytes(private_read(source), size, digest, 'package object')
        objects.append(Object(key, source, size, digest))
    manifest_key = f'transit/releases/manifests/{release}.json'
    objects.append(Object(manifest_key, manifest_path, len(manifest_bytes), receipt['manifestSha256']))
    return Package(release, commit, receipt['graphHash'], expected_sha, receipt['manifestSha256'], until, tuple(objects), generated)


def stage_objects(package, old_get, new_get, new_put):
    """Source/target preflight before any put; read back each put before its dependants."""
    need = []
    for obj in package.objects:
        match_bytes(old_get(obj.key), obj.size, obj.digest, 'source')
        dest = new_get(obj.key)
        if dest is None:
            need.append(obj)
        else:
            match_bytes(dest, obj.size, obj.digest, 'destination')
    for obj in need:
        # cfa has no atomic if-missing PUT. This namespace is single-writer under the
        # release lock; recheck absence and never overwrite a conflicting object.
        dest = new_get(obj.key)
        if dest is not None:
            match_bytes(dest, obj.size, obj.digest, 'destination')
            continue
        match_bytes(private_read(obj.source), obj.size, obj.digest, 'local source')
        new_put(obj.key, obj.source)
        match_bytes(new_get(obj.key), obj.size, obj.digest, 'destination readback')
    return len(need)


def generated_removals(tracked, generated):
    return sorted(path for path in tracked if generated_path(path) and path not in generated)


def git(repo, *args):
    result = subprocess.run(['git', '-C', str(repo), *args], check=True, stdout=subprocess.PIPE, timeout=45)
    return result.stdout.decode().strip()


def require_worktree(repo, head):
    if not identity(COMMIT, head) or git(repo, 'rev-parse', 'HEAD') != head or git(repo, 'status', '--porcelain=v1'):
        raise ValueError('expected a clean worktree on the pinned target head')
    branch = git(repo, 'branch', '--show-current')
    if not branch or branch in ('main', 'master') or git(repo, 'remote', 'get-url', 'origin') != REMOTE:
        raise ValueError('wrong target branch or remote')
    top = Path(git(repo, 'rev-parse', '--show-toplevel')).resolve()
    if top != repo or repo.parent != Path('/data/projects/kajima/rework-lanes'):
        raise ValueError('use a dedicated worktree under rework-lanes, not the integration checkout')


def apply_generated(repo, package):
    tracked = set(git(repo, 'ls-files', '-z').strip('\0').split('\0'))
    remove = generated_removals(tracked, package.generated)
    paths = {name: path_below(repo, name) for name in (*package.generated, *remove)}
    changed = []
    for name, data in package.generated.items():
        dest = paths[name]
        if dest.exists() and private_read(dest) == data:
            continue
        changed.append(name)
    for name in remove:
        if not paths[name].is_file():
            raise ValueError('unexpected generated removal target')
    for name in changed:
        dest = paths[name]
        dest.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as out:
            tmp = Path(out.name)
            try:
                out.write(package.generated[name])
                out.flush()
                tmp.chmod(0o644)
                tmp.replace(dest)
            finally:
                tmp.unlink(missing_ok=True)
    for name in remove:
        paths[name].unlink()
    return {'changed': len(changed), 'removed': len(remove)}


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def fetch_manifest(origin):
    request = urllib.request.Request(origin + '/data/transit-release.json',
                                     headers={'Cache-Control': 'no-cache', 'User-Agent': 'Kajima-Release-Check/1.0'})
    try:
        with urllib.request.build_opener(NoRedirect).open(request, timeout=15) as response:
            data = response.read(RECEIPT_LIMIT + 1)
    except OSError as exc:
        raise ValueError(f'cannot read release manifest directly ({origin})') from exc
    if len(data) > RECEIPT_LIMIT:
        raise ValueError('served manifest too large')
    return data


def command_env():
    return {key: value for key, value in os.environ.items() if not key.startswith(('CLOUDFLARE_', 'CF_NEW_', 'CF_OLD_'))}


def cf_command(binary, *args, missing=False):
    isolated = command_env()
    if binary == 'cf':
        # whoami validates the identity, but the native CLI's default account selector can remember another id.
        isolated['CLOUDFLARE_ACCOUNT_ID'] = OLD_ACCOUNT
    result = subprocess.run([binary, *args], env=isolated, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=90)
    if result.returncode:
        if missing and b'[10007]' in result.stderr:
            return None
        raise ValueError(f'{binary} {" ".join(args[:3])} failed (exit {result.returncode}); stopped, check isolated account/OAuth')
    return result.stdout


def verify_account(binary, expected):
    info = json.loads(cf_command(binary, 'auth', 'whoami'))
    if info.get('authenticated') is not True or [a.get('id') for a in info.get('accounts', [])] != [expected]:
        raise ValueError(f'{binary} is not scoped to the expected single account')


def stage_to_cloud(package):
    verify_account('cf', OLD_ACCOUNT)
    verify_account('cfa', NEW_ACCOUNT)
    # Verify the selected bucket as well as the OAuth identity before permitting any write.
    bucket = json.loads(cf_command('cfa', 'r2', 'buckets', 'domains', 'managed', 'get', NEW_BUCKET))
    if bucket.get('bucketId') != '525b93c96b8543dbb459fc49d5c95881' or bucket.get('enabled') is not False:
        raise ValueError('destination maps bucket identity or privacy changed')
    if sha(fetch_manifest(OLD_ORIGIN)) != package.manifest_sha:
        raise ValueError('OLD served manifest moved or does not match accepted package')
    def get(binary, bucket, key, missing=False):
        return cf_command(binary, 'r2', 'objects', 'get', key, '--bucket-name', bucket, missing=missing)
    def put(key, path):
        cf_command('cfa', 'r2', 'objects', 'put', key, '--bucket-name', NEW_BUCKET, '--file', str(path), '--content-type', 'application/json')
    copied = stage_objects(package, lambda key: get('cf', OLD_BUCKET, key), lambda key: get('cfa', NEW_BUCKET, key, True), put)
    if sha(fetch_manifest(OLD_ORIGIN)) != package.manifest_sha:
        raise ValueError('OLD release moved during staging; immutable bytes kept, no new release adoption')
    return copied


def watch():
    old = json.loads(fetch_manifest(OLD_ORIGIN))
    new = json.loads(fetch_manifest(NEW_ORIGIN))
    left = date_time(new['departures']['validUntil']) - dt.datetime.now(dt.timezone.utc)
    same = old['releaseId'] == new['releaseId'] and old['motion'] == new['motion'] and old['graphHash'] == new['graphHash']
    print(json.dumps({'oldRelease': old['releaseId'], 'newRelease': new['releaseId'], 'match': same,
                      'newValidUntil': new['departures']['validUntil'], 'expiresInSeconds': int(left.total_seconds())}))
    if not same or left <= dt.timedelta(days=1):
        print('release attention: obtain the accepted package and reverify NEW readiness', file=sys.stderr)
        return 1
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--watch', action='store_true', help='check served OLD/NEW release drift and expiry')
    parser.add_argument('--package', type=Path)
    parser.add_argument('--receipt-sha256')
    parser.add_argument('--expected-head', help='required for both mutation steps')
    parser.add_argument('--expected-remote-head', help='exact NEW remote head or "absent"')
    parser.add_argument('--stage-r2', action='store_true', help='native OLD GET + isolated NEW cfa verified immutable writes')
    parser.add_argument('--apply-assets', action='store_true', help='write only allowlisted assets in this isolated worktree')
    args = parser.parse_args()
    if args.apply_assets and not args.stage_r2:
        parser.error('--apply-assets requires --stage-r2 to verify all destination dependencies in the same lock window')
    try:
        if args.watch:
            if any((args.package, args.receipt_sha256, args.stage_r2, args.apply_assets, args.expected_head, args.expected_remote_head)):
                parser.error('--watch cannot be combined with adoption options')
            return watch()
        if args.package is None or args.receipt_sha256 is None:
            parser.error('--package and --receipt-sha256 are required')
        package = load_package(args.package, args.receipt_sha256)
        result = {'releaseId': package.release_id, 'sourceCommit': package.commit, 'graphHash': package.graph_hash,
                  'receiptSha256': package.receipt_sha, 'manifestSha256': package.manifest_sha,
                  'validUntil': package.valid_until.isoformat(), 'objects': len(package.objects), 'assets': len(package.generated)}
        if args.stage_r2 or args.apply_assets:
            # This exact lock is also used for operator/automation release windows. Hold it across R2 staging
            # and applying assets; never rely on cf's check-then-PUT to arbitrate competing publishers.
            with RELEASE_LOCK.open('a', encoding='utf-8') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                repo = Path.cwd().resolve()
                require_worktree(repo, args.expected_head)
                def remote_ok():
                    line = git(repo, 'ls-remote', 'origin', TARGET_REF)
                    found = line.split('\t')[0] if line else 'absent'
                    if found != args.expected_remote_head:
                        raise ValueError('NEW remote head moved; stop before further changes')
                remote_ok()
                if args.stage_r2:
                    result['copied'] = stage_to_cloud(package)
                remote_ok()
                require_worktree(repo, args.expected_head)
                if args.apply_assets:
                    result.update(apply_generated(repo, package))
        print(json.dumps(result, sort_keys=True))
        return 0
    except (OSError, ValueError, TypeError, KeyError, subprocess.SubprocessError) as exc:
        print(f'propagate-transit-release: {exc}', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
