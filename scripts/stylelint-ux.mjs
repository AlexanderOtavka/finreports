/**
 * Stylelint rules for the UX rules in AGENTS.md that can be read off the CSS:
 *
 * - ux/colors-in-tokens: a color is a token. Raw colors (#hex, rgb(), hsl(), oklch()…, white,
 *   black) only in a :root rule, where the light and dark values sit side by side; everywhere
 *   else, var(--…). A color written in place is the one that gets missed in dark mode.
 * - ux/reduced-motion: an animation that moves or grows (its keyframes change transform,
 *   translate, scale or rotate) has a calmer one, a fade or none, for the same selector under
 *   @media (prefers-reduced-motion: reduce), after it in the file (or the motion wins).
 *
 * The z-index rule is Stylelint's own, configured in stylelint.config.mjs.
 */
import stylelint from "stylelint";

const {
  createPlugin,
  utils: { report, ruleMessages },
} = stylelint;

const RAW_COLOR = /#[0-9a-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch)\(|\b(?:white|black)\b/i;
const MOVES = /\b(?:transform|translate|scale|rotate)\s*:/;
const REDUCED = /prefers-reduced-motion\s*:\s*reduce/;

const inRoot = (node) => {
  for (let p = node.parent; p; p = p.parent) if (p.type === "rule") return p.selectors.every((s) => s.trim().startsWith(":root"));
  return false;
};
const inReduced = (node) => {
  for (let p = node.parent; p; p = p.parent) if (p.type === "atrule" && p.name === "media" && REDUCED.test(p.params)) return true;
  return false;
};
const inKeyframes = (node) => {
  for (let p = node.parent; p; p = p.parent) if (p.type === "atrule" && /keyframes$/.test(p.name)) return true;
  return false;
};
const norm = (selector) => selector.replace(/\s+/g, " ").trim();

const colorsName = "ux/colors-in-tokens";
const colorsMessages = ruleMessages(colorsName, {
  rejected: (prop) => `A raw color in ${prop}: make it a token in :root (with its dark value) and use var(--…)`,
});
const colors = createPlugin(colorsName, (on) => (root, result) => {
  if (!on) return;
  root.walkDecls((decl) => {
    if (inRoot(decl) || !RAW_COLOR.test(decl.value)) return;
    report({ ruleName: colorsName, result, node: decl, message: colorsMessages.rejected(decl.prop), word: decl.value.match(RAW_COLOR)[0] });
  });
});
colors.ruleName = colorsName;
colors.messages = colorsMessages;

const motionName = "ux/reduced-motion";
const motionMessages = ruleMessages(motionName, {
  rejected: (selector, name) =>
    `${selector} animates with @keyframes ${name}, which moves: give ${selector} a fade or no animation under @media (prefers-reduced-motion: reduce), later in the file`,
});
const motion = createPlugin(motionName, (on) => (root, result) => {
  if (!on) return;
  const moving = new Set();
  root.walkAtRules(/keyframes$/, (at) => {
    if (MOVES.test(at.toString())) moving.add(at.params.trim());
  });
  // Where each selector is last calmed: a calmer rule earlier in the file loses to the motion.
  const calmed = new Map();
  root.walkDecls(/^animation(-name)?$/, (decl) => {
    if (inReduced(decl) && decl.parent.type === "rule") for (const s of decl.parent.selectors) calmed.set(norm(s), decl.source.start.offset);
  });
  root.walkDecls(/^animation(-name)?$/, (decl) => {
    if (inReduced(decl) || inKeyframes(decl) || decl.parent.type !== "rule") return;
    const name = decl.value.split(/[\s,]+/).find((w) => moving.has(w));
    if (!name) return;
    for (const s of decl.parent.selectors) {
      if (!(calmed.get(norm(s)) > decl.source.start.offset)) report({ ruleName: motionName, result, node: decl, message: motionMessages.rejected(norm(s), name), word: name });
    }
  });
});
motion.ruleName = motionName;
motion.messages = motionMessages;

export default [colors, motion];
