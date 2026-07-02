// File: scripts/deployRegistry.js
// One-time deployment for the on-chain deployment registry used by the hosted relayer.

const fs = require("fs");
const path = require("path");
const hre = require("hardhat");
const { ethers } = hre;
const { getNetworkProfile } = require("../shared/networkConfig");
const { createNonceManager } = require("./nonceManager");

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

async function main() {
  const deployer = await getDeploySigner();
  const deployerAddress = await deployer.getAddress();
  const nonceManager = createNonceManager(ethers, deployer);
  const startingNonce = await nonceManager.refresh();
  const network = await ethers.provider.getNetwork();

  console.log(`Deploying registry from ${deployerAddress}`);
  console.log(`Starting deployment nonce ${startingNonce}`);

  const Registry = await ethers.getContractFactory("DeploymentRegistry", deployer);
  const registry = await nonceManager.submit("DeploymentRegistry deployment", (nonce) =>
    Registry.deploy(deployerAddress, { nonce })
  );
  await registry.waitForDeployment();

  const address = await registry.getAddress();
  const payload = {
    network: { ...getNetworkProfile(), chainId: Number(network.chainId) },
    deployedAt: new Date().toISOString(),
    deployer: deployerAddress,
    deploymentRegistry: address
  };

  const root = path.resolve(__dirname, "..");
  writeJson(path.join(root, "deployments", "polygonAmoy.registry.json"), payload);

  console.log("Deployment registry deployed");
  console.log(JSON.stringify(payload, null, 2));
  console.log(`DEPLOYMENT_REGISTRY_ADDRESS=${address}`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
