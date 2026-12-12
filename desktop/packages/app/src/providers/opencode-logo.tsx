import { createUniqueId } from "solid-js"

// The TC ligature, at the size the model picker draws a provider mark. The upstream provider draws its own
// square logo here; this build wears the TekuCode mark everywhere else, so it wears it here too.
//
// The fill is the brand's own grass gradient (`#7ee787` → `#46a851`), not a theme token: a brand mark keeps
// its colour under every theme, and this is the same pair the icon and the launch wordmark are drawn with.
export function OpenCodeLogo(props: { class?: string }) {
  const grass = createUniqueId()

  return (
    <svg
      data-component="opencode-logo"
      aria-hidden="true"
      class={props.class}
      viewBox="0 0 56 36"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <defs>
        <linearGradient id={grass} x1="0" y1="0" x2="31" y2="36" gradientUnits="userSpaceOnUse">
          <stop offset="0" stop-color="#7ee787" />
          <stop offset="1" stop-color="#46a851" />
        </linearGradient>
      </defs>
      <g fill={`url(#${grass})`}>
        <path d="M0 6H24V12H15V36H9V12H0V6Z" />
        <path d="M0 6H24V12H6V30H24V36H0V6Z" transform="translate(32 0)" />
      </g>
    </svg>
  )
}
