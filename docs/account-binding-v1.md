# Private account-host protocol, version 1

Status: design and executable requirements fixtures, 2026-12-24. This document
defines the published language owned by the manager (M) and consumed by Mobile
(R). Agents (G) conveys instructions and receives no management authority.
[The trust contract](./account-management-trust.md) governs every method. No
credential storage, native admission or production endpoint is implemented here.
All native managed modes remain disabled until their isolation gates pass.

## Transport and negotiation

Use a private host channel authenticated to the installation and caller, with
OS-enforced peer/process and endpoint access restrictions. A pathname, same-user
UID, localhost listener or supplied caller ID alone is insufficient. Verify the
five trust protections before enabling it. M derives caller identity, role,
workspace/session association and physical child/turn ownership from trusted
channel and current host state. These facts are never accepted from JSON fields.
Do not expose the channel or reusable authority to repository processes, tools,
browser JavaScript or connectors. Bound message sizes, deadlines and concurrency;
reject a message before recording it if its schema or disclosure policy fails.

R sends a credential-free hello before requesting any managed operation:

```json
{"api":"account-host","versions":[1],"requiredCapabilities":["binding-v1"],"optionalCapabilities":["github-scoped-v1"]}
```

M returns the highest mutually supported integer version, the intersection of
optional capabilities and all supported required capabilities. Version 1 has
`binding-v1` as its baseline. `codex-runtime-v1`, `github-scoped-v1`, and
`account-management-v1` are independent additional capabilities. M advertises
only implemented, currently admitted capabilities; fixture support is not native
admission. A capability describes behavior, not a credential or permission.
Per-request authorization remains mandatory. Missing required capability is
`CAPABILITY_UNSUPPORTED`; no common version is `VERSION_UNSUPPORTED`.

An old manager with no hello method yields `MANAGED_UNSUPPORTED`, never a silent
fallback. Negotiate the actual host interface independently of installed Codex
versions; retain runtime capability probing and existing Codex compatibility.
Unknown optional capabilities are ignored. Unknown required capabilities are
rejected. Version arrays must be nonempty unique positive safe integers;
capability arrays must contain unique bounded strings. Malformed hello fields
are `REQUEST_INVALID`. No credentials or filesystem paths belong in hello.

Negotiation is bound to the authenticated connection and installation runtime
instance. Reconnect/restart, capability loss or changed host identity invalidates
it. An operation cannot claim extra capabilities in its own payload. V1 accepts
only documented fields and rejects unknown envelope, method and authority
fields. New incompatible fields require a new version; new optional behavior
uses separately negotiated capabilities and strict method-specific schemas.

## Management and runtime separation

Every post-hello message has exactly `version`, `api`, `requestId`, `method`,
and `params`. `version` must equal the negotiated version. `requestId` is a
bounded opaque correlation/idempotency identifier, not authority. `api` is
`management` or `runtime`; the authenticated channel role must match it.
V1 limits a serialized message to 64 KiB of UTF-8. References/request IDs contain
1–128 ASCII letters, digits, underscores or hyphens; counters are positive safe
integers (at most 9007199254740991). Each version/capability list has at most 64
unique entries; capability names have 1–64 lowercase letters/digits/hyphens and
begin with a letter. Display labels have 1–128 Unicode characters and no control
characters. Method-specific objects reject additional properties.
Management methods cannot be reached through runtime tools or forwarded model
arguments. Secret input is a separate trusted host enrollment adapter or the
dedicated transient HTTPS form described in the trust contract, never a generic
RPC `params` property. Authentication URLs/codes remain confined to that trusted
enrollment flow; runtime clients see only sanitized pending/success/failure.

