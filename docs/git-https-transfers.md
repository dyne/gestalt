# Private Git HTTPS transfers

`createHostGitHttpsTransfer` is a host-only adapter. It is not a model tool or
an alternative Git credential helper. Host composition supplies the repository
selection, authorizer, immutable-ID locator, protected credential callback and
admitted repository isolation. There is no default native admission, repository
lease, durable push fence or fetch publisher. Importing the module enables
none of them. The real smart-HTTP and Git pack implementation can be exercised
with synthetic host ports; that does not prove native isolation or live GitHub
compatibility. No live account or external push is part of this slice.

The request contains exactly `operation`, `ref`, `oid` and `expectedOid`.
Only one SHA-1 commit and one `refs/heads/` ref are accepted. Fetch pins the
advertised remote commit and uses `expectedOid` for atomic local publication.
Push pins the remote's old commit and the new local commit, requires a
fast-forward (or creation), and sends one ref command. Force, deletion, tags,
SHA-256, shallow/partial histories, dumb HTTP, SSH, custom ports, LFS transfers,
submodule transfers and caller-supplied URLs, flags, paths or environment are
unsupported. Gitlinks and LFS pointers remain ordinary versioned objects;
the adapter never checks out, smudges or recursively fetches their contents.

The authorizer must independently permit the current private caller, session,
epoch, pinned repository/account, operation and exact commit/ref on every
guard. Read access is not write authority. Provider Contents/Workflows grants,
actor rights and branch rules remain authoritative and are never escalated.
The resolver retains its account/mapping/revocation checks. The native
credential callback checks the protected credential floor on every request.

Only the credential host sends HTTPS, to `api.github.com` for repository/owner
ID verification and `github.com` for the fixed smart Git endpoints derived
from a single validated, frozen snapshot of the host locator. REST uses Bearer
authentication and accepts normal `application/json` responses (including
charset parameters) for `Accept: application/vnd.github+json`. Repository and
owner IDs must be positive safe JSON numbers; strings and arrays are rejected.
Git uses its own Basic authentication and exact smart-HTTP media types.
Requests have explicit headers, no cookies or cache,
manual redirects and a bounded cancellation signal. Every redirect and HTTP
error is rejected. No credential reaches Git, a helper, askpass, a shell, child
arguments/environment, a temporary file or the returned scalar receipt. The
host HTTP client and credential channel must not instrument authorization
headers or retain payloads. An injected request function is a trusted host
dependency, never deserialized input.

Git performs only pack plumbing using an absolute trusted executable inside a
new bare quarantine with an empty template, isolated HOME/config, cleared
environment, disabled hooks/protocols and no inherited trace variables. It
never reads the source repository's config. The isolated object lease supplies
only that repository's object directory; alternates are rejected. Fetch checks
pack integrity and commit connectivity, then repacks only the requested
commit closure before publication, discarding unsolicited provider objects.
Push first generates a local candidate pack from the requested commit closure.
It then strictly indexes that pack in an empty quarantine with no source object
directory, verifies the exact object is a literal commit (not an annotated tag),
checks connectivity and fast-forward ancestry there, and repacks the verified
closure before dispatch. Misfiled local objects cannot contribute unrelated
bytes to the outbound request. No `--all`, thin pack, replacement refs, lazy
fetch or unrelated refs are used. Repacking disables delta and
object reuse so an unrelated stored delta base cannot escape with the closure.
Pack/HTTP bodies are bounded
to 64 MiB, advertisements/metadata to 1 MiB, Git subprocesses to 30 seconds
and the complete operation to 60 seconds. Quarantines are removed on exit.

The required native `HostGitTransferIsolation` must prove host/credential
separation and restrict the full process tree, filesystem and IPC/network.
It must fence repository object/symlink mutation for the whole lease and impose
256 MiB limits on expanded objects, scratch storage and process memory. File
modes or a temporary directory alone do not provide same-user isolation.
`publish` imports the verified closure and atomically compare-and-swaps exactly
the pinned local ref, respecting checked-out worktree and repository policy;
failure must not silently overwrite another update. `recordPush` is durable,
linearizable and rollback protected: claiming dispatch refuses any unresolved
push to the same immutable target across callers, sessions or credentials.
Storage errors preserve the fence, and later unknown settlement cannot erase
an already confirmed receipt. These are native admission requirements, not
an in-memory production fallback.

The durable dispatch fence precedes the receive-pack POST. A failure or
cancellation after dispatch returns `unknown`; it never retries, switches
credentials or clears the fence. Protected operator read-only reconciliation
must resolve uncertain outcomes before a new push. No automatic replay is
provided. Returned metadata is only outcome and requested commit ID; raw Git
output, server errors, URLs and credentials never leave the adapter.

Repository/owner IDs are checked before discovery and again before pack
transfer. GitHub's name-based smart-HTTP endpoint has no atomic immutable-ID
predicate: a concurrent provider-side rename/transfer between verification and
the request remains a provider race. Redirect refusal avoids following a moved
repository; it does not prove transactional remote scope isolation. Native
platform, installed-delivery and live-provider verification remain open gates.

## Commit identity and signing

Transport selection never supplies author, committer or signing settings.
`applyGitIdentity` continues to read public identity settings, append process
Git configuration after existing entries, and set both configured identities.
Absent/empty settings preserve inherited author, committer and required-sign
configuration. A configured fingerprint enables OpenPGP signing with that exact
key. An explicitly empty fingerprint retains the existing configured unsigned
choice; changing a GitHub connection never makes that choice. Private signing
keys stay in GnuPG. CLI recovery guidance points to Configuration → Git and GPG
→ Git commits.

The transport repacks object storage, never commit content. It neither creates
commits nor retries a failed required-sign commit without signing. Missing or
locked keys leave HEAD unchanged. A rejected/uncertain push retains the exact
local signed commit and required-sign policy. The Mobile host commit contract
remains independent: only `NOT_CONFIGURED` permits its existing ordinary Git
fallback; signing failures never authorize one.

Linux tests cross two synthetic transport actors with two identities and both
signed/unsigned commits using real disposable Git repositories and OpenPGP
keys. They verify author/committer fields, the exact fingerprint and signature
before transfer, unchanged remote commit bytes, and signature verification
after transfer. Separate tests cover inherited configuration, missing/locked
keys and rejected pushes. GnuPG homes, agents, keys and passphrases are entirely
disposable; these checks do not enroll credentials or alter a user keyring.
Native macOS/Windows signing and live GitHub outcomes remain unverified.

Protocol references rechecked on 26 December 2026:
[Git HTTP protocol](https://git-scm.com/docs/http-protocol) and
[Git pack protocol](https://git-scm.com/docs/pack-protocol).
REST authentication and response media types follow
[GitHub's REST API guide](https://docs.github.com/en/rest/using-the-rest-api/getting-started-with-the-rest-api).
