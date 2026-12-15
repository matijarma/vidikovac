"""scripts/transit-maintenance.py against fake command and HTTP adapters.

    python3 -m unittest discover -s test/maintenance

Nothing here reaches the network, a real git origin, cf, gh or systemd: git,
node, npm, cf and gh are answered by World, an in-memory origin, R2 bucket,
served app (manifest, catalogue, chunks, readiness) and twin checkpoint route. Time is a
fake clock that only moves when the runner sleeps or a fake command or request
"takes" time.
"""
import contextlib
import datetime as dt
import hashlib
import http.client
import importlib.util
import io
import json
import os
import re
import shutil
import signal
import tempfile
import unittest
from pathlib import Path
from unittest import mock

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'transit-maintenance.py'
spec = importlib.util.spec_from_file_location('transit_maintenance', SCRIPT)
tm = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tm)

UTC = dt.timezone.utc
NOW = dt.datetime(2026, 11, 27, 6, 15, tzinfo=UTC)
ZIP = b'PK\x03\x04 fake ZET archive 000399'
ZIP_SHA = hashlib.sha256(ZIP).hexdigest()
LAST_MODIFIED, BUILT_AT = 'Thu, 26 Nov 2026 10:00:00 GMT', '2026-11-26T10:00:00.000Z'
ACCESS_ID, ACCESS_SECRET, OTHER_TOKEN = 'access-id-SECRET-1', 'access-secret-SECRET-2', 'cf-api-token-SECRET-3'
ROOT = Path(__file__).resolve().parents[2]
SITE = json.loads((ROOT / 'shared' / 'site.json').read_text())
APP, USER_AGENT = SITE['origin'], SITE['userAgent']  # the runner's defaults when config.json names no app or User-Agent
ACCOUNT = '0123456789abcdef0123456789abcdef'  # the new account every publishing run names (config.json accountId)
CHECKPOINT_KEY = 'private/twin/checkpoints/2026-11-27T06:15:00.000Z.json.gz'
CHECKPOINT_SHA = 'ab' * 32
CANDIDATE_ID = '000399-0123456789abcdef'
SECRETS = (ACCESS_ID, ACCESS_SECRET, OTHER_TOKEN)
BASE, BASE_TREE = 'a' * 40, '1' * 40
OURS, REVERT, HUMAN = 'c' * 39 + '1', 'd' * 39 + '2', 'e' * 40
FINGERPRINT = f'{ZIP_SHA}:{BASE_TREE}'


def CF_MISSING_KEY(key: str) -> bytes:
    """What cf 1.0.0-beta.28 prints for a missing key (seen from the real CLI in local mode)."""
    path = key.replace('/', '%2F')
    return ('\n\u250c APIError\n\u2502 [10007] The specified key does not exist.\n'
            f'\u2502 404 Not Found \u00b7 HTTP /accounts/acc/r2/buckets/{tm.BUCKET}/objects/{path}\n\u2514\n').encode()


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def chunks(tag: str):
    bodies = [json.dumps({'tag': tag, 'part': i}).encode() for i in range(33)]
    entries = [{'hash': sha(b), 'bytes': len(b), 'part': f'{i:02d}'} for i, b in enumerate(bodies[:32])]
    entries.append({'hash': sha(bodies[32]), 'bytes': len(bodies[32])})
    return entries, bodies


def release(rid, source_sha, valid_until, tag):
    entries, bodies = chunks(tag)
    manifest = {'schema': 1, 'builderVersion': tm.BUILDER_VERSION, 'releaseId': rid, 'feedVersion': rid.split('-')[0], 'sourceZipSha256': source_sha,
                'builtAt': BUILT_AT, 'calendar': {'start': '2026-11-26', 'end': '2030-12-31'}, 'graphHash': '0' * 16,
                'motion': {}, 'departures': {'from': '2026-11-26', 'through': '2026-12-10', 'validUntil': valid_until},
                'zet': {'id': 'zet-schedule', 'name': 'ZET GTFS', 'url': 'u', 'licence': 'l', 'kind': 'schedules',
                        'status': 'live', 'count': 9, 'fetchedAt': '2026-11-20T06:00:00.000Z', 'chunks': entries}}
    return manifest, bodies


def readiness_doc(release_id, version='v1', ready=True, versions=None):
    versions = versions or {}
    return {'schema': 1, 'ready': ready,
            'components': {n: {'version': versions.get(n, version), 'releaseId': release_id} for n in tm.READINESS_COMPONENTS},
            'capabilities': {n: {'ok': ready, 'releaseId': release_id} for n in tm.READINESS_CAPABILITIES}}


DEPLOYED, DEPLOYED_BODIES = release('000398-aaaaaaaaaaaaaaaa', 'b' * 64, '2026-12-05T23:00:00.000Z', 'old')
DEPLOYED_BYTES = (json.dumps(DEPLOYED, indent=1) + '\n').encode()
LEGACY_ID = 'legacy-0123456789abcdef'


def registry_entry(rid, days_ago, chunk_hashes=('9' * 64,)):
    return {'releaseId': rid, 'createdAt': tm.iso(NOW - dt.timedelta(days=days_ago)), 'chunks': list(chunk_hashes)}


REGISTRY = {'schema': 1, 'releases': [
    registry_entry(LEGACY_ID, 200), registry_entry('000390-' + '0' * 16, 90), registry_entry('000391-' + '1' * 16, 80),
    registry_entry('000392-' + '2' * 16, 70),
    {'releaseId': DEPLOYED['releaseId'], 'createdAt': '2026-11-20T06:00:00.000Z', 'chunks': [c['hash'] for c in DEPLOYED['zet']['chunks']]}]}


def slow_pre_push(builder_seconds, test_seconds):
    """A command delay: the builder and `npm test` take this long (each under its own timeout)."""
    def delay(argv):
        if argv[:2] == ['node', tm.BUILDER]:
            return builder_seconds
        return test_seconds if argv[:2] == ['npm', 'test'] else 0
    return delay


class Clock:
    def __init__(self):
        self.t = NOW

    def now(self):
        return self.t

    def sleep(self, seconds):
        self.t += dt.timedelta(seconds=seconds)


