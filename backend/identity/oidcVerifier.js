import { createRemoteJWKSet, customFetch, jwtVerify } from "jose";

export function createOidcIdentityVerifier({
  issuer,
  audience,
  jwksUri,
  allowedAlgorithms = ["RS256"],
  jwksFetch,
} = {}) {
  if (
    typeof issuer !== "string" ||
    !issuer.startsWith("https://") ||
    typeof audience !== "string" ||
    !audience ||
    typeof jwksUri !== "string" ||
    !jwksUri.startsWith("https://")
  ) {
    throw new TypeError(
      "Trusted HTTPS issuer, audience, and JWKS URI are required"
    );
  }

  const issuerUrl = new URL(issuer);
  const jwksUrl = new URL(jwksUri);

  if (
    issuerUrl.username ||
    issuerUrl.password ||
    jwksUrl.username ||
    jwksUrl.password ||
    jwksUrl.origin !== issuerUrl.origin
  ) {
    throw new TypeError(
      "JWKS must use the trusted issuer origin without credentials"
    );
  }

  const jwks = typeof jwksFetch === "function"
    ? createRemoteJWKSet(jwksUrl, { [customFetch]: jwksFetch })
    : createRemoteJWKSet(jwksUrl);

  return Object.freeze({
    async verify(identityCredential, { expectedNonce } = {}) {
      if (
        typeof identityCredential !== "string" ||
        !identityCredential ||
        typeof expectedNonce !== "string" ||
        !expectedNonce
      ) {
        return null;
      }

      try {
        const { payload } = await jwtVerify(identityCredential, jwks, {
          issuer,
          audience,
          algorithms: allowedAlgorithms,
          maxTokenAge: "10m",
          requiredClaims: ["sub", "exp", "iat", "nonce"],
        });

        if (
          typeof payload.sub !== "string" ||
          !payload.sub ||
          payload.nonce !== expectedNonce ||
          !Number.isFinite(payload.exp)
        ) {
          return null;
        }

        return {
          verified: true,
          subject: payload.sub,
          nonce: payload.nonce,
          expiresAt: new Date(payload.exp * 1000).toISOString(),
        };
      } catch {
        return null;
      }
    },
  });
}