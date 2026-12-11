// #154: the shared server update runner: the POST, the poll of the job's state, the plugin's
// deadlines, and one outcome. Obsidian-free: the plugin's ServerUpdate and the CLI's
// `geode update run` drive the same state machine; the callers own the UI and the settings.
import {
  fetchServerVersion,
  fetchUpdateStatus,
  type JobStatus,
  requestServerUpdate,
} from "./update-client.ts";
import { windowGlobal } from "./window.ts";
import {
  freshResult,
  notRun,
  updateExpired,
  type UpdateOutcome,
  updateOutcome,
} from "../ui/server-update-logic.ts";

/** Two seconds: the job takes seconds to minutes and every poll is two tiny reads. */
const POLL_MS = 2_000;

export type ServerUpdateTick = { status: JobStatus | null; version: string | null };

export type ServerUpdateRunResult = {
  outcome: UpdateOutcome;
  /** The POST's epoch: failure bookkeeping dates the request, not the result. */
  requestEpoch: number;
  /** The job's final word; absent when a deadline ended the run without one. */
  word?: string;
  resultEpoch?: number;
  /** The version the server runs now, when the result line names one. */
  version?: string;
};

/** The clock is the one test seam: unit tests drive the deadlines in milliseconds. */
export type UpdateClock = { now(): number; sleep(ms: number): Promise<void> };

const DEFAULT_CLOCK: UpdateClock = {
  now: () => Date.now(),
  sleep: (ms) =>
    new Promise((resolve) => {
      windowGlobal.setTimeout(resolve, ms);
    }),
};

export type ServerUpdateRunHandle = {
  /** Resolves with the outcome, or null when `cancel` ended the run. */
  done: Promise<ServerUpdateRunResult | null>;
  cancel: () => void;
};

export async function startServerUpdate(i: {
  serverUrl: string;
  deviceToken: string;
  adminToken: string;
  onTick?: (tick: ServerUpdateTick) => void;
  clock?: UpdateClock;
}): Promise<ServerUpdateRunHandle> {
  const clock = i.clock ?? DEFAULT_CLOCK;
  const requestEpoch = (await requestServerUpdate(i.serverUrl, i.adminToken)).epoch;
  const postedAt = clock.now();
  let lastResultAt = postedAt;
  let cancelled = false;
  let settle!: (result: ServerUpdateRunResult | null) => void;
  const done = new Promise<ServerUpdateRunResult | null>((resolve) => {
    settle = resolve;
  });

  const tick = async (): Promise<void> => {
    if (cancelled) return;
    // Both tolerate the restart: a failed read is one missed tick, not an error.
    const status = await fetchUpdateStatus(i.serverUrl, i.deviceToken).catch(() => null);
    const version = await fetchServerVersion(i.serverUrl).catch(() => null);
    // A cancel during those reads ends the run this tick belongs to.
    if (cancelled) return;
    i.onTick?.({ status, version });
    const result = freshResult(status, requestEpoch);
    if (result !== null) lastResultAt = clock.now();
    // The word is final, but the line names the version the server runs now: without one the
    // tick waits, and the deadline below still ends the wait.
    if (result !== null && result.word !== "running" && version !== null) {
      settle({
        outcome: updateOutcome(result.word, version),
        requestEpoch,
        word: result.word,
        resultEpoch: result.epoch,
        version,
      });
      return;
    }
    const now = clock.now();
    if (updateExpired({ sincePostMs: now - postedAt, sinceResultMs: now - lastResultAt })) {
      settle({ outcome: notRun(), requestEpoch });
      return;
    }
    await clock.sleep(POLL_MS);
    void tick();
  };
  void clock.sleep(POLL_MS).then(() => void tick());
  return {
    done,
    cancel: () => {
      cancelled = true;
      settle(null);
    },
  };
}
