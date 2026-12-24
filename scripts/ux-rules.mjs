/**
 * The UX rules (AGENTS.md), checked in the browser by the smoke run. Each check is written
 * against what the page does, not against one component, so a new menu or input added later is
 * held to the same rules without a test of its own:
 *
 * - checkPopovers: every button with aria-expanded opens a popover that lies over the page
 *   (nothing under it moves), shrinks to a fade under reduced motion, closes on Escape with the
 *   focus back on its button, and closes on a tap outside without that tap doing anything else.
 * - checkDateTyping: typing a whole date into a date field changes the report once, not on
 *   every digit.
 * - checkStill: an action (typing a search, say) leaves the page above the results where it was.
 * - checkPhoneChrome: on a phone, the top bar and the filters stay within their budget.
 */

function fail(message) {
  throw new Error(`UX rule broken: ${message}`);
}

/** Notes where every element with a test id is, to compare after an action. */
async function mark(page, root = "body") {
  await page.evaluate((root) => {
    const at = new Map();
    for (const el of document.querySelector(root).querySelectorAll("[data-testid]")) {
      const r = el.getBoundingClientRect();
      if (r.width || r.height) at.set(el, r.top + window.scrollY);
    }
    window.__uxMarks = at;
  }, root);
}

/** What moved since `mark`, leaving out what is inside `skip` (the popover itself). */
async function moved(page, skip = null) {
  return page.evaluate((skip) => {
    const out = [];
    for (const [el, top] of window.__uxMarks) {
      if (!el.isConnected || (skip && el.closest(skip))) continue;
      const r = el.getBoundingClientRect();
      if (!r.width && !r.height) continue;
      const now = r.top + window.scrollY;
      if (Math.abs(now - top) > 0.5) out.push(`${el.dataset.testid} ${top}→${now}`);
    }
    return out;
  }, skip);
}

/** Waits for any animation on the element to finish: a tap mid-animation misses. */
async function settled(locator) {
  await locator.evaluate((el) => Promise.all(el.getAnimations({ subtree: true }).map((a) => a.finished)));
}

const visiblePopover = (page) => page.locator(".popover").filter({ visible: true });

async function open(page, trigger) {
  await trigger.click();
  const pop = visiblePopover(page);
  await pop.first().waitFor();
  if ((await trigger.getAttribute("aria-expanded")) !== "true") fail(`${await name(trigger)} opened, but its aria-expanded is not true`);
  await settled(pop.first());
  return pop.first();
}

async function name(locator) {
  return (await locator.getAttribute("data-testid")) ?? (await locator.getAttribute("aria-label")) ?? "a button";
}

async function closed(page, trigger, how) {
  await visiblePopover(page).first().waitFor({ state: "detached", timeout: 2000 }).catch(() => fail(`${how} left the ${trigger} popover open`));
}

/**
 * A spot on the page, outside the popover and anything marked data-dismiss-pass, with something
 * there a tap would act on: the test that the closing tap does nothing else needs one.
 */
async function spotOutside(page) {
  return page.evaluate(() => {
    const pop = document.querySelector(".popover");
    const candidates = document.querySelectorAll("main a[href], main button, main [role=button], main [data-testid=ranked-row], main [data-testid=txn]");
    for (const el of candidates) {
      if (pop.contains(el) || el.closest("[data-dismiss-pass]")) continue;
      const r = el.getBoundingClientRect();
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      if (!r.width || y < 0 || y > innerHeight || x < 0 || x > innerWidth) continue;
      const hit = document.elementFromPoint(x, y);
      if (hit && el.contains(hit) && !pop.contains(hit)) return { x, y, what: el.dataset.testid ?? el.textContent.trim().slice(0, 30) };
    }
    return null;
  });
}

