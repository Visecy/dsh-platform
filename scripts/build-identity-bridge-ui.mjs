#!/usr/bin/env node
/**
 * Build @visecy/dsh-identity-bridge browser client bundle:
 * - lib/client.js browser module-loader closure (CJS)
 */
import { build } from 'esbuild'
import { existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, '..', 'packages', 'identity-bridge')
const clientSrc = join(root, 'src/client/index.tsx')
if (!existsSync(clientSrc)) {
  console.error(`identity-bridge client UI: source missing: ${clientSrc}`)
  process.exit(1)
}
mkdirSync(join(root, 'lib'), { recursive: true })

const external = [
  'react',
  'react/jsx-runtime',
  'react-dom',
  'react-dom/client',
  'cordis',
  '@deepseek-ai/cordis',
  '@deepseek-ai/dsh-client-ui-slots',
  '@deepseek-ai/dsh-client-ui-primitives',
  '@deepseek-ai/dsh-client-ui-primitives/client',
  '@deepseek-ai/dsh-client-ui-sidebar',
  '@deepseek-ai/dsh-client-ui-sidebar/client',
]

await build({
  entryPoints: [clientSrc],
  outfile: join(root, 'lib/client.js'),
  absWorkingDir: resolve(here, '..'),
  bundle: true,
  platform: 'browser',
  format: 'cjs',
  target: 'es2022',
  external,
  jsx: 'automatic',
  define: {
    'process.env.NODE_ENV': '"production"',
  },
  banner: {
    js: 'window.__ModuleLoader__.load({ id: "@visecy/dsh-identity-bridge", factory: (require) => {\nvar module = { exports: {} }; var exports = module.exports;',
  },
  footer: {
    js: 'return module.exports; } });',
  },
  logLevel: 'warning',
})

console.log('built @visecy/dsh-identity-bridge client UI -> lib/client.js')
