#!/usr/bin/env node
import { build } from 'esbuild';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));

const workerSrc = await readFile('worker/index.js', 'utf8');

await rm('dist-worker', { recursive: true, force: true });
await mkdir('dist-worker/server', { recursive: true });
await cp('dist', 'dist-worker/client', { recursive: true });
await cp('drizzle', 'dist-worker/drizzle', { recursive: true });

// Bundle worker + opcpay@0.3.5 for Cloudflare Workers (workerd):
// - Exclude the Node-only executable CLI tail in opcpay/index.mjs
// - Replace redirect:'error' with redirect:'manual' (workerd rejects redirect:'error', and SDK's response.ok rejects 3xx)
const { outputFiles } = await build({
  stdin: {
    contents: workerSrc,
    resolveDir: fileURLToPath(new URL('../worker/', import.meta.url)),
    sourcefile: 'index.js',
  },
  bundle: true,
  platform: 'neutral',
  target: 'es2022',
  format: 'esm',
  write: false,
  treeShaking: true,
  define: { 'process.env.opcpay_api_key': 'undefined' },
  plugins: [
    {
      name: 'opcpay-worker',
      setup(b) {
        b.onLoad({ filter: /[/\\]opcpay[/\\]index\.mjs$/ }, async ({ path }) => {
          const src = await readFile(path, 'utf8');
          const boundary = src.indexOf('// Read-only executable example:');
          if (boundary < 1) throw new Error('Review opcpay entry point before bundling');
          const sdk = src.slice(0, boundary);
          if (!sdk.includes("redirect:'error'") || !sdk.includes('if(!response.ok)')) {
            throw new Error('Recheck opcpay SDK redirect handling');
          }
          return { contents: sdk.replace("redirect:'error'", "redirect:'manual'"), loader: 'js' };
        });
        b.onResolve({ filter: /^node:(fs|url|crypto)$/ }, ({ path }) => ({
          path,
          external: true,
          sideEffects: false,
        }));
      },
    },
  ],
});

const esm = outputFiles[0].text;
if (/process\.(env|argv)|from ["']node:|console\./.test(esm)) {
  throw new Error('Unexpected Node dependency leaked into Cloudflare Worker bundle');
}

await writeFile('dist-worker/server/index.js', esm);
console.log('✓ Built Cloudflare Worker bundle: dist-worker/server/index.js + dist-worker/client/');
