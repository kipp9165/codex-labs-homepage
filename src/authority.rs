use std::collections::BTreeMap;

use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Authority {
    pub actor: String,
    pub authorized: bool,
    pub revoked: bool,
    #[serde(default)]
    pub authority_id: String,
    #[serde(default)]
    pub trusted_source: String,
    #[serde(default)]
    pub permitted_actions: Vec<String>,
    #[serde(default)]
    pub permitted_operations: Vec<String>,
    #[serde(default)]
    pub permitted_resources: Vec<String>,
    #[serde(default)]
    pub constraints: BTreeMap<String, String>,
    #[serde(default)]
    pub expires_at: Option<i64>,
}

impl Authority {
    pub fn is_valid(&self) -> bool {
        self.authorized && !self.revoked
    }
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionRequest {
    pub request_id: String,
    pub correlation_id: String,
    pub actor: String,
    pub action: String,
    pub target_resource: String,
    pub operation: String,
    pub execution_context: BTreeMap<String, String>,
    pub authorization_reference: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct PolicyState {
    pub policy_id: String,
    pub version: String,
    pub enabled: bool,
    pub required_context: BTreeMap<String, String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "UPPERCASE")]
pub enum DecisionStatus {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct GovernanceDecision {
    pub decision: DecisionStatus,
    pub reason: String,
    pub policy_id: String,
    pub authorization_reference: String,
    pub evaluation_timestamp: i64,
    pub request_correlation_id: String,
    pub request_id: String,
    pub request_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AuditRecord {
    pub decision: GovernanceDecision,
    pub record_hash: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionOutcome {
    pub request_id: String,
    pub executed: bool,
    pub reason: String,
    pub side_effect_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ExecutionEffect {
    pub request_id: String,
    pub action: String,
    pub operation: String,
    pub target_resource: String,
    pub context_hash: String,
}

#[derive(Debug, Clone)]
pub struct AuthorizationPermit {
    request_hash: String,
}

#[derive(Debug, Clone, Default)]
pub struct AuthorityRegistry {
    authorities: BTreeMap<String, Authority>,
}

impl AuthorityRegistry {
    pub fn grant(&mut self, authority: Authority) {
        self.authorities
            .insert(authority.authority_id.clone(), authority);
    }

    pub fn revoke(&mut self, authority_id: &str) -> bool {
        match self.authorities.get_mut(authority_id) {
            Some(authority) => {
                authority.revoked = true;
                true
            }
            None => false,
        }
    }

    fn get(&self, authority_id: &str) -> Option<&Authority> {
        self.authorities.get(authority_id)
    }
}

#[derive(Debug, Clone)]
pub struct ExecutionBoundary {
    pub registry: AuthorityRegistry,
    pub policy: PolicyState,
    pub audit_records: Vec<AuditRecord>,
    pub outcomes: Vec<ExecutionOutcome>,
    pub effects: Vec<ExecutionEffect>,
}

impl ExecutionBoundary {
    pub fn new(policy: PolicyState) -> Self {
        Self {
            registry: AuthorityRegistry::default(),
            policy,
            audit_records: Vec::new(),
            outcomes: Vec::new(),
            effects: Vec::new(),
        }
    }

    pub fn grant(&mut self, authority: Authority) {
        self.registry.grant(authority);
    }

    pub fn revoke(&mut self, authority_id: &str) -> bool {
        self.registry.revoke(authority_id)
    }

    pub fn authorize(
        &mut self,
        request: &ExecutionRequest,
        evaluation_timestamp: i64,
    ) -> (GovernanceDecision, Option<AuthorizationPermit>) {
        let decision =
            evaluate_request(request, &self.registry, &self.policy, evaluation_timestamp);
        self.record_decision(decision.clone());
        let permit = if decision.decision == DecisionStatus::Allow {
            Some(AuthorizationPermit {
                request_hash: decision.request_hash.clone(),
            })
        } else {
            None
        };
        (decision, permit)
    }

    pub fn execute(
        &mut self,
        request: &ExecutionRequest,
        permit: Option<&AuthorizationPermit>,
        evaluation_timestamp: i64,
    ) -> ExecutionOutcome {
        let revalidation =
            evaluate_request(request, &self.registry, &self.policy, evaluation_timestamp);
        self.record_decision(revalidation.clone());

        let final_decision = if revalidation.decision == DecisionStatus::Deny {
            revalidation.clone()
        } else if let Some(permit) = permit {
            if permit.request_hash == revalidation.request_hash {
                revalidation.clone()
            } else {
                self.deny_decision(
                    request,
                    evaluation_timestamp,
                    "REQUEST_CHANGED_AFTER_AUTHORIZATION",
                )
            }
        } else {
            self.deny_decision(request, evaluation_timestamp, "AUTHORIZATION_REQUIRED")
        };

        if final_decision.decision == DecisionStatus::Deny {
            if final_decision.reason != revalidation.reason
                || revalidation.decision != DecisionStatus::Deny
            {
                self.record_decision(final_decision.clone());
            }
            let outcome = ExecutionOutcome {
                request_id: request.request_id.clone(),
                executed: false,
                reason: final_decision.reason,
                side_effect_count: self.effects.len(),
            };
            self.outcomes.push(outcome.clone());
            return outcome;
        }

        let context_hash = hash_json(&request.execution_context);
        self.effects.push(ExecutionEffect {
            request_id: request.request_id.clone(),
            action: request.action.clone(),
            operation: request.operation.clone(),
            target_resource: request.target_resource.clone(),
            context_hash,
        });
        let outcome = ExecutionOutcome {
            request_id: request.request_id.clone(),
            executed: true,
            reason: "EXECUTED".to_string(),
            side_effect_count: self.effects.len(),
        };
        self.outcomes.push(outcome.clone());
        outcome
    }

    fn deny_decision(
        &self,
        request: &ExecutionRequest,
        evaluation_timestamp: i64,
        reason: &str,
    ) -> GovernanceDecision {
        GovernanceDecision {
            decision: DecisionStatus::Deny,
            reason: reason.to_string(),
            policy_id: self.policy.policy_id.clone(),
            authorization_reference: request.authorization_reference.clone(),
            evaluation_timestamp,
            request_correlation_id: request.correlation_id.clone(),
            request_id: request.request_id.clone(),
            request_hash: hash_json(&json!({
                "request": request,
                "policy": &self.policy,
            })),
        }
    }

    fn record_decision(&mut self, decision: GovernanceDecision) {
        let record_hash = hash_json(&decision);
        self.audit_records.push(AuditRecord {
            decision,
            record_hash,
        });
    }
}

pub fn evaluate_request(
    request: &ExecutionRequest,
    registry: &AuthorityRegistry,
    policy: &PolicyState,
    evaluation_timestamp: i64,
) -> GovernanceDecision {
    let authority = registry.get(&request.authorization_reference);
    let request_hash = binding_hash(request, authority, policy);
    let mut reason = None;

    if request.request_id.trim().is_empty()
        || request.correlation_id.trim().is_empty()
        || request.actor.trim().is_empty()
        || request.action.trim().is_empty()
        || request.target_resource.trim().is_empty()
        || request.operation.trim().is_empty()
        || request.authorization_reference.trim().is_empty()
    {
        reason = Some("INVALID_REQUEST");
    } else if !policy.enabled
        || policy.policy_id.trim().is_empty()
        || policy.version.trim().is_empty()
    {
        reason = Some("POLICY_UNAVAILABLE");
    } else if let Some(authority) = authority {
        if authority.revoked {
            reason = Some("AUTHORITY_REVOKED");
        } else if !authority.authorized {
            reason = Some("AUTHORITY_NOT_GRANTED");
        } else if authority.authority_id.trim().is_empty()
            || authority.trusted_source.trim().is_empty()
            || authority.actor.trim().is_empty()
            || authority.permitted_actions.is_empty()
            || authority.permitted_operations.is_empty()
            || authority.permitted_resources.is_empty()
        {
            reason = Some("AUTHORITY_MALFORMED");
        } else if authority
            .expires_at
            .is_some_and(|expires_at| evaluation_timestamp >= expires_at)
        {
            reason = Some("AUTHORITY_EXPIRED");
        } else if authority.actor != request.actor {
            reason = Some("ACTOR_NOT_AUTHORIZED");
        } else if !authority
            .permitted_actions
            .iter()
            .any(|a| a == &request.action)
        {
            reason = Some("ACTION_NOT_AUTHORIZED");
        } else if !authority
            .permitted_operations
            .iter()
            .any(|operation| operation == &request.operation)
        {
            reason = Some("OPERATION_NOT_AUTHORIZED");
        } else if !authority
            .permitted_resources
            .iter()
            .any(|resource| resource == &request.target_resource)
        {
            reason = Some("RESOURCE_NOT_AUTHORIZED");
        } else if !context_matches(&request.execution_context, &policy.required_context)
            || !context_matches(&request.execution_context, &authority.constraints)
        {
            reason = Some("EXECUTION_CONTEXT_NOT_AUTHORIZED");
        }
    } else {
        reason = Some("AUTHORITY_UNAVAILABLE");
    }

    GovernanceDecision {
        decision: if reason.is_none() {
            DecisionStatus::Allow
        } else {
            DecisionStatus::Deny
        },
        reason: reason.unwrap_or("AUTHORIZED").to_string(),
        policy_id: policy.policy_id.clone(),
        authorization_reference: request.authorization_reference.clone(),
        evaluation_timestamp,
        request_correlation_id: request.correlation_id.clone(),
        request_id: request.request_id.clone(),
        request_hash,
    }
}

fn context_matches(actual: &BTreeMap<String, String>, required: &BTreeMap<String, String>) -> bool {
    required
        .iter()
        .all(|(key, value)| actual.get(key) == Some(value))
}

fn binding_hash(
    request: &ExecutionRequest,
    authority: Option<&Authority>,
    policy: &PolicyState,
) -> String {
    hash_json(&json!({
        "request": request,
        "authority": authority,
        "policy": policy,
    }))
}

fn hash_json<T: Serialize>(value: &T) -> String {
    let bytes = serde_json::to_vec(value).expect("serializing governance records cannot fail");
    hex::encode(Sha256::digest(bytes))
}
