/*
 * Draws the UI tree a plugin worker sent. Everything here is plain React elements built from
 * validated data: no innerHTML, no plugin-provided styles or URLs except checked data: images.
 */
import { useEffect, useState, type CSSProperties, type ReactNode } from 'react'
import { LuChevronDown, LuChevronRight } from 'react-icons/lu'
import { iconFor } from './icons'
import { safeImageSrc, type UiChild, type UiTree } from './protocol'

export type EmitEvent = (handler: number, event: Record<string, unknown>) => void

/* ---------- tokens and values ---------- */

const TOKENS: Record<string, string> = {
  'bg-base': 'var(--card)',
  'bg-weak': '#121212',
  'bg-strong': 'var(--bg)',
  'surface-1': 'var(--raise)',
  'surface-2': 'var(--pill)',
  'surface-3': '#2c2c2c',
  'surface-4': '#343434',
  'surface-hover': 'var(--hover)',
  'surface-press': '#2a2a2a',
  'surface-selected': 'var(--pill)',
  'surface-inverse': '#ededed',
  'text-strong': '#ffffff',
  'text-base': 'var(--text)',
  'text-weak': 'var(--muted)',
  'text-weaker': 'var(--faint)',
  'text-muted': 'var(--muted)',
  'text-faint': 'var(--faint)',
  'text-chrome': 'var(--text)',
  'text-on-accent': '#080808',
  'text-interactive': '#9ec5ff',
  'icon-strong': '#ffffff',
  'icon-base': 'var(--text)',
  'icon-weak': 'var(--muted)',
  'icon-weaker': 'var(--faint)',
  'icon-on-accent': '#080808',
  'border-strong': '#4a4a4a',
  'border-base': '#303030',
  'border-weak': 'var(--line)',
  'border-focus': '#8a8a8a',
  accent: '#ededed',
  'accent-hover': '#ffffff',
  'accent-subtle': '#2a2a2a',
  'status-success': 'var(--ok)',
  'status-warning': 'var(--warn)',
  'status-danger': 'var(--bad)',
  'status-info': '#9ec5ff',
  'status-success-bg': '#121f17',
  'status-warning-bg': '#1f1a10',
  'status-danger-bg': '#231414',
  'status-info-bg': '#111a26',
  'status-danger-strong': '#fca5a5',
  'avatar-orange': '#c2410c',
  'avatar-yellow': '#a16207',
  'avatar-cyan': '#0e7490',
  'avatar-green': '#15803d',
  'avatar-red': '#b91c1c',
  'avatar-pink': '#be185d',
  'avatar-blue': '#1d4ed8',
  'avatar-purple': '#7e22ce',
  'avatar-text': '#ffffff',
  'avatar-ring': 'rgba(255,255,255,0.12)',
  'markdown-heading': '#ffffff',
}

const TONES: Record<string, string> = {
  success: 'var(--ok)',
  warning: 'var(--warn)',
  danger: 'var(--bad)',
  accent: '#ededed',
  neutral: 'var(--muted)',
}

/** Semantic tokens and #hex colors only; anything else (url(), var() from the plugin…) is dropped. */
function color(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  if (value in TOKENS) return TOKENS[value]
  if (/^#[0-9a-f]{3,8}$/i.test(value)) return value
  return undefined
}

function num(value: unknown, max = 4000): number | undefined {
  return typeof value === 'number' && Number.isFinite(value)
    ? Math.max(-max, Math.min(max, value))
    : undefined
}

function size(value: unknown): string | number | undefined {
  if (value === 'full') return '100%'
  if (typeof value === 'string' && /^\d{1,3}(\.\d+)?%$/.test(value)) return value
  return num(value)
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : typeof value === 'number' ? String(value) : undefined
}

function handlerId(value: unknown): number | undefined {
  if (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { __h?: unknown }).__h === 'number'
  ) {
    return (value as { __h: number }).__h
  }
  return undefined
}

const WEIGHTS: Record<string, number> = { regular: 400, medium: 500, semibold: 600, bold: 700 }

function weight(value: unknown): number | undefined {
  if (typeof value === 'number') return Math.max(100, Math.min(900, value))
  return typeof value === 'string' ? WEIGHTS[value] : undefined
}

const ALIGN: Record<string, string> = {
  start: 'flex-start',
  center: 'center',
  end: 'flex-end',
  stretch: 'stretch',
  between: 'space-between',
}

