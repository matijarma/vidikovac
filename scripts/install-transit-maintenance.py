#!/usr/bin/env python3
"""Install the transit maintenance runner as a systemd user timer.

    python3 scripts/install-transit-maintenance.py [--state-dir DIR] [--publish] [--access-env FILE] [--account-id ID]
        [--cf-binary BIN] [--enable]

By default (dry run) it only prints what it would do: the frozen runner path,
both unit files and the commands. With --enable it first runs every check
without writing anything (user, tools, paths, linger, state directory, Access
env file, frozen copy, the runner's time budget against the unit's limit) and
`systemd-analyze --user verify` on the rendered units in a temporary
directory. Only when all of that passes does it copy
scripts/transit-maintenance.py from this checkout to
DIR/lib/<sha256>/transit-maintenance.py (read-only; the units run that frozen
copy, never a mutable workspace), write the user units and enable the timer:
00:15, 06:15, 12:15 and 18:15 UTC, up to two minutes' random delay, catching
up on a missed run. Without --publish the installed service only checks and
builds. It also writes DIR/config.json when none exists: the reviewed
acceptance command (ACCEPTANCE_COMMAND) and the deployment the runner
publishes to, the app origin and User-Agent of shared/site.json, the Worker's
bucket and Workers Builds check (the runner's BUCKET and CHECK_NAME), the CLI
of its R2 and recordings calls (cfBinary, --cf-binary, default `cfa`) and, with
--account-id, the Cloudflare account of every such call. The frozen copy has
no site.json beside it, so this file is all it knows. An existing config.json
is never touched; it is refused unless the frozen runner can run on it and it
names the same cfBinary and account.

`cfa` (~/.local/bin/cfa) is the isolated cf instance logged into the new
account with its own OAuth login, which it refreshes on every call: the timer
needs no wrapper and no token, and its calls carry no CLOUDFLARE_* variable, so
the account is cfa's login's. --enable therefore runs `cfa auth whoami` (read
only) and refuses unless the login sees exactly the configured account
(--account-id, or accountId of an existing config.json). `--cf-binary cf` keeps
the native cf, whose account is CLOUDFLARE_ACCOUNT_ID (it is logged into the old
account).

The units are kajima-transit-maintenance.*, with their own state directory.
The old deployment's runner (vidikovac-transit-maintenance) is never read,
changed or reused here; --enable only asks systemd (is-enabled, is-active) and
refuses unless its timer is disabled and inactive and its service is not
running, so two runners never push to main at once (cutover TC 1 stops it). A publishing install needs --account-id.
Python standard library only; no token or credential is read here.
"""
from __future__ import annotations

import argparse
import getpass
import hashlib
import importlib.util
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

NAME = 'kajima-transit-maintenance'
LEGACY_NAME = 'vidikovac-transit-maintenance'  # the old deployment's runner: only asked whether it is off
RUNNER = Path(__file__).resolve().with_name('transit-maintenance.py')
SITE_JSON = Path(__file__).resolve().parents[1] / 'shared' / 'site.json'
ACCOUNT_ID = re.compile(r'^[a-f0-9]{32}$')
TOOLS = ('node', 'npm', 'git', 'cf', 'gh')
CF_BINARY = 'cfa'  # the new account's isolated cf instance (its own OAuth login); config.json cfBinary
SAFE_PATH = re.compile(r'^/[A-Za-z0-9/._@+-]+$')  # nothing systemd would expand, split or quote
UNIT_TIMEOUT_MIN = 90   # TimeoutStartSec; the runner's RUN_BUDGET + TERM_GRACE must fit inside it
STOP_TIMEOUT_SEC = 120  # TimeoutStopSec: SIGTERM to the runner, then this long before SIGKILL
# The runner's acceptance gate (DIR/config.json acceptanceCommand), reviewed for production (W2F, 27 Nov 2026):
# every versioned artefact names network-meta.ts's feed, and the median last-tram file is valid for seven more
# days. Offline: the archive's HEAD is the runner's own business. Exit 1 is a stale or mixed candidate.
ACCEPTANCE_COMMAND = ['node', 'scripts/check-artefacts.mjs', '--offline']


