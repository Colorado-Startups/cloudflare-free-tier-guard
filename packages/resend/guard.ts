// SPDX-License-Identifier: Apache-2.0
// Lease-guarded D1 Resend contact-sync engine and append-only SHA-256 suppression
// ledger keeping applications strictly inside Resend's 1,000-contact free tier
// (default safe cap: 950 contacts, 60s expiring reservation leases).
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  RESEND_CLAIM_LEASE_MS,
  RESEND_FREE_CONTACT_CAP,
  addResendContact,
  deleteResendEmail,
  emailSha256Hex,
  normalizeContactEmail,
  unsubscribeResendEmail,
  type ResendClientOptions,
  type ResendOutcome,
} from "./client.js";

export interface ResendD1Meta {
  readonly changes?: number | undefined;
}

export interface ResendD1Result<T = unknown> {
  readonly results?: readonly T[] | undefined;
  readonly meta?: ResendD1Meta | undefined;
}

export interface ResendD1PreparedStatementLike {
  bind(...values: unknown[]): ResendD1PreparedStatementLike;
  first<T = unknown>(colName?: string): Promise<T | null>;
  all<T = unknown>(): Promise<ResendD1Result<T>>;
  run(): Promise<ResendD1Result>;
}

export interface ResendD1DatabaseLike {
  prepare(query: string): ResendD1PreparedStatementLike;
}

export interface ResendGuardEnv {
  readonly RESEND_API_KEY?: string | undefined;
  readonly RESEND_AUDIENCE_ID?: string | undefined;
}

export type ResendSlotSyncMode = "auto" | "standalone" | "shared";

export interface ResendGuardOptions extends ResendClientOptions {
  readonly now?: Date | undefined;
  readonly contactCap?: number | undefined;
  readonly claimLeaseMs?: number | undefined;
  readonly slotMode?: ResendSlotSyncMode | undefined;
  readonly onWarn?: ((message: string) => void) | undefined;
  readonly onError?: ((message: string) => void) | undefined;
}

export interface GuardedResendContactInput {
  readonly memberId: string;
  readonly email: string;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
  readonly optedIn: boolean;
  readonly allowVerifiedReoptIn?: boolean | undefined;
}

export type GuardedResendSyncStatus =
  | "synced"
  | "cap_deferred"
  | "suppressed"
  | "skipped"
  | "error"
  | "failed";

export interface GuardedSlotResendContactInput {
  readonly email: string;
  readonly firstName?: string | undefined;
  readonly lastName?: string | undefined;
}

export interface SlotResendContactResult {
  readonly status: "synced" | "suppressed" | "in_progress" | "cap_deferred" | "skipped" | "failed";
  readonly outcome: ResendOutcome | null;
}

export interface ReconcileResendCounts {
  synced: number;
  unsubscribed: number;
  deferred: number;
  failed: number;
}

function resolveCap(opts?: ResendGuardOptions): number {
  const cap = opts?.contactCap ?? RESEND_FREE_CONTACT_CAP;
  if (!Number.isSafeInteger(cap) || cap < 0) {
    throw new RangeError("contactCap must be a non-negative safe integer");
  }
  return cap;
}

function resolveLeaseMs(opts?: ResendGuardOptions): number {
  const lease = opts?.claimLeaseMs ?? RESEND_CLAIM_LEASE_MS;
  if (!Number.isSafeInteger(lease) || lease <= 0) {
    throw new RangeError("claimLeaseMs must be a positive safe integer");
  }
  return lease;
}

async function ensureMemberNormalizedEmail(
  db: ResendD1DatabaseLike,
  memberId: string,
): Promise<void> {
  const row = await db
    .prepare("SELECT email, email_normalized FROM community_members WHERE id = ?")
    .bind(memberId)
    .first<{ email: string; email_normalized: string | null }>();
  if (!row) return;
  const expected = normalizeContactEmail(row.email);
  if (row.email_normalized !== expected) {
    await db
      .prepare("UPDATE community_members SET email_normalized = ? WHERE id = ? AND email = ?")
      .bind(expected, memberId, row.email)
      .run();
  }
}

const INLINE_BACKFILL_LIMIT = 25;
const MEMBER_PRECEDENCE_ORDER =
  "ORDER BY CASE WHEN m.resend_sync_status = 'suppressed' OR mp.newsletter_opt_in = 0 THEN 0 ELSE 1 END, m.resend_synced DESC, CASE WHEN m.resend_sync_status = 'reserving' THEN 0 ELSE 1 END LIMIT 1";

/**
 * Backfills `community_members.email_normalized` using JS Unicode case-folding
 * (`normalizeContactEmail`) for rows where it is `NULL`. Uses cursor pagination
 * on `id` so concurrent updates cannot cause an early exit.
 */
export async function backfillMemberNormalizedEmails(
  db: ResendD1DatabaseLike,
  batchSize = 100,
): Promise<number> {
  if (!Number.isSafeInteger(batchSize) || batchSize <= 0) {
    throw new RangeError("batchSize must be a positive safe integer");
  }
  let total = 0;
  let lastId: string | null = null;
  for (;;) {
    const batch: ResendD1Result<{ id: string; email: string }> =
      lastId === null
        ? await db
            .prepare("SELECT id, email FROM community_members WHERE email_normalized IS NULL ORDER BY id LIMIT ?")
            .bind(batchSize)
            .all<{ id: string; email: string }>()
        : await db
            .prepare(
              "SELECT id, email FROM community_members WHERE email_normalized IS NULL AND id > ? ORDER BY id LIMIT ?",
            )
            .bind(lastId, batchSize)
            .all<{ id: string; email: string }>();
    const rows = batch.results ?? [];
    if (rows.length === 0) break;
    for (const row of rows) {
      const res = await db
        .prepare(
          "UPDATE community_members SET email_normalized = ? WHERE id = ? AND email = ? AND email_normalized IS NULL",
        )
        .bind(normalizeContactEmail(row.email), row.id, row.email)
        .run();
      if ((res.meta?.changes ?? 0) > 0) {
        total += 1;
      }
      lastId = row.id;
    }
    if (rows.length < batchSize) break;
  }
  return total;
}

