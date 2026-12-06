#!/usr/bin/env bash
set -Eeuo pipefail

repo_root=$(CDPATH='' cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)
manager_version=$(bash "$repo_root/public/gestalt" version)
manager_version=${manager_version%%$'\n'*}
manager_version=${manager_version#Gestalt Manager }
test_root=$(mktemp -d "${TMPDIR:-/tmp}/gestalt-cli-test.XXXXXXXX")
test_relay_pid=''
cleanup() {
  if [[ -n $test_relay_pid ]] && kill -0 "$test_relay_pid" 2>/dev/null; then
    kill -TERM "$test_relay_pid" 2>/dev/null || true
    wait "$test_relay_pid" 2>/dev/null || true
  fi
  rm -rf -- "$test_root"
}
trap cleanup EXIT

fake_bin=$test_root/bin
test_home=$test_root/home
command_log=$test_root/commands.log
real_node=$(command -v node)
real_git=$(command -v git)
mkdir -p -- "$fake_bin" "$test_home"
"$real_node" "$repo_root/tests/skills-fixture.mjs" "$test_root/collection"

cat > "$fake_bin/git" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == ls-remote && ${4:-} == https://github.com/dyne/gestalt-agents.git ]]; then
  printf '%s\trefs/tags/v2.0.0\n' "$GESTALT_TEST_AGENTS_REF"
  exit 0
fi
for argument in "$@"; do
  if [[ $argument == fetch ]]; then printf 'skills-fetch|once\n' >> "${GESTALT_TEST_LOG:?}"; fi
done
exec "${GESTALT_TEST_REAL_GIT:?}" "$@"
EOF

cat > "$fake_bin/node" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ ${1:-} == -p && ${2:-} == 'process.versions.node' ]]; then
  printf '24.1.0\n'
  exit 0
fi
if [[ ${1:-} == - || ${1:-} == -e || ${1:-} == -p || ${1:-} == --input-type=module || ${1:-} == *.mjs ]]; then
  exec "${GESTALT_TEST_REAL_NODE:?}" "$@"
fi
printf 'unexpected node invocation\n' >&2
exit 1
EOF

cat > "$fake_bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
{
  printf 'npm'
  printf '|%s' "$@"
  printf '\n'
} >> "${GESTALT_TEST_LOG:?}"
if [[ ${1:-} == --version ]]; then
  printf '10.9.0\n'
  exit 0
