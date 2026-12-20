/**
 * Transport hook tests: `__DSH_TRANSPORT__ = { ownsHost: true }` lands in the
 * rendered index head before `__DSH_BOOT_READY__`, using DSH 0.3.0's
 * Peer-scoped `collectIndexInjections(peer)` and `renderIndex(html, peer)`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { WebServer } from '@deepseek-ai/dsh-host-webserver'
import * as connection from '@deepseek-ai/dsh-client-connection'
import * as identityBridge from '../src/index.ts'

const HTML = '<!doctype html><html><head><title>dsh</title></head><body><div id="root"></div></body></html>'

let ctx: Context

beforeAll(async () => {
  ctx = new Context()
  await ctx.plugin(WebServer, { host: '127.0.0.1', port: 0 })
  await ctx.plugin(connection, { trustedHosts: ['harness.example.test'] })
  await ctx.plugin(identityBridge)
})

afterAll(async () => {
  await ctx.fiber.dispose()
})

describe('identity-bridge transport hook', () => {
  it('publishes __DSH_TRANSPORT__ through webserver/index-inject', () => {
    const rows = ctx.webServer.collectIndexInjections(ctx.connection.browserPeer)
    expect(rows).toContainEqual({ kind: 'global', name: '__DSH_TRANSPORT__', value: { ownsHost: true } })
  })

  it('renders the transport hook into the index head before __DSH_BOOT_READY__', () => {
    const html = ctx.webServer.renderIndex(HTML, ctx.connection.browserPeer)
    const transportAt = html.indexOf('globalThis["__DSH_TRANSPORT__"] = {"ownsHost":true}')
    const readyAt = html.indexOf('__DSH_BOOT_READY__')
    expect(transportAt).toBeGreaterThan(-1)
    expect(readyAt).toBeGreaterThan(-1)
    expect(transportAt).toBeLessThan(readyAt)
  })
})
