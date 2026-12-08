import { type LogEntry } from "../plumbing/log.ts";

/** Level filter for the Logs section: All / Warnings / Errors. */
export type LogFilter = "all" | "warn" | "error";

export const LOG_FILTERS: ReadonlyArray<{ id: LogFilter; label: string }> = [
  { id: "all", label: "All" },
  { id: "warn", label: "Warnings" },
  { id: "error", label: "Errors" },
];

/** The log box renders at most this many newest lines. */
export const LOG_LINE_LIMIT = 200;

/** Filter log entries by level; "all" keeps everything (exact match per tab). */
export function filterLogEntries(entries: LogEntry[], filter: LogFilter): LogEntry[] {
  if (filter === "all") return entries;
  return entries.filter((e) => e.level === filter);
}

/** User-facing connection word for a transport state. */
export function connectionLabel(state: string): string {
  switch (state) {
    case "live":
    case "connected":
      return "Connected";
    case "syncing":
      return "Syncing";
    case "connecting":
      return "Connecting";
    case "blocked":
      return "Blocked";
    default:
      return "Disconnected";
  }
}

/** "Connected · seq 1284 · 2 pending": one muted details line. */
export function logDetailsText(details: { state: string; seq: number; pending: number }): string {
  return `${details.state} · seq ${details.seq} · ${details.pending} pending`;
}

function stringifyField(v: unknown): string {
  if (typeof v === "string") return v;
  if (typeof v === "number" || typeof v === "boolean") return String(v);
  try {
    return JSON.stringify(v);
  } catch {
    return String(v);
  }
}

const pad2 = (n: number): string => String(n).padStart(2, "0");

/** Build a single-line log entry string, the time in the device's zone. */
export function formatLogLine(entry: LogEntry): string {
  const d = new Date(entry.ts);
  const ts = `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  const base = `[${ts}] [${entry.level}] ${entry.msg}`;
  const keys = Object.keys(entry.fields);
  if (keys.length === 0) return base;
  const fields = keys.map((k) => `${k}=${stringifyField(entry.fields[k])}`).join(" ");
  return `${base} · ${fields}`;
}

/** "Times: Europe/Zurich (UTC+1)": matches a pasted log against UTC server logs. */
function zoneHeader(): string {
  const east = -new Date().getTimezoneOffset();
  const abs = Math.abs(east);
  const minutes = abs % 60 ? `:${pad2(abs % 60)}` : "";
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `Times: ${zone} (UTC${east < 0 ? "-" : "+"}${Math.floor(abs / 60)}${minutes})`;
}

/** The zone header, then one line per entry. Empty input → "". */
export function formatLogExport(entries: LogEntry[]): string {
  if (entries.length === 0) return "";
  return [zoneHeader(), ...entries.map(formatLogLine)].join("\n");
}