/* ---------- layout props shared by most elements ---------- */

function layoutStyle(p: Record<string, unknown>): CSSProperties {
  const style: CSSProperties = {}
  const w = size(p.w)
  const h = size(p.h)
  if (w !== undefined) style.width = w
  if (h !== undefined) style.height = h
  if (num(p.minW) !== undefined) style.minWidth = num(p.minW)
  if (num(p.minH) !== undefined) style.minHeight = num(p.minH)
  if (num(p.maxW) !== undefined) style.maxWidth = num(p.maxW)
  if (num(p.maxH) !== undefined) style.maxHeight = num(p.maxH)
  if (num(p.grow) !== undefined) style.flexGrow = num(p.grow)
  if (p.shrink === false) style.flexShrink = 0

  const pad = num(p.pad, 200)
  const px = num(p.px, 200) ?? pad
  const py = num(p.py, 200) ?? pad
  const pt = num(p.pt, 200) ?? py
  const pb = num(p.pb, 200) ?? py
  const pl = num(p.pl, 200) ?? px
  const pr = num(p.pr, 200) ?? px
  if (pt !== undefined) style.paddingTop = pt
  if (pb !== undefined) style.paddingBottom = pb
  if (pl !== undefined) style.paddingLeft = pl
  if (pr !== undefined) style.paddingRight = pr

  const m = num(p.m, 200)
  const mx = num(p.mx, 200) ?? m
  const my = num(p.my, 200) ?? m
  const mt = num(p.mt, 200) ?? my
  const mb = num(p.mb, 200) ?? my
  const ml = num(p.ml, 200) ?? mx
  const mr = num(p.mr, 200) ?? mx
  if (mt !== undefined) style.marginTop = mt
  if (mb !== undefined) style.marginBottom = mb
  if (ml !== undefined) style.marginLeft = ml
  if (mr !== undefined) style.marginRight = mr

  const opacity = num(p.opacity, 1)
  if (opacity !== undefined) style.opacity = Math.max(0, opacity)
  return style
}

function boxStyle(p: Record<string, unknown>, direction: 'row' | 'column'): CSSProperties {
  const style = layoutStyle(p)
  style.display = 'flex'
  style.flexDirection = direction
  style.minWidth = style.minWidth ?? 0
  const gap = num(p.gap, 200)
  if (gap !== undefined) style.gap = gap
  if (typeof p.align === 'string' && ALIGN[p.align]) style.alignItems = ALIGN[p.align]
  if (typeof p.justify === 'string' && ALIGN[p.justify]) style.justifyContent = ALIGN[p.justify]
  if (p.center === true) {
    style.alignItems = 'center'
    style.justifyContent = 'center'
  }
  if (p.wrap === true) style.flexWrap = 'wrap'
  const fill = color(p.fill)
  if (fill) style.background = fill
  const border = color(p.border)
  if (border) style.border = `${num(p.borderWidth, 8) ?? 1}px solid ${border}`
  const radius = num(p.radius, 64)
  if (radius !== undefined) style.borderRadius = radius
  else if (fill) style.borderRadius = 6
  if (p.scrollY === true) {
    style.overflowY = 'auto'
    style.minHeight = style.minHeight ?? 0
  }
  if (p.scrollX === true) style.overflowX = 'auto'
  if (p.clip === true || typeof p.clip === 'number') style.overflow = 'hidden'
  const text = color(p.color)
  if (text) style.color = text
  return style
}

function textStyle(p: Record<string, unknown>): CSSProperties {
  const style = layoutStyle(p)
  const fontSize = num(p.size, 96)
  if (fontSize !== undefined) style.fontSize = fontSize
  const fontWeight = weight(p.weight)
  if (fontWeight !== undefined) style.fontWeight = fontWeight
  const text = color(p.color)
  if (text) style.color = text
  if (p.mono === true) style.fontFamily = 'var(--mono)'
  if (p.tabular === true) style.fontVariantNumeric = 'tabular-nums'
  const lineHeight = num(p.lineHeight, 4)
  if (lineHeight !== undefined) style.lineHeight = lineHeight
  if (p.truncate === true || p.noWrap === true || p.maxLines === 1) {
    style.whiteSpace = 'nowrap'
    style.overflow = 'hidden'
    style.textOverflow = 'ellipsis'
  } else {
    style.whiteSpace = 'pre-wrap'
    style.overflowWrap = 'anywhere'
  }
  if (typeof p.textAlign === 'string' && ['start', 'center', 'end'].includes(p.textAlign)) {
    style.textAlign = p.textAlign as CSSProperties['textAlign']
  }
  return style
}

