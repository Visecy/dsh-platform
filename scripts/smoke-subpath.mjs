#!/usr/bin/env node
/**
 * Local end-to-end proof for subpath publishing (`https://host/<prefix>/`)
 * AND multi-instance-per-host subpath coexistence under DSH 0.3.0 native
 * header authentication (no DSH browser cookies!).
 *
 * Booted pieces (unpatched official artifacts from the target profile):
 *   official WebServer + official Connection + official frontend-static +
 *   @visecy/dsh-identity-bridge (native AuthenticationProvider).
 *
 * The proxy mimics the deploy chart's prefix-stripping contract:
 *   /            → 301 <prefix>/
 *   <prefix>     → 301 <prefix>/
 *   <prefix>/…   → strip the prefix, forward to the app (query, Host, headers kept)
 *   anything else→ 404
 *
 * Usage:
 *   node scripts/smoke-subpath.mjs --target <profile>/node_modules [--prefix /dsh]
 */
import { createRequire } from 'node:module'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { request as httpRequest, createServer as createHttpServer } from 'node:http'
import { join, resolve } from 'node:path'

const argOf = (name, fallback) => {
  const i = process.argv.indexOf(name)
  return i === -1 ? fallback : process.argv[i + 1]
}
const target = resolve(argOf('--target', process.cwd()))
const keep = process.argv.includes('--keep')
const rawPrefix = argOf('--prefix', '/dsh')
const prefix = `/${rawPrefix.split('/').filter(Boolean).join('/')}`
if (prefix === '/') throw new Error('smoke-subpath: --prefix must be a non-empty path such as /dsh')

const AUTHORITY = 'public.example.test'
const FOREIGN_AUTHORITY = 'evil.example.test'
const PREFIX_B = `${prefix}-second`