class World:
    """The origin, the bucket, the app and the twin checkpoint route, all in memory."""

    def __init__(self, state: Path, clock: Clock):
        self.state, self.repo, self.clock = state, state / 'repo', clock
        self.origin_main, self.head, self.fetches, self.commits = BASE, None, 0, 0
        self.parents, self.trees = {BASE: None}, {BASE: BASE_TREE}
        self.changes, self.extra_changes = [], []
        self.served, self.served_before, self.version = DEPLOYED_BYTES, None, 1
        self.converging, self.converging_left = 0, 0  # readiness answers with unequal versions after each deploy
        self.catalogue_override = None
        self.bucket = {f'{tm.CHUNK_PREFIX}{c["hash"]}.json': b for c, b in zip(DEPLOYED['zet']['chunks'], DEPLOYED_BODIES)}
        self.bucket[tm.RETAINED_KEY] = json.dumps(REGISTRY).encode()
        self.calls, self.http_calls, self.pushed, self.pushed_at = [], [], [], []
        self.build_ok, self.validator, self.failing_gate, self.serve_on_success = True, True, None, True
        self.move_main_at_fetch, self.human_push_after_ours, self.corrupt_chunk_put = None, False, False
        # POST /api/admin/twin/checkpoint (worker/routes/twin-admin.ts): {key, sha256, releaseId}.
        self.checkpoint_answer = None      # world -> (status, doc); None: the twin's receipt for what it serves
        self.checkpoint_calls = []
        self.candidate_bytes = None
        self.push_plan = []        # per push: ok | reject | human-then-reject | fail-after-landing | kill-before | kill-after
        self.checks = None         # commit -> list of check runs, or None for a failing gh
        self.http_fault = None     # (method, url) -> None | status | 'raise' | 'hang'
        self.readiness = None      # world -> (status, doc)
        self.r2_get_fault = {}     # key -> (rc, stderr)
        self.clone_fail_once = False
        self.duplicate_parts = False
        self.stale_dist = False            # the builder leaves a previous candidate's app/dist behind
        self.dist_seen_by_test = []        # whether app/dist existed each time `npm test` ran
        self.join_exits, self.join_calls, self.gate_exits = [], 0, {}  # scripted gate exit codes
        # `cfa auth whoami` (an isolated cf instance's login): (rc, stdout); the configured account by default.
        self.whoami = (0, json.dumps({'authenticated': True, 'authSource': 'OAuth token', 'email': 'x@example.org',
                                      'accounts': [{'id': ACCOUNT, 'name': 'New'}], 'scopes': ['account:read']}).encode())
        self.red_test_files = None  # files a red `npm test` names in its JSON report (None: it writes no report)
        self.delay = None          # argv -> seconds the command takes
        self.kill_on = None        # argv -> True: SIGTERM arrives while this command runs
        self.app, self.source_url, self.origin = APP, tm.SOURCE_URL, tm.ORIGIN
        self.bucket_name, self.check_name, self.user_agent = tm.BUCKET, tm.CHECK_NAME, USER_AGENT
        self.envs = []             # the environment each command saw (run_env), when main builds its own
        self.bypass = None         # a rehearsal: the local Worker's admin bypass instead of the Access service token

    # -- commands
    def run(self, argv, cwd, timeout):
        self.calls.append(list(argv))
        if self.kill_on and self.kill_on(argv):
            self.kill_on = None
            os.kill(os.getpid(), signal.SIGTERM)  # the runner's real handler turns this into tm.Terminated
        seconds = self.delay(argv) if self.delay else 0
        if seconds:
            if seconds > timeout:
                self.clock.sleep(timeout)
                return 124, b'', b'timed out'
            self.clock.sleep(seconds)
        tool = argv[0]
        if tool == 'git':
            return self.git(argv)
        if tool == 'node' and argv[1] == tm.BUILDER:
            return self.builder(argv)
        if tool == 'node' and argv[1] == tm.JOIN_VALIDATOR:
            self.join_calls += 1
            rc = self.join_exits.pop(0) if self.join_exits else 0
            return rc, json.dumps({'outcome': {0: 'pass', 1: 'join-regression', 3: 'insufficient-evidence', 4: 'unavailable'}.get(rc, 'x')}).encode(), b''
        if tool == 'npm':
            name = argv[2] if argv[1] == 'run' else argv[1]
            if name == 'test':
                self.dist_seen_by_test.append((self.repo / 'app' / 'dist').exists())
            rc = self.gate_exits[name].pop(0) if self.gate_exits.get(name) else 1 if name == self.failing_gate else 0
            report = next((a.split('=', 1)[1] for a in argv if a.startswith('--outputFile.json=')), None)
            if report and rc == 1 and self.red_test_files is not None:
                Path(report).write_text(json.dumps({'numFailedTests': len(self.red_test_files), 'testResults': [
                    {'name': str(self.repo / f) if not f.startswith('/') else f, 'status': 'failed'} for f in self.red_test_files]
                    + [{'name': str(self.repo / 'test' / 'green.test.ts'), 'status': 'passed'}]}))
            return rc, b'', b'scripted' if name in self.gate_exits else b'red' if rc else b''
        if tool in ('cf', 'cfa'):
            if argv[1:3] == ['auth', 'whoami']:
                rc, out = self.whoami
                return rc, out, b'' if rc == 0 else b'Could not refresh your stored OAuth token.'
            return self.cf(argv)
        if tool == 'gh':
            return self.gh(argv)
        if argv[:2] == ['node', 'local-r2.mjs']:  # a rehearsal's local R2 (wrangler-like: get writes --file)
            assert '--local' in argv
            file = argv[argv.index('--file') + 1]
            if argv[2] == 'put':
                return self.cf(['cf', 'r2', 'objects', 'put', argv[3], '--bucket-name', self.bucket_name, '--file', file])
            rc, out, err = self.cf(['cf', 'r2', 'objects', 'get', argv[3], '--bucket-name', self.bucket_name])
            if rc == 0:
                Path(file).write_bytes(out)
            return rc, b'', err
        if argv[:2] == ['node', 'local-check.mjs']:  # a rehearsal's build check: same answer as the gh fake
            return self.gh(['gh', 'api', f'repos/x/commits/{argv[2]}/check-runs'])
        raise AssertionError(f'unexpected command {argv}')

    def new_commit(self, prefix, tree):
        self.commits += 1
        sha_ = prefix * 39 + str(self.commits)
        self.parents[sha_], self.trees[sha_] = self.head, tree
        self.head = sha_

    def deploy(self, served):
        self.served, self.version, self.converging_left = served, self.version + 1, self.converging

    def land(self, commit):
        self.pushed.append(commit)
        self.pushed_at.append(self.clock.t)
        self.origin_main = commit
        if commit.startswith('c'):
            self.served_before = self.served
            if self.build_ok and self.serve_on_success:
                self.deploy(self.candidate_bytes)
            if self.human_push_after_ours:
                self.parents[HUMAN], self.trees[HUMAN], self.origin_main = commit, '3' * 40, HUMAN
        elif commit.startswith('d'):
            self.deploy(self.served_before)

    def git(self, argv):
        i = 1
        while argv[i] in ('-C', '-c'):
            i += 2
        sub, rest = argv[i], argv[i + 1:]
        if sub == 'clone':
            target = Path(rest[-1])
            (target / '.git').mkdir(parents=True)
            if self.clone_fail_once:
                self.clone_fail_once = False
                return 128, b'', b'early EOF'
            (target / 'package-lock.json').write_text('{}')
            if self.validator:
                (target / 'scripts').mkdir()
                (target / tm.JOIN_VALIDATOR).write_text('// validator')
            return 0, b'', b''
        if sub == 'config':
            return 0, (self.origin + '\n').encode(), b''
        if sub == 'rev-parse':
            if rest == ['--show-toplevel']:
                return 0, f'{self.repo}\n'.encode(), b''
            if rest[0] == '--verify' and rest[1].endswith('^{tree}'):
                commit = rest[1][:-len('^{tree}')]
                return (0, (self.trees[commit] + '\n').encode(), b'') if commit in self.trees else (128, b'', b'bad object')
            return 0, ((self.origin_main if rest[0] == '--verify' else self.head) + '\n').encode(), b''
        if sub == 'merge-base':
            ancestor, head = rest[-2], rest[-1]
            if ancestor not in self.parents or head not in self.parents:
                return 128, b'', b'bad object'
            while head:
                if head == ancestor:
                    return 0, b'', b''
                head = self.parents[head]
            return 1, b'', b''
        if sub == 'fetch':
            self.fetches += 1
            if self.move_main_at_fetch == self.fetches:
                self.parents['f' * 40], self.trees['f' * 40], self.origin_main = self.origin_main, '4' * 40, 'f' * 40
            return 0, b'', b''
        if sub == 'checkout':
            self.head, self.changes = rest[-1], []
            return 0, b'', b''
        if sub in ('reset', 'clean', 'add'):
            return 0, b'', b''
        if sub == 'status':
            return 0, b''.join(f' M {p}\0'.encode() for p in self.changes), b''
        if sub == 'diff':
            return 0, b''.join(f'{p}\0'.encode() for p in self.changes), b''
        if sub == 'commit':
            assert '--no-verify' not in rest
            self.new_commit('c', f'{self.commits + 1:040x}')
            return 0, b'', b''
        if sub == 'revert':
            assert '--no-verify' not in rest
            self.new_commit('d', self.trees[self.parents[rest[-1]]])
            return 0, b'', b''
        if sub == 'push':
            assert '--force' not in rest and '--no-verify' not in rest and not any(r.startswith('+') for r in rest), rest
            plan = self.push_plan.pop(0) if self.push_plan else 'ok'
            if plan == 'kill-before':
                os.kill(os.getpid(), signal.SIGTERM)
            if plan == 'reject':
                return 1, b'', b'! [rejected] HEAD -> main (non-fast-forward)'
            if plan == 'human-then-reject':
                self.parents[HUMAN], self.trees[HUMAN], self.origin_main = self.origin_main, '3' * 40, HUMAN
                return 1, b'', b'! [rejected] HEAD -> main (fetch first)'
            self.land(self.head)
            if plan == 'fail-after-landing':
                return 128, b'', b'connection reset'
            if plan == 'kill-after':
                os.kill(os.getpid(), signal.SIGTERM)
            return 0, b'', b''
        raise AssertionError(f'unexpected git {argv}')

    def builder(self, argv):
        args = dict(zip(argv[2::2], argv[3::2]))
        assert args['--built-at'] == BUILT_AT and tm.parse_iso(args['--now'])
        assert Path(args['--zip']).read_bytes() == ZIP
        files = {}
        for name, path in tm.MOTION.items():
            files[path] = json.dumps({'feedVersion': '000399', 'what': name}).encode()
        manifest, bodies = release(CANDIDATE_ID, ZIP_SHA, '2026-12-11T23:00:00.000Z', 'new')
        if self.stale_dist:
            for rel in ('app/dist/data/transit-release.json', '.wrangler/state/v3/x'):
                (self.repo / rel).parent.mkdir(parents=True, exist_ok=True)
                (self.repo / rel).write_text('{"releaseId": "000397-ffffffffffffffff"}')
        if self.duplicate_parts:  # two empty partitions: identical bytes, one content address, two part references
            bodies[1] = bodies[0]
            manifest['zet']['chunks'][1] = {**manifest['zet']['chunks'][0], 'part': '01'}
        manifest['motion'] = {name: sha(files[path]) for name, path in tm.MOTION.items()}
        text = (json.dumps(manifest, indent=1) + '\n').encode()
        files[tm.MANIFEST_PATH] = text
        files['app/public/data/lastrun/1000_23.json'] = b'{}'
        for path, data in files.items():
            (self.repo / path).parent.mkdir(parents=True, exist_ok=True)
            (self.repo / path).write_bytes(data)
        stage = self.repo / tm.STAGING_DIR / CANDIDATE_ID
        (stage / 'chunks').mkdir(parents=True, exist_ok=True)
        objects = []
        for c, body in zip(manifest['zet']['chunks'], bodies):
            rel = f'{tm.STAGING_DIR}/{CANDIDATE_ID}/chunks/{c["hash"]}.json'
            (self.repo / rel).write_bytes(body)
            objects.append({'key': f'{tm.CHUNK_PREFIX}{c["hash"]}.json', 'file': rel, 'bytes': c['bytes'], 'sha256': c['hash']})
        (stage / 'artefacts').mkdir(exist_ok=True)
        artefacts = []
        for field, path in tm.MOTION.items():
            rel = f'{tm.STAGING_DIR}/{CANDIDATE_ID}/artefacts/{Path(path).name}'
            (self.repo / rel).write_bytes(files[path])
            artefacts.append({'key': f'transit/releases/artefacts/{CANDIDATE_ID}/{Path(path).name}',
                              'file': rel, 'bytes': len(files[path]), 'sha256': sha(files[path])})
        (stage / 'artefacts.json').write_text(json.dumps({'releaseId': CANDIDATE_ID, 'artefacts': artefacts}))
        (stage / 'objects.json').write_text(json.dumps({'releaseId': CANDIDATE_ID, 'contentType': 'application/json', 'objects': objects}))
        (stage / 'transit-release.json').write_bytes(text)
        self.candidate_bytes = text
        self.changes = sorted(set(tm.GENERATED) | {'app/public/data/lastrun/1000_23.json'} | set(self.extra_changes))
        return 0, b'built', b''

    def cf(self, argv):
        """cf 1.0.0-beta.28 as its command metadata and handler define it (and test_cf_cli_contract checks):
        put takes --file; get has no --file and writes the body to stdout; a missing key exits 1 with APIError 10007."""
        assert argv[1:3] == ['r2', 'objects'] and argv[argv.index('--bucket-name') + 1] == self.bucket_name
        key = argv[4]
        if argv[3] == 'put':
            data = Path(argv[argv.index('--file') + 1]).read_bytes()
            if self.corrupt_chunk_put and key.startswith(tm.CHUNK_PREFIX):
                data += b' '
            self.bucket[key] = data
            return 0, json.dumps({'key': key, 'size': len(data)}).encode(), b''
        assert argv[3] == 'get' and '--file' not in argv, argv
        if key in self.r2_get_fault:
            rc, err = self.r2_get_fault[key]
            return rc, b'', err
        if key not in self.bucket:
            return 1, b'', CF_MISSING_KEY(key)
        return 0, self.bucket[key], b''

    def check_runs(self, commit):
        if self.checks:
            return self.checks(commit)
        ok = self.build_ok if commit.startswith('c') else True
        return [{'id': 1, 'name': self.check_name, 'status': 'completed', 'conclusion': 'success' if ok else 'failure'}]

    def gh(self, argv):
        commit = re.search(r'commits/([0-9a-f]{40})/', argv[2]).group(1)
        runs = self.check_runs(commit)
        if runs is None:
            return 1, b'', b'HTTP 502: Bad Gateway'
        return 0, json.dumps({'check_runs': runs}).encode(), b''

    # -- http
    def served_id(self):
        return json.loads(self.served)['releaseId'] if self.served else None

    def catalogue(self):
        if self.catalogue_override is not None:
            return self.catalogue_override
        if self.served:
            served = json.loads(self.served)
            return {**served['zet'], 'releaseId': served['releaseId']}
        return json.loads(self.bucket[tm.CATALOGUE_KEY])['sources'][0]

    def readiness_answer(self):
        if self.readiness:
            return self.readiness(self)
        if self.converging_left > 0:
            self.converging_left -= 1
            return 200, readiness_doc(self.served_id(), version=f'v{self.version}', versions={'twin': f'v{self.version - 1}'})
        return 200, readiness_doc(self.served_id(), version=f'v{self.version}')

    def checkpoint(self, method, headers, body):
        """worker/routes/twin-admin.ts: POST only, Access checked by the caller, the twin's receipt as JSON."""
        assert method == 'POST' and json.loads(body) == {}
        self.checkpoint_calls.append(len(self.calls))  # where it fell among the commands: before any staging
        if self.checkpoint_answer:
            status, doc = self.checkpoint_answer(self)
        else:
            status, doc = 200, {'key': CHECKPOINT_KEY, 'sha256': CHECKPOINT_SHA, 'releaseId': self.served_id()}
        return status, {}, b'' if doc is None else json.dumps(doc).encode()

    def assert_access(self, headers):
        if self.bypass is None:
            assert headers['CF-Access-Client-Id'] == ACCESS_ID and headers['CF-Access-Client-Secret'] == ACCESS_SECRET
        else:
            assert headers[tm.REHEARSAL_ACCESS_HEADER] == self.bypass and 'CF-Access-Client-Id' not in headers

    def request(self, method, url, headers, body=None, timeout=60, max_bytes=0, follow=False):
        self.http_calls.append((method, url, dict(headers), follow, self.clock.t))
        assert headers.get('User-Agent') == self.user_agent, headers
        if self.http_fault:
            fault = self.http_fault(method, url)
            if fault == 'raise':
                raise tm.HttpError('URLError')
            if fault == 'hang':
                self.clock.sleep(timeout)
                raise tm.HttpError('timeout')
            if isinstance(fault, int):
                return fault, {}, b''
        app = self.app
        if url == self.source_url:
            return 200, {'last-modified': LAST_MODIFIED, 'content-length': str(len(ZIP))}, b'' if method == 'HEAD' else ZIP
        if url == f'{app}/data/transit-release.json':
            return (404, {}, b'') if self.served is None else (200, {}, self.served)
        if url == f'{app}/api/city/manifest':
            return 200, {}, json.dumps({'sources': [self.catalogue()]}).encode()
        if url.startswith(f'{app}/api/city/chunks/'):
            key = tm.CHUNK_PREFIX + url.rsplit('/', 1)[1]
            return (200, {}, self.bucket[key]) if key in self.bucket else (404, {}, b'')
        if url == app + tm.READINESS_PATH:
            assert method == 'GET' and not follow
            self.assert_access(headers)
            status, doc = self.readiness_answer()
            return status, {}, b'' if doc is None else json.dumps(doc).encode()
        if url == app + tm.CHECKPOINT_PATH:
            self.assert_access(headers)
            return self.checkpoint(method, headers, body)
        assert '/api/admin/recovery/' not in url, url
        raise AssertionError(f'unexpected {method} {url}')


class Run(unittest.TestCase):
    def setUp(self):
        # Durability (fsync of every private write and its directory) is pinned by its own test; here it only
        # costs time, so the run tests skip the disk flushes.
        self._no_fsync = [mock.patch.object(tm.os, 'fsync', lambda fd: None), mock.patch.object(tm, 'fsync_dir', lambda d: None)]
        for patch in self._no_fsync:
            patch.start()
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.state = root / 'state'
        self.access = root / 'cloudflare.env'
        self.access.write_text(f'CF_ACCESS_CLIENT_ID={ACCESS_ID}\nexport CF_ACCESS_CLIENT_SECRET="{ACCESS_SECRET}"\nCLOUDFLARE_API_TOKEN={OTHER_TOKEN}\n')
        os.chmod(self.access, 0o600)
        self.state.mkdir(mode=0o700)
        (self.state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['npm', 'run', 'accept'], 'accountId': ACCOUNT}))
        self.clock = Clock()
        self.world = World(self.state, self.clock)

    def tearDown(self):
        self.tmp.cleanup()
        for patch in self._no_fsync:
            patch.stop()

    def fresh(self):
        self.tearDown()
        self.setUp()

    def main(self, *flags):
        argv = ['--state-dir', str(self.state), '--access-env', str(self.access), *flags]
        self.run_started = self.clock.t
        with contextlib.redirect_stdout(io.StringIO()):
            code = tm.main(argv, commands=self.world, http=self.world, clock=self.clock)
        return code, json.loads((self.state / 'last-run.json').read_text())

    def inflight(self):
        path = self.state / 'inflight.json'
        return json.loads(path.read_text()) if path.exists() else None

    def failed(self):
        path = self.state / 'failed.json'
        return [f['fingerprint'] for f in json.loads(path.read_text())['failures']] if path.exists() else []

    def remote_mutations(self):
        w = self.world
        return ([c for c in w.calls if c[0] == 'cf' and c[3] == 'put'] + [c for c in w.calls if c[0] == 'gh']
                + [c for c in w.calls if c[0] == 'git' and 'push' in c] + [h for h in w.http_calls if h[0] == 'POST'])

    def chunk_puts(self):
        return [c for c in self.world.calls if c[0] == 'cf' and c[3] == 'put' and c[4].startswith(tm.CHUNK_PREFIX)]

    def reverts(self):
        return [c for c in self.world.calls if c[0] == 'git' and 'revert' in c]

    def assert_no_secrets_leaked(self):
        for argv in self.world.calls:
            for secret in SECRETS:
                self.assertNotIn(secret, ' '.join(argv))
        for path in self.state.rglob('*'):
            if path.is_file():
                text = path.read_bytes()
                for secret in SECRETS:
                    self.assertNotIn(secret.encode(), text, path)
                self.assertEqual(path.stat().st_mode & 0o077, 0, path)

    def assert_pending_activation(self, code, result, error=None):
        self.assertEqual((code, result['outcome']), (3, 'activation-pending'), result['status']['errors'])
        self.assertEqual(self.inflight()['state'], 'activating')
        self.assertEqual(self.world.pushed, [OURS])
        self.assertEqual(self.reverts(), [])
        self.assertFalse((self.state / 'last-good.json').exists())
        self.assertNotIn(FINGERPRINT, self.failed())
        if error:
            self.assertEqual(result['status']['errors'], [error])


