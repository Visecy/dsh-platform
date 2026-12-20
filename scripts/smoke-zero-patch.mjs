#!/usr/bin/env node
/**
 * ZERO-PATCH end-to-end smoke (DSH 0.3.0 native AuthenticationProvider).
 *
 * Boots ONLY unpatched official artifacts from the target profile:
 *   - @deepseek-ai/dsh-host-webserver       (official webserver, unpatched)
 *   - @deepseek-ai/dsh-client-connection    (official Connection + Authentication seam, unpatched)
 *   - @deepseek-ai/dsh-host-frontend-static (official index/static fallback)
 *   - @visecy/dsh-identity-bridge           (native 0.3.0 AuthenticationProvider)
 *
 * Notice `@deepseek-ai/dsh-host-authentication-token` is NOT mounted: no launch
 * token, no DSH cookie, and no 302/303 redirect handoff are involved.
 *
 * Asserted behaviours:
 *   1. `__DSH_TRANSPORT__` is injected as `{ ownsHost: true }` via `webserver/index-inject`;
 *   2. `GET /` without `X-Forwarded-User` is rejected 401 (fail-closed);
 *   3. `GET /` with `X-Forwarded-User` answers 200 directly (no redirect, no
 *      `Set-Cookie`) and renders `__DSH_TRANSPORT__` BEFORE `__DSH_BOOT_READY__`;
 *   4. `/api/anything` without `X-Forwarded-User` is 401; with `X-Forwarded-User`
 *      passes the official auth fence and reaches the router (404);
 *   5. `ctx.dshAuth.currentUser` resolves `X-Forwarded-User` / `X-Forwarded-Groups`
 *      both directly and on a live authenticated route;
 *   6. defence in depth: a foreign Host is rejected 403 even with `X-Forwarded-User`.
 *
 * Usage:
 *   node scripts/smoke-zero-patch.mjs --target <profile>/node_modules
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
const keep = process.argv.includes('--keep')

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
const FOREIGN_AUTHORITY = 'evil.example.test'

const work = mkdtempSync(join(target, '.dsh-zero-patch-smoke-'))
try {
  const profileRequire = createRequire(join(target, 'package.json'))
  const connectionEntry = profileRequire.resolve('@deepseek-ai/dsh-client-connection')
  const webserverEntry = profileRequire.resolve('@deepseek-ai/dsh-host-webserver')
  const connectionLib = dirname(connectionEntry)
  const connectionIndex = readFileSync(join(connectionLib, 'index.js'), 'utf8')
  const connectionClient = connectionClientSource(profileRequire)
  const webserverSource = readFileSync(webserverEntry, 'utf8')

  check('[string guard] official connection has no cookie-layer bypass (deleted patch P2)',
    !connectionIndex.includes('Platform patch: the OIDC gate'),
    'found deleted cookie-bypass marker in lib/index.js')
  check('[string guard] official connection has no isLoopback pin (deleted patch P1)',
    !connectionClient.includes('isLoopback: true,'),
    'found deleted isLoopback pin in official client entry')
  check('[string guard] official webserver carries no registerGate fork extension',
    !webserverSource.includes('registerGate'),
    `found registerGate in ${webserverEntry}`)
  check('[string guard] official client still reads the transport hook the plugin publishes',
    /\.__DSH_TRANSPORT__/.test(connectionClient) && /transport\?\.ownsHost\s*===\s*true/.test(connectionClient))

  const { Context } = await import(profileRequire.resolve('@deepseek-ai/cordis'))
  const { WebServer } = await import(webserverEntry)
  const connection = await import(connectionEntry)
  const frontendStatic = await import(profileRequire.resolve('@deepseek-ai/dsh-host-frontend-static'))
  const identityBridge = await import(profileRequire.resolve('@visecy/dsh-identity-bridge'))

  const distIndex = join(work, 'index.html')
  writeFileSync(distIndex, '<!doctype html><html><head><title>dsh</title></head><body><div id="root"></div></body></html>')

  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const server = ctx.webServer
  await ctx.plugin(connection, { trustedHosts: [AUTHORITY] })
  await ctx.plugin(frontendStatic, { distIndex })
  await ctx.plugin(identityBridge, {})

  server.register({
    kind: 'prefix',
    path: '/whoami',
    handler: (req, res, peer) => {
      const user = ctx.dshAuth.currentUser(req)
      res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
      res.end(JSON.stringify({ user: user ?? null, peerKind: peer?.principal?.kind ?? null }))
    },
  })

  const deadline = Date.now() + 10_000
  while (server.port === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  if (server.port === undefined) throw new Error('official webserver did not start listening')

  const get = (path, headers = {}) => new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({ host: '127.0.0.1', port: server.port, path, method: 'GET', headers }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, headers: response.headers, body }))
    })
    req.on('error', rejectPromise)
    req.end()
  })

  // ── 1. transport hook ─────────────────────────────────────────────────────
  const rows = server.collectIndexInjections({ kind: 'owner' })
  const transportRow = rows.find((row) => row.name === '__DSH_TRANSPORT__')
  check('1a. __DSH_TRANSPORT__ is injected through webserver/index-inject',
    transportRow !== undefined,
    `rows: ${rows.map((row) => row.name).join(', ') || '(none)'}`)
  check('1b. the injected transport hook says ownsHost === true',
    transportRow?.value?.ownsHost === true,
    `value=${JSON.stringify(transportRow?.value)}`)

  // ── 2. fail-closed without sidecar header ─────────────────────────────────
  const anonIndex = await get('/', { host: AUTHORITY })
  check('2. GET / without X-Forwarded-User is refused 401', anonIndex.status === 401, `status=${anonIndex.status}`)

  // ── 3. direct authenticated index (no cookie, no redirect) ────────────────
  const authedIndex = await get('/', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
  check('3a. GET / with X-Forwarded-User renders index directly (200)', authedIndex.status === 200, `status=${authedIndex.status}`)
  check('3b. native header auth mints no Set-Cookie header', authedIndex.headers['set-cookie'] === undefined,
    `set-cookie=${String(authedIndex.headers['set-cookie'])}`)
  const transportAt = authedIndex.body.indexOf('globalThis["__DSH_TRANSPORT__"] = {"ownsHost":true}')
  const readyAt = authedIndex.body.indexOf('__DSH_BOOT_READY__')
  check('3c. the transport global is rendered into the served HTML', transportAt > -1)
  check('3d. the transport global lands before the boot-readiness tail',
    transportAt > -1 && readyAt > -1 && transportAt < readyAt,
    `transport@${transportAt} ready@${readyAt}`)

  // ── 4. /api auth gate ─────────────────────────────────────────────────────
  const apiAnonymous = await get('/api/anything', { host: AUTHORITY })
  check('4a. /api without X-Forwarded-User is refused 401', apiAnonymous.status === 401, `status=${apiAnonymous.status}`)
  const apiAuthed = await get('/api/anything', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
  check('4b. /api with X-Forwarded-User passes the official fence (404, not 401)',
    apiAuthed.status === 404,
    `status=${apiAuthed.status}`)

  // ── 5. identity seam over sidecar headers ─────────────────────────────────
  const user = ctx.dshAuth.currentUser({ headers: { 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'dsh-admins, devs' } })
  check('5a. ctx.dshAuth.currentUser reads x-forwarded-user / x-forwarded-groups',
    user?.id === 'alice' && JSON.stringify(user?.groups) === JSON.stringify(['dsh-admins', 'devs']),
    `principal=${JSON.stringify(user)}`)
  check('5b. ctx.dshAuth.currentUser reports no principal without the user header',
    ctx.dshAuth.currentUser({ headers: { 'x-forwarded-groups': 'devs' } }) === undefined)
  const whoamiAnon = await get('/whoami', { host: AUTHORITY })
  check('5c. authenticated /whoami route rejects missing user header (401)', whoamiAnon.status === 401, `status=${whoamiAnon.status}`)
  const whoami = await get('/whoami', { host: AUTHORITY, 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'dsh-admins,devs' })
  check('5d. authenticated /whoami route receives owner peer and principal',
    whoami.status === 200 && whoami.body === '{"user":{"id":"alice","groups":["dsh-admins","devs"]},"peerKind":"owner"}',
    `status=${whoami.status} body=${whoami.body}`)

  // ── 6. Host fence defence in depth ────────────────────────────────────────
  const foreign = await get('/', { host: FOREIGN_AUTHORITY, 'x-forwarded-user': 'alice' })
  check('6. a foreign Host is rejected 403 even with X-Forwarded-User',
    foreign.status === 403,
    `status=${foreign.status}`)
} finally {
  if (keep) console.log(`kept fixture dir: ${work}`)
  else rmSync(work, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`\nZERO-PATCH SMOKE FAILED (${failures.length}): ${failures.join('; ')}`)
  process.exit(1)
}
console.log('\nZERO-PATCH SMOKE OK: unpatched 0.3.0 official composition serves native header auth')
process.exit(0)
