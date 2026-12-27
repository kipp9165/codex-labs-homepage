import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createSqliteStores } from "../identity/adapters/sqliteStores.js";

test("SQLite replay protection and session revocation", async () => {
  const directory = mkdtempSync(join(tmpdir(), "codex-sqlite-"));
  const databasePath = join(directory, "sessions.db");

  let stores;

  try {
    stores = createSqliteStores(databasePath);

    const expiry = new Date(Date.now() + 60000).toISOString();
    const now = new Date().toISOString();
    const context = { resource: "qa", action: "post" };

    assert.equal(
      await stores.nonceStore.create("b".repeat(64), expiry),
      true
    );
    assert.equal(
      await stores.nonceStore.consume("b".repeat(64), now),
      true
    );
    assert.equal(
      await stores.nonceStore.consume("b".repeat(64), now),
      false
    );

    assert.equal(
      await stores.identityLinkStore.provisionVerifiedStripeCustomerLink({
        subject: "idp|user-1",
        customerId: "cus_test123",
        verifiedAt: now,
        provisionedBy: "trusted-provisioner",
        verified: true,
      }),
      true
    );
    assert.equal(
      await stores.identityLinkStore.provisionVerifiedStripeCustomerLink({
        subject: "idp|user-1",
        customerId: "cus_attacker",
        verifiedAt: now,
        provisionedBy: "trusted-provisioner",
        verified: true,
      }),
      false
    );
    assert.deepEqual(
      await stores.identityLinkStore.findVerifiedStripeCustomerId("idp|user-1"),
      { customerId: "cus_test123", verified: true }
    );

    assert.equal(
      await stores.governanceEvidenceStore.provisionAuthority({
        id: "authority-1",
        subject: "idp|user-1",
        customerId: "cus_test123",
        authorized: true,
        active: true,
        expiresAt: expiry,
        provisionedBy: "trusted-provisioner",
      }),
      true
    );
    assert.equal(
      await stores.governanceEvidenceStore.provisionPolicy({
        featureKey: "whale_tier_access",
        contextResource: context.resource,
        contextAction: context.action,
        id: "qa-access",
        version: "v1",
        active: true,
        updatedAt: now,
        provisionedBy: "trusted-provisioner",
      }),
      true
    );
    assert.equal(
      await stores.governanceEvidenceStore.provisionEvidence({
        id: "evidence-1",
        subject: "idp|user-1",
        customerId: "cus_test123",
        featureKey: "whale_tier_access",
        contextResource: context.resource,
        contextAction: context.action,
        authorityId: "authority-1",
        policyId: "qa-access",
        policyVersion: "v1",
        authorized: true,
        expiresAt: expiry,
        provisionedBy: "trusted-provisioner",
      }),
      true
    );
    assert.equal(
      (await stores.governanceEvidenceStore.getCurrentEvidence({
        subject: "idp|user-1",
        customerId: "cus_test123",
        featureKey: "whale_tier_access",
        context,
      })).verified,
      true
    );

    assert.equal(
      await stores.replayStore.consume("nonce-123", expiry),
      true
    );

    assert.equal(
      await stores.replayStore.consume("nonce-123", expiry),
      false
    );
    assert.equal(
      await stores.nonceStore.consume("b".repeat(64), now),
      false
    );

    const tokenHash = "a".repeat(64);

    const session = {
      subject: "test-user",
      customerId: "cus_test123",
      issuedAt: new Date().toISOString(),
      expiresAt: expiry,
      revokedAt: null,
    };

    assert.equal(
      await stores.sessionStore.create(tokenHash, session),
      true
    );

    assert.equal(
      await stores.sessionStore.create(tokenHash, session),
      false
    );

    const stored = await stores.sessionStore.get(tokenHash);

    assert.equal(stored.subject, "test-user");
    assert.equal(stored.customerId, "cus_test123");
    assert.equal(stored.revokedAt, null);

    stores.close();
    stores = createSqliteStores(databasePath);

    assert.equal(
      await stores.replayStore.consume("nonce-123", expiry),
      false
    );

    assert.equal(
      (await stores.sessionStore.get(tokenHash)).subject,
      "test-user"
    );

    const revokedAt = new Date().toISOString();

    assert.equal(
      await stores.sessionStore.revoke(tokenHash, revokedAt),
      true
    );

    assert.equal(
      await stores.sessionStore.revoke(tokenHash, revokedAt),
      false
    );

    assert.equal(
      (await stores.sessionStore.get(tokenHash)).revokedAt,
      revokedAt
    );
    assert.equal(
      await stores.governanceEvidenceStore.revokeAuthority("authority-1", revokedAt),
      true
    );
    assert.equal(
      (await stores.governanceEvidenceStore.getCurrentAuthority({
        authorityId: "authority-1",
        subject: "idp|user-1",
        customerId: "cus_test123",
      })).revoked,
      true
    );
    assert.equal(
      await stores.governanceEvidenceStore.revokeEvidence("evidence-1", revokedAt),
      true
    );
    assert.equal(
      await stores.governanceEvidenceStore.getCurrentEvidence({
        subject: "idp|user-1",
        customerId: "cus_test123",
        featureKey: "whale_tier_access",
        context,
      }),
      null
    );
    assert.equal(
      await stores.identityLinkStore.revoke("idp|user-1"),
      true
    );
    assert.equal(
      (await stores.identityLinkStore.findVerifiedStripeCustomerId("idp|user-1")).verified,
      false
    );
  } finally {
    stores?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});