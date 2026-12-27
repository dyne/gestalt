# Host Codex account management

`src/cli/accounts/codex.ts` composes the manager's real private registry,
protected account authority and lifecycle coordinator. Its host-only methods
add a ChatGPT account, authenticate the same principal again, refresh, rename,
choose or clear the default, forget locally, sign out locally, list metadata,
and read sanitized status. Forget and logout retain the distinct
[L2 lifecycle semantics](./account-lifecycle.md); neither claims provider
revocation. Defaults and labels never change an existing principal.

This slice supplies orchestration and narrow native ports. It supplies no
admitted OS credential implementation, public endpoint, runtime tool, installed
service or account launch entrypoint. A manager with no injected provider
refuses authentication with `ISOLATION_UNPROVEN`. All native managed modes
remain disabled. Existing legacy launch behavior is unaffected. CLI/app-server
home selection and runtime binding are separate work.

## Trusted host composition

Construct the manager only inside the private management host. Its `authorize`
callback derives the operator and consent from the authenticated channel and
current host state for each method; an account reference is never authority.
Recheck authorization before credential activation. Native `assertAdmitted`
must freshly verify filesystem, process, vault, IPC and tool restrictions for
the actual provider helpers. Never deserialize either callback, the provider,
vault primitives or assurance from repository settings or management payloads.
An unavailable provider or protection fails closed before sign-in begins.

The host provider owns the ChatGPT ceremony, sensitive URL/login ID, OAuth
callback validation, cancellation and credential material. `begin` receives a
fresh opaque attempt reference, random nonce, fixed target account (null for
a new enrollment), pinned principal when known, mode and deadline. It must bind
that entire context to its private callback receiver and independently verify
the provider issuer, subject and workspace, mapping them to the host's opaque
principal reference. Email, callback arguments or `account/read` display fields
cannot verify that identity. A new enrollment is an unpublished attempt until
the verified principal permits L2 to reserve a fresh account reference.
Existing-account contexts also pin credential generation and session epoch.
Native refresh requests must compare these with protected authority at their
actual credential dispatch, including after any native queue or I/O wait.

`complete` returns only the exact attempt/nonce/account tuple, verified opaque
principal and expiration instant. Unknown fields, wrong tuples, changed
principals and expired login fail before publication. Authentication URLs,
codes, emails, tokens and raw provider exceptions never return from this
manager. The provider must not record them in the first place; output
sanitization cannot repair a transport which already logged a secret.

`HostCodexLogin.activate` establishes a scoped native candidate binding while
the manager invokes L2 enrollment or replacement. The paired
`NativeAccountCredentials.create` imports only that verified candidate into
the operation's newly reserved protected slot and verifies its principal;
it must never copy credentials into an active slot or ambient Codex home.
L2 owns durable reservation, slot verification, protected CAS, generation/epoch
advancement and session closure. The manager ignores the adapter's return
value, permits one lifecycle dispatch, prevents saved callbacks from activating
later, and drains dispatched work even if an adapter omits its callback await.
Only the resulting L2 outcome escapes. A successful decision followed by an
adapter failure reports `OUTCOME_UNKNOWN` for reconciliation.

The default login deadline is five minutes (host configurable from one
millisecond through ten minutes). Pending abort, timeout or failure closes the
private login scope; a late begin is closed when it arrives and cannot activate.
Native `close` must stop its receiver, discard pending credentials and cancel
its login without logging a provider body. Each native method needs its own
bounded I/O and cleanup; ignored aborts cannot imply that a provider operation
stopped. After activation dispatch the manager finishes the durable lifecycle
decision rather than asserting rollback on UI cancellation.
The manager rechecks candidate expiry, deadline and caller cancellation after
authorization/admission/registry waits and inside the actual activation callback.
An adapter which delays invoking that callback cannot extend the login deadline.

Refresh preparation and completion serialize per installation/principal across
manager adapters in the one host process. Activation also serializes by that
principal and rejects stale captured generations before L2 use. Native helper
processes must additionally enforce refresh/import serialization in their
protected transaction; this process queue is not an OS lock. No refresh or
credential dispatch is admitted without that native proof. Refresh uses staged
replacement and advances L2 generation/epoch, invalidating prior leases. It
never selects another account, replays a thread or consumes reset credit.
Refresh requires a protected active lease before provider preparation and after
each queue wait. Signed-out and reauthentication-required records cannot refresh;
they require explicit authentication. The L2 refresh operation pins that active
authority before staging and uses its protected revision for activation, so a
concurrent logout either follows the refresh or prevents its CAS from activating.

## Status disclosure and capability probing

Active status requires a current L2 lease, fresh native admission and verified
principal before and after the provider read. L2 revalidates the protected
authority after it; removal or generation changes discard late results. A
signed-out account returns its local status and explicit unknown provider data.
Every status read releases its ephemeral lease in a `finally` block on success,
failure or invalidation. The manager rechecks operator authorization before
disclosing a delayed read, then revalidates the lease again.
The trusted reader probes the actual connected runtime's support before
calling each fixed method. It must treat a missing method as unsupported and
never infer support from an installed version or caller assertion.

`account/read` is always called with `refreshToken: false`; status cannot cause
an uncontrolled refresh. Only known ChatGPT plan names escape. Rate-limit
output contains primary/secondary numeric percentages, positive window minutes
and bounded Unix reset seconds. Missing, malformed or unknown fields are null;
no fabricated unlimited allowance, reset or plan is inferred. Arbitrary names,
credit descriptions, email and additional provider fields are discarded before
serialization. No provider response or status cache is persisted here.

Freshness is `current` when both supported sources returned their expected
objects, `partial` when one did, and `unknown` when neither did. It describes
the observation, not guaranteed completeness of individual nullable fields.
`observedAt` is the host read time in Unix milliseconds; `resetsAt` retains
provider Unix seconds. Reader/provider failures return bounded error codes,
not cached status or raw exception text. The reader is closed after every read.

Primary documentation revalidated 2026-12-24:

- [Codex authentication](https://developers.openai.com/codex/auth/) distinguishes
  ChatGPT subscription and API-key billing/data policies.
- [Codex app-server authentication](https://developers.openai.com/codex/app-server/)
  documents login completion/cancellation, optional account token refresh,
  account/rate-limit reads and experimental externally managed ChatGPT tokens.
  Those documents do not establish native isolation or CLI parity.

## Verification boundary

`tests/codex-account-manager.test.mjs` executes the real manager and production
L2 authority/lifecycle against Linux private registry I/O, temporary homes and
synthetic protected storage/native provider primitives. It checks success,
callback binding, cancellation/timeout/expiry, duplicates, principal mismatch,
refresh serialization, capability absence, sanitized disclosure and stale reads.
The synthetic provider never enrolls a live account. These tests are in the
trusted-ancestry second owner-suite shard.

```sh
node --test tests/codex-account-manager.test.mjs
```

Native Linux vault/refresh protection, native macOS/Windows, installed/live
provider behavior, private transport admission and launch isolation remain open
gates. The tests prove orchestration and storage mechanics, not those protections.
