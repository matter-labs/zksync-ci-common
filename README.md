# ZKsync Era: common CI actions and workflows for ZKsync repositories.

[![Logo](eraLogo.png)](https://zksync.io/)

ZKsync Era is a layer 2 rollup that uses zero-knowledge proofs to scale Ethereum without compromising on security or
decentralization. Since it's EVM compatible (Solidity/Vyper), 99% of Ethereum projects can redeploy without refactoring
or re-auditing a single line of code. ZKsync Era also uses an LLVM-based compiler that will eventually let developers
write smart contracts in C++, Rust and other popular languages.

This repository contains common CI actions and workflows for ZKsync repositories.

## AI Security Review

The [AI Security Review engine](ai-security-review/README.md) provides reusable pull-request and merge-queue review.
See its [integration examples](ai-security-review/examples/README.md) and [maintainer guide](ai-security-review/MAINTAINING.md).

## Cargo deny fix

[`cargo-deny-fix.yaml`](.github/workflows/cargo-deny-fix.yaml) runs cargo-deny on every workspace of the calling
repository and has Claude open a PR with the fixes, or an issue for what it could not fix. Each workspace needs a
`deny.workspace.toml` next to its `Cargo.toml`, checked after the repository's root `deny.toml`.

```yaml
on:
  schedule:
    - cron: "0 6 * * *"
  workflow_dispatch:

concurrency:
  group: cargo-deny-fix
  cancel-in-progress: false

jobs:
  cargo-deny-fix:
    uses: matter-labs/zksync-ci-common/.github/workflows/cargo-deny-fix.yaml@<sha>
    permissions:
      actions: write
      contents: read
      issues: write
      pull-requests: read
    with:
      workspaces: core prover
      cargo-deny-version: 0.19.0
    secrets:
      ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
      MATTERLABS_BOTS_APP_ID: ${{ secrets.MATTERLABS_BOTS_APP_ID }}
      MATTERLABS_BOTS_PRIVATE_KEY: ${{ secrets.MATTERLABS_BOTS_PRIVATE_KEY }}
```

## License

This project is distributed under the terms of either:
- Apache License, Version 2.0, ([LICENSE-APACHE](LICENSE-APACHE) or <http://www.apache.org/licenses/LICENSE-2.0>)
- MIT license ([LICENSE-MIT](LICENSE-MIT) or <https://opensource.org/blog/license/mit/>)
