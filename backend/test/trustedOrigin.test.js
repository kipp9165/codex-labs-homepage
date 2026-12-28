import assert from "node:assert/strict";
import test from "node:test";
import { DEFAULT_RENDER_ORIGIN } from "../config.js";
import { resolveTrustedQaOrigin, TRUSTED_QA_ORIGIN } from "../identity/trustedOrigin.js";

test("the server default matches the explicitly trusted browser origin", () => {
  assert.equal(DEFAULT_RENDER_ORIGIN, TRUSTED_QA_ORIGIN);
  assert.equal(TRUSTED_QA_ORIGIN, "https://codex-labs-homepage-d848.onrender.com");
  assert.equal(resolveTrustedQaOrigin(DEFAULT_RENDER_ORIGIN), TRUSTED_QA_ORIGIN);
});

test("noncanonical, insecure, and mismatched server origins fail closed", () => {
  for (const origin of [
    "https://codex-labs-homepage.onrender.com",
    "http://codex-labs-homepage-d848.onrender.com",
    `${TRUSTED_QA_ORIGIN}/unexpected`,
    `${TRUSTED_QA_ORIGIN}/`,
    "https://user@codex-labs-homepage-d848.onrender.com",
    `${TRUSTED_QA_ORIGIN}?redirect=https://attacker.example`,
  ]) {
    assert.equal(resolveTrustedQaOrigin(origin), null, origin);
  }
});
