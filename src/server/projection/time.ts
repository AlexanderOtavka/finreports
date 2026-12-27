/**
 * Times in the projection are ISO strings in UTC with microseconds (Postgres's precision), so
 * that two decisions in the same millisecond still compare in the order they were made, and
 * plain string comparison orders them.
 */
export function isoUs(t: Date | string): string {
  const s = typeof t === "string" ? t : t.toISOString();
  const m = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?Z$/.exec(s);
  if (m) return `${m[1]}.${(m[2] ?? "").padEnd(6, "0").slice(0, 6)}Z`;
  return isoUs(new Date(s).toISOString());
}

/** SQL for a timestamptz column as `isoUs` writes it. */
export function isoSql(column: string): string {
  return `to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;
}
