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

    assert.equal(
      await stores.replayStore.consume("nonce-123", expiry),
      true
    );

    assert.equal(
      await stores.replayStore.consume("nonce-123", expiry),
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
  } finally {
    stores?.close();
    rmSync(directory, { recursive: true, force: true });
  }
});