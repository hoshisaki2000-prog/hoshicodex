#!/usr/bin/python3
"""Run an authenticated administrator's Codex process on one systemd socket."""
import grp
import json
import os
from pathlib import Path
import pwd
import re
import select
import signal
import socket
import sqlite3
import stat
import struct
import subprocess
import time
import uuid
from dataclasses import dataclass


@dataclass(frozen=True)
class Configuration:
    base: Path = Path('/opt/hoshicodex')
    data: Path = Path('/var/lib/hoshicodex')
    private: Path = Path('/var/lib/hoshicodex-admin')
    owner_uid: int = 0
    service_uid: int = -1
    service_gid: int = -1
    auth_interval: float = 5
    # Production tasks end on completion, disconnect or session revocation.
    # A caller may set a shorter limit for an isolated broker test.
    runtime: float | None = None


def handshake(client):
    """Read only the control line, never prefetch the following JSON-RPC."""
    deadline = time.monotonic() + 5
    line = bytearray()
    while len(line) < 2048:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError('handshake timeout')
        client.settimeout(remaining)
        byte = client.recv(1)
        if not byte:
            raise ValueError('missing handshake')
        line.extend(byte)
        if byte == b'\n':
            break
    else:
        raise ValueError('handshake too large')

    def unique(pairs):
        result = {}
        for key, value in pairs:
            if key in result:
                raise ValueError('duplicate control field')
            result[key] = value
        return result

    request = json.loads(line, object_pairs_hook=unique)
    if (not isinstance(request, dict)
            or set(request) != {'v', 'session', 'relayUrl', 'relayToken'}
            or type(request['v']) is not int or request['v'] != 1):
        raise ValueError('invalid control fields')
    for key in ('session', 'relayToken'):
        if not isinstance(request[key], str) or not re.fullmatch('[a-f0-9]{64}', request[key]):
            raise ValueError('invalid control token')
    match = re.fullmatch(r'http://127\.0\.0\.1:([1-9][0-9]{0,4})/v1', request['relayUrl']) if isinstance(request['relayUrl'], str) else None
    if not match or int(match[1]) > 65535:
        raise ValueError('invalid relay')
    return request


def no_symlinks(path):
    """Account paths are fixed by the database, never resolved through symlinks."""
    if not path.is_absolute():
        raise ValueError('relative path')
    for part in (path, *path.parents):
        info = part.lstat()
        if stat.S_ISLNK(info.st_mode):
            raise ValueError('symlink in account path')


def account(config, session):
    database = config.data / 'state/panel.sqlite'
    no_symlinks(database)
    if not stat.S_ISREG(database.stat().st_mode):
        raise ValueError('invalid account database')
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1) as db:
        row = db.execute('''SELECT u.id, u.home FROM users u
            JOIN account_sessions s ON s.userId=u.id
            WHERE s.digest=? AND s.expires>? AND u.role='admin' AND u.disabled=0''',
            (session, int(time.time() * 1000))).fetchone()
    if not row:
        raise ValueError('administrator session required')
    identifier, relative = row
    if not isinstance(identifier, str) or str(uuid.UUID(identifier)) != identifier:
        raise ValueError('invalid account identifier')
    if relative not in ('', 'users/' + identifier):
        raise ValueError('invalid account home')
    home = config.data / relative
    cwd = home / 'workspace'
    no_symlinks(cwd)
    if not home.is_dir() or not cwd.is_dir():
        raise ValueError('missing account workspace')
    return identifier, home, cwd


def trusted_file(config, path, executable=False):
    # current/ and node/ are deliberately root-owned symlinks. Both their
    # parents and their resolved targets must remain inside the fixed base.
    info = config.base.lstat()
    if not stat.S_ISDIR(info.st_mode) or info.st_uid != config.owner_uid or info.st_mode & 0o022:
        raise ValueError('untrusted application base')
    base = config.base.resolve(strict=True)
    original = path
    while original != config.base:
        info = original.lstat()
        if info.st_uid != config.owner_uid or (not stat.S_ISLNK(info.st_mode) and info.st_mode & 0o022):
            raise ValueError('untrusted application path')
        original = original.parent
        if original == original.parent and original != config.base:
            raise ValueError('application escaped base')
    target = path.resolve(strict=True)
    target.relative_to(base)
    for part in (target, *target.parents):
        info = part.stat()
        if info.st_uid != config.owner_uid or info.st_mode & 0o022:
            raise ValueError('untrusted executable')
        if part == base:
            break
    if not target.is_file() or (executable and not os.access(target, os.X_OK)):
        raise ValueError('invalid executable')
    return target


def private_home(config, identifier):
    current = config.private
    # Check the fixed parent chain before creating anything privileged.
    no_symlinks(current.parent)
    for path in (current, current / 'users', current / 'users' / identifier,
                 current / 'users' / identifier / '.codex'):
        try:
            path.mkdir(mode=0o700)
        except FileExistsError:
            pass
        info = path.lstat()
        if (not stat.S_ISDIR(info.st_mode) or info.st_uid != config.owner_uid
                or info.st_mode & 0o077):
            raise ValueError('untrusted private context')
    return current / 'users' / identifier / '.codex'


