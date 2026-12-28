import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { createTrustedWhaleAccessService } from "../identity/trustedWhaleAccess.js";

const NOW = Date.parse("2026-01-01T00:00:00.000Z");
const SUBJECT = "trusted-idp|subject-42";
const CUSTOMER_ID = "cus_trusted";
const NONCE = "fresh-identity-nonce";
const CONTEXT = { resource: "qa", action: "post" };

function createHarness(overrides = {}) {
  let currentTime = NOW;
  const sessions = new Map();
  const replays = new Set();
  const calls = { checkout: 0, entitlement: 0, evidence: 0 };
  const nonces = new Map();
  const evidence = {
    subject: SUBJECT,
    customerId: CUSTOMER_ID,
    authorized: true,
    revoked: false,
    authorityId: "authority-1",
    policyId: "whale-access",
    policyVersion: "policy-v3",
    context: CONTEXT,
    expiresAt: new Date(NOW + 60_000).toISOString(),
  };
  const policy = { active: true, id: "whale-access", version: "policy-v3" };
  const authority = {
    id: "authority-1",
    subject: SUBJECT,
    customerId: CUSTOMER_ID,
    authorized: true,
    revoked: false,
    active: true,
    expiresAt: new Date(NOW + 60_000).toISOString(),
  };
  const adapters = {
    identityVerifier: {
      verify: async (_credential, { expectedNonce }) => ({
        verified: true,
        subject: SUBJECT,
        nonce: expectedNonce,
        expiresAt: new Date(currentTime + 30_000).toISOString(),
      }),
    },
    identityLinkStore: {
      durability: "durable",
      findVerifiedStripeCustomerId: async () => ({ verified: true, customerId: CUSTOMER_ID }),
    },
    stripeClient: {
      checkout: {
        sessions: {
          retrieve: async (id) => {
            calls.checkout += 1;
            return { id, status: "complete", mode: "subscription", customer: CUSTOMER_ID };
          },
        },
      },
    },
    stripeEntitlementChecker: async (customerId) => {
      calls.entitlement += 1;
      return { source: "stripe", hasWhaleTier: true, customerId };
    },
    nonceStore: {
      durability: "durable",
      create: async (hash, expiresAt) => {
        if (nonces.has(hash) || Date.parse(expiresAt) <= currentTime) return false;
        nonces.set(hash, { expiresAt, consumed: false });
        return true;
      },
      consume: async (hash, consumedAt) => {
        const nonce = nonces.get(hash);
        if (!nonce || nonce.consumed || Date.parse(nonce.expiresAt) <= Date.parse(consumedAt)) return false;
        nonce.consumed = true;
        return true;
      },
    },
    replayStore: {
      durability: "durable",
      consume: async (key) => {
        if (replays.has(key)) return false;
        replays.add(key);
        return true;
      },
    },
    sessionStore: {
      durability: "durable",
      create: async (hash, session) => {
        sessions.set(hash, session);
        return true;
      },
      get: async (hash) => sessions.get(hash) || null,
      revoke: async (hash, revokedAt) => {
        const session = sessions.get(hash);
        if (!session) return false;
        sessions.set(hash, { ...session, revokedAt });
        return true;
      },
    },
    governanceEvidenceStore: {
      durability: "durable",
      getCurrentEvidence: async () => {
        calls.evidence += 1;
        return evidence;
      },
      getCurrentAuthority: async () => authority,
      getCurrentPolicy: async () => policy,
    },
    now: () => currentTime,
  };

  Object.assign(adapters, overrides);
  return {
    service: createTrustedWhaleAccessService(adapters),
    calls,
    evidence,
    authority,
    policy,
    sessions,
    setNow(value) { currentTime = value; },
  };
}

async function issue(harness, overrides = {}) {
  const { nonce } = await harness.service.issueLoginNonce();
  const session = await harness.service.issueSession({
    identityCredential: "provider-signed-identity-assertion",
    expectedNonce: nonce,
    checkoutSessionId: "cs_test_complete",
    context: CONTEXT,
    ...overrides,
  });
  return { ...session, testNonce: nonce };
}

function tokenHash(token) {
  return createHash("sha256").update(token).digest("hex");
}

test("issues an opaque session only after independent identity and server evidence checks", async () => {
  const harness = createHarness();
  const result = await issue(harness);

  assert.equal(result.sessionToken.length, 43);
  assert.equal(harness.sessions.size, 1);
  assert.equal(harness.sessions.has(result.sessionToken), false);
  assert.equal(harness.sessions.has(tokenHash(result.sessionToken)), true);
  assert.equal(harness.calls.checkout, 1);
  assert.equal(harness.calls.entitlement, 1);
  assert.equal(harness.calls.evidence, 1);
});

