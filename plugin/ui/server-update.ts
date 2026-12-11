import { App, Notice } from "obsidian";
import type { PluginSettings } from "../plumbing/settings-types.ts";
import { type ServerUpdateRunHandle, startServerUpdate } from "../plumbing/server-update-run.ts";
import { fetchUpdateStatus } from "../plumbing/update-client.ts";
import { isAdminAuthFailure } from "../plumbing/errors.ts";
import { formatError, log } from "../plumbing/log.ts";
import { withAdminToken } from "./admin-token-modal.ts";
import { ServerUpdateModal } from "./server-update-modal.ts";
import {
  INITIAL_FAILURE_STATE,
  noteJobStatus,
  noteUpdateFailure,
  noteUpdateSuccess,
  noticeDue,
  notRun,
  SERVER_UPDATE_COMMAND,
  type ServerUpdateInput,
  UPDATE_BUTTON,
  UPDATE_NO_JOB,
  UPDATE_NOTICE,
  UPDATE_TOKEN_MESSAGE,
  UPDATE_TOKEN_TITLE,
  type UpdateFailureState,
  type UpdateOutcome,
} from "./server-update-logic.ts";

export type ServerUpdateState =
  | { kind: "idle" }
  | { kind: "running" }
  | { kind: "done"; outcome: UpdateOutcome };

/** Everything the run reads from the plugin; the dialog and the Status row render its state. */
export type ServerUpdateHost = {
  app: App;
  settings: () => Pick<PluginSettings, "serverUrl" | "deviceToken" | "updateNoticeVersion">;
  saveSettings: () => Promise<void>;
  ownVersion: () => string;
  adminToken: () => string | null;
  setAdminToken: (token: string | null) => void;
  /** The state changed: re-describe the Status row in place. */
  onChange: () => void;
  /** #51: the server finished updating; resume sync if it was blocked. */
  onUpdated: (word: string, version: string) => void;
};

/** #44/#51: runs one server update and reports it. Dialog-scoped state, plugin-scoped run:
 * closing the dialog hides it, the polling and the row keep going. */
export class ServerUpdate {
  state: ServerUpdateState = { kind: "idle" };
  /** A heartbeat younger than three minutes; null until the first read answers. */
  jobInstalled: boolean | null = null;
  private failure: UpdateFailureState = INITIAL_FAILURE_STATE;
  private modal: ServerUpdateModal | null = null;
  private runHandle: ServerUpdateRunHandle | null = null;

  constructor(private host: ServerUpdateHost) {}

  get lastUpdateFailed(): boolean {
    return this.failure.failed;
  }

  isRunning(): boolean {
    return this.state.kind === "running";
  }

  /** What the Status row describes: the run's own state plus what the plugin knows of versions. */
  input(server: string | null, refused: boolean): ServerUpdateInput {
    return {
      own: this.host.ownVersion(),
      server,
      refused,
      updating: this.isRunning(),
      lastUpdateFailed: this.failure.failed,
    };
  }

  /** hello_ack: refresh the job's state, and say once per plugin version that it can update. */
  async serverVersionReported(serverVersion: string): Promise<void> {
    await this.refreshJob();
    const own = this.host.ownVersion();
    const settings = this.host.settings();
    if (!noticeDue({ own, server: serverVersion, seenVersion: settings.updateNoticeVersion })) {
      return;
    }
    // Remembered on show, not on click: a dismissed notice does not come back every launch.
    settings.updateNoticeVersion = own;
    void this.host.saveSettings();
    this.showNotice();
  }

  /** Re-read the job's heartbeat and last result: the dialog and row both depend on them. */
  async refreshJob(): Promise<void> {
    const { serverUrl, deviceToken } = this.host.settings();
    const status = await fetchUpdateStatus(serverUrl, deviceToken)
      .catch((e) => {
        // Unreachable keeps what we knew; the row offers the update that finds out.
        log.warn("server update status failed", { error: formatError(e) });
        return null;
      });
    if (status === null) return;
    this.jobInstalled = status.installed;
    this.failure = noteJobStatus(this.failure, status.result);
    this.host.onChange();
  }

  /** The dialog: confirm (or command when no host job), then admin token, then the run. */
  prompt(): void {
    // A run is going: reopen it. Resetting to idle here would orphan it (no polling, no
    // "Updating the server." on the row) and leave a second request one click away.
    if (this.state.kind !== "running") {
      this.state = this.jobInstalled === false
        ? {
          kind: "done",
          outcome: { text: UPDATE_NO_JOB, showCommand: true, showWhatsNew: true },
        }
        : { kind: "idle" };
    }
    this.openModal();
  }

