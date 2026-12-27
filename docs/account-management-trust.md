# Account management trust contract

Contract revision: 1. Source review: 2026-12-24. Status: design and executable
requirements model; managed account access is **not implemented or enabled** by
this document. Passing its fixtures demonstrates policy consistency, not native
credential isolation. Native Linux, macOS and Windows evidence remains required
before a profile can advertise managed access. Existing single-login and API-key
use remains legacy behavior.

## Authority and identities

The manager owns one account authority per installation and OS user. Mobile
orchestrates requests through a private host interface; Agents supplies guidance.
Only the manager may grant credential use. Neither a UI selection nor a tool's
account label grants authority. An opaque identifier is a lookup key, never a
bearer credential. The host resolves caller identity and authorization from its
own current state before touching a credential or launching a process.

| Identity | Authority and meaning | Must not imply |
| --- | --- | --- |
| Relay passkey/device | Mobile browser access under its existing RP-ID and recovery rules | Codex, GitHub or signing identity |
| Codex principal | Provider-verified account and provider workspace; determines subscription/data policy | GitHub rights or a different conversation's ownership |
| GitHub actor | Provider-verified user ID | Resource ownership, repository grants or consent to write |
| Resource owner/repository | Verified host and immutable owner/repository IDs plus local subset | Rights to another owner, fork or changed remote |
| Git author/committer | Public name and email from independent Git settings | Network authorization |
| Signing key | Independently configured full fingerprint, with private key in GnuPG | GitHub actor or Codex account |

M owns registry, vault, native launch admission and remote operation enforcement.
R owns authenticated UI, durable session/workspace association, current child
admission and private host requests. G owns instructions only. M is upstream for
managed capability decisions; R must pause an unsupported managed operation.
No consumer may synthesize a replacement grant. The
[versioned message contract](./account-binding-v1.md) specifies private host
negotiation, binding and compatibility on top of this trust and storage boundary.

## Threat model and admission

Treat repository configuration, remotes, hooks, scripts, model arguments,
connectors, queued children and browser payloads as untrusted. A same-user
subprocess may attempt to read files, inspect processes, access an unlocked
keychain or call IPC directly. Test each route, including routes outside the
normal tool sandbox. Process lifetime ownership is necessary for cleanup but
does not establish credential confidentiality.

Require independent host evidence for all five protections: **filesystem**,
**process**, **vault**, **IPC**, and **tools**. Evidence is specific to OS,
runtime/build, effective profile, executable and relevant configuration. Unknown,
stale or failed evidence denies managed use. Repository assertions, environment
variables and supplied `proofs` fields cannot satisfy these gates. A profile
name such as read-only is insufficient: prove denial of secret reads as well as
writes, including ancestors, symlinks, sibling homes, D-Bus/keychain access,
inherited descriptors, process memory/debugging and helper processes.

An arbitrary unrestricted process under the same OS identity may defeat
directory modes and user-scoped credential storage. If that path exists, refuse
managed use; do not claim a directory or keychain namespace isolates it. A
separate enforced workload boundary or broker security identity would require
its own design, authority and native verification before admission. Do not
silently install services or change OS permissions. A compromised kernel,
administrator or trusted broker is outside this contract's guarantees.

## Current source routes and required enforcement

Paths below are relative to the named repository. The reviewed bases are M
`3502b9904694bd32132b79eb62d0e911d652cff0`, R
`1e4bceb089d5edb1a87da488acd47c531583c7a8`, and G
`11327f317123200c657c7a8e3e52459b0f118552`. These are integration seams,
not evidence that the required managed controls already exist.

