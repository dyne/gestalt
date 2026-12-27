# Codex runtime account boundary

The manager's `src/cli/accounts/runtime.ts` supplies runtime binding decisions
over the real private account registry and L2 protected lifecycle. Both native
CLI handlers and the app-server handler enter this boundary. The runtime
composition factory accepts a private trusted host adapter; stock entrypoints
have no admitted native adapter and cannot launch a selected managed account.

An explicit `--account ACCOUNT_REF` is a selection, never authority. A trusted
host derives workspace/session identity and any resume/fork source association.
New creation resolves the explicit selection or a single registry default
snapshot; reservation persists the first binding before preparation. Subsequent
calls reuse that binding. Resume/fork needs the original association and cannot
select another principal. A fork reserves a distinct session record with the
same account. Changed account generation or epoch floor stops old bindings.

`createRuntimeBindingStore` implements immutable reservation, strict records
and permanent revoked-session fences over a narrow atomic protected storage
port. The port must be durable, linearizable and outside metadata rollback;
missing storage never means an empty installation. The local fixture primitive
is an in-memory transaction and establishes neither durability nor native
protection. The record's account epoch floor is distinct from its per-session
epoch and scope revision. This host-internal record is not a public protocol
envelope; any future versioned endpoint must project the documented binding
snapshot and independently authenticate its caller.

An explicit trusted-host renewal can replace a stale grant after verifying the
current same-principal L2 lease. It preserves account, principal, workspace,
session and scope, advances session epoch and credential generation, and retains
all used binding references. It is not automatic failover or replay. Native
preparation must retain the original session's history when resuming after
quiescence; it must not copy history into another account. Host composition
shares one lifecycle coordinator with the management adapter so logout and
refresh abort the runtime's live leases immediately.

## Preparation and dispatch

Admission is a native host responsibility and runs before preparation and again
before runtime dispatch. Its proof must cover filesystem, process, vault, IPC
and tool protections, actual profile/build, installation fence, principal,
credential slot and current protected generations. A successful constructor or
fixture boolean cannot grant native use. Runtime host operations are private
composition inputs, not JSON arguments, environment-selected backends or model
tools.

The manager supplies a bounded settings snapshot containing only approved
model/reasoning/personality/search values and the supported workspace-write,
never-approval profile. It rejects credential fields and arbitrary configuration
objects. The native preparer must materialize it in the new private home,
provide approved immutable skills/binaries through their existing owners and
leave global Codex settings untouched. It must not copy login material,
transplant history, symlink an entire home or invent an unproven auth mode.

HOME, CODEX_HOME, XDG config/data/cache/state/runtime and temporary paths must be
explicit, absolute and canonicalizable, outside the selected workspace and
original shared homes. Active mutable paths cannot overlap another admitted
process's paths, including A/A use. This manager process check is supplementary:
the native backend must enforce the same rule across manager processes and
prove actual filesystem isolation. Directory names and modes alone are
insufficient.

The managed environment starts from the trusted preparer's environment, not
the caller's. Only terminal/locale and public Git author/committer fields are
carried from the caller. Ambient tokens, Node startup hooks, account override
variables and caller PATH/home/cache overrides are excluded. The native host
must vet its own environment, executable paths, descriptors, IPC access and
logging. Existing Git signing configuration remains independently owned.

The trusted preparer selects an absolute executable separately from the caller.
The manager canonicalizes and pins it for discovery and final execution;
app-server's transport-supplied native prefix must match it. Caller PATH cannot
select another binary. Public CLI transport removes one leading separator;
owned/internal CLI arguments are already canonical. A second separator is
literal. The managed parser consumes known option values before classifying
commands, recognizes nested exec resume/fork, and never classifies words after
the native prompt separator as commands. Unknown managed options fail closed.
Managed CLI app-server selection must begin with the canonical `app-server`
command so every admitted form enters the proxy.

Raw config/profile, sandbox/approval, added-directory, remote-provider and
feature override flags are refused in managed mode. Login/logout/plugin/MCP
administration stays on the private management adapter. App-server thread/turn
operations are checked against the pinned host association; generic account
methods and private account notifications are fenced from runtime clients.
Launch, discovery and the app-server use the same selected environment. Managed
CLI discovery requires an available safe effective native policy; immediately
before each final launch or retry it queries the exact generated config flags
again. Missing policy, extra writable roots and unsupported permission profiles
stop dispatch. Legacy discovery retains its existing behavior.

Managed app-server clients have a fixed method/field allowlist. Config mutations,
arbitrary command execution and unrelated methods are rejected before forwarding.
Thread/turn policy overrides must match the supported profile. The proxy also
checks the actual native effective policy before creating/resuming/forking a
thread or starting a turn; missing or broad policy stops the process. Safe
config reads project only checked public fields. Source and destination bindings
are revalidated after preparation, around delayed policy work, at native command
dispatch and before forwarding runtime responses. Expired history results are
discarded rather than delivered. Every managed notification and correlated
thread/turn reply also requires an affirmative trusted-host output association.
Read/resume reply IDs must equal their requested thread; new/fork IDs require
protected host association with the destination binding. Fork replies must use a
new ID and any returned fork source must match the request. Unvalidated native
lineage/alias IDs are withheld from the managed public view. Nested foreign thread
references, unbound history, unknown methods and malformed envelopes stop the
proxy. Association and live binding are rechecked inside the serialized output
write after waits. Native error bodies and process stderr never pass through the
managed proxy: it supplies fixed bounded diagnostics; legacy forwarding remains
unchanged. Managed config reads track only admitted pending calls, not rejected
IDs in the legacy approval-read set.

