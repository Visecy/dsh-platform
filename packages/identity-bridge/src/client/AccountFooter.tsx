import { useCallback, useMemo, useState } from 'react'
import { Menu, Tooltip, type MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives'
import {
  displayNameOf,
  initialsOf,
  readOidcUser,
  secondaryLineOf,
  type OidcUserInfo,
} from './model.ts'

const STYLE_ID = 'dsh-oidc-account-styles'

/** Inject lightweight styles aligned with DSH sidebar footer design tokens. */
export function injectAccountStyles(): void {
  if (typeof document === 'undefined' || document.getElementById(STYLE_ID) !== null) return
  const style = document.createElement('style')
  style.id = STYLE_ID
  style.textContent = `
.dsh-oidc-account-root {
  width: 100%;
  min-width: 0;
  display: flex;
}
.dsh-oidc-account-root[data-collapsed="true"] {
  width: auto;
  justify-content: center;
}
.dsh-oidc-account-anchor {
  width: 100%;
  min-width: 0;
  display: flex;
}
.dsh-oidc-account-root[data-collapsed="true"] .dsh-oidc-account-anchor {
  width: auto;
}
.dsh-oidc-account-trigger {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  min-width: 0;
  height: 36px;
  padding: 5px calc(var(--dsh-sidebar-row-padding, 12px) - var(--dsh-sidebar-paint-inset, 4px));
  box-sizing: border-box;
  border: none;
  border-inline: var(--dsh-sidebar-paint-inset, 4px) solid transparent;
  border-radius: var(--dsw-radius-md, 8px);
  background: transparent;
  background-clip: padding-box;
  color: var(--dsw-alias-label-primary, inherit);
  font: inherit;
  font-size: 13px;
  line-height: 20px;
  text-align: left;
  cursor: pointer;
}
.dsh-oidc-account-trigger[data-collapsed="true"] {
  width: 36px;
  height: 36px;
  padding: 0;
  border-inline: 0;
  justify-content: center;
  background-clip: border-box;
}
@media (hover: hover) {
  .dsh-oidc-account-trigger:hover {
    background-color: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
  }
}
.dsh-oidc-account-trigger[aria-expanded="true"] {
  background-color: var(--dsw-alias-interactive-bg-hover, rgba(127, 127, 127, 0.12));
}
.dsh-oidc-account-trigger:focus-visible {
  outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4d6bfe));
  outline-offset: -2px;
}
.dsh-oidc-account-avatar {
  flex: none;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  line-height: 1;
  background-color: var(--dsw-alias-brand-primary, #4d6bfe);
  color: var(--dsw-alias-label-primary-foreground, #ffffff);
  user-select: none;
}
.dsh-oidc-account-label {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dsh-oidc-account-menu[role="menu"] {
  min-width: 200px;
  max-width: 280px;
}
`
  document.head.appendChild(style)
}

export interface AccountFooterProps {
  /** Provided by `sidebar.footer.action`: true when expanded, false in rail mode. */
  wide: boolean
}

function buildMenuItems(user: OidcUserInfo): readonly MenuEntry[] {
  const items: MenuEntry[] = [
    { type: 'label', id: 'oidc-primary', text: displayNameOf(user) },
  ]
  const secondary = secondaryLineOf(user)
  if (secondary !== undefined) {
    items.push({ type: 'label', id: 'oidc-secondary', text: secondary })
  }
  if (user.groups.length > 0) {
    items.push({ type: 'label', id: 'oidc-groups', text: `用户组：${user.groups.join(', ')}` })
  }
  items.push(
    { type: 'separator', id: 'oidc-sep' },
    { id: 'signout', label: '退出登录', danger: true },
  )
  return items
}

export function AccountFooter({ wide }: AccountFooterProps) {
  const user = useMemo(() => readOidcUser(), [])
  const [open, setOpen] = useState(false)

  const handleClose = useCallback(() => {
    setOpen(false)
  }, [])

  const handleSelect = useCallback((id: string) => {
    setOpen(false)
    if (id === 'signout' && user !== undefined) {
      window.location.assign(user.signOutUrl)
    }
  }, [user])

  if (user === undefined) return null

  const label = displayNameOf(user)
  const initials = initialsOf(user)
  const items = buildMenuItems(user)

  const button = (
    <button
      type="button"
      className="dsh-oidc-account-trigger"
      data-collapsed={!wide}
      aria-label={label}
      aria-haspopup="menu"
      aria-expanded={open}
      onClick={() => setOpen((prev) => !prev)}
    >
      <span className="dsh-oidc-account-avatar" aria-hidden="true">{initials}</span>
      {wide && <span className="dsh-oidc-account-label">{label}</span>}
    </button>
  )

  const anchor = wide
    ? button
    : (
        <Tooltip label={label} side="right" portal disabled={open}>
          {button}
        </Tooltip>
      )

  return (
    <div className="dsh-oidc-account-root" data-collapsed={!wide}>
      <Menu
        open={open}
        anchor={anchor}
        items={items}
        side="top"
        align="start"
        portal
        className="dsh-oidc-account-anchor"
        listClassName="dsh-oidc-account-menu"
        onSelect={handleSelect}
        onClose={handleClose}
      />
    </div>
  )
}
