import { createEffect, For, on, onCleanup } from "solid-js"
import { createStore } from "solid-js/store"
import { prefersReducedMotion } from "@opencode/ui/motion"
import { LETTERS } from "@opencode/ui/wordmark/glyphs"

// The scramble settles on "tekucode". Each letter is the designed outline the new-session hero and the
// typography logo draw, so the About page shows the same mark.
const target = LETTERS.map((_, index) => index)

const choices = LETTERS.map((_, index) => index)

export function AnimatedWordmark(props: { active: boolean }) {
  const [state, setState] = createStore({ letters: [...target] })
  const timers = new Set<ReturnType<typeof setTimeout>>()

  createEffect(
    on(
      () => props.active,
      (active) => {
        timers.forEach(clearTimeout)
        timers.clear()

        if (!active || prefersReducedMotion()) {
          setState("letters", [...target])

          return
        }

        const starts = target.map(() => choices[Math.floor(Math.random() * choices.length)])
        const settles = target.map(() => 6 + Math.floor(Math.random() * 8))
        const last = Math.max(...settles)
        setState("letters", starts)

        Array.from({ length: last }, (_, index) => index + 1).forEach((tick) => {
          const timer = setTimeout(() => {
            setState(
              "letters",
              target.map((letter, index) =>
                tick >= settles[index] ? letter : choices[Math.floor(Math.random() * choices.length)],
              ),
            )
            timers.delete(timer)
          }, tick * 75)

          timers.add(timer)
        })
      },
    ),
  )

  onCleanup(() => timers.forEach(clearTimeout))

  return (
    <svg class="settings-about-wordmark" viewBox="0 0 234 42" aria-hidden="true">
      <defs>
        <For each={LETTERS}>
          {(outline, index) => (
            <g id={`settings-about-letter-${index()}`}>
              <path class="settings-about-letter-shadow" d={outline.weak} />
              <path d={outline.stem} />
            </g>
          )}
        </For>
      </defs>
      <For each={state.letters}>{(letter) => <use href={`#settings-about-letter-${letter}`} />}</For>
    </svg>
  )
}
