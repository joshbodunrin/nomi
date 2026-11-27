# Licensing

nomi is self-hosted: it runs on your own machine. Copyright 2026 Joshua Bodunrin.

Different parts of nomi are under different licences:

| Part | Where | Licence |
| --- | --- | --- |
| The `nomi` program: receiver, store, viewer, CLI and MCP server (and `nomi-receiver`) | the release downloads; its source is not in this repository | [Elastic License 2.0](LICENSE) |
| Docs, guides and `install.sh` | the rest of this repository | [Elastic License 2.0](LICENSE) |
| The examples | [`examples/`](examples/) | [Apache License 2.0](examples/LICENSE) |
| The Python SDK (`nomi-sdk`, installed from the release's wheel) | [`sdk/python/`](sdk/python/) | [Apache License 2.0](sdk/python/LICENSE) |
| The TypeScript SDK (`runnomi-sdk` for Node.js) | [`sdk/typescript/`](sdk/typescript/) | [Apache License 2.0](sdk/typescript/LICENSE) |
| The skills `attach-nomi` and `debug-agent-with-nomi` | [`skills/`](skills/) | [Apache License 2.0](skills/LICENSE) |

The SDKs, the skills and the examples go inside your own applications and projects, so
they are under Apache 2.0, which lets you ship them with your code. The program is under the Elastic
License 2.0: you can use it and run it for yourself and your organisation; among its
limits, you may not offer it to others as a hosted or managed service.
Read [LICENSE](LICENSE) for the exact terms.

The name nomi™ is not licensed under either licence. See [name use](docs/name-use.md).

Third-party components keep their own licences; see
[docs/dependency-licences.md](docs/dependency-licences.md).