async function backfillMemberNormalizedEmailsBounded(
  db: ResendD1DatabaseLike,
): Promise<void> {
  const batch = await db
    .prepare("SELECT id, email FROM community_members WHERE email_normalized IS NULL ORDER BY id LIMIT ?")
    .bind(INLINE_BACKFILL_LIMIT + 1)
    .all<{ id: string; email: string }>();
  const rows = batch.results ?? [];
  if (rows.length > INLINE_BACKFILL_LIMIT) {
    throw new Error(
      "Unbackfilled community_members.email_normalized rows exceed inline limit; run backfillMemberNormalizedEmails() before syncSlotResendContactGuarded()",
    );
  }
  for (const row of rows) {
    await db
      .prepare(
        "UPDATE community_members SET email_normalized = ? WHERE id = ? AND email = ? AND email_normalized IS NULL",
      )
      .bind(normalizeContactEmail(row.email), row.id, row.email)
      .run();
  }
}

/**
 * Records a SHA-256 hash of a normalized email in the append-only
 * `email_suppressions` ledger. Never stores raw email addresses.
 */
export async function recordEmailSuppression(
  db: ResendD1DatabaseLike,
  email: string,
  reason: string,
  now: Date = new Date(),
): Promise<string> {
  const emailHash = await emailSha256Hex(email);
  const cleanReason = String(reason || "unsubscribed").trim() || "unsubscribed";
  await db
    .prepare(
      "INSERT INTO email_suppressions (email_sha256, reason, created_at) VALUES (?, ?, ?) " +
        "ON CONFLICT(email_sha256) DO NOTHING",
    )
    .bind(emailHash, cleanReason, now.toISOString())
    .run();
  return emailHash;
}

/**
 * Checks whether the normalized email's SHA-256 hash exists in `email_suppressions`.
 */
export async function isEmailSuppressed(
  db: ResendD1DatabaseLike,
  email: string,
): Promise<boolean> {
  const emailHash = await emailSha256Hex(email);
  const row = await db
    .prepare("SELECT 1 AS hit FROM email_suppressions WHERE email_sha256 = ?")
    .bind(emailHash)
    .first<{ hit: number }>();
  return Boolean(row);
}

/**
 * Syncs an opted-in member to Resend Contacts behind the shared D1 free-tier
 * cap (default 950), expiring reservation leases (default 60s), slot ownership
 * guards (`resend_slot_owner`), and the append-only `email_suppressions` ledger.
 */