class PureDecisions(unittest.TestCase):
    def test_the_workers_readiness_document_is_read_through_its_schema_1_fields(self):
        # worker/routes/transit-health.ts: deployment and collector (the soak monitor's) beside the contract.
        dep = {'state': 'ready', 'expectedDeploymentId': 'v1', 'settleWithinSeconds': 360,
               **{k: {'state': 'ready', 'deploymentId': 'v1'} for k in ('twin', 'metrics', 'catalogue')}}
        doc = {'deployment': dep, 'collector': {'version': 1, 'state': 'backoff'}, **readiness_doc(None)}
        self.assertEqual(tm.readiness_verdict(doc, None), ('ready', 'v1'))
        self.assertEqual(tm.readiness_verdict(doc, CANDIDATE_ID)[0], 'other-release')
        # A Worker that serves only the older deployment/collector document is never ready.
        with self.assertRaises(ValueError):
            tm.readiness_verdict({'deployment': dep, 'collector': {}}, None)
        # A runtime the Worker could not reach has a null version: unknown (converging), never a contradiction.
        silent = readiness_doc(CANDIDATE_ID)
        silent['components']['twin'] = {'version': None, 'releaseId': None, 'error': 'runtime-unavailable'}
        self.assertEqual(tm.readiness_verdict(silent, CANDIDATE_ID), ('converging', 'unavailable:twin'))
        # A component without the version key at all is malformed.
        del silent['components']['twin']['version']
        with self.assertRaises(ValueError):
            tm.readiness_verdict(silent, CANDIDATE_ID)

    def test_empty_partitions_share_content_but_not_part_ids_or_conflicting_sizes(self):
        chunks = [{'hash': 'a' * 64, 'bytes': 10, 'part': '00'}, {'hash': 'a' * 64, 'bytes': 10, 'part': '01'}]
        self.assertEqual(len(tm.chunk_list(chunks)), 2)
        for bad in ({**chunks[1], 'bytes': 11}, {**chunks[1], 'part': '00'}):
            with self.assertRaises(ValueError): tm.chunk_list([chunks[0], bad])

    def test_paths_outside_the_generated_allowlist_are_refused(self):
        paths = ['app/public/data/zet-network.json', 'app/public/data/lastrun/1000_23.json', 'app/src/motion/network-meta.ts',
                 'scripts/zet-schema-overrides.json', 'scripts/gtfs-shapes-overrides.json', 'app/public/data/stop-dwell-overrides.json',
                 '.github/workflows/deploy.yml', 'wrangler.jsonc', 'package.json', 'worker/city/catalogue.ts',
                 'app/public/data/lastrun/nested/1000_23.json', 'app/public/data/lastrun/../stops.json', 'app/public/data/lastrun/x.txt']
        self.assertEqual(tm.disallowed_paths(paths), sorted(paths[3:]))

    def test_rebuild_on_source_change_or_short_departure_coverage_only(self):
        deployed = {'builderVersion': tm.BUILDER_VERSION, 'sourceZipSha256': ZIP_SHA, 'validUntil': NOW + dt.timedelta(days=8)}
        self.assertIsNone(tm.rebuild_reason(deployed, ZIP_SHA, NOW))
        self.assertEqual(tm.rebuild_reason({**deployed, 'builderVersion': 1}, ZIP_SHA, NOW), 'builder-changed')
        self.assertEqual(tm.rebuild_reason({**deployed, 'builderVersion': None}, ZIP_SHA, NOW), 'builder-changed')
        self.assertEqual(tm.BUILDER_VERSION, json.loads((SCRIPT.parent / 'transit-builder-version.json').read_text())['version'])
        self.assertEqual(tm.rebuild_reason(None, ZIP_SHA, NOW), 'no-release')
        self.assertEqual(tm.rebuild_reason(deployed, 'c' * 64, NOW), 'source-changed')
        rolling = {**deployed, 'validUntil': NOW + dt.timedelta(days=7) - dt.timedelta(minutes=1)}
        self.assertEqual(tm.rebuild_reason(rolling, ZIP_SHA, NOW), 'horizon')

    def test_rebuilds_pre_extension_release_even_when_source_and_horizon_are_current(self):
        deployed = {'builderVersion': 3, 'sourceZipSha256': ZIP_SHA, 'validUntil': NOW + dt.timedelta(days=8)}
        self.assertEqual(tm.rebuild_reason(deployed, ZIP_SHA, NOW), 'builder-changed')

    def test_coverage_is_read_from_the_shards_not_the_calendar(self):
        manifest = json.loads(DEPLOYED_BYTES)
        manifest['departures']['validUntil'] = tm.iso(NOW + dt.timedelta(days=3))
        decoded = tm.decode_deployed(manifest)
        self.assertEqual(manifest['calendar']['end'], '2030-12-31')
        self.assertEqual(tm.rebuild_reason(decoded, decoded['sourceZipSha256'], NOW), 'horizon')

    def test_retention_keeps_release0_thirty_days_and_latest_three(self):
        def r(rid, days):
            return {'releaseId': rid, 'createdAt': tm.iso(NOW - dt.timedelta(days=days)), 'chunks': ['a' * 64]}
        releases = [r('legacy-0000000000000000', 400), r('1-1111111111111111', 90), r('2-2222222222222222', 60),
                    r('3-3333333333333333', 45), r('4-4444444444444444', 40), r('5-5555555555555555', 20)]
        kept = [x['releaseId'] for x in tm.retain(releases, NOW)]
        self.assertEqual(kept, ['legacy-0000000000000000', '3-3333333333333333', '4-4444444444444444', '5-5555555555555555'])
        recent = [r(f'{i}-{str(i) * 16}', i) for i in range(1, 7)]
        self.assertEqual(len(tm.retain(recent, NOW)), 6)
        self.assertIn('1-1111111111111111', [x['releaseId'] for x in tm.retain(releases, NOW, {'1-1111111111111111'})])

    def test_retained_registry_decodes_strictly(self):
        good = {'schema': 1, 'releases': [{'releaseId': 'legacy-0123456789abcdef', 'createdAt': tm.iso(NOW), 'chunks': ['a' * 64]}]}
        self.assertEqual(tm.decode_retained(good), good)
        for bad in ({**good, 'extra': 1}, {'schema': 2, 'releases': []},
                    {'schema': 1, 'releases': [{**good['releases'][0], 'chunks': ['A' * 64]}]},
                    {'schema': 1, 'releases': good['releases'] * 2},
                    {'schema': 1, 'releases': [{**good['releases'][0], 'createdAt': '2026-11-27'}]}):
            with self.assertRaises(ValueError):
                tm.decode_retained(bad)

    def test_private_writes_reach_the_disk_before_and_after_the_rename(self):
        with tempfile.TemporaryDirectory() as d:
            target = Path(d) / 'inflight.json'
            calls = []
            real_fsync, real_replace = os.fsync, os.replace
            with mock.patch.object(tm.os, 'fsync', side_effect=lambda fd: calls.append(('fsync', os.path.realpath(f'/proc/self/fd/{fd}'))) or real_fsync(fd)), \
                 mock.patch.object(tm.os, 'replace', side_effect=lambda a, b: calls.append(('replace', str(b))) or real_replace(a, b)):
                tm.write_private(target, b'{}')
            self.assertEqual([c[0] for c in calls], ['fsync', 'replace', 'fsync'])
            self.assertTrue(calls[0][1].endswith('inflight.json.tmp'))
            self.assertEqual(calls[2][1], os.path.realpath(d))
            self.assertEqual(target.read_bytes(), b'{}')
            self.assertEqual(target.stat().st_mode & 0o777, 0o600)

    def test_child_environment_forwards_no_credentials(self):
        env = tm.child_env({'PATH': '/usr/bin', 'HOME': '/home/u', 'GH_TOKEN': 'x', 'GITHUB_TOKEN': 'x', 'CLOUDFLARE_API_TOKEN': 'x',
                            'CF_ACCESS_CLIENT_ID': 'x', 'CF_ACCESS_CLIENT_SECRET': 'x', 'AWS_SECRET_ACCESS_KEY': 'x', 'SSH_AUTH_SOCK': 'x'})
        self.assertEqual(env['PATH'], '/usr/bin')
        self.assertEqual(env['GIT_TERMINAL_PROMPT'], '0')
        self.assertFalse({'GH_TOKEN', 'GITHUB_TOKEN', 'CLOUDFLARE_API_TOKEN', 'CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET',
                          'AWS_SECRET_ACCESS_KEY', 'SSH_AUTH_SOCK'} & set(env))

    def test_the_checkpoint_receipt_is_exactly_key_sha256_and_release(self):
        good = {'key': CHECKPOINT_KEY, 'sha256': CHECKPOINT_SHA, 'releaseId': DEPLOYED['releaseId']}
        self.assertEqual(tm.validate_checkpoint(good), good)
        self.assertEqual(tm.validate_checkpoint({**good, 'releaseId': None}), {**good, 'releaseId': None})  # release 0 served
        for receipt in ({**good, 'extra': 1}, {k: v for k, v in good.items() if k != 'releaseId'},
                        {**good, 'key': 'private/twin/checkpoint.json.gz'},  # the live checkpoint, not the dated copy
                        {**good, 'key': 'private/twin/checkpoints/../checkpoint.json.gz'},
                        {**good, 'key': 'private/recovery/snapshots/x.json.gz'},
                        {**good, 'sha256': 'AB' * 32}, {**good, 'sha256': 'ab' * 31}, {**good, 'sha256': None},
                        {**good, 'releaseId': 'not a release'}, {**good, 'releaseId': 7}, 'text', None):
            with self.assertRaises(tm.Abort, msg=receipt):
                tm.validate_checkpoint(receipt)

    def test_readiness_contract_is_read_strictly(self):
        rid = CANDIDATE_ID
        self.assertEqual(tm.readiness_verdict(readiness_doc(rid), rid), ('ready', 'v1'))
        self.assertEqual(tm.readiness_verdict(readiness_doc(None), None)[0], 'ready')  # release 0: no coherent release yet
        self.assertEqual(tm.readiness_verdict(readiness_doc(rid, versions={'metrics': 'v0'}), rid)[0], 'converging')
        self.assertEqual(tm.readiness_verdict(readiness_doc(DEPLOYED['releaseId']), rid)[0], 'other-release')
        self.assertEqual(tm.readiness_verdict(readiness_doc(rid, ready=False), rid)[0], 'not-ready')
        one_down = readiness_doc(rid)
        one_down['capabilities']['departures']['ok'] = False
        self.assertEqual(tm.readiness_verdict(one_down, rid), ('not-ready', 'departures'))
        one_other = readiness_doc(rid)
        one_other['capabilities']['catalogue']['releaseId'] = DEPLOYED['releaseId']
        self.assertEqual(tm.readiness_verdict(one_other, rid), ('other-release', 'catalogue'))

        def without(path):
            doc = readiness_doc(rid)
            target = doc
            for key in path[:-1]:
                target = target[key]
            del target[path[-1]]
            return doc
        malformed = [None, [], {**readiness_doc(rid), 'schema': 2}, {**readiness_doc(rid), 'schema': True},
                     {**readiness_doc(rid), 'ready': 'true'}, {**readiness_doc(rid), 'ready': 1},
                     without(('components', 'twin')), without(('capabilities', 'departures')),
                     without(('components', 'front', 'releaseId')), without(('components', 'catalogue', 'version'))]
        bad_id = readiness_doc(rid)
        bad_id['components']['front']['releaseId'] = 'not a release'
        malformed.append(bad_id)
        for doc in malformed:
            with self.assertRaises(ValueError, msg=doc):
                tm.readiness_verdict(doc, rid)

    def test_budget_constants_nest(self):
        self.assertEqual(tm.budget_problems(), [])
        self.assertGreaterEqual(tm.READY_BUDGET, tm.READY_DEFER + tm.BAD_CONFIRMATIONS * tm.READY_POLL)
        self.assertLess(tm.RUN_BUDGET + tm.TERM_GRACE, tm.UNIT_TIMEOUT)

    def test_a_truncated_response_is_a_transport_error(self):
        class Opener:
            def open(self, request, timeout):
                raise http.client.IncompleteRead(b'part')
        with mock.patch.object(tm.urllib.request, 'build_opener', return_value=Opener()):
            with self.assertRaises(tm.HttpError):
                tm.Http().request('GET', 'https://example.invalid/', {})


class CheckMode(Run):
    def test_default_run_builds_and_gates_without_any_remote_mutation(self):
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))
        self.assertEqual(result['candidate']['releaseId'], CANDIDATE_ID)
        self.assertEqual(self.remote_mutations(), [])
        self.assertFalse(any(c[0] == 'cf' for c in self.world.calls))
        self.assertFalse(any(h[1] == APP + tm.READINESS_PATH for h in self.world.http_calls))
        ran = [c[1:] for c in self.world.calls if c[0] in ('npm', 'node')]
        # The install comes first: the builder itself imports esbuild from node_modules.
        self.assertEqual([c[:2] for c in ran], [['ci', '--no-audit'], [tm.BUILDER, '--zip'], ['run', 'typecheck'],
                                                 ['run', 'typecheck:tests'], ['test', '--'], ['run', 'build'], [tm.JOIN_VALIDATOR, '--source'], ['run', 'accept']])
        # D11: the join gate reads the candidate's own source archive, the one this run downloaded and built from.
        join = next(c for c in ran if c[0] == tm.JOIN_VALIDATOR)
        self.assertEqual(Path(join[2]).name, 'source.zip')
        # `npm test` writes a JSON report beside the log, for one rerun of a few red files.
        test_run = next(c for c in ran if c[0] == 'test')
        self.assertEqual(test_run[1:4], ['--', '--reporter=default', '--reporter=json'])
        self.assertTrue(test_run[4].startswith('--outputFile.json=') and test_run[4].endswith('/vitest.json'))
        self.assert_no_secrets_leaked()

    def test_up_to_date_release_builds_nothing(self):
        current, _ = release('000399-bbbbbbbbbbbbbbbb', ZIP_SHA, tm.iso(NOW + dt.timedelta(days=9)), 'cur')
        self.world.served = json.dumps(current).encode()
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'up-to-date'))
        self.assertFalse(any(c[0] in ('git', 'node', 'npm') for c in self.world.calls))

    def test_a_false_path_change_aborts_before_the_gates_and_blocks_the_retry(self):
        self.world.extra_changes = ['scripts/zet-schema-overrides.json']
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['diff-outside-allowlist']))
        self.assertFalse(any(c[0] == 'npm' and c[1] != 'ci' for c in self.world.calls))
        self.assertEqual(self.chunk_puts(), [])
        self.world.calls.clear()
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'blocked-failed-candidate'))
        self.assertFalse(any(c[0] == 'node' for c in self.world.calls))
        _, result = self.main('--publish', '--retry-failed')
        self.assertEqual(result['status']['errors'], ['diff-outside-allowlist'])

    def test_a_missing_join_validator_fails_closed(self):
        self.world.validator = False
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['join-validator-missing']))
        self.assertEqual(self.chunk_puts(), [])
        self.assertFalse(any(c[0] == 'git' and 'push' in c for c in self.world.calls))
        self.assertEqual(self.failed(), [])  # not the candidate's fault: retried once the validator lands

    def test_an_unconfigured_acceptance_command_fails_closed(self):
        (self.state / 'config.json').unlink()
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['acceptance-not-configured']))

    def test_a_red_gate_blocks_the_candidate(self):
        self.world.failing_gate = 'test'
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-test']))
        self.assertEqual(self.failed(), [FINGERPRINT])

    def test_a_staged_object_whose_bytes_differ_is_refused(self):
        original = self.world.builder

        def tamper(argv):
            out = original(argv)
            stage = self.state / 'repo' / tm.STAGING_DIR / CANDIDATE_ID / 'chunks'
            victim = sorted(stage.iterdir())[0]
            victim.write_bytes(victim.read_bytes() + b' ')
            return out
        self.world.builder = tamper
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['staged-object-mismatch']))
        self.assertEqual(self.remote_mutations(), [c for c in self.world.calls if c[0] == 'cf' and c[4] == tm.STATUS_KEY])

    def test_the_state_directory_must_be_private_and_outside_git(self):
        os.chmod(self.state, 0o755)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(tm.main(['--state-dir', str(self.state)], commands=self.world, http=self.world, clock=self.clock), 1)
        os.chmod(self.state, 0o700)
        (Path(self.tmp.name) / '.git').mkdir()
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(tm.main(['--state-dir', str(self.state)], commands=self.world, http=self.world, clock=self.clock), 1)
        self.assertEqual(self.world.calls, [])

    def test_an_unmarked_clone_is_never_touched(self):
        (self.state / 'repo' / '.git').mkdir(parents=True)
        code, result = self.main()
        self.assertEqual(result['status']['errors'], ['clone-unmanaged'])
        self.assertFalse(any(c[0] == 'git' for c in self.world.calls))

    def test_an_interrupted_clone_is_retried_inside_its_own_marked_staging_directory(self):
        self.world.clone_fail_once = True
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['clone-failed']))
        self.assertFalse((self.state / 'repo').exists())
        self.assertTrue((self.state / tm.CLONE_STAGING / tm.STAGING_MARKER).is_file())
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))
        self.assertFalse((self.state / tm.CLONE_STAGING).exists())
        self.assertTrue((self.state / 'repo' / '.git' / tm.CLONE_MARKER).is_file())

    def test_a_staging_directory_without_our_marker_is_never_deleted(self):
        foreign = self.state / tm.CLONE_STAGING
        foreign.mkdir(mode=0o700)
        (foreign / 'notes.txt').write_text('not the runner\'s')
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['clone-staging-unmanaged']))
        self.assertEqual((foreign / 'notes.txt').read_text(), 'not the runner\'s')
        self.assertFalse(any(c[0] == 'git' for c in self.world.calls))

    def test_check_mode_reports_a_pending_activation_and_touches_nothing(self):
        self.world.checks = lambda commit: None
        code, _ = self.main('--publish')
        self.assertEqual(code, 3)
        self.world.calls.clear()
        self.world.http_calls.clear()
        code, result = self.main()
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['inflight-needs-publish-run']))
        self.assertEqual(self.world.calls, [])
        self.assertEqual(self.world.http_calls, [])


