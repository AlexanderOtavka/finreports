import { useEffect, useRef, useState, type InputHTMLAttributes } from "react";
import { typedDate } from "../format.js";

interface Props extends Omit<InputHTMLAttributes<HTMLInputElement>, "type" | "value" | "onChange"> {
  value: string;
  /** A whole date: picked, typed to the year's last digit, or settled by leaving the field. */
  onCommit(value: string): void;
}

/**
 * A date field that lets the typing finish before the report moves. A date picked from the
 * browser's picker counts at once; typed, it counts when the year gets its fourth digit (the
 * last thing typed), or when the field is left or Enter is pressed. Until then the report
 * stays put: no trip to the year 2 on the way to 2026, nor to January of the old year on the
 * way to a new one. Settled, two digits are this century's ("26" is 2026), and a year of three
 * goes back to the date the field had.
 */
export function DateInput({ value, onCommit, onBlur, onKeyDown, onPointerDown, ...rest }: Props) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  // Whether the changes come from the keyboard, digit by digit, rather than the picker.
  const typing = useRef(false);
  const commit = (date: string | null) => {
    typing.current = false;
    if (date && date !== value) onCommit(date);
    else setDraft(value);
  };
  return (
    <input
      {...rest}
      type="date"
      value={draft}
      onChange={(e) => {
        const next = e.target.value;
        // The year's fourth digit: a whole date whose year was short a moment ago. (Between a
        // month's two digits the field is empty, which is no short year.)
        const yearDone = yearOf(next) >= 1000 && yearOf(draft) < 1000;
        setDraft(next);
        if (!typing.current || yearDone) {
          const date = typedDate(next, false);
          if (date) commit(date);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") commit(typedDate(e.currentTarget.value, true));
        else if (e.key !== "Tab" && e.key !== "Escape") typing.current = true;
        onKeyDown?.(e);
      }}
      onPointerDown={(e) => {
        typing.current = false;
        onPointerDown?.(e);
      }}
      onBlur={(e) => {
        if (typing.current) commit(typedDate(e.target.value, true));
        onBlur?.(e);
      }}
    />
  );
}

/** The year of a field's value, or NaN when it is not a whole date. */
const yearOf = (value: string): number => {
  const m = /^(\d{4,})-\d{2}-\d{2}$/.exec(value);
  return m ? Number(m[1]) : NaN;
};
