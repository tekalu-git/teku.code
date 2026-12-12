/* The bridge between the Android shell and the page.
 *
 * The shell measures what a WebView cannot know — real WindowInsets and the
 * display's rounded corners — and paints the device's Material You palette. It
 * also corrects the two or three colours a tonal palette does not promise:
 *
 *   secondary text  must clear 4.5:1 against the surface it sits on
 *   ink on accent   must flip to dark on a light accent (a yellow theme) and to
 *                   light on a dark one (a purple theme)
 *
 * Everything else is used exactly as the device sends it, monochrome included.
 */
import { contrast, format, luminance, mix, on, parse, readable, TEXT_CONTRAST, UI_CONTRAST } from './color.js'

let geometry = null
let theme = null
let device = null
const listeners = new Set()

function css(rgb) {
  return rgb ? format(rgb) : null
}

function applyGeometry() {
  const root = document.documentElement
  if (!geometry) return
  root.style.setProperty('--safe-top', geometry.top + 'px')
  root.style.setProperty('--safe-bottom', geometry.bottom + 'px')
  root.style.setProperty('--safe-left', geometry.left + 'px')
  root.style.setProperty('--safe-right', geometry.right + 'px')
  root.style.setProperty('--ime', geometry.ime + 'px')
  root.style.setProperty('--corner-tl', geometry.topLeft + 'px')
  root.style.setProperty('--corner-tr', geometry.topRight + 'px')
  root.style.setProperty('--corner-bl', geometry.bottomLeft + 'px')
  root.style.setProperty('--corner-br', geometry.bottomRight + 'px')
  root.dataset.shell = 'android'
}

function applyTheme() {
  const root = document.documentElement
  if (!theme) return
  root.style.colorScheme = theme.dark ? 'dark' : 'light'
  if (!theme.dynamic) {
    delete root.dataset.dynamic
    root.dataset.accent = 'brand'
    return
  }

  const base = parse(theme.bgBase) || [16, 19, 22]
  const layer = parse(theme.bgLayer) || base
  const accent = parse(theme.accent)
  const text = parse(theme.text) || [207, 212, 217]

  // Surfaces, exactly as the device reports them.
  root.style.setProperty('--mu-bg-base', theme.bgBase || '')
  root.style.setProperty('--mu-bg-deep', theme.bgDeep || '')
  root.style.setProperty('--mu-bg-layer', theme.bgLayer || '')
  root.style.setProperty('--mu-border', theme.border || '')
  root.style.setProperty('--mu-text', theme.text || '')
  root.style.setProperty('--mu-accent', theme.accent || '')

  // Secondary text has to clear body contrast on every surface it can land on:
  // the page, a raised sheet, and a tonal container. The raised surfaces are
  // lighter than the page in a dark theme, so correcting against the lightest
  // one covers them all — doing it against the page alone is what let 3.58:1
  // text through on sheets.
  const container = accent ? mix(base, accent, theme.dark ? 0.16 : 0.12) : layer
  const surfaces = [base, layer, container]
  const brightest = (start) =>
    surfaces.reduce((current, surface) => {
      const fixed = readable(start, surface, TEXT_CONTRAST)
      return luminance(fixed) > luminance(current) ? fixed : current
    }, readable(start, base, TEXT_CONTRAST))

  const muted = brightest(parse(theme.textMuted) || mix(text, base, 0.45))
  // Small text has no large-text exemption here, so it clears the same bar.
  const faint = muted
  root.style.setProperty('--mu-text-muted', css(muted))
  root.style.setProperty('--mu-text-faint', css(faint))

  // Lines have to be visible against both the base and the raised layer.
  const border = readable(parse(theme.border) || mix(text, base, 0.2), layer, UI_CONTRAST)
  root.style.setProperty('--mu-border', css(border))

  if (accent) {
    // A yellow accent needs near-black ink; a blue one needs white. Decide by
    // contrast instead of by assuming the accent is dark.
    const ink = on(accent, [8, 10, 12], [255, 255, 255])
    root.style.setProperty('--mu-on-accent', css(ink))

    // The dim tone is the press state; keep it distinguishable from the accent.
    const dim = theme.accentDim ? parse(theme.accentDim) : mix(accent, base, 0.25)
    const dimInk = on(dim, [8, 10, 12], [255, 255, 255])
    root.style.setProperty('--mu-accent-dim', css(dim))
    root.style.setProperty('--mu-on-accent-dim', css(dimInk))

    // A tonal container for chips and pills: the accent at low weight over the
    // surface, which is the M3 "secondary container" relationship.
    root.style.setProperty('--mu-container', css(container))
    root.style.setProperty('--mu-on-container', css(readable(text, container, TEXT_CONTRAST)))
  }

  root.dataset.dynamic = 'true'
  root.dataset.accent = 'dynamic'
  root.dataset.accentContrast = accent && contrast(ink0OrWhite(accent), accent) > 4 ? 'dark-ink' : 'light-ink'
}

function ink0OrWhite(accent) {
  return on(accent, [8, 10, 12], [255, 255, 255])
}

/** Everything the device reported: display, bars, power, memory, storage, locale. */
function applyDevice() {
  const root = document.documentElement
  if (!device) return
  root.dataset.device = 'android'
  const display = device.display || {}
  const profile = device.profile || {}
  if (display.widthDp) root.style.setProperty('--vw-dp', display.widthDp + 'px')
  root.dataset.layout = profile.compact === false ? 'wide' : 'compact'
  root.dataset.motion = profile.motion || 'full'
  root.dataset.powerSave = device.power && device.power.powerSave ? 'true' : 'false'
  if (display.fontScale && Math.abs(display.fontScale - 1) > 0.01) {
    root.style.setProperty('--font-scale', String(display.fontScale))
  }
  // M3 Expressive leans on motion; when the platform asks for less, the shell
  // drops to its plain states instead of animating them.
  root.dataset.expressive = profile.motion === 'reduced' ? 'false' : 'true'
}

function notify() {
  for (const listener of listeners) {
    try {
      listener(geometry, theme)
    } catch {
      // a listener's failure is its own
    }
  }
}

window.__tekuInsets = function (value) {
  geometry = value
  applyGeometry()
  notify()
}

window.__tekuTheme = function (value) {
  theme = value
  applyTheme()
  notify()
}

window.__tekuDevice = function (value) {
  device = value
  applyDevice()
  notify()
}

/** Same geometry when the page is shown in a browser: read what CSS reports. */
function fromCss() {
  if (geometry) return
  const probe = document.createElement('div')
  probe.style.cssText =
    'position:fixed;top:0;left:0;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left);visibility:hidden'
  document.body.appendChild(probe)
  const style = getComputedStyle(probe)
  geometry = {
    top: parseFloat(style.paddingTop) || 0,
    right: parseFloat(style.paddingRight) || 0,
    bottom: parseFloat(style.paddingBottom) || 0,
    left: parseFloat(style.paddingLeft) || 0,
    ime: 0,
    topLeft: 0,
    topRight: 0,
    bottomLeft: 0,
    bottomRight: 0,
    density: window.devicePixelRatio || 1,
  }
  probe.remove()
  notify()
}

window.tekuShell = {
  get insets() {
    return geometry
  },
  get material() {
    return theme
  },
  get device() {
    return device
  },
  get profile() {
    return (device && device.profile) || {}
  },
  /** Height the keyboard covers, in CSS pixels. */
  get ime() {
    return geometry ? geometry.ime : 0
  },
  onChange(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  },
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', fromCss)
} else {
  fromCss()
}