function textOf(children: UiChild[]): string {
  return children.map((child) => (typeof child === 'string' ? child : textOf(child.c))).join('')
}

/* ---------- interactive pieces that keep local state ---------- */

function FieldInput({ p, emit }: { p: Record<string, unknown>; emit: EmitEvent }) {
  const editor = p.editor as { __editor?: number; text?: string } | undefined
  const editorHandler = typeof editor?.__editor === 'number' ? editor.__editor : undefined
  const remote = typeof editor?.text === 'string' ? editor.text : ''
  const [value, setValue] = useState(remote)
  const [focused, setFocused] = useState(false)

  useEffect(() => {
    if (!focused) setValue(remote)
  }, [remote, focused])

  const submit = handlerId(p.onSubmit)
  const multiline = p.multiline === true
  const common = {
    className: 'osb-input osb-pl-field' + (p.mono === true ? ' osb-mono' : ''),
    placeholder: str(p.placeholder),
    disabled: p.disabled === true,
    readOnly: p.readOnly === true,
    value,
    'aria-invalid': p.invalid === true || undefined,
    onFocus: () => setFocused(true),
    onBlur: () => setFocused(false),
    onChange: (event: { target: { value: string } }) => {
      setValue(event.target.value)
      if (editorHandler !== undefined)
        emit(editorHandler, { kind: 'change', text: event.target.value })
    },
    onKeyDown: (event: { key: string; shiftKey: boolean; preventDefault: () => void }) => {
      if (event.key === 'Enter' && (!multiline || !event.shiftKey)) {
        event.preventDefault()
        if (editorHandler !== undefined) emit(editorHandler, { kind: 'submit', text: value })
        if (submit !== undefined) emit(submit, { kind: 'submit', text: value })
      }
    },
  }

  return multiline ? (
    <textarea {...common} rows={3} />
  ) : (
    <input {...common} type={p.secure === true ? 'password' : 'text'} />
  )
}

function Collapsible({
  p,
  children,
  emit,
}: {
  p: Record<string, unknown>
  children: ReactNode
  emit: EmitEvent
}) {
  const controlled = typeof p.open === 'boolean'
  const [localOpen, setLocalOpen] = useState(false)
  const open = controlled ? (p.open as boolean) : localOpen
  const toggle = handlerId(p.onToggle)

  return (
    <div className="osb-pl-collapsible">
      <button
        type="button"
        className="osb-pl-collapsible-head"
        aria-expanded={open}
        onClick={() => {
          if (!controlled) setLocalOpen(!open)
          if (toggle !== undefined) emit(toggle, { kind: 'change', checked: !open })
        }}
      >
        {open ? <LuChevronDown size={14} /> : <LuChevronRight size={14} />}
        <span>{str(p.title) ?? ''}</span>
        {str(p.badge) ? <span className="osb-tag">{str(p.badge)}</span> : null}
      </button>
      {open ? <div className="osb-pl-collapsible-body">{children}</div> : null}
    </div>
  )
}

/* ---------- the renderer ---------- */

function Unsupported({ type }: { type: string }) {
  return <span className="osb-pl-unsupported">unsupported: {type}</span>
}

type RenderContext = { emit: EmitEvent }

function renderChildren(children: UiChild[], ctx: RenderContext): ReactNode[] {
  return children.map((child, index) =>
    typeof child === 'string' ? (
      <span key={index}>{child}</span>
    ) : (
      <PluginNode key={str(child.p.key) ?? index} node={child} ctx={ctx} />
    ),
  )
}

function pressProps(p: Record<string, unknown>, ctx: RenderContext) {
  const press = handlerId(p.onPress)
  if (press === undefined || p.disabled === true) return {}
  return {
    role: 'button',
    tabIndex: 0,
    className: 'osb-pl-pressable',
    onClick: () => ctx.emit(press, { kind: 'press' }),
    onKeyDown: (event: { key: string; preventDefault: () => void }) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault()
        ctx.emit(press, { kind: 'press' })
      }
    },
  }
}

const BUTTON_VARIANTS: Record<string, string> = {
  primary: 'primary',
  submit: 'primary',
  contrast: 'primary',
  danger: 'danger',
  ghost: 'ghost',
  'ghost-muted': 'ghost',
  outline: 'outline',
  neutral: 'outline',
}

