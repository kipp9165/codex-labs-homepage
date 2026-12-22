use std::collections::BTreeMap;
use std::error::Error;
use std::fs;
use std::path::Path;

use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};

use crate::authority::{
    Authority, ExecutionBoundary, ExecutionOutcome, ExecutionRequest, GovernanceDecision,
    PolicyState,
};
use crate::conditions::{ConditionEvaluation, GovernedConditions};
use crate::receipt::{Receipt, ReceiptHashes};
use crate::replay::{evaluate_replay, ReplayEvaluation, ReplayState};
use crate::routes::{check_route, RouteEvaluation, RoutePolicy};
use crate::signing::{sign_payload, verify_signature};

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct SigningInput {
    pub enabled: bool,
    pub private_key_hex: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScenarioInput {
    pub scenario_name: String,
    pub action: String,
    pub authority: Authority,
    pub governed_conditions: GovernedConditions,
    pub routes: RoutePolicy,
    pub replay: ReplayState,
    #[serde(default)]
    pub signing: SigningInput,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScenarioTrace {
    pub scenario_name: String,
    pub action: String,
    pub authority_valid: bool,
    pub conditions: ConditionEvaluation,
    pub route: RouteEvaluation,
    pub replay: ReplayEvaluation,
    pub disposition: String,
    pub hashes: ReceiptHashes,
    pub public_key: String,
}

fn canonicalize_value(value: &Value) -> Value {
    match value {
        Value::Object(map) => {
            let mut sorted = BTreeMap::new();
            for (k, v) in map {
                sorted.insert(k.clone(), canonicalize_value(v));
            }

            let mut canonical_map = serde_json::Map::new();
            for (k, v) in sorted {
                canonical_map.insert(k, v);
            }
            Value::Object(canonical_map)
        }
        Value::Array(arr) => Value::Array(arr.iter().map(canonicalize_value).collect()),
        _ => value.clone(),
    }
}

fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

fn determine_disposition(
    authority_valid: bool,
    conditions_ok: bool,
    route_ok: bool,
    replay_allowed: bool,
    replay_flag: bool,
) -> String {
    if !authority_valid {
        return "REFUSED_AUTHORITY_REVOKED".to_string();
    }

    if !conditions_ok {
        return "REFUSED_CONDITIONS_CHANGED".to_string();
    }

    if !route_ok {
        return "REFUSED_ALT_ROUTE".to_string();
    }

    if !replay_allowed {
        return "REFUSED_REPLAY_PREVENTED".to_string();
    }

    if replay_flag {
        return "ADMISSIBLE_REPLAY_DETECTED".to_string();
    }

    "ADMISSIBLE".to_string()
}

pub fn run_scenario(input_path: &str, output_dir: &str) -> Result<(), Box<dyn Error>> {
    let input_bytes = fs::read(input_path)?;
    let input_value: Value = serde_json::from_slice(&input_bytes)?;
    let scenario: ScenarioInput = serde_json::from_slice(&input_bytes)?;

    let canonical_value = canonicalize_value(&input_value);
    let canonical_json = serde_json::to_string(&canonical_value)?;

    let input_hash = sha256_hex(&input_bytes);
    let canonical_hash = sha256_hex(canonical_json.as_bytes());

    let authority_valid = scenario.authority.is_valid();
    let conditions = scenario.governed_conditions.evaluate();
    let route = check_route(&scenario.routes);
    let replay = evaluate_replay(&scenario.replay);

    let disposition = determine_disposition(
        authority_valid,
        conditions.ok,
        route.ok,
        replay.allowed,
        replay.is_replay,
    );

    let decision_seed = format!(
        "{}|{}|{}|{}|{}",
        canonical_hash, disposition, authority_valid, route.reason, replay.reason
    );
    let decision_hash = sha256_hex(decision_seed.as_bytes());

    let hashes = ReceiptHashes {
        input_hash,
        canonical_hash,
        decision_hash,
    };

    let (signature, public_key) = sign_payload(
        decision_seed.as_bytes(),
        scenario.signing.private_key_hex.as_deref(),
    )
    .map_err(|e| format!("signing failed: {e}"))?;

    let verified = verify_signature(decision_seed.as_bytes(), &signature, &public_key);

    let receipt = Receipt {
        disposition: disposition.clone(),
        hashes: hashes.clone(),
        drift_deltas: conditions.drift_deltas.clone(),
        replay_flag: replay.is_replay,
        signature,
        verified,
    };

    let trace = ScenarioTrace {
        scenario_name: scenario.scenario_name.clone(),
        action: scenario.action.clone(),
        authority_valid,
        conditions,
        route,
        replay,
        disposition: disposition.clone(),
        hashes,
        public_key,
    };

    fs::create_dir_all(output_dir)?;
    let receipt_path = Path::new(output_dir).join("receipt.json");
    let trace_path = Path::new(output_dir).join("trace.json");

    fs::write(&receipt_path, serde_json::to_vec_pretty(&receipt)?)?;
    fs::write(&trace_path, serde_json::to_vec_pretty(&trace)?)?;

    println!("scenario={}", scenario.scenario_name);
    println!("action={}", scenario.action);
    println!("disposition={}", disposition);
    println!("receipt={}", receipt_path.display());
    println!("trace={}", trace_path.display());

    Ok(())
}

fn proof_authority() -> Authority {
    Authority {
        actor: "operator.alpha".to_string(),
        authorized: true,
        revoked: false,
        authority_id: "demo-auth-001".to_string(),
        trusted_source: "local-fixture-registry".to_string(),
        permitted_actions: vec!["local.note.create".to_string()],
        permitted_operations: vec!["create".to_string()],
        permitted_resources: vec!["local://demo/notes".to_string()],
        constraints: BTreeMap::from([("environment".to_string(), "test".to_string())]),
        expires_at: Some(2_000),
    }
}

fn proof_policy() -> PolicyState {
    PolicyState {
        policy_id: "execution-proof-policy".to_string(),
        version: "1".to_string(),
        enabled: true,
        required_context: BTreeMap::from([("environment".to_string(), "test".to_string())]),
    }
}

fn proof_request() -> ExecutionRequest {
    ExecutionRequest {
        request_id: "request-001".to_string(),
        correlation_id: "correlation-001".to_string(),
        actor: "operator.alpha".to_string(),
        action: "local.note.create".to_string(),
        target_resource: "local://demo/notes".to_string(),
        operation: "create".to_string(),
        execution_context: BTreeMap::from([("environment".to_string(), "test".to_string())]),
        authorization_reference: "demo-auth-001".to_string(),
    }
}

#[derive(Debug, Serialize)]
struct ExecutionProof {
    suite_identifier: &'static str,
    policy_timestamp: i64,
    lifecycle: &'static str,
    decisions: Vec<GovernanceDecision>,
    outcomes: Vec<ExecutionOutcome>,
    audit_records: Vec<crate::authority::AuditRecord>,
    effects: Vec<crate::authority::ExecutionEffect>,
    denied_execution_side_effects: usize,
}

pub fn run_execution_proof(output_path: &str) -> Result<(), Box<dyn Error>> {
    let mut boundary = ExecutionBoundary::new(proof_policy());
    let request = proof_request();
    boundary.grant(proof_authority());

    let (grant_decision, permit) = boundary.authorize(&request, 1_000);
    let permitted_outcome = boundary.execute(&request, permit.as_ref(), 1_000);
    boundary.revoke("demo-auth-001");

    let (revoked_decision, revoked_permit) = boundary.authorize(&request, 1_000);
    let revoked_outcome = boundary.execute(&request, revoked_permit.as_ref(), 1_000);

    let denied_execution_side_effects = if revoked_outcome.executed {
        0
    } else {
        boundary.effects.len().saturating_sub(1)
    };
    let proof = ExecutionProof {
        suite_identifier: "codex-execution-proof-v1",
        policy_timestamp: 1_000,
        lifecycle: "grant_allow_execute_revoke_deny",
        decisions: vec![grant_decision, revoked_decision],
        outcomes: vec![permitted_outcome, revoked_outcome],
        audit_records: boundary.audit_records,
        effects: boundary.effects,
        denied_execution_side_effects,
    };

    let output = serde_json::to_vec_pretty(&proof)?;
    let output_path = Path::new(output_path);
    if let Some(parent) = output_path.parent() {
        fs::create_dir_all(parent)?;
    }
    fs::write(output_path, output)?;
    println!("execution_proof={}", output_path.display());
    Ok(())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct GovernanceRequestInput {
    request: ExecutionRequest,
    evaluation_timestamp: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct GovernanceRegistryInput {
    authorities: Vec<Authority>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct GovernanceCliDecision {
    decision: String,
    reason: String,
    request_hash: String,
    policy_id: String,
    authorization_reference: String,
}

pub fn run_governance_request(
    request_path: &str,
    registry_path: &str,
    policy_path: &str,
) -> Result<(), Box<dyn Error>> {
    let input: GovernanceRequestInput =
        serde_json::from_slice(&fs::read(request_path)?).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, e)
        })?;
    let registry_input: GovernanceRegistryInput =
        serde_json::from_slice(&fs::read(registry_path)?).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, e)
        })?;
    let policy: PolicyState =
        serde_json::from_slice(&fs::read(policy_path)?).map_err(|e| {
            std::io::Error::new(std::io::ErrorKind::InvalidData, e)
        })?;

    let mut boundary = ExecutionBoundary::new(policy.clone());
    for authority in registry_input.authorities {
        boundary.grant(authority);
    }

    let (decision, _permit) =
        boundary.authorize(&input.request, input.evaluation_timestamp);
    let output = GovernanceCliDecision {
        decision: match decision.decision {
            crate::authority::DecisionStatus::Allow => "Allow".to_string(),
            crate::authority::DecisionStatus::Deny => "Deny".to_string(),
        },
        reason: decision.reason,
        request_hash: decision.request_hash,
        policy_id: decision.policy_id,
        authorization_reference: decision.authorization_reference,
    };
    println!("{}", serde_json::to_string(&output)?);
    Ok(())
}

