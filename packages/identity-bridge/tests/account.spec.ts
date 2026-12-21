/**
 * Tests for the OIDC user index injection and client display helpers.
 */
import { describe, expect, it } from 'vitest'
import { currentUser, resolveSignOutUrl } from '../src/index.ts'
import {
  OIDC_USER_GLOBAL,
  displayNameOf,
  initialsOf,
  readOidcUser,
  secondaryLineOf,
} from '../src/client/model.ts'

describe('identity-bridge OIDC profile headers & sign-out URL', () => {
  it('parses optional email and preferredUsername alongside id and groups', () => {
    const user = currentUser({
      headers: {
        'x-forwarded-user': 'u-123',
        'x-forwarded-groups': 'admins, dev',
        'x-forwarded-email': 'alice@example.com',
        'x-forwarded-preferred-username': 'Alice Zhang',
      },
    })
    expect(user).toEqual({
      id: 'u-123',
      groups: ['admins', 'dev'],
      email: 'alice@example.com',
      preferredUsername: 'Alice Zhang',
    })
  })

  it('derives signOutUrl for root, subpath, and explicit overrides', () => {
    expect(resolveSignOutUrl(undefined, undefined)).toBe('/oauth2/sign_out')
    expect(resolveSignOutUrl('https://dsh.example.com', undefined)).toBe('/oauth2/sign_out')
    expect(resolveSignOutUrl('https://dsh.example.com/', undefined)).toBe('/oauth2/sign_out')
    expect(resolveSignOutUrl('https://dsh.example.com/dsh', undefined)).toBe(
      '/dsh/oauth2/sign_out?rd=%2Fdsh%2F',
    )
    expect(resolveSignOutUrl('https://dsh.example.com/dsh/', undefined)).toBe(
      '/dsh/oauth2/sign_out?rd=%2Fdsh%2F',
    )
    expect(resolveSignOutUrl('https://dsh.example.com/dsh', '/custom/logout')).toBe(
      '/custom/logout',
    )
  })
})

describe('identity-bridge client account model', () => {
  it('reads and formats the injected __DSH_OIDC_USER__ global', () => {
    const user = readOidcUser({
      [OIDC_USER_GLOBAL]: {
        id: 'admin@test.local',
        email: 'admin@test.local',
        preferredUsername: 'Admin',
        groups: ['admins', ''],
        signOutUrl: '/oauth2/sign_out',
      },
    })
    expect(user).toEqual({
      id: 'admin@test.local',
      email: 'admin@test.local',
      preferredUsername: 'Admin',
      groups: ['admins'],
      signOutUrl: '/oauth2/sign_out',
    })
    expect(displayNameOf(user!)).toBe('Admin')
    expect(secondaryLineOf(user!)).toBe('admin@test.local')
    expect(initialsOf(user!)).toBe('A')
  })

  it('falls back cleanly when only id/email are present', () => {
    const user = readOidcUser({
      [OIDC_USER_GLOBAL]: {
        id: 'admin@test.local',
        email: 'admin@test.local',
        groups: [],
        signOutUrl: '/oauth2/sign_out',
      },
    })
    expect(displayNameOf(user!)).toBe('admin@test.local')
    expect(secondaryLineOf(user!)).toBeUndefined()
    expect(initialsOf(user!)).toBe('A')
  })

  it('returns undefined when global is absent or malformed', () => {
    expect(readOidcUser({})).toBeUndefined()
    expect(readOidcUser({ [OIDC_USER_GLOBAL]: null })).toBeUndefined()
    expect(readOidcUser({ [OIDC_USER_GLOBAL]: { id: '' } })).toBeUndefined()
  })
})
