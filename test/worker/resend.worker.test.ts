// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL,
  RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL,
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_SYNC_SCHEMA_SQL,
  backfillMemberNormalizedEmails,
  deleteResendMemberContact,
  emailSha256Hex,
  getResendCapacitySnapshot,
  isEmailSuppressed,
  reconcilePendingResendPreferences,
  recordEmailSuppression,
  seedResendInventory,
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
    // Under CFG-12, the durable resend_contact_slots row is retained and linked
    // via member_id, so deduplicated capacity stays 1 without double-counting.
    const snap = await getResendCapacitySnapshot(db, { contactCap: 1 });
    expect(snap.trackedSlots).toBe(1);
    expect(snap.slotTableSynced).toBe(1);
    expect(snap.unlinkedSyncedMembers).toBe(0);
    const linkedSlot = await db
      .prepare("SELECT status, member_id FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ status: string; member_id: string | null }>();
    expect(linkedSlot).toEqual({ status: "synced", member_id: "m-handoff" });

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

  it("CFG-12: seeds pre-populated Resend inventory on empty D1, blocks writes at cap, and records unsubscribed suppressions", async () => {
    const db = dbHandle();
    const remote = Array.from({ length: 5 }, (_, idx) => ({
      id: `ct_${idx + 1}`,
      email: `existing-${idx + 1}@example.org`,
      unsubscribed: idx === 2,
      created_at: "2026-12-01T00:00:00.000Z",
    }));

    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/contacts" && !url.search) {
        throw new Error("should not call POST /contacts");
      }
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "2");
      const start = after ? remote.findIndex((r) => r.id === after) + 1 : 0;
      const slice = remote.slice(start, start + limit);
      const hasMore = start + limit < remote.length;
      return new Response(
        JSON.stringify({ object: "list", has_more: hasMore, data: slice }),
        { status: 200 },
      );
    };

    const seeded = await seedResendInventory(db, TEST_ENV, {
      pageSize: 2,
      contactCap: 5,
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl,
    });
    expect(seeded).toEqual({
      outcome: "ok",
      status: 200,
      complete: true,
      pagesFetched: 3,
      remoteContacts: 5,
      remoteUnsubscribed: 1,
      slotsInserted: 5,
      slotsUpdated: 0,
      slotsPruned: 0,
      suppressionsRecorded: 1,
      totalTrackedSlots: 5,
      remainingBeforeCap: 0,
    });

    expect(await isEmailSuppressed(db, "existing-3@example.org")).toBe(true);
    expect(await isEmailSuppressed(db, "existing-1@example.org")).toBe(false);

    await seedMember("m-new", "newcomer@example.org");
    let postCalled = false;
    const blockFetch: typeof fetch = async () => {
      postCalled = true;
      return new Response(JSON.stringify({ id: "ct_bad" }), { status: 201 });
    };

    expect(
      await syncResendContactGuarded(
        db,
        TEST_ENV,
        { memberId: "m-new", email: "newcomer@example.org", optedIn: true },
        { contactCap: 5, now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl: blockFetch },
      ),
    ).toBe("cap_deferred");
    expect(
      (
        await syncSlotResendContactGuarded(
          db,
          TEST_ENV,
          { email: "anon@example.org" },
          { contactCap: 5, now: new Date("2026-12-02T00:00:00.000Z"), fetchImpl: blockFetch },
        )
      ).status,
    ).toBe("cap_deferred");
    expect(postCalled).toBe(false);
  });

  it("CFG-12: supports standalone slotMode for inventory seeding and capacity snapshot without member tables", async () => {
    const db = dbHandle();
    await db.prepare("DROP TABLE IF EXISTS member_preferences").run();
    await db.prepare("DROP TABLE IF EXISTS community_members").run();

    const seeded = await seedResendInventory(db, TEST_ENV, {
      slotMode: "standalone",
      contactCap: 3,
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            has_more: false,
            data: [{ id: "ct_s1", email: "solo@example.org", unsubscribed: false }],
          }),
          { status: 200 },
        ),
    });
    expect(seeded.totalTrackedSlots).toBe(1);
    expect(seeded.remainingBeforeCap).toBe(2);

    const snap = await getResendCapacitySnapshot(db, { slotMode: "standalone", contactCap: 3 });
    expect(snap.unlinkedSyncedMembers).toBe(0);
    expect(snap.trackedSlots).toBe(1);
  });

  it("CFG-12: links existing synced members without double-counting and ignores mismatched legacy backfill email", async () => {
    const db = dbHandle();
    const now = new Date("2026-12-02T00:00:00.000Z");
    await seedMember("m-1", "shared@example.org", 1, "synced", 1);

    // Mismatched email must NOT backfill a phantom 'synced' slot.
    await syncResendContactGuarded(
      db,
      TEST_ENV,
      { memberId: "m-1", email: "wrong@example.org", optedIn: true },
      { contactCap: 2, now, fetchImpl: async () => new Response(JSON.stringify({ deleted: true }), { status: 200 }) },
    );
    const phantom = await db
      .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(await emailSha256Hex("wrong@example.org"))
      .first<{ n: number }>();
    expect(phantom?.n).toBe(0);

    const seeded = await seedResendInventory(db, TEST_ENV, {
      contactCap: 2,
      now,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            has_more: false,
            data: [{ id: "ct_shared", email: "SHARED@example.org", unsubscribed: false }],
          }),
          { status: 200 },
        ),
    });
    expect(seeded.totalTrackedSlots).toBe(1);
    expect(seeded.remainingBeforeCap).toBe(1);

    const snap = await getResendCapacitySnapshot(db, { contactCap: 2 });
    expect(snap.slotTableSynced).toBe(1);
    expect(snap.unlinkedSyncedMembers).toBe(0);
    expect(snap.trackedSlots).toBe(1);
  });

  it("CFG-12: retains hash-only slot across member deletion, rejects mismatched memberId/email, and releases only on confirmed delete", async () => {
    const db = dbHandle();
    const now = new Date("2026-12-02T00:00:00.000Z");
    await seedMember("m-del-1", "leave1@example.org");
    await seedMember("m-next", "next@example.org");
    await seedMember("m-other", "other@example.org");

    const okCreate: typeof fetch = async () =>
      new Response(JSON.stringify({ id: "ct_leave1" }), { status: 201 });
    expect(
      await syncResendContactGuarded(
        db,
        TEST_ENV,
        { memberId: "m-del-1", email: "leave1@example.org", optedIn: true },
        { contactCap: 1, now, fetchImpl: okCreate },
      ),
    ).toBe("synced");

    // Mismatched memberId/email must fail closed: zero Resend calls, no
    // suppression recorded, m-other untouched, and m-del-1's slot link intact.
    let mismatchCalls = 0;
    const mismatch = await deleteResendMemberContact(
      db,
      TEST_ENV,
      { memberId: "m-other", email: "leave1@example.org", deleteMemberRow: true, suppressReason: "account_deleted" },
      {
        now,
        fetchImpl: async () => {
          mismatchCalls += 1;
          return new Response("{}", { status: 500 });
        },
      },
    );
    expect(mismatch).toEqual({
      emailSha256: await emailSha256Hex("leave1@example.org"),
      outcome: "skipped",
      confirmedDeleted: false,
      status: null,
      slotReleased: false,
      slotRetained: true,
      memberDeleted: false,
      suppressionRecorded: false,
    });
    expect(mismatchCalls).toBe(0);
    expect(await isEmailSuppressed(db, "leave1@example.org")).toBe(false);
    expect(
      await db.prepare("SELECT COUNT(*) AS n FROM community_members WHERE id = 'm-other'").first<{ n: number }>(),
    ).toEqual({ n: 1 });
    expect(
      await db
        .prepare("SELECT member_id FROM resend_contact_slots WHERE email_sha256 = ?")
        .bind(await emailSha256Hex("leave1@example.org"))
        .first<{ member_id: string | null }>(),
    ).toEqual({ member_id: "m-del-1" });
    expect((await getResendCapacitySnapshot(db, { contactCap: 1 })).trackedSlots).toBe(1);

    // Raw member deletion must NOT free capacity while the ledger row exists.
    await db.prepare("DELETE FROM community_members WHERE id = 'm-del-1'").run();
    const snapAfterRaw = await getResendCapacitySnapshot(db, { contactCap: 1 });
    expect(snapAfterRaw.trackedSlots).toBe(1);
    expect(snapAfterRaw.remainingBeforeCap).toBe(0);

    // Failed remote delete retains the ledger slot.
    const failDel = await deleteResendMemberContact(
      db,
      TEST_ENV,
      { email: "leave1@example.org" },
      {
        now,
        fetchImpl: async (_url, init) =>
          new Response("{}", { status: init?.method === "DELETE" ? 500 : 200 }),
      },
    );
    expect(failDel.confirmedDeleted).toBe(false);
    expect(failDel.slotReleased).toBe(false);
    expect(failDel.slotRetained).toBe(true);
    expect(
      await syncResendContactGuarded(
        db,
        TEST_ENV,
        { memberId: "m-next", email: "next@example.org", optedIn: true },
        { contactCap: 1, now, fetchImpl: okCreate },
      ),
    ).toBe("cap_deferred");

    // Missing API key also retains the ledger slot.
    const skipDel = await deleteResendMemberContact(db, {}, { email: "leave1@example.org" }, { now });
    expect(skipDel.outcome).toBe("skipped");
    expect(skipDel.confirmedDeleted).toBe(false);
    expect(skipDel.slotRetained).toBe(true);

    // Confirmed remote delete passing the ORIGINAL memberId after local deletion
    // succeeds because the retained slot corroborates memberId <-> emailHash.
    const confirmedDel = await deleteResendMemberContact(
      db,
      TEST_ENV,
      { memberId: "m-del-1", email: "leave1@example.org", suppressReason: "account_deleted" },
      {
        now,
        fetchImpl: async () => new Response(JSON.stringify({ deleted: true }), { status: 200 }),
      },
    );
    expect(confirmedDel.confirmedDeleted).toBe(true);
    expect(confirmedDel.slotReleased).toBe(true);
    expect(confirmedDel.suppressionRecorded).toBe(true);
    expect(await isEmailSuppressed(db, "leave1@example.org")).toBe(true);

    expect(
      await syncResendContactGuarded(
        db,
        TEST_ENV,
        { memberId: "m-next", email: "next@example.org", optedIn: true },
        { contactCap: 1, now, fetchImpl: okCreate },
      ),
    ).toBe("synced");
  });

  it("CFG-12: prunes missing synced slots only on complete global seed and resets linked member without race loss", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const t1 = new Date("2026-12-02T00:00:00.000Z");
    await seedMember("m-stale", "stale@example.org", 1, "synced", 1);
    const staleHash = await emailSha256Hex("stale@example.org");
    const keepHash = await emailSha256Hex("keep@example.org");
    await db
      .prepare("INSERT INTO resend_contact_slots (email_sha256, status, member_id, created_at, updated_at) VALUES (?, 'synced', 'm-stale', ?, ?)")
      .bind(staleHash, t0.toISOString(), t0.toISOString())
      .run();
    await db
      .prepare("INSERT INTO resend_contact_slots (email_sha256, status, member_id, created_at, updated_at) VALUES (?, 'synced', NULL, ?, ?)")
      .bind(keepHash, t0.toISOString(), t0.toISOString())
      .run();

    // Segmented seed must NOT prune.
    const segSeed = await seedResendInventory(db, TEST_ENV, {
      segmentId: "seg_1",
      pruneMissing: true,
      now: t1,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ object: "list", has_more: false, data: [{ id: "ct_k", email: "keep@example.org", unsubscribed: false }] }),
          { status: 200 },
        ),
    });
    expect(segSeed.slotsPruned).toBe(0);
    expect(segSeed.totalTrackedSlots).toBe(2);

    // Incomplete seed (maxPages exceeded) must NOT prune.
    const incSeed = await seedResendInventory(db, TEST_ENV, {
      pruneMissing: true,
      maxPages: 1,
      pageSize: 1,
      now: t1,
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ object: "list", has_more: true, data: [{ id: "ct_k", email: "keep@example.org", unsubscribed: false }] }),
          { status: 200 },
        ),
    });
    expect(incSeed.complete).toBe(false);
    expect(incSeed.slotsPruned).toBe(0);
    expect(incSeed.totalTrackedSlots).toBe(2);

    // Complete global seed prunes stale slot, resets m-stale.resend_synced = 0,
    // and preserves a concurrent slot inserted mid-listing.
    const raceHash = await emailSha256Hex("concurrent@example.org");
    const fullSeed = await seedResendInventory(db, TEST_ENV, {
      pruneMissing: true,
      now: t1,
      fetchImpl: async () => {
        await db
          .prepare("INSERT INTO resend_contact_slots (email_sha256, status, member_id, created_at, updated_at) VALUES (?, 'synced', NULL, ?, ?)")
          .bind(raceHash, new Date("2026-12-02T00:00:05.000Z").toISOString(), new Date("2026-12-02T00:00:05.000Z").toISOString())
          .run();
        return new Response(
          JSON.stringify({ object: "list", has_more: false, data: [{ id: "ct_k", email: "keep@example.org", unsubscribed: false }] }),
          { status: 200 },
        );
      },
    });
    expect(fullSeed.complete).toBe(true);
    expect(fullSeed.slotsPruned).toBe(1);
    expect(fullSeed.totalTrackedSlots).toBe(2);
    const staleMember = await db
      .prepare("SELECT resend_synced, resend_sync_status FROM community_members WHERE id = 'm-stale'")
      .first<{ resend_synced: number; resend_sync_status: string }>();
    expect(staleMember).toEqual({ resend_synced: 0, resend_sync_status: "pending" });
  });

  it("CFG-12: batches 950-contact inventory seeding well under Free Worker 1,000 D1 query limit", async () => {
    const db = dbHandle();
    await db.prepare("DROP TABLE IF EXISTS member_preferences").run();
    await db.prepare("DROP TABLE IF EXISTS community_members").run();

    let queryCount = 0;
    const countedDb: ResendD1DatabaseLike = {
      prepare(sql) {
        const stmt = db.prepare(sql);
        const wrap = (s: typeof stmt) => ({
          bind: (...vals: unknown[]) => wrap(s.bind(...vals)),
          first: async <T,>(col?: string) => {
            queryCount += 1;
            return s.first<T>(col);
          },
          all: async <T,>() => {
            queryCount += 1;
            return s.all<T>();
          },
          run: async () => {
            queryCount += 1;
            return s.run();
          },
        });
        return wrap(stmt);
      },
      async batch(stmts) {
        queryCount += 1;
        // Execute against real workerd D1 via underlying statements in test.
        const out = [];
        for (const st of stmts) {
          // Wait: avoid incrementing queryCount inside helper batch.
          queryCount -= 1;
          out.push(await st.run());
        }
        return out;
      },
    };

    const remote = Array.from({ length: 950 }, (_, idx) => ({
      id: `ct_b_${idx + 1}`,
      email: `batch-${idx + 1}@example.org`,
      unsubscribed: idx < 50,
      created_at: "2026-12-01T00:00:00.000Z",
    }));
    const fetchImpl: typeof fetch = async (input) => {
      const url = new URL(String(input));
      const after = url.searchParams.get("after");
      const limit = Number(url.searchParams.get("limit") ?? "100");
      const start = after ? remote.findIndex((r) => r.id === after) + 1 : 0;
      const slice = remote.slice(start, start + limit);
      return new Response(
        JSON.stringify({ object: "list", has_more: start + limit < remote.length, data: slice }),
        { status: 200 },
      );
    };

    const res = await seedResendInventory(countedDb, TEST_ENV, {
      slotMode: "standalone",
      contactCap: 950,
      pageSize: 100,
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl,
    });
    expect(res.remoteContacts).toBe(950);
    expect(res.remoteUnsubscribed).toBe(50);
    expect(res.suppressionsRecorded).toBe(50);
    expect(res.totalTrackedSlots).toBe(950);
    expect(res.remainingBeforeCap).toBe(0);
    expect(queryCount).toBeLessThan(30);
  });

  it("Issue #55: !prev conflict upsert preserves concurrent reservation, records remote_observed_at, and promotes on GET 200 after HTTP 422", async () => {
    const db = dbHandle();
    const tSeed = new Date("2026-12-02T00:00:00.000Z");
    const tNewer = new Date("2026-12-02T00:00:10.000Z");
    const reserveEmail = "race-new@example.org";
    const newerEmail = "race-newer@example.org";
    const thirdEmail = "race-third@example.org";
    const reserveHash = await emailSha256Hex(reserveEmail);
    const newerHash = await emailSha256Hex(newerEmail);

    let releaseAdd!: (res: Response) => void;
    let addStarted!: () => void;
    const addStartedPromise = new Promise<void>((resolve) => {
      addStarted = resolve;
    });
    const addResponsePromise = new Promise<Response>((resolve) => {
      releaseAdd = resolve;
    });

    let concurrentSyncPromise!: Promise<Awaited<ReturnType<typeof syncSlotResendContactGuarded>>>;
    const seeded = await seedResendInventory(db, TEST_ENV, {
      slotMode: "standalone",
      contactCap: 2,
      now: tSeed,
      fetchImpl: async () => {
        // Concurrent reservation created after pre-listing snapshot for reserveEmail.
        concurrentSyncPromise = syncSlotResendContactGuarded(
          db,
          TEST_ENV,
          { email: reserveEmail },
          {
            slotMode: "standalone",
            contactCap: 2,
            now: tSeed,
            fetchImpl: async (_url, init) => {
              if (init?.method === "GET") {
                return new Response(JSON.stringify({ id: "ct_1" }), { status: 200 });
              }
              addStarted();
              return await addResponsePromise;
            },
          },
        );
        await addStartedPromise;

        // Concurrent synced row with a newer updated_at than seedStartedAtIso.
        await db
          .prepare(
            "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at) VALUES (?, 'synced', NULL, NULL, NULL, ?, ?)",
          )
          .bind(newerHash, tNewer.toISOString(), tNewer.toISOString())
          .run();

        return new Response(
          JSON.stringify({
            object: "list",
            has_more: false,
            data: [
              { id: "ct_1", email: reserveEmail, unsubscribed: false },
              { id: "ct_2", email: newerEmail, unsubscribed: false },
            ],
          }),
          { status: 200 },
        );
      },
    });

    expect(seeded.slotsInserted).toBe(2);
    expect(seeded.slotsUpdated).toBe(0);

    const newerRow = await db
      .prepare("SELECT status, remote_observed_at, updated_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(newerHash)
      .first<{ status: string; remote_observed_at: string | null; updated_at: string }>();
    expect(newerRow).toEqual({
      status: "synced",
      remote_observed_at: tSeed.toISOString(),
      updated_at: tNewer.toISOString(),
    });

    const reservingRow = await db
      .prepare("SELECT status, claim_token, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(reserveHash)
      .first<{ status: string; claim_token: string | null; remote_observed_at: string | null }>();
    expect(reservingRow?.status).toBe("reserving");
    expect(reservingRow?.claim_token).toBeTruthy();
    expect(reservingRow?.remote_observed_at).toBe(tSeed.toISOString());

    // HTTP 422 rejects the add, GET 200 confirms the remote contact still exists:
    // promote to 'synced' instead of deleting so capacity stays at 2/2.
    releaseAdd(new Response(JSON.stringify({ message: "Invalid email" }), { status: 422 }));
    const syncRes = await concurrentSyncPromise;
    expect(syncRes).toEqual({ status: "failed", outcome: "invalid" });

    const afterReject = await db
      .prepare("SELECT status, claim_token, claim_expires_at, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(reserveHash)
      .first<{ status: string; claim_token: string | null; claim_expires_at: string | null; remote_observed_at: string | null }>();
    expect(afterReject).toEqual({
      status: "synced",
      claim_token: null,
      claim_expires_at: null,
      remote_observed_at: tSeed.toISOString(),
    });

    const snap = await getResendCapacitySnapshot(db, { slotMode: "standalone", contactCap: 2 });
    expect(snap.trackedSlots).toBe(2);
    expect(snap.remainingBeforeCap).toBe(0);

    const thirdRes = await syncSlotResendContactGuarded(
      db,
      TEST_ENV,
      { email: thirdEmail },
      {
        slotMode: "standalone",
        contactCap: 2,
        now: tSeed,
        fetchImpl: async () => {
          throw new Error("should not call Resend when cap is full");
        },
      },
    );
    expect(thirdRes).toEqual({ status: "cap_deferred", outcome: null });
  });

  it("Issue #55: observed !prev reservation releases on GET 404 and retains fail-closed on GET 500 after HTTP 422", async () => {
    const db = dbHandle();
    const tSeed = new Date("2026-12-02T00:00:00.000Z");

    const runObservedRejectCase = async (email: string, getStatus: 404 | 500) => {
      const emailHash = await emailSha256Hex(email);
      let addStarted!: () => void;
      let releaseAdd!: (res: Response) => void;
      const addStartedPromise = new Promise<void>((resolve) => {
        addStarted = resolve;
      });
      const addResponsePromise = new Promise<Response>((resolve) => {
        releaseAdd = resolve;
      });

      let syncPromise!: Promise<Awaited<ReturnType<typeof syncSlotResendContactGuarded>>>;
      await seedResendInventory(db, TEST_ENV, {
        slotMode: "standalone",
        contactCap: 2,
        now: tSeed,
        fetchImpl: async () => {
          syncPromise = syncSlotResendContactGuarded(
            db,
            TEST_ENV,
            { email },
            {
              slotMode: "standalone",
              contactCap: 2,
              now: tSeed,
              fetchImpl: async (_url, init) => {
                if (init?.method === "GET") {
                  return new Response(getStatus === 404 ? null : "{}", { status: getStatus });
                }
                addStarted();
                return await addResponsePromise;
              },
            },
          );
          await addStartedPromise;
          return new Response(
            JSON.stringify({
              object: "list",
              has_more: false,
              data: [{ id: "ct_obs", email, unsubscribed: false }],
            }),
            { status: 200 },
          );
        },
      });

      releaseAdd(new Response(JSON.stringify({ message: "Unprocessable" }), { status: 422 }));
      expect(await syncPromise).toEqual({ status: "failed", outcome: "invalid" });
      return db
        .prepare("SELECT status, claim_token, claim_expires_at, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
        .bind(emailHash)
        .first<{ status: string; claim_token: string | null; claim_expires_at: string | null; remote_observed_at: string | null }>();
    };

    const deletedRow = await runObservedRejectCase("obs-404@example.org", 404);
    expect(deletedRow).toBeNull();

    const uncertainRow = await runObservedRejectCase("obs-500@example.org", 500);
    expect(uncertainRow).toEqual({
      status: "reserving",
      claim_token: null,
      claim_expires_at: null,
      remote_observed_at: tSeed.toISOString(),
    });

    const snap = await getResendCapacitySnapshot(db, { slotMode: "standalone", contactCap: 2 });
    expect(snap.trackedSlots).toBe(1);
    expect(snap.remainingBeforeCap).toBe(1);
  });

  it("Issue #55: synced row deleted and replaced mid-seed stays reserving, releases on GET 404, and promotes on GET 200", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const t1 = new Date("2026-12-02T00:00:00.000Z");

    const runReplaceCase = async (email: string, getStatus: 200 | 404) => {
      const emailHash = await emailSha256Hex(email);
      await db
        .prepare(
          "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at) VALUES (?, 'synced', NULL, NULL, NULL, ?, ?)",
        )
        .bind(emailHash, t0.toISOString(), t0.toISOString())
        .run();

      let addStarted!: () => void;
      let releaseAdd!: (res: Response) => void;
      const addStartedPromise = new Promise<void>((resolve) => {
        addStarted = resolve;
      });
      const addResponsePromise = new Promise<Response>((resolve) => {
        releaseAdd = resolve;
      });

      let replacementSyncPromise!: Promise<Awaited<ReturnType<typeof syncSlotResendContactGuarded>>>;
      const seeded = await seedResendInventory(db, TEST_ENV, {
        contactCap: 2,
        now: t1,
        fetchImpl: async () => {
          const delRes = await deleteResendMemberContact(
            db,
            TEST_ENV,
            { email },
            {
              now: t1,
              fetchImpl: async () => new Response(JSON.stringify({ deleted: true }), { status: 200 }),
            },
          );
          expect(delRes.confirmedDeleted).toBe(true);
          expect(delRes.slotReleased).toBe(true);

          replacementSyncPromise = syncSlotResendContactGuarded(
            db,
            TEST_ENV,
            { email },
            {
              contactCap: 2,
              now: t1,
              fetchImpl: async (_url, init) => {
                if (init?.method === "GET") {
                  return new Response(getStatus === 404 ? null : JSON.stringify({ id: "ct_old" }), {
                    status: getStatus,
                  });
                }
                addStarted();
                return await addResponsePromise;
              },
            },
          );
          await addStartedPromise;

          return new Response(
            JSON.stringify({
              object: "list",
              has_more: false,
              data: [{ id: "ct_old", email, unsubscribed: false }],
            }),
            { status: 200 },
          );
        },
      });

      expect(seeded.slotsUpdated).toBe(1);

      const replacementRow = await db
        .prepare("SELECT status, claim_token, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
        .bind(emailHash)
        .first<{ status: string; claim_token: string | null; remote_observed_at: string | null }>();
      expect(replacementRow?.status).toBe("reserving");
      expect(replacementRow?.claim_token).toBeTruthy();
      expect(replacementRow?.remote_observed_at).toBe(t1.toISOString());

      releaseAdd(new Response(JSON.stringify({ message: "Unprocessable" }), { status: 422 }));
      expect(await replacementSyncPromise).toEqual({ status: "failed", outcome: "invalid" });

      return db
        .prepare("SELECT status, claim_token FROM resend_contact_slots WHERE email_sha256 = ?")
        .bind(emailHash)
        .first<{ status: string; claim_token: string | null }>();
    };

    expect(await runReplaceCase("replace-404@example.org", 404)).toBeNull();
    expect(await runReplaceCase("replace-200@example.org", 200)).toEqual({
      status: "synced",
      claim_token: null,
    });

    const snap = await getResendCapacitySnapshot(db, { contactCap: 2 });
    expect(snap.trackedSlots).toBe(1);
    expect(snap.remainingBeforeCap).toBe(1);
  });

  it("Issue #55: reserving promotion promotes stale uncertain rows, protects active leases, and ignores replaced reservations", async () => {
    const db = dbHandle();
    const t0 = new Date("2026-12-01T00:00:00.000Z");
    const t1 = new Date("2026-12-02T00:00:00.000Z");
    const tActiveExpires = new Date(t1.getTime() + 60_000);

    const staleEmail = "stale-uncertain@example.org";
    const activeEmail = "active-lease@example.org";
    const replacedEmail = "replaced-reserving@example.org";
    const staleHash = await emailSha256Hex(staleEmail);
    const activeHash = await emailSha256Hex(activeEmail);
    const replacedHash = await emailSha256Hex(replacedEmail);

    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at) VALUES (?, 'reserving', NULL, NULL, NULL, ?, ?)",
      )
      .bind(staleHash, t0.toISOString(), t0.toISOString())
      .run();
    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at) VALUES (?, 'reserving', 'active-tok', ?, NULL, ?, ?)",
      )
      .bind(activeHash, tActiveExpires.toISOString(), t0.toISOString(), t0.toISOString())
      .run();
    await db
      .prepare(
        "INSERT INTO resend_contact_slots (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at) VALUES (?, 'reserving', 'old-tok', ?, NULL, ?, ?)",
      )
      .bind(replacedHash, t0.toISOString(), t0.toISOString(), t0.toISOString())
      .run();

    let addStarted!: () => void;
    let releaseAdd!: (res: Response) => void;
    const addStartedPromise = new Promise<void>((resolve) => {
      addStarted = resolve;
    });
    const addResponsePromise = new Promise<Response>((resolve) => {
      releaseAdd = resolve;
    });

    let replacementSyncPromise!: Promise<Awaited<ReturnType<typeof syncSlotResendContactGuarded>>>;
    const seeded = await seedResendInventory(db, TEST_ENV, {
      slotMode: "standalone",
      contactCap: 5,
      now: t1,
      fetchImpl: async () => {
        // Delete expired reserving row and replace it with a fresh in-flight reservation.
        await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(replacedHash).run();
        replacementSyncPromise = syncSlotResendContactGuarded(
          db,
          TEST_ENV,
          { email: replacedEmail },
          {
            slotMode: "standalone",
            contactCap: 5,
            now: t1,
            fetchImpl: async (_url, init) => {
              if (init?.method === "GET") {
                return new Response(null, { status: 404 });
              }
              addStarted();
              return await addResponsePromise;
            },
          },
        );
        await addStartedPromise;

        return new Response(
          JSON.stringify({
            object: "list",
            has_more: false,
            data: [
              { id: "ct_stale", email: staleEmail, unsubscribed: false },
              { id: "ct_active", email: activeEmail, unsubscribed: false },
              { id: "ct_repl", email: replacedEmail, unsubscribed: false },
            ],
          }),
          { status: 200 },
        );
      },
    });

    expect(seeded.slotsUpdated).toBe(3);

    const staleRow = await db
      .prepare("SELECT status, claim_token, claim_expires_at, remote_observed_at, updated_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(staleHash)
      .first<{ status: string; claim_token: string | null; claim_expires_at: string | null; remote_observed_at: string | null; updated_at: string }>();
    expect(staleRow).toEqual({
      status: "synced",
      claim_token: null,
      claim_expires_at: null,
      remote_observed_at: t1.toISOString(),
      updated_at: t1.toISOString(),
    });

    const activeRow = await db
      .prepare("SELECT status, claim_token, claim_expires_at, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(activeHash)
      .first<{ status: string; claim_token: string | null; claim_expires_at: string | null; remote_observed_at: string | null }>();
    expect(activeRow).toEqual({
      status: "reserving",
      claim_token: "active-tok",
      claim_expires_at: tActiveExpires.toISOString(),
      remote_observed_at: t1.toISOString(),
    });

    const replacedRow = await db
      .prepare("SELECT status, claim_token, remote_observed_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(replacedHash)
      .first<{ status: string; claim_token: string | null; remote_observed_at: string | null }>();
    expect(replacedRow?.status).toBe("reserving");
    expect(replacedRow?.claim_token).toBeTruthy();
    expect(replacedRow?.remote_observed_at).toBe(t1.toISOString());

    releaseAdd(new Response(JSON.stringify({ message: "Unprocessable" }), { status: 422 }));
    const syncRes = await replacementSyncPromise;
    expect(syncRes).toEqual({ status: "failed", outcome: "invalid" });

    const replacedAfter = await db
      .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(replacedHash)
      .first<{ n: number }>();
    expect(replacedAfter?.n).toBe(0);
  });

  it("Issue #55: applies LEDGER and OBSERVED ALTER migrations sequentially without duplicate column error", async () => {
    const db = dbHandle();
    await db.prepare("DROP TABLE IF EXISTS resend_contact_slots").run();
    await execStatements(`
      CREATE TABLE resend_contact_slots (
        email_sha256 TEXT PRIMARY KEY,
        status TEXT NOT NULL CHECK (status IN ('reserving', 'synced')),
        claim_token TEXT,
        claim_expires_at TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    await execStatements(RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL);
    await execStatements(RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL);

    const cols = await db
      .prepare("PRAGMA table_info(resend_contact_slots)")
      .all<{ name: string }>();
    const names = new Set((cols.results ?? []).map((c) => c.name));
    expect(names.has("member_id")).toBe(true);
    expect(names.has("remote_observed_at")).toBe(true);

    const seeded = await seedResendInventory(db, TEST_ENV, {
      slotMode: "standalone",
      contactCap: 5,
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl: async () =>
        new Response(
          JSON.stringify({
            object: "list",
            has_more: false,
            data: [{ id: "ct_mig", email: "mig@example.org", unsubscribed: false }],
          }),
          { status: 200 },
        ),
    });
    expect(seeded.slotsInserted).toBe(1);
    expect(seeded.totalTrackedSlots).toBe(1);
  });
});
