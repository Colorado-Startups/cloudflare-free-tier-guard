// SPDX-License-Identifier: Apache-2.0

import { SELF, env } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import {
  DO_SPEND_COUNTERS_MIGRATION_SQL,
  DURABLE_OBJECT_SPEND_METERS,
  DURABLE_OBJECT_SQL_LEDGER_READS,
  DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT,
  DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER,
  reserveDurableObjectD1Budget,
  type DurableObjectSqlReservationResult,
  type DurableObjectSqlUsage,
} from "../../packages/durable-objects/index.ts";

interface TestBindings {
  DB: D1Database;
}

const FIXED_NOW = new Date("2026-12-28T23:30:00.000Z"); // 1800s until UTC midnight
const PER_DO_CAP = 45_000_000;

describe("Durable Objects free-tier guard in workerd", () => {
  it("enforces atomic multi-meter D1 reservations with zero leaked rows on breach", async () => {
    const { DB } = env as unknown as TestBindings;
    await DB.exec(DO_SPEND_COUNTERS_MIGRATION_SQL);
    await DB.prepare("DELETE FROM spend_counters").run();

    const first = await reserveDurableObjectD1Budget(DB, {
      requests: 2,
      durationMs: 2_000, // 250 milli-GB-s
      sqlRowsRead: 100,
      sqlRowsWritten: 8,
      alarms: 1,
      caps: {
        requestsPerDay: 10,
        gbSecondsPerDay: 1,
        sqlRowsReadPerDay: 1_000,
        sqlRowsWrittenPerDay: 10,
        alarmsPerDay: 5,
      },
      now: FIXED_NOW,
    });
    expect(first).toEqual({
      allowed: true,
      status: 200,
      period: "2026-12-28",
      retryAfterSeconds: 0,
    });

    // Breaches sql_rows_written (8 + 5 > 10); none of the other meters should advance.
    const denied = await reserveDurableObjectD1Budget(DB, {
      requests: 3,
      durationMs: 1_000,
      sqlRowsRead: 50,
      sqlRowsWritten: 5,
      alarms: 1,
      caps: {
        requestsPerDay: 10,
        gbSecondsPerDay: 1,
        sqlRowsReadPerDay: 1_000,
        sqlRowsWrittenPerDay: 10,
        alarmsPerDay: 5,
      },
      now: FIXED_NOW,
    });
    expect(denied).toEqual({
      allowed: false,
      status: 429,
      period: "2026-12-28",
      retryAfterSeconds: 1_800,
    });

    const reqRow = await DB.prepare(
      "SELECT used FROM spend_counters WHERE meter = ?1 AND period = ?2",
    )
      .bind(DURABLE_OBJECT_SPEND_METERS.requests, "2026-12-28")
      .first<{ used: number }>();
    expect(reqRow?.used).toBe(2);

    const writeRow = await DB.prepare(
      "SELECT used FROM spend_counters WHERE meter = ?1 AND period = ?2",
    )
      .bind(DURABLE_OBJECT_SPEND_METERS.sqlRowsWritten, "2026-12-28")
      .first<{ used: number }>();
    expect(writeRow?.used).toBe(8);
  });

  it("runs atomic spend_counters reservations with ledger read/write accounting inside a real SQLite Durable Object", async () => {
    const resetRes = await SELF.fetch("https://example.test/do/reset?name=cfg7-test", {
      method: "POST",
    });
    expect(resetRes.status).toBe(200);

    // 5 upserts (requests, gbSeconds, rowsRead, rowsWritten, alarms):
    // ledger reads = 5 + 5 * 2 = 15, ledger writes = 5 * 2 = 10 -> charged reads = 40, writes = 14.
    const expectedReads =
      25 + DURABLE_OBJECT_SQL_LEDGER_READS + 5 * DURABLE_OBJECT_SQL_LEDGER_READS_PER_UPSERT;
    const expectedWrites = 4 + 5 * DURABLE_OBJECT_SQL_LEDGER_WRITES_PER_METER;

    const okRes = await SELF.fetch("https://example.test/do/reserve?name=cfg7-test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: 1,
        durationMs: 1_000,
        sqlRowsRead: 25,
        sqlRowsWritten: 4,
        alarms: 1,
        perObjectStorageBytesCap: PER_DO_CAP,
        caps: {
          requestsPerDay: 5,
          sqlRowsWrittenPerDay: 20,
          alarmsPerDay: 2,
        },
        now: FIXED_NOW.toISOString(),
      }),
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as DurableObjectSqlReservationResult;
    expect(okBody.allowed).toBe(true);
    expect(okBody.used.requests).toBe(1);
    expect(okBody.used.gbSecondsMilli).toBe(125);
    expect(okBody.used.sqlRowsRead).toBe(expectedReads);
    expect(okBody.used.sqlRowsWritten).toBe(expectedWrites);
    expect(okBody.used.alarms).toBe(1);
    expect(okBody.used.databaseSizeBytes).toBeGreaterThan(0);

    // Adoption recipe shape (requests, durationMs, sqlRowsRead, sqlRowsWritten = 4 upserts):
    // ledger writes = 8 + 2 app = 10 -> 14 + 10 = 24 > 20 cap (even though 14 + 2 = 16 would fit).
    const deniedRes = await SELF.fetch("https://example.test/do/reserve?name=cfg7-test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: 1,
        durationMs: 250,
        sqlRowsRead: 10,
        sqlRowsWritten: 2,
        perObjectStorageBytesCap: PER_DO_CAP,
        caps: {
          requestsPerDay: 5,
          sqlRowsWrittenPerDay: 20,
          alarmsPerDay: 2,
        },
        now: FIXED_NOW.toISOString(),
      }),
    });
    expect(deniedRes.status).toBe(429);
    const deniedBody = (await deniedRes.json()) as DurableObjectSqlReservationResult;
    expect(deniedBody.allowed).toBe(false);
    expect(deniedBody.breachedMetric).toBe("sql_rows_written");
    expect(deniedBody.retryAfterSeconds).toBe(1_800);

    const usageRes = await SELF.fetch(
      `https://example.test/do/usage?name=cfg7-test&now=${encodeURIComponent(FIXED_NOW.toISOString())}`,
    );
    expect(usageRes.status).toBe(200);
    const usage = (await usageRes.json()) as DurableObjectSqlUsage;
    expect(usage.requests).toBe(1);
    expect(usage.gbSecondsMilli).toBe(125);
    expect(usage.sqlRowsRead).toBe(expectedReads);
    expect(usage.sqlRowsWritten).toBe(expectedWrites);
    expect(usage.alarms).toBe(1);

    // Pre-flight 8,192-byte ledger headroom bound rejects near-cap reservations without advancing counters.
    const currentDbSize = usage.databaseSizeBytes ?? 0;
    expect(currentDbSize).toBeGreaterThan(0);
    const headroomDeniedRes = await SELF.fetch("https://example.test/do/reserve?name=cfg7-test", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: 1,
        perObjectStorageBytesCap: currentDbSize + 1_024,
        caps: {
          requestsPerDay: 5,
          sqlRowsWrittenPerDay: 100,
          alarmsPerDay: 2,
        },
        now: FIXED_NOW.toISOString(),
      }),
    });
    expect(headroomDeniedRes.status).toBe(429);
    const headroomDenied = (await headroomDeniedRes.json()) as DurableObjectSqlReservationResult;
    expect(headroomDenied.allowed).toBe(false);
    expect(headroomDenied.breachedMetric).toBe("storage_bytes");
    expect(headroomDenied.used.requests).toBe(1);
    expect(headroomDenied.used.sqlRowsWritten).toBe(expectedWrites);

    const usageAfterRes = await SELF.fetch(
      `https://example.test/do/usage?name=cfg7-test&now=${encodeURIComponent(FIXED_NOW.toISOString())}`,
    );
    expect(usageAfterRes.status).toBe(200);
    const usageAfter = (await usageAfterRes.json()) as DurableObjectSqlUsage;
    expect(usageAfter.requests).toBe(1);
    expect(usageAfter.sqlRowsWritten).toBe(expectedWrites);
  });

  it("denies cold DO reservation below ledger headroom without creating spend_counters pages", async () => {
    const coldRes = await SELF.fetch("https://example.test/do/reserve?name=cfg7-cold-headroom", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        requests: 1,
        perObjectStorageBytesCap: 4_096, // below 8,192-byte pre-flight ledger headroom
        caps: {
          requestsPerDay: 5,
          sqlRowsWrittenPerDay: 100,
          alarmsPerDay: 2,
        },
        now: FIXED_NOW.toISOString(),
      }),
    });
    expect(coldRes.status).toBe(429);
    const coldBody = (await coldRes.json()) as DurableObjectSqlReservationResult;
    expect(coldBody.allowed).toBe(false);
    expect(coldBody.breachedMetric).toBe("storage_bytes");
    expect(coldBody.used.requests).toBe(0);
    // A cold SQLite DO starts with 1 header page (4,096 B); zero extra ledger/index pages allocated.
    expect(coldBody.used.databaseSizeBytes).toBeLessThanOrEqual(4_096);
  });
});