  /** One dialog for the whole run: the token prompt closes over it, then progress opens it again. */
  private openModal(): void {
    this.modal?.close();
    this.modal = new ServerUpdateModal(this.host.app, this);
    this.modal.open();
  }

  /** Confirmed: the session's admin token first, then the request. */
  confirm(): void {
    this.modal?.close();
    withAdminToken(
      {
        app: this.host.app,
        serverUrl: this.host.settings().serverUrl,
        getAdminToken: () => this.host.adminToken(),
        setAdminToken: (token) => this.host.setAdminToken(token),
      },
      { title: UPDATE_TOKEN_TITLE, message: UPDATE_TOKEN_MESSAGE },
      (token) => void this.run(token),
    );
  }

  /** The dialog was closed: the run keeps going and the row says so. */
  modalClosed(modal: ServerUpdateModal): void {
    if (this.modal === modal) this.modal = null;
  }

  copyCommand(): void {
    void navigator.clipboard.writeText(SERVER_UPDATE_COMMAND)
      .then(() => new Notice("Copied to clipboard."))
      .catch(() => new Notice("Copy failed."));
  }

  /** Plugin unload: the run belongs to the session, so its polling and dialog go with it. */
  dispose(): void {
    this.runHandle?.cancel();
    this.runHandle = null;
    this.modal?.close();
    this.modal = null;
    // A tick already awaiting its reads belongs to the session this unload ends.
    this.state = { kind: "idle" };
  }

  private async run(adminToken: string): Promise<void> {
    this.state = { kind: "running" };
    this.openModal();
    const { serverUrl, deviceToken } = this.host.settings();
    let handle: ServerUpdateRunHandle;
    try {
      handle = await startServerUpdate({
        serverUrl,
        deviceToken,
        adminToken,
        onTick: (tick) => {
          if (tick.status?.result) {
            this.failure = {
              ...this.failure,
              lastResultEpoch: Math.max(this.failure.lastResultEpoch, tick.status.result.epoch),
            };
          }
        },
      });
    } catch (e) {
      // A rotated admin token answers 401: drop it and ask again rather than ending the run.
      if (isAdminAuthFailure(e)) {
        this.host.setAdminToken(null);
        this.state = { kind: "idle" };
        this.confirm();
        return;
      }
      log.warn("server update request failed", { error: formatError(e) });
      this.finish(notRun(), 0);
      return;
    }
    this.runHandle = handle;
    // A dispose during the POST await left nothing to cancel: end the run here instead of
    // leaving it polling after the unload (the old poll() stopped at the next tick).
    if (this.state.kind !== "running") handle.cancel();
    void handle.done.then((result) => {
      this.runHandle = null;
      // A dispose during the run ended it; a newer one cannot start while this runs.
      if (result === null || this.state.kind !== "running") return;
      this.finish(
        result.outcome,
        result.requestEpoch,
        result.word,
        result.resultEpoch,
        result.version,
      );
    });
  }

  private finish(
    outcome: UpdateOutcome,
    requestEpoch: number,
    word?: string,
    resultEpoch?: number,
    version?: string,
  ): void {
    if (outcome.showCommand) {
      this.failure = noteUpdateFailure(this.failure, requestEpoch);
    } else if (word === "updated" || word === "up-to-date") {
      this.failure = noteUpdateSuccess(this.failure, resultEpoch ?? 0);
    }
    this.state = { kind: "done", outcome };
    this.repaint();
    if (version && (word === "updated" || word === "up-to-date")) {
      this.host.onUpdated(word, version);
    }
    // The heartbeat and the result both moved: the row's control follows.
    void this.refreshJob();
  }

  private repaint(): void {
    this.modal?.render();
    this.host.onChange();
  }

  /** The one time notice: opens the dialog (confirm when job is installed, command when not). */
  private showNotice(): void {
    const notice = new Notice(UPDATE_NOTICE, 0);
    const cta = notice.containerEl
      .createDiv({ cls: "notice-button-container" })
      .createDiv({ cls: "notice-cta", text: UPDATE_BUTTON });
    cta.addEventListener("click", () => {
      notice.hide();
      this.prompt();
    });
  }
}
