// File: scripts/deploy.js
// Deploys one voting event. The relayer stores many such event deployments side-by-side.

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const { DEFAULT_QUORUM_BPS, DEFAULT_VOTING_DURATION_SECONDS, DEFAULT_SHAREHOLDER_REGISTRY } = require("../shared/constants");
const { getNetworkProfile } = require("../shared/networkConfig");
const { createNonceManager } = require("./nonceManager");

function requireText(value, name) {
  const text = String(value || "").trim();
  if (!text) throw new Error(`${name} is required.`);
  return text;
}

function safeIdPart(value) {
  return String(value || "event").trim().toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48) || "event";
}

function normalizeRegisterRow(row, index) {
  return {
    wallet: ethers.getAddress(row.wallet),
    shares: String(row.shares || row.recordedShares || "0"),
    label: String(row.label || `Holder ${index + 1}`),
    beneficialOwner: String(row.beneficialOwner || ""),
    custodian: String(row.custodian || "")
  };
}

function parseEventConfig() {
  const current = Math.floor(Date.now() / 1000);
  const fromJson = process.env.EVENT_CONFIG_JSON ? JSON.parse(process.env.EVENT_CONFIG_JSON) : {};
  const recordDate = Number(fromJson.recordDateTimestamp || process.env.RECORD_DATE_TIMESTAMP || current + 60);
  const start = Number(fromJson.votingStartTimestamp || process.env.VOTING_START_TIMESTAMP || recordDate + 300);
  const end = Number(
    fromJson.votingEndTimestamp ||
      process.env.VOTING_END_TIMESTAMP ||
      start + Number(process.env.VOTING_DURATION_SECONDS || DEFAULT_VOTING_DURATION_SECONDS)
  );

  const shareholderRegister = Array.isArray(fromJson.shareholderRegister) && fromJson.shareholderRegister.length
    ? fromJson.shareholderRegister.map(normalizeRegisterRow)
    : DEFAULT_SHAREHOLDER_REGISTRY.map(normalizeRegisterRow);

  const config = {
    issuerName: requireText(fromJson.issuerName || process.env.ISSUER_NAME, "Issuer name"),
    eventTitle: requireText(fromJson.eventTitle || process.env.EVENT_TITLE, "Event title"),
    eventCode: requireText(fromJson.eventCode || process.env.EVENT_CODE, "Event code"),
    tokenName: requireText(fromJson.tokenName || process.env.TOKEN_NAME, "Token name"),
    tokenSymbol: requireText(fromJson.tokenSymbol || process.env.TOKEN_SYMBOL, "Token symbol").toUpperCase(),
    recordDateTimestamp: recordDate,
    votingStartTimestamp: start,
    votingEndTimestamp: end,
    quorumBps: Number(fromJson.quorumBps || process.env.QUORUM_BPS || DEFAULT_QUORUM_BPS),
    proposals: fromJson.proposals || [],
    shareholderRegister
  };

  if (config.recordDateTimestamp <= current - 60) throw new Error("Record date must be now or in the future.");
  if (config.votingStartTimestamp < config.recordDateTimestamp) throw new Error("Voting start must be on or after the record date.");
  if (config.votingEndTimestamp <= config.votingStartTimestamp) throw new Error("Voting end timestamp must be after voting start timestamp.");
  if (!Array.isArray(config.proposals) || config.proposals.length === 0) throw new Error("At least one proposal is required.");
  if (!Array.isArray(config.shareholderRegister) || config.shareholderRegister.length === 0) throw new Error("At least one scheduled wallet is required.");

  for (const [index, proposal] of config.proposals.entries()) {
    if (!proposal.question || !String(proposal.question).trim()) throw new Error(`Proposal ${index + 1} question is required.`);
    if (!Array.isArray(proposal.options) || proposal.options.length < 2) throw new Error(`Proposal ${index + 1} requires at least two options.`);
  }

  return config;
}

function writeJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(data, null, 2) + "\n");
}

function normalizePrivateKey(value) {
  const trimmed = String(value || "").trim();
  if (!trimmed) return null;
  return trimmed.startsWith("0x") ? trimmed : `0x${trimmed}`;
}

async function getDeploySigner() {
  const network = await ethers.provider.getNetwork();
  const privateKey = normalizePrivateKey(process.env.DEPLOYER_PRIVATE_KEY);
  if (Number(network.chainId) === 31337 || !privateKey) {
    const [signer] = await ethers.getSigners();
    return signer;
  }
  return new ethers.Wallet(privateKey, ethers.provider);
}

function contractUrl(address) {
  const profile = getNetworkProfile();
  return profile.blockExplorerUrl ? `${profile.blockExplorerUrl.replace(/\/$/, "")}/address/${address}#code` : null;
}

async function waitReceipt(contract) {
  const deploymentTx = contract.deploymentTransaction();
  return deploymentTx ? deploymentTx.wait() : null;
}

async function waitTx(label, tx) {
  const receipt = await tx.wait();
  if (!receipt || receipt.status === 0) throw new Error(`${label} failed on-chain.`);
  return receipt;
}

