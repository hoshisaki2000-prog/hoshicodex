"""Exercise the real broker over private sockets, with temporary accounts only."""
import importlib.util
import json
import os
from pathlib import Path
import pwd
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import replace
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[2]
spec = importlib.util.spec_from_file_location('admin_broker', ROOT / 'admin-exec.py')
worker = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = worker
spec.loader.exec_module(worker)
ADMIN = '00000000-0000-4000-8000-000000000001'
MEMBER = '00000000-0000-4000-8000-000000000002'
SESSION = 'a' * 64
TOKEN = 'b' * 64


class Fixture:
    def __init__(self, directory):
        self.base = directory / 'base'
        self.app = self.base / 'release-aaaaaaaa'
        self.data = directory / 'data'
        self.database = self.data / 'state/panel.sqlite'
        self.database.parent.mkdir(parents=True)
        self.home = self.data / 'users' / ADMIN
        self.cwd = self.home / 'workspace'
        self.cwd.mkdir(parents=True)
        self.node = self.base / 'runtime/bin/node'
        self.node.parent.mkdir(parents=True)
        shutil.copy2(sys.executable, self.node)
        self.cli = self.app / 'node_modules/@openai/codex/bin/codex.js'
        self.cli.parent.mkdir(parents=True)
        self.app.joinpath('node').symlink_to(self.base / 'runtime')
        self.base.joinpath('current').symlink_to(self.app)
        self.cli.write_text('''import json,os,sys,subprocess
from pathlib import Path
Path('probe.txt').write_text('account-output')
print(json.dumps({'pid':os.getpid(),'uid':os.geteuid(),'gid':os.getegid(),'args':sys.argv[1:],
  'env':dict(os.environ),'cwd':os.getcwd()}),flush=True)
for line in sys.stdin:
    if line.strip()=='spawn-child':
        child=subprocess.Popen([sys.executable,'-c','import time;time.sleep(60)'])
        print(json.dumps({'child':child.pid}),flush=True)
    elif line.startswith('root-file:'):
        path=Path(line.strip().split(':',1)[1])
        original=path.read_text()
        path.write_text(original+'|updated')
        print(json.dumps({'original':original,'updated':path.read_text()}),flush=True)
    else:
        print(line,end='',flush=True)
Path('graceful.txt').write_text('eof persisted')
''')
        self.cli.chmod(0o644)
        with self.connect_db() as db:
            db.executescript('''CREATE TABLE users(id TEXT PRIMARY KEY,role TEXT,disabled INTEGER,home TEXT);
              CREATE TABLE account_sessions(digest TEXT PRIMARY KEY,expires INTEGER,userId TEXT);
              CREATE TABLE preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);''')
            db.execute('INSERT INTO users VALUES (?,?,?,?)', (ADMIN, 'admin', 0, 'users/' + ADMIN))
            db.execute('INSERT INTO users VALUES (?,?,?,?)', (MEMBER, 'member', 0, 'users/' + MEMBER))
            db.execute('INSERT INTO account_sessions VALUES (?,?,?)', (SESSION, int(time.time()*1000)+60000, ADMIN))
        self.config = worker.Configuration(base=self.base, data=self.data, private=directory / 'private',
          owner_uid=os.geteuid(), service_uid=os.geteuid(), service_gid=os.getegid(), auth_interval=.05, runtime=8)
        self.request = dict(v=1, session=SESSION, relayUrl='http://127.0.0.1:34567/v1', relayToken=TOKEN)
        self.threads = []

    def connect_db(self):
        return sqlite3.connect(self.database)

    def open(self, request=None, raw=None, config=None):
        server, client = socket.socketpair()
        client.settimeout(4)
        thread = threading.Thread(target=worker.serve, args=(server, config or self.config), daemon=True)
        thread.start()
        self.threads.append(thread)
        try:
            client.sendall(raw if raw is not None else json.dumps(request or self.request).encode()+b'\n')
        except BrokenPipeError:
            # Peer validation can reject before the test writes its first byte.
            pass
        return client, client.makefile('rb', buffering=0)

    def finish(self, client, stream):
        stream.close()
        client.close()

    def join(self):
        for thread in self.threads:
            thread.join(5)
            assert not thread.is_alive(), 'broker did not release its worker'

    def denied(self, request=None, raw=None, config=None):
        client, stream = self.open(request=request, raw=raw, config=config)
        try:
            value = stream.readline()
            assert value == b'{"ok":false}\n', value
            assert not self.cwd.joinpath('probe.txt').exists(), 'denied request started the CLI'
        finally:
            self.finish(client, stream)


