#!/usr/bin/env python3
"""A local stand-in for production, to rehearse scripts/transit-maintenance.py end to end (Wave 2).

    python3 -I scripts/transit-maintenance-rehearsal.py --dir DIR setup --zip ZIP --last-modified HTTPDATE \\
        --frames DIR --frames-now ISO --release0 MANIFEST.json --release0-chunks DIR [--without-release]
    python3 -I scripts/transit-maintenance-rehearsal.py --dir DIR scenario NAME     # one of SCENARIOS
    python3 -I scripts/transit-maintenance-rehearsal.py --dir DIR stop

Nothing here reaches production. "Production" is, all under DIR (keep it private: it holds a local admin
bypass token and copies of the timetable data):
- origin.git, a bare clone of this checkout's HEAD (with --without-release, plus one rehearsal-only commit that
  removes app/public/data/transit-release.json, so "production" serves release 0 as before the first release;
  a tree that already carries a release would otherwise be up to date with its own archive) whose post-receive
  hook "deploys" every push to main, as
  Workers Builds does: `deploy SHA` checks the commit out into deploy/ and restarts `wrangler dev --local
  --port 8851 --inspector-port 8852 --persist-to DIR/persist` there (wrangler runs the repository's own
  `npm run build` first), then records the result in checks/SHA.json, which `check SHA` prints in the shape
  of GitHub's check-runs API for the runner's injected build check;
- persist/, the local R2 (and Durable Object) store, seeded with release 0 (the preserved catalogue
  manifest and its ZET chunks); the runner reads and writes it with `wrangler r2 object ... --local`;
- source/zet.zip, served on http://127.0.0.1:8853/ with the archive's real Last-Modified;
- a fresh random E2E_ADMIN_BYPASS in deploy/.dev.vars (APP_ENV=test) and access.env, the only Access the
  local Worker honours; ZET_RT_URL points the twin at a closed local port, so nothing polls ZET.

The bucket and the build check's name are the runner's own defaults (BUCKET, CHECK_NAME), so the local R2 is the
one the local Worker binds and the injected check carries the name the runner looks for. A publish ends with the
twin's checkpoint receipt (runs/<id>/checkpoint.json), checked here against the object in the local R2.

Each scenario resets "production" to release 0 (origin main back to the base commit, deployed), gives the
runner a fresh state directory and runs it as a subprocess, then records what the local app serves.
Outcomes and transcripts go to DIR/outcomes/ and DIR/transcripts/.
"""
from __future__ import annotations

import argparse
import datetime as dt
import email.utils
import fcntl
import gzip
import hashlib
import importlib.util
import json
import os
import secrets
import shutil
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

REPO = Path(__file__).resolve().parents[1]
RUNNER = REPO / 'scripts' / 'transit-maintenance.py'
APP_PORT, INSPECTOR_PORT, SOURCE_PORT, NO_ZET_PORT = 8851, 8852, 8853, 8854  # NO_ZET_PORT: nothing listens there
APP = f'http://127.0.0.1:{APP_PORT}'
_spec = importlib.util.spec_from_file_location('transit_maintenance', RUNNER)
_runner = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(_runner)
CHECK_NAME, BUCKET = _runner.CHECK_NAME, _runner.BUCKET
RECORDINGS_BUCKET = 'kajima-recordings'  # wrangler.jsonc RECORDINGS: where the twin keeps its checkpoints
CATALOGUE_KEY = 'city/v1/manifest.json'
CHUNK_PREFIX = 'city/v1/chunks/'
DEPLOY_WAIT = 600
SCENARIOS = ('candidate-ready', 'publish', 'failed-build', 'contradiction', 'crash-before-push', 'crash-after-push')
GIT_ENV_DROP = ('GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_QUARANTINE_PATH', 'GIT_OBJECT_DIRECTORY',
                'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_PUSH_OPTION_COUNT')


