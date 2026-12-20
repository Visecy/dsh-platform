/**
 * @visecy/dsh-identity-bridge — native DSH 0.3.0 header AuthenticationProvider
 * and identity seam for reverse-proxy SSO deployments (e.g. oauth2-proxy sidecar).
 *
 * Responsibilities:
 * 1. **Native AuthenticationProvider.** Registers with
 *    `ctx.connection.authentication` to authenticate HTTP and WebSocket requests
 *    directly from the sidecar's verified `X-Forwarded-User` header, issuing and
 *    reusing an owner `PeerScope` per user id. Replaces the legacy launch-token
 *    cookie handoff completely — official `@deepseek-ai/dsh-host-frontend-static`
 *    serves `/` and static assets directly without any route hijacking or
 *    `Path=/` DSH cookies.
 * 2. **Transport hook.** Publishes `globalThis.__DSH_TRANSPORT__ = { ownsHost: true }`
 *    through `webserver/index-inject` so remote browsers behind a reverse proxy
 *    treat the control plane as their owned Host.
 * 3. **Principal exposure (`ctx.dshAuth`).** Exposes the verified `{ id, groups }`
 *    parsed from the upstream headers (`X-Forwarded-User` / `X-Forwarded-Groups`).
 *
 * TRUST REQUIREMENT: these headers are trustworthy ONLY when the authenticating
 * proxy is the sole path to this process (loopback bind `--host 127.0.0.1`,
 * no Service/Ingress pointing to the app port, NetworkPolicy fencing).
 * `X-Auth-Request-*` is explicitly rejected at load time because oauth2-proxy
 * never strips client-supplied `X-Auth-Request-*` headers on upstream requests.
 *
 * @module @visecy/dsh-identity-bridge
 */
import type { IncomingHttpHeaders } from 'node:http'
import type { Context } from '@deepseek-ai/cordis'
import type { ConnectionTrustRequest, PeerScope } from '@deepseek-ai/dsh-client-connection'
import type { IndexInjection } from '@deepseek-ai/dsh-host-webserver'

/** Stable Cordis plugin name. */
export const name = '@visecy/dsh-identity-bridge'

/** Services required by the transport hook and authentication provider. */
export const inject = ['webServer', 'connection', 'connection.authentication']

/** Plugin config. */
export interface Config {
  /**
   * Request header carrying the proxy-verified user id.
   * Defaults to `x-forwarded-user` (oauth2-proxy `--pass-user-headers`).
   */
  userHeader?: string
  /**
   * Request header carrying the comma-separated group list.
   * Defaults to `x-forwarded-groups`.
   */
  groupsHeader?: string
}

/** The `globalThis` property the official browser client reads at boot. */
const TRANSPORT_GLOBAL = '__DSH_TRANSPORT__'

/** Which request headers carry the proxy-verified principal. */
export interface HeaderNames {
  /** Header carrying the authenticated user id (lowercase). */
  user: string
  /** Header carrying the comma-separated group list (lowercase). */
  groups: string
}

/** Upstream-facing identity headers oauth2-proxy injects on proxied requests. */
const DEFAULT_HEADERS: HeaderNames = { user: 'x-forwarded-user', groups: 'x-forwarded-groups' }

/** Header bag accepted by both Node `IncomingMessage` and Fetch `Request`. */
export type HeaderBag = Headers | IncomingHttpHeaders | Readonly<Record<string, string | readonly string[] | undefined>>

/** The authenticated principal one request carries. */
export interface DshAuthUser {
  /** Stable user id the sidecar vouched for. */
  id: string
  /** Groups the sidecar reported; empty when the header is absent. */
  groups: string[]
}

/** Read-only identity seam over the sidecar's request headers. */
export interface DshAuth {
  /**
   * The principal this request was authenticated as.
   * @param req - any request-shaped object carrying the sidecar's headers.
   * @returns the principal, or `undefined` when no user header is present.
   */
  currentUser(req: { headers: HeaderBag }): DshAuthUser | undefined
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    /** Identity seam provided by this plugin. */
    dshAuth: DshAuth
  }
}

