// File: relayer/server.js
// Relayer/API for role workspaces, multi-event scheduling, record-date checkpoints, gasless voting, and audit export.

require("dotenv").config();

const cors = require("cors");
const crypto = require("crypto");
const express = require("express");
const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const { ethers } = require("ethers");
const { DEFAULT_SHAREHOLDER_REGISTRY } = require("../shared/constants");
const { getNetworkProfile } = require("../shared/networkConfig");

const ROOT = path.resolve(__dirname, "..");
const FRONT_DEPLOY = path.join(ROOT, "frontend", "src", "contracts", "proxyDeployment.json");
const FRONT_EVENTS_DEPLOY = path.join(ROOT, "frontend", "src", "contracts", "votingEvents.json");
const RELAY_DEPLOY = path.join(__dirname, "deployment.json");
const RELAY_EVENTS_DEPLOY = path.join(__dirname, "events.json");
const EXPORT_DEPLOY = path.join(ROOT, "exports", "deployment.json");
const EXPORT_EVENTS_DEPLOY = path.join(ROOT, "exports", "events.json");
const ACCESS_ART = path.join(ROOT, "artifacts", "contracts", "AccessList.sol", "AccessList.json");
const TOKEN_ART = path.join(ROOT, "artifacts", "contracts", "CompanyToken.sol", "CompanyToken.json");
const VOTING_ART = path.join(ROOT, "artifacts", "contracts", "ProxyVoting.sol", "ProxyVoting.json");
const REGISTRY_ART = path.join(ROOT, "artifacts", "contracts", "DeploymentRegistry.sol", "DeploymentRegistry.json");

const ZERO_ADDRESS = "0x0000000000000000000000000000000000000000";
const network = getNetworkProfile();
const rpcBatchMaxCount = Math.max(1, Number(process.env.RPC_BATCH_MAX_COUNT || 1));
const provider = new ethers.JsonRpcProvider(network.rpcUrl, undefined, {
  batchMaxCount: rpcBatchMaxCount,
  batchStallTime: 0
});
const relayerKey = process.env.RELAYER_PRIVATE_KEY;
if (!relayerKey) {
  console.error("RELAYER_PRIVATE_KEY missing. Configure Render/Vercel env vars or copy .env.example to .env.");
  process.exit(1);
}
const wallet = new ethers.Wallet(relayerKey, provider);
const deployNetworkName = resolveDeployNetwork();
let registryDeploymentCache = null;
let warnedInvalidRegistryAddress = false;
let txQueue = Promise.resolve();
let relayerNonceFloor = 0;
let deploying = false;
let checkpointRunning = false;

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const passwords = {
  admin: process.env.ADMIN_PASSWORD || "broadridge-admin",
  issuer: process.env.ISSUER_PASSWORD || "broadridge-issuer",
  transferAgent: process.env.TRANSFER_AGENT_PASSWORD || "broadridge-ta",
  inspector: process.env.INSPECTOR_PASSWORD || "broadridge-inspector",
  solicitor: process.env.SOLICITOR_PASSWORD || "broadridge-solicitor"
};
const sessionSecret = process.env.SESSION_SECRET || "local-demo-secret-change-me";

