#!/usr/bin/env python3
"""Six-hourly gated ZET transit release maintenance (Wave 2).

    python3 -I transit-maintenance.py --state-dir DIR [--publish] [--retry-failed] [--access-env FILE]
    python3 -I transit-maintenance.py --state-dir DIR --rehearsal CONFIG.json [--publish] ...

Runs from a frozen copy (scripts/install-transit-maintenance.py stages it) in a
private state directory, never in anyone's working checkout. Every git command
runs in DIR/repo, a managed clone of the fixed origin that this runner created
and marked; the clone is reset to the captured head of main, and nothing else is
ever reset.

One run (bounded by RUN_BUDGET, inside the unit's TimeoutStartSec):
  0. resumes a pushed activation recorded in DIR/inflight.json through the
     same gates a fresh activation uses (below), before anything else.
  1. reads the served transit manifest and downloads the ZET archive once;
     a rebuild is due when the archive's SHA-256 differs from the served
     release's, when no release is served, or when the served departure shards
     cover less than seven more days. A failed (archive, base tree) pair is not
     retried until one of them changes, or --retry-failed. The base *tree* is
     used, so the revert of a failed activation (same tree) stays blocked.
  2. runs scripts/build-transit-release.mjs in the clone on the captured head,
     refuses any changed path outside the generated-artefact allowlist, checks
     the release offline, then the gates: npm ci (lock changed), typecheck,
     typecheck:tests, test, build, node scripts/check-transit-joins.mjs and the
     acceptance command root configured in DIR/config.json. A missing validator
     or acceptance command fails closed.
  Without --publish the run stops here: nothing remote is changed.
  3. prechecks that the live app answers the readiness contract
     (GET /api/admin/transit/health, Access service token) for the release
     served now, and records what is served as the rollback target.
  4. saves the twin's state now (POST /api/admin/twin/checkpoint, a dated
     copy in private/twin/checkpoints/) and keeps the receipt {key, sha256,
     releaseId} in the run's directory (runs/<id>/checkpoint.json).
  5. uploads and reads back every staged R2 object, the full release manifest,
     and the retained-release registry (release 0 carried; an absent registry
     is only bootstrapped when no release is known).
  6. re-fetches main, commits only the allowlisted files as the bot, records
     inflight.json, pushes HEAD:main fast-forward only, waits for the commit's
     Workers Builds check (success / failure / pending / unknown are distinct)
     and polls the activation gate: served manifest bytes, catalogue entry,
     readiness (ready, equal component versions, every identity the expected
     release) and every chunk, through the Durable Object deferral.
  7. only a confirmed failure (a failed check, or a definitive contradiction
     seen repeatedly after the deferral) reverts its own commit, and only while
     it is still the head of main, then verifies the previous release through
     the same gate. Unknown or transient observations leave a pending
     inflight.json that the next run resumes; nothing is ever declared
     published or failed on them.

Python standard library only. Commands run as argv lists, never through a
shell, with an allowlisted environment; Access credentials are read from
--access-env only when the publish path needs them and only ever go into HTTP
headers to the fixed app origin.

Where it publishes is configuration: DIR/config.json names the app origin,
the R2 bucket, the Workers Builds check, the User-Agent, the Cloudflare
account of the `cf` calls and the CLI that makes them (load_config). cfBinary
is `cf` (default; the account is CLOUDFLARE_ACCOUNT_ID of each call) or an
isolated instance such as `cfa`, the new account's own OAuth login, which
refreshes itself on every call and so runs unattended: its calls get no
CLOUDFLARE_* variable, the join gate reads through it too (KAJIMA_CF_BIN), and
a publishing run first checks that `cfa auth whoami` sees exactly accountId. scripts/install-transit-maintenance.py
writes every key from shared/site.json; a key it lacks defaults to
shared/site.json beside this script (a checkout) and the constants below, and
the frozen copy, which has no site.json beside it, refuses to run without them.

--rehearsal CONFIG.json runs the same flow against a local stand-in for
production (Target.rehearsal): a local `wrangler dev` app, a local bare git
origin, a local R2 store and an injected build check, each refused unless it
is local. Without it every target is the configured production.
"""
from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import fcntl
import hashlib
import http.client
import json
import os
import re
import shutil
import signal
import stat
import subprocess
import sys
import threading
import time
import traceback
import urllib.error
import urllib.request
import uuid
from pathlib import Path

