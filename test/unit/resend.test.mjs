// SPDX-License-Identifier: Apache-2.0
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  EMAIL_SUPPRESSIONS_MIGRATION_SQL,
  RESEND_CLAIM_LEASE_MS,
  RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL,
  RESEND_CONTACT_SLOTS_MIGRATION_SQL,
  RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL,
  RESEND_FREE_CONTACT_CAP,
  RESEND_GUARD_MIGRATION_SQL,
  RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL,
  RESEND_MEMBER_LEASE_ALTER_SQL,
  RESEND_MEMBER_SYNC_SCHEMA_SQL,
  addResendContact,
  buildRawPlainTextEmail,
  checkResendContactExists,
  deleteResendContactVerified,
  deleteResendEmail,
  emailSha256Hex,
  encodeRfc2047Words,
  escapeHtml,
  listResendContacts,
  normalizeContactEmail,
  resendStatusOutcome,
  sendPlainTextEmail,
  sendResendEmail,
  singleLine,
  unsubscribeResendEmail,
} from "../../dist/packages/resend/index.js";

test("constants and SQL migrations match free-tier Resend contract", () => {
  assert.equal(RESEND_FREE_CONTACT_CAP, 950);
  assert.equal(RESEND_CLAIM_LEASE_MS, 60_000);
  assert.ok(EMAIL_SUPPRESSIONS_MIGRATION_SQL.includes("email_sha256 TEXT PRIMARY KEY"));
  assert.ok(!EMAIL_SUPPRESSIONS_MIGRATION_SQL.includes("REFERENCES community_members"));
  assert.ok(RESEND_CONTACT_SLOTS_MIGRATION_SQL.includes("claim_expires_at"));
  assert.ok(RESEND_CONTACT_SLOTS_MIGRATION_SQL.includes("member_id TEXT"));
  assert.ok(RESEND_CONTACT_SLOTS_MIGRATION_SQL.includes("remote_observed_at TEXT"));
  assert.ok(!RESEND_CONTACT_SLOTS_MIGRATION_SQL.includes("REFERENCES community_members"));
  assert.ok(RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL.includes("ADD COLUMN member_id TEXT"));
  assert.ok(RESEND_CONTACT_SLOTS_LEDGER_ALTER_SQL.includes("ADD COLUMN remote_observed_at TEXT"));
  assert.ok(RESEND_CONTACT_SLOTS_OBSERVED_ALTER_SQL.includes("ADD COLUMN remote_observed_at TEXT"));
  assert.ok(RESEND_GUARD_MIGRATION_SQL.includes("email_suppressions"));
  assert.ok(RESEND_GUARD_MIGRATION_SQL.includes("resend_contact_slots"));
  assert.ok(RESEND_GUARD_MIGRATION_SQL.includes("remote_observed_at TEXT"));
  assert.ok(RESEND_MEMBER_SYNC_SCHEMA_SQL.includes("resend_slot_owner"));
  assert.ok(RESEND_MEMBER_SYNC_SCHEMA_SQL.includes("email_normalized"));
  assert.ok(RESEND_MEMBER_SYNC_SCHEMA_SQL.includes("trg_community_members_email_changed"));
  assert.ok(RESEND_MEMBER_LEASE_ALTER_SQL.includes("resend_claim_token"));
  assert.ok(RESEND_MEMBER_LEASE_ALTER_SQL.includes("email_normalized"));
  assert.ok(RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL.includes("email_normalized"));
  assert.ok(RESEND_MEMBER_EMAIL_NORMALIZED_ALTER_SQL.includes("trg_community_members_email_changed"));
});

test("resendStatusOutcome, normalizeContactEmail, emailSha256Hex, and escapeHtml", async () => {
  assert.equal(resendStatusOutcome(200), "ok");
  assert.equal(resendStatusOutcome(201), "ok");
  assert.equal(resendStatusOutcome(400), "invalid");
  assert.equal(resendStatusOutcome(422), "invalid");
  assert.equal(resendStatusOutcome(401), "unavailable");
  assert.equal(resendStatusOutcome(403), "unavailable");
  assert.equal(resendStatusOutcome(404), "unavailable");
  assert.equal(resendStatusOutcome(429), "delivery");
  assert.equal(resendStatusOutcome(503), "delivery");

  assert.equal(normalizeContactEmail("  Alice@Example.ORG\r\n "), "alice@example.org");
  const h1 = await emailSha256Hex("Alice@Example.org");
  const h2 = await emailSha256Hex("alice@example.org");
  assert.equal(h1, h2);
  assert.match(h1, /^[0-9a-f]{64}$/);
  assert.equal(escapeHtml(`<a href="x">'&'</a>`), "&lt;a href=&quot;x&quot;&gt;&#39;&amp;&#39;&lt;/a&gt;");
});

