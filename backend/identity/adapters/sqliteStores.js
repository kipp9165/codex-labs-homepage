import { DatabaseSync } from "node:sqlite";
import { chmodSync } from "node:fs";
import { randomUUID } from "node:crypto";

export function createSqliteStores(databasePath) {
  if (typeof databasePath !== "string" || !databasePath.trim() || databasePath === ":memory:") {
    throw new TypeError("A durable database path is required");
  }

  const db = new DatabaseSync(databasePath);
  chmodSync(databasePath, 0o600);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS replay_nonces (
      replay_key TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS whale_login_nonces (
      nonce_hash TEXT PRIMARY KEY,
      expires_at TEXT NOT NULL,
      consumed_at TEXT
    );

    CREATE TABLE IF NOT EXISTS whale_oidc_transactions (
      state_hash TEXT PRIMARY KEY,
      browser_hash TEXT NOT NULL,
      nonce TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      expires_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS whale_sessions (
      token_hash TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      issued_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      revoked_at TEXT
    );

    CREATE TABLE IF NOT EXISTS whale_identity_links (
      subject TEXT PRIMARY KEY,
      customer_id TEXT NOT NULL,
      verified_at TEXT NOT NULL,
      provisioned_by TEXT NOT NULL,
      verified INTEGER NOT NULL CHECK (verified IN (0, 1))
    );

    CREATE TABLE IF NOT EXISTS whale_governance_authorities (
      authority_id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      authorized INTEGER NOT NULL CHECK (authorized IN (0, 1)),
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      revoked_at TEXT,
      expires_at TEXT NOT NULL,
      provisioned_by TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS whale_governance_policies (
      feature_key TEXT NOT NULL,
      context_resource TEXT NOT NULL,
      context_action TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      version TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      updated_at TEXT NOT NULL,
      provisioned_by TEXT NOT NULL,
      PRIMARY KEY (feature_key, context_resource, context_action)
    );

    CREATE TABLE IF NOT EXISTS whale_governance_evidence (
      evidence_id TEXT PRIMARY KEY,
      subject TEXT NOT NULL,
      customer_id TEXT NOT NULL,
      feature_key TEXT NOT NULL,
      context_resource TEXT NOT NULL,
      context_action TEXT NOT NULL,
      authority_id TEXT NOT NULL,
      policy_id TEXT NOT NULL,
      policy_version TEXT NOT NULL,
      authorized INTEGER NOT NULL CHECK (authorized IN (0, 1)),
      expires_at TEXT NOT NULL,
      revoked_at TEXT,
      provisioned_by TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS whale_governance_evidence_lookup
      ON whale_governance_evidence
        (subject, customer_id, feature_key, context_resource, context_action, expires_at);
  `);

  const insertReplay = db.prepare(`
    INSERT OR IGNORE INTO replay_nonces
      (replay_key, expires_at)
    VALUES (?, ?)
  `);

  const insertSession = db.prepare(`
    INSERT OR IGNORE INTO whale_sessions
      (token_hash, subject, customer_id, issued_at, expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `);

  const getSession = db.prepare(`
    SELECT
      subject,
      customer_id AS customerId,
      issued_at AS issuedAt,
      expires_at AS expiresAt,
      revoked_at AS revokedAt
    FROM whale_sessions
    WHERE token_hash = ?
  `);

  const revokeSession = db.prepare(`
    UPDATE whale_sessions
    SET revoked_at = ?
    WHERE token_hash = ?
      AND revoked_at IS NULL
  `);

  const createLoginNonce = db.prepare(`
    INSERT OR IGNORE INTO whale_login_nonces (nonce_hash, expires_at, consumed_at)
    VALUES (?, ?, NULL)
  `);
  const consumeLoginNonce = db.prepare(`
    UPDATE whale_login_nonces
    SET consumed_at = ?
    WHERE nonce_hash = ?
      AND consumed_at IS NULL
      AND expires_at > ?
  `);
  const createOidcTransaction = db.prepare(`
    INSERT OR IGNORE INTO whale_oidc_transactions
      (state_hash, browser_hash, nonce, code_verifier, expires_at)
    VALUES (?, ?, ?, ?, ?)
  `);
  const consumeOidcTransaction = db.prepare(`
    DELETE FROM whale_oidc_transactions
    WHERE state_hash = ? AND browser_hash = ? AND expires_at > ?
    RETURNING nonce, code_verifier AS codeVerifier
  `);

  const findIdentityLink = db.prepare(`
    SELECT customer_id AS customerId, verified
    FROM whale_identity_links
    WHERE subject = ?
  `);
  const insertIdentityLink = db.prepare(`
    INSERT OR IGNORE INTO whale_identity_links
      (subject, customer_id, verified_at, provisioned_by, verified)
    VALUES (?, ?, ?, ?, 1)
  `);
  const revokeIdentityLink = db.prepare(`
    UPDATE whale_identity_links
    SET verified = 0
    WHERE subject = ? AND verified = 1
  `);

  const insertAuthority = db.prepare(`
    INSERT OR IGNORE INTO whale_governance_authorities
      (authority_id, subject, customer_id, authorized, active, revoked_at, expires_at, provisioned_by)
    VALUES (?, ?, ?, ?, ?, NULL, ?, ?)
  `);
  const getAuthority = db.prepare(`
    SELECT
      authority_id AS id,
      subject,
      customer_id AS customerId,
      authorized,
      active,
      revoked_at AS revokedAt,
      expires_at AS expiresAt
    FROM whale_governance_authorities
    WHERE authority_id = ? AND subject = ? AND customer_id = ?
  `);
  const revokeAuthority = db.prepare(`
    UPDATE whale_governance_authorities
    SET revoked_at = ?, active = 0
    WHERE authority_id = ? AND revoked_at IS NULL
  `);
  const insertPolicy = db.prepare(`
    INSERT INTO whale_governance_policies
      (feature_key, context_resource, context_action, policy_id, version, active, updated_at, provisioned_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(feature_key, context_resource, context_action) DO UPDATE SET
      policy_id = excluded.policy_id,
      version = excluded.version,
      active = excluded.active,
      updated_at = excluded.updated_at,
      provisioned_by = excluded.provisioned_by
  `);
  const getPolicy = db.prepare(`
    SELECT
      policy_id AS id,
      version,
      active,
      feature_key AS featureKey,
      context_resource AS contextResource,
      context_action AS contextAction,
      updated_at AS updatedAt
    FROM whale_governance_policies
    WHERE feature_key = ? AND context_resource = ? AND context_action = ?
  `);
  const deactivatePolicy = db.prepare(`
    UPDATE whale_governance_policies
    SET active = 0, updated_at = ?
    WHERE feature_key = ? AND context_resource = ? AND context_action = ?
  `);
  const insertEvidence = db.prepare(`
    INSERT OR IGNORE INTO whale_governance_evidence
      (evidence_id, subject, customer_id, feature_key, context_resource, context_action,
       authority_id, policy_id, policy_version, authorized, expires_at, revoked_at, provisioned_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, NULL, ?)
  `);
  const getEvidence = db.prepare(`
    SELECT
      evidence_id AS id,
      subject,
      customer_id AS customerId,
      feature_key AS featureKey,
      context_resource AS contextResource,
      context_action AS contextAction,
      authority_id AS authorityId,
      policy_id AS policyId,
      policy_version AS policyVersion,
      authorized,
      revoked_at AS revokedAt,
      expires_at AS expiresAt
    FROM whale_governance_evidence
    WHERE subject = ? AND customer_id = ? AND feature_key = ?
      AND context_resource = ? AND context_action = ? AND revoked_at IS NULL
    ORDER BY expires_at DESC
    LIMIT 1
  `);
  const revokeEvidence = db.prepare(`
    UPDATE whale_governance_evidence
    SET revoked_at = ?
    WHERE evidence_id = ? AND revoked_at IS NULL
  `);

  function isProvisioningRecord(record, fields) {
    return record
      && fields.every((field) => typeof record[field] === "string" && record[field].trim());
  }

  const nonceStore = Object.freeze({
    durability: "durable",
    async create(nonceHash, expiresAt) {
      if (!/^[a-f0-9]{64}$/.test(nonceHash)
        || !Number.isFinite(Date.parse(expiresAt))
        || Date.parse(expiresAt) <= Date.now()) {
        return false;
      }
      return createLoginNonce.run(nonceHash, expiresAt).changes === 1;
    },
    async consume(nonceHash, consumedAt) {
      if (!/^[a-f0-9]{64}$/.test(nonceHash) || !Number.isFinite(Date.parse(consumedAt))) {
        return false;
      }
      return consumeLoginNonce.run(consumedAt, nonceHash, consumedAt).changes === 1;
    },
  });

  const oidcTransactionStore = Object.freeze({
    durability: "durable",
    async create(stateHash, browserHash, { nonce, codeVerifier, expiresAt }) {
      if (!/^[a-f0-9]{64}$/.test(stateHash)
        || !/^[a-f0-9]{64}$/.test(browserHash)
        || typeof nonce !== "string" || !nonce
        || typeof codeVerifier !== "string" || !codeVerifier
        || !Number.isFinite(Date.parse(expiresAt))
        || Date.parse(expiresAt) <= Date.now()) return false;
      return createOidcTransaction.run(stateHash, browserHash, nonce, codeVerifier, expiresAt).changes === 1;
    },
    async consume(stateHash, browserHash, consumedAt) {
      if (!/^[a-f0-9]{64}$/.test(stateHash)
        || !/^[a-f0-9]{64}$/.test(browserHash)
        || !Number.isFinite(Date.parse(consumedAt))) return null;
      return consumeOidcTransaction.get(stateHash, browserHash, consumedAt) ?? null;
    },
  });

  const identityLinkStore = Object.freeze({
    durability: "durable",
    async findVerifiedStripeCustomerId(subject) {
      if (typeof subject !== "string" || !subject) return null;
      const link = findIdentityLink.get(subject);
      return link ? { customerId: link.customerId, verified: link.verified === 1 } : null;
    },
    async provisionVerifiedStripeCustomerLink(record) {
      if (!isProvisioningRecord(record, ["subject", "customerId", "verifiedAt", "provisionedBy"])
        || !record.customerId.startsWith("cus_")
        || record.verified !== true
        || !Number.isFinite(Date.parse(record.verifiedAt))) {
        return false;
      }
      return insertIdentityLink.run(
        record.subject,
        record.customerId,
        record.verifiedAt,
        record.provisionedBy,
      ).changes === 1;
    },
    async revoke(subject) {
      return typeof subject === "string" && revokeIdentityLink.run(subject).changes === 1;
    },
  });

  const governanceEvidenceStore = Object.freeze({
    durability: "durable",
    async provisionAuthority(record) {
      if (!isProvisioningRecord(record, ["id", "subject", "customerId", "expiresAt", "provisionedBy"])
        || !record.customerId.startsWith("cus_")
        || !Number.isFinite(Date.parse(record.expiresAt))
        || record.authorized !== true
        || record.active !== true) {
        return false;
      }
      return insertAuthority.run(
        record.id,
        record.subject,
        record.customerId,
        1,
        1,
        record.expiresAt,
        record.provisionedBy,
      ).changes === 1;
    },
    async revokeAuthority(authorityId, revokedAt) {
      return Number.isFinite(Date.parse(revokedAt))
        && revokeAuthority.run(revokedAt, authorityId).changes === 1;
    },
    async getCurrentAuthority({ authorityId, subject, customerId } = {}) {
      if ([authorityId, subject, customerId].some((value) => typeof value !== "string" || !value)) return null;
      const authority = getAuthority.get(authorityId, subject, customerId);
      return authority ? {
        ...authority,
        authorized: authority.authorized === 1,
        active: authority.active === 1,
        revoked: authority.revokedAt !== null,
      } : null;
    },
    async provisionPolicy(record) {
      if (!isProvisioningRecord(record, [
        "featureKey",
        "contextResource",
        "contextAction",
        "id",
        "version",
        "updatedAt",
        "provisionedBy",
      ]) || !Number.isFinite(Date.parse(record.updatedAt)) || record.active !== true) {
        return false;
      }
      return insertPolicy.run(
        record.featureKey,
        record.contextResource,
        record.contextAction,
        record.id,
        record.version,
        1,
        record.updatedAt,
        record.provisionedBy,
      ).changes === 1;
    },
    async revokePolicy({ featureKey, context } = {}, updatedAt) {
      if (!Number.isFinite(Date.parse(updatedAt))) return false;
      return deactivatePolicy.run(updatedAt, featureKey, context?.resource, context?.action).changes === 1;
    },
    async getCurrentPolicy({ featureKey, context } = {}) {
      if (typeof featureKey !== "string" || !context) return null;
      const policy = getPolicy.get(featureKey, context.resource, context.action);
      return policy ? { ...policy, active: policy.active === 1 } : null;
    },
    async provisionEvidence(record) {
      if (!isProvisioningRecord(record, [
        "subject",
        "customerId",
        "featureKey",
        "contextResource",
        "contextAction",
        "authorityId",
        "policyId",
        "policyVersion",
        "expiresAt",
        "provisionedBy",
      ]) || !record.customerId.startsWith("cus_") || record.authorized !== true) {
        return false;
      }
      if (!Number.isFinite(Date.parse(record.expiresAt))) return false;
      return insertEvidence.run(
        record.id || randomUUID(),
        record.subject,
        record.customerId,
        record.featureKey,
        record.contextResource,
        record.contextAction,
        record.authorityId,
        record.policyId,
        record.policyVersion,
        record.expiresAt,
        record.provisionedBy,
      ).changes === 1;
    },
    async revokeEvidence(evidenceId, revokedAt) {
      return Number.isFinite(Date.parse(revokedAt))
        && revokeEvidence.run(revokedAt, evidenceId).changes === 1;
    },
    async getCurrentEvidence({ subject, customerId, featureKey, context } = {}) {
      if ([subject, customerId, featureKey, context?.resource, context?.action]
        .some((value) => typeof value !== "string" || !value)) return null;
      const evidence = getEvidence.get(
        subject,
        customerId,
        featureKey,
        context.resource,
        context.action,
      );
      return evidence ? {
        ...evidence,
        authorized: evidence.authorized === 1,
        revoked: evidence.revokedAt !== null,
        context: { resource: evidence.contextResource, action: evidence.contextAction },
        verified: true,
      } : null;
    },
  });

  const replayStore = Object.freeze({
    durability: "durable",

    async consume(replayKey, expiresAt) {
      if (
        typeof replayKey !== "string" ||
        !replayKey ||
        !Number.isFinite(Date.parse(expiresAt)) ||
        Date.parse(expiresAt) <= Date.now()
      ) {
        return false;
      }

      return insertReplay.run(replayKey, expiresAt).changes === 1;
    },
  });

  const sessionStore = Object.freeze({
    durability: "durable",

    async create(tokenHash, session) {
      if (
        typeof tokenHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(tokenHash) ||
        typeof session?.subject !== "string" ||
        !session.subject ||
        typeof session.customerId !== "string" ||
        !session.customerId.startsWith("cus_") ||
        !Number.isFinite(Date.parse(session.issuedAt)) ||
        !Number.isFinite(Date.parse(session.expiresAt)) ||
        Date.parse(session.expiresAt) <= Date.parse(session.issuedAt) ||
        session.revokedAt !== null
      ) {
        return false;
      }

      return insertSession.run(
        tokenHash,
        session.subject,
        session.customerId,
        session.issuedAt,
        session.expiresAt,
        null
      ).changes === 1;
    },

    async get(tokenHash) {
      if (
        typeof tokenHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(tokenHash)
      ) {
        return null;
      }

      return getSession.get(tokenHash) ?? null;
    },

    async revoke(tokenHash, revokedAt) {
      if (
        typeof tokenHash !== "string" ||
        !/^[a-f0-9]{64}$/.test(tokenHash) ||
        !Number.isFinite(Date.parse(revokedAt))
      ) {
        return false;
      }

      return revokeSession.run(revokedAt, tokenHash).changes === 1;

    },
  });

  return Object.freeze({
    nonceStore,
    oidcTransactionStore,
    identityLinkStore,
    replayStore,
    sessionStore,
    governanceEvidenceStore,
    close() {
      db.close();
    },
  });
}