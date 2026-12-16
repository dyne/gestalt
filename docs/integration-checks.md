# Cross-repository checks

The manager pull request and release workflows call **Gestalt integration**
with their target-built Windows helper. It builds the npm package and tests
the Unix entry against the latest main commits of Agents, Mobile and Skills.
For a pull request from this repository, a same-named branch in a dyne peer
takes precedence over that peer's main. Merge coordinated peer changes first,
then rerun integration against their merged revisions before merging Manager.
Historical compatibility tests keep their own pins.

Each run resolves the peer commits once and links them in the job summary.
To reproduce a combination, dispatch the integration workflow with any or
all of those full commit SHAs. Omitted inputs use main. The manual run uses
the compiled CLI. Both modes build the Mobile server, record four revisions
and artifact digests, and run offline tests after checkout and dependency
installation. These choices only affect tests. They do not set update targets.

For local development use sibling checkouts named `gestalt`, `gestalt-agents`,
`gestalt-mobile` and `gestalt-skills`. With Node 24 and locked dependencies
installed in the manager and Mobile, run these from the parent directory.

```sh
python3 gestalt-skills/scripts/package.py check
npm --prefix gestalt-mobile run build:server
npm --prefix gestalt run build:cli
npm --prefix gestalt run test:ecosystem
```

Fetch the Skills history and tags. The test installs the latest reachable
stable tag with a different version and upgrades it to the checkout's HEAD
in one disposable home. It checks removed links, preserved choices and a
repeat update, then removes the home. An explicit source override must stay unverified. Keep the historical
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
  The CLI and Mobile read it from the installed plugin cache. Older installs
  still gate Serena and Playwright on host readiness.
- Mobile owns `test/skill-profile-cases.json`. Its client and server share
  one path matcher. The CLI uses the same behavior cases so changes to
  formatting or implementation can ship independently.
- The manager owns `src/cli/runtime/skill-manifest.mjs` and the regions
  marked `BEGIN SHARED` in its runtime and setup modules. Edit those sources
  and run `npm run generate:launcher`. Check with
  `node scripts/embed-launcher.mjs --check`. The self-contained launcher keeps
  platform-specific adapters outside the generated regions.
