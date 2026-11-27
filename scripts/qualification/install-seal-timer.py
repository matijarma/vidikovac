#!/usr/bin/env python3
"""Generate, but NEVER install/enable, the daily systemd user seal timer.
--backfill FROM TO prints the equivalent resumable seal command as well.
"""
import argparse
import datetime as dt
from pathlib import Path
import shlex
import sys


def quote(value):
    # systemd ExecStart quoting is not shell quoting. Escape specifiers and
    # environment interpolation, in addition to its quoted-string escapes.
    return '"' + str(value).replace('\\', '\\\\').replace('"', '\\"').replace('%', '%%').replace('$', '$$') + '"'


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--unit-dir', required=True, type=Path, help='staging directory outside ~/.config/systemd/user')
    p.add_argument('--output', required=True, type=Path, help='private corpus directory')
    p.add_argument('--gtfs', required=True, type=Path)
    p.add_argument('--release-dir', required=True, type=Path)
    p.add_argument('--backfill', nargs=2, type=dt.date.fromisoformat, metavar=('FROM', 'TO'))
    args = p.parse_args()
    if args.unit_dir.resolve().is_relative_to((Path.home() / '.config/systemd').resolve()):
        p.error('stage units outside the systemd configuration: coordinator installs them')
    script = Path(__file__).resolve().with_name('seal-corpus.py')
    command = [sys.executable, str(script), '--output', str(args.output.resolve()),
               '--gtfs', str(args.gtfs.resolve()), '--release-dir', str(args.release_dir.resolve())]
    args.unit_dir.mkdir(parents=True, exist_ok=True)
    service = '[Unit]\nDescription=Preserve Kaj ima transit corpus (R2 GET only)\n\n[Service]\nType=oneshot\nUMask=0077\nTimeoutStartSec=infinity\nExecStart=' + ' '.join(map(quote, command + ['--previous-service-day', '--wait-for-service-end'])) + '\n'
    timer = '[Unit]\nDescription=Seal previous Zagreb service day\n\n[Timer]\nOnCalendar=*-*-* 04:30:00 Europe/Zagreb\nPersistent=true\nAccuracySec=1min\nUnit=kajima-seal.service\n\n[Install]\nWantedBy=timers.target\n'
    for name, body in [('kajima-seal.service', service), ('kajima-seal.timer', timer)]:
        (args.unit_dir / name).write_text(body)
    print('Staged only; no systemctl commands executed:', args.unit_dir)
    if args.backfill:
        if args.backfill[0] > args.backfill[1]:
            p.error('backfill FROM is after TO')
        print(shlex.join(command + ['--backfill', *map(str, args.backfill)]))


if __name__ == '__main__':
    main()
