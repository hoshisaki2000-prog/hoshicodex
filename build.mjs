import { build } from 'esbuild';
import { mkdir, copyFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
for (const name of ['index.html', 'icon.svg', 'app.webmanifest', 'codex-180.png', 'codex-192.png', 'codex-512.png']) {
  await copyFile(name, 'dist/' + name);
}
await build({
  entryPoints: { app:'app.js', style:'shell.css' },
  bundle: true,
  minify: true,
  outdir: 'dist',
  loader: { '.woff2': 'file' },
  target: ['safari16', 'chrome110'],
  format: 'esm',
});
