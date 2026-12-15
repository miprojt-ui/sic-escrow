#!/usr/bin/env bash
# Local Anvil lifecycle demo. No real funds: only public Foundry development keys.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
DEMO_DIR="${ROOT}/examples/agent-demo"
cd "${ROOT}"

if [[ "${1:-}" != "--write" ]]; then
  cd "${DEMO_DIR}"
  npm run demo --silent
  exit 0
fi

if [[ "$#" -ne 1 ]]; then
  echo "Usage: $0 [--write]" >&2
  exit 2
fi

if [[ -n "${FOUNDRY_HOME:-}" ]]; then
  export PATH="${FOUNDRY_HOME}/bin:${FOUNDRY_HOME}:${PATH}"
elif [[ -d "${HOME}/.foundry/bin" ]]; then
  export PATH="${HOME}/.foundry/bin:${PATH}"
fi

for cmd in anvil forge cast node npm; do
  if ! command -v "${cmd}" >/dev/null 2>&1; then
    echo "Missing ${cmd}. Install Foundry (https://book.getfoundry.sh) and Node.js 22+." >&2
    exit 1
  fi
done

if [[ ! -d "${ROOT}/sdk/node_modules" ]]; then
  npm ci --prefix "${ROOT}/sdk" --no-fund --no-audit
fi
if [[ ! -d "${DEMO_DIR}/node_modules" ]]; then
  npm ci --prefix "${DEMO_DIR}" --no-fund --no-audit
fi

PORT="${SIC_ANVIL_PORT:-18545}"
RPC="http://127.0.0.1:${PORT}"
LOG="${SIC_ANVIL_LOG:-/tmp/sic-agent-demo-anvil.log}"
if timeout 1 bash -c "echo >/dev/tcp/127.0.0.1/${PORT}" 2>/dev/null; then
  echo "Port ${PORT} is already in use; choose SIC_ANVIL_PORT." >&2
  exit 1
fi

ANVIL_PID=""
cleanup() {
  if [[ -n "${ANVIL_PID}" ]] && kill -0 "${ANVIL_PID}" 2>/dev/null; then
    kill "${ANVIL_PID}" 2>/dev/null || true
    wait "${ANVIL_PID}" 2>/dev/null || true
  fi
}
trap cleanup EXIT

anvil --host 127.0.0.1 --port "${PORT}" --chain-id 31337 --silent >"${LOG}" 2>&1 &
ANVIL_PID=$!
ready=0
for _ in $(seq 1 60); do
  if cast chain-id --rpc-url "${RPC}" >/dev/null 2>&1; then
    ready=1
    break
  fi
  sleep 0.1
done
if [[ "${ready}" -ne 1 ]]; then
  echo "Anvil did not become ready at ${RPC}; log: ${LOG}" >&2
  exit 1
fi

echo "Anvil ready at ${RPC}; deploying MockUSDC + SICEscrow"
# Anvil #3 is a public development key, already funded by local DeployLocal. It has no real value.
export PRIVATE_KEY="0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6"
forge script script/DeployLocal.s.sol:DeployLocal \
  --rpc-url "${RPC}" \
  --broadcast \
  --non-interactive

export SIC_RPC_URL="${RPC}"
export SIC_ALLOW_WRITES=true
export SIC_FLOW="${SIC_FLOW:-both}"
cd "${DEMO_DIR}"
npm run demo --silent
