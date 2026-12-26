// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const REPO_ROOT = process.cwd();
const SCAN_SCRIPT = join(REPO_ROOT, "tools/secret_scan.sh");
const WORKFLOW_PATH = join(REPO_ROOT, ".github/workflows/secret-scan.yml");

function createStubGitleaks(dir, argsFile, exitCode = 0) {
  const stub = join(dir, "gitleaks-stub.sh");
  writeFileSync(
    stub,
    `#!/usr/bin/env bash\nprintf '%s\\n' "$@" > "${argsFile}"\nexit ${exitCode}\n`,
    "utf8",
  );
  chmodSync(stub, 0o755);
  return stub;
}

test("secret_scan.sh passes explicit --config when GITLEAKS_CONFIG is set (#18)", () => {
  const temp = mkdtempSync(join(tmpdir(), "cfg-secret-scan-"));
  try {
    const argsFile = join(temp, "args.txt");
    const cfgFile = join(temp, "trusted.toml");
    writeFileSync(cfgFile, "[extend]\nuseDefault = true\n", "utf8");
    const stub = createStubGitleaks(temp, argsFile, 0);

    const res = spawnSync("bash", [SCAN_SCRIPT, REPO_ROOT], {
      env: { ...process.env, GITLEAKS: stub, GITLEAKS_CONFIG: cfgFile },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const args = readFileSync(argsFile, "utf8").trim().split("\n");
    const configIdx = args.indexOf("--config");
    assert.ok(configIdx !== -1, `expected --config in args: ${args.join(" ")}`);
    assert.equal(args[configIdx + 1], cfgFile);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("secret_scan.sh fails closed with exit 2 when GITLEAKS_CONFIG is missing (#18)", () => {
  const temp = mkdtempSync(join(tmpdir(), "cfg-secret-scan-missing-"));
  try {
    const argsFile = join(temp, "args.txt");
    const missingCfg = join(temp, "does-not-exist.toml");
    const stub = createStubGitleaks(temp, argsFile, 0);

    const res = spawnSync("bash", [SCAN_SCRIPT, REPO_ROOT], {
      env: { ...process.env, GITLEAKS: stub, GITLEAKS_CONFIG: missingCfg },
      encoding: "utf8",
    });
    assert.equal(res.status, 2);
    assert.equal(existsSync(argsFile), false, "gitleaks must not run when GITLEAKS_CONFIG is missing");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("secret_scan.sh omits --config when GITLEAKS_CONFIG is unset and fails closed when empty (#18)", () => {
  const temp = mkdtempSync(join(tmpdir(), "cfg-secret-scan-env-"));
  try {
    const unsetArgsFile = join(temp, "unset-args.txt");
    const emptyArgsFile = join(temp, "empty-args.txt");
    const unsetStub = createStubGitleaks(temp, unsetArgsFile, 0);

    const envUnset = { ...process.env, GITLEAKS: unsetStub };
    delete envUnset.GITLEAKS_CONFIG;
    const unsetRes = spawnSync("bash", [SCAN_SCRIPT, REPO_ROOT], {
      env: envUnset,
      encoding: "utf8",
    });
    assert.equal(unsetRes.status, 0, unsetRes.stderr);
    const unsetArgs = readFileSync(unsetArgsFile, "utf8").trim().split("\n");
    assert.equal(unsetArgs.includes("--config"), false, `unexpected --config in args: ${unsetArgs.join(" ")}`);

    const emptyStub = createStubGitleaks(temp, emptyArgsFile, 0);
    const emptyRes = spawnSync("bash", [SCAN_SCRIPT, REPO_ROOT], {
      env: { ...process.env, GITLEAKS: emptyStub, GITLEAKS_CONFIG: "" },
      encoding: "utf8",
    });
    assert.equal(emptyRes.status, 2);
    assert.equal(existsSync(emptyArgsFile), false, "gitleaks must not run when GITLEAKS_CONFIG is empty");
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("secret-scan workflow extracts base-branch scanner and config into $RUNNER_TEMP on PRs (#18)", () => {
  const yml = readFileSync(WORKFLOW_PATH, "utf8");
  assert.match(yml, /EVENT_NAME:\s*\$\{\{\s*github\.event_name\s*\}\}/);
  assert.match(yml, /PR_BASE:\s*\$\{\{\s*github\.event\.pull_request\.base\.sha\s*\}\}/);
  assert.match(yml, /git show "\$\{PR_BASE\}:tools\/secret_scan\.sh" > "\$trusted_dir\/secret_scan\.sh"/);
  assert.match(yml, /git show "\$\{PR_BASE\}:\.gitleaks\.toml" > "\$trusted_dir\/gitleaks\.toml"/);
  assert.match(yml, /GITLEAKS_CONFIG:\s*\$\{\{\s*runner\.temp\s*\}\}\/trusted-secret-scan\/gitleaks\.toml/);
  assert.match(yml, /bash "\$RUNNER_TEMP\/trusted-secret-scan\/secret_scan\.sh" --self-test/);
  assert.match(yml, /bash "\$RUNNER_TEMP\/trusted-secret-scan\/secret_scan\.sh" \. "\$PR_BASE"/);
  assert.doesNotMatch(yml, /bash tools\/secret_scan\.sh/);
});
