"""Run reviewed STM32CubeMX commands against a disposable copy of an IOC."""
import argparse
import json
import re
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


class Rejected(RuntimeError):
    pass


def request(proc, command=None):
    if command:
        print(command, file=proc.stdin, flush=True)
    for line in proc.stdout:
        if not line.lstrip().startswith('{'):
            continue
        msg = json.loads(line)
        if msg.get('event') == 'progress':
            continue
        if command is None and msg.get('event') == 'ready' and msg.get('ok'):
            return
        if command and msg.get('result') == 'failure':
            raise Rejected(f'{command}: {msg.get("error") or msg}')
        if msg.get('result') != 'success' or not command:
            raise RuntimeError(f'{command or "startup"}: {msg}')
        return msg['data']
    raise RuntimeError(f'No final response for {command or "startup"} (EOF or timeout)')


def emit(command, data):
    print(json.dumps({'command': command, 'data': data}, ensure_ascii=False), flush=True)


def bind_fsbl(target, pins, verify=False):
    """Handle the N6 FullSecure GPIO ownership fields on the staged copy only."""
    lines = target.read_text().splitlines()
    fields = dict(s.split('=', 1) for s in lines if '=' in s)
    if (fields.get('Mcu.Family'), fields.get('Mcu.ContextProject'), fields.get('Mcu.Context0')) != (
            'STM32N6', 'FullSecure', 'FSBL'):
        raise ValueError('Expected an N6 FullSecure template with FSBL as context 0')
    updates = {}
    def append(key, value):
        items = list(filter(None, updates.get(key, fields.get(key, '')).split(',')))
        if value not in items:
            updates[key] = ','.join([*items, value])
    for pin in pins:
        if not re.fullmatch(r'P[A-Z](?:[0-9]|1[0-5])', pin) or fields.get(pin+'.Signal') not in ('GPIO_Input', 'GPIO_Output'):
            raise ValueError(f'Expected plain GPIO input/output: {pin}')
        if any(k.endswith('.Pins') and k != 'FSBL.Pins' and pin in v.split(',') for k,v in fields.items()):
            raise ValueError(f'{pin} already assigned to another context')
        for key in (pin+'.ContextOwner', pin+'.PinAttribute'):
            if fields.get(key) not in (None, 'Free', 'FSBL'):
                raise ValueError(f'Conflicting {key}={fields[key]}')
            if fields.get(key) != 'FSBL':
                updates[key] = 'FSBL'
        append('FSBL.Pins', pin)
        append(pin+'.GPIOParameters', 'PinAttribute')
    if updates and verify:
        raise ValueError(f'GPIO ownership not retained: {updates}')
    if updates:
        kept = [s for s in lines if s.partition('=')[0] not in updates]
        target.write_text('\n'.join(kept + [f'{k}={v}' for k,v in updates.items()]) + '\n')


