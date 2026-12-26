// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_SYNC_SCHEMA_SQL,
  backfillMemberNormalizedEmails,
  emailSha256Hex,
  isEmailSuppressed,
  reconcilePendingResendPreferences,
  recordEmailSuppression,
  syncResendContactGuarded,
  syncSlotResendContactGuarded,
  unsubscribeResendContact,
  type ResendD1DatabaseLike,
} from "../../packages/resend/index.ts";

function dbHandle(): ResendD1DatabaseLike & { exec(sql: string): Promise<unknown> } {
  return env.DB as unknown as ResendD1DatabaseLike & { exec(sql: string): Promise<unknown> };
}

async function execStatements(sql: string): Promise<void> {
  const db = dbHandle();
  const statements: string[] = [];
  let current = "";
  let inTrigger = false;
  for (const line of sql.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^CREATE\s+TRIGGER\b/i.test(trimmed)) {
      inTrigger = true;
    }
    current += `${line}\n`;
    if (inTrigger) {
      if (/\bEND;\s*$/i.test(trimmed)) {
        statements.push(current.trim().replace(/;\s*$/, ""));
        current = "";
        inTrigger = false;
      }
    } else if (trimmed.endsWith(";")) {
      const stmt = current.trim().replace(/;\s*$/, "");
      if (stmt.length > 0) statements.push(stmt);
      current = "";
    }
  }
  const tail = current.trim().replace(/;\s*$/, "");
  if (tail.length > 0) statements.push(tail);
  for (const stmt of statements) {
    await db.prepare(stmt).run();
  }
}

async function resetSchema(): Promise<void> {
  const db = dbHandle();
  await db.prepare("DROP TABLE IF EXISTS member_preferences").run();
  await db.prepare("DROP TABLE IF EXISTS community_members").run();
  await db.prepare("DROP TABLE IF EXISTS resend_contact_slots").run();
  await db.prepare("DROP TABLE IF EXISTS email_suppressions").run();
  await execStatements(RESEND_GUARD_MIGRATION_SQL);
  await execStatements(RESEND_MEMBER_SYNC_SCHEMA_SQL);
}