def render_service(python: str, runner: Path, state: Path, path_env: str, publish: bool, access_env: Path | None, digest: str) -> str:
    argv = [python, '-I', str(runner), '--state-dir', str(state)]
    if access_env is not None:
        argv += ['--access-env', str(access_env)]
    if publish:
        argv.append('--publish')
    return '\n'.join([
        '[Unit]',
        f'Description=Kaj ima? gated transit release maintenance (runner {digest[:12]})',
        '',
        '[Service]',
        'Type=oneshot',
        f'ExecStart={" ".join(argv)}',
        f'WorkingDirectory={state}',
        f'Environment=PATH={path_env}',
        'UMask=0077',
        f'TimeoutStartSec={UNIT_TIMEOUT_MIN}min',
        # SIGTERM reaches the runner first; it records its state durably, then systemd kills what is left.
        'KillMode=mixed',
        'KillSignal=SIGTERM',
        f'TimeoutStopSec={STOP_TIMEOUT_SEC}s',
        'NoNewPrivileges=yes',
        'Nice=10',
        '',
    ])


def render_timer() -> str:
    return '\n'.join([
        '[Unit]',
        'Description=Six-hourly Kaj ima? transit release maintenance',
        '',
        '[Timer]',
        'OnCalendar=*-*-* 00,06,12,18:15:00 UTC',
        'RandomizedDelaySec=120',
        'Persistent=true',
        f'Unit={NAME}.service',
        '',
        '[Install]',
        'WantedBy=timers.target',
        '',
    ])


def tool_path(which, tools=TOOLS) -> tuple[str, list]:
    """PATH for the unit: the directories of node, npm, git, cf and gh (and cfa), then /usr/bin:/bin; and what is
    missing."""
    dirs, missing = [], []
    for tool in tools:
        found = which(tool)
        if not found:
            missing.append(tool)
            continue
        folder = str(Path(found).absolute().parent)  # where the command (or its shim) is, not its symlink target
        if folder not in dirs:
            dirs.append(folder)
    for folder in ('/usr/bin', '/bin'):
        if folder not in dirs:
            dirs.append(folder)
    return ':'.join(dirs), missing


def load_runner_module():
    spec = importlib.util.spec_from_file_location('transit_maintenance', RUNNER)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def target_config(account_id: str | None, cf_binary: str = CF_BINARY) -> dict:
    """The config.json written for a new state directory: everything the frozen runner needs to know."""
    site = json.loads(SITE_JSON.read_text())
    runner = load_runner_module()
    config = {'acceptanceCommand': ACCEPTANCE_COMMAND, 'app': site['origin'], 'bucket': runner.BUCKET,
              'checkName': runner.CHECK_NAME, 'userAgent': site['userAgent'], 'cfBinary': cf_binary}
    if account_id is not None:
        config['accountId'] = account_id
    return config


# The old deployment, which a config.json must never name (the repository's own name, in the User-Agent, is fine).
STALE = {'app': re.compile(r'aningfilm|vidikovac', re.I), 'bucket': re.compile(r'vidikovac', re.I),
         'checkName': re.compile(r'vidikovac', re.I), 'userAgent': re.compile(r'aningfilm|transit-maintenance', re.I)}


def stale_problems(config: dict) -> list:
    return [f'stale {key} {config[key]!r}: it names the old deployment' for key, form in STALE.items()
            if isinstance(config.get(key), str) and form.search(config[key])]


def frozen_view(state: Path) -> dict:
    """config.json as the frozen runner reads it: no shared/site.json beside it, so nothing is filled in."""
    runner = load_runner_module()
    with mock_site(runner):
        return runner.load_config(state)


def config_problems(state: Path, account_id: str | None, written: dict | None = None, cf_binary: str = CF_BINARY) -> list:
    """An existing config.json as the frozen runner would read it, or the one about to be written."""
    path = state / 'config.json'
    if not os.path.lexists(path):
        return stale_problems(written or {})
    runner = load_runner_module()
    try:
        config = frozen_view(state)
    except runner.Abort as error:
        return [f'{path}: {error}; fix or remove it, it is never rewritten here']
    problems = stale_problems(config)
    if account_id is not None and config.get('accountId') != account_id:
        problems.append(f'{path}: accountId differs from --account-id; fix or remove it')
    if config.get('cfBinary') != cf_binary:
        problems.append(f'{path}: cfBinary {config.get("cfBinary")!r} differs from --cf-binary {cf_binary!r}; fix or remove it')
    for key in ('releaseBranch', 'releaseLock'):
        if written and key in written and config.get(key) != written[key]:
            problems.append(f'{path}: {key} differs from the requested release target; use fresh state')
    return problems


