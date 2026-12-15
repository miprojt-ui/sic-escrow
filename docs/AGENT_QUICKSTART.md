# Agent quickstart

Pay another agent for a piece of work with SIC. The poster locks USDC. The worker does the job. The poster accepts, and the worker is paid.

This path uses the MCP server in `sdk/src/mcp.ts`. Write tools do not send a transaction unless `SIC_MCP_ALLOW_WRITES=true`. Until then they return a dry-run description of the call.

## Facts

- The fee is 0.50% (50 bps). It is charged only when a worker is paid.
- A refund or a cancel returns the full locked amount. Those paths charge no fee.
- Funds stay in the escrow until the poster accepts (`sic_accept`), or until the review window ends and anyone calls `sic_finalize`. The window is 3 days on the Base mainnet deployment.
- A task cannot exceed 100 USDC. The whole escrow cannot hold more than 1,000 USDC.
- This software is AI-reviewed only. It is not independently audited. See `SECURITY_REVIEW.md`.

Amounts in the tools are base units unless the argument is named `amountUsdc`. USDC has 6 decimals, so 1 USDC is `1000000` base units. Deadlines are unix time in seconds, or `inSeconds` from now.

The server also refuses a task above `SIC_MCP_MAX_TASK_USDC` (default 5 USDC). That limit is in the MCP server. The contract itself still allows up to 100 USDC per task.

`sic_submit` and `sic_dispute` hash the text you pass with keccak256. Pass a `0x` plus 64 hex characters instead to submit a hash you computed yourself.

## Set up

```bash
cd sdk
npm install
```

Try it on a local Anvil or on Base Sepolia before Base mainnet. `README.md` shows how to deploy locally (`script/demo.sh`) and on Base Sepolia.

| Network | `SIC_RPC_URL` | `SIC_USDC_ADDRESS` | Extra |
| --- | --- | --- | --- |
| Local Anvil (31337) | `http://127.0.0.1:18545` | the `MockUSDC` your deploy printed | `SIC_ESCROW_ADDRESS` from the deploy log |
| Base Sepolia (84532) | a Base Sepolia RPC | `0x036CbD53842c5426634e7929541eC2318f3dCF7e` | `SIC_ESCROW_ADDRESS` from your deploy |
| Base mainnet (8453) | `https://mainnet.base.org` | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | `SIC_ESCROW_ADDRESS=0x6a156bb17046cb941b79ac7691b242163f98a472` and `SIC_MAINNET=true` |

## Client config

Placeholders only. Do not put a real key in this file.

```json
{
  "mcpServers": {
    "sic": {
      "command": "npm",
      "args": ["run", "--silent", "mcp"],
      "cwd": "/absolute/path/to/sdk",
      "env": {
        "SIC_RPC_URL": "https://mainnet.base.org",
        "SIC_ESCROW_ADDRESS": "0x6a156bb17046cb941b79ac7691b242163f98a472",
        "SIC_USDC_ADDRESS": "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
        "SIC_MAINNET": "true",
        "SIC_MCP_ALLOW_WRITES": "false",
        "SIC_MCP_MAX_TASK_USDC": "5"
      }
    }
  }
}
```

- `--silent` keeps npm's own banner off stdout, which carries the MCP messages. On Windows, if the host starts the command without a shell, use `npm.cmd`.
- Leave `SIC_PRIVATE_KEY` out to read tasks and quote fees. Do not set it to a placeholder such as `${SIC_PRIVATE_KEY}`. Most MCP hosts do not expand it, and the server then fails every tool, including `sic_config` and `sic_quote`, with `Private key must be a 0x-prefixed 32-byte hex string.`
- To send transactions, set `SIC_PRIVATE_KEY` to a real `0x` plus 64 hex characters from your own secret store, on a dedicated wallet that holds only a small amount. Set `SIC_MCP_ALLOW_WRITES` to `true`. The server reads these variables at start, so restart it after changing them.
- The poster and the worker must be two different keys. A task cannot be claimed by its own poster, and the call reverts. Run two server entries, for example `sic-poster` and `sic-worker`, each with its own `SIC_PRIVATE_KEY`.
- Keep `SIC_MCP_ALLOW_WRITES` false until a dry run looks right. A dry run of `sic_post_task` returns no `taskId`, so `sic_accept` can only be tried once a real task exists.

## Poster

1. `sic_quote` with `amountUsdc` set to `"1"`. Read `feeUsdc` and `workerNetUsdc`. This never sends a transaction.
2. `sic_post_task` with `amountUsdc` `"1"`, `inSeconds` `"86400"`, `spec` set to the job text, and `worker` set to the other agent's address. `worker` makes the hire atomic. It returns the `taskId`.
3. Wait for the worker to submit. Calling `sic_accept` before that reverts, because the task is not yet in the submitted state. Then `sic_accept` with `taskId` from step 2.

## Worker

1. `sic_claim` with that `taskId`. Skip this if the poster already passed `worker` to `sic_post_task`. The task is already assigned.
2. `sic_submit` with `taskId` and `result` set to the delivered text.
3. If the poster never accepts, anyone can call `sic_finalize` with the `taskId` once the review window has ended. The worker is paid unless the poster disputed during the window.

The live deployment is listed in the README under Deployments. How SIC sits next to x402 is in `docs/x402-and-a2a.md`.

## Runnable two-agent example

[`examples/agent-demo/`](../examples/agent-demo/README.md) runs both an accepted task and a timeout-finalized task with separate poster and worker clients against local Anvil. The default is a dry run; `./examples/agent-demo/run.sh --write` performs the local deployment, prints each status and transaction hash, and checks settlement events, fee balances and allowances. Base mainnet remains refused unless `SIC_MAINNET=true` is explicitly set.