# ---- fixed project -----------------------------------------------------------
PROJECT = 'matijarma/vidikovac'
ORIGIN = 'https://github.com/matijarma/vidikovac.git'
SOURCE_URL = 'https://www.zet.hr/gtfs-scheduled/latest'  # worker/city/sources.ts zet-schedule
FAILED_CONCLUSIONS = ('failure', 'timed_out', 'startup_failure')  # anything else that is not success is unknown
# ---- the deployment it publishes to: DIR/config.json, these defaults (load_config) -------------------
SITE_JSON = Path(__file__).resolve().parents[1] / 'shared' / 'site.json'  # app and User-Agent; absent beside the frozen copy
BUCKET = 'kajima-maps'                  # wrangler.jsonc r2_buckets MAPS
CHECK_NAME = 'Workers Builds: kajima'   # the Workers Builds check of the Worker wrangler.jsonc names
CF_BINARY = 'cf'                        # the native cf CLI; config.json cfBinary names another (cfa)
CONFIG_KEYS = frozenset({'acceptanceCommand', 'app', 'bucket', 'checkName', 'userAgent', 'accountId', 'cfBinary', 'releaseBranch', 'releaseLock'})
CONFIG_FORMS = {
    'releaseBranch': re.compile(r'[A-Za-z0-9][A-Za-z0-9_-]*(?:/[A-Za-z0-9][A-Za-z0-9_-]*)*'),
    'releaseLock': re.compile(r'/[A-Za-z0-9_./-]+/kajima-release\.lock'),
    'app': re.compile(r'^https://[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),  # an origin, no path
    'bucket': re.compile(r'^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$'),
    'checkName': re.compile(r'^[\x20-\x7e]{1,100}$'),
    'userAgent': re.compile(r'^[\x20-\x7e]{1,200}$'),
    'accountId': re.compile(r'^[a-f0-9]{32}$'),  # CLOUDFLARE_ACCOUNT_ID of every command (cf has no account flag)
    'cfBinary': re.compile(r'^(?:/[A-Za-z0-9._/-]+/)?[A-Za-z0-9][A-Za-z0-9._-]{0,63}$'),  # a command name or an absolute path
}
BOT_NAME = 'Vidikovac transit maintenance'
BOT_EMAIL = 'transit-maintenance@vidikovac.invalid'
CLONE_MARKER = 'vidikovac-transit-maintenance.json'  # inside the clone's .git, never tracked
CLONE_STAGING = 'clone-staging'  # DIR/clone-staging: an interrupted clone, ours only when it holds STAGING_MARKER
STAGING_MARKER = 'vidikovac-transit-maintenance-staging.json'

MANIFEST_PATH = 'app/public/data/transit-release.json'
STAGING_DIR = '.cache/transit-releases'
BUILDER = 'scripts/build-transit-release.mjs'
BUILDER_VERSION = 3  # scripts/transit-builder-version.json; bump and reinstall the frozen runner together
JOIN_VALIDATOR = 'scripts/check-transit-joins.mjs'
MOTION = {'networkSha256': 'app/public/data/zet-network.json', 'tripsSha256': 'app/public/data/zet-trips.json',
          'expectSha256': 'app/public/data/zet-expect.json',
          'crossingsSha256': 'app/public/data/zet-crossings.json',
          'observationTimetableSha256': 'app/public/data/zet-observation-timetable.json'}
GENERATED = frozenset([
    'app/src/data/zet-routes.json', 'app/src/motion/network-meta.ts', 'app/src/data/zet-line-colours.json',
    'worker/data/zet-stops.json',
    'app/public/data/stops.json', 'app/public/data/zet-network.json', 'app/public/data/zet-trips.json',
    'app/public/data/zet-schema.json', 'app/public/data/zet-expect.json', MANIFEST_PATH,
    'app/public/data/zet-crossings.json', 'app/public/data/zet-observation-timetable.json',
])
LASTRUN = re.compile(r'^app/public/data/lastrun/[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.json$')
GATES = [('typecheck', ['npm', 'run', 'typecheck']), ('typecheck-tests', ['npm', 'run', 'typecheck:tests']),
         ('test', ['npm', 'test']), ('build', ['npm', 'run', 'build'])]

STATUS_KEY = 'transit/maintenance/status.json'
RETAINED_KEY = 'transit/releases/retained.json'  # worker/city/transit-release.ts RETAINED_RELEASES_KEY
MANIFESTS_PREFIX = 'transit/releases/manifests/'
CATALOGUE_KEY = 'city/v1/manifest.json'  # worker/city/catalogue.ts MANIFEST_KEY
CHUNK_PREFIX = 'city/v1/chunks/'
RELEASE0_PREFIX = 'legacy-'  # release 0: the legacy catalogue ZET entry, kept forever
CHECKPOINT_PATH = '/api/admin/twin/checkpoint'  # worker/routes/twin-admin.ts: {key, sha256, releaseId}
CHECKPOINT_KEY = re.compile(r'^private/twin/checkpoints/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\.json\.gz$')  # checkpointCopyKey
ADMIN_RETRIES = 6
ACCESS_KEYS = ('CF_ACCESS_CLIENT_ID', 'CF_ACCESS_CLIENT_SECRET')

# ---- readiness contract (GET APP + READINESS_PATH, Access service token, no redirects) -------------
# The wire shape, documented in docs/maintenance/transit-maintenance.md; readiness_verdict is the only reader:
#   {"schema": 1, "ready": true,
#    "components":   {"front": {"version": V, "releaseId": R}, "twin": {...}, "metrics": {...}, "catalogue": {...}},
#    "capabilities": {"<essential name>": {"ok": true, "releaseId": R}, ...}}
# V is the Worker version id each component runs (all four equal once the Durable Objects took the deploy);
# R is the transit release each serves (null while only the legacy catalogue entry, release 0, is live).
READINESS_PATH = '/api/admin/transit/health'
READINESS_SCHEMA = 1
READINESS_COMPONENTS = ('front', 'twin', 'metrics', 'catalogue')
READINESS_CAPABILITIES = ('transit-release', 'catalogue', 'departures', 'twin', 'metrics')
VERSION_ID = re.compile(r'^[A-Za-z0-9._:-]{1,128}$')

# ---- time budget (seconds) -------------------------------------------------------------------------
UNIT_TIMEOUT = 90 * 60          # the installed unit's TimeoutStartSec
RUN_BUDGET = 84 * 60            # the whole run, every command and request clipped to it
TERM_GRACE = 60                 # after SIGTERM: durable local state only (the unit's TimeoutStopSec is larger)
MIN_STEP = 10                   # a step that would get less than this is not started
BUILD_WAIT, BUILD_POLL = 20 * 60, 30
READY_DEFER = 300               # Durable Objects may keep running the old code this long after a deploy
READY_POLL, BAD_CONFIRMATIONS = 20, 3
READY_BUDGET = 10 * 60          # activation / rollback gate polling after the build succeeded
REVERT_RESERVE = 6 * 60         # kept free during activation: fetch, revert and push our own commit
POST_PUSH_RESERVE = BUILD_WAIT + READY_BUDGET + REVERT_RESERVE  # kept free before the push
PENDING_MAX = dt.timedelta(hours=24)  # a pending activation older than this needs a human
HEARTBEAT_TIMEOUT, PROBE_TIMEOUT, CHUNK_TIMEOUT = 15, 30, 120

MIN_COVERAGE = dt.timedelta(days=7)  # scripts/build-transit-release.mjs MIN_FUTURE_SERVICE_DAYS
RETAIN_DAYS, RETAIN_LATEST = 30, 3
RETAINED_MAX, RETAINED_CHUNKS_MAX = 512, 96  # shared/transit-release.ts
MAX_ZIP_BYTES = 256 << 20
MAX_JSON_BYTES = 8 << 20
MAX_CHUNK_BYTES = 64_000_000
KEEP_RUNS = 20

HEX64 = re.compile(r'^[a-f0-9]{64}$')
SHA1 = re.compile(r'^[a-f0-9]{40}$')
FEED_VERSION = re.compile(r'^[A-Za-z0-9._-]{1,64}$')
RELEASE_ID = re.compile(r'^[A-Za-z0-9._-]{1,64}-[a-f0-9]{16}$')
ISO = re.compile(r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$')
CODE = re.compile(r'^[a-z0-9][a-z0-9-]{0,63}$')
PHASE = re.compile(r'^[a-z][a-z-]{0,31}$')
# cf r2 objects get (cf 1.0.0-beta.28): the object's bytes on stdout, exit 0. A missing key exits 1 with
#   APIError [10007] The specified key does not exist. 404 Not Found · HTTP /accounts/<id>/r2/buckets/<b>/objects/<key>
# on stderr. Absent only on such an explicit object-level "not found", never on anything bucket/auth/server-ish.
R2_NOT_FOUND = re.compile(rb'\b(nosuchkey|not found|does not exist)\b', re.I)
R2_AMBIGUOUS = re.compile(rb'bucket (does not exist|not found)|nosuchbucket|no such bucket|unauthori[sz]ed|forbidden|'
                          rb'authenticat|permission|\b40[13]\b|\b5\d\d\b|route', re.I)

ENV_PASS = ('PATH', 'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'XDG_DATA_HOME',
            'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'DBUS_SESSION_BUS_ADDRESS')
ENV_FIXED = {'TZ': 'UTC', 'CI': '1', 'NO_COLOR': '1', 'GIT_TERMINAL_PROMPT': '0', 'GIT_CONFIG_NOSYSTEM': '1',
             'GH_PROMPT_DISABLED': '1', 'npm_config_audit': 'false', 'npm_config_fund': 'false',
             'npm_config_update_notifier': 'false'}
# Fetch and push authenticate through the gh CLI's own login, scoped to github.com; no token is read here.
# Existing user hooks and server-side rules remain active.
GIT = ['-c', 'credential.https://github.com.helper=',
       '-c', 'credential.https://github.com.helper=!gh auth git-credential']

EXIT = {'up-to-date': 0, 'candidate-ready': 0, 'published': 0, 'blocked-failed-candidate': 0,
        'failed': 1, 'reverted': 1, 'manual-recovery-required': 2, 'activation-pending': 3, 'revert-pending': 3,
        'locked': 75}
INFLIGHT_STATES = ('pushing', 'activating', 'revert-due', 'reverting', 'manual')
PENDING_OUTCOME = {'pushing': 'activation-pending', 'activating': 'activation-pending',
                   'revert-due': 'revert-pending', 'reverting': 'revert-pending'}


# ---- where a run acts: production, or a local rehearsal of it ---------------------------------------
REHEARSAL_KEYS = {'schema', 'app', 'origin', 'sourceUrl', 'buildCheck', 'r2Get', 'r2Put', 'accessEnv', 'gates',
                  'joinCommand', 'install', 'fault'}
REHEARSAL_FAULTS = ('crash-before-push', 'crash-after-push')
LOCAL_HTTP = re.compile(r'^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{2,5}$')
LOCAL_HTTP_URL = re.compile(r'^http://(127\.0\.0\.1|localhost|\[::1\]):[0-9]{2,5}/[A-Za-z0-9._~/%-]*$')
REHEARSAL_ACCESS_KEY = 'E2E_ADMIN_BYPASS'  # worker/access.ts: honoured only under APP_ENV=test
REHEARSAL_ACCESS_HEADER = 'x-e2e-admin-bypass'


R2_ERROR = object()


def r2_get_result(rc: int, out: bytes, err: bytes, dest: Path, to_stdout: bool):
    """One `r2 objects get` as the runner judges it: the bytes, None for an explicitly absent key, or R2_ERROR.
    With stdout delivery the bytes are written to the private destination first, so a reader of the run sees
    what the command returned; an empty body is a valid object (the CLI exits non-zero for a missing one)."""
    if rc == 0:
        if to_stdout:
            write_private(dest, out)
        if dest.exists():
            data = dest.read_bytes()
            dest.unlink()
            return data
        return R2_ERROR
    text = out + err
    if rc != 124 and R2_NOT_FOUND.search(text) and not R2_AMBIGUOUS.search(text):
        return None
    return R2_ERROR


def fill(template: list, **values) -> list:
    """An argv template with {name} placeholders replaced (plain text substitution, nothing else is interpreted)."""
    out = []
    for arg in template:
        for key, value in values.items():
            arg = arg.replace('{' + key + '}', value)
        out.append(arg)
    return out


def site_defaults(path: Path) -> dict:
    """The app origin and User-Agent of shared/site.json, when this script runs from a checkout; {} without it."""
    try:
        site = json.loads(Path(path).read_bytes())
    except FileNotFoundError:
        return {}
    except (OSError, ValueError):
        raise Abort('config-invalid', f'{path} does not decode')
    if not isinstance(site, dict):
        raise Abort('config-invalid', f'{path} is not an object')
    return {k: v for k, v in (('app', site.get('origin')), ('userAgent', site.get('userAgent'))) if v is not None}


def load_config(state: Path) -> dict:
    """DIR/config.json over the defaults: shared/site.json (app, userAgent), then BUCKET and CHECK_NAME. Known keys
    only, each in its form; an app or User-Agent named nowhere is config-incomplete. Nothing runs on a bad config."""
    try:
        doc = read_json(Path(state) / 'config.json', {})
    except (OSError, ValueError):
        raise Abort('config-invalid', 'config.json does not decode')
    return resolve_config(doc)


def resolve_config(doc) -> dict:
    if not isinstance(doc, dict) or set(doc) - CONFIG_KEYS:
        raise Abort('config-invalid', f'config.json: an object with keys among {", ".join(sorted(CONFIG_KEYS))}')
    config = {'bucket': BUCKET, 'checkName': CHECK_NAME, 'cfBinary': CF_BINARY, 'releaseBranch': 'main', **site_defaults(SITE_JSON), **doc}
    for key, form in CONFIG_FORMS.items():
        value = config.get(key)
        if value is None and key in ('accountId', 'releaseLock'):
            continue
        if value is None:
            raise Abort('config-incomplete', f'{key}: name it in config.json (the installer writes it from shared/site.json)')
        if not (isinstance(value, str) and form.fullmatch(value)):
            raise Abort('config-invalid', key)
    return config


class Target:
    """Where one run acts. Production is the configuration (load_config) and the constants above, nothing else. A
    rehearsal (--rehearsal CONFIG.json, rehearsal_target) replaces the app, the git origin, the source URL, the
    build check, R2 (local only), the Access headers (the test-only bypass of a local APP_ENV=test Worker), and may
    replace the gates and the join command and inject one crash; it is refused unless every target is local."""

    def __init__(self, config: dict | None = None):
        config = config if config is not None else resolve_config({})
        self.rehearsal = False
        self.app, self.origin, self.source_url, self.bucket = config['app'], ORIGIN, SOURCE_URL, config['bucket']
        self.check_name, self.user_agent, self.account_id = config['checkName'], config['userAgent'], config.get('accountId')
        self.cf_binary = config['cfBinary']
        self.release_branch = config.get('releaseBranch', 'main')
        self.release_lock = config.get('releaseLock')
        self.git_config = list(GIT)
        self.gates = list(GATES)
        self.join = ['node', JOIN_VALIDATOR]
        self.install = ['npm', 'ci', '--no-audit', '--no-fund']
        self.access_env = None
        self.check_template = self.r2_get_template = self.r2_put_template = None
        self.fault = None

    def identity(self) -> dict:
        return {'origin': self.origin, 'branch': self.release_branch, 'account': self.account_id,
                'app': self.app, 'bucket': self.bucket, 'checkName': self.check_name}

    def check_argv(self, sha: str) -> list:
        if self.check_template is None:
            return ['gh', 'api', f'repos/{PROJECT}/commits/{sha}/check-runs?per_page=100']
        return fill(self.check_template, sha=sha)

    @property
    def cf_isolated(self) -> bool:
        """An isolated cf instance (cfa): its own login and account, never CLOUDFLARE_ACCOUNT_ID (cf_isolated())."""
        return cf_isolated(self.cf_binary)

    def r2_get_argv(self, key: str, file: str) -> list:
        """`cf r2 objects get` has no --file: it writes the body to stdout (r2_get_to_stdout)."""
        if self.r2_get_template is None:
            return [self.cf_binary, 'r2', 'objects', 'get', key, '--bucket-name', self.bucket]
        return fill(self.r2_get_template, bucket=self.bucket, key=key, file=file)

    @property
    def r2_get_to_stdout(self) -> bool:
        """The body arrives on stdout (production cf, or a rehearsal template without {file}), else in {file}."""
        return self.r2_get_template is None or not any('{file}' in a for a in self.r2_get_template)

    def r2_put_argv(self, key: str, file: str) -> list:
        if self.r2_put_template is None:
            return [self.cf_binary, 'r2', 'objects', 'put', key, '--bucket-name', self.bucket, '--file', file, '--content-type', 'application/json']
        return fill(self.r2_put_template, bucket=self.bucket, key=key, file=file)


def _argv(value, what: str, first=None, needs=()) -> list:
    if not (isinstance(value, list) and value and all(isinstance(a, str) and a and '\0' not in a for a in value)):
        raise Abort('rehearsal-config-invalid', f'{what}: an argv list of strings')
    if first is not None and value[0] not in first:
        raise Abort('rehearsal-config-invalid', f'{what}: must start with one of {", ".join(first)}')
    for token in needs:
        if not any(token in a for a in value):
            raise Abort('rehearsal-config-invalid', f'{what}: must contain {token}')
    return list(value)


def rehearsal_target(path: Path, config: dict | None = None) -> Target:
    """A local stand-in for production, strictly: unknown keys, a remote app, origin or source, a production R2 or
    GitHub command are refused. Nothing in it can reach the deployed app, its repository or its bucket. The bucket
    name (of the local R2), the check name and the User-Agent stay the configured ones."""
    try:
        doc = json.loads(Path(path).read_bytes())
    except (OSError, ValueError):
        raise Abort('rehearsal-config-invalid', 'unreadable')
    if not isinstance(doc, dict) or doc.get('schema') != 1 or set(doc) - REHEARSAL_KEYS:
        raise Abort('rehearsal-config-invalid', 'schema 1 with known keys only')
    t = Target(config)
    t.rehearsal = True
    app, source, origin, access = doc.get('app'), doc.get('sourceUrl'), doc.get('origin'), doc.get('accessEnv')
    if not (isinstance(app, str) and LOCAL_HTTP.match(app)):
        raise Abort('rehearsal-config-invalid', 'app: http://127.0.0.1:<port>')
    if not (isinstance(source, str) and LOCAL_HTTP_URL.match(source)):
        raise Abort('rehearsal-config-invalid', 'sourceUrl: a local http URL')
    if not (isinstance(origin, str) and origin.startswith('/') and Path(origin).is_dir()):
        raise Abort('rehearsal-config-invalid', 'origin: the absolute path of a local bare repository')
    if not (isinstance(access, str) and access.startswith('/')):
        raise Abort('rehearsal-config-invalid', 'accessEnv: an absolute path')
    t.app, t.source_url, t.origin, t.access_env = app, source, origin, Path(access)
    t.git_config = []  # a local origin needs no credential helper
    t.check_template = _argv(doc.get('buildCheck'), 'buildCheck', needs=('{sha}',))
    if t.check_template[0] == 'gh':
        raise Abort('rehearsal-config-invalid', 'buildCheck: never the GitHub CLI')
    for key in ('r2Get', 'r2Put'):
        argv = _argv(doc.get(key), key, needs=('--local', '{key}') if key == 'r2Get' else ('--local', '{key}', '{file}'))
        if os.path.basename(argv[0]) in ('cf', 'cfa') or argv[0] == t.cf_binary or '--remote' in argv:
            raise Abort('rehearsal-config-invalid', f'{key}: local R2 only')
        setattr(t, 'r2_get_template' if key == 'r2Get' else 'r2_put_template', argv)
    if 'gates' in doc:
        gates = doc['gates']
        if not isinstance(gates, list) or not gates:
            raise Abort('rehearsal-config-invalid', 'gates: a list of [name, argv]')
        t.gates = []
        for gate in gates:
            if not (isinstance(gate, list) and len(gate) == 2 and isinstance(gate[0], str) and CODE.match(gate[0])):
                raise Abort('rehearsal-config-invalid', 'gates: a list of [name, argv]')
            t.gates.append((gate[0], _argv(gate[1], f'gate {gate[0]}', first=('npm', 'node'))))
    if 'joinCommand' in doc:
        t.join = _argv(doc['joinCommand'], 'joinCommand', first=('node',))
        if t.join[1:2] != [JOIN_VALIDATOR]:
            raise Abort('rehearsal-config-invalid', f'joinCommand: node {JOIN_VALIDATOR} ...')
    if 'install' in doc:
        t.install = _argv(doc['install'], 'install', first=('npm', 'node'))
    fault = doc.get('fault')
    if fault is not None and fault not in REHEARSAL_FAULTS:
        raise Abort('rehearsal-config-invalid', f'fault: one of {", ".join(REHEARSAL_FAULTS)}')
    t.fault = fault
    return t


def rehearsal_headers(path: Path) -> dict:
    """The local Worker's test-only admin bypass, from a 0600 KEY=VALUE file (the Access token is never read)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Abort('access-env-unreadable')
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
            raise Abort('access-env-insecure')
        text = f.read(65536).decode('utf-8', 'replace')
    for line in text.splitlines():
        key, sep, value = line.strip().partition('=')
        if sep and key.strip() == REHEARSAL_ACCESS_KEY and len(value.strip()) >= 32:
            return {REHEARSAL_ACCESS_HEADER: value.strip()}
    raise Abort('access-credentials-missing')


class Abort(Exception):
    """A stop with a short public code. `candidate` marks a demonstrated failure of the candidate itself, whose
    fingerprint then blocks a retry; `gate` ties that block to the gate configuration that demonstrated it."""

    def __init__(self, code: str, detail: str = '', candidate: bool = False, gate: bool = False):
        super().__init__(f'{code}: {detail}' if detail else code)
        self.code = code if CODE.match(code) else 'internal-error'
        self.candidate = candidate
        self.gate = gate


# ---- gate outcomes -------------------------------------------------------------------------------------
# Every gate exits 0 to pass. The evidence gates (the join validator and the acceptance command) follow
# scripts/check-transit-joins.mjs: 1 is a demonstrated defect of the candidate, 2 a usage/configuration error,
# 3 insufficient evidence, 4 unavailable evidence. For every gate a timeout (124), a command that cannot run
# (125-127) or a kill by signal (>= 128, or negative) is the infrastructure's failure, never the candidate's.
EVIDENCE_ATTEMPTS = 3            # insufficient/unavailable evidence is retried this often within a run ...
EVIDENCE_RETRY_WAIT = 120        # ... after 120 s, then 240 s (bounded by the run budget); later runs retry again


# `npm test` on a loaded host: a test or a file load that runs past vitest's timeout fails a run that is
# otherwise green, and passes alone. A red test gate that names at most TEST_RERUN_MAX_FILES files in its JSON
# report gets ONE rerun of exactly those files, on TEST_RERUN_WORKERS workers; a defect fails again and stays the
# candidate's. No report, an unreadable one, a red run without a red file (an unhandled error) or more files than
# that: no rerun.
TEST_GATE = ['npm', 'test']
BUILD_OUTPUTS = ('app/dist', '.wrangler')  # removed before the gates and again before the test gate
TEST_RERUN_MAX_FILES = 8
TEST_RERUN_WORKERS = 2
TEST_FILE = re.compile(r'^test/[A-Za-z0-9._/-]+\.test\.ts$')


def failed_test_files(report: Path, repo: Path) -> list | None:
    """The files a vitest JSON report names as failed, relative to the clone and sorted, or None when the report
    cannot say: missing, malformed, a failed entry outside the clone or not a test file, or no failed file."""
    try:
        doc = json.loads(report.read_bytes())
    except (OSError, ValueError):
        return None
    if not isinstance(doc, dict) or not isinstance(doc.get('testResults'), list):
        return None
    root, files = repo.resolve(), set()
    for entry in doc['testResults']:
        if not isinstance(entry, dict) or not isinstance(entry.get('name'), str):
            return None
        if entry.get('status') != 'failed':
            continue
        try:
            rel = Path(entry['name']).resolve().relative_to(root).as_posix()
        except (OSError, ValueError):
            return None
        if not TEST_FILE.match(rel) or '..' in rel.split('/'):
            return None
        files.add(rel)
    return sorted(files) or None


def gate_failure(rc: int, evidence: bool) -> str:
    """'candidate', or why a red gate says nothing about the candidate: 'usage', 'insufficient', 'unavailable',
    'infrastructure'. An evidence gate demonstrates a defect only by exit 1; any exit its convention does not
    define (5 to 123, e.g. 70 EX_SOFTWARE from a crashing tool) is unavailable evidence, retried, never a block."""
    if rc < 0 or rc >= 124:
        return 'infrastructure'
    if evidence:
        return {1: 'candidate', 2: 'usage', 3: 'insufficient', 4: 'unavailable'}.get(rc, 'unavailable')
    return 'candidate'


class Terminated(BaseException):
    """SIGTERM (systemctl stop, or the unit's TimeoutStartSec): unwinds to the durable-state handlers."""


_TERM = {'seen': False}


def _on_sigterm(signum, frame):
    if _TERM['seen']:  # a second signal while the first is being handled changes nothing
        return
    _TERM['seen'] = True
    raise Terminated(signum)


# ---- pure helpers --------------------------------------------------------------
def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def iso(t: dt.datetime) -> str:
    t = t.astimezone(dt.timezone.utc)
    return t.strftime('%Y-%m-%dT%H:%M:%S.') + f'{t.microsecond // 1000:03d}Z'


def parse_iso(text) -> dt.datetime | None:
    if not isinstance(text, str) or not ISO.match(text):
        return None
    try:
        return dt.datetime.strptime(text, '%Y-%m-%dT%H:%M:%S.%fZ').replace(tzinfo=dt.timezone.utc)
    except ValueError:
        return None


def cf_isolated(binary: str) -> bool:
    """Whether a cfBinary is an isolated instance (cfa: its own config directory and OAuth login, which drops every
    CLOUDFLARE_* variable itself) rather than the native cf, whose account is CLOUDFLARE_ACCOUNT_ID."""
    return os.path.basename(binary) != 'cf'


def child_env(environ, account_id: str | None = None, cf_binary: str = CF_BINARY) -> dict:
    """The only environment a command sees: no token, Access credential or other secret is forwarded. The `cf`
    calls (R2, and the join gate's recordings) act on the configured account only: CLOUDFLARE_ACCOUNT_ID is the
    configured one or absent, never inherited from the caller. With an isolated instance (cfa) it is absent: the
    account is that instance's login, checked against accountId before any R2 call (Maintenance.cf_account).
    KAJIMA_CF_BIN tells the join gate which CLI reads the recordings."""
    env = {key: environ[key] for key in ENV_PASS if key in environ}
    env.update(ENV_FIXED)
    env['KAJIMA_CF_BIN'] = cf_binary
    if account_id is not None and not cf_isolated(cf_binary):
        env['CLOUDFLARE_ACCOUNT_ID'] = account_id
    return env


def whoami_problem(rc: int, out: bytes | str, account_id: str | None) -> str | None:
    """What is wrong with an isolated instance's login, from `<cfBinary> auth whoami` (JSON: authenticated, accounts
    [{id}]), or None. Its calls carry no account, so the login must see exactly one account, the configured one."""
    if rc != 0:
        return f'auth whoami exited {rc}: log in again (cfa auth login)'
    text = out.decode('utf-8', 'replace') if isinstance(out, bytes) else out
    try:
        doc = json.loads(text[text.index('{'):text.rindex('}') + 1])
    except ValueError:
        return 'auth whoami printed no JSON'
    if not isinstance(doc, dict) or doc.get('authenticated') is not True:
        return 'not logged in (cfa auth login)'
    accounts = doc.get('accounts')
    ids = [a.get('id') for a in accounts if isinstance(a, dict)] if isinstance(accounts, list) else []
    if account_id is None:
        return None if len(ids) == 1 else f'the login sees {len(ids)} accounts, not exactly one: name accountId'
    if ids != [account_id]:
        return (f'the login sees {len(ids)} accounts' + (', not the configured accountId' if account_id not in ids else
                ' (its calls carry no account, so exactly one is required)'))
    return None


def path_allowed(path: str) -> bool:
    return path in GENERATED or bool(LASTRUN.match(path))


def disallowed_paths(paths) -> list:
    """Every changed path outside the generated-artefact allowlist (sources, overrides, workflows, config...)."""
    return sorted(p for p in paths if not path_allowed(p))


def rebuild_reason(deployed: dict | None, source_sha: str, now: dt.datetime) -> str | None:
    """Why a new release is due, or None. Coverage is the served shards' validUntil, never the source calendar."""
    if deployed is None:
        return 'no-release'
    if deployed['sourceZipSha256'] != source_sha:
        return 'source-changed'
    if deployed.get('builderVersion') != BUILDER_VERSION:
        return 'builder-changed'
    if deployed['validUntil'] - now < MIN_COVERAGE:
        return 'horizon'
    return None


def fingerprint(source_sha: str, tree: str) -> str:
    """The candidate's inputs: the archive and the base *tree*. A revert of a failed activation restores the
    base tree, so the revert head carries the same fingerprint and the failure is not repeated on it."""
    return f'{source_sha}:{tree}'


def budget_problems() -> list:
    """The constants must nest: the run fits the unit, the gate covers the deferral, the push leaves the reserve."""
    problems = []
    if RUN_BUDGET + TERM_GRACE + 120 > UNIT_TIMEOUT:
        problems.append('RUN_BUDGET + TERM_GRACE does not fit UNIT_TIMEOUT')
    if READY_BUDGET < READY_DEFER + (BAD_CONFIRMATIONS + 1) * READY_POLL + 60:
        problems.append('READY_BUDGET does not cover the deferral and the confirmations')
    if POST_PUSH_RESERVE < BUILD_WAIT + READY_BUDGET + REVERT_RESERVE:
        problems.append('POST_PUSH_RESERVE is smaller than activation plus revert')
    if RUN_BUDGET - POST_PUSH_RESERVE < 30 * 60:
        problems.append('less than 30 minutes would remain for the build and gates')
    return problems


def feed_regressed(candidate: str, deployed: str) -> bool:
    """ZET numbers its feeds (000398); a lower number than the served one is an older feed."""
    return candidate.isdigit() and deployed.isdigit() and int(candidate) < int(deployed)


def decode_deployed(data) -> dict:
    """The fields of a served transit manifest this runner relies on; ValueError when it is not one."""
    if not isinstance(data, dict):
        raise ValueError('manifest')
    rid, fv, src = data.get('releaseId'), data.get('feedVersion'), data.get('sourceZipSha256')
    if not (isinstance(fv, str) and FEED_VERSION.match(fv) and isinstance(rid, str) and RELEASE_ID.match(rid)
            and rid.startswith(fv + '-') and isinstance(src, str) and HEX64.match(src)):
        raise ValueError('identity')
    valid_until = parse_iso((data.get('departures') or {}).get('validUntil'))
    if valid_until is None:
        raise ValueError('departures')
    chunks = chunk_list((data.get('zet') or {}).get('chunks'))
    return {'releaseId': rid, 'feedVersion': fv, 'sourceZipSha256': src, 'validUntil': valid_until,
            'builderVersion': data.get('builderVersion'),
            'fetchedAt': (data.get('zet') or {}).get('fetchedAt'), 'chunks': chunks}


def chunk_list(chunks) -> list:
    if not isinstance(chunks, list) or not 1 <= len(chunks) <= RETAINED_CHUNKS_MAX:
        raise ValueError('chunks')
    out, seen, parts = [], {}, set()
    for c in chunks:
        if not isinstance(c, dict) or not isinstance(c.get('hash'), str) or not HEX64.fullmatch(c['hash']):
            raise ValueError('chunk-hash')
        if type(c.get('bytes')) is not int or not 1 <= c['bytes'] <= MAX_CHUNK_BYTES:
            raise ValueError('chunk-bytes')
        part = c.get('part')
        if part is not None:
            if not isinstance(part, str) or not re.fullmatch(r'[0-2][0-9]|3[01]', part) or part in parts:
                raise ValueError('chunk-part')
            parts.add(part)
        prior = seen.get(c['hash'])
        if prior and (prior['bytes'] != c['bytes'] or prior.get('part') is None or part is None):
            raise ValueError('chunk-hash')
        seen[c['hash']] = c
        out.append({k: c[k] for k in ('hash', 'bytes', 'part') if k in c})
    return out


def catalogue_entry(body: bytes) -> dict:
    """The zet-schedule entry of /api/city/manifest as the gate compares it; ValueError when it is not one."""
    doc = json.loads(body)
    sources = doc.get('sources') if isinstance(doc, dict) else None
    if not isinstance(sources, list):
        raise ValueError('catalogue')
    entries = [s for s in sources if isinstance(s, dict) and s.get('id') == 'zet-schedule']
    if len(entries) != 1:
        raise ValueError('catalogue-entry')
    entry = entries[0]
    rid = entry.get('releaseId')
    if not (rid is None or (isinstance(rid, str) and RELEASE_ID.match(rid))) or not isinstance(entry.get('status'), str):
        raise ValueError('catalogue-identity')
    return {'releaseId': rid, 'status': entry['status'], 'chunks': chunk_list(entry.get('chunks'))}


def _release_identity(value: dict):
    if 'releaseId' not in value:
        raise ValueError('readiness-release')
    rid = value['releaseId']
    if rid is None or (isinstance(rid, str) and RELEASE_ID.match(rid)):
        return rid
    raise ValueError('readiness-release')


def readiness_verdict(doc, release_id: str | None) -> tuple:
    """The readiness contract, strictly; the single place that knows its wire shape (see READINESS_*).

    ValueError when `doc` is not a readiness document. Otherwise one of
      ('unknown', names)    the Worker could not observe those capabilities just now (a transient R2, ASSETS or
                            RPC failure: `unknown`, or `unknown: true` on a capability); never a contradiction;
      ('converging', _)     the component versions differ (a deploy is still reaching the Durable Objects), or the
                            Worker could not reach a component (its version is null);
      ('other-release', n)  every component runs one version, but n serve another release than `release_id`;
      ('not-ready', n)      one version, the expected release, but `ready` or the capabilities n are not true;
      ('ready', version)    everything holds.
    Missing endpoints, statuses and transport errors are the caller's business: none of them is 'ready'."""
    # The Worker also serves `deployment` and `collector` beside these fields (the soak monitor and /stats read
    # them); this runner reads the schema-1 contract only, so a Worker without it is never 'ready'.
    if not isinstance(doc, dict) or type(doc.get('schema')) is not int or doc['schema'] != READINESS_SCHEMA:
        raise ValueError('readiness-schema')
    if not isinstance(doc.get('ready'), bool):
        raise ValueError('readiness-ready')
    components, capabilities = doc.get('components'), doc.get('capabilities')
    if not isinstance(components, dict) or not isinstance(capabilities, dict):
        raise ValueError('readiness-shape')
    versions, identities, silent = set(), [], []
    for name in READINESS_COMPONENTS:
        c = components.get(name)
        if isinstance(c, dict) and c.get('version') is None and 'version' in c:
            silent.append(name)  # the Worker could not reach that runtime: unknown, never a contradiction
        elif not isinstance(c, dict) or not isinstance(c.get('version'), str) or not VERSION_ID.match(c['version']):
            raise ValueError(f'readiness-component-{name}')
        else:
            versions.add(c['version'])
        identities.append((name, _release_identity(c)))
    unobserved = doc.get('unknown', [])
    if not isinstance(unobserved, list) or not all(isinstance(n, str) for n in unobserved):
        raise ValueError('readiness-unknown')
    for name in READINESS_CAPABILITIES:
        c = capabilities.get(name)
        if not isinstance(c, dict) or not isinstance(c.get('ok'), bool) or c.get('unknown', False) not in (True, False):
            raise ValueError(f'readiness-capability-{name}')
        identities.append((name, _release_identity(c)))
    unobserved = sorted(set(unobserved) | {name for name in READINESS_CAPABILITIES if capabilities[name].get('unknown') is True})
    if unobserved:
        return 'unknown', ','.join(unobserved)
    if silent:
        return 'converging', 'unavailable:' + ','.join(silent)
    if len(versions) != 1:
        return 'converging', ','.join(sorted(versions))
    other = sorted({name for name, rid in identities if rid != release_id})
    if other:
        return 'other-release', ','.join(other)
    down = [name for name in READINESS_CAPABILITIES if capabilities[name]['ok'] is not True]
    if doc['ready'] is not True or down:
        return 'not-ready', ','.join(down) or 'ready'
    return 'ready', versions.pop()


def decode_retained(value) -> dict:
    """shared/transit-release.ts decodeRetainedReleases, strictly; ValueError on anything else."""
    if not isinstance(value, dict) or set(value) - {'schema', 'releases'} or value.get('schema') != 1:
        raise ValueError('retained-schema')
    releases = value.get('releases')
    if not isinstance(releases, list) or len(releases) > RETAINED_MAX:
        raise ValueError('retained-releases')
    ids, out = set(), []
    for e in releases:
        if not isinstance(e, dict) or set(e) - {'releaseId', 'createdAt', 'chunks'}:
            raise ValueError('retained-release')
        rid = e.get('releaseId')
        if not isinstance(rid, str) or len(rid) > 128 or not RELEASE_ID.match(rid) or rid in ids:
            raise ValueError('retained-release-id')
        ids.add(rid)
        if parse_iso(e.get('createdAt')) is None:
            raise ValueError('retained-created-at')
        chunks = e.get('chunks')
        if (not isinstance(chunks, list) or not 1 <= len(chunks) <= RETAINED_CHUNKS_MAX
                or not all(isinstance(h, str) and HEX64.match(h) for h in chunks) or len(set(chunks)) != len(chunks)):
            raise ValueError('retained-chunks')
        out.append({'releaseId': rid, 'createdAt': e['createdAt'], 'chunks': list(chunks)})
    return {'schema': 1, 'releases': out}


def retain(releases: list, now: dt.datetime, keep_ids=()) -> list:
    """Release 0, every release of the last 30 days, the latest 3 and `keep_ids` (the served one, the candidate)."""
    cutoff = now - dt.timedelta(days=RETAIN_DAYS)
    ranked = sorted((r for r in releases if not r['releaseId'].startswith(RELEASE0_PREFIX)),
                    key=lambda r: (r['createdAt'], r['releaseId']), reverse=True)
    latest = {r['releaseId'] for r in ranked[:RETAIN_LATEST]}
    return [r for r in releases if r['releaseId'].startswith(RELEASE0_PREFIX) or r['releaseId'] in keep_ids
            or r['releaseId'] in latest or parse_iso(r['createdAt']) >= cutoff]


def validate_candidate(manifest: dict, *, source_sha: str, built_at: str, now: dt.datetime, deployed: dict | None) -> list:
    """Offline checks of the generated manifest against what this run pinned. Returns problem codes."""
    problems = []
    fv, rid = manifest.get('feedVersion'), manifest.get('releaseId')
    if not (isinstance(fv, str) and FEED_VERSION.match(fv) and isinstance(rid, str) and RELEASE_ID.match(rid)
            and rid.startswith(fv + '-')):
        return ['candidate-identity']
    if manifest.get('builderVersion') != BUILDER_VERSION:
        problems.append('candidate-builder-version')
    if manifest.get('sourceZipSha256') != source_sha:
        problems.append('candidate-source-sha256')
    if manifest.get('builtAt') != built_at:
        problems.append('candidate-built-at')
    valid_until = parse_iso((manifest.get('departures') or {}).get('validUntil'))
    if valid_until is None or valid_until - now < MIN_COVERAGE:
        problems.append('candidate-departures-horizon')
    try:
        chunks = chunk_list((manifest.get('zet') or {}).get('chunks'))
        if len({c['part'] for c in chunks if 'part' in c}) != 32:
            problems.append('candidate-shards')
    except ValueError:
        problems.append('candidate-chunks')
    if deployed is not None:
        if feed_regressed(fv, deployed['feedVersion']):
            problems.append('candidate-feed-version-regressed')
        if deployed['sourceZipSha256'] == source_sha and fv != deployed['feedVersion']:
            problems.append('candidate-feed-version-mismatch')
    return problems


def verify_staged(repo: Path, manifest: dict, manifest_bytes: bytes) -> list:
    """Every staged object: key allowlist, file inside the release's stage, size and SHA-256 as the manifest names them."""
    rid = manifest['releaseId']
    stage = (repo / STAGING_DIR / rid).resolve()
    bad = lambda why: Abort('staged-object-mismatch', why, candidate=True)  # noqa: E731
    try:
        doc = json.loads((stage / 'objects.json').read_bytes())
        staged_manifest = (stage / 'transit-release.json').read_bytes()
    except (OSError, ValueError) as error:
        raise bad(f'unreadable stage: {type(error).__name__}')
    if staged_manifest != manifest_bytes:
        raise bad('staged manifest differs from the generated one')
    if doc.get('releaseId') != rid or doc.get('contentType') != 'application/json' or not isinstance(doc.get('objects'), list):
        raise bad('objects.json header')
    expected = {c['hash']: c['bytes'] for c in chunk_list(manifest['zet']['chunks'])}
    out, seen = [], {}
    for o in doc['objects']:
        digest = o.get('sha256') if isinstance(o, dict) else None
        if not isinstance(digest, str) or digest not in expected:
            raise bad('object not in manifest')
        if digest in seen:
            # Two partitions with identical bytes (empty shards) are one content-addressed object: the builder lists
            # it once per partition, it is staged and uploaded once, and the manifest keeps every part reference.
            if o != seen[digest]:
                raise bad(f'conflicting entries for {digest}')
            continue
        if o.get('key') != f'{CHUNK_PREFIX}{digest}.json' or o.get('bytes') != expected[digest]:
            raise bad(f'key or size of {digest}')
        file = (repo / str(o.get('file', ''))).resolve()
        if file != stage / 'chunks' / f'{digest}.json':
            raise bad(f'file of {digest}')
        try:
            data = file.read_bytes()
        except OSError:
            raise bad(f'missing {digest}')
        if sha256(data) != digest or len(data) != expected[digest]:
            raise bad(f'bytes of {digest}')
        seen[digest] = o
        out.append({'key': o['key'], 'file': file, 'sha256': digest})
    if set(seen) != set(expected):
        raise bad('manifest chunk not staged')
    if manifest.get('builderVersion') is not None:
        try:
            assets = json.loads((stage / 'artefacts.json').read_bytes())
        except (OSError, ValueError):
            raise bad('unreadable artefacts')
        if assets.get('releaseId') != rid or not isinstance(assets.get('artefacts'), list):
            raise bad('artefacts header')
        expected_assets = {Path(path).name: manifest['motion'].get(field) for field, path in MOTION.items()}
        found = set()
        for o in assets['artefacts']:
            name = Path(str(o.get('file', ''))).name
            file = (repo / str(o.get('file', ''))).resolve()
            if (name not in expected_assets or name in found or file != stage / 'artefacts' / name
                    or o.get('key') != f'transit/releases/artefacts/{rid}/{name}'
                    or o.get('sha256') != expected_assets[name]):
                raise bad('artefact identity')
            data = file.read_bytes()
            if sha256(data) != expected_assets[name] or len(data) != o.get('bytes'):
                raise bad('artefact bytes')
            found.add(name)
            out.append({'key': o['key'], 'file': file, 'sha256': o['sha256']})
        if found != set(expected_assets):
            raise bad('manifest artefact not staged')
    return out


def unique_hashes(chunks) -> list:
    """The distinct content hashes of a chunk list, in order: what is stored and retained once, whatever the
    number of partitions that share one."""
    return list(dict.fromkeys(c['hash'] for c in chunks))


def access_credentials(path: Path) -> dict:
    """CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET from a KEY=VALUE file; nothing else is read or kept.
    The file must be a regular file owned by this user with no group or world bits (0600 or stricter)."""
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_CLOEXEC)
    except OSError:
        raise Abort('access-env-unreadable')
    with os.fdopen(fd, 'rb') as f:
        st = os.fstat(f.fileno())
        if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
            raise Abort('access-env-insecure')
        try:
            text = f.read(65536).decode('utf-8')
        except (OSError, UnicodeDecodeError):
            raise Abort('access-env-unreadable')
    values = {}
    for line in text.splitlines():
        line = line.strip()
        if line.startswith('export '):
            line = line[7:].lstrip()
        key, sep, value = line.partition('=')
        if sep and key.strip() in ACCESS_KEYS:
            value = value.strip()
            if len(value) >= 2 and value[0] == value[-1] and value[0] in '"\'':
                value = value[1:-1]
            values[key.strip()] = value
    if not all(values.get(k) for k in ACCESS_KEYS):
        raise Abort('access-credentials-missing')
    return values


def validate_checkpoint(doc) -> dict:
    """The twin's checkpoint receipt, exactly {key: private/twin/checkpoints/<iso>.json.gz, sha256, releaseId}
    (worker/do/twin-do.ts CheckpointReceipt); releaseId is null while only release 0 is served."""
    if not isinstance(doc, dict) or set(doc) != {'key', 'sha256', 'releaseId'}:
        raise Abort('checkpoint-receipt-invalid', 'fields')
    if not (isinstance(doc['key'], str) and CHECKPOINT_KEY.match(doc['key'])):
        raise Abort('checkpoint-receipt-invalid', 'key')
    if not (isinstance(doc['sha256'], str) and HEX64.match(doc['sha256'])):
        raise Abort('checkpoint-receipt-invalid', 'sha256')
    rid = doc['releaseId']
    if not (rid is None or (isinstance(rid, str) and RELEASE_ID.match(rid))):
        raise Abort('checkpoint-receipt-invalid', 'releaseId')
    return {'key': doc['key'], 'sha256': doc['sha256'], 'releaseId': rid}


def decode_expect(value) -> dict:
    """What the gate requires to be served: stored in inflight.json for the candidate and for the rollback target."""
    if not isinstance(value, dict):
        raise ValueError('expect')
    rid, man, cat = value.get('releaseId'), value.get('manifestSha256'), value.get('catalogue')
    if not (rid is None or (isinstance(rid, str) and RELEASE_ID.match(rid))):
        raise ValueError('expect-release')
    if not (man is None or (isinstance(man, str) and HEX64.match(man))):
        raise ValueError('expect-manifest')
    if not isinstance(cat, dict) or not isinstance(cat.get('status'), str):
        raise ValueError('expect-catalogue')
    crid = cat.get('releaseId')
    if not (crid is None or (isinstance(crid, str) and RELEASE_ID.match(crid))):
        raise ValueError('expect-catalogue')
    return {'releaseId': rid, 'manifestSha256': man,
            'catalogue': {'releaseId': crid, 'status': cat['status'], 'chunks': chunk_list(cat.get('chunks'))}}


def decode_inflight(value) -> dict:
    """inflight.json schema 2; ValueError on anything else (an older or damaged file needs a human)."""
    if not isinstance(value, dict) or value.get('schema') != 2 or value.get('state') not in INFLIGHT_STATES:
        raise ValueError('inflight-schema')
    for key in ('commit', 'base'):
        if not isinstance(value.get(key), str) or not SHA1.match(value[key]):
            raise ValueError(f'inflight-{key}')
    if value.get('revert') is not None and not (isinstance(value['revert'], str) and SHA1.match(value['revert'])):
        raise ValueError('inflight-revert')
    if not isinstance(value.get('sourceSha256'), str) or not HEX64.match(value['sourceSha256']):
        raise ValueError('inflight-source')
    if not isinstance(value.get('fingerprint'), str) or parse_iso(value.get('createdAt')) is None:
        raise ValueError('inflight-fields')
    decode_expect(value.get('candidate'))
    decode_expect(value.get('previous'))
    return value


# ---- adapters (replaced in tests) ----------------------------------------------
class Commands:
    def __init__(self, env: dict):
        self.env = env

    def run(self, argv: list, cwd: Path, timeout: float):
        try:
            p = subprocess.run(argv, cwd=cwd, env=self.env, stdin=subprocess.DEVNULL, capture_output=True,
                               timeout=timeout, check=False)
            return p.returncode, p.stdout, p.stderr
        except subprocess.TimeoutExpired:
            return 124, b'', b'timed out'
        except OSError as error:
            return 127, b'', str(error).encode()


class HttpError(Exception):
    pass


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Http:
    def request(self, method, url, headers, body=None, timeout=60, max_bytes=MAX_JSON_BYTES, follow=False):
        opener = urllib.request.build_opener() if follow else urllib.request.build_opener(_NoRedirect)
        request = urllib.request.Request(url, data=body, method=method, headers=headers)
        try:
            try:
                response = opener.open(request, timeout=timeout)
            except urllib.error.HTTPError as error:  # a status, not a transport failure
                response = error
            try:
                status, got = response.getcode(), response.headers or {}
                data = response.read(max_bytes + 1) if method != 'HEAD' else b''
            finally:
                response.close()
        except (urllib.error.URLError, http.client.HTTPException, OSError, ValueError, AttributeError) as error:
            raise HttpError(type(error).__name__)
        if len(data) > max_bytes:
            raise HttpError('too-large')
        return status, {k.lower(): v for k, v in got.items()}, data


class Clock:
    def now(self) -> dt.datetime:
        return dt.datetime.now(dt.timezone.utc)

    def sleep(self, seconds: float):
        time.sleep(seconds)


# ---- local state ---------------------------------------------------------------
def fsync_dir(directory: Path):
    """Makes a rename or a new entry in `directory` survive a power loss, not only a process crash."""
    fd = os.open(directory, os.O_RDONLY | getattr(os, 'O_DIRECTORY', 0))
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write_private(path: Path, data: bytes):
    """Atomic and durable: the bytes reach the disk (fsync) before the rename, and the rename reaches the disk
    (fsync of the directory) before this returns, so after a power cut the file holds the old or the new bytes."""
    tmp = path.with_name(path.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
        f.flush()
        os.fsync(f.fileno())
    os.replace(tmp, path)
    fsync_dir(path.parent)


def read_json(path: Path, default):
    try:
        return json.loads(path.read_bytes())
    except FileNotFoundError:
        return default


def private_dir(path: Path, create=True) -> Path:
    if create:
        path.mkdir(mode=0o700, parents=True, exist_ok=True)
    try:
        st = os.lstat(path)
    except OSError:
        raise Abort('state-dir-insecure', f'{path} is not accessible')
    if not stat.S_ISDIR(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
        raise Abort('state-dir-insecure', str(path))
    return path


def check_state_root(path: Path, create=True) -> Path:
    """The state directory is private and outside every git work tree (so never inside a user's checkout).
    With create=False nothing is written: a missing directory passes if it would be created outside git."""
    path = path.absolute()
    for parent in [path, *path.parents]:
        if (parent / '.git').exists():
            raise Abort('state-dir-inside-git', str(parent))
    if not create and not os.path.lexists(path):
        return path
    return private_dir(path, create)


class Log:
    def __init__(self, run_dir: Path):
        self.dir, self.secrets, self.n = run_dir, set(), 0

    def redact(self, text: str) -> str:
        for secret in self.secrets:
            text = text.replace(secret, '[redacted]')
        return text

    def line(self, text: str):
        text = self.redact(f'{iso(dt.datetime.now(dt.timezone.utc))} {text}')
        with open(os.open(self.dir / 'run.log', os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600), 'a') as f:
            f.write(text + '\n')
        print(text, flush=True)

    def command(self, name: str, argv: list, code: int, out: bytes, err: bytes):
        self.n += 1
        cut = lambda b: b[-(1 << 20):].decode('utf-8', 'replace')  # noqa: E731
        body = f'$ {" ".join(argv)}\nexit {code}\n--- stdout\n{cut(out)}\n--- stderr\n{cut(err)}\n'
        write_private(self.dir / f'cmd-{self.n:03d}-{name}.log', self.redact(body).encode())


# ---- the run -------------------------------------------------------------------
class Maintenance:
    def __init__(self, args, commands, http, clock, target=None):
        self.args, self.cmd, self.http, self.clock = args, commands, http, clock
        self.target = target or Target()
        self.state = Path(args.state_dir).absolute()
        self.repo = self.state / 'repo'
        self.publish = args.publish
        t = clock.now()
        self.started = t.replace(microsecond=t.microsecond // 1000 * 1000)
        self.deadline = self.started + dt.timedelta(seconds=RUN_BUDGET)
        self.hold = 0.0  # seconds every step must leave free (the post-push reserve before the push)
        self.terminating = False
        self.served = (None, b'')
        self.creds = None
        self.inflight = None
        self.run_id = self.started.strftime('%Y%m%dT%H%M%SZ') + '-' + uuid.uuid4().hex[:8]
        self.run_dir = private_dir(self.state / 'runs' / self.run_id)
        self.log = Log(self.run_dir)
        self.status = {'schema': 1, 'runId': self.run_id, 'mode': 'publish' if self.publish else 'check',
                       **({'rehearsal': True} if self.target.rehearsal else {}),
                       'phase': 'start', 'startedAt': iso(self.started), 'updatedAt': iso(self.started),
                       'active': None, 'candidate': None, 'reason': None, 'commit': None, 'inflight': None,
                       'outcome': None, 'errors': []}
        self.result = {'runId': self.run_id, 'phases': []}
        self.cf_login = None  # an isolated instance's login: None unchecked, '' checked fine, else the problem

    # -- plumbing
    def now(self) -> dt.datetime:
        return self.clock.now()

    def left(self, reserve: float = 0.0) -> float:
        return (self.deadline - self.now()).total_seconds() - reserve

    def sh(self, name, argv, cwd=None, timeout=600, ok=True, code=None, candidate=False, reserve=None, stdout_is_data=False):
        """A command clipped to the run budget; cut short by the budget is never the candidate's failure.
        stdout_is_data: stdout is an object's bytes, logged by size and SHA-256 rather than copied into the log."""
        limit = self.left(self.hold if reserve is None else reserve)
        if limit < MIN_STEP:
            raise Abort('budget-exhausted', name)
        clipped = min(timeout, limit)
        rc, out, err = self.cmd.run(argv, cwd or self.state, clipped)
        logged = f'[{len(out)} bytes, sha256 {sha256(out)}]\n'.encode() if stdout_is_data and rc == 0 else out
        self.log.command(name, argv, rc, logged, err)
        if rc == 124 and clipped < timeout:
            raise Abort('budget-exhausted', f'{name} cut short')
        if ok and rc != 0:
            raise Abort(code or f'{name}-failed', f'exit {rc}', candidate=candidate)
        return rc, out, err

    def git(self, name, *argv, ok=True, timeout=600, code=None):
        return self.sh(f'git-{name}', ['git', '-C', str(self.repo), *self.target.git_config, *argv], cwd=self.repo, ok=ok, timeout=timeout, code=code)

    def get(self, url, max_bytes=MAX_JSON_BYTES, follow=False, attempts=3, headers=None):
        """Pre-push reads only: retried, then an abort (nothing has been pushed yet)."""
        for attempt in range(attempts):
            limit = self.left(self.hold)
            if limit < MIN_STEP:
                raise Abort('budget-exhausted', url)
            try:
                status, hdrs, body = self.http.request('GET', url, {'User-Agent': self.target.user_agent, 'Cache-Control': 'no-cache', **(headers or {})},
                                                       timeout=min(120, limit), max_bytes=max_bytes, follow=follow)
                self.log.line(f'GET {url} -> {status} ({len(body)} B)')
                if status < 500 and status != 429:
                    return status, hdrs, body
            except HttpError as error:
                self.log.line(f'GET {url} -> {error}')
            self.clock.sleep(5 * (attempt + 1))
        raise Abort('http-unavailable', url)

    def probe(self, url, until: dt.datetime, timeout=PROBE_TIMEOUT, max_bytes=MAX_JSON_BYTES, headers=None):
        """One gate observation: (status, body), status None for a transport failure or no time left. Never raises."""
        limit = min(timeout, (until - self.now()).total_seconds())
        if limit < 1:
            return None, b''
        try:
            status, _, body = self.http.request('GET', url, {'User-Agent': self.target.user_agent, 'Cache-Control': 'no-cache',
                                                             'Accept': 'application/json', **(headers or {})},
                                                timeout=limit, max_bytes=max_bytes, follow=False)
        except HttpError as error:
            self.log.line(f'GET {url} -> {error}')
            return None, b''
        self.log.line(f'GET {url} -> {status} ({len(body)} B)')
        return status, body

    def phase(self, phase, **fields):
        self.status.update(fields, phase=phase, updatedAt=iso(self.now()))
        self.result['phases'].append({'phase': phase, 'at': self.status['updatedAt']})
        self.log.line(f'phase {phase}')
        data = (json.dumps(self.status, indent=1) + '\n').encode()
        write_private(self.state / 'status.json', data)
        # Heartbeat: short and best effort. Never on the way out of a SIGTERM, never at the cost of the budget.
        if self.publish and not self.terminating and self.left() > HEARTBEAT_TIMEOUT + MIN_STEP:
            try:
                self.r2_put(STATUS_KEY, data, 'status', timeout=HEARTBEAT_TIMEOUT, reserve=0)
            except Abort as error:
                self.log.line(f'status upload failed: {error.code}')

    def credentials(self) -> dict:
        """The headers that pass the app's Access gate: the service token (production), or a rehearsal's local bypass."""
        if self.creds is None:
            if self.target.rehearsal:
                self.creds = rehearsal_headers(self.target.access_env)
            else:
                creds = access_credentials(Path(self.args.access_env))
                self.creds = {'CF-Access-Client-Id': creds['CF_ACCESS_CLIENT_ID'], 'CF-Access-Client-Secret': creds['CF_ACCESS_CLIENT_SECRET']}
            self.log.secrets.update(self.creds.values())
        return self.creds

    def access_headers(self) -> dict:
        return dict(self.credentials())

    # -- R2 through the existing cf CLI
    def cf_account(self):
        """With an isolated cf instance (cfa), whose calls carry no account, its login must see exactly the configured
        accountId before any R2 call; checked once per run, and a failed check refuses every later R2 call too (the
        heartbeat on the way out included). The native cf needs nothing: CLOUDFLARE_ACCOUNT_ID names the account."""
        if self.target.rehearsal or not self.target.cf_isolated:
            return
        if self.cf_login is None:
            self.cf_login = 'unchecked'
            rc, out, err = self.sh('cf-whoami', [self.target.cf_binary, 'auth', 'whoami'], ok=False, timeout=60, reserve=0,
                                   stdout_is_data=True)
            self.cf_login = whoami_problem(rc, out, self.target.account_id) or ''
        if self.cf_login:
            raise Abort('cf-account-mismatch', f'{self.target.cf_binary}: {self.cf_login}')

    def r2_get(self, key) -> bytes | None:
        """The object, or None only when the CLI says, unambiguously, that this key is absent. Anything else aborts.
        The body is read from stdout (cf) into the run's private destination, or from the file a template names."""
        self.cf_account()
        dest = self.run_dir / 'r2-get.bin'
        dest.unlink(missing_ok=True)
        to_stdout = self.target.r2_get_to_stdout
        rc, out, err = self.sh('r2-get', self.target.r2_get_argv(key, str(dest)), ok=False, timeout=300, stdout_is_data=to_stdout)
        result = r2_get_result(rc, out, err, dest, to_stdout)
        if result is R2_ERROR:
            raise Abort('r2-get-failed', key)
        return result

    def r2_put(self, key, data: bytes, name='upload', timeout=300, reserve=None):
        self.cf_account()
        src = self.run_dir / f'r2-{name}.json'
        write_private(src, data)
        self.sh('r2-put', self.target.r2_put_argv(key, str(src)), code='r2-put-failed', timeout=timeout, reserve=reserve)

    def r2_put_verified(self, key, data: bytes, immutable: bool):
        """Content-addressed objects are never overwritten with other bytes; every write is read back."""
        if immutable:
            existing = self.r2_get(key)
            if existing is not None:
                if sha256(existing) != sha256(data):
                    raise Abort('r2-existing-mismatch', key)
                return 'present'
        self.r2_put(key, data)
        back = self.r2_get(key)
        if back is None or sha256(back) != sha256(data):
            raise Abort('r2-readback-mismatch', key)
        return 'written'

    # -- inflight state: written ahead of every remote step after the push, so it is accurate whatever stops the run
    def save_inflight(self, **changes):
        self.inflight.update(changes, updatedAt=iso(self.now()))
        write_private(self.state / 'inflight.json', (json.dumps(self.inflight, indent=1) + '\n').encode())
        self.status['inflight'] = self.inflight['state']

    def clear_inflight(self):
        (self.state / 'inflight.json').unlink(missing_ok=True)
        fsync_dir(self.state)  # the removal is as durable as every write ahead of it
        self.inflight = None
        self.status['inflight'] = None

    def pending_outcome(self) -> str:
        inflight = self.inflight
        if inflight is None:
            try:
                inflight = read_json(self.state / 'inflight.json', None)
            except (OSError, ValueError):
                return 'manual-recovery-required'
            if inflight is None:
                return 'failed'
        state = inflight.get('state') if isinstance(inflight, dict) else None
        return PENDING_OUTCOME.get(state, 'manual-recovery-required')

    def drive(self, step) -> str:
        """Runs a post-push step. Whatever stops it (an abort, a crash, SIGTERM) leaves inflight.json as written
        ahead of the last remote action and reports pending, never published and never failed-before-push."""
        try:
            return step()
        except BaseException as error:  # noqa: BLE001 - every exit after the push is accounted for
            if isinstance(error, (Terminated, KeyboardInterrupt)):
                self.terminating, code = True, 'interrupted'
            elif isinstance(error, Abort):
                code = error.code
            else:
                code = 'internal-error'
            self.log.line(f'post-push stop {code}\n' + (traceback.format_exc() if not isinstance(error, Abort) else str(error)))
            self.status['errors'] = [code]
            if self.inflight is not None:
                try:
                    self.save_inflight(code=code)
                except BaseException:  # noqa: BLE001 - the file still holds the last state written ahead
                    pass
            return self.expire_if_stale(code) or self.pending_outcome()

    def expire_if_stale(self, code: str) -> str | None:
        """The 24 h pending limit on every way a run can end pending, the exceptional ones included (a resume whose
        fetch keeps failing, a crash, SIGTERM): past it the record becomes manual and a human decides. Never a revert.
        None while the record is younger, or when there is no pending record."""
        inflight = self.inflight
        if inflight is None:
            try:
                inflight = decode_inflight(read_json(self.state / 'inflight.json', None))
            except (OSError, ValueError, TypeError, AttributeError):
                return None
        if inflight.get('state') not in PENDING_OUTCOME:
            return None
        created = parse_iso(inflight.get('createdAt'))
        if created is None or self.now() - created <= PENDING_MAX:
            return None
        try:
            if self.inflight is None:
                self.inflight = inflight
            self.save_inflight(state='manual', code='pending-expired', lastCode=code)
        except BaseException:  # noqa: BLE001 - reported manual either way; the file keeps the last durable state
            pass
        self.status['errors'] = ['pending-expired']
        return 'manual-recovery-required'

    def pend(self, code: str) -> str:
        """An unknown or transient result: inflight stays for the next run; too old and a human decides."""
        self.status['errors'] = [code]
        created = parse_iso(self.inflight.get('createdAt'))
        if created is not None and self.now() - created > PENDING_MAX:
            self.save_inflight(state='manual', code='pending-expired', lastCode=code)
            self.status['errors'] = ['pending-expired']
            return 'manual-recovery-required'
        self.save_inflight(code=code)
        return self.pending_outcome()

    def manual(self, code: str) -> str:
        self.status['errors'] = [code]
        self.save_inflight(state='manual', code=code)
        return 'manual-recovery-required'

    # -- steps
    def resume(self) -> str | None:
        """A pushed activation an earlier run did not finish goes through the same gates before anything else."""
        try:
            raw = read_json(self.state / 'inflight.json', None)
        except (OSError, ValueError):
            raise Abort('inflight-unresolved', 'inflight.json does not decode; inspect, then remove it')
        if raw is None:
            return None
        try:
            self.inflight = decode_inflight(raw)
        except ValueError:
            raise Abort('inflight-unresolved', 'inflight.json is not a schema 2 record; inspect, then remove it')
        identity = self.inflight.get('target')
        if identity != self.target.identity() and (identity is not None or self.target.release_branch != 'main'):
            self.inflight = None
            raise Abort('inflight-unresolved', 'release target differs from the in-flight owner')
        self.status.update(inflight=self.inflight['state'], commit=self.inflight['commit'], candidate=self.inflight.get('releaseId'))
        if self.inflight['state'] == 'manual':
            self.status['errors'] = [self.inflight.get('code') or 'manual']
            return 'manual-recovery-required'
        if not self.publish:  # check mode changes nothing remote, so it does not resume either
            self.status['errors'] = ['inflight-needs-publish-run']
            return self.pending_outcome()
        self.phase('resume')
        return self.drive(self.resume_step)

    def resume_step(self) -> str:
        inflight = self.inflight
        self.attach_clone()
        state = inflight['state']
        if state == 'pushing':  # stopped around the push: did it land?
            head = self.fetch_main()
            if head != inflight['commit']:
                landed = self.is_ancestor(inflight['commit'], head)
                if landed is None:
                    return self.pend('push-state-unknown')
                if landed is False:
                    self.log.line('the interrupted push never reached main; nothing was activated')
                    self.clear_inflight()
                    self.status['errors'] = ['push-not-landed']
                    return 'failed'
            self.save_inflight(state='activating', pushedAt=iso(self.now()))
            state = 'activating'
        if state == 'activating':
            self.hold = REVERT_RESERVE
            return self.activate()
        if state == 'revert-due':
            return self.revert()
        head = self.fetch_main()  # 'reverting'
        if head == inflight['revert']:
            return self.verify_revert()
        if head == inflight['commit']:
            self.save_inflight(state='revert-due', revert=None)
            return self.revert()
        return self.manual('main-moved-during-revert')

    def served_release(self) -> dict | None:
        status, _, body = self.get(f'{self.target.app}/data/transit-release.json')
        self.served = (status, body)
        if status == 404:
            return None
        if status != 200:
            raise Abort('deployed-manifest-http', str(status))
        try:
            release = decode_deployed(json.loads(body))
        except ValueError:
            self.log.line('served transit manifest does not decode')
            return {'invalid': True}
        release['bytes'] = body
        return release

    def download_source(self) -> dict:
        status, head, _ = self.http_head(self.target.source_url)
        if status == 200 and int(head.get('content-length') or 0) > MAX_ZIP_BYTES:
            raise Abort('source-too-large')
        status, hdrs, body = self.get(self.target.source_url, max_bytes=MAX_ZIP_BYTES, follow=True)
        if status != 200:
            raise Abort('source-http', str(status))
        if not body.startswith(b'PK\x03\x04'):
            raise Abort('source-not-zip')
        try:
            modified = email.utils.parsedate_to_datetime(hdrs['last-modified'])
        except (KeyError, TypeError, ValueError):
            raise Abort('source-no-last-modified')
        if modified.tzinfo is None or modified > self.started:
            raise Abort('source-last-modified-invalid')
        path = self.run_dir / 'source.zip'
        write_private(path, body)
        return {'path': path, 'sha256': sha256(body), 'bytes': len(body), 'builtAt': iso(modified),
                'lastModified': hdrs['last-modified'], 'etag': hdrs.get('etag')}

    def http_head(self, url):
        try:
            return self.http.request('HEAD', url, {'User-Agent': self.target.user_agent}, timeout=min(60, max(1, self.left(self.hold))),
                                     max_bytes=0, follow=True)
        except HttpError:
            return 0, {}, b''

    def clone_fresh(self):
        """Clone into DIR/clone-staging/repo, mark it, then rename it to DIR/repo, so DIR/repo is either a complete
        marked clone or absent. A staging directory left by an interrupted clone is removed only when it is a
        private directory of this user holding our staging marker; anything else is refused, never deleted."""
        staging = self.state / CLONE_STAGING
        owner = staging / STAGING_MARKER
        stamp = {'schema': 2, 'target': self.target.identity(), 'purpose': 'clone-staging'}
        if os.path.lexists(staging):
            st = os.lstat(staging)
            try:
                ours = (stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid() and not os.path.islink(owner)
                        and owner.is_file() and read_json(owner, None) == stamp)
            except (OSError, ValueError):
                ours = False
            if not ours:
                raise Abort('clone-staging-unmanaged', f'{staging} is not this runner\'s staging directory; refusing to delete it')
            self.log.line('removing the staging directory of an interrupted clone')
            shutil.rmtree(staging)
        staging.mkdir(mode=0o700)
        write_private(owner, json.dumps(stamp).encode())
        target = staging / 'repo'
        self.sh('git-clone', ['git', *self.target.git_config, 'clone', '--no-tags', '--single-branch', '--branch', self.target.release_branch, self.target.origin, str(target)],
                cwd=staging, timeout=1200, code='clone-failed')
        if not (target / '.git').is_dir():
            raise Abort('clone-failed', 'no .git in the clone')
        write_private(target / '.git' / CLONE_MARKER, json.dumps({'schema': 2, 'target': self.target.identity()}).encode())
        os.rename(target, self.repo)
        fsync_dir(self.state)
        owner.unlink()
        staging.rmdir()

    def attach_clone(self):
        """The existing clone is used only when it is ours: marker, origin and top level."""
        marker = self.repo / '.git' / CLONE_MARKER
        try:
            recorded = read_json(marker, {})
            pinned = recorded == {'schema': 2, 'target': self.target.identity()}
            old_main = self.target.release_branch == 'main' and recorded == {'schema': 1, 'origin': self.target.origin}
            managed = (self.repo / '.git').is_dir() and not self.repo.is_symlink() and (pinned or old_main)
        except (OSError, ValueError, AttributeError):
            managed = False
        if not managed:
            raise Abort('clone-unmanaged', 'no maintenance marker; refusing to touch this repository')
        _, url, _ = self.git('origin', 'config', '--get', 'remote.origin.url', timeout=30)
        _, top, _ = self.git('toplevel', 'rev-parse', '--show-toplevel', timeout=30)
        if url.decode().strip() != self.target.origin or Path(top.decode().strip()).resolve() != self.repo.resolve():
            raise Abort('clone-unmanaged', 'origin or top level differ')

    def prepare_clone(self) -> str:
        if not os.path.lexists(self.repo):
            self.clone_fresh()
        self.attach_clone()
        base = self.fetch_main()
        self.git('checkout', 'checkout', '--force', '--detach', base)
        self.git('reset', 'reset', '--hard', base)
        self.git('clean', 'clean', '-ffdxq', '-e', 'node_modules')
        _, head, _ = self.git('head', 'rev-parse', 'HEAD', timeout=30)
        if head.decode().strip() != base:
            raise Abort('clone-head-mismatch')
        return base

    def fetch_main(self) -> str:
        branch = self.target.release_branch
        remote = f'refs/remotes/origin/{branch}'
        self.git('fetch', 'fetch', '--no-tags', 'origin', f'+refs/heads/{branch}:{remote}', code='fetch-failed', timeout=120)
        _, out, _ = self.git('main', 'rev-parse', '--verify', remote + '^{commit}', timeout=30)
        head = out.decode().strip()
        if not SHA1.match(head):
            raise Abort('fetch-failed', 'main head')
        return head

    def tree_of(self, commit: str) -> str:
        _, out, _ = self.git('tree', 'rev-parse', '--verify', f'{commit}^{{tree}}', timeout=30, code='tree-unreadable')
        tree = out.decode().strip()
        if not SHA1.match(tree):
            raise Abort('tree-unreadable', commit)
        return tree

    def is_ancestor(self, commit: str, head: str):
        """True / False, or None when git cannot tell (e.g. the commit object is not in this clone)."""
        rc, _, _ = self.git('ancestor', 'merge-base', '--is-ancestor', commit, head, ok=False, timeout=60)
        return True if rc == 0 else False if rc == 1 else None

    def changed_paths(self) -> list:
        _, out, _ = self.git('status', 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames')
        return sorted({entry[3:].decode('utf-8', 'replace') for entry in out.split(b'\0') if len(entry) > 3})

    def build_candidate(self, source, now, deployed) -> dict:
        self.sh('builder', ['node', BUILDER, '--zip', str(source['path']), '--built-at', source['builtAt'], '--now', iso(now)],
                cwd=self.repo, timeout=1800, code='builder-failed')
        paths = self.changed_paths()
        outside = disallowed_paths(paths)
        if outside:
            self.result['disallowed'] = outside[:50]
            raise Abort('diff-outside-allowlist', ', '.join(outside[:10]), candidate=True)
        if MANIFEST_PATH not in paths:
            raise Abort('manifest-unchanged', candidate=True)
        manifest_bytes = (self.repo / MANIFEST_PATH).read_bytes()
        try:
            manifest = json.loads(manifest_bytes)
        except ValueError:
            raise Abort('candidate-json', candidate=True)
        if not isinstance(manifest, dict):
            raise Abort('candidate-json', candidate=True)
        problems = validate_candidate(manifest, source_sha=source['sha256'], built_at=source['builtAt'], now=now,
                                      deployed=deployed if deployed and not deployed.get('invalid') else None)
        for field, file in MOTION.items():
            if sha256((self.repo / file).read_bytes()) != (manifest.get('motion') or {}).get(field):
                problems.append('candidate-motion')
        if problems:
            raise Abort(problems[0], ', '.join(problems), candidate=True)
        objects = verify_staged(self.repo, manifest, manifest_bytes)
        return {'releaseId': manifest['releaseId'], 'feedVersion': manifest['feedVersion'], 'manifest': manifest,
                'bytes': manifest_bytes, 'objects': objects, 'paths': paths}

    def ensure_dependencies(self):
        """npm ci in the clone when its lock changed or node_modules is missing, before anything runs node: the
        builder itself imports esbuild. A failed install is not the candidate's failure."""
        lock = sha256((self.repo / 'package-lock.json').read_bytes())
        installed = read_json(self.state / 'npm-installed.json', {})
        if installed.get('lockSha256') != lock or not (self.repo / 'node_modules').is_dir():
            self.sh('npm-ci', self.target.install, cwd=self.repo, timeout=1200, code='gate-npm-ci')
            write_private(self.state / 'npm-installed.json', json.dumps({'lockSha256': lock}).encode())

    def acceptance_argv(self) -> list | None:
        config = read_json(self.state / 'config.json', {})
        argv = config.get('acceptanceCommand') if isinstance(config, dict) else None
        if isinstance(argv, list) and argv and argv[0] in ('npm', 'node') and all(isinstance(a, str) and a for a in argv):
            return argv
        return None

    def gate_config(self) -> str:
        """What the gates are: a failure they demonstrated blocks the candidate only while they stay the same."""
        return sha256(json.dumps([self.target.gates, self.target.join, self.acceptance_argv()]).encode())

    def clear_build_output(self):
        """No gate sees build output it did not make: app/dist (the Worker test pool serves it as ASSETS, so a
        previous candidate's build would put a release into tests written for release 0) and local wrangler state.
        prepare_clone already cleans every ignored file at the start of a run; this holds whatever ran since."""
        for rel in BUILD_OUTPUTS:
            path = self.repo / rel
            if os.path.lexists(path):
                self.log.line(f'removing build output {rel} before the gates')
                shutil.rmtree(path) if path.is_dir() and not path.is_symlink() else path.unlink()

    def run_gates(self, source_zip=None):
        # A demonstrated red gate is the candidate's failure; a missing validator or acceptance command, unavailable
        # or insufficient evidence and a broken tool are not, and are retried.
        self.clear_build_output()
        for name, argv in self.target.gates:
            self.gate(name, argv, timeout=1500, evidence=False)
        if not (self.repo / JOIN_VALIDATOR).is_file():
            raise Abort('join-validator-missing', 'required check absent: fail closed')
        argv = self.acceptance_argv()
        if argv is None:
            raise Abort('acceptance-not-configured', 'root configures acceptanceCommand in config.json: fail closed')
        # D11: the validator sets aside reports of trips the candidate's own source never published, so it reads that
        # very archive (and compares with the release the clone's HEAD, main, carries).
        join = list(self.target.join)
        if source_zip is not None and '--source' not in join:
            join += ['--source', str(source_zip)]
        self.gate('joins', join, timeout=900, evidence=True)
        self.gate('acceptance', argv, timeout=1500, evidence=True)

    def gate(self, name, argv, timeout, evidence):
        report = None
        if argv == TEST_GATE:
            self.clear_build_output()
            # The default reporter for the log, and a JSON report naming the red files for one rerun of them.
            report = self.run_dir / 'vitest.json'
            report.unlink(missing_ok=True)
            argv = [*TEST_GATE, '--', '--reporter=default', '--reporter=json', f'--outputFile.json={report}']
        for attempt in range(EVIDENCE_ATTEMPTS if evidence else 1):
            rc, _, _ = self.sh(name, argv, cwd=self.repo, timeout=timeout, ok=False)
            if rc == 0:
                return
            kind = gate_failure(rc, evidence)
            if kind == 'candidate' and report is not None and self.rerun_red_tests(report, timeout):
                return
            if kind == 'candidate':
                raise Abort(f'gate-{name}', f'exit {rc}', candidate=True, gate=True)
            wait = EVIDENCE_RETRY_WAIT * 2 ** attempt
            if kind in ('insufficient', 'unavailable') and attempt + 1 < EVIDENCE_ATTEMPTS and self.left(self.hold) > wait + timeout:
                self.log.line(f'gate {name}: {kind} evidence (exit {rc}); again in {wait} s')
                self.clock.sleep(wait)
                continue
            raise Abort(f'gate-{name}-{kind}', f'exit {rc}: not the candidate\'s failure, retried by a later run')

    def rerun_red_tests(self, report: Path, timeout) -> bool:
        """One rerun of the few files a red `npm test` names (TEST_RERUN_MAX_FILES): True when all of them pass it.
        A broken rerun (timeout, kill) is the infrastructure's failure, not the candidate's."""
        files = failed_test_files(report, self.repo)
        if files is None or len(files) > TEST_RERUN_MAX_FILES:
            self.log.line(f'gate test: no rerun ({"no usable report" if files is None else f"{len(files)} red files"})')
            return False
        self.log.line(f'gate test: {len(files)} red file(s), one rerun of those alone: {", ".join(files)}')
        rc, _, _ = self.sh('test-rerun', [*TEST_GATE, '--', f'--maxWorkers={TEST_RERUN_WORKERS}', *files], cwd=self.repo,
                           timeout=timeout, ok=False)
        self.result['testRerun'] = {'files': files, 'exit': rc}
        if rc != 0 and gate_failure(rc, False) == 'infrastructure':
            raise Abort('gate-test-infrastructure', f'rerun exit {rc}: not the candidate\'s failure, retried by a later run')
        return rc == 0

    def admin(self, path, body, what: str) -> tuple:
        """One POST to an Access-guarded admin route: (status, document). A transport failure, 5xx and 429 are a
        step that failed for now and are retried (then `<what>-unavailable`); a redirect, 401 or 403 is the Access
        gate; any other status is returned with its JSON document."""
        headers = {'User-Agent': self.target.user_agent, 'Accept': 'application/json', 'Content-Type': 'application/json',
                   **self.access_headers()}
        for attempt in range(ADMIN_RETRIES):
            limit = self.left(self.hold)
            if limit < MIN_STEP:
                raise Abort('budget-exhausted', path)
            try:
                status, _, data = self.http.request('POST', self.target.app + path, headers, json.dumps(body).encode(),
                                                    timeout=min(120, limit), max_bytes=1 << 20, follow=False)
            except HttpError as error:
                self.log.line(f'POST {path} -> {error}')
                status, data = 0, b''
            try:
                doc = json.loads(data) if data else None
            except ValueError:
                doc = None
            error = doc.get('error') if isinstance(doc, dict) and isinstance(doc.get('error'), str) else ''
            self.log.line(f'POST {path} -> {status}' + (f' ({error[:64]})' if error and CODE.match(error[:64]) else ''))
            if status in (301, 302, 303, 307, 308, 401, 403):
                raise Abort('access-denied')
            if 200 <= status < 500 and status != 429:
                if not isinstance(doc, dict):
                    raise Abort(f'{what}-response-invalid', str(status))
                return status, doc
            self.clock.sleep(min(30, 2 ** (attempt + 1)))
        raise Abort(f'{what}-unavailable')

    def checkpoint(self, served_release_id) -> dict:
        """Step 4: the twin saves its state now, as a dated copy it never reads back (worker/twin/checkpoint.ts), so
        what it learned up to this release is kept whatever the release does. Before anything is staged; any failure
        stops the run with nothing remote changed. The receipt goes to the run's directory (runs/<id>/checkpoint.json)."""
        self.credentials()
        status, doc = self.admin(CHECKPOINT_PATH, {}, 'checkpoint')
        if status != 200:
            raise Abort(f'checkpoint-http-{status}')
        receipt = validate_checkpoint(doc)
        if receipt['releaseId'] != served_release_id:
            self.log.line(f'checkpoint of release {receipt["releaseId"]} while {served_release_id} is served (kept; noted only)')
        record = {**receipt, 'servedReleaseId': served_release_id, 'takenAt': iso(self.now())}
        write_private(self.run_dir / 'checkpoint.json', (json.dumps(record, indent=1) + '\n').encode())
        self.log.line(f'checkpoint {receipt["key"]} sha256 {receipt["sha256"]}')
        return receipt

    def release0(self, now) -> tuple:
        """The legacy catalogue ZET entry (no coherent manifest served yet), verified chunk by chunk."""
        raw = self.r2_get(CATALOGUE_KEY)
        if raw is None:
            raise Abort('release0-catalogue-missing')
        try:
            entry = next(s for s in json.loads(raw)['sources'] if s.get('id') == 'zet-schedule')
            chunks = chunk_list(entry['chunks'])
        except (ValueError, KeyError, TypeError, StopIteration, AttributeError):
            raise Abort('release0-catalogue-unreadable')
        if entry.get('releaseId') is not None:
            raise Abort('release0-not-legacy')
        for c in {c['hash']: c for c in chunks}.values():
            data = self.r2_get(f'{CHUNK_PREFIX}{c["hash"]}.json')
            if data is None or sha256(data) != c['hash'] or len(data) != c['bytes']:
                raise Abort('release0-chunk-mismatch', c['hash'])
        body = (json.dumps({'schema': 1, 'kind': 'legacy-catalogue-zet', 'zet': entry}, indent=1, sort_keys=True) + '\n').encode()
        rid = RELEASE0_PREFIX + sha256(body)[:16]
        return {'releaseId': rid, 'createdAt': iso(now), 'chunks': unique_hashes(chunks)}, body

    def stage_r2(self, candidate, deployed, now):
        for o in candidate['objects']:
            self.r2_put_verified(o['key'], o['file'].read_bytes(), immutable=True)
        self.r2_put_verified(f'{MANIFESTS_PREFIX}{candidate["releaseId"]}.json', candidate['bytes'], immutable=True)
        live = deployed if deployed and not deployed.get('invalid') else None
        # A coherent release is known when one is served or this runner ever verified one; then the registry must exist.
        known = live is not None or (self.state / 'last-good.json').exists()
        raw = self.r2_get(RETAINED_KEY)  # absent only on an explicit not-found; every other error aborts
        if raw is None:
            if known:
                raise Abort('retained-missing', 'a release is known but the registry is absent: fail closed, never bootstrap')
            releases = []
        else:
            try:
                releases = decode_retained(json.loads(raw))['releases']
            except ValueError:
                raise Abort('retained-unreadable', 'registry does not decode: fail closed')
        ids = {r['releaseId'] for r in releases}
        legacy = {i for i in ids if i.startswith(RELEASE0_PREFIX)}
        if not legacy:
            if known:
                raise Abort('release0-missing', 'the registry has no release 0 and it can no longer be derived: fail closed')
            # Bootstrap: only the legacy entry is served. Its catalogue and chunk reads also prove the bucket answers.
            entry, body = self.release0(now)
            self.r2_put_verified(f'{MANIFESTS_PREFIX}{entry["releaseId"]}.json', body, immutable=True)
            releases.append(entry)
            legacy = {entry['releaseId']}
            ids.add(entry['releaseId'])
        if live and live['releaseId'] not in ids:
            created = live['fetchedAt'] if parse_iso(live.get('fetchedAt')) else iso(now)
            releases.append({'releaseId': live['releaseId'], 'createdAt': created, 'chunks': unique_hashes(live['chunks'])})
        if candidate['releaseId'] not in ids:
            releases.append({'releaseId': candidate['releaseId'], 'createdAt': iso(now),
                             'chunks': unique_hashes(candidate['manifest']['zet']['chunks'])})
        keep = {candidate['releaseId']} | ({live['releaseId']} if live else set())
        try:
            registry = decode_retained({'schema': 1, 'releases': retain(releases, now, keep)})
        except ValueError:
            raise Abort('retained-invalid')
        if not legacy <= {r['releaseId'] for r in registry['releases']}:
            raise Abort('release0-dropped')
        self.r2_put_verified(RETAINED_KEY, (json.dumps(registry, indent=1) + '\n').encode(), immutable=False)
        self.result['retained'] = [r['releaseId'] for r in registry['releases']]

    # -- the activation gate: one observation, and the polling around it
    def observe(self, expect: dict, until: dt.datetime, chunks: bool = True) -> tuple:
        """('ok' | 'bad' | 'unknown', code). 'bad' is a definitive contradiction (other bytes, another release, a wrong
        chunk); transport errors, 5xx/429, an absent or malformed readiness answer and converging versions are 'unknown'."""
        app = self.target.app
        status, body = self.probe(f'{app}/data/transit-release.json', until)
        if status is None or status >= 500 or status == 429:
            return 'unknown', 'manifest-unavailable'
        if status not in (200, 404):
            return 'unknown', f'manifest-http-{status}'
        want = expect['manifestSha256']
        if (want is None) != (status == 404) or (status == 200 and sha256(body) != want):
            return 'bad', 'manifest-not-served'
        status, body = self.probe(f'{app}/api/city/manifest', until)
        if status != 200:
            return 'unknown', 'catalogue-unavailable'
        try:
            entry = catalogue_entry(body)
        except ValueError:
            return 'unknown', 'catalogue-invalid'
        if entry != expect['catalogue']:
            return 'bad', 'catalogue-mismatch'
        status, body = self.probe(app + READINESS_PATH, until, headers=self.access_headers())
        if status is None or status >= 500 or status == 429:
            return 'unknown', 'readiness-unavailable'
        if status in (301, 302, 303, 307, 308, 401, 403):
            return 'unknown', 'readiness-access-denied'
        if status == 404:
            return 'unknown', 'readiness-missing'
        if status != 200:
            return 'unknown', f'readiness-http-{status}'
        try:
            verdict, detail = readiness_verdict(json.loads(body), expect['releaseId'])
        except (ValueError, RecursionError):
            return 'unknown', 'readiness-invalid'
        if verdict == 'converging':
            return 'unknown', 'readiness-converging'
        if verdict == 'unknown':
            self.log.line(f'readiness unknown: {detail}')
            return 'unknown', 'readiness-unknown'
        if verdict != 'ready':
            self.log.line(f'readiness {verdict}: {detail}')
            return 'bad', f'readiness-{verdict}'
        if chunks:
            for c in {c['hash']: c for c in expect['catalogue']['chunks']}.values():
                status, body = self.probe(f'{app}/api/city/chunks/{c["hash"]}.json', until, timeout=CHUNK_TIMEOUT,
                                          max_bytes=MAX_CHUNK_BYTES)
                if status is None or status >= 500 or status == 429:
                    return 'unknown', 'chunk-unavailable'
                if status not in (200, 404):
                    return 'unknown', f'chunk-http-{status}'
                if status == 404 or sha256(body) != c['hash'] or len(body) != c['bytes']:
                    return 'bad', 'chunk-mismatch'
        return 'ok', 'served'

    def serve_gate(self, expect: dict, built_at: dt.datetime) -> tuple:
        """Polls for READY_BUDGET (clipped to the run budget). 'ok' on the first full match; 'bad' only after
        BAD_CONFIRMATIONS consecutive definitive contradictions, all observed after the Durable Object deferral
        (READY_DEFER from the build's success); otherwise 'unknown' with the last observation's code."""
        until = min(self.now() + dt.timedelta(seconds=READY_BUDGET), self.deadline - dt.timedelta(seconds=self.hold))
        settled = built_at + dt.timedelta(seconds=READY_DEFER)
        streak, code = 0, 'gate-no-time'
        while (until - self.now()).total_seconds() >= 1:
            kind, code = self.observe(expect, until)
            self.log.line(f'gate {expect["releaseId"]}: {kind} {code}')
            if kind == 'ok':
                return 'ok', code
            streak = streak + 1 if kind == 'bad' and self.now() >= settled else 0
            if streak >= BAD_CONFIRMATIONS:
                return 'bad', code
            if (until - self.now()).total_seconds() < READY_POLL:
                break
            self.clock.sleep(READY_POLL)
        return 'unknown', code

    def capture_previous(self, deployed) -> dict:
        """Before anything remote: what is served now (the rollback target), and proof that the readiness contract
        answers for it. A missing, denied or not-ready endpoint stops the run here, with nothing pushed."""
        status, body = self.served
        if status not in (200, 404):
            raise Abort('precheck-manifest', str(status))
        cstatus, _, cbody = self.get(f'{self.target.app}/api/city/manifest')
        if cstatus != 200:
            raise Abort('precheck-catalogue-unavailable', str(cstatus))
        try:
            catalogue = catalogue_entry(cbody)
        except ValueError:
            raise Abort('precheck-catalogue-invalid')
        rid = deployed['releaseId'] if deployed and not deployed.get('invalid') else None
        expect = {'releaseId': rid, 'manifestSha256': sha256(body) if status == 200 else None, 'catalogue': catalogue}
        until = min(self.now() + dt.timedelta(seconds=120), self.deadline - dt.timedelta(seconds=self.hold))
        code = 'no-time'
        for attempt in range(3):
            kind, code = self.observe(expect, until, chunks=False)
            if kind == 'ok':
                return expect
            if attempt < 2:
                self.clock.sleep(10)
        raise Abort(f'precheck-{code}'[:64], 'the live release does not pass the activation gate: nothing is pushed')

    def commit(self, base, candidate, source, now, reason) -> str:
        if self.fetch_main() != base:
            raise Abort('main-moved', 'main changed while the candidate was built; not committing')
        paths = self.changed_paths()
        if disallowed_paths(paths) or paths != candidate['paths']:
            raise Abort('diff-outside-allowlist', 'changed after validation', candidate=True)
        self.git('add', 'add', '-A', '--', *paths)
        message = (f'Transit release {candidate["releaseId"]} (ZET feed {candidate["feedVersion"]})\n\n'
                   f'Generated by scripts/transit-maintenance.py ({reason}) from the ZET GTFS archive\n'
                   f'sha256 {source["sha256"]}, built_at {source["builtAt"]}, release clock {iso(now)},\n'
                   f'on {base}. Generated artefacts only; every R2 object was staged and verified first.\n')
        self.git('commit', '-c', f'user.name={BOT_NAME}', '-c', f'user.email={BOT_EMAIL}', '-c', 'commit.gpgsign=false',
                 'commit', '-q', '-m', message)
        _, out, _ = self.git('head', 'rev-parse', 'HEAD', timeout=30)
        sha = out.decode().strip()
        if not SHA1.match(sha):
            raise Abort('commit-failed', 'head')
        _, names, _ = self.git('diff', 'diff', '--name-only', '-z', base, sha)
        committed = [n.decode() for n in names.split(b'\0') if n]
        if not committed or disallowed_paths(committed):
            raise Abort('diff-outside-allowlist', 'commit content', candidate=True)
        return sha

    def push_and_activate(self) -> str:
        inflight = self.inflight
        rc, _, _ = self.git('push', 'push', 'origin', f'HEAD:refs/heads/{self.target.release_branch}', ok=False, timeout=120)
        if rc == 0:
            self.rehearsal_fault('crash-after-push')
        if rc != 0:
            head = self.fetch_main()
            if head != inflight['commit']:
                landed = self.is_ancestor(inflight['commit'], head)
                if landed is None:
                    return self.pend('push-state-unknown')
                if landed is False:  # rejected (e.g. not a fast-forward): nothing reached main
                    self.clear_inflight()
                    self.status['errors'] = ['push-rejected']
                    return 'failed'
        self.save_inflight(state='activating', pushedAt=iso(self.now()))
        return self.activate()

    def activate(self) -> str:
        inflight = self.inflight
        self.phase('activate', commit=inflight['commit'])
        build = self.wait_build(inflight['commit'])
        self.save_inflight(build=build)
        if build == 'failure':
            return self.revert_due('activation-build-failed')
        if build != 'success':
            return self.pend(f'activation-build-{build}')
        if parse_iso(inflight.get('buildOkAt')) is None:
            self.save_inflight(buildOkAt=iso(self.now()))
        kind, code = self.serve_gate(decode_expect(inflight['candidate']), parse_iso(inflight['buildOkAt']))
        if kind == 'ok':
            write_private(self.state / 'last-good.json', json.dumps({'commit': inflight['commit'], 'releaseId': inflight['releaseId'],
                                                                      'at': iso(self.now())}, indent=1).encode())
            self.clear_inflight()
            self.status['active'] = inflight['releaseId']
            self.status['errors'] = []
            return 'published'
        if kind == 'bad':
            return self.revert_due(f'activation-{code}')
        return self.pend(f'activation-{code}')

    def wait_build(self, sha) -> str:
        """'success' or 'failure' as soon as the check concludes so; otherwise the last 'pending' / 'unknown'."""
        until = min(self.now() + dt.timedelta(seconds=BUILD_WAIT), self.deadline - dt.timedelta(seconds=self.hold))
        while True:
            state = self.build_conclusion(sha)
            if state in ('success', 'failure') or (until - self.now()).total_seconds() < BUILD_POLL:
                self.log.line(f'{self.target.check_name} on {sha}: {state}')
                return state
            self.clock.sleep(BUILD_POLL)

    def build_conclusion(self, sha) -> str:
        """'success', 'failure' (failure, timed_out, startup_failure), 'pending' (latest run not completed) or
        'unknown' (gh error, no such check, an unparsable answer, any other conclusion). The latest attempt counts."""
        if not isinstance(sha, str) or not SHA1.match(sha):
            return 'unknown'
        try:
            rc, out, _ = self.sh('gh-checks', self.target.check_argv(sha), ok=False, timeout=60)
        except Abort:
            return 'unknown'
        if rc != 0:
            return 'unknown'
        try:
            runs = [r for r in json.loads(out)['check_runs'] if isinstance(r, dict) and r.get('name') == self.target.check_name]
        except (ValueError, TypeError, KeyError):
            return 'unknown'
        if not runs:
            return 'unknown'
        latest = max(runs, key=lambda r: (r.get('id') if type(r.get('id')) is int else -1, str(r.get('started_at') or '')))
        if latest.get('status') != 'completed':
            return 'pending'
        conclusion = latest.get('conclusion')
        return 'success' if conclusion == 'success' else 'failure' if conclusion in FAILED_CONCLUSIONS else 'unknown'

    def record_failed(self, fp, code, release_id=None, gates=None):
        """Blocks `fp`: for good (a build, staging or activation defect, a reverted tree), or, with `gates`, while the
        gate configuration that demonstrated the defect stays the same. A for-good block is never weakened."""
        doc = read_json(self.state / 'failed.json', {'schema': 1, 'failures': []})
        old = doc.get('failures', [])
        if gates is not None and any(f.get('fingerprint') == fp and f.get('gates') is None for f in old):
            return
        failures = [f for f in old if f.get('fingerprint') != fp][-49:]
        entry = {'fingerprint': fp, 'code': code, 'releaseId': release_id, 'at': iso(self.now())}
        if gates is not None:
            entry['gates'] = gates
        failures.append(entry)
        write_private(self.state / 'failed.json', json.dumps({'schema': 1, 'failures': failures}, indent=1).encode())

    def is_blocked(self, fp) -> bool:
        gates = None
        for f in read_json(self.state / 'failed.json', {}).get('failures', []):
            if f.get('fingerprint') != fp:
                continue
            if f.get('gates') is None:
                return True
            gates = gates or self.gate_config()
            if f['gates'] == gates:
                return True
        return False

    def revert_due(self, code: str) -> str:
        """A confirmed failure of our activation: block its inputs, then revert (only our own head)."""
        self.record_failed(self.inflight['fingerprint'], code, self.inflight['releaseId'])
        self.save_inflight(state='revert-due', failure=code)
        self.status['errors'] = [code]
        return self.revert()

    def revert(self) -> str:
        inflight = self.inflight
        self.hold = 0.0
        self.phase('rollback')
        sha = inflight['commit']
        if self.fetch_main() != sha:
            self.log.line('main moved past the activation commit: not reverting anything')
            return self.manual('main-moved-past-activation')
        self.git('checkout', 'checkout', '--force', '--detach', sha, timeout=60)
        self.git('revert', '-c', f'user.name={BOT_NAME}', '-c', f'user.email={BOT_EMAIL}', '-c', 'commit.gpgsign=false',
                 'revert', '--no-edit', sha, timeout=60)
        _, out, _ = self.git('head', 'rev-parse', 'HEAD', timeout=30)
        revert = out.decode().strip()
        if not SHA1.match(revert):
            raise Abort('revert-failed', 'head')
        self.save_inflight(state='reverting', revert=revert, revertBuildOkAt=None)
        rc, _, _ = self.git('push', 'push', 'origin', f'HEAD:refs/heads/{self.target.release_branch}', ok=False, timeout=120)
        if rc != 0:
            head = self.fetch_main()
            if head == sha:  # the revert did not land and main is still ours: the next run tries again
                self.save_inflight(state='revert-due', revert=None)
                return self.pend('revert-push-failed')
            if head != revert:
                return self.manual('main-moved-during-revert')
        self.status['commit'] = revert
        try:  # the revert head has the base tree; block it explicitly in case it does not
            self.record_failed(fingerprint(inflight['sourceSha256'], self.tree_of(revert)), inflight.get('failure') or 'reverted',
                               inflight['releaseId'])
        except Abort as error:
            self.log.line(f'revert tree not recorded: {error.code}')
        return self.verify_revert()

    def verify_revert(self) -> str:
        inflight = self.inflight
        self.phase('verify-revert', commit=inflight['revert'])
        build = self.wait_build(inflight['revert'])
        if build == 'failure':
            return self.manual('revert-build-failed')
        if build != 'success':
            return self.pend(f'revert-build-{build}')
        if parse_iso(inflight.get('revertBuildOkAt')) is None:
            self.save_inflight(revertBuildOkAt=iso(self.now()))
        kind, code = self.serve_gate(decode_expect(inflight['previous']), parse_iso(inflight['revertBuildOkAt']))
        if kind == 'ok':
            failure = inflight.get('failure')
            self.clear_inflight()
            self.status['errors'] = [failure] if failure else []
            return 'reverted'
        if kind == 'bad':
            return self.manual(f'revert-{code}'[:64])
        return self.pend(f'revert-{code}'[:64])

    def run(self) -> str:
        if self.publish:
            self.cf_account()  # before the first heartbeat, resume or build: a wrong login stops the run here
        self.phase('inflight')
        resumed = self.resume()
        if resumed is not None:
            return resumed
        if self.target.release_branch != 'main' and os.path.lexists(self.repo):
            self.attach_clone()
        self.phase('source')
        deployed = self.served_release()
        if deployed and not deployed.get('invalid'):
            self.status['active'] = deployed['releaseId']
        source = self.download_source()
        now = self.started
        self.result['source'] = {k: source[k] for k in ('sha256', 'bytes', 'builtAt', 'lastModified', 'etag')}
        reason = 'deployed-invalid' if deployed and deployed.get('invalid') else rebuild_reason(deployed, source['sha256'], now)
        self.result['reason'] = reason
        if reason is None:
            return 'up-to-date'
        if self.publish:
            self.hold = float(POST_PUSH_RESERVE)  # nothing before the push may eat into activation and revert
        self.phase('clone', reason=reason)
        base = self.prepare_clone()
        self.result['base'] = base
        fp = fingerprint(source['sha256'], self.tree_of(base))
        self.result['fingerprint'] = fp
        if self.is_blocked(fp) and not self.args.retry_failed:
            self.log.line(f'candidate {fp} failed before; waiting for a new archive or tree (or --retry-failed)')
            return 'blocked-failed-candidate'
        try:
            self.phase('build')
            self.ensure_dependencies()
            candidate = self.build_candidate(source, now, deployed)
            self.phase('gates', candidate=candidate['releaseId'])
            self.run_gates(source['path'])
            if self.changed_paths() != candidate['paths']:  # e.g. a build step regenerating a tracked source
                raise Abort('gates-changed-tree', 'the gates changed tracked files outside the candidate')
            self.result['candidate'] = {'releaseId': candidate['releaseId'], 'paths': candidate['paths']}
            if not self.publish:
                return 'candidate-ready'
            self.phase('precheck')
            previous = self.capture_previous(deployed)
            self.phase('checkpoint')
            self.result['checkpoint'] = self.checkpoint(previous['releaseId'])
            self.phase('stage')
            self.stage_r2(candidate, deployed, now)
            self.phase('commit')
            sha = self.commit(base, candidate, source, now, reason)
            if self.left() < POST_PUSH_RESERVE:
                raise Abort('budget-exhausted', 'not enough time left to activate and roll back: not pushing')
        except Abort as error:
            if error.candidate:
                self.record_failed(fp, error.code, self.status['candidate'], gates=self.gate_config() if error.gate else None)
            raise
        expect = {'releaseId': candidate['releaseId'], 'manifestSha256': sha256(candidate['bytes']),
                  'catalogue': {'releaseId': candidate['releaseId'], 'status': 'live',
                                'chunks': chunk_list(candidate['manifest']['zet']['chunks'])}}
        self.inflight = {'schema': 2, 'state': 'pushing', 'target': self.target.identity(), 'commit': sha, 'base': base, 'revert': None,
                         'releaseId': candidate['releaseId'], 'sourceSha256': source['sha256'], 'fingerprint': fp,
                         'candidate': expect, 'previous': previous, 'createdAt': iso(self.now()), 'code': None}
        self.save_inflight()  # written before the push: whatever happens next, the next run knows
        self.status['commit'] = sha
        self.hold = float(REVERT_RESERVE)
        self.rehearsal_fault('crash-before-push')
        return self.drive(self.push_and_activate)

    def rehearsal_fault(self, point: str):
        """A rehearsal's injected crash (Target.fault): the process dies at once, as a kill -9 or a power cut would,
        with no handler, no result and only what was already written to disk. Never set outside a rehearsal."""
        if self.target.rehearsal and self.target.fault == point:
            self.log.line(f'rehearsal fault: {point}')
            os.kill(os.getpid(), signal.SIGKILL)


def prune_runs(state: Path):
    runs = sorted((p for p in (state / 'runs').iterdir() if p.is_dir()), key=lambda p: p.name)
    for old in runs[:-KEEP_RUNS]:
        shutil.rmtree(old, ignore_errors=True)


def parse_args(argv):
    parser = argparse.ArgumentParser(description='Gated six-hour ZET transit release maintenance.')
    parser.add_argument('--state-dir', required=True, help='private state root (lock, managed clone, logs)')
    parser.add_argument('--publish', action='store_true', help='checkpoint, upload, commit, push and verify; default: check and build only')
    parser.add_argument('--retry-failed', action='store_true', help='retry a candidate whose archive and base tree failed before')
    parser.add_argument('--access-env', default=str(Path.home() / 'projects' / 'cloudflare.env'),
                        help='KEY=VALUE file (0600) with CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET (read with --publish only)')
    parser.add_argument('--rehearsal', default=None,
                        help='JSON config of a local rehearsal (local app, bare origin, local R2, injected build check); '
                             'see docs/maintenance/transit-maintenance.md. Production when absent.')
    return parser.parse_args(argv)


def main(argv=None, commands=None, http=None, clock=None, environ=None) -> int:
    args = parse_args(sys.argv[1:] if argv is None else argv)
    os.umask(0o077)
    try:
        state = check_state_root(Path(args.state_dir))
        config = load_config(state)
        target = rehearsal_target(Path(args.rehearsal), config) if args.rehearsal else Target(config)
        if args.publish and not target.rehearsal and target.release_branch != 'main' and not target.release_lock:
            raise Abort('config-incomplete', 'non-main publishing requires the shared releaseLock')
        if args.publish and not target.rehearsal and target.account_id is None:
            # Before the first R2 call (the heartbeat, a resume): cf's default account is never written to.
            raise Abort('config-account-missing', 'a publishing run names its Cloudflare account: accountId in config.json')
    except Abort as error:
        print(f'transit-maintenance: {error}', file=sys.stderr)
        return 1
    lock = open(os.open(state / 'lock', os.O_RDWR | os.O_CREAT, 0o600), 'r+')
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        print('transit-maintenance: another run holds the lock', file=sys.stderr)
        return EXIT['locked']
    shared = None
    if args.publish and target.release_lock:
        try:
            shared = os.open(target.release_lock, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            fcntl.flock(shared, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            if shared is not None:
                os.close(shared)
            lock.close()
            print('transit-maintenance: shared release lock unavailable', file=sys.stderr)
            return EXIT['locked']
    previous_handler = None
    _TERM['seen'] = False
    if threading.current_thread() is threading.main_thread():
        previous_handler = signal.signal(signal.SIGTERM, _on_sigterm)
    try:
        try:
            env = child_env(os.environ if environ is None else environ, target.account_id, target.cf_binary)
            m = Maintenance(args, commands or Commands(env), http or Http(), clock or Clock(), target)
        except Abort as error:
            print(f'transit-maintenance: {error}', file=sys.stderr)
            return 1
        try:
            outcome = m.run()
        except BaseException as error:  # noqa: BLE001 - every stop is recorded durably before the exit
            terminated = isinstance(error, (Terminated, KeyboardInterrupt))
            m.terminating = m.terminating or terminated
            if isinstance(error, Abort):
                code = error.code
                m.log.line(f'abort {error}')
            else:
                code = 'interrupted' if terminated else 'internal-error'
                m.log.line(f'{code}\n' + traceback.format_exc())
            m.status['errors'] = [code]
            # After a push the inflight record decides; before it, nothing was pushed.
            outcome = m.pending_outcome()
            if outcome in ('activation-pending', 'revert-pending'):
                outcome = m.expire_if_stale(code) or outcome
            if outcome == 'failed' and code == 'inflight-unresolved':
                outcome = 'manual-recovery-required'
        m.status.update(outcome=outcome, finishedAt=iso(m.clock.now()))
        m.phase('done')
        m.result.update(outcome=outcome, status=m.status)
        write_private(m.run_dir / 'result.json', (json.dumps(m.result, indent=1, default=str) + '\n').encode())
        write_private(state / 'last-run.json', (json.dumps(m.result, indent=1, default=str) + '\n').encode())
        if outcome == 'published':
            (m.run_dir / 'source.zip').unlink(missing_ok=True)
        prune_runs(state)
        return EXIT[outcome]
    finally:
        if previous_handler is not None:
            signal.signal(signal.SIGTERM, previous_handler)
        if shared is not None:
            os.close(shared)
        fcntl.flock(lock, fcntl.LOCK_UN)
        lock.close()


if __name__ == '__main__':
    sys.exit(main())