| API | Capability and methods | Authority and returned data |
| --- | --- | --- |
| Management | `account-management-v1`: `account.list`, `account.beginAuth`, `account.rename`, `account.setDefault`, `account.replace`, `account.forget`, `account.logout`, `account.revoke` | Trusted host operator or authenticated R management adapter, with recent verification/consent where required. Bounded display metadata/status only; never credentials. List/status does not grant use |
| Runtime binding | `binding-v1`: `binding.create`, `binding.validate` | Authenticated R session controller or M CLI entry point creates once from authorized selection; validate does not change it. M stores authoritative grant and returns a sanitized binding snapshot |
| Codex runtime | `codex-runtime-v1`: `runtime.launch`, `runtime.resume`, `runtime.fork`, `runtime.catalog`, `runtime.allowance`, `runtime.reset` | Pinned account/session/child and current isolation proof. Catalog, model, skill, allowance and reset readers use the same binding as launch |
| GitHub runtime | `github-scoped-v1`: `github.invoke`, `git.transfer` | Fixed allowlisted operations with actor, resource owner, exact repository and immutable target validated by M. No arbitrary URL, gh argv, shell, credential-helper or debug method |

M owns operation names, immutable target mapping and credential authorization.
R owns user confirmation and current session/child admission, and conveys that
through the authenticated adapter. Neither can manufacture the other's grant.
G never grants access. Local `gestalt_git_commit` retains its existing signing
and author semantics independently of network authorization.

## Binding snapshot and authoritative records

V1 returns this shape to a trusted runtime adapter; examples are synthetic:

```json
{"bindingRef":"binding-synthetic-a","accountRef":"account-synthetic-a","principalRef":"principal-synthetic-a","workspaceRef":"workspace-synthetic-a","sessionRef":"session-synthetic-a","sessionEpoch":3,"credentialGeneration":5,"scopeRevision":2}
```

Every field is required. References are opaque, bounded nonempty strings with
no path, email or provider secret embedded. Production references use vetted OS
randomness with sufficient entropy; fixture labels are not production IDs. Never
reuse a deleted reference. Renaming/default changes preserve account identity.
An unpredictable ID still grants no authority: compare the entire snapshot with
M's authoritative record and current authenticated caller context on every use.
Also compare the pinned `accountRef` with the current registry row: matching
principal and generation do not make a different account record interchangeable.
Do not accept caller-supplied principal verification or resolve an unknown handle
by label, path, email, default or provider response supplied by the caller.

| Field | Owner and validation |
| --- | --- |
| `bindingRef` | M grant lookup scoped to installation, authenticated caller and permitted operation/resource. Not a bearer token; copying it to another caller fails |
| `accountRef` | M immutable account registry entry; credential kind must match operation. No label-to-authority resolution |
| `principalRef` | M record derived from provider-verified issuer/host, subject and provider workspace, or GitHub actor ID. Verify live principal before launch and after refresh; a client assertion is insufficient |
| `workspaceRef` | M record for canonical workspace identity and verified repository subset, mapped from R's durable workspace association. Revalidate path ancestry, replacement and current remote host/owner/repository IDs. A path spelling or Git author is insufficient |
| `sessionRef` | M association with R's durable session or M CLI session and authenticated controller; descendants are admitted only through the current owning session |
| `sessionEpoch` | M-issued positive safe integer advanced on ownership replacement, revocation/stop or recovery that invalidates old runtime authority. R requests lifecycle changes through trusted admission and persists the resulting epoch before dispatch |
| `credentialGeneration` | M-issued positive safe integer advanced on successful refresh/replacement/reauthentication or credential invalidation. Reuse requires the same verified principal. Labels/default changes do not advance it |
| `scopeRevision` | M-issued positive safe integer advanced whenever repository/operation grants or consent change. Narrowing and broadening both invalidate old authority |

M is authoritative for epochs/generations/revisions. R stores the snapshot before
launch and mirrors changes; a failed write or uncertain acknowledgement pauses
dispatch until the two records reconcile. No cross-process transaction is
assumed. Neither consumer can reset a counter or silently mint a fresh session
to evade revocation. Never wrap counters; exhaustion requires explicit recovery
with fresh opaque references and preserved tombstones. Provider failure or
unavailable vault leaves identity unknown and denies use.

Runtime requests echo the snapshot and specify a typed operation/resource:

```json
{"version":1,"api":"runtime","requestId":"request-synthetic-1","method":"github.invoke","params":{"binding":{"bindingRef":"binding-synthetic-a","accountRef":"account-synthetic-a","principalRef":"principal-synthetic-a","workspaceRef":"workspace-synthetic-a","sessionRef":"session-synthetic-a","sessionEpoch":3,"credentialGeneration":5,"scopeRevision":2},"operation":"github.issue.read","resource":{"repositoryRef":"repository-synthetic-a","targetRef":"issue-synthetic-42"}}}
```