export async function syncResendContactGuarded(
  db: ResendD1DatabaseLike,
  env: ResendGuardEnv,
  input: GuardedResendContactInput,
  opts: ResendGuardOptions = {},
): Promise<GuardedResendSyncStatus> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const contactCap = resolveCap(opts);
  const claimLeaseMs = resolveLeaseMs(opts);

  if (!input.optedIn) {
    return "skipped";
  }

  const normalizedInput = normalizeContactEmail(input.email);
  const emailHash = await emailSha256Hex(normalizedInput);
  await ensureMemberNormalizedEmail(db, input.memberId);

  if (!input.allowVerifiedReoptIn) {
    const suppressed = await db
      .prepare("SELECT 1 AS hit FROM email_suppressions WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ hit: number }>();
    if (suppressed) {
      await db
        .prepare(
          "UPDATE community_members SET resend_sync_status = 'suppressed', updated_at = ? WHERE id = ? AND email_normalized = ? AND resend_synced = 0",
        )
        .bind(nowIso, input.memberId, normalizedInput)
        .run();
      return "suppressed";
    }
  }

  if (!env.RESEND_API_KEY || !env.RESEND_AUDIENCE_ID) {
    return "skipped";
  }

  const staleCutoffIso = new Date(now.getTime() - claimLeaseMs).toISOString();
  const current = await db
    .prepare(
      "SELECT resend_synced, resend_sync_status, resend_claim_expires_at, resend_slot_owner, updated_at FROM community_members WHERE id = ?",
    )
    .bind(input.memberId)
    .first<{
      resend_synced: number;
      resend_sync_status: string;
      resend_claim_expires_at: string | null;
      resend_slot_owner: string | null;
      updated_at: string;
    }>();

  const hasActiveLease =
    current?.resend_sync_status === "reserving" &&
    (current.resend_claim_expires_at !== null
      ? current.resend_claim_expires_at > nowIso
      : current.updated_at > staleCutoffIso);
  if (hasActiveLease) {
    return "cap_deferred";
  }

  const hasSlot = current?.resend_synced === 1;
  const previousStatus = current?.resend_sync_status ?? "synced";
  const claimToken = crypto.randomUUID();
  const leaseExpiresIso = new Date(now.getTime() + claimLeaseMs).toISOString();
  let heldClaimToken: string | null = null;
  let ownsNewSlot = false;

  const tryReserveFreshSlot = async (requireOptIn: boolean): Promise<GuardedResendSyncStatus | "reserved"> => {
    const enforceSuppression = !input.allowVerifiedReoptIn;
    const suppressionClause = enforceSuppression
      ? " AND resend_sync_status != 'suppressed' AND NOT EXISTS (SELECT 1 FROM email_suppressions WHERE email_sha256 = ?)"
      : "";
    const suppressionBindings = enforceSuppression ? [emailHash] : [];
    const reserve = requireOptIn
      ? await db
          .prepare(
            `UPDATE community_members
             SET resend_synced = 1,
                 resend_sync_status = 'reserving',
                 resend_claim_token = ?,
                 resend_claim_expires_at = ?,
                 resend_slot_owner = ?,
                 updated_at = ?
             WHERE id = ?
               AND resend_synced = 0
               AND email_normalized = ?
               AND ((SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) + (SELECT COUNT(*) FROM resend_contact_slots WHERE email_sha256 != ?)) < ?
               AND EXISTS (
                 SELECT 1 FROM member_preferences
                 WHERE member_id = ? AND newsletter_opt_in = 1
               )${suppressionClause}`,
          )
          .bind(
            claimToken,
            leaseExpiresIso,
            claimToken,
            nowIso,
            input.memberId,
            normalizedInput,
            emailHash,
            contactCap,
            input.memberId,
            ...suppressionBindings,
          )
          .run()
      : await db
          .prepare(
            `UPDATE community_members
             SET resend_synced = 1,
                 resend_sync_status = 'reserving',
                 resend_claim_token = ?,
                 resend_claim_expires_at = ?,
                 resend_slot_owner = ?,
                 updated_at = ?
             WHERE id = ?
               AND resend_synced = 0
               AND email_normalized = ?
               AND ((SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) + (SELECT COUNT(*) FROM resend_contact_slots WHERE email_sha256 != ?)) < ?${suppressionClause}`,
          )
          .bind(
            claimToken,
            leaseExpiresIso,
            claimToken,
            nowIso,
            input.memberId,
            normalizedInput,
            emailHash,
            contactCap,
            ...suppressionBindings,
          )
          .run();

    if ((reserve.meta?.changes ?? 0) === 0) {
      const recheck = await db
        .prepare(
          `SELECT m.email, m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
           FROM community_members m
           LEFT JOIN member_preferences mp ON mp.member_id = m.id
           WHERE m.id = ?`,
        )
        .bind(input.memberId)
        .first<{ email: string; resend_synced: number; resend_sync_status: string; newsletter_opt_in: number | null }>();
      if (
        !recheck ||
        normalizeContactEmail(recheck.email) !== normalizedInput ||
        (requireOptIn && recheck.newsletter_opt_in !== 1) ||
        (enforceSuppression &&
          (recheck.resend_sync_status === "suppressed" || (await isEmailSuppressed(db, normalizedInput))))
      ) {
        return "suppressed";
      }
      if (recheck.resend_synced === 1) {
        return recheck.resend_sync_status === "synced" ? "synced" : "cap_deferred";
      }
      await db
        .prepare(
          "UPDATE community_members SET resend_sync_status = 'cap_deferred', updated_at = ? WHERE id = ? AND email_normalized = ? AND resend_synced = 0 AND resend_sync_status != 'suppressed'",
        )
        .bind(nowIso, input.memberId, normalizedInput)
        .run();
      const countRow = await db
        .prepare(
          "SELECT (SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) + (SELECT COUNT(*) FROM resend_contact_slots) AS n",
        )
        .first<{ n: number }>();
      const syncedCount = countRow?.n ?? contactCap;
      opts.onWarn?.(`resend contact sync deferred at free cap: synced=${syncedCount} cap=${contactCap}`);
      return "cap_deferred";
    }
    heldClaimToken = claimToken;
    ownsNewSlot = true;
    return "reserved";
  };

  const handleClaimMiss = async (requireOptIn: boolean): Promise<GuardedResendSyncStatus | "reserved"> => {
    const after = await db
      .prepare(
        `SELECT m.email, m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
         FROM community_members m
         LEFT JOIN member_preferences mp ON mp.member_id = m.id
         WHERE m.id = ?`,
      )
      .bind(input.memberId)
      .first<{ email: string; resend_synced: number; resend_sync_status: string; newsletter_opt_in: number | null }>();
    if (!after || normalizeContactEmail(after.email) !== normalizedInput) {
      return "suppressed";
    }
    if (!input.allowVerifiedReoptIn && after.resend_sync_status === "suppressed") {
      return "suppressed";
    }
    if (after.resend_sync_status === "synced") return "synced";
    if (after.resend_sync_status === "reserving") return "cap_deferred";
    if (
      after.resend_synced === 0 &&
      (requireOptIn ? after.newsletter_opt_in === 1 : after.newsletter_opt_in !== 0)
    ) {
      return await tryReserveFreshSlot(requireOptIn);
    }
    return "suppressed";
  };

  if (!input.allowVerifiedReoptIn && previousStatus === "suppressed") {
    return "suppressed";
  }

  if (!hasSlot) {
    const reserved = await tryReserveFreshSlot(Boolean(input.allowVerifiedReoptIn && previousStatus === "suppressed"));
    if (reserved !== "reserved") return reserved;
  } else if (previousStatus === "reserving") {
    const reclaim = await db
      .prepare(
        `UPDATE community_members
         SET resend_sync_status = 'reserving',
             resend_claim_token = ?,
             resend_claim_expires_at = ?,
             resend_slot_owner = NULL,
             updated_at = ?
         WHERE id = ?
           AND resend_synced = 1
           AND resend_sync_status = 'reserving'
           AND (
             (resend_claim_expires_at IS NOT NULL AND resend_claim_expires_at <= ?)
             OR (resend_claim_expires_at IS NULL AND updated_at <= ?)
           )
           AND email_normalized = ?
           AND NOT EXISTS (
             SELECT 1 FROM member_preferences
             WHERE member_id = ? AND newsletter_opt_in = 0
           )`,
      )
      .bind(
        claimToken,
        leaseExpiresIso,
        nowIso,
        input.memberId,
        nowIso,
        staleCutoffIso,
        normalizedInput,
        input.memberId,
      )
      .run();
    if ((reclaim.meta?.changes ?? 0) === 0) {
      const recovered = await handleClaimMiss(false);
      if (recovered !== "reserved") return recovered;
    } else {
      heldClaimToken = claimToken;
      ownsNewSlot = false;
    }
  } else if (input.allowVerifiedReoptIn && previousStatus === "suppressed") {
    const claim = await db
      .prepare(
        `UPDATE community_members
         SET resend_sync_status = 'reserving',
             resend_claim_token = ?,
             resend_claim_expires_at = ?,
             resend_slot_owner = NULL,
             updated_at = ?
         WHERE id = ?
           AND resend_synced = 1
           AND resend_sync_status = 'suppressed'
           AND email_normalized = ?
           AND EXISTS (
             SELECT 1 FROM member_preferences
             WHERE member_id = ? AND newsletter_opt_in = 1
           )`,
      )
      .bind(claimToken, leaseExpiresIso, nowIso, input.memberId, normalizedInput, input.memberId)
      .run();
    if ((claim.meta?.changes ?? 0) === 0) {
      const recovered = await handleClaimMiss(true);
      if (recovered !== "reserved") return recovered;
    } else {
      heldClaimToken = claimToken;
      ownsNewSlot = false;
    }
  } else if (previousStatus === "error" || previousStatus === "failed" || previousStatus === "pending") {
    const claim = await db
      .prepare(
        `UPDATE community_members
         SET resend_sync_status = 'reserving',
             resend_claim_token = ?,
             resend_claim_expires_at = ?,
             resend_slot_owner = NULL,
             updated_at = ?
         WHERE id = ?
           AND resend_synced = 1
           AND resend_sync_status = ?
           AND email_normalized = ?
           AND NOT EXISTS (
             SELECT 1 FROM member_preferences
             WHERE member_id = ? AND newsletter_opt_in = 0
           )`,
      )
      .bind(claimToken, leaseExpiresIso, nowIso, input.memberId, previousStatus, normalizedInput, input.memberId)
      .run();
    if ((claim.meta?.changes ?? 0) === 0) {
      const recovered = await handleClaimMiss(false);
      if (recovered !== "reserved") return recovered;
    } else {
      heldClaimToken = claimToken;
      ownsNewSlot = false;
    }
  }

  const handleFailure = async (definitiveCreationFailure: boolean): Promise<GuardedResendSyncStatus> => {
    if (ownsNewSlot && heldClaimToken) {
      if (!definitiveCreationFailure) {
        // Uncertain delivery outcome (timeout, network error, 5xx/429): keep
        // capacity reserved so the next attempt retries without overshooting.
        const keep = await db
          .prepare(
            `UPDATE community_members
             SET resend_synced = 1,
                 resend_sync_status = 'failed',
                 resend_claim_token = NULL,
                 resend_claim_expires_at = NULL,
                 resend_slot_owner = NULL,
                 updated_at = ?
             WHERE id = ?
               AND email_normalized = ?
               AND resend_sync_status = 'reserving'
               AND resend_claim_token = ?
               AND resend_slot_owner = ?`,
          )
          .bind(nowIso, input.memberId, normalizedInput, heldClaimToken, heldClaimToken)
          .run();
        let keptMemberSlot = (keep.meta?.changes ?? 0) > 0;
        if (!keptMemberSlot) {
          const fallback = await db
            .prepare(
              `UPDATE community_members
               SET resend_slot_owner = NULL,
                   resend_claim_token = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_token END,
                   resend_claim_expires_at = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_expires_at END,
                   updated_at = ?
               WHERE id = ?
                 AND email_normalized = ?
                 AND resend_slot_owner = ?`,
            )
            .bind(heldClaimToken, heldClaimToken, nowIso, input.memberId, normalizedInput, heldClaimToken)
            .run();
          keptMemberSlot = (fallback.meta?.changes ?? 0) > 0;
        }
        // Member row owns the reserved slot only if we updated it; remove any duplicate anonymous slot.
        if (keptMemberSlot) {
          await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
        }
        return "failed";
      }
      const rollback = await db
        .prepare(
          `UPDATE community_members
           SET resend_synced = 0,
               resend_sync_status = 'failed',
               resend_claim_token = NULL,
               resend_claim_expires_at = NULL,
               resend_slot_owner = NULL,
               updated_at = ?
           WHERE id = ?
             AND email_normalized = ?
             AND resend_sync_status = 'reserving'
             AND resend_claim_token = ?
             AND resend_slot_owner = ?`,
        )
        .bind(nowIso, input.memberId, normalizedInput, heldClaimToken, heldClaimToken)
        .run();
      if ((rollback.meta?.changes ?? 0) === 0) {
        // Release the unconfirmed slot if this attempt still owns it, while
        // preserving any newer status (such as 'suppressed' from a concurrent opt-out).
        await db
          .prepare(
            `UPDATE community_members
             SET resend_synced = 0,
                 resend_slot_owner = NULL,
                 resend_claim_token = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_token END,
                 resend_claim_expires_at = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_expires_at END,
                 updated_at = ?
             WHERE id = ?
               AND email_normalized = ?
               AND resend_slot_owner = ?`,
          )
          .bind(heldClaimToken, heldClaimToken, nowIso, input.memberId, normalizedInput, heldClaimToken)
          .run();
      }
      return "failed";
    }
    if (heldClaimToken) {
      await db
        .prepare(
          `UPDATE community_members
           SET resend_synced = 1,
               resend_sync_status = 'error',
               resend_claim_token = NULL,
               resend_claim_expires_at = NULL,
               updated_at = ?
           WHERE id = ?
             AND email_normalized = ?
             AND resend_sync_status = 'reserving'
             AND resend_claim_token = ?`,
        )
        .bind(nowIso, input.memberId, normalizedInput, heldClaimToken)
        .run();
      return "error";
    }
    const nextStatus = previousStatus === "synced" ? "synced" : "error";
    await db
      .prepare(
        "UPDATE community_members SET resend_synced = 1, resend_sync_status = ?, updated_at = ? WHERE id = ? AND email_normalized = ? AND resend_sync_status != 'suppressed'",
      )
      .bind(nextStatus, nowIso, input.memberId, normalizedInput)
      .run();
    return "error";
  };

  const result = await addResendContact(
    env.RESEND_API_KEY,
    env.RESEND_AUDIENCE_ID,
    {
      email: normalizedInput,
      firstName: input.firstName,
      lastName: input.lastName,
    },
    opts,
  );
  if (result.outcome !== "ok") {
    opts.onError?.(`resend contacts failed: HTTP ${result.status ?? "network"}`);
    return await handleFailure(result.outcome === "invalid" || result.outcome === "unavailable");
  }

  const latest = await db
    .prepare(
      `SELECT m.email, m.resend_sync_status, mp.newsletter_opt_in
       FROM community_members m
       LEFT JOIN member_preferences mp ON mp.member_id = m.id
       WHERE m.id = ?`,
    )
    .bind(input.memberId)
    .first<{
      email: string;
      resend_sync_status: string;
      newsletter_opt_in: number | null;
    }>();

  const latestSuppressed = !input.allowVerifiedReoptIn
    ? await isEmailSuppressed(db, input.email)
    : false;

  const removeStaleContact = async (): Promise<void> => {
    const delOut = await deleteResendEmail(env.RESEND_API_KEY, input.email, opts);
    if (delOut === "ok") {
      await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
    } else if (delOut !== "skipped") {
      await unsubscribeResendEmail(env.RESEND_API_KEY, input.email, opts);
    }
  };

  const compensateUnsubscribe = async (): Promise<GuardedResendSyncStatus> => {
    const comp = await unsubscribeResendEmail(env.RESEND_API_KEY, input.email, opts);
    const nextStatus = comp === "ok" ? "suppressed" : "error";
    const claimGuard = heldClaimToken ?? "";
    const update = await db
      .prepare(
        `UPDATE community_members
         SET resend_synced = 1,
             resend_sync_status = ?,
             resend_claim_token = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_token END,
             resend_claim_expires_at = CASE WHEN resend_claim_token = ? THEN NULL ELSE resend_claim_expires_at END,
             resend_slot_owner = NULL,
             updated_at = ?
         WHERE id = ?
           AND email_normalized = ?
           AND (resend_claim_token IS NULL OR resend_claim_token = ?)
           AND (
             resend_sync_status != 'synced'
             OR (? = 0 AND EXISTS (
               SELECT 1 FROM email_suppressions
               WHERE email_sha256 = ?
             ))
             OR EXISTS (
               SELECT 1 FROM member_preferences
               WHERE member_id = ? AND newsletter_opt_in = 0
             )
           )`,
      )
      .bind(nextStatus, claimGuard, claimGuard, nowIso, input.memberId, normalizedInput, claimGuard, input.allowVerifiedReoptIn ? 1 : 0, emailHash, input.memberId)
      .run();
    if ((update.meta?.changes ?? 0) === 0) {
      return "cap_deferred";
    }
    await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
    return nextStatus;
  };

  if (!latest || normalizeContactEmail(latest.email) !== normalizedInput) {
    await removeStaleContact();
    return "suppressed";
  }

  if (latest.newsletter_opt_in === 0 || latest.resend_sync_status === "suppressed" || latestSuppressed) {
    return await compensateUnsubscribe();
  }

  const finalUpdate = heldClaimToken
    ? await db
        .prepare(
          `UPDATE community_members
           SET resend_synced = 1,
               resend_sync_status = 'synced',
               resend_synced_at = ?,
               resend_contact_id = COALESCE(?, resend_contact_id),
               resend_claim_token = NULL,
               resend_claim_expires_at = NULL,
               resend_slot_owner = NULL,
               updated_at = ?
           WHERE id = ?
             AND email_normalized = ?
             AND resend_sync_status = 'reserving'
             AND resend_claim_token = ?`,
        )
        .bind(nowIso, result.contactId, nowIso, input.memberId, normalizedInput, heldClaimToken)
        .run()
    : await db
        .prepare(
          `UPDATE community_members
           SET resend_synced = 1,
               resend_sync_status = 'synced',
               resend_synced_at = ?,
               resend_contact_id = COALESCE(?, resend_contact_id),
               resend_slot_owner = NULL,
               updated_at = ?
           WHERE id = ? AND email_normalized = ? AND resend_sync_status != 'suppressed'`,
        )
        .bind(nowIso, result.contactId, nowIso, input.memberId, normalizedInput)
        .run();

  if ((finalUpdate.meta?.changes ?? 0) === 0) {
    const afterMiss = await db
      .prepare(
        `SELECT m.email, m.resend_sync_status, mp.newsletter_opt_in
         FROM community_members m
         LEFT JOIN member_preferences mp ON mp.member_id = m.id
         WHERE m.id = ?`,
      )
      .bind(input.memberId)
      .first<{ email: string; resend_sync_status: string; newsletter_opt_in: number | null }>();
    if (!afterMiss || normalizeContactEmail(afterMiss.email) !== normalizedInput) {
      await removeStaleContact();
      return "suppressed";
    }
    if (afterMiss.resend_sync_status === "suppressed" || afterMiss.newsletter_opt_in === 0) {
      return await compensateUnsubscribe();
    }
    if (afterMiss.resend_sync_status === "synced") {
      return "synced";
    }
    if (heldClaimToken) {
      await db
        .prepare(
          "UPDATE community_members SET resend_slot_owner = NULL, updated_at = ? WHERE id = ? AND email_normalized = ? AND resend_slot_owner = ?",
        )
        .bind(nowIso, input.memberId, normalizedInput, heldClaimToken)
        .run();
    }
    return "cap_deferred";
  }

  await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
  return "synced";
}