def now_iso() -> str:
    return dt.datetime.now(dt.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')[:-3] + 'Z'


def clean_env() -> dict:
    env = {k: v for k, v in os.environ.items() if not k.startswith('GIT_') and k not in GIT_ENV_DROP}
    env.setdefault('HOME', str(Path.home()))
    return env


def run(argv, cwd=None, check=True, timeout=900, log=None):
    p = subprocess.run([str(a) for a in argv], cwd=cwd, env=clean_env(), capture_output=True, timeout=timeout)
    if log is not None:
        with open(log, 'ab') as f:
            f.write(f'$ {" ".join(map(str, argv))}\nexit {p.returncode}\n'.encode() + p.stdout[-20000:] + p.stderr[-20000:] + b'\n')
    if check and p.returncode != 0:
        raise SystemExit(f'{argv[0]} failed ({p.returncode}): {p.stderr.decode(errors="replace")[-2000:]}')
    return p


class Rig:
    def __init__(self, root: Path):
        self.root = root.absolute()
        self.origin, self.deploy_dir, self.persist = self.root / 'origin.git', self.root / 'deploy', self.root / 'persist'
        self.checks, self.logs, self.faults = self.root / 'checks', self.root / 'logs', self.root / 'faults'
        self.source, self.access = self.root / 'source', self.root / 'access.env'
        self.wrangler = (REPO / 'node_modules' / 'wrangler' / 'bin' / 'wrangler.js').resolve()
        self.node_modules = (REPO / 'node_modules').resolve()

    # -- facts
    def setup_doc(self) -> dict:
        return json.loads((self.root / 'setup.json').read_text())

    def bypass(self) -> str:
        for line in self.access.read_text().splitlines():
            key, _, value = line.partition('=')
            if key == 'E2E_ADMIN_BYPASS':
                return value
        raise SystemExit('no bypass in access.env')

    def r2(self, op: str, key: str, file: Path | None = None, bucket: str = BUCKET):
        argv = ['node', self.wrangler, 'r2', 'object', op, f'{bucket}/{key}', '--local', '--persist-to', self.persist]
        if file is not None:
            argv += ['--file', file]
        if op == 'put':
            argv += ['--content-type', 'application/json']
        return run(argv, cwd=self.root, check=False, timeout=300)

    def http(self, path: str, admin=False):
        headers = {'Cache-Control': 'no-cache', **({'x-e2e-admin-bypass': self.bypass()} if admin else {})}
        try:
            with urllib.request.urlopen(urllib.request.Request(APP + path, headers=headers), timeout=60) as r:
                return r.status, r.read()
        except urllib.error.HTTPError as e:
            return e.code, e.read()
        except (urllib.error.URLError, OSError):
            return None, b''

    # -- setup
    def setup(self, args):
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        for d in (self.checks, self.logs, self.faults, self.source, self.root / 'outcomes', self.root / 'transcripts'):
            d.mkdir(mode=0o700, exist_ok=True)
        base = run(['git', 'rev-parse', 'HEAD'], cwd=REPO).stdout.decode().strip()
        if self.origin.exists():
            shutil.rmtree(self.origin)
        run(['git', 'clone', '--quiet', '--bare', '--no-tags', REPO, self.origin])
        run(['git', '-C', self.origin, 'update-ref', 'refs/heads/main', base])
        run(['git', '-C', self.origin, 'symbolic-ref', 'HEAD', 'refs/heads/main'])
        if args.without_release:
            base = self.release0_base(base)
        hook = self.origin / 'hooks' / 'post-receive'
        hook.write_text('#!/bin/sh\n# Workers Builds stand-in: every push to main is built and served (rehearsal only).\n'
                        'while read old new ref; do\n'
                        '  if [ "$ref" = refs/heads/main ]; then\n'
                        '    env -u GIT_DIR -u GIT_QUARANTINE_PATH -u GIT_OBJECT_DIRECTORY -u GIT_ALTERNATE_OBJECT_DIRECTORIES '
                        f'setsid {sys.executable} -I {Path(__file__).resolve()} --dir {self.root} deploy "$new" '
                        f'>> {self.logs}/hook.log 2>&1 < /dev/null &\n'
                        '  fi\n'
                        'done\n')
        hook.chmod(0o700)
        if self.deploy_dir.exists():
            shutil.rmtree(self.deploy_dir)
        run(['git', 'clone', '--quiet', '--no-tags', self.origin, self.deploy_dir])
        (self.deploy_dir / 'node_modules').symlink_to(self.node_modules)
        token = secrets.token_urlsafe(36)
        old = os.umask(0o077)
        try:
            (self.deploy_dir / '.dev.vars').write_text(f'ENGAGEMENT_SECRET=rehearsal-{secrets.token_urlsafe(24)}\nAPP_ENV=test\n'
                                                       f'E2E_ADMIN_BYPASS={token}\nZET_RT_URL=http://127.0.0.1:{NO_ZET_PORT}/\n')
            self.access.write_text(f'E2E_ADMIN_BYPASS={token}\n')
        finally:
            os.umask(old)
        archive = self.source / 'zet.zip'
        shutil.copyfile(args.zip, archive)
        modified = email.utils.parsedate_to_datetime(args.last_modified).timestamp()
        os.utime(archive, (modified, modified))
        frames = self.root / 'frames'
        if frames.exists() or frames.is_symlink():
            frames.unlink() if frames.is_symlink() else shutil.rmtree(frames)
        frames.symlink_to(Path(args.frames).resolve())
        doc = {'base': base, 'createdAt': now_iso(), 'zipSha256': hashlib.sha256(archive.read_bytes()).hexdigest(),
               'lastModified': args.last_modified, 'framesNow': args.frames_now}
        (self.root / 'setup.json').write_text(json.dumps(doc, indent=1) + '\n')
        self.seed_release0(Path(args.release0), Path(args.release0_chunks))
        self.write_config()
        self.serve_source()
        self.deploy(base)
        print(json.dumps({'setup': doc, 'served': self.served_summary()}, indent=1))

    def release0_base(self, head: str) -> str:
        """A rehearsal-only commit on origin main without the transit release manifest: release 0 is served."""
        work = self.root / 'release0-base'
        if work.exists():
            shutil.rmtree(work)
        run(['git', 'clone', '--quiet', '--no-tags', self.origin, work])
        run(['git', '-C', work, 'rm', '--quiet', 'app/public/data/transit-release.json'])
        run(['git', '-C', work, '-c', 'user.name=Rehearsal', '-c', 'user.email=rehearsal@localhost.invalid', 'commit', '--quiet',
             '--no-verify', '-m', 'Rehearsal base: no transit release deployed (release 0 served)'])
        run(['git', '-C', work, 'push', '--quiet', 'origin', 'HEAD:main'])
        base = run(['git', '-C', work, 'rev-parse', 'HEAD']).stdout.decode().strip()
        shutil.rmtree(work)
        return base

    def seed_release0(self, manifest: Path, chunks: Path):
        """The preserved production catalogue (release 0) and the ZET chunks it names, into the local R2."""
        doc = json.loads(manifest.read_text())
        zet = next(s for s in doc['sources'] if s['id'] == 'zet-schedule')
        for c in zet['chunks']:
            body = (chunks / f'{c["hash"]}.json')
            if hashlib.sha256(body.read_bytes()).hexdigest() != c['hash']:
                raise SystemExit(f'release 0 chunk {c["hash"]} does not hash to its name')
            if self.r2('put', f'{CHUNK_PREFIX}{c["hash"]}.json', body).returncode != 0:
                raise SystemExit('seeding release 0 failed')
        if self.r2('put', CATALOGUE_KEY, manifest).returncode != 0:
            raise SystemExit('seeding the catalogue failed')

    def write_config(self, **over):
        doc = self.setup_doc()
        r2 = ['node', str(self.wrangler), 'r2', 'object']
        local = ['--local', '--persist-to', str(self.persist)]
        config = {
            'schema': 1, 'app': APP, 'origin': str(self.origin), 'sourceUrl': f'http://127.0.0.1:{SOURCE_PORT}/zet.zip',
            'accessEnv': str(self.access),
            'buildCheck': [sys.executable, '-I', str(Path(__file__).resolve()), '--dir', str(self.root), 'check', '{sha}'],
            'r2Get': [*r2, 'get', '{bucket}/{key}', *local, '--file', '{file}'],
            'r2Put': [*r2, 'put', '{bucket}/{key}', *local, '--file', '{file}', '--content-type', 'application/json'],
            # Reduced gates: the shared host runs the full suite once per lane, not once per rehearsal run.
            'gates': [['typecheck', ['npm', 'run', 'typecheck']],
                      ['test-focused', ['node', 'node_modules/vitest/vitest.mjs', 'run', '--project', 'unit',
                                        'test/city/transit-release.test.ts', 'test/scripts/build-transit-release.test.ts',
                                        'test/scripts/transit-joins.test.ts', 'test/city/arrivals.test.ts']],
                      ['build', ['npm', 'run', 'build']]],
            # Production reads the last hour of recordings from R2; the rehearsal reads a recorded private hour.
            'joinCommand': ['node', 'scripts/check-transit-joins.mjs', '--frames', str(self.root / 'frames'), '--now', doc['framesNow']],
            # This checkout's dependencies instead of a download per scenario. A symlink is a file to git (the
            # repository ignores node_modules/ as a directory), so the clone's own exclude file names it too.
            'install': ['node', '-e', 'const fs=require("fs");fs.symlinkSync(process.argv[1],"node_modules");'
                        'fs.appendFileSync(".git/info/exclude","\\n/node_modules\\n")', str(self.node_modules)],
            **over,
        }
        path = self.root / ('rehearsal.json' if not over else f'rehearsal-{over.get("fault", "variant")}.json')
        path.write_text(json.dumps(config, indent=1) + '\n')
        return path

    # -- the source server
    def serve_source(self):
        pidfile = self.root / 'source.pid'
        if pidfile.exists():
            try:
                os.kill(int(pidfile.read_text()), 0)
                return
            except (OSError, ValueError):
                pass
        p = subprocess.Popen([sys.executable, '-m', 'http.server', str(SOURCE_PORT), '--bind', '127.0.0.1', '--directory', str(self.source)],
                             stdout=open(self.logs / 'source.log', 'ab'), stderr=subprocess.STDOUT, start_new_session=True, env=clean_env())
        pidfile.write_text(str(p.pid))
        time.sleep(1)

    # -- Workers Builds stand-in
    def stop_wrangler(self):
        pidfile = self.root / 'wrangler.pid'
        if pidfile.exists():
            try:
                pgid = int(pidfile.read_text())
                os.killpg(pgid, signal.SIGTERM)
                for _ in range(30):
                    time.sleep(1)
                    os.killpg(pgid, 0)
                os.killpg(pgid, signal.SIGKILL)
            except (OSError, ValueError):
                pass
            pidfile.unlink(missing_ok=True)
        for _ in range(30):
            if self.http('/')[0] is None:
                return
            time.sleep(1)

    def start_wrangler(self, sha: str) -> bool:
        log = open(self.logs / f'wrangler-{sha[:12]}-{int(time.time())}.log', 'ab')
        # X_LOCAL_EXPLORER=false: no local explorer service.
        p = subprocess.Popen(['node', str(self.wrangler), 'dev', '--local', '--port', str(APP_PORT), '--inspector-port', str(INSPECTOR_PORT),
                              '--persist-to', str(self.persist)],
                             cwd=self.deploy_dir, stdout=log, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL, start_new_session=True,
                             env={**clean_env(), 'X_LOCAL_EXPLORER': 'false'})
        (self.root / 'wrangler.pid').write_text(str(p.pid))
        deadline = time.time() + DEPLOY_WAIT
        while time.time() < deadline:
            if p.poll() is not None:
                return False
            status, _ = self.http('/api/admin/transit/health', admin=True)
            if status in (200, 503):
                return True
            time.sleep(2)
        return False

    def record_check(self, sha: str, status: str, conclusion: str | None = None, note: str | None = None):
        doc = {'id': int(time.time() * 1000), 'name': CHECK_NAME, 'status': status, 'conclusion': conclusion,
               'started_at': now_iso(), 'note': note}
        (self.checks / f'{sha}.json').write_text(json.dumps(doc) + '\n')

    def deploy(self, sha: str):
        with open(self.root / 'deploy.lock', 'w') as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            log = self.logs / 'deploy.log'
            self.record_check(sha, 'in_progress')
            subject = run(['git', '-C', self.origin, 'log', '-1', '--format=%s', sha], log=log).stdout.decode().strip()
            candidate = subject.startswith('Transit release ')
            fail = self.faults / 'fail-next-build'
            if candidate and fail.exists():
                fail.unlink()
                time.sleep(5)
                self.record_check(sha, 'completed', 'failure', 'injected build failure: nothing deployed')
                return
            self.stop_wrangler()
            run(['git', '-C', self.deploy_dir, 'fetch', '--quiet', 'origin', '+refs/heads/main:refs/remotes/origin/main'], log=log)
            run(['git', '-C', self.deploy_dir, 'checkout', '--quiet', '--force', '--detach', sha], log=log)
            run(['git', '-C', self.deploy_dir, 'clean', '-ffdxq', '-e', 'node_modules', '-e', '.dev.vars', '-e', '.wrangler'], log=log)
            if not self.start_wrangler(sha):
                self.record_check(sha, 'completed', 'failure', 'wrangler dev did not come up')
                return
            corrupt = self.faults / 'corrupt-next-deploy'
            note = None
            if candidate and corrupt.exists():
                corrupt.unlink()
                manifest = json.loads((self.deploy_dir / 'app' / 'public' / 'data' / 'transit-release.json').read_text())
                victim = next(c for c in manifest['zet']['chunks'] if c.get('part') == '05')
                self.r2('delete', f'{CHUNK_PREFIX}{victim["hash"]}.json')
                note = f'injected contradiction: shard 05 ({victim["hash"]}) deleted from R2 after the deploy'
            self.record_check(sha, 'completed', 'success', note)

    def check(self, sha: str):
        path = self.checks / f'{sha}.json'
        runs = [json.loads(path.read_text())] if path.exists() else []
        print(json.dumps({'total_count': len(runs), 'check_runs': runs}))

    # -- observation
    def served_summary(self) -> dict:
        status, body = self.http('/data/transit-release.json')
        manifest = json.loads(body) if status == 200 else None
        _, cat = self.http('/api/city/manifest')
        try:
            zet = next(s for s in json.loads(cat)['sources'] if s['id'] == 'zet-schedule')
        except (ValueError, StopIteration, KeyError, TypeError):
            zet = None
        hstatus, health = self.http('/api/admin/transit/health', admin=True)
        try:
            h = json.loads(health)
        except ValueError:
            h = {}
        head = run(['git', '-C', self.origin, 'rev-parse', 'refs/heads/main']).stdout.decode().strip()
        log = run(['git', '-C', self.origin, 'log', '--format=%h %s', '-4', 'refs/heads/main']).stdout.decode().strip().splitlines()
        return {
            'at': now_iso(), 'originMain': head, 'originLog': log,
            'manifest': {'status': status, 'releaseId': manifest and manifest.get('releaseId'),
                         'sha256': hashlib.sha256(body).hexdigest() if status == 200 else None},
            'catalogueZet': zet and {'releaseId': zet.get('releaseId'), 'status': zet.get('status'), 'chunks': len(zet.get('chunks', [])),
                                     'fetchedAt': zet.get('fetchedAt')},
            'health': {'status': hstatus, 'ready': h.get('ready'), 'deployment': (h.get('deployment') or {}).get('state'),
                       'components': {k: v.get('releaseId') for k, v in (h.get('components') or {}).items()},
                       'notOk': {k: v.get('reason') for k, v in (h.get('capabilities') or {}).items() if not v.get('ok')}},
        }

    # -- scenarios
    def reset(self):
        """Production back to release 0: origin main at the base commit, deployed. The local R2 is kept, as
        production's bucket would be (the retained registry and staged chunks of earlier runs stay)."""
        base = self.setup_doc()['base']
        run(['git', '-C', self.origin, 'update-ref', 'refs/heads/main', base])
        for f in self.faults.iterdir():
            f.unlink()
        self.serve_source()
        self.deploy(base)

    def runner(self, name: str, state: Path, config: Path, *flags, timeout=5400) -> dict:
        transcript = self.root / 'transcripts' / f'{name}.log'
        argv = [sys.executable, '-I', str(RUNNER), '--state-dir', str(state), '--rehearsal', str(config), *flags]
        started = time.time()
        with open(transcript, 'ab') as out:
            out.write(f'\n=== {now_iso()} $ {" ".join(argv)}\n'.encode())
            out.flush()
            p = subprocess.run(argv, stdout=out, stderr=subprocess.STDOUT, env=clean_env(), timeout=timeout)
        try:
            result = json.loads((state / 'last-run.json').read_text())
        except (OSError, ValueError):
            result = {}
        inflight = state / 'inflight.json'
        return {'flags': list(flags), 'exit': p.returncode, 'seconds': round(time.time() - started), 'outcome': result.get('outcome'),
                'errors': (result.get('status') or {}).get('errors'), 'candidate': (result.get('candidate') or {}).get('releaseId'),
                'checkpoint': result.get('checkpoint'), 'checkpointVerified': self.verify_checkpoint(result.get('checkpoint')),
                'phases': [ph['phase'] for ph in result.get('phases', [])],
                'inflight': json.loads(inflight.read_text()).get('state') if inflight.exists() else None,
                'served': self.served_summary()}

    def verify_checkpoint(self, receipt) -> bool | None:
        """The receipt names an object the local twin really wrote: present in the local R2, with that SHA-256."""
        if not isinstance(receipt, dict):
            return None
        dest = self.root / 'checkpoint-readback.gz'
        dest.unlink(missing_ok=True)
        p = self.r2('get', receipt['key'], dest, bucket=RECORDINGS_BUCKET)
        try:
            ok = p.returncode == 0 and hashlib.sha256(dest.read_bytes()).hexdigest() == receipt['sha256']
            return ok and isinstance(json.loads(gzip.decompress(dest.read_bytes())), dict)
        except (OSError, ValueError):
            return False
        finally:
            dest.unlink(missing_ok=True)

    def refresh_base(self):
        """This checkout's HEAD becomes the base "production" deploys and resets to (the local R2 is kept)."""
        base = run(['git', 'rev-parse', 'HEAD'], cwd=REPO).stdout.decode().strip()
        run(['git', '-C', self.origin, 'fetch', '--quiet', '--no-tags', REPO, f'+{base}:refs/heads/rehearsal-base'])
        doc = self.setup_doc()
        doc.update(base=base, refreshedAt=now_iso())
        (self.root / 'setup.json').write_text(json.dumps(doc, indent=1) + '\n')
        self.reset()
        print(json.dumps({'base': base, 'served': self.served_summary()}, indent=1))

    def scenario(self, name: str):
        if name not in SCENARIOS:
            raise SystemExit(f'unknown scenario {name}; one of {", ".join(SCENARIOS)}')
        self.reset()
        state = self.root / 'runs' / name
        if state.exists():
            shutil.rmtree(state)
        state.mkdir(mode=0o700, parents=True)
        (state / 'config.json').write_text(json.dumps({'acceptanceCommand': ['node', 'scripts/check-artefacts.mjs', '--offline']}) + '\n')
        config = self.write_config()
        steps = {'scenario': name, 'startedAt': now_iso(), 'before': self.served_summary(), 'runs': []}
        if name == 'candidate-ready':
            steps['runs'].append(self.runner(name, state, config))
        elif name == 'publish':
            steps['runs'].append(self.runner(name, state, config, '--publish'))
            steps['runs'].append(self.runner(name, state, config, '--publish'))  # the next six-hour run: up to date
        elif name == 'failed-build':
            (self.faults / 'fail-next-build').touch()
            steps['runs'].append(self.runner(name, state, config, '--publish'))
            steps['runs'].append(self.runner(name, state, config, '--publish'))  # the same archive on the same tree: blocked
        elif name == 'contradiction':
            (self.faults / 'corrupt-next-deploy').touch()
            steps['runs'].append(self.runner(name, state, config, '--publish'))
        else:  # crash-before-push, crash-after-push: the runner dies (SIGKILL) at that point, then the next run resumes
            crash = self.write_config(fault=name)
            steps['runs'].append(self.runner(name, state, crash, '--publish'))
            steps['runs'].append(self.runner(name, state, config, '--publish'))
        steps['finishedAt'] = now_iso()
        runs_copy = self.root / 'transcripts' / f'{name}-runs'
        if runs_copy.exists():
            shutil.rmtree(runs_copy)
        shutil.copytree(state / 'runs', runs_copy, ignore=shutil.ignore_patterns('source.zip', 'r2-*.json', 'r2-get.bin'))
        (self.root / 'outcomes' / f'{name}.json').write_text(json.dumps(steps, indent=1) + '\n')
        print(json.dumps({'scenario': name, 'runs': [{k: r[k] for k in ('flags', 'exit', 'outcome', 'errors', 'inflight', 'seconds')} for r in steps['runs']],
                          'after': steps['runs'][-1]['served']}, indent=1))

    def stop(self):
        self.stop_wrangler()
        pidfile = self.root / 'source.pid'
        if pidfile.exists():
            try:
                os.killpg(int(pidfile.read_text()), signal.SIGTERM)
            except (OSError, ValueError):
                pass
            pidfile.unlink(missing_ok=True)


def main(argv=None):
    parser = argparse.ArgumentParser(description='Rehearse the transit maintenance runner against a local stand-in for production.')
    parser.add_argument('--dir', required=True, help='private rehearsal directory')
    sub = parser.add_subparsers(dest='command', required=True)
    s = sub.add_parser('setup')
    s.add_argument('--zip', required=True)
    s.add_argument('--last-modified', required=True, help="the archive's Last-Modified, as ZET serves it")
    s.add_argument('--frames', required=True, help='a directory of recorded GTFS-realtime frames for the join gate')
    s.add_argument('--frames-now', required=True, help='the join gate clock: just after the last frame')
    s.add_argument('--release0', required=True, help='the preserved catalogue manifest (release 0)')
    s.add_argument('--release0-chunks', required=True, help='the directory holding its chunks, <sha256>.json')
    s.add_argument('--without-release', action='store_true',
                   help='serve release 0: one rehearsal-only commit on origin main removes the transit release manifest')
    d = sub.add_parser('deploy')
    d.add_argument('sha')
    c = sub.add_parser('check')
    c.add_argument('sha')
    sc = sub.add_parser('scenario')
    sc.add_argument('name', choices=SCENARIOS)
    sub.add_parser('stop')
    sub.add_parser('served')
    sub.add_parser('refresh-base')
    args = parser.parse_args(argv)
    rig = Rig(Path(args.dir))
    if args.command == 'setup':
        rig.setup(args)
    elif args.command == 'deploy':
        rig.deploy(args.sha)
    elif args.command == 'check':
        rig.check(args.sha)
    elif args.command == 'scenario':
        rig.scenario(args.name)
    elif args.command == 'served':
        print(json.dumps(rig.served_summary(), indent=1))
    elif args.command == 'refresh-base':
        rig.refresh_base()
    else:
        rig.stop()


if __name__ == '__main__':
    main()