/** Counts the changes to the URL's query from now on, wherever they come from. */
async function countUrlChanges(page) {
  await page.evaluate(() => {
    window.__uxUrlChanges = 0;
    if (window.__uxUrlWatched) return;
    window.__uxUrlWatched = true;
    let last = location.search;
    const check = () => {
      if (location.search !== last) {
        last = location.search;
        window.__uxUrlChanges += 1;
      }
    };
    for (const fn of ["pushState", "replaceState"]) {
      const orig = history[fn];
      history[fn] = function (...args) {
        const out = orig.apply(this, args);
        check();
        return out;
      };
    }
    addEventListener("popstate", check);
  });
  return () => page.evaluate(() => window.__uxUrlChanges);
}

/**
 * Every menu: over the page, calm under reduced motion, Escape and a tap outside close it, and
 * that tap does nothing else. `touch` taps as a finger does.
 */
export async function checkPopovers(page, { touch = false } = {}) {
  const triggers = page.locator("button[aria-expanded]").filter({ visible: true });
  const count = await triggers.count();
  if (!count) fail("no menus found to check (button[aria-expanded])");
  for (let i = 0; i < count; i++) {
    const trigger = triggers.nth(i);
    const id = await name(trigger);
    if ((await trigger.getAttribute("aria-expanded")) === "true") {
      await page.keyboard.press("Escape");
      await closed(page, id, "Escape");
    }

    // Over the page: nothing outside it moves.
    await mark(page);
    const pop = await open(page, trigger);
    const position = await pop.evaluate((el) => getComputedStyle(el).position);
    if (position !== "absolute" && position !== "fixed") fail(`the ${id} popover is position: ${position}, in the page's flow instead of over it`);
    const shifted = await moved(page, ".popover");
    if (shifted.length) fail(`opening ${id} moved the page under it: ${shifted.slice(0, 5).join(", ")}`);

    // Escape, from inside: closed, the focus back on the button.
    await pop.evaluate((el) => (el.querySelector("button, input, a[href], [tabindex]") ?? el).focus());
    await page.keyboard.press("Escape");
    await closed(page, id, "Escape");
    if (!(await trigger.evaluate((el) => el === document.activeElement))) fail(`Escape closed ${id}, but the focus did not go back to its button`);

    // A tap outside: closed, and nothing else happens (no row opened, no drill, no sheet).
    await open(page, trigger);
    const spot = await spotOutside(page);
    if (!spot) fail(`nothing on the page outside the ${id} popover to tap`);
    const url = page.url();
    const dialogs = await page.locator("[role=dialog]").count();
    if (touch) await page.touchscreen.tap(spot.x, spot.y);
    else await page.mouse.click(spot.x, spot.y);
    await closed(page, id, `a tap outside (on ${spot.what})`);
    await page.waitForTimeout(150);
    if (page.url() !== url) fail(`the tap that closed ${id} also acted on ${spot.what}: ${url} → ${page.url()}`);
    if ((await page.locator("[role=dialog]").count()) !== dialogs) fail(`the tap that closed ${id} also opened a dialog from ${spot.what}`);

    // Reduced motion: it may fade, but it doesn't move or grow.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const calm = await open(page, trigger);
    // Read from the style sheets, not the running animation, which may be over already.
    const moving = await calm.evaluate((el) => {
      const names = getComputedStyle(el).animationName.split(",").map((n) => n.trim());
      const rules = [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules]);
      return rules.some(
        (r) => r instanceof CSSKeyframesRule && names.includes(r.name) && [...r.cssRules].some((k) => /\b(transform|translate|scale|rotate)\s*:/.test(k.cssText)),
      );
    });
    await page.keyboard.press("Escape");
    await closed(page, id, "Escape");
    await page.emulateMedia({ reducedMotion: "no-preference" });
    if (moving) fail(`the ${id} popover still moves under prefers-reduced-motion`);
  }
}

/**
 * Typing a whole date into each visible date field, a digit at a time: the report changes once
 * (when the date is whole), never for a half-typed one. Each field gets its own month and year
 * with another day.
 */