An L2 account lease surrounds dispatch and discards results after invalidation.
Its abort source reaches actual CLI/app-server command ownership, stopping
running children on logout. The lease is released in a finally block. Unknown
descendant ownership retains private-home claims and tells the native preparer
to retain material; it cannot be advertised as successful cleanup.

## Legacy and maintenance

The stock Bash launcher and Node entry reject explicit managed selections and
reserved ambient account variables. They also honor the deny-only
`GESTALT_HOME/account-management/configured` fence before legacy launch,
app-server, installation or update work. A marker, symlink marker or unreadable
state denies use. The marker contains no credential and cannot enable managed
mode. It must survive account removal, logout and downgrade.

The trusted installation owner must publish and durably protect this fence
before enabling managed enrollment, and must prove that every installed entry
honors it. Absence of the marker alone is not protected proof of an
unconfigured installation; native managed admission remains disabled until
protected inspection, provisioning and rollback/downgrade fences are supplied.
The host adapter's unconfigured inspection is separate from launch failure:
there is no managed-error fallback to legacy.

Stock managed maintenance is refused because no admitted native updater exists.
Legacy Codex update retains its original private-prefix and launcher behavior.
No running installation, credentials or provider settings were changed.

## Evidence and open gates

`tests/codex-account-runtime.test.mjs` uses real Linux registry I/O, production
L2 authority/lifecycle/binding decisions and synthetic native primitives. Real
Node child processes demonstrate overlapping A/B and A/A environment/home
partitioning, effective process IDs, settings snapshots and logout termination.
These are synthetic Codex substitutes, not authenticated Codex processes.

An actual same-user child can read an owner-only synthetic broker marker outside
an enforced sandbox. The corresponding admission test refuses launch. This
negative observation confirms that home separation cannot close the native
secrecy gate. App-server protocol fixtures prove policy forwarding decisions;
the real Bash and Node default entrypoints prove denial, not admitted managed
launch. Generated launcher, setup/update and existing runtime suites are checked
separately.

Admitted synthetic engines also run through the actual normal CLI and app-server
handlers using real native process ownership. Tests inspect final executable,
argv, identity, homes/settings and unchanged original config, and hold native
config/history replies while revoking source/destination grants. An available
real bwrap namespace independently demonstrates affirmative sibling and broker
marker read denial, own-home read, protected-config write denial and workspace
write. That experiment is component evidence; it does not prove the actual
Codex credential store, native IPC, all tool paths or installed profiles.

Native protected vault/storage, broker/process/IPC confinement, installed
credential-store key derivation, real Codex CLI/app-server authentication parity,
native macOS/Windows and live enrollment remain open gates. No managed native
capability is advertised or enabled by these tests.

Primary [Codex CLI reference](https://developers.openai.com/codex/cli/reference/)
was revalidated 2026-12-24 for config, profile, sandbox, remote and feature
override behavior. Runtime capability/protection checks still belong to the
actual installed build.


## Managed relay compatibility

The bounded managed protocol accepts approved thread config for skills, agent
config files, reasoning effort, generated instructions and local MCP descriptors,
and preserves full dynamic tool descriptors and schemas. These are structural
checks, never authority: sensitive requests, scoped actions, tool calls/results,
path-bearing results and session-level service events require the private host's
`authorizeProtocol` port. It must compare against trusted immutable policy,
workspace/skill/agent paths, complete tool schemas and permissions, catalog and
action consent. Caller JSON, opaque IDs and successful validation cannot grant it.
Missing authorization fails closed. Native admission remains independently closed.

The relay's text turn elements, effort and user-message correlation, steering,
scoped history/pagination, titles, unsubscribe, goal and background-terminal
operations are supported with bounded fields. Thread lists filter unauthorized
rows, then require disclosure authorization for the entire filtered view and
paths. Model efforts survive metadata projection; skill errors expose fixed
messages and an explicit errors array. Config layers are never returned raw.

Bidirectional dynamic-tool and user-input calls have separate bounded ID maps,
trusted thread/turn/action checks at delivery and response, and replay rejection.
Only approved result shapes pass; raw error prose is replaced. Secret-input forms
and unbound server requests are unsupported. Session-scoped MCP startup events
need host authority for the exact trusted process; error text is bounded and
unverified child exit/signal telemetry is withheld. Settings and tool streaming
notifications retain trusted association checks after waits.

Unsupported RPC extensions, arbitrary config/permissions/env, external schema
references, nontext turn inputs, unrecognized tool result forms and unbound
server requests fail closed. These limits need explicit reviewed capability work;
there is no fallback to ambient native mode or weaker sandbox policy.


Managed server requests become response-eligible only after host authorization
and acknowledged publication. Responses pin the exact active request object and
phase, recheck after authorization waits and at the native write, and are rejected
if the native request resolved meanwhile. Resolution/closure clears pending
payloads; bounded tombstones keep only opaque thread ID and lifecycle state,
never arguments, questions or results. Native ID reuse and response replay fail
closed. Already-dispatched asynchronous stream writes cannot be retracted; an
invalid or closing scope never gains response eligibility from their completion.
