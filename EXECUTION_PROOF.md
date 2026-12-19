# Local Execution Proof

This is a controlled local demonstration built on the existing Rust scenario
binary. It uses an in-memory authority registry and a reversible in-memory
effect ledger; it does not call production services, payment systems, or
external APIs.

## Reproduce

From the repository root, run:

```powershell
python scripts/run_execution_proof.py
```

The runner executes `cargo test -- --test-threads=1`, the root `npm test`,
the worker-intake Vitest suite, and the grant/execute/revoke demonstration.
It writes the actual command output and results to
`execution-bundle/evidence-report.json`, including a PASS/FAIL status and
failure details. Rust and Node toolchains/dependencies must already be
available; no Stripe configuration or paid service is used.

The core demonstration can also be run directly:

```powershell
cargo run -- execution-proof runs/execution-proof.json
```

## Implemented and tested

- Current authority is loaded from a trusted in-memory registry, not from
  request text. The decision checks actor, action, operation, resource,
  trusted source, constraints, expiry, and current revocation status.
- Decisions include ALLOW/DENY, a machine-readable reason, policy and
  authorization references, a fixed evaluation timestamp, request/correlation
  identifiers, and a request-state hash.
- A permit is bound to the exact request, authority record, and policy state.
  The executor independently revalidates immediately before recording an
  effect. Changed request or policy/authority state cannot reuse an old permit.
- Only an allowed action appends to the local effect ledger. Denied actions
  return an outcome and leave the ledger unchanged.
- Twelve deterministic Rust tests cover allow, missing/expired/revoked
  authority, operation/resource restrictions, changed context/action,
  malformed requests, structured audit records, no denied side effects, and
  equivalent decisions for identical inputs.
- The Rust proof command records the grant → allow → execute → revoke → deny
  sequence. Policy decisions use a fixed supplied timestamp; the report's
  wall-clock test timestamp and test-process timing are operational metadata,
  not part of the determinism claim.

## Limitations

- This is a local demonstration, not production-grade security certification.
  The registry and effect ledger are in memory; they do not prove durable
  storage, distributed concurrency safety, identity authentication, or
  secure authority provisioning.
- The decision-record SHA-256 values are unkeyed hashes. They detect tampering
  only if compared with an independently retained trusted copy. The generated
  local JSON report is not signed, externally timestamped, or independently
  verified.
- The executor's only side effect is an in-memory record. It does not establish
  safety for arbitrary filesystem, network, customer, or production actions.
- The pre-existing `scenario` command and its receipt/signing implementation
  remain separate. This proof command does not use or promote its demonstration
  signing key as a production credential.
- The evidence report is generated output and may change each run because its
  timestamp and process output are actual run data.