/**
 * Reject a configured principal header that belongs to the client-controllable
 * `X-Auth-Request-*` family.
 */
function assertTrustworthyHeader(headerName: string, which: string): void {
  if (/^x-auth-request-/i.test(headerName)) {
    throw new Error(
      `identity-bridge: ${which} "${headerName}" is client-controllable in this topology ` +
        `(oauth2-proxy only puts X-Auth-Request-* on the browser response; it never strips a ` +
        `client-supplied one). Use the upstream pair instead: x-forwarded-user / x-forwarded-groups.`,
    )
  }
}

/**
 * Read one header value from either a Fetch `Headers` instance or a Node header map.
 */
function headerValue(headers: HeaderBag, headerName: string): string | undefined {
  if (headers instanceof Headers) {
    return headers.get(headerName) ?? undefined
  }
  const lower = headerName.toLowerCase()
  const raw = headers[lower] ?? headers[headerName]
  if (raw === undefined) return undefined
  return Array.isArray(raw) ? raw.join(',') : (raw as string)
}

/**
 * Parse the sidecar's identity headers.
 * @param req - any request-shaped object carrying headers.
 * @param headers - configured header names; defaults to `x-forwarded-user` / `x-forwarded-groups`.
 * @returns the principal, or `undefined` when no user header is present.
 */
export function currentUser(
  req: { headers: HeaderBag },
  headers: HeaderNames = DEFAULT_HEADERS,
): DshAuthUser | undefined {
  const id = headerValue(req.headers, headers.user)?.trim()
  if (id === undefined || id === '') return undefined
  const groups = (headerValue(req.headers, headers.groups) ?? '')
    .split(',')
    .map((group) => group.trim())
    .filter((group) => group !== '')
  return { id, groups }
}

/**
 * Register the native header `AuthenticationProvider`, publish the browser
 * transport hook, and expose `ctx.dshAuth`.
 * @param ctx - plugin context carrying `webServer`, `connection`, and `connection.authentication`.
 * @param config - optional header-name overrides.
 */
export function apply(ctx: Context, config: Config = {}): void {
  const headers: HeaderNames = {
    user: (config?.userHeader ?? DEFAULT_HEADERS.user).toLowerCase(),
    groups: (config?.groupsHeader ?? DEFAULT_HEADERS.groups).toLowerCase(),
  }
  assertTrustworthyHeader(headers.user, 'userHeader')
  assertTrustworthyHeader(headers.groups, 'groupsHeader')

  const peers = new Map<string, PeerScope>()
  let active = true

  const peerFor = (userId: string): PeerScope | undefined => {
    if (!active) return undefined
    const existing = peers.get(userId)
    if (existing !== undefined && !existing.signal.aborted) return existing
    const peer = ctx.connection.createPeer({
      principal: { kind: 'owner' },
      interactions: 'answer',
    })
    peers.set(userId, peer)
    peer.signal.addEventListener('abort', () => {
      if (peers.get(userId) === peer) peers.delete(userId)
    }, { once: true })
    return peer
  }

  ctx.effect(() => async () => {
    active = false
    const live = [...peers.values()]
    peers.clear()
    await Promise.all(live.map((peer) => peer.dispose().catch(() => undefined)))
  }, 'dsh-identity-bridge: peers')

  ctx.connection.authentication.register({
    authenticate(request: ConnectionTrustRequest): PeerScope | undefined {
      const user = currentUser(request, headers)
      if (user === undefined) return undefined
      return peerFor(user.id)
    },
  })

  ctx.on('webserver/index-inject', (table: IndexInjection[], _peer: PeerScope) => {
    table.push({ kind: 'global', name: TRANSPORT_GLOBAL, value: { ownsHost: true } })
  })

  ctx.provide('dshAuth', {
    currentUser: (req) => currentUser(req, headers),
  })
}
