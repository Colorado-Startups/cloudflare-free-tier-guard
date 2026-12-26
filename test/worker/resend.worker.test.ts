// SPDX-License-Identifier: Apache-2.0
import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import {
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_SYNC_SCHEMA_SQL,
  emailSha256Hex,
  isEmailSuppressed,
  reconcilePendingResendPreferences,
  recordEmailSuppression,
  syncResendContactGuarded,
  syncSlotResendContactGuarded,
  type ResendD1DatabaseLike,
} from "../../packages/resend/index.ts";

function dbHandle(): ResendD1DatabaseLike & { exec(sql: string): Promise<unknown> } {
  return env.DB as unknown as ResendD1DatabaseLike & { exec(sql: string): Promise<unknown> };
}

async function execStatements(sql: string): Promise<void> {
  const db = dbHandle();
  const statements = sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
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

  it("reconcilePendingResendPreferences respects email_suppressions and does not count suppressed as failed", async () => {
    const db = dbHandle();
    await seedMember("m-sup-rec", "suprec@example.org", 1, "error", 1);
    await recordEmailSuppression(db, "suprec@example.org", "user_unsubscribed");
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response(JSON.stringify({ id: "ct_bad" }), { status: 201 });
    };

    const counts = await reconcilePendingResendPreferences(db, TEST_ENV, {
      now: new Date("2026-12-02T00:00:00.000Z"),
      fetchImpl,
    });
    expect(counts).toEqual({ synced: 0, unsubscribed: 1, deferred: 0, failed: 0 });
    expect(called).toBe(false);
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
