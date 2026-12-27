# Design system: tool UI

Recorded from the built system (tokens in `apps/web/src/styles/tokens.css`; see
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#styles) for how the CSS is organised). World: an open manila folder with
index-tab dividers. Mode: Operate. The landing and privacy pages (Persuade) are designed
separately with their own brief.

## Tokens

| Role                                      | Light                                   | Dark                  |
| ----------------------------------------- | --------------------------------------- | --------------------- |
| Band (folder edge, tabs strip) `--manila` | `#ecd38f`                               | `#c9a548`             |
| Ground `--manila-ground`                  | `#f6ebcb`                               | `#262117`             |
| Band/edge line `--manila-edge`            | `#b8953f`                               | `#d0aa48`             |
| Text on band `--on-manila`                | `#1b2130`                               | `#17140c`             |
| Sheet (work area) `--paper`               | `#ffffff`                               | `#191c24`             |
| Sheet edge `--paper-edge`                 | `#d9cba3`                               | `#4a4430`             |
| Ink / soft ink                            | `#1b2130` / `#464d5e`                   | `#efe8d6` / `#c4bca8` |
| Primary action                            | `#2747c7`                               | `#9db1ff`             |
| Danger / OK                               | `#a8231b` / `#22693a`                   | `#ffb4a8` / `#9fd9ae` |
| Index tabs 0-3                            | `#c13a22` `#2a7d45` `#2f5fd0` `#6f42b8` | lighter variants      |

Type: system UI stack, body 16px/1.5, h1 clamp 28-40px, tabular numerals for sizes and counts.
Spacing scale 4/8/12/16/24/32/48px. One radius (6px). One shadow (soft, offset) for sheets, plus a faint
`--tab-shadow` that lifts the active header tab (up and out, never below its edge). A faint paper
grain (`--grain`, an inline SVG noise tile) lies over the band and ground, never over sheets.

## Brand

The mark (a folder with a padlock shackle) and the traced "paperhold.app" wordmark live in
[docs/brand/](docs/brand/README.md) as editable SVGs, with colour, inverted and one-colour variants.
The header draws the full mark inline (`Logo.tsx`): ink follows `--on-manila`, the folder keeps
`--logo-folder` / `--logo-folder-back`. On the home page a folder tab rises behind the mark and joins the
page (where the mark shares the tab row); on that ground the lettering takes `--ink`, so dark mode
shows the inverted variant. `favicon.svg` and `favicon.ico` come from the pack; app
icons, Open Graph images and the landing screenshot are regenerated from them with `pnpm images`.

## Components

- **Band and folder tabs**: the header is the folder edge. It holds **Open a PDF** (a solid ink
  button, to the workspace), **All tools** (a disclosure: button plus grouped links, Escape closes)
  and **Is it private?**. The current page's tab takes the ground colour and joins the page below
  it. While the workspace has a file open only the logo and theme button stay, so there is one list
  of tools and none of it closes the file.
- **Workspace tools**: three headed groups, by what the tool is for (Edit and sign, Pages, Export,
  the last next to Download). Labels say what happens to the open PDF, so a tool can have another
  name than its own page (Add PDFs, not Merge), and its panel's heading and any text that points to
  it use the same label. A tool closed for now is dashed and dimmed but still opens, to say why. On
  narrow or short screens the list folds into **Change tool** once a tool is open, and Download never
  leaves the screen for it.
- **Sheet**: white work area with hairline edge and soft shadow; one per step ("1. Add PDFs",
  "2. Merge"). On screens 64rem and wider the steps sit side by side and the run step is sticky.
- **Drop sheet**: a real file input styled as a dashed manila pocket; focus ring on the pocket.
- **File sheets with index tabs**: each file is a row with a coloured, numbered tab. Colour is
  stable per file (identity), the number is its position (order). Reorder by drag or by the
  up/down buttons (keyboard); removal is a button; changes are announced politely.
- **Stamps**: results and errors are stamped onto the sheet (outlined, tinted), never toasts.
- **Run step**: primary button, then a progress bar with Cancel, then the stamp and downloads.

## Rules

- Every colour through a token; dark mode redefines tokens only, under `:root[data-theme='dark']`.
  `public/theme.js` sets `data-theme` before first paint: the choice saved by the header toggle,
  else light (the default for everyone, whatever the system setting).
- No modals for tasks; the privacy note is always visible under the tool name.
- Colour fades carry state; movement is removed under `prefers-reduced-motion`.
- Touch targets 44px minimum for row actions and buttons.