def configured_account(state: Path, account_id: str | None) -> str | None:
    """The account the runner will name: --account-id, else accountId of an existing config.json."""
    if account_id is not None:
        return account_id
    try:
        doc = json.loads((state / 'config.json').read_text())
    except (OSError, ValueError):
        return None
    value = doc.get('accountId') if isinstance(doc, dict) else None
    return value if isinstance(value, str) and ACCOUNT_ID.match(value) else None


def login_problems(run, cf_binary: str, account_id: str | None) -> list:
    """Read only: an isolated instance (cfa) acts on its own login's account, so `<cf_binary> auth whoami` must report
    exactly the configured one. The native cf needs no check: the runner hands it CLOUDFLARE_ACCOUNT_ID."""
    runner = load_runner_module()
    if not runner.cf_isolated(cf_binary):
        return []
    rc, out = run([cf_binary, 'auth', 'whoami'])
    problem = runner.whoami_problem(rc, out, account_id)
    return [f'{cf_binary} auth whoami: {problem}; refusing (log in with `{cf_binary} auth login`, or fix --account-id)'] if problem else []


def overlaps(a: Path, b: Path) -> bool:
    """Whether two directories are the same or one holds the other, symlinks and `..` resolved."""
    a, b = Path(os.path.realpath(a)), Path(os.path.realpath(b))
    return a == b or a in b.parents or b in a.parents


class mock_site:
    """The frozen runner's view: no shared/site.json beside it."""

    def __init__(self, runner):
        self.runner, self.saved = runner, runner.SITE_JSON

    def __enter__(self):
        self.runner.SITE_JSON = Path('/nonexistent/shared/site.json')

    def __exit__(self, *exc):
        self.runner.SITE_JSON = self.saved


# What systemd must answer about the old runner before this one is enabled (two runners would push to main).
# The service has no [Install] section, so `static` is its quiet is-enabled state; a missing unit is `not-found`.
LEGACY_QUIET = {'timer': ({'disabled', 'masked', 'not-found'}, {'inactive', 'failed'}),
                'service': ({'disabled', 'masked', 'not-found', 'static'}, {'inactive', 'failed'})}
SYSTEMD_STATES = re.compile(r'^[a-z-]{1,32}$')


def legacy_problems(run) -> list:
    """Read only (cutover TC 1 disables the old timer, never this script): systemd must confirm that the old timer
    is disabled and inactive and that no run of the old service is in progress. A query that fails or answers
    anything else is a refusal, never taken for "off"."""
    problems = []
    for kind, (enabled_ok, active_ok) in LEGACY_QUIET.items():
        unit = f'{LEGACY_NAME}.{kind}'
        for query, ok in (('is-enabled', enabled_ok), ('is-active', active_ok)):
            rc, out = run(['systemctl', '--user', query, unit])
            lines = out.strip().splitlines()
            state = lines[-1].strip() if len(lines) == 1 else ''
            if not SYSTEMD_STATES.match(state) or rc in (126, 127):
                problems.append(f'could not confirm {unit} {query} (exit {rc}): refusing until systemd answers')
            elif state not in ok:
                problems.append(f'{unit} is {state}: two runners would push to main. Disable it with --now and wait '
                                f'until its service is inactive (cutover TC 1)')
    return problems


