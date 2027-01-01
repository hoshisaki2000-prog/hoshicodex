"""Exercise the unchanged v0.3.0 installer offline, including real OpenSSL verification."""
import hashlib
import importlib.util
import json
import os
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
import zipfile
from pathlib import Path
from types import SimpleNamespace


ROOT = Path(__file__).resolve().parents[2]
PASSWORD = "offline-upgrade-password-123"
spec = importlib.util.spec_from_file_location("old_updater", Path(__file__).with_name("update-v0.3.0.py"))
updater = importlib.util.module_from_spec(spec)
spec.loader.exec_module(updater)


def openssl(*args):
    subprocess.run(["/usr/bin/openssl", *map(str, args)], check=True,
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)


def fixture(directory):
    base = directory / "base"
    base.mkdir()
    old = base / "release-aaaaaaaa"
    old.mkdir()
    current = json.loads((ROOT / "package.json").read_text())
    assert current["hoshicodexUpdate"] == 1
    old_manifest = dict(current, version="0.3.0")
    (old / "package.json").write_text(json.dumps(old_manifest))
    for name in ["deploy", "node", "node_modules"]:
        (old / name).mkdir()
        (old / name / "legacy-marker").write_text("retained runtime")
    (old / "deploy" / "codex-run").write_text("legacy version-check runner")
    (base / "current").symlink_to(old)
    archive = directory / "hoshicodex.zip"
    with zipfile.ZipFile(archive, "w", zipfile.ZIP_DEFLATED) as package:
        for source in ROOT.glob("*.mjs"):
            package.write(source, "hoshicodex/" + source.name)
        package.write(ROOT / "package.json", "hoshicodex/package.json")
        for name, body in {"index.html": "<!doctype html><title>Offline update test</title>",
                           "app.js": "/* offline fixture */", "style.css": "/* offline fixture */"}.items():
            package.writestr("hoshicodex/dist/" + name, body)
        # Old extract() must ignore deployment changes and retain the old copy.
        package.writestr("hoshicodex/deploy/codex-run", "must not replace the installed runner")
    private_key = directory / "fixture-only-private-key.pem"
    openssl("genpkey", "-algorithm", "ED25519", "-out", private_key)
    openssl("pkey", "-in", private_key, "-pubout", "-out", base / "release.pub")
    signature = directory / "hoshicodex.zip.sig"
    openssl("pkeyutl", "-sign", "-rawin", "-inkey", private_key, "-in", archive, "-out", signature)
    payloads = {"hoshicodex.zip": archive.read_bytes(), "hoshicodex.zip.sig": signature.read_bytes()}
    assert len(payloads["hoshicodex.zip.sig"]) == 64

    def fetch(url, limit):
        if url == f"https://api.github.com/repos/{updater.REPOSITORY}/releases/latest":
            data = json.dumps({"tag_name": "v" + current["version"], "draft": False, "prerelease": False,
                               "assets": [{"name": name, "state": "uploaded", "size": len(body),
                                           "digest": "sha256:" + hashlib.sha256(body).hexdigest()}
                                          for name, body in payloads.items()]}).encode()
        else:
            expected = f"https://github.com/{updater.REPOSITORY}/releases/download/v{current['version']}/"
            assert url.startswith(expected), "updater attempted an unexpected download"
            data = payloads[url.removeprefix(expected)]
        assert len(data) <= limit
        return data

    updater.fetch = fetch
    return base, old, old_manifest, current["version"], payloads


def credentials(directory):
    home = directory / "data"
    (home / "state").mkdir(parents=True)
    conf = directory / "credentials"
    conf.mkdir()
    salt = os.urandom(24)
    saved_hash = salt.hex() + ":" + hashlib.scrypt(PASSWORD.encode(), salt=salt, n=16384, r=8, p=1, dklen=32).hex()
    (conf / "provider-master").write_bytes(os.urandom(32))
    (conf / "password-hash").write_text(saved_hash)
    with sqlite3.connect(home / "state" / "panel.sqlite") as db:
        db.executescript("CREATE TABLE sessions(digest TEXT PRIMARY KEY,expires INTEGER NOT NULL);"
                         "CREATE TABLE preferences(name TEXT PRIMARY KEY,value TEXT NOT NULL);")
        db.execute("INSERT INTO preferences VALUES ('password-hash',?)", (saved_hash,))
    return home, conf, saved_hash