def protocol(f):
    for patch in [dict(v=True), dict(v=2), dict(session='c'*63), dict(relayToken='SECRET'),
                  dict(relayUrl='http://localhost:34567/v1'), dict(relayUrl='http://127.0.0.1:65536/v1'),
                  dict(relayUrl='http://127.0.0.1:34567/v1?secret=1'), dict(command='/bin/sh'), dict(maxThreads=20)]:
        f.denied(dict(f.request, **patch))
    f.denied(raw=b'{"v":1,"v":1}\n')
    f.denied(raw=b'x'*2048)
    # The synthetic peer UID is not an environment/CLI option in production.
    if os.geteuid() != 0:
        f.denied(config=replace(f.config, service_uid=os.geteuid()+1))


def authorization(f):
    for sql, values in [
        ('UPDATE account_sessions SET expires=?', (0,)),
        ('UPDATE users SET disabled=? WHERE id=?', (1, ADMIN)),
        ('UPDATE account_sessions SET userId=?', (MEMBER,)),
        ('UPDATE users SET home=? WHERE id=?', ('users/'+MEMBER, ADMIN)),
        ('UPDATE users SET home=? WHERE id=?', ('../../etc', ADMIN)),
    ]:
        with f.connect_db() as db:
            db.execute(sql, values)
        f.denied()
        with f.connect_db() as db:
            db.execute('UPDATE users SET disabled=0,home=? WHERE id=?', ('users/'+ADMIN, ADMIN))
            db.execute('UPDATE account_sessions SET expires=?,userId=?', (int(time.time()*1000)+60000, ADMIN))


def transport(f):
    literal = b'{"method":"literal","params":{"text":"$(unwanted); touch unwanted"}}\n'
    # Pipeline initialize behind the control line: the broker must not lose it.
    client, stream = f.open(raw=json.dumps(f.request).encode()+b'\n'+literal)
    try:
        assert json.loads(stream.readline()) == {'ok': True}
        info = json.loads(stream.readline())
        assert stream.readline() == literal
        assert info['cwd'] == str(f.cwd)
        assert info['uid'] == os.geteuid() and info['gid'] == os.getegid()
        assert info['args'][:3] == ['app-server','--listen','stdio://']
        assert info['env']['HOME'] == str(f.home)
        private = f.config.private / 'users' / ADMIN / '.codex'
        assert info['env']['CODEX_HOME'] == str(private)
        assert info['env']['CODEX_PANEL_SESSION'] == TOKEN
        assert info['env']['CODEX_INTERNAL_ORIGINATOR_OVERRIDE'] == 'codex_cli_rs'
        assert info['env']['USER'] == info['env']['LOGNAME'] == 'root'
        assert '/usr/sbin' in info['env']['PATH'] and '/sbin' in info['env']['PATH']
        assert not any(key in info['env'] for key in ['CREDENTIALS_DIRECTORY','PANEL_MASTER_FILE','PYTHONPATH'])
        assert not f.cwd.joinpath('unwanted').exists()
        assert stat.S_IMODE(private.stat().st_mode) == 0o700
        assert stat.S_IMODE(f.cwd.joinpath('probe.txt').stat().st_mode) == 0o660
        client.shutdown(socket.SHUT_WR)
        assert stream.read() == b''
        assert f.cwd.joinpath('graceful.txt').read_text() == 'eof persisted'
    finally:
        f.finish(client, stream)


