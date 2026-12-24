/**
 * Only the UX rules (AGENTS.md) that the CSS shows: not a style guide. The browser checks in
 * scripts/ux-rules.mjs cover what only a running page shows.
 */
export default {
  plugins: ["./scripts/stylelint-ux.mjs"],
  rules: {
    "ux/colors-in-tokens": true,
    "ux/reduced-motion": true,
    // Layers are named in :root (--z-*), so what lies over what is decided in one place; 0, 1
    // and -1 order siblings inside one component.
    "declaration-property-value-allowed-list": [
      { "z-index": ["/^var\\(--z-[a-z-]+\\)$/", "/^-?[01]$/", "auto"] },
      { message: (prop, value) => `z-index: ${value}: use a layer from :root (var(--z-…)), or add one there` },
    ],
  },
};
