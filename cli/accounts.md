# Accounts, repository access and signing

## Use multiple Codex logins on one host

On Linux or macOS, use the same OS user and home settings that start Mobile.
The CLI and Mobile must both include local login support. Your original Codex
login appears as **default**. Existing sessions keep using their original
home. You can skip migration and keep your usual Mobile launch command.

1. Check the original sign-in with `npx gestalt cli --account list`. If
   **default** is signed out, run `npx gestalt cli -- login --device-auth`.
2. To add a second login, run the following command on the host. Pick a
   unique name such as `work` for each login. Use up to 48 lowercase letters,
   digits, underscores or hyphens, starting with a letter. Gestalt reserves
   `list` and `default`.

   ```sh
   npx gestalt cli --account work login --device-auth
   ```

3. Open the link printed in your terminal, sign in with the intended ChatGPT
   account and enter the code. For a local browser, omit `--device-auth`.
   Check for **work active** with `npx gestalt cli --account list`.
4. In Mobile, open **Sessions → New session → Refresh account choices**.
   Choose **work**, select your workspace and click **Create session**.
   **Configuration → Codex accounts** shows login status and the setup command.
   A running relay picks up new logins on refresh. Restart it once after
   upgrading the software.
5. In a terminal, run `npx gestalt cli --account work`. Use the same name
   for subsequent commands such as `npx gestalt cli --account work -- resume`.
   Plain `npx gestalt cli` uses **default**.

Stop sessions using a login before running `npx gestalt cli --account work logout`.
Use the original name when signing the same account back in. Use a fresh name
for a different person or subscription. Gestalt pins the local profile, so
replacing its credentials changes which account can use that profile's history.

Named logins use owner-only directories under `~/.codex-gestalt.accounts/`
(or `$CODEX_HOME.accounts/`). Each starts with a snapshot of the original
configuration and shares installed tools and skills. Codex stores its own
login and history per home. Use this for one trusted operator. Processes
running as that OS user may access other profiles. The separate managed
vault and process-isolation feature described below remains disabled.

Use the [compatibility and recovery table](./account-compatibility.md) for mixed
versions, rollback, broker limits, protected branch diagnostics and the evidence
behind these support boundaries.

## Identify the five independent identities

| Identity | Where to check | What it controls |
| --- | --- | --- |
| Relay operator | Mobile passkey enrollment and authenticated browser | Access to the relay. It does not select a provider account. |
| Codex principal | Codex accounts and the session's pinned account | ChatGPT subscription/allowance and provider workspace policy. Legacy API-key use has separate API billing. |
| GitHub actor and resource owner | GitHub accounts → Verified actor and scope | The authenticated numeric actor, one owner and the allowed repository IDs for remote operations. Actor and owner can differ. |
| Git author and committer | Git and GPG → Git commits and the resulting commit | Public attribution. Selecting a GitHub connection does not set either identity. |
| Git signer | Git and GPG → Git commits and signature verification | The exact configured OpenPGP fingerprint. Private keys remain in GnuPG. |

Labels are for display. A label, email or model-supplied account reference does
not establish authority. A GitHub read verifies actor/repository access at that
time. It does not prove a write will succeed. Never infer the billed Codex
account from the GitHub actor, commit email, relay passkey or signing key.

## Check the installation before setup

