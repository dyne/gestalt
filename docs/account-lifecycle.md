# Host account lifecycle and recovery

Source components: `src/cli/accounts/lifecycle.ts` and `authority.ts`, 2026-12-24. This is host-only
orchestration over the [private registry](./account-registry.md) and a trusted
vault backend. It is not a management endpoint, credential input form, runtime
binding grant, installed service or enabled native capability. Native Linux
vault isolation/protected floors and native macOS/Windows remain open gates.

## Protected authority and atomic activation

`createProtectedAccountVault` implements `LifecycleVaultBackend` and extends the readiness backend with protected control
records and monotonic floors. Native implementations must keep them outside
readable workspaces/shared homes and outside the rollback domain of metadata
backups. Controls include opaque account/principal/installation references,
credential slot/namespace references, counters, lifecycle state, operation ID,
session-close work, pending slot cleanup and provider outcome. They contain no
raw credentials. Credentials remain exclusively inside the admitted backend.

The manager authority durably compares-and-swaps **control and floor together**, using
the protected floor revision as the expected revision. It must reject lower
counters, reused IDs and clearing a tombstone. The floor also retains unresolved
provider operation/slot references; another action cannot overwrite them. Only
a matching durable confirmed or positively undispatched receipt clears that protected pending-work record.
A readable file, user-scoped
keychain namespace, mutable caller boolean or successful fixture is insufficient
proof of this property. The reusable manager implementation receives narrow trusted atomic storage,
native credential/verification operations and broker-owned staging-owner
attestations. No native OS storage/credential adapter is supplied or admitted
by this slice. Host composition must verify the five trust protections before
supplying these primitives; the default native readiness remains unproven.

The backend also owns permanent retired-reference and missing-slot ledgers,
outside the rollback domain of credential blobs. Retiring a lost identity must
prevent old control/floor blobs from reviving it. Absence of either ledger is
unavailable authority, never an empty fresh installation. These properties
require native proof just like the atomic floor store.

`inspectAuthority` atomically inspects the contemporary control and floor and,
if either is verified absent, retires the identity before returning. This is
used by recovery and lease/use checks, not only explicit enrollment. Restoring
an old control or floor cannot undo retirement. The check and retirement share
the backend's protected lock/transaction: a concurrently completed reservation
is preserved rather than retired using an earlier negative read. Locked or
failed reads throw and cannot be treated as verified absence. Authority
enumeration must include floor-only identities so a missing control is detected.

The coordinator validates both protected records before use. Registry status is
a mirror, never authority. Active use requires exact counters, the same pinned
principal/kind, current protected floor, open service and verified credential
slot. Backend credential verification receives the expected staging operation
or current account/generation/epoch. The backend must enforce that context at
credential dispatch before provider use; manager checks alone cannot close a
cross-process check/use race.

The internal `sessionEpoch` is an account-wide minimum authorization epoch. It
does not replace the versioned binding's per-session epoch, workspace, caller,
child ownership, operation scope or consent. Those consumers must pin and
validate their own associations and honor this floor. Host leases in this
component cannot be serialized into reusable runtime authority.

Enrollment prepares a fresh opaque reference without publishing metadata, then
reserves protected identity/floors in signed-out state, publishes metadata and
stages credentials. Failed first CAS leaves no metadata uniqueness claim.
After a crash or uncertain acknowledgement, only a positively identified initial
protected reservation can resume that same reference. Failed sign-in can retry
against that reservation. A metadata-only orphan cannot invent a reservation:
explicit enrollment recovery permanently retires its old reference and allocates
a fresh ID. Old floors are never recreated, and no session/history is rebound.
The protected backend serializes initial principal uniqueness across writers.

Replacement stages in the protected backend,
verifies the actual principal/namespace, rechecks readiness, then atomically
activates a new control/floor. Generation and epoch advance beyond the maximum
of metadata, control and protected floor. Label/default changes preserve them.
Counter exhaustion requires explicit recovery; counters never wrap or reset.

The protected CAS is the commit point. Failures before activation preserve the
old valid binding. A lost acknowledgement triggers an operation-ID read: a
matching durable decision is committed, a verified unchanged record is a
failure, and unavailable/conflicting evidence is `OUTCOME_UNKNOWN`. No blind
replacement replay follows. Possibly active slots are never deleted to disguise
an uncertain result. Credential staging ownership is explicitly abandoned on
failure; only the backend can prove orphan status.

The manager persists a staging reservation before calling native credential
creation. It binds the opaque slot to the account, operation and broker owner;
only verified staged work owned by a currently live coordinator can activate.
Owner liveness comes from a trusted host attestation, never timestamps, PID
inference or caller proofs. Unknown owners retain their material. A positive
closed-owner proof or explicit owner abandonment permits cleanup. Deletion
rechecks contemporary protected references atomically and persists a deletion
claim that prevents later activation before erasing the native credential.
Stale orphan enumerations cannot delete activated work, and recovery by another
coordinator cannot erase a held live staging operation. Host owner references
are unique and a closed owner must never resume or become live again.

The protected storage callback is linearizable, durable and aborts writes on
callback failure. It covers immutable identities, controls/floors, retirement,
slot-loss fences, staging and provider receipts in the same rollback-protected
domain. Native verification inside that transaction must observe the specified
opaque slot without reentering the storage transaction. Atomic state contains
no credential bytes. Fresh-state construction is explicit for a known new
installation; missing ledgers never trigger initialization. These are native
adapter prerequisites, not assurance inferred from constructor success.

## Revocation and durable work

Forget, logout and provider revocation are distinct host operations:

