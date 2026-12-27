# Host GitHub connection lifecycle

`src/cli/accounts/github.ts` composes GitHub management over the existing
[protected account lifecycle](./account-lifecycle.md). Its host-only requests
accept connection labels, opaque references and selected owner/repository IDs.
They never accept PATs, authorization headers, backend selection or caller
proofs. Trusted composition derives management authority from the private
caller channel. No model tool, public endpoint, global `gh` login, environment
token or enabled native managed capability is introduced here. Existing
unmanaged SSH and `gh` flows remain available.

Each connection has its own opaque credential principal reference, independent
of its verified GitHub actor. One actor can therefore have multiple named
tokens for different resource owners. The protected credential slot retains
the verified numeric `/user` ID, GitHub.com host, one owner ID, the local subset
of repository IDs, expiration source and last successful enrollment check.
The provider's complete response, email and raw credential are not metadata.
Reading this profile requires a current L2 lease and exact account, credential
generation and epoch. The backend must enforce those floors at native dispatch.

## Private input and read-only verification

`createHostGitHubProvider` in `github-input.ts` implements the trusted input and
probe adapter. Its default input is an exclusive local TTY with raw mode to
disable echo. It refuses pipes, shared `data`/`readable` listeners, already raw
or flowing streams and encoded input. Cleanup restores terminal mode, pauses
input even when its original flow state was null, removes listeners and erases
owned byte buffers. Cancellation, EOF, invalid input and overflow fail closed.
Only the fixed prompt is printed; no typed byte is echoed. This function belongs
in the trusted host before transcript, tracing or request instrumentation.

Alternatively, trusted host composition can supply `readSecret` for a transient
authenticated HTTPS form. That transport must perform its existing exact-origin,
CSRF, recent-authentication and confidentiality checks before accepting input,
and must exclude request bodies from logs, storage and instrumentation. This
module supplies no browser form or HTTPS endpoint and does not attest those
transport properties. Never bind `readSecret` to model input or repository code.

The concrete adapter sends only GET requests to the fixed GitHub API origin:
`/user` and the selected `/repos/{owner}/{repo}` paths. A trusted inventory
locates public names; returned numeric owner/repository IDs must match the
selection. Redirects, non-200 responses, malformed identities and oversized
responses are rejected. There are no writes, provider retries or fallback
credentials. Native admission is checked again before each credential-bearing
dispatch. A verified repository read does not prove any write permission or
the token's complete remote scope; the selected IDs are the enforced local
subset. Repository/operation admission remains a separate use-time concern.

The `GitHub-Authentication-Token-Expiration` response header supplies a known
expiration. A missing or malformed header means **unknown**, never no expiry.
Expiry does not change the local clock or extend the provider credential.
`lastCheckedAt` records enrollment/replacement verification, not a new provider
check whenever the stored profile is displayed.

## Replacement and deletion

The immutable verified profile and token enter native L2 staging together via
`GitHubNativeCredentials.withCandidate`. Its native implementation must bind
that exact candidate to the callback, retain profile and token in the same
protected slot and enforce current staging ownership and floors atomically.
It must not mutate active slots, log input or publish plaintext sidecars. No
native implementation or isolation proof is supplied by this slice; Linux,
macOS and Windows managed admission remains disabled until independently proven.

Replacement pins the initiating connection, verified actor, owner and current
generation. It can preserve or narrow the local repository subset. Broadening
requires a separate explicitly enrolled connection. A different actor/owner or
broader subset is rejected before activation, and a broader requested subset
is rejected before secret input. L2 stages, verifies and atomically activates
the replacement. A failed pre-commit replacement preserves the previous valid
binding; an uncertain commit is reported as an unknown outcome and reconciled
by L2. Old leases cannot authorize a new generation. Renaming and changing the
explicit default do not change credential identity or generation.

Local removal uses L2 tombstones, lease invalidation and slot cleanup. It does
not revoke the PAT at GitHub. Results explicitly say provider revocation was
not requested and link to GitHub token settings for operator revocation.
Deleting the local record alone cannot prove provider revocation.

## Expiry reminders

The host can start `startGitHubReminderScheduler` and stop/drain it explicitly.
It polls at the next threshold or at most once per minute, allowing clock
changes, new enrollments and replacements to be observed. Known expirations
produce reminders at 14, 7 and 1 day and at expiry. A forward clock jump returns
each missed threshold once; a backward jump does not replay a claimed event.
Unknown expirations schedule no guessed dates.

Claims are owner-only atomic notification metadata in the private registry,
keyed by connection, credential generation and threshold. Concurrent schedulers
and host restarts share those claims. A replacement gets new-generation claims;
obsolete generation claims are pruned. These claims are not credential
authority or an anti-rollback ledger. Restoring/removing notification metadata
can replay reminders, without restoring credential use. Notification delivery
is at most once: failures after a claim do not replay a possibly delivered
message. An unavailable, stale or denied connection is isolated so other
healthy connections keep their alerts; denied connections are not inspected
and no failed connection details are emitted.

Synthetic Linux tests compose the actual input adapter and L2 manager with
mock GitHub responses and the existing synthetic vault. They cover independent
actors/owners and tokens, scope narrowing, failed rotation, stale generations,
private-input cleanup, partial reminder failures, persistent deduplication and
clock changes. They do not prove native vault/process isolation, a native TTY,
live provider access, HTTPS enrollment transport or installed delivery.