M compares method, operation and resource with its grant. For example,
`github.issue.read` cannot become a comment/write, another repository or another
issue. Operation-specific target schemas resolve immutable provider IDs, ref/OID
preconditions and approved destinations; no arbitrary URLs or filesystem paths
are accepted. Writes additionally require current operation-specific consent
from trusted host state and an explicitly authorized request. Consent is bound to
the authenticated caller, binding, requestId, session epoch, credential generation,
scope revision, exact operation, repository and immutable target. A global approval
boolean or approval of a different eligible target cannot satisfy it. Token scope
alone does not authorize a write. Provider rules may still deny it.

Check the negotiated envelope/schema and role, grant/caller/installation
association, live session/child ownership and epoch, current generation,
workspace/repository identity, scope revision and operation/target/consent.
All isolation gates and protected vault availability must pass before any
credential use, including a provider principal probe. Only the trusted adapter
verifies the current provider principal against the pinned record; a cached
verification must be current for that generation. Recheck authority at dispatch
after queueing. Raw credentials never return to R/tools.

## Selection, pinning and legacy behavior

`binding.create` accepts an optional `selection` containing exactly one
`accountRef`. Omission means resolve the eligible installation default once at
creation. A present null, empty string, array, object without accountRef, unknown
field, wrong type or malformed reference is `SELECTION_INVALID`; it is never
treated as omission. A well-formed but unknown, removed, unauthorized or wrong-kind
account is `ACCOUNT_UNAVAILABLE`. A configured installation without an eligible
default returns `ACCOUNT_REQUIRED`. Resolve selection and persist the account,
principal and session association atomically with respect to default changes.

Resume/fork/reopen uses only the durable snapshot and current manager checks.
Do not re-resolve a default. Fork stays on its original principal; cross-account
history transplantation is forbidden. Old unbound session rows remain explicitly
legacy; do not assign today's default during migration. A legacy row cannot
run after managed enablement through an unbound older consumer. Pause it and
give explicit compatibility guidance, preserving its history and login material.

Legacy dispatch is allowed only when trusted installation inspection confirms
managed configuration/registry has never been enabled (or an explicitly restored
unconfigured installation has been verified), the request omits selection and
does not require managed behavior, and the session is new legacy or persistently legacy.
Unknown/unavailable registry state is not unconfigured. Removing the last account
preserves a managed-state tombstone; it never re-enables legacy. Managed session
or stored managed marker always prevents downgrade, including when a request
omits selection or a manager/relay loses the private API. Do not retry failed
managed calls through an old launcher, global gh, connector or ambient login.

| Manager / relay | Unconfigured legacy request | Explicit selection or persisted managed session |
| --- | --- | --- |
| Old / old | Existing legacy behavior | Unsupported; never forward managed fields to old runtime |
| Old / new | Legacy only after trusted unconfigured inspection | `MANAGED_UNSUPPORTED`; pause, no fallback |
| New / old | Legacy while genuinely unconfigured | After enablement M rejects unbound managed access; upgrade relay |
| New / new | Legacy only under the predicate above | Negotiate v1 and required capabilities, validate binding and current authorization |
| Any mixed versions with no common protocol/capability | Legacy predicate is independent, never an error fallback | Reject unsupported managed operation; optional unrelated capability absence need not disable supported operations |

This is the host protocol's compatibility policy, not a Codex version pin.
Downgrade/rollback must retain managed markers or otherwise fence unsafe old
binaries before execution. If an old binary cannot honor the fence, it is
unsupported for that installation; do not launch it with readable managed state.

## Revocation, recovery and replay

Successful reauthentication/replacement is staged and verified against the pinned
principal before atomic activation. Increment generation, invalidate old grants
and cached/in-flight reads, and issue fresh grants only through the pinned trusted
association. A failed replacement leaves the prior valid binding intact. A
different provider principal requires explicit independent enrollment/session;
never mutate the meaning of an existing account reference.

