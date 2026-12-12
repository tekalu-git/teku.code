// The TekuCode wordmark, in the two shapes it is drawn in.
//
// `PIN_GRID` is the 8×14 cell raster the new-session pin board assembles: 2-cell strokes on a
// 10-row body (rows 2..11), so ascenders (rows 0..1) and descenders (rows 12..13) sit outside the
// x-height. `.` is empty, `#` is ink, `s` is the counter shadow (a lighter pin tone). "tekucode"
// splits into "teku" + "code", which is why the pins paint the first four in the base tone.
//
// `LETTERS` is the drawn wordmark: the designed outlines every rendered mark uses. A cell raster
// cannot express the curves of an `o`, so pins get the grid and everything drawn gets `LETTERS`.

export type Glyph = {
  /** 14 rows of 8 cells. */
  readonly rows: readonly string[]
}

export const CELL_COLUMNS = 8

export const CELL_ROWS = 14

const PIN_GRID: readonly Glyph[] = [
  {
    // t — stem two rows above the x-height, crossbar on the cap line, a foot on the baseline.
    rows: [
      "..##....",
      "..##....",
      "######..",
      "######..",
      "..##....",
      "..##....",
      "..##....",
      "..##....",
      "..##....",
      "..##....",
      "..####..",
      "..####..",
      "........",
      "........",
    ],
  },
  {
    // e
    rows: [
      "........",
      "........",
      "########",
      "########",
      "##ssss##",
      "##ssss##",
      "########",
      "########",
      "##......",
      "##......",
      "########",
      "########",
      "........",
      "........",
    ],
  },
  {
    // k — stem, arm meeting it at the middle, leg out to the baseline.
    rows: [
      "........",
      "........",
      "##....##",
      "##...##.",
      "##..##..",
      "##.##...",
      "####....",
      "####....",
      "##.##...",
      "##..##..",
      "##...##.",
      "##....##",
      "........",
      "........",
    ],
  },
  {
    // u
    rows: [
      "........",
      "........",
      "##....##",
      "##....##",
      "##....##",
      "##....##",
      "##....##",
      "##....##",
      "##....##",
      "##....##",
      "########",
      "########",
      "........",
      "........",
    ],
  },
  {
    // c
    rows: [
      "........",
      "........",
      "########",
      "########",
      "##......",
      "##......",
      "##......",
      "##......",
      "##......",
      "##......",
      "########",
      "########",
      "........",
      "........",
    ],
  },
  {
    // o
    rows: [
      "........",
      "........",
      "########",
      "########",
      "##....##",
      "##....##",
      "##ssss##",
      "##ssss##",
      "##ssss##",
      "##ssss##",
      "########",
      "########",
      "........",
      "........",
    ],
  },
  {
    // d — ascender on the right stem.
    rows: [
      "......##",
      "......##",
      "########",
      "########",
      "##....##",
      "##....##",
      "##ssss##",
      "##ssss##",
      "##ssss##",
      "##ssss##",
      "########",
      "########",
      "........",
      "........",
    ],
  },
  {
    // e — the final letter. Its upper counter stays clear: that gap is the hole the
    // lodger hides in, and HOLE in the new-session wordmark is its centre.
    rows: [
      "........",
      "........",
      "########",
      "########",
      "##....##",
      "##....##",
      "########",
      "########",
      "##......",
      "##......",
      "########",
      "########",
      "........",
      "........",
    ],
  },
]

/**
 * The whole wordmark as pin-board rows: one digit per cell, `1` shadow, `2` for the
 * first half ("teku"), `3` for the second ("code"). Built from the same grid, so a
 * tweak to a letter shows up in the pins too.
 */
export function pinRows(gap = 2): string[] {
  const rows: string[] = []

  for (let y = 0; y < CELL_ROWS; y += 1) {
    let line = ""

    PIN_GRID.forEach((glyph, index) => {
      if (index) line += ".".repeat(gap)

      const tone = index < 4 ? "2" : "3"

      for (let x = 0; x < CELL_COLUMNS; x += 1) {
        const cell = glyph.rows[y]?.[x] ?? "."
        line += cell === "#" ? tone : cell === "s" ? "1" : "."
      }
    })

    rows.push(line)
  }

  return rows
}

/** Cells across the whole wordmark, used to size the pin grid. */
export const WORDMARK_COLUMNS = PIN_GRID.length * CELL_COLUMNS + (PIN_GRID.length - 1) * 2

/**
 * The drawn wordmark, one entry per letter, in the 234×42 box: `cx` is the letter's pivot
 * (bottom centre, used by the new-session drop animation), `weak` the counter shadow behind
 * the ink, and `fill` the tone the letter is painted in.
 *
 * These are the designed letterforms, so every drawn wordmark — the new-session hero, the
 * splash, the settings header, the About page scramble — shares one source. The pin board
 * keeps the 78×14 raster above: pins need cells, not outlines.
 */
export const LETTERS = [
  { cx: 12, weak: "M9 12H15V30H9V12Z", stem: "M0 6H24V12H15V36H9V12H0V6Z", strong: false },
  { cx: 42, weak: "M54 24V30H36V24H54Z", stem: "M36 12V18H48V12H36ZM54 24H36V30H54V36H30V6H54V24Z", strong: false },
  { cx: 72, weak: "M66 24L72 18L78 30H72L66 24Z", stem: "M60 6H66V18L78 6H84L72 20L84 36H78L69 24L66 27V36H60V6Z", strong: false },
  { cx: 102, weak: "M96 30H108V36H96V30Z", stem: "M90 6H96V30H108V6H114V36H90V6Z", strong: false },
  { cx: 132, weak: "M144 30H126V18H144V30Z", stem: "M144 12H126V30H144V36H120V6H144V12Z", strong: true },
  { cx: 162, weak: "M168 30H156V18H168V30Z", stem: "M168 12H156V30H168V12ZM174 36H150V6H174V36Z", strong: true },
  { cx: 192, weak: "M198 30H186V18H198V30Z", stem: "M198 12H186V30H198V12ZM204 36H180V6H198V0H204V36Z", strong: true },
  { cx: 222, weak: "M234 24V30H216V24H234Z", stem: "M216 12V18H228V12H216ZM234 24H216V30H234V36H210V6H234V24Z", strong: true },
] as const
