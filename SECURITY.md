# Security

## Reporting a problem

Please report security problems privately, not in a public issue. Use the repository's
private vulnerability reporting: [report a vulnerability](https://github.com/joshbodunrin/nomi/security/advisories/new).

Include what you found, the version (`nomi version`, and `pip show nomi-sdk` for the
SDK), your OS, and the steps to reproduce it. Don't include real prompts, replies, keys
or tokens; made-up data is enough.

We will acknowledge the report and keep you updated while we fix it.

## Supported versions

Only the latest release gets security fixes.

## What nomi protects, and what it doesn't

- The receiver, viewer and HTTP API listen on `127.0.0.1` only. They refuse requests
  whose `Host` isn't their own address, and the receiver refuses browser pages.
- Two credentials guard them: a write token for your agents and a read token for the
  viewer, CLI and MCP server. Both are 256 random bits in private files in the nomi home
  (mode 0600, in a 0700 folder).
- Anyone who can read your home folder as your user can read those files and every
  recorded run. nomi does not protect against that user.
- Common key and token shapes are masked before anything is stored. That is pattern
  matching, not secret detection; see [what nomi stores](docs/what-is-stored.md).
- Release archives are not yet signed or notarized. Check them against `SHA256SUMS`;
  `install.sh` does this for you.

[Operating nomi](docs/operating.md) covers rotating the credentials.