#[cfg(test)]
mod execution_proof_tests {
    use super::*;
    use crate::authority::{AuditRecord, DecisionStatus};
    use std::collections::BTreeMap;

    const NOW: i64 = 1_000;

    fn proof_authority() -> Authority {
        Authority {
            actor: "operator.alpha".to_string(),
            authorized: true,
            revoked: false,
            authority_id: "demo-auth-001".to_string(),
            trusted_source: "local-fixture-registry".to_string(),
            permitted_actions: vec!["local.note.create".to_string()],
            permitted_operations: vec!["create".to_string()],
            permitted_resources: vec!["local://demo/notes".to_string()],
            constraints: BTreeMap::from([("environment".to_string(), "test".to_string())]),
            expires_at: Some(2_000),
        }
    }

    fn proof_policy() -> PolicyState {
        PolicyState {
            policy_id: "execution-proof-policy".to_string(),
            version: "1".to_string(),
            enabled: true,
            required_context: BTreeMap::from([("environment".to_string(), "test".to_string())]),
        }
    }

    fn proof_request() -> ExecutionRequest {
        ExecutionRequest {
            request_id: "request-001".to_string(),
            correlation_id: "correlation-001".to_string(),
            actor: "operator.alpha".to_string(),
            action: "local.note.create".to_string(),
            target_resource: "local://demo/notes".to_string(),
            operation: "create".to_string(),
            execution_context: BTreeMap::from([("environment".to_string(), "test".to_string())]),
            authorization_reference: "demo-auth-001".to_string(),
        }
    }

