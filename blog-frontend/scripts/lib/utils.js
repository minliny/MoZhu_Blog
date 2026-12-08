'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT_DIR = path.resolve(__dirname, '..', '..');
const CONFIG_PATH = path.join(ROOT_DIR, 'site.config.json');

/** Read and parse a UTF-8 JSON file. */
function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

/** Load site.config.json from the given path (defaults to project config or SITE_CONFIG_PATH). */
function loadSiteConfig(configPath) {
  const target = configPath
    || (process.env.SITE_CONFIG_PATH ? path.resolve(ROOT_DIR, process.env.SITE_CONFIG_PATH) : CONFIG_PATH);
  return readJson(target);
}

/**
 * Resolve canonical production deployment metadata from site.config.json
 * with safe defaults so template forks only need to edit one place.
 */
function resolveProductionConfig(config = loadSiteConfig()) {
  const production = config?.production || {};
  const fallbackSiteUrl = normalizeSiteUrl(config?.site?.publicUrl || 'https://blog.minliny.com', { allowEmpty: false });
  return {
    repository: String(production.repository || 'minliny/minliny.github.io').trim(),
    siteUrl: normalizeSiteUrl(production.siteUrl || fallbackSiteUrl, { allowEmpty: false }),
    githubEntryUrl: normalizeSiteUrl(production.githubEntryUrl || 'https://minliny.github.io', { allowEmpty: false }),
  };
}

/** Compute lowercase hex SHA-256 digest of a Buffer or string. */
function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

/** Escape HTML special characters including quotes. */
function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escape XML special characters. */
function escapeXml(value) {
  return escapeHtml(value).replace(/&#39;/g, '&apos;');
}

/** Decode common named and numeric HTML entities. */
function decodeHtmlEntities(value) {
  const named = {
    amp: '&',
    lt: '<',
    gt: '>',
    quot: '"',
    apos: '\'',
    nbsp: ' ',
  };
  return String(value ?? '').replace(/&(#(?:x[0-9a-f]+|\d+)|[a-z]+);/gi, (match, entity) => {
    if (entity[0] !== '#') {
      return named[entity.toLowerCase()] ?? match;
    }
    const isHex = entity[1]?.toLowerCase() === 'x';
    const codePoint = Number.parseInt(entity.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    if (!Number.isSafeInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return '';
    try {
      return String.fromCodePoint(codePoint);
    } catch (_error) {
      return '';
    }
  });
}

/** Normalize an HTTP(S) site URL without trailing slashes. */
function normalizeSiteUrl(value, options = {}) {
  const text = String(value || '').trim().replace(/\/+$/, '');
  if (!text) {
    if (options.allowEmpty) return '';
    throw new Error('SITE_URL must not be empty');
  }
  const parsed = new URL(text);
  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new Error(`SITE_URL must use http or https: ${value}`);
  }
  return parsed.toString().replace(/\/+$/, '');
}

/** Build an absolute URL from a normalized base siteUrl and route. */
function absoluteUrl(siteUrl, route = '') {
  if (!siteUrl) return '';
  return `${siteUrl}/${String(route).replace(/^\/+/, '')}`;
}

/** Paginate through a Notion-style cursor API until has_more is false. */
async function listAllResults(fetchPage) {
  let cursor;
  const results = [];
  do {
    const response = await fetchPage(cursor);
    results.push(...response.results);
    cursor = response.has_more ? response.next_cursor : undefined;
  } while (cursor);
  return results;
}

/** Run an async worker across items with bounded concurrency while preserving item order. */
async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.from(items || []);
  if (list.length === 0) return [];
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (cursor < list.length) {
      const index = cursor;
      cursor += 1;
      results[index] = await worker(list[index], index);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

module.exports = {
  ROOT_DIR,
  CONFIG_PATH,
  readJson,
  loadSiteConfig,
  resolveProductionConfig,
  sha256,
  escapeHtml,
  escapeXml,
  decodeHtmlEntities,
  normalizeSiteUrl,
  absoluteUrl,
  listAllResults,
  mapWithConcurrency,
};
