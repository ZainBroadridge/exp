// File: frontend/src/services/api.js
// Browser API client for the role-protected relayer.

const BASE_URL = import.meta.env.VITE_RELAYER_URL || "http://localhost:4000";
const ROLE_KEY_PREFIX = "br_proxy_role_v45_";

function withEvent(path, eventId) {
  if (!eventId) return path;
  const join = path.includes("?") ? "&" : "?";
  return `${path}${join}eventId=${encodeURIComponent(eventId)}`;
}

async function request(path, options = {}) {
  const response = await fetch(`${BASE_URL}${path}`, {
    ...options,
    headers: {
      "Content-Type": "application/json",
      ...(options.headers || {})
    }
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || payload.message || `Request failed: ${response.status}`);
  return payload;
}

export function roleToken(role) {
  return window.sessionStorage.getItem(`${ROLE_KEY_PREFIX}${role}`);
}

export function clearRoleToken(role) {
  window.sessionStorage.removeItem(`${ROLE_KEY_PREFIX}${role}`);
}

function roleHeaders(role) {
  const token = roleToken(role);
  if (!token) throw new Error("Access denied. Unlock this workspace again.");
  return { "x-role-token": token };
}

export async function loginRole(role, password) {
  const response = await request("/api/auth/login", {
    method: "POST",
    body: JSON.stringify({ role, password })
  });
  window.sessionStorage.setItem(`${ROLE_KEY_PREFIX}${role}`, response.token);
  return response;
}

export const getConfig = (eventId) => request(withEvent("/api/config", eventId));
export const getWalletEvents = (address) => request(`/api/wallet-events/${address}`);
export const getEligibility = (address, eventId) => request(withEvent(`/api/eligibility/${address}`, eventId));
export const getResults = (eventId) => request(withEvent("/api/results", eventId));

export const deployContracts = (role, payload) =>
  request("/api/admin/deploy", {
    method: "POST",
    headers: roleHeaders(role),
    body: JSON.stringify(payload)
  });

export const importRegister = (role, csvText, eventId) =>
  request(withEvent("/api/transfer-agent/import-register", eventId), {
    method: "POST",
    headers: roleHeaders(role),
    body: JSON.stringify({ csvText, eventId })
  });

export const getRegister = (role, eventId) =>
  request(withEvent("/api/transfer-agent/register", eventId), {
    headers: roleHeaders(role)
  });

export const finalizeRecordDate = (role, eventId) =>
  request(withEvent("/api/admin/finalize-record-date", eventId), {
    method: "POST",
    headers: roleHeaders(role),
    body: JSON.stringify({ eventId })
  });

export const createSnapshot = finalizeRecordDate;

export const endVotingNow = (role, eventId) =>
  request(withEvent("/api/admin/end-now", eventId), {
    method: "POST",
    headers: roleHeaders(role),
    body: JSON.stringify({ eventId })
  });

export const buildBallot = (voter, choices, eventId) =>
  request(withEvent("/api/build-ballot", eventId), {
    method: "POST",
    body: JSON.stringify({ voter, choices, eventId })
  });

export const relayVote = (voter, choices, message, signature, eventId) =>
  request(withEvent("/api/relay-vote", eventId), {
    method: "POST",
    body: JSON.stringify({ voter, choices, message, signature, eventId })
  });

export const buildDelegation = (delegator, delegatee, eventId) =>
  request(withEvent("/api/build-delegation", eventId), {
    method: "POST",
    body: JSON.stringify({ delegator, delegatee, eventId })
  });

export const relayDelegation = (delegator, delegatee, message, signature, eventId) =>
  request(withEvent("/api/relay-delegation", eventId), {
    method: "POST",
    body: JSON.stringify({ delegator, delegatee, message, signature, eventId })
  });

export const getAudit = (role, eventId) =>
  request(withEvent("/api/inspector/audit", eventId), {
    headers: roleHeaders(role)
  });

export const getParticipation = (role, eventId) =>
  request(withEvent("/api/solicitor/participation", eventId), {
    headers: roleHeaders(role)
  });

export const exportState = (role, eventId) =>
  request(withEvent("/api/export-state", eventId), {
    headers: roleHeaders(role)
  });