| Action | Local effect | Provider meaning |
| --- | --- | --- |
| Forget | Permanent protected tombstone, unusable metadata, cleared matching default | No assertion of remote revocation |
| Logout | Signed-out local state with advanced generation/epoch | Local sessions invalidated; no remote revocation claim |
| Revoke | Local authority invalidated before provider action | Separately recorded confirmed, pending, unknown or not-dispatched outcome |

The manager records prepared provider work before dispatch and atomically
claims it before the native mutation. Recovery may atomically cancel prepared
work as not-dispatched; a later sender then cannot dispatch it. Once admitted,
only receipt probes reconcile the outcome, and no mutation is replayed. A held
sender retains its material even if a probe cannot yet observe a receipt.
Dispatch ownership is recorded separately from the receipt. A confirmed probe
can reconcile after a crash, while material remains pinned until the native
sender returns or the trusted broker positively proves that owner stopped.
Unknown owner liveness retains material even with a confirmed receipt.

A stale/absent credential identity cannot support a provider revocation claim.
An absent or stale token produces `not-dispatched`, which never claims remote
confirmation and permits fresh authentication or local forgetting. Provider errors are never forwarded. Restart uses a read-only outcome probe;
it never repeats an uncertain mutation. This cannot recall a token already
exposed outside the trusted backend. Future management adapters must establish
explicit operator authority and consent before invoking these host operations.

After the protected decision, existing host leases are invalidated immediately,
in-flight callbacks are aborted, and late results are discarded. New dispatch
rechecks readiness, protected authority and slot context. Session invalidation
and closure are supplied by trusted host composition; closure failure leaves a
durable `closePending` flag and denies fresh leases. Runtime integrations must
register all affected processes, children and queued work with that adapter.
Local closure runs before any further vault read or provider request; a held
provider cannot postpone it. An ambiguous revocation CAS also aborts/closes
local work conservatively without deleting a potentially active slot or starting
a provider mutation.

The coordinator then mirrors metadata, closes sessions and deletes retired
slots. Pending close/cleanup work survives restart. Reconciliation makes at
most three cleanup attempts per account and three global orphan attempts per
call; failures remain durable for later retry. The backend must exclude active
slots, cleanup references and live staging owners from orphan enumeration.
Age and path spelling do not establish abandonment. A committed operation whose
metadata mirror or maintenance fails returns reconciliation pending; it does
not falsely report rollback. Provider-dependent slot material is retained while
revocation is pending or unknown, including during concurrent recovery. A
confirmed or positively undispatched outcome allows that cleanup. Replacement, logout, forget and another
revocation return `REQUEST_CONFLICT` until the prior outcome is reconciled;
they cannot erase the outcome or release its material. The protected pending
record also prevents stale control restoration from bypassing this rule.
Backend dispatch must pin any material already used by an in-flight provider
operation. If the remaining revision space cannot durably record a provider
outcome, local revocation stays pending and the provider mutation is not sent.

## Restart and loss

Recovery enumerates protected authority and existing registry rows, retries
durable closure/cleanup, verifies active slots, then publishes an active metadata
mirror. It can reconstruct a missing tombstone row from protected authority.
Restoring stale metadata cannot lower a protected floor, reuse a forgotten
reference, select a new account for an old session or reenable legacy mode.

Verified active-slot loss is a durable event, not a transient negative read.
The backend must fence that slot permanently before reporting it missing, even
if the subsequent account CAS fails. The coordinator advances protected
generation/epoch, records reauthentication-required state, invalidates leases
and closes sessions. Detection on lease creation/use has the same effect as
restart recovery. Restoring credential bytes, metadata or stale control cannot
make an old generation usable. Recovery stays pending until newly staged,
verified authentication of the pinned principal succeeds, advancing counters
again. Explicit fresh authentication can repair a non-tombstoned stale control
against its retained higher floor. It cannot reset or bypass a missing floor.

Temporary locking, transport errors and provider failures cannot be labeled
verified slot loss. They deny use without changing a valid generation. Cached
credentials are never used for recovery. Missing/corrupt per-account floors
deny reuse; verified missing control/floor permanently retires the reference
even if its old blobs later return. With intact retirement authority, explicit
enrollment reauthenticates under a fresh opaque ID without inventing old floors.
Corrupt non-missing authority remains unavailable for repair, not presumed lost.
Loss of the retirement/loss ledgers themselves needs
explicit installation recovery with preserved old-reference fences; it never
defaults to an empty store. Native installation recovery remains an open gate.

A killed filesystem writer can leave the registry's exclusive lock. Its
existing trusted-operator recovery rule still applies; this coordinator never
steals a lock on a PID/age assumption. A failure at that boundary remains
unavailable until the stopped writer and store are safely reconciled.

## Evidence boundary

`tests/account-lifecycle.test.mjs` runs real Linux registry I/O, a killed host
coordinator and restart, with `tests/fixtures/account-management/lifecycle-vault.mjs`
as **synthetic** storage and native credential primitives beneath the actual
manager authority implementation. Its atomic native file stores synthetic
slots/control/floors; it is not a secure vault or native anti-rollback proof.
Tests inject stage, verification, commit, acknowledgement, mirror, session-close,
cleanup and provider failures; kill before metadata publication and after
activation; race replacement against forget; restore slots/stale state across
two coordinators; lose floors/ledgers; and revoke queued/in-flight operations,
including a held provider and ambiguous CAS.
Additional cases cover control/floor restoration across coordinators, atomic
conditional retirement, transient read errors and mutations competing with
unresolved provider work. These tests run
in the trusted-ancestry second shard. No real credentials/providers are used.
