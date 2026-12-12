import { type ComponentProps } from "solid-js"
import { LETTERS } from "../typography/wordmark/tekucode-glyphs"

// The mark is the TC ligature from the old project's icon: a T and a C sharing a
// baseline, drawn in the same 24×30 cell and 6-unit stroke as the wordmark's letters.
const MARK_VIEWBOX = "0 0 56 36"

const T = "M0 6H24V12H15V36H9V12H0V6Z"

const C = "M0 6H24V12H6V30H24V36H0V6Z"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox={MARK_VIEWBOX}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path data-slot="logo-logo-mark-t" d={T} fill="var(--icon-strong-base)" />
      <path data-slot="logo-logo-mark-c" d={C} transform="translate(32 0)" fill="var(--icon-strong-base)" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox={MARK_VIEWBOX}
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <path d={T} fill="var(--icon-base)" />
      <path d={C} transform="translate(32 0)" fill="var(--icon-base)" />
    </svg>
  )
}

// The wordmark's 234×42 box: eight 24-unit cells on a 30-unit pitch.
const WORDMARK_VIEWBOX = "0 0 234 42"

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox={WORDMARK_VIEWBOX}
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <g>
        {LETTERS.map((letter) => (
          <>
            <path d={letter.weak} fill="var(--icon-weak-base)" />
            <path d={letter.stem} fill={letter.strong ? "var(--icon-strong-base)" : "var(--icon-base)"} />
          </>
        ))}
      </g>
    </svg>
  )
}