async function resolveUseMemberTables(
  db: ResendD1DatabaseLike,
  slotMode: ResendSlotSyncMode = "auto",
): Promise<boolean> {
  if (slotMode === "standalone") return false;
  if (slotMode === "shared") return true;
  if (slotMode !== "auto") {
    throw new TypeError("slotMode must be 'auto', 'standalone', or 'shared'");
  }
  const found = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('community_members', 'member_preferences')")
    .all<{ name: string }>();
  const names = new Set((found.results ?? []).map((row) => row.name));
  const hasMembers = names.has("community_members");
  const hasPrefs = names.has("member_preferences");
  if (hasMembers && hasPrefs) return true;
  if (!hasMembers && !hasPrefs) return false;
  throw new Error(
    "Partial Resend member sync schema detected: both community_members and member_preferences are required for shared mode, or pass slotMode: 'standalone'",
  );
}

/**
 * Syncs an anonymous newsletter/waitlist opt-in using only the PII-free
 * hash-only `resend_contact_slots` table and the append-only
 * `email_suppressions` ledger. Supports standalone slot-only mode (when only
 * `RESEND_GUARD_MIGRATION_SQL` is applied) and shared-cap mode (when
 * `RESEND_MEMBER_SYNC_SCHEMA_SQL` is also applied). Checks global cap FIRST so
 * callers never leak whether an address is suppressed or already subscribed.
 */
