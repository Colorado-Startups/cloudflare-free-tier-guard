// SPDX-License-Identifier: Apache-2.0
// Lease-guarded D1 Resend contact-sync engine and append-only SHA-256 suppression
// ledger keeping applications strictly inside Resend's 1,000-contact free tier
// (default safe cap: 950 contacts, 60s expiring reservation leases).
// Zero node:* imports: compatible with Cloudflare Workers (workerd) and Node >=24.

import {
  RESEND_CLAIM_LEASE_MS,
  RESEND_FREE_CONTACT_CAP,
  addResendContact,
  deleteResendContactVerified,
  emailSha256Hex,
  listResendContacts,
  normalizeContactEmail,
  unsubscribeResendEmail,
  type ListResendContactsOptions,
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

export interface ResendGuardOptions extends ResendClientOptions {
  readonly now?: Date | undefined;
  readonly contactCap?: number | undefined;
  readonly claimLeaseMs?: number | undefined;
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

export interface ResendCapacitySnapshot {
  readonly trackedSlots: number;
  readonly slotTableSynced: number;
  readonly slotTableReserving: number;
  readonly unlinkedSyncedMembers: number;
  readonly suppressionCount: number;
  readonly contactCap: number;
  readonly remainingBeforeCap: number;
}

export interface SeedResendInventoryOptions extends ResendGuardOptions, ListResendContactsOptions {
  readonly recordUnsubscribedSuppressions?: boolean | undefined;
  readonly pruneMissing?: boolean | undefined;
}

export interface SeedResendInventoryResult {
  readonly outcome: ResendOutcome | "skipped";
  readonly status: number | null;
  readonly complete: boolean;
  readonly pagesFetched: number;
  readonly remoteContacts: number;
  readonly remoteUnsubscribed: number;
  readonly slotsInserted: number;
  readonly slotsUpdated: number;
  readonly slotsPruned: number;
  readonly suppressionsRecorded: number;
  readonly totalTrackedSlots: number;
  readonly remainingBeforeCap: number;
}

export interface DeleteResendMemberContactInput {
  readonly memberId?: string | undefined;
  readonly email: string;
  readonly suppressReason?: string | undefined;
  readonly deleteMemberRow?: boolean | undefined;
}

export interface DeleteResendMemberContactResult {
  readonly emailSha256: string;
  readonly outcome: ResendOutcome | "skipped";
  readonly confirmedDeleted: boolean;
  readonly status: number | null;
  readonly slotReleased: boolean;
  readonly slotRetained: boolean;
  readonly memberDeleted: boolean;
  readonly suppressionRecorded: boolean;
}

const TRACKED_CAPACITY_SQL =
  "(SELECT COUNT(*) FROM resend_contact_slots) + " +
  "(SELECT COUNT(*) FROM community_members m " +
  "WHERE m.resend_synced = 1 " +
  "AND NOT EXISTS (SELECT 1 FROM resend_contact_slots s WHERE s.member_id = m.id))";

async function hasCommunityMembersTable(db: ResendD1DatabaseLike): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'community_members'")
    .first<{ ok: number }>();
  return Boolean(row);
}

async function upsertSyncedSlot(
  db: ResendD1DatabaseLike,
  emailHash: string,
  memberId: string | null,
  nowIso: string,
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO resend_contact_slots
         (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at)
       VALUES (?, 'synced', NULL, NULL, ?, ?, ?)
       ON CONFLICT(email_sha256) DO UPDATE SET
         status = 'synced',
         claim_token = NULL,
         claim_expires_at = NULL,
         member_id = ?,
         updated_at = excluded.updated_at`,
    )
    .bind(emailHash, memberId, nowIso, nowIso, memberId)
    .run();
}

/**
 * Returns a PII-free capacity snapshot across `resend_contact_slots` and any
 * legacy `community_members` rows with `resend_synced = 1` not yet linked to a
 * slot row.
 */
export async function getResendCapacitySnapshot(
  db: ResendD1DatabaseLike,
  opts: Pick<ResendGuardOptions, "now" | "contactCap"> = {},
): Promise<ResendCapacitySnapshot> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const contactCap = resolveCap(opts);

  await db
    .prepare("DELETE FROM resend_contact_slots WHERE status = 'reserving' AND claim_expires_at <= ?")
    .bind(nowIso)
    .run();

  const slotSyncedRow = await db
    .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots WHERE status = 'synced'")
    .first<{ n: number }>();
  const slotReservingRow = await db
    .prepare("SELECT COUNT(*) AS n FROM resend_contact_slots WHERE status = 'reserving'")
    .first<{ n: number }>();
  const suppressionRow = await db
    .prepare("SELECT COUNT(*) AS n FROM email_suppressions")
    .first<{ n: number }>();

  let unlinkedSyncedMembers = 0;
  if (await hasCommunityMembersTable(db)) {
    const unlinkedRow = await db
      .prepare(
        `SELECT COUNT(*) AS n FROM community_members m
         WHERE m.resend_synced = 1
           AND NOT EXISTS (SELECT 1 FROM resend_contact_slots s WHERE s.member_id = m.id)`,
      )
      .first<{ n: number }>();
    unlinkedSyncedMembers = unlinkedRow?.n ?? 0;
  }

  const slotTableSynced = slotSyncedRow?.n ?? 0;
  const slotTableReserving = slotReservingRow?.n ?? 0;
  const suppressionCount = suppressionRow?.n ?? 0;
  const trackedSlots = slotTableSynced + slotTableReserving + unlinkedSyncedMembers;
  const remainingBeforeCap = trackedSlots >= contactCap ? 0 : contactCap - trackedSlots;

  return {
    trackedSlots,
    slotTableSynced,
    slotTableReserving,
    unlinkedSyncedMembers,
    suppressionCount,
    contactCap,
    remainingBeforeCap,
  };
}

/**
 * Seeds the member-lifecycle-independent `resend_contact_slots` ledger from
 * existing remote Resend Contacts before admitting new writes. Stores SHA-256
 * hashes only (zero raw emails), links matching `community_members` IDs to
 * avoid double-counting, optionally records unsubscribed remote contacts in
 * `email_suppressions`, and prunes missing `synced` rows only when
 * `pruneMissing` is true on a complete global (non-segmented) listing.
 */
export async function seedResendInventory(
  db: ResendD1DatabaseLike,
  env: Pick<ResendGuardEnv, "RESEND_API_KEY">,
  opts: SeedResendInventoryOptions = {},
): Promise<SeedResendInventoryResult> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const contactCap = resolveCap(opts);
  const recordUnsubscribed = opts.recordUnsubscribedSuppressions !== false;

  const listed = await listResendContacts(env.RESEND_API_KEY, opts);
  if (listed.outcome !== "ok") {
    const snapshot = await getResendCapacitySnapshot(db, { now, contactCap });
    return {
      outcome: listed.outcome,
      status: listed.status,
      complete: false,
      pagesFetched: listed.pagesFetched,
      remoteContacts: listed.totalContacts,
      remoteUnsubscribed: listed.unsubscribedCount,
      slotsInserted: 0,
      slotsUpdated: 0,
      slotsPruned: 0,
      suppressionsRecorded: 0,
      totalTrackedSlots: snapshot.trackedSlots,
      remainingBeforeCap: snapshot.remainingBeforeCap,
    };
  }

  const hashToMemberId = new Map<string, string>();
  if (await hasCommunityMembersTable(db)) {
    const members = await db
      .prepare("SELECT id, email FROM community_members")
      .all<{ id: string; email: string }>();
    for (const row of members.results ?? []) {
      const hash = await emailSha256Hex(row.email);
      hashToMemberId.set(hash, row.id);
    }
  }

  const existingRows = await db
    .prepare("SELECT email_sha256, status, member_id FROM resend_contact_slots")
    .all<{ email_sha256: string; status: string; member_id: string | null }>();
  const existing = new Map<string, { status: string; memberId: string | null }>();
  for (const row of existingRows.results ?? []) {
    existing.set(row.email_sha256, { status: row.status, memberId: row.member_id });
  }

  const remoteHashes = new Set<string>();
  let slotsInserted = 0;
  let slotsUpdated = 0;
  let suppressionsRecorded = 0;

  for (const contact of listed.contacts) {
    remoteHashes.add(contact.emailSha256);
    const matchedMemberId = hashToMemberId.get(contact.emailSha256) ?? null;
    const prev = existing.get(contact.emailSha256);
    if (!prev) {
      await db
        .prepare(
          `INSERT INTO resend_contact_slots
             (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at)
           VALUES (?, 'synced', NULL, NULL, ?, ?, ?)
           ON CONFLICT(email_sha256) DO UPDATE SET
             status = 'synced',
             claim_token = NULL,
             claim_expires_at = NULL,
             member_id = COALESCE(excluded.member_id, resend_contact_slots.member_id),
             updated_at = excluded.updated_at`,
        )
        .bind(contact.emailSha256, matchedMemberId, nowIso, nowIso)
        .run();
      slotsInserted += 1;
    } else {
      await db
        .prepare(
          `UPDATE resend_contact_slots
           SET status = 'synced',
               claim_token = NULL,
               claim_expires_at = NULL,
               member_id = COALESCE(?, member_id),
               updated_at = ?
           WHERE email_sha256 = ?`,
        )
        .bind(matchedMemberId, nowIso, contact.emailSha256)
        .run();
      slotsUpdated += 1;
    }

    if (contact.unsubscribed && recordUnsubscribed) {
      const supRes = await db
        .prepare(
          "INSERT INTO email_suppressions (email_sha256, reason, created_at) VALUES (?, 'resend_inventory_unsubscribed', ?) " +
            "ON CONFLICT(email_sha256) DO NOTHING",
        )
        .bind(contact.emailSha256, nowIso)
        .run();
      if ((supRes.meta?.changes ?? 0) > 0) {
        suppressionsRecorded += 1;
      }
    }
  }

  let slotsPruned = 0;
  if (opts.pruneMissing === true && listed.complete === true && !opts.segmentId) {
    for (const [hash, info] of existing.entries()) {
      if (info.status === "synced" && !remoteHashes.has(hash)) {
        const delRes = await db
          .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'synced'")
          .bind(hash)
          .run();
        if ((delRes.meta?.changes ?? 0) > 0) {
          slotsPruned += 1;
        }
      }
    }
  }

  const snapshot = await getResendCapacitySnapshot(db, { now, contactCap });
  return {
    outcome: "ok",
    status: listed.status,
    complete: listed.complete,
    pagesFetched: listed.pagesFetched,
    remoteContacts: listed.totalContacts,
    remoteUnsubscribed: listed.unsubscribedCount,
    slotsInserted,
    slotsUpdated,
    slotsPruned,
    suppressionsRecorded,
    totalTrackedSlots: snapshot.trackedSlots,
    remainingBeforeCap: snapshot.remainingBeforeCap,
  };
}

/**
 * Deletes a member contact from Resend with verified confirmation before
 * releasing its `resend_contact_slots` capacity row. If remote deletion fails
 * or is skipped (missing API key), the hash-only slot row is retained even when
 * the `community_members` row is deleted so free-tier capacity never drops
 * silently.
 */
export async function deleteResendMemberContact(
  db: ResendD1DatabaseLike,
  env: Pick<ResendGuardEnv, "RESEND_API_KEY">,
  input: DeleteResendMemberContactInput,
  opts: ResendGuardOptions = {},
): Promise<DeleteResendMemberContactResult> {
  const now = opts.now ?? new Date();
  const nowIso = now.toISOString();
  const normalized = normalizeContactEmail(input.email);
  const emailHash = await emailSha256Hex(normalized);

  let suppressionRecorded = false;
  if (input.suppressReason) {
    await recordEmailSuppression(db, normalized, input.suppressReason, now);
    suppressionRecorded = true;
  }

  const memberTableExists = await hasCommunityMembersTable(db);
  const existingSlot = await db
    .prepare("SELECT status, member_id FROM resend_contact_slots WHERE email_sha256 = ?")
    .bind(emailHash)
    .first<{ status: string; member_id: string | null }>();

  let memberRow: { id: string; resend_synced: number } | null = null;
  if (memberTableExists) {
    memberRow = input.memberId
      ? await db
          .prepare("SELECT id, resend_synced FROM community_members WHERE id = ?")
          .bind(input.memberId)
          .first<{ id: string; resend_synced: number }>()
      : await db
          .prepare("SELECT id, resend_synced FROM community_members WHERE LOWER(TRIM(email)) = ?")
          .bind(normalized)
          .first<{ id: string; resend_synced: number }>();
  }

  const effectiveMemberId = input.memberId ?? memberRow?.id ?? existingSlot?.member_id ?? null;
  const hadSlot = Boolean(existingSlot) || memberRow?.resend_synced === 1;

  if (hadSlot) {
    await upsertSyncedSlot(db, emailHash, effectiveMemberId, nowIso);
  }

  const delResult = await deleteResendContactVerified(env.RESEND_API_KEY, normalized, opts);
  let slotReleased = false;
  let slotRetained = false;

  if (delResult.confirmedDeleted) {
    await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
    slotReleased = hadSlot;
    if (!input.deleteMemberRow && effectiveMemberId && memberTableExists) {
      await db
        .prepare(
          `UPDATE community_members
           SET resend_synced = 0,
               resend_contact_id = NULL,
               resend_claim_token = NULL,
               resend_claim_expires_at = NULL,
               resend_slot_owner = NULL,
               resend_sync_status = CASE WHEN resend_sync_status = 'suppressed' THEN 'suppressed' ELSE 'pending' END,
               updated_at = ?
           WHERE id = ?`,
        )
        .bind(nowIso, effectiveMemberId)
        .run();
    }
  } else if (hadSlot) {
    await upsertSyncedSlot(db, emailHash, input.deleteMemberRow ? null : effectiveMemberId, nowIso);
    slotRetained = true;
    if (delResult.outcome !== "skipped" && delResult.outcome !== "unavailable") {
      await unsubscribeResendEmail(env.RESEND_API_KEY, normalized, opts);
    }
  }

  let memberDeleted = false;
  if (input.deleteMemberRow && effectiveMemberId && memberTableExists) {
    const deleteMemberRes = await db
      .prepare("DELETE FROM community_members WHERE id = ?")
      .bind(effectiveMemberId)
      .run();
    memberDeleted = (deleteMemberRes.meta?.changes ?? 0) > 0;
  }

  return {
    emailSha256: emailHash,
    outcome: delResult.outcome,
    confirmedDeleted: delResult.confirmedDeleted,
    status: delResult.status,
    slotReleased,
    slotRetained,
    memberDeleted,
    suppressionRecorded,
  };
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

  if (!input.allowVerifiedReoptIn) {
    const suppressed = await db
      .prepare("SELECT 1 AS hit FROM email_suppressions WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ hit: number }>();
    if (suppressed) {
      await db
        .prepare("UPDATE community_members SET resend_sync_status = 'suppressed', updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ?")
        .bind(nowIso, input.memberId, normalizedInput)
        .run();
      return "suppressed";
    }
  }

  if (!env.RESEND_API_KEY || !env.RESEND_AUDIENCE_ID) {
    return "skipped";
  }

  await db
    .prepare("DELETE FROM resend_contact_slots WHERE status = 'reserving' AND claim_expires_at <= ?")
    .bind(nowIso)
    .run();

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
  let ownsLedgerLease = false;

  if (hasSlot) {
    // Ensure legacy pre-CFG-12 synced members have a durable ledger row.
    await db
      .prepare(
        `INSERT OR IGNORE INTO resend_contact_slots
           (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at)
         VALUES (?, 'synced', NULL, NULL, ?, ?, ?)`,
      )
      .bind(emailHash, input.memberId, nowIso, nowIso)
      .run();
  }

  const releaseLedgerLeaseIfOwned = async (): Promise<void> => {
    if (!ownsLedgerLease || !heldClaimToken) return;
    await db
      .prepare(
        "DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?",
      )
      .bind(emailHash, heldClaimToken)
      .run();
    ownsLedgerLease = false;
  };

  const tryReserveFreshSlot = async (requireOptIn: boolean): Promise<GuardedResendSyncStatus | "reserved"> => {
    let preSlot = await db
      .prepare("SELECT status, claim_expires_at, member_id FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ status: string; claim_expires_at: string | null; member_id: string | null }>();

    if (preSlot?.status === "reserving" && (preSlot.claim_expires_at === null || preSlot.claim_expires_at > nowIso)) {
      return "cap_deferred";
    }

    let alreadyTracked = preSlot?.status === "synced";
    if (!alreadyTracked) {
      const slotInsert = await db
        .prepare(
          `INSERT INTO resend_contact_slots
             (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at)
           SELECT ?, 'reserving', ?, ?, ?, ?, ?
           WHERE NOT EXISTS (
             SELECT 1 FROM resend_contact_slots WHERE email_sha256 = ?
           )
             AND (${TRACKED_CAPACITY_SQL}) < ?`,
        )
        .bind(
          emailHash,
          claimToken,
          leaseExpiresIso,
          input.memberId,
          nowIso,
          nowIso,
          emailHash,
          contactCap,
        )
        .run();

      if ((slotInsert.meta?.changes ?? 0) === 1) {
        ownsLedgerLease = true;
      } else {
        preSlot = await db
          .prepare("SELECT status, claim_expires_at, member_id FROM resend_contact_slots WHERE email_sha256 = ?")
          .bind(emailHash)
          .first<{ status: string; claim_expires_at: string | null; member_id: string | null }>();
        if (preSlot?.status === "reserving") {
          return "cap_deferred";
        }
        if (preSlot?.status === "synced") {
          alreadyTracked = true;
        } else {
          await db
            .prepare(
              "UPDATE community_members SET resend_sync_status = 'cap_deferred', updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ? AND resend_synced = 0",
            )
            .bind(nowIso, input.memberId, normalizedInput)
            .run();
          const countRow = await db
            .prepare(`SELECT (${TRACKED_CAPACITY_SQL}) AS n`)
            .first<{ n: number }>();
          const syncedCount = countRow?.n ?? contactCap;
          opts.onWarn?.(`resend contact sync deferred at free cap: synced=${syncedCount} cap=${contactCap}`);
          return "cap_deferred";
        }
      }
    }

    if (alreadyTracked) {
      await db
        .prepare(
          "UPDATE resend_contact_slots SET member_id = ?, updated_at = ? WHERE email_sha256 = ? AND (member_id IS NULL OR member_id = ?)",
        )
        .bind(input.memberId, nowIso, emailHash, input.memberId)
        .run();
    }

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
               AND LOWER(TRIM(email)) = ?
               AND EXISTS (
                 SELECT 1 FROM member_preferences
                 WHERE member_id = ? AND newsletter_opt_in = 1
               )`,
          )
          .bind(
            claimToken,
            leaseExpiresIso,
            claimToken,
            nowIso,
            input.memberId,
            normalizedInput,
            input.memberId,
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
               AND LOWER(TRIM(email)) = ?`,
          )
          .bind(
            claimToken,
            leaseExpiresIso,
            claimToken,
            nowIso,
            input.memberId,
            normalizedInput,
          )
          .run();

    if ((reserve.meta?.changes ?? 0) === 0) {
      heldClaimToken = claimToken;
      await releaseLedgerLeaseIfOwned();
      heldClaimToken = null;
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
        (requireOptIn && recheck.newsletter_opt_in !== 1)
      ) {
        return "suppressed";
      }
      if (recheck.resend_synced === 1) {
        return recheck.resend_sync_status === "synced" ? "synced" : "cap_deferred";
      }
      await db
        .prepare(
          "UPDATE community_members SET resend_sync_status = 'cap_deferred', updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ? AND resend_synced = 0",
        )
        .bind(nowIso, input.memberId, normalizedInput)
        .run();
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

  if (!hasSlot) {
    const reserved = await tryReserveFreshSlot(false);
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
           AND LOWER(TRIM(email)) = ?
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
  } else if (!input.allowVerifiedReoptIn && previousStatus === "suppressed") {
    return "suppressed";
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
           AND LOWER(TRIM(email)) = ?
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
           AND LOWER(TRIM(email)) = ?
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
      await releaseLedgerLeaseIfOwned();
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
             AND LOWER(TRIM(email)) = ?
             AND resend_sync_status = 'reserving'
             AND resend_claim_token = ?
             AND resend_slot_owner = ?`,
        )
        .bind(nowIso, input.memberId, normalizedInput, heldClaimToken, heldClaimToken)
        .run();
      if ((rollback.meta?.changes ?? 0) === 0 && definitiveCreationFailure) {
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
               AND LOWER(TRIM(email)) = ?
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
             AND LOWER(TRIM(email)) = ?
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
        "UPDATE community_members SET resend_synced = 1, resend_sync_status = ?, updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ? AND resend_sync_status != 'suppressed'",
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
    const delResult = await deleteResendContactVerified(env.RESEND_API_KEY, input.email, opts);
    if (delResult.confirmedDeleted) {
      await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
    } else {
      await upsertSyncedSlot(db, emailHash, null, nowIso);
      if (delResult.outcome !== "skipped" && delResult.outcome !== "unavailable") {
        await unsubscribeResendEmail(env.RESEND_API_KEY, input.email, opts);
      }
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
           AND LOWER(TRIM(email)) = ?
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
    // Retain the ledger slot row because unsubscribed contacts still count against Resend's contact limit.
    await upsertSyncedSlot(db, emailHash, input.memberId, nowIso);
    if ((update.meta?.changes ?? 0) === 0) {
      return "cap_deferred";
    }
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
             AND LOWER(TRIM(email)) = ?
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
           WHERE id = ? AND LOWER(TRIM(email)) = ? AND resend_sync_status != 'suppressed'`,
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
          "UPDATE community_members SET resend_slot_owner = NULL, updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ? AND resend_slot_owner = ?",
        )
        .bind(nowIso, input.memberId, normalizedInput, heldClaimToken)
        .run();
    }
    return "cap_deferred";
  }

  // Retain the hash-only resend_contact_slots row after member finalization so
  // capacity accounting remains independent of community_members deletions.
  await upsertSyncedSlot(db, emailHash, input.memberId, nowIso);
  return "synced";
}

/**
 * Syncs an anonymous newsletter/waitlist opt-in using only the PII-free
 * hash-only `resend_contact_slots` table and the append-only
 * `email_suppressions` ledger. Checks global cap FIRST so callers never leak
 * whether an address is suppressed or already subscribed when full.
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

  await db
    .prepare("DELETE FROM resend_contact_slots WHERE status = 'reserving' AND claim_expires_at <= ?")
    .bind(nowIso)
    .run();

  const capRow = await db
    .prepare(`SELECT (${TRACKED_CAPACITY_SQL}) AS n`)
    .first<{ n: number }>();
  const currentTotal = capRow?.n ?? 0;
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
         WHERE LOWER(TRIM(m.email)) = ?`,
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
            "UPDATE community_members SET resend_sync_status = 'error', updated_at = ? WHERE LOWER(TRIM(email)) = ? AND (resend_sync_status != 'synced' OR EXISTS (SELECT 1 FROM email_suppressions WHERE email_sha256 = ?) OR EXISTS (SELECT 1 FROM member_preferences WHERE member_id = community_members.id AND newsletter_opt_in = 0))",
          )
          .bind(nowIso, normalized, emailHash)
          .run();
      }
      return { status: "suppressed", outcome: null };
    }
    return { status: "synced", outcome: "ok" };
  };

  const member = await db
    .prepare(
      `SELECT m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
       FROM community_members m
       LEFT JOIN member_preferences mp ON mp.member_id = m.id
       WHERE LOWER(TRIM(m.email)) = ?`,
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
      const delResult = await deleteResendContactVerified(apiKey, normalized, opts);
      if (delResult.confirmedDeleted) {
        await db.prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ?").bind(emailHash).run();
      } else if (delResult.outcome !== "skipped" && delResult.outcome !== "unavailable") {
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
  const reserve = await db
    .prepare(
      `INSERT INTO resend_contact_slots
         (email_sha256, status, claim_token, claim_expires_at, member_id, created_at, updated_at)
       SELECT ?, 'reserving', ?, ?, NULL, ?, ?
       WHERE NOT EXISTS (
         SELECT 1 FROM resend_contact_slots WHERE email_sha256 = ?
       )
         AND NOT EXISTS (
           SELECT 1 FROM email_suppressions WHERE email_sha256 = ?
         )
         AND NOT EXISTS (
           SELECT 1 FROM community_members WHERE LOWER(TRIM(email)) = ? AND resend_synced = 1
         )
         AND (${TRACKED_CAPACITY_SQL}) < ?`,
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
    .run();

  if ((reserve.meta?.changes ?? 0) === 0) {
    if (await isEmailSuppressed(db, normalized)) {
      return { status: "suppressed", outcome: null };
    }
    const recheckSlot = await db
      .prepare("SELECT status FROM resend_contact_slots WHERE email_sha256 = ?")
      .bind(emailHash)
      .first<{ status: string }>();
    if (recheckSlot) {
      if (recheckSlot.status === "reserving") return { status: "in_progress", outcome: null };
      return await refreshExistingSlot();
    }
    const recheckMember = await db
      .prepare(
        `SELECT m.resend_synced, m.resend_sync_status, mp.newsletter_opt_in
         FROM community_members m
         LEFT JOIN member_preferences mp ON mp.member_id = m.id
         WHERE LOWER(TRIM(m.email)) = ?`,
      )
      .bind(normalized)
      .first<{ resend_synced: number; resend_sync_status: string; newsletter_opt_in: number | null }>();
    if (recheckMember?.resend_sync_status === "suppressed") return { status: "suppressed", outcome: null };
    if (recheckMember?.resend_synced === 1) {
      if (recheckMember.newsletter_opt_in === 0) return { status: "suppressed", outcome: null };
      if (recheckMember.resend_sync_status === "reserving") return { status: "in_progress", outcome: null };
      return await refreshSyncedMember();
    }
    const countRow = await db
      .prepare(`SELECT (${TRACKED_CAPACITY_SQL}) AS n`)
      .first<{ n: number }>();
    const syncedCount = countRow?.n ?? contactCap;
    opts.onWarn?.(`resend contact sync deferred at free cap: synced=${syncedCount} cap=${contactCap}`);
    return { status: "cap_deferred", outcome: null };
  }

  const res = await addResendContact(
    apiKey,
    audienceId,
    { email: normalized, firstName: input.firstName, lastName: input.lastName },
    opts,
  );
  if (res.outcome !== "ok") {
    await db
      .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?")
      .bind(emailHash, claimToken)
      .run();
    return { status: "failed", outcome: res.outcome };
  }

  if (await isEmailSuppressed(db, normalized)) {
    const delResult = await deleteResendContactVerified(apiKey, normalized, opts);
    if (delResult.confirmedDeleted) {
      await db
        .prepare("DELETE FROM resend_contact_slots WHERE email_sha256 = ? AND status = 'reserving' AND claim_token = ?")
        .bind(emailHash, claimToken)
        .run();
    } else {
      if (delResult.outcome !== "skipped" && delResult.outcome !== "unavailable") {
        await unsubscribeResendEmail(apiKey, normalized, opts);
      }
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
  const markStatus = async (status: "suppressed" | "error") => {
    await db
      .prepare(
        "UPDATE community_members SET resend_sync_status = ?, resend_claim_token = NULL, resend_claim_expires_at = NULL, updated_at = ? WHERE id = ? AND LOWER(TRIM(email)) = ?",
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

  await db
    .prepare("DELETE FROM resend_contact_slots WHERE status = 'reserving' AND claim_expires_at <= ?")
    .bind(nowIso)
    .run();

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
    if (row.newsletter_opt_in === 0) {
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