def agent_policy(f):
    def save(value):
        with f.connect_db() as db:
            db.execute("INSERT OR REPLACE INTO preferences VALUES ('agent-policy',?)", (value,))

    def check(value, expected):
        save(value)
        client, stream = f.open()
        try:
            assert json.loads(stream.readline()) == {'ok': True}
            info = json.loads(stream.readline())
            assert 'agents.max_threads=' + str(expected) in info['args'], info['args']
            assert 'agents.max_depth=1' in info['args']
            client.shutdown(socket.SHUT_WR)
            assert stream.read() == b''
        finally:
            f.finish(client, stream)

    # A saved change affects subsequent processes and leaves active work alive.
    client, stream = f.open()
    try:
        assert json.loads(stream.readline()) == {'ok': True}
        info = json.loads(stream.readline())
        assert 'agents.max_threads=4' in info['args']
        check('{"maxThreads":20}', 20)
        client.sendall(b'still-running\n')
        assert stream.readline() == b'still-running\n'
        os.kill(info['pid'], 0)
        client.shutdown(socket.SHUT_WR)
        assert stream.read() == b''
    finally:
        f.finish(client, stream)
    check('{"maxThreads":1}', 1)
    for invalid in ['{"maxThreads":21}', '{"maxThreads":0}', '{"maxThreads":true}',
                    '{"maxThreads":"20"}', '{', 'null', '[]']:
        check(invalid, 4)


def trust(f):
    f.cli.chmod(0o666)
    f.denied()
    f.cli.chmod(0o644)
    f.cwd.rename(f.home/'real-workspace')
    f.cwd.symlink_to(f.home/'real-workspace')
    f.denied()
    f.cwd.unlink()
    f.home.joinpath('real-workspace').rename(f.cwd)
    f.base.chmod(0o777)
    f.denied()


def revocation(f):
    client, stream = f.open()
    try:
        assert json.loads(stream.readline()) == {'ok':True}
        info = json.loads(stream.readline())
        with f.connect_db() as db:
            db.execute('DELETE FROM account_sessions')
        assert stream.read() == b''
    finally:
        f.finish(client, stream)


def long_running(f):
    # Advance only the broker's monotonic clock. Session expiry uses actual
    # wall time, and the CLI and socket remain real processes and connections.
    original_time = worker.time
    offset = [0]
    worker.time = SimpleNamespace(monotonic=lambda: time.monotonic() + offset[0], time=time.time)
    config = replace(f.config, runtime=worker.Configuration().runtime)
    assert config.runtime is None, 'production broker still has a total task deadline'
    client, stream = f.open(config=config)
    child_pid = None
    try:
        assert json.loads(stream.readline()) == {'ok': True}
        info = json.loads(stream.readline())
        offset[0] = 32 * 60
        client.sendall(b'past-thirty-one-minutes\n')
        assert stream.readline() == b'past-thirty-one-minutes\n'
        assert alive(info['pid']), 'active CLI was stopped by elapsed task time'
        client.sendall(b'spawn-child\n')
        child_pid = json.loads(stream.readline())['child']
        assert alive(child_pid)
        with f.connect_db() as db:
            db.execute('DELETE FROM account_sessions')
        assert stream.read() == b'', 'elapsed time disabled session revocation'
        for _ in range(40):
            if not alive(info['pid']) and not alive(child_pid):
                break
            time.sleep(.025)
        assert not alive(info['pid']), 'revoked long task kept its CLI alive'
        assert not alive(child_pid), 'revoked long task kept its tool alive'
    finally:
        f.finish(client, stream)
        f.join()
        worker.time = original_time
        if child_pid and alive(child_pid):
            os.kill(child_pid, signal.SIGKILL)


def alive(pid):
    try:
        return Path('/proc',str(pid),'stat').read_text().split(') ',1)[1].split()[0] != 'Z'
    except FileNotFoundError:
        return False


