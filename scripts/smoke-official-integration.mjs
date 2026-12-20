#!/usr/bin/env node
/**
 * Proves the official 0.3.0 extension points used by `@visecy/dsh-identity-bridge`,
 * loading ONLY unpatched official artifacts from the target profile:
 *
 *   A. `ClientTransportHooks.ownsHost` via `webserver/index-inject` (replaces
 *      the deleted browser `isLoopback` pin);
 *   B. `ctx.connection.authentication.register(provider)` (DSH 0.3.0 native
 *      pluggable `AuthenticationProvider` seam — replaces both the deleted
 *      cookie-bypass patch AND the 0.2 launch-token redirect handoff);
 *   C. `ctx.dshAuth` principal seam over `X-Forwarded-User` / `X-Forwarded-Groups`.
 *
 * Usage:
 *   node scripts/smoke-official-integration.mjs --target <profile>/node_modules
 */
import { createRequire } from 'node:module'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { dirname, join, resolve } from 'node:path'

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}
const target = resolve(argOf('--target', process.cwd()))

const connectionClientSource = (profileRequire) => {
  const manifestPath = profileRequire.resolve('@deepseek-ai/dsh-client-connection/package.json')
  const packageRoot = dirname(manifestPath)
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
  const exported = manifest.exports?.['./client']
  const candidates = []
  if (typeof exported === 'string') candidates.push(exported)
  else if (exported !== null && typeof exported === 'object') {
    for (const condition of ['browser', 'default', 'node']) {
      if (typeof exported[condition] === 'string') candidates.push(exported[condition])
    }
  }
  candidates.push('lib/client.browser.js', 'lib/client.node.js', 'lib/client.js')
  for (const relative of candidates) {
    const path = join(packageRoot, relative)
    if (existsSync(path)) return readFileSync(path, 'utf8')
  }
  throw new Error(`no client entry found in ${packageRoot} (exports ${JSON.stringify(exported)})`)
}

const failures = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail !== '' ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const AUTHORITY = 'harness.example.test'
const work = mkdtempSync(join(target, '.dsh-official-smoke-'))
try {
  const profileRequire = createRequire(join(target, 'package.json'))
  const connectionEntry = profileRequire.resolve('@deepseek-ai/dsh-client-connection')
  const webserverEntry = profileRequire.resolve('@deepseek-ai/dsh-host-webserver')
  const connectionLib = dirname(connectionEntry)
  const connectionIndex = readFileSync(join(connectionLib, 'index.js'), 'utf8')
  const clientJs = connectionClientSource(profileRequire)
  const webserverJs = readFileSync(webserverEntry, 'utf8')

  check('fixture is unpatched (no cookie bypass)', !connectionIndex.includes('Platform patch: the OIDC gate'))
  check('fixture is unpatched (no isLoopback pin)', !clientJs.includes('isLoopback: true,'))
  check('fixture has no webserver fork extension (no registerGate)', !webserverJs.includes('registerGate'))
  check('transport hook is read by the official client', /\.__DSH_TRANSPORT__/.test(clientJs))
  check('transport hook honours ownsHost', /transport\?\.ownsHost\s*===\s*true/.test(clientJs))

  const { Context } = await import(profileRequire.resolve('@deepseek-ai/cordis'))
  const { WebServer } = await import(webserverEntry)
  const connection = await import(connectionEntry)
  const frontendStatic = await import(profileRequire.resolve('@deepseek-ai/dsh-host-frontend-static'))
  const identityBridge = await import(profileRequire.resolve('@visecy/dsh-identity-bridge'))

  const distIndex = join(work, 'index.html')
  writeFileSync(distIndex, '<!doctype html><html><head></head><body><div id="root"></div></body></html>')

  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const server = ctx.webServer
  await ctx.plugin(connection, { trustedHosts: [AUTHORITY] })
  await ctx.plugin(frontendStatic, { distIndex })
  await ctx.plugin(identityBridge, {})

  const observedPeers = []
  server.register({
    kind: 'exact',
    path: '/peer-probe',
    handler: (_req, res, peer) => {
      observedPeers.push(peer)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ kind: peer?.principal?.kind ?? null }))
    },
  })

  const deadline = Date.now() + 10_000
  while (server.port === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  if (server.port === undefined) throw new Error('official webserver did not start listening')

  const get = (path, headers = {}) => new Promise((res, rej) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.port, path, method: 'GET', headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (c) => { body += c })
      response.on('end', () => res({ status: response.statusCode ?? 0, headers: response.headers, body }))
    })
    req.on('error', rej)
    req.end()
  })

  // ── A. transport hook ─────────────────────────────────────────────────────
  const rows = server.collectIndexInjections({ kind: 'owner' })
  const transportRow = rows.find((row) => row.name === '__DSH_TRANSPORT__')
  check('identity-bridge publishes the transport hook as an index-inject global',
    transportRow?.kind === 'global' && transportRow?.value?.ownsHost === true,
    `row=${JSON.stringify(transportRow)}`)

  // ── B. native 0.3.0 AuthenticationProvider seam ───────────────────────────
  check('official connection exposes ctx.connection.authentication.register',
    typeof ctx.connection.authentication?.register === 'function')

  const anonApi = await get('/api/anything', { host: AUTHORITY })
  check('unauthenticated /api is rejected 401', anonApi.status === 401, `status=${anonApi.status}`)

  const alice1 = await get('/peer-probe', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
  const alice2 = await get('/peer-probe', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
  const bob = await get('/peer-probe', { host: AUTHORITY, 'x-forwarded-user': 'bob' })
  check('authenticated requests reach protected routes with owner peer',
    alice1.status === 200 && alice2.status === 200 && bob.status === 200
    && observedPeers.length === 3 && observedPeers.every((p) => p?.principal?.kind === 'owner'),
    `statuses=${[alice1.status, alice2.status, bob.status].join(',')}`)
  check('same user reuses the exact same Peer instance across requests',
    observedPeers[0] === observedPeers[1])
  check('distinct users receive distinct Peer instances',
    observedPeers[0] !== observedPeers[2])

  const foreign = await get('/api/anything', { host: 'evil.example.test', 'x-forwarded-user': 'alice' })
  check('Host/Origin fence rejects foreign Host (403)', foreign.status === 403, `status=${foreign.status}`)

  const rendered = await get('/', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
  check('index served directly (200) without cookie handoff',
    rendered.status === 200 && rendered.headers['set-cookie'] === undefined,
    `status=${rendered.status}`)
  const transportAt = rendered.body.indexOf('__DSH_TRANSPORT__')
  const readyAt = rendered.body.indexOf('__DSH_BOOT_READY__')
  check('transport global lands before the boot-readiness tail',
    transportAt !== -1 && readyAt !== -1 && transportAt < readyAt)

  check('the booted webserver has no registerGate seat (no fork needed)',
    typeof server.registerGate !== 'function')

  check('identity-bridge provides ctx.dshAuth over the sidecar headers',
    ctx.dshAuth.currentUser({ headers: { 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'devs' } })?.id === 'alice')
} finally {
  rmSync(work, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\nOFFICIAL-INTEGRATION SMOKE FAILED: ${failures.join(', ')}`)
  process.exit(1)
}
console.log('\nOFFICIAL-INTEGRATION SMOKE OK: native 0.3.0 AuthenticationProvider + transport hook verified')
process.exit(0)
