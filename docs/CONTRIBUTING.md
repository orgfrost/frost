# Contributing

Thanks for helping. Report security vulnerabilities privately via GitHub Security Advisories as described in [SECURITY.md](SECURITY.md#reporting-a-vulnerability). Do not open public issues for security reports.

## What's likely to be accepted

The following changes are welcome:

- Bug fixes
- Platform-specific filesystem, OS or scheduler fixes
- Compatibility fixes for SSH servers, NAS appliances and S3 providers
- Performance and memory improvements for backup, restore or verification
- Test coverage for uncovered behaviour
- Documentation improvements

Open an issue to discuss design before working on changes that alter cryptographic primitives, repository formats, dependencies, new storage backends or the TUI layout.

## How it works

1. For small fixes, open a pull request against `main`.
2. For larger changes, open an issue to agree on the approach before submitting code.
3. Pull requests are squash-merged after review and passing CI.

## Setup

Clone the repository and build dependencies:

```sh
git clone https://github.com/orgfrost/frost
cd frost
npm ci --ignore-scripts
```

If you're developing on a machine with active scheduled backups, disable the scheduler during testing:

```sh
frost config set schedule.enabled false
```

[ARCHITECTURE.md](ARCHITECTURE.md) outlines the system design and component boundaries.

## Rules

- New behaviour must include automated tests.
- Never log, display or transmit encryption keys or recovery phrases outside `frost key show` and `frost init`.
- Repository format modifications require a version increment in `src/core/repo.ts` and explicit migration handling.
- Changes to the Permafrost API require updating [PERMAFROST.md](PERMAFROST.md) and reference tests in `test/core/storage.test.ts` together.
- Tests must use isolated temporary directories and loopback servers. Never modify active system scheduler definitions, launch external desktop applications or access external networks during tests.
- Native filesystem calls must fail closed without path-based fallback logic.

## Code style

Code formatting is enforced by Prettier (`npm run format`).

- Source files start with a brief header comment describing their role, followed by imports.
- Comments explain rationale in plain sentences wrapped at 120 columns. Avoid line-by-line narration.
- Use explicit identifiers (`engine`, `prompt`, `chunk`). Single letters are reserved for short callback arguments.
- Use shared utilities (`src/core/errors.ts`, `src/core/abort.ts`, `src/core/time.ts`, `src/ui/text.ts`, `src/ui/colors.ts`) rather than introducing duplicates.

## Verification before submitting

Run CI checks locally from the repository root:

```sh
npm ci --ignore-scripts
npm run audit:dependencies
npm run format:check
npm run check
npm test
npm audit
```

Verify shell scripts using `bash -n` and `shellcheck`. Do not run `scripts/release.sh`.

When modifying TUI components, verify rendering at various terminal dimensions with `npm run demo`.

## Pull requests

- Keep pull requests focused on a single change.
- Explain the problem and summarise the solution.
- For UI changes, attach before and after terminal screenshots.
- For logic modifications, detail how the change was tested.
- Reference corresponding issues with `Fixes #123`.
- Use concise, descriptive titles that serve directly as squashed commit messages.

## Issues

Before opening an issue, check existing tickets and documentation at [getfro.st/help](https://getfro.st/help). Bug reports should include your Frost version (`frost --version`), operating system, storage backend, the command executed and terminal output. Exclude credentials and recovery phrases.