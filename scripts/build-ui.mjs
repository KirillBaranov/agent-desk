import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const outDir = resolve(rootDir, 'dist');

await mkdir(outDir, { recursive: true });

async function buildBundle(opts) {
  const jsResult = await esbuild.build({
    entryPoints: [resolve(rootDir, opts.entry)],
    bundle: true,
    format: 'esm',
    platform: 'browser',
    target: ['es2022'],
    minify: true,
    write: false,
    logLevel: 'info',
  });
  const safeJs = jsResult.outputFiles[0].text.replace(/<\/script/gi, '<\\/script');
  let html = await readFile(resolve(rootDir, opts.template), 'utf8');
  if (opts.css && opts.cssToken) {
    const css = await readFile(resolve(rootDir, opts.css), 'utf8');
    html = html.replace(opts.cssToken, () => css);
  }
  html = html.replace(opts.jsToken, () => safeJs);
  const outPath = resolve(outDir, opts.outFile);
  await writeFile(outPath, html, 'utf8');
  console.log(`Built ${outPath} (${(Buffer.byteLength(html, 'utf8') / 1024).toFixed(1)} KiB)`);
}

await buildBundle({
  entry: 'src/ui/main.ts',
  template: 'src/ui/index.html',
  css: 'src/ui/styles.css',
  cssToken: '/*__AGENT_DESK_CSS__*/',
  jsToken: '/*__AGENT_DESK_JS__*/',
  outFile: 'observer.html',
});

await buildBundle({
  entry: 'src/ui/card.ts',
  template: 'src/ui/card.html',
  jsToken: '/*__AGENT_DESK_CARD_JS__*/',
  outFile: 'card.html',
});

for (const bin of ['cli/index.js', 'mcp/index.js', 'daemon/index.js']) {
  await chmod(resolve(outDir, bin), 0o755).catch(() => {});
}