const failures = []
const check = (label, ok, detail = '') => {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${label}${!ok && detail !== '' ? ` — ${detail}` : ''}`)
  if (!ok) failures.push(label)
}

const profileRequire = createRequire(join(target, 'package.json'))
const connectionEntry = profileRequire.resolve('@deepseek-ai/dsh-client-connection')
const webserverEntry = profileRequire.resolve('@deepseek-ai/dsh-host-webserver')

const work = mkdtempSync(join(target, '.dsh-subpath-smoke-'))
const distDir = join(work, 'dist')
mkdirSync(join(distDir, 'assets'), { recursive: true })
const INDEX_HTML = '<!doctype html><html><head><title>dsh</title>'
  + '<link rel="manifest" href="./manifest.webmanifest">'
  + '</head><body><div id="root"></div>'
  + '<script type="module" src="./assets/app.js"></script></body></html>'
writeFileSync(join(distDir, 'index.html'), INDEX_HTML)
writeFileSync(join(distDir, 'manifest.webmanifest'), '{"start_url":"./","scope":"./"}')
writeFileSync(join(distDir, 'assets', 'app.js'), 'console.log("subpath smoke")\n')
const distIndex = join(distDir, 'index.html')

const closers = []
const closeAll = async () => {
  for (const close of closers.splice(0).reverse()) {
    try { await close() } catch { /* best effort */ }
  }
}

/** Multi-prefix reverse proxy mimicking two DSH instances behind one host. */
const startMultiPrefixProxy = async (mounts) => {
  const proxy = createHttpServer((req, res) => {
    const incoming = new URL(req.url ?? '/', 'http://proxy.invalid')
    const pathname = incoming.pathname
    if (pathname === '/' || pathname === mounts[0].prefix) {
      res.writeHead(301, { location: `${mounts[0].prefix}/`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    const matched = mounts.find((m) => pathname === m.prefix || pathname.startsWith(`${m.prefix}/`))
    if (matched === undefined) {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not part of this deployment')
      return
    }
    if (pathname === matched.prefix) {
      res.writeHead(301, { location: `${matched.prefix}/`, 'cache-control': 'no-store' })
      res.end()
      return
    }
    const forwardedPath = (pathname.slice(matched.prefix.length) || '/') + incoming.search
    const upstream = httpRequest({
      host: '127.0.0.1',
      port: matched.port,
      method: req.method,
      path: forwardedPath,
      headers: { ...req.headers, host: req.headers.host ?? AUTHORITY },
    }, (upstreamRes) => {
      res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers)
      upstreamRes.pipe(res)
    })
    upstream.on('error', (error) => {
      res.writeHead(502, { 'content-type': 'text/plain' })
      res.end(`proxy upstream failed: ${String(error)}`)
    })
    req.pipe(upstream)
  })
  await new Promise((resolvePromise) => proxy.listen(0, '127.0.0.1', resolvePromise))
  const port = proxy.address().port
  closers.push(() => new Promise((resolvePromise) => proxy.close(resolvePromise)))
  return port
}

const request = (proxyPort, path, { method = 'GET', headers = {} } = {}) =>
  new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: '127.0.0.1',
      port: proxyPort,
      path,
      method,
      headers: { host: AUTHORITY, ...headers },
    }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => resolvePromise({ status: response.statusCode ?? 0, headers: response.headers, body }))
    })
    req.on('error', rejectPromise)
    req.end()
  })

const bootInstance = async (instanceLabel) => {
  const { Context } = await import(profileRequire.resolve('@deepseek-ai/cordis'))
  const { WebServer } = await import(webserverEntry)
  const connection = await import(connectionEntry)
  const frontendStatic = await import(profileRequire.resolve('@deepseek-ai/dsh-host-frontend-static'))
  const identityBridge = await import(profileRequire.resolve('@visecy/dsh-identity-bridge'))

  const ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  const server = ctx.webServer
  await ctx.plugin(connection, { trustedHosts: [AUTHORITY] })
  await ctx.plugin(frontendStatic, { distIndex })
  await ctx.plugin(identityBridge, {})
  server.register({
    kind: 'exact',
    path: '/instance',
    handler: (req, res) => {
      const user = ctx.dshAuth.currentUser(req)
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ instance: instanceLabel, user: user?.id ?? null }))
    },
  })
  const deadline = Date.now() + 10_000
  while (server.port === undefined && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20))
  if (server.port === undefined) throw new Error(`official webserver (${instanceLabel}) did not start listening`)
  closers.push(() => ctx.fiber.dispose())
  return { ctx, port: server.port }
}

try {
  const appA = await bootInstance('alpha')
  const appB = await bootInstance('beta')
  const proxyPort = await startMultiPrefixProxy([
    { prefix, port: appA.port },
    { prefix: PREFIX_B, port: appB.port },
  ])

  const authHeaders = { 'x-forwarded-user': 'alice', 'x-forwarded-groups': 'devs' }

  // ── 1. fail-closed without sidecar header ─────────────────────────────────
  const anon = await request(proxyPort, `${prefix}/`)
  check('1. GET <prefix>/ without X-Forwarded-User is refused 401', anon.status === 401, `status=${anon.status}`)

  // ── 2. authenticated index under prefix (no cookie, no redirect) ──────────
  const index = await request(proxyPort, `${prefix}/`, { headers: authHeaders })
  const transportAt = index.body.indexOf('globalThis["__DSH_TRANSPORT__"] = {"ownsHost":true}')
  const readyAt = index.body.indexOf('__DSH_BOOT_READY__')
  check('2a. authenticated GET <prefix>/ renders index directly (200)', index.status === 200, `status=${index.status}`)
  check('2b. no Set-Cookie minted (eliminates Path=/ cross-instance cookie conflict)',
    index.headers['set-cookie'] === undefined, `set-cookie=${String(index.headers['set-cookie'])}`)
  check('2c. transport hook rendered before boot-ready tail',
    transportAt > -1 && readyAt > -1 && transportAt < readyAt, `transport@${transportAt} ready@${readyAt}`)

  // ── 3./4. document-relative assets resolve under the prefix ───────────────
  const asset = await request(proxyPort, `${prefix}/assets/app.js`, { headers: authHeaders })
  check('3. ./assets/app.js resolves under the prefix (200 javascript)',
    asset.status === 200 && String(asset.headers['content-type'] ?? '').includes('javascript'),
    `status=${asset.status} type=${String(asset.headers['content-type'])}`)
  const manifest = await request(proxyPort, `${prefix}/manifest.webmanifest`, { headers: authHeaders })
  check('4. ./manifest.webmanifest resolves under the prefix (200)',
    manifest.status === 200, `status=${manifest.status}`)

  // ── 5./6. API fence under prefix ──────────────────────────────────────────
  const apiAnon = await request(proxyPort, `${prefix}/api/smoke`)
  check('5. <prefix>/api/… without X-Forwarded-User is refused 401', apiAnon.status === 401, `status=${apiAnon.status}`)
  const apiAuthed = await request(proxyPort, `${prefix}/api/smoke`, { headers: authHeaders })
  check('6. <prefix>/api/… with X-Forwarded-User passes auth fence (404)', apiAuthed.status === 404, `status=${apiAuthed.status}`)

  // ── 7./8. canonical trailing-slash redirects ──────────────────────────────
  const bare = await request(proxyPort, prefix)
  check('7. bare <prefix> 301s to <prefix>/', bare.status === 301 && bare.headers.location === `${prefix}/`,
    `status=${bare.status} location=${String(bare.headers.location)}`)
  const root = await request(proxyPort, '/')
  check('8. / 301s to <prefix>/', root.status === 301 && root.headers.location === `${prefix}/`,
    `status=${root.status} location=${String(root.headers.location)}`)

  // ── 9. NEGATIVE: foreign Host rejected 403 ────────────────────────────────
  const foreign = await request(proxyPort, `${prefix}/`, { headers: { ...authHeaders, host: FOREIGN_AUTHORITY } })
  check('9. NEGATIVE: foreign Host is rejected 403 even with X-Forwarded-User',
    foreign.status === 403, `status=${foreign.status}`)

  // ── 10. Multi-instance coexistence on the same Host (unlocked in 0.3.0) ───
  const resA = await request(proxyPort, `${prefix}/instance`, { headers: authHeaders })
  const resB = await request(proxyPort, `${PREFIX_B}/instance`, { headers: authHeaders })
  check('10. two DSH instances coexist under <prefix>/ and <prefix>-second/ on the same Host',
    resA.status === 200 && resA.body === '{"instance":"alpha","user":"alice"}'
    && resB.status === 200 && resB.body === '{"instance":"beta","user":"alice"}',
    `A=(${resA.status} ${resA.body}) B=(${resB.status} ${resB.body})`)
} catch (error) {
  failures.push(`uncaught: ${String(error)}`)
  console.error('FAIL uncaught:', error)
} finally {
  await closeAll()
  if (!keep) rmSync(work, { recursive: true, force: true })
}

if (failures.length > 0) {
  console.error(`SUBPATH SMOKE FAILED (${failures.length} failure(s))`)
  process.exitCode = 1
} else {
  console.log(`SUBPATH SMOKE OK: prefix ${prefix} (and multi-prefix ${PREFIX_B}) verified end to end`)
}
