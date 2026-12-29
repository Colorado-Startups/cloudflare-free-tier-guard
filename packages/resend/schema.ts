// SPDX-License-Identifier: Apache-2.0
// D1 SQL migration snippets for Resend 950-contact free-tier caps, expiring
// reservation leases, and the append-only SHA-256 suppression ledger.
//
// Separation rule:
// - Marketing / newsletter / community contact syncs MUST pass through the
//   append-only `email_suppressions` ledger and shared 950-contact cap.
// - User-requested transactional auth emails (email verification, magic sign-in,
//   password reset) are sent directly to the requesting address WITHOUT
//   reserving a Resend contact slot or adding the address to any marketing list.

export const RESEND_CONTACT_SLOTS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS resend_contact_slots (
  email_sha256 TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('reserving', 'synced')),
  claim_token TEXT,
  claim_expires_at TEXT,
  member_id TEXT,
  remote_observed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_resend_contact_slots_status_expires
  ON resend_contact_slots(status, claim_expires_at);
CREATE INDEX IF NOT EXISTS idx_resend_contact_slots_member_id
  ON resend_contact_slots(member_id);
`.trim();

/**
 * ALTER statements for upgrading an existing \`resend_contact_slots\` table to
 * track an optional non-FK \`member_id\` link for deduplicated,
 * member-lifecycle-independent capacity accounting.
 */
export const RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL = `
ALTER TABLE resend_contact_slots ADD COLUMN member_id TEXT;
ALTER TABLE resend_contact_slots ADD COLUMN remote_observed_at TEXT;

CREATE INDEX IF NOT EXISTS idx_resend_contact_slots_member_id
  ON resend_contact_slots(member_id);
`.trim();

/**
 * ALTER statement for upgrading an existing \`resend_contact_slots\` ledger
 * table (from earlier CFG-12 migrations) to track monotonic remote inventory
 * observation timestamps separately from reservation lease ownership.
 */
export const RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL = `
ALTER TABLE resend_contact_slots ADD COLUMN remote_observed_at TEXT;
`.trim();

export const EMAIL_SUPPRESSIONS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS email_suppressions (
  email_sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`.trim();

/**
 * Standalone slot-only migration (`email_suppressions` and `resend_contact_slots`).
 * Apply this alone when using `syncSlotResendContactGuarded` (`slotMode: "auto"`
 * or `"standalone"`), `recordEmailSuppression`, and `isEmailSuppressed` without
 * member tables.
 */
export const RESEND_GUARD_MIGRATION_SQL = [
  EMAIL_SUPPRESSIONS_MIGRATION_SQL,
  RESEND_CONTACT_SLOTS_MIGRATION_SQL,
].join("\n\n");

/**
 * Combined member-sync schema (`community_members` and `member_preferences`).
 * Apply alongside `RESEND_GUARD_MIGRATION_SQL` when using
 * `syncResendContactGuarded`, `unsubscribeResendContact`,
 * `reconcilePendingResendPreferences`, or shared-cap `syncSlotResendContactGuarded`
 * (`slotMode: "auto"` or `"shared"`).
 */
export const RESEND_MEMBER_SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS community_members (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  email_normalized TEXT,
  email_verified_at TEXT,
  resend_contact_id TEXT,
  resend_synced INTEGER NOT NULL DEFAULT 0 CHECK (resend_synced IN (0, 1)),
  resend_sync_status TEXT NOT NULL DEFAULT 'pending'
    CHECK (resend_sync_status IN ('pending', 'reserving', 'synced', 'cap_deferred', 'suppressed', 'skipped', 'error', 'failed')),
  resend_synced_at TEXT,
  resend_claim_token TEXT,
  resend_claim_expires_at TEXT,
  resend_slot_owner TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_community_members_email_normalized
  ON community_members(email_normalized);
CREATE INDEX IF NOT EXISTS idx_community_members_resend_synced
  ON community_members(resend_synced);
CREATE INDEX IF NOT EXISTS idx_community_members_resend_status
  ON community_members(resend_sync_status);
CREATE INDEX IF NOT EXISTS idx_community_members_resend_claim_expires
  ON community_members(resend_sync_status, resend_claim_expires_at);

CREATE TRIGGER IF NOT EXISTS trg_community_members_email_changed
AFTER UPDATE OF email ON community_members
WHEN NEW.email IS NOT OLD.email AND NEW.email_normalized IS OLD.email_normalized
BEGIN
  UPDATE community_members
  SET email_normalized = NULL
  WHERE id = NEW.id;
END;

CREATE TABLE IF NOT EXISTS member_preferences (
  member_id TEXT PRIMARY KEY REFERENCES community_members(id) ON DELETE CASCADE,
  newsletter_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (newsletter_opt_in IN (0, 1)),
  updated_at TEXT NOT NULL
);
`.trim();

/**
 * ALTER statements for adding Unicode-normalized email key, index, and
 * invalidation trigger to an existing `community_members` table that already
 * has lease columns.
 */
export const RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL = `
ALTER TABLE community_members ADD COLUMN email_normalized TEXT;

CREATE INDEX IF NOT EXISTS idx_community_members_email_normalized
  ON community_members(email_normalized);

CREATE TRIGGER IF NOT EXISTS trg_community_members_email_changed
AFTER UPDATE OF email ON community_members
WHEN NEW.email IS NOT OLD.email AND NEW.email_normalized IS OLD.email_normalized
BEGIN
  UPDATE community_members
  SET email_normalized = NULL
  WHERE id = NEW.id;
END;
`.trim();

/**
 * ALTER statements for adding expiring lease, slot-ownership, and
 * Unicode-normalized email columns to an existing `community_members` table.
 */
export const RESEND_MEMBER_LEASE_ALTER_SQL = `
ALTER TABLE community_members ADD COLUMN resend_claim_token TEXT;
ALTER TABLE community_members ADD COLUMN resend_claim_expires_at TEXT;
ALTER TABLE community_members ADD COLUMN resend_slot_owner TEXT;

CREATE INDEX IF NOT EXISTS idx_community_members_resend_claim_expires
  ON community_members(resend_sync_status, resend_claim_expires_at);

${RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL}
`.trim();
