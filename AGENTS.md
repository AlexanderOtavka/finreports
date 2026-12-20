# finreports: notes for coding agents

A phone-first PWA of finance reports (React 19 and ECharts, under `/reports/`) on a Fastify
server and PostgreSQL. All styles are in `src/web/styles.css`, built on the tokens in `:root`.
Run everything inside `nix develop -c …`.

- `npm run typecheck`, `npm run lint` (CSS), `npm test`, `npm run smoke` (builds, then drives
  the real app in Chromium at a phone, a desktop and an installed iPhone). `nix flake check`
  runs them all, as CI does.
- To look at the app: `scripts/dev-sample.sh` (sample data, no login). The `check-ui` skill in
  `.claude/skills/` has the whole routine for UI changes.

## UX rules

These came out of review. Each one names what enforces it; where a rule can't be checked
automatically, it's on you.

1. **Nothing moves unless the user moved it.** Transient things (menus, status lines,
   "loading" text) never push the page down, and the view never redraws from half-finished
   input. *Smoke: `checkPopovers`, `checkStill`.*
2. **Act on finished input, not each keystroke.** Typing over a field replaces it, and the
   report waits for a whole value (a date with its four-digit year; two digits mean this
   century, once the field is left). Use `DateInput` for dates. *Smoke: `checkDateTyping`.*
3. **Menus behave like native dropdowns.** A `.popover` lies over the page, positioned
   absolutely, and opens from a button with `aria-expanded`. It closes on Escape (focus goes
   back to the button) and on a tap outside, and that tap does nothing else. Taps on
   `[data-dismiss-pass]` areas (filters, tabs, top bar) still go through. Use `useDismiss`
   (`src/web/dismiss.ts`), trigger ref first. *Smoke: `checkPopovers`.*
4. **Motion is short and subtle, and calm under reduced motion.** Under
   `prefers-reduced-motion: reduce`, anything that slides or scales fades instead, or doesn't
   animate. *Lint: `ux/reduced-motion`; smoke: `checkPopovers`.*
5. **Collapse controls, not information.** A collapsed control still shows what it holds (the
   calendar names the range or the dates). The common choices stay visible, the rest sit one
   tap away, and everything shows when there's room. *Smoke: the range steps.*
6. **Every pixel on a phone earns its place.** No banners, and no line that repeats what's
   already on screen (put it in a visually hidden `aria-live` region instead). The filters sit
   on one line, with search at the right edge. *Smoke: `checkPhoneChrome` (a height budget).*
7. **One look across the tabs.** Use the same components, tokens and spacing everywhere, and
   keep fixed places fixed. Group things by what they mean (what needs a rule sits with the
   rules). Colors are `:root` tokens with a dark value, and z-index uses the `--z-*` layers.
   *Lint: `ux/colors-in-tokens` and the z-index list; review for the rest.*
8. **Check every form factor, light and dark, before calling it done.** Phone (<600px), rail
   (≥768px), sidebar (≥1200px), and the installed app. Measure vertical alignment in the
   target device's fonts if you have a tool for it. Before/after screenshots go in the PR.
   *The `check-ui` skill.*

A new menu, input or status line gets these checks for free if it follows the patterns above
(a `.popover` from an `aria-expanded` button, `input[type=date]` through `DateInput`). A new
kind of control needs a check of its own in `scripts/ux-rules.mjs`.
