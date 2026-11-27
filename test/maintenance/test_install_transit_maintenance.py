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


def which(tool):
    return {'node': '/opt/node/bin/node', 'npm': '/opt/node/bin/npm', 'git': '/usr/bin/git',
            'cf': '/opt/node/bin/cf', 'gh': '/usr/bin/gh'}.get(tool)


class Installer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.home = Path(self.tmp.name) / 'home'
        self.home.mkdir(mode=0o700)
        self.calls = []
        self.linger = 'yes'
        self.verify_rc = 0
        self.units = self.home / '.config' / 'systemd' / 'user'
        self.state = self.home / '.local' / 'state' / inst.NAME
        self.frozen = self.state / 'lib' / DIGEST / 'transit-maintenance.py'
        self.seen_at_verify = None

    def tearDown(self):
        self.tmp.cleanup()

    def run_fake(self, argv):
        self.calls.append(argv)
        if argv[0] == 'loginctl':
            return 0, self.linger + '\n'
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
        self.assertEqual([c[0] for c in self.calls], ['loginctl'])
        self.assertFalse((self.home / '.config').exists())
        self.assertFalse((self.home / '.local').exists())  # preflight does not even create the state directory

    def test_enable_refuses_for_root(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
            self.assertEqual(inst.main(['--enable'], run=self.run_fake, which=which, home=self.home, euid=0), 1)
        self.assertFalse(any(c[0] in ('systemctl', 'systemd-analyze') for c in self.calls))
        self.assertEqual(self.files(), [])

    def test_enable_refuses_a_missing_tool(self):
        code, out = self.install('--enable', which_=lambda tool: None if tool == 'gh' else which(tool))
        self.assertEqual(code, 1)
        self.assertIn('not on PATH: gh', out)
        self.assertEqual(self.files(), [])

    def test_enable_refuses_a_group_readable_access_env(self):
        self.access_env(0o640)
        code, out = self.install('--enable', '--publish')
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
        self.assertFalse(any(c[0] in ('systemctl', 'systemd-analyze') for c in self.calls))

    def test_units_that_do_not_verify_leave_nothing_written(self):
        self.verify_rc = 1
        code, out = self.install('--enable')
        self.assertEqual(code, 1)
        self.assertEqual(self.files(), [])
        self.assertFalse(any(c[0] == 'systemctl' for c in self.calls))

    def test_enable_verifies_then_freezes_the_runner_and_enables_the_timer(self):
        access = self.access_env()
        code, out = self.install('--enable', '--publish')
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
        self.assertEqual([c[:3] for c in self.calls], [['loginctl', 'show-user', self.calls[0][2]], ['systemd-analyze', '--user', 'verify'],
                                                       ['systemctl', '--user', 'daemon-reload'], ['systemctl', '--user', 'enable']])
        self.assertEqual(self.calls[-1][-1], f'{inst.NAME}.timer')
        # The reviewed acceptance command, which the runner reads and fails closed without.
        config = self.state / 'config.json'
        self.assertEqual(json.loads(config.read_text()), {'acceptanceCommand': ['node', 'scripts/check-artefacts.mjs', '--offline']})
        self.assertEqual(config.stat().st_mode & 0o777, 0o600)
        # Re-running with the same runner is idempotent, and never rewrites an operator's own config.json.
        config.write_text('{"acceptanceCommand": ["npm", "run", "accept:own"]}')
        self.calls.clear()
        self.assertEqual(self.install('--enable', '--publish')[0], 0)
        self.assertEqual(json.loads(config.read_text()), {'acceptanceCommand': ['npm', 'run', 'accept:own']})

    def test_the_acceptance_command_is_one_the_runner_accepts(self):
        self.assertIn(inst.ACCEPTANCE_COMMAND[0], ('npm', 'node'))
        self.assertTrue(all(isinstance(a, str) and a for a in inst.ACCEPTANCE_COMMAND))
        self.assertTrue((SCRIPT.parents[1] / inst.ACCEPTANCE_COMMAND[1]).is_file())


if __name__ == '__main__':
    unittest.main()
