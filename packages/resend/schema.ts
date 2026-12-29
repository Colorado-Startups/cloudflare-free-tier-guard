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

CREATE INDEX IF NOT EXISTS idx_resend_contact_slots_member_id
  ON resend_contact_slots(member_id);
`.trim();

export const EMAIL_SUPPRESSIONS_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS email_suppressions (
  email_sha256 TEXT PRIMARY KEY,
  reason TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`.trim();

export const RESEND_GUARD_MIGRATION_SQL = [
  EMAIL_SUPPRESSIONS_MIGRATION_SQL,
  RESEND_CONTACT_SLOTS_MIGRATION_SQL,
].join("\n\n");

/**
 * Reference schema for applications that track per-member Resend sync state
 * alongside `member_preferences` and `resend_contact_slots`.
 */
export const RESEND_MEMBER_SYNC_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS community_members (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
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

CREATE INDEX IF NOT EXISTS idx_community_members_resend_synced
  ON community_members(resend_synced);
CREATE INDEX IF NOT EXISTS idx_community_members_resend_status
  ON community_members(resend_sync_status);
CREATE INDEX IF NOT EXISTS idx_community_members_resend_claim_expires
  ON community_members(resend_sync_status, resend_claim_expires_at);

CREATE TABLE IF NOT EXISTS member_preferences (
  member_id TEXT PRIMARY KEY REFERENCES community_members(id) ON DELETE CASCADE,
  newsletter_opt_in INTEGER NOT NULL DEFAULT 0 CHECK (newsletter_opt_in IN (0, 1)),
  updated_at TEXT NOT NULL
);
`.trim();

/**
 * ALTER statements for adding expiring lease and slot-ownership columns to an
 * existing `community_members` table.
 */
export const RESEND_MEMBER_LEASE_ALTER_SQL = `
ALTER TABLE community_members ADD COLUMN resend_claim_token TEXT;
ALTER TABLE community_members ADD COLUMN resend_claim_expires_at TEXT;
ALTER TABLE community_members ADD COLUMN resend_slot_owner TEXT;

CREATE INDEX IF NOT EXISTS idx_community_members_resend_claim_expires
  ON community_members(resend_sync_status, resend_claim_expires_at);
`.trim();
