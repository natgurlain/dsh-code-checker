import { defineConfig } from 'tsdown'

export default defineConfig({
  // The plugin, and the process it starts to hold a project's TypeScript.
  entry: ['lib/types/index.js', 'lib/types/ts-worker.js'],
  outDir: 'lib',
  format: ['esm'],
  platform: 'node',
  target: 'es2024',
  fixedExtension: false,
  dts: false,
  clean: false,
})
