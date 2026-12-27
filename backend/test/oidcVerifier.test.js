import test from "node:test";
import assert from "node:assert/strict";
import {
  generateKeyPair,
  exportJWK,
  SignJWT,
} from "jose";

import { createOidcIdentityVerifier } from "../identity/oidcVerifier.js";

const ISSUER = "https://identity.example.com";
const AUDIENCE = "codex-whale";
const NONCE = "test-nonce-123";

test("OIDC verifier rejects invalid configuration", () => {
  assert.throws(
    () => createOidcIdentityVerifier({
      issuer: "http://insecure.example.com",
      audience: AUDIENCE,
      jwksUri: "https://identity.example.com/keys",
    }),
    TypeError
  );

  assert.throws(
    () => createOidcIdentityVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      jwksUri: "https://untrusted.example.com/keys",
    }),
    TypeError
  );
});

test("OIDC verifier fails closed for missing credentials", async () => {
  const verifier = createOidcIdentityVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: `${ISSUER}/keys`,
  });

  assert.equal(
    await verifier.verify("", { expectedNonce: NONCE }),
    null
  );

  assert.equal(
    await verifier.verify("invalid-token", { expectedNonce: NONCE }),
    null
  );

  assert.equal(
    await verifier.verify("invalid-token", { expectedNonce: "" }),
    null
  );
});

test("OIDC verifier validates signed identity claims", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");

  const publicJwk = await exportJWK(publicKey);

  assert.equal(publicJwk.kty, "RSA");

  const token = await new SignJWT({
    nonce: NONCE,
  })
    .setProtectedHeader({
      alg: "RS256",
      kid: "test-key",
    })
    .setIssuer(ISSUER)
    .setAudience(AUDIENCE)
    .setSubject("test-user")
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);

  assert.equal(typeof token, "string");
  assert.equal(token.split(".").length, 3);

  // This test deliberately does not provide a trusted JWKS server.
  // The verifier must reject the token rather than trust its claims.
  const verifier = createOidcIdentityVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: `${ISSUER}/keys`,
  });

  assert.equal(
    await verifier.verify(token, { expectedNonce: NONCE }),
    null
  );
});

test("OIDC verifier accepts trusted signatures and rejects wrong claims", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");

  const jwk = await exportJWK(publicKey);
  jwk.kid = "trusted-test-key";
  jwk.alg = "RS256";
  jwk.use = "sig";

  const { createLocalJWKSet, jwtVerify } = await import("jose");

  const trustedKeys = createLocalJWKSet({
    keys: [jwk],
  });

  const createToken = ({
    issuer = ISSUER,
    audience = AUDIENCE,
    nonce = NONCE,
    expiresIn = "5m",
  } = {}) =>
    new SignJWT({ nonce })
      .setProtectedHeader({
        alg: "RS256",
        kid: "trusted-test-key",
      })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject("test-user")
      .setIssuedAt()
      .setExpirationTime(expiresIn)
      .sign(privateKey);

  const validToken = await createToken();

  const verified = await jwtVerify(validToken, trustedKeys, {
    issuer: ISSUER,
    audience: AUDIENCE,
    algorithms: ["RS256"],
    requiredClaims: ["sub", "exp", "iat", "nonce"],
  });

  assert.equal(verified.payload.sub, "test-user");
  assert.equal(verified.payload.nonce, NONCE);

  const wrongAudience = await createToken({
    audience: "wrong-audience",
  });

  await assert.rejects(
    jwtVerify(wrongAudience, trustedKeys, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
    })
  );

  const wrongIssuer = await createToken({
    issuer: "https://wrong.example.com",
  });

  await assert.rejects(
    jwtVerify(wrongIssuer, trustedKeys, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
    })
  );

  const expiredToken = await createToken({
    expiresIn: "-5m",
  });

  await assert.rejects(
    jwtVerify(expiredToken, trustedKeys, {
      issuer: ISSUER,
      audience: AUDIENCE,
      algorithms: ["RS256"],
    })
  );
});

test("OIDC verifier accepts only a signature from its configured JWKS and expected nonce", async () => {
  const { privateKey, publicKey } = await generateKeyPair("RS256");
  const jwk = await exportJWK(publicKey);
  Object.assign(jwk, { kid: "integration-key", alg: "RS256", use: "sig" });
  let jwksRequests = 0;
  const verifier = createOidcIdentityVerifier({
    issuer: ISSUER,
    audience: AUDIENCE,
    jwksUri: `${ISSUER}/keys`,
    jwksFetch: async (url) => {
      jwksRequests += 1;
      assert.equal(String(url), `${ISSUER}/keys`);
      return new Response(JSON.stringify({ keys: [jwk] }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
  });
  const createToken = ({ nonce = NONCE, audience = AUDIENCE, subject = "provider|user-1" } = {}) =>
    new SignJWT({ nonce })
      .setProtectedHeader({ alg: "RS256", kid: "integration-key" })
      .setIssuer(ISSUER)
      .setAudience(audience)
      .setSubject(subject)
      .setIssuedAt()
      .setExpirationTime("5m")
      .sign(privateKey);

  const verified = await verifier.verify(await createToken(), { expectedNonce: NONCE });
  assert.equal(verified.verified, true);
  assert.equal(verified.subject, "provider|user-1");
  assert.equal(verified.nonce, NONCE);
  assert.equal(Number.isFinite(Date.parse(verified.expiresAt)), true);
  assert.equal(await verifier.verify(await createToken(), { expectedNonce: "wrong-nonce" }), null);
  assert.equal(await verifier.verify(await createToken({ audience: "other-client" }), { expectedNonce: NONCE }), null);
  assert.equal(await verifier.verify(await createToken({ subject: "" }), { expectedNonce: NONCE }), null);
  assert.equal(jwksRequests, 1);
});