async function seedMember(id: string, email: string, optedIn = 1, status = "pending", synced = 0, verifiedAt: string | null = "2026-12-01T00:00:00.000Z") {
  const db = dbHandle();
  const now = "2026-12-01T00:00:00.000Z";
  await db
    .prepare(
      "INSERT INTO community_members (id, email, email_verified_at, resend_synced, resend_sync_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    )
    .bind(id, email, verifiedAt, synced, status, now, now)
    .run();
  await db
    .prepare("INSERT INTO member_preferences (member_id, newsletter_opt_in, updated_at) VALUES (?, ?, ?)")
    .bind(id, optedIn, now)
    .run();
}

const TEST_ENV = { RESEND_API_KEY: "test-key", RESEND_AUDIENCE_ID: "aud-1" };

describe("resend guard in workerd D1", () => {
  beforeEach(async () => {
    await resetSchema();
  });

  it("enforces contactCap across concurrent reservations without overshooting", async () => {
    const db = dbHandle();
    await seedMember("m1", "one@example.org");
    await seedMember("m2", "two@example.org");
    await seedMember("m3", "three@example.org");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_ok" }), { status: 201 });
    const now = new Date("2026-12-02T00:00:00.000Z");

    const results = await Promise.all([
      syncResendContactGuarded(db, TEST_ENV, { memberId: "m1", email: "one@example.org", optedIn: true }, { contactCap: 2, now, fetchImpl }),
      syncResendContactGuarded(db, TEST_ENV, { memberId: "m2", email: "two@example.org", optedIn: true }, { contactCap: 2, now, fetchImpl }),
      syncResendContactGuarded(db, TEST_ENV, { memberId: "m3", email: "three@example.org", optedIn: true }, { contactCap: 2, now, fetchImpl }),
    ]);

    expect(results.filter((r) => r === "synced")).toHaveLength(2);
    expect(results.filter((r) => r === "cap_deferred")).toHaveLength(1);
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM community_members WHERE resend_synced = 1")
      .first<{ n: number }>();
    expect(row?.n).toBe(2);
  });

  it("blocks duplicate active lease and reclaims expired 60s lease", async () => {
    const db = dbHandle();
    await seedMember("m1", "lease@example.org", 1, "reserving", 1);
    await db
      .prepare("UPDATE community_members SET resend_claim_token = 'tok-old', resend_claim_expires_at = ? WHERE id = 'm1'")
      .bind("2026-12-02T00:01:00.000Z")
      .run();

    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_reclaimed" }), { status: 201 });

    const blocked = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m1", email: "lease@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:00:30.000Z"), fetchImpl },
    );
    expect(blocked).toBe("cap_deferred");

    const reclaimed = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m1", email: "lease@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:01:01.000Z"), fetchImpl },
    );
    expect(reclaimed).toBe("synced");
  });

  it("releases slot ownership on definitive creation failure while preserving concurrent suppression", async () => {
    const db = dbHandle();
    await seedMember("m1", "race@example.org");
    const fetchImpl: typeof fetch = async () => {
      await db
        .prepare("UPDATE community_members SET resend_sync_status = 'suppressed' WHERE id = 'm1'")
        .run();
      return new Response(JSON.stringify({ error: "invalid" }), { status: 422 });
    };

    const status = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m1", email: "race@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl },
    );
    expect(status).toBe("failed");

    const row = await db
      .prepare("SELECT resend_synced, resend_sync_status, resend_slot_owner FROM community_members WHERE id = 'm1'")
      .first<{ resend_synced: number; resend_sync_status: string; resend_slot_owner: string | null }>();
    expect(row?.resend_synced).toBe(0);
    expect(row?.resend_sync_status).toBe("suppressed");
    expect(row?.resend_slot_owner).toBeNull();
  });

  it("persists SHA-256-only suppressions across member deletion", async () => {
    const db = dbHandle();
    await seedMember("m1", "optout@example.org");
    const hash = await recordEmailSuppression(db, "OptOut@Example.ORG", "user_unsubscribed", new Date("2026-12-02T00:00:00.000Z"));
    expect(hash).toBe(await emailSha256Hex("optout@example.org"));

    await db.prepare("DELETE FROM community_members WHERE id = 'm1'").run();
    expect(await isEmailSuppressed(db, "optout@example.org")).toBe(true);

    const raw = await db
      .prepare("SELECT email_sha256 FROM email_suppressions WHERE email_sha256 = ?")
      .bind(hash)
      .first<{ email_sha256: string }>();
    expect(raw?.email_sha256).toBe(hash);
    expect(raw?.email_sha256).not.toContain("optout@example.org");
  });

  it("checks global cap before suppression state in hash-only slot sync", async () => {
    const db = dbHandle();
    await recordEmailSuppression(db, "hidden@example.org", "bounce");
    await seedMember("m1", "filled@example.org", 1, "synced", 1);

    const res = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "hidden@example.org" },
      { contactCap: 1, fetchImpl: async () => new Response("{}", { status: 200 }) },
    );
    expect(res.status).toBe("cap_deferred");
  });

  it("reconcilePendingResendPreferences skips cap_deferred and reconciles failed rows", async () => {
    const db = dbHandle();
    await seedMember("m-defer", "defer@example.org", 1, "cap_deferred", 0);
    await seedMember("m-fail", "fail@example.org", 1, "failed", 1);
    await seedMember("m-unsub", "unsub@example.org", 0, "error", 1);

    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(JSON.stringify({ id: "ct_rec" }), { status: 200 });
    };

    const counts = await reconcilePendingResendPreferences(db, TEST_ENV, {
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl,
    });
    expect(counts).toEqual({ synced: 1, unsubscribed: 1, deferred: 0, failed: 0 });
    expect(calls.length).toBe(2);
  });

  it("blocks suppressed member status without an email_suppressions row unless allowVerifiedReoptIn", async () => {
    const db = dbHandle();
    await seedMember("m-sup", "sup@example.org", 1, "suppressed", 1);
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response(JSON.stringify({ id: "ct_bad" }), { status: 201 });
    };

    const status = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-sup", email: "sup@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl },
    );
    expect(status).toBe("suppressed");
    expect(called).toBe(false);
  });

  it("reconcilePendingResendPreferences retries remote unsubscribe for ledger-suppressed members (#12)", async () => {
    const db = dbHandle();
    await seedMember("m-sup-rec", "suprec@example.org", 1, "error", 1);
    await recordEmailSuppression(db, "suprec@example.org", "user_unsubscribed");
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      return new Response(JSON.stringify({ id: "ct_unsub" }), { status: 200 });
    };

    const counts = await reconcilePendingResendPreferences(db, TEST_ENV, {
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl,
    });
    expect(counts).toEqual({ synced: 0, unsubscribed: 1, deferred: 0, failed: 0 });
    expect(calls).toEqual(["PATCH https://api.resend.com/contacts/suprec%40example.org"]);
    const row = await db
      .prepare("SELECT resend_sync_status FROM community_members WHERE id = 'm-sup-rec'")
      .first<{ resend_sync_status: string }>();
    expect(row?.resend_sync_status).toBe("suppressed");
  });

  it("retries failed compensating unsubscribe on reconciliation before marking suppressed (#12)", async () => {
    const db = dbHandle();
    await seedMember("m-comp", "comp@example.org", 1, "pending", 0);
    let patchStatus = 503;
    const calls: string[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      calls.push(`${init?.method ?? "GET"} ${String(input)}`);
      if (init?.method === "POST") {
        await recordEmailSuppression(db, "comp@example.org", "bounce");
        return new Response(JSON.stringify({ id: "ct_comp" }), { status: 201 });
      }
      return new Response(JSON.stringify({}), { status: patchStatus });
    };

    const first = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-comp", email: "comp@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl },
    );
    expect(first).toBe("error");
    const afterFail = await db
      .prepare("SELECT resend_synced, resend_sync_status FROM community_members WHERE id = 'm-comp'")
      .first<{ resend_synced: number; resend_sync_status: string }>();
    expect(afterFail).toEqual({ resend_synced: 1, resend_sync_status: "error" });

    // Still failing at Resend -> stays 'error', counted as failed.
    const retryFail = await reconcilePendingResendPreferences(db, TEST_ENV, {
      now: new Date("2026-12-02T00:05:00.000Z"),
      fetchImpl,
    });
    expect(retryFail).toEqual({ synced: 0, unsubscribed: 0, deferred: 0, failed: 1 });
    const stillError = await db
      .prepare("SELECT resend_sync_status FROM community_members WHERE id = 'm-comp'")
      .first<{ resend_sync_status: string }>();
    expect(stillError?.resend_sync_status).toBe("error");

    // Resend recovers -> PATCH succeeds, then marked 'suppressed'.
    patchStatus = 200;
    const retryOk = await reconcilePendingResendPreferences(db, TEST_ENV, {
      now: new Date("2026-12-02T00:10:00.000Z"),
      fetchImpl,
    });
    expect(retryOk).toEqual({ synced: 0, unsubscribed: 1, deferred: 0, failed: 0 });
    expect(calls.filter((c) => c === "PATCH https://api.resend.com/contacts/comp%40example.org")).toHaveLength(3);
    const finalRow = await db
      .prepare("SELECT resend_sync_status FROM community_members WHERE id = 'm-comp'")
      .first<{ resend_sync_status: string }>();
    expect(finalRow?.resend_sync_status).toBe("suppressed");
  });

  it("keeps member capacity reserved on uncertain timeout and expired lease (#10)", async () => {
    const db = dbHandle();
    await seedMember("m1", "timeout@example.org", 1, "pending", 0);
    await seedMember("m2", "next@example.org", 1, "pending", 0);
    let remoteCreated = false;
    let shouldTimeout = true;
    const fetchImpl: typeof fetch = async () => {
      remoteCreated = true;
      if (shouldTimeout) {
        throw new Error("timeout after remote create");
      }
      return new Response(JSON.stringify({ id: "ct_ok" }), { status: 201 });
    };
    const t0 = new Date("2026-12-02T00:00:00.000Z");

    const first = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m1", email: "timeout@example.org", optedIn: true },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(remoteCreated).toBe(true);
    expect(first).toBe("failed");

    const m1Row = await db
      .prepare("SELECT resend_synced, resend_sync_status, resend_slot_owner FROM community_members WHERE id = 'm1'")
      .first<{ resend_synced: number; resend_sync_status: string; resend_slot_owner: string | null }>();
    expect(m1Row).toEqual({ resend_synced: 1, resend_sync_status: "failed", resend_slot_owner: null });

    // Second signup is blocked at cap 1.
    const blocked = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m2", email: "next@example.org", optedIn: true },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(blocked).toBe("cap_deferred");

    // Retry reclaims the reserved slot and succeeds.
    shouldTimeout = false;
    const retried = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m1", email: "timeout@example.org", optedIn: true },
      { contactCap: 1, now: new Date("2026-12-02T00:02:00.000Z"), fetchImpl },
    );
    expect(retried).toBe("synced");

    // Expired reserving lease also retains capacity.
    await db
      .prepare("UPDATE community_members SET resend_sync_status = 'reserving', resend_claim_token = 'old', resend_claim_expires_at = ? WHERE id = 'm1'")
      .bind("2026-12-02T00:01:00.000Z")
      .run();
    const stillBlocked = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m2", email: "next@example.org", optedIn: true },
      { contactCap: 1, now: new Date("2026-12-02T00:05:00.000Z"), fetchImpl },
    );
    expect(stillBlocked).toBe("cap_deferred");
  });

  it("keeps slot capacity reserved on uncertain timeout and expired lease, releasing only on definitive failure (#10)", async () => {
    const db = dbHandle();
    let mode: "timeout" | "invalid" | "ok" = "timeout";
    const fetchImpl: typeof fetch = async () => {
      if (mode === "timeout") {
        throw new Error("network timeout after remote create");
      }
      if (mode === "invalid") {
        return new Response(JSON.stringify({ error: "invalid" }), { status: 422 });
      }
      return new Response(JSON.stringify({ id: "ct_slot" }), { status: 201 });
    };
    const t0 = new Date("2026-12-02T00:00:00.000Z");

    const first = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "slot1@example.org" },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(first).toEqual({ status: "failed", outcome: "delivery" });

    // Slot row remains reserved and blocks a second email at cap 1.
    const slotCount = await db
      .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots")
      .first<{ n: number }>();
    expect(slotCount?.n).toBe(1);

    const blocked = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "slot2@example.org" },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(blocked).toEqual({ status: "cap_deferred", outcome: null });

    // Simulate expired reserving lease on slot1: slot2 stays blocked, slot1 reclaims and succeeds.
    const slot1Hash = await emailSha256Hex("slot1@example.org");
    await db
      .prepare("UPDATE resend_contact_slots SET claim_token = 'expired-tok', claim_expires_at = ? WHERE email_sha256 = ?")
      .bind("2026-12-02T00:01:00.000Z", slot1Hash)
      .run();
    const stillBlocked = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "slot2@example.org" },
      { contactCap: 1, now: new Date("2026-12-02T00:05:00.000Z"), fetchImpl },
    );
    expect(stillBlocked).toEqual({ status: "cap_deferred", outcome: null });

    mode = "ok";
    const reclaimed = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "slot1@example.org" },
      { contactCap: 1, now: new Date("2026-12-02T00:05:00.000Z"), fetchImpl },
    );
    expect(reclaimed).toEqual({ status: "synced", outcome: "ok" });

    // Definitive 422 failure on a fresh slot releases capacity so another email can use it.
    await db.prepare("DELETE FROM resend_contact_slots").run();
    mode = "invalid";
    const defFail = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "bad@example.org" },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(defFail).toEqual({ status: "failed", outcome: "invalid" });
    const afterInvalid = await db
      .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots")
      .first<{ n: number }>();
    expect(afterInvalid?.n).toBe(0);

    mode = "ok";
    const slot2Ok = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "slot2@example.org" },
      { contactCap: 1, now: t0, fetchImpl },
    );
    expect(slot2Ok).toEqual({ status: "synced", outcome: "ok" });
  });

  it("blocks slotless suppressed member without verified re-opt-in (#11)", async () => {
    const db = dbHandle();
    await seedMember("m-never", "never@example.org", 1, "pending", 0);
    const unsubRes = await unsubscribeResendContact(
      db,
      TEST_ENV,
      { memberId: "m-never", email: "never@example.org" },
      {
        now: new Date("2026-12-02T00:00:00.000Z"),
        fetchImpl: async () => new Response(null, { status: 404 }),
      },
    );
    expect(unsubRes).toBe("ok");

    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response(JSON.stringify({ id: "ct_reopt" }), { status: 201 });
    };

    const blocked = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-never", email: "never@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:01:00.000Z"), fetchImpl },
    );
    expect(blocked).toBe("suppressed");
    expect(called).toBe(false);

    // Explicit verified re-opt-in still works when newsletter_opt_in = 1.
    const allowed = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-never", email: "never@example.org", optedIn: true, allowVerifiedReoptIn: true },
      { now: new Date("2026-12-02T00:02:00.000Z"), fetchImpl },
    );
    expect(allowed).toBe("synced");
    expect(called).toBe(true);
  });

  it("transfers anonymous slot ownership on uncertain member sync failure and blocks member-suppressed slot reclaim", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-02T00:00:00.000Z");
    const email = "handoff@example.org";
    const emailHash = await emailSha256Hex(email);
    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, created_at, updated_at) VALUES (?, 'synced', NULL, NULL, ?, ?)",
      )
      .bind(emailHash, t0.toISOString(), t0.toISOString())
      .run();
    await seedMember("m-handoff", email, 1, "pending", 0);

    const failStatus = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-handoff", email, optedIn: true },
      {
        contactCap: 1,
        now: t0,
        fetchImpl: async () => {
          throw new Error("timeout after create");
        },
      },
    );
    expect(failStatus).toBe("failed");
    const countRow = await db
      .prepare("SELECT (SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) + (SELECT COUNT(*) FROM resend_contact_slots) AS n")
      .first<{ n: number }>();
    expect(countRow?.n).toBe(1);

    // Reclaiming an expired reserving slot for a member-suppressed address must not POST /contacts.
    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, created_at, updated_at) VALUES (?, 'reserving', 'old', ?, ?, ?)",
      )
      .bind(await emailSha256Hex("msup@example.org"), "2026-12-01T00:00:00.000Z", t0.toISOString(), t0.toISOString())
      .run();
    await seedMember("m-sup-slot", "msup@example.org", 0, "suppressed", 0);
    const methods: string[] = [];
    const reclaimRes = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "msup@example.org" },
      {
        contactCap: 2,
        now: t0,
        fetchImpl: async (_url, init) => {
          methods.push(init?.method ?? "GET");
          return new Response(null, { status: 200 });
        },
      },
    );
    expect(reclaimRes).toEqual({ status: "suppressed", outcome: null });
    expect(methods).toEqual(["PATCH"]);
    const msupSlot = await db
      .prepare("SELECT status FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(await emailSha256Hex("msup@example.org"))
      .first<{ status: string }>();
    expect(msupSlot?.status).toBe("synced");
  });

  it("compensating unsubscribe updates status even when a concurrent opt-out flips preference", async () => {
    const db = dbHandle();
    await seedMember("m-optout", "flip@example.org", 1, "pending", 0);
    const fetchImpl: typeof fetch = async (_input, init) => {
      if (init?.method === "POST") {
        await db
          .prepare("UPDATE member_preferences SET newsletter_opt_in = 0 WHERE member_id = 'm-optout'")
          .run();
        await db
          .prepare("UPDATE community_members SET resend_sync_status = 'synced' WHERE id = 'm-optout'")
          .run();
        return new Response(JSON.stringify({ id: "ct_flip" }), { status: 201 });
      }
      return new Response(JSON.stringify({ id: "ct_flip" }), { status: 200 });
    };

    const status = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-optout", email: "flip@example.org", optedIn: true },
      { now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl },
    );
    expect(status).toBe("suppressed");
    const row = await db
      .prepare("SELECT resend_sync_status FROM community_members WHERE id = 'm-optout'")
      .first<{ resend_sync_status: string }>();
    expect(row?.resend_sync_status).toBe("suppressed");
  });
});

