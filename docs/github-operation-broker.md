# Host GitHub operation boundary

`createGitHubOperationBroker` is a host composition primitive. No runtime RPC,
management route, CLI token export or managed default is installed by importing
it. Admission requires the existing native credential isolation boundary, a
private authenticated caller channel, the L8 repository resolver, an independent
operation authorizer and durable protected journal storage. Missing capabilities
fail with `ISOLATION_UNPROVEN`. Synthetic test ports establish behavior only;
they do not establish native storage or process isolation.

Requests contain a canonical UUIDv4 request reference, an allowlisted operation,
an immutable numeric target ID and operation-specific validated parameters.
Numbered issues, PRs and runs also require their number. Caller, session, epoch, workspace
and repository come from the private host channel. The host authorizer must
independently permit the exact caller/session/epoch, selected account and
repository, operation and immutable target. A stored token, a repository binding
or possession of an opaque identifier supplies no such authorization. The
authorizer and caller channel are rechecked before each actual API request,
after receiving provider responses, before journaling a write dispatch and
before delivering any new or cached receipt after storage/provider awaits.
L8 resolves and pins the selection, checks
the protected account floor and supplies revocation/cancellation signals.

Issue and PR mutations use fixed GraphQL queries and global node-ID
mutations, following a REST numeric-ID check and a current GraphQL check of the
issue's repository and resource owner. An issue endpoint returning a PR is
rejected. Actions cancellation verifies the run ID, number and repository before
the fixed POST. GitHub permissions and independent local authorization both
apply; reads never prove write grants. Host authorization returns an explicit
permission map and separate elevation/artifact/OIDC facts, not a token or a
model-supplied proof. Every operation requires Metadata read plus the matrix
below; a write grant includes read. Required-permission response headers never
serve as authorization. Checks remain unavailable through this PAT adapter.

The typed adapter uses only `https://api.github.com`, a fixed API version,
explicit headers and manual redirect handling that refuses every redirect.
It reads neither `gh` configuration nor process credential/debug variables and
invokes no executable, shell, alias or extension. Unmanaged `gh` remains as it
was. The native credential callback supplies token bytes solely to the private
adapter. No token, transport handle or reusable caller capability is returned.
Scalar ID/state receipts leave the adapter; provider bodies, errors, URLs and
headers never reach callers or journal storage. The separate log operation may
return bounded sanitized text transiently; it is omitted from durable receipts.
JSON responses are bounded to 256 KiB and cancellation follows L8's bounded
operation signal.

## Fixed operation matrix

All operations have independent local authorization in addition to provider
permissions. Repository operations require their target ID to equal the pinned
repository. Requests never specify HTTP methods, URLs, queries or headers.

| Operations | Fixed adapter | Required permissions beyond Metadata read |
| --- | --- | --- |
| `issue.read` | REST issue lookup, exact ID/number; excludes PRs | Issues read |
| `issue.create`, `issue.update`, `issue.close`, `issue.reopen`, `issue.comment`, `issue.delete` | Fixed GraphQL create/update/state/comment/delete mutations | Issues write |
| `pr.read` | REST ID lookup, GraphQL node and current membership | Pull requests read |
| `pr.create` | Fixed GraphQL create with branch-head preflights | Pull requests write and Contents read for Git-ref lookups |
| `pr.update`, `pr.close`, `pr.reopen`, `pr.comment`, `pr.review` | Fixed GraphQL lifecycle/comment/review mutations | Pull requests write |
| `pr.merge` | GraphQL merge with required `expectedHeadOid` | Pull requests write and Contents write |
| `actions.run.read` | REST run ID/number/repository lookup | Actions read |
| `actions.run.logs` | Verified run/attempt, then trusted isolated artifact port | Actions read |
| `actions.run.cancel`, `actions.run.rerun`, `actions.run.rerun-failed` | Fixed REST cancel/rerun/rerun-failed-jobs POST | Actions write |
| `workflow.read` | REST numeric workflow lookup | Actions read |
| `workflow.enable`, `workflow.disable` | Fixed enable/disable PUT | Actions write |
| `workflow.dispatch` | Fixed dispatch POST with branch-head preflight; HTTP 200 numeric `workflow_run_id` receipt | Actions write and Contents read for Git-ref lookup |
| `workflow.file.update` | Exact `.github/workflows/<name>.yml` or `.yaml`; GraphQL commit on immutable branch node ID with expected head | Contents write and Workflows write |
| `deployment.read` | REST deployment ID lookup | Deployments read |
| `deployment.create`, `deployment.status`, `deployment.delete` | Fixed REST create/status POST or delete DELETE | Deployments write |
| `pages.read`, `pages.build.read` | REST site or build lookup; build commit pinned | Pages read |
| `pages.build.request` | POST builds for the site's latest default-branch revision | Pages write |
| `pages.publish` | POST deployment with private artifact ID, build version and OIDC | Pages write; separate verified artifact and runtime OIDC prerequisites |
| `pages.config.create`, `pages.config.update` | POST/PUT Pages configuration with workflow build type | Pages write and Administration write; separate explicit elevation approval |
| `checks.read` | No PAT dispatch; `APP_REQUIRED` | A separately authorized matching App implementation is unavailable here |

