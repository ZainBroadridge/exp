# Broadridge Proxy Voting Portal - Multi-Event Build

This build keeps the existing portal flow and adds a thin multi-event integration layer:

- Admin can create multiple voting events whose windows may be simultaneous, separate, or overlapping.
- Each event deploys its own simple `AccessList`, `CompanyToken`, and `ProxyVoting` contract set.
- Scheduled wallets are loaded from CSV at event creation, and ERC20 entitlement tokens are minted immediately.
- Wallets can transfer tokens normally in MetaMask before the record date.
- At the configured record date, the relayer checkpoint indexer reconstructs token balances from ERC20 `Transfer` logs at the record-date block and writes the snapshot to `CompanyToken.createRecordDateCheckpoint(...)`.
- Voters only see events for which their connected wallet is scheduled.
- After ballot signing/submission, the modal shows the voting contract Polygonscan/Amoy Polygonscan code link.

## Local commands

```bash
cp .env.example .env
npm install
npm run compile
npm run test
npm run chain
```

In a second terminal:

```bash
npm run relayer
```

In a third terminal:

```bash
npm run frontend
```

Open the portal, unlock **Admin**, create a voting event, keep or replace the scheduled-wallet CSV, set a future record date, and deploy. The token is minted immediately to scheduled wallets. The wallet can use **Add token** after sign-in or after selecting an event.

## Polygon Amoy / Render / Vercel

Set these Render variables at minimum:

```bash
NETWORK_NAME="Polygon Amoy"
CHAIN_ID=80002
CURRENCY_SYMBOL=POL
BLOCK_EXPLORER_URL=https://amoy.polygonscan.com
RPC_URL=<your Polygon Amoy RPC URL>
POLYGON_AMOY_RPC_URL=<your Polygon Amoy RPC URL>
HARDHAT_DEPLOY_NETWORK=polygonAmoy
DEPLOYER_PRIVATE_KEY=<funded deployer private key>
RELAYER_PRIVATE_KEY=<funded relayer private key>
POLYGONSCAN_API_KEY=<polygonscan api key, optional but recommended>
SESSION_SECRET=<long random string>
ADMIN_PASSWORD=<admin password>
ISSUER_PASSWORD=<issuer password>
TRANSFER_AGENT_PASSWORD=<transfer agent password>
INSPECTOR_PASSWORD=<inspector password>
SOLICITOR_PASSWORD=<solicitor password>
```

Set these Vercel variables:

```bash
VITE_RELAYER_URL=<your Render service URL>
VITE_CHAIN_ID=80002
VITE_CHAIN_ID_HEX=0x13882
VITE_CHAIN_NAME="Polygon Amoy"
VITE_RPC_URL=<your Polygon Amoy RPC URL>
VITE_NATIVE_CURRENCY_NAME=POL
VITE_NATIVE_CURRENCY_SYMBOL=POL
VITE_BLOCK_EXPLORER_URL=https://amoy.polygonscan.com
```

For Render free instances, event deployment JSON is written to `relayer/events.json` and `exports/events.json` at runtime. To make event lists survive a redeploy/restart without the optional registry, copy the JSON from `exports/events.json` into Render's `DEPLOYMENTS_JSON` environment variable.

---

# Broadridge Proxy Voting Portal

A production-style proof of concept for tokenised proxy voting, record-date entitlement snapshots, wallet-based investor participation, gasless ballot relaying, delegation, weighted results, operational role workspaces, and Polygon Amoy testnet deployment.

This repository contains a full-stack voting workflow:

```text
React/Vite frontend  ->  Node/Express relayer API  ->  Solidity smart contracts
        Vercel       ->         Render             ->      Polygon Amoy
```

The user experience intentionally resembles a hosted investor portal: shareholders connect a wallet, receive eligibility status, sign a ballot, and submit a gasless vote. The backend relayer pays blockchain gas, while the smart contracts enforce eligibility, record-date voting power, delegation, vote replay protection, quorum, and results locking.

---

## Table of contents

