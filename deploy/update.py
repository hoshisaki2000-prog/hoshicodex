"""Install a signed HoshiCodex release from one systemd socket request."""
import argparse
import fcntl
import hashlib
import json
import os
import re
import secrets
import shutil
import signal
import socket
import stat
import subprocess
import tempfile
import time
import urllib.request
import zipfile
from http.client import HTTPConnection, HTTPException
from pathlib import Path
from urllib.parse import urlsplit


REPOSITORY = "hoshisaki2000-prog/hoshicodex"
VERSION = re.compile(r"(?:0|[1-9][0-9]{0,7})(?:\.(?:0|[1-9][0-9]{0,7})){2}")
ARCHIVE = "hoshicodex.zip"
MAX_BYTES = 16 * 1024 * 1024


class UpdateError(Exception):
    """A message safe to display in the settings page."""


def version(value):
    if not isinstance(value, str) or not VERSION.fullmatch(value):
        raise UpdateError("版本号无效。")
    return tuple(map(int, value.split(".")))


def progress(base, target, status, message):
    data = dict(status=status, target=target, message=message, updatedAt=int(time.time() * 1000))
    with tempfile.NamedTemporaryFile(dir=base, mode="w", delete=False) as out:
        json.dump(data, out)
        out.flush()
        os.fchmod(out.fileno(), 0o644)
    os.replace(out.name, base / "update-status.json")


class ReleaseRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        parsed = urlsplit(newurl)
        if parsed.scheme != "https" or parsed.netloc not in {
            "release-assets.githubusercontent.com", "objects.githubusercontent.com",
        }:
            raise UpdateError("GitHub 下载地址无效。")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def fetch(url, limit):
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), ReleaseRedirect())
    req = urllib.request.Request(url, headers={"User-Agent": "HoshiCodex-Updater"})
    try:
        with opener.open(req, timeout=15) as response:
            data = response.read(limit + 1)
    except (OSError, HTTPException) as error:
        raise UpdateError("无法下载 GitHub 发布信息或安装包，请稍后重试。") from error
    if len(data) > limit:
        raise UpdateError("发布文件超过大小限制。")
    return data


def download(base, target, tmp):
    tag = "v" + target
    release = json.loads(fetch(f"https://api.github.com/repos/{REPOSITORY}/releases/latest", 1048576))
    if release["tag_name"] != tag or release["draft"] or release["prerelease"]:
        raise UpdateError("最新正式版本已变化，请重新检查更新。")
    assets = {asset["name"]: asset for asset in release["assets"]}
    progress(base, target, "installing", "正在下载发布包和签名")
    for name, limit in [(ARCHIVE, MAX_BYTES), (ARCHIVE + ".sig", 64)]:
        asset = assets.get(name)
        if not asset or asset["state"] != "uploaded" or not 0 < asset["size"] <= limit:
            raise UpdateError("发布包或签名缺失，请重新检查更新。")
        data = fetch(f"https://github.com/{REPOSITORY}/releases/download/{tag}/{name}", limit)
        if len(data) != asset["size"] or asset.get("digest") != "sha256:" + hashlib.sha256(data).hexdigest():
            raise UpdateError("下载文件校验失败，请重试。")
        (tmp / name).write_bytes(data)
    progress(base, target, "installing", "正在验证发布签名")
    result = subprocess.run([
        "/usr/bin/openssl", "pkeyutl", "-verify", "-rawin", "-pubin", "-inkey", base / "release.pub",
        "-in", tmp / ARCHIVE, "-sigfile", tmp / (ARCHIVE + ".sig"),
    ], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10)
    if result.returncode:
        raise UpdateError("发布签名验证失败，已取消安装。")


def extract(archive, app, target, current):
    # Copy only application files. The updater, unit files and runtime stay local.
    with zipfile.ZipFile(archive) as package:
        entries = package.infolist()
        if len(entries) > 1024 or sum(item.file_size for item in entries) > 4 * MAX_BYTES:
            raise UpdateError("发布包展开后超出大小限制。")
        for item in entries:
            if item.is_dir():
                continue
            name = item.filename.removeprefix("hoshicodex/")
            if not name.startswith("dist/") and not re.fullmatch(r"package\.json|[\w-]+\.mjs", name):
                continue
            kind = stat.S_IFMT(item.external_attr >> 16)
            if (item.filename != "hoshicodex/" + name or kind not in (0, stat.S_IFREG)
                    or not re.fullmatch(r"(?:[\w-]+/)*[\w-][\w.-]*", name)):
                raise UpdateError("发布包包含无效路径或文件类型。")
            path = app / name
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("xb") as file:
                file.write(package.read(item))
    required = ("server.mjs", "package.json", "dist/index.html", "dist/app.js", "dist/style.css")
    if not all((app / name).is_file() for name in required):
        raise UpdateError("发布包缺少必要文件。")
    manifest = json.loads((app / "package.json").read_bytes())
    if manifest["name"] != "hoshicodex" or manifest["version"] != target:
        raise UpdateError("发布包与所选版本不匹配。")
    if (manifest.get("hoshicodexUpdate") != 1
            or manifest["dependencies"]["@openai/codex"] != current["dependencies"]["@openai/codex"]):
        raise UpdateError("此版本需要更新运行环境，请按 GitHub 发布说明手动升级。")


