"""scripts/install-transit-maintenance.py with fake commands: nothing reaches systemd or loginctl.

    python3 -m unittest discover -s test/maintenance
"""
import contextlib
import hashlib
import importlib.util
import io
import json
import os
import tempfile
import unittest
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[2] / 'scripts' / 'install-transit-maintenance.py'
spec = importlib.util.spec_from_file_location('install_transit_maintenance', SCRIPT)
inst = importlib.util.module_from_spec(spec)
spec.loader.exec_module(inst)
DIGEST = hashlib.sha256(inst.RUNNER.read_bytes()).hexdigest()
tm = inst.load_runner_module()
SITE = json.loads((SCRIPT.parents[1] / 'shared' / 'site.json').read_text())
ACCOUNT = '0123456789abcdef0123456789abcdef'
CONFIG = {'acceptanceCommand': ['node', 'scripts/check-artefacts.mjs', '--offline'], 'app': SITE['origin'], 'bucket': 'kajima-maps',
          'checkName': 'Workers Builds: kajima', 'userAgent': SITE['userAgent'], 'cfBinary': 'cfa'}


def which(tool):
    return {'node': '/opt/node/bin/node', 'npm': '/opt/node/bin/npm', 'git': '/usr/bin/git',
            'cf': '/opt/node/bin/cf', 'gh': '/usr/bin/gh', 'cfa': '/h/.local/bin/cfa'}.get(tool)


def whoami(*ids, authenticated=True):
    """`cfa auth whoami` as cf 1.0.0-beta.28 prints it (stdout and stderr together, as run_command returns them)."""
    return json.dumps({'authenticated': authenticated, 'authSource': 'OAuth token from <cfa config>', 'tokenValid': authenticated,
                       'email': 'x@example.org', 'accounts': [{'id': i, 'name': 'Account', 'type': 'standard'} for i in ids],
                       'scopes': ['account:read']}, indent=2) + '\n'


