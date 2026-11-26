/**
 * Epoch ms for an email's Date header, stored in `emails.date_ms`. The header
 * itself is RFC 2822 text ("Fri, 02 Oct 2026 08:24:30 -0700"), which SQLite can
 * neither parse nor sort chronologically: ORDER BY on it sorts by weekday name.
 * A missing or malformed header falls back to when the email was fetched.
 */
export function emailDateMs(dateHeader: string, fetchedAtMs: number): number {
  const ms = Date.parse(dateHeader);
  return Number.isNaN(ms) ? fetchedAtMs : ms;
}