1. [Project purpose](#project-purpose)
2. [Current status](#current-status)
3. [Architecture overview](#architecture-overview)
4. [Main user journeys](#main-user-journeys)
5. [Repository map](#repository-map)
6. [Smart contracts](#smart-contracts)
7. [Backend relayer API](#backend-relayer-api)
8. [Frontend application](#frontend-application)
9. [Wallet and EIP-712 signing model](#wallet-and-eip-712-signing-model)
10. [Deployment persistence model](#deployment-persistence-model)
11. [Local development](#local-development)
12. [Polygon Amoy hosted deployment](#polygon-amoy-hosted-deployment)
13. [Environment variables](#environment-variables)
14. [API reference](#api-reference)
15. [Data structures and sample payloads](#data-structures-and-sample-payloads)
16. [Operational runbooks](#operational-runbooks)
17. [Polygonscan verification](#polygonscan-verification)
18. [Testing](#testing)
19. [Security model and limitations](#security-model-and-limitations)
20. [Troubleshooting](#troubleshooting)
21. [FAQ](#faq)
22. [Future improvements](#future-improvements)

---

## Project purpose

This project demonstrates how a proxy-voting workflow can be represented with a combination of:

- an on-chain shareholder access list,
- an ERC-20 style entitlement token,
- a record-date snapshot,
- a proxy voting contract,
- gasless EIP-712 ballot signatures,
- a backend relayer that pays gas,
- and a hosted investor/operations portal.

The design goal is to preserve the familiar portal flow while moving the integrity-critical state transitions into smart contracts.

At a high level:

```text
Admin creates voting event
        ↓
Relayer deploys event contracts
        ↓
Transfer Agent imports shareholder register
        ↓
Transfer Agent finalizes record date
        ↓
Investor signs ballot or delegation
        ↓
Relayer submits signed action on-chain
        ↓
ProxyVoting verifies signature and tallies weighted vote
        ↓
Issuer closes voting
        ↓
Results become available
```

This is a proof of concept. It is not a production privacy system or a formally audited contract suite.

---

## Current status

The current codebase supports:

- Local Hardhat development.
- Polygon Amoy testnet deployment.
- Render-hosted backend/relayer.
- Vercel-hosted Vite frontend.
- Admin event deployment from the UI.
- Transfer Agent shareholder register import.
- Record-date entitlement minting and snapshot finalization.
- Wallet connection through Reown AppKit.
- MetaMask network switching / network addition.
- Gasless EIP-712 ballot signing.
- Gasless EIP-712 delegation signing.
- Weighted vote tallying by record-date snapshot power.
- Issuer-driven early close.
- Results locked until voting closes.
- Inspector audit view and export.
- Proxy Solicitor participation view.
- On-chain `DeploymentRegistry` persistence for the latest active event.

---

## Architecture overview

### Runtime architecture

```mermaid
flowchart LR
  Browser[Investor / Operator Browser] -->|HTTPS| Vercel[Vercel Static Frontend]
  Vercel -->|API calls via VITE_RELAYER_URL| Render[Render Express Relayer]
  Browser -->|Wallet connect + EIP-712 signatures| Wallet[MetaMask / Wallet]
  Render -->|JSON-RPC| Amoy[(Polygon Amoy)]
  Render -->|Deploy / write / read| Contracts[Smart Contracts]
  Contracts --> AccessList[AccessList]
  Contracts --> CompanyToken[CompanyToken]
  Contracts --> ProxyVoting[ProxyVoting]
  Contracts --> DeploymentRegistry[DeploymentRegistry]
```

### Component responsibilities

| Layer | Runtime | Responsibility | Holds private keys? |
|---|---|---|---|
| Frontend | Vercel static site | UI, wallet connect, route rendering, typed-data signature requests | No |
| Backend / relayer | Render web service | API, role auth, deployment orchestration, contract reads/writes, gas payment | Yes, testnet relayer/deployer key |
| Smart contracts | Polygon Amoy | Eligibility, ownership, record-date snapshot, voting, delegation, tally, registry | No private key; state and logic on-chain |
| Wallet | User device | Signs EIP-712 ballot/delegation payloads | User-controlled key only |

### Trust boundary

The frontend is not trusted for correctness. The backend verifies signatures before relaying, and the smart contract verifies signatures again before accepting votes or delegations.

```text
Frontend may request a vote.
Backend verifies the request.
Smart contract is the final authority.
```

---

## Main user journeys

### 1. Admin creates a new voting event

Route:

```text
/admin
```

Flow:

1. Admin unlocks with the configured admin password.
2. Admin enters issuer, event, token, window, quorum, proposals, and options.
3. Frontend calls `POST /api/admin/deploy`.
4. Backend validates the event body.
5. Backend runs `npx hardhat compile`.
6. Backend runs `scripts/deploy.js` against the configured network.
7. `AccessList`, `CompanyToken`, and `ProxyVoting` are deployed.
8. Proposals are added to `ProxyVoting` after deployment.
9. Deployment JSON is written to runtime files.
10. Deployment addresses are saved to `DeploymentRegistry` if configured.
11. UI refreshes from `GET /api/config`.

Each new event creates new event-specific contracts. Old contracts remain on-chain but no longer act as the active event when the registry points to the newest deployment.

### 2. Transfer Agent imports the register

Route:

```text
/transfer-agent
```

Flow:

1. Transfer Agent unlocks with the configured password.
2. A CSV register is reviewed or edited.
3. Frontend calls `POST /api/transfer-agent/import-register`.
4. Backend parses CSV rows into wallet/shareholder records.
5. Backend calls `AccessList.setShareholders(...)`.
6. On-chain shareholder records are updated.

CSV format:

```csv
Wallet,Shares,Label,BeneficialOwner,Custodian
0x...,40,Holder 1,Investor Alpha,Demo Custodian A
```

### 3. Transfer Agent finalizes record date

Route:

```text
/transfer-agent
```

Flow:

1. Transfer Agent clicks **Finalize record date**.
2. Frontend calls `POST /api/admin/finalize-record-date`.
3. Backend calls `CompanyToken.finalizeRecordDate()`.
4. Contract mints entitlement tokens for registered shareholders.
5. Contract snapshots token balances.
6. Voting power becomes fixed for the event.

After this step, eligibility is based on `snapshotBalanceOf(wallet)`, not future changes.

### 4. Investor votes gaslessly

Route:

```text
/vote
```

Flow:

1. Investor connects wallet.
2. Frontend calls `GET /api/eligibility/:address`.
3. Eligible investor selects ballot choices.
4. Frontend calls `POST /api/build-ballot`.
5. Backend returns EIP-712 typed data.
6. Wallet signs typed data.
7. Frontend calls `POST /api/relay-vote` with signature and choices.
8. Backend verifies signature and payload consistency.
9. Backend submits `ProxyVoting.submitVoteBySig(...)` and pays gas.
10. Contract verifies signature, nonce, deadline, eligibility, proposal count, choices hash, and voting power.
11. Contract records receipt and updates weighted tally.

The investor signs a message, not a transaction. The relayer pays gas.

### 5. Investor delegates gaslessly

Route:

```text
/
```

Flow:

1. Investor enters a delegate wallet address.
2. Frontend calls `POST /api/build-delegation`.
3. Backend returns EIP-712 typed delegation data.
4. Wallet signs typed data.
5. Frontend calls `POST /api/relay-delegation`.
6. Backend verifies signature and relays `ProxyVoting.delegateBySig(...)`.
7. Contract records delegation and adds voting power to delegatee.

### 6. Issuer closes voting

Route:

```text
/issuer
```

Flow:

1. Issuer unlocks with the configured password.
2. Issuer clicks **Close voting**.
3. Frontend calls `POST /api/admin/end-now`.
4. Backend calls `ProxyVoting.endVotingNow()`.
5. Contract sets `votingEndTimestamp` to current block time.
6. Results become available.

### 7. Results and audit

Routes:

```text
/results
/inspector
/proxy-solicitor
```

- Results are available only when `block.timestamp >= votingEndTimestamp`.
- Inspector can export audit state.
- Solicitor can refresh participation and quorum progress.

---

## Repository map

```text
.
├── contracts/
│   ├── AccessList.sol
│   ├── CompanyToken.sol
│   ├── DeploymentRegistry.sol
│   └── ProxyVoting.sol
├── data/
│   └── shareholders.csv
├── deployments/
│   └── polygonAmoy.registry.json
├── docs/
│   ├── DEMO_WALLETS.md
│   └── TEAM_TESTER_ONE_PAGER.md
├── exports/
│   └── .gitkeep
├── frontend/
│   ├── index.html
│   ├── public/
│   └── src/
│       ├── App.jsx
│       ├── main.jsx
│       ├── reownConfig.js
│       ├── services/
│       │   ├── api.js
│       │   └── wallet.js
│       └── styles.css
├── relayer/
│   └── server.js
├── scripts/
│   ├── checkTestnetConfig.js
│   ├── deploy.js
│   ├── deployRegistry.js
│   ├── exportState.js
│   └── seed.js
├── shared/
│   ├── constants.js
│   └── networkConfig.js
├── test/
│   └── proxy-voting.test.js
├── hardhat.config.js
├── package.json
├── render.yaml
├── vercel.json
└── TESTNET_MIGRATION_GUIDE.md
```

### Top-level files

| File | Purpose |
|---|---|
| `package.json` | NPM scripts, dependency list, project metadata. |
| `hardhat.config.js` | Solidity compiler settings and network definitions. |
| `render.yaml` | Render web service blueprint for backend relayer. |
| `vercel.json` | Vercel Vite frontend build settings and SPA rewrite. |
| `.env.amoy.example` | Local testnet environment template. |
| `.env.render.example` | Render backend environment template. |
| `.env.vercel.example` | Vercel frontend environment template. |
| `TESTNET_MIGRATION_GUIDE.md` | Step-by-step migration guide from local dev to hosted testnet. |

---

## Smart contracts

The contract suite is intentionally event-specific. A new voting event deploys a fresh `AccessList`, fresh `CompanyToken`, and fresh `ProxyVoting` contract.

### `contracts/AccessList.sol`

Purpose:

- Stores the shareholder register.
- Tracks eligible wallets and recorded share amounts.
- Stores simple metadata for demo/audit use.
- Supports owner-managed whitelist/blacklist behavior.

Primary state:

```solidity
struct ShareholderRecord {
    bool exists;
    bool whitelisted;
    bool blacklisted;
    uint256 shares;
    string label;
    string beneficialOwner;
    string custodian;
}
```

Key methods:

| Method | Access | Purpose |
|---|---|---|
| `setShareholder(...)` | `onlyOwner` | Add/update one shareholder. |
| `setShareholders(...)` | `onlyOwner` | Batch add/update shareholders. |
| `removeShareholder(address)` | `onlyOwner` | Mark a wallet as not whitelisted and zero shares. |
| `setBlacklisted(address,bool)` | `onlyOwner` | Block/unblock a wallet. Blacklisting also clears whitelist and shares. |
| `isWhitelisted(address)` | public view | Used by token/voting logic. |
| `isBlacklisted(address)` | public view | Used by token/voting logic. |
| `shareholdingOf(address)` | public view | Returns recorded share quantity. |
| `getShareholderWallets()` | public view | Returns all wallets ever tracked. |
| `getShareholderRecord(address)` | public view | Returns record details. |
| `shareholderCount()` | public view | Returns tracked wallet count. |

Events:

- `ShareholderSet`
- `ShareholderRemoved`
- `BlacklistUpdated`

Important behavior:

- `shares` must be greater than zero when setting a shareholder.
- Zero address is rejected.
- Wallets are tracked once and remain in the `_wallets` array even if removed or blacklisted.
- This is fine for audit/demo visibility but is not optimized for large-scale production registers.

### `contracts/CompanyToken.sol`

Purpose:

- ERC-20 entitlement token.
- Mints voting entitlements based on `AccessList` shares.
- Freezes record-date voting power using internal snapshot balances.

Constructor:

```solidity
constructor(
    string memory tokenName,
    string memory tokenSymbol,
    address accessListAddress,
    address initialOwner
)
```

Primary state:

| State | Meaning |
|---|---|
| `accessList` | Immutable `AccessList` reference. |
| `recordDateSnapshotCreated` | Whether record date has been finalized. |
| `recordDateSnapshotTimestamp` | Block timestamp at finalization. |
| `totalSnapshotSupply` | Total voting power at record date. |
| `entitlementMinted[address]` | Prevents duplicate entitlement minting. |
| `_snapshotBalances[address]` | Frozen voting power used by `ProxyVoting`. |

Key methods:

| Method | Access | Purpose |
|---|---|---|
| `mintEntitlement(address)` | `onlyOwner` | Mint one eligible holder before record date finalization. |
| `massMintEntitlements()` | `onlyOwner` | Mint all eligible holders before finalization. |
| `createRecordDateSnapshot()` | `onlyOwner` | Snapshot current token balances. |
| `finalizeRecordDate()` | `onlyOwner` | Mint all entitlements and snapshot in one operation. |
| `snapshotBalanceOf(address)` | public view | Return frozen record-date voting power. |

Important behavior:

- Once `recordDateSnapshotCreated` is true, no additional entitlements can be minted.
- Blacklisted or non-whitelisted wallets do not receive entitlements.
- Entitlement amounts are based on `AccessList.shareholdingOf(wallet)`.

### `contracts/ProxyVoting.sol`

Purpose:

- Main voting event contract.
- Stores proposals, options, voting window, quorum, vote receipts, delegation records, and weighted tallies.
- Accepts gasless votes and delegations by EIP-712 signature.

Constructor:

```solidity
constructor(
    address accessListAddress,
    address tokenAddress,
    string memory issuerName_,
    string memory eventTitle_,
    string memory eventCode_,
    uint256 start_,
    uint256 end_,
    uint256 quorumBps_,
    address initialOwner
)
```

Primary constants:

```solidity
uint256 public constant VOTING_ID = 1;
```

EIP-712 domain:

```text
name:    Broadridge Proxy Voting
version: 1
chainId: current chain ID
verifyingContract: current ProxyVoting contract
```

Ballot typed data:

```solidity
Ballot(
  address voter,
  uint256 votingId,
  string choices,
  bytes32 choicesHash,
  uint256 nonce,
  uint256 deadline
)
```

Delegation typed data:

```solidity
Delegation(
  address delegator,
  address delegatee,
  uint256 votingId,
  uint256 nonce,
  uint256 deadline
)
```

Key methods:

| Method | Access | Purpose |
|---|---|---|
| `addProposal(string,string[])` | `onlyOwner` | Add proposal after deployment. |
| `submitVoteBySig(...)` | public | Verify signed ballot and record weighted vote. |
| `delegateBySig(...)` | public | Verify signed delegation and record delegation. |
| `effectiveVotingPower(address)` | public view | Own snapshot power plus delegated power, unless delegated out. |
| `updateVotingWindow(uint256,uint256)` | `onlyOwner` | Change start/end timestamps. |
| `endVotingNow()` | `onlyOwner` | Close the event immediately. |
| `hasVoted(address)` | public view | Read receipt submitted flag. |
| `receiptOf(address)` | public view | Return vote receipt. |
| `proposalCount()` | public view | Number of proposals. |
| `getProposal(uint256)` | public view | Proposal question/options. |
| `getResultForProposal(uint256)` | public view | Weighted result after close. |
| `quorumAchieved()` | public view | Whether cast power meets quorum basis points. |

Important voting checks:

- Voting must have started.
- Voting must not have ended.
- Signature deadline must not have expired.
- Voter cannot be blacklisted.
- Voter cannot have already submitted.
- Voter cannot have delegated away voting rights.
- Record-date snapshot must exist.
- Choice count must match proposal count.
- `choicesHash` must match packed choices.
- Recovered signer must equal voter.
- Effective voting power must be greater than zero.

Important delegation checks:

- Voting must not have ended.
- Signature deadline must not have expired.
- Delegator and delegatee cannot be zero address.
- Delegator cannot delegate to self.
- Delegator and delegatee cannot be blacklisted.
- Record-date snapshot must exist.
- Delegator cannot have voted.
- Delegatee cannot have voted.
- Delegator cannot have already delegated.
- Delegator must have snapshot voting power.

### `contracts/DeploymentRegistry.sol`

Purpose:

- Stores the latest active voting-event deployment on-chain.
- Prevents Render restarts from losing active event addresses.

Record shape:

```solidity
struct DeploymentRecord {
    bool deployed;
    uint256 updatedAt;
    uint256 chainId;
    address deployer;
    address accessList;
    address zynToken;
    address voting;
}
```

Key methods:

| Method | Access | Purpose |
|---|---|---|
| `saveDeployment(...)` | `onlyOwner` | Save latest event addresses. |
| `latestDeployment()` | public view | Return latest active deployment. |

Important behavior:

- Stores only the latest deployment, not a full event archive.
- Old contracts remain on-chain but are no longer the active pointer.
- A future multi-event archive can be built by expanding this contract or adding event-indexing off-chain.

---

## Backend relayer API

The backend is a Node/Express service in:

```text
relayer/server.js
```

It has three major jobs:

1. Serve API data to the frontend.
2. Protect operational routes with simple role tokens.
3. Interact with contracts using the relayer/deployer wallet.

### Startup behavior

On startup, the server:

1. Loads `.env` with `dotenv`.
2. Creates an `ethers.JsonRpcProvider` from `network.rpcUrl`.
3. Creates a relayer wallet from `RELAYER_PRIVATE_KEY`.
4. Resolves the Hardhat deploy network name.
5. Initializes Express with CORS and JSON parsing.
6. If `DEPLOYMENT_REGISTRY_ADDRESS` exists, loads the latest deployment from registry.
7. Starts the HTTP server on `PORT`, `RELAYER_PORT`, or `4000`.

### Important constants and files

| Constant | Path / meaning |
|---|---|
| `ROOT` | Repository root. |
| `FRONT_DEPLOY` | `frontend/src/contracts/proxyDeployment.json` local deployment copy. |
| `RELAY_DEPLOY` | `relayer/deployment.json` backend deployment copy. |
| `EXPORT_DEPLOY` | `exports/deployment.json` export copy. |
| `ACCESS_ART` | AccessList Hardhat artifact path. |
| `TOKEN_ART` | CompanyToken Hardhat artifact path. |
| `VOTING_ART` | ProxyVoting Hardhat artifact path. |
| `REGISTRY_ART` | DeploymentRegistry Hardhat artifact path. |

### Deployment loading order

`loadDeployment()` resolves active deployment in this order:

1. `DEPLOYMENT_JSON` environment variable, if valid.
2. In-memory `registryDeploymentCache`, if loaded.
3. Registry-based base deployment when `DEPLOYMENT_REGISTRY_ADDRESS` exists.
4. Runtime JSON files for local mode.
5. Empty base deployment.

For hosted Render mode, the registry is the source of truth because filesystem changes can be temporary.

### Transaction queue

The backend uses an in-memory promise queue:

```js
let txQueue = Promise.resolve();
```

`sendTx(...)` enqueues contract writes so relayer transactions do not all try to use the same nonce concurrently.

This is sufficient for a PoC. Production should use a persistent queue or transaction manager.

### Role authentication

Role login uses HMAC-signed session tokens.

- Login endpoint: `POST /api/auth/login`
- Token header: `x-role-token`
- Token lifetime: 8 hours
- Frontend stores token in `sessionStorage`
- Tokens are signed with `SESSION_SECRET`

Roles:

```text
admin
issuer
transferAgent
inspector
solicitor
```

This is intentionally simple for the POC. Production should use SSO/OIDC/SAML with MFA and proper authorization claims.

---

## Frontend application

The frontend is a Vite React application under:

```text
frontend/
```

### Main files

| File | Purpose |
|---|---|
| `frontend/index.html` | Vite HTML entrypoint and favicon links. |
| `frontend/src/main.jsx` | React root/bootstrap. |
| `frontend/src/App.jsx` | Routes, screens, components, workflow orchestration. |
| `frontend/src/services/api.js` | API client for Render relayer. |
| `frontend/src/services/wallet.js` | Wallet/network/signing helpers. |
| `frontend/src/reownConfig.js` | Reown AppKit configuration. |
| `frontend/src/styles.css` | Broadridge-themed layout and UI styling. |

### Routes

| Route | Audience | Purpose |
|---|---|---|
| `/` | Investor | Portal home, event summary, wallet panel, delegation panel. |
| `/investor` | Investor | Alias of investor portal. |
| `/vote` | Investor | Ballot completion and EIP-712 signing. |
| `/results` | Public / investor | Final results after voting closes. |
| `/admin` | Admin | Deploy a new event. |
| `/issuer` | Issuer | Close voting. |
| `/transfer-agent` | Transfer Agent | Import register and finalize record date. |
| `/inspector` | Inspector | Audit and export state. |
| `/proxy-solicitor` | Proxy Solicitor | Participation/quorum monitoring. |

### Important React components

| Component | Purpose |
|---|---|
| `Shell` | Main layout: sidebar, topbar, wallet controls, content area. |
| `RoleGate` | Password-gated operational workspace wrapper. |
| `EventSummary` | Shows current event metadata and voting window. |
| `WalletPanel` | Shows connected wallet eligibility and voting power. |
| `DelegatePanel` | Builds/signs/relays delegation. |
| `InvestorPortal` | Public investor dashboard composition. |
| `RegisterTable` | Displays shareholder register and status. |
| `ProposalBlock` | Renders one proposal and radio choices. |
| `VotePage` | Handles ballot progress, signing, and relay submission. |
| `ResultsPage` | Polls final results after close. |
| `EventSetupForm` | Admin event deployment form. |
| `AdminPage` | Protected admin page wrapper. |
| `IssuerPage` | Protected issuer close-voting page. |
| `TransferAgentPage` | Protected register/finalize page. |
| `InspectorPage` | Protected audit/export page. |
| `SolicitorPage` | Protected participation view. |
| `OperationModal` | Global progress/success/error modal. |

### Frontend API client

File:

```text
frontend/src/services/api.js
```

All API requests are sent to:

```js
const BASE_URL = import.meta.env.VITE_RELAYER_URL || "http://localhost:4000";
```

Role tokens use this prefix:

```js
const ROLE_KEY_PREFIX = "br_proxy_role_v44_";
```

Token storage:

```text
window.sessionStorage
```

### Wallet helper responsibilities

File:

```text
frontend/src/services/wallet.js
```

Responsibilities:

- Resolve injected wallet provider.
- Detect connected account.
- Switch to target network.
- Add target network if MetaMask does not know it.
- Sign EIP-712 typed data.
- Verify recovered signer locally after signing.
- Request wallet to watch/import the ERC-20 entitlement token.

---

## Wallet and EIP-712 signing model

### Why EIP-712

EIP-712 gives wallet users a structured message instead of an opaque hash. It is also suitable for gasless relaying because the user authorizes an action without submitting a transaction.

### Vote signing sequence

```mermaid
sequenceDiagram
  participant UI as Frontend
  participant API as Relayer API
  participant W as Wallet
  participant C as ProxyVoting

  UI->>API: POST /api/build-ballot { voter, choices }
  API->>API: Validate eligibility and proposal count
  API-->>UI: typedDataForWallet + message
  UI->>W: signTypedData(domain, types, message)
  W-->>UI: signature
  UI->>API: POST /api/relay-vote { voter, choices, message, signature }
  API->>API: Verify signature and choices hash
  API->>C: submitVoteBySig(...)
  C->>C: Verify signature, nonce, deadline, eligibility
  C-->>API: tx receipt
  API-->>UI: txHash, blockNumber
```

### Ballot representation

Earlier versions can run into wallet/contract mismatch when signing dynamic numeric arrays. This version avoids that by signing:

- `choices`: a canonical JSON string like `[0,1,2]`
- `choicesHash`: `keccak256` of packed numeric choices

The contract receives packed choices and verifies:

```solidity
require(choicesHash == keccak256(packedChoices), "Voting: choices hash");
```

This gives readable signing data and deterministic on-chain validation.

### Nonces and deadlines

Both ballot and delegation flows use:

- `nonces[address]` to prevent replay.
- `deadline` to limit how long a signature can be used.
- `verifyingContract` in the EIP-712 domain to bind the signature to the specific event contract.

A signature for one event cannot be reused for another event because each event has a different `ProxyVoting` contract address.

---

## Deployment persistence model

Local development can rely on JSON deployment files because the machine is persistent during the demo session.

Hosted Render deployment cannot rely on runtime file writes because Render free-service filesystems are ephemeral. To solve this, the project includes:

```text
contracts/DeploymentRegistry.sol
```

Hosted event lifecycle:

```text
Admin deploys event from UI
        ↓
Render deploys AccessList, CompanyToken, ProxyVoting
        ↓
Render writes runtime JSON files for immediate use
        ↓
Render calls DeploymentRegistry.saveDeployment(...)
        ↓
Registry stores latest active event addresses on-chain
        ↓
If Render restarts, server reloads latestDeployment()
```

This is why the active portal can recover after backend restarts without a database or persistent disk.

---

## Local development

### Prerequisites

- Node.js 20 recommended.
- NPM.
- Git.
- MetaMask or compatible wallet.
- Browser capable of running the Vite frontend.

### Install

```bash
npm install
npm run compile
```

### Local Hardhat mode

Terminal 1:

```bash
npm run chain
```

Terminal 2:

```bash
copy .env.example.example .env
npm run frontend
```

On macOS/Linux:

```bash
cp .env.example.example .env
npm run frontend
```

Open:

```text
http://localhost:5173
```

### Local scripts

| Script | Purpose |
|---|---|
| `npm run chain` | Start Hardhat local node. |
| `npm run frontend` | Start backend relayer and Vite frontend together. |
| `npm run relayer` | Start backend only. |
| `npm run compile` | Compile Solidity contracts. |
| `npm run deploy` | Deploy local event using `scripts/deploy.js` on localhost. |
| `npm run seed` | Seed local deployment from `data/shareholders.csv`. |
| `npm run export` | Export local deployment JSON. |
| `npm run test` | Run Hardhat tests. |
| `npm run build` | Build production Vite frontend. |
| `npm run preview` | Preview built Vite frontend. |
| `npm run deploy:amoy` | Deploy event to Polygon Amoy. |
| `npm run deploy:registry:amoy` | Deploy DeploymentRegistry to Polygon Amoy. |
| `npm run check:testnet` | Check JSON-RPC connectivity for testnet. |

---

## Polygon Amoy hosted deployment

The hosted deployment replaces the two local terminals with hosted services:

```text
Local Hardhat node       -> Polygon Amoy testnet
Local relayer terminal   -> Render web service
Local Vite dev server    -> Vercel static frontend
```

### One-time setup

1. Create a fresh testnet wallet.
2. Fund it with Amoy POL.
3. Use the same wallet for deployer and relayer in this POC.
4. Deploy `DeploymentRegistry`.
5. Put `DEPLOYMENT_REGISTRY_ADDRESS` in Render.
6. Deploy backend to Render.
7. Deploy frontend to Vercel.

### Why deployer and relayer are the same wallet

The contracts use `Ownable`. Owner-only actions include:

- setting shareholder register,
- finalizing record date,
- adding/updating event state during deployment,
- closing voting,
- saving deployment registry records.

For this POC, using one fresh testnet wallet for deployer and relayer keeps ownership consistent. Splitting keys requires additional role design in the contracts.

### Render backend settings

Render service type:

```text
Web Service
```

Build command:

```bash
npm install && npm run compile
```

Start command:

```bash
npm run relayer
```

Required backend environment variables are listed in [.env.render.example](.env.render.example).

### Vercel frontend settings

Vercel framework:

```text
Vite
```

Build command:

```bash
npm run build
```

Output directory:

```text
dist
```

Required frontend environment variables are listed in [.env.vercel.example](.env.vercel.example).

Never put private keys in Vercel. Vercel variables prefixed with `VITE_` are public browser variables.

---

## Environment variables

### Backend / Render / relayer variables

| Variable | Required | Secret | Purpose |
|---|---:|---:|---|
| `NODE_VERSION` | hosted | no | Forces Node 20 on Render. |
| `NETWORK_NAME` | testnet | no | Human label, usually `Polygon Amoy`. |
| `CHAIN_ID` | testnet | no | `80002` for Amoy. |
| `CURRENCY_SYMBOL` | testnet | no | `POL`. |
| `BLOCK_EXPLORER_URL` | testnet | no | `https://amoy.polygonscan.com`. |
| `RPC_URL` | yes | maybe | Primary backend RPC URL. |
| `POLYGON_AMOY_RPC_URL` | Amoy | maybe | Hardhat network RPC URL. |
| `HARDHAT_DEPLOY_NETWORK` | hosted | no | Usually `polygonAmoy`. |
| `DEPLOYER_PRIVATE_KEY` | deploy | yes | Wallet used by Hardhat deployments. |
| `RELAYER_PRIVATE_KEY` | backend | yes | Wallet used by backend contract writes. |
| `DEPLOYMENT_REGISTRY_ADDRESS` | hosted | no | On-chain registry address. |
| `SESSION_SECRET` | yes | yes | HMAC signing key for role tokens. |
| `ADMIN_PASSWORD` | yes | yes | Admin role password. |
| `ISSUER_PASSWORD` | yes | yes | Issuer role password. |
| `TRANSFER_AGENT_PASSWORD` | yes | yes | Transfer Agent role password. |
| `INSPECTOR_PASSWORD` | yes | yes | Inspector role password. |
| `SOLICITOR_PASSWORD` | yes | yes | Proxy Solicitor role password. |
| `RELAYER_PORT` | local | no | Backend local port; defaults to `4000`. |

### Frontend / Vercel variables

| Variable | Required | Public | Purpose |
|---|---:|---:|---|
| `VITE_RELAYER_URL` | yes | yes | Render backend base URL. |
| `VITE_CHAIN_ID` | yes | yes | `80002` for Amoy. |
| `VITE_CHAIN_ID_HEX` | yes | yes | `0x13882` for Amoy. |
| `VITE_CHAIN_NAME` | yes | yes | Display/network add name. |
| `VITE_RPC_URL` | yes | yes | Wallet network RPC URL. |
| `VITE_NATIVE_CURRENCY_NAME` | yes | yes | `POL`. |
| `VITE_NATIVE_CURRENCY_SYMBOL` | yes | yes | `POL`. |
| `VITE_BLOCK_EXPLORER_URL` | yes | yes | Amoy Polygonscan base URL. |
| `VITE_REOWN_PROJECT_ID` | yes | yes | Reown AppKit project ID. |

### Secret-handling rules

Never commit:

```text
.env
.env.* with real secrets
private keys
mnemonics
real passwords
production RPC keys if confidential
```

Do commit:

```text
.env.*.example
```

Example files document variable names but should contain placeholders only.

---

## API reference

Base URL:

```text
Local:  http://localhost:4000
Hosted: https://<render-service>.onrender.com
```

### Health

```http
GET /api/health
```

Returns backend status, relayer address, network, deploy network name, registry address, and current block.

Response shape:

```json
{
  "ok": true,
  "relayer": "0x...",
  "network": {
    "name": "Polygon Amoy",
    "chainId": 80002,
    "rpcUrl": "...",
    "currencySymbol": "POL",
    "blockExplorerUrl": "https://amoy.polygonscan.com"
  },
  "deployNetworkName": "polygonAmoy",
  "deploymentRegistry": "0x...",
  "block": 41000000
}
```

### Role login

```http
POST /api/auth/login
Content-Type: application/json

{
  "role": "admin",
  "password": "..."
}
```

Response:

```json
{
  "role": "admin",
  "token": "base64urlPayload.signature"
}
```

Use token in protected calls:

```http
x-role-token: <token>
```

### Config

```http
GET /api/config
```

Returns full active event state, including contract addresses, event metadata, token state, voting state, shareholder register, and proposals.

### Eligibility

```http
GET /api/eligibility/:address
```

Returns wallet eligibility and display state.

Possible `accessMode` values:

| Value | Meaning |
|---|---|
| `vote` | Wallet can currently vote. |
| `view-only` | Wallet cannot vote, usually not registered or no snapshot power. |
| `blocked` | Wallet is blacklisted. |
| `submitted` | Wallet already voted. |
| `delegated` | Wallet delegated rights away. |

Possible `viewOnlyReason` values include:

```text
No voting event deployed.
Blocked
Submitted
Delegated
Record date pending
View-only
Pending
Closed
Ready
```

### Deploy event

```http
POST /api/admin/deploy
x-role-token: <admin token>
Content-Type: application/json

{
  "issuerName": "Demo Issuer Inc.",
  "eventTitle": "2026 Annual Meeting",
  "eventCode": "AGM-2026",
  "tokenName": "Demo Voting Share",
  "tokenSymbol": "DVS",
  "votingStartTimestamp": 1780000000,
  "votingEndTimestamp": 1780086400,
  "quorumBps": 5000,
  "proposals": [
    {
      "question": "Elect the board?",
      "options": ["For", "Against", "Abstain"]
    }
  ]
}
```

Deploys a new `AccessList`, `CompanyToken`, and `ProxyVoting`, then persists the deployment.

### Import register

```http
POST /api/transfer-agent/import-register
x-role-token: <admin or transferAgent token>
Content-Type: application/json

{
  "csvText": "Wallet,Shares,Label,BeneficialOwner,Custodian\n0x...,40,Holder 1,Investor Alpha,Demo Custodian A"
}
```

Calls `AccessList.setShareholders(...)`.

### Get register

```http
GET /api/transfer-agent/register
x-role-token: <role token>
```

Allowed roles:

```text
admin, transferAgent, inspector, issuer, solicitor
```

### Finalize record date

```http
POST /api/admin/finalize-record-date
x-role-token: <admin or transferAgent token>
```

Calls `CompanyToken.finalizeRecordDate()`.

Alias:

```http
POST /api/admin/snapshot
```

### Close voting

```http
POST /api/admin/end-now
x-role-token: <admin or issuer token>
```

Calls `ProxyVoting.endVotingNow()`.

### Build delegation typed data

```http
POST /api/build-delegation
Content-Type: application/json

{
  "delegator": "0x...",
  "delegatee": "0x..."
}
```

Returns EIP-712 typed data for wallet signing.

### Relay delegation

```http
POST /api/relay-delegation
Content-Type: application/json

{
  "delegator": "0x...",
  "delegatee": "0x...",
  "message": { ... },
  "signature": "0x..."
}
```

Verifies and submits `delegateBySig(...)`.

### Build ballot typed data

```http
POST /api/build-ballot
Content-Type: application/json

{
  "voter": "0x...",
  "choices": [0, 1, 2]
}
```

Returns EIP-712 typed data for wallet signing.

### Relay vote

```http
POST /api/relay-vote
Content-Type: application/json

{
  "voter": "0x...",
  "choices": [0, 1, 2],
  "message": { ... },
  "signature": "0x..."
}
```

Verifies and submits `submitVoteBySig(...)`.

### Results

```http
GET /api/results
```

Before close:

```json
{
  "available": false,
  "secondsRemaining": 12345,
  "proposals": []
}
```

After close:

```json
{
  "available": true,
  "proposals": [
    {
      "id": 0,
      "question": "Elect the board?",
      "options": ["For", "Against", "Abstain"],
      "result": ["65.0", "25.0", "10.0"]
    }
  ]
}
```

### Inspector audit

```http
GET /api/inspector/audit
x-role-token: <admin or inspector token>
```

Returns current config wrapped as `audit`.

### Solicitor participation

```http
GET /api/solicitor/participation
x-role-token: <admin, solicitor, or issuer token>
```

Returns participation percentage, quorum, voted count, pending count, and rows.

### Export state

```http
GET /api/export-state
x-role-token: <admin, issuer, or inspector token>
```

Writes and returns an audit JSON payload.

---

## Data structures and sample payloads

### `/api/config` shape

```json
{
  "deployed": true,
  "deployedAt": "2026-06-30T12:47:04.122Z",
  "network": {
    "name": "Polygon Amoy",
    "chainId": 80002,
    "rpcUrl": "https://...",
    "currencySymbol": "POL",
    "blockExplorerUrl": "https://amoy.polygonscan.com"
  },
  "latestBlock": { "number": 41065267 },
  "contracts": {
    "accessList": "0x...",
    "zynToken": "0x...",
    "voting": "0x..."
  },
  "event": {
    "issuerName": "Demo Issuer Inc.",
    "eventTitle": "Annual Meeting",
    "eventCode": "AGM-2026",
    "tokenName": "Demo Voting Share",
    "tokenSymbol": "DVS"
  },
  "token": {
    "name": "Demo Voting Share",
    "symbol": "DVS",
    "totalSupply": "100.0"
  },
  "tokenSnapshot": {
    "created": true,
    "createdAt": 1782823889,
    "totalSnapshotSupply": "100.0"
  },
  "voting": {
    "startTimestamp": 1782823500,
    "endTimestamp": 1782824324,
    "resultsAvailable": true,
    "totalBallots": 2,
    "totalVotingPowerCast": "65.0",
    "quorumBps": 5000,
    "quorumAchieved": true
  },
  "shareholderRegister": [],
  "proposals": []
}
```

### Shareholder row shape

```json
{
  "wallet": "0x...",
  "exists": true,
  "whitelisted": true,
  "blacklisted": false,
  "recordedShares": "40.0",
  "label": "Holder 1",
  "beneficialOwner": "Investor Alpha",
  "custodian": "Demo Custodian A",
  "tokenBalance": "40.0",
  "snapshotBalance": "40.0",
  "delegatedPower": "0.0",
  "effectiveVotingPower": "40.0",
  "delegateTo": null,
  "hasTokenEntitlement": true,
  "hasSnapshotVotingPower": true,
  "hasVoted": false
}
```

### Ballot message shape

```json
{
  "voter": "0x...",
  "votingId": "1",
  "choices": "[0,1,2]",
  "choicesArray": [0, 1, 2],
  "choicesHash": "0x...",
  "nonce": "0",
  "deadline": "1780000900"
}
```

The wallet signs the typed-data version of this message without `choicesArray`; the backend keeps `choicesArray` for validation and readability.

---

## Operational runbooks

### Fresh local demo

```bash
npm install
npm run compile
npm run chain
```

In another terminal:

```bash
copy .env.example.example .env
npm run frontend
```

Then:

1. Open `http://localhost:5173/admin`.
2. Deploy event.
3. Open `/transfer-agent`.
4. Import register.
5. Finalize record date.
6. Connect investor wallet.
7. Vote or delegate.
8. Close voting from `/issuer`.
9. View `/results`.

### Fresh hosted Amoy demo

1. Fund relayer/deployer wallet with Amoy POL.
2. Deploy registry using `npm run deploy:registry:amoy` or GitHub Actions.
3. Set Render environment variables.
4. Deploy Render backend.
5. Test `/api/health`.
6. Set Vercel environment variables.
7. Deploy Vercel frontend.
8. Deploy event from `/admin`.
9. Import register and finalize record date.
10. Test voting.

### Creating a new event

A new event is cleanly created through `/admin`.

The new event deploys:

```text
new AccessList
new CompanyToken
new ProxyVoting
```

The portal then points to the newest deployment through `DeploymentRegistry`. Old events remain on-chain for audit but are not the active portal target.

### After creating a new event

Always run:

```text
Transfer Agent -> Import register -> Finalize record date
```

Users cannot vote in the new event until record date is finalized.

### Relayer wallet funding

The relayer/deployer wallet needs Amoy POL for:

- registry deployment,
- event deployment,
- register import,
- record-date finalization,
- gasless vote relay,
- gasless delegation relay,
- issuer close-voting transaction.

Recommended test balance:

```text
0.5 Amoy POL or more
```

More is helpful for repeated demos.

---

## Polygonscan verification

Verification publishes Solidity source and compiler settings so Polygonscan can match the compiled bytecode to the deployed bytecode.

For investor-facing verification, the most important event contract is:

```text
ProxyVoting
```

because it contains the vote submission, delegation, tally, quorum, and result-locking logic.

### Contracts to verify

| Contract | Verify when? | Why |
|---|---|---|
| `DeploymentRegistry` | Once per registry deployment | Shows latest-deployment persistence logic. |
| `AccessList` | For each new event | Shows shareholder register logic. |
| `CompanyToken` | For each new event | Shows entitlement and snapshot logic. |
| `ProxyVoting` | For each new event | Shows voting/delegation/tally logic. |

### Important note about new events

Every new voting event deploys a new `ProxyVoting` address. A previously verified event does not automatically make the new event an exact match on Polygonscan.

Polygonscan may show:

```text
Similar Match
```

when bytecode is similar to an already verified contract, but exact verification requires the correct constructor arguments for the new address.

For the best demo, verify the current `contracts.voting` address immediately after deploying a new event and before asking investors to inspect the contract.

### ProxyVoting constructor argument order

```text
1. address accessListAddress
2. address tokenAddress
3. string issuerName_
4. string eventTitle_
5. string eventCode_
6. uint256 start_
7. uint256 end_
8. uint256 quorumBps_
9. address initialOwner
```

The values come from:

- `GET /api/config` for access list, token, voting metadata, start, end, and quorum.
- `GET /api/health` for relayer/deployer address.

If the issuer already clicked **Close voting**, the current `endTimestamp` may have changed. Verification needs the original constructor end timestamp used during deployment.

---

## Testing

Run:

```bash
npm run test
```

The test suite lives under:

```text
test/proxy-voting.test.js
```

Expected test coverage areas include:

- shareholder registration,
- entitlement minting,
- record-date finalization,
- EIP-712 vote submission,
- double-vote prevention,
- delegation behavior,
- result locking,
- quorum calculation.

Before committing changes, run:

```bash
npm run compile
npm run build
npm run test
```

For frontend-only visual changes, at minimum run:

```bash
npm run build
```

---

## Security model and limitations

### Positive security properties in this POC

- Private keys are not stored in frontend code.
- Investors sign EIP-712 messages instead of submitting gas transactions.
- Backend verifies signatures before relaying.
- Smart contracts independently verify signatures before accepting actions.
- Nonces prevent replay.
- Deadlines limit stale signature use.
- Record-date snapshot freezes voting power.
- A wallet cannot vote twice.
- A wallet that delegates cannot also vote directly.
- A delegatee that already voted cannot receive a new delegation.
- Results are locked until the event closes.
- Active deployment can recover from Render restart through `DeploymentRegistry`.

### Important limitations

This is a testnet proof of concept. Before production, the following would need review or redesign:

- Contracts are not formally audited.
- Role authentication is password-based, not enterprise SSO.
- Backend relayer uses a hot private key in environment variables.
- CORS is permissive in the backend.
- Shareholder metadata is stored on-chain in plaintext.
- Votes are not designed as fully private ballots on a public chain.
- Large shareholder registers can hit gas limits.
- Render free-service runtime file writes are ephemeral.
- There is no database-backed event archive.
- There is no robust persistent transaction queue.
- There is no automatic exact contract verification workflow in the base project.

### Public-chain data warning

Anything written to Polygon Amoy is public and can be inspected through block explorers. For real production use, do not put sensitive investor, custodian, beneficial-owner, or confidential ballot data directly on a public chain.

Production approaches could include:

- storing only hashes or Merkle roots on-chain,
- keeping detailed register data off-chain,
- using encrypted ballots,
- using commit-reveal or zero-knowledge voting,
- using a permissioned chain or private network,
- moving ownership to multisig or managed key infrastructure.

---

## Troubleshooting

### `RPC_URL is missing`

Cause:

- `.env` missing, incorrectly named, or incorrectly formatted.

Fix:

```text
RPC_URL=https://...
```

No spaces around `=` and no `:`.

Incorrect:

```env
RPC_URL= https://...
POLYGON_AMOY_RPC_URL: https://...
```

Correct:

```env
RPC_URL=https://...
POLYGON_AMOY_RPC_URL=https://...
```

### Node/ethers timeout locally but curl works

Some company networks/proxies allow `curl` but block or interfere with Node/ethers traffic. The included `scripts/checkTestnetConfig.js` uses `curl` through Node's `child_process` to test basic RPC reachability.

### Render deploy fails with `Temporary internal error`

Usually an RPC provider issue during transaction submission.

Fixes:

- Use a more reliable RPC provider such as an Alchemy Amoy endpoint.
- Ensure Render environment variables use the same working RPC for `RPC_URL` and `POLYGON_AMOY_RPC_URL`.
- Retry once after Render redeploys.

### Render deploy fails with `insufficient funds for gas * price + value`

The relayer/deployer wallet lacks enough Amoy POL.

Fix:

1. Open `/api/health`.
2. Copy `relayer` address.
3. Fund that exact address with Amoy POL.
4. Retry deployment.

### `/api/health` returns 404

Backend route may be missing or the wrong service is being opened.

Expected backend service:

```text
Render Web Service running npm run relayer
```

Expected health URL:

```text
https://<render-service>.onrender.com/api/health
```

### Vercel shows old frontend after commit

Possible causes:

- Auto-deploy did not trigger.
- GitHub author is not linked to Vercel account/team.
- Wrong branch deployed.

Fix:

- Use Vercel dashboard: **Deployments → Create Deployment → Branch: main**.
- Ensure Vercel is connected to the GitHub account or team.
- Check `view-source:` to confirm the deployed HTML contains the expected change.

### Favicon not updating

Favicons are aggressively cached.

Fix:

- Use versioned favicon URLs such as `?v=12`.
- Confirm direct favicon URL opens.
- Test in incognito.
- Confirm latest Vercel deployment is active.

### New event deployed but users cannot vote

Most common cause:

```text
Record date was not finalized for the new event.
```

Fix:

1. Go to `/transfer-agent`.
2. Import register.
3. Click **Finalize record date**.
4. Ask users to refresh and reconnect.

### Polygonscan says `Similar Match`, not `Exact Match`

The contract source is similar to a verified contract, but this specific address was not verified with its own constructor arguments.

Fix:

- Verify the current `contracts.voting` address.
- Use correct constructor arguments for the current event.
- Use original deployment end timestamp if voting was closed early.

---

## FAQ

### Why deploy new contracts for every event?

Each voting event gets clean state: fresh register, fresh entitlement token, fresh snapshot, fresh receipts, fresh delegation records, fresh proposals, and fresh tallies. This avoids cross-event contamination.

### Are old events deleted?

No. Old contracts and transactions remain on-chain. The portal points to the latest active event through `DeploymentRegistry`. Old events are historical audit records.

### Can the relayer change a vote?

Not without invalidating the signature. The investor signs the choices, and the smart contract verifies the signature and choices hash before recording the vote.

### Does the investor need Amoy POL?

No. Investors sign messages. The relayer submits transactions and pays gas.

### Who needs Amoy POL?

The deployer/relayer wallet needs Amoy POL because it deploys contracts and submits gasless vote/delegation transactions.

### Why is `DeploymentRegistry` needed?

Render's free runtime filesystem is not a durable database. `DeploymentRegistry` stores the latest active contract addresses on-chain so the backend can recover after restart.

### Are ballots private?

Not fully. This POC demonstrates auditable weighted voting on a public testnet. A production secret-ballot system would need encryption, commit-reveal, zero-knowledge proofs, a permissioned network, or an off-chain privacy layer.

### Is this production ready?

No. It is a testnet proof of concept. Production would require audited contracts, enterprise identity, privacy design, key management, monitoring, rate limiting, and scale architecture.

### Why are role pages password protected?

For a lightweight POC. Production should replace this with SSO/OIDC/SAML and centralized role management.

### Can multiple events be active at once?

The current registry stores one latest deployment. Multi-event support would require registry expansion or a database/event index.

### What does quorum bps mean?

Basis points out of 10,000. For example:

```text
5000 bps = 50%
2500 bps = 25%
10000 bps = 100%
```

The contract checks:

```text
(totalVotingPowerCast * 10000) / totalSnapshotSupply >= quorumBps
```

---

## Future improvements

### Product

- Multi-event dashboard.
- Closed-event archive.
- Better admin deployment history.
- Register validation preview before import.
- User-friendly error explanations.
- Email invitations and reminders.
- Exportable participation reports.

### Blockchain

- Event factory contract.
- Multi-event registry.
- Role-based access control instead of single `Ownable` owner.
- Multisig ownership.
- Batch register import.
- Merkle-tree shareholder eligibility.
- Encrypted or privacy-preserving ballots.

### Backend

- Replace password auth with SSO.
- Restrict CORS.
- Add rate limiting.
- Add database-backed audit/event history.
- Add persistent transaction queue.
- Add structured logs and monitoring.
- Add relayer balance alerts.
- Add automatic contract verification workflow.

### Frontend

- Event status timeline.
- Transaction lifecycle UI.
- Stronger wallet mismatch diagnostics.
- Accessibility review.
- Responsive mobile polish.
- Clear read-only investor audit links.

### Testing and assurance

- More Hardhat unit tests.
- Integration tests for full hosted flow.
- Playwright/Cypress browser tests.
- Static analysis.
- Gas reports.
- Formal security review.


---

## Default local demo credentials and demo register

The local example environment includes default role passwords for rapid local testing. Override all of these for any hosted demo.

| Role | Local default password | Route |
|---|---|---|
| Admin | `broadridge-admin` | `/admin` |
| Issuer | `broadridge-issuer` | `/issuer` |
| Transfer Agent | `broadridge-ta` | `/transfer-agent` |
| Inspector | `broadridge-inspector` | `/inspector` |
| Proxy Solicitor | `broadridge-solicitor` | `/proxy-solicitor` |

Default demo shareholders are deterministic Hardhat accounts with these voting weights:

| Holder | Wallet | Shares |
|---|---|---:|
| Holder 1 | `0x70997970C51812dc3A010C7d01b50e0d17dc79C8` | 40 |
| Holder 2 | `0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC` | 25 |
| Holder 3 | `0x90F79bf6EB2c4f870365E785982E1f101E93b906` | 15 |
| Holder 4 | `0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65` | 12 |
| Holder 5 | `0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc` | 8 |

These are public demo wallets. Do not use them for real assets.

---

## File-by-file technical reference

This section maps the important files to their runtime responsibilities and notable functions. It is intended to make code review and onboarding faster.

### `hardhat.config.js`

Responsibilities:

- Loads `@nomicfoundation/hardhat-toolbox`.
- Loads `.env` through `dotenv`.
- Defines local Hardhat mnemonic and deterministic accounts.
- Defines `hardhat`, `localhost`, `polygonAmoy`, `amoy`, and optionally `polygon` networks.
- Uses Solidity `0.8.20`.
- Enables optimizer with `runs: 200`.

Important behavior:

- `polygonAmoy` is only added when both `POLYGON_AMOY_RPC_URL` and `DEPLOYER_PRIVATE_KEY` exist.
- `localhost` falls back to `RPC_URL` or `http://127.0.0.1:8545`.
- Do not commit a real private key in this file or any `.env` file.

### `shared/networkConfig.js`

Export:

```js
getNetworkProfile()
```

Purpose:

- Normalizes runtime network details for backend/scripts.
- Infers Amoy when chain ID is `80002` or when `POLYGON_AMOY_RPC_URL` is present.
- Returns `name`, `chainId`, `rpcUrl`, `currencySymbol`, and `blockExplorerUrl`.

Used by:

- `relayer/server.js`
- `scripts/deploy.js`
- `scripts/deployRegistry.js`

### `shared/constants.js`

Exports:

- `DEFAULT_PROPOSAL_OPTIONS`
- `DEFAULT_QUORUM_BPS`
- `DEFAULT_VOTING_DURATION_SECONDS`
- `DEFAULT_SHAREHOLDER_REGISTRY`
- `defaultRegisterCsv()`

Purpose:

- Centralizes defaults used during local/demo deployment.
- Provides the five deterministic demo shareholder rows.

### `scripts/deploy.js`

Purpose:

- Deploys a complete voting event.
- Used by local CLI and by the backend admin deployment flow.

Important functions:

| Function | Purpose |
|---|---|
| `requireText(value, name)` | Validates required string input. |
| `parseEventConfig()` | Reads event config from `EVENT_CONFIG_JSON` or environment variables. |
| `writeJson(file, data)` | Writes deployment JSON files. |
| `main()` | Deploys contracts, adds proposals, writes deployment artifacts. |

Deployment order:

1. Deploy `AccessList`.
2. Optionally seed default shareholders unless `SKIP_DEFAULT_REGISTER=true`.
3. Deploy `CompanyToken` with token name, token symbol, access list address, and owner.
4. Deploy `ProxyVoting` with access list, token, event metadata, voting window, quorum, and owner.
5. Add proposals to `ProxyVoting` using `addProposal`.
6. Write deployment JSON to:
   - `relayer/deployment.json`
   - `frontend/src/contracts/proxyDeployment.json`
   - `exports/deployment.json`

### `scripts/deployRegistry.js`

Purpose:

- Deploys one `DeploymentRegistry` contract.
- Writes `deployments/polygonAmoy.registry.json`.
- Prints `DEPLOYMENT_REGISTRY_ADDRESS=0x...` for copy/paste into environment variables.

### `scripts/checkTestnetConfig.js`

Purpose:

- Performs a lightweight testnet RPC preflight check.
- Uses the local `curl` executable through `child_process.execFileSync`.
- Avoids some corporate-proxy issues that can affect Node `fetch` or ethers provider calls.

Checks:

- `RPC_URL` exists.
- `RELAYER_PRIVATE_KEY` exists.
- `eth_chainId` returns `80002`.
- `eth_blockNumber` returns a latest block.

### `scripts/seed.js`

Purpose:

- Optional local CLI seeding path.
- Reads `data/shareholders.csv`.
- Calls `AccessList.setShareholders(...)`.
- Calls `CompanyToken.finalizeRecordDate()`.

Most hosted demos should use the Transfer Agent UI instead.

### `scripts/exportState.js`

Purpose:

- Local helper that copies `relayer/deployment.json` into a timestamped file under `exports/`.

The hosted API has a richer export endpoint through `/api/export-state`.

### `relayer/server.js`

Primary runtime:

```bash
npm run relayer
```

Major internal functions:

| Function | Purpose |
|---|---|
| `now()` | Returns current Unix timestamp in seconds. |
| `resolveDeployNetwork()` | Determines Hardhat network for GUI deployment. |
| `healthHandler()` | Returns backend health JSON. |
| `readJson(file, fallback)` | Safe JSON read helper. |
| `writeJson(file, data)` | JSON write helper with directory creation. |
| `artifact(file)` | Loads compiled contract artifact. |
| `baseDeployment()` | Returns empty deployment state. |
| `loadDeploymentFromEnv()` | Reads optional `DEPLOYMENT_JSON`. |
| `loadDeployment()` | Resolves active deployment from env/cache/registry/files. |
| `saveDeployment(deployment)` | Writes deployment JSON files. |
| `getRegistryAddress()` | Normalizes `DEPLOYMENT_REGISTRY_ADDRESS`. |
| `registryContract()` | Creates ethers Contract for `DeploymentRegistry`. |
| `registryRecordToDeployment(record)` | Converts registry struct into backend deployment object. |
| `loadDeploymentFromRegistry()` | Reads latest deployment from registry. |
| `persistDeploymentToRegistry(deployment)` | Calls `DeploymentRegistry.saveDeployment`. |
| `persistDeployment(deployment)` | Saves deployment to registry and JSON files. |
| `codeExists(address)` | Checks whether bytecode exists at address. |
| `validateDeployment(deployment)` | Ensures active contract addresses still have bytecode. |
| `units(value)` | Converts decimal string to wei using `parseEther`. |
| `display(value)` | Formats wei values to ether-like decimals. |
| `toAddress(value)` | Normalizes/checksums an address. |
| `runCommand(command, env)` | Runs Hardhat commands from backend. |
| `normalizeProposal(proposal)` | Validates and normalizes proposal input. |
| `validateEventBody(body)` | Validates admin event deploy payload. |
| `runGuiDeploy(body)` | Compiles and deploys event from admin UI. |
| `makeToken(role)` | Creates HMAC role token. |
| `readToken(token)` | Verifies and decodes HMAC role token. |
| `requireRole(roles)` | Express middleware for protected endpoints. |
| `enqueue(work)` | Serializes blockchain write operations. |
| `sendTx(contract, method, args)` | Sends a queued contract transaction. |
| `getContracts(strict)` | Loads active contracts from deployment state. |
| `getProposals(voting, includeResults)` | Reads proposals and optional results. |
| `getRegisterRows(access, token, voting)` | Builds shareholder table rows. |
| `getConfig()` | Builds main portal state response. |
| `getEligibility(value)` | Computes wallet eligibility/status. |
| `parseCsv(text)` | Parses shareholder CSV. |
| `normalizeChoices(choices)` | Validates ballot choices. |
| `sameChoices(a,b)` | Compares ballot choice arrays. |
| `choicesText(choices)` | Canonical string representation of choices. |
| `packChoices(choices)` | Packs choices to bytes for contract input. |
| `choicesHash(choices)` | Hashes packed choices. |
| `walletBallotMessage(message)` | Removes helper fields before wallet signing. |
| `typedDomain(deployment)` | Builds EIP-712 domain for current event. |
| `start()` | Loads registry and starts Express server. |

Key implementation notes:

- `runGuiDeploy()` passes the admin form data to `scripts/deploy.js` via `EVENT_CONFIG_JSON`.
- `getContracts(false)` allows `/api/config` to return a non-deployed state instead of crashing.
- `sendTx()` applies a fixed gas limit and serializes writes through `txQueue`.
- Signature verification is performed both backend-side and contract-side.
- The backend can serve `/`, `/health`, and `/api/health` as health endpoints.

### `frontend/src/App.jsx`

Primary frontend route/controller file.

Important utilities:

| Utility | Purpose |
|---|---|
| `unixFromInput(value)` | Converts datetime-local input to Unix timestamp. |
| `inputFromUnix(value)` | Converts Unix timestamp to datetime-local input. |
| `timeLabel(timestamp)` | Human-readable date/time label. |
| `numberLabel(value)` | Localized numeric display. |
| `tokenLabel(value, symbol)` | Token quantity display. |
| `percent(value)` | Percentage display. |
| `truncate(value, max)` | Shorten long strings. |
| `tokenPromptKey(account, eligibility)` | LocalStorage key for one-time token import prompt. |

Important components:

| Component | Purpose |
|---|---|
| `StatusPill` | Standard status badge. |
| `DataRow` | Label/value display row. |
| `OperationModal` | Global status/progress modal. |
| `Icon` and icon wrappers | Inline SVG icon system. |
| `RotatingHeadline` | Rotating homepage headline. |
| `Shell` | Main layout and navigation. |
| `RoleGate` | Role password unlock wrapper. |
| `EventSummary` | Current event metadata. |
| `WalletPanel` | Eligibility and wallet details. |
| `DelegatePanel` | Delegation UI. |
| `InvestorPortal` | Public dashboard composition. |
| `RegisterTable` | Register display. |
| `ProposalBlock` | Proposal options. |
| `VotePage` | Ballot selection and submission. |
| `ResultGraphic` | Weighted result visualization. |
| `ResultsPage` | Polls and displays results. |
| `EventSetupForm` | Admin deployment form. |
| `AdminPage` | Protected admin workspace. |
| `IssuerPage` | Protected issuer workspace. |
| `TransferAgentPage` | Protected transfer-agent workspace. |
| `InspectorPage` | Protected inspector workspace. |
| `SolicitorPage` | Protected solicitor workspace. |
| `App` | Top-level routes, wallet state, config refresh, operation modal. |

Important app state:

| State | Purpose |
|---|---|
| `config` | Main `/api/config` response. |
| `eligibility` | Current wallet eligibility. |
| `operation` | Current modal/progress state. |
| `providerAccount` | Account detected directly from wallet provider. |
| `appKitAccount` | Account detected from Reown AppKit. |
| `account` | Effective connected account. |

### `frontend/src/services/api.js`

Purpose:

- Provides one function per backend API endpoint.
- Adds JSON headers.
- Throws meaningful errors from backend JSON payloads.
- Stores role tokens in `sessionStorage`.

Important exports:

```js
getConfig()
getEligibility(address)
getResults()
deployContracts(role, payload)
importRegister(role, csvText)
finalizeRecordDate(role)
createSnapshot(role)
endVotingNow(role)
buildBallot(voter, choices)
relayVote(voter, choices, message, signature)
buildDelegation(delegator, delegatee)
relayDelegation(delegator, delegatee, message, signature)
getAudit(role)
getParticipation(role)
exportState(role)
loginRole(role, password)
clearRoleToken(role)
```

### `frontend/src/services/wallet.js`

Purpose:

- Wallet provider detection.
- Network switching / network addition.
- Active account detection.
- Typed data signing.
- Signature recovery check.
- Token watch/import.

Important exports:

```js
TARGET_CHAIN_ID_DECIMAL
TARGET_CHAIN_ID_HEX
TARGET_CHAIN_NAME
TARGET_RPC_URL
TARGET_NATIVE_CURRENCY_NAME
TARGET_NATIVE_CURRENCY_SYMBOL
TARGET_BLOCK_EXPLORER_URL
ensureTargetNetwork(walletProvider)
ensureHardhatNetwork(walletProvider)
activeWalletAccount(walletProvider)
connectedWalletAccounts(walletProvider)
signTypedBallot(account, typedDataForWallet, walletProvider)
watchAsset({ address, symbol, decimals }, walletProvider)
shortAddress(address)
```

### `frontend/src/reownConfig.js`

Purpose:

- Configures Reown AppKit with an ethers adapter.
- Defines the target network from `VITE_*` environment variables.
- Sets metadata and UI theme variables.

Important exported values:

```js
targetNetwork
hardhatLocal
```

`hardhatLocal` remains as a compatibility export name even when the actual target is Polygon Amoy.

### `frontend/src/styles.css`

Purpose:

- Defines all portal styling.
- Uses a Broadridge-inspired navy/blue/white palette.
- Implements fixed sidebar, scrollable workspace, panels, role badges, ballot progress, modals, tables, forms, and responsive behavior.

Important style groups:

- `:root` theme variables.
- App shell and sidebar.
- Workspace/topbar/content/footer.
- Home welcome header.
- Reusable panels/buttons/status pills/data rows.
- Wallet/eligibility states.
- Voting/proposals/options.
- Results visualization.
- Operational role screens.
- Modal/progress/transaction proof.
- Responsive media queries.

---

## Contribution guidance

Before changing code:

1. Identify the layer: frontend, backend, script, or contract.
2. Avoid changing contract interfaces unless deployment scripts and backend ABI usage are updated.
3. Run compile/build/tests.
4. Never commit `.env` or secrets.
5. For frontend-only changes, deploy Vercel only.
6. For backend changes, redeploy Render.
7. For contract changes, deploy a new event and re-verify contracts.

Recommended pre-push checks:

```bash
npm run compile
npm run build
npm run test
```

---

## License and data note

The Solidity contracts use the MIT SPDX identifier. The repository is intended for proof-of-concept and demonstration use. Use only demo/testnet wallets and non-sensitive sample data unless the project has been reviewed and hardened for production confidentiality, privacy, compliance, and security requirements.