The host must present the risk warning before approving elevated Pages
configuration: Administration permits changing repository configuration. Its
approval must cover this exact repository and operation; ordinary contribution
authorization must not silently add it. Missing grants or prerequisites return
`PERMISSION_REQUIRED`, `ELEVATION_REQUIRED`, `ARTIFACT_REQUIRED` or `OIDC_REQUIRED`.
Workflow runtime OIDC permission is independent of PAT scope.

Run reruns pin the attempt and fix debug logging to false. PR merge and review
pin the head commit; PR creation pins both branch heads. Workflow file writes
pin the old blob and branch head, and use the branch's global node ID and
`expectedHeadOid`. Branch rules and provider errors remain authoritative; there
is no override, automatic merge, permission escalation or alternate credential.
Deployment creation uses an immutable commit SHA and disables automatic merging.
Workflow dispatch accepts a branch name only after a SHA check because GitHub's
endpoint accepts branch/tag names rather than an atomic expected-head condition.
For API version 2026-03-10 its success contract is HTTP 200 with a numeric run ID;
the broker returns that ID as canonical identifier metadata and ignores
`run_url` and `html_url`. Missing/malformed IDs and other statuses, including
the older 204 contract, leave the dispatched outcome unknown and fenced.
Workflow enable/disable retain their HTTP 204 contract.
The provider can change that ref after the check. Likewise, Pages build requests
intentionally address the latest site revision and several REST operations use
current repository names. These provider race limits are explicit; the journal
never retries an uncertain dispatch. This is not transactional remote scope
isolation.

## Isolated logs and Pages artifacts

GitHub's run-log endpoint returns a redirect to a short-lived archive URL. The
authenticated API adapter continues to refuse redirects. An admitted
`HostGitHubLogArtifact` performs isolated download without forwarding a PAT to
the archive host or exposing the signed URL. It must enforce compressed size,
expanded size, entry count/path and time limits and scrub protected secrets
before recording. Without that native port, `LOGS_UNAVAILABLE` denies access.
The API boundary first normalizes ANSI, unsafe control and formatting characters,
then removes the active token, recognizable GitHub tokens, bearer/JWT strings
and case-insensitive remote URLs. Masking precedes the final output size bound.
It accepts at most 256 KiB from the isolated port and returns at most 64 KiB,
with explicit truncation. Log text is untrusted data and is never journaled.
Repeating a completed request returns its metadata receipt; a fresh authorized
request reference obtains a new transient log read. The broker accepts a log
field only from a new authorized `actions.run.logs` operation, and rejects it
in every cached receipt and all other operations.

`HostGitHubPagesArtifact` verifies artifact origin/digest and OIDC audience,
expiry, repository, workflow and commit claims before supplying an ephemeral
private callback. The adapter checks repository/build version/commit again and
sends only a numeric artifact ID, never a caller URL. The native port owns token
erasure and must not instrument the JWT/body. Neither OIDC bytes nor artifact
URLs occur in requests, journal records or relay receipts. No artifact or OIDC
provider is admitted by default. Synthetic ports do not establish native
archive or OIDC verification.

## Receipts and uncertain writes