def cleanup(f):
    client, stream = f.open()
    child_pid = None
    try:
        assert json.loads(stream.readline()) == {'ok':True}
        json.loads(stream.readline())
        client.sendall(b'spawn-child\n')
        child_pid = json.loads(stream.readline())['child']
        assert alive(child_pid)
        client.shutdown(socket.SHUT_WR)
        assert stream.read() == b''
        for _ in range(40):
            if not alive(child_pid):
                break
            time.sleep(.025)
        assert not alive(child_pid), 'tool child survived its task connection'
    finally:
        f.finish(client, stream)
        if child_pid and alive(child_pid):
            os.kill(child_pid, signal.SIGKILL)


def host_root(f):
    assert os.geteuid() == 0, 'this additional host isolation check must run through sudo'
    target = pwd.getpwuid(ROOT.stat().st_uid)
    assert target.pw_uid != 0, 'the repository must belong to a non-root test account'
    f.config = replace(f.config, service_uid=target.pw_uid, service_gid=target.pw_gid)
    f.base.parent.chmod(0o755)
    protected = f.base.parent / 'root-only'
    protected.mkdir(mode=0o700)
    sentinel = protected / 'sentinel.txt'
    sentinel.write_text('temporary-root-sentinel')
    sentinel.chmod(0o600)
    client, stream = f.open()
    try:
        assert json.loads(stream.readline()) == {'ok':True}
        info=json.loads(stream.readline())
        assert info['uid'] == 0 and info['gid'] == target.pw_gid
        client.sendall(('root-file:'+str(sentinel)+'\n').encode())
        result=json.loads(stream.readline())
        assert result == {'original':'temporary-root-sentinel','updated':'temporary-root-sentinel|updated'}
        assert f.cwd.joinpath('probe.txt').stat().st_gid == target.pw_gid
        client.shutdown(socket.SHUT_WR)
        assert stream.read() == b''
    finally:
        f.finish(client,stream)
    member=f.data/'users'/MEMBER
    for path in (member,member/'workspace',member/'.codex',member/'state',member/'state/images'):
        path.mkdir(mode=0o700,parents=True,exist_ok=True)
        os.chown(path,target.pw_uid,target.pw_gid)
    parameters={'home':str(member),'codexHome':str(member/'.codex'),'cwd':str(member/'workspace'),'dataHome':str(f.data)}
    javascript='import {sandboxArgs} from "./codex-sandbox.mjs"; console.log(JSON.stringify(sandboxArgs(JSON.parse(process.argv[1]),"standard")));'
    arguments=json.loads(subprocess.check_output(['/usr/bin/node','--input-type=module','-e',javascript,json.dumps(parameters)],cwd=ROOT))
    def member_identity():
        os.setgroups([])
        os.setgid(target.pw_gid)
        os.setuid(target.pw_uid)
    result=subprocess.run(['/usr/bin/bwrap',*arguments,'/bin/sh','-c',
       'set -eu; test ! -r "$SENTINEL"; test ! -w "$SENTINEL"; test ! -e /run/hoshicodex-admin.sock; printf own > member-output.txt'],
       cwd=member/'workspace',env={'PATH':'/usr/bin:/bin','HOME':str(member),'CODEX_HOME':str(member/'.codex'),
       'SENTINEL':str(sentinel)},preexec_fn=member_identity,stdout=subprocess.PIPE,stderr=subprocess.PIPE,timeout=5)
    assert result.returncode == 0, 'member sandbox could not enforce the host boundary: '+result.stderr.decode()
    assert sentinel.read_text() == 'temporary-root-sentinel|updated'
    assert member.joinpath('workspace/member-output.txt').read_text() == 'own'


with tempfile.TemporaryDirectory(prefix='hoshicodex-admin-broker-') as directory:
    fixture = Fixture(Path(directory))
    try:
        globals()[sys.argv[1]](fixture)
    finally:
        fixture.join()
print('offline admin broker check passed')
