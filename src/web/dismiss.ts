import { useEffect, type RefObject } from "react";

/**
 * Closes a popover (the range menu, the accounts' list) on a press outside it, focus moving out
 * of it, or Escape. The refs are what counts as inside: the button that opens it, first, and the
 * popover, so the button's own tap still toggles it. Escape from inside puts the focus back on
 * the button, as a native menu does.
 *
 * Like a native menu, the press that closes it does nothing else: the popover lies over the
 * page, and a tap meant to put it away shouldn't open a row hidden under it. Taps on what it never
 * covers (marked data-dismiss-pass: the filters it hangs from, the tabs, the top bar) still go
 * through: 1Y while the calendar is open is 1Y.
 */
export function useDismiss(
  open: boolean,
  close: () => void,
  trigger: RefObject<HTMLElement | null>,
  ...popover: RefObject<HTMLElement | null>[]
): void {
  useEffect(() => {
    if (!open) return;
    const inside = [trigger, ...popover];
    const outside = (target: EventTarget | null) => !inside.some((r) => r.current?.contains(target as Node));
    const onDown = (e: PointerEvent) => {
      if (!outside(e.target)) return;
      if (!(e.target instanceof Element && e.target.closest("[data-dismiss-pass]"))) swallowNextClick();
      close();
    };
    const onFocus = (e: FocusEvent) => {
      if (outside(e.target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (!outside(document.activeElement)) trigger.current?.focus();
      close();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("focusin", onFocus);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("focusin", onFocus);
      document.removeEventListener("keydown", onKey);
    };
    // The refs are stable; what they hold is read at the tap.
  }, [open, close]);
}

/** Eats the click that ends this press, if there is one: a press that turns into a scroll has none. */
function swallowNextClick(): void {
  const swallow = (e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
  };
  const done = () => {
    // The click comes after the release, in the same turn.
    setTimeout(() => document.removeEventListener("click", swallow, true), 0);
    document.removeEventListener("pointerup", done, true);
    document.removeEventListener("pointercancel", done, true);
  };
  document.addEventListener("click", swallow, true);
  document.addEventListener("pointerup", done, true);
  document.addEventListener("pointercancel", done, true);
}