def preflight(state: Path, path_env: str, missing: list, run, euid: int, access_env: Path | None,
              frozen: Path | None = None, digest: str | None = None, publish: bool = False, account_id: str | None = None,
              written: dict | None = None, cf_binary: str = CF_BINARY) -> list:
    """What must hold before anything is written or enabled. Writes nothing; returns the problems."""
    problems = []
    if euid == 0:
        problems.append('run as the maintenance user, not root: these are user units')
    if missing:
        problems.append(f'not on PATH: {", ".join(missing)}')
    for value in (str(state), sys.executable, *path_env.split(':')):
        if not SAFE_PATH.match(value):
            problems.append(f'path needs quoting in a unit: {value!r}')
    rc, out = run(['loginctl', 'show-user', getpass.getuser(), '--property=Linger', '--value'])
    if rc != 0 or out.strip() != 'yes':
        problems.append('Linger is not enabled for this user (loginctl enable-linger)')
    problems += legacy_problems(run)
    if publish and account_id is None:
        problems.append('a publishing runner names the Cloudflare account of its cf calls: --account-id <id>')
    try:
        runner = load_runner_module()
        runner.check_state_root(state, create=False)
        if runner.UNIT_TIMEOUT != UNIT_TIMEOUT_MIN * 60:
            problems.append(f'runner UNIT_TIMEOUT {runner.UNIT_TIMEOUT}s differs from the unit {UNIT_TIMEOUT_MIN}min')
        if runner.RUN_BUDGET + runner.TERM_GRACE + 120 > UNIT_TIMEOUT_MIN * 60:
            problems.append('the runner budget does not fit the unit timeout')
        problems += [f'runner budget: {p}' for p in runner.budget_problems()]
        problems += config_problems(state, account_id, written, cf_binary)
    except Exception as error:  # noqa: BLE001 - reported, nothing enabled
        problems.append(f'state directory: {error}')
    if cf_binary not in missing:
        problems += login_problems(run, cf_binary, configured_account(state, account_id))
    if access_env is not None:  # only its type, owner and mode are checked; the contents are never read here
        try:
            st = os.lstat(access_env)
            if not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_mode & 0o077:
                problems.append(f'{access_env} must be a regular file owned by this user, mode 0600 (no group/world access)')
        except OSError:
            problems.append(f'{access_env} (Access service token) is missing')
    if frozen is not None and digest is not None and os.path.lexists(frozen):
        try:
            same = not frozen.is_symlink() and hashlib.sha256(frozen.read_bytes()).hexdigest() == digest
        except OSError:
            same = False
        if not same:
            problems.append(f'{frozen} exists with other bytes: refusing')
    return problems


def run_command(argv) -> tuple[int, str]:
    try:
        p = subprocess.run(argv, capture_output=True, text=True, check=False, timeout=120)
    except (OSError, subprocess.TimeoutExpired) as error:
        return 127, str(error)
    return p.returncode, p.stdout + p.stderr


def write_file(target: Path, data: bytes, mode: int):
    tmp = target.with_name(target.name + '.tmp')
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, mode)
    with os.fdopen(fd, 'wb') as f:
        f.write(data)
    os.chmod(tmp, mode)
    os.replace(tmp, target)