export async function checkDateTyping(page) {
  const fields = page.locator("input[type=date]").filter({ visible: true });
  const count = await fields.count();
  if (!count) fail("no date fields found to check");
  for (let i = 0; i < count; i++) {
    const field = fields.nth(i);
    const value = await field.inputValue();
    const [y, m, d] = value.split("-");
    const day = d === "15" ? "14" : "15";
    const changes = await countUrlChanges(page);
    await field.focus();
    for (const ch of `${m}${day}${y}`) {
      await page.keyboard.type(ch);
      await page.waitForTimeout(40);
    }
    await field.blur();
    await page.waitForTimeout(250);
    const n = await changes();
    if (n !== 1) fail(`typing ${m}/${day}/${y} into date field ${i + 1} changed the URL ${n} times (should be once, when the date is whole)`);
    if ((await field.inputValue()) !== `${y}-${m}-${day}`) fail(`date field ${i + 1} shows ${await field.inputValue()} after typing ${y}-${m}-${day}`);
  }
}

/**
 * `act` leaves everything with a test id in `within`, and what follows it, where it was: for
 * what should only change what is in the results, like typing a search. Where `act` opens
 * something on its own line (`room`: the search box on a phone), the page may move down by that
 * line and its gap, and no more. Waits for `act`, then a moment for anything late.
 */
export async function checkStill(page, what, act, { within = "[data-testid=controls]", room = null } = {}) {
  await mark(page, within);
  const nextTop = () =>
    page.evaluate((within) => {
      const next = document.querySelector(within).nextElementSibling;
      return next ? next.getBoundingClientRect().top + window.scrollY : null;
    }, within);
  const before = await nextTop();
  await act();
  await page.waitForTimeout(400);
  // Room only for a line of its own: in line with the rest, the new thing takes no height.
  const allowed = room
    ? await page.evaluate(
        ({ room, within }) => {
          const el = document.querySelector(room);
          if (!el) return 0;
          const box = el.getBoundingClientRect();
          const above = [...document.querySelector(within).querySelectorAll("[data-testid]")].filter((o) => !el.contains(o) && o.getBoundingClientRect().height > 1);
          const ownLine = above.length > 0 && above.every((o) => o.getBoundingClientRect().bottom <= box.top + 0.5 || o.getBoundingClientRect().top >= box.bottom - 0.5);
          return ownLine ? box.height : 0;
        },
        { room, within },
      )
    : 0;
  // A row gap, rounded up: what separates the new line from the one above it.
  const slack = allowed ? 8 : 0.5;
  const shifted = (await moved(page)).filter((m) => {
    const [from, to] = m.split(" ").at(-1).split("→").map(Number);
    return to - from > allowed + slack || to < from - 0.5;
  });
  const after = await nextTop();
  if (before !== null && (after - before > allowed + slack || after < before - 0.5)) shifted.push(`what follows ${within} ${before}→${after}, room for ${allowed}px`);
  if (shifted.length) fail(`${what} moved the page: ${shifted.slice(0, 5).join(", ")}`);
}

/**
 * On a phone, the top of the page is mostly the report: the top bar and the filters together no
 * taller than `budget` px, the filters on one line, the search at their right edge.
 */
export async function checkPhoneChrome(page, budget) {
  const m = await page.evaluate(() => {
    const controls = document.querySelector("[data-testid=controls]").getBoundingClientRect();
    const search = document.querySelector("[data-testid=search-open]")?.getBoundingClientRect();
    const rows = new Set([...document.querySelectorAll("[data-testid=controls] .filters > *")].filter((el) => el.getBoundingClientRect().height).map((el) => Math.round(el.getBoundingClientRect().top)));
    return { bottom: controls.bottom + window.scrollY, right: controls.right, searchRight: search?.right, lines: rows.size };
  });
  if (m.bottom > budget) fail(`the top bar and the filters take ${m.bottom}px on a phone, more than the ${budget}px budget`);
  if (m.lines > 1) fail(`the filters wrap onto ${m.lines} lines on a phone`);
  if (m.searchRight !== undefined && Math.abs(m.right - 12 - m.searchRight) > 1) fail(`the search is not at the filters' right edge (${m.searchRight} of ${m.right})`);
}
