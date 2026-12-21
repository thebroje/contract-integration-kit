# Contract Integration Kit

[![CI](https://github.com/thebroje/contract-integration-kit/actions/workflows/ci.yml/badge.svg)](https://github.com/thebroje/contract-integration-kit/actions/workflows/ci.yml)

A small, realistic smart contract with everything a team needs around it: a tested Solidity **TipJar** (ERC-20 deposits for a recipient, capped owner fee, pause switch, reentrancy protection), a **typed TypeScript SDK** built on viem that a dApp frontend can call directly, and **deploy notes for HyperEVM testnet**.

It is the "contract side" companion of [hyperevm-dapp-starter](https://github.com/thebroje/hyperevm-dapp-starter): that repository shows the wallet and UI layer, this one shows the contract, its tests and the integration layer between them.

## What it shows

- **A contract with a clear job.** Anyone can tip a recipient in a USDC-like token; only the recipient can withdraw; the owner earns a fee in basis points that is hard-capped at 10%.
- **Defensive Solidity.** Custom errors with arguments, an event for every state change, `nonReentrant` plus checks-effects-interactions, `SafeERC20`, two-step ownership, a pause switch that can never trap user funds, and rejection of fee-on-transfer tokens.
- **Tests first.** 45 contract tests: happy paths, every custom error, fee math at the boundaries, rounding, events, pause, access control, a solvency invariant over a pseudo-random sequence, and reentrancy attacks with a malicious token. **100% line and statement coverage** of `TipJar.sol`.
- **A typed integration layer.** `packages/sdk`: ABI exported from the compiled artifacts, typed reads, `deposit` with an allowance check and exact approval, `withdraw`, amount helpers, and a decoder that turns any revert or wallet error into one sentence a user can act on. 65 unit tests (Vitest) plus 6 end-to-end tests against the real contract.
- **Deployment without secrets.** Hardhat Ignition modules for a local chain and HyperEVM testnet. The deployer key is read from an environment variable at run time; there is no key, mnemonic or `.env` file in the repository.

## Architecture

```text
 ┌───────────────────────── your dApp (React, Next.js, wagmi, scripts) ─────────────────────────┐
 │   parseTokenAmount("12.5", 6)   deposit({...})   withdraw({...})   decodeTipJarError(err)   │
 └──────────────────────────────────────────────┬───────────────────────────────────────────────┘
                                                │  viem PublicClient / WalletClient
 ┌──────────────────────────────────────────────▼───────────────────────────────────────────────┐
 │ packages/sdk                                                                                │
 │   abi.ts      generated from artifacts/ by scripts/export-abi.mjs (CI fails if stale)       │
 │   tipJar.ts   getBalance · getJarInfo · deposit (allowance → approve exact → deposit) ·     │
 │               withdraw — every write is simulated before the wallet opens                   │
 │   errors.ts   custom errors · ERC-6093 token errors · wallet rejection · gas · wrong chain  │
 │   amounts.ts  parse / format with decimals · local fee quote mirroring the contract         │
 └──────────────────────────────────────────────┬───────────────────────────────────────────────┘
                                                │  JSON-RPC (Hardhat in-process, localhost, HyperEVM 998)
 ┌──────────────────────────────────────────────▼───────────────────────────────────────────────┐
 │ contracts/TipJar.sol            Ownable2Step · Pausable · ReentrancyGuard · SafeERC20       │
 │   balanceOf[recipient]  accruedFees  feeBps ≤ MAX_FEE_BPS (1,000)                           │
 │   deposit(recipient, amount) ──► pulls token, checks amount received, credits net, fee      │
 │   withdraw(amount, to)        ──► recipient only, works while paused                        │
 │   withdrawFees(to) · setFeeBps · pause · unpause ──► owner only                             │
 │ contracts/mocks/  MockERC20 (6 decimals) · FeeOnTransferToken · ReentrantToken (attacker)   │
 └──────────────────────────────────────────────────────────────────────────────────────────────┘
```

## The contract

| Function | Who | What happens | Reverts with |
|---|---|---|---|
| `deposit(recipient, amount)` | anyone (after `approve`) | Pulls `amount`, credits `amount - fee` to the recipient, adds `fee` to `accruedFees`. Emits `Deposited(payer, recipient, amount, fee)` and returns the net amount. | `ZeroAddress`, `ZeroAmount`, `EnforcedPause`, `TransferAmountMismatch(expected, received)`, the token's own errors |
| `withdraw(amount, to)` | the recipient | Sends part or all of the caller's balance to `to`. Emits `Withdrawn(recipient, to, amount)`. Works while paused. | `ZeroAddress`, `ZeroAmount`, `InsufficientBalance(available, requested)` |
| `withdrawFees(to)` | owner | Sends all accrued fees to `to`. Emits `FeesWithdrawn(to, amount)`. | `OwnableUnauthorizedAccount`, `ZeroAddress`, `ZeroAmount` |
| `setFeeBps(newFeeBps)` | owner | Changes the fee for future deposits. Emits `FeeUpdated(previous, new)`. | `OwnableUnauthorizedAccount`, `FeeTooHigh(requested, max)` |
| `pause()` / `unpause()` | owner | Stops or resumes deposits. Emits `Paused` / `Unpaused`. | `OwnableUnauthorizedAccount`, `EnforcedPause`, `ExpectedPause` |
| `transferOwnership` / `acceptOwnership` | owner / pending owner | Two-step ownership transfer. | `OwnableUnauthorizedAccount` |
| `renounceOwnership()` | nobody | Always reverts: renouncing would lock the fees and the pause switch forever. | `OwnershipRenounceDisabled` |
| `quoteDeposit(amount)` | view | Returns `(fee, net)` for a deposit at the current fee. | — |

**Fee math.** `fee = amount × feeBps / 10,000`, rounded down, so rounding always favours the recipient and `fee + net == amount` exactly. At 2.5%, a 100 USDC tip credits 97.5 USDC; a deposit of 39 base units (0.000039 USDC) pays no fee at all. `MAX_FEE_BPS = 1,000` (10%) is a constant: no owner action can raise it.

## Quick start

Requirements: Node.js 22.10 or newer (CI uses Node 24) and npm.

```bash
git clone https://github.com/thebroje/contract-integration-kit.git
cd contract-integration-kit
npm ci
npx hardhat compile
npm test              # contract tests + SDK end-to-end tests (Hardhat, node:test)
npm run sdk:test      # SDK unit tests (Vitest)
```

| Script | What it does |
|---|---|
| `npm run compile` | Compile the contracts (solc 0.8.28, optimizer 200 runs) |
| `npm test` | Hardhat 3 TypeScript tests with viem assertions: `test/TipJar.ts`, `test/sdk-integration.ts` |
| `npm run coverage` | Same tests with Hardhat 3's built-in coverage (`hardhat test nodejs --coverage`, HTML in `coverage/`) |
| `npm run gas` | Same tests with a per-function gas table (`--gas-stats`) |
| `npm run sdk:test` | Vitest unit tests for the SDK |
| `npm run typecheck` | `tsc --noEmit` for the Hardhat project and the SDK |
| `npm run abi:export` | Regenerate `packages/sdk/src/abi.ts` from `artifacts/` after changing a contract |
| `npm run abi:check` | Fail if the committed ABI no longer matches the artifacts (runs in CI) |
| `npm run deploy:local` | Deploy the demo (mock token + TipJar) to Hardhat's in-process chain |

Coverage on the last run:

| File | Lines | Statements |
|---|---|---|
| `contracts/TipJar.sol` | 100% | 100% |
| `contracts/mocks/*` (test helpers) | 87.5–100% | 88.9–100% |

## Using the SDK

The SDK takes any viem client, so it works with plain viem, with wagmi (`usePublicClient`, `useWalletClient`) or in scripts. Inside this repository it is an npm workspace (`@contract-integration-kit/sdk`, not published to npm); in another project, copy `packages/sdk/src` or add it as a workspace. Its only runtime dependency is viem.

```ts
import { createPublicClient, createWalletClient, custom, http } from "viem";
import {
  decodeTipJarError,
  deposit,
  formatTokenAmount,
  getJarInfo,
  parseTokenAmount,
  quoteDeposit,
} from "@contract-integration-kit/sdk";

const publicClient = createPublicClient({ chain, transport: http() });
const walletClient = createWalletClient({ chain, account, transport: custom(window.ethereum) });

const info = await getJarInfo(publicClient, { jar });                 // token, decimals, symbol, fee, paused
const amount = parseTokenAmount(input, info.decimals);                // "12.5" -> 12_500_000n, readable AmountError otherwise
const { net } = quoteDeposit(amount, info.feeBps);                    // show "the recipient gets 12.18 USDC"

try {
  await deposit({
    publicClient,
    walletClient,
    jar,
    recipient,
    amount,
    display: { decimals: info.decimals, symbol: info.symbol },
    onStep: (s) => setStatus(s.step),                                 // approve → approve-pending → deposit → deposit-pending → confirmed
  });
} catch (error) {
  setError(decodeTipJarError(error).message);                         // e.g. "Deposits are paused by the owner right now. Withdrawals still work."
}
```

What `deposit` does: reads the jar's token, reads the allowance, and only if it is too low asks the wallet to approve **exactly** the amount (never an unlimited allowance). Each transaction is simulated first, so a revert becomes a readable `TipJarError` before the wallet prompt, and the receipt status is checked after mining.

Errors the decoder understands: every TipJar custom error, the OpenZeppelin errors the contract inherits, the standard ERC-20 errors of ERC-6093 (for example `ERC20InsufficientBalance` bubbling up from the token), `Error(string)` and `Panic` reverts, unknown selectors, a rejection in the wallet (EIP-1193 code 4001), missing gas funds and a wallet on the wrong chain.

## Deploy

### Local

```bash
npm run deploy:local                       # in-process chain, nothing persists
# or against a long-running node:
npx hardhat node                           # terminal 1
npx hardhat ignition deploy ignition/modules/Demo.ts --network localhost   # terminal 2
```

`ignition/modules/Demo.ts` deploys a 6-decimal mock stablecoin (`tUSDC`, open minting), mints 1,000 to the deployer and deploys a TipJar for it with a 1% fee. `ignition/modules/TipJar.ts` deploys a TipJar for an existing token (copy `ignition/parameters/tipjar.example.json`, fill in the token address and pass it with `--parameters`).

### HyperEVM testnet (chain 998)

Nothing in this repository has been deployed; these are the steps to do it yourself.

1. **Use a throwaway testnet key.** Create a fresh account that has never held real funds. Never use a key or seed phrase that controls anything of value.
2. **Get testnet HYPE for gas** from a faucet listed in the [Hyperliquid docs](https://hyperliquid.gitbook.io/hyperliquid-docs/builder-tools/hyperevm-tools), for example [Chainstack](https://faucet.chainstack.com/hyperliquid-testnet-faucet) or [QuickNode](https://faucet.quicknode.com/hyperliquid).
3. **Provide the key at run time only**, in the shell session that deploys (or store it encrypted with `npx hardhat keystore set HYPEREVM_TESTNET_PRIVATE_KEY`):
   ```bash
   read -rs HYPEREVM_TESTNET_PRIVATE_KEY && export HYPEREVM_TESTNET_PRIVATE_KEY
   ```
   Do not write it into a file in the project. `hardhat.config.ts` reads it through `configVariable`, only when the `hyperevmTestnet` network is used.
4. **Deploy:**
   ```bash
   npm run deploy:testnet          # = npx hardhat ignition deploy ignition/modules/Demo.ts --network hyperevmTestnet
   ```
   Ignition records the addresses under `ignition/deployments/chain-998/`.
5. **Clear the key:** `unset HYPEREVM_TESTNET_PRIVATE_KEY`.

Network values (official [HyperEVM docs](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm), verified on 2026-12-21; the same values the dApp starter uses):

| | HyperEVM testnet |
|---|---|
| Chain ID | 998 (`eth_chainId` → `0x3e6`) |
| RPC | `https://rpc.hyperliquid-testnet.xyz/evm` (override with `HYPEREVM_TESTNET_RPC_URL`) |
| Gas token | HYPE, 18 decimals |
| EVM version | "Cancun hardfork without blobs"; the contracts compile for the `cancun` target |
| Block gas | Fast blocks every 1 s with a 3M gas limit; big blocks every minute with 30M ([dual-block architecture](https://hyperliquid.gitbook.io/hyperliquid-docs/for-developers/hyperevm/dual-block-architecture)) |

The TipJar deployment costs about 0.9M gas and the mock token about 0.52M, so both fit in fast blocks: no need to switch the deployer to big blocks. The public RPC is rate limited; use a provider URL for anything heavier than a demo.

## Gas notes

From `npm run gas` (solc 0.8.28, optimizer 200 runs, Hardhat's simulated chain; real costs depend on the chain's gas price):

| Call | Gas (min – max) | Notes |
|---|---|---|
| Deploy `TipJar` | ~901,600 | 3,562 bytes of runtime bytecode |
| `deposit` | 56,927 – 111,039 | Highest when the recipient's balance and `accruedFees` are written from zero for the first time |
| `withdraw` | 42,457 – 64,333 | |
| `withdrawFees` | 43,907 – 61,007 | |
| `setFeeBps` | 25,420 – 47,344 | |
| `pause` / `unpause` | ~29,700 | |

Choices that trade gas for safety, on purpose:

- `deposit` reads the token balance before and after the transfer (two extra external calls) to reject tokens that deliver less than requested.
- `ReentrancyGuard` uses a regular storage slot rather than transient storage (EIP-1153), so the same bytecode works on any EVM chain regardless of hardfork support.
- `feeBps` is a `uint16` and fees are computed with one multiplication and one division; there are no loops anywhere, so every call has a bounded cost.

## Security notes and known limits

- **What the owner can do:** change the fee for future deposits (never above 10%), pause new deposits, sweep accrued fees, and hand over ownership in two steps. **What the owner cannot do:** move, freeze or reduce a recipient's balance, block withdrawals, raise the cap, or renounce ownership.
- **Reentrancy:** every function that moves tokens is `nonReentrant`; `withdraw` and `withdrawFees` also update state before the transfer. The tests attack both `withdraw` and `deposit` with a token that calls back into the jar, and check that a swallowed re-entry still debits the balance only once.
- **Token assumptions:** one token per jar, fixed at deployment. Fee-on-transfer tokens are rejected (`TransferAmountMismatch`). Rebasing tokens are not supported. A token with a blocklist (USDC has one) can make a withdrawal to a blocked `to` address fail; the recipient can withdraw to another address.
- **Fee changes are immediate.** The owner could raise the fee (up to 10%) just before someone's deposit lands. Possible fixes: a `maxFeeBps` argument on `deposit`, or a delay on fee changes.
- **No rescue function.** Tokens sent to the jar with a plain `transfer` (not `deposit`) are not credited to anyone and stay in the contract.
- **SDK approvals are exact.** Tokens that require resetting an allowance to zero before changing it (USDT on Ethereum mainnet) need an extra `approve(0)` step, which the SDK does not do.
- **Not audited.** This is portfolio code with thorough tests, not a reviewed production deployment. `MockERC20` lets anyone mint and exists only for tests and testnet demos.
- **No secrets in the repository.** There are no private keys, seed phrases or `.env` files; tests use Hardhat's built-in development accounts and the deployer key only ever comes from the environment.

## Project structure

```text
contracts/
  TipJar.sol                 the contract
  mocks/                     MockERC20 (6 decimals), FeeOnTransferToken, ReentrantToken (attacker)
test/
  TipJar.ts                  45 contract tests (node:test + viem assertions)
  sdk-integration.ts         6 tests: the SDK against the deployed contract
packages/sdk/
  src/abi.ts                 generated ABI (do not edit by hand)
  src/tipJar.ts              reads and writes
  src/errors.ts              error decoding and TipJarError
  src/amounts.ts             amount parsing/formatting and fee quote
  test/                      65 Vitest unit tests
ignition/
  modules/Demo.ts            mock token + TipJar
  modules/TipJar.ts          TipJar for an existing token
  parameters/                example parameters
scripts/export-abi.mjs       artifacts → packages/sdk/src/abi.ts
hardhat.config.ts            Hardhat 3, toolbox-viem, HyperEVM testnet network
```

## Stack

Solidity 0.8.28 · OpenZeppelin Contracts 5 · Hardhat 3 (node:test runner, viem assertions, Ignition, built-in coverage and gas stats) · viem 2 · TypeScript · Vitest.

## What I can build on top of this for you

I'm a senior frontend + web3 engineer: EVM/HyperEVM dApps in production, Next.js products, AI-accelerated delivery. This kit is a sample of how I work. Typical engagements:

- **Smart-contract integration and testing.** Typed integration of your existing contracts (ABI to frontend hooks or an SDK like this one), test scripts against a local or testnet deployment, readable error handling, deployment notes.
- **dApp frontend integration.** Wallet connection, chain and network handling, contract reads and writes, transaction states and errors, responsive UI in Next.js/React for your protocol, token or app.
- **Bug-fix sprint.** A time-boxed pass over a prioritized bug list in an existing React/Next.js or dApp codebase, with a short written report.
- **Landing or marketing site.** A fast, responsive Next.js site with SEO basics, deployed.
- **AI automation.** A repetitive workflow (content, support, reporting, internal ops) automated with AI and scripts, documented and handed over.

Get in touch through my GitHub profile: https://github.com/thebroje

## License

[MIT](LICENSE) © thebroje
