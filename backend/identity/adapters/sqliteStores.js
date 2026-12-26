import { DatabaseSync } from "node:sqlite";

export function createSqliteStores(databasePath) {
  if (typeof databasePath !== "string" || !databasePath.trim()) {
    throw new TypeError("A database path is required");
  }

  const db = new DatabaseSync(databasePath);

  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS replay_nonces (
      replay_key TEXT PRIMARY KEY,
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
    replayStore,
    sessionStore,
    close() {
      db.close();
    },
  });
}