export async function syncSlotResendContactGuarded(
  db: ResendD1DatabaseLike,
  env: ResendGuardEnv,
  input: GuardedSlotResendContactInput,
  opts: ResendGuardOptions = {},
): Promise<SlotResendContactResult> {
  if (!env.RESEND_API_KEY || !env.RESEND_AUDIENCE_ID) {
    return { status: "skipped", outcome: null };
  }
  const apiKey = env.RESEND_API_KEY;
  const audienceId = env.RESEND_AUDIENCE_ID;
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const contactCap = resolveCap(opts);
  const claimLeaseMs = resolveLeaseMs(opts);
  const leaseExpiresIso = new Date(now.getTime() + claimLeaseMs).toISOString();
  const normalized = normalizeContactEmail(input.email);
  const emailHash = await emailSha256Hex(normalized);
  const useMemberTables = await resolveUseMemberTables(db, opts.slotMode);
  if (useMemberTables) {
    await backfillMemberNormalizedEmailsBounded(db);
  }

  const countUsedSlots = async (): Promise<number> => {
    const sql = useMemberTables
      ? "SELECT (SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) + (SELECT COUNT(*) FROM resend_contact_slots) AS n"
      : "SELECT COUNT(*) AS n FROM resend_contact_slots";
    const row = await db.prepare(sql).first<{ n: number }>();
    return row?.n ?? 0;
  };

  const finishSlotAdd = async (claimToken: string, ownsNewSlot: boolean): Promise<SlotResendContactResult> => {
    const res = await addResendContact(
      apiKey,
      audienceId,
      { email: normalized, firstName: input.firstName, lastName: input.lastName },
      opts,
    );
    if (res.outcome !== "ok") {
      const definitiveFailure = ownsNewSlot && (res.outcome === "invalid" || res.outcome === "unavailable");
      if (definitiveFailure) {
        await db
          .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?")
          .bind(emailHash, claimToken)
          .run();
      } else {
        // Keep the slot row so capacity remains reserved on uncertain delivery
        // errors or reclaimed leases; only release lease ownership.
        await db
          .prepare(
            "UPDATE resend_contact_slots SET claim_token = NULL, claim_expires_at = NULL, updated_at = ? WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
          )
          .bind(nowIso, emailHash, claimToken)
          .run();
      }
      return { status: "failed", outcome: res.outcome };
    }

    if (await isEmailSuppressed(db, normalized)) {
      const delOut = await deleteResendEmail(apiKey, normalized, opts);
      if (delOut === "ok") {
        await db
          .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?")
          .bind(emailHash, claimToken)
          .run();
      } else {
        await unsubscribeResendEmail(apiKey, normalized, opts);
        await db
          .prepare(
            "UPDATE resend_contact_slots SET status = 'synced', claim_token = NULL, claim_expires_at = NULL, updated_at = ? WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
          )
          .bind(nowIso, emailHash, claimToken)
          .run();
      }
      return { status: "suppressed", outcome: null };
    }

    await db
      .prepare(
        "UPDATE resend_contact_slots SET status = 'synced', claim_token = NULL, claim_expires_at = NULL, updated_at = ? WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
      )
      .bind(nowIso, emailHash, claimToken)
      .run();
    return { status: "synced", outcome: "ok" };
  };

  const reclaimReservingSlot = async (): Promise<SlotResendContactResult> => {
    const reclaimToken = crypto.randomUUID();
    const reclaim = await db
      .prepare(
        `UPDATE resend_contact_slots
         SET claim_token = ?, claim_expires_at = ?, updated_at = ?
         WHERE email_sha256 = ?
           AND status = 'reserving'
           AND (claim_expires_at IS NULL OR claim_expires_at <= ?)`,
      )
      .bind(reclaimToken, leaseExpiresIso, nowIso, emailHash, nowIso)
      .run();
    if ((reclaim.meta?.changes ?? 0) === 0) {
      return { status: "in_progress", outcome: null };
    }
    if (await isEmailSuppressed(db, normalized)) {
      const delOut = await deleteResendEmail(apiKey, normalized, opts);
      if (delOut === "ok") {
        await db
          .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?")
          .bind(emailHash, reclaimToken)
          .run();
      } else {
        await unsubscribeResendEmail(apiKey, normalized, opts);
        await db
          .prepare(
            "UPDATE resend_contact_slots SET claim_token = NULL, claim_expires_at = NULL, updated_at = ? WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
          )
          .bind(nowIso, emailHash, reclaimToken)
          .run();
      }
      return { status: "suppressed", outcome: null };
    }
    if (useMemberTables) {
      const reclaimMember = await db
        .prepare(
          `SELECT m.resend_sync_status, mp.newsletter_opt_in
           FROM community_members m
           LEFT JOIN member_preferences mp ON mp.member_id = m.id
           WHERE m.email_normalized = ?
           ${MEMBER_PRECEDENCE_ORDER}`,
        )
        .bind(normalized)
        .first<{ resend_sync_status: string; newsletter_opt_in: number | null }>();
      if (reclaimMember && (reclaimMember.resend_sync_status === "suppressed" || reclaimMember.newsletter_opt_in === 0)) {
        const unsub = await unsubscribeResendEmail(apiKey, normalized, opts);
        // Unsubscribe keeps the contact at Resend, so keep capacity reserved.
        // Keep status 'reserving' if unsubscribe failed so a later retry re-attempts it.
        await db
          .prepare(
            "UPDATE resend_contact_slots SET status = ?, claim_token = NULL, claim_expires_at = NULL, updated_at = ? WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
          )
          .bind(unsub === "ok" ? "synced" : "reserving", nowIso, emailHash, reclaimToken)
          .run();
        return { status: "suppressed", outcome: null };
      }
    }
    return await finishSlotAdd(reclaimToken, false);
  };

  const existingReserving = await db
    .prepare("SELECT claim_expires_at FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving'")
    .bind(emailHash)
    .first<{ claim_expires_at: string | null }>();
  if (existingReserving) {
    if (existingReserving.claim_expires_at !== null && existingReserving.claim_expires_at > nowIso) {
      return { status: "in_progress", outcome: null };
    }
    return await reclaimReservingSlot();
  }

  const currentTotal = await countUsedSlots();
  if (currentTotal >= contactCap) {
    opts.onWarn?.(`resend contact sync deferred at free cap: synced=${currentTotal} cap=${contactCap}`);
    return { status: "cap_deferred", outcome: null };
  }

  if (await isEmailSuppressed(db, normalized)) {
    return { status: "suppressed", outcome: null };
  }

  const refreshSyncedMember = async (): Promise<SlotResendContactResult> => {
    const res = await addResendContact(
      apiKey,
      audienceId,
      { email: normalized, firstName: input.firstName, lastName: input.lastName },
      opts,
    );
    if (res.outcome !== "ok") {
      return { status: "failed", outcome: res.outcome };
    }
    const latestMember = await db
      .prepare(
        `SELECT m.resend_sync_status, mp.newsletter_opt_in
         FROM community_members m
         LEFT JOIN member_preferences mp ON mp.member_id = m.id
         WHERE m.email_normalized = ?
         ${MEMBER_PRECEDENCE_ORDER}`,
      )
      .bind(normalized)
      .first<{ resend_sync_status: string; newsletter_opt_in: number | null }>();
    if (
      (await isEmailSuppressed(db, normalized)) ||
      latestMember?.resend_sync_status === "suppressed" ||
      latestMember?.newsletter_opt_in === 0
    ) {
      const unsub = await unsubscribeResendEmail(apiKey, normalized, opts);
      if (unsub !== "ok" && unsub !== "skipped") {
        await db
          .prepare(
            "UPDATE community_members SET resend_sync_status = 'error', updated_at = ? WHERE email_normalized = ? AND (resend_sync_status != 'synced' OR EXISTS (SELECT 1 FROM email_suppressions WHERE email_sha256 = ?) OR EXISTS (SELECT 1 FROM member_preferences WHERE member_id = community_members.id AND newsletter_opt_in = 0))",
          )
          .bind(nowIso, normalized, emailHash)
          .run();
      }
      return { status: "suppressed", outcome: null };
    }
    return { status: "synced", outcome: "ok" };
  };

  if (useMemberTables) {
    const member = await db
      .prepare(
        `SELECT m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
         FROM community_members m
         LEFT JOIN member_preferences mp ON mp.member_id = m.id
         WHERE m.email_normalized = ?
         ${MEMBER_PRECEDENCE_ORDER}`,
      )
      .bind(normalized)
      .first<{ resend_synced: number; resend_sync_status: string; newsletter_opt_in: number | null }>();
    if (member) {
      if (member.resend_sync_status === "suppressed") return { status: "suppressed", outcome: null };
      if (member.resend_synced === 1) {
        if (member.newsletter_opt_in === 0) return { status: "suppressed", outcome: null };
        if (member.resend_sync_status === "reserving") return { status: "in_progress", outcome: null };
        return await refreshSyncedMember();
      }
    }
  }

  const refreshExistingSlot = async (): Promise<SlotResendContactResult> => {
    const res = await addResendContact(
      apiKey,
      audienceId,
      { email: normalized, firstName: input.firstName, lastName: input.lastName },
      opts,
    );
    if (res.outcome !== "ok") {
      return { status: "failed", outcome: res.outcome };
    }
    if (await isEmailSuppressed(db, normalized)) {
      const delOut = await deleteResendEmail(apiKey, normalized, opts);
      if (delOut === "ok") {
        await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
      } else {
        await unsubscribeResendEmail(apiKey, normalized, opts);
      }
      return { status: "suppressed", outcome: null };
    }
    await db
      .prepare("UPDATE resend_contact_slots SET updated_at = ? WHERE email_sha256 = ?")
      .bind(nowIso, emailHash)
      .run();
    return { status: "synced", outcome: "ok" };
  };

  const existingSlot = await db
    .prepare("SELECT status FROM resend_contact_slots WHERE email_sha256 = ?")
    .bind(emailHash)
    .first<{ status: string }>();
  if (existingSlot) {
    if (existingSlot.status === "reserving") return { status: "in_progress", outcome: null };
    return await refreshExistingSlot();
  }

  const claimToken = crypto.randomUUID();
  const reserve = useMemberTables
    ? await db
        .prepare(
          `INSERT INTO resend_contact_slots
             (email_sha256, status, claim_token, claim_expires_at, created_at, updated_at)
           SELECT ?, 'reserving', ?, ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM resend_contact_slots WHERE email_sha256 = ?
           )
             AND NOT EXISTS (
               SELECT 1 FROM email_suppressions WHERE email_sha256 = ?
             )
             AND NOT EXISTS (
               SELECT 1 FROM community_members WHERE email_normalized = ? AND resend_synced = 1
             )
             AND (
               (SELECT COUNT(*) FROM community_members WHERE resend_synced = 1) +
               (SELECT COUNT(*) FROM resend_contact_slots)
             ) < ?`,
        )
        .bind(
          emailHash,
          claimToken,
          leaseExpiresIso,
          nowIso,
          nowIso,
          emailHash,
          emailHash,
          normalized,
          contactCap,
        )
        .run()
    : await db
        .prepare(
          `INSERT INTO resend_contact_slots
             (email_sha256, status, claim_token, claim_expires_at, created_at, updated_at)
           SELECT ?, 'reserving', ?, ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM resend_contact_slots WHERE email_sha256 = ?
           )
             AND NOT EXISTS (
               SELECT 1 FROM email_suppressions WHERE email_sha256 = ?
             )
             AND (SELECT COUNT(*) FROM resend_contact_slots) < ?`,
        )
        .bind(emailHash, claimToken, leaseExpiresIso, nowIso, nowIso, emailHash, emailHash, contactCap)
        .run();

  if ((reserve.meta?.changes ?? 0) === 0) {
    if (await isEmailSuppressed(db, normalized)) {
      return { status: "suppressed", outcome: null };
    }
    const recheckSlot = await db
      .prepare("SELECT status, claim_expires_at FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ status: string; claim_expires_at: string | null }>();
    if (recheckSlot) {
      if (recheckSlot.status === "reserving") {
        if (recheckSlot.claim_expires_at !== null && recheckSlot.claim_expires_at > nowIso) {
          return { status: "in_progress", outcome: null };
        }
        return await reclaimReservingSlot();
      }
      return await refreshExistingSlot();
    }
    if (useMemberTables) {
      const recheckMember = await db
        .prepare(
          `SELECT m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
           FROM community_members m
           LEFT JOIN member_preferences mp ON mp.member_id = m.id
           WHERE m.email_normalized = ?
           ${MEMBER_PRECEDENCE_ORDER}`,
        )
        .bind(normalized)
        .first<{ resend_synced: number; resend_sync_status: string; newsletter_opt_in: number | null }>();
      if (recheckMember?.resend_sync_status === "suppressed") return { status: "suppressed", outcome: null };
      if (recheckMember?.resend_synced === 1) {
        if (recheckMember.newsletter_opt_in === 0) return { status: "suppressed", outcome: null };
        if (recheckMember.resend_sync_status === "reserving") return { status: "in_progress", outcome: null };
        return await refreshSyncedMember();
      }
    }
    const syncedCount = await countUsedSlots();
    opts.onWarn?.(`resend contact sync deferred at free cap: synced=${syncedCount} cap=${contactCap}`);
    return { status: "cap_deferred", outcome: null };
  }

  return await finishSlotAdd(claimToken, true);
}

/**
 * Unsubscribes a member in Resend Global Contacts by normalized current email
 * and records `'suppressed'` on success or `'error'` for later retry.
 */
export async function unsubscribeResendContact(
  db: ResendD1DatabaseLike,
  env: Pick<ResendGuardEnv, "RESEND_API_KEY">,
  input: { readonly memberId: string; readonly email: string },
  opts: ResendGuardOptions = {},
): Promise<ResendOutcome | "skipped"> {
  if (!env.RESEND_API_KEY) {
    return "skipped";
  }
  const nowIso = (opts.now ?? new Date()).toISOString();
  const normalizedInput = normalizeContactEmail(input.email);
  await ensureMemberNormalizedEmail(db, input.memberId);
  const markStatus = async (status: "suppressed" | "error") => {
    await db
      .prepare(
        "UPDATE community_members SET resend_sync_status = ?, resend_claim_token = NULL, resend_claim_expires_at = NULL, updated_at = ? WHERE id = ? AND email_normalized = ?",
      )
      .bind(status, nowIso, input.memberId, normalizedInput)
      .run();
  };

  try {
    const outcome = await unsubscribeResendEmail(env.RESEND_API_KEY, input.email, opts);
    await markStatus(outcome === "ok" ? "suppressed" : "error");
    return outcome;
  } catch {
    await markStatus("error");
    return "delivery";
  }
}

/**
 * Retries up to `limit` (default 20) verified members whose Resend sync failed
 * (`'error'`, `'failed'`, or expired `'reserving'`). Skips `'cap_deferred'` so
 * free-tier caps are never retried as errors. Returns counts only (zero PII).
 */
export async function reconcilePendingResendPreferences(
  db: ResendD1DatabaseLike,
  env: ResendGuardEnv,
  opts: ResendGuardOptions & { readonly limit?: number | undefined } = {},
): Promise<ReconcileResendCounts> {
  const counts: ReconcileResendCounts = { synced: 0, unsubscribed: 0, deferred: 0, failed: 0 };
  if (!env.RESEND_API_KEY) {
    return counts;
  }
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const claimLeaseMs = resolveLeaseMs(opts);
  const limit = opts.limit ?? 20;
  if (!Number.isSafeInteger(limit) || limit <= 0) {
    throw new RangeError("limit must be a positive safe integer");
  }

  const staleCutoffIso = new Date(now.getTime() - claimLeaseMs).toISOString();
  const pending = await db
    .prepare(
      `SELECT m.id, m.email, mp.newsletter_opt_in
       FROM community_members m
       JOIN member_preferences mp ON mp.member_id = m.id
       WHERE m.email_verified_at IS NOT NULL
         AND (
           m.resend_sync_status IN ('error', 'failed')
           OR (
             m.resend_sync_status = 'reserving'
             AND (
               (m.resend_claim_expires_at IS NOT NULL AND m.resend_claim_expires_at <= ?)
               OR (m.resend_claim_expires_at IS NULL AND m.updated_at <= ?)
             )
           )
         )
       ORDER BY m.updated_at ASC
       LIMIT ?`,
    )
    .bind(nowIso, staleCutoffIso, limit)
    .all<{ id: string; email: string; newsletter_opt_in: number }>();

  for (const row of pending.results ?? []) {
    const suppressed = await isEmailSuppressed(db, row.email);
    if (row.newsletter_opt_in === 0 || suppressed) {
      const outcome = await unsubscribeResendContact(
        db,
        env,
        { memberId: row.id, email: row.email },
        opts,
      );
      if (outcome === "ok") counts.unsubscribed += 1;
      else counts.failed += 1;
    } else if (row.newsletter_opt_in === 1 && env.RESEND_AUDIENCE_ID) {
      const status = await syncResendContactGuarded(
        db,
        env,
        { memberId: row.id, email: row.email, optedIn: true },
        opts,
      );
      if (status === "synced") counts.synced += 1;
      else if (status === "cap_deferred") counts.deferred += 1;
      else if (status === "suppressed") counts.unsubscribed += 1;
      else counts.failed += 1;
    }
  }

  return counts;
}