class Publish(Run):
    def test_publish_checkpoints_stages_commits_and_verifies(self):
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))
        w = self.world
        self.assertEqual(w.served, w.candidate_bytes)
        self.assertEqual(w.pushed, [OURS])
        registry = json.loads(w.bucket[tm.RETAINED_KEY])
        # Release 0 and the served release carried, two releases older than 30 days and outside the latest 3 dropped.
        self.assertEqual([r['releaseId'] for r in registry['releases']],
                         [LEGACY_ID, '000392-' + '2' * 16, DEPLOYED['releaseId'], CANDIDATE_ID])
        self.assertEqual(w.bucket[f'{tm.MANIFESTS_PREFIX}{CANDIDATE_ID}.json'], w.candidate_bytes)
        status = json.loads(w.bucket[tm.STATUS_KEY])
        self.assertEqual((status['outcome'], status['active'], status['candidate']), ('published', CANDIDATE_ID, CANDIDATE_ID))
        # Readiness precheck before the checkpoint, the one checkpoint before any object was staged, objects before the push.
        readiness = [h for h in w.http_calls if h[1] == APP + tm.READINESS_PATH]
        posts = [h for h in w.http_calls if h[0] == 'POST']
        self.assertEqual([h[1] for h in posts], [APP + '/api/admin/twin/checkpoint'])
        self.assertLess(w.http_calls.index(readiness[0]), w.http_calls.index(posts[0]))
        self.assertFalse(any('/api/admin/recovery/' in h[1] for h in w.http_calls))
        staged = [i for i, c in enumerate(w.calls) if c[0] == 'cf' and c[3] == 'put' and c[4] != tm.STATUS_KEY]
        self.assertEqual(len(w.checkpoint_calls), 1)
        self.assertTrue(staged and min(staged) >= w.checkpoint_calls[0])
        order = [i for i, c in enumerate(w.calls) if c[0] == 'cf' and c[3] == 'put' and c[4].startswith(tm.CHUNK_PREFIX)]
        push = next(i for i, c in enumerate(w.calls) if c[0] == 'git' and 'push' in c)
        self.assertLess(max(order), push)
        # Access credentials only ever go to the app origin, never following a redirect.
        for method, url, headers, follow, _ in w.http_calls:
            if 'CF-Access-Client-Id' in headers:
                self.assertTrue(url.startswith(APP + '/api/admin/'), url)
                self.assertFalse(follow)
        # The receipt is kept in the run's own directory and in the run's result.
        receipt = {'key': CHECKPOINT_KEY, 'sha256': CHECKPOINT_SHA, 'releaseId': DEPLOYED['releaseId']}
        saved = json.loads(next(self.state.glob('runs/*/checkpoint.json')).read_text())
        self.assertEqual({k: saved[k] for k in receipt}, receipt)
        self.assertEqual(saved['servedReleaseId'], DEPLOYED['releaseId'])
        self.assertEqual(result['checkpoint'], receipt)
        self.assertFalse((self.state / 'snapshots').exists())
        self.assertIsNone(self.inflight())
        self.assertEqual(json.loads((self.state / 'last-good.json').read_text())['releaseId'], CANDIDATE_ID)
        self.assertFalse(any('--no-verify' in c for c in w.calls))
        self.assert_no_secrets_leaked()

    def test_partitions_sharing_one_content_address_are_staged_and_retained_once(self):
        self.world.duplicate_parts = True
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        manifest = json.loads(self.world.candidate_bytes)
        chunks = manifest['zet']['chunks']
        self.assertEqual((chunks[0]['hash'], chunks[0]['part'], chunks[1]['part']), (chunks[1]['hash'], '00', '01'))
        # Every part reference stays in the manifest; the shared object is uploaded once and retained once.
        self.assertEqual(len(chunks), 33)
        puts = [c[4] for c in self.chunk_puts()]
        self.assertEqual(len(puts), len(set(puts)))
        self.assertEqual(len(puts), 32)
        registry = json.loads(self.world.bucket[tm.RETAINED_KEY])
        entry = next(r for r in registry['releases'] if r['releaseId'] == CANDIDATE_ID)
        self.assertEqual(entry['chunks'], list(dict.fromkeys(c['hash'] for c in chunks)))
        self.assertEqual(tm.decode_retained(registry), registry)

    def test_conflicting_staged_entries_for_one_content_address_are_refused(self):
        self.world.duplicate_parts = True
        original = self.world.builder
        def conflicting(argv):
            out = original(argv)
            stage = self.world.repo / tm.STAGING_DIR / CANDIDATE_ID
            doc = json.loads((stage / 'objects.json').read_text())
            doc['objects'][1] = {**doc['objects'][1], 'file': doc['objects'][1]['file'].replace('.json', '.copy.json')}
            (stage / 'objects.json').write_text(json.dumps(doc))
            return out
        self.world.builder = conflicting
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['staged-object-mismatch']))
        self.assertEqual(self.world.pushed, [])

    def test_release0_is_bootstrapped_only_when_no_release_is_known(self):
        self.world.served = None
        del self.world.bucket[tm.RETAINED_KEY]
        legacy, bodies = chunks('legacy')
        self.world.bucket[tm.CATALOGUE_KEY] = json.dumps({'sources': [{'id': 'zet-schedule', 'status': 'live', 'chunks': legacy}]}).encode()
        for c, b in zip(legacy, bodies):
            self.world.bucket[f'{tm.CHUNK_PREFIX}{c["hash"]}.json'] = b
        code, result = self.main('--publish')
        self.assertEqual(result['outcome'], 'published', result['status']['errors'])
        registry = json.loads(self.world.bucket[tm.RETAINED_KEY])
        release0 = registry['releases'][0]
        self.assertTrue(release0['releaseId'].startswith(tm.RELEASE0_PREFIX))
        self.assertEqual(release0['chunks'], [c['hash'] for c in legacy])
        self.assertIn(f'{tm.MANIFESTS_PREFIX}{release0["releaseId"]}.json', self.world.bucket)

    def test_an_absent_registry_with_a_known_release_fails_closed(self):
        del self.world.bucket[tm.RETAINED_KEY]
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['retained-missing']))
        self.assertNotIn(tm.RETAINED_KEY, self.world.bucket)
        self.assertEqual(self.world.pushed, [])

    def test_a_registry_read_error_is_never_taken_for_absence(self):
        for err in (b'Authentication error [code: 10000]', b'The specified bucket does not exist', b'not found: HTTP 503',
                    b'route not found', b'connection reset by peer'):
            with self.subTest(err=err):
                self.fresh()
                before = self.world.bucket[tm.RETAINED_KEY]
                self.world.r2_get_fault = {tm.RETAINED_KEY: (1, err)}
                code, result = self.main('--publish')
                self.assertEqual((code, result['status']['errors']), (1, ['r2-get-failed']))
                self.assertEqual(self.world.bucket[tm.RETAINED_KEY], before)
                self.assertEqual(self.world.pushed, [])

    def test_an_unreadable_registry_fails_closed(self):
        self.world.bucket[tm.RETAINED_KEY] = b'{"schema": 1, "releases": [{"releaseId": "x"}]}'
        code, result = self.main('--publish')
        self.assertEqual(result['status']['errors'], ['retained-unreadable'])
        self.assertEqual(self.world.pushed, [])

    def test_a_registry_without_release0_fails_closed_once_a_release_is_known(self):
        self.world.bucket[tm.RETAINED_KEY] = json.dumps({'schema': 1, 'releases': REGISTRY['releases'][1:]}).encode()
        code, result = self.main('--publish')
        self.assertEqual(result['status']['errors'], ['release0-missing'])
        self.assertEqual(self.world.pushed, [])

    def test_a_mismatched_r2_readback_stops_before_activation(self):
        self.world.corrupt_chunk_put = True
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['r2-readback-mismatch']))
        self.assertEqual(self.world.pushed, [])

    def test_an_existing_object_with_other_bytes_is_never_overwritten(self):
        manifest, _ = release(CANDIDATE_ID, ZIP_SHA, '2026-12-11T23:00:00.000Z', 'new')
        key = f'{tm.CHUNK_PREFIX}{manifest["zet"]["chunks"][0]["hash"]}.json'
        self.world.bucket[key] = b'other bytes'
        code, result = self.main('--publish')
        self.assertEqual(result['status']['errors'], ['r2-existing-mismatch'])
        self.assertEqual(self.world.bucket[key], b'other bytes')
        self.assertEqual(self.world.pushed, [])

    def test_a_failed_or_malformed_checkpoint_aborts_before_staging(self):
        for answer, error in ((lambda w: (500, {'error': 'internal'}), 'checkpoint-unavailable'),
                              (lambda w: (503, None), 'checkpoint-unavailable'),
                              (lambda w: (404, {'error': 'not-found'}), 'checkpoint-http-404'),
                              (lambda w: (302, None), 'access-denied'),
                              (lambda w: (200, {'key': CHECKPOINT_KEY, 'sha256': CHECKPOINT_SHA}), 'checkpoint-receipt-invalid'),
                              (lambda w: (200, {'snapshotId': 'x', 'exported': True}), 'checkpoint-receipt-invalid'),
                              (lambda w: (200, None), 'checkpoint-response-invalid')):
            with self.subTest(error=error):
                self.fresh()
                self.world.checkpoint_answer = answer
                code, result = self.main('--publish')
                self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', [error]))
                self.assertEqual(self.chunk_puts(), [])
                self.assertEqual(self.world.pushed, [])
                self.assertEqual(list(self.state.glob('runs/*/checkpoint.json')), [])
                self.assertNotIn(FINGERPRINT, self.failed())  # the twin's trouble is not the candidate's

    def test_a_transient_checkpoint_failure_is_retried_within_the_run(self):
        answers = [(503, None), (500, None)]
        self.world.checkpoint_answer = lambda w: answers.pop(0) if answers else (200, {'key': CHECKPOINT_KEY, 'sha256': CHECKPOINT_SHA, 'releaseId': None})
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertEqual(len(self.world.checkpoint_calls), 3)
        self.assertEqual(result['checkpoint']['releaseId'], None)

    def test_check_mode_never_takes_a_checkpoint(self):
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))
        self.assertEqual(self.world.checkpoint_calls, [])

    def test_unknown_evidence_exit_does_not_block_the_recovered_candidate(self):
        self.world.join_exits = [70, 70, 70]
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-joins-unavailable']))
        self.assertNotIn(FINGERPRINT, self.failed())
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))

    def test_a_group_readable_access_env_is_refused(self):
        os.chmod(self.access, 0o640)
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['access-env-insecure']))
        self.assertEqual(self.world.pushed, [])

    def test_a_live_app_without_the_readiness_contract_is_never_pushed_to(self):
        for answer, error in ((lambda w: (404, None), 'precheck-readiness-missing'),
                              (lambda w: (302, None), 'precheck-readiness-access-denied'),
                              (lambda w: (200, {'ok': True}), 'precheck-readiness-invalid'),
                              (lambda w: (200, readiness_doc(w.served_id(), ready=False)), 'precheck-readiness-not-ready')):
            with self.subTest(error=error):
                self.fresh()
                self.world.readiness = answer
                code, result = self.main('--publish')
                self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', [error]))
                self.assertEqual(self.chunk_puts(), [])
                self.assertFalse(any(h[0] == 'POST' for h in self.world.http_calls))
                self.assertEqual(self.world.pushed, [])

    def test_main_moved_by_a_human_is_not_committed_over(self):
        self.world.move_main_at_fetch = 2  # the re-fetch just before the commit
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['main-moved']))
        self.assertEqual(self.world.pushed, [])
        self.assertFalse(any(c[0] == 'git' and 'commit' in c for c in self.world.calls))

    def test_a_non_fast_forward_push_is_failed_with_nothing_activated(self):
        self.world.push_plan = ['reject']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', ['push-rejected']))
        self.assertIsNone(self.inflight())
        self.assertEqual((self.world.pushed, self.reverts()), ([], []))

    def test_pre_push_work_past_its_budget_is_stopped_unpushed_and_not_blamed(self):
        self.world.delay = slow_pre_push(25 * 60, 25 * 60)  # 50 minutes of work, 48 available before the reserve
        code, result = self.main('--publish')
        self.assertEqual((code, result['status']['errors']), (1, ['budget-exhausted']))
        self.assertEqual(self.world.pushed, [])
        self.assertEqual(self.failed(), [])
        self.assertLessEqual((self.clock.t - self.run_started).total_seconds(), tm.RUN_BUDGET - tm.POST_PUSH_RESERVE)


class Activation(Run):
    def test_post_push_transport_failures_leave_a_pending_activation_and_never_revert(self):
        endpoints = {'manifest': '/data/transit-release.json', 'catalogue': '/api/city/manifest',
                     'readiness': tm.READINESS_PATH, 'chunk': '/api/city/chunks/'}
        expected = {'manifest': 'activation-manifest-unavailable', 'catalogue': 'activation-catalogue-unavailable',
                    'readiness': 'activation-readiness-unavailable', 'chunk': 'activation-chunk-unavailable'}
        for name, path in endpoints.items():
            for fault in ('raise', 503, 429, 'hang'):
                with self.subTest(endpoint=name, fault=fault):
                    self.fresh()
                    self.world.http_fault = (lambda p, f: lambda method, url: f if self.world.pushed and (APP + p) in url else None)(path, fault)
                    code, result = self.main('--publish')
                    self.assert_pending_activation(code, result, expected[name])
                    self.assertLessEqual((self.clock.t - self.run_started).total_seconds(), tm.RUN_BUDGET)

    def test_a_push_that_lands_but_reports_an_error_is_still_activated(self):
        self.world.push_plan = ['fail-after-landing']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))

    def test_an_unknown_or_pending_build_never_reverts_early(self):
        cases = {'gh-failing': lambda commit: None,
                 'check-absent': lambda commit: [],
                 'other-check-only': lambda commit: [{'id': 1, 'name': 'Some other check', 'status': 'completed', 'conclusion': 'failure'}],
                 'pending': lambda commit: [{'id': 1, 'name': tm.CHECK_NAME, 'status': 'in_progress', 'conclusion': None}],
                 'cancelled': lambda commit: [{'id': 1, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'cancelled'}],
                 'garbage': lambda commit: 'not a list'}
        errors = {'gh-failing': 'activation-build-unknown', 'check-absent': 'activation-build-unknown',
                  'other-check-only': 'activation-build-unknown', 'pending': 'activation-build-pending',
                  'cancelled': 'activation-build-unknown', 'garbage': 'activation-build-unknown'}
        for name, checks in cases.items():
            with self.subTest(case=name):
                self.fresh()
                self.world.checks = checks
                code, result = self.main('--publish')
                self.assert_pending_activation(code, result, errors[name])
                waited = (self.clock.t - self.run_started).total_seconds()
                self.assertGreaterEqual(waited, tm.BUILD_WAIT - tm.BUILD_POLL)
                self.assertLessEqual(waited, tm.RUN_BUDGET)

    def test_the_latest_check_attempt_decides(self):
        self.world.checks = lambda commit: [
            {'id': 7, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'failure'},
            {'id': 9, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'success'}]
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))

    def test_a_pending_activation_resumes_through_the_full_gate(self):
        self.world.checks = lambda commit: None
        code, result = self.main('--publish')
        self.assert_pending_activation(code, result, 'activation-build-unknown')
        # The check is now green and the static manifest is the candidate's, but readiness is absent: still pending.
        self.world.checks = None
        self.world.readiness = lambda w: (404, None)
        self.world.calls.clear()
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['activation-readiness-missing']))
        self.assertEqual(self.world.served, self.world.candidate_bytes)
        self.assertFalse(any(c[0] in ('node', 'npm') for c in self.world.calls))
        self.assertFalse((self.state / 'last-good.json').exists())
        # Readiness answers: the same gate passes, and only now is the release published.
        self.world.readiness = None
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))
        self.assertIsNone(self.inflight())
        self.assertEqual(json.loads((self.state / 'last-good.json').read_text())['releaseId'], CANDIDATE_ID)
        self.assertEqual(self.world.pushed, [OURS])

    def test_a_resumed_activation_that_proves_bad_is_reverted(self):
        self.world.checks = lambda commit: None
        self.world.serve_on_success = False
        self.main('--publish')
        self.world.checks = None
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'reverted', ['activation-manifest-not-served']))
        self.assertEqual(self.world.pushed, [OURS, REVERT])

    def test_converging_durable_objects_are_waited_for_not_reverted(self):
        self.world.converging = 14  # 14 polls x 20 s: the deferral nearly runs out before every component agrees
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))
        self.assertEqual(self.reverts(), [])

    def test_durable_objects_that_never_converge_leave_it_pending(self):
        self.world.converging = 10_000
        code, result = self.main('--publish')
        self.assert_pending_activation(code, result, 'activation-readiness-converging')

    def test_one_bad_chunk_read_is_retried_not_reverted(self):
        state = {'bad': 1}

        def fault(method, url):
            if self.world.pushed and '/api/city/chunks/' in url and state['bad']:
                state['bad'] -= 1
                return 404
            return None
        self.world.http_fault = fault
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))

    def test_a_confirmed_bad_activation_reverts_only_after_the_deferral(self):
        for setup, error in ((lambda w: setattr(w, 'serve_on_success', False), 'activation-manifest-not-served'),
                             (lambda w: setattr(w, 'readiness', lambda w2: (200, readiness_doc(DEPLOYED['releaseId'], version=f'v{w2.version}'))),
                              'activation-readiness-other-release')):
            with self.subTest(error=error):
                self.fresh()
                setup(self.world)
                code, result = self.main('--publish')
                self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'reverted', [error]))
                self.assertEqual(self.world.pushed, [OURS, REVERT])
                self.assertGreaterEqual((self.world.pushed_at[1] - self.world.pushed_at[0]).total_seconds(), tm.READY_DEFER)
                self.assertEqual(self.world.served, DEPLOYED_BYTES)
                self.assertIn(FINGERPRINT, self.failed())
                self.assertIsNone(self.inflight())

    def test_a_kill_after_the_push_landed_is_resumed(self):
        self.world.push_plan = ['kill-after']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['interrupted']))
        self.assertEqual(self.inflight()['state'], 'pushing')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))
        self.assertEqual(self.world.pushed, [OURS])

    def test_a_kill_before_the_push_landed_is_settled_as_never_pushed(self):
        self.world.push_plan = ['kill-before']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (3, 'activation-pending'))
        self.assertEqual(self.inflight()['state'], 'pushing')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', ['push-not-landed']))
        self.assertIsNone(self.inflight())
        self.assertEqual((self.world.pushed, self.reverts()), ([], []))

    def test_sigterm_while_waiting_for_the_build_keeps_the_inflight_state(self):
        self.world.kill_on = lambda argv: argv[0] == 'gh'
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['interrupted']))
        self.assertEqual(self.inflight()['state'], 'activating')
        local = json.loads((self.state / 'status.json').read_text())
        self.assertEqual((local['outcome'], local['inflight']), ('activation-pending', 'activating'))
        gh = max(i for i, c in enumerate(self.world.calls) if c[0] == 'gh')
        self.assertFalse(any(c[0] == 'cf' for c in self.world.calls[gh + 1:]))  # no heartbeat on the way out
        self.assertEqual(signal.getsignal(signal.SIGTERM), signal.SIG_DFL)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'))

    def test_sigterm_before_the_push_is_a_plain_failure_and_blames_nothing(self):
        self.world.kill_on = lambda argv: argv[:2] == ['npm', 'test']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', ['interrupted']))
        self.assertIsNone(self.inflight())
        self.assertEqual((self.world.pushed, self.failed()), ([], []))

    def test_a_crash_after_the_push_is_pending_not_failed(self):
        original = tm.Maintenance.serve_gate
        tm.Maintenance.serve_gate = lambda *a, **k: 1 / 0
        try:
            code, result = self.main('--publish')
        finally:
            tm.Maintenance.serve_gate = original
        self.assert_pending_activation(code, result, 'internal-error')

    def test_a_pending_activation_expires_to_a_human_without_reverting(self):
        self.world.checks = lambda commit: None
        self.main('--publish')
        self.clock.sleep(25 * 3600)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['pending-expired']))
        self.assertEqual(self.inflight()['state'], 'manual')
        self.assertEqual(self.reverts(), [])
        self.world.calls.clear()
        code, _ = self.main('--publish')
        self.assertEqual(code, 2)
        self.assertFalse(any(c[0] in ('git', 'node', 'npm', 'gh') for c in self.world.calls))

    def test_an_unfinished_legacy_activation_stops_the_next_run(self):
        (self.state / 'inflight.json').write_text(json.dumps({'commit': 'c' * 40, 'releaseId': CANDIDATE_ID}))
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (2, 'manual-recovery-required'))
        self.assertFalse(any(c[0] in ('node', 'npm') for c in self.world.calls))


class GateOutcomes(Run):
    """Review B4: only a demonstrated candidate defect blocks the (archive, tree) fingerprint."""

    def test_an_evidence_exit_outside_the_convention_is_unavailable_never_a_block(self):
        # Review S3: exit 70 (EX_SOFTWARE) from the join tool, then the tool recovers.
        self.world.join_exits = [70, 70, 70]
        code, result = self.main()
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', ['gate-joins-unavailable']))
        self.assertEqual(self.world.join_calls, tm.EVIDENCE_ATTEMPTS)
        self.assertEqual(self.failed(), [])
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])
        self.assertEqual(self.world.join_calls, tm.EVIDENCE_ATTEMPTS + 1)
        # The same for the acceptance command; and a single odd exit is retried within the run.
        self.world.gate_exits = {'accept': [70]}
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])
        for rc in (5, 70, 123):
            self.assertEqual(tm.gate_failure(rc, evidence=True), 'unavailable')
            self.assertEqual(tm.gate_failure(rc, evidence=False), 'candidate')
        self.assertEqual(tm.gate_failure(1, evidence=True), 'candidate')

    def test_no_gate_sees_a_previous_build_output(self):
        # A previous candidate's app/dist (the Worker test pool serves it as ASSETS) and wrangler state left behind.
        self.world.stale_dist = True
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])
        self.assertEqual(self.world.dist_seen_by_test, [False])
        self.assertFalse((self.state / 'repo' / '.wrangler').exists())

    def later(self, seconds, *flags):
        self.clock.sleep(seconds)
        return self.main(*flags)

    def test_unavailable_join_evidence_is_retried_within_the_run_and_never_blocks(self):
        # One R2 read failure in the live-recording gate (the reviewer's reproduction), then the service recovers.
        self.world.join_exits = [4]
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])
        self.assertEqual(self.world.join_calls, 2)
        self.assertEqual(self.failed(), [])
        # Unavailable on every attempt of a run: that run fails, the next one (six hours later) builds and passes.
        self.world.join_exits, self.world.join_calls = [4, 4, 4], 0
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'failed', ['gate-joins-unavailable']))
        self.assertEqual(self.world.join_calls, tm.EVIDENCE_ATTEMPTS)
        self.assertEqual(self.failed(), [])
        code, result = self.later(6 * 3600, '--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])

    def test_insufficient_evidence_is_retried_run_after_run_without_ever_blocking(self):
        self.world.join_exits = [3, 3, 3]
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-joins-insufficient']))
        self.world.join_exits = [3, 3, 3]
        # Days later (the fake archive's departures stay valid for about two weeks), still retried, never blocked.
        code, result = self.later(4 * 86400)
        self.assertEqual((code, result['status']['errors']), (1, ['gate-joins-insufficient']))
        self.assertEqual(self.failed(), [])
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))

    def test_a_demonstrated_join_regression_blocks_the_candidate(self):
        self.world.join_exits = [1]
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-joins']))
        self.assertEqual(self.world.join_calls, 1)
        self.assertEqual(self.failed(), [FINGERPRINT])
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome']), (0, 'blocked-failed-candidate'))
        self.assertEqual(self.world.join_calls, 1)

    def test_a_gate_block_holds_only_while_the_gates_that_demonstrated_it_are_the_same(self):
        self.world.gate_exits = {'accept': [1]}
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-acceptance']))
        code, result = self.later(6 * 3600)
        self.assertEqual(result['outcome'], 'blocked-failed-candidate')
        config = json.loads((self.state / 'config.json').read_text())
        config['acceptanceCommand'] = ['npm', 'run', 'accept:fixed']
        (self.state / 'config.json').write_text(json.dumps(config))
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])

    def test_an_acceptance_command_without_evidence_and_a_killed_test_run_are_not_the_candidates(self):
        self.world.gate_exits = {'accept': [4, 4, 4]}
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-acceptance-unavailable']))
        self.world.gate_exits = {'test': [137]}
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['status']['errors']), (1, ['gate-test-infrastructure']))
        self.world.gate_exits = {'accept': [2]}
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['status']['errors']), (1, ['gate-acceptance-usage']))
        self.assertEqual(self.failed(), [])
        # A failing test run (exit 1) is the candidate's.
        self.world.gate_exits = {'test': [1]}
        code, result = self.later(6 * 3600)
        self.assertEqual((code, result['status']['errors']), (1, ['gate-test']))
        self.assertEqual(self.failed(), [FINGERPRINT])

    def test_a_few_red_test_files_get_one_rerun_of_exactly_those(self):
        # A load timeout: two files red in the full run, green alone.
        self.world.red_test_files = ['test/app/wall-fit-0929.test.ts', 'test/scripts/artefacts-consistent.test.ts']
        self.world.gate_exits = {'test': [1, 0]}
        code, result = self.main()
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'), result['status']['errors'])
        reruns = [c for c in self.world.calls if c[:2] == ['npm', 'test'] and f'--maxWorkers={tm.TEST_RERUN_WORKERS}' in c]
        self.assertEqual(reruns, [['npm', 'test', '--', f'--maxWorkers={tm.TEST_RERUN_WORKERS}', *self.world.red_test_files]])
        self.assertEqual(result['testRerun'], {'files': self.world.red_test_files, 'exit': 0})
        self.assertEqual(self.failed(), [])

    def test_a_red_rerun_is_the_candidates_and_a_broken_one_is_not(self):
        self.world.red_test_files = ['test/scripts/gtfs-shapes.test.ts']
        self.world.gate_exits = {'test': [1, 1]}
        code, result = self.main()
        self.assertEqual((code, result['status']['errors']), (1, ['gate-test']))
        self.assertEqual(result['testRerun'], {'files': ['test/scripts/gtfs-shapes.test.ts'], 'exit': 1})
        self.assertEqual(self.failed(), [FINGERPRINT])
        self.world.gate_exits = {'test': [1, 137]}
        code, result = self.main('--retry-failed')
        self.assertEqual((code, result['status']['errors']), (1, ['gate-test-infrastructure']))

    def test_no_rerun_without_a_usable_report_or_for_many_red_files(self):
        cases = [None,                                                      # no report written
                 [f'test/t{i}.test.ts' for i in range(tm.TEST_RERUN_MAX_FILES + 1)],  # too many to be load
                 ['/etc/passwd'],                                          # outside the clone
                 ['scripts/evil.mjs'],                                     # not a test file
                 []]                                                       # red without a red file
        for files in cases:
            with self.subTest(files=files):
                self.world.calls.clear()
                self.world.red_test_files = files
                self.world.gate_exits = {'test': [1, 0]}
                code, result = self.main('--retry-failed')
                self.assertEqual((code, result['status']['errors']), (1, ['gate-test']))
                self.assertFalse(any(f'--maxWorkers={tm.TEST_RERUN_WORKERS}' in c for c in self.world.calls))
                self.assertNotIn('testRerun', result)

    def test_failed_test_files_reads_only_failed_entries_inside_the_clone(self):
        repo = self.state / 'repo'
        report = self.state / 'r.json'
        report.write_text(json.dumps({'testResults': [
            {'name': str(repo / 'test/b.test.ts'), 'status': 'failed'}, {'name': str(repo / 'test/a.test.ts'), 'status': 'failed'},
            {'name': str(repo / 'test/c.test.ts'), 'status': 'passed'}, {'name': str(repo / 'test/d.test.ts'), 'status': 'skipped'}]}))
        self.assertEqual(tm.failed_test_files(report, repo), ['test/a.test.ts', 'test/b.test.ts'])
        for bad in ['not json', '[]', '{"testResults": [{"status": "failed"}]}',
                    json.dumps({'testResults': [{'name': str(repo / 'test/../../x.test.ts'), 'status': 'failed'}]})]:
            report.write_text(bad)
            self.assertIsNone(tm.failed_test_files(report, repo), bad)
        self.assertIsNone(tm.failed_test_files(self.state / 'missing.json', repo))

    def test_a_reverted_tree_stays_blocked_whatever_the_gates(self):
        self.world.build_ok = False
        code, result = self.main('--publish')
        self.assertEqual(result['outcome'], 'reverted')
        (self.state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['npm', 'run', 'accept:other'], 'accountId': ACCOUNT}))
        self.world.build_ok = True
        code, result = self.later(6 * 3600, '--publish')
        self.assertEqual((code, result['outcome']), (0, 'blocked-failed-candidate'))


