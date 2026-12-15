# SIC two-agent demo (local Anvil first)

A runnable Node 22 example of two agents using the SIC SDK with separate poster and worker keys. It executes real transactions against the repository's local `MockUSDC` and `SICEscrow` deployment and verifies the resulting states, settlement events and token balances.

**Current evidence is local Anvil only. No Base mainnet transaction is required or performed by the default commands.**

## What it proves

Each task uses `20_000` base units (0.020000 USDC, six decimals):

| Flow | Calls | Terminal proof |
| --- | --- | --- |
| A | `postTask → claimTask → submitResult → acceptTask` | `Open → Assigned → Submitted → Accepted`, `TaskAccepted` |
| B | `postAndAssign → submitResult → review window → finalizeTask` | `Assigned → Submitted → Accepted`, `TaskFinalized` |

For each flow the demo asserts:

- poster delta: `-20_000` base units;
- worker delta: `+19_900` base units;
- treasury delta: `+100` base units (0.50%);
- escrow delta and final task amount: zero;
- final poster allowance: zero;
- value conservation and the expected settlement event.

The demo makes approvals explicitly so their transaction hashes are present in the transcript. Both terminal states are named `Accepted` by the contract; the event distinguishes acceptance from timeout finalization.

## Prerequisites

- Node.js 22 or newer and npm.
- Foundry (`anvil`, `forge` and `cast`) from <https://book.getfoundry.sh>.
- The repository's Solidity dependencies and the two npm packages:

```bash
make deps
npm ci --prefix sdk
npm ci --prefix examples/agent-demo
```

If Foundry is installed outside `~/.foundry/bin`, set `FOUNDRY_HOME` to its directory. The runner checks both `$FOUNDRY_HOME` and `$FOUNDRY_HOME/bin`.

## Dry run (default)

```bash
./examples/agent-demo/run.sh
```

This only prints the plan. It does not need RPC, start Anvil, read private keys or create a wallet client.

## Full local Anvil run

```bash
./examples/agent-demo/run.sh --write
```

One command starts an isolated Anvil on `127.0.0.1:18545`, runs `DeployLocal.s.sol`, executes both flows, checks all assertions and stops Anvil on exit. It uses only the public Foundry development accounts from `sdk/scripts/anvilAccounts.ts`; those keys have no real value and are never printed.

Optional settings:

```bash
SIC_ANVIL_PORT=18546 ./examples/agent-demo/run.sh --write
SIC_DEMO_OUTPUT=/tmp/sic-agent-demo-result.json ./examples/agent-demo/run.sh --write
```

The JSON output contains task IDs, transaction hashes, states, events and balance deltas. It contains no private keys.

## Negative tests and typecheck

```bash
npm test --prefix examples/agent-demo
npm run typecheck --prefix examples/agent-demo
```

The tests prove that dry-run works without RPC and that a local fixture using chain ID 8453 is rejected before keys or writes when `SIC_MAINNET` is absent. Set `ANVIL_BIN` if `anvil` is not on your PATH.

## Mainnet guard and later funded run

Mainnet is refused by default. A future funded run requires all of these explicit values, plus a separate key for each role:

```bash
SIC_MAINNET=true \
SIC_ALLOW_WRITES=true \
SIC_RPC_URL=<base-rpc-url> \
SIC_USDC_ADDRESS=<base-usdc-address> \
SIC_ESCROW_ADDRESS=<deployed-sic-escrow-address> \
SIC_POSTER_PRIVATE_KEY=<secret-from-your-key-store> \
SIC_WORKER_PRIVATE_KEY=<different-secret-from-your-key-store> \
SIC_FLOW=accept \
SIC_DEMO_OUTPUT=<safe-output-path> \
npm run demo --prefix examples/agent-demo
```

Use only a dedicated funded wallet and a round trip of at most 0.020000 USDC per task. `SIC_FLOW=accept` is the supported mainnet path; the timeout path is demonstrated locally because it would require waiting for the real review window. Never commit real keys or place them in this README.

## Scope

- Uses `src/SICEscrow.sol` (the SDK's current v0.3 contract), not the v0.4 draft.
- The local deploy sets a 50 bps fee and a three-day review window.
- `SIC_FLOW=accept`, `SIC_FLOW=finalize` or `SIC_FLOW=both` can select local flows; default is `both`.
- This example is development evidence, not an audit or a guarantee of mainnet funding.

MIT licensed, like the repository.
