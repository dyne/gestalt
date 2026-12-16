# Cross-repository checks

The manager pull request and release workflows call **Gestalt integration**
with their target-built Windows helper. It builds the npm package and tests
the Unix entry against three reviewed peer commits. Update the SHA defaults
in `.github/workflows/gestalt-integration.yml` together when qualifying a new
combination. Historical compatibility tests keep their own pins.

To evaluate other revisions, dispatch the integration workflow with three
full commit SHAs. The manual run uses the compiled CLI. Both modes build
the Mobile server, record four revisions and artifact digests, and run offline
tests after checkout and dependency installation.

For local development use sibling checkouts named `gestalt`, `gestalt-agents`,
`gestalt-mobile` and `gestalt-skills`. With Node 24 and locked dependencies
installed in the manager and Mobile, run these from the parent directory.

```sh
python3 gestalt-skills/scripts/package.py check
npm --prefix gestalt-mobile run build:server
npm --prefix gestalt run build:cli
npm --prefix gestalt run test:ecosystem
```

The test installs the skills repository's local Git HEAD under a disposable
home. An explicit source override must stay unverified. Keep the historical
published-source browser qualification in Mobile for the verified badge.
On a dirty checkout the printed revisions identify the base commits. Rebuild
after changing source. A release check uses clean commits.

With the matching CI helper and provenance in `gestalt/dist/cli/native`, run
`npm run build:package` and `GESTALT_TEST_NPM_PACKAGE=1 npm run test:ecosystem`
from the manager directory. The Linux tests check the helper digest and use
the Unix launcher. The Windows jobs exercise native behavior.

The storage cases use a legacy v1 marker fixture, real v2 producers, the
Agents execution borrower and Mobile's SQLite-backed Forget adapter. They
check restart, simultaneous borrowers, blocked publication and final cleanup.
Model policy fixtures live in Agents under
`tests/plugins/gestalt/fixtures/model-policy-cases.json`. Both parsers accept
well-formed provider-specific efforts. Runtime catalog checks decide support.

## Shared inputs

- Agents owns `plugins/gestalt/skill-activation.json`. Its conditional entries
  are eligible for activation only when the corresponding host adapter is ready.
  The CLI and Mobile use checked snapshots so they also work with older installs.
- Mobile owns the portable one-to-one cache upgrade algorithm and
  `test/skill-profile-cases.json`. The client and server import the same
  implementation. The manager carries a checked copy under the same license.
- The manager owns `src/cli/runtime/skill-manifest.mjs` and the regions
  marked `BEGIN SHARED` in its runtime and setup modules. Edit those sources
  and run `npm run generate:launcher`. Check with
  `node scripts/embed-launcher.mjs --check`. The self-contained launcher keeps
  platform-specific adapters outside the generated regions.

After reviewing an upstream change, refresh only the affected snapshot from
the parent directory. Verify the diff and rerun the checks above.

```sh
cp gestalt-mobile/src/shared/plugin-skill-paths.ts gestalt/src/cli/skill-profiles/
cp gestalt-agents/plugins/gestalt/skill-activation.json gestalt/src/cli/skill-profiles/
cp gestalt-agents/plugins/gestalt/skill-activation.json gestalt-mobile/src/server/features/skills/model/
```

The consistency check compares activation metadata as JSON. Format Mobile's
copy with its repository formatter before committing.