FOREIGN = '0b0b0b0b-1c1c-4d4d-8e8e-9f9f9f9f9f9f'


CONTRACTS = {name: f for name, f in json.loads((SCRIPT.parents[1] / 'test' / 'fixtures' / 'transit-readiness-contract.json').read_text()).items()
             if not name.startswith('_')}


class ReadinessContractJoin(Run):
    """Review B2: the Worker's actual contract (test/fixtures/transit-readiness-contract.json, pinned on the Worker
    side by test/city/transit-health.workers.test.ts) decides the activation. An observation the Worker could not
    make keeps it pending; only a proven missing or corrupt shard, or another release served, reverts."""

    def serve_after_push(self, name):
        doc = CONTRACTS[name]['contract']
        self.assertEqual(CONTRACTS[name]['release'], CANDIDATE_ID)
        # Before the push the live release answers healthy; from the push on, the candidate's scenario document.
        self.world.readiness = lambda w: (200, doc) if w.origin_main.startswith('c') else (200, readiness_doc(w.served_id(), version=f'v{w.version}'))

    def test_the_runner_reaches_the_pinned_verdict_on_every_worker_scenario(self):
        self.assertGreaterEqual(len(CONTRACTS), 10)
        for name, f in CONTRACTS.items():
            with self.subTest(scenario=name):
                self.assertEqual(tm.readiness_verdict(f['contract'], f['release'])[0], f['verdict'])

    def test_a_manifest_body_that_cannot_be_read_keeps_a_healthy_activation_pending(self):
        # Review B2 residual: the front's ASSETS body stream fails; the Durable Objects read the release fine.
        self.assertEqual(CONTRACTS['release-front-body-unreadable']['contract']['components']['front']['error'], 'transit-release-body-unreadable')
        self.serve_after_push('release-front-body-unreadable')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['activation-readiness-unknown']))
        self.assertEqual(self.reverts(), [])
        self.serve_after_push('release-ready')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertEqual(self.world.pushed, [OURS])

    def test_a_transient_store_failure_keeps_a_healthy_activation_pending_and_never_reverts(self):
        # The reviewer's reproduction: R2 throws inside the readiness endpoint; manifest, catalogue and chunks are fine.
        self.serve_after_push('release-departures-store-unavailable')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['activation-readiness-unknown']))
        self.assertEqual(self.world.pushed, [OURS])
        self.assertEqual(self.reverts(), [])
        self.assertNotIn(FINGERPRINT, self.failed())
        # The store answers again: the next run resumes and publishes the same commit.
        self.serve_after_push('release-ready')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertEqual(self.world.pushed, [OURS])

    def test_no_unobservable_scenario_ever_reverts(self):
        for name, f in CONTRACTS.items():
            if f['verdict'] not in ('unknown', 'converging'):
                continue
            with self.subTest(scenario=name):
                self.fresh()
                self.serve_after_push(name)
                code, result = self.main('--publish')
                self.assertEqual((code, result['outcome']), (3, 'activation-pending'), result['status']['errors'])
                self.assertEqual(self.reverts(), [])

    def test_proven_missing_or_corrupt_shards_and_another_release_still_revert(self):
        for name, error in (('release-shard-missing', 'activation-readiness-not-ready'), ('release-shard-corrupt', 'activation-readiness-not-ready'),
                            ('release-catalogue-object-on-release-0', 'activation-readiness-other-release')):
            with self.subTest(scenario=name):
                self.fresh()
                self.serve_after_push(name)
                code, result = self.main('--publish')
                self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'reverted', [error]))
                self.assertEqual(len(self.world.pushed), 2)
                # Only after the Durable Object deferral and three confirmations.
                self.assertGreaterEqual((self.world.pushed_at[1] - self.world.pushed_at[0]).total_seconds(), tm.READY_DEFER)


class PendingExpiry(Run):
    def test_a_resume_that_keeps_failing_becomes_manual_after_24_hours_without_reverting(self):
        # Review S2: the push landed, the run was killed; a day later the resume's fetch fails.
        self.world.push_plan = ['kill-after']
        code, result = self.main('--publish')
        self.assertEqual(result['outcome'], 'activation-pending')
        self.clock.sleep(23 * 3600)
        original = self.world.run
        def fetch_error(argv, cwd, timeout):
            if argv[0] == 'git' and 'fetch' in argv:
                return 128, b'', b'temporary network failure'
            return original(argv, cwd, timeout)
        self.world.run = fetch_error
        code, result = self.main('--publish')  # 23 h: still pending, the same durable state
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'activation-pending', ['fetch-failed']))
        self.assertEqual(self.inflight()['state'], 'pushing')
        self.clock.sleep(2 * 3600)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['pending-expired']))
        self.assertEqual(self.inflight()['state'], 'manual')
        self.assertEqual(self.inflight()['lastCode'], 'fetch-failed')
        self.assertEqual(self.reverts(), [])
        self.assertEqual(self.world.pushed, [OURS])
        # A manual record stays manual: later runs touch nothing remote.
        self.world.run = original
        calls = len(self.world.calls)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (2, 'manual-recovery-required'))
        self.assertFalse(any(c[0] == 'git' and 'push' in c for c in self.world.calls[calls:]))

    def test_an_internal_error_on_resume_also_expires(self):
        self.world.push_plan = ['kill-after']
        self.main('--publish')
        self.clock.sleep(25 * 3600)
        with mock.patch.object(tm.Maintenance, 'attach_clone', side_effect=RuntimeError('disk')):
            code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['pending-expired']))
        self.assertEqual(self.inflight()['lastCode'], 'internal-error')
        self.assertEqual(self.reverts(), [])


class Rollback(Run):
    def test_a_failed_build_reverts_only_our_own_head_and_the_revert_head_stays_blocked(self):
        self.world.build_ok = False
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'reverted', ['activation-build-failed']))
        self.assertEqual(self.world.pushed, [OURS, REVERT])
        self.assertEqual(self.world.served, DEPLOYED_BYTES)
        self.assertEqual(self.failed(), [FINGERPRINT])
        # main is now the real revert commit (not reset by hand): same archive, same tree, so blocked.
        self.assertEqual(self.world.origin_main, REVERT)
        calls = len(self.world.calls)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'blocked-failed-candidate'))
        self.assertEqual(result['base'], REVERT)
        self.assertFalse(any(c[0] in ('node', 'npm') or 'push' in c for c in self.world.calls[calls:]))
        self.assertEqual(self.world.pushed, [OURS, REVERT])

    def test_a_failed_build_under_a_moved_head_needs_a_human(self):
        self.world.build_ok, self.world.human_push_after_ours = False, True
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['main-moved-past-activation']))
        self.assertEqual(self.world.pushed, [OURS])
        self.assertEqual(self.world.origin_main, HUMAN)
        self.assertEqual(self.reverts(), [])
        self.assertEqual(self.inflight()['state'], 'manual')

    def test_a_bad_activation_under_a_concurrent_human_head_is_never_reverted(self):
        self.world.serve_on_success, self.world.human_push_after_ours = False, True
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (2, 'manual-recovery-required'))
        self.assertEqual((self.world.pushed, self.reverts(), self.world.origin_main), ([OURS], [], HUMAN))

    def test_a_human_push_racing_the_revert_needs_a_human(self):
        self.world.build_ok = False
        self.world.push_plan = ['ok', 'human-then-reject']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['main-moved-during-revert']))
        self.assertEqual((self.world.pushed, self.world.origin_main), ([OURS], HUMAN))

    def test_a_failed_revert_push_on_our_own_head_is_retried_next_run(self):
        self.world.build_ok = False
        self.world.push_plan = ['ok', 'reject']
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'revert-pending', ['revert-push-failed']))
        self.assertEqual(self.inflight()['state'], 'revert-due')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (1, 'reverted'))
        self.assertEqual(self.world.pushed, [OURS, 'd' * 39 + '3'])
        self.assertIsNone(self.inflight())

    def test_a_revert_whose_build_is_pending_is_verified_by_the_next_run(self):
        self.world.build_ok = False
        self.world.checks = lambda commit: ([{'id': 1, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'failure'}]
                                            if commit.startswith('c') else
                                            [{'id': 1, 'name': tm.CHECK_NAME, 'status': 'queued', 'conclusion': None}])
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (3, 'revert-pending', ['revert-build-pending']))
        self.assertEqual(self.inflight()['state'], 'reverting')
        self.world.checks = None
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (1, 'reverted', ['activation-build-failed']))
        self.assertEqual(self.world.pushed, [OURS, REVERT])

    def test_a_revert_that_does_not_restore_the_previous_release_needs_a_human(self):
        self.world.build_ok = False
        # After the push the Durable Objects keep claiming the candidate, even once the revert is deployed.
        self.world.readiness = lambda w: (200, readiness_doc(CANDIDATE_ID if w.pushed else w.served_id(), version=f'v{w.version}'))
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']),
                         (2, 'manual-recovery-required', ['revert-readiness-other-release']))
        self.assertEqual(self.world.pushed, [OURS, REVERT])
        self.assertEqual(self.inflight()['state'], 'manual')

    def test_a_revert_build_that_fails_needs_a_human(self):
        self.world.build_ok = False
        self.world.checks = lambda commit: [{'id': 1, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'failure'}]
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome'], result['status']['errors']), (2, 'manual-recovery-required', ['revert-build-failed']))
        self.assertEqual(self.world.pushed, [OURS, REVERT])

    def test_a_confirmed_failure_after_slow_gates_still_reverts_inside_the_run_budget(self):
        # Pre-push work uses nearly all of its share; the revert must still happen, its verification may pend.
        self.world.delay = slow_pre_push(25 * 60, 22 * 60)
        self.world.build_ok = False
        self.world.checks = lambda commit: ([{'id': 1, 'name': tm.CHECK_NAME, 'status': 'completed', 'conclusion': 'failure'}]
                                            if commit.startswith('c') else None)
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (3, 'revert-pending'))
        self.assertEqual(self.world.pushed, [OURS, REVERT])
        self.assertLessEqual((self.clock.t - self.run_started).total_seconds(), tm.RUN_BUDGET)

    def test_hanging_post_push_services_never_outlive_the_run_budget(self):
        slow = slow_pre_push(25 * 60, 22 * 60)
        self.world.delay = lambda argv: 10 ** 6 if argv[0] == 'gh' else slow(argv)
        code, result = self.main('--publish')
        self.assert_pending_activation(code, result, 'activation-build-unknown')
        self.assertLessEqual((self.clock.t - self.run_started).total_seconds(), tm.RUN_BUDGET)


class Credentials(Run):
    def test_runner_never_passes_credentials_to_commands(self):
        envs = []

        class Recording:
            def __init__(self, env):
                envs.append(env)

            def run(inner, argv, cwd, timeout):
                return self.world.run(argv, cwd, timeout)
        original = tm.Commands
        tm.Commands = Recording
        try:
            argv = ['--state-dir', str(self.state), '--access-env', str(self.access), '--publish']
            environ = {'PATH': '/usr/bin', 'HOME': '/home/u', 'CF_ACCESS_CLIENT_SECRET': ACCESS_SECRET, 'CLOUDFLARE_API_TOKEN': OTHER_TOKEN}
            with contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(tm.main(argv, http=self.world, clock=self.clock, environ=environ), 0)
        finally:
            tm.Commands = original
        self.assertEqual(len(envs), 1)
        self.assertFalse(set(SECRETS) & set(envs[0].values()))
        self.assert_no_secrets_leaked()


