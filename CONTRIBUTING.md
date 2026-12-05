# Contributing

Use Bun 1.3.14 or later:

```sh
bun install --frozen-lockfile
bun run typecheck
bun run test
bun run build
bun run verify:package
```

The test command includes the OpenTUI Solid compiler preload. Plain `bun test`
does not provide equivalent reactive sidebar coverage.

When rebuilding an unpacked npm tarball, first copy `dist/bun.lock.txt` to
`bun.lock`; npm omits the original lockfile from published packages. Git clones
already contain `bun.lock`.

- Keep changes focused on the supported OpenCode version.
- Preserve native provider behavior, streaming, cancellation and final subagent
  reporting; do not replace the bundled provider with a local model factory.
- Keep stable credential IDs separate from display indices.
- Add regression coverage for changed behavior, using synthetic credentials and
  owned local transports. Live-account tests require explicit owner permission.
- Keep tokens, databases, personal account data and private logs out of commits.
- Git plugin installs disable lifecycle scripts: source exports must work
  without generated `dist` files.

Source is in `src/`, tests in `test/`, packaging helpers in `scripts/`, and
automation in `.github/workflows/`. Generated output is not committed.

Contributions are licensed under [GPL-3.0-only](LICENSE).