def command(config, request, identity):
    identifier, home, cwd = identity
    node = trusted_file(config, config.base / 'current/node/bin/node', executable=True)
    cli = trusted_file(config, config.base / 'current/node_modules/@openai/codex/bin/codex.js')
    codex_home = private_home(config, identifier)
    # Read the same administrator-managed site policy as sandboxed tasks.
    # No launch-header field or member-controlled CLI home can override it.
    database = config.data / 'state/panel.sqlite'
    with sqlite3.connect(database.as_uri() + '?mode=ro', uri=True, timeout=1) as db:
        row = db.execute("SELECT value FROM preferences WHERE name='agent-policy'").fetchone()
    try:
        policy = json.loads(row[0]) if row else {}
    except (ValueError, TypeError):
        policy = {}
    threads = policy.get('maxThreads') if isinstance(policy, dict) else None
    if type(threads) is not int or not 1 <= threads <= 20:
        threads = 4
    provider = '{name="Codex Web",wire_api="responses",base_url="' + request['relayUrl'] + '",env_key="CODEX_PANEL_SESSION",request_max_retries=1,stream_max_retries=1}'
    args = [str(node), str(cli), 'app-server', '--listen', 'stdio://',
            '-c', 'model_provider="panel"', '-c', 'agents.max_threads=' + str(threads), '-c', 'agents.max_depth=1',
            '-c', 'model_providers.panel=' + provider]
    env = {
        'PATH': str(node.parent) + ':/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        'HOME': str(home), 'CODEX_HOME': str(codex_home), 'USER': 'root', 'LOGNAME': 'root',
        'SHELL': '/bin/bash', 'LANG': 'C.UTF-8', 'CODEX_PANEL_SESSION': request['relayToken'],
        # Match the sandboxed official CLI without changing the panel clientInfo.
        'CODEX_INTERNAL_ORIGINATOR_OVERRIDE': 'codex_cli_rs',
        'NO_PROXY': '127.0.0.1,localhost', 'no_proxy': '127.0.0.1,localhost',
    }
    options = {'cwd': cwd, 'env': env, 'stdin': subprocess.PIPE, 'stdout': subprocess.PIPE,
               'stderr': subprocess.DEVNULL, 'start_new_session': True, 'group': config.service_gid,
               'umask': 0o007}
    if os.geteuid() == 0:
        options['extra_groups'] = []
    return subprocess.Popen(args, **options)


def stop(child, grace=1.5):
    if not child:
        return
    try:
        if child.stdin and not child.stdin.closed:
            child.stdin.close()
        child.wait(timeout=grace)
    except (OSError, subprocess.TimeoutExpired):
        pass
    # Kill the group even if its leader has exited, so ordinary tool children
    # cannot outlive it. systemd KillMode=control-group also covers setsid tools.
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(child.pid, sig)
        except ProcessLookupError:
            pass
        try:
            child.wait(timeout=1)
        except subprocess.TimeoutExpired:
            pass
    for stream in (child.stdin, child.stdout):
        if stream and not stream.closed:
            stream.close()


def forward(client, child, config, request, identity):
    client.setblocking(False)
    os.set_blocking(child.stdin.fileno(), False)
    os.set_blocking(child.stdout.fileno(), False)
    outgoing, incoming = bytearray(), bytearray()
    client_eof = False
    output_eof = False
    eof_deadline = None
    started = time.monotonic()
    authenticate_at = started + config.auth_interval
    limit = 1024 * 1024
    while True:
        now = time.monotonic()
        if config.runtime is not None and now - started >= config.runtime:
            return 1.5
        if now >= authenticate_at:
            if account(config, request['session']) != identity:
                return 1.5
            authenticate_at = now + config.auth_interval
        if client_eof and not incoming and not child.stdin.closed:
            child.stdin.close()
        if client_eof and now >= eof_deadline:
            return 0
        if output_eof and not outgoing:
            return 1.5
        readable = ([] if client_eof or len(incoming) >= limit else [client])
        if not output_eof and len(outgoing) < limit:
            readable.append(child.stdout)
        writable = ([client] if outgoing else [])
        if incoming and not child.stdin.closed:
            writable.append(child.stdin)
        wait = min(1, max(0, authenticate_at - now))
        if config.runtime is not None:
            wait = min(wait, max(0, config.runtime - (now - started)))
        if client_eof:
            wait = min(wait, max(0, eof_deadline - now))
        reads, writes, _ = select.select(readable, writable, [], wait)
        for source in reads:
            if source is client:
                data = client.recv(65536)
                if data:
                    incoming.extend(data)
                else:
                    client_eof = True
                    eof_deadline = time.monotonic() + 1.5
            else:
                data = os.read(child.stdout.fileno(), 65536)
                if data:
                    outgoing.extend(data)
                else:
                    output_eof = True
        for destination in writes:
            if destination is client:
                sent = client.send(outgoing)
                del outgoing[:sent]
            else:
                sent = os.write(child.stdin.fileno(), incoming)
                del incoming[:sent]


def serve(client, config):
    child = None
    ready = False
    grace = 1.5
    try:
        credentials = client.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, struct.calcsize('3i'))
        peer_uid = struct.unpack('3i', credentials)[1]
        if peer_uid not in (0, config.service_uid):
            raise ValueError('unexpected peer')
        request = handshake(client)
        identity = account(config, request['session'])
        child = command(config, request, identity)
        client.settimeout(5)
        client.sendall(b'{"ok":true}\n')
        ready = True
        grace = forward(client, child, config, request, identity)
    except Exception:
        if not ready:
            try:
                client.settimeout(1)
                client.sendall(b'{"ok":false}\n')
            except OSError:
                pass
    finally:
        stop(child, grace)
        client.close()


def main():
    if os.geteuid() != 0:
        return 1
    service = pwd.getpwnam('hoshicodex')
    group = grp.getgrnam('hoshicodex')
    config = Configuration(service_uid=service.pw_uid, service_gid=group.gr_gid)
    os.umask(0o077)
    with socket.socket(fileno=0) as client:
        serve(client, config)
    return 0


if __name__ == '__main__':
    try:
        raise SystemExit(main())
    except Exception:
        # Authentication material, filesystem paths and subprocess failures
        # must never be copied into the web protocol or the service journal.
        raise SystemExit(1)
