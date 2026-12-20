import { useEffect, type RefObject } from "react";

/**
 * Closes a popover (the range menu, the accounts' list) on a tap outside it or Escape. The
 * refs are what counts as inside: the popover and the button that opens it, so the button's
 * own tap still toggles it.
 */
export function useDismiss(open: boolean, close: () => void, ...inside: RefObject<HTMLElement | null>[]): void {
  useEffect(() => {
    if (!open) return;
    const onClick = (e: MouseEvent) => {
      if (!inside.some((r) => r.current?.contains(e.target as Node))) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    // On the click, not the press: closing moves what is below, which would lose the tap.
    document.addEventListener("click", onClick);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("click", onClick);
      document.removeEventListener("keydown", onKey);
    };
    // The refs are stable; what they hold is read at the tap.
  }, [open, close]);
}
