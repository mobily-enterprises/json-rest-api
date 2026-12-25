# Historical material

This directory preserves superseded plans, execution logs, migration drafts,
abandoned experiments and duplicate documentation from before the 2.0 release.
The original relative paths are retained beneath `old/` where practical.

These files are reference material, not maintained code or release documentation.
Do not run their scripts or treat their TODOs as the current implementation plan.
They are excluded from linting and npm packages, and no project command runs
them: every test script and the database runner name their own `tests/` files.
The dead `*.test.js` and `test-*.js` files here would only load under a bare
`node --test` from the repository root, which is not a supported command (it
also loads `tests/integration/`, which needs the database runner). See
[tests/README.md](../tests/README.md) for how the current suite runs.

The maintained migration guides are [Migrating to 2.0](../docs/GUIDE/33-migrating-to-v2.md)
and [Migrating to 3.0](../docs/GUIDE/35-migrating-to-v3.md).
See [contributing](../docs/contributing.md) for current development commands.

`local/` contains ignored local tool history. It is neither tracked nor packaged.
The pre-runtime checkpoint is `f242aa5`; dependency removal is committed in `2b35f67`.