if __name__ == '__main__':
    unittest.main()


BYPASS = 'local-admin-bypass-SECRET-4-0123456789abcdef'


class Killed(BaseException):
    """Stands in for the rehearsal's SIGKILL inside the test process."""


class Rehearsal(Run):
    """--rehearsal: the same flow against a local app, a local bare origin, a local R2 and an injected check."""

    def setUp(self):
        super().setUp()
        root = Path(self.tmp.name)
        self.origin = root / 'origin.git'
        self.origin.mkdir()
        self.bypass_env = root / 'rehearsal.env'
        self.bypass_env.write_text(f'E2E_ADMIN_BYPASS={BYPASS}\n')
        os.chmod(self.bypass_env, 0o600)
        self.config = {'schema': 1, 'app': 'http://127.0.0.1:8851', 'origin': str(self.origin),
                       'sourceUrl': 'http://127.0.0.1:8853/zet.zip', 'accessEnv': str(self.bypass_env),
                       'buildCheck': ['node', 'local-check.mjs', '{sha}'],
                       'r2Get': ['node', 'local-r2.mjs', 'get', '{key}', '--local', '--file', '{file}'],
                       'r2Put': ['node', 'local-r2.mjs', 'put', '{key}', '--local', '--file', '{file}']}
        w = self.world
        w.app, w.source_url, w.origin, w.bypass = self.config['app'], self.config['sourceUrl'], str(self.origin), BYPASS
        # The production Access token file must never be read in a rehearsal.
        self.access.unlink()

    def rehearse(self, *flags, **over):
        path = Path(self.tmp.name) / 'rehearsal.json'
        path.write_text(json.dumps({**self.config, **over}))
        return self.main('--rehearsal', str(path), *flags)

    def test_the_full_publish_flow_runs_against_local_targets_only(self):
        code, result = self.rehearse('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertTrue(result['status']['rehearsal'])
        w = self.world
        self.assertFalse(any(c[0] in ('cf', 'gh') for c in w.calls))
        self.assertTrue(any(c[:2] == ['node', 'local-r2.mjs'] for c in w.calls))
        self.assertTrue(any(c[:2] == ['node', 'local-check.mjs'] for c in w.calls))
        self.assertTrue(all(h[1].startswith('http://127.0.0.1:') for h in w.http_calls))
        self.assertFalse(any('CF-Access-Client-Id' in h[2] for h in w.http_calls))
        clone = next(c for c in w.calls if c[0] == 'git' and 'clone' in c)
        self.assertIn(str(self.origin), clone)
        self.assertFalse(any('credential.https://github.com.helper=!gh auth git-credential' in c for c in w.calls))
        for path in self.state.rglob('*'):
            if path.is_file():
                self.assertNotIn(BYPASS.encode(), path.read_bytes(), path)

    def test_the_gates_join_and_install_commands_can_be_replaced(self):
        code, result = self.rehearse(gates=[['typecheck', ['npm', 'run', 'typecheck']]],
                                     joinCommand=['node', tm.JOIN_VALIDATOR, '--frames', '/tmp/frames'],
                                     install=['npm', 'ci', '--offline'])
        self.assertEqual((code, result['outcome']), (0, 'candidate-ready'))
        ran = [c for c in self.world.calls if c[0] in ('npm', 'node') and c[1] not in ('local-r2.mjs', 'local-check.mjs')]
        self.assertEqual([c[1:] for c in ran][0], ['ci', '--offline'])
        self.assertIn(['run', 'typecheck'], [c[1:] for c in ran])
        self.assertNotIn(['test'], [c[1:] for c in ran])
        join = next(c[1:] for c in ran if c[1] == tm.JOIN_VALIDATOR)
        self.assertEqual(join[:3], [tm.JOIN_VALIDATOR, '--frames', '/tmp/frames'])
        self.assertEqual(join[3], '--source')

    def test_an_injected_crash_dies_exactly_where_it_is_placed_and_the_next_run_resumes(self):
        with mock.patch.object(tm.os, 'kill', side_effect=Killed):
            code, result = self.rehearse('--publish', fault='crash-before-push')
        self.assertEqual(self.world.pushed, [])
        self.assertEqual(self.inflight()['state'], 'pushing')
        code, result = self.rehearse('--publish')
        self.assertEqual((code, result['outcome']), (1, 'failed'))
        self.assertEqual(result['status']['errors'], ['push-not-landed'])
        self.assertIsNone(self.inflight())
        self.fresh()
        with mock.patch.object(tm.os, 'kill', side_effect=Killed):
            self.rehearse('--publish', fault='crash-after-push')
        self.assertEqual(self.world.pushed, [OURS])
        self.assertEqual(self.inflight()['state'], 'pushing')
        code, result = self.rehearse('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertIsNone(self.inflight())

    def test_a_rehearsal_that_could_reach_production_is_refused(self):
        bad = [{'app': APP}, {'app': 'http://10.0.0.5:8851'}, {'sourceUrl': tm.SOURCE_URL}, {'origin': tm.ORIGIN},
               {'origin': 'relative/origin.git'}, {'buildCheck': ['gh', 'api', 'repos/{sha}']}, {'buildCheck': ['node', 'check.mjs']},
               {'r2Get': ['cf', 'r2', 'objects', 'get', '{key}', '--local', '--file', '{file}']},
               {'r2Get': ['cfa', 'r2', 'objects', 'get', '{key}', '--local', '--file', '{file}']},
               {'r2Put': ['/home/u/.local/bin/cfa', 'r2', 'objects', 'put', '{key}', '--local', '--file', '{file}']},
               {'r2Put': ['npx', 'wrangler', 'r2', 'object', 'put', '{key}', '--file', '{file}']},
               {'r2Put': ['npx', 'wrangler', 'r2', 'object', 'put', '{key}', '--local', '--remote', '--file', '{file}']},
               {'gates': [['test', ['sh', '-c', 'true']]]}, {'joinCommand': ['node', 'other.mjs']}, {'fault': 'crash-anywhere'},
               {'unknown': 1}, {'schema': 2}]
        for over in bad:
            path = Path(self.tmp.name) / 'rehearsal.json'
            path.write_text(json.dumps({**self.config, **over}))
            with self.assertRaises(tm.Abort, msg=over):
                tm.rehearsal_target(path)
        with contextlib.redirect_stderr(io.StringIO()):
            self.assertEqual(tm.main(['--state-dir', str(self.state), '--rehearsal', str(path)], commands=self.world, http=self.world, clock=self.clock), 1)
        self.assertEqual(self.world.calls, [])

    def test_production_is_the_configuration_and_nothing_else(self):
        t = tm.Target(tm.load_config(self.state))
        self.assertFalse(t.rehearsal)
        self.assertEqual((t.app, t.origin, t.source_url, t.bucket, t.fault), (APP, tm.ORIGIN, tm.SOURCE_URL, tm.BUCKET, None))
        self.assertEqual((t.check_name, t.user_agent, t.account_id), (tm.CHECK_NAME, USER_AGENT, ACCOUNT))
        self.assertEqual(t.check_argv('a' * 40), ['gh', 'api', f'repos/{tm.PROJECT}/commits/{"a" * 40}/check-runs?per_page=100'])
        self.assertEqual(t.r2_get_argv('k', 'f'), ['cf', 'r2', 'objects', 'get', 'k', '--bucket-name', tm.BUCKET])
        self.assertTrue(t.r2_get_to_stdout)
        self.assertEqual(t.gates, tm.GATES)
        self.assertEqual(t.join, ['node', tm.JOIN_VALIDATOR])
        # A fault can only fire under a rehearsal target.
        m = mock.Mock(target=t)
        with mock.patch.object(tm.os, 'kill', side_effect=Killed):
            t.fault = 'crash-after-push'
            tm.Maintenance.rehearsal_fault(m, 'crash-after-push')


def installed_cf():
    """The installed cf package (its bin resolved), or None: the CLI contract tests then skip."""
    cf = shutil.which('cf')
    if not cf:
        return None
    root = Path(os.path.realpath(cf)).parents[1]
    return root if (root / 'dist' / '_meta' / 'commands.json').is_file() else None


CF = installed_cf()


def cf_command(name):
    def find(v):
        if isinstance(v, dict):
            if v.get('command') == name:
                return v
            for x in v.values():
                if (r := find(x)) is not None:
                    return r
        elif isinstance(v, list):
            for x in v:
                if (r := find(x)) is not None:
                    return r
        return None
    return find(json.loads((CF / 'dist' / '_meta' / 'commands.json').read_text()))


@unittest.skipUnless(CF, 'the cf CLI is not installed here')
class CfCliContract(unittest.TestCase):
    """The production R2 adapter against the installed cf CLI itself, offline: its command metadata, and the real
    binary in its --local mode with an empty HOME (no credentials, so nothing can reach Cloudflare)."""

    def test_the_runner_uses_only_arguments_the_installed_cli_defines(self):
        get, put = cf_command('cf r2 objects get'), cf_command('cf r2 objects put')
        self.assertEqual([a['name'] for a in get['arguments']], ['object-key'])
        get_options, put_options = {o['name'] for o in get['options']}, {o['name'] for o in put['options']}
        self.assertNotIn('file', get_options)  # the body comes back on stdout
        self.assertIn('file', put_options)
        t = tm.Target()
        for argv, options in ((t.r2_get_argv('k', '/dest'), get_options), (t.r2_put_argv('k', '/src'), put_options)):
            self.assertEqual(argv[:4], ['cf', 'r2', 'objects', argv[3]])
            flags = {a[2:] for a in argv if a.startswith('--')}
            self.assertLessEqual(flags, options, argv)
            for flag in flags:
                self.assertTrue(argv.index('--' + flag) + 1 < len(argv), flag)

    def test_the_real_cli_round_trips_through_the_runner_adapter(self):
        with tempfile.TemporaryDirectory() as d:
            root = Path(d)
            (root / 'home').mkdir()
            env = {'PATH': os.pathsep.join({str(Path(shutil.which('cf')).parent), str(Path(shutil.which('node')).parent), '/usr/bin', '/bin'}),
                   'HOME': str(root / 'home'), 'CF_SEND_TELEMETRY': 'false', 'NO_COLOR': '1',
                   # The offline R2 roundtrip does not exercise dev-registry watching. Avoid shared-host
                   # inotify exhaustion in the CLI's otherwise unrelated Miniflare registry watcher.
                   'CHOKIDAR_USEPOLLING': '1'}
            local = ['--local', '--persist-to', str(root / 'persist')]
            commands, t = tm.Commands(env), tm.Target()
            body = json.dumps({'schema': 1, 'bytes': [0, 1, 2]}).encode()
            write = root / 'body.json'
            write.write_bytes(body)
            key = 'transit/releases/manifests/000398-0123456789abcdef.json'
            rc, out, err = commands.run(t.r2_put_argv(key, str(write)) + local, root, 120)
            self.assertEqual(rc, 0, err)
            dest = root / 'r2-get.bin'
            rc, out, err = commands.run(t.r2_get_argv(key, str(dest)) + local, root, 120)
            self.assertEqual((rc, out), (0, body), err)
            self.assertEqual(tm.r2_get_result(rc, out, err, dest, t.r2_get_to_stdout), body)
            self.assertFalse(dest.exists())
            rc, out, err = commands.run(t.r2_get_argv('city/v1/chunks/' + 'f' * 64 + '.json', str(dest)) + local, root, 120)
            self.assertNotEqual(rc, 0)
            self.assertIn(b'10007', err)
            self.assertIsNone(tm.r2_get_result(rc, out, err, dest, t.r2_get_to_stdout))


class R2GetResult(unittest.TestCase):
    def test_absence_is_only_an_explicit_object_level_not_found(self):
        with tempfile.TemporaryDirectory() as d:
            dest = Path(d) / 'r2-get.bin'
            self.assertEqual(tm.r2_get_result(0, b'bytes', b'', dest, True), b'bytes')
            self.assertEqual(tm.r2_get_result(0, b'', b'', dest, True), b'')  # an empty object is an object
            self.assertIsNone(tm.r2_get_result(1, b'', CF_MISSING_KEY('city/v1/manifest.json'), dest, True))
            for err in (b'APIError [10006] The specified bucket does not exist.', b'APIError [10000] Authentication error 403',
                        b'fetch failed', b'APIError 500 Internal Server Error'):
                self.assertIs(tm.r2_get_result(1, b'', err, dest, True), tm.R2_ERROR, err)
            self.assertIs(tm.r2_get_result(124, b'', b'timed out', dest, True), tm.R2_ERROR)
            # A file-delivering adapter (the rehearsal's wrangler) that exits 0 without writing is an error.
            self.assertIs(tm.r2_get_result(0, b'', b'', dest, False), tm.R2_ERROR)


def jsonc(path: Path):
    """wrangler.jsonc without its // comments; a // inside a string (a URL such as LEGACY_ORIGIN) is kept."""
    text, out, i, in_string = path.read_text(), [], 0, False
    while i < len(text):
        ch = text[i]
        if in_string:
            out.append(ch)
            if ch == '\\':
                out.append(text[i + 1]); i += 1
            elif ch == '"':
                in_string = False
        elif ch == '"':
            in_string = True; out.append(ch)
        elif text.startswith('//', i):
            while i < len(text) and text[i] != '\n':
                i += 1
            continue
        else:
            out.append(ch)
        i += 1
    return json.loads(''.join(out))


class Configuration(Run):
    """Where the runner publishes comes from DIR/config.json (written by the installer from shared/site.json), with
    defaults from shared/site.json and the Worker's own configuration; nothing names the old deployment."""

    def configure(self, **doc):
        (self.state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['npm', 'run', 'accept'], 'accountId': ACCOUNT, **doc}))

    def test_release_branch_controls_clone_fetch_push_and_resume_identity(self):
        branch = 'rework/2026-12'
        lock = self.state.parent / 'kajima-release.lock'
        self.configure(releaseBranch=branch, releaseLock=str(lock))
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        calls = self.world.calls
        self.assertTrue(any('clone' in cmd and '--branch' in cmd and cmd[cmd.index('--branch') + 1] == branch for cmd in calls))
        self.assertTrue(any(f'+refs/heads/{branch}:refs/remotes/origin/{branch}' in cmd for cmd in calls))
        self.assertTrue(any(f'HEAD:refs/heads/{branch}' in cmd for cmd in calls))
        self.assertFalse(any('HEAD:refs/heads/main' in cmd for cmd in calls))
        self.world.calls.clear()
        self.configure(releaseBranch='another/2026-12', releaseLock=str(lock))
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (1, 'failed'))
        self.assertIn('clone-unmanaged', result['status']['errors'])
        self.assertFalse(any('push' in cmd for cmd in self.world.calls))

    def test_the_configured_app_bucket_and_check_name_are_what_the_runner_uses(self):
        self.configure(app='https://kajima.924732.xyz', bucket='kajima-maps', checkName='Workers Builds: kajima')
        config = tm.load_config(self.state)
        t = tm.Target(config)
        self.assertEqual((t.app, t.bucket, t.check_name), ('https://kajima.924732.xyz', 'kajima-maps', 'Workers Builds: kajima'))
        self.assertEqual(t.r2_get_argv('k', 'f'), ['cf', 'r2', 'objects', 'get', 'k', '--bucket-name', 'kajima-maps'])
        self.assertEqual(t.r2_put_argv('k', 'f')[:7], ['cf', 'r2', 'objects', 'put', 'k', '--bucket-name', 'kajima-maps'])
        w = self.world
        w.app, w.bucket_name, w.check_name = 'https://kajima.924732.xyz', 'kajima-maps', 'Workers Builds: kajima'
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        urls = {h[1] for h in w.http_calls}
        self.assertTrue(all(u.startswith('https://kajima.924732.xyz/') or u == tm.SOURCE_URL for u in urls), urls)
        for path in ('/data/transit-release.json', '/api/city/manifest', tm.READINESS_PATH, '/api/admin/twin/checkpoint'):
            self.assertIn('https://kajima.924732.xyz' + path, urls)
        self.assertTrue(all(c[c.index('--bucket-name') + 1] == 'kajima-maps' for c in w.calls if c[0] == 'cf'))

    def test_another_configuration_moves_every_target(self):
        self.configure(app='https://other.example.org', bucket='other-maps', checkName='Workers Builds: other', userAgent='Other/2 (+https://other.example.org)')
        w = self.world
        w.app, w.bucket_name, w.check_name, w.user_agent = 'https://other.example.org', 'other-maps', 'Workers Builds: other', 'Other/2 (+https://other.example.org)'
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        self.assertFalse(any(APP in h[1] for h in w.http_calls))
        # A check under any other name is no evidence: the build stays unknown and nothing is declared or reverted.
        self.fresh()
        self.configure(checkName='Workers Builds: other')
        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (3, 'activation-pending'))
        self.assertEqual(self.reverts(), [])

    def test_missing_keys_default_from_site_json_and_the_worker_configuration(self):
        self.configure(accountId=None)
        config = tm.load_config(self.state)  # names only the acceptance command
        self.assertEqual({k: config[k] for k in ('app', 'bucket', 'checkName', 'userAgent')},
                         {'app': SITE['origin'], 'bucket': 'kajima-maps', 'checkName': 'Workers Builds: kajima', 'userAgent': SITE['userAgent']})
        self.assertIsNone(config.get('accountId'))
        wrangler = jsonc(ROOT / 'wrangler.jsonc')
        self.assertEqual(tm.CHECK_NAME, f'Workers Builds: {wrangler["name"]}')
        self.assertEqual(tm.BUCKET, next(b['bucket_name'] for b in wrangler['r2_buckets'] if b['binding'] == 'MAPS'))
        self.assertEqual(tm.SITE_JSON, ROOT / 'shared' / 'site.json')

    def test_a_frozen_copy_without_site_json_needs_every_key_in_config_json(self):
        with mock.patch.object(tm, 'SITE_JSON', Path(self.tmp.name) / 'lib' / 'shared' / 'site.json'):
            with self.assertRaises(tm.Abort) as caught:
                tm.load_config(self.state)
            self.assertEqual(caught.exception.code, 'config-incomplete')
            with contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(tm.main(['--state-dir', str(self.state)], commands=self.world, http=self.world, clock=self.clock), 1)
            self.assertEqual((self.world.calls, self.world.http_calls), ([], []))
            self.configure(app=APP, userAgent=USER_AGENT)
            self.assertEqual(tm.load_config(self.state)['app'], APP)

    def test_a_malformed_config_is_refused_before_anything_runs(self):
        for doc in ({'app': 'http://kajima.924732.xyz'}, {'app': 'https://kajima.924732.xyz/'}, {'app': 'https://kajima.924732.xyz/x'},
                    {'app': 'https://user@kajima.924732.xyz'}, {'app': 7}, {'bucket': 'Kajima_Maps'}, {'bucket': ''},
                    {'checkName': ''}, {'checkName': 'x\ny'}, {'userAgent': 'a\r\nX-Injected: 1'}, {'userAgent': ''},
                    {'accountId': 'not-an-account'}, {'accountId': 'A' * 32}, {'bukcet': 'kajima-maps'},
                    {'cfBinary': ''}, {'cfBinary': 'cfa --profile x'}, {'cfBinary': 'relative/cfa'}, {'cfBinary': '$HOME/cfa'},
                    {'cfBinary': ['cfa']}):
            with self.subTest(doc=doc):
                self.configure(**doc)
                with self.assertRaises(tm.Abort) as caught:
                    tm.load_config(self.state)
                self.assertEqual(caught.exception.code, 'config-invalid')
                with contextlib.redirect_stderr(io.StringIO()):
                    self.assertEqual(tm.main(['--state-dir', str(self.state)], commands=self.world, http=self.world, clock=self.clock), 1)
                self.assertEqual((self.world.calls, self.world.http_calls), ([], []))
        (self.state / 'config.json').write_text('{not json')
        with self.assertRaises(tm.Abort):
            tm.load_config(self.state)

    def test_the_configured_account_reaches_every_command_and_nothing_else_does(self):
        envs = []

        class Recording:
            def __init__(self, env):
                envs.append(env)

            def run(inner, argv, cwd, timeout):
                return self.world.run(argv, cwd, timeout)
        environ = {'PATH': '/usr/bin', 'HOME': '/home/u', 'CLOUDFLARE_ACCOUNT_ID': 'f' * 32, 'CLOUDFLARE_API_TOKEN': OTHER_TOKEN}
        for account in ('0123456789abcdef0123456789abcdef', None):
            with self.subTest(account=account):
                envs.clear()
                self.fresh()
                self.configure(accountId=account)
                with mock.patch.object(tm, 'Commands', Recording), contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(tm.main(['--state-dir', str(self.state)], http=self.world, clock=self.clock, environ=environ), 0)
                self.assertEqual(len(envs), 1)
                # The configured account, never one inherited from the caller's environment.
                self.assertEqual(envs[0].get('CLOUDFLARE_ACCOUNT_ID'), account)
                self.assertNotIn(OTHER_TOKEN, envs[0].values())

    def test_nothing_in_the_runner_names_the_old_deployment(self):
        text = tm.__loader__.get_source(tm.__name__) if hasattr(tm.__loader__, 'get_source') else Path(tm.__file__).read_text()
        for old in ('aningfilm', 'vidikovac-maps', 'vidikovac-feed', 'Workers Builds: vidikovac', '/api/admin/recovery/'):
            self.assertNotIn(old, text)