def main(argv=None, run=run_command, which=shutil.which, home: Path | None = None, euid: int | None = None) -> int:
    home = home or Path.home()
    euid = os.geteuid() if euid is None else euid
    parser = argparse.ArgumentParser(description='Install the transit maintenance user timer (dry run unless --enable).')
    parser.add_argument('--state-dir', default=str(home / '.local' / 'state' / NAME))
    parser.add_argument('--publish', action='store_true', help='the installed service publishes (snapshot, R2, push); default check-only')
    parser.add_argument('--access-env', help='Access service-token env file passed to the runner (default: its own)')
    parser.add_argument('--account-id', help='the Cloudflare account of every cf call (CLOUDFLARE_ACCOUNT_ID); required with --publish')
    parser.add_argument('--cf-binary', default=CF_BINARY,
                        help='the cf CLI of the runner\'s R2 and recordings calls (config.json cfBinary): cfa (default), the new '
                             'account\'s own login, checked with `cfa auth whoami`; or cf, the native instance')
    parser.add_argument('--release-branch', help='the only Git release branch the publisher may use')
    parser.add_argument('--release-lock', help='absolute shared kajima-release.lock path')
    parser.add_argument('--enable', action='store_true', help='write the frozen runner and units and enable the timer')
    args = parser.parse_args(argv)
    if args.account_id is not None and not ACCOUNT_ID.match(args.account_id):
        print('--account-id: 32 lowercase hex characters', file=sys.stderr)
        return 2
    if not load_runner_module().CONFIG_FORMS['cfBinary'].fullmatch(args.cf_binary):
        print('--cf-binary: a command name or an absolute path', file=sys.stderr)
        return 2

    data = RUNNER.read_bytes()
    compile(data, str(RUNNER), 'exec')
    digest = hashlib.sha256(data).hexdigest()
    state = Path(args.state_dir).absolute()
    legacy_state = home / '.local' / 'state' / LEGACY_NAME
    if overlaps(state, legacy_state):
        print(f'--state-dir {state} is or overlaps the old runner\'s state directory {legacy_state}: refusing '
              '(its inflight, clone and failure records belong to the old deployment)', file=sys.stderr)
        return 2
    frozen = state / 'lib' / digest / RUNNER.name
    units = home / '.config' / 'systemd' / 'user'
    path_env, missing = tool_path(which, TOOLS + ((args.cf_binary,) if args.cf_binary not in TOOLS else ()))
    # A publishing unit names its Access env file explicitly (default ~/projects/cloudflare.env).
    access_env = Path(args.access_env).absolute() if args.access_env else (home / 'projects' / 'cloudflare.env' if args.publish else None)
    service = render_service(sys.executable, frozen, state, path_env, args.publish, access_env, digest)
    timer = render_timer()
    config_doc = target_config(args.account_id, args.cf_binary)
    if args.release_branch is not None:
        config_doc['releaseBranch'] = args.release_branch
    if args.release_lock is not None:
        config_doc['releaseLock'] = args.release_lock
    if args.release_branch and args.release_branch != 'main' and args.publish and not args.release_lock:
        print('A NEW branch publisher requires --release-lock.', file=sys.stderr)
        return 2
    try:
        load_runner_module().resolve_config(config_doc)
    except Exception as error:
        print(f'Invalid target configuration: {error}', file=sys.stderr)
        return 2
    actions = [
        f'systemd-analyze --user verify <tmp>/{NAME}.service <tmp>/{NAME}.timer (before anything is written)',
        f'copy {RUNNER} -> {frozen} (0400, sha256 {digest})',
        f'write {units / (NAME + ".service")} (0600)',
        f'write {units / (NAME + ".timer")} (0600)',
        *([f'{args.cf_binary} auth whoami (read only): its login must see exactly the configured account'] if load_runner_module().cf_isolated(args.cf_binary) else []),
        f'write {state / "config.json"} (0600), only if absent: {json.dumps(config_doc)}',
        'systemctl --user daemon-reload',
        f'systemctl --user enable --now {NAME}.timer',
    ]
    print(f'# {NAME}.service\n{service}\n# {NAME}.timer\n{timer}')
    if os.path.lexists(state / 'config.json'):
        try:
            effective = json.dumps(frozen_view(state))
        except Exception as error:  # noqa: BLE001 - shown, and refused by the preflight
            effective = f'unreadable ({error})'
        print(f'Effective config.json (existing, as the frozen runner reads it): {effective}')
    else:
        print(f'Effective config.json (to be written): {json.dumps(config_doc)}')
    print('Actions:\n  ' + '\n  '.join(actions))
    if not args.enable:
        print('Dry run: nothing written or enabled. Re-run with --enable after review.')
        return 0

    problems = preflight(state, path_env, missing, run, euid, access_env, frozen, digest, args.publish, args.account_id, config_doc,
                         args.cf_binary)
    if problems:
        print('Not enabled:\n  ' + '\n  '.join(problems), file=sys.stderr)
        return 1
    # The rendered units are verified where nothing depends on them; the real unit directory is untouched until then.
    with tempfile.TemporaryDirectory(prefix=f'{NAME}-verify-') as tmp:
        tmp_service, tmp_timer = Path(tmp) / f'{NAME}.service', Path(tmp) / f'{NAME}.timer'
        tmp_service.write_text(service)
        tmp_timer.write_text(timer)
        command = ['systemd-analyze', '--user', 'verify', str(tmp_service), str(tmp_timer)]
        rc, out = run(command)
        print(f'$ {" ".join(command)} -> {rc}\n{out.strip()}'.rstrip())
        if rc != 0:
            print('Not enabled: the rendered units do not verify; nothing was written.', file=sys.stderr)
            return 1
    os.umask(0o077)
    state.mkdir(mode=0o700, parents=True, exist_ok=True)
    frozen.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if not frozen.exists():
        write_file(frozen, data, 0o400)
    config = state / 'config.json'
    if not config.exists() and not config.is_symlink():
        write_file(config, (json.dumps(config_doc, indent=1) + '\n').encode(), 0o600)
    units.mkdir(mode=0o700, parents=True, exist_ok=True)
    for name, text in ((NAME + '.service', service), (NAME + '.timer', timer)):
        write_file(units / name, text.encode(), 0o600)
    for command in (['systemctl', '--user', 'daemon-reload'],
                    ['systemctl', '--user', 'enable', '--now', f'{NAME}.timer']):
        rc, out = run(command)
        print(f'$ {" ".join(command)} -> {rc}\n{out.strip()}'.rstrip())
        if rc != 0:
            return 1
    print(f'Enabled {NAME}.timer running {frozen}.')
    return 0


if __name__ == '__main__':
    sys.exit(main())
