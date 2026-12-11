// #149: twin conflicts list and resolve against real Obsidian.
import { expect, test } from "@playwright/test";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import path from "node:path";
import {
  launchTwinPair,
  readTwinFile,
  waitForTwinFile,
  waitForTwinMissing,
  writeTwinFile,
} from "../fixtures/twin";
import { commitPath, upsertVaultFile } from "../helpers/geode";

const PASSPHRASE = "twin-conflicts-passphrase";
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

async function createTwinConflict(
  pair: Awaited<ReturnType<typeof launchTwinPair>>,
  notePath: string,
  base: string,
  aEdit: string,
  twinEdit: string,
): Promise<string> {
  const { A, twin } = pair;
  await upsertVaultFile(A, notePath, base);
  await commitPath(A, notePath);
  await waitForTwinFile(twin.twinDir, notePath, base);

  await twin.stopWatch(0);
  await upsertVaultFile(A, notePath, aEdit);
  await commitPath(A, notePath);
  await writeTwinFile(twin.twinDir, notePath, twinEdit);
  await twin.startWatch();

  let conflictPath = "";
  await expect
    .poll(
      async () => {
        const res = await twin.runCli(["conflicts"]);
        if (res.code !== 0 || !res.stdout.trim()) return "";
        const match = res.stdout
          .trimEnd()
          .split("\n")
          .map((l) => l.split("\t"))
          .find((cols) => cols[1] === notePath);
        conflictPath = match?.[0] ?? "";
        return conflictPath;
      },
      { timeout: 30_000, message: `conflict for ${notePath} appears in geode conflicts` },
    )
    .not.toBe("");
  return conflictPath;
}