def session(proc, target, args, reload=False):
    request(proc)
    request(proc, 'popupwrapper set')
    request(proc, f'config load "{target}"')
    status = request(proc, 'status')
    if not status['modelLoaded'] or Path(status['iocPath']).resolve() != target:
        raise RuntimeError(f'Unexpected loaded project: {status}')
    emit('status', {k: status.get(k) for k in ('version', 'cpn', 'board', 'package', 'iocPath')})
    if reload:
        for pin in args.fsbl_gpio:
            cmd = f'get gpio parameters {pin} PinAttribute'
            values = request(proc, cmd)['parameters']
            if not any(p['pin'] == pin and p['value'] == 'FSBL' for p in values):
                raise ValueError(f'{pin} lost FSBL assignment: {values}')
        for cmd in args.verify:
            emit(cmd, request(proc, cmd))
        if args.generate:
            cmd = 'project generate noFirmwareDownload stopOnWarnings'
            result = request(proc, cmd)
            if result.get('warnings'):
                raise ValueError(result['warnings'])
            emit(cmd, result)
        if args.fsbl_gpio:
            bind_fsbl(target, args.fsbl_gpio, verify=True)
        return
    failures = 0
    if args.params:
        # Filter locally: CubeMX may return LPTIM2 when asked for TIM2.
        ips = request(proc, 'discover mcu ip parameters cd')['ips']
    for instance in args.params:
        matches = [ip for ip in ips if ip['instance'].casefold() == instance.casefold()]
        if len(matches) != 1:
            if not args.explore:
                raise ValueError(f'Expected one exact instance of {instance}, found {len(matches)}')
            failures += 1
            emit(instance, {'error': 'No unique match'})
            continue
        params = matches[0]['parameters']
        if args.find:
            params = [p for p in params if args.find.casefold() in p['name'].casefold()]
        emit(instance, params if args.details else [p['name'] for p in params])
    for cmd in args.cmd:
        try:
            emit(cmd, request(proc, cmd))
        except Rejected as exc:
            if not args.explore:
                raise
            failures += 1
            emit(cmd, {'error': str(exc)})
    if failures:
        raise RuntimeError(f'{failures} failed queries')
    if args.out:
        status = request(proc, 'status')
        if Path(status['projectPath']).resolve() != target.parent or Path(status['iocPath']).resolve() != target:
            raise RuntimeError('Project path changed; save cancelled')
        request(proc, 'config save')
        emit('saved', str(target))
        if args.fsbl_gpio:
            bind_fsbl(target, args.fsbl_gpio)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('ioc', type=Path)
    parser.add_argument('--params', action='append', default=[], metavar='IP', help='Exact peripheral instance; repeatable')
    parser.add_argument('--explore', action='store_true', help='Continue after rejected queries; no saving')
    parser.add_argument('--verify', action='append', default=[], help='Query after reopening the saved copy')
    parser.add_argument('--fsbl-gpio', action='append', default=[], metavar='PIN', help='Bind plain N6 FullSecure GPIO to FSBL on the copy')
    parser.add_argument('--find', help='Case-insensitive substring of parameter name')
    parser.add_argument('--details', action='store_true', help='Include raw parameter metadata')
    parser.add_argument('-c', '--cmd', action='append', default=[], help='One query or configuration command; repeat in order')
    parser.add_argument('--out', type=Path, help='Save to a new directory instead of discarding the copy')
    parser.add_argument('--generate', action='store_true', help='Generate in --out after all commands succeed')
    args = parser.parse_args()
    if (args.generate or args.verify or args.fsbl_gpio) and not args.out:
        parser.error('Generation, verification and GPIO binding require --out')
    if args.explore and args.out:
        parser.error('Exploration cannot save changes')
    if (args.find or args.details) and not args.params:
        parser.error('--find and --details require --params')
    if not args.ioc.is_file() or args.ioc.suffix.lower() != '.ioc':
        parser.error('Expected an existing .ioc file')
    allowed = ('get ', 'discover ', 'check ', 'clock get', 'clock set ', 'set pin ', 'set mode safe ',
               'set context ', 'set gpio parameters ', 'set ip parameters ', 'project toolchain ',
               'dma list', 'dma available_', 'dma add ', 'dma set_', 'dma get_')
    queries = ('get ', 'discover ', 'check ', 'clock get', 'dma list', 'dma available_', 'dma get_')
    if any(not c.startswith(queries) for c in args.verify + (args.cmd if args.explore else [])):
        parser.error('Only queries allowed for exploration and verification')
    for cmd in args.cmd + args.verify:
        if len(cmd.splitlines()) != 1 or '\n' in cmd or '\r' in cmd or not cmd.startswith(allowed):
            parser.error(f'Unsupported command: {cmd!r}')
    with tempfile.TemporaryDirectory(prefix='mx-') as tmp:
        work = args.out.resolve() if args.out else Path(tmp).resolve()
        if args.out:
            work.mkdir(mode=0o700)
        target = work / args.ioc.name
        if any(c in str(target) for c in '"\r\n'):
            parser.error('Invalid path for CubeMX')
        shutil.copyfile(args.ioc, target)
        run_session(work, target, args, False)
        if args.out:
            run_session(work, target, args, True)


def run_session(work, target, args, reload):
        with subprocess.Popen(['timeout', '-k', '3', '180', 'stm32cubemx', '-qi'], cwd=work,
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, encoding='utf-8') as proc:
            try:
                session(proc, target, args, reload)
                print('exit', file=proc.stdin, flush=True)
                if proc.wait(timeout=10):
                    raise RuntimeError(f'CubeMX exited with {proc.returncode}')
            finally:
                if proc.poll() is None:
                    proc.terminate()


if __name__ == '__main__':
    try:
        main()
    except (OSError, ValueError, KeyError, RuntimeError, subprocess.TimeoutExpired) as exc:
        sys.exit(f'mx: {exc}')
