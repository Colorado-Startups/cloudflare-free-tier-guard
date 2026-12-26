// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../tools/check-dashes.mjs");

function runCheck(cwd) {
  return spawnSync(process.execPath, [SCRIPT, cwd], { encoding: "utf8" });
}

test("check-dashes ignores untracked files, checks unstaged tracked edits, and skips deleted tracked files (#26)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "check-dashes-"));
  try {
    execFileSync("git", ["init"], { cwd: dir, stdio: "ignore" });
    const tracked = path.join(dir, "clean.md");
    fs.writeFileSync(tracked, "Clean tracked text.\n", "utf8");
    execFileSync("git", ["add", "clean.md"], { cwd: dir, stdio: "ignore" });

    // Untracked file with em dash and spaced en dash is ignored.
    fs.writeFileSync(path.join(dir, "scratch.md"), "Bad \u2014 dash and \u2013 dash.\n", "utf8");
    const cleanRes = runCheck(dir);
    assert.equal(cleanRes.status, 0);
    assert.match(cleanRes.stdout, /check-dashes: 0 finding\(s\)/);

    // Unstaged em dash in tracked file fails.
    fs.writeFileSync(tracked, "Now has \u2014 em dash.\n", "utf8");
    const emRes = runCheck(dir);
    assert.equal(emRes.status, 1);
    assert.match(emRes.stderr, /clean\.md:1/);

    // Unstaged spaced en dash in tracked file fails.
    fs.writeFileSync(tracked, "Now has \u2013 en dash.\n", "utf8");
    const enRes = runCheck(dir);
    assert.equal(enRes.status, 1);
    assert.match(enRes.stderr, /clean\.md:1/);

    // Unstaged deletion of tracked file does not throw ENOENT.
    fs.unlinkSync(tracked);
    const delRes = runCheck(dir);
    assert.equal(delRes.status, 0);
    assert.match(delRes.stdout, /check-dashes: 0 finding\(s\)/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
