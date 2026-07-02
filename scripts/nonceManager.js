// File: scripts/nonceManager.js
// Nonce-safe deployment helper for flaky/load-balanced testnet RPC providers.
// It seeds from latest + pending, sets every nonce explicitly, and can recover
// when eth_sendRawTransaction reports the real next nonce in a nonce-too-low error.

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatError(error) {
  return String(error?.shortMessage || error?.reason || error?.error?.message || error?.message || error)
    .replace(/^execution reverted: /i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function extractSuggestedNonce(message) {
  const patterns = [
    /next nonce\s+(\d+)/i,
    /account has nonce of:\s*(\d+)/i,
    /account has nonce\s+(\d+)/i,
    /current nonce(?: is|:)?\s*(\d+)/i,
    /expected nonce(?: to be)?(?: at least)?\s*(\d+)/i,
    /nonce too low.*?tx nonce\s+(\d+).*?next nonce\s+(\d+)/i
  ];

  for (const pattern of patterns) {
    const match = String(message || "").match(pattern);
    if (match) {
      const value = Number(match[2] || match[1]);
      if (Number.isInteger(value) && value >= 0) return value;
    }
  }
  return null;
}

function isRetryableNonceError(message) {
  return /nonce too low|nonce has already been used|already known|replacement transaction underpriced|replacement fee too low|could not replace existing tx|transaction underpriced/i.test(
    String(message || "")
  );
}

function envNonceOverride() {
  const raw = process.env.DEPLOYER_START_NONCE || process.env.START_NONCE;
  if (raw === undefined || raw === null || String(raw).trim() === "") return null;
  const value = Number(String(raw).trim());
  if (!Number.isSafeInteger(value) || value < 0) throw new Error("DEPLOYER_START_NONCE must be a non-negative integer when set.");
  return value;
}

function createNonceManager(ethers, signer, options = {}) {
  const provider = signer.provider || ethers.provider;
  const maxRetries = Number(options.maxRetries || 5);
  const retryDelayMs = Number(options.retryDelayMs || 900);
  let nextNonce = null;
  let signerAddress = null;

  async function getSignerAddress() {
    if (!signerAddress) signerAddress = signer.address || (await signer.getAddress());
    return signerAddress;
  }

  async function chainNonce(blockTag = "pending") {
    const address = await getSignerAddress();
    try {
      return Number(await provider.getTransactionCount(address, blockTag));
    } catch (_error) {
      return 0;
    }
  }

  async function refresh() {
    const [pending, latest] = await Promise.all([chainNonce("pending"), chainNonce("latest")]);
    nextNonce = Math.max(pending, latest, envNonceOverride() ?? 0, nextNonce ?? 0);
    return nextNonce;
  }

  async function submit(label, sendWithNonce) {
    if (nextNonce === null) await refresh();

    let lastError = null;
    for (let attempt = 1; attempt <= maxRetries; attempt += 1) {
      const nonce = nextNonce;
      nextNonce += 1;

      try {
        return await sendWithNonce(nonce);
      } catch (error) {
        const message = formatError(error);
        lastError = error;
        if (!isRetryableNonceError(message) || attempt === maxRetries) throw error;

        const suggestedNonce = extractSuggestedNonce(message);
        const refreshedNonce = await refresh().catch(() => null);
        nextNonce = Math.max(
          nextNonce,
          Number.isInteger(suggestedNonce) ? suggestedNonce : 0,
          Number.isInteger(refreshedNonce) ? refreshedNonce : 0,
          nonce + 1
        );
        console.warn(`[nonce] ${label} failed with '${message}'. Retrying with nonce ${nextNonce}.`);
        await sleep(retryDelayMs);
      }
    }

    throw lastError || new Error(`${label} failed after nonce retries.`);
  }

  return {
    refresh,
    submit,
    get currentNonce() {
      return nextNonce;
    }
  };
}

module.exports = { createNonceManager, formatError };