async function verifyContract(label, address, constructorArguments) {
  const network = await ethers.provider.getNetwork();
  const apiKey = process.env.POLYGONSCAN_API_KEY || process.env.ETHERSCAN_API_KEY;
  if (Number(network.chainId) === 31337 || !apiKey || process.env.AUTO_VERIFY_CONTRACTS === "false") {
    return { label, address, status: apiKey ? "skipped-local" : "skipped-no-api-key", url: contractUrl(address) };
  }

  try {
    await hre.run("verify:verify", { address, constructorArguments });
    return { label, address, status: "verified", url: contractUrl(address) };
  } catch (error) {
    const message = error.message || String(error);
    if (/already verified/i.test(message)) return { label, address, status: "already-verified", url: contractUrl(address) };
    return { label, address, status: "failed", error: message, url: contractUrl(address) };
  }
}

async function main() {
  const deployer = await getDeploySigner();
  const deployerAddress = await deployer.getAddress();
  const nonceManager = createNonceManager(ethers, deployer);
  const startingNonce = await nonceManager.refresh();
  const event = parseEventConfig();

  console.log(`Deploying event ${event.eventCode} from ${deployerAddress}`);
  console.log(`Starting deployment nonce ${startingNonce}`);

  const AccessList = await ethers.getContractFactory("AccessList", deployer);
  const accessList = await nonceManager.submit("AccessList deployment", (nonce) =>
    AccessList.deploy(deployerAddress, { gasLimit: 4_500_000, nonce })
  );
  await accessList.waitForDeployment();
  const accessReceipt = await waitReceipt(accessList);
  const accessListAddress = await accessList.getAddress();

  const wallets = event.shareholderRegister.map((row) => row.wallet);
  const shares = event.shareholderRegister.map((row) => ethers.parseEther(String(row.shares)));
  const labels = event.shareholderRegister.map((row) => row.label);
  const beneficialOwners = event.shareholderRegister.map((row) => row.beneficialOwner);
  const custodians = event.shareholderRegister.map((row) => row.custodian);
  await waitTx("AccessList setShareholders", await nonceManager.submit("AccessList setShareholders", (nonce) =>
    accessList.setShareholders(wallets, shares, labels, beneficialOwners, custodians, { gasLimit: 5_500_000, nonce })
  ));

  const Token = await ethers.getContractFactory("CompanyToken", deployer);
  const token = await nonceManager.submit("CompanyToken deployment", (nonce) =>
    Token.deploy(event.tokenName, event.tokenSymbol, accessListAddress, deployerAddress, { gasLimit: 5_500_000, nonce })
  );
  await token.waitForDeployment();
  const tokenReceipt = await waitReceipt(token);
  const tokenAddress = await token.getAddress();

  const mintReceipt = await waitTx("CompanyToken massMintEntitlements", await nonceManager.submit("CompanyToken massMintEntitlements", (nonce) =>
    token.massMintEntitlements({ gasLimit: 5_500_000, nonce })
  ));

  const Voting = await ethers.getContractFactory("ProxyVoting", deployer);
  const voting = await nonceManager.submit("ProxyVoting deployment", (nonce) =>
    Voting.deploy(
      accessListAddress,
      tokenAddress,
      event.issuerName,
      event.eventTitle,
      event.eventCode,
      event.votingStartTimestamp,
      event.votingEndTimestamp,
      event.quorumBps,
      deployerAddress,
      { gasLimit: 9_000_000, nonce }
    )
  );
  await voting.waitForDeployment();
  const votingReceipt = await waitReceipt(voting);
  const votingAddress = await voting.getAddress();

  for (const [index, proposal] of event.proposals.entries()) {
    await waitTx(`ProxyVoting addProposal ${index + 1}`, await nonceManager.submit(`ProxyVoting addProposal ${index + 1}`, (nonce) =>
      voting.addProposal(proposal.question, proposal.options, { gasLimit: 3_000_000, nonce })
    ));
  }

  const network = await ethers.provider.getNetwork();
  const eventId = `${safeIdPart(event.eventCode)}-${votingAddress.slice(2, 10).toLowerCase()}`;

  const verification = {
    accessList: await verifyContract("AccessList", accessListAddress, [deployerAddress]),
    token: await verifyContract("CompanyToken", tokenAddress, [event.tokenName, event.tokenSymbol, accessListAddress, deployerAddress]),
    voting: await verifyContract("ProxyVoting", votingAddress, [
      accessListAddress,
      tokenAddress,
      event.issuerName,
      event.eventTitle,
      event.eventCode,
      event.votingStartTimestamp,
      event.votingEndTimestamp,
      event.quorumBps,
      deployerAddress
    ])
  };

  const deployment = {
    id: eventId,
    deployed: true,
    deployedAt: new Date().toISOString(),
    deployer: deployerAddress,
    network: { ...getNetworkProfile(), chainId: Number(network.chainId) },
    contracts: {
      accessList: accessListAddress,
      zynToken: tokenAddress,
      voting: votingAddress
    },
    blocks: {
      accessListDeployed: accessReceipt?.blockNumber || null,
      tokenDeployed: tokenReceipt?.blockNumber || null,
      tokenMinted: mintReceipt?.blockNumber || null,
      votingDeployed: votingReceipt?.blockNumber || null
    },
    event,
    verification
  };

  const root = path.resolve(__dirname, "..");
  writeJson(path.join(root, "relayer", "deployment.json"), deployment);
  writeJson(path.join(root, "frontend", "src", "contracts", "proxyDeployment.json"), deployment);
  writeJson(path.join(root, "exports", "deployment.json"), deployment);

  console.log("Deployment complete");
  console.log(JSON.stringify(deployment, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