function now() {
  return Math.floor(Date.now() / 1000);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function resolveDeployNetwork() {
  const configured = process.env.HARDHAT_DEPLOY_NETWORK || process.env.HARDHAT_NETWORK_NAME || process.env.DEPLOY_NETWORK;
  const value = configured || (network.chainId === 80002 ? "polygonAmoy" : "localhost");
  if (!/^[A-Za-z0-9_-]+$/.test(value)) throw new Error(`Unsafe Hardhat network name: ${value}`);
  return value;
}

function _healthRequiredEnv(name) {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is missing`);
  return value.trim();
}

function _normalizePrivateKey(key) {
  const trimmed = key.trim();
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

async function _healthRpc(method, params = []) {
  const rpcUrl = _healthRequiredEnv("RPC_URL");
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  const data = await response.json();
  if (data.error) throw new Error(data.error.message || "RPC request failed");
  return data.result;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (_error) {
    return fallback;
  }
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function artifact(file) {
  if (!fs.existsSync(file)) throw new Error(`Missing artifact ${path.relative(ROOT, file)}. Run npm run compile first.`);
  return readJson(file);
}

function baseDeployment() {
  return { deployed: false, network, contracts: {}, event: null };
}

function safeIdPart(value) {
  return String(value || "event").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "event";
}

function deploymentId(deployment) {
  if (!deployment) return null;
  if (deployment.id) return String(deployment.id);
  const eventCode = deployment.event?.eventCode || deployment.event?.eventTitle || "event";
  const voting = deployment.contracts?.voting || "00000000";
  return `${safeIdPart(eventCode)}-${String(voting).slice(2, 10).toLowerCase()}`;
}

function normalizeDeployment(deployment) {
  if (!deployment || !deployment.deployed || !deployment.contracts?.voting) return null;
  const normalized = {
    ...deployment,
    id: deploymentId(deployment),
    deployed: true,
    network: deployment.network || network,
    event: deployment.event || {}
  };
  if (!normalized.event.recordDateTimestamp) normalized.event.recordDateTimestamp = normalized.event.votingStartTimestamp || now();
  return normalized;
}

function deploymentListFromValue(value) {
  if (!value) return [];
  const raw = Array.isArray(value) ? value : Array.isArray(value.events) ? value.events : value.deployed ? [value] : [];
  return raw.map(normalizeDeployment).filter(Boolean);
}

function loadDeploymentsFromEnv() {
  const out = [];
  for (const name of ["DEPLOYMENTS_JSON", "VOTING_EVENTS_JSON"]) {
    if (!process.env[name]) continue;
    try {
      out.push(...deploymentListFromValue(JSON.parse(process.env[name])));
    } catch (error) {
      console.warn(`${name} is not valid JSON:`, error.message);
    }
  }
  if (process.env.DEPLOYMENT_JSON) {
    try {
      out.push(...deploymentListFromValue(JSON.parse(process.env.DEPLOYMENT_JSON)));
    } catch (error) {
      console.warn("DEPLOYMENT_JSON is not valid JSON:", error.message);
    }
  }
  return dedupeDeployments(out);
}

function loadDeploymentsFromFiles() {
  for (const file of [RELAY_EVENTS_DEPLOY, FRONT_EVENTS_DEPLOY, EXPORT_EVENTS_DEPLOY]) {
    const parsed = readJson(file, null);
    const list = deploymentListFromValue(parsed);
    if (list.length) return list;
  }
  for (const file of [RELAY_DEPLOY, FRONT_DEPLOY, EXPORT_DEPLOY]) {
    const list = deploymentListFromValue(readJson(file, null));
    if (list.length) return list;
  }
  return [];
}

function dedupeDeployments(list) {
  const map = new Map();
  for (const item of list.map(normalizeDeployment).filter(Boolean)) map.set(item.id, item);
  return [...map.values()].sort((a, b) => new Date(a.deployedAt || 0) - new Date(b.deployedAt || 0));
}

function loadDeployments() {
  const env = loadDeploymentsFromEnv();
  if (env.length) return env;
  const files = loadDeploymentsFromFiles();
  if (files.length) return files;
  return registryDeploymentCache ? [registryDeploymentCache] : [];
}

function saveDeployments(deployments) {
  const events = dedupeDeployments(deployments);
  writeJson(RELAY_EVENTS_DEPLOY, { events });
  writeJson(FRONT_EVENTS_DEPLOY, { events });
  writeJson(EXPORT_EVENTS_DEPLOY, { events });
  const latest = events[events.length - 1] || baseDeployment();
  writeJson(RELAY_DEPLOY, latest);
  writeJson(FRONT_DEPLOY, latest);
  writeJson(EXPORT_DEPLOY, latest);
  return events;
}

function upsertDeployment(deployment) {
  const normalized = normalizeDeployment(deployment);
  const events = loadDeployments().filter((item) => item.id !== normalized.id);
  events.push(normalized);
  saveDeployments(events);
  return normalized;
}

function updateDeployment(eventId, patch) {
  const events = loadDeployments();
  const index = events.findIndex((item) => item.id === eventId);
  if (index < 0) return null;
  const next = { ...events[index], ...patch };
  events[index] = normalizeDeployment(next);
  saveDeployments(events);
  return events[index];
}

function selectDeployment(eventId = null) {
  const events = loadDeployments();
  if (!events.length) return null;
  if (eventId) {
    const needle = String(eventId).toLowerCase();
    const found = events.find((item) =>
      [item.id, item.event?.eventCode, item.contracts?.voting].filter(Boolean).some((value) => String(value).toLowerCase() === needle)
    );
    if (found) return found;
  }
  const current = now();
  const open = [...events].reverse().find((item) => {
    const start = Number(item.event?.votingStartTimestamp || 0);
    const end = Number(item.event?.votingEndTimestamp || 0);
    return start <= current && current < end;
  });
  return open || events[events.length - 1];
}

function getRegistryAddress() {
  const value = String(process.env.DEPLOYMENT_REGISTRY_ADDRESS || "").trim();
  if (!value) return null;
  try {
    return ethers.getAddress(value);
  } catch (error) {
    if (!warnedInvalidRegistryAddress) {
      warnedInvalidRegistryAddress = true;
      console.warn("Ignoring invalid DEPLOYMENT_REGISTRY_ADDRESS:", formatError(error));
    }
    return null;
  }
}

function registryContract() {
  const address = getRegistryAddress();
  if (!address) return null;
  return new ethers.Contract(address, artifact(REGISTRY_ART).abi, wallet);
}

function registryRecordToDeployment(record) {
  if (!record || !record.deployed) return null;
  const accessList = ethers.getAddress(record.accessList);
  const zynToken = ethers.getAddress(record.zynToken);
  const voting = ethers.getAddress(record.voting);
  if ([accessList, zynToken, voting].includes(ZERO_ADDRESS)) return null;
  const updatedAt = Number(record.updatedAt || 0n);
  return normalizeDeployment({
    deployed: true,
    deployedAt: updatedAt ? new Date(updatedAt * 1000).toISOString() : new Date().toISOString(),
    deployer: ethers.getAddress(record.deployer),
    network: { ...network, chainId: Number(record.chainId || network.chainId) },
    source: "deployment-registry",
    contracts: { accessList, zynToken, voting },
    event: { eventCode: `registry-${voting.slice(2, 10)}`, eventTitle: "Registry voting event", recordDateTimestamp: 0 }
  });
}

async function loadDeploymentFromRegistry() {
  const registry = registryContract();
  if (!registry) return null;
  try {
    const record = await registry.latestDeployment();
    const deployment = registryRecordToDeployment(record);
    if (deployment) registryDeploymentCache = deployment;
    return deployment;
  } catch (error) {
    console.warn("Could not load deployment from registry:", formatError(error));
    return null;
  }
}

async function persistDeploymentToRegistry(deployment) {
  const registry = registryContract();
  if (!registry) return null;
  const receipt = await sendTx(
    registry,
    "saveDeployment",
    [
      deployment.network?.chainId || network.chainId,
      deployment.deployer || wallet.address,
      deployment.contracts.accessList,
      deployment.contracts.zynToken,
      deployment.contracts.voting
    ],
    { gasLimit: 600_000 }
  );
  registryDeploymentCache = { ...deployment, source: "deployment-registry" };
  return { ...receipt, registry: getRegistryAddress() };
}

async function persistDeployment(deployment) {
  let registryReceipt = null;
  try {
    registryReceipt = await persistDeploymentToRegistry(deployment);
  } catch (error) {
    console.warn("Deployment registry persistence skipped:", formatError(error));
  }
  const enriched = registryReceipt ? { ...deployment, persistence: { deploymentRegistry: registryReceipt } } : deployment;
  return upsertDeployment(enriched);
}

function units(value) {
  return ethers.parseEther(String(value || "0"));
}

function display(value) {
  try {
    return ethers.formatEther(value || 0n);
  } catch (_error) {
    return "0.0";
  }
}

function toAddress(value) {
  return ethers.getAddress(value);
}

function cleanEnv(input) {
  const output = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined && value !== null) output[key] = String(value);
  }
  return output;
}

function formatError(error) {
  const message = error?.shortMessage || error?.reason || error?.error?.message || error?.message || String(error);
  return message.replace(/^execution reverted: /i, "").replace(/\s+/g, " ").trim();
}

function isTransientRpcError(error) {
  const message = formatError(error);
  return /server response 5\d\d|internal server error|bad gateway|gateway timeout|timeout|etimedout|econnreset|econnrefused|eai_again|rate limit|too many requests|\b429\b|missing response|bad response|could not coalesce|network_error|server_error|bad_data/i.test(message);
}

async function withRpcRetry(label, work, options = {}) {
  const attempts = Math.max(1, Number(options.attempts || process.env.RPC_READ_RETRIES || 4));
  const baseDelayMs = Math.max(100, Number(options.baseDelayMs || process.env.RPC_READ_RETRY_DELAY_MS || 750));
  let lastError = null;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return await work();
    } catch (error) {
      lastError = error;
      const message = formatError(error);
      if (!isTransientRpcError(error) || attempt === attempts) throw error;
      console.warn(`[rpc] ${label} failed (${attempt}/${attempts}) with '${message}'. Retrying.`);
      await sleep(baseDelayMs * attempt);
    }
  }
  throw lastError || new Error(`${label} failed.`);
}

async function latestBlockNumberSafe() {
  try {
    return await withRpcRetry("latest block number", () => provider.getBlockNumber());
  } catch (error) {
    console.warn("Latest block read skipped:", formatError(error));
    return null;
  }
}

function suggestedNonceFromError(error) {
  const message = formatError(error);
  const patterns = [
    /next nonce\s+(\d+)/i,
    /account has nonce of:\s*(\d+)/i,
    /account has nonce\s+(\d+)/i,
    /expected nonce(?: to be)?(?: at least)?\s+(\d+)/i,
    /nonce too low.*?tx nonce\s+(\d+).*?next nonce\s+(\d+)/i
  ];
  for (const pattern of patterns) {
    const match = message.match(pattern);
    if (match) {
      const value = Number(match[2] || match[1]);
      if (Number.isSafeInteger(value) && value >= 0) return value;
    }
  }
  return null;
}

async function getRelayerNonce() {
  const latest = await provider.getTransactionCount(wallet.address, "latest").catch(() => 0);
  const pending = await provider.getTransactionCount(wallet.address, "pending").catch(() => 0);
  return Math.max(Number(latest || 0), Number(pending || 0), relayerNonceFloor || 0);
}

function runCommand(command, env = process.env) {
  return new Promise((resolve, reject) => {
    exec(command, { cwd: ROOT, env: cleanEnv(env), windowsHide: true, maxBuffer: 1024 * 1024 * 16 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error([stdout, stderr, error.message].filter(Boolean).join("\n").trim()));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

function normalizeProposal(proposal) {
  const question = String(proposal?.question || "").trim();
  const options = Array.isArray(proposal?.options)
    ? proposal.options.map((option) => String(option || "").trim()).filter(Boolean)
    : String(proposal?.optionsText || "")
        .split(/\r?\n|\|/)
        .map((option) => option.trim())
        .filter(Boolean);
  if (!question) throw new Error("Every proposal requires a question.");
  if (options.length < 2) throw new Error(`Proposal '${question}' requires at least two options.`);
  return { question, options };
}

function normalizeRegisterRow(row, index) {
  const walletAddress = toAddress(row.wallet);
  const shareText = String(row.shares || row.recordedShares || "").trim();
  if (!shareText || Number(shareText) <= 0) throw new Error(`Scheduled wallet ${walletAddress} must have positive shares.`);
  return {
    wallet: walletAddress,
    shares: shareText,
    label: String(row.label || `Holder ${index + 1}`),
    beneficialOwner: String(row.beneficialOwner || ""),
    custodian: String(row.custodian || "")
  };
}

function parseCsv(text) {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  if (lines.length < 2) throw new Error("CSV requires header and rows.");
  const headers = lines[0].split(",").map((header) => header.trim().toLowerCase());
  const idx = (name) => headers.indexOf(name.toLowerCase());
  if (idx("wallet") < 0 || idx("shares") < 0) throw new Error("CSV requires Wallet and Shares columns.");

  return lines.slice(1).map((line, index) => {
    const cols = line.split(",").map((cell) => cell.trim());
    return normalizeRegisterRow({
      wallet: cols[idx("wallet")],
      shares: cols[idx("shares")],
      label: idx("label") >= 0 ? cols[idx("label")] || `Holder ${index + 1}` : `Holder ${index + 1}`,
      beneficialOwner: idx("beneficialowner") >= 0 ? cols[idx("beneficialowner")] || "" : "",
      custodian: idx("custodian") >= 0 ? cols[idx("custodian")] || "" : ""
    }, index);
  });
}

function defaultRegisterRows() {
  return DEFAULT_SHAREHOLDER_REGISTRY.map(normalizeRegisterRow);
}

function registerRowsFromBody(body) {
  if (Array.isArray(body.shareholderRegister) && body.shareholderRegister.length) {
    return body.shareholderRegister.map(normalizeRegisterRow);
  }
  if (body.registerCsv || body.csvText) return parseCsv(body.registerCsv || body.csvText);
  return defaultRegisterRows();
}

function validateEventBody(body) {
  const current = now();
  const recordDate = Number(body.recordDateTimestamp || current + 300);
  const start = Number(body.votingStartTimestamp || recordDate + 300);
  const end = Number(body.votingEndTimestamp || start + 7 * 24 * 60 * 60);
  const event = {
    issuerName: String(body.issuerName || "").trim(),
    eventTitle: String(body.eventTitle || "").trim(),
    eventCode: String(body.eventCode || "").trim(),
    tokenName: String(body.tokenName || "").trim(),
    tokenSymbol: String(body.tokenSymbol || "").trim().toUpperCase(),
    recordDateTimestamp: recordDate,
    votingStartTimestamp: start,
    votingEndTimestamp: end,
    quorumBps: Number(body.quorumBps || 5000),
    proposals: (body.proposals || []).map(normalizeProposal),
    shareholderRegister: registerRowsFromBody(body || {})
  };
  for (const [key, label] of [
    ["issuerName", "Issuer name"],
    ["eventTitle", "Event title"],
    ["eventCode", "Event code"],
    ["tokenName", "Token name"],
    ["tokenSymbol", "Token symbol"]
  ]) {
    if (!event[key]) throw new Error(`${label} is required.`);
  }
  if (event.recordDateTimestamp < current - 60) throw new Error("Record date must be now or in the future.");
  if (event.votingStartTimestamp < event.recordDateTimestamp) throw new Error("Voting start must be on or after the record date.");
  if (event.votingEndTimestamp <= event.votingStartTimestamp) throw new Error("Voting end must be after voting start.");
  if (event.quorumBps < 0 || event.quorumBps > 10000) throw new Error("Quorum must be between 0 and 10000 bps.");
  if (!event.proposals.length) throw new Error("At least one proposal is required.");
  if (!event.shareholderRegister.length) throw new Error("At least one scheduled wallet is required.");
  return event;
}

async function runGuiDeploy(body) {
  const event = validateEventBody(body || {});
  await runCommand("npx hardhat compile");
  await runCommand(`npx hardhat run scripts/deploy.js --network ${deployNetworkName}`, {
    ...process.env,
    EVENT_CONFIG_JSON: JSON.stringify(event)
  });
  const deployment = normalizeDeployment(readJson(RELAY_DEPLOY, null) || readJson(FRONT_DEPLOY, null));
  const validation = await validateDeployment(deployment);
  if (!validation.ok) throw new Error(validation.reason);
  return await persistDeployment(deployment);
}

function makeToken(role) {
  const exp = Date.now() + 8 * 60 * 60 * 1000;
  const body = Buffer.from(JSON.stringify({ role, exp })).toString("base64url");
  const sig = crypto.createHmac("sha256", sessionSecret).update(body).digest("base64url");
  return `${body}.${sig}`;
}

function readToken(token) {
  try {
    const [body, sig] = String(token || "").split(".");
    const expected = crypto.createHmac("sha256", sessionSecret).update(body).digest("base64url");
    if (sig !== expected) return null;
    const payload = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
    if (Date.now() > payload.exp) return null;
    return payload;
  } catch (_error) {
    return null;
  }
}

function requireRole(roles) {
  const allowed = Array.isArray(roles) ? roles : [roles];
  return (req, res, next) => {
    const payload = readToken(req.header("x-role-token") || req.body?.roleToken);
    if (!payload || !allowed.includes(payload.role)) {
      res.status(401).json({ error: "Access denied." });
      return;
    }
    req.role = payload.role;
    next();
  };
}

async function enqueue(work) {
  const run = txQueue.then(work, work);
  txQueue = run.catch(() => undefined);
  return run;
}

async function sendTx(contract, method, args = [], overrides = {}) {
  return enqueue(async () => {
    const gasLimit = overrides.gasLimit || 8_000_000;
    const txOverrides = { ...overrides, gasLimit };
    delete txOverrides.retryNonce;

    async function submit(nonce) {
      return contract[method](...args, { ...txOverrides, nonce });
    }

    let lastError;
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const nonce = await getRelayerNonce();
      relayerNonceFloor = nonce;
      try {
        const tx = await submit(nonce);
        relayerNonceFloor = Math.max(relayerNonceFloor, nonce + 1);
        const receipt = await tx.wait();
        return { txHash: receipt.hash, blockNumber: receipt.blockNumber };
      } catch (error) {
        lastError = error;
        const message = formatError(error);
        if (!/nonce|replacement fee|already known|underpriced/i.test(message) || attempt === 4) throw error;
        const suggested = suggestedNonceFromError(error);
        relayerNonceFloor = Math.max(relayerNonceFloor + 1, suggested || 0);
        console.warn(`[nonce] ${method} retry ${attempt}/3 after '${message}'. Retrying with nonce floor ${relayerNonceFloor}.`);
        await sleep(1200);
      }
    }
    throw lastError || new Error(`${method} failed after nonce retries.`);
  });
}

async function codeExists(value) {
  if (!value || !ethers.isAddress(value)) return false;
  const code = await withRpcRetry(`getCode ${value}`, () => provider.getCode(value));
  return code !== "0x";
}

async function validateDeployment(deployment) {
  if (!deployment?.deployed) return { ok: false, reason: "No voting event deployed." };
  for (const address of [deployment.contracts?.accessList, deployment.contracts?.zynToken, deployment.contracts?.voting]) {
    if (!(await codeExists(address))) return { ok: false, reason: `Stale deployment address: ${address}` };
  }
  return { ok: true };
}

async function getContracts(strict = true, eventId = null) {
  let deployment = selectDeployment(eventId);
  let validation;
  try {
    validation = await validateDeployment(deployment);
  } catch (error) {
    const reason = `Unable to read deployed event contracts from RPC: ${formatError(error)}`;
    if (strict) throw new Error(reason);
    return { deployed: false, reason, deployment, transientRpcError: isTransientRpcError(error) };
  }

  if (!validation.ok && getRegistryAddress() && !eventId) {
    const registryDeployment = await loadDeploymentFromRegistry();
    if (registryDeployment) {
      deployment = registryDeployment;
      try {
        validation = await validateDeployment(deployment);
      } catch (error) {
        const reason = `Unable to read registry deployment from RPC: ${formatError(error)}`;
        if (strict) throw new Error(reason);
        return { deployed: false, reason, deployment, transientRpcError: isTransientRpcError(error) };
      }
    }
  }

  if (!validation.ok) {
    if (strict) throw new Error(validation.reason);
    return { deployed: false, reason: validation.reason, deployment };
  }
  return {
    deployed: true,
    deployment,
    access: new ethers.Contract(deployment.contracts.accessList, artifact(ACCESS_ART).abi, wallet),
    token: new ethers.Contract(deployment.contracts.zynToken, artifact(TOKEN_ART).abi, wallet),
    voting: new ethers.Contract(deployment.contracts.voting, artifact(VOTING_ART).abi, wallet)
  };
}

async function getProposals(voting, includeResults = false) {
  const count = Number(await voting.proposalCount());
  const proposals = [];
  for (let i = 0; i < count; i++) {
    const [question, options] = await voting.getProposal(i);
    const proposal = { id: i, question, options };
    if (includeResults) proposal.result = (await voting.getResultForProposal(i)).map(display);
    proposals.push(proposal);
  }
  return proposals;
}

function explorerAddressUrl(address, suffix = "") {
  const base = network.blockExplorerUrl || "";
  if (!base || !address) return null;
  return `${base.replace(/\/$/, "")}/address/${address}${suffix}`;
}

function eventExplorer(deployment) {
  const votingUrl = deployment.verification?.voting?.url || explorerAddressUrl(deployment.contracts?.voting, "#code");
  return {
    votingContract: deployment.contracts?.voting,
    votingContractUrl: votingUrl,
    verificationStatus: deployment.verification?.voting?.status || (votingUrl ? "link-ready" : "unavailable")
  };
}

function isWalletInCachedRegister(deployment, voter) {
  if (!voter) return false;
  const normalized = String(voter).toLowerCase();
  return (deployment.event?.shareholderRegister || []).some((row) => {
    try {
      return ethers.getAddress(row.wallet).toLowerCase() === normalized;
    } catch (_error) {
      return String(row.wallet || "").toLowerCase() === normalized;
    }
  });
}

function cachedEventSummary(deployment, voter = null, error = null) {
  const event = deployment.event || {};
  const start = Number(event.votingStartTimestamp || 0);
  const end = Number(event.votingEndTimestamp || 0);
  const scheduled = voter ? isWalletInCachedRegister(deployment, voter) : false;
  return {
    id: deployment.id,
    deployedAt: deployment.deployedAt,
    issuerName: event.issuerName || "",
    eventTitle: event.eventTitle || "Voting event",
    eventCode: event.eventCode || deployment.id,
    tokenName: event.tokenName || "",
    tokenSymbol: event.tokenSymbol || "",
    recordDateTimestamp: Number(event.recordDateTimestamp || start || 0),
    votingStartTimestamp: start,
    votingEndTimestamp: end,
    recordDateSnapshotCreated: Boolean(deployment.checkpoint),
    recordDateSnapshotTimestamp: Number(deployment.checkpoint?.recordDateTimestamp || 0),
    recordDateSnapshotBlock: Number(deployment.checkpoint?.recordDateBlock || 0),
    resultsAvailable: Boolean(end && now() >= end),
    scheduled,
    status: voter ? (scheduled ? "scheduled" : "not-scheduled") : "cached",
    contracts: deployment.contracts,
    chainStatus: "read-error",
    chainError: error ? formatError(error) : null,
    ...eventExplorer(deployment)
  };
}

async function eventSummary(deployment, voter = null) {
  const contracts = await withRpcRetry(`load contracts for event ${deployment.id}`, () => getContracts(false, deployment.id));
  if (!contracts.deployed) return cachedEventSummary(deployment, voter, new Error(contracts.reason || "Event contracts are not readable."));
  const { access, token, voting } = contracts;
  const [tokenName, tokenSymbol, snapshotCreated, snapshotTimestamp, snapshotBlock, start, end, issuerName, eventTitle, eventCode] = await withRpcRetry(`load metadata for event ${deployment.id}`, () => Promise.all([
    token.name(),
    token.symbol(),
    token.recordDateSnapshotCreated(),
    token.recordDateSnapshotTimestamp(),
    token.recordDateSnapshotBlock().catch(() => 0n),
    voting.votingStartTimestamp(),
    voting.votingEndTimestamp(),
    voting.issuerName(),
    voting.eventTitle(),
    voting.eventCode()
  ]));
  let scheduled = false;
  let status = "view-only";
  if (voter) {
    const record = await withRpcRetry(`load scheduled wallet status for ${deployment.id}`, () => access.getShareholderRecord(voter));
    scheduled = Boolean(record.whitelisted && !record.blacklisted);
    status = record.blacklisted ? "blocked" : scheduled ? "scheduled" : "not-scheduled";
  }
  return {
    id: deployment.id,
    deployedAt: deployment.deployedAt,
    issuerName,
    eventTitle,
    eventCode,
    tokenName,
    tokenSymbol,
    recordDateTimestamp: Number(deployment.event?.recordDateTimestamp || snapshotTimestamp || start),
    votingStartTimestamp: Number(start),
    votingEndTimestamp: Number(end),
    recordDateSnapshotCreated: Boolean(snapshotCreated),
    recordDateSnapshotTimestamp: Number(snapshotTimestamp || 0),
    recordDateSnapshotBlock: Number(snapshotBlock || 0),
    resultsAvailable: now() >= Number(end),
    scheduled,
    status,
    contracts: deployment.contracts,
    ...eventExplorer(deployment)
  };
}

async function getEventSummaries(voter = null, onlyScheduled = false) {
  const normalizedVoter = voter ? toAddress(voter) : null;
  const out = [];
  for (const deployment of loadDeployments()) {
    try {
      const summary = await eventSummary(deployment, normalizedVoter);
      if (!summary) continue;
      if (onlyScheduled && !summary.scheduled) continue;
      out.push(summary);
    } catch (error) {
      console.warn(`Using cached summary for event ${deployment.id}:`, formatError(error));
      const fallback = cachedEventSummary(deployment, normalizedVoter, error);
      if (!onlyScheduled || fallback.scheduled) out.push(fallback);
    }
  }
  return out.sort((a, b) => Number(a.votingStartTimestamp) - Number(b.votingStartTimestamp));
}

async function getRegisterRows(access, token, voting) {
  const wallets = await access.getShareholderWallets();
  const rows = [];
  for (const walletAddress of wallets) {
    const record = await access.getShareholderRecord(walletAddress);
    const [balance, snapshotBalance, hasVoted, delegateTo, delegatedPower, effectivePower] = await Promise.all([
      token.balanceOf(walletAddress),
      token.snapshotBalanceOf(walletAddress),
      voting.hasVoted(walletAddress),
      voting.delegateOf(walletAddress),
      voting.delegatedPowerTo(walletAddress),
      voting.effectiveVotingPower(walletAddress)
    ]);
    rows.push({
      wallet: walletAddress,
      exists: record.exists,
      whitelisted: record.whitelisted,
      blacklisted: record.blacklisted,
      recordedShares: display(record.shares),
      label: record.label,
      beneficialOwner: record.beneficialOwner,
      custodian: record.custodian,
      tokenBalance: display(balance),
      snapshotBalance: display(snapshotBalance),
      delegatedPower: display(delegatedPower),
      effectiveVotingPower: display(effectivePower),
      delegateTo: delegateTo === ZERO_ADDRESS ? null : delegateTo,
      hasTokenEntitlement: record.whitelisted && !record.blacklisted,
      hasSnapshotVotingPower: snapshotBalance > 0n,
      hasVoted
    });
  }
  return rows;
}

async function blockAtOrBefore(timestamp) {
  const latest = await provider.getBlock("latest");
  if (!latest || Number(latest.timestamp) < Number(timestamp)) return null;
  let low = 0;
  let high = latest.number;
  while (low < high) {
    const mid = Math.floor((low + high + 1) / 2);
    const block = await provider.getBlock(mid);
    if (Number(block.timestamp) <= Number(timestamp)) low = mid;
    else high = mid - 1;
  }
  return provider.getBlock(low);
}

async function checkpointBalancesFromLogs(access, token, deployment, recordBlockNumber) {
  const wallets = await access.getShareholderWallets();
  const tracked = new Map(wallets.map((item) => [ethers.getAddress(item).toLowerCase(), 0n]));
  const fromBlock = Number(deployment.blocks?.tokenDeployed || 0);
  const logs = await token.queryFilter(token.filters.Transfer(), fromBlock, recordBlockNumber);
  for (const log of logs) {
    const parsed = token.interface.parseLog(log);
    const from = ethers.getAddress(parsed.args.from).toLowerCase();
    const to = ethers.getAddress(parsed.args.to).toLowerCase();
    const value = BigInt(parsed.args.value);
    if (tracked.has(from)) tracked.set(from, tracked.get(from) - value);
    if (tracked.has(to)) tracked.set(to, tracked.get(to) + value);
  }
  const balances = wallets.map((item) => {
    const value = tracked.get(ethers.getAddress(item).toLowerCase()) || 0n;
    return value < 0n ? 0n : value;
  });
  return { wallets, balances };
}

async function createRecordDateCheckpoint(deployment, reason = "manual") {
  const { access, token } = await getContracts(true, deployment.id);
  if (await token.recordDateSnapshotCreated()) return { ok: true, skipped: true, reason: "Record date already finalized." };
  const recordDateTimestamp = Number(deployment.event?.recordDateTimestamp || deployment.event?.votingStartTimestamp || now());
  if (now() < recordDateTimestamp) throw new Error(`Record date has not arrived. Scheduled for ${new Date(recordDateTimestamp * 1000).toLocaleString()}.`);
  const recordBlock = await blockAtOrBefore(recordDateTimestamp);
  if (!recordBlock) throw new Error("Record-date block is not available yet.");
  const { wallets, balances } = await checkpointBalancesFromLogs(access, token, deployment, recordBlock.number);
  if (!wallets.length) throw new Error("No scheduled wallets found for this event.");
  const gasLimit = Math.min(12_000_000, Math.max(900_000, 260_000 + wallets.length * 120_000));
  const receipt = await sendTx(token, "createRecordDateCheckpoint", [wallets, balances, recordDateTimestamp, recordBlock.number], { gasLimit });
  const checkpoint = {
    reason,
    createdAt: new Date().toISOString(),
    txHash: receipt.txHash,
    blockNumber: receipt.blockNumber,
    recordDateTimestamp,
    recordDateBlock: recordBlock.number,
    holdersProcessed: wallets.length,
    totalSnapshotSupply: display(balances.reduce((sum, value) => sum + value, 0n))
  };
  updateDeployment(deployment.id, { checkpoint });
  return { ok: true, ...receipt, checkpoint };
}

async function finalizeDueRecordDates({ swallow = true } = {}) {
  if (checkpointRunning) return [];
  checkpointRunning = true;
  const results = [];
  try {
    for (const deployment of loadDeployments()) {
      const recordDate = Number(deployment.event?.recordDateTimestamp || 0);
      if (!recordDate || recordDate > now()) continue;
      try {
        const contracts = await getContracts(false, deployment.id);
        if (!contracts.deployed || (await contracts.token.recordDateSnapshotCreated())) continue;
        results.push({ eventId: deployment.id, ...(await createRecordDateCheckpoint(deployment, "auto-indexer")) });
      } catch (error) {
        const message = formatError(error);
        results.push({ eventId: deployment.id, ok: false, error: message });
        if (!swallow) throw new Error(message);
        console.warn(`Checkpoint failed for ${deployment.id}:`, message);
      }
    }
    return results;
  } finally {
    checkpointRunning = false;
  }
}

async function getConfig(eventId = null) {
  await finalizeDueRecordDates({ swallow: true });
  const selected = selectDeployment(eventId);
  const contracts = await getContracts(false, selected?.id || eventId);
  const events = await getEventSummaries();
  if (!contracts.deployed) {
    return {
      deployed: false,
      reason: contracts.reason,
      network,
      latestBlock: { number: await latestBlockNumberSafe() },
      activeEventId: null,
      events,
      contracts: {},
      event: null,
      token: null,
      tokenSnapshot: null,
      voting: null,
      shareholderRegister: [],
      proposals: []
    };
  }

  const { deployment, access, token, voting } = contracts;
  const [
    latestBlock,
    tokenName,
    tokenSymbol,
    totalSupply,
    snapshotCreated,
    snapshotTimestamp,
    snapshotBlock,
    totalSnapshotSupply,
    start,
    end,
    ballots,
    cast,
    quorumBps,
    quorumAchieved,
    issuerName,
    eventTitle,
    eventCode
  ] = await withRpcRetry(`load active event config ${deployment.id}`, () => Promise.all([
    provider.getBlockNumber(),
    token.name(),
    token.symbol(),
    token.totalSupply(),
    token.recordDateSnapshotCreated(),
    token.recordDateSnapshotTimestamp(),
    token.recordDateSnapshotBlock().catch(() => 0n),
    token.totalSnapshotSupply(),
    voting.votingStartTimestamp(),
    voting.votingEndTimestamp(),
    voting.totalBallots(),
    voting.totalVotingPowerCast(),
    voting.quorumBps(),
    voting.quorumAchieved(),
    voting.issuerName(),
    voting.eventTitle(),
    voting.eventCode()
  ]));
  const [shareholderRegister, proposals] = await Promise.all([
    withRpcRetry(`load shareholder register ${deployment.id}`, () => getRegisterRows(access, token, voting)),
    withRpcRetry(`load proposals ${deployment.id}`, () => getProposals(voting, false))
  ]);
  const resultsAvailable = now() >= Number(end);
  return {
    deployed: true,
    id: deployment.id,
    activeEventId: deployment.id,
    deployedAt: deployment.deployedAt,
    network: deployment.network || network,
    latestBlock: { number: latestBlock },
    events,
    contracts: deployment.contracts,
    explorer: eventExplorer(deployment),
    event: {
      id: deployment.id,
      issuerName,
      eventTitle,
      eventCode,
      tokenName,
      tokenSymbol,
      recordDateTimestamp: Number(deployment.event?.recordDateTimestamp || snapshotTimestamp || start)
    },
    token: { name: tokenName, symbol: tokenSymbol, totalSupply: display(totalSupply), address: deployment.contracts.zynToken },
    tokenSnapshot: {
      created: snapshotCreated,
      createdAt: Number(snapshotTimestamp),
      recordDateBlock: Number(snapshotBlock || 0),
      totalSnapshotSupply: display(totalSnapshotSupply),
      checkpoint: deployment.checkpoint || null
    },
    voting: {
      startTimestamp: Number(start),
      endTimestamp: Number(end),
      resultsAvailable,
      totalBallots: Number(ballots),
      totalVotingPowerCast: display(cast),
      quorumBps: Number(quorumBps),
      quorumAchieved
    },
    shareholderRegister,
    proposals
  };
}

async function getEligibility(value, eventId = null) {
  await finalizeDueRecordDates({ swallow: true });
  const voter = toAddress(value);
  const contracts = await getContracts(false, eventId);
  if (!contracts.deployed) {
    return {
      address: voter,
      eventId: null,
      deployed: false,
      eligible: false,
      accessMode: "view-only",
      viewOnlyReason: "No voting event deployed."
    };
  }
  const { deployment, access, token, voting } = contracts;
  const [record, balance, snapshotBalance, snapshotCreated, hasVoted, nonce, symbol, name, start, end, delegateTo, delegatedPower, effectivePower] = await Promise.all([
    access.getShareholderRecord(voter),
    token.balanceOf(voter),
    token.snapshotBalanceOf(voter),
    token.recordDateSnapshotCreated(),
    voting.hasVoted(voter),
    voting.nonces(voter),
    token.symbol(),
    token.name(),
    voting.votingStartTimestamp(),
    voting.votingEndTimestamp(),
    voting.delegateOf(voter),
    voting.delegatedPowerTo(voter),
    voting.effectiveVotingPower(voter)
  ]);

  const current = now();
  const recordDateTimestamp = Number(deployment.event?.recordDateTimestamp || start);
  const votingOpen = current >= Number(start) && current < Number(end);
  const delegatedOut = delegateTo !== ZERO_ADDRESS;
  const scheduled = Boolean(record.exists && record.whitelisted && !record.blacklisted);
  let accessMode = "view-only";
  let viewOnlyReason = "View-only";

  if (record.blacklisted) {
    accessMode = "blocked";
    viewOnlyReason = "Blocked";
  } else if (!scheduled) {
    accessMode = "not-scheduled";
    viewOnlyReason = "No scheduled event for this wallet";
  } else if (hasVoted) {
    accessMode = "submitted";
    viewOnlyReason = "Submitted";
  } else if (delegatedOut) {
    accessMode = "delegated";
    viewOnlyReason = "Delegated";
  } else if (!snapshotCreated) {
    accessMode = "scheduled";
    viewOnlyReason = current < recordDateTimestamp ? "Record date pending" : "Record date checkpoint pending";
  } else if (effectivePower === 0n) {
    viewOnlyReason = "No record-date voting power";
  } else if (!votingOpen) {
    viewOnlyReason = current < Number(start) ? "Pending" : "Closed";
  } else {
    accessMode = "vote";
    viewOnlyReason = "Ready";
  }

  return {
    address: voter,
    eventId: deployment.id,
    deployed: true,
    exists: record.exists,
    whitelisted: record.whitelisted,
    blacklisted: record.blacklisted,
    scheduled,
    recordedShares: display(record.shares),
    label: record.label,
    beneficialOwner: record.beneficialOwner,
    custodian: record.custodian,
    balance: display(balance),
    snapshotBalance: display(snapshotBalance),
    delegatedPower: display(delegatedPower),
    effectiveVotingPower: display(effectivePower),
    delegateTo: delegatedOut ? delegateTo : null,
    hasDelegated: delegatedOut,
    hasTokenEntitlement: scheduled,
    snapshotCreated,
    recordDateTimestamp,
    hasSnapshotVotingPower: snapshotBalance > 0n,
    hasVoted,
    nonce: Number(nonce),
    votingOpen,
    eligible: accessMode === "vote",
    accessMode,
    viewOnlyReason,
    tokenAddress: deployment.contracts.zynToken,
    tokenSymbol: symbol,
    tokenName: name,
    decimals: 18,
    ...eventExplorer(deployment)
  };
}

function normalizeChoices(choices) {
  return (choices || []).map((choice) => {
    const numeric = Number(choice);
    if (!Number.isInteger(numeric) || numeric < 0 || numeric > 255) throw new Error("Invalid ballot choice.");
    return numeric;
  });
}

function sameChoices(a, b) {
  const left = normalizeChoices(a);
  const right = normalizeChoices(b);
  return left.length === right.length && left.every((value, index) => value === right[index]);
}

function choicesText(choices) {
  return JSON.stringify(normalizeChoices(choices));
}

function packChoices(choices) {
  return ethers.hexlify(Uint8Array.from(normalizeChoices(choices)));
}

function choicesHash(choices) {
  return ethers.keccak256(packChoices(choices));
}

function walletBallotMessage(message) {
  return {
    voter: message.voter,
    votingId: message.votingId,
    choices: message.choices,
    choicesHash: message.choicesHash,
    nonce: message.nonce,
    deadline: message.deadline
  };
}

const ballotTypes = {
  Ballot: [
    { name: "voter", type: "address" },
    { name: "votingId", type: "uint256" },
    { name: "choices", type: "string" },
    { name: "choicesHash", type: "bytes32" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" }
  ]
};

const delegationTypes = {
  Delegation: [
    { name: "delegator", type: "address" },
    { name: "delegatee", type: "address" },
    { name: "votingId", type: "uint256" },
    { name: "nonce", type: "uint256" },
    { name: "deadline", type: "uint256" }
  ]
};

async function typedDomain(deployment) {
  const chain = await provider.getNetwork();
  return {
    name: "Broadridge Proxy Voting",
    version: "1",
    chainId: Number(chain.chainId),
    verifyingContract: deployment.contracts.voting
  };
}

function queryEventId(req) {
  return req.query?.eventId || req.body?.eventId || null;
}

async function healthHandler(_req, res) {
  try {
    const relayerPrivateKey = _normalizePrivateKey(_healthRequiredEnv("RELAYER_PRIVATE_KEY"));
    const relayer = new ethers.Wallet(relayerPrivateKey);
    const chainIdHex = await _healthRpc("eth_chainId");
    const blockNumberHex = await _healthRpc("eth_blockNumber");
    res.json({
      ok: true,
      relayer: relayer.address,
      network: { name: process.env.NETWORK_NAME || network.name, chainId: parseInt(chainIdHex, 16) },
      deployNetworkName,
      deploymentRegistry: getRegistryAddress(),
      events: loadDeployments().length,
      block: parseInt(blockNumberHex, 16)
    });
  } catch (error) {
    res.status(500).json({ ok: false, error: formatError(error) });
  }
}

app.get("/healthz", (_req, res) => {
  res.json({ ok: true, service: "mini-galaxy-relayer" });
});
app.get("/", (_req, res) => {
  res.json({ ok: true, service: "mini-galaxy-relayer", deepHealth: "/api/health" });
});
app.get("/api/health", healthHandler);
app.get("/health", healthHandler);

app.post("/api/auth/login", (req, res) => {
  const role = String(req.body?.role || "");
  const password = String(req.body?.password || "");
  if (!passwords[role] || passwords[role] !== password) {
    res.status(401).json({ error: "Invalid password." });
    return;
  }
  res.json({ role, token: makeToken(role) });
});

app.get("/api/config", async (req, res) => {
  try {
    res.json(await getConfig(queryEventId(req)));
  } catch (error) {
    res.status(500).json({ error: formatError(error) });
  }
});

app.get("/api/wallet-events/:address", async (req, res) => {
  try {
    res.json({ events: await getEventSummaries(req.params.address, true) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/eligibility/:address", async (req, res) => {
  try {
    res.json(await getEligibility(req.params.address, queryEventId(req)));
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/admin/deploy", requireRole("admin"), async (req, res) => {
  if (deploying) {
    res.status(409).json({ error: "Deployment already in progress." });
    return;
  }
  deploying = true;
  try {
    const deployment = await runGuiDeploy(req.body || {});
    res.json({ ok: true, deployment, eventId: deployment.id });
  } catch (error) {
    console.error("GUI deployment failed:", formatError(error));
    res.status(500).json({ error: formatError(error) || "Deployment failed." });
  } finally {
    deploying = false;
  }
});

app.post("/api/transfer-agent/import-register", requireRole(["admin", "transferAgent"]), async (req, res) => {
  try {
    const { deployment, access, token } = await getContracts(true, queryEventId(req));
    const recordDate = Number(deployment.event?.recordDateTimestamp || 0);
    if (recordDate && now() >= recordDate) throw new Error("Register changes are locked after the record date.");
    const rows = parseCsv(req.body?.csvText);
    const receipt = await sendTx(access, "setShareholders", [
      rows.map((row) => row.wallet),
      rows.map((row) => units(row.shares)),
      rows.map((row) => row.label),
      rows.map((row) => row.beneficialOwner),
      rows.map((row) => row.custodian)
    ], { gasLimit: 5_500_000 });
    let mintReceipt = null;
    if (!(await token.recordDateSnapshotCreated())) {
      mintReceipt = await sendTx(token, "massMintEntitlements", [], { gasLimit: 5_500_000 });
    }
    res.json({ ok: true, imported: rows.length, ...receipt, mintTxHash: mintReceipt?.txHash || null });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/transfer-agent/register", requireRole(["admin", "transferAgent", "inspector", "issuer", "solicitor"]), async (req, res) => {
  try {
    const { access, token, voting } = await getContracts(true, queryEventId(req));
    res.json({ rows: await getRegisterRows(access, token, voting) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/admin/finalize-record-date", requireRole(["admin", "transferAgent"]), async (req, res) => {
  try {
    const deployment = selectDeployment(queryEventId(req));
    if (!deployment) throw new Error("No voting event deployed.");
    res.json(await createRecordDateCheckpoint(deployment, "manual"));
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/admin/snapshot", requireRole(["admin", "transferAgent"]), async (req, res) => {
  try {
    const deployment = selectDeployment(queryEventId(req));
    if (!deployment) throw new Error("No voting event deployed.");
    res.json(await createRecordDateCheckpoint(deployment, "manual"));
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/admin/end-now", requireRole(["admin", "issuer"]), async (req, res) => {
  try {
    const { deployment, voting } = await getContracts(true, queryEventId(req));
    res.json({ ok: true, eventId: deployment.id, ...eventExplorer(deployment), ...(await sendTx(voting, "endVotingNow")) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/build-delegation", async (req, res) => {
  try {
    const delegator = toAddress(req.body?.delegator);
    const delegatee = toAddress(req.body?.delegatee);
    if (delegator === delegatee) throw new Error("Delegate wallet must be different.");

    const { deployment, token, voting } = await getContracts(true, queryEventId(req));
    const [snapshotCreated, snapshotBalance, hasVoted, delegateTo, delegateeVoted, nonce] = await Promise.all([
      token.recordDateSnapshotCreated(),
      token.snapshotBalanceOf(delegator),
      voting.hasVoted(delegator),
      voting.delegateOf(delegator),
      voting.hasVoted(delegatee),
      voting.nonces(delegator)
    ]);
    if (!snapshotCreated) throw new Error("Record date has not been finalized.");
    if (snapshotBalance === 0n) throw new Error("No record-date voting power.");
    if (hasVoted) throw new Error("Ballot already submitted.");
    if (delegateTo !== ZERO_ADDRESS) throw new Error("Voting rights already delegated.");
    if (delegateeVoted) throw new Error("Delegate wallet has already voted.");

    const deadline = now() + 900;
    const message = { delegator, delegatee, votingId: "1", nonce: nonce.toString(), deadline: String(deadline) };
    res.json({
      eventId: deployment.id,
      message,
      typedDataForWallet: { domain: await typedDomain(deployment), types: delegationTypes, primaryType: "Delegation", message }
    });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/relay-delegation", async (req, res) => {
  try {
    const delegator = toAddress(req.body?.delegator);
    const delegatee = toAddress(req.body?.delegatee);
    const { deployment, voting } = await getContracts(true, queryEventId(req));
    const message = req.body?.message;
    const signature = req.body?.signature;
    if (toAddress(message?.delegator) !== delegator || toAddress(message?.delegatee) !== delegatee) throw new Error("Delegation does not match signed message.");
    const typed = { domain: await typedDomain(deployment), types: delegationTypes, primaryType: "Delegation", message };
    if (toAddress(ethers.verifyTypedData(typed.domain, typed.types, typed.message, signature)) !== delegator) throw new Error("Signature does not match delegator.");
    res.json({ ok: true, eventId: deployment.id, ...eventExplorer(deployment), ...(await sendTx(voting, "delegateBySig", [delegator, delegatee, BigInt(message.deadline), signature])) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/build-ballot", async (req, res) => {
  try {
    const voter = toAddress(req.body?.voter);
    const choices = normalizeChoices(req.body?.choices);
    const { deployment, voting } = await getContracts(true, queryEventId(req));
    const elig = await getEligibility(voter, deployment.id);
    if (!elig.eligible) throw new Error(elig.viewOnlyReason);
    if (choices.length !== Number(await voting.proposalCount())) throw new Error("Choice count mismatch.");

    const nonce = await voting.nonces(voter);
    const deadline = now() + 900;
    const message = {
      voter,
      votingId: "1",
      choices: choicesText(choices),
      choicesArray: choices,
      choicesHash: choicesHash(choices),
      nonce: nonce.toString(),
      deadline: String(deadline)
    };
    res.json({
      eventId: deployment.id,
      ...eventExplorer(deployment),
      message,
      typedDataForWallet: { domain: await typedDomain(deployment), types: ballotTypes, primaryType: "Ballot", message: walletBallotMessage(message) }
    });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.post("/api/relay-vote", async (req, res) => {
  try {
    const voter = toAddress(req.body?.voter);
    const choices = normalizeChoices(req.body?.choices);
    const { deployment, voting } = await getContracts(true, queryEventId(req));
    const message = req.body?.message || {};
    const signature = req.body?.signature;
    if (toAddress(message?.voter) !== voter) throw new Error("Ballot voter does not match signed message.");

    let signedChoicesArray = message?.choicesArray;
    if (!Array.isArray(signedChoicesArray)) {
      try { signedChoicesArray = JSON.parse(message?.choices || "[]"); } catch (_error) { signedChoicesArray = []; }
    }
    if (!sameChoices(signedChoicesArray, choices)) throw new Error("Choices do not match signed ballot.");

    const expectedChoicesText = choicesText(choices);
    const expectedChoicesHash = choicesHash(choices);
    const packedChoices = packChoices(choices);
    if (String(message?.choices) !== expectedChoicesText) throw new Error("Choices do not match signed ballot.");
    if (String(message?.choicesHash || "").toLowerCase() !== expectedChoicesHash.toLowerCase()) throw new Error("Choices hash does not match signed ballot.");

    const typed = { domain: await typedDomain(deployment), types: ballotTypes, primaryType: "Ballot", message: walletBallotMessage(message) };
    const recovered = toAddress(ethers.verifyTypedData(typed.domain, typed.types, typed.message, signature));
    if (recovered !== voter) throw new Error(`Signature does not match voter. Signed by ${recovered}, expected ${voter}.`);
    try {
      res.json({
        ok: true,
        eventId: deployment.id,
        ...eventExplorer(deployment),
        ...(await sendTx(voting, "submitVoteBySig", [voter, packedChoices, message.choices, message.choicesHash, BigInt(message.deadline), signature]))
      });
    } catch (contractError) {
      throw new Error(formatError(contractError) || "Ballot rejected by voting contract.");
    }
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/results", async (req, res) => {
  try {
    const { deployment, voting } = await getContracts(true, queryEventId(req));
    const end = Number(await voting.votingEndTimestamp());
    if (now() < end) {
      res.json({ available: false, eventId: deployment.id, secondsRemaining: end - now(), proposals: [] });
      return;
    }
    res.json({ available: true, eventId: deployment.id, proposals: await getProposals(voting, true) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/inspector/audit", requireRole(["admin", "inspector"]), async (req, res) => {
  try {
    res.json({ audit: await getConfig(queryEventId(req)) });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/solicitor/participation", requireRole(["admin", "solicitor", "issuer"]), async (req, res) => {
  try {
    const config = await getConfig(queryEventId(req));
    const supply = Number(config.tokenSnapshot?.totalSnapshotSupply || 0);
    const cast = Number(config.voting?.totalVotingPowerCast || 0);
    const rows = config.shareholderRegister || [];
    res.json({
      eventId: config.activeEventId,
      participationPct: supply ? (cast / supply) * 100 : 0,
      quorumBps: config.voting?.quorumBps || 0,
      quorumAchieved: Boolean(config.voting?.quorumAchieved),
      voted: rows.filter((row) => row.hasVoted).length,
      pending: rows.filter((row) => row.whitelisted && !row.blacklisted && !row.hasVoted).length,
      rows
    });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

app.get("/api/export-state", requireRole(["admin", "issuer", "inspector"]), async (req, res) => {
  try {
    const payload = await getConfig(queryEventId(req));
    const fileName = `proxy-vote-audit-${payload.activeEventId || "event"}-${Date.now()}.json`;
    writeJson(path.join(ROOT, "exports", fileName), payload);
    res.json({ fileName, payload });
  } catch (error) {
    res.status(400).json({ error: formatError(error) });
  }
});

const port = Number(process.env.PORT || process.env.RELAYER_PORT || 4000);
const host = process.env.RENDER ? "0.0.0.0" : process.env.HOST || "0.0.0.0";

async function bootPostListenTasks() {
  try {
    if (process.env.DEPLOYMENT_REGISTRY_ADDRESS) await loadDeploymentFromRegistry();
  } catch (error) {
    console.warn("Deployment registry bootstrap skipped:", formatError(error));
  }

  try {
    await finalizeDueRecordDates({ swallow: true });
  } catch (error) {
    console.warn("Initial checkpoint indexer skipped:", formatError(error));
  }

  const interval = setInterval(() => {
    finalizeDueRecordDates({ swallow: true }).catch((error) => {
      console.warn("Checkpoint indexer error:", formatError(error));
    });
  }, 60_000);
  interval.unref?.();
}

function start() {
  const server = app.listen(port, host, () => {
    console.log(`Broadridge proxy voting API running on ${host}:${port}`);
    console.log(`Network: ${network.name} (${network.chainId})`);
    console.log(`RPC batching: max ${rpcBatchMaxCount}`);
    console.log(`Hardhat deploy network: ${deployNetworkName}`);
    console.log(`Relayer wallet: ${wallet.address}`);
    console.log(`Voting events: ${loadDeployments().length}`);
    if (process.env.DEPLOYMENT_REGISTRY_ADDRESS) {
      try {
        console.log(`Deployment registry: ${getRegistryAddress()}`);
      } catch (error) {
        console.warn("Invalid DEPLOYMENT_REGISTRY_ADDRESS:", formatError(error));
      }
    }
    bootPostListenTasks().catch((error) => console.warn("Post-start bootstrap error:", formatError(error)));
  });

  server.on("error", (error) => {
    console.error("API failed to listen:", formatError(error));
    process.exit(1);
  });
}

start();
