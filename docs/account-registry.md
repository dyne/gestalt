# Host account registry

Implementation scope: private metadata storage, 2026-12-24. The manager's
`src/cli/accounts/registry.ts` is a host-internal component. It does not expose a
management endpoint, launch accounts, enroll credentials, or advertise managed
capabilities. Those consumers must enforce the
[trust contract](./account-management-trust.md) and
[versioned binding](./account-binding-v1.md) independently.

`openPrivateAccountRegistry` requires an absolute private directory with an
existing safe parent and trusted inventories of workspace roots and shared
homes. Pass those inventories from host state, never a request. Opening the
registry explicitly configures private metadata; it is not legacy inspection.
The directory may neither overlap a workspace nor a shared home. Linux uses
opened directory descriptors through `/proc/self/fd`, no-follow component
lookups, owner checks, a 0700 store and 0600 single-link files. Unsafe existing
modes are rejected without silently repairing them. Other platforms return
`REGISTRY_PLATFORM_UNSUPPORTED` until native adapters are verified.

Metadata contains only opaque installation/account/principal references, kind,
display label, generation, account epoch floor, lifecycle status, defaults and a revision.
The trusted host must supply a display label and opaque principal reference,
never a provider credential or response. The strict field allowlist rejects
credential-bearing additional fields before persistence. Registering metadata
does not verify a provider principal and cannot grant credential use. New rows
require reauthentication. A host-only lifecycle mirror updates status/counters
from protected authority; readers must still validate that authority before use.
There is no credential input or read method.

Account IDs use OS-backed UUIDs and survive rename/default changes. Principal
references are unique within each credential kind among non-forgotten rows.
Labels are unique among those rows after NFKC normalization, trimming and
lowercase conversion. Forgotten rows preserve their original labels without
reserving them for future independent enrollment. Each
kind has an explicit nullable default; creation never silently selects it.
Updates preserve counters and fail at safe-integer exhaustion. Snapshots are
detached values and cannot mutate stored state.

Host enrollment can prepare a fresh opaque reference without writing metadata,
reserve its identity in protected authority, then publish the initial metadata.
A crash before reservation therefore leaves no metadata uniqueness claim. A
protected initial reservation can be identified and resumed after restart;
metadata alone never proves that such a reservation existed.

All readers and writers use an exclusive lock with a two-second bounded wait.
Writers reload inside the lock, validate the entire snapshot, write a private
temporary file, sync it, atomically rename it, then sync the directory. A
separate durable configuration marker binds the installation ID. Missing or
invalid state fails closed. No backup, history or credential export is written.
Temporary files contain metadata only and are never promoted on recovery.
Creation syncs the parent directory before writing the configuration marker.
Closing stops admission immediately, drains admitted operations through their
lock cleanup, and only then closes the directory descriptor. Repeated close
calls share the same completion; later operations return `REGISTRY_CLOSED`.

A killed writer leaves a lock and may leave a pending file. The manager never
steals locks based on age or PID and returns `REGISTRY_BUSY`. A trusted operator
must prove the writer stopped before recovering the lock; automated recovery
and credential lifecycle transactions belong to the subsequent recovery slice.
A failure after rename can mean the update occurred: reload after resolving
the underlying failure, rather than assuming rollback. These files alone do
not provide a protected anti-rollback floor. Loss of both marker and metadata,
or replacement by stale copies, requires the vault recovery fence before any
managed operation can be admitted.

## Vault evaluation and disabled admission

`src/cli/accounts/vault.ts` provides a host-internal readiness boundary for
credential lifecycle composition. A trusted host backend observes service
state, expected broker identity, pinned principal, protected slot and enforced
broker-only/per-principal isolation. Each status/require call probes the backend
again: a ready result does not survive a subsequent lock. Missing, locked,
failed, malformed or unproven observations deny access. Wrong principals and
shared slots also deny; contradictory slot reuse fences both principals.

Only trusted host composition can inject the backend and expected broker
identity. Never deserialize either from a request, repository configuration or
model arguments. The strict request accepts only an opaque principal reference;
proofs, backend selection and credential fields are rejected before probing.
Native/backend error text is discarded at this boundary. Sanitized status
returns no slot; `requireReady` returns slot metadata only to host code. Neither
result is runtime authority: a future broker must still enforce all five trust
protections and recheck dispatch, caller and lifecycle generation.

The production default adapter is deliberately unproven and performs no native
secret reads. Tests inject synthetic verified backend observations, including a
positive two-principal path; that proves readiness behavior, not native vault
isolation. No ambient token, service installation or plaintext fallback is used.
Metadata/default existence cannot imply vault availability. Construct a new
adapter/readiness instance when the broker or isolation configuration changes.

| Candidate | Evaluation | Admission |
| --- | --- | --- |
| Linux Secret Service | The specification does not mandate application access control; an unlocked user service cannot establish broker-only access | Denied; native broker, D-Bus/process isolation and lock tests remain open |
| macOS Keychain | Native application access policy and process restrictions must be verified for the actual broker | Denied; no authorized native target available |
| Windows Credential Manager | `CredRead` reads the credential set associated with the current token's logon session; a distinct slot name does not isolate applications | Denied; no authorized native target available |

Directory permissions and slot names do not isolate arbitrary same-user code.
Linux metadata tests prove storage mechanics, not confidentiality against such
code. No managed native platform is enabled by this component. The separate
[host lifecycle coordinator](./account-lifecycle.md) implements replacement,
leases, revocation and reconciliation against a protected backend contract;
its synthetic tests do not establish native vault/floor protection.

Native metadata checks use temporary homes and synthetic identifiers:

```sh
node --test tests/account-registry.test.mjs tests/account-vault.test.mjs
```

The test temporary directory must have trusted ancestry. A container namespace
mapping `/tmp` to an untrusted owner is intentionally rejected; select an
authorized owner-only temporary parent without relaxing the registry checks.
Tests cover competing native processes, interruption before atomic rename,
symlink/directory substitution, hardlinks, modes, corruption, missing state,
strict fields, defaults, uniqueness, counter exhaustion, parent-sync ordering
and draining close. These tests run in shard 2 with other trusted-ancestry
cases; shard 1 keeps its existing temporary environment. Test-only workers hold
a bounded interruption gate and are killed/awaited during cleanup.

Primary sources rechecked 2026-12-24:

- [Secret Service scope](https://specifications.freedesktop.org/secret-service/latest/ch10.html).
- [Apple Keychain data protection](https://support.apple.com/guide/security/keychain-data-protection-secb0694df1a/web).
- [Windows CredRead](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw).