describe("standalone slot-only resend guard in workerd D1 (#17)", () => {
  beforeEach(async () => {
    const db = dbHandle();
    await db.prepare("DROP TABLE IF EXISTS member_preferences").run();
    await db.prepare("DROP TABLE IF EXISTS community_members").run();
    await db.prepare("DROP TABLE IF EXISTS resend_contact_slots").run();
    await db.prepare("DROP TABLE IF EXISTS email_suppressions").run();
    await execStatements(RESEND_GUARD_MIGRATION_SQL);
  });

  it("syncs, refreshes, reclaims expired leases, suppresses, and enforces cap without member tables", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-02T00:00:00.000Z");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_standalone" }), { status: 201 });

    // Default slotMode ('auto') detects standalone schema.
    const synced = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "solo1@example.org" },
      { contactCap: 2, now: t0, fetchImpl },
    );
    expect(synced).toEqual({ status: "synced", outcome: "ok" });

    // Refresh existing synced slot cleanly.
    const refreshed = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "solo1@example.org" },
      { contactCap: 2, slotMode: "standalone", now: t0, fetchImpl },
    );
    expect(refreshed).toEqual({ status: "synced", outcome: "ok" });

    // Suppression blocks new signup when under cap.
    await recordEmailSuppression(db, "blocked@example.org", "user_unsubscribed", t0);
    const suppressed = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "blocked@example.org" },
      { contactCap: 2, slotMode: "standalone", now: t0, fetchImpl },
    );
    expect(suppressed).toEqual({ status: "suppressed", outcome: null });

    // Expired reserving slot reclaims cleanly without querying community_members.
    const solo2Hash = await emailSha256Hex("solo2@example.org");
    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, created_at, updated_at) VALUES (?, 'reserving', 'old', ?, ?, ?)",
      )
      .bind(solo2Hash, "2026-12-01T00:00:00.000Z", t0.toISOString(), t0.toISOString())
      .run();
    const reclaimed = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "solo2@example.org" },
      { contactCap: 2, now: t0, fetchImpl },
    );
    expect(reclaimed).toEqual({ status: "synced", outcome: "ok" });

    // At cap (2/2), cap check fires before suppression check.
    const deferred = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "blocked@example.org" },
      { contactCap: 2, slotMode: "standalone", now: t0, fetchImpl },
    );
    expect(deferred).toEqual({ status: "cap_deferred", outcome: null });
  });

  it("fails closed on explicit shared mode or partial member schema under auto mode", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-02T00:00:00.000Z");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_ok" }), { status: 201 });

    await expect(
      syncSlotResendContactGuarded(
        db,
        TEST_ENV,
        { email: "shared@example.org" },
        { slotMode: "shared", now: t0, fetchImpl },
      ),
    ).rejects.toThrow(/community_members/);

    // Partial schema (only community_members, missing member_preferences).
    await db
      .prepare(
        "CREATE TABLE community_members (id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, resend_synced INTEGER NOT NULL DEFAULT 0, resend_sync_status TEXT NOT NULL DEFAULT 'pending')",
      )
      .run();

    await expect(
      syncSlotResendContactGuarded(
        db,
        TEST_ENV,
        { email: "partial@example.org" },
        { now: t0, fetchImpl },
      ),
    ).rejects.toThrow(/Partial Resend member sync schema/);

    const explicitStandalone = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "partial@example.org" },
      { slotMode: "standalone", now: t0, fetchImpl },
    );
    expect(explicitStandalone).toEqual({ status: "synced", outcome: "ok" });
  });
});