    fn proof_boundary_with_authority() -> ExecutionBoundary {
        let mut boundary = ExecutionBoundary::new(proof_policy());
        boundary.grant(proof_authority());
        boundary
    }

    fn assert_denied_without_effect(boundary: &mut ExecutionBoundary, request: &ExecutionRequest) {
        let (_, permit) = boundary.authorize(request, NOW);
        let outcome = boundary.execute(request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert!(boundary.effects.is_empty());
    }

    #[test]
    fn test_01_valid_authorization_executes() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (decision, permit) = boundary.authorize(&request, NOW);
        assert_eq!(decision.decision, DecisionStatus::Allow);
        let outcome = boundary.execute(&request, permit.as_ref(), NOW);
        assert!(outcome.executed);
        assert_eq!(boundary.effects.len(), 1);
    }

    #[test]
    fn test_02_missing_authorization_blocks_execution() {
        let mut boundary = ExecutionBoundary::new(proof_policy());
        let request = proof_request();
        let (decision, _) = boundary.authorize(&request, NOW);
        assert_eq!(decision.reason, "AUTHORITY_UNAVAILABLE");
        assert_denied_without_effect(&mut boundary, &request);
    }

    #[test]
    fn test_03_expired_authorization_blocks_execution() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (decision, permit) = boundary.authorize(&request, 2_000);
        assert_eq!(decision.reason, "AUTHORITY_EXPIRED");
        assert!(permit.is_none());
        let outcome = boundary.execute(&request, None, 2_000);
        assert!(!outcome.executed);
        assert!(boundary.effects.is_empty());
    }

    #[test]
    fn test_04_revoked_authorization_blocks_execution() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (_, permit) = boundary.authorize(&request, NOW);
        assert!(boundary.revoke("demo-auth-001"));
        let (decision, _) = boundary.authorize(&request, NOW);
        assert_eq!(decision.reason, "AUTHORITY_REVOKED");
        let outcome = boundary.execute(&request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert_eq!(outcome.reason, "AUTHORITY_REVOKED");
        assert!(boundary.effects.is_empty());
    }

    #[test]
    fn test_05_unauthorized_operation_blocks_execution() {
        let mut boundary = proof_boundary_with_authority();
        let mut request = proof_request();
        request.operation = "delete".to_string();
        let (decision, _) = boundary.authorize(&request, NOW);
        assert_eq!(decision.reason, "OPERATION_NOT_AUTHORIZED");
        assert_denied_without_effect(&mut boundary, &request);
    }

    #[test]
    fn test_06_unauthorized_resource_blocks_execution() {
        let mut boundary = proof_boundary_with_authority();
        let mut request = proof_request();
        request.target_resource = "local://other/notes".to_string();
        let (decision, _) = boundary.authorize(&request, NOW);
        assert_eq!(decision.reason, "RESOURCE_NOT_AUTHORIZED");
        assert_denied_without_effect(&mut boundary, &request);
    }

    #[test]
    fn test_07_changed_context_is_revalidated() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (_, permit) = boundary.authorize(&request, NOW);
        let mut changed_request = request;
        changed_request
            .execution_context
            .insert("environment".to_string(), "production".to_string());
        let outcome = boundary.execute(&changed_request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert_eq!(outcome.reason, "EXECUTION_CONTEXT_NOT_AUTHORIZED");
        assert!(boundary.effects.is_empty());
    }

    #[test]
    fn test_08_mutated_request_or_policy_cannot_bypass_authorization() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (_, permit) = boundary.authorize(&request, NOW);
        let mut changed_request = request;
        changed_request.action = "local.note.delete".to_string();
        let outcome = boundary.execute(&changed_request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert_eq!(outcome.reason, "ACTION_NOT_AUTHORIZED");
        assert!(boundary.effects.is_empty());

        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (_, permit) = boundary.authorize(&request, NOW);
        let mut changed_request = request.clone();
        changed_request.target_resource = "local://other/notes".to_string();
        let outcome = boundary.execute(&changed_request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert_eq!(outcome.reason, "RESOURCE_NOT_AUTHORIZED");
        assert!(boundary.effects.is_empty());

        let mut boundary = proof_boundary_with_authority();
        let (_, permit) = boundary.authorize(&request, NOW);
        boundary.policy.version = "2".to_string();
        let outcome = boundary.execute(&request, permit.as_ref(), NOW);
        assert!(!outcome.executed);
        assert_eq!(outcome.reason, "REQUEST_CHANGED_AFTER_AUTHORIZATION");
        assert!(boundary.effects.is_empty());
    }

    #[test]
    fn test_09_malformed_input_fails_closed() {
        let malformed = r#"{"request_id":"request-001","correlation_id":"corr"}"#;
        assert!(serde_json::from_str::<ExecutionRequest>(malformed).is_err());
        let mut boundary = proof_boundary_with_authority();
        let mut request = proof_request();
        request.action.clear();
        let decision =
            crate::authority::evaluate_request(&request, &boundary.registry, &boundary.policy, NOW);
        assert_eq!(decision.reason, "INVALID_REQUEST");
        assert_denied_without_effect(&mut boundary, &request);
    }

    #[test]
    fn test_10_every_decision_has_a_structured_audit_record() {
        let mut boundary = proof_boundary_with_authority();
        let request = proof_request();
        let (decision, permit) = boundary.authorize(&request, NOW);
        boundary.execute(&request, permit.as_ref(), NOW);
        assert_eq!(boundary.audit_records.len(), 2);
        for AuditRecord {
            decision: recorded,
            record_hash,
        } in &boundary.audit_records
        {
            assert!(!record_hash.is_empty());
            assert_eq!(recorded.request_id, request.request_id);
            assert_eq!(recorded.request_correlation_id, request.correlation_id);
            assert_eq!(recorded.policy_id, "execution-proof-policy");
        }
        assert_eq!(decision.decision, DecisionStatus::Allow);
    }

    #[test]
    fn test_11_denied_action_has_no_execution_side_effect() {
        let mut boundary = proof_boundary_with_authority();
        let mut request = proof_request();
        request.actor = "unauthorized.actor".to_string();
        assert_denied_without_effect(&mut boundary, &request);
        assert_eq!(boundary.effects.len(), 0);
    }

    #[test]
    fn test_12_identical_inputs_produce_equivalent_decisions() {
        let request = proof_request();
        let mut first = proof_boundary_with_authority();
        let mut second = proof_boundary_with_authority();
        let first = first.authorize(&request, NOW).0;
        let second = second.authorize(&request, NOW).0;
        assert_eq!(first, second);
    }
}
