import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";

export function evaluateWithRustExecutionProof({
  executionRequest,
  registryPath,
  policyPath,
  evaluationTimestamp,
  binaryPath,
  cwd = process.cwd(),
} = {}) {
  if (!executionRequest || !registryPath || !policyPath) {
    return {
      decision: "INCONCLUSIVE",
      reason: "MISSING_GOVERNANCE_EVIDENCE",
      evidence: false,
    };
  }

  const tempDirectory = mkdtempSync(path.join(tmpdir(), "codex-governance-"));
  const requestPath = path.join(tempDirectory, "request.json");

  try {
    writeFileSync(requestPath, JSON.stringify({
      request: executionRequest,
      evaluationTimestamp: Number.isFinite(evaluationTimestamp)
        ? evaluationTimestamp
        : Math.floor(Date.now() / 1000),
    }));

    const command = binaryPath
      ? [binaryPath]
      : ["cargo", "run", "--quiet", "--"];
    const args = binaryPath
      ? ["governance-request", requestPath, registryPath, policyPath]
      : ["governance-request", requestPath, registryPath, policyPath];

    const result = binaryPath
      ? spawnSync(command[0], args, {
          cwd,
          encoding: "utf8",
          timeout: 30_000,
        })
      : spawnSync(command[0], command.slice(1).concat(args), {
          cwd,
          encoding: "utf8",
          timeout: 30_000,
        });

    if (result.error || result.status !== 0) {
      return {
        decision: "INCONCLUSIVE",
        reason: "GOVERNANCE_INTERFACE_UNAVAILABLE",
        evidence: false,
      };
    }

    const parsed = JSON.parse(result.stdout);
    if (typeof parsed?.decision !== "string" || typeof parsed?.reason !== "string") {
      return {
        decision: "INCONCLUSIVE",
        reason: "INVALID_GOVERNANCE_RECORD",
        evidence: false,
      };
    }

    return {
      decision: parsed.decision,
      reason: parsed.reason,
      evidence: true,
      requestHash: parsed.requestHash || "",
      policyId: parsed.policyId || "",
      authorizationReference: parsed.authorizationReference || "",
    };
  } catch (_error) {
    return {
      decision: "INCONCLUSIVE",
      reason: "GOVERNANCE_INTERFACE_ERROR",
      evidence: false,
    };
  } finally {
    rmSync(tempDirectory, { recursive: true, force: true });
  }
}
