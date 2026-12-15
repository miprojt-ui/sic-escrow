import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { createPublicClient, http } from "viem";

const demoDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const npm = process.platform === "win32" ? "npm.cmd" : "npm";

function runDemo(env: NodeJS.ProcessEnv) {
  return spawnSync(npm, ["run", "demo", "--silent"], {
    cwd: demoDir,
    env,
    encoding: "utf8",
    timeout: 30_000,
  });
}

test("dry-run needs no RPC and starts no writes", () => {
  const env: NodeJS.ProcessEnv = { ...process.env, SIC_RPC_URL: "http://127.0.0.1:1" };
  delete env.SIC_ALLOW_WRITES;
  const result = runDemo(env);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /DRY RUN/);
  assert.match(result.stdout, /No RPC clients, deploys, signatures or transactions/);
  assert.doesNotMatch(result.stdout, /SIC two-agent demo — WRITE/);
});

test("chain 8453 is refused before keys or writes without SIC_MAINNET", async (t) => {
  const port = 18_593;
  const rpcUrl = `http://127.0.0.1:${port}`;
  const anvil = spawn(process.env.ANVIL_BIN ?? "anvil", [
    "--host", "127.0.0.1",
    "--port", String(port),
    "--chain-id", "8453",
    "--silent",
  ], { stdio: "ignore" });
  t.after(() => { anvil.kill(); });

  const client = createPublicClient({ transport: http(rpcUrl) });
  let ready = false;
  for (let attempt = 0; attempt < 60; attempt++) {
    try {
      assert.equal(await client.getChainId(), 8453);
      ready = true;
      break;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }
  assert.equal(ready, true, "local chain-8453 guard fixture did not start");

  const env: NodeJS.ProcessEnv = { ...process.env, SIC_ALLOW_WRITES: "true", SIC_RPC_URL: rpcUrl };
  delete env.SIC_MAINNET;
  delete env.SIC_POSTER_PRIVATE_KEY;
  delete env.SIC_WORKER_PRIVATE_KEY;
  delete env.SIC_USDC_ADDRESS;
  delete env.SIC_ESCROW_ADDRESS;
  const result = runDemo(env);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /Chain 8453 is Base mainnet/);
  assert.doesNotMatch(result.stdout, /SIC two-agent demo — WRITE/);
  assert.doesNotMatch(result.stdout, /postTask|postAndAssign|approve/);
});
