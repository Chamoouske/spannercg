# How to contribute

We'd love to accept your patches and contributions to this project.

## Before you begin

### Sign our Contributor License Agreement

Contributions to this project must be accompanied by a
[Contributor License Agreement](https://cla.developers.google.com/about) (CLA).
You (or your employer) retain the copyright to your contribution; this simply
gives us permission to use and redistribute your contributions as part of the
project.

If you or your current employer have already signed the Google CLA (even if it
was for a different project), you probably don't need to do it again.

Visit <https://cla.developers.google.com/> to see your current agreements or to
sign a new one.

### Review our community guidelines

This project follows
[Google's Open Source Community Guidelines](https://opensource.google/conduct/).

## Development setup

You need Node.js 22.16+ or 24+ (`engines` in `package.json`; 23.x is not supported). No Google Cloud account is needed for development or for the default test run.

```bash
npm ci
npm run build   # tests that run the CLI use dist/, so build first
npm test        # vitest run
```

- Run the suite with a throwaway home so it can never touch your real configuration: point `HOME`, `USERPROFILE` and `APPDATA` at an empty folder first. The test setup already redirects them per worker; the sandbox is a second line of defence.
- A few test files fail on a clean Windows checkout for reasons unrelated to your change (permission errors on cleanup, timeouts). [docs/BASELINE-TESTES.md](docs/BASELINE-TESTES.md) lists them; a change must not make that list longer.
- The Spanner Omni integration tests need a local Docker container and are described in the [README](README.md#run-locally-with-spanner-omni-instead-of-cloud-spanner).

## Contribution process

### Code reviews

All submissions, including submissions by project members, require review. We
use GitHub pull requests for this purpose. Consult
[GitHub Help](https://help.github.com/articles/about-pull-requests/) for more
information on using pull requests.
