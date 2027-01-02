# Gestalt CLI

`gestalt` manages an isolated Codex profile and its Agents and skills. Existing
Linux and macOS installations can also manage the Mobile relay. Run
`npx gestalt` from your local npm project to see the command forms. You can
prefix the commands below with `npx` when using a local npm install.

The native Windows x64 build supports CLI launch and resume,
AppServer, Agents/context-mode setup, skills, scratch handling and optional
Serena. Playwright/Chrome and Mobile hosting are deferred on native Windows. The
shared command help includes the existing Unix routes. Check
[installation requirements](../start/install.md#install-with-npm) before
running Gestalt on Windows.

## Commands

| Command | Effect |
| --- | --- |
| `gestalt install` | Install or reconcile Agents, context-mode, profiles and optional skills. Adds Mobile on Linux and macOS |
| `gestalt agents install` / `gestalt agents update` | Set up or refresh only Agents and context-mode |
| `gestalt update [COMPONENT]` | Update Gestalt, Codex, and installed optional components, or select one component |
| `gestalt codex version\|doctor\|update` | Inspect or update the Codex installation Gestalt selects |
| `gestalt update-restart` | From a supported Unix Mobile session, update and gracefully restart Mobile |
| `gestalt cli [args…]` | Launch Codex with the isolated Gestalt home |
| `gestalt cli --account list` | List local Codex logins and their status on Unix |
| `gestalt cli --account NAME [args…]` | Use a [named login](./accounts.md#use-multiple-codex-logins-on-one-host) or add one with `login --device-auth` |
| `gestalt source-excludes` | Print the shared source-discovery exclusions as a JSON array of directory suffixes |
| `gestalt serena install` | Prepare the optional managed Serena release |
| `gestalt serena update [VERSION] [--prune-offline]` | Update Serena and optionally remove inactive releases after shutdown |
| `gestalt serena version` | Print the installed Serena version without startup |
| `gestalt serena doctor [--cwd ROOT] [--json]` | Check install, connection, and optional project language readiness |
| `gestalt serena index --cwd ROOT` | Explicitly warm native project caches |
| `gestalt serena mcp --cwd ROOT` | Start Serena's workspace MCP connection over stdin/stdout |
| `gestalt serena help` | Show Serena installation and startup commands |
| `gestalt playwright update [VERSION] [--prune-offline]` | Reuse a matching release or update Playwright. Idle updates remove inactive releases. After all clients stop, `--prune-offline` overrides stale leases |
| `gestalt mobile [args…]` | Launch Gestalt Mobile and forward its options on Linux or macOS |
| `gestalt path [NAME\|--json]` | Resolve managed executable, plugin, and runtime paths |
| `gestalt doctor` | Check paths, prerequisites and locally detected components |
| `gestalt version` | Print the manager version on the first line, followed by component status |
| `gestalt skills install` | Install or reconcile only the optional Dyne.org collection |
| `gestalt skills update` | Update only the collection, preserving profiles and unrelated skills |
| `gestalt skills status [--json]` | Read collection version, revision, integrity and recovery action |
| `gestalt skill-profiles` | Create or edit skill profiles for the current workspace |
| `gestalt skills-export [ARCHIVE]` | Export installed skills and skill profiles to a portable `.tar.gz` archive |
| `gestalt skills-import ARCHIVE` | Merge a validated skills archive into this installation |
| `gestalt scratch --help` | List the read-only inspection and explicit offline recovery commands |
| `gestalt clean [--cwd ROOT] [--apply]` | Preview or remove old temporary data on Linux |
| `gestalt help` | Print command help |

Run `gestalt help cli` for launch flags or `gestalt help skill-profiles` for the
editor and inspection commands. The launcher shows the workspace, account and
enabled counts. On Linux and macOS, **Tab** switches between available local
logins when more than one is available. Windows keeps its sandbox confirmation.

Gestalt remembers the highlighted profile and sandbox for each workspace after
discovery. The previous login is highlighted when you open the account menu.
Selecting a different login requires confirmation. Explicit profile flags skip
the picker. Preferences stay in hidden JSON files beside the profiles and are
excluded from profile exports.

### Inspect saved skill profiles

```sh
gestalt skill-profiles list --json
gestalt skill-profiles show development
gestalt skill-profiles validate development
gestalt skill-profiles diff development research
```

All four commands accept `--json`. Only `validate` queries Codex. It exits with
status 1 for missing skills or discovery warnings. `diff` compares saved paths,
names, enabled states and Mobile browser consent. Differences return status 0.

Open **Manage skill profiles** from the startup picker or run `gestalt skill-profiles`.
Use the arrow keys to move, **Space** to toggle a skill, and **/** to filter by
skill name or description. **Ctrl+O** switches profiles and **Ctrl+S** saves.
The first save asks for a profile name. The manager and Mobile share
`$GESTALT_HOME/skill-profiles/` (default `~/.gestalt/skill-profiles/`).
A custom home has its own profiles. Press **Ctrl+O**, choose **Import from
~/.gestalt** and enter a saved profile name to preview it. Review the selection
and browser setting, then press **Ctrl+S** and choose a destination name.
The original file remains in the default home.
`--skill-profile` selects skills. The browser checkbox records Mobile consent.
For CLI browser access, select a Codex `--profile` as described below.

Source walkers can read `gestalt source-excludes` once and prune matching
directories before descent. Match literal path components at any depth.
For example, `target` matches a directory named `target`, and `.yarn/cache`
matches that pair of components while leaving `.yarn/patches` visible.
Apply the source tree's own ignore rules as well.

## Give the current supervisor an Org Plan goal

Run `gestalt cli /org-plan-goal ".gestalt/my plan.org"` in PowerShell or a Unix
shell. Paste the printed line into the current Codex conversation to activate
its native thread goal. An agent can also run the command to obtain the objective.
Inside an already-running Gestalt CLI conversation, enter
`!gestalt cli /org-plan-goal ".gestalt/my plan.org"` to share the generated
text with the current agent. Then ask it to set that thread goal, or paste the
printed `/goal` command yourself.

## Launch Codex

```sh
npx gestalt cli
npx gestalt cli --help
```

On native Windows x64, use `gestalt.cmd cli` from PowerShell or cmd if the shell
needs the explicit npm shim. After you select a skill profile, choose **Elevated**
(the default) or **MXC** (experimental). Gestalt checks the selected sandbox
before it opens Codex in the same console. The choice applies to this session.
See [Windows sandbox permissions](./configuration.md#workspace-and-git-permissions).

Put `--` before the Codex arguments to forward them in order. With the npm
launcher, put `--skill-profile NAME` or `--no-skill-profile` before that
separator. Use Codex's `-C` or `--cd` to set the working directory after it.
Gestalt still applies its managed launch configuration.

```powershell
npx gestalt cli -- resume --add-dir "D:\libwinsearch-fixture"
```

`gestalt cli -- app-server --stdio` starts Codex's stdio AppServer. Codex
receives any later `--` as part of its arguments.

Before launch, the command verifies that the prepared context-mode runtime and
native MCP bridge match the installed plugin version. It exports
`CODEX_HOME=~/.codex-gestalt` and `GESTALT_HOME=~/.gestalt` only for the child
process. Your current shell and default Codex profile are unchanged.

The `context-mode@dyne-gestalt-agents` plugin source is intentionally shown as
disabled. Gestalt Agents keeps that package as the implementation source and
registers one native `context-mode` MCP launcher instead. Enabling the plugin
by hand can create a second, incorrectly launched MCP server.

## Optional managed browser

This route applies to Linux and macOS.

Install the package explicitly:

```sh
gestalt playwright install
gestalt playwright doctor --json
```

On Debian and Debian-derived Linux systems with `amd64` packages, `install` also
installs Google Chrome system-wide if no Chrome or Chromium executable is found.
It downloads Google's stable `.deb` into a private temporary directory, runs
`sudo apt-get install -y` (or `apt-get` directly as root), verifies the binary with
`--version`, and removes the download. Sudo may prompt for your password. An
existing browser is left in place. Repeating `install` retries missing Chrome
without reinstalling an already validated MCP package. Other operating systems
and architectures require a separately installed browser. `update`, `doctor`,
MCP startup and browser sessions never install Chrome.

On Linux, Gestalt also checks the Chromium snap launcher at
`/snap/bin/chromium`. If doctor reports `chrome.ready: true` and
`package-absent-or-invalid`, run `gestalt playwright install` to repair the
managed MCP package. Then run `gestalt playwright doctor --json --launch` to
test a browser launch.

For native Codex profile-v2, create `~/.codex-gestalt/browser.config.toml`
(or `$CODEX_HOME/browser.config.toml` when using another Gestalt Codex home):

```toml
[mcp_servers.gestalt-playwright]
enabled = true
default_tools_approval_mode = "approve"
```

Then select it with `gestalt cli -p browser -C /absolute/project`. This named
profile format is exercised against Codex 0.160.0. Gestalt supplies the managed
launcher for the session; this sparse example is intended for `gestalt cli`.
No selected profile, an absent enabled setting, legacy profile syntax, or an
effective explicit `enabled = false` leaves managed browser access off. Native
project/session override precedence remains in effect. Missing skills, package,
Chrome or supported runtime interfaces leave the capability unavailable.

Gestalt preapproves tools from its managed MCP servers: Serena, Playwright,
and its own context-mode launcher/plugin. The effective server default is
`default_tools_approval_mode = "approve"`. Existing per-tool approval overrides
on those servers are normalized to `approve` too, so an old `prompt` entry
cannot defeat that default. Keep `approval_policy = "never"`: preapproval does
not require interactive requests. Server enablement, tool allow/deny lists,
per-tool `enabled = false`, profile consent, native permissions and shell/browser
sandboxes are preserved. A third-party transport using a reserved server name is not trusted.

On Windows and Unix, a local `gestalt cli` session also defaults the connected
GitHub app to `approve`, so it can write with `approval_policy = "never"`.
Gestalt targets the official connector ID
`connector_76869538009648d5b282a4bb21c3d157` at launch. You can keep your
existing `config.toml`. Explicit app approval settings,
disabled apps, individual tool rules and GitHub account permissions still apply.

This is applied to the effective runtime configuration, not just `config.toml`.
The interactive launcher injects it into fresh/resumed sessions and into the
dedicated runtime recreated at a browser activation boundary. `gestalt mobile`
provides a private Codex launcher that normalizes native `config/read` results
and the final `thread/start`, `thread/resume` and `thread/fork` MCP overrides,
including tables generated dynamically by Mobile. Other native commands and
approval/elicitation messages pass through unchanged. The launcher never changes
`approvalPolicy`, `permissions`, `sandbox`, or browser enablement.

After updating the manager, restart `gestalt mobile` to load the launcher, or
restart `gestalt cli -p browser` and resume the conversation. Already-running
Codex processes retain their old tool policy; resuming a thread already loaded
in that same process does not replace its MCP configuration. The existing
owned-runtime activation/recreation boundary applies the new configuration while
retaining the persisted thread. Existing shell/browser state is not deleted, and
browser-off profiles remain off. Launchers under `$GESTALT_HOME/run/codex-approval.*`
are small private executable records; retain them while their Mobile process is
running. Directly invoking a separately installed Mobile executable bypasses this
manager launch policy; start it with `gestalt mobile`.

Opt-in permits access; it does not launch Chrome. In an opted-in interactive
session the root supervisor uses the fixed `gestalt_managed_playwright` tool:

```json
{"action":"start"}
{"action":"status"}
{"action":"stop"}
```

`start` initially reports pending. At the next root turn, once all active turns
are idle, Gestalt restarts only its dedicated Codex backend and resumes the
same persistent thread with the stdio MCP configured. The native terminal
frontend remains attached through a private Unix socket. Read-only package and
Chrome checks and a connected expected tool catalog precede browser guidance.
Failed checks keep chat and unrelated MCPs usable. `stop` releases the owned
browser at the same supported boundary. Repeated requests are idempotent.
Fresh managed sessions and compatible managed resumptions/forks start idle;
children and native title-generation threads cannot take lifecycle ownership.
Codex 0.160.0 cannot attach new dynamic lifecycle tools when resuming/forking an
ordinary saved thread. Those conversations remain usable with browser access
unavailable; start a fresh opted-in interactive session for managed browser
controls. Older or incompatible managed tool schemas use the same safe fallback.
Gestalt records compatible controls only after native fresh-thread creation
accepts them; the record never replaces current profile consent.
Ending the CLI tears down its owned
runtime and MCP processes while preserving workspace Chrome state.

For another Chrome executable, put the operator-selected path in the profile:

```toml
[mcp_servers.gestalt-playwright]
enabled = true
default_tools_approval_mode = "prompt"
args = ["playwright", "mcp", "--executable-path", "/absolute/path/to/chrome"]
```

Runtime requests accept no command, environment or executable path. The launcher
uses the canonical CLI workspace and its private managed browser profile; it
never uses the personal Chrome profile. A busy workspace remains owned by its
existing browser session. Close or release that session; do not delete live
Chromium locks. Package updates and shutdown preserve cookies.

An Org L1 may declare `- Managed MCP :: playwright`. The root binds a validated
plan already cataloged under this workspace's `.gestalt/`, for example
`{"action":"bind_plan","plan":"browser-task"}` for `browser-task.org`.
`status` returns the current host catalog of bounded plan IDs. The persisted
tool schema does not freeze that catalog, so compatible resumed sessions can
bind newly created plans. The host derives the active WIP requirement from that
bound plan. Removing the
requirement or completing the milestone releases availability at the next
running root turn. Binding neither installs anything nor resumes paused work,
and a declaration never overrides profile consent. Unknown plan IDs are
rejected; arbitrary paths are not accepted.

Ordinary MCP approvals and the shell sandbox configuration are preserved.
The host MCP has the host user's filesystem authority; shell writable roots do
not confine browser tools. Chrome retains its own sandbox, uses a browser pipe,
and runs headless by default. The managed allowlist excludes server JavaScript,
page evaluation, installation and page-supplied WebMCP tools. No HTTP MCP/CDP
listener or nested `codex sandbox` is introduced.

Explicit user `--remote`, `--no-daemon`, `--worktree` and noninteractive
`exec`/`review` retain their native behavior and do not enter this managed
interactive runtime. Their managed browser capability stays unavailable. The
ordinary launch path still supports unrelated Serena preparation.
`GESTALT_PLAYWRIGHT_READY_TIMEOUT_MS` bounds individual browser readiness
operations (100–60000 ms, default 5000), independently of other capability discovery.

## Optional workspace semantics

On Windows x64, `gestalt serena install` installs the private runtime and
registers a standard Codex MCP server named `serena`. Existing Codex
configuration for that server name is preserved. The Windows commands also
support version reporting, update, doctor, indexing and direct MCP stdio.
See [Windows Serena installation](../start/install.md#windows-x64).

On Linux and macOS, the CLI selects the managed Serena connection per session.

```sh
gestalt serena install
gestalt cli -C /absolute/project/path
gestalt serena doctor --cwd /absolute/project/path --json
```

For an MCP client that needs an explicit launcher, use
`gestalt serena mcp --cwd /absolute/project/path`. This starts a stdio connection;
Codex and Mobile manage it automatically for sessions that select Serena.
Run `gestalt serena help` to see all commands. If an older installed manager
does not recognize `serena`, update the manager before installing the capability.

When the selected Gestalt plugin includes `gestalt:serena` and Serena is installed,
the CLI adds a session-only `gestalt-serena` connection bound to the selected
directory. Named profiles and skill exclusions apply. Sessions and child agents
receive the same conditional guidance; resume checks the current installation
again. Launch never installs or updates Serena and never rewrites global Codex
configuration.

The connection exposes a validated tool catalog. Verify a successful
`get_symbols_overview` on a current source file before relying on language
semantics or editing. The first native call starts the backend with that call's
effective sandbox policy. Missing tooling, a failed connection or language
service, denied approval, and read-only cache bootstrap all fall back to native
code tools.

Use scoped `rg` and current source reads to discover references, verified Serena
for semantic work in the active project, and context-mode to analyze large output. Serena always uses Codex context and
editing mode; session approvals and permissions still govern every call. The
manager defaults Serena tools to `approve` in `never` sessions, preserving
explicit server and per-tool overrides. Collaboration plan mode also
prohibits editing through agent instructions.

With `approval_policy = "never"`, explicit tools that require a prompt are denied.
Gestalt supplies this Serena default automatically; it can also be configured in
a named profile:

```toml
[mcp_servers.gestalt-serena]
command = "/home/you/.local/bin/gestalt"
args = ["serena", "mcp", "--cwd", "/absolute/project/path"]
default_tools_approval_mode = "approve"
```

Use your absolute manager and project paths. This approves tool dispatch,
including editing; it grants no filesystem or network permissions. Native
sandbox restrictions still apply. Existing per-tool approval overrides are
preserved: for example, `approval_mode = "prompt"` under
`[mcp_servers.gestalt-serena.tools.replace_symbol_body]` still denies that edit
when session approval is `never`, while approved semantic reads remain usable.

`gestalt doctor` checks Bubblewrap (system or Codex-bundled), Linux user-namespace
settings, and a bounded native Codex sandbox probe. `gestalt serena doctor`
includes this evidence in its `sandbox` JSON field and stops before MCP startup
if the probe fails, with the original sandbox diagnostic. The checks report
Ubuntu AppArmor restrictions without changing system settings.

Native Serena state stays in the selected project's `.gestalt/serena`. An
operator doctor result describes its diagnostic process, not the effective
permissions or language readiness of a later session. See
[Serena troubleshooting](../troubleshooting.md#serena-installation).

## Launch Mobile

The Mobile launch route applies to Linux and macOS. The manager creates
`~/gestalt` if needed and uses it as the default workspace root. Pass
`--cwd` to select another directory.

```sh
npx gestalt mobile
npx gestalt mobile --cwd "$HOME/devel" --port 3000
npx gestalt mobile --cwd "$HOME/devel" --skills focused
```

Every option after `mobile` is passed to `gestalt-mobile`. See [network
deployment](../mobile/deployment.md) before using a non-loopback listener.

## Resolve managed paths

Use the manager instead of reconstructing paths below versioned npm or Codex
plugin-cache directories:

```sh
gestalt path mobile
gestalt path bin
gestalt path context-mode-cli
gestalt path org-plan
gestalt path context-mode
gestalt path context-mode-plugin
gestalt path --json
```

`context-mode` resolves its prepared runtime; `context-mode-plugin` resolves
the installed plugin source. `bin` is the stable command directory,
`~/.gestalt/bin` by default; `context-mode-cli` and `org-plan` print the public
launchers in that directory. Setup refreshes these launchers on updates and
keeps one prepared context-mode runtime, without a version history.
Sessions launched by Mobile also receive
`GESTALT_MOBILE_BIN`, `GESTALT_CONTEXT_MODE_RUNTIME`, and the corresponding
plugin-root environment variables. The command remains the portable discovery
surface for both interactive shells and executors.

## Refresh the installation

```sh
gestalt update
gestalt update --help
```

On native Windows, `gestalt update` refreshes the available core and reports
deferred components. `gestalt update gestalt` selects the Gestalt core group.
Use `gestalt update serena` or `gestalt serena update` to update Serena
separately. Selecting Playwright or Mobile explicitly is rejected before setup
writes. Use `gestalt agents update` for only Agents and context-mode, or use the
skills commands for collection-only maintenance. Start a new Codex session
after updating so it discovers the new skill and runtime state.

`gestalt version` and `gestalt doctor` print the Codex launcher selected with
the Gestalt session's PATH. On Windows, version reporting can use the npm
package manifest. Run `gestalt codex version` to execute that launcher, or
`gestalt codex doctor` for Codex's own installation and update checks.

`gestalt codex update`, `gestalt update codex`, and the default `gestalt update`
install or update npm-managed Codex under `$GESTALT_HOME/codex-cli`. Gestalt and
Mobile use that user-owned copy on subsequent launches. Standalone `codex` in
your shell still follows your PATH. Other installations use the selected Codex
CLI's built-in updater when available. For a project dependency or npm exec
cache, update the dependency or select a regular installation first.

A fresh default install records the full Git commit of the latest stable
Gestalt Agents release in Codex's marketplace configuration on all platforms.
Codex can still check the marketplace in the background. Those checks use
the recorded commit even after a merge or a new release. Running
`gestalt agents install` again keeps that commit. For an older installation
with a floating marketplace and an existing checkout, it records the commit
already on disk. To move to a newer release, run `gestalt agents update` or
a manager update that includes Agents. Explicit marketplace refs and custom
sources keep their configured behavior.

On Linux and macOS, the update upgrades `dyne/gestalt-agents`, reruns its required setup script, verifies
the context-mode runtime and complete `$gestalt:*` app-server skill catalog,
updates the stable `$CODEX_HOME/bin/org-plan` helper, and installs
`gestalt-mobile@latest` under the Gestalt home. It also validates and refreshes
the independent optional collection under `$CODEX_HOME/gestalt-skills`.
A collection failure makes the update fail; update-restart
then keeps Mobile running. Finish active plans before an explicit Agents update,
which replaces shared files. Start a new session to load the updated catalog. By default it also
updates installed Serena and Playwright through their managed release installers.
Optional components that are not installed are reported as skipped.

For an npm-owned installation, update the command with npm. The manager
preserves npm-owned files and prints the npm upgrade command. Restore an earlier
compatible npm command using the [rollback guidance](../start/install.md#upgrade-or-roll-back-an-npm-installation).

For a standalone Unix installer installation, `gestalt update` and
`gestalt update gestalt` update the manager first.
When its contents change, the updater replaces itself with the new manager
process before updating the remaining components. It preserves the selected
component group and skips a second manager download.
An already-current manager continues directly. Detached `update-restart`
workers use the same handoff and retain their restart lock until completion.

On Linux and macOS, use one component name to limit the update:

| Component | Scope |
| --- | --- |
| `all` | Gestalt core, Codex, and installed Serena and Playwright (default) |
| `gestalt` | Manager, Agents, optional skills, Mobile, context-mode, and generated profiles/helpers |
| `codex` | The selected Codex CLI, using its built-in updater |
| `mobile` | Gestalt Mobile package only |
| `serena` | Latest stable Serena with its private managed uv and Python tooling |
| `playwright` | Stable managed Playwright MCP package |

```sh
gestalt update gestalt
gestalt update serena
gestalt update playwright
gestalt update --component playwright
```

Explicitly selecting `serena` or `playwright` installs that component if absent.
The `--component NAME` form is equivalent to a positional component name.
Node, npm, and system language servers remain managed by their own installers.
Release validation still applies to managed component updates.

When you are already working in a supported Unix session opened through Gestalt Mobile, use:

```sh
gestalt update-restart
```

The Mobile configuration menu's **Upgrade** action runs `gestalt update-restart mobile` to update only the Mobile package.
The command schedules the update outside the current Codex process. Mobile
continues running if any update step fails. After a successful update it shuts
down gracefully, closes its Codex children, and restarts with the same working
directory and command-line options. The browser reconnects to the relay and the
durable sessions remain available. Progress is written to
`$GESTALT_HOME/update-restart.log`.

`update-restart` also accepts the same optional component selector when called
from a managed Mobile session. Any failed component update prevents the restart;
completed component updates are retained and the error is recorded in the log.

The command is intentionally available only to sessions launched by
`gestalt mobile`; it will not guess at or terminate an unrelated process.

For collection-only maintenance, use `gestalt skills install` or
`gestalt skills update`; these do not reinstall Agents or Mobile.
`gestalt skills status [--json]` and `gestalt doctor` use the same local integrity
check. Status exits zero only for a ready collection, and nonzero for missing,
damaged, busy or recovery-required state. Help and status perform no download,
installation, recovery or profile write. See [optional skills](../agents/skills.md#optional-dyneorg-collection)
for activation, collision handling, portable transfer and release rules.

## Clean old temporary data

```sh
gestalt clean
gestalt clean --aggressive --apply
gestalt clean --cwd /path/to/workspace --workspace-only --older-than 14
```

On Linux, `gestalt clean` previews candidates by size. `--apply` removes them
and reports the estimated allocated space recovered. The workspace scan always
defaults to `~/gestalt`, regardless of the directory where you run the command.
It looks for old entries in workspace `tmp`, `temp`, `.tmp`, and `.temp`
directories and for legacy temporary names. The system scan covers recognized
Gestalt leftovers in `/tmp` and `/var/tmp`. `--workspace-only` limits the scan
to the selected workspace.

When the installed Gestalt Mobile supports database compaction, the same run
reports unused space in the relay database for `--cwd`. With `--apply`, it
compacts the database after the temporary directory scan. The database keeps its
session records. For a Mobile instance started with a custom `--data-dir`, run
`gestalt-mobile state compact --data-dir <path> --apply` with that data directory.

The minimum age is seven days. `--aggressive` reduces it to one day and includes
private `tmp.*` and `tmp-*` directories in system temp. `--older-than DAYS`
overrides the age. Recent activity anywhere inside a candidate keeps the whole
candidate. Cleanup protects tracked files, Git checkouts inside temporary trees,
mounted filesystems, managed session scratch, and paths held by visible running
processes. Close applications using the temporary data before applying the cleanup.

Mobile session folders have a separate cleanup path. With a matching Mobile installation,
`gestalt clean` checks the saved roster and completed Forget records for owners under
`tmp/sessions`. Use `--data-dir DIR` to include a custom relay database.
The preview identifies forgotten owners. `--apply` uses Mobile's filesystem cleaner,
which rechecks session protection, leases and ownership during removal. A newer session
in the same workspace retains its own folder. The age threshold and byte estimate
above apply to ordinary temporary files.

## Inspect retained scratch state

Start with `gestalt scratch --help`. Use the read-only command matching the
reported issue. For an owner-scoped inspection, pass the reported owner ID
and the workspace path.

```text
gestalt scratch inspect --cwd ROOT --owner ID
```

Recovery requires the current inspection token and an operator's explicit
confirmation that every runtime and tool using that owner has stopped.
Recovery preserves payload and provider history. An unknown ownership result
means Gestalt retained the affected state for review. See
[troubleshooting](../troubleshooting.md#an-update-fails-or-retains-state) before
retrying or removing retained files.