test("RFC 5322 MIME builder strips header injections and folds UTF-8 subjects and bodies", async () => {
  assert.equal(singleLine("Hello\r\nBcc: evil@example.org\nWorld"), "Hello Bcc: evil@example.org World");
  const encoded = encodeRfc2047Words("Café résumé: " + "a".repeat(80));
  for (const part of encoded.split("\r\n ")) {
    assert.ok(part.length <= 75, `encoded word exceeded 75 chars: ${part.length}`);
  }

  const raw = buildRawPlainTextEmail({
    from: "noreply@example.org",
    fromName: "Example App",
    to: "user@example.org",
    subject: "Welcome\r\nInjected: yes",
    bodyText: "Line one\n".repeat(40),
    date: new Date("2026-12-01T00:00:00.000Z"),
    messageId: "msg-1@example.org",
  });
  const [headerBlock, bodyBlock] = raw.split("\r\n\r\n");
  assert.ok(headerBlock && bodyBlock);
  assert.ok(!headerBlock.includes("\r\nInjected:"));
  assert.ok(!headerBlock.includes("\r\nBcc:"));
  for (const line of bodyBlock.split("\r\n")) {
    assert.ok(line.length <= 76);
  }

  let sent = null;
  const ok = await sendPlainTextEmail(
    { send: async (msg) => { sent = msg; } },
    {
      from: "noreply@example.org",
      to: "user@example.org",
      subject: "Hello",
      bodyText: "Test body",
      createMessage: (from, to, rawMsg) => ({ from, to, rawMsg }),
    },
  );
  assert.equal(ok, true);
  assert.equal(sent.from, "noreply@example.org");
  assert.equal(await sendPlainTextEmail(undefined, {
    from: "noreply@example.org",
    to: "user@example.org",
    subject: "Hello",
    bodyText: "Test",
    createMessage: (from, to, rawMsg) => ({ from, to, rawMsg }),
  }), false);
});

test("RFC 5322 MIME builder rejects header injection in from/to/messageId and omits empty RFC 2047 word (#23)", () => {
  assert.equal(encodeRfc2047Words(""), "");
  assert.equal(encodeRfc2047Words("   \r\n "), "");

  const blankFromName = buildRawPlainTextEmail({
    from: "noreply@example.org",
    fromName: "   \r\n",
    to: "User@Éxample.org",
    subject: "Hello",
    bodyText: "Body",
    date: new Date("2026-12-01T00:00:00.000Z"),
    messageId: "msg-i18n@example.org",
  });
  assert.ok(blankFromName.includes("From: <noreply@example.org>\r\n"));
  assert.ok(!blankFromName.includes("=?utf-8?B??="));
  assert.ok(blankFromName.includes("To: <User@Éxample.org>\r\n"));

  const apostrophe = buildRawPlainTextEmail({
    from: "noreply@example.org",
    to: "o'connor@example.org",
    subject: "Hello",
    bodyText: "Body",
    date: new Date("2026-12-01T00:00:00.000Z"),
    messageId: "msg-apos@example.org",
  });
  assert.ok(apostrophe.includes("To: <o'connor@example.org>\r\n"));

  const badAddresses = [
    "",
    "no-at-sign",
    "a@b@c.org",
    "@example.org",
    "user@",
    "user@.example.org",
    "user@example.org.",
    "user@ex..ample.org",
    "a@b.com>, <evil@b.com",
    "a@b.com, b@b.com",
    "user@example.org\r\nBcc: evil@example.org",
    "<user@example.org>",
    "user name@example.org",
    '"a"@b.com',
  ];
  for (const bad of badAddresses) {
    assert.throws(
      () => buildRawPlainTextEmail({ from: bad, to: "user@example.org", subject: "S", bodyText: "B" }),
      TypeError,
      `expected from=${JSON.stringify(bad)} to throw`,
    );
    assert.throws(
      () => buildRawPlainTextEmail({ from: "noreply@example.org", to: bad, subject: "S", bodyText: "B" }),
      TypeError,
      `expected to=${JSON.stringify(bad)} to throw`,
    );
    assert.throws(
      () => buildRawPlainTextEmail({ from: "noreply@example.org", to: "user@example.org", messageId: bad, subject: "S", bodyText: "B" }),
      TypeError,
      `expected messageId=${JSON.stringify(bad)} to throw`,
    );
  }
});