function PluginNode({ node, ctx }: { node: UiTree; ctx: RenderContext }): ReactNode {
  const { t: type, p, c } = node

  switch (type) {
    case 'box':
    case 'col':
    case 'row':
    case 'frame':
    case 'surface':
    case 'panelSidebar': {
      const press = pressProps(p, ctx)
      const style = boxStyle(p, type === 'row' ? 'row' : 'column')
      return (
        <div
          {...press}
          style={style}
          title={str(p.help) ?? str(p.label)}
          className={'osb-pl-box' + (press.className ? ' ' + press.className : '')}
        >
          {renderChildren(c, ctx)}
        </div>
      )
    }

    case 'text':
    case 'shimmer':
    case 'rich':
      return (
        <span style={textStyle(p)} className="osb-pl-text">
          {renderChildren(c, ctx)}
        </span>
      )

    case 'metric':
      return (
        <span style={{ ...textStyle(p), fontVariantNumeric: 'tabular-nums' }}>
          {str(p.text) ?? str(p.value) ?? ''}
        </span>
      )

    case 'icon': {
      const Icon = iconFor(textOf(c))
      const tone = typeof p.tone === 'string' ? TONES[p.tone] : undefined
      return (
        <Icon
          size={num(p.size, 96) ?? 16}
          color={color(p.color) ?? tone ?? 'currentColor'}
          className={'osb-ico' + (p.spin === true ? ' osb-pl-spin' : '')}
          aria-hidden
        />
      )
    }

    case 'image': {
      const src = safeImageSrc(p.src)
      if (!src) return <Unsupported type="image (only data: URLs)" />
      return (
        <img
          src={src}
          alt={str(p.label) ?? ''}
          style={{
            ...layoutStyle(p),
            objectFit: p.fit === 'cover' ? 'cover' : 'contain',
            borderRadius: num(p.radius, 64),
          }}
        />
      )
    }

    case 'spacer':
      return <span style={{ flex: 1 }} />

    case 'divider':
      return (
        <span
          className={'osb-pl-divider' + (p.vertical === true ? ' is-vertical' : '')}
          style={{ background: color(p.color) }}
        />
      )

    case 'button': {
      const press = handlerId(p.onPress)
      const variant = BUTTON_VARIANTS[str(p.variant) ?? 'neutral'] ?? 'outline'
      const Icon = p.icon ? iconFor(p.icon) : null
      return (
        <button
          type="button"
          className={`osb-btn osb-btn-${variant}` + (p.size === 'small' ? ' osb-btn-xs' : '')}
          disabled={p.disabled === true || p.loading === true}
          aria-pressed={typeof p.pressed === 'boolean' ? p.pressed : undefined}
          onClick={() => press !== undefined && ctx.emit(press, { kind: 'press' })}
        >
          {p.loading === true ? <span className="osb-spin" /> : Icon ? <Icon size={14} /> : null}
          {str(p.text) ? <span className="osb-btn-label">{str(p.text)}</span> : null}
        </button>
      )
    }

    case 'iconButton':
    case 'openInButton': {
      const press = handlerId(p.onPress)
      const Icon = iconFor(p.icon)
      return (
        <button
          type="button"
          className="osb-iconbtn"
          title={str(p.label) ?? str(p.help) ?? str(p.icon)}
          aria-label={str(p.label) ?? str(p.icon) ?? 'Action'}
          disabled={p.disabled === true}
          style={{ color: color(p.color) }}
          onClick={() => press !== undefined && ctx.emit(press, { kind: 'press' })}
        >
          <Icon size={16} />
        </button>
      )
    }

    case 'pill':
    case 'badge': {
      const press = handlerId(p.onPress)
      const tone =
        (typeof p.tone === 'string' && TONES[p.tone]) ||
        (typeof p.variant === 'string' && TONES[p.variant]) ||
        undefined
      const Icon = p.icon ? iconFor(p.icon) : null
      const content = (
        <>
          {Icon ? <Icon size={12} /> : null}
          <span>{str(p.text) ?? textOf(c)}</span>
        </>
      )
      return press !== undefined ? (
        <button
          type="button"
          className="osb-tag osb-pl-pill"
          style={{ color: tone }}
          onClick={() => ctx.emit(press, { kind: 'press' })}
        >
          {content}
        </button>
      ) : (
        <span className="osb-tag osb-pl-pill" style={{ color: tone }}>
          {content}
        </span>
      )
    }

    case 'loader':
      return (
        <span className="osb-spin" style={{ width: num(p.size, 64), height: num(p.size, 64) }} />
      )

    case 'progressBar':
    case 'progressCircle': {
      const max = num(p.max) ?? 1
      const value = num(p.value) ?? 0
      const pct =
        p.indeterminate === true ? 40 : Math.max(0, Math.min(100, (value / (max || 1)) * 100))
      const tone = (typeof p.tone === 'string' && TONES[p.tone]) || '#ededed'
      return (
        <span
          className={'osb-pl-progress' + (p.indeterminate === true ? ' is-indeterminate' : '')}
          style={{ height: num(p.height, 24) ?? 4 }}
          role="progressbar"
          aria-valuenow={Math.round(pct)}
        >
          <span style={{ width: `${pct}%`, background: tone }} />
        </span>
      )
    }

    case 'switch': {
      const change = handlerId(p.onChange)
      const checked = p.checked === true
      return (
        <label className="osb-switch">
          <input
            type="checkbox"
            role="switch"
            checked={checked}
            disabled={p.disabled === true}
            onChange={() =>
              change !== undefined && ctx.emit(change, { kind: 'change', checked: !checked })
            }
          />
          <span className="osb-switch-track" aria-hidden />
        </label>
      )
    }

    case 'checkbox':
    case 'radio': {
      const change = handlerId(p.onChange) ?? handlerId(p.onPress)
      const checked = p.checked === true
      return (
        <label className="osb-form-option">
          <input
            type={type === 'radio' ? 'radio' : 'checkbox'}
            checked={checked}
            disabled={p.disabled === true}
            onChange={() =>
              change !== undefined && ctx.emit(change, { kind: 'change', checked: !checked })
            }
          />
          <span>
            {str(p.text) ?? str(p.label) ?? ''}
            {str(p.description) ? <small className="osb-muted"> {str(p.description)}</small> : null}
          </span>
        </label>
      )
    }

    case 'field':
      return <FieldInput p={p} emit={ctx.emit} />

    case 'select': {
      const change = handlerId(p.onChange)
      const options = Array.isArray(p.options)
        ? (p.options as { value?: unknown; label?: unknown }[])
        : []
      return (
        <select
          className="osb-input"
          value={str(p.value) ?? ''}
          disabled={p.disabled === true}
          onChange={(event) =>
            change !== undefined && ctx.emit(change, { kind: 'change', value: event.target.value })
          }
        >
          {str(p.placeholder) && !str(p.value) ? (
            <option value="">{str(p.placeholder)}</option>
          ) : null}
          {options.map((option, index) => (
            <option key={index} value={str(option.value) ?? ''}>
              {str(option.label) ?? str(option.value) ?? ''}
            </option>
          ))}
        </select>
      )
    }

    case 'segmented':
    case 'tabs': {
      const change = handlerId(p.onChange)
      const items = Array.isArray(p.items)
        ? (p.items as { id?: unknown; label?: unknown; disabled?: unknown; badge?: unknown }[])
        : []
      return (
        <div className={type === 'tabs' ? 'osb-pl-tabs' : 'osb-delivery'} role="tablist">
          {items.map((item, index) => {
            const itemId = str(item.id) ?? String(index)
            const on = itemId === str(p.value)
            return (
              <button
                key={itemId}
                type="button"
                role="tab"
                aria-selected={on}
                className={on ? 'is-on' : ''}
                disabled={item.disabled === true}
                onClick={() =>
                  change !== undefined && ctx.emit(change, { kind: 'change', value: itemId })
                }
              >
                {str(item.label) ?? itemId}
                {str(item.badge) ? <span className="osb-count">{str(item.badge)}</span> : null}
              </button>
            )
          })}
        </div>
      )
    }

    case 'collapsible':
      return (
        <Collapsible p={p} emit={ctx.emit}>
          {renderChildren(c, ctx)}
        </Collapsible>
      )

    case 'table': {
      const columns = Array.isArray(p.columns)
        ? (p.columns as { key?: unknown; title?: unknown; align?: unknown; mono?: unknown }[])
        : []
      const rows = Array.isArray(p.rows) ? (p.rows as Record<string, unknown>[]) : []
      const rowPress = handlerId(p.onRowPress)
      const rowKey = str(p.rowKey) ?? 'id'
      return (
        <div className="osb-pl-table-wrap">
          <table className={'osb-pl-table' + (p.compact === true ? ' is-compact' : '')}>
            <thead>
              <tr>
                {columns.map((column, index) => (
                  <th
                    key={index}
                    style={{
                      textAlign:
                        column.align === 'end'
                          ? 'right'
                          : column.align === 'center'
                            ? 'center'
                            : 'left',
                    }}
                  >
                    {str(column.title) ?? ''}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.slice(0, 1000).map((row, rowIndex) => {
                const key = str(row?.[rowKey]) ?? String(rowIndex)
                return (
                  <tr
                    key={key}
                    className={rowPress !== undefined ? 'osb-pl-pressable' : undefined}
                    onClick={() =>
                      rowPress !== undefined && ctx.emit(rowPress, { kind: 'press', key })
                    }
                  >
                    {columns.map((column, index) => {
                      const value = row?.[str(column.key) ?? '']
                      return (
                        <td
                          key={index}
                          className={column.mono === true ? 'osb-mono' : undefined}
                          style={{
                            textAlign:
                              column.align === 'end'
                                ? 'right'
                                : column.align === 'center'
                                  ? 'center'
                                  : 'left',
                          }}
                        >
                          {value === null || value === undefined
                            ? ''
                            : typeof value === 'object'
                              ? JSON.stringify(value)
                              : String(value)}
                        </td>
                      )
                    })}
                  </tr>
                )
              })}
            </tbody>
          </table>
        </div>
      )
    }

    case 'keybind':
      return <kbd className="osb-kbd">{str(p.keys) ?? str(p.command) ?? ''}</kbd>

    case 'code':
    case 'codeView':
      return (
        <pre className="osb-codeblock" style={{ whiteSpace: p.wrap === true ? 'pre-wrap' : 'pre' }}>
          <code>{str(p.content) ?? textOf(c)}</code>
        </pre>
      )

    case 'markdown':
      return (
        <div className="osb-prose osb-pl-markdown" style={{ fontSize: num(p.size, 48) }}>
          {str(p.source) ?? textOf(c)}
        </div>
      )

    case 'settingsList':
      return (
        <div className="osb-pl-settings-list">
          {str(p.title) ? <div className="osb-pl-settings-title">{str(p.title)}</div> : null}
          <div className="osb-pl-settings-body">{renderChildren(c, ctx)}</div>
        </div>
      )

    case 'settingsRow':
      return (
        <div className="osb-pl-settings-row">
          <div className="osb-pl-settings-text">
            <span className="osb-pl-settings-name">{str(p.title) ?? ''}</span>
            {str(p.description) ? <span className="osb-muted">{str(p.description)}</span> : null}
          </div>
          <div className="osb-pl-settings-control">{renderChildren(c, ctx)}</div>
        </div>
      )

    case 'dialogHeader':
      return (
        <div className="osb-pl-dialog-header">
          <div className="osb-pl-dialog-title">
            <strong>{str(p.title) ?? ''}</strong>
            {str(p.badge) ? <span className="osb-tag">{str(p.badge)}</span> : null}
          </div>
          {str(p.description) ? <span className="osb-muted">{str(p.description)}</span> : null}
        </div>
      )

    case 'tooltip': {
      const [first, ...rest] = c
      const tip = rest.length ? textOf(rest) : str(p.label)
      return (
        <span className="osb-pl-tooltip" title={tip}>
          {first !== undefined ? renderChildren([first], ctx) : null}
        </span>
      )
    }

    case 'listbox':
      return (
        <div className="osb-pl-listbox" role="listbox" style={layoutStyle(p)}>
          {renderChildren(c, ctx)}
        </div>
      )

    case 'option':
    case 'flyoutRow': {
      const press = handlerId(p.onPress) ?? handlerId(p.onSelect)
      return (
        <div
          role="option"
          aria-selected={p.selected === true}
          className={'osb-opt' + (p.selected === true ? ' is-hover' : '')}
          onClick={() => press !== undefined && ctx.emit(press, { kind: 'press' })}
        >
          {str(p.title) ?? str(p.text) ?? str(p.label) ?? null}
          {renderChildren(c, ctx)}
        </div>
      )
    }

    default:
      return <Unsupported type={type} />
  }
}

export function PluginTree({ tree, emit }: { tree: UiTree; emit: EmitEvent }) {
  return <PluginNode node={tree} ctx={{ emit }} />
}