class IsolatedCfInstance(Run):
    """config.json "cfBinary": "cfa": every R2 call runs cfa (the new account's own OAuth login, refreshed by cfa on each
    call, so the timer needs no wrapper or token) with no CLOUDFLARE_* variable; the join gate reads through it
    (KAJIMA_CF_BIN); a publishing run first checks that cfa's login sees exactly accountId, and touches nothing
    remote otherwise."""

    def configure(self, **doc):
        (self.state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['npm', 'run', 'accept'], 'accountId': ACCOUNT,
                                                            'cfBinary': 'cfa', **doc}))

    def test_the_default_stays_the_native_cf(self):
        t = tm.Target(tm.load_config(self.state))
        self.assertEqual((t.cf_binary, t.cf_isolated), ('cf', False))
        env = tm.child_env({'PATH': '/usr/bin'}, ACCOUNT)
        self.assertEqual((env['CLOUDFLARE_ACCOUNT_ID'], env['KAJIMA_CF_BIN']), (ACCOUNT, 'cf'))

    def test_every_r2_call_runs_cfa_and_no_command_sees_an_account(self):
        self.configure()
        t = tm.Target(tm.load_config(self.state))
        self.assertEqual((t.cf_binary, t.cf_isolated), ('cfa', True))
        self.assertEqual(t.r2_get_argv('k', 'f'), ['cfa', 'r2', 'objects', 'get', 'k', '--bucket-name', tm.BUCKET])
        self.assertEqual(t.r2_put_argv('k', 'f')[:4], ['cfa', 'r2', 'objects', 'put'])
        environ = {'PATH': '/usr/bin', 'HOME': '/home/u', 'CLOUDFLARE_ACCOUNT_ID': 'f' * 32, 'CLOUDFLARE_API_TOKEN': OTHER_TOKEN}
        env = tm.child_env(environ, ACCOUNT, 'cfa')
        self.assertFalse([k for k in env if k.startswith('CLOUDFLARE_')])
        self.assertEqual(env['KAJIMA_CF_BIN'], 'cfa')
        self.assertTrue(tm.cf_isolated('/home/u/.local/bin/cfa'))
        self.assertFalse(tm.cf_isolated('/opt/node/bin/cf'))

        code, result = self.main('--publish')
        self.assertEqual((code, result['outcome']), (0, 'published'), result['status']['errors'])
        w = self.world
        self.assertEqual(w.calls[0], ['cfa', 'auth', 'whoami'])  # before any heartbeat, resume or R2 call
        self.assertEqual(sum(c[:3] == ['cfa', 'auth', 'whoami'] for c in w.calls), 1)  # once per run
        r2 = [c for c in w.calls if c[1:3] == ['r2', 'objects']]
        self.assertTrue(r2)
        self.assertTrue(all(c[0] == 'cfa' for c in r2), r2)
        self.assertFalse(any(c[0] == 'cf' for c in w.calls))

        # The production environment main builds: no account, the binary for the join gate.
        envs = []

        class Recording:
            def __init__(self, env):
                envs.append(env)

            def run(inner, argv, cwd, timeout):
                return self.world.run(argv, cwd, timeout)
        self.fresh()
        self.configure()
        with mock.patch.object(tm, 'Commands', Recording), contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(tm.main(['--state-dir', str(self.state)], http=self.world, clock=self.clock, environ=environ), 0)
        self.assertEqual(len(envs), 1)
        self.assertFalse([k for k in envs[0] if k.startswith('CLOUDFLARE_')])
        self.assertEqual(envs[0]['KAJIMA_CF_BIN'], 'cfa')

    def test_a_check_only_run_never_asks_the_login(self):
        self.configure()
        code, result = self.main()
        self.assertEqual(code, 0, result['status']['errors'])
        self.assertFalse(any(c[:3] == ['cfa', 'auth', 'whoami'] for c in self.world.calls))

    def test_a_login_on_another_or_on_several_accounts_touches_nothing(self):
        other = {'authenticated': True, 'accounts': [{'id': 'f' * 32}]}
        several = {'authenticated': True, 'accounts': [{'id': ACCOUNT}, {'id': 'f' * 32}]}
        logged_out = {'authenticated': False, 'accounts': []}
        for answer in ((0, json.dumps(other).encode()), (0, json.dumps(several).encode()), (0, json.dumps(logged_out).encode()),
                       (1, b''), (0, b'not json')):
            with self.subTest(answer=answer):
                self.fresh()
                self.configure()
                self.world.whoami = answer
                (self.state / 'inflight.json').write_text(json.dumps({'schema': 2, 'state': 'activating', 'commit': OURS}))
                code, result = self.main('--publish')
                self.assertNotEqual(code, 0)
                self.assertEqual(result['status']['errors'], ['cf-account-mismatch'])
                w = self.world
                self.assertEqual(w.calls, [['cfa', 'auth', 'whoami']])  # no heartbeat, no resume, no R2 at all
                self.assertEqual((w.http_calls, w.pushed), ([], []))

    def test_whoami_problem_reads_the_cli_json(self):
        ok = json.dumps({'authenticated': True, 'accounts': [{'id': ACCOUNT, 'name': 'New'}]})
        self.assertIsNone(tm.whoami_problem(0, ok, ACCOUNT))
        self.assertIsNone(tm.whoami_problem(0, ('\n' + ok + '\n').encode(), ACCOUNT))
        self.assertIsNone(tm.whoami_problem(0, ok, None))
        self.assertIn('not the configured', tm.whoami_problem(0, ok, 'f' * 32))
        self.assertIn('exited 1', tm.whoami_problem(1, ok, ACCOUNT))


class PublishNeedsAnAccount(Run):
    """Review finding 2: cf's default account is never used. A publishing run (a resume included) names its account
    in config.json, or stops before its first command, request or R2 heartbeat."""

    def test_a_publishing_run_without_an_account_touches_nothing(self):
        (self.state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['npm', 'run', 'accept']}))
        for pending in (False, True):
            with self.subTest(pending=pending):
                if pending:  # a pushed activation waiting to be resumed
                    (self.state / 'inflight.json').write_text(json.dumps({'schema': 2, 'state': 'activating', 'commit': OURS}))
                err = io.StringIO()
                with contextlib.redirect_stderr(err), contextlib.redirect_stdout(io.StringIO()):
                    code = tm.main(['--state-dir', str(self.state), '--access-env', str(self.access), '--publish'],
                                   commands=self.world, http=self.world, clock=self.clock)
                self.assertEqual(code, 1)
                self.assertIn('config-account-missing', err.getvalue())
                self.assertEqual((self.world.calls, self.world.http_calls), ([], []))
        # A check-only run needs no account: it changes nothing remote.
        (self.state / 'inflight.json').unlink()
        with contextlib.redirect_stdout(io.StringIO()):
            self.assertEqual(tm.main(['--state-dir', str(self.state)], commands=self.world, http=self.world, clock=self.clock), 0)
