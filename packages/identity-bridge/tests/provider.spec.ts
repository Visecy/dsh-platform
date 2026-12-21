/**
 * End-to-end tests for the native 0.3.0 AuthenticationProvider in identity-bridge.
 * Boots real WebServer + Connection + frontend-static + identity-bridge with NO
 * authentication-token plugin and NO DSH cookies.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import * as connection from '@deepseek-ai/dsh-client-connection'
import * as frontendStatic from '@deepseek-ai/dsh-host-frontend-static'
import * as identityBridge from '../src/index.ts'

const AUTHORITY = 'harness.example.test'
const FOREIGN_AUTHORITY = 'evil.example.test'
const HTML = '<!doctype html><html><head><title>dsh-030</title></head><body><div id="root"></div></body></html>'

interface HttpRes {
  status: number
  headers: IncomingHttpHeaders
  body: string
}

let tmpDir: string
let ctx: Context
let port: number

const get = (path: string, headers: Record<string, string> = {}): Promise<HttpRes> =>
  new Promise((resolve, reject) => {
    const req = httpRequest({ host: '127.0.0.1', port, path, method: 'GET', headers }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (c: string) => { body += c })
      res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }))
    })
    req.on('error', reject)
    req.end()
  })

beforeAll(async () => {
  tmpDir = await mkdtemp(join(process.cwd(), '.tmp-identity-bridge-'))
  const distIndex = join(tmpDir, 'index.html')
  await writeFile(distIndex, HTML)
  await writeFile(join(tmpDir, 'asset.js'), 'console.log("ok")\n')

  ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(connection, { trustedHosts: [AUTHORITY] })
  await ctx.plugin(frontendStatic, { distIndex })
  await ctx.plugin(identityBridge)

  ctx.webServer.register({
    kind: 'exact',
    path: '/whoami',
    handler: (req, res, peer) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({
        user: ctx.dshAuth.currentUser(req) ?? null,
        peerId: peer?.id ?? null,
        principalKind: peer?.principal.kind ?? null,
      }))
    },
  })

  const deadline = Date.now() + 10_000
  while (ctx.webServer.port === undefined && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 20))
  }
  if (ctx.webServer.port === undefined) throw new Error('webserver did not start')
  port = ctx.webServer.port
})

afterAll(async () => {
  await ctx.fiber.dispose()
  await rm(tmpDir, { recursive: true, force: true })
})

describe('identity-bridge native AuthenticationProvider', () => {
  it('refuses / and /api without X-Forwarded-User (401) and never mints DSH cookies', async () => {
    const root = await get('/', { host: AUTHORITY })
    expect(root.status).toBe(401)
    expect(root.headers['set-cookie']).toBeUndefined()

    const api = await get('/api/anything', { host: AUTHORITY })
    expect(api.status).toBe(401)
  })

  it('serves / directly (200) with __DSH_TRANSPORT__ and __DSH_OIDC_USER__ when X-Forwarded-User is present', async () => {
    const root = await get('/', {
      host: AUTHORITY,
      'x-forwarded-user': 'alice',
      'x-forwarded-email': 'alice@example.com',
      'x-forwarded-preferred-username': 'Alice',
      'x-forwarded-groups': 'admins',
    })
    expect(root.status).toBe(200)
    expect(root.headers['set-cookie']).toBeUndefined()
    expect(root.body).toContain('globalThis["__DSH_TRANSPORT__"] = {"ownsHost":true}')
    expect(root.body).toContain('globalThis["__DSH_OIDC_USER__"] = ')
    expect(root.body).toContain('"id":"alice"')
    expect(root.body).toContain('"email":"alice@example.com"')
    expect(root.body).toContain('"preferredUsername":"Alice"')
    expect(root.body).toContain('"signOutUrl":"/oauth2/sign_out"')
  })

  it('keeps static assets anonymous while enforcing the Host fence', async () => {
    const asset = await get('/asset.js', { host: AUTHORITY })
    expect(asset.status).toBe(200)

    const foreign = await get('/', { host: FOREIGN_AUTHORITY, 'x-forwarded-user': 'alice' })
    expect(foreign.status).toBe(403)
  })

  it('admits /api and custom WebServer routes, reusing one owner Peer per user id', async () => {
    const api = await get('/api/nonexistent', { host: AUTHORITY, 'x-forwarded-user': 'alice' })
    expect(api.status).toBe(404)

    const who1 = await get('/whoami', {
      host: AUTHORITY,
      'x-forwarded-user': 'alice',
      'x-forwarded-groups': 'admins,devs',
    })
    const who2 = await get('/whoami', {
      host: AUTHORITY,
      'x-forwarded-user': 'alice',
    })
    const whoBob = await get('/whoami', {
      host: AUTHORITY,
      'x-forwarded-user': 'bob',
    })

    expect(who1.status).toBe(200)
    const p1 = JSON.parse(who1.body) as { user: { id: string; groups: string[] }; peerId: string; principalKind: string }
    const p2 = JSON.parse(who2.body) as { peerId: string }
    const pBob = JSON.parse(whoBob.body) as { peerId: string }
    expect(p1.user).toEqual({ id: 'alice', groups: ['admins', 'devs'] })
    expect(p1.principalKind).toBe('owner')
    expect(p1.peerId).toBe(p2.peerId)
    expect(pBob.peerId).not.toBe(p1.peerId)
  })

  it('rejects client-controllable X-Auth-Request-* header configuration at load time', async () => {
    const bad = new Context()
    await bad.plugin(WebServer, { host: '127.0.0.1', port: 0 })
    await bad.plugin(connection, { trustedHosts: [AUTHORITY] })
    await expect(bad.plugin(identityBridge, { userHeader: 'X-Auth-Request-User' })).rejects.toThrow(/client-controllable/)
    await bad.fiber.dispose()
  })

  it('supports Fetch Headers instances in currentUser', () => {
    const headers = new Headers({
      'X-Forwarded-User': 'carol',
      'X-Forwarded-Groups': 'eng, ops',
    })
    expect(identityBridge.currentUser({ headers })).toEqual({ id: 'carol', groups: ['eng', 'ops'] })
  })
})
