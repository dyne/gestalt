# Account compatibility and recovery

Verified against the accepted Linux integration evidence and primary provider
documentation on **27 December 2026**. Stock managed account mode remains
disabled on every platform. Source tests, a working legacy login and the
[local package check](./accounts.md#disposable-package-check-and-synthetic-walkthrough)
do not establish a protected native vault or managed credential isolation.

## Compatibility table

The source rehearsal compares historical and current environment builders,
readers and generated profiles. The table also identifies the later delivery
commits. Those commits are source references, not installed releases.

| Component | Historical source used by the rehearsal | Delivered source |
| --- | --- | --- |
| Gestalt manager | `3502b9904694bd32132b79eb62d0e911d652cff0` | `db240ff984dc625694b9016760ee153dffc05547` before these documentation changes |
| Gestalt Mobile relay | `1e4bceb089d5edb1a87da488acd47c531583c7a8` | `7d88767690e2add30ec6b11368ea5b4060072459` |
| Gestalt Agents | `11327f317123200c657c7a8e3e52459b0f118552` | `90c3174b524b74215f14aaa2e61fc3066227a49f` |

Each of the eight source combinations below varied only the manager environment
builder, relay SQLite/passkey reader and generated executor instructions.
Repeated profile generation retained the same bytes. The missing/incompatible
host assertions always used the **current relay `AccountRuntime` and current
repository implementation**, regardless of the selected historical reader.
Zero legacy fallback launches were observed under that current guard. This
does not prove an old manager or relay binary enforces the guard. Current
manager-module cases also confirmed `ISOLATION_UNPROVEN`.

| Environment builder | SQLite reader | Agent profile | Legacy session read | Managed session read |
| --- | --- | --- | --- | --- |
| old | old | old | Original thread and settings retained | Hidden from historical reader |
| old | old | new | Original thread and settings retained | Hidden from historical reader |
| old | new | old | Original thread and settings retained | Visible only to current reader, still subject to host validation |
| old | new | new | Original thread and settings retained | Visible only to current reader, still subject to host validation |
| new | old | old | Original thread and settings retained | Hidden from historical reader |
| new | old | new | Original thread and settings retained | Hidden from historical reader |
| new | new | old | Original thread and settings retained | Visible only to current reader, still subject to host validation |
| new | new | new | Original thread and settings retained | Visible only to current reader, still subject to host validation |

These are source compatibility results. They do not authorize simultaneous
old/new consumers, prove installed package adoption or enable managed launches.
The accepted relay run used precommit HEAD
`f6624bbd23848cc3cab95d1c63dd4f99f35a1b97` plus uncommitted changes. Its full
dirty-source digest was
`7aa002305bd71ed1f55e48d80ec5dcd91277139f5aa579ea08fc45bd7f7cf77b`.
The accepted integration handoff records that digest in `candidate.dirtySha256`.
The isolation report independently records it in `source.mobile.dirtySha256`.
The upgrade report records source HEADs only and has no dirty fingerprint.
Relay delivery commit `7d88767690e2add30ec6b11368ea5b4060072459` came later.
Keep the handoff and original reports together when tracing those observations.
Neither a current checkout HEAD nor a package version can replace that evidence.

Historical manager `3502b99` lacks the configured-marker guard. Do not start it
against managed state or assume it will return `DOWNGRADE_DENIED`. An old
relay's refusal to read tagged rows is a narrower observation and cannot make
an arbitrary historical installation safe.

## Upgrade and rollback procedure

1. Stop every relay and consumer of the affected database. An already-running
   old process may retain a cached session that migration cannot revoke.
2. Retain private backups with their modes and known-good manager, Mobile and
   Agents/context-mode identities. Authentication and database backups require
   private handling. Do not send them as support evidence.
3. Use the [normal installation procedure](../start/install.md#install-with-npm)
   for that distribution and profile. Preserve existing ChatGPT/API-key login,
   `gh`, SSH, passkeys, Git identity and model settings. None is automatically
   imported into managed storage.
4. Check exit status from `gestalt version`, `gestalt path --json` and
   `gestalt doctor` with the original home overrides. A command-only install
   can return no JSON and nonzero diagnostics until component setup is complete.
   Verify the matched components before opening new sessions.
5. If rollback is needed, keep consumers stopped. Restore only a matched
   known-good legacy installation and its legacy backup, or compatible software
   that enforces the current managed guards with the appropriate private state.
   Never start historical software against managed homes merely because a marker
   exists. Recheck the restored combination before restarting. There is no
   manager rollback subcommand.

| Situation | Required behavior and recovery |
| --- | --- |
| Unconfigured legacy installation | Preserve its existing login and settings. Managed enrollment is a separate, unavailable native capability. |
| Interrupted SQLite migration | The migration transaction restores rows and guards on failure. Keep consumers stopped until repaired or the secure legacy backup is restored. |
| Older relay reading migrated state | Managed rows use `codex-managed-v1` and are rejected by the historical reader. Keep those histories for a compatible relay and host. Never relabel them as legacy. |
| Old writer after migration | Database guards refuse changes to fenced managed rows. This constrains cooperative readers/writers, not arbitrary SQL or same-user filesystem access. |
| Configured marker with missing or incompatible host under current software | Current guarded entrypoints refuse legacy launch with `DOWNGRADE_DENIED`. Current relay managed-host validation refuses unsupported hosts without fallback. Keep the marker and protected authority. |
| Historical manager with managed state | The historical manager is not proven to honor the marker and must stay stopped. Restore a matched known-good legacy backup or compatible guarded software. Removing the marker is not recovery. |
| Missing vault, registry or protected authority | Deny managed use. Metadata alone cannot restore authority or rebind history. Native installation recovery remains unverified. |
| Temporary vault lock or provider failure | Deny use and diagnose the original account. Do not assume permanent slot loss or reset protected counters. |
| Verified slot loss | Require explicit authentication of the same principal with advanced generation/epoch. Lost protected identity requires a fresh reference that cannot take over the old thread. |
| npm package removed | Removing the shim does not forget accounts, revoke provider credentials or reset a profile. The disposable package check retained its synthetic configured marker. |
| Failed component update | Manager configuration rollback does not undo downloaded packages. Restore and verify a matched set using the [configuration recovery guide](./configuration.md#compatible-rollback). |

## Broker limits and unsupported flows

The [fixed GitHub operation matrix](../docs/github-operation-broker.md#fixed-operation-matrix)
describes source adapters available to an independently authorized, admitted
host. It is not a general shell, arbitrary `gh api`, GraphQL, HTTP or credential
export interface. App-first routing still needs a matching verified actor,
owner, repository and operation authority. A mismatched App cannot substitute
for the selected connection. No raw PAT, global `gh` login, classic-token
fallback or ambient environment token supplies managed authority. The
[GitHub CLI environment reference](https://cli.github.com/manual/gh_help_environment)
explains why ordinary environment-based credential selection is separate.

| Flow | Current limit |
| --- | --- |
| Managed sign-in, runtime and native recovery | No admitted native vault or complete process/filesystem/IPC/tool isolation on Linux, macOS or Windows. Stock entrypoints refuse managed use. |
| Account switching on resume, fork, child takeover or quota exhaustion | Preserve the original principal and workspace. No automatic rotation, transcript transfer, replay or failover. An independent new session requires a fresh policy check and consent, and the stock manager supplies no such capability. |
| Checks API with a fine-grained PAT | Unavailable. `APP_REQUIRED` does not mean that a matching App implementation is installed. Supported Actions reads are a different operation. |
| Logs and Pages deployment | Need independently admitted artifact handling. Pages additionally needs verified build/repository identity and runtime OIDC. A PAT preset cannot supply them. Native/live verification is still open. |
| Elevated Pages configuration | Separate repository-specific consent and Pages plus Administration write. Full development never silently adds Administration. |
| Git HTTPS transfer | Only one SHA-1 commit and one `refs/heads/` ref, with expected old/new commit checks and fast-forward or creation. No force, deletion, tags, SHA-256, shallow/partial history, dumb HTTP, SSH, custom ports, LFS or recursive submodule transfer. |
| Unmanaged SSH | Continues to use its existing separate authentication. It is not a managed transfer substitute. |
| Provider rename/transfer or branch movement during a request | Preflight ID/head checks cannot make provider APIs transactional. A changed target or uncertain response remains fenced instead of being retried. |
| Unknown writes and durable journal exhaustion | Keep the original request and target fence. Reconcile read-only through the trusted host. No automatic replay, alternate ID/account or eviction of pending records. The broker stops at 10,000 retained requests. |
| Signing failure | Keep the required signer and original commit. A transport rejection cannot authorize an unsigned retry or change author/committer identity. |

The [Git HTTPS contract](../docs/git-https-transfers.md) describes the narrower
transfer format and native admission requirements. Its Linux rehearsal uses
real Git pack plumbing and disposable OpenPGP keys with local HTTP callbacks.
It does not prove external HTTPS/TLS, a live push or native vault protection.

### Known diagnostic masking

The accepted integrated rehearsal found that the manager repository resolver
can replace downstream `OIDC_REQUIRED` and `TARGET_MISMATCH` errors with
`MAPPING_INVALID`. The original operations remained denied and mutation counts
did not increase, including repeated requests. The specific remediation was
lost. The relay conservatively retained `outcome: unknown` once a write had
entered the manager.

Treat this as a known diagnostic limitation. `MAPPING_INVALID` alone does not
identify a bad remote, prove missing OIDC or prove a wrong target. Preserve the
original request and bounded outcome. Ask the trusted host operator to inspect
the selected mapping and admission prerequisites read-only. Do not retry the
write, broaden permissions or replace credentials just to change that message.

## Protected branch and organization diagnostics

Provider rules remain authoritative after local admission. A token with write
scope cannot add rights the actor lacks. Successful read-only verification and
`X-Accepted-GitHub-Permissions` describe observed reads and endpoint requirements,
not proven write grants. The [REST troubleshooting guide](https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api)
documents hidden-resource 404s and required-permission headers.

| Observation | Operator check |
| --- | --- |
| Authentication denied or expired | Replace the intended connection through the trusted input flow after the outcome is known. Never try another account automatically. |
| 403 | Inspect actor rights, selected owner/repositories, organization policy, approval and rate-limit state. Do not label pending approval as proven from this status alone. |
| 404 for an expected repository | It may be missing or hidden from the actor. Confirm the trusted inventory and numeric IDs without exposing the remote or token. |
| Token awaiting organization approval | GitHub permits only public-resource reads until approval. Public verification cannot establish private access or approval. |
| Outside/repository collaborator or public nonmember contribution | Fine-grained PAT support is unavailable for those contributions. More permissions in the template cannot repair the provider limitation. |
| Work spanning organizations | One fine-grained token has one resource owner. Use separately authorized owner-specific connections where supported. |
| Push/merge denied by branch policy | Inspect required reviews, status checks, signed commits, linear history and actor restrictions on GitHub. Follow the repository's approved contribution process. Never force-push, disable a rule, escalate Administration or switch credentials as recovery. |
| Local signature verifies but remote rejects | Local OpenPGP verification does not prove GitHub will recognize the signature or allow that actor/branch operation. Keep signing required and inspect remote policy independently. |
| Throttled or offline read | Retain unknown access and any bounded retry time. Wait as directed. The broker does not automatically retry writes. |

Review [protected branch requirements](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-protected-branches/about-protected-branches)
and the [fine-grained PAT limitations](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
for the selected repository. These source rehearsals did not exercise a live
protected branch, organization approval or provider mutation.

## Trace examples to accepted evidence

Run the rehearsals on an authorized native Linux test host. Use real sibling
checkouts named `gestalt`, `gestalt-mobile` and `gestalt-agents` under one private
workspace. The historical commits in the source table and relay preguard commit
`f6624bbd23848cc3cab95d1c63dd4f99f35a1b97` must be available in their Git histories.
The manager and relay need their declared dependencies already prepared. Use
Node.js 24+, npm, Bash, Git with `git-http-backend`, tar, a C compiler for the
manager's ownership helper, Linux `/proc` and a working native ownership backend.
The isolation fixture also requires `/usr/bin/git`, `/usr/bin/gpg`,
`/usr/bin/gpgconf` and `/usr/bin/gpg-connect-agent`. It generates only disposable
signing keys and uses synthetic provider credentials.

The private registry requires trustworthy directory ancestry. Use canonical
paths without symlink ancestors, owned by root or the test OS user, without
group/other writes apart from a root-owned sticky system temporary directory.
Keep the workspace and evidence private. `/tmp` must retain its native trusted
ownership. A nested sandbox that remaps it to an untrusted owner can correctly
fail with `REGISTRY_UNAVAILABLE`. Use the authorized native test host in that
case rather than relaxing the check.

Start in `gestalt-mobile`. Inspect the existing parent workspace and its `tmp/`
directory before using them. The commands below create a new private task and
distinct evidence directories, then pass absolute paths to both rehearsals.

```sh
umask 077
mkdir -p ../tmp
account_task=$(mktemp -d ../tmp/account-rehearsal-XXXXXXXX)
upgrade_evidence=$(mktemp -d "$account_task/upgrade-XXXXXXXX")
isolation_evidence=$(mktemp -d "$account_task/isolation-XXXXXXXX")
TMPDIR=/tmp npm run test:accounts:upgrade -- --evidence-dir "$(realpath "$upgrade_evidence")"
TMPDIR=/tmp npm run test:accounts:isolation -- --evidence-dir "$(realpath "$isolation_evidence")"
```

The upgrade report records 18 passing scenarios, including all eight
`source compatibility manager=old|new relay=old|new plugin=old|new`
combinations. The isolation report records 15 passing scenarios. Those counts
refer to the accepted integration run. A new run needs its own identities,
counts, failures and limitations before it supports a claim. A postcommit run
will report its own HEADs and, for isolation, dirty fingerprints. Even matching
scenario counts do not make those identities the original precommit candidate
or prove installed behavior. Keep the sources unchanged while either run is
active and retain every failure and limitation with the new reports.

| Outcome | Exact accepted scenario or source evidence | Qualification |
| --- | --- | --- |
| Legacy identity and settings after restart | `old SQLite upgrade, repeated migration and restart retain legacy identity/settings` | Actual disposable SQLite and historical/current readers. |
| Interrupted migration rolls back | `actual pre-guard migration fault rolls back all valid and uncertain rows before restart` | Injected SQLite failure. No installed upgrade is claimed. |
| Safe old-reader rollback | `old relay rejects managed histories and still reads legacy rollback` | Cooperative source-reader fence. Old consumers must be stopped first. |
| Legacy authentication and settings retained | `all read-only legacy login, gh, SSH, passkey, signing and settings bytes survive` | Byte comparisons on synthetic read-only legacy fixtures. |
| Concurrent accounts and processes | `simultaneous A/B launches traverse real manager proxy and relay runtime with separate clean process trees` | Actual Linux processes with synthetic engine and positive admission. |
| Independent signing | `two independent disposable OpenPGP keys sign Jaromil author and committer objects` | Actual Git/GnuPG. Private fixture keys were destroyed. |
| Transfer survives hostile Git config | `mock HTTPS pushes use real pack plumbing and retain both native signatures despite hostile Git config` | Local `git-http-backend` callbacks, no external socket or live push. |
| Actions and Pages keep scope | `concurrent scoped Actions and mock Pages dispatch stay with each immutable actor/repository pair` | Mock HTTP, artifact and OIDC. |
| Missing prerequisites deny mutation | `missing OIDC, elevated Pages, wrong target and forged scopes deny before mutations` | Synthetic trusted host. Includes the diagnostic masking above. |
| Unknown write is not replayed | `unknown Pages outcomes survive broker restart without replay` | Production broker rules with synthetic protected journal storage. |
| Usage limit preserves the account | `quota exhaustion offers waiting without rebinding, replay or automatic account rotation` | Synthetic allowance provider, no live billing action. |
| Takeover retains the principal | `child takeover retains the parent Codex principal and invalidates queued old scope grants` | Production checks with synthetic authenticated host events. |
| Removal survives restart | `removal cancels queued work and restart cannot resurrect a stale account or relay binding` | Actual disposable relay SQLite and production lifecycle decisions. |
| Output scan | `diagnostic bundles, protocol receipts, process environments and scratch have no escaped credentials` | One designated synthetic vault file intentionally contains its marker. Protected signing-agent environment reads can return EACCES. |
| Configuration and entry controls | `configuration-width.spec.ts`, `codex-accounts.spec.ts`, `session-account-choice.spec.ts`, `github-accounts.spec.ts` | Mock endpoints/passkeys. Required controls were reviewed at 360×800, 768×1024 and 1440×900, each at 100% and 200% font scale. |

The accepted isolation stress run recorded 24 scoped reads, 23 confirmed and
one bounded `REGISTRY_BUSY` denial. It did not retry that denial or weaken the
lock deadline. Engine/ownership-parent environment scans remained strict.
Protected GnuPG-agent environment reads were unavailable and their exact launch
inputs and observed arguments were scanned instead. Keep that coverage gap.

The evidence lives with Mobile's `docs/account-upgrade-rehearsal.md`,
`docs/account-isolation-matrix.md`, the two `scripts/rehearse-account-*.ts`
entrypoints and each run's `report.json`. The accepted browser suite passed
519 tests and retained its separate screenshots. Source tests, browser fixtures,
the narrow installed package check and live/native behavior are separate claims.
Native macOS/Windows, protected native vault recovery and same-user secrecy,
installed component adoption, live account portability/billing, external
HTTPS/TLS, CI, Pages and OIDC remain open gates. Nothing here authorizes release.

## Safe support evidence

Share the minimum public or sanitized fields needed to identify the failure.
Keep repository/workspace identifiers private when their disclosure is not
authorized. Use placeholders in a support request.

```text
Verified date: YYYY-MM-DD
Platform and manager/Mobile/Agents versions: PUBLIC_VALUES
Operation: ALLOWLISTED_OPERATION
UTC time: YYYY-MM-DDTHH:MM:SSZ
Bounded error code: CODE_OR_UNKNOWN
Outcome: CONFIRMED_DENIED_OR_UNKNOWN
Mapping check: VERIFIED_CHANGED_OR_UNKNOWN
Write retried: NO
```

Have the trusted operator retain the original request reference privately when
reconciliation requires it. Do not publish bearer grants, account/session
handles, raw remotes, process environments, provider bodies, token headers,
auth files, login links/codes, PAT-entry recordings, transcripts, private keys,
full databases or whole-home archives. A diagnostic bundle is not automatically
safe merely because one synthetic fixture scan passed.

## Primary references checked on 27 December 2026

| Primary source | What it establishes |
| --- | --- |
| [Codex authentication](https://developers.openai.com/codex/auth/) | ChatGPT subscription and API-key billing/data controls differ. The official URL currently redirects to ChatGPT Learn. |
| [Codex app-server](https://developers.openai.com/codex/app-server/) | Starting, resuming and forking threads are distinct protocol operations. It does not prove this installation can move histories between principals. |
| [Shared usage limits](https://help.openai.com/en/articles/20001625-understanding-chatgpt-and-codex-shared-usage-limits) | Provider-supported waiting and eligible spending options remain subject to plan/workspace limits. |
| [Applicable provider terms](https://openai.com/policies/terms-of-use/) | Review the terms applicable to your region and account. This implementation supplies no authorization to bypass provider restrictions. |
| [Fine-grained PAT management](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens) | One owner, repository selection, approval, expiry/template parameters and unsupported contribution/Checks cases. |
| [Permission requirements](https://docs.github.com/en/rest/authentication/permissions-required-for-fine-grained-personal-access-tokens) | Requirements belong to each operation. Requesting a preset does not prove grants. |
| [Workflow authentication](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token) | Workflow/job `GITHUB_TOKEN` permissions are separate from PAT permissions. |
| [Pages API](https://docs.github.com/en/rest/pages/pages#create-a-github-pages-deployment) | Deployment artifacts and OIDC are separate requirements. Configuration elevation is a different operation. |

Provider documentation can change independently of these source candidates.
Revalidate the selected operation and installed capabilities before use.
