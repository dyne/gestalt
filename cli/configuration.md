# CLI configuration

For separate Codex billing, GitHub access and commit signing, read
[Accounts, repository access and signing](./accounts.md). Stock managed account
mode remains disabled pending native vault and isolation proof. Alternate
profile directories below do not establish that protection.

The manager has conservative defaults and uses environment variables for
repeatable overrides.

| Variable | Default | Purpose |
| --- | --- | --- |
| `CODEX_HOME` | `~/.codex-gestalt` | Isolated Codex profile |
| `GESTALT_HOME` | `~/.gestalt` | Runtime, Mobile package, and skill profile root |
| `GESTALT_MARKETPLACE` | `dyne/gestalt-agents` | Marketplace source passed to Codex |
| `GESTALT_MARKETPLACE_NAME` | `dyne-gestalt-agents` | Codex checkout directory name |
| `GESTALT_MOBILE_VERSION` | `latest` | npm version or tag installed by the manager |
| `GESTALT_BIN_DIR` | `~/.local/bin` | Installer destination for the manager |
| `GESTALT_INSTALL_BASE_URL` | `https://dyne.github.io/gestalt` | Manager install and self-update source |

## Alternate isolated profile

```sh
CODEX_HOME="$HOME/.codex-gestalt-lab" gestalt install
CODEX_HOME="$HOME/.codex-gestalt-lab" gestalt cli
```

Use the same override on later updates. Paths must be absolute and cannot be
`/` or your home directory.

## Startup instructions and retained threads