| Boundary | Observed route | Required enforcing component and denial | Residual risk / disabled mode |
| --- | --- | --- | --- |
| `cli` | M `src/cli/runtime/cli.ts` routes interactive, exec, review, resume, fork and app-server; `codex-environment.ts` spreads inherited environment and assigns homes | M account resolver before every launch, including administrative login/logout: pin account, sanitize inherited overrides and credential-bearing variables; verify all five protections | Current inherited environment and shared home are legacy only; unrestricted managed CLI denied |
| `relay` | R `src/server/composition.ts` builds launch, model, skill and allowance adapters; `platform/codex/codex-process-launcher.ts` merges inherited and requested environment; M `runtime/app-server.ts` assigns homes again | M launch admission and R composition must consume the same verified binding. Discovery, model/skill/rate-limit readers and app-server must obey it too | Stdio/process ownership does not authenticate a principal; managed relay unavailable until both paths agree |
| `child` | R `platform/codex/session-runtime.ts` admits follow-up and resumes missing children with `thread/resume` | R current session/child ownership fence plus M launch check; descendants inherit only the pinned principal and current authorization, revalidated at dispatch | Stale child, reviewer, replacement, takeover and queued Autopilot wake denied; no automatic account switch |
| `connector` | G `plugins/gestalt/skills/context-mode/SKILL.md` routes GitHub app first; M `runtime/approvals.mjs` adjusts managed MCP approvals | M scoped operation broker and R tool admission must independently verify matching actor, owner, repository and operation authority | A connected App may use a different actor. Missing/mismatched identity denies managed remote access; guidance/approval alone cannot enforce scope |
| `host-runner` | R `platform/host-tests/runner.ts` validates suites and fingerprints source, uses a fixed shell-free launcher and environment allowlist including HOME | R runner admission plus M isolation policy must exclude broker/sibling secrets from every test process and descendant | Repository-owned tests run arbitrary code; env scrubbing and fingerprinting alone do not prevent same-user file/keychain reads. Unconfined runner with secret access disables managed use |
| `recovery` | R `platform/persistence/sqlite-session-repository.ts` persists provider/workspace/thread; `sqlite-org-plan-launch-store.ts` fences workspace owners; `session-runtime.ts` restores/resumes and can redeem reset credit | R durable account association and current-child fence; M revalidates principal and current credential before any restore, cache lookup or reset operation | A later default never rebinds an old thread. Missing/revoked binding pauses; no copied history, replay, failover or quota rotation |
| `browser` | R `platform/http/authorization-boundary.ts` checks session cookie and exact origin; passkey state lives in private auth.sqlite | R authenticates requests and minimizes responses; M validates scope independently. Secret enrollment uses only a trusted non-echoing host prompt or transient authenticated HTTPS form with recent verification | Same-origin compromise/extensions can read typed input or act within existing browser authority. Never enroll through an untrusted browser; origin/CSRF checks cannot cure that compromise |
| `vault` | M `setup/context.ts` validates separate non-nested homes; `runtime/skills-owner.mjs` manages discovery; current code has no account vault admission proof | M registry/vault adapter verifies protected slots, broker-only access, lock/unlock, atomic replacement and revocation; denies unavailable or locked vault | File owner permissions and different slot names do not prove protection from same-user code; no plaintext or `auto` fallback |

The M generated launcher in `public/gestalt`, setup helpers, profile catalog
(`src/cli/skill-profiles/catalog.ts`), `runtime/diagnostics.ts`, and update paths
must maintain the same admission policy. No login, diagnostic or catalog helper
may regain ambient authority. Existing sandbox probes in `runtime/sandbox.ts`
test narrower properties; they do not prove the five protections. R's allowance
reader currently holds one 30-second cached/in-flight value; managed reads must
be partitioned by verified principal and credential generation. Keep existing
same-account reset and Manual Off rules.

## Storage and disclosure matrix

Shareable means explicitly approved immutable data, not an entire home. Private
means confined to its named trusted owner. Forbidden means never crossing the
listed sink boundary, even temporarily or in a diagnostic exception.

| Class | Data | Allowed owner/storage | Forbidden destinations and conditions |
| --- | --- | --- | --- |
| Shareable | Trusted binaries, approved skills, sanitized immutable settings snapshots | Versioned read-only shared artifacts, after removing credentials and authority-bearing overrides | Unreviewed repository settings; whole-home symlinks; writable shared profile with secret paths |
| Private | Account registry, principal IDs, defaults, repository subsets, tombstones and generations | Atomic owner-only manager metadata outside readable workspaces and shared homes | Browser stores, model/tool inputs and diagnostic exports; registry contains no raw credentials |
| Private | Codex auth slot, refresh material, provider access tokens and GitHub PAT | Broker vault; approved Codex authentication runtime memory/slot only where native isolation is proven | Ambient environment/argv, caller/tool/test processes, shared auth.json, metadata, fixtures, transcripts, logs, traces, crash dumps, URLs, telemetry, browser storage and backups/exports |
| Private | Conversation history, account state, mutable caches and usage snapshots | Pinned session/principal-specific storage; sanitized status only to its authorized UI | Cross-account copies, shared caches, transplanted threads, replay into another account |
| Private | Relay auth.sqlite, RP-ID/passkey state, session cookies and private IPC authority | Existing Mobile authentication owner; authenticated private channel endpoints | Account vault, repository state, exports, hosted recovery/reset or credential transfer to the model |
| Shareable | Public Git name/email and optional full signing fingerprint | Existing `git.json` settings and approved process Git config | Inference of transport credentials or account defaults from identity |
| Private | Signing private key and unlock material | Existing GnuPG ownership and agent boundary | Account registry, PAT transport process, browser, transcript or signing downgrade on failure |

