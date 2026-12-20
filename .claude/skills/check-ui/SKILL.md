---
name: check-ui
description: Use for any finreports change someone could see (styles.css, components, layout, copy on screen) before showing screenshots or calling it done. Covers running the app on sample data, the states and widths to check, the UX-rule checks, and the PR's before/after screenshots.
---

# Checking a UI change in finreports

The UX rules are in `AGENTS.md`. This is the routine that shows a change keeps them.

## 1. The cheap checks

```sh
nix develop -c npm run typecheck
nix develop -c npm run lint
```

The lint flags raw colors outside `:root`, z-index values that aren't a `--z-*` layer, and
motion with no reduced-motion fallback. Fix the CSS rather than disabling the rule: add the
token, the layer, or the fade.

## 2. Run the app

```sh
nix develop -c scripts/dev-sample.sh            # http://localhost:8099/reports/
BUILD=1 PORT=8100 nix develop -c scripts/dev-sample.sh
```

It runs in the foreground; start it in the background and stop it when you're done. It uses
the sample backend with no login, so everything on screen is fixture data and safe to put in
a screenshot. Rebuild (`BUILD=1`) after each change: it serves `dist/`.

## 3. Look at each state you touched, at each width, in light and dark

| Width | What it is |
| --- | --- |
| 390 × 844 | phone in the browser: tabs on top, compact filters (`< 600px`) |
| 393 × 852, safe areas 59/34 | phone, installed: glass tab bar at the bottom |
| 820 × 1180 | tablet: the rail (`≥ 768px`), every range on the bar (`≥ 600px`) |
| 1280 × 900 | desktop: the sidebar (`≥ 1200px`), two columns (`≥ 1000px`) |

| State | How to get there |
| --- | --- |
| A report | `/reports/?r=spending-by-category&range=12m` |
| Custom dates | `/reports/?from=2026-11-21&to=2026-12-20` (the calendar names them) |
| Range menu | click `[data-testid=range-more]` |
| Accounts menu | click `[data-testid=accounts-toggle]` |
| Search | click `[data-testid=search-open]`, type `trader` |
| A transaction | click a `[data-testid=txn]` (the sheet) |
| Rules | `/reports/?r=rules-builder` |
| Monthly report | `/reports/?r=monthly-trend&range=12m` |

If a `ui-alignment` skill is available, run its check on every state you changed, in light and
dark, at a phone and a desktop width, and fix what it flags before showing anything. Screenshots
from a headless browser don't show 1–2px misalignment on a phone.

## 4. The behaviour checks

```sh
nix develop -c npm run smoke                                    # all viewports
SMOKE_VIEWPORTS=phone nix develop -c node scripts/smoke.mjs     # after a build, one viewport
```

The smoke run walks the whole app and runs the UX checks in `scripts/ux-rules.mjs` on every
menu and date field it finds. Look at the screenshots in `smoke-output/<viewport>/` as well:
passing doesn't mean it looks right.

If you add a new kind of control that the existing checks can't see (a new popup pattern, an
input that commits as you type, a status line), add a check to `scripts/ux-rules.mjs`. Then
prove the check works: bring the bug back, watch the check fail, and restore the fix.

## 5. The pull request

- Before and after screenshots of what changed, in dark mode, at every width it affects. Add
  light mode too for a significant change.
- The repo is public. Take screenshots from the sample backend only, crop out browser chrome
  and the address bar, and never show real accounts, names, hosts or anything about the
  machine they were taken on.
- Say in the PR which UX rules the change touches, and how you checked each one.
