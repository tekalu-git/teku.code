import { Menu } from "@opencode/ui/menu"
import { createMemo, createSignal, For, onCleanup, onMount, Show } from "solid-js"
import { useLanguage } from "@/runtime/i18n/language"
import { usePlatform, type FreecodeUsage, type FreecodeUsageDay } from "@/runtime/platform/platform"
import { Track } from "./dialog"
import { useUsageFormat } from "./format"
import "./freecode-usage.css"

/**
 * The funded model's allowance, in the composer beside the model's name.
 *
 * The numbers cover the account rather than this install, so they are read when the chip mounts and
 * again each time it is opened: a second machine signed in the same way moves the same day along, and
 * a figure cached at start-up would quietly disagree with the one the server enforces.
 *
 * Nothing renders on a build without the provider, or before this install has signed in: an empty
 * meter would read as a spent allowance instead of an absent one.
 */
export function FreecodeUsageChip() {
  const platform = usePlatform()
  const language = useLanguage()
  const format = useUsageFormat()
  const [usage, setUsage] = createSignal<FreecodeUsage | null>()

  const read = platform.getFreecodeUsage

  // A read that fails keeps the last figures on screen and tries again: the first one can land while the main
  // process is still starting the relay, and dropping the chip for that would hide it for the whole session.
  let attempts = 0

  let retry: ReturnType<typeof setTimeout> | undefined

  const load = () => {
    if (!read) return

    clearTimeout(retry)

    void read().then(setUsage, () => {
      if (attempts >= 2) return

      attempts += 1
      retry = setTimeout(load, 1_500 * attempts)
    })
  }

  onMount(load)

  onCleanup(() => clearTimeout(retry))

  return (
    <Show when={read && usage()}>
      {(value) => (
        <Menu gutter={6} modal={false} placement="top-end" onOpenChange={(open) => open && load()}>
          <Menu.Trigger
            as="button"
            type="button"
            data-slot="freecode-usage-trigger"
            aria-label={language.t("usage.freecode.meter.label", {
              status: language.t("usage.freecode.left", { percent: left(value().percent) }),
            })}
          >
            <Meter percent={value().percent} />
            <span class="truncate tabular-nums">
              {language.t("usage.freecode.left", { percent: left(value().percent) })}
            </span>
          </Menu.Trigger>
          <Menu.Portal>
            {/* A menu like the others: the figures only report. Escape closes the popover, not the composer under it. */}
            <Menu.Content data-slot="freecode-usage-popover" data-owns-escape="">
              <Menu.Group>
                <Menu.GroupLabel>{language.t("usage.freecode.today")}</Menu.GroupLabel>
                <Report
                  label={language.t("usage.freecode.used", { percent: Math.round(value().percent) })}
                  value={language.t("usage.freecode.resetsIn", { duration: format.duration(value().resetsAt) })}
                />
                {/* The item's own insets, so the bar lines up with its text. */}
                <div class="flex flex-col ps-3 pe-1.5 pb-2">
                  <Track fill={value().percent / 100} reached={value().percent >= 100} />
                </div>
              </Menu.Group>
              <Menu.Separator />
              <Menu.Group>
                <Menu.GroupLabel>{language.t("usage.freecode.window", { days: value().windowDays })}</Menu.GroupLabel>
                <Activity days={value().days} />
                <Report label={language.t("usage.freecode.messages")} value={format.count(value().messages)} />
                <Report label={language.t("usage.freecode.tokens")} value={format.count(value().tokens)} />
              </Menu.Group>
            </Menu.Content>
          </Menu.Portal>
        </Menu>
      )}
    </Show>
  )
}

/** The share of today's allowance still there, as the chip and its label read it. */
function left(percent: number) {
  return Math.round(100 - Math.min(100, percent))
}

/** One label on the left, one figure on the right, laid out as a menu item so rows line up with the menus beside it. */
function Report(props: { label: string; value: string }) {
  return (
    <div role="presentation">
      <div data-component="menu-v2-item" data-appearance="compact">
        <span data-slot="menu-v2-item-content">{props.label}</span>
        <span data-slot="menu-v2-item-shortcut" class="tabular-nums">
          {props.value}
        </span>
      </div>
    </div>
  )
}

const RADIUS = 5

const CIRCUMFERENCE = 2 * Math.PI * RADIUS

/**
 * Today's spend as a filled arc, so the figure has a shape before it is read.
 *
 * An arc rather than a bar because the trigger is 20px tall and a bar at that height reads as a
 * separator; the ring sits beside the text at the weight of an icon.
 */
function Meter(props: { percent: number }) {
  const used = () => Math.min(1, Math.max(0, props.percent / 100))

  return (
    <svg
      data-slot="freecode-usage-meter"
      data-reached={props.percent >= 100 ? "" : undefined}
      width="12"
      height="12"
      viewBox="0 0 12 12"
      aria-hidden="true"
    >
      <circle data-slot="freecode-usage-track" cx="6" cy="6" r={RADIUS} fill="none" stroke-width="2" />
      <circle
        data-slot="freecode-usage-fill"
        cx="6"
        cy="6"
        r={RADIUS}
        fill="none"
        stroke-width="2"
        stroke-linecap="round"
        stroke-dasharray={`${CIRCUMFERENCE * used()} ${CIRCUMFERENCE}`}
        transform="rotate(-90 6 6)"
      />
    </svg>
  )
}

// The window's busiest day decides the scale, so a quiet day keeps a visible slot instead of vanishing.
const PEAK_HEIGHT = 16

/**
 * The window's days as equal bars.
 *
 * A day with no tokens keeps the shortest bar rather than none: the gap in the window is the
 * information, and a missing bar would read as a missing day.
 */
function Activity(props: { days: ReadonlyArray<FreecodeUsageDay> }) {
  const peak = createMemo(() => Math.max(1, ...props.days.map((day) => day.tokens)))
  const height = (tokens: number) => (tokens > 0 ? Math.max(2, Math.round((tokens / peak()) * PEAK_HEIGHT)) : 2)

  return (
    <Show when={props.days.length > 0}>
      <div data-slot="freecode-usage-activity" aria-hidden="true">
        <For each={props.days}>
          {(day) => (
            <span
              data-slot="freecode-usage-day"
              data-active={day.tokens > 0 ? "" : undefined}
              style={{ height: `${height(day.tokens)}px` }}
            />
          )}
        </For>
      </div>
    </Show>
  )
}
