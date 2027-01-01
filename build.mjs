import { build } from 'esbuild';
import { mkdir, copyFile, readFile, writeFile } from 'node:fs/promises';

await mkdir('dist', { recursive: true });
const {version} = JSON.parse(await readFile('package.json','utf8'));
const html = await readFile('index.html','utf8');
await writeFile('dist/index.html',html.replaceAll('__VERSION__',version));
for (const name of ['icon.svg', 'app.webmanifest', 'codex-180.png', 'codex-192.png', 'codex-512.png']) {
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