The only browser secret input exception is the isolated, write-only PAT
enrollment form: authenticated HTTPS, exact origin, CSRF protection, recent user
verification, bounded body, no recording/logging/body capture/service-worker
storage or shared state, and clearing on submit, failure, tab change and close.
Input must never be returned. TLS termination and browser trust require explicit
deployment evidence. Synthetic markers may test rejected sinks; real secrets
are never fixtures. Reject forbidden data **before** serialization or recording;
redaction after recording is insufficient. Sanitize provider errors at source.

## Authentication alternatives and platform gates

Prefer account-specific homes with distinct protected credential slots. Verify
actual credential-store key derivation rather than assuming different homes
create different slots. Also isolate history, mutable state and caches. A
keychain is storage, not proof of broker-only access.

| Candidate | Lifecycle and parity requirements | Admission decision at this revision |
| --- | --- | --- |
| Linux Secret Service | Unlock/lock and headless behavior, application access restrictions, D-Bus isolation, distinct slots and broker-only reads | Unknown; disabled. The specification does not mandate access control. A headless host without a protected service must fail closed |
| macOS Keychain | Native broker identity/access policy, slot separation, lock/unlock, signing and process/sandbox restrictions | Unknown; disabled. User keychains alone are insufficient evidence of isolation between same-user processes |
| Windows Credential Manager | Native token/logon-session restrictions, protected slot separation, process inspection and sandbox policy | Unknown; disabled. User/logon-session credential storage alone does not establish application isolation |
| External ephemeral app-server authentication | Capability-probed experimental login, broker-owned refresh bound to the same principal, no persistence, logout/exit cleanup and simultaneous A/B/A sessions | Unknown; disabled. App-server support alone does not prove interactive/exec/review/resume/fork parity or stop process-memory inspection |

Do not swap global auth.json, symlink whole homes, export ambient tokens, use a
global gh login for managed access or fall back from an unavailable vault to
plaintext. Managed API-key accounts and unrestricted profiles are disabled in
this revision; legacy API-key/single-login/SSH/gh use remains explicitly legacy.
Do not copy or delete existing login material during assessment. At a limit,
wait or offer a policy-permitted, confirmed independent new session with no
transcript, plan or queued work copied. Recheck provider terms and data/billing
policy before introducing any future fallback.

Native proof must cover A/B and A/A overlap, refresh, logout, lock, unavailable
store, malicious repository config, same-user subprocesses, sibling secret
reads, inherited IPC/descriptors, helper/tool/host-runner escape paths, stale
children, restart/revocation and compromised-browser disclosure. Record exact
OS/build/profile/config, commands and sink scans. Unsupported targets remain
open gates; cross-builds, mocks and a passing test-only model do not close them.

## Executable requirements

`tests/fixtures/account-management/trust-matrix.json` records required gates,
disabled modes and four adversarial cases for every boundary. Run:

```sh
node --test tests/account-management-trust.test.mjs
```

The test-only decision model uses host evidence separately from untrusted input,
checks missing/false proofs, denied secret disclosure and stale-child admission,
and includes a synthetic allowed case so a blanket denial cannot pass. It does
not implement a vault, IPC service, OS sandbox or browser-compromise detector.
Fixtures contain synthetic labels only. Future runtime tests must exercise the
enforcing components named above, including denial before any credential read.

## Primary references

Checked 2026-12-24; runtime capabilities must be probed on the installed build.

- [Codex authentication](https://developers.openai.com/codex/auth/): storage modes and distinct ChatGPT/API-key data policy. `auto` can fall back to a file; it is unsuitable as a managed isolation guarantee.
- [Codex app-server authentication](https://developers.openai.com/codex/app-server/): external ChatGPT tokens are experimental and require capability negotiation; refresh remains host-owned.
- [Secret Service scope](https://specifications.freedesktop.org/secret-service/latest/ch10.html): application access controls are not mandated.
- [Apple Keychain architecture](https://support.apple.com/guide/security/keychain-data-protection-secb0694df1a/web): macOS user keychains and platform-specific protections.
- [Windows CredRead](https://learn.microsoft.com/en-us/windows/win32/api/wincred/nf-wincred-credreadw): reads use the current token's logon-session credential set.