Forget, sign-out and provider revocation are distinct operations. Forget removes
local usability and retains tombstones; logout invalidates local sessions;
provider revocation may require external user action and must report unknown or
pending status honestly. On local revocation advance generations/epochs, invalidate
grants, stop queued children/wakes, close processes and clean orphan vault items
with bounded retries. Do not promise recall of a provider token already exposed.
Restoring stale metadata cannot resurrect handles or lower the revocation fence.
Revocation validates both protected floors before writing and advances beyond
the greater of each current counter and its protected floor. Missing/invalid
floors fail closed; exhausted floors require explicit recovery rather than reset.
Vault loss requires reauthentication; no automatic recovery from cached secrets.

Partition process reuse, model/skill/usage caches, in-flight work and diagnostics
by installation, account, verified principal, workspace/session, epoch and
generation as relevant; never mix sensitive reads between bindings. Discard late
results from invalidated contexts. Maintain existing Manual Off, attention,
single-writer and model policy during recovery. No account failover or credit
rotation follows from this protocol.

Idempotency is scoped to authenticated caller, binding, epoch, generation,
operation and immutable target. A reused requestId with different input is
`REQUEST_CONFLICT`. A repeated write with the same input returns its recorded
outcome; an unknown/in-flight outcome requires reconciliation before retry.
Never replay a write under a new principal, session or generation. Cancellation
after dispatch cannot certify no remote effect. Report `OUTCOME_UNKNOWN` and
require a trusted read/reconciliation path; do not silently issue a second write.

## Bounded errors

Return only `{code, recovery, retryable}` plus the validated requestId. Do not
echo rejected payloads, secrets, provider bodies, local paths or token hints.
Unknown/forged/foreign handles return the same `BINDING_INVALID`; authenticated
management status may separately show records the operator is entitled to see.
`retryable` means retrying after the named prerequisite changes, never automatic
failover or blind remote-write replay.

`recovery` is one of `correct-request`, `upgrade`, `revalidate`, `manage-account`,
`reauthenticate`, `review-scope`, `wait-for-vault`, `supported-profile`, or
`reconcile-operation`. `VAULT_UNAVAILABLE` alone sets `retryable: true` after
vault availability changes. All other codes set false. Unknown internal or
provider error codes become `REQUEST_INVALID`; never serialize their text.

| Code | `recovery` | Required action |
| --- | --- | --- |
| `REQUEST_INVALID`, `SELECTION_INVALID`, `REQUEST_CONFLICT` | `correct-request` | Correct request; no fallback |
| `VERSION_UNSUPPORTED`, `CAPABILITY_UNSUPPORTED`, `MANAGED_UNSUPPORTED` | `upgrade` | Upgrade compatible consumer/manager or wait; retain pin |
| `DOWNGRADE_DENIED`, `BINDING_INVALID`, `CALLER_DENIED`, `SESSION_STALE` | `revalidate` | Pause and revalidate trusted association; never choose a default |
| `ACCOUNT_REQUIRED`, `ACCOUNT_UNAVAILABLE` | `manage-account` | Authorized management recovery; existing session stays pinned |
| `CREDENTIAL_STALE`, `PRINCIPAL_MISMATCH`, `REVOKED` | `reauthenticate` | Revalidate same principal or explicitly create an independent session when policy permits |
| `WORKSPACE_CHANGED`, `SCOPE_CHANGED`, `OPERATION_DENIED` | `review-scope` | Revalidate identity, scope and fresh consent |
| `VAULT_UNAVAILABLE` | `wait-for-vault` | Restore protected vault; no plaintext fallback |
| `ISOLATION_UNPROVEN` | `supported-profile` | Use a proven profile; no unrestricted fallback |
| `OUTCOME_UNKNOWN` | `reconcile-operation` | Reconcile provider outcome before retry |
| `STATE_EXHAUSTED` | `revalidate` | Explicit administrative recovery; never wrap a counter |

Fixtures in `tests/fixtures/account-management/binding-v1.json` and the test-only
`binding-model.mjs` exercise negotiation, strict messages, selection, authorization,
pinning, revocation and representative write reconciliation. They model required
decisions, not a running registry, endpoint or native secret boundary. Run
`node --test tests/account-management-binding.test.mjs` alongside the trust tests.