fi
prefix=''
while (($# > 0)); do
  if [[ $1 == --prefix ]]; then
    prefix=$2
    shift 2
    continue
  fi
  shift
done
[[ -n $prefix ]]
mkdir -p -- "$prefix/node_modules/.bin" "$prefix/node_modules/gestalt-mobile"
cat > "$prefix/node_modules/.bin/gestalt-mobile" <<'MOBILE'
#!/usr/bin/env bash
set -euo pipefail
{
  printf 'mobile|CODEX_HOME=%s|GESTALT_HOME=%s' "${CODEX_HOME:-}" "${GESTALT_HOME:-}"
  printf '|GESTALT_MANAGER_VERSION=%s|GESTALT_AGENTS_VERSION=%s|GESTALT_CONTEXT_MODE_VERSION=%s' \
    "${GESTALT_MANAGER_VERSION:-}" "${GESTALT_AGENTS_VERSION:-}" \
    "${GESTALT_CONTEXT_MODE_VERSION:-}"
  printf '|GESTALT_SERENA_VERSION=%s|GESTALT_UV_VERSION=%s|GESTALT_SERENA_PYTHON_VERSION=%s' \
    "${GESTALT_SERENA_VERSION:-}" "${GESTALT_UV_VERSION:-}" "${GESTALT_SERENA_PYTHON_VERSION:-}"
  printf '|GESTALT_MOBILE_BIN=%s|GESTALT_CONTEXT_MODE_RUNTIME=%s' \
    "${GESTALT_MOBILE_BIN:-}" "${GESTALT_CONTEXT_MODE_RUNTIME:-}"
  printf '|%s' "$@"
  printf '|PATH=%s|GESTALT_MOBILE_PID=%s|GESTALT_MOBILE_RESTART_STATE=%s\n' \
    "$PATH" "${GESTALT_MOBILE_PID:-}" "${GESTALT_MOBILE_RESTART_STATE:-}"
} >> "${GESTALT_TEST_LOG:?}"
if [[ ${1:-} == --version ]]; then printf '0.1.0\n'; fi
MOBILE
cat > "$prefix/node_modules/gestalt-mobile/gestalt-supervision-capabilities.json" <<'CAPABILITIES'
{"schemaVersion":1,"component":"mobile","supervisionContract":1,"capabilities":["supervision-start","wait-lease-tool","checkpoint-tool","agent-capacity-recovery","controller-status","canonical-agent-identity","session-verdict","acknowledgement-safe-composer","org-plan-contract"]}
CAPABILITIES
chmod 0755 "$prefix/node_modules/.bin/gestalt-mobile"
EOF

cat > "$fake_bin/codex" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
{
  printf 'codex|CODEX_HOME=%s' "${CODEX_HOME:-}"
  printf '|%s' "$@"
  printf '|GESTALT_HOME=%s|PATH=%s\n' "${GESTALT_HOME:-}" "$PATH"
} >> "${GESTALT_TEST_LOG:?}"
if [[ ${1:-} == --version ]]; then
  printf 'codex-cli 1.0.0\n'
  exit 0
fi
if [[ ${1:-} == doctor ]]; then
  printf 'Codex doctor passed\n'
  exit 0
fi
if [[ ${1:-} == plugin && ${2:-} == marketplace && ( ${3:-} == add || ${3:-} == upgrade ) ]]; then
  setup="${CODEX_HOME:?}/.tmp/marketplaces/dyne-gestalt-agents/gestalt-setup.sh"
  mkdir -p -- "$(dirname -- "$setup")"
  if [[ ${3:-} == add ]]; then
    [[ $4 == "dyne/gestalt-agents@$GESTALT_TEST_AGENTS_REF" ]]
    "$GESTALT_TEST_REAL_GIT" -C "${setup%/*}" init -q
    "$GESTALT_TEST_REAL_GIT" -C "${setup%/*}" fetch -q "$GESTALT_TEST_AGENTS_REPO" HEAD
    "$GESTALT_TEST_REAL_GIT" -C "${setup%/*}" checkout -q FETCH_HEAD
    printf '\n[marketplaces.dyne-gestalt-agents]\nsource_type = "git"\nsource = "https://github.com/dyne/gestalt-agents.git"\nref = "%s"\n' "$GESTALT_TEST_AGENTS_REF" >> "$CODEX_HOME/config.toml"
  fi
  cat > "$setup" <<'SETUP'
#!/usr/bin/env bash
set -euo pipefail
{
  printf 'setup|CODEX_HOME=%s|GESTALT_HOME=%s' "${CODEX_HOME:-}" "${GESTALT_HOME:-}"
  printf '|%s' "$@"
  printf '\n'
} >> "${GESTALT_TEST_LOG:?}"
capability_manifest="${CODEX_HOME:?}/.tmp/marketplaces/dyne-gestalt-agents/plugins/gestalt/gestalt-supervision-capabilities.json"
mkdir -p -- "$(dirname -- "$capability_manifest")"
cat > "$capability_manifest" <<'CAPABILITIES'
{"schemaVersion":1,"component":"agents","supervisionContract":1,"capabilities":["supervision-start","wait-lease-tool","checkpoint-tool","agent-capacity-recovery","canonical-agent-identity","org-plan-contract"]}
CAPABILITIES
SETUP
  chmod 0755 "$setup"
  exit 0
fi
if [[ ${1:-} == plugin && ${2:-} == list ]]; then
  context_version=${GESTALT_TEST_CONTEXT_PLUGIN_VERSION:-2.1.0}
  context_enabled=${GESTALT_TEST_CONTEXT_PLUGIN_ENABLED:-false}
  cat <<JSON
{
  "installed": [
    {
      "pluginId": "gestalt@dyne-gestalt-agents",
      "name": "gestalt",
      "marketplaceName": "dyne-gestalt-agents",
      "version": "2.1.0",
      "installed": true,
      "enabled": true
    },
    {
      "pluginId": "context-mode@dyne-gestalt-agents",
      "name": "context-mode",
      "marketplaceName": "dyne-gestalt-agents",
      "version": "$context_version",
      "installed": true,
      "enabled": $context_enabled
    }
  ],
  "available": []
}
JSON
  exit 0
fi
if [[ ${1:-} == mcp && ${2:-} == get && ${3:-} == context-mode && ${4:-} == --json ]]; then
  context_mcp_enabled=${GESTALT_TEST_CONTEXT_MCP_ENABLED:-true}
  cat <<JSON
{
  "name": "context-mode",
  "enabled": $context_mcp_enabled,
  "transport": {
    "type": "stdio",
    "command": "node",
    "args": ["${CODEX_HOME:?}/bin/context-mode-mcp.mjs"]
  }
}
JSON
  exit 0
fi
exit 0
EOF

chmod 0755 "$fake_bin/node" "$fake_bin/npm" "$fake_bin/codex" "$fake_bin/git"

export HOME=$test_home
export PATH=$fake_bin:/usr/bin:/bin
export GESTALT_TEST_LOG=$command_log
export GESTALT_TEST_REAL_NODE=$real_node
export GESTALT_TEST_REAL_GIT=$real_git
export GESTALT_SKILLS_SOURCE=$test_root/collection
unset GESTALT_SKILLS_REF
export CODEX_HOME=$test_home/.codex-gestalt
export GESTALT_HOME=$test_home/.gestalt
export GESTALT_INSTALL_BASE_URL=file://$repo_root/public
# Exercise the fixture's managed paths, regardless of the invoking relay's paths.
unset GESTALT_MOBILE_BIN GESTALT_CONTEXT_MODE_RUNTIME GESTALT_CONTEXT_MODE_PLUGIN_ROOT GESTALT_AGENTS_PLUGIN_ROOT

export GESTALT_TEST_AGENTS_REPO=$test_root/agents-source
"$real_git" init -q "$GESTALT_TEST_AGENTS_REPO"
"$real_git" -C "$GESTALT_TEST_AGENTS_REPO" -c user.name=test -c user.email=test@example.invalid commit --allow-empty -qm release
GESTALT_TEST_AGENTS_REF=$("$real_git" -C "$GESTALT_TEST_AGENTS_REPO" rev-parse HEAD)
export GESTALT_TEST_AGENTS_REF

mkdir -p -- "$CODEX_HOME"
cat > "$CODEX_HOME/config.toml" <<'EOF'
model = "gpt-5.6-terra"
approval_policy = "on-request"
sandbox_mode = "workspace-write"

[sandbox_workspace_write]
network_access = true

[features]
hooks = true
EOF

prepared_runtime=$GESTALT_HOME/runtime/context-mode
mkdir -p -- "$prepared_runtime"
cat > "$prepared_runtime/cli.bundle.mjs" <<'EOF'
import { appendFileSync } from 'node:fs';
appendFileSync(process.env.GESTALT_TEST_LOG, `context-mode|${process.argv.slice(2).join('|')}\n`);
process.stdout.write('Context-mode doctor passed\n');
EOF
touch "$prepared_runtime/server.bundle.mjs"
cat > "$prepared_runtime/.context-mode-prepared.json" <<EOF
{"packageVersion":"2.1.0","nodeModulesAbi":"$($real_node -p 'process.versions.modules')","platform":"$($real_node -p 'process.platform')","arch":"$($real_node -p 'process.arch')"}
EOF

agents_capability_manifest=$CODEX_HOME/.tmp/marketplaces/dyne-gestalt-agents/plugins/gestalt/gestalt-supervision-capabilities.json
mobile_capability_manifest=$GESTALT_HOME/mobile/node_modules/gestalt-mobile/gestalt-supervision-capabilities.json
write_capability_manifests() {
  mkdir -p -- "$(dirname -- "$agents_capability_manifest")" "$(dirname -- "$mobile_capability_manifest")"
  cat > "$agents_capability_manifest" <<'EOF'
{"schemaVersion":1,"component":"agents","supervisionContract":1,"capabilities":["supervision-start","wait-lease-tool","checkpoint-tool","agent-capacity-recovery","canonical-agent-identity","org-plan-contract"]}
EOF
  cat > "$mobile_capability_manifest" <<'EOF'
{"schemaVersion":1,"component":"mobile","supervisionContract":1,"capabilities":["supervision-start","wait-lease-tool","checkpoint-tool","agent-capacity-recovery","controller-status","canonical-agent-identity","session-verdict","acknowledgement-safe-composer","org-plan-contract"]}
EOF
}

assert_log() {
  local -r expected=$1
  if ! grep -F -- "$expected" "$command_log" >/dev/null; then
    printf 'missing command log entry: %s\n' "$expected" >&2
    sed -n '1,200p' "$command_log" >&2
    return 1
  fi
}

skills_fetch_count() { grep -c '^skills-fetch|' "$command_log" 2>/dev/null || true; }
bash "$repo_root/public/gestalt" install
[[ $(skills_fetch_count) == 1 ]]
[[ -f $CODEX_HOME/gestalt-skills/receipt.json && -L $CODEX_HOME/skills/nuklear-gui ]]
[[ -x $GESTALT_HOME/mobile/node_modules/.bin/gestalt-mobile ]]
[[ -f $agents_capability_manifest && -f $mobile_capability_manifest ]]
grep -F 'model = "gpt-5.6-terra"' "$CODEX_HOME/config.toml" >/dev/null
grep -F '[features]' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'hooks = true' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'approval_policy = "never"' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'default_permissions = "workspace-git"' "$CODEX_HOME/config.toml" >/dev/null
grep -F '[permissions.workspace-git]' "$CODEX_HOME/config.toml" >/dev/null
grep -F '[permissions.workspace-git.network]' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'enabled = true' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'mode = "full"' "$CODEX_HOME/config.toml" >/dev/null
grep -F 'allow_local_binding = true' "$CODEX_HOME/config.toml" >/dev/null
grep -F '[permissions.workspace-git.filesystem]' "$CODEX_HOME/config.toml" >/dev/null
grep -F '"/tmp" = "write"' "$CODEX_HOME/config.toml" >/dev/null
grep -F "\"$CODEX_HOME\" = \"read\"" "$CODEX_HOME/config.toml" >/dev/null
if grep -F "\"$CODEX_HOME/xerj-data\" = \"write\"" "$CODEX_HOME/config.toml" >/dev/null; then
  printf 'XERJ must not expand sandbox write permissions\n' >&2
  exit 1
fi
grep -F "\"$GESTALT_HOME\" = \"read\"" "$CODEX_HOME/config.toml" >/dev/null
grep -F "\"$HOME/.agents\" = \"read\"" "$CODEX_HOME/config.toml" >/dev/null
grep -F "\"$HOME/.local\" = \"read\"" "$CODEX_HOME/config.toml" >/dev/null
grep -F "\"$HOME/.config\" = \"read\"" "$CODEX_HOME/config.toml" >/dev/null
if grep -F "\"$HOME/.local\" = \"write\"" "$CODEX_HOME/config.toml" >/dev/null ||
  grep -F "\"$HOME/.config\" = \"write\"" "$CODEX_HOME/config.toml" >/dev/null; then
  printf 'read-only home support path became writable\n' >&2
  exit 1
fi
grep -F '[permissions.workspace-git.filesystem.":workspace_roots"]' "$CODEX_HOME/config.toml" >/dev/null
grep -F '".git" = "write"' "$CODEX_HOME/config.toml" >/dev/null
grep -F '".agents" = "read"' "$CODEX_HOME/config.toml" >/dev/null
grep -F '".codex" = "read"' "$CODEX_HOME/config.toml" >/dev/null
if grep -E '^(sandbox_mode|\[sandbox_workspace_write])' "$CODEX_HOME/config.toml" >/dev/null; then
  printf 'legacy sandbox configuration survived workspace-git migration\n' >&2
  exit 1
fi
assert_log "codex|CODEX_HOME=$CODEX_HOME|plugin|marketplace|add|dyne/gestalt-agents"
assert_log "setup|CODEX_HOME=$CODEX_HOME|GESTALT_HOME=$GESTALT_HOME"

managed_bin=$test_root/managed-bin
mkdir -p -- "$managed_bin"
cp "$repo_root/public/gestalt" "$managed_bin/gestalt"
printf '\n# stale local manager copy\n' >> "$managed_bin/gestalt"
chmod 0755 "$managed_bin/gestalt"

bash "$managed_bin/gestalt" update --extra-skills > "$test_root/update.out"
grep -F 'Codex doctor passed' "$test_root/update.out" >/dev/null
grep -F 'Context-mode doctor passed' "$test_root/update.out" >/dev/null
[[ $(skills_fetch_count) == 2 ]]
cmp "$repo_root/public/gestalt" "$managed_bin/gestalt"
[[ $(grep -Fc 'default_permissions = "workspace-git"' "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc '[permissions.workspace-git]' "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc '[permissions.workspace-git.network]' "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc '[permissions.workspace-git.filesystem]' "$CODEX_HOME/config.toml") == 1 ]]
assert_log "codex|CODEX_HOME=$CODEX_HOME|plugin|marketplace|upgrade|dyne-gestalt-agents"
[[ $(grep -Fc "\"$CODEX_HOME\" = \"read\"" "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc "\"$GESTALT_HOME\" = \"read\"" "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc "\"$HOME/.agents\" = \"read\"" "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc "\"$HOME/.local\" = \"read\"" "$CODEX_HOME/config.toml") == 1 ]]
[[ $(grep -Fc "\"$HOME/.config\" = \"read\"" "$CODEX_HOME/config.toml") == 1 ]]
grep -F 'setup|' "$command_log" | grep -F -- '--extra-skills' >/dev/null

# Collection maintenance always runs once, independently of third-party extras.
bash "$repo_root/public/gestalt" install --extra-skills > "$test_root/extra-install.out" 2>&1
[[ $(skills_fetch_count) == 3 ]]
setup_before_skills=$(grep -c '^setup|' "$command_log")
npm_before_skills=$(grep -c '^npm|' "$command_log")
bash "$repo_root/public/gestalt" skills install
bash "$repo_root/public/gestalt" skills update
[[ $(skills_fetch_count) == 5 ]]
[[ $(grep -c '^setup|' "$command_log") == "$setup_before_skills" ]]
[[ $(grep -c '^npm|' "$command_log") == "$npm_before_skills" ]]
cp "$CODEX_HOME/gestalt-skills/receipt.json" "$test_root/receipt-before-failure"
for action in install update; do
  if GESTALT_SKILLS_SOURCE=$test_root/unavailable bash "$managed_bin/gestalt" "$action" > "$test_root/skills-failure-$action.out" 2>&1; then
    printf 'default %s unexpectedly succeeded without the collection\n' "$action" >&2
    exit 1
  fi
  grep -F 'could not retrieve collection' "$test_root/skills-failure-$action.out" >/dev/null
  if grep -E 'installation complete|are up to date' "$test_root/skills-failure-$action.out" >/dev/null; then
    printf 'failed collection operation reported complete installation\n' >&2
    exit 1
  fi
done
cmp "$test_root/receipt-before-failure" "$CODEX_HOME/gestalt-skills/receipt.json"
[[ $(grep -c '^setup|' "$command_log") == "$setup_before_skills" ]]
[[ $(grep -c '^npm|' "$command_log") == "$npm_before_skills" ]]
fetches_before_restart=$(skills_fetch_count)

bad_update_source=$test_root/bad-update-source
bad_managed_bin=$test_root/bad-managed-bin
mkdir -p -- "$bad_update_source" "$bad_managed_bin"
printf '<!DOCTYPE html>\n' > "$bad_update_source/gestalt"
cp "$repo_root/public/gestalt" "$bad_managed_bin/gestalt"
printf '\n# manager that must survive a rejected update\n' >> "$bad_managed_bin/gestalt"
chmod 0755 "$bad_managed_bin/gestalt"
cp "$bad_managed_bin/gestalt" "$test_root/manager-before-rejected-update"

if GESTALT_INSTALL_BASE_URL=file://$bad_update_source \
  bash "$bad_managed_bin/gestalt" update > /dev/null 2>&1; then
  printf 'expected manager update with an invalid download to fail\n' >&2
  exit 1
fi
cmp "$test_root/manager-before-rejected-update" "$bad_managed_bin/gestalt"

bash "$repo_root/public/gestalt" cli -- --help > "$test_root/cli-start.out" 2>&1
assert_log "codex|CODEX_HOME=$CODEX_HOME|--help"
if grep -Ei 'doctor|diagnostics' "$test_root/cli-start.out"; then exit 1; fi
grep -F "codex|CODEX_HOME=$CODEX_HOME|--help|GESTALT_HOME=$GESTALT_HOME|PATH=$GESTALT_HOME/bin:$CODEX_HOME/bin:" \
  "$command_log" >/dev/null

# Launches share the installed profile read-only, including concurrent starts.
mkdir -p -- "$CODEX_HOME/agents"
printf 'model = "gpt-6-luna"\nmodel_reasoning_effort = "low"\n' > "$CODEX_HOME/agents/org-plan-executor.toml"
printf 'User guidance.\n' > "$CODEX_HOME/AGENTS.md"
cp "$CODEX_HOME/config.toml" "$test_root/config-before-startup"
cp "$CODEX_HOME/agents/org-plan-executor.toml" "$test_root/profile-before-startup"
cp "$CODEX_HOME/.gestalt-setup-provenance.json" "$test_root/provenance-before-startup"
setup_calls_before=$(grep -c '^setup|' "$command_log")
bash "$repo_root/public/gestalt" cli -- --help > "$test_root/concurrent-start-a.out" 2>&1 &
startup_a=$!
bash "$repo_root/public/gestalt" cli -- --help > "$test_root/concurrent-start-b.out" 2>&1 &
startup_b=$!
wait "$startup_a"
wait "$startup_b"
chmod -R a-w "$CODEX_HOME"
if ! bash "$repo_root/public/gestalt" cli -- --help > "$test_root/readonly-start.out" 2>&1; then
  chmod -R u+w "$CODEX_HOME"
  printf 'startup unexpectedly required a writable Codex home\n' >&2
  exit 1
fi
chmod -R u+w "$CODEX_HOME"
cmp "$test_root/config-before-startup" "$CODEX_HOME/config.toml"
cmp "$test_root/profile-before-startup" "$CODEX_HOME/agents/org-plan-executor.toml"
cmp "$test_root/provenance-before-startup" "$CODEX_HOME/.gestalt-setup-provenance.json"
[[ $(cat "$CODEX_HOME/AGENTS.md") == 'User guidance.' ]]
[[ $(grep -c '^setup|' "$command_log") == "$setup_calls_before" ]]

[[ $(bash "$repo_root/public/gestalt" path mobile) == "$GESTALT_HOME/mobile/node_modules/.bin/gestalt-mobile" ]]
[[ $(GESTALT_CONTEXT_MODE_VERSION=2.1.0 bash "$repo_root/public/gestalt" path context-mode) == "$prepared_runtime" ]]
[[ $(bash "$repo_root/public/gestalt" path bin) == "$GESTALT_HOME/bin" ]]
[[ $(bash "$repo_root/public/gestalt" path org-plan) == "$GESTALT_HOME/bin/org-plan" ]]
[[ $(bash "$repo_root/public/gestalt" path context-mode-cli) == "$GESTALT_HOME/bin/context-mode" ]]
legacy_identity=$($real_node -p '[process.platform, process.arch, "node-" + process.versions.modules].join("-")')
mv -- "$prepared_runtime" "$GESTALT_HOME/runtime/previous"
mkdir -p -- "$prepared_runtime/2.1.0"
mv -- "$GESTALT_HOME/runtime/previous" "$prepared_runtime/2.1.0/$legacy_identity"
[[ $(GESTALT_CONTEXT_MODE_VERSION=2.1.0 bash "$repo_root/public/gestalt" path context-mode) == "$prepared_runtime/2.1.0/$legacy_identity" ]]
mv -- "$prepared_runtime/2.1.0/$legacy_identity" "$GESTALT_HOME/runtime/previous"
rmdir -- "$prepared_runtime/2.1.0" "$prepared_runtime"
mv -- "$GESTALT_HOME/runtime/previous" "$prepared_runtime"
[[ $(GESTALT_CONTEXT_MODE_VERSION=2.1.0 bash "$repo_root/public/gestalt" path context-mode-plugin) == "$CODEX_HOME/plugins/cache/dyne-gestalt-agents/context-mode/2.1.0" ]]
[[ $(GESTALT_AGENTS_VERSION=2.1.0 bash "$repo_root/public/gestalt" path gestalt-plugin) == "$CODEX_HOME/plugins/cache/dyne-gestalt-agents/gestalt/2.1.0" ]]
$real_node -e '
  const paths = JSON.parse(process.argv[1]);
  if (paths.bin !== paths.gestaltHome + "/bin" || paths.orgPlan !== paths.bin + "/org-plan" ||
      paths.contextModeCli !== paths.bin + "/context-mode") process.exit(1);
  if (paths.mobile !== process.argv[2] || paths.contextModeRuntime !== process.argv[3] ||
      paths.contextModePlugin !== process.argv[4] || paths.gestaltPlugin !== process.argv[5] ||
      paths.codexHome !== process.argv[6] || paths.gestaltHome !== process.argv[7]) process.exit(1);
' "$(GESTALT_CONTEXT_MODE_VERSION=2.1.0 GESTALT_AGENTS_VERSION=2.1.0 \
  bash "$repo_root/public/gestalt" path --json)" \
  "$GESTALT_HOME/mobile/node_modules/.bin/gestalt-mobile" "$prepared_runtime" \
  "$CODEX_HOME/plugins/cache/dyne-gestalt-agents/context-mode/2.1.0" \
  "$CODEX_HOME/plugins/cache/dyne-gestalt-agents/gestalt/2.1.0" "$CODEX_HOME" "$GESTALT_HOME"

bash "$repo_root/public/gestalt" mobile -- --cwd "$test_home/workspace" > "$test_root/mobile-start.out" 2>&1
if grep -Ei 'doctor|diagnostics' "$test_root/mobile-start.out"; then exit 1; fi
assert_log "mobile|CODEX_HOME=$CODEX_HOME|GESTALT_HOME=$GESTALT_HOME"
grep -F "|GESTALT_MANAGER_VERSION=$manager_version|GESTALT_AGENTS_VERSION=2.1.0|GESTALT_CONTEXT_MODE_VERSION=2.1.0" "$command_log" >/dev/null
grep -F "|GESTALT_MOBILE_BIN=$GESTALT_HOME/mobile/node_modules/.bin/gestalt-mobile|GESTALT_CONTEXT_MODE_RUNTIME=$prepared_runtime" "$command_log" >/dev/null
grep -F "|--cwd|$test_home/workspace" "$command_log" | grep -F 'mobile|' >/dev/null
"$real_node" - "$command_log" "$GESTALT_HOME" "$CODEX_HOME" <<'NODE'
const fs=require('node:fs'),assert=require('node:assert/strict');
const [log,home,codex]=process.argv.slice(2);
const row=fs.readFileSync(log,'utf8').split('\n').filter(row=>row.startsWith('mobile|')&&row.includes('|--cwd|')).at(-1);
const entries=row.split('|PATH=')[1].split('|')[0].split(':');
assert.ok(entries[0].startsWith(home+'/run/codex-approval.')&&entries[0].endsWith('/bin'));
assert.deepEqual(entries.slice(1,3),[home+'/bin',codex+'/bin']);
assert.equal(fs.statSync(entries[0]+'/codex').mode&0o777,0o700);
assert.ok(fs.readFileSync(entries[0]+'/codex','utf8').includes('__codex-app-server'));
NODE
# Installed Serena metadata is forwarded to Mobile without importing Serena.
mkdir -p -- "$GESTALT_HOME/serena/python-runtime"
cat > "$GESTALT_HOME/serena/python" <<'SERENA_PYTHON'
#!/usr/bin/env bash
touch "$GESTALT_HOME/serena/unexpected-probe"
exit 1
SERENA_PYTHON
cat > "$GESTALT_HOME/serena/uv" <<'SERENA_UV'
#!/usr/bin/env bash
touch "$GESTALT_HOME/serena/unexpected-probe"
exit 1
SERENA_UV
chmod +x "$GESTALT_HOME/serena/python" "$GESTALT_HOME/serena/uv"
"$real_node" -e '
const fs=require("node:fs"),root=process.argv[1];
fs.writeFileSync(root+"/active.json",JSON.stringify({schemaVersion:1,contractVersion:1,version:"1.7.0",
 python:root+"/python",executable:root+"/python",uv:root+"/uv",pythonInstallDir:root+"/python-runtime",
 tools:["get_symbols_overview","find_symbol","replace_symbol_body"].map(name=>({name,inputSchema:{type:"object"}}))}));
' "$GESTALT_HOME/serena"
bash "$repo_root/public/gestalt" mobile -- --cwd "$test_home/workspace"
grep -F '|GESTALT_SERENA_VERSION=1.7.0|' "$command_log" >/dev/null
[[ ! -e $GESTALT_HOME/serena/unexpected-probe ]]
rm -rf -- "$GESTALT_HOME/serena"

mobile_restart_state=$(find "$GESTALT_HOME/run" -maxdepth 1 -type f -name 'mobile-*.restart' -print -quit)
[[ -n $mobile_restart_state && -r $mobile_restart_state ]]
$real_node -e '
  const fs = require("node:fs");
  const fields = fs.readFileSync(process.argv[1]).toString("utf8").split("\0");
  fields.pop();
  const [cwd, ...args] = fields;
  if (cwd !== process.argv[2] || JSON.stringify(args) !== JSON.stringify(["--cwd", process.argv[3]])) {
    process.exit(1);
  }
' "$mobile_restart_state" "$repo_root" "$test_home/workspace"
grep -F "GESTALT_MOBILE_RESTART_STATE=$mobile_restart_state" "$command_log" >/dev/null

if env -u GESTALT_MOBILE_PID -u GESTALT_MOBILE_RESTART_STATE \
  bash "$repo_root/public/gestalt" update-restart > "$test_root/unmanaged-restart.out" 2>&1; then
  printf 'update-restart unexpectedly accepted an unmanaged shell\n' >&2
  exit 1
fi
grep -F 'must be run from a session managed by Gestalt Mobile' \
  "$test_root/unmanaged-restart.out" >/dev/null

mkdir -p -- "$test_home/restarted-workspace"
sleep 30 &
test_relay_pid=$!
failed_restart_state=$GESTALT_HOME/run/mobile-$test_relay_pid.restart
failed_restart_lock=$GESTALT_HOME/run/update-restart.lock
mkdir "$failed_restart_lock"
printf '%s\0%s\0%s\0' "$test_home/restarted-workspace" --port 3210 > "$failed_restart_state"
if GESTALT_INSTALL_BASE_URL=file://$bad_update_source \
  bash "$repo_root/public/gestalt" __update-restart-worker \
    "$test_relay_pid" "$failed_restart_state" false "$test_root/failed-update-restart.log" \
    "$failed_restart_lock"; then
  printf 'update-restart worker unexpectedly accepted an invalid manager download\n' >&2
  exit 1
fi
kill -0 "$test_relay_pid"
# A collection failure also keeps the relay alive and releases worker ownership.
mkdir "$failed_restart_lock"
if GESTALT_SKILLS_SOURCE=$test_root/unavailable \
  bash "$repo_root/public/gestalt" __update-restart-worker \
    "$test_relay_pid" "$failed_restart_state" false "$test_root/failed-skills-restart.log" \
    "$failed_restart_lock"; then
  printf 'update-restart worker unexpectedly accepted a failed collection update\n' >&2
  exit 1
fi
kill -0 "$test_relay_pid"
grep -F 'could not retrieve collection' "$test_root/failed-skills-restart.log" >/dev/null
[[ ! -e $failed_restart_lock ]]
kill -TERM "$test_relay_pid"
wait "$test_relay_pid" 2>/dev/null || true
test_relay_pid=''
grep -F 'downloaded manager has invalid Bash syntax' "$test_root/failed-update-restart.log" >/dev/null
[[ ! -e $failed_restart_lock ]]

sleep 30 &
test_relay_pid=$!
fetches_before_restart=$(skills_fetch_count)
live_restart_state=$GESTALT_HOME/run/mobile-$test_relay_pid.restart
printf '%s\0%s\0%s\0' "$test_home/restarted-workspace" --port 4321 > "$live_restart_state"
mkdir "$GESTALT_HOME/run/update-restart.lock"
if GESTALT_MOBILE_PID=$test_relay_pid GESTALT_MOBILE_RESTART_STATE=$live_restart_state \
  bash "$repo_root/public/gestalt" update-restart > "$test_root/concurrent-restart.out" 2>&1; then
  printf 'update-restart unexpectedly accepted a concurrent update\n' >&2
  exit 1
fi
grep -F 'another update-restart is already running' "$test_root/concurrent-restart.out" >/dev/null
rmdir "$GESTALT_HOME/run/update-restart.lock"
GESTALT_MOBILE_PID=$test_relay_pid GESTALT_MOBILE_RESTART_STATE=$live_restart_state \
  bash "$repo_root/public/gestalt" update-restart > "$test_root/scheduled-restart.out" 2>&1
grep -F 'scheduled update and Mobile restart' "$test_root/scheduled-restart.out" >/dev/null
for ((attempt = 0; attempt < 200; attempt += 1)); do
  if ! kill -0 "$test_relay_pid" 2>/dev/null &&
    grep -F 'mobile|' "$command_log" | grep -F '|--port|4321|' >/dev/null; then
    break
  fi
  sleep 0.1
done
if kill -0 "$test_relay_pid" 2>/dev/null; then
  printf 'scheduled update-restart did not stop the managed relay\n' >&2
  exit 1
fi
wait "$test_relay_pid" 2>/dev/null || true
test_relay_pid=''
grep -F 'mobile|' "$command_log" | grep -F '|--port|4321|' >/dev/null
grep -F 'restarting Gestalt Mobile with its previous options' \
  "$GESTALT_HOME/update-restart.log" >/dev/null
[[ $(skills_fetch_count) == $((fetches_before_restart + 1)) ]]

bash "$repo_root/public/gestalt" doctor > "$test_root/doctor.out"
grep -E '^Gestalt plugins +2\.1\.0$' "$test_root/doctor.out" >/dev/null
grep -E '^Context-mode plugin +2\.1\.0$' "$test_root/doctor.out" >/dev/null
grep -E '^Context-mode runtime +' "$test_root/doctor.out" >/dev/null
grep -E '^Plugin MCP source +disabled \(expected\)$' "$test_root/doctor.out" >/dev/null
grep -E '^Native context MCP +enabled$' "$test_root/doctor.out" >/dev/null
if grep -i xerj "$test_root/doctor.out" >/dev/null; then
  printf 'doctor advertised retired Xerj integration\n' >&2
  exit 1
fi
check_versions=$(bash "$repo_root/public/gestalt" version)
grep -E '^Gestalt Mobile +0\.1\.0$' <<< "$check_versions" >/dev/null
grep -E '^Gestalt Skills +0\.1\.0$' <<< "$check_versions" >/dev/null
grep -E '^Gestalt Agents +2\.1\.0$' <<< "$check_versions" >/dev/null
grep -E '^Context Mode +2\.1\.0$' <<< "$check_versions" >/dev/null
grep -E '^Codex CLI +codex-cli 1\.0\.0$' <<< "$check_versions" >/dev/null
grep -E '^Supervision contract +ready \(v1; offline manifests\)$' "$test_root/doctor.out" >/dev/null
grep -E '^L1 model policy +LEGACY ' "$test_root/doctor.out" >/dev/null
grep -F 'All diagnostics passed.' "$test_root/doctor.out" >/dev/null
grep -E '^Gestalt skills +READY \(0\.1\.0; [a-f0-9]+\)$' "$test_root/doctor.out" >/dev/null
grep -F 'Skills integrity         ok (source override; unverified)' "$test_root/doctor.out" >/dev/null
mv "$CODEX_HOME/gestalt-skills" "$test_root/collection-backup"
if bash "$repo_root/public/gestalt" doctor > "$test_root/missing-skills-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a missing default collection\n' >&2
  exit 1
fi
grep -E '^Gestalt skills +MISSING$' "$test_root/missing-skills-doctor.out" >/dev/null
mv "$test_root/collection-backup" "$CODEX_HOME/gestalt-skills"
cp "$CODEX_HOME/gestalt-skills/skills/nuklear-gui/SKILL.md" "$test_root/skill-before-tamper"
printf '\nlocal edit\n' >> "$CODEX_HOME/gestalt-skills/skills/nuklear-gui/SKILL.md"
if bash "$repo_root/public/gestalt" doctor > "$test_root/damaged-skills-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a damaged default collection\n' >&2
  exit 1
fi
grep -E '^Gestalt skills +DAMAGED' "$test_root/damaged-skills-doctor.out" >/dev/null
cp "$test_root/skill-before-tamper" "$CODEX_HOME/gestalt-skills/skills/nuklear-gui/SKILL.md"

# Execute the read-only verification example exactly as documented, through an
# installed manager copy with the same isolated homes and deterministic packages.
documented_bin=$test_root/documented-bin
mkdir -p -- "$documented_bin"
cp "$repo_root/public/gestalt" "$documented_bin/gestalt"
chmod 0755 "$documented_bin/gestalt"
node - "$repo_root/cli/configuration.md" "$test_root/documented-verification.sh" <<'EXAMPLES'
const fs = require('node:fs');
const source = fs.readFileSync(process.argv[2], 'utf8');
const section = source.split('## Verify the installation you will run')[1]?.split('## Compatible rollback')[0];
const example = section?.match(/```sh\n([\s\S]*?)```/);
if (!example) throw new Error('Documented installed-verification example missing');
fs.writeFileSync(process.argv[3], 'set -Eeuo pipefail\n' + example[1]);
EXAMPLES
PATH="$documented_bin:$PATH" bash "$test_root/documented-verification.sh" > "$test_root/documented-verification.out"
grep -F "Gestalt Manager $manager_version" "$test_root/documented-verification.out" >/dev/null
grep -F '"codexHome"' "$test_root/documented-verification.out" >/dev/null
grep -F 'All diagnostics passed.' "$test_root/documented-verification.out" >/dev/null

# Upgrade each package independently to exercise doctor negotiation and rollback.
upgrade_policy_manifest() {
  node - "$1" <<'POLICY'
const fs = require('node:fs');
const file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, 'utf8'));
value.capabilities.push('l2-report-boundary', 'l1-model-policy-v1');
value.modelPolicyContract = { version: 1,
  scope: value.component === 'agents' ? 'schema-and-local-contracts' : 'schema-and-retention',
  runtimeEnforcement: false };
fs.writeFileSync(file, JSON.stringify(value));
POLICY
}
upgrade_policy_manifest "$agents_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/partial-policy-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a partial policy upgrade\n' >&2
  exit 1
fi
grep -E '^L1 model policy +INCOMPATIBLE ' "$test_root/partial-policy-doctor.out" >/dev/null
# A diagnostic mismatch must not block unrelated commands.
bash "$repo_root/public/gestalt" version > "$test_root/partial-policy-version.out"
grep -F "Gestalt Manager $manager_version" "$test_root/partial-policy-version.out" >/dev/null
upgrade_policy_manifest "$mobile_capability_manifest"
bash "$repo_root/public/gestalt" doctor > "$test_root/policy-doctor.out"
grep -E '^L1 model policy +SUPPORTED .*runtimeEnforcement=false; automatic policy launches unsupported' \
  "$test_root/policy-doctor.out" >/dev/null
upgrade_configured_manifest() {
  node - "$1" <<'POLICY'
const fs = require('node:fs');
const file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, 'utf8'));
value.modelPolicyContract = { version: 1, scope: 'configured-launch-and-retention',
  defaultAssurance: 'configured', strictAttestation: false, runtimeEnforcement: false };
fs.writeFileSync(file, JSON.stringify(value));
POLICY
}
upgrade_configured_manifest "$agents_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/partial-configured-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a partial configured-policy upgrade\n' >&2
  exit 1
fi
grep -E '^L1 model policy +INCOMPATIBLE ' "$test_root/partial-configured-doctor.out" >/dev/null
upgrade_configured_manifest "$mobile_capability_manifest"
bash "$repo_root/public/gestalt" doctor > "$test_root/configured-doctor.out"
grep -E '^L1 model policy +SUPPORTED .*configured compatibility; explicit strict attestation unsupported; runtimeEnforcement=false' \
  "$test_root/configured-doctor.out" >/dev/null
# A new scope cannot advertise configured support with missing/false assurance metadata.
node - "$mobile_capability_manifest" <<'POLICY'
const fs = require('node:fs'), file = process.argv[2];
const value = JSON.parse(fs.readFileSync(file, 'utf8'));
delete value.modelPolicyContract.defaultAssurance;
fs.writeFileSync(file, JSON.stringify(value));
POLICY
if bash "$repo_root/public/gestalt" doctor > "$test_root/malformed-configured-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted malformed configured-policy metadata\n' >&2
  exit 1
fi
write_capability_manifests
bash "$repo_root/public/gestalt" doctor > "$test_root/rollback-policy-doctor.out"
grep -E '^L1 model policy +LEGACY ' "$test_root/rollback-policy-doctor.out" >/dev/null

rm -f -- "$agents_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/missing-capability-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a missing Agents capability manifest\n' >&2
  exit 1
fi
grep -F 'Agents supervision       UNAVAILABLE (run gestalt update, then restart Mobile)' \
  "$test_root/missing-capability-doctor.out" >/dev/null
write_capability_manifests

printf '{not-json\n' > "$mobile_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/malformed-capability-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a malformed Mobile capability manifest\n' >&2
  exit 1
fi
grep -F 'Mobile supervision       INCOMPATIBLE (malformed capability manifest; run gestalt update, then restart Mobile)' \
  "$test_root/malformed-capability-doctor.out" >/dev/null
write_capability_manifests

sed -i 's/"supervision-start"/"bad,name"/' "$agents_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/malformed-capability-name-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted an unsafe capability name\n' >&2
  exit 1
fi
grep -F 'Agents supervision       INCOMPATIBLE (malformed capability manifest; run gestalt update, then restart Mobile)' \
  "$test_root/malformed-capability-name-doctor.out" >/dev/null
write_capability_manifests

sed -i 's/"supervisionContract":1/"supervisionContract":2/' "$agents_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/stale-capability-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a stale supervision contract\n' >&2
  exit 1
fi
grep -F 'Supervision contract     INCOMPATIBLE (Agents=2 Mobile=1; run gestalt update, then restart Mobile)' \
  "$test_root/stale-capability-doctor.out" >/dev/null
write_capability_manifests

sed -i 's/,"session-verdict"//' "$mobile_capability_manifest"
if bash "$repo_root/public/gestalt" doctor > "$test_root/partial-capability-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a partial Mobile capability manifest\n' >&2
  exit 1
fi
grep -F 'Mobile supervision       INCOMPATIBLE (missing session-verdict; run gestalt update, then restart Mobile)' \
  "$test_root/partial-capability-doctor.out" >/dev/null
write_capability_manifests

if GESTALT_TEST_CONTEXT_PLUGIN_ENABLED=true \
  bash "$repo_root/public/gestalt" doctor > "$test_root/enabled-plugin-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted the manifest MCP source as enabled\n' >&2
  exit 1
fi
grep -F 'ENABLED (disable it; native bridge owns startup)' \
  "$test_root/enabled-plugin-doctor.out" >/dev/null

if GESTALT_TEST_CONTEXT_PLUGIN_ENABLED=true \
  bash "$repo_root/public/gestalt" cli -- --help > "$test_root/enabled-plugin-cli.out" 2>&1; then
  printf 'cli unexpectedly started with the manifest MCP source enabled\n' >&2
  exit 1
fi
grep -F 'context-mode plugin source must remain disabled' \
  "$test_root/enabled-plugin-cli.out" >/dev/null

if GESTALT_TEST_CONTEXT_MCP_ENABLED=false \
  bash "$repo_root/public/gestalt" doctor > "$test_root/disabled-mcp-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted the native MCP as disabled\n' >&2
  exit 1
fi
grep -E '^Native context MCP +MISSING OR DISABLED$' \
  "$test_root/disabled-mcp-doctor.out" >/dev/null

if GESTALT_TEST_CONTEXT_PLUGIN_VERSION=9.9.9 \
  bash "$repo_root/public/gestalt" doctor > "$test_root/skew-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted plugin version skew\n' >&2
  exit 1
fi
grep -F 'MISMATCH (gestalt=2.1.0 context-mode=9.9.9)' "$test_root/skew-doctor.out" >/dev/null

rm -f -- "$prepared_runtime/.context-mode-prepared.json"
if bash "$repo_root/public/gestalt" doctor > "$test_root/runtime-doctor.out" 2>&1; then
  printf 'doctor unexpectedly accepted a missing prepared runtime marker\n' >&2
  exit 1
fi
grep -F "NOT PREPARED ($prepared_runtime)" "$test_root/runtime-doctor.out" >/dev/null

if CODEX_HOME=relative bash "$repo_root/public/gestalt" version > /dev/null 2>&1; then
  printf 'expected relative CODEX_HOME to be rejected\n' >&2
  exit 1
fi

printf 'gestalt-cli.test: PASS\n'
