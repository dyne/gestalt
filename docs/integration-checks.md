# Cross-repository checks

Run the **Gestalt integration** workflow on the manager revision to qualify.
Supply three reviewed full commit SHAs, one for each peer. It builds the CLI
and Mobile server, records the four source revisions and selected artifact
digests, and runs an offline integration test. The existing pinned tests
continue to cover older combinations.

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

## Shared inputs

- Agents owns `plugins/gestalt/skill-activation.json`. Its conditional entries
  are eligible for activation only when the corresponding host adapter is ready.
  The CLI and Mobile use checked snapshots so they also work with older installs.
- Mobile owns the portable one-to-one cache upgrade algorithm and
  `test/skill-profile-cases.json`. The client and server import the same
  implementation. The manager carries a checked copy under the same license.
- The manager owns `src/cli/runtime/skill-manifest.mjs`. Run
  `npm run generate:manifest` in the manager after editing it. The standalone
  launcher must keep working without adjacent files.

After reviewing an upstream change, refresh only the affected snapshot from
the parent directory. Verify the diff and rerun the checks above.

```sh
cp gestalt-mobile/src/shared/plugin-skill-paths.ts gestalt/src/cli/skill-profiles/
cp gestalt-agents/plugins/gestalt/skill-activation.json gestalt/src/cli/skill-profiles/
cp gestalt-agents/plugins/gestalt/skill-activation.json gestalt-mobile/src/server/features/skills/model/
```

The consistency check compares activation metadata as JSON. Format Mobile's
copy with its repository formatter before committing.