class Installer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / 'home'
        self.home.mkdir(mode=0o700)
        self.calls = []
        self.linger = 'yes'
        self.verify_rc = 0
        # What systemd answers about the old runner's units: (is-enabled, is-active) per unit, rc as systemd's.
        self.legacy = {'timer': ('disabled', 'inactive'), 'service': ('static', 'inactive')}
        self.units = self.home / '.config' / 'systemd' / 'user'
        self.state = self.home / '.local' / 'state' / inst.NAME
        self.frozen = self.state / 'lib' / DIGEST / 'transit-maintenance.py'
        self.seen_at_verify = None
        self.whoami = (0, whoami(ACCOUNT))  # the cfa login: (rc, output)

    def tearDown(self):
        self.tmp.cleanup()

    def run_fake(self, argv):
        self.calls.append(argv)
        if argv[0] == 'loginctl':
            return 0, self.linger + '\n'
        if argv[:3] in (['systemctl', '--user', 'is-enabled'], ['systemctl', '--user', 'is-active']):
            # Reads only; the old units are never changed here.
            assert argv[3] in ('vidikovac-transit-maintenance.timer', 'vidikovac-transit-maintenance.service'), argv
            answer = self.legacy[argv[3].rsplit('.', 1)[1]][0 if argv[2] == 'is-enabled' else 1]
            if isinstance(answer, tuple):
                return answer
            ok = answer in ('enabled', 'enabled-runtime', 'static', 'active', 'activating', 'reloading')
            return (0 if ok else 4 if answer == 'not-found' else 1 if argv[2] == 'is-enabled' else 3), answer + '\n'
        if argv[1:] == ['auth', 'whoami']:
            assert argv[0] in ('cfa', '/h/.local/bin/cfa'), argv  # read only; the native cf is never asked
            return self.whoami
        if argv[0] == 'systemd-analyze':
            # What exists when the units are verified: the rendered files only, nothing installed yet.
            self.seen_at_verify = (self.files(), [Path(p).read_text() for p in argv[3:]])
            return self.verify_rc, '' if self.verify_rc == 0 else 'bad unit'
        return 0, ''

    def install(self, *flags, which_=which):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            code = inst.main(list(flags), run=self.run_fake, which=which_, home=self.home, euid=os.geteuid() or 1000)
        return code, out.getvalue()

    def files(self):
        return sorted(str(p.relative_to(self.home)) for p in self.home.rglob('*') if p.is_file())

    def access_env(self, mode=0o600):
        (self.home / 'projects').mkdir(exist_ok=True)
        access = self.home / 'projects' / 'cloudflare.env'
        access.write_text('CF_ACCESS_CLIENT_ID=x\n')
        os.chmod(access, mode)
        return access

    def test_dry_run_prints_the_plan_and_changes_nothing(self):
        code, out = self.install()
        self.assertEqual(code, 0)
        self.assertEqual((self.calls, self.files()), ([], []))
        self.assertIn(f'ExecStart={inst.sys.executable} -I {self.state}/lib/{DIGEST}/transit-maintenance.py --state-dir {self.state}\n', out)
        self.assertIn('OnCalendar=*-*-* 00,06,12,18:15:00 UTC', out)
        self.assertIn('Dry run', out)
        self.assertNotIn('--publish', out.split('Actions:')[0])

    def test_units_carry_the_fixed_schedule_and_limits(self):
        service = inst.render_service('/usr/bin/python3', Path('/s/lib/x/transit-maintenance.py'), Path('/s'), '/opt/node/bin:/usr/bin:/bin',
                                      True, Path('/h/projects/cloudflare.env'), DIGEST)
        for line in ('Type=oneshot', 'WorkingDirectory=/s', 'Environment=PATH=/opt/node/bin:/usr/bin:/bin', 'UMask=0077',
                     'TimeoutStartSec=90min', 'KillMode=mixed', 'KillSignal=SIGTERM', 'TimeoutStopSec=120s',
                     'ExecStart=/usr/bin/python3 -I /s/lib/x/transit-maintenance.py --state-dir /s --access-env /h/projects/cloudflare.env --publish'):
            self.assertIn(line + '\n', service)
        timer = inst.render_timer()
        for line in ('RandomizedDelaySec=120', 'Persistent=true', f'Unit={inst.NAME}.service', 'WantedBy=timers.target'):
            self.assertIn(line + '\n', timer)
        self.assertEqual(inst.tool_path(which), ('/opt/node/bin:/usr/bin:/bin', []))

    def test_the_unit_timeout_exceeds_the_runners_bounded_worst_case(self):
        unit = inst.UNIT_TIMEOUT_MIN * 60
        self.assertEqual(unit, tm.UNIT_TIMEOUT)
        self.assertGreater(unit, tm.RUN_BUDGET + tm.TERM_GRACE)
        self.assertGreater(inst.STOP_TIMEOUT_SEC, tm.TERM_GRACE)
        # Before the push the run keeps activation (build + gate) and the revert free.
        self.assertGreaterEqual(tm.POST_PUSH_RESERVE, tm.BUILD_WAIT + tm.READY_BUDGET + tm.REVERT_RESERVE)
        self.assertEqual(tm.budget_problems(), [])

    def test_enable_refuses_without_linger_and_writes_nothing(self):
        self.linger = 'no'
        code, out = self.install('--enable')
        self.assertEqual(code, 1)
        self.assertIn('Linger', out)
        self.assertEqual([c[:3] for c in self.calls], [['loginctl', 'show-user', self.calls[0][2]]] + [['systemctl', '--user', q] for q in ('is-enabled', 'is-active')] * 2
                         + [['cfa', 'auth', 'whoami']])
        self.assertFalse((self.home / '.config').exists())
        self.assertFalse((self.home / '.local').exists())  # preflight does not even create the state directory

    def test_enable_refuses_for_root(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(inst.main(['--enable'], run=self.run_fake, which=which, home=self.home, euid=0), 1)
        self.assertFalse(any(c[0] == 'systemd-analyze' or c[:3] == ['systemctl', '--user', 'enable'] for c in self.calls))
        self.assertEqual(self.files(), [])

    def test_enable_refuses_a_missing_tool(self):
        code, out = self.install('--enable', which_=lambda tool: None if tool == 'gh' else which(tool))
        self.assertEqual(code, 1)
        self.assertIn('not on PATH: gh', out)
        self.assertEqual(self.files(), [])

    def test_enable_refuses_a_group_readable_access_env(self):
        self.access_env(0o640)
        code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
        self.assertEqual(code, 1)
        self.assertIn('mode 0600', out)
        self.assertEqual(self.files(), ['projects/cloudflare.env'])

    def test_enable_refuses_a_frozen_copy_with_other_bytes_before_writing_units(self):
        self.frozen.parent.mkdir(parents=True, mode=0o700)
        os.chmod(self.state, 0o700)
        os.chmod(self.state / 'lib', 0o700)
        self.frozen.write_text('# something else\n')
        code, out = self.install('--enable')
        self.assertEqual(code, 1)
        self.assertIn('exists with other bytes', out)
        self.assertFalse(self.units.exists())
        self.assertFalse(any(c[0] == 'systemd-analyze' or c[:3] == ['systemctl', '--user', 'enable'] for c in self.calls))

    def test_units_that_do_not_verify_leave_nothing_written(self):
        self.verify_rc = 1
        code, out = self.install('--enable')
        self.assertEqual(code, 1)
        self.assertEqual(self.files(), [])
        self.assertFalse(any(c[:2] == ['systemctl', '--user'] and c[2] not in ('is-enabled', 'is-active') for c in self.calls))

    def test_enable_verifies_then_freezes_the_runner_and_enables_the_timer(self):
        access = self.access_env()
        code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
        self.assertEqual(code, 0, out)
        # Verified while only the access env existed, on the very text that was then installed.
        self.assertEqual(self.seen_at_verify[0], ['projects/cloudflare.env'])
        service = self.units / f'{inst.NAME}.service'
        self.assertEqual(self.seen_at_verify[1], [service.read_text(), (self.units / f'{inst.NAME}.timer').read_text()])
        self.assertEqual(self.frozen.read_bytes(), inst.RUNNER.read_bytes())
        self.assertEqual(self.frozen.stat().st_mode & 0o777, 0o400)
        self.assertIn(f'ExecStart={inst.sys.executable} -I {self.frozen} --state-dir {self.state} --access-env {access} --publish\n',
                      service.read_text())
        self.assertEqual(service.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.state.stat().st_mode & 0o777, 0o700)
        self.assertEqual([c[:3] for c in self.calls], [['loginctl', 'show-user', self.calls[0][2]]]
                                                      + [['systemctl', '--user', q] for q in ('is-enabled', 'is-active')] * 2
                                                      + [['cfa', 'auth', 'whoami'],  # read only: the login of the runner's CLI
                                                         ['systemd-analyze', '--user', 'verify'],
                                                       ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable']])
        self.assertEqual(self.calls[-1][-1], f'{inst.NAME}.timer')
        # The reviewed acceptance command, which the runner reads and fails closed without, and the deployment it
        # publishes to: shared/site.json's origin and User-Agent, the Worker's bucket and check, the new account.
        config = self.state / 'config.json'
        self.assertEqual(json.loads(config.read_text()), {**CONFIG, 'accountId': ACCOUNT})
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        # What the frozen copy (no site.json beside it) reads from that file is complete and is the new deployment.
        frozen = tm.load_config(self.state)
        self.assertEqual((frozen['app'], frozen['bucket'], frozen['checkName'], frozen['accountId']),
                         ('https://kajima.924732.xyz', 'kajima-maps', 'Workers Builds: kajima', ACCOUNT))
        # Re-running with the same runner is idempotent, and never rewrites an operator's own config.json.
        config.write_text(json.dumps({**CONFIG, 'acceptanceCommand': ['npm', 'run', 'accept:own'], 'accountId': ACCOUNT}))
        self.calls.clear()
        self.assertEqual(self.install('--enable', '--publish', '--account-id', ACCOUNT)[0], 0)
        self.assertEqual(json.loads(config.read_text())['acceptanceCommand'], ['npm', 'run', 'accept:own'])

    def test_the_units_are_the_new_runners_own_and_never_the_old_ones(self):
        self.assertEqual(inst.NAME, 'kajima-transit-maintenance')
        self.assertNotEqual(inst.NAME, inst.LEGACY_NAME)
        code, out = self.install()
        self.assertEqual(code, 0)
        self.assertIn(f'{self.home}/.local/state/kajima-transit-maintenance', out)
        self.assertNotIn('vidikovac-transit-maintenance.service', out)
        self.assertNotIn('vidikovac-transit-maintenance/', out)

    def test_enable_refuses_unless_systemd_confirms_the_old_runner_is_disabled_and_idle(self):
        self.access_env()
        refused = (
            ({'timer': ('enabled', 'active')}, 'vidikovac-transit-maintenance.timer is enabled'),
            ({'timer': ('disabled', 'active')}, 'vidikovac-transit-maintenance.timer is active'),
            # Disabling the timer does not stop a run already in progress: wait until the service is inactive.
            ({'service': ('static', 'active')}, 'vidikovac-transit-maintenance.service is active'),
            ({'service': ('static', 'activating')}, 'vidikovac-transit-maintenance.service is activating'),
            ({'service': ('enabled', 'inactive')}, 'vidikovac-transit-maintenance.service is enabled'),
            # A query that fails or answers nothing systemd defines is never taken for "off".
            ({'timer': ((1, 'Failed to connect to bus: No medium found\n'), 'inactive')}, 'could not confirm'),
            ({'service': ('static', (127, 'systemctl: not found'))}, 'could not confirm'),
            ({'timer': ('static', 'inactive')}, 'vidikovac-transit-maintenance.timer is static'),
        )
        for over, problem in refused:
            with self.subTest(problem=problem):
                self.legacy = {'timer': ('disabled', 'inactive'), 'service': ('static', 'inactive'), **over}
                code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
                self.assertEqual(code, 1)
                self.assertIn(problem, out)
                self.assertEqual(self.files(), ['projects/cloudflare.env'])
        for timer, service in ((('disabled', 'inactive'), ('static', 'inactive')), (('masked', 'inactive'), ('static', 'failed')),
                               (('not-found', 'inactive'), ('not-found', 'inactive'))):
            with self.subTest(timer=timer, service=service):
                self.legacy = {'timer': timer, 'service': service}
                code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
                self.assertEqual(code, 0, out)

    def test_a_publishing_install_names_the_account_of_its_cf_calls(self):
        self.access_env()
        code, out = self.install('--enable', '--publish')
        self.assertEqual(code, 1)
        self.assertIn('--account-id', out)
        self.assertEqual(self.files(), ['projects/cloudflare.env'])
        for bad in ('xyz', 'A' * 32, '0' * 31):
            self.assertNotEqual(self.install('--account-id', bad)[0], 0)

    def test_an_existing_config_the_frozen_runner_cannot_run_on_is_refused(self):
        self.access_env()
        self.state.mkdir(parents=True, mode=0o700)
        os.chmod(self.state.parent, 0o700)
        config = self.state / 'config.json'
        for doc, problem in (({'acceptanceCommand': CONFIG['acceptanceCommand']}, 'config-incomplete'),
                             ({**CONFIG, 'app': 'https://zagreb.example.org/x', 'accountId': ACCOUNT}, 'config-invalid'),
                             ({**CONFIG, 'accountId': 'f' * 32}, 'accountId')):
            with self.subTest(problem=problem):
                config.write_text(json.dumps(doc))
                code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
                self.assertEqual(code, 1)
                self.assertIn(problem, out)
                self.assertFalse(self.units.exists())
                self.assertEqual(json.loads(config.read_text()), doc)

    def test_the_dry_run_shows_the_config_it_would_write(self):
        code, out = self.install('--account-id', ACCOUNT)
        self.assertEqual(code, 0)
        written = next(line for line in out.splitlines() if 'config.json' in line)
        for value in (SITE['origin'], 'kajima-maps', 'Workers Builds: kajima', ACCOUNT):
            self.assertIn(value, written)

    def test_the_state_directory_never_is_or_overlaps_the_old_runners(self):
        legacy = self.home / '.local' / 'state' / 'vidikovac-transit-maintenance'
        legacy.mkdir(parents=True, mode=0o700)
        (legacy / 'inflight.json').write_text('{}')
        link = self.home / 'alias'
        link.symlink_to(legacy)
        for state in (legacy, legacy / 'sub', legacy.parent, link, link / 'x', self.home / '.local' / 'state' / 'x' / '..' / 'vidikovac-transit-maintenance'):
            for flags in ((), ('--enable', '--account-id', ACCOUNT)):
                with self.subTest(state=state, flags=flags):
                    before = self.files()
                    code, out = self.install('--state-dir', str(state), *flags)
                    self.assertEqual(code, 2, out)
                    self.assertIn('old runner', out)
                    self.assertEqual(self.files(), before)
                    self.assertFalse(any(c[0] in ('systemctl', 'systemd-analyze') and c[2] != 'is-enabled' and c[2] != 'is-active' for c in self.calls))
        self.assertEqual(self.install('--state-dir', str(self.home / '.local' / 'state' / 'kajima-other'))[0], 0)

    def test_the_effective_config_is_printed_and_a_stale_one_is_refused(self):
        code, out = self.install('--account-id', ACCOUNT)
        self.assertIn('Effective config.json (to be written):', out)
        self.access_env()
        self.state.mkdir(parents=True, mode=0o700)
        config = self.state / 'config.json'
        for over, problem in (({'app': 'https://zagreb.aningfilm.hr'}, 'app'), ({'bucket': 'vidikovac-maps'}, 'bucket'),
                              ({'checkName': 'Workers Builds: vidikovac'}, 'checkName'),
                              ({'userAgent': 'vidikovac-transit-maintenance/1 (+https://zagreb.aningfilm.hr)'}, 'userAgent')):
            with self.subTest(problem=problem):
                config.write_text(json.dumps({**CONFIG, 'accountId': ACCOUNT, **over}))
                code, out = self.install('--account-id', ACCOUNT)
                self.assertIn('Effective config.json (existing, as the frozen runner reads it):', out)
                self.assertIn(list(over.values())[0], out)
                code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
                self.assertEqual(code, 1)
                self.assertIn(f'stale {problem}', out)
                self.assertFalse(self.units.exists())
        config.write_text(json.dumps({**CONFIG, 'accountId': ACCOUNT}))
        self.assertEqual(self.install('--enable', '--publish', '--account-id', ACCOUNT)[0], 0)  # the repository's own name is fine

    def test_cfa_is_the_default_cli_and_its_login_must_see_exactly_the_account(self):
        # The default: cfBinary cfa in the written config, cfa's directory and cf's (which cfa runs) on the unit's PATH.
        self.access_env()
        code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
        self.assertEqual(code, 0, out)
        self.assertEqual(json.loads((self.state / 'config.json').read_text())['cfBinary'], 'cfa')
        self.assertIn(['cfa', 'auth', 'whoami'], self.calls)
        service = (self.units / f'{inst.NAME}.service').read_text()
        self.assertIn('Environment=PATH=/opt/node/bin:/usr/bin:/h/.local/bin:/bin\n', service)
        self.assertEqual(tm.Target(tm.resolve_config(json.loads((self.state / 'config.json').read_text()))).cf_binary, 'cfa')

    def test_a_cfa_login_on_another_account_is_refused_and_nothing_is_written(self):
        self.access_env()
        for answer, problem in (((0, whoami('f' * 32)), 'not the configured accountId'),
                                ((0, whoami(ACCOUNT, 'f' * 32)), 'exactly one'),
                                ((0, whoami(authenticated=False)), 'not logged in'),
                                ((1, 'Could not refresh your stored OAuth token.'), 'exited 1')):
            with self.subTest(problem=problem):
                self.whoami = answer
                code, out = self.install('--enable', '--publish', '--account-id', ACCOUNT)
                self.assertEqual(code, 1)
                self.assertIn(problem, out)
                self.assertFalse(self.units.exists())
                self.assertFalse(any(c[0] == 'systemd-analyze' for c in self.calls))
        # An existing config's accountId is the one checked when --account-id is not given.
        self.whoami = (0, whoami('f' * 32))
        self.state.mkdir(parents=True, mode=0o700)
        (self.state / 'config.json').write_text(json.dumps({**CONFIG, 'accountId': ACCOUNT}))
        code, out = self.install('--enable')
        self.assertEqual(code, 1)
        self.assertIn('not the configured accountId', out)

    def test_cf_binary_cf_keeps_the_native_cli_without_a_login_check(self):
        code, out = self.install('--enable', '--account-id', ACCOUNT, '--cf-binary', 'cf')
        self.assertEqual(code, 0, out)
        self.assertEqual(json.loads((self.state / 'config.json').read_text())['cfBinary'], 'cf')
        self.assertFalse(any(c[1:] == ['auth', 'whoami'] for c in self.calls))
        # An existing config naming another CLI is never rewritten: refused until fixed.
        code, out = self.install('--enable', '--account-id', ACCOUNT)
        self.assertEqual(code, 1)
        self.assertIn("cfBinary 'cf' differs from --cf-binary 'cfa'", out)
        for bad in ('cfa --profile x', 'relative/cfa', ''):
            self.assertEqual(self.install('--cf-binary', bad)[0], 2)

    def test_a_missing_cfa_is_refused(self):
        code, out = self.install('--enable', which_=lambda tool: None if tool == 'cfa' else which(tool))
        self.assertEqual(code, 1)
        self.assertIn('not on PATH: cfa', out)
        self.assertFalse(any(c[1:] == ['auth', 'whoami'] for c in self.calls))

    def test_the_acceptance_command_is_one_the_runner_accepts(self):
        self.assertIn(inst.ACCEPTANCE_COMMAND[0], ('npm', 'node'))
        self.assertTrue(all(isinstance(a, str) and a for a in inst.ACCEPTANCE_COMMAND))
        self.assertTrue((SCRIPT.parents[1] / inst.ACCEPTANCE_COMMAND[1]).is_file())


if __name__ == '__main__':
    unittest.main()
