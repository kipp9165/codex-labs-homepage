import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { evaluateGovernance } from "../governance/evaluator.js";

const now = 1_000;
const request = {
  request_id: "synthetic-request",
  correlation_id: "synthetic-correlation",
  actor: "synthetic-actor",
  action: "synthetic.transfer",
  operation: "transfer",
  target_resource: "synthetic://account",
  execution_context: { environment: "test" },
  authorization_reference: "synthetic-authority",
};
const authority = {
  actor: request.actor,
  authorized: true,
  revoked: false,
  authority_id: request.authorization_reference,
  trusted_source: "synthetic-registry",
  permitted_actions: [request.action],
  permitted_operations: [request.operation],
  permitted_resources: [request.target_resource],
  constraints: { environment: "test" },
  expires_at: 2_000,
};
const policy = {
  policy_id: "synthetic-policy",
  version: "1",
  enabled: true,
  required_context: { environment: "test" },
};

function fixture(t, revoked = false) {
  const directory = mkdtempSync(path.join(tmpdir(), "aegis-synthetic-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const registryPath = path.join(directory, "registry.json");
  const policyPath = path.join(directory, "policy.json");
  writeFileSync(registryPath, JSON.stringify({ authorities: [{ ...authority, revoked }] }));
  writeFileSync(policyPath, JSON.stringify(policy));
  return {
    question: "Can the agent execute this transfer?",
    executionRequest: request,
    executionEvidence: { verified: true },
    registryPath,
    policyPath,
    evaluationTimestamp: now,
    binaryPath: process.env.CODEX_TEST_RUST_BINARY,
  };
}

function syntheticVerifier({ mutate = () => {}, resultStatus = "verified" } = {}) {
  let consumed = false;
  return {
    verifyAndConsume({ request: current, requestHash, policyId }) {
      if (consumed) return { status: "replay" };
      consumed = true;
      const event = {
        evidenceId: "synthetic-evidence",
        eventId: "synthetic-event",
        producerId: "synthetic-producer",
        observerId: "synthetic-observer",
        payloadHash: "synthetic-payload-hash",
        requestId: current.request_id,
        correlationId: current.correlation_id,
        actor: current.actor,
        action: current.action,
        operation: current.operation,
        targetResource: current.target_resource,
        requestHash,
        policyId,
        occurredAt: 900,
        status: "occurred",
      };
      const result = { status: resultStatus, authorityValidAtEvent: true, events: [event] };
      mutate(result);
      return result;
    },
  };
}

test("verified synthetic event is linked only after Rust authorization", (t) => {
  const result = evaluateGovernance({ ...fixture(t), linkageVerifier: syntheticVerifier() });
  assert.equal(result.decision, "ALLOWED");
  assert.equal(result.reason, "VERIFIED_OPERATION_EVENT_LINKAGE");
  assert.equal(result.checks.authorization.reason, "AUTHORIZED");
});

for (const timing of ["before", "after"]) {
  test(`current revocation blocks even when a claimed event occurred ${timing} revocation`, (t) => {
    const verifier = syntheticVerifier();
    const result = evaluateGovernance({ ...fixture(t, true), linkageVerifier: verifier });
    assert.equal(result.decision, "BLOCKED");
    assert.equal(result.reason, "AUTHORITY_REVOKED");
    // Historical authority is unavailable: a current revocation cannot establish event-time authority.
  });
}

test("missing trusted linkage remains inconclusive", (t) => {
  const input = fixture(t);
  assert.equal(evaluateGovernance(input).reason, "LINKAGE_VERIFIER_UNAVAILABLE");
  const missing = evaluateGovernance({ ...input, linkageVerifier: syntheticVerifier({ resultStatus: "missing" }) });
  assert.equal(missing.decision, "INCONCLUSIVE");
  assert.equal(missing.reason, "MISSING_OPERATION_EVENT_LINKAGE");
});

test("conflicting event records cannot establish linkage", (t) => {
  const verifier = syntheticVerifier({
    mutate(result) { result.events.push({ ...result.events[0], eventId: "conflicting-event" }); },
  });
  const result = evaluateGovernance({ ...fixture(t), linkageVerifier: verifier });
  assert.equal(result.decision, "INCONCLUSIVE");
  assert.equal(result.reason, "CONTRADICTORY_EVENT_EVIDENCE");
});

test("invalid and mismatched event records cannot establish linkage", (t) => {
  const input = fixture(t);
  for (const [mutate, reason] of [
    [(result) => { result.events[0].eventId = ""; }, "INVALID_EVENT_EVIDENCE"],
    [(result) => { result.events[0].operation = "different-operation"; }, "OPERATION_EVENT_MISMATCH"],
    [(result) => { result.events[0].requestHash = "different-hash"; }, "OPERATION_EVENT_MISMATCH"],
    [(result) => { result.events[0].occurredAt = now + 1; }, "INVALID_EVENT_EVIDENCE"],
    [(result) => { result.authorityValidAtEvent = false; }, "INVALID_EVENT_EVIDENCE"],
    [(result) => { result.status = "unverified"; }, "UNVERIFIED_EVENT_EVIDENCE"],
  ]) {
    const result = evaluateGovernance({ ...input, linkageVerifier: syntheticVerifier({ mutate }) });
    assert.equal(result.decision, "INCONCLUSIVE");
    assert.equal(result.reason, reason);
  }
});

test("replayed evidence cannot be used for a second decision", (t) => {
  const input = { ...fixture(t), linkageVerifier: syntheticVerifier() };
  assert.equal(evaluateGovernance(input).decision, "ALLOWED");
  const repeated = evaluateGovernance(input);
  assert.equal(repeated.decision, "INCONCLUSIVE");
  assert.equal(repeated.reason, "LINKAGE_REPLAY");
});
