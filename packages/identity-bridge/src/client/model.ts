/**
 * Pure presentation helpers for the sidebar OIDC account entry.
 * Kept React-free so display formatting and global parsing stay unit-testable
 * in plain Node without jsdom.
 */

/** Browser-injected OIDC principal published by the host half via `webserver/index-inject`. */
export interface OidcUserInfo {
  id: string
  groups: string[]
  email?: string
  preferredUsername?: string
  signOutUrl: string
}

/** Global key written into `index.html` by `@visecy/dsh-identity-bridge`. */
export const OIDC_USER_GLOBAL = '__DSH_OIDC_USER__'

/**
 * Safely parse the injected OIDC user object from a global record.
 * Returns `undefined` when not running behind the OIDC sidecar.
 */
export function readOidcUser(source: Record<string, unknown> = globalThis as Record<string, unknown>): OidcUserInfo | undefined {
  const raw = source[OIDC_USER_GLOBAL]
  if (typeof raw !== 'object' || raw === null) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.id !== 'string' || rec.id.trim() === '') return undefined
  const groups = Array.isArray(rec.groups)
    ? rec.groups.filter((g): g is string => typeof g === 'string' && g.trim() !== '')
    : []
  const user: OidcUserInfo = {
    id: rec.id.trim(),
    groups,
    signOutUrl: typeof rec.signOutUrl === 'string' && rec.signOutUrl.trim() !== ''
      ? rec.signOutUrl.trim()
      : '/oauth2/sign_out',
  }
  if (typeof rec.email === 'string' && rec.email.trim() !== '') user.email = rec.email.trim()
  if (typeof rec.preferredUsername === 'string' && rec.preferredUsername.trim() !== '') {
    user.preferredUsername = rec.preferredUsername.trim()
  }
  return user
}

/** Primary display label: preferredUsername -> email -> id. */
export function displayNameOf(user: OidcUserInfo): string {
  return user.preferredUsername ?? user.email ?? user.id
}

/** Secondary identity detail (shown in menu header when it adds information). */
export function secondaryLineOf(user: OidcUserInfo): string | undefined {
  const primary = displayNameOf(user)
  if (user.email !== undefined && user.email !== primary) return user.email
  if (user.id !== primary) return user.id
  return undefined
}

/** Single-character avatar glyph derived from the display name. */
export function initialsOf(user: OidcUserInfo): string {
  const name = displayNameOf(user).trim()
  if (name === '') return '?'
  const first = Array.from(name)[0] ?? '?'
  return first.toUpperCase()
}
