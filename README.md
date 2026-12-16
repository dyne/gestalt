# Gestalt documentation

This repository hosts the VitePress documentation for Gestalt Agents and
Gestalt Mobile. It also contains the one-line installer and the `gestalt`
manager CLI.

See [cross-repository checks](docs/integration-checks.md) for testing the
manager against specific Agents, Mobile and optional skills revisions.

## Install the manager

Install the public npm package to run the same standalone manager as the Bash
installer.

```sh
npm install -g @jaromil/gestalt@latest --foreground-scripts
gestalt cli
```

On Linux and macOS, the manager requires Bash, Node.js 24 or newer, and the
Codex CLI. When npm allows install scripts, a global install sets up or updates
Gestalt Agents and its context-mode runtime in the isolated profile. With npm
12, run
`npm install -g @jaromil/gestalt@latest --foreground-scripts --allow-scripts=@jaromil/gestalt`.
Run `gestalt install` to add Mobile and the optional skill collection, or
`gestalt agents install` to retry the Agents setup on its own. See
[npm release operations](docs/npm-releases.md) for packaging, trusted
publishing, and first-publication setup.

## Develop and publish the site

```sh
npm ci
npm test
npm run test:package
npm run build
```

Use `BASE_PATH=/gestalt/ npm run build` to build for the production subpath.
Pushes to `main` run `.github/workflows/deploy-pages.yml`. In the repository
settings, set **Pages → Build and deployment → Source** to **GitHub Actions**.
The workflow reads the Pages base path from `actions/configure-pages`, runs
the shell tests, builds the site, and deploys the resulting artifact.

## Manager permissions

