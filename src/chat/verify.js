'use strict';

/**
 * Prove that a request really came from Google Chat.
 *
 * This endpoint is the one part of the dashboard that has to be reachable from
 * outside the VPN, so nothing is trusted. Chat signs every delivery with a
 * bearer JWT (RS256) issued by chat@system.gserviceaccount.com whose audience
 * is the Chat app's own project number. We check the signature against
 * Google's published X.509 certificates, then the issuer, audience and
 * validity window. Node's crypto does the work - no JWT dependency.
 *
 * A request that fails any check is rejected with 401 and never reaches the
 * command engine.
 */

const crypto = require('crypto');
const actuator = require('../actuator');
const logger = require('../logger');

const CERT_URL =
  'https://www.googleapis.com/service_accounts/v1/metadata/x509/chat@system.gserviceaccount.com';
const ISSUER = 'chat@system.gserviceaccount.com';
const CERT_TTL_MS = 6 * 3600e3;
const CLOCK_SKEW_SEC = 60;

let certs = null;
let certsFetchedAt = 0;

async function loadCerts(force = false) {
  if (!force && certs && Date.now() - certsFetchedAt < CERT_TTL_MS) return certs;
  const doc = await actuator.fetchJson(CERT_URL, { timeoutMs: 5000, retries: 1 });
  if (!doc || typeof doc !== 'object') throw new Error('Google returned no signing certificates');
  certs = doc;
  certsFetchedAt = Date.now();
  logger.debug(`Loaded ${Object.keys(doc).length} Google Chat signing certificate(s)`);
  return certs;
}

function fromBase64Url(segment) {
  return Buffer.from(String(segment).replace(/-/g, '+').replace(/_/g, '/'), 'base64');
}

function decodeJson(segment) {
  return JSON.parse(fromBase64Url(segment).toString('utf8'));
}

function publicKeyFor(certPem) {
  return new crypto.X509Certificate(certPem).publicKey;
}

/**
 * @param {string} authorizationHeader  the raw Authorization header
 * @param {string} audience            the Chat app's project number
 * @returns {Promise<{ok: boolean, error?: string, claims?: object}>}
 */
async function verifyRequest(authorizationHeader, audience) {
  if (!audience) return { ok: false, error: 'CHAT_PROJECT_NUMBER is not configured' };

  const header = String(authorizationHeader || '');
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match) return { ok: false, error: 'Missing bearer token' };

  const parts = match[1].split('.');
  if (parts.length !== 3) return { ok: false, error: 'Malformed JWT' };
  const [headerB64, payloadB64, signatureB64] = parts;

  let jwtHeader;
  let claims;
  try {
    jwtHeader = decodeJson(headerB64);
    claims = decodeJson(payloadB64);
  } catch {
    return { ok: false, error: 'Unreadable JWT' };
  }

  if (jwtHeader.alg !== 'RS256') return { ok: false, error: `Unexpected alg ${jwtHeader.alg}` };
  if (!jwtHeader.kid) return { ok: false, error: 'JWT has no key id' };

  let keys;
  try {
    keys = await loadCerts();
    // An unknown kid usually means Google rotated keys - refetch once.
    if (!keys[jwtHeader.kid]) keys = await loadCerts(true);
  } catch (err) {
    return { ok: false, error: `Could not load Google certificates: ${err.message}` };
  }
  const certPem = keys[jwtHeader.kid];
  if (!certPem) return { ok: false, error: `Unknown signing key ${jwtHeader.kid}` };

  let signatureValid = false;
  try {
    signatureValid = crypto
      .createVerify('RSA-SHA256')
      .update(`${headerB64}.${payloadB64}`)
      .verify(publicKeyFor(certPem), fromBase64Url(signatureB64));
  } catch (err) {
    return { ok: false, error: `Signature check failed: ${err.message}` };
  }
  if (!signatureValid) return { ok: false, error: 'Bad signature' };

  if (claims.iss !== ISSUER) return { ok: false, error: `Unexpected issuer ${claims.iss}` };
  if (String(claims.aud) !== String(audience)) {
    return { ok: false, error: 'Token audience is not this Chat app' };
  }

  const now = Math.floor(Date.now() / 1000);
  if (typeof claims.exp !== 'number' || claims.exp + CLOCK_SKEW_SEC < now) {
    return { ok: false, error: 'Token expired' };
  }
  if (typeof claims.iat === 'number' && claims.iat - CLOCK_SKEW_SEC > now) {
    return { ok: false, error: 'Token issued in the future' };
  }

  return { ok: true, claims };
}

module.exports = { verifyRequest };
