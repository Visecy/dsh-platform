/**
 * @visecy/dsh-identity-bridge — browser half: renders the logged-in OIDC
 * account row and sign-out menu in DSH's `sidebar.footer.action` slot.
 */
import { AccountFooter, injectAccountStyles } from './AccountFooter.tsx'

export const inject = ['slots']

interface ClientContext {
  slots: {
    inject(slot: string, register: () => unknown): unknown
    register(options: Record<string, unknown>, component?: unknown): unknown
  }
}

export function apply(ctx: ClientContext): void {
  injectAccountStyles()
  ctx.slots.inject('sidebar.footer.action', () => ctx.slots.register({
    name: 'sidebar.footer.action',
    id: 'oidc-account',
    order: 10,
  }, AccountFooter))
}
