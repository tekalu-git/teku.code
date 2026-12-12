/* The bridge between the Android shell and the page.
 *
 * The shell measures what a WebView cannot know — real WindowInsets and the
 * display's rounded corners — and paints the device's Material You palette. Both
 * arrive as plain globals the shell calls; nothing else crosses the boundary, so
 * the same page still runs unchanged in a browser.
 */
(function () {
  'use strict'

  let geometry = null
  let theme = null
  let device = null
  const listeners = new Set()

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
      return
    }
    const map = {
      '--mu-accent': theme.accent,
      '--mu-accent-dim': theme.accentDim,
      '--mu-accent-bright': theme.accentBright,
      '--mu-bg-base': theme.bgBase,
      '--mu-bg-deep': theme.bgDeep,
      '--mu-bg-layer': theme.bgLayer,
      '--mu-border': theme.border,
      '--mu-text': theme.text,
      '--mu-text-muted': theme.textMuted,
    }
    for (const [name, value] of Object.entries(map)) {
      if (value) root.style.setProperty(name, value)
    }
    root.dataset.dynamic = 'true'
    root.dataset.accent = 'dynamic'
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
})()
