# Operation-to-event evidence

The governance evaluator requires both an allow decision from the existing Rust
authority evaluator and an independently verified operation-to-event link.
Without a trusted server-owned verifier it returns `INCONCLUSIVE`; the browser
cannot supply a verifier, event evidence, or a verification flag to bypass it.
The authentication, entitlement, and execution boundary are unchanged.

`linkageVerifier.verifyAndConsume({ request, requestHash, policyId,
evaluationTimestamp })` is a synchronous, trusted server-side integration
contract. It must authenticate evidence against independently provisioned
producer and observer identities, verify the event payload and its binding to
the authorized request, and atomically consume unique evidence and event IDs
in durable replay storage before returning. It must return `missing`, `replay`,
`conflict`, or `verified` as `status`. A `verified` result includes exactly one
`events` entry and `authorityValidAtEvent: true`, established from trusted
historical authority and policy evidence, not a requester assertion.

An event has nonempty `evidenceId`, `eventId`, `producerId`, `observerId`, and
`payloadHash`; `requestId`, `correlationId`, `actor`, `action`, `operation`,
`targetResource`, `requestHash`, and `policyId` must match the Rust-authorized
request. `occurredAt` is a nonnegative integer timestamp in seconds no later
than evaluation; `status` must be `occurred`. These comparisons supplement,
not replace, verification and replay prevention by the trusted adapter.

No production verifier or historical authority store is implemented or wired.
The test verifier is synthetic and in-memory, not an external observer. Current
revocation is always denied by Rust; the evaluator cannot determine whether a
past event was authorized before a subsequent revocation. A current allow
without linkage now becomes inconclusive, including for legacy callers. This
is a deliberate fail-closed change, not a claim of production readiness.

Linkage describes a past event and must not be used to authorize a new action.
The Rust execution boundary independently revalidates current authority at
execution time; these post-event results do not replace that enforcement.