test("twin conflicts: list TSV, daemon lock, keep-conflict with uncommitted edit, keep-both, remove, keep-original", async () => {
  test.slow();
  const pair = await launchTwinPair({ passphrase: PASSPHRASE });
  const { A, twin } = pair;

  try {
    /* 1. Real conflict -> 7-col TSV under watch, daemon-lock refusal, uncommitted edit -> keep-conflict */
    const p1 = "notes/c1.md";
    const c1 = await createTwinConflict(
      pair,
      p1,
      "line 1\nbase\nline 3\n",
      "line 1\nA edit 1\nline 3\n",
      "line 1\ntwin edit 1\nline 3\n",
    );

    const list1 = await twin.runCli(["conflicts"]);
    expect(list1.code).toBe(0);
    const cols1 = list1.stdout.trimEnd().split("\n")[0].split("\t");
    expect(cols1).toHaveLength(7);
    expect(cols1[0]).toBe(c1);
    expect(cols1[1]).toBe(p1);
    expect(cols1[2]).toBe("different");
    expect(cols1[3]).toBe("device-A");
    expect(cols1[4]).toMatch(ISO_RE);
    expect(cols1[5]).toBe("twin");
    expect(cols1[6]).toMatch(ISO_RE);

    const locked = await twin.runCli(["conflicts", "resolve", c1, "keep-conflict"]);
    expect(locked.code).toBe(1);

    await twin.stopWatch(0);
    const uncommitted = "line 1\nuncommitted twin edit\nline 3\n";
    await writeTwinFile(twin.twinDir, p1, uncommitted);

    const resKeepConf = await twin.runCli(["conflicts", "resolve", c1, "keep-conflict"]);
    expect(resKeepConf.code).toBe(0);
    expect(resKeepConf.stdout).toContain("kept conflict");

    expect(await readTwinFile(twin.twinDir, p1)).toBe("line 1\ntwin edit 1\nline 3\n");
    await waitForTwinMissing(twin.twinDir, c1);
    await expect
      .poll(() => A.readVaultFile(p1), {
        timeout: 30_000,
        message: "Obsidian A gets keep-conflict",
      })
      .toBe("line 1\ntwin edit 1\nline 3\n");
    await expect
      .poll(
        () => A.eval<boolean>(`app.vault.getAbstractFileByPath(${JSON.stringify(c1)}) === null`),
        { timeout: 30_000, message: "Obsidian A drops conflict1" },
      )
      .toBe(true);

    const hist1 = await twin.runCli(["history", p1]);
    expect(hist1.code).toBe(0);
    const histRows = hist1.stdout.trimEnd().split("\n").map((l) => l.split("\t"));
    expect(histRows.length).toBeGreaterThanOrEqual(4);
    const preResolveShow = await twin.runCli(["show", p1, histRows[1][0]]);
    expect(preResolveShow.code).toBe(0);
    expect(preResolveShow.stdout).toBe(uncommitted);

    const trash1 = await twin.runCli(["trash"]);
    expect(trash1.code).toBe(0);
    expect(trash1.stdout).toContain(c1);

    const act = await twin.runCli(["activity"]);
    expect(act.code).toBe(0);
    expect(act.stdout).toContain("Resolved · kept conflict");

    /* 2. Real conflict -> keep-both */
    await twin.startWatch();
    const p2 = "notes/c2.md";
    const c2 = await createTwinConflict(
      pair,
      p2,
      "line 1\nbase 2\nline 3\n",
      "line 1\nA edit 2\nline 3\n",
      "line 1\ntwin edit 2\nline 3\n",
    );
    await twin.stopWatch(0);
    const resKeepBoth = await twin.runCli(["conflicts", "resolve", c2, "keep-both"]);
    expect(resKeepBoth.code).toBe(0);
    expect(resKeepBoth.stdout).toContain("kept both");
    const keptPath = "notes/c2 (kept conflict).md";
    await waitForTwinFile(twin.twinDir, keptPath, "line 1\ntwin edit 2\nline 3\n");
    await expect
      .poll(() => A.readVaultFile(keptPath), {
        timeout: 30_000,
        message: "Obsidian A gets kept-both",
      })
      .toBe("line 1\ntwin edit 2\nline 3\n");
    await expect
      .poll(
        () => A.eval<boolean>(`app.vault.getAbstractFileByPath(${JSON.stringify(c2)}) === null`),
        { timeout: 30_000, message: "Obsidian A drops conflict2" },
      )
      .toBe(true);

    /* 3. Identical conflict (CRLF) -> drift refusal -> remove */
    await twin.startWatch();
    const p3 = "notes/c3.md";
    await upsertVaultFile(A, p3, "same line\n");
    await commitPath(A, p3);
    await waitForTwinFile(twin.twinDir, p3, "same line\n");
    await twin.stopWatch(0);

    const c3 = "notes/c3 (conflict Laptop B 2026-10-12 140205).md";
    await writeTwinFile(twin.twinDir, c3, "same line\r\n");
    expect((await twin.runCli(["sync"])).code).toBe(0);

    const list3 = await twin.runCli(["conflicts"]);
    expect(list3.code).toBe(0);
    expect(list3.stdout).toContain(`${c3}\t${p3}\tidentical\t`);

    await writeTwinFile(twin.twinDir, c3, "drifted\n");
    const driftFail = await twin.runCli(["conflicts", "resolve", c3, "remove"]);
    expect(driftFail.code).toBe(1);
    expect(existsSync(path.join(twin.twinDir, c3))).toBe(true);

    await writeTwinFile(twin.twinDir, c3, "same line\r\n");
    expect((await twin.runCli(["sync"])).code).toBe(0);
    const removeOk = await twin.runCli(["conflicts", "resolve", c3, "remove"]);
    expect(removeOk.code).toBe(0);
    expect(removeOk.stdout).toContain("removed conflict");
    await waitForTwinMissing(twin.twinDir, c3);
    await expect
      .poll(
        () => A.eval<boolean>(`app.vault.getAbstractFileByPath(${JSON.stringify(c3)}) === null`),
        { timeout: 30_000, message: "Obsidian A drops conflict3" },
      )
      .toBe(true);

    /* 4. keep-original + missing-original refusal */
    await twin.startWatch();
    const p4 = "notes/c4.md";
    const c4 = await createTwinConflict(
      pair,
      p4,
      "line 1\nbase 4\nline 3\n",
      "line 1\nA edit 4\nline 3\n",
      "line 1\ntwin edit 4\nline 3\n",
    );
    await twin.stopWatch(0);
    const resKeepOrig = await twin.runCli(["conflicts", "resolve", c4, "keep-original"]);
    expect(resKeepOrig.code).toBe(0);
    expect(resKeepOrig.stdout).toContain("kept original");
    expect(await readTwinFile(twin.twinDir, p4)).toBe("line 1\nA edit 4\nline 3\n");
    await waitForTwinMissing(twin.twinDir, c4);
    await expect
      .poll(
        () => A.eval<boolean>(`app.vault.getAbstractFileByPath(${JSON.stringify(c4)}) === null`),
        { timeout: 30_000, message: "Obsidian A drops conflict4" },
      )
      .toBe(true);

    const p5 = "notes/c5.md";
    const c5 = "notes/c5 (conflict Laptop B 2026-10-12 140300).md";
    await writeTwinFile(twin.twinDir, p5, "orig 5\n");
    await writeTwinFile(twin.twinDir, c5, "alt 5\n");
    expect((await twin.runCli(["sync"])).code).toBe(0);
    await rm(path.join(twin.twinDir, p5));
    const missingOrigFail = await twin.runCli(["conflicts", "resolve", c5, "keep-original"]);
    expect(missingOrigFail.code).toBe(1);
    expect(existsSync(path.join(twin.twinDir, c5))).toBe(true);
    const list5 = await twin.runCli(["conflicts"]);
    expect(list5.code).toBe(0);
    expect(list5.stdout.trimEnd().split("\n")[0].split("\t")[4]).toBe("-");

    expect(await A.consoleErrors()).toEqual([]);
  } finally {
    await pair.stop();
  }
});
