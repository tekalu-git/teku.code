/* Colour maths the shell needs once the device palette arrives.
 *
 * Material You hands over a tonal palette, not a contrast promise: a wallpaper
 * can produce a mid-grey where the app needs readable secondary text, and a
 * yellow accent needs dark ink on it while a blue one needs light ink. Rather
 * than hard-code a second palette per theme, these functions adjust the couple
 * of colours where contrast actually matters.
 */

/** sRGB channel to linear light, per WCAG 2.1. */
function linear(channel) {
  const value = channel / 255
  return value <= 0.03928 ? value / 12.92 : Math.pow((value + 0.055) / 1.055, 2.4)
}

export function luminance([r, g, b]) {
  return 0.2126 * linear(r) + 0.7152 * linear(g) + 0.0722 * linear(b)
}

export function contrast(a, b) {
  const la = luminance(a)
  const lb = luminance(b)
  const light = Math.max(la, lb)
  const dark = Math.min(la, lb)
  return (light + 0.05) / (dark + 0.05)
}

export function parse(hex) {
  if (!hex) return null
  const value = hex.trim().replace('#', '')
  if (value.length === 6) {
    return [parseInt(value.slice(0, 2), 16), parseInt(value.slice(2, 4), 16), parseInt(value.slice(4, 6), 16)]
  }
  if (value.length === 3) {
    const r = value[0] + value[0]
    const g = value[1] + value[1]
    const b = value[2] + value[2]
    return [parseInt(r, 16), parseInt(g, 16), parseInt(b, 16)]
  }
  return null
}

export function format(rgb) {
  return '#' + rgb.map((channel) => Math.round(Math.max(0, Math.min(255, channel))).toString(16).padStart(2, '0')).join('')
}

/** Mix `a` toward `b`; `weight` is how much of b ends up in the result. */
export function mix(a, b, weight) {
  return [a[0] + (b[0] - a[0]) * weight, a[1] + (b[1] - a[1]) * weight, a[2] + (b[2] - a[2]) * weight]
}

/**
 * Nudge `foreground` toward whichever end of the scale improves contrast until
 * it clears `target` against `background`. Returns the original when it already
 * passes, so a palette that is fine is left exactly as the device sent it.
 */
export function readable(foreground, background, target = 4.5) {
  if (!foreground || !background) return foreground
  if (contrast(foreground, background) >= target) return foreground

  // Move toward white on a dark surface and toward black on a light one.
  const toward = luminance(background) < 0.4 ? [255, 255, 255] : [0, 0, 0]
  let best = foreground
  for (let step = 1; step <= 20; step += 1) {
    const candidate = mix(foreground, toward, step / 20)
    if (contrast(candidate, background) >= target) {
      best = candidate
      break
    }
    best = candidate
  }
  return best
}

/** Ink for text or icons drawn on top of `background`. */
export function on(background, dark = [6, 19, 10], light = [255, 255, 255]) {
  if (!background) return light
  return contrast(dark, background) >= contrast(light, background) ? dark : light
}

/** WCAG requires less of a non-text control than of body copy. */
export const UI_CONTRAST = 3
export const TEXT_CONTRAST = 4.5