test("Resend REST client maps statuses, treats 404 delete/unsubscribe as ok, and skips without key", async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, method: init?.method });
    if (init?.method === "POST" && url.endsWith("/contacts")) {
      return new Response(JSON.stringify({ id: "ct_123" }), { status: 201 });
    }
    if (init?.method === "PATCH" || init?.method === "DELETE") {
      return new Response(null, { status: 404 });
    }
    return new Response(JSON.stringify({ id: "em_1" }), { status: 200 });
  };

  const added = await addResendContact("rk_test", "aud_1", { email: "a@example.org", firstName: "A" }, { fetchImpl });
  assert.deepEqual(added, { outcome: "ok", contactId: "ct_123", status: 201 });
  assert.equal(await sendResendEmail("rk_test", {
    from: "noreply@example.org",
    to: "a@example.org",
    subject: "Verify",
    text: "Click",
    html: "<p>Click</p>",
  }, { fetchImpl }), "ok");
  assert.equal(await unsubscribeResendEmail("rk_test", "a@example.org", { fetchImpl }), "ok");
  assert.equal(await deleteResendEmail("rk_test", "a@example.org", { fetchImpl }), "ok");
  assert.equal(await unsubscribeResendEmail(undefined, "a@example.org", { fetchImpl }), "skipped");
  assert.equal(await deleteResendEmail(undefined, "a@example.org", { fetchImpl }), "skipped");
  assert.equal(calls.length, 4);
});

test("listResendContacts paginates with cursor, hashes emails only, and fails closed on cycles or malformed payloads", async () => {
  const skipped = await listResendContacts(undefined);
  assert.equal(skipped.outcome, "skipped");
  assert.equal(skipped.complete, false);
  assert.equal(skipped.totalContacts, 0);

  await assert.rejects(() => listResendContacts("rk_test", { pageSize: 0 }), RangeError);
  await assert.rejects(() => listResendContacts("rk_test", { pageSize: 101 }), RangeError);
  await assert.rejects(() => listResendContacts("rk_test", { maxPages: 0 }), RangeError);

  const seenUrls = [];
  const fetchPaged = async (url) => {
    seenUrls.push(String(url));
    const parsed = new URL(String(url));
    const after = parsed.searchParams.get("after");
    assert.equal(parsed.searchParams.get("segment_id"), "seg_1");
    assert.equal(parsed.searchParams.get("limit"), "2");
    if (!after) {
      return new Response(
        JSON.stringify({
          object: "list",
          has_more: true,
          data: [
            { id: "ct_1", email: "First@Example.org", unsubscribed: false, created_at: "2026-12-01T00:00:00Z" },
            { id: "ct_2", email: "Second@Example.org", unsubscribed: true, created_at: "2026-12-02T00:00:00Z" },
          ],
        }),
        { status: 200 },
      );
    }
    return new Response(
      JSON.stringify({
        object: "list",
        has_more: false,
        data: [
          { id: "ct_2", email: "second@example.org", unsubscribed: true },
          { id: "ct_3", email: "third@example.org", unsubscribed: false },
        ],
      }),
      { status: 200 },
    );
  };

  const listed = await listResendContacts("rk_test", {
    segmentId: "seg_1",
    pageSize: 2,
    fetchImpl: fetchPaged,
  });
  assert.equal(listed.outcome, "ok");
  assert.equal(listed.complete, true);
  assert.equal(listed.pagesFetched, 2);
  assert.equal(listed.totalContacts, 3);
  assert.equal(listed.unsubscribedCount, 1);
  assert.equal(seenUrls.length, 2);
  for (const item of listed.contacts) {
    assert.equal("email" in item, false);
    assert.match(item.emailSha256, /^[0-9a-f]{64}$/);
  }
  assert.equal(listed.contacts[0].emailSha256, await emailSha256Hex("first@example.org"));

  const bounded = await listResendContacts("rk_test", {
    segmentId: "seg_1",
    pageSize: 2,
    maxPages: 1,
    fetchImpl: fetchPaged,
  });
  assert.equal(bounded.outcome, "ok");
  assert.equal(bounded.complete, false);
  assert.equal(bounded.pagesFetched, 1);
  assert.equal(bounded.totalContacts, 2);

  // Missing/non-boolean has_more fails closed.
  const missingHasMore = await listResendContacts("rk_test", {
    fetchImpl: async () => new Response(JSON.stringify({ object: "list", data: [] }), { status: 200 }),
  });
  assert.equal(missingHasMore.outcome, "delivery");
  assert.equal(missingHasMore.complete, false);

  // Malformed contact entry fails closed instead of silently skipping.
  const badEntry = await listResendContacts("rk_test", {
    fetchImpl: async () =>
      new Response(JSON.stringify({ object: "list", has_more: false, data: [{ id: "ct_bad" }] }), { status: 200 }),
  });
  assert.equal(badEntry.outcome, "delivery");
  assert.equal(badEntry.complete, false);

  let cycleCalls = 0;
  const cycleRes = await listResendContacts("rk_test", {
    pageSize: 1,
    fetchImpl: async () => {
      cycleCalls += 1;
      return new Response(
        JSON.stringify({
          object: "list",
          has_more: true,
          data: [{ id: "ct_loop", email: "loop@example.org", unsubscribed: false }],
        }),
        { status: 200 },
      );
    },
  });
  assert.equal(cycleRes.outcome, "delivery");
  assert.equal(cycleRes.complete, false);
  assert.equal(cycleCalls, 2);
});

