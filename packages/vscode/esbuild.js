'use strict';
const esbuild = require('esbuild');
const path = require('path');

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const common = {
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node18',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

const builds = [
  {
    ...common,
    entryPoints: [path.join(__dirname, 'src/extension.ts')],
    outfile: path.join(__dirname, 'dist/extension.js'),
    external: ['vscode'],
  },
  {
    ...common,
    entryPoints: [path.join(__dirname, '../../server/mcp-server.ts')],
    outfile: path.join(__dirname, 'dist/mcp.js'),
  },
  {
    ...common,
    entryPoints: [path.join(__dirname, 'src/reference.ts')],
    outfile: path.join(__dirname, 'dist/reference.js'),
  },
];

Promise.all(builds.map((options) => (watch ? esbuild.context(options).then((ctx) => ctx.watch()) : esbuild.build(options))))
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
