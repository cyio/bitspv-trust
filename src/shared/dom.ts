/**
 * Minimal DOM kit — the shared `h()` helper style used across BitSPV apps, without
 * their framework baggage. Nothing here is cryptographic; it only builds nodes so that
 * user- and server-controlled text always lands in `textContent`, never `innerHTML`.
 *
 * Shared by the hosted SPA (`src/client`) and the single-file recovery page
 * (`src/offline`) so both can be reviewed as one surface.
 */

export type Child = Node | string | number | null | undefined | false

export interface Props {
  class?: string
  text?: string
  id?: string
  type?: string
  value?: string
  placeholder?: string
  href?: string
  disabled?: boolean
  checked?: boolean
  readonly?: boolean
  accept?: string
  autocomplete?: string
  title?: string
  min?: number | string
  max?: number | string
  step?: number | string
  style?: string | Partial<CSSStyleDeclaration>
  dataset?: Record<string, string>
  /** Attributes with no reliable DOM property, e.g. `aria-*`, `role`. */
  attrs?: Record<string, string | number | boolean>
  on?: Record<string, EventListener>
  [key: string]: unknown
}

export function h<K extends keyof HTMLElementTagNameMap> (
  tag: K,
  props?: Props | null,
  ...children: Child[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (props != null) {
    for (const [key, value] of Object.entries(props as Record<string, unknown>)) {
      applyProp(node, key, value)
    }
  }
  appendChildren(node, children)
  return node
}

function applyProp (node: HTMLElement, key: string, value: unknown): void {
  if (value == null || value === false) return
  switch (key) {
    case 'class': node.className = String(value); return
    case 'text': node.textContent = String(value); return
    case 'style':
      if (typeof value === 'string') node.setAttribute('style', value)
      else Object.assign(node.style, value as Partial<CSSStyleDeclaration>)
      return
    case 'dataset': Object.assign(node.dataset, value as Record<string, string>); return
    case 'attrs':
      for (const [name, attr] of Object.entries(value as Record<string, unknown>)) {
        if (attr == null || attr === false) continue
        node.setAttribute(name, attr === true ? '' : String(attr))
      }
      return
    case 'on':
      for (const [event, listener] of Object.entries(value as Record<string, EventListener>)) {
        node.addEventListener(event, listener)
      }
      return
    default:
      if (key in node) (node as unknown as Record<string, unknown>)[key] = value
      else node.setAttribute(key, String(value))
  }
}

function appendChildren (parent: Node, children: Child[]): void {
  for (const child of children) {
    if (child == null || child === false) continue
    if (typeof child === 'string' || typeof child === 'number') {
      parent.appendChild(document.createTextNode(String(child)))
    } else {
      parent.appendChild(child)
    }
  }
}

export function mount (parent: Element, ...children: Child[]): void {
  parent.replaceChildren()
  appendChildren(parent, children)
}

export type StatusKind = 'ok' | 'warn' | 'err'

/** Inline status only — no `alert()`, matching the brand system's feedback rule. */
export function setStatus (node: HTMLElement, text: string, kind: StatusKind = 'ok'): void {
  node.textContent = text
  node.hidden = false
  node.className = kind === 'ok'
    ? 'inline-status'
    : kind === 'warn' ? 'inline-status status-warn' : 'inline-status status-err'
}