test("Checkout session verification alone cannot establish customer identity", async () => {
  const harness = createHarness({
    identityVerifier: { verify: async () => ({ verified: false }) },
  });

  await assert.rejects(issue(harness), /independent_identity_verification_failed/);
  assert.equal(harness.calls.checkout, 0);
  assert.equal(harness.sessions.size, 0);
});

test("requires a fresh identity nonce and prevents replay", async () => {
  const mismatch = createHarness({
    identityVerifier: {
      verify: async () => ({ verified: true, subject: SUBJECT, nonce: "different", expiresAt: new Date(NOW + 30_000).toISOString() }),
    },
  });
  await assert.rejects(issue(mismatch), /independent_identity_verification_failed/);

  const replay = createHarness();
  const firstLogin = await issue(replay);
  await assert.rejects(
    replay.service.issueSession({
      identityCredential: "provider-signed-identity-assertion",
      expectedNonce: firstLogin.testNonce,
      checkoutSessionId: "cs_test_complete",
      context: CONTEXT,
    }),
    /identity_nonce_invalid_or_expired/,
  );
  assert.equal(replay.sessions.size, 1);
});

test("rejects expired independent identity assertions", async () => {
  const harness = createHarness({
    identityVerifier: {
      verify: async (_credential, { expectedNonce }) => ({
        verified: true,
        subject: SUBJECT,
        nonce: expectedNonce,
        expiresAt: new Date(NOW - 1).toISOString(),
      }),
    },
  });

  await assert.rejects(issue(harness), /independent_identity_verification_failed/);
  assert.equal(harness.calls.checkout, 0);
});

test("binds the independently verified identity to the Stripe customer", async () => {
  const harness = createHarness({
    identityLinkStore: {
      durability: "durable",
      findVerifiedStripeCustomerId: async () => ({ verified: true, customerId: "cus_other" }),
    },
  });

  await assert.rejects(issue(harness), /identity_customer_link_unverified/);
  assert.equal(harness.sessions.size, 0);
});

test("retrieves a completed subscription Checkout session from Stripe", async () => {
  const harness = createHarness({
    stripeClient: {
      checkout: { sessions: { retrieve: async (id) => ({ id, status: "open", mode: "payment", customer: CUSTOMER_ID }) } },
    },
  });

  await assert.rejects(issue(harness), /stripe_checkout_session_invalid/);
  assert.equal(harness.sessions.size, 0);
});

test("browser login resolves Checkout server-side only for the verified linked customer", async () => {
    const customers = [];
    const harness = createHarness({
      stripeClient: {
        checkout: {
          sessions: {
            retrieve: async () => { throw new Error("browser must not supply a Checkout reference"); },
            async *list({ customer }) {
              customers.push(customer);
              yield { id: "cs_linked", status: "complete", mode: "subscription", customer: CUSTOMER_ID };
            },
          },
        },
      },
    });
    const session = await issue(harness, { checkoutSessionId: undefined });
    assert.ok(session.sessionToken);
    assert.deepEqual(customers, [CUSTOMER_ID]);

    const wrongCustomer = createHarness({
      stripeClient: {
        checkout: {
          sessions: {
            retrieve: async () => null,
            async *list() {
              yield { id: "cs_other", status: "complete", mode: "subscription", customer: "cus_other" };
            },
          },
        },
      },
    });
    await assert.rejects(issue(wrongCustomer, { checkoutSessionId: undefined }), /identity_customer_link_unverified/);
    assert.equal(wrongCustomer.sessions.size, 0);
});

test("requires an active server-side Stripe entitlement", async () => {
  const harness = createHarness({
    stripeEntitlementChecker: async () => ({ source: "stripe", hasWhaleTier: false, customerId: CUSTOMER_ID }),
  });

  await assert.rejects(issue(harness), /stripe_entitlement_inactive/);
});

test("requires governance evidence to match the current active policy", async () => {
  const inactive = createHarness();
  inactive.policy.active = false;
  await assert.rejects(issue(inactive), /governance_evidence_invalid/);

  const stale = createHarness();
  stale.policy.version = "policy-v4";
  await assert.rejects(issue(stale), /governance_evidence_invalid/);
});