def release_path(base, name):
    link = base / name
    if link.is_symlink():
        path = link.readlink()
        if (path.parent == base and re.fullmatch(r"release-[A-Za-z0-9]{8}", path.name)
                and not path.is_symlink() and path.is_dir() and path.stat().st_uid == 0):
            return path
    return None


def switch(tmp, link, path):
    pending = tmp / "link"
    pending.symlink_to(path)
    os.replace(pending, link)


def restart(service, port, expected):
    subprocess.run(["/usr/bin/systemctl", "restart", service], check=True, timeout=35,
                   stdout=subprocess.DEVNULL)
    deadline = time.monotonic() + 10
    while time.monotonic() < deadline:
        connection = HTTPConnection("127.0.0.1", port, timeout=1)
        try:
            connection.request("GET", "/api/me")
            response = connection.getresponse()
            info = json.loads(response.read(4096))
            if response.status == 200 and info.get("authenticated") is False and info.get("version") == expected:
                return
        except (OSError, HTTPException, ValueError):
            pass
        finally:
            connection.close()
        time.sleep(0.5)
    raise UpdateError("服务健康检查超时。")


def install(args, tmp, target, old, current):
    base = args.base
    signal.alarm(80)
    try:
        download(base, target, tmp)
    finally:
        signal.alarm(0)
    progress(base, target, "installing", "正在准备新版应用")
    app = tmp / "app"
    app.mkdir()
    extract(tmp / ARCHIVE, app, target, current)
    for name in ("deploy", "Caddyfile", "node", "node_modules"):
        if (old / name).exists():
            subprocess.run(["/usr/bin/cp", "-al", "--", old / name, app / name], check=True,
                           timeout=15, stdout=subprocess.DEVNULL)

    previous = release_path(base, "previous")
    new = base / ("release-" + secrets.token_hex(4))
    progress(base, target, "installing", "正在切换版本并重启面板")
    app.rename(new)
    switch(tmp, base / "current", new)
    try:
        restart(args.service, args.port, target)
        switch(tmp, base / "previous", old)
    except Exception as error:
        switch(tmp, base / "current", old)
        try:
            restart(args.service, args.port, current["version"])
        except Exception as rollback:
            raise UpdateError("已恢复原版程序，服务启动异常，请检查系统日志。") from rollback
        shutil.rmtree(new, ignore_errors=True)
        raise UpdateError("新版启动失败，已回退到原版本。") from error
    if previous and previous not in (old, new):
        shutil.rmtree(previous, ignore_errors=True)


def timeout(signum, frame):
    raise UpdateError("下载超时，请稍后重试。")


def serve(args, client):
    base = args.base
    client.settimeout(4)
    with client.makefile("rb") as stream:
        request = stream.readline(40)
    try:
        if not request.endswith(b"\n"):
            raise UpdateError("版本号无效。")
        target = request[:-1].decode("ascii")
        requested = version(target)
    except (UnicodeError, UpdateError):
        client.sendall(b"ERROR\n")
        return
    with (base / ".install.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            client.sendall(b"BUSY\n")
            return
        old = release_path(base, "current")
        try:
            if not old:
                raise UpdateError("当前版本目录无效。")
            current = json.loads((old / "package.json").read_bytes())
            if requested <= version(current["version"]):
                raise UpdateError("此版本已安装。")
            progress(base, target, "installing", "正在核对 GitHub 正式版本")
        except (OSError, ValueError, KeyError, UpdateError):
            client.sendall(b"ERROR\n")
            return

        # Acknowledge once. The panel and its socket may disappear during restart.
        try:
            client.sendall(b"OK\n")
            with tempfile.TemporaryDirectory(dir=base) as directory:
                install(args, Path(directory), target, old, current)
        except UpdateError as error:
            progress(base, target, "failed", str(error))
        except Exception:
            progress(base, target, "failed", "更新失败，请检查发布包、磁盘空间和服务日志。")
            raise
        else:
            progress(base, target, "success", "已成功安装新版本。")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--base", required=True, type=Path)
    parser.add_argument("--service", required=True)
    parser.add_argument("--port", required=True, type=int)
    args = parser.parse_args()
    if (args.base not in (Path("/opt/hoshicodex"), Path("/opt/codex-web"))
            or args.service != args.base.name + ".service" or not 1 <= args.port <= 65535):
        parser.error("invalid service configuration")
    os.umask(0o022)
    signal.signal(signal.SIGALRM, timeout)
    with socket.socket(fileno=0) as client:
        serve(args, client)
