# Dependency licences

Checked 2026-11-18 against the program's Go modules, sdk/python/pyproject.toml and the installed
packages' own licence files and metadata. Nothing found conflicts with shipping the
binary under the Elastic License 2.0 or the SDK and skills under the Apache License 2.0.

## Linked into the `nomi` and `nomi-receiver` binaries

The release archive copies each module's licence and notice files into `licenses/`.

| Module | Version | Licence |
| --- | --- | --- |
| github.com/dustin/go-humanize | v1.0.1 | MIT |
| github.com/google/uuid | v1.6.0 | BSD-3-Clause |
| github.com/grpc-ecosystem/grpc-gateway/v2 | v2.27.2 | BSD-3-Clause |
| github.com/mattn/go-isatty | v0.0.20 | MIT |
| github.com/ncruces/go-strftime | v1.0.0 | MIT |
| github.com/remyoudompheng/bigfft | v0.0.0-20230129092748 | BSD-3-Clause |
| go.opentelemetry.io/proto/otlp | v1.9.0 | Apache-2.0 |
| golang.org/x/exp, x/net, x/sys, x/text | see go.mod | BSD-3-Clause (plus the Go PATENTS grant) |
| google.golang.org/genproto/googleapis/api and /rpc | v0.0.0-20250825161204 | Apache-2.0 |
| google.golang.org/grpc | v1.75.1 | Apache-2.0 (with NOTICE.txt) |
| google.golang.org/protobuf | v1.36.10 | BSD-3-Clause (plus PATENTS) |
| modernc.org/libc | v1.67.6 | BSD-3-Clause; bundles musl libc, go-netdb and nixpkgs parts under MIT (LICENSE-3RD-PARTY.md) |
| modernc.org/mathutil | v1.7.1 | BSD-3-Clause |
| modernc.org/memory | v1.11.0 | BSD-3-Clause (plus mmap-go's BSD-3-Clause) |
| modernc.org/sqlite | v1.44.3 | BSD-3-Clause; SQLite itself is public domain (SQLITE-LICENSE) |

Other modules listed in go.sum (for example hashicorp/golang-lru/v2 under MPL-2.0) are
only test or tooling dependencies of those modules and are not compiled into the binary.

## TypeScript SDK (`sdk/typescript`, `runnomi-sdk` 1.0.1)

Checked 2026-11-23 against `sdk/typescript/package.json`. The package has no runtime
dependencies and nothing is vendored into it. `@opentelemetry/api` (>=1.4.0 <2,
Apache-2.0) is an optional peer: the SDK uses the application's copy when there is one
and never installs one. An adapter loads no framework; the framework packages are the
application's own, under their own licences.

## Python SDK (`nomi-sdk`, the release's wheel)

Nothing is vendored into the wheel; pip installs these separately.

| Package | Tested version | Licence | Needed for |
| --- | --- | --- | --- |
| opentelemetry-proto | 1.38.0 | Apache-2.0 | always |
| protobuf | 6.33.6 | BSD-3-Clause | always (via opentelemetry-proto) |
| openai-agents | 0.24.0 | MIT | extra `openai-agents` |
| openai | 3.51.0 | Apache-2.0 | extra `openai-agents` |
| langchain-core | 1.8.1 | MIT | extra `langchain` |
| claude-agent-sdk | 0.2.184 | MIT | extra `claude-agent-sdk` |
| mcp | 2.3.0 | MIT | extra `claude-agent-sdk` |

The tested environment (requirements-tested.txt, 91 packages) is otherwise MIT, BSD and
Apache-2.0, except four transitive packages under MPL-2.0: certifi, orjson (MPL-2.0 for
part of it), tqdm (part) and pathspec. They come in through the optional frameworks and
the test tools, are installed by the user and never shipped by nomi, and MPL-2.0 only
covers changes to those files, so they do not affect nomi's licences.

The `claude-agent-sdk` wheel ships the Claude Code program, which has its own terms
from Anthropic. nomi does not bundle it; users who choose that extra install it.

## Fonts and other assets

- The viewer bundles no fonts, images or icons. Its stylesheet names "Geist Mono" first
  and falls back to system monospace fonts; nothing is downloaded or embedded.
