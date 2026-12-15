import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertSupportedChain,
  createSicClient,
  type SicClient,
} from "../../sdk/src/client.ts";
import { sicEscrowAbi } from "../../sdk/src/abi.ts";
import { formatUnitsExact } from "../../sdk/src/format.ts";
import {
  createPublicClient,
  createTestClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  http,
  parseEventLogs,
  type Address,
  type Hash,
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";

const TASK_AMOUNT = 20_000n; // 0.020000 MockUSDC, six decimals.
const RESULT_A = "Agent A delivered the requested result; poster accepts after review.";
const RESULT_B = "Agent B delivered the requested result; worker finalizes after the review window.";
const SPEC_A = "Local demo A: post, claim, submit and accept.";
const SPEC_B = "Local demo B: post-and-assign, submit and finalize after review.";
const WRITE_ENABLED = process.env.SIC_ALLOW_WRITES === "true";
const secrets: string[] = [];

type BroadcastTx = {
  transactionType?: string;
  contractName?: string;
  contractAddress?: string | null;
};

type Step = {
  action: string;
  hash?: Hash;
  status?: string;
  detail?: string;
};

type FlowResult = {
  flow: "accept" | "finalize";
  taskId: string;
  amountMicroUsdc: string;
  feeMicroUsdc: string;
  workerNetMicroUsdc: string;
  steps: Step[];
  settlementEvent: "TaskAccepted" | "TaskFinalized";
  finalStatus: string;
  finalTaskAmount: string;
  finalAllowance: string;
  balances: {
    posterDelta: string;
    workerDelta: string;
    treasuryDelta: string;
    escrowDelta: string;
  };
};

function repoRoot(): string {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
}

function readBroadcast(root: string): { usdc: Address; escrow: Address } {
  const candidates = [
    path.join(root, "broadcast/DeployLocal.s.sol/31337/run-latest.json"),
    path.join(root, "broadcast/DeployLocal.s.sol/1337/run-latest.json"),
  ];
  const file = candidates.find((candidate) => existsSync(candidate));
  if (!file) throw new Error(`No local deploy broadcast found: ${candidates.join(", ")}`);
  const json = JSON.parse(readFileSync(file, "utf8")) as { transactions?: BroadcastTx[] };
  const creates = (json.transactions ?? []).filter((tx) => tx.transactionType === "CREATE");
  const usdc = creates.find((tx) => tx.contractName === "MockUSDC")?.contractAddress;
  const escrow = creates.find((tx) => tx.contractName === "SICEscrow")?.contractAddress;
  if (!usdc || !escrow) throw new Error(`Broadcast ${file} is missing MockUSDC or SICEscrow.`);
  return { usdc: getAddress(usdc), escrow: getAddress(escrow) };
}

function printDryRun(): void {
  console.log("SIC two-agent demo — DRY RUN");
  console.log("No RPC clients, deploys, signatures or transactions are created.");
  console.log("Local write command: ./examples/agent-demo/run.sh --write");
  console.log("Flow A: postTask → claimTask → submitResult → acceptTask");
  console.log("Flow B: postAndAssign → submitResult → review window → finalizeTask");
  console.log("Base mainnet (8453) additionally requires SIC_MAINNET=true and explicit funded wallets.");
}

async function waitReceipt(publicClient: PublicClient, hash: Hash) {
  const receipt = await publicClient.getTransactionReceipt({ hash });
  if (!receipt || receipt.status !== "success") throw new Error(`Transaction did not succeed: ${hash}`);
  return receipt;
}

async function recordStep(
  reader: SicClient,
  steps: Step[],
  action: string,
  taskId: bigint,
  hash?: Hash,
  detail?: string,
): Promise<void> {
  const task = await reader.readTask(taskId);
  const step: Step = { action, status: task.statusName };
  if (hash) step.hash = hash;
  if (detail) step.detail = detail;
  steps.push(step);
  console.log(`${action.padEnd(24)} task=${taskId} status=${task.statusName.padEnd(9)}${hash ? ` tx=${hash}` : ` ${detail ?? ""}`}`);
}

async function approveExactly(
  publicClient: PublicClient,
  wallet: WalletClient,
  reader: SicClient,
  amount: bigint,
): Promise<Hash[]> {
  const hashes: Hash[] = [];
  const owner = reader.account;
  const current = await reader.allowanceOf(owner);
  if (current >= amount) return hashes;
  if (current > 0n) {
    const reset = await wallet.writeContract({
      address: reader.usdc,
      abi: erc20Abi,
      functionName: "approve",
      args: [reader.escrow, 0n],
      account: owner,
      chain: wallet.chain,
    });
    await waitReceipt(publicClient, reset);
    hashes.push(reset);
  }
  const approval = await wallet.writeContract({
    address: reader.usdc,
    abi: erc20Abi,
    functionName: "approve",
    args: [reader.escrow, amount],
    account: owner,
    chain: wallet.chain,
  });
  await waitReceipt(publicClient, approval);
  hashes.push(approval);
  return hashes;
}

function assertSettlementEvent(receiptLogs: unknown[], expected: "TaskAccepted" | "TaskFinalized"): void {
  const events = parseEventLogs({ abi: sicEscrowAbi, logs: receiptLogs as never });
  if (!events.some((event) => event.eventName === expected)) {
    throw new Error(`Missing ${expected}; observed: ${events.map((event) => event.eventName).join(", ") || "none"}`);
  }
}

async function main(): Promise<void> {
  if (!WRITE_ENABLED) {
    printDryRun();
    return;
  }

  const rpcUrl = process.env.SIC_RPC_URL ?? "http://127.0.0.1:18545";
  const probe = createPublicClient({ transport: http(rpcUrl) });
  const chainId = await probe.getChainId();
  const chain = assertSupportedChain(chainId); // Refuses 8453 before loading keys unless explicitly enabled.
  const local = chainId === 31337 || chainId === 1337;
  const transport = http(rpcUrl);
  const publicClient = createPublicClient({ chain, transport });

  let posterKey: string;
  let workerKey: string;
  let usdc: Address;
  let escrow: Address;
  let expectedPoster: Address | undefined;
  let expectedWorker: Address | undefined;

  if (local) {
    const { ANVIL } = await import("../../sdk/scripts/anvilAccounts.ts");
    posterKey = ANVIL.poster.privateKey;
    workerKey = ANVIL.worker.privateKey;
    expectedPoster = ANVIL.poster.address;
    expectedWorker = ANVIL.worker.address;
    ({ usdc, escrow } = readBroadcast(repoRoot()));
  } else {
    posterKey = process.env.SIC_POSTER_PRIVATE_KEY ?? "";
    workerKey = process.env.SIC_WORKER_PRIVATE_KEY ?? "";
    usdc = getAddress(process.env.SIC_USDC_ADDRESS ?? "");
    escrow = getAddress(process.env.SIC_ESCROW_ADDRESS ?? "");
  }
  if (!/^0x[0-9a-fA-F]{64}$/.test(posterKey) || !/^0x[0-9a-fA-F]{64}$/.test(workerKey)) {
    throw new Error("Poster and worker private keys are required only for an explicitly enabled write run.");
  }
  if (posterKey === workerKey) throw new Error("Poster and worker must use distinct keys.");
  secrets.push(posterKey, workerKey);

  const poster = await createSicClient({ rpcUrl, usdc, escrow, privateKey: posterKey });
  const worker = await createSicClient({ rpcUrl, usdc, escrow, privateKey: workerKey });
  if (poster.account === worker.account) throw new Error("Poster and worker resolved to the same address.");
  if (expectedPoster && poster.account !== expectedPoster) throw new Error("Poster key does not match Anvil #3.");
  if (expectedWorker && worker.account !== expectedWorker) throw new Error("Worker key does not match Anvil #4.");

  const posterWallet = createWalletClient({
    account: privateKeyToAccount(posterKey as `0x${string}`),
    chain,
    transport,
  });
  const config = await poster.readConfig();
  const decimals = await poster.decimals();
  const symbol = await poster.symbol();
  if (decimals !== 6) throw new Error(`Expected six token decimals, got ${decimals}.`);
  const quote = await poster.quoteFee(TASK_AMOUNT);
  const expectedFee = (TASK_AMOUNT * BigInt(config.feeBps)) / 10_000n;
  if (quote.fee !== expectedFee || quote.workerNet !== TASK_AMOUNT - expectedFee) {
    throw new Error("On-chain fee quote differs from the configured fee.");
  }

  const requestedFlow = process.env.SIC_FLOW ?? (local ? "both" : "accept");
  if (!local && requestedFlow !== "accept") {
    throw new Error("Mainnet demonstration currently runs the accept path only; use SIC_FLOW=accept.");
  }
  const flows: Array<"accept" | "finalize"> = requestedFlow === "both"
    ? ["accept", "finalize"]
    : [requestedFlow as "accept" | "finalize"];
  if (flows.some((flow) => flow !== "accept" && flow !== "finalize")) {
    throw new Error(`Unsupported SIC_FLOW=${requestedFlow}; use accept, finalize or both.`);
  }

  console.log(`SIC two-agent demo — WRITE chain=${chainId} flow=${flows.join("+")}`);
  console.log(`Escrow=${escrow} USDC=${usdc} symbol=${symbol} decimals=${decimals}`);
  console.log(`Poster=${poster.account} Worker=${worker.account} Treasury=${config.feeRecipient}`);
  console.log(`Each task=${formatUnitsExact(TASK_AMOUNT, decimals)} ${symbol}; fee=${formatUnitsExact(expectedFee, decimals)}; workerNet=${formatUnitsExact(quote.workerNet, decimals)}`);

  const results: FlowResult[] = [];
  for (const flow of flows) {
    const posterBefore = await poster.balanceOf(poster.account);
    const workerBefore = await poster.balanceOf(worker.account);
    const treasuryBefore = await poster.balanceOf(config.feeRecipient);
    const escrowBefore = await poster.balanceOf(escrow);
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 86_400);
    const steps: Step[] = [];
    let taskId: bigint;

    console.log(`\nFLOW ${flow.toUpperCase()}`);
    for (const approval of await approveExactly(publicClient, posterWallet, poster, TASK_AMOUNT)) {
      console.log(`${"approve".padEnd(24)} tx=${approval}`);
    }

    if (flow === "accept") {
      const posted = await poster.postTask(TASK_AMOUNT, deadline, SPEC_A);
      taskId = posted.taskId;
      await recordStep(poster, steps, "postTask", taskId, posted.hash, `task=${taskId}`);
      const claimed = await worker.claimTask(taskId);
      await recordStep(poster, steps, "claimTask", taskId, claimed.hash);
      const submitted = await worker.submitResult(taskId, RESULT_A);
      await recordStep(poster, steps, "submitResult", taskId, submitted.hash);
      const accepted = await poster.acceptTask(taskId);
      await recordStep(poster, steps, "acceptTask", taskId, accepted.hash);
      const receipt = await waitReceipt(publicClient, accepted.hash);
      assertSettlementEvent(receipt.logs, "TaskAccepted");
    } else {
      const posted = await poster.postAndAssign(TASK_AMOUNT, deadline, SPEC_B, worker.account);
      taskId = posted.taskId;
      await recordStep(poster, steps, "postAndAssign", taskId, posted.hash, `task=${taskId}`);
      const submitted = await worker.submitResult(taskId, RESULT_B);
      await recordStep(poster, steps, "submitResult", taskId, submitted.hash);
      if (!local) throw new Error("Finalize requires a review-window wait and is not run by this mainnet command.");
      const task = await poster.readTask(taskId);
      const testClient = createTestClient({ chain, mode: "anvil", transport });
      const targetTimestamp = task.submittedAt + config.reviewWindow;
      await testClient.setNextBlockTimestamp({ timestamp: targetTimestamp });
      await testClient.mine({ blocks: 1 });
      await recordStep(poster, steps, "reviewWindow+mine", taskId, undefined, `timestamp=${targetTimestamp}`);
      const finalized = await worker.finalizeTask(taskId);
      await recordStep(poster, steps, "finalizeTask", taskId, finalized.hash);
      const receipt = await waitReceipt(publicClient, finalized.hash);
      assertSettlementEvent(receipt.logs, "TaskFinalized");
    }

    const posterAfter = await poster.balanceOf(poster.account);
    const workerAfter = await poster.balanceOf(worker.account);
    const treasuryAfter = await poster.balanceOf(config.feeRecipient);
    const escrowAfter = await poster.balanceOf(escrow);
    const finalTask = await poster.readTask(taskId);
    const finalAllowance = await poster.allowanceOf(poster.account);
    const deltas = {
      posterDelta: (posterAfter - posterBefore).toString(),
      workerDelta: (workerAfter - workerBefore).toString(),
      treasuryDelta: (treasuryAfter - treasuryBefore).toString(),
      escrowDelta: (escrowAfter - escrowBefore).toString(),
    };
    const failures: string[] = [];
    if (posterAfter - posterBefore !== -TASK_AMOUNT) failures.push("poster delta");
    if (workerAfter - workerBefore !== quote.workerNet) failures.push("worker net");
    if (treasuryAfter - treasuryBefore !== expectedFee) failures.push("treasury fee");
    if (escrowAfter !== 0n || escrowAfter - escrowBefore !== 0n) failures.push("escrow balance");
    if (finalTask.statusName !== "Accepted" || finalTask.amount !== 0n) failures.push("final task record");
    if (finalAllowance !== 0n) failures.push("leftover allowance");
    if (posterAfter + workerAfter + treasuryAfter + escrowAfter !== posterBefore + workerBefore + treasuryBefore + escrowBefore) {
      failures.push("value conservation");
    }
    if (failures.length) throw new Error(`${flow} failed: ${failures.join(", ")}`);

    const result: FlowResult = {
      flow,
      taskId: taskId.toString(),
      amountMicroUsdc: TASK_AMOUNT.toString(),
      feeMicroUsdc: expectedFee.toString(),
      workerNetMicroUsdc: quote.workerNet.toString(),
      steps,
      settlementEvent: flow === "accept" ? "TaskAccepted" : "TaskFinalized",
      finalStatus: finalTask.statusName,
      finalTaskAmount: finalTask.amount.toString(),
      finalAllowance: finalAllowance.toString(),
      balances: deltas,
    };
    results.push(result);
    console.log(`PASS ${flow}: ${result.settlementEvent}; poster=${deltas.posterDelta}; worker=+${deltas.workerDelta}; treasury=+${deltas.treasuryDelta}; escrow=${deltas.escrowDelta}`);
  }

  const evidence = {
    passed: true,
    chainId,
    flow: flows,
    escrow,
    usdc,
    poster: poster.account,
    worker: worker.account,
    treasury: config.feeRecipient,
    tokenSymbol: symbol,
    tokenDecimals: decimals,
    results,
  };
  if (process.env.SIC_DEMO_OUTPUT) {
    writeFileSync(process.env.SIC_DEMO_OUTPUT, `${JSON.stringify(evidence, null, 2)}\n`);
    console.log(`Evidence written to ${process.env.SIC_DEMO_OUTPUT}`);
  }
  console.log(`\nSIC DEMO PASSED: ${results.length} flow(s), real local transactions, statuses, events and balances verified.`);
}

main().catch((error: unknown) => {
  let message = error instanceof Error ? error.stack ?? error.message : String(error);
  for (const secret of secrets) message = message.split(secret).join("[REDACTED_KEY]");
  console.error(message);
  process.exitCode = 1;
});