The manager defaults to the `workspace-git` profile on Windows, Linux, and
macOS, with command approvals disabled. The profile allows writes to the
workspace, its Git metadata, and the system temporary directory. The isolated
Codex profile, Gestalt runtime, and user skill roots are read-only. Network
access and loopback listeners are available for local HTTP servers and
Playwright. See the
[default access rules](cli/configuration.md#workspace-and-git-permissions).

## Serena and clangd

Managed Serena stores clangd compilation database caches under
`<workspace>/.gestalt/serena/clangd/<source-name>-<path-hash>/cache/`.
The hash keeps databases from equally named source directories separate.
On Linux and macOS, workspace preparation refreshes managed copies of
`compile_commands.json` and selects them through clangd's isolated user
configuration. Relative working directories resolve against the original
database.

Restart managed Serena sessions and indexing commands with the updated
manager to use these copies. Gestalt leaves existing source-tree caches in
place and preserves project `.clangd` database selections and their path
conditions. Explicit `CompilationDatabase: Ancestors` fragments and manually
maintained user configuration retain clangd's native lookup and cache behavior.

## Managed Playwright

### Install and check the package

Playwright MCP is optional. It requires Node.js 20 or newer and npm.
Run `gestalt playwright install` to install it, or specify a version with
`gestalt playwright install 0.0.83`. The update command,
`gestalt playwright update [VERSION]`, validates a release before activating
it atomically. Updates remove recognized inactive Playwright releases when
idle. If a browser or launch check is using the installation, the next idle
update retries cleanup. Failed staging leaves the active release in place.

`gestalt update` updates Playwright when it is already installed. Use
`gestalt update playwright` to install or update it explicitly. Gestalt
disables dependency lifecycle scripts and browser download hooks, verifies
registry integrity through a locked `npm ci`, and checks the upstream CLI
and MCP tool catalog before activation.

Install and maintain Chrome or Chromium separately. Gestalt looks for
`/opt/google/chrome/chrome` and the usual `/usr/bin/google-chrome[-stable]`
and `/usr/bin/chromium[-browser]` paths on Linux, and for Google Chrome or
Chromium under `/Applications` on macOS. Use
`gestalt playwright doctor --json --executable-path /absolute/path` to check a
different installation. Paths with spaces are supported. The browser must
identify itself as Chrome or Chromium 120 or newer.

`gestalt playwright doctor --json` checks the package, Node.js, and browser
prerequisites without changing local state. Add `--launch` to test a disposable
local page using the installed browser and a temporary profile. The result
reports `browserTest` as `passed`, `failed`, or `not-run`. If Chrome is missing
or incompatible, install or update it separately. On Linux, Gestalt keeps a
directory descriptor open for Chrome and Playwright sockets so long session
paths fit within Unix socket limits.

### Connect a client

`gestalt playwright version --json` reports installation metadata under
schema version 1. It includes the package version, registry integrity,
release path, locked dependency digest, executable digest, Node.js
requirement, and standard tool catalog. Clients should connect through the
manager launcher and use the installed version.

The trusted host starts the stdio process with
`gestalt playwright mcp --cwd /absolute/project`. It can pass
`--executable-path /absolute/chrome` to select an installed browser. The client
integration owns profile consent and supervisor or plan activation.
Available tools include navigation, form interaction, snapshots,
screenshots, `browser_run_code_unsafe` for Playwright operations, and
`browser_evaluate` for page inspection. The manager reads tool schemas from
the connected package, including when a saved catalog predates code access.
Code runs with the host's authority and remains subject to client tool
approvals. Browser installation and page-supplied WebMCP tools are outside
the tool catalog.

The launcher talks to MCP clients over stdio and to Chrome through its
browser pipe. It accepts ordinary MCP calls without Codex-specific metadata.
The trusted host starts the process directly and owns its MCP filesystem
access. Chrome keeps its Chromium sandbox for browser execution. At the
Codex runtime boundary, Gestalt preapproves enabled tools from its managed
servers, including per-tool overrides, while respecting profile consent,
tool exclusions, session permissions, and `approval_policy = "never"`.
Other servers keep their own approval policies. Gestalt filters upstream
environment overrides and Node injection variables. Recreate running
runtimes after a manager update. See
[managed browser configuration](cli/index.md#optional-managed-browser).

For accessibility verification, use the connected Chrome. If a repository
runner expects a bundled browser, select the same installed Chrome with
`channel: 'chrome'` or its verified `executablePath`. Use `page.emulateMedia`
for media preferences and an attached Chrome DevTools Protocol session for
Chromium emulation. Keep that session attached while the overrides are active
and reset them after the check. Report whether you checked OS text scaling,
browser zoom, or screenshot pixel density.

### Workspace state and ownership

`gestalt playwright doctor --cwd /absolute/project --json` reports the
canonical workspace and its `state`, `userDataDir`, and `lease` paths without
creating them. State lives under
`$GESTALT_HOME/playwright/workspaces/<sha256-of-canonical-workspace-path>/`.
The host needs write access to that workspace state and read/execute access
to the managed release and Chrome. Workspace aliases share a profile.
Different canonical workspaces keep separate cookies, even when their
directory names match. Each managed connection uses its workspace profile.

Private package metadata lives under `$GESTALT_HOME/playwright` with
directory mode 0700 and file mode 0600. A concurrent installer returns a
bounded error. If an installer was killed, verify its processes have exited
before removing a stale `.install-lock` directory.

One browser owner holds a private atomic lease. If the lease is busy,
Gestalt returns a bounded error and leaves the existing session running. A
lifetime pipe lets the supervisor reap the owned process group on EOF,
signals, or proxy crashes. Updates and shutdown preserve Chrome state.
Gestalt recovers a stale lease once the recorded owner and its process group
are gone. Incomplete ownership evidence keeps the lease busy. Investigate a
persistent busy record after a crash before removing it manually. The launcher
keeps live Chromium locks in place and omits browser stderr from its diagnostics.

### Run the browser tests

Run `npm run test:playwright:real` in an authorized integration environment.
Set `GESTALT_PLAYWRIGHT_REAL_HOME` to a prepared managed test installation
and `GESTALT_PLAYWRIGHT_REAL_CHROME` to an externally installed Chrome.
The suite uses actual stdio tools, localhost forms, and screenshots to check
cookie persistence, workspace isolation, and unchanged Chrome executable
bytes. It retains Chrome's sandbox and uses the prepared prerequisites.
Unit tests exercise a fixture MCP server.

The [CLI browser integration](cli/index.md#optional-managed-browser) uses
native named-profile consent and root-supervisor requests. Chrome starts in
response to an approved request.
`npm run test:playwright:cli` uses the pinned native terminal to exercise
profile precedence, lifecycle, resume and fork behavior, child authority,
and bounded failure fallback. Its fixture requires `script` and `stty`
on Linux. Ordinary persisted threads need a fresh session to gain browser
access. Compatible managed sessions retain their controls in private
schema and workspace records under `$GESTALT_HOME/playwright/cli-sessions`
with directory mode 0700 and file mode 0600. The records store control
metadata. Access still requires profile consent. See the CLI reference for
the fresh-session fallback.

For `npm run test:playwright:cli:plan`, also point
`GESTALT_PLAYWRIGHT_AGENTS_CORE` to `org-plan-core.mjs` and its relative
modules in the matching accepted Gestalt Agents source checkout. The test
reads the dependency and records its revision and hash.

`npm run test:playwright:cli:real` uses the same prepared package and Chrome
as the launcher test. It navigates to a local page, fills a form, and takes
a screenshot through the CLI controller. It also checks workspace
contention and teardown and verifies that denying Chrome access preserves
chat. Set `GESTALT_PLAYWRIGHT_CLI_ARTIFACTS` to an authorized directory to
keep the fixture screenshot.

## License

Copyright (C) 2026-2027 Dyne.org foundation

Designed and maintained by Denis Roio <jaromil@dyne.org>

This program is free software: you can redistribute it and/or modify
it under the terms of the GNU Affero General Public License as published by
the Free Software Foundation, either version 3 of the License, or
(at your option) any later version.

This program is distributed in the hope that it will be useful,
but WITHOUT ANY WARRANTY; without even the implied warranty of
MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
GNU Affero General Public License for more details.

You should have received a copy of the GNU Affero General Public License
along with this program. If not, see <https://www.gnu.org/licenses/>.