def start_and_check(app, home, conf, node, expected):
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    origin = f"https://127.0.0.1:{port}"
    env = {key: value for key, value in os.environ.items()
           if not key.startswith("PANEL_") and key not in {"CODEX_BIN", "CODEX_HOME", "NODE_ENV"}}
    env.update(HOME=str(home), NODE_ENV="production", CREDENTIALS_DIRECTORY=str(conf),
               PANEL_ORIGIN=origin, PANEL_PORT=str(port), CODEX_BIN=str(app / "deploy" / "codex-run"))
    assert "PANEL_MULTI_USER_SANDBOX" not in env
    assert not (conf / "setup-token").exists()
    process = subprocess.Popen([node, "server.mjs"], cwd=app, env=env,
                               stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    try:
        endpoint = f"http://127.0.0.1:{port}"
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline:
            assert process.poll() is None, "upgraded production server exited"
            try:
                with opener.open(endpoint + "/api/me", timeout=1) as response:
                    info = json.load(response)
                break
            except (OSError, urllib.error.URLError):
                time.sleep(0.05)
        else:
            raise AssertionError("upgraded production server failed health check")
        assert info["version"] == expected and info["authenticated"] is False
        assert info["setupRequired"] is False
        request = urllib.request.Request(endpoint + "/api/login", method="POST",
                    headers={"Origin": origin, "Content-Type": "application/json"},
                    data=json.dumps({"username": "admin", "password": PASSWORD}).encode())
        with opener.open(request, timeout=3) as response:
            login = json.load(response)
        assert login["authenticated"] and login["user"]["role"] == "admin"
    finally:
        process.terminate()
        try:
            process.wait(timeout=3)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait(timeout=2)


def signature_check(directory):
    base, old, current, target, payloads = fixture(directory)
    stage = directory / "valid"
    stage.mkdir()
    updater.download(base, target, stage)
    originals = dict(payloads)
    for name in ["hoshicodex.zip.sig", "hoshicodex.zip"]:
        payloads.clear()
        payloads.update(originals)
        data = bytearray(payloads[name])
        data[len(data) // 2] ^= 1
        payloads[name] = bytes(data)
        stage = directory / ("tampered-" + name)
        stage.mkdir()
        try:
            updater.download(base, target, stage)
        except updater.UpdateError as error:
            assert "签名验证失败" in str(error)
        else:
            raise AssertionError("tampered release unexpectedly passed signature verification")
        assert (base / "current").resolve() == old


def install_check(directory, node, rollback):
    base, old, current, target, payloads = fixture(directory)
    home, conf, saved_hash = credentials(directory)
    args = SimpleNamespace(base=base, service="hoshicodex.service", port=18151)
    calls = []

    def restart(service, port, expected):
        calls.append(expected)
        app = (base / "current").resolve()
        assert service == args.service and port == args.port
        if expected == target:
            assert app != old
            assert (app / "codex-sandbox.mjs").read_bytes() == (ROOT / "codex-sandbox.mjs").read_bytes()
            assert (app / "deploy" / "codex-run").read_text() == "legacy version-check runner"
            for name in ["deploy", "node", "node_modules"]:
                assert (app / name / "legacy-marker").read_text() == "retained runtime"
            start_and_check(app, home, conf, node, expected)
            if rollback:
                raise updater.UpdateError("simulated failed post-migration health check")
        else:
            assert rollback and expected == "0.3.0" and app == old
            with sqlite3.connect(home / "state" / "panel.sqlite") as db:
                assert [row[1] for row in db.execute("PRAGMA table_info(sessions)")] == ["digest", "expires"]
                assert db.execute("SELECT value FROM preferences WHERE name='password-hash'").fetchone()[0] == saved_hash
                db.execute("INSERT INTO sessions VALUES (?, ?)", ("rollback-cookie", 9999999999999))

    updater.restart = restart
    stage = directory / "stage"
    stage.mkdir()
    if rollback:
        try:
            updater.install(args, stage, target, old, current)
        except updater.UpdateError as error:
            assert "已回退到原版本" in str(error)
        else:
            raise AssertionError("unhealthy upgrade did not roll back")
        assert calls == [target, "0.3.0"]
        assert (base / "current").resolve() == old
        assert list(base.glob("release-*")) == [old]
    else:
        updater.install(args, stage, target, old, current)
        assert calls == [target]
        assert (base / "current").resolve() != old
        assert (base / "previous").resolve() == old


if __name__ == "__main__":
    scenario, node = sys.argv[1:]
    with tempfile.TemporaryDirectory(prefix="hoshicodex-old-updater-") as temporary:
        directory = Path(temporary)
        if scenario == "signature":
            signature_check(directory)
        else:
            assert scenario in {"install", "rollback"}
            install_check(directory, node, scenario == "rollback")
    print("offline updater check passed: " + scenario)
