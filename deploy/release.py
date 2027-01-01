"""Build the archive and original-key signature required by the web updater."""
import argparse
import hashlib
import json
import subprocess
import zipfile
from pathlib import Path


def run(*args, **kwargs):
    return subprocess.run(args, check=True, **kwargs)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--signing-key', required=True, type=Path,
                        help='existing Ed25519 private key matching deploy/release.pub')
    parser.add_argument('--out', required=True, type=Path)
    args = parser.parse_args()
    root = Path(__file__).resolve().parent.parent
    public = root / 'deploy/release.pub'
    # Refuse another key before writing an artifact; never replace the trust key.
    derived = subprocess.check_output(['openssl', 'pkey', '-in', str(args.signing_key), '-pubout'],
                                      stderr=subprocess.DEVNULL)
    if derived.strip() != public.read_bytes().strip():
        parser.error('signing key does not match the existing release public key')
    if not (root / 'dist/index.html').is_file():
        parser.error('run npm run build first')
    manifest = json.loads((root / 'package.json').read_bytes())
    if manifest.get('hoshicodexUpdate') != 1:
        parser.error('archive is not compatible with the v0.3.0 updater')
    files = {root / name for name in subprocess.check_output(
        ['git', 'ls-files', '-z'], cwd=root).decode().split('\0') if name}
    files.update(path for path in (root / 'dist').rglob('*') if path.is_file())
    key = args.signing_key.resolve()
    for path in files:
        rel = path.relative_to(root)
        if (path.is_symlink() or path.resolve() == key
                or any(part in {'.git', 'node_modules', '.codex', 'credentials', 'state', 'workspace'} for part in rel.parts)
                or path.suffix in {'.pem', '.key', '.db', '.sqlite', '.log'} or path.name.startswith('.env')):
            parser.error('archive contains an unexpected file')
    args.out.mkdir(parents=True, exist_ok=True)
    archive = args.out / 'hoshicodex.zip'
    with zipfile.ZipFile(archive, 'w', zipfile.ZIP_DEFLATED, compresslevel=9) as package:
        for path in sorted(files):
            package.write(path, 'hoshicodex/' + path.relative_to(root).as_posix())
    if archive.stat().st_size > 16 * 1024 * 1024:
        parser.error('archive exceeds the updater size limit')
    signature = args.out / 'hoshicodex.zip.sig'
    run('openssl', 'pkeyutl', '-sign', '-rawin', '-inkey', str(args.signing_key),
        '-in', str(archive), '-out', str(signature))
    run('openssl', 'pkeyutl', '-verify', '-rawin', '-pubin', '-inkey', str(public),
        '-in', str(archive), '-sigfile', str(signature), stdout=subprocess.DEVNULL)
    if signature.stat().st_size != 64:
        parser.error('release signature is invalid')
    checksum = ''.join(hashlib.sha256(path.read_bytes()).hexdigest() + '  ' + path.name + '\n'
                       for path in [archive, signature])
    (args.out / 'SHA256SUMS').write_text(checksum)
    print('Prepared signed release v' + manifest['version'] + ' in ' + str(args.out))


if __name__ == '__main__':
    main()
