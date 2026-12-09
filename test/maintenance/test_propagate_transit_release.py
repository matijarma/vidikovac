import hashlib
import importlib.util
import io
import json
import sys
import tarfile
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location('propagate_transit_release', ROOT / 'scripts/propagate-transit-release.py')
prop = importlib.util.module_from_spec(SPEC)
sys.modules[SPEC.name] = prop
SPEC.loader.exec_module(prop)


def sha(data):
    return hashlib.sha256(data).hexdigest()


class PackageTest(unittest.TestCase):
    def setUp(self):
        self.scratch = tempfile.TemporaryDirectory()
        self.addCleanup(self.scratch.cleanup)
        self.root = Path(self.scratch.name)
        self.release = '000399-5fddb0a8af026ae6'
        self.generated = {path: b'{}' for path in prop.GENERATED}
        self.generated['app/public/data/lastrun/42_1.json'] = b'{"example":1}'
        self.artefacts = {f'transit/releases/artefacts/{self.release}/{Path(path).name}': self.generated[path] for path in prop.MOTION.values()}
        self.chunk = b'{"departures":[]}'
        self.chunk_key = f'city/v1/chunks/{sha(self.chunk)}.json'
        self.artefacts[self.chunk_key] = self.chunk
        self.manifest = {
            'schema': 1, 'releaseId': self.release, 'feedVersion': '000399', 'graphHash': 'a' * 16,
            'builderVersion': 3, 'sourceZipSha256': sha(b'source-zip'),
            'departures': {'from': '2026-12-08', 'through': '2026-12-22', 'validUntil': '2026-12-23T04:19:50.000Z'},
            'motion': {key: sha(self.generated[path]) for key, path in prop.MOTION.items()},
            'zet': {'chunks': [{'hash': sha(self.chunk), 'bytes': len(self.chunk), 'count': 0}]},
        }
        self.generated[prop.MANIFEST_PATH] = json.dumps(self.manifest).encode()

    def package(self, *, extra=None, missing_key=None, envelope=None):
        import datetime as dt
        tar_path = self.root / 'generated-assets.tar'
        with tarfile.open(tar_path, 'w') as archive:
            for path, data in self.generated.items():
                entry = tarfile.TarInfo(path)
                entry.size = len(data)
                archive.addfile(entry, io.BytesIO(data))
            if extra:
                archive.addfile(extra, io.BytesIO(b'x' * extra.size))
        base = f'.cache/transit-releases/{self.release}'
        for rel, data in [('source.zip', b'source-zip'), ('stop-dwell-overrides.json', b'[]'),
                          (f'{base}/transit-release.json', self.generated[prop.MANIFEST_PATH])]:
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
        objects = []
        for key, data in self.artefacts.items():
            rel = f'{base}/objects/{Path(key).name}'
            path = self.root / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(data)
            if key != missing_key:
                objects.append({'key': key, 'file': rel, 'bytes': len(data), 'sha256': sha(data)})
        receipt = {
            'schema': 1, 'signal': 'RELEASE-READY', 'oldOrigin': prop.OLD_ORIGIN, 'commit': '2' * 40,
            'releaseId': self.release, 'graphHash': self.manifest['graphHash'], 'builderVersion': 3,
            'departures': self.manifest['departures'], 'motion': self.manifest['motion'],
            'manifestPath': f'{base}/transit-release.json', 'manifestSha256': sha(self.generated[prop.MANIFEST_PATH]),
            'sourceZipSha256': sha(b'source-zip'), 'dwellSha256': sha(b'[]'),
            'generatedTarSha256': sha(tar_path.read_bytes()),
            'generatedAssets': [{'path': p, 'bytes': len(b), 'sha256': sha(b)} for p, b in self.generated.items()],
            'r2Objects': objects, 'publishedAt': '2026-12-09T18:42:56Z', 'verifiedAt': '2026-12-09T18:50:48Z',
        }
        if envelope:
            receipt.update(envelope)
        body = json.dumps(receipt).encode()
        (self.root / 'RELEASE-READY.json').write_bytes(body)
        return prop.load_package(self.root, sha(body), now=dt.datetime(2026, 12, 9, 20, tzinfo=dt.timezone.utc))

    def test_validates_a_complete_package_and_adds_the_manifest_last(self):
        package = self.package()
        self.assertEqual(package.release_id, self.release)
        self.assertEqual(package.generated, self.generated)
        self.assertEqual(list(package.objects)[-1].key, f'transit/releases/manifests/{self.release}.json')
        self.assertEqual(set(o.key for o in package.objects[:-1]), set(self.artefacts))

    def test_direct_manifest_probe_uses_a_generic_identity_without_credentials(self):
        from unittest.mock import Mock, patch
        opener = Mock()
        with patch.object(prop.urllib.request, 'build_opener', return_value=opener) as build:
            opener.open.return_value = io.BytesIO(b'{}')
            self.assertEqual(prop.fetch_manifest(prop.OLD_ORIGIN), b'{}')
        self.assertIs(build.call_args.args[0], prop.NoRedirect)
        request = opener.open.call_args.args[0]
        self.assertEqual(request.full_url, prop.OLD_ORIGIN + '/data/transit-release.json')
        self.assertEqual(request.get_header('User-agent'), 'Kajima-Release-Check/1.0')
        self.assertNotIn('Authorization', request.headers)
        self.assertNotIn('Cf-access-client-id', request.headers)

    def test_apply_refuses_to_skip_cloud_dependency_verification(self):
        from unittest.mock import patch
        argv = ['propagate-transit-release.py', '--package', str(self.root), '--receipt-sha256', 'a' * 64, '--apply-assets']
        with patch.object(sys, 'argv', argv), patch.object(prop, 'RELEASE_LOCK', self.root / 'test-release.lock'), \
             patch.object(prop, 'load_package') as load:
            with self.assertRaises(SystemExit) as err:
                prop.main()
            self.assertEqual(err.exception.code, 2)
            load.assert_not_called()

    def test_content_addressed_equal_partitions_use_one_object(self):
        self.manifest['zet']['chunks'].append({**self.manifest['zet']['chunks'][0], 'part': 'another'})
        self.generated[prop.MANIFEST_PATH] = json.dumps(self.manifest).encode()
        package = self.package()
        self.assertEqual(sum(o.key == self.chunk_key for o in package.objects), 1)

    def test_requires_closure_over_departure_references(self):
        with self.assertRaisesRegex(ValueError, 'object closure'):
            self.package(missing_key=self.chunk_key)

    def test_rejects_extra_paths_duplicates_and_symlinks_before_writing_assets(self):
        for name, kind in [('worker/index.ts', tarfile.REGTYPE), ('../outside', tarfile.REGTYPE),
                           ('app/public/data/stops.json', tarfile.REGTYPE), ('app/public/data/lastrun/427.json', tarfile.SYMTYPE)]:
            with self.subTest(path=name, kind=kind):
                entry = tarfile.TarInfo(name)
                entry.type = kind
                entry.linkname = '/etc/passwd' if kind == tarfile.SYMTYPE else ''
                with self.assertRaisesRegex(ValueError, 'tar member'):
                    self.package(extra=entry)

    def test_rejects_wrong_release_receipt_and_expiry(self):
        with self.assertRaisesRegex(ValueError, 'identity'):
            self.package(envelope={'graphHash': 'b' * 16})
        self.manifest['departures']['validUntil'] = '2026-12-09T19:59:00Z'
        self.generated[prop.MANIFEST_PATH] = json.dumps(self.manifest).encode()
        with self.assertRaisesRegex(ValueError, 'expired'):
            self.package()

    def test_reconciles_only_approved_generated_removals(self):
        package = self.package()
        existing = {'app/public/data/lastrun/removed.json', 'app/public/data/lastrun/42_1.json', 'worker/index.ts'}
        self.assertEqual(prop.generated_removals(existing, package.generated), ['app/public/data/lastrun/removed.json'])

    def test_broken_old_bytes_never_publish_reference_and_retry_is_noop(self):
        package = self.package()
        source = {entry.key: entry.source.read_bytes() for entry in package.objects}
        target = {}
        puts = []
        def save(key, path):
            puts.append(key)
            target[key] = path.read_bytes()
        key = package.objects[0].key
        expected = source[key]
        source[key] = b'wrong bytes'
        with self.assertRaisesRegex(ValueError, 'source hash'):
            prop.stage_objects(package, source.__getitem__, target.get, save)
        self.assertEqual(puts, [])
        source[key] = expected
        self.assertEqual(prop.stage_objects(package, source.__getitem__, target.get, save), len(source))
        self.assertEqual(puts[-1], package.objects[-1].key)
        self.assertEqual(prop.stage_objects(package, source.__getitem__, target.get, save), 0)
        self.assertEqual(puts, [entry.key for entry in package.objects])

    def test_unexpected_destination_payload_is_never_overwritten(self):
        package = self.package()
        source = {entry.key: entry.source.read_bytes() for entry in package.objects}
        puts = []
        with self.assertRaisesRegex(ValueError, 'destination hash'):
            prop.stage_objects(package, source.__getitem__, lambda _: b'old-conflicting-bytes', lambda *args: puts.append(args))
        self.assertEqual(puts, [])


if __name__ == '__main__':
    unittest.main()
