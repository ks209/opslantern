'use strict';

/**
 * Pure hostname / naming helpers. No requires, no side effects - config.js
 * and the test suite both import this, and the tests must not touch
 * services.json or SQLite.
 */

const net = require('net');

/** Turn a display name into a stable URL-safe identifier ("Wallet Service" -> "wallet-service"). */
function slugify(name) {
  return String(name)
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Suffixes that need three labels to reach the registrable domain
 * ("foo.co.in" -> "example.co.in", not "co.in"). Not the full public suffix
 * list - just the ones worth carrying for a zero-dependency build.
 */
const MULTI_PART_SUFFIXES = new Set([
  'co.in', 'net.in', 'org.in', 'gen.in', 'firm.in', 'ind.in', 'gov.in', 'ac.in',
  'co.uk', 'org.uk', 'gov.uk', 'ac.uk', 'me.uk',
  'com.au', 'net.au', 'org.au', 'com.br', 'com.cn', 'com.hk', 'com.my',
  'com.sg', 'co.nz', 'co.jp', 'co.za', 'com.tr',
]);

/** "pay.example.com" -> "example.com"; null for IPs and bare hostnames. */
function registrableDomain(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, '').toLowerCase();
  if (net.isIP(host)) return null;
  const labels = host.split('.').filter(Boolean);
  if (labels.length < 2) return null;
  const lastTwo = labels.slice(-2).join('.');
  if (MULTI_PART_SUFFIXES.has(lastTwo)) {
    return labels.length >= 3 ? labels.slice(-3).join('.') : null;
  }
  return lastTwo;
}

/**
 * Default group for a service that has no "group" in services.json: the
 * subdomain label nearest the registrable domain, which is how ingress /
 * gateway families are usually named:
 *   https://mainapi.example.com/x            -> "mainapi"
 *   https://mainapi.logistics.example.com/y  -> "logistics"
 *   https://example.com/z                    -> "example.com"
 *   http://10.0.0.5:8080                     -> "10.0.0.5"
 */
function groupFromUrl(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return 'other';
  }
  const domain = registrableDomain(host);
  if (!domain) return host.replace(/^\[|\]$/g, '') || 'other';
  if (host === domain) return domain;
  const sub = host.slice(0, -(domain.length + 1)).split('.');
  return sub[sub.length - 1] || domain;
}

module.exports = { slugify, registrableDomain, groupFromUrl, MULTI_PART_SUFFIXES };