The native journal contract requires linearizable, durable, rollback-protected
transactions scoped to this installation. It contains only request UUID,
operation enum, numeric target identifiers, pinned selections, fingerprint,
phase and scalar receipts. Request parameters, titles, issue/PR bodies, workflow
contents, commit messages and log text are never persisted. The fingerprint
still binds the complete transient request so edited payloads cannot reuse a
receipt. There is no
production in-memory or workspace-file fallback. It records `dispatching`
before the provider request can start. Native implementations must retain
receipts across process restarts and must not silently evict pending claims.
The broker rejects new records at 10,000 retained requests; capacity exhaustion
requires host recovery rather than eviction that could permit old replays.

A confirmed request reference returns its original receipt, not a fresh remote
state assertion. An uncertain outcome is reconciled read-only on an authorized
repeat of that original request only after the original adapter invocation has
settled and its writer has durably retired the dispatch to `settled`.
A matching observed issue state confirms the
postcondition, not which actor caused it. A completed Actions run cannot prove
that this caller cancelled it, so an uncertain cancellation stays unknown.
No uncertain write is automatically repeated.

A durable target fence prevents another request reference, verb, session,
credential or repository mapping from bypassing an unresolved write to the same
global target. Concurrent duplicates cannot reconcile a `claimed` or
`dispatching` record, even when the desired state already matches. There is no
automatic liveness inference: an orphan left in either phase stays fenced until
protected operator recovery proves the old writer cannot dispatch again.
A crash, a stale caller/binding or unresolved provider result may require
protected operator reconciliation; changing IDs is not a recovery path. Once a
receipt is confirmed, a fresh explicitly authorized operation may proceed.

Cancellation or an error after dispatch can mean that the remote operation
already happened. The journal preserves `unknown` and the target fence even if
the provider connection or receipt persistence fails. A changed principal,
credential or mapping is never retried under another selection. Unsupported
GraphQL or denied permissions never trigger REST, classic-token or account
fallbacks.

GitHub provides no atomic repository/owner condition on the node-ID close/reopen
mutation. A simultaneous remote transfer after the final membership check is a
provider race that this client cannot eliminate. The immutable node prevents a
different numbered issue from being selected; returned membership is checked
again, and changed membership leaves the write unknown and fenced. This is not
a claim of provider-side transactional scope isolation. Such operations remain
subject to the admitted native host and provider policy; no live enablement is
part of this slice.

## Primary references checked on 26 December 2026

- [GraphQL authentication and fine-grained permissions](https://docs.github.com/en/graphql/guides/forming-calls-with-graphql#authenticating-with-graphql)
- [Global node IDs](https://docs.github.com/en/graphql/guides/using-global-node-ids)
- [Issue mutations and their issueId inputs](https://docs.github.com/en/graphql/reference/issues)
- [REST issue endpoints](https://docs.github.com/en/rest/issues/issues?apiVersion=2026-03-10)
- [Workflow run inspection and cancellation](https://docs.github.com/en/rest/actions/workflow-runs?apiVersion=2026-03-10)
- [Fine-grained PAT limitations](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
- [REST request and rate-limit practices](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api)
- [Pull request GraphQL inputs, review commit and expected merge head](https://docs.github.com/en/graphql/reference/pulls)
- [Immutable branch node IDs](https://docs.github.com/en/graphql/reference/git#committablebranch)
- [Workflow management and dispatch refs](https://docs.github.com/en/rest/actions/workflows?apiVersion=2026-03-10)
- [Repository contents and workflow permissions](https://docs.github.com/en/rest/repos/contents?apiVersion=2026-03-10)
- [Git reference preflight Contents permission](https://docs.github.com/en/rest/git/refs?apiVersion=2026-03-10#get-a-reference)
- [Deployments](https://docs.github.com/en/rest/deployments/deployments?apiVersion=2026-03-10)
- [Pages builds, deployment OIDC and elevated configuration](https://docs.github.com/en/rest/pages/pages?apiVersion=2026-03-10)

The GraphQL authentication guide explicitly covers fine-grained PATs and
permission-based access. Actual actor rights, selected repositories, approval
and organization policy still govern each operation. No live credential or
provider mutation was used to verify this implementation.