test("requires current authority to be active, authorized, and not revoked", async () => {
  const revoked = createHarness();
  revoked.authority.revoked = true;
  await assert.rejects(issue(revoked), /governance_evidence_invalid/);

  const inactive = createHarness();
  inactive.authority.active = false;
  await assert.rejects(issue(inactive), /governance_evidence_invalid/);

  const expired = createHarness();
  expired.authority.expiresAt = new Date(NOW - 1).toISOString();
  await assert.rejects(issue(expired), /governance_evidence_invalid/);
});

for (const [label, mutate] of [
  ["authority revocation", (evidence) => { evidence.revoked = true; }],
  ["wrong authority subject", (evidence) => { evidence.subject = "another-subject"; }],
  ["wrong authority customer", (evidence) => { evidence.customerId = "cus_another"; }],
  ["missing authority", (evidence) => { evidence.authorityId = ""; }],
  ["missing policy", (evidence) => { evidence.policyId = ""; }],
  ["missing policy version", (evidence) => { evidence.policyVersion = ""; }],
  ["wrong request context", (evidence) => { evidence.context = { resource: "admin", action: "delete" }; }],
  ["expired evidence", (evidence) => { evidence.expiresAt = new Date(NOW - 1).toISOString(); }],
]) {
  test(`fails closed for governance evidence with ${label}`, async () => {
    const harness = createHarness();
    mutate(harness.evidence);
    await assert.rejects(issue(harness), /governance_evidence_invalid/);
    assert.equal(harness.sessions.size, 0);
  });
}

test("rechecks identity link, Stripe entitlement, and current governance evidence per request", async () => {
  const harness = createHarness();
  const { sessionToken } = await issue(harness);
  const principal = await harness.service.authenticateSession(sessionToken, { context: CONTEXT });

  assert.equal(principal.authenticated, true);
  assert.equal(principal.revocable, true);
  assert.equal(principal.subject, SUBJECT);
  assert.equal(principal.customerId, CUSTOMER_ID);
  assert.equal(harness.calls.entitlement, 2);
  assert.equal(harness.calls.evidence, 2);
});

test("denies revoked sessions, revoked authority, expired sessions, and changed context", async () => {
  const revoked = createHarness();
  const revokedSession = await issue(revoked);
  assert.equal(await revoked.service.revokeSession(revokedSession.sessionToken), true);
  assert.equal(await revoked.service.authenticateSession(revokedSession.sessionToken, { context: CONTEXT }), null);

  const revokedAuthority = createHarness();
  const authoritySession = await issue(revokedAuthority);
  revokedAuthority.evidence.revoked = true;
  assert.equal(await revokedAuthority.service.authenticateSession(authoritySession.sessionToken, { context: CONTEXT }), null);

  const expired = createHarness();
  const expiredSession = await issue(expired);
  expired.setNow(NOW + 16 * 60 * 1000);
  assert.equal(await expired.service.authenticateSession(expiredSession.sessionToken, { context: CONTEXT }), null);

  const wrongContext = createHarness();
  const contextSession = await issue(wrongContext);
  assert.equal(
    await wrongContext.service.authenticateSession(contextSession.sessionToken, {
      context: { resource: "admin", action: "delete" },
    }),
    null,
  );
});

test("does not return a session when durable session persistence fails", async () => {
  const harness = createHarness({
    sessionStore: {
      durability: "durable",
      create: async () => false,
      get: async () => null,
      revoke: async () => false,
    },
  });

  await assert.rejects(issue(harness), /authenticated_session_persistence_failed/);
});

test("refuses to start without durable identity, replay, session, and governance stores", () => {
  const adapters = {
    identityVerifier: { verify() {} },
    identityLinkStore: { durability: "durable", findVerifiedStripeCustomerId() {} },
    stripeClient: { checkout: { sessions: { retrieve() {} } } },
    stripeEntitlementChecker() {},
    nonceStore: { durability: "durable", create() {}, consume() {} },
    replayStore: { durability: "durable", consume() {} },
    sessionStore: { durability: "durable", create() {}, get() {}, revoke() {} },
    governanceEvidenceStore: {
      durability: "durable",
      getCurrentEvidence() {},
      getCurrentAuthority() {},
      getCurrentPolicy() {},
    },
  };

  for (const name of ["identityLinkStore", "nonceStore", "replayStore", "sessionStore", "governanceEvidenceStore"]) {
    assert.throws(
      () => createTrustedWhaleAccessService({
        ...adapters,
        [name]: { ...adapters[name], durability: "process-memory" },
      }),
      new RegExp(`${name} must provide durable storage`),
    );
  }
});