Prerequisites for normal Agents setup are Node.js 24+, npm, a compatible Codex
CLI in the same OS account and Bash on Linux/macOS. Follow the
[installation steps](../start/install.md#install-with-npm) for your npm setup.

| Installation | Agents and context-mode setup |
| --- | --- |
| Global npm install with lifecycle scripts allowed | Postinstall automatically runs Agents setup. If it succeeds, continue to the checks below without repeating setup. |
| Local npm project install | Run `npx gestalt agents install` from that project before the first session. Local postinstall reports the version without provisioning Agents. |
| Global npm install with `--ignore-scripts` | Only the command is installed. Run `gestalt agents install` when ready to provision Agents. The same command retries a failed global Agents setup after its reported prerequisites are repaired. |

Agents setup does not establish a Codex login or enable managed accounts. Run
these checks with the same home overrides used for your installation.

```sh
gestalt version
gestalt path --json
gestalt doctor
```

Check each exit status before consuming its output. In a clean package-only
installation, `version` can succeed while `path --json` fails because the
context-mode plugin is missing. That failure may produce no JSON. `doctor` can
also exit nonzero for missing components or Codex configuration problems. Keep
the bounded diagnostic, finish the documented setup in the intended profile and
rerun the checks. Do not parse a failed path response as JSON or treat a manager
version as evidence of plugin adoption or account authentication.

These commands do not attest native account isolation. An alternate `CODEX_HOME`
creates another profile directory. It cannot protect credentials from another process running
as the same OS user. Do not copy `auth.json`, swap global logins, symlink whole
homes or export tokens to make managed selection work.

### Native vault setup status

| Host | Current operator action |
| --- | --- |
| Linux | Keep stock managed mode disabled. Linux registry I/O, process ownership and synthetic lifecycle tests exist. A protected native vault and complete same-user isolation are unproven. |
| macOS | Keep stock managed mode disabled. Native vault, process isolation, migration and signing verification remain open. |
| Windows | Keep stock managed mode disabled. Native vault, process isolation, migration and signing verification remain open. Mobile availability is separately platform-dependent. |

Managed vault enrollment requires a trusted host. The local login commands
above operate on Codex profiles. Installing an OS keychain or making a directory private
does not supply the missing native adapter. A future admitted host must prove
filesystem, process, vault, IPC and tool restrictions, durable protected authority
and downgrade fences before enrollment. See the
[trust contract](../docs/account-management-trust.md) and
[runtime boundary](../docs/account-codex-runtime.md).

## Configuration tabs

Open Mobile's Configuration dialog. Left/Right move between tabs. Home and End
select the first and last. Tab moves into the selected panel. A stale or failed
read must be refreshed before a change. Errors use the shared toast/status UI.

| Tab | Controls and meaning |
| --- | --- |
| General | Appearance and startup settings. These do not change account authority. |
| Codex accounts | Public labels, default, subscription and allowance observations, with conditional trusted-host sign-in and removal. Unknown/stale allowance is not unlimited usage. |
| GitHub accounts | Connections and reminders, local repository overrides, read-only verification and the public Generate token template. Credential entry requires a separately available trusted host. |
| Git and GPG | Expand Git commits to set public author/committer data and an optional full signing fingerprint. This is independent of remote access. |
| Agents and models | Experimental Codex goal default for new supervision and the expandable Org Plan agents model editor. Existing sessions and account pins retain their state. |
| Advanced | HTTP proxy settings and host status. Status presence and package agreement cannot prove native managed admission. |

Skill profiles remain in the session setup/editor. Scratchpad is a separate
header-menu action with browser-local notes. Neither is credential storage.
Closing and reopening Configuration resets its local navigation and
closes lazy editors. It does not roll back an already committed host operation.

## Codex account lifecycle on an admitted host

The following controls describe the conditional host contract, exercised with
synthetic providers. If the relay reports account management unavailable, stop
here and retain the existing legacy login. Do not bypass the native gate.

1. In Codex accounts, refresh the list. Enter a public label and choose
   **Add ChatGPT account**. Complete sign-in on the trusted host. Never paste
   login codes, URLs, credentials or provider responses into chat or Scratchpad.
2. Read the resulting local status and sanitized subscription/allowance. Missing
   provider fields remain unknown. **Refresh accounts** reads status.
   **Refresh sign-in** replaces an active credential for the same verified
   principal. Signed-out or reauthentication-required records need **Sign in**.
3. **Rename** and **Make default** preserve the principal and credential
   generation. A default is for subsequent creation. Mobile still requires an
   explicit managed account choice. Review the choice before starting.
4. **Remove** shows the affected active-session count and requires confirmation.
   It permanently disables that local account reference, invalidates queued and
   running managed access and can stop sessions. It does not delete provider
   accounts or prove remote revocation. A removed reference cannot be revived by
   restoring metadata.

Host-local logout is distinct from removal: it signs out locally and invalidates
old grants, while retaining the record for explicit sign-in. Provider revocation
is a separate host operation with confirmed, pending, unknown or not-dispatched
outcomes. Do not describe local removal as provider revocation. See
[lifecycle and recovery](../docs/account-lifecycle.md).

Cancellation cannot undo activation already committed by the host. For a timeout,
interrupted browser connection or unknown outcome, refresh/reconcile the original
operation before trying another change. Never delete locks, reset protected
counters or replay an uncertain mutation.

### Pinned sessions, limits and recovery

Existing sessions, resume, forks and children retain the original account,
principal and workspace association. Changing the default, replacing a PAT or
choosing another model cannot move their history or billing. A stale generation
or invalidated binding stops execution. It cannot fall back to another account.
Explicit trusted-host renewal may recover the same principal after verification.

At a usage limit, wait on the original account. Existing permitted same-account
reset behavior remains principal-scoped. Reset credit never authorizes switching
accounts. An independent new session is offered only when the private host
supports and freshly permits it, and requires explicit confirmation. It starts
separate work without copying the thread, plan, pending turn or continuation.
The stock manager supplies no independent-session capability. Never rotate accounts to
bypass limits. Shared workspace files still disclose their contents to any new
session authorized to read them.

After vault locking or a temporary provider failure, deny use and diagnose the
original account. Do not call it credential loss. Verified slot loss requires
fresh authentication of the pinned principal and advanced generations. Missing
protected authority retires the old reference and requires explicit host recovery.
Fresh enrollment cannot rebind the old history. No stock native recovery tool is
available for that open gate.

## Generate and enroll a GitHub token

**Generate token** prepares a public GitHub.com URL. It never receives the PAT.
Use a public name of 1–40 characters, optional description up to 1024 characters,
and one resource-owner slug. Local paths and credential-shaped labels are
rejected. Choose 7, 30 or 90 days, or a custom 1–366 days. The default is 30.
Organization policy can require less. Select repositories on GitHub, then enforce
an equal or narrower local subset using the host inventory's numeric IDs.

| Preset | Initial request and risk |
| --- | --- |
| Inspection | Metadata read only initially. Add only the reads needed for the task. |
| Contribution | Contents, Issues and Pull requests write, plus Metadata read. This can change repository content and collaboration state. |
| CI operations | Actions write and Contents read for dispatch ref verification. Actions read suffices for inspection. Choose it explicitly if no mutation is needed. |
| Full development | Contents, Issues, Pull requests, Actions, Workflows, Pages and Deployments write, plus Metadata read. This includes workflow and deployment powers. |
| Custom | Choose only listed operations. Workflow-file editing requires both Contents write and Workflows write. |

Pages build/deployment permissions do not authorize every Pages configuration
operation. The separate elevated Pages option requests **Pages write and
Administration write**, requires its risk acknowledgement and one repository
under the selected owner. Limit the repository selection on GitHub itself.
The generated URL cannot enforce that selection. Administration is never added
by Full development. Checks is unavailable for these fine-grained PAT flows.
Use supported Actions inspection or a separately authorized matching App.
Requested URL parameters are not verified grants. GitHub currently does not
support fine-grained PAT contribution to repositories where the user is an
outside/repository collaborator, or to public repositories where the user is
not a member. One token cannot span multiple organizations: use separately
authorized owner-specific connections where supported. A token pending required
organization approval can read only public resources until approved. A public
read therefore does not prove approval or private/write access. These
[GitHub PAT limitations](https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/managing-your-personal-access-tokens)
were checked on 27 December 2026. A broader preset cannot overcome them, and the
manager does not silently substitute a classic token or another account.

PAT permissions authorize the host's provider requests. Workflow/job
[`GITHUB_TOKEN` permissions](https://docs.github.com/en/actions/tutorials/authenticate-with-github_token)
are configured separately in the workflow. Selecting Actions write does not set
them. A [Pages deployment](https://docs.github.com/en/rest/pages/pages#create-a-github-pages-deployment)
also requires a repository artifact, build identity and GitHub Actions OIDC
proof. The managed broker requires a separately admitted artifact/OIDC provider.
The token preset supplies none. Those native/live gates remain open.

On an admitted host, select **Add a connection**, supply a public label, owner ID
and comma-separated allowed repository IDs, then **Add via host prompt**. Every
change needs fresh passkey verification. Enter the PAT only at the trusted
non-echoing local host prompt. Pipes, model tools, chat, shell arguments,
environment variables and logs are not credential input channels.

If the host explicitly offers browser entry, use authenticated HTTPS in a trusted
isolated browser profile with no service workers, extensions/session replay or
request-body capture. The worker-free setup link opts out of registration for
that session. It does not remove existing workers. Confirm the transport trust
checkbox and verify the passkey for write-only entry. An installed/PWA session
can use the host prompt. Never use screenshots or support recordings during PAT
entry. Do not store the PAT in browser storage, exports, prompts or diagnostics.

After entry, inspect **Verified actor and scope**, status and expiration.
Verification is read-only. Unknown expiry means unknown, not permanent validity.
Known expirations have host reminders at 14, 7 and 1 day and at expiry. Delivery
is at most once per connection/generation/threshold, so a failed alert may not
repeat. Replace before expiry rather than relying on a reminder.

Select an existing connection for **Replace via host prompt**. Replacement
retains its verified actor and owner and can preserve or narrow repositories.
Broader access needs a separate explicitly enrolled connection. Failed staging
preserves the prior valid credential. For **Remove locally**, revoke the PAT
separately in GitHub token settings. Local deletion makes no remote claim.

Use **Workspace repository override** to bind the selected connection to a
trusted host repository, then verify the mapping read-only. Canonical worktree,
remote and numeric owner/repository IDs must agree. Changing a remote, owner,
fork or registration may need explicit rebind. A bad or removed binding never
falls back to the default or searches other credentials. Separate linked
worktrees retain independent bindings. See
[connection verification](../docs/account-github-management.md).

## Two-workspace example with public placeholders

This is a review worksheet for an admitted host, not commands to enable stock
managed mode. All entries below are placeholders. The host supplies real opaque
references and verified numeric IDs.

| Field | Workspace A | Workspace B |
| --- | --- | --- |
| Registered workspace | `/ABS/work-a` → `WORKSPACE_A_REF` | `/ABS/work-b` → `WORKSPACE_B_REF` |
| Pinned Codex account | `CODEX_A_REF`, principal A | `CODEX_B_REF`, principal B |
| GitHub connection | `CONNECTION_A_REF` | `CONNECTION_B_REF` |
| Verified actor / owner / repository | `ACTOR_A_ID` / `OWNER_A_ID` / `REPO_A_ID` | `ACTOR_B_ID` / `OWNER_B_ID` / `REPO_B_ID` |
| Git author and committer | `AUTHOR_NAME` / `AUTHOR_EMAIL` | `AUTHOR_NAME` / `AUTHOR_EMAIL` |
| OpenPGP signer | `FULL_PUBLIC_FINGERPRINT` | `FULL_PUBLIC_FINGERPRINT` |

Create each fresh session with its explicit Codex selection. Bind each repository
to its intended GitHub connection. Confirm the worksheet from current host
metadata before an authorized operation. The same author and signer can be used
with different actors and billed accounts. A failed operation in A must stop
under A. B is never an automatic retry destination. If A reaches its limit, wait
or use the separately permitted independent-session flow. Changing A's default
does not retarget its running session.

Inspect a resulting local commit in the intended repository.

```sh
git show -s --format=fuller HEAD
git verify-commit HEAD
```

The first command reports author and committer. The second requires the expected
public verification key. Compare the signature's full fingerprint with your
configured signer. Missing/locked signing keys must fail the commit. Keep signing
required and resolve GnuPG access. Never retry unsigned to repair remote access.

## Disposable package check and synthetic walkthrough

A clean offline Linux package check on 27 December 2026 built local manager
package `0.29.6`, packed it with `--offline --ignore-scripts` and installed it
into a fresh npm prefix with a private home and
`--offline --ignore-scripts --no-audit --no-fund`. It skipped postinstall and
component provisioning. The table records the observed outcomes.

| Package-only check | Exit / observation |
| --- | --- |
| `gestalt version` | Exit 0. Identified the manager. |
| `gestalt path --json` | Exit 1. Installed context-mode plugin version could not be resolved, and no JSON was returned. |
| `gestalt doctor` | Exit 1. Reported missing components and Codex configuration issues. |
| `gestalt cli -- --account synthetic-account exec` | 1 / `MANAGED_UNSUPPORTED`, both before and after a synthetic configured marker. |
| `gestalt cli exec` after the synthetic marker | 1 / `DOWNGRADE_DENIED`. |
| Offline npm uninstall from the disposable prefix | Removed the command shim and retained the synthetic configured marker. |

This establishes local package installation/removal and refusal behavior only.
It does not establish Agents/context-mode adoption, Codex authentication or
native vault readiness. The marker was a synthetic negative-test fixture.
Operators must never create or remove it to enable account management. Removing
the npm package is not account forgetting, provider revocation or a profile
reset. Retain private state and resolve the documented setup diagnostics when
reinstalling. Do not erase state to make checks succeed.

The following source walkthrough exercises the separate synthetic lifecycle.

On Linux, from a clean source checkout with its declared dependencies and
Node 24+, run the following source tests.

```sh
TMPDIR=/tmp node --test --test-name-pattern='persisted deny fence' tests/codex-account-runtime.test.mjs
TMPDIR=/tmp node --test tests/account-vault.test.mjs tests/codex-account-manager.test.mjs
TMPDIR=/tmp node --test tests/account-lifecycle.test.mjs tests/github-account-manager.test.mjs
```

Read the executed scenario names and assertions, rather than treating an exit
code with no matched tests as success.

| Step | Exact scenario in the commands above | Expected observation |
| --- | --- | --- |
| Fresh disposable manager | `persisted deny fence protects real Bash/Node CLI, app-server and updater with no config mutation` | Build the current Node manager into a fresh fixture and execute it and the Bash entry. Explicit selection returns `MANAGED_UNSUPPORTED`. After the synthetic configured marker, launch/update returns `DOWNGRADE_DENIED`. Original configuration bytes remain unchanged. |
| Synthetic account setup | `host ChatGPT add activates the production L2 authority without leaking adapter results` | The production manager activates a fresh synthetic principal/slot, reports active/complete and releases its login scope. No provider secret enters the public result. |
| Reset sign-in state | `reauthentication pins the initiating account and advances its L2 generation` and `refresh cannot sign in again after logout or reauthentication-required metadata` | Fresh authentication retains the account/principal and advances generation. Refresh is refused after logout. Explicit sign-in is required. This is not a quota reset or counter erasure. |
| Failed authentication | `wrong verified identity preserves the previous binding` and `failed staging preserves the prior valid binding and sanitizes the native error` | Wrong-principal or failed staging cannot replace the original active credential or expose the provider error. |
| Removal | `forget invalidates queued and in-flight work, closes sessions and permanently tombstones the reference` and `rename and explicit default preserve authority; local deletion tombstones without claiming provider revocation` | Pending work loses authority, sessions close, the matching default clears and the local reference stays unusable. GitHub revocation is not claimed. |
| Restart/loss | `vault loss requires reauthentication and cannot recover from cached credentials or reuse an old reference` | Old credentials and restored metadata cannot revive authority. Recovery requires the appropriate explicit authentication/enrollment. |

These tests create and clean temporary registries, homes and synthetic
vault/provider primitives. They use no live credentials or provider operations.
Full source tests cover the remaining runtime policies. `/tmp` is used because
the private Linux registry checks trusted directory ancestry. An inherited
temporary root with untrusted ownership or writable ancestry can correctly
produce `REGISTRY_UNAVAILABLE`. A nested sandbox may remap `/tmp` ownership.
Run these fixtures on the authorized native test host in that case. Do not
relax the check or move a real credential store into temporary storage. This
walkthrough is neither a real OS-vault installation nor proof of installed
package adoption or live billing.

For a real legacy migration, stop all old relay/database consumers first. Retain
private backups with their modes and matched component identities. Preserve the
original API-key/ChatGPT login, `gh`, SSH, passkeys, Git settings and models. None
is automatically imported into managed storage. After interruption keep consumers
stopped until repaired or the secure legacy backup is restored. Never relabel a
managed history as legacy, copy authentication or remove the configured fence to
make an older manager launch. See [account troubleshooting](../troubleshooting.md#account-management-and-recovery).
