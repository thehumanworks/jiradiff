# Instructions for coding agents

README.md explains what jiradiff does and how the source is laid out ([Develop](README.md#develop)).

## Tools come from Nix

- A missing tool is never a reason to stop, skip a step or hand it back. Install it with Nix and finish the job:
  - the project needs it again: add it to the dev shell in `flake.nix`;
  - a one-off: `nix shell nixpkgs#<package> -c <command>`.
- Run project commands in the dev shell: `nix develop -c <command>`. It has Bun, Playwright's browsers (from Nix) and the fonts for screenshots.
- The npm `playwright` in package.json must match nixpkgs' `playwright-driver` version. After a `nix flake update`, the shell warns when they differ: `bun add -d playwright@<version>`.

## Visual changes need a screenshot

Look at the screenshot before calling the work done:

- Terminal views (board, diff, interactive viewer): `nix develop -c bun run shot board|diff <out.png>`, with `--width`, `--height`, `--select KEY` and `--theme light` as needed.
- HTML report: `nix develop -c bun run test:mobile -- --shots <dir>`. This also fails on layout problems at 8 widths, in light and dark mode.
- When a change alters what `docs/*.png` show, regenerate them: `docs/board.png` with `bun run shot board docs/board.png`; `docs/mobile.png` from the 360 px `--shots`, changes tab (left) and board (right).

## Tests

- Test the parts you are least sure of, and the edge cases, before you finish. Throwaway scripts in a scratch directory are fine for that.
- Keep the suite lean. Add a test only when it guards behaviour a later change could break, and extend an existing test before writing a new one.
- Property tests (Hegel, `test/property/`) run in `bun test` with a fixed seed but not in `nix flake check`, which has no `node_modules`. After changing the changelog replay, time in status or the last-visit cookie, also run the long profile: `JIRADIFF_PROPERTY=long bun run test:prop`. When a property fails, keep the shrunk case as an explicit test in the ordinary suite.
- Before finishing, run: `bun run check` (format check, Biome lint, typecheck, unit tests; a few seconds), `nix flake check` (builds the package, which runs the unit tests), `nix fmt -- --ci -f nixfmt` after editing Nix files, and `bun run test:mobile` after HTML changes.
- The git hooks in `.githooks/` (the dev shell turns them on) run `bun run check` before a commit and `nix flake check` before a push. Fix what they report; `--no-verify` is only for emergencies.
- Biome (settings in `biome.jsonc`) formats and lints TypeScript and JSON. Until the one-off reformat commit lands, do not run `bun run format` or bare `nix fmt`: they reformat files other branches are editing. Format only the files you create, with `biome format --write <file>`; the commit check enforces this for new files and for files already formatted. Lint, unlike the format check, applies to the whole tree at once.

## Versions

The version is in `package.json` and `src/version.ts` (the Nix package's install check fails when they differ), and in the `jiradiff serve` example in README.md.