Primary documentation revalidated 2026-12-26:

- [GitHub personal access token management](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens).
- [Authenticated user endpoint](https://docs.github.com/en/rest/users/users#get-the-authenticated-user).
- [Repository endpoints](https://docs.github.com/en/rest/repos/repos#get-a-repository).
- [GitHub token expiration header](https://github.blog/changelog/2021-07-26-expiration-options-for-personal-access-tokens/).
- [GitHub REST troubleshooting](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api).
- [GitHub CLI environment precedence](https://cli.github.com/manual/gh_help_environment).
- [OWASP secrets management](https://cheatsheetseries.owasp.org/cheatsheets/Secrets_Management_Cheat_Sheet.html).

## Canonical repository selection and connection diagnostics

`createGitHubRepositoryResolver` in `github-repositories.ts` receives the host's
current workspace/repository inventory and an absolute trusted Git executable.
Requests carry opaque workspace and repository references. They cannot select
filesystem paths, remotes, backends or executables. The resolver canonicalizes
registered paths with `realpath` and Git's worktree root/common-directory
queries, and reads one explicitly selected local fetch remote with config
includes disabled. NUL-delimited config records preserve empty additional URLs
and trailing whitespace so they can be rejected without normalization. Git uses
shell-free local inspection commands and a minimal environment that excludes
inherited Git configuration overrides. Errors and raw remote URLs
are never returned. GitHub.com HTTPS and standard SSH URL forms map to the same
public owner/repository path; credential-bearing URLs, helper transports, query
strings, escapes, ports and foreign hosts are rejected. This parsing does not
change or mediate existing SSH operations.

Overlapping workspace registrations, duplicate references, aliases of the same
canonical repository and multiple fetch URLs are ambiguous and fail closed.
Each linked worktree has its own canonical root; the shared Git common directory
is retained as another identity check. An inventory entry must name the actual
repository root within its registered workspace, rather than a subdirectory.

Explicit bindings are stored as owner-only atomic selection metadata with an
installation marker and revision. They pin canonical workspace, repository and
common-directory paths, remote name, connection reference and numeric GitHub
owner/repository IDs. Missing configured state, corruption and stale concurrent
updates fail closed. These records are selectors, never credential authority or
an anti-rollback proof. A binding's deleted/invalid connection does not fall back
to a default. Explicit host rebinds can repair a changed mapping after fresh
verification. Re-registering the same canonical repository under different
workspace/repository references cannot bypass its existing binding. Explicit
rebinds replace that canonical entry atomically, while separate linked worktree
roots retain independent bindings. With no binding, only the explicitly configured eligible default
is considered; other credentials are never searched or tried as alternatives.

`bind` authorizes and verifies an explicit connection before persisting its
numeric IDs. `diagnose` optionally probes an explicitly selected connection, or
the bound/default connection when omitted. Invalid explicit selections fail
instead of becoming omission. `withSelection` resolves the selected connection
and rechecks canonical mapping, provider identity, current protected generation,
caller authority and the binding/default before invoking a trusted downstream
callback. It returns no token or bearer grant. Downstream brokers must still
enforce current protected floors and operation scope at every native dispatch;
this callback does not authorize any future GitHub write operation by itself.
Native managed access remains gated on the earlier isolation contract.
Expiry and cancellation are checked immediately at the downstream callback,
after final asynchronous mapping and lease checks. Binding persistence also
checks both at the atomic metadata publication boundary.

Every diagnosis uses only fresh `/user` and selected repository GET requests
through `GitHubNativeCredentials.withCredential`. That primitive must check the
exact active account/generation/epoch at credential dispatch. Responses are
bounded, sanitized and discarded; native errors and provider messages are not
forwarded. A repository rename is accepted only when the verified numeric IDs
are unchanged. A fork or transfer to a different owner requires an explicit
rebind and an eligible connection, even if its path or label looks familiar.
Mapping changes or credential invalidation during a held probe discard its
result and prevent downstream admission. No cached successful probe is reused.

Diagnostics distinguish verified actor/repository reads from unknown access;
writes always remain **untested**. Known expiry prevents provider dispatch.
401 asks for credential replacement. 403 remains permission/policy uncertainty;
pending owner approval is a possible cause, never inferred as a proven state.
A masked 404 cannot distinguish a missing repository from hidden access.
Throttling supplies a bounded retry time from documented headers without
automatic retries; offline, redirect and malformed responses remain unverified.
`X-Accepted-GitHub-Permissions` is parsed as comma-separated requirements with
semicolon-separated alternative sets. It never describes granted permissions
and cannot prove writes, administration or Checks availability. Unknown or
malformed header fields are discarded, and response `permissions` flags do not
enable writes.

The focused resolver tests use disposable local repositories/worktrees and
synthetic credentials/responses. Primary sources revalidated for this slice:

- [REST troubleshooting and permission requirements header](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api).
- [Fine-grained PAT permission matrix](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens).
- [REST rate limits](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api).
- [Git canonical root and common-directory queries](https://git-scm.com/docs/git-rev-parse).