Codex selects `developer_instructions` using its native configuration precedence:
CLI overrides, closest trusted project, selected profile, then user defaults.
Gestalt preserves that selected value, including multiline text. Repository and
global `AGENTS.md` files keep their native scope. See the official
[configuration precedence](https://developers.openai.com/codex/config-basic/).

With compatible selected Agents package data and enabled, trusted hooks, Gestalt
adds its small versioned startup block on a fresh thread and eligible child
launch. Capability guidance stays separate and reflects the current optional
providers. Missing or incompatible package data follows a bounded legacy
fallback. Hooks or skill inclusion disabled by the user stay disabled. The skill
catalog locates workflows; full skill instructions are loaded when needed, and
listed tools still require task-specific readiness checks.

Resume, fork and runtime restart retain the thread's durable instruction bytes.
Updating a package does not migrate those bytes or add the block to every user
prompt. A legacy thread can therefore retain no startup block. In-place refresh
of inherited startup instructions is unsupported by this adapter: use a fresh
thread to assemble guidance from the current selected package. Named child roles
keep their native role-file instructions; the bootstrap grants no Org Plan
controller or reviewer duties. A current block already owned by the selected
role is reused. Ambiguous, changed or unavailable role metadata produces a
bounded diagnostic and omits new role delivery; it never rewrites the role file.

Gestalt does not set a replacement foundation or personality to install this
guidance. An explicitly configured `model_instructions_file` remains an advanced
user choice and replaces Codex's built-in foundation, unlike additive developer
guidance. See the official
[configuration reference](https://developers.openai.com/codex/config-reference/).

## Workspace and Git permissions

Setup selects `workspace-git` on Windows, Linux, and macOS. The profile extends
Codex's workspace sandbox, keeps workspace `.agents` and `.codex` read-only,
and makes `.git` writable so development sessions can branch and commit.
The profile denies reads from other filesystem roots by default and grants read
access to Codex's platform runtime paths. On Linux and macOS it explicitly
grants read-only access to `/usr`, `/var/log`, and `/opt`. Linux setup also grants
read access to the selected Codex executable so the sandbox can start it. Outbound networking
is enabled. If a Codex network proxy is active, public domains are allowed by
default. Existing domain rules and managed requirements still apply.

On Windows, the skill profile picker continues to a sandbox choice. **Elevated**
is highlighted by default. It temporarily grants broad filesystem reads for the
managed `workspace-git` permission profile. **MXC** uses the saved read rules and
requires MXC support on the device. Both choices keep the profile's write limits.
Gestalt checks that the chosen sandbox starts and blocks writes to the Codex
profile home before launching Codex. A failed check blocks the session.

Launches that skip the picker use Codex's configured backend. Windows setup
prefers MXC on compatible devices. Explicit backend flags, MXC feature
preferences and permission overrides skip the sandbox prompt. To require MXC
for one session, use
`gestalt cli -- -c windows.sandbox=mxc`. See the
[Windows sandbox guide](https://developers.openai.com/codex/windows/).

On a Windows device that needs the elevated backend, you can explicitly opt
into its required root reads for one session using the default `workspace-git`
profile. Run this from PowerShell.

```powershell
gestalt cli -- -c windows.sandbox=elevated -c features.prefer_mxc=false -c 'permissions.workspace-git.filesystem.:root=read'
```

This grants broad filesystem read access, potentially including other drives,
subject to the sandbox account's Windows permissions. The session keeps the
profile's write limits and runs the normal sandbox check. Your saved profile
retains its default root deny.

The default filesystem rules for sandboxed Codex commands are:

| Access | Paths |
| --- | --- |
| Read and write | The selected workspace, its `.git` directory, session scratch, system temporary directories, and the selected ccache directory. |
| Read-only | Workspace `.agents` and `.codex`, plus workspace metadata protected by Codex's built-in `:workspace` profile, such as `.aws` in current Codex versions. |
| Read-only | `CODEX_HOME` (default `~/.codex-gestalt`), `GESTALT_HOME` (default `~/.gestalt`), `~/.agents`, `~/.local`, `~/.config`, and Codex's platform runtime paths (`:minimal`). |
| Read and execute | On Windows, installed toolchains at `C:\msys64` and `C:\Program Files\Microsoft Visual Studio`, including their executables, DLLs, and other dependencies within those trees. |
| Read and execute | On Windows, installed per-user portable package directories under `%LOCALAPPDATA%\Microsoft\WinGet\Packages` and their command aliases in `%LOCALAPPDATA%\Microsoft\WinGet\Links`. |
| Denied by default | The filesystem root and paths outside those grants, including the rest of the home directory. |

Launch tools by absolute path or through your shell's `PATH`. Windows setup
adds the toolchain grants for install directories present at these locations.
After installing a portable WinGet tool, run `gestalt agents update` to refresh
the package grants.

On Windows the configured temp directory is `%LOCALAPPDATA%\Temp` and the
default ccache directory is `%LOCALAPPDATA%\ccache`. On Linux and macOS setup also
grants read-only access to `/usr`, `/var/log`, and `/opt`. Unix ccache uses the
platform cache directory, and setup grants writes to `$XDG_RUNTIME_DIR/ccache-tmp`
when configured. An existing `~/.ccache` takes precedence on every platform.

The profile defaults to `approval_policy = "never"`
and preapproves Gestalt-managed MCP tools. At launch, `gestalt cli` also
supplies `default_tools_approval_mode = "approve"` for the official GitHub app
when no explicit app approval default applies. GitHub per-tool rules take
precedence. Check the active approval policy and writable
roots with `/status`.

The manager migrates the dedicated profile away from legacy `sandbox_mode` and
`sandbox_workspace_write` settings while preserving unrelated configuration.
Gestalt Mobile selects `workspace-git` for new Codex sessions by default and
sends it to app-server as a named permission profile.

Setup creates ccache's standard cache directory when needed and grants
`workspace-git` write access to it. This includes an existing legacy
`~/.ccache` directory or the platform default, with support for an absolute
`XDG_CACHE_HOME` on Unix. Setup also grants
write access to the `ccache-tmp` subdirectory of an absolute `XDG_RUNTIME_DIR`
on Unix. If you set custom `CCACHE_DIR` or `CCACHE_TEMPDIR` values, point them
inside the workspace or another writable directory.

## Pin Mobile

```sh
GESTALT_MOBILE_VERSION="0.1.0" gestalt update
```

The Agents marketplace follows the version selected by Codex marketplace
upgrade. Gestalt Agents and its adapted context-mode runtime share one release
version.

## Supervision compatibility

Before launching Codex or Mobile, `gestalt doctor` reads two small local release
manifests: the Agents marketplace manifest and Mobile's installed package
manifest. The probe is offline and read-only. It checks supervision contract
version 1 and the capabilities needed for `supervision-start`, wait and
checkpoint tools, stuck-agent capacity recovery, controller status, canonical
agent identity, session verdicts, acknowledgement-safe drafts, and the Org Plan
contract. It never opens a session, prompt, Org Plan body, transcript,
credential store, or lease ID.

`ready (v1; offline manifests)` means the installed components agree. `UNAVAILABLE`
means a release did not publish its manifest; `INCOMPATIBLE` means a manifest is
malformed, stale, or lacks a named capability. The usual upgrade recovery is:

```sh
gestalt update
# then restart Gestalt Mobile
```

The manager continues its normal download and validation path; doctor never
downloads or silently changes a component.

The optional L1 model-policy check adds **SUPPORTED**, **LEGACY**, or
**INCOMPATIBLE** diagnostics. Supported means schema/configuration agreement,
with runtime enforcement unavailable; legacy packages retain base supervision.
New matched packages report **configured compatibility**, which lets existing
v1 plans run with explicit validated launch settings and controller ownership.
Their optional `MODEL_POLICY_ASSURANCE: runtime-attested` declaration remains
strict and blocked on adapters without receipts. Missing attestation does not
become another ordinary execution approval. Doctor validates declarations only;
it cannot establish child execution, review or checkpoint success.
An upgrade or rollback of only one package can be incompatible. See the
[manifest contract](../reference/supervision-capabilities.md) for exact scope,
setup rollback, and generated-role limitations.

## Verify the installation you will run

Run these read-only commands with the same `CODEX_HOME` and `GESTALT_HOME`
overrides used for installation:

```sh
gestalt version
gestalt path --json
gestalt doctor
```

Check the exit status before parsing output. A local install before Agents setup,
or a global install with scripts skipped, can report its version while
`path --json` exits nonzero without JSON because context-mode has not been
installed. Global npm installs with lifecycle scripts allowed automatically
set up Agents. Complete that setup only if it was skipped or failed.
Doctor can also fail for missing components
or Codex configuration. Complete the [normal setup](../start/install.md#install-with-npm)
in the intended profile and repeat the checks. See the
[disposable package check](./accounts.md#disposable-package-check-and-synthetic-walkthrough).

Successful version/path output identifies installed artifacts, rather than a
sibling source checkout. Doctor inspects installed package declarations; it does
not prove runtime model enforcement or production behavior. Source tests and
documentation builds validate their own candidate only. To establish installed
behavior, use a fresh isolated installation of the pinned candidate, verify
package identities and capabilities there, and retain its actual checks.

Successful setup records manager version/source digest, delegated setup digest,
and config/hooks/role-file digests in
`<CODEX_HOME>/.gestalt-setup-provenance.json`. This record describes setup-time
artifacts. Compare current bytes before reuse; it does not attest a running
session or later edits. Its `runtimeEnforcement` field remains false.

## Compatible rollback

Before an intentional update, close affected sessions and retain a known-good
copy of the manager executable plus the dedicated Codex and Gestalt homes with
their modes. Keep the matched Agents/context-mode and Mobile revisions together.
A backup can contain credentials and session data; keep it private.

If an update fails, distinguish the manager's config rollback from package
rollback: the setup stage restores previous config, but does not undo downloaded
packages. There is no manager rollback subcommand. Restore the known-good
manager and matched isolated homes together using your normal backup procedure,
then run `gestalt doctor` and restart Mobile/new sessions. Pinning only
`GESTALT_MOBILE_VERSION` does not pin Agents and cannot establish compatible
rollback. Verify the restored manifests; do not edit them to claim support.
Legacy pairs keep base supervision without silently acquiring model policy.

With an Agents installation that provides `org-plan role-settings`, the CLI
and Mobile share `$GESTALT_HOME/org-plan-models.json` (normally
`~/.gestalt/org-plan-models.json`). Edit either role independently:

```json
{
  "executor": { "model": "gpt-6.2-sol", "reasoningEffort": "medium" },
  "terminalReview": { "model": "gpt-6.2-astra", "reasoningEffort": "high" }
}
```

Run `codex debug models` to find supported IDs and thinking depths. Explicit pairs
in the plan take precedence. Run `org-plan role-settings PLAN L1_ID` or
`org-plan role-settings PLAN --terminal` to see the selected pair.

## Transfer skills between installations

Export user skills, Gestalt-managed skills, Codex-profile skills, and
global skill profiles into one portable archive:

```sh
gestalt skills-export ~/gestalt-skills.tar.gz
```

On another installation, import the archive with the target installation's
normal `HOME`, `CODEX_HOME`, and `GESTALT_HOME` values:

```sh
gestalt skills-import ~/gestalt-skills.tar.gz
```

Import validates the archive before writing, rejects links and unsafe paths,
merges archived skill directories without deleting unrelated skills, and
atomically replaces matching profile files. Absolute profile paths under the
three exported skill roots are rewritten for the destination installation.
Codex system skills and versioned plugin caches are not archived because
`gestalt install` or `gestalt update` recreates them; profiles referring to
plugin skills retain their paths for Mobile's normal version-rebinding logic.
