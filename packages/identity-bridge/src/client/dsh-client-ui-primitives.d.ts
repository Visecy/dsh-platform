/**
 * The slice of `@deepseek-ai/dsh-client-ui-primitives@0.3.0-rc.4` consumed by
 * the OIDC sidebar account footer. Resolved at runtime from the web shell's
 * shared module table (just like `@visecy/dsh-workspace-k8s`).
 */
declare module '@deepseek-ai/dsh-client-ui-primitives' {
  import type { ReactElement, ReactNode } from 'react'

  export interface MenuItem {
    id: string
    label: ReactNode
    disabled?: boolean
    icon?: ReactNode
    danger?: boolean
  }

  export interface MenuSeparator {
    type: 'separator'
    id: string
  }

  export interface MenuLabel {
    type: 'label'
    id: string
    text: string
  }

  export type MenuEntry = MenuItem | MenuSeparator | MenuLabel

  export function Menu(props: {
    open: boolean
    anchor: ReactNode
    items?: readonly MenuEntry[]
    onSelect?: (id: string) => void
    onClose: () => void
    align?: 'start' | 'end'
    side?: 'bottom' | 'top' | 'right'
    portal?: boolean
    className?: string
    listClassName?: string
  }): ReactNode

  export function Tooltip(props: {
    label: string | (() => string)
    side?: 'top' | 'right' | 'bottom' | 'left'
    portal?: boolean
    disabled?: boolean
    children: ReactElement
  }): ReactNode
}