test("deleteResendContactVerified confirms true deletes and fails closed on deleted!=true, invalid JSON, or failures", async () => {
  assert.deepEqual(await deleteResendContactVerified(undefined, "a@example.org"), {
    outcome: "skipped",
    confirmedDeleted: false,
    status: null,
  });
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(JSON.stringify({ id: "ct_1", deleted: true }), { status: 200 }),
    }),
    { outcome: "ok", confirmedDeleted: true, status: 200 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(JSON.stringify({ id: "ct_1", deleted: false }), { status: 200 }),
    }),
    { outcome: "delivery", confirmedDeleted: false, status: 200 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(JSON.stringify({ id: "ct_1", deleted: "yes" }), { status: 200 }),
    }),
    { outcome: "delivery", confirmedDeleted: false, status: 200 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(JSON.stringify({}), { status: 200 }),
    }),
    { outcome: "delivery", confirmedDeleted: false, status: 200 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response("<html>proxy error</html>", { status: 200 }),
    }),
    { outcome: "delivery", confirmedDeleted: false, status: 200 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(null, { status: 204 }),
    }),
    { outcome: "ok", confirmedDeleted: true, status: 204 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(null, { status: 404 }),
    }),
    { outcome: "ok", confirmedDeleted: true, status: 404 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response("{}", { status: 500 }),
    }),
    { outcome: "delivery", confirmedDeleted: false, status: 500 },
  );
  assert.deepEqual(
    await deleteResendContactVerified("rk_test", "a@example.org", {
      fetchImpl: async () => new Response("{}", { status: 403 }),
    }),
    { outcome: "unavailable", confirmedDeleted: false, status: 403 },
  );
});

test("checkResendContactExists reports 2xx as true, 404 as false, errors as null, and skips without key", async () => {
  assert.deepEqual(await checkResendContactExists(undefined, "a@example.org"), {
    outcome: "skipped",
    exists: null,
    status: null,
  });
  let seenMethod = "";
  let seenUrl = "";
  assert.deepEqual(
    await checkResendContactExists("rk_test", "Alice@Example.ORG", {
      fetchImpl: async (url, init) => {
        seenUrl = String(url);
        seenMethod = init?.method ?? "";
        return new Response(JSON.stringify({ id: "ct_1" }), { status: 200 });
      },
    }),
    { outcome: "ok", exists: true, status: 200 },
  );
  assert.equal(seenMethod, "GET");
  assert.equal(seenUrl, "https://api.resend.com/contacts/alice%40example.org");
  assert.deepEqual(
    await checkResendContactExists("rk_test", "a@example.org", {
      fetchImpl: async () => new Response(null, { status: 404 }),
    }),
    { outcome: "ok", exists: false, status: 404 },
  );
  assert.deepEqual(
    await checkResendContactExists("rk_test", "a@example.org", {
      fetchImpl: async () => new Response("{}", { status: 401 }),
    }),
    { outcome: "unavailable", exists: null, status: 401 },
  );
  assert.deepEqual(
    await checkResendContactExists("rk_test", "a@example.org", {
      fetchImpl: async () => new Response("{}", { status: 500 }),
    }),
    { outcome: "delivery", exists: null, status: 500 },
  );
  assert.deepEqual(
    await checkResendContactExists("rk_test", "a@example.org", {
      fetchImpl: async () => {
        throw new Error("network down");
      },
    }),
    { outcome: "delivery", exists: null, status: null },
  );
});