describe("internationalized email matching via email_normalized (#24)", () => {
  beforeEach(async () => {
    await resetSchema();
  });

  it("syncs, unsubscribes, and backfills non-ASCII emails without false cap_deferred", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-02T00:00:00.000Z");
    await seedMember("m-i18n", "User@Éxample.org");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_i18n" }), { status: 201 });

    const synced = await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-i18n", email: "user@éxample.org", optedIn: true },
      { contactCap: 5, now: t0, fetchImpl },
    );
    expect(synced).toBe("synced");

    const afterSync = await db
      .prepare("SELECT email_normalized, resend_synced, resend_sync_status FROM community_members WHERE id = 'm-i18n'")
      .first<{ email_normalized: string | null; resend_synced: number; resend_sync_status: string }>();
    expect(afterSync).toEqual({
      email_normalized: "user@éxample.org",
      resend_synced: 1,
      resend_sync_status: "synced",
    });

    const unsub = await unsubscribeResendContact(
      db,
      TEST_ENV,
      { memberId: "m-i18n", email: "USER@ÉXAMPLE.ORG" },
      { now: t0, fetchImpl: async () => new Response(null, { status: 200 }) },
    );
    expect(unsub).toBe("ok");
    const afterUnsub = await db
      .prepare("SELECT resend_sync_status FROM community_members WHERE id = 'm-i18n'")
      .first<{ resend_sync_status: string }>();
    expect(afterUnsub?.resend_sync_status).toBe("suppressed");

    // Slot sync backfills NULL email_normalized and matches suppressed non-ASCII member.
    await seedMember("m-i18n-sup", "Ñoño@Ünicode.org", 0, "suppressed", 0);
    const slotSup = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "ñoño@ünicode.org" },
      { contactCap: 5, now: t0, fetchImpl },
    );
    expect(slotSup).toEqual({ status: "suppressed", outcome: null });

    // Trigger clears email_normalized when raw SQL updates email without updating email_normalized.
    await db.prepare("UPDATE community_members SET email = 'other@example.org' WHERE id = 'm-i18n'").run();
    const afterEmailChange = await db
      .prepare("SELECT email_normalized FROM community_members WHERE id = 'm-i18n'")
      .first<{ email_normalized: string | null }>();
    expect(afterEmailChange?.email_normalized).toBeNull();
  });

  it("cursor-paginates backfillMemberNormalizedEmails, bounds inline backfill, and resolves Unicode collisions", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-02T00:00:00.000Z");
    const fetchImpl: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_ok" }), { status: 201 });

    // Seed 30 unbackfilled members (> INLINE_BACKFILL_LIMIT of 25).
    for (let i = 0; i < 30; i += 1) {
      await seedMember(`m-bulk-${String(i).padStart(2, "0")}`, `Bulk${i}@Éxample.org`);
    }
    await expect(
      syncSlotResendContactGuarded(db, TEST_ENV, { email: "new@example.org" }, { contactCap: 50, now: t0, fetchImpl }),
    ).rejects.toThrow(/backfillMemberNormalizedEmails/);

    // Explicit cursor-paginated backfill completes all 30 even with small batchSize.
    const count = await backfillMemberNormalizedEmails(db, 4);
    expect(count).toBe(30);
    const remaining = await db
      .prepare("SELECT COUNT(*) AS n FROM community_members WHERE email_normalized IS NULL")
      .first<{ n: number }>();
    expect(remaining?.n).toBe(0);

    // Unicode collision: pending variant inserted before synced variant still resolves to synced (not cap_deferred).
    await seedMember("m-col-a", "User@Éxample.org", 1, "pending", 0);
    await seedMember("m-col-b", "user@éxample.org", 1, "synced", 1);
    const colRes = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "user@éxample.org" },
      { contactCap: 50, now: t0, fetchImpl },
    );
    expect(colRes).toEqual({ status: "synced", outcome: "ok" });

    // Suppression takes precedence over synced variant.
    await seedMember("m-col-c", "USER@ÉXAMPLE.ORG", 0, "suppressed", 0);
    const supColRes = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: "user@éxample.org" },
      { contactCap: 50, now: t0, fetchImpl },
    );
    expect(supColRes).toEqual({ status: "suppressed", outcome: null });
  });
});
