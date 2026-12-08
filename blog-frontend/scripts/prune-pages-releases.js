#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { resolveProductionConfig } = require('./lib/utils');

const {
  repository: DEFAULT_REPOSITORY,
  siteUrl: DEFAULT_SITE_URL,
  githubEntryUrl: DEFAULT_GITHUB_ENTRY_URL,
} = resolveProductionConfig();

const SITE_RELEASE_TAG = /^site-\d+-\d+$/;
const ANY_VALID_RELEASE_TAG = /^site-(?:\d+-\d+|baseline-20260930-\d+)$/;
const DAY_MS = 86_400_000;

function ghDefault(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 120_000,
  });
}

function parsePositiveInt(value, fallback, name) {
  if (value === undefined || value === null || value === '') return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return parsed;
}

function parseArgs(argv) {
  const options = { apply: false, pinnedTags: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--apply') {
      options.apply = true;
      continue;
    }
    if (!arg.startsWith('--') || argv[i + 1] === undefined) {
      throw new Error(`Invalid option: ${arg}`);
    }
    const key = arg.slice(2);
    const value = argv[++i];
    if (key === 'pin') {
      options.pinnedTags.push(...String(value).split(',').map((item) => item.trim()).filter(Boolean));
    } else {
      options[key] = value;
    }
  }
  return options;
}

function releaseTimestampMs(release) {
  const raw = release?.published_at || release?.created_at || '';
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    throw new Error(`Invalid release timestamp for ${release?.tag_name || '<unknown>'}: ${raw}`);
  }
  return ms;
}

/**
 * Compute deterministic retention vs deletion plan for site Releases.
 * Protects baseline tags, current live release, previous stable release,
 * `[pin]` / explicitly pinned releases, releases within `minAgeDays`,
 * and the newest `keepRecent` site releases.
 */
function planReleasePruning({
  releases,
  currentReleaseTag,
  nowMs = Date.now(),
  minAgeDays = 30,
  keepRecent = 20,
  pinnedTags = [],
}) {
  if (!currentReleaseTag || !ANY_VALID_RELEASE_TAG.test(currentReleaseTag)) {
    throw new Error(`A verified currentReleaseTag is required before pruning (received: ${currentReleaseTag || 'empty'})`);
  }

  const retentionDays = parsePositiveInt(minAgeDays, 30, 'minAgeDays');
  const recentCount = parsePositiveInt(keepRecent, 20, 'keepRecent');
  const cutoffMs = nowMs - retentionDays * DAY_MS;
  const explicitPinned = new Set(pinnedTags);

  const validReleases = (releases || []).filter((release) => release && !release.draft && release.tag_name);
  const siteReleases = validReleases
    .filter((release) => SITE_RELEASE_TAG.test(release.tag_name))
    .map((release) => ({
      tag: release.tag_name,
      name: String(release.name || ''),
      body: String(release.body || ''),
      id: Number(release.id || 0),
      createdAt: release.published_at || release.created_at,
      timestampMs: releaseTimestampMs(release),
    }))
    .sort((left, right) => (right.timestampMs - left.timestampMs) || (right.id - left.id) || right.tag.localeCompare(left.tag));

  const protectedOther = validReleases
    .filter((release) => !SITE_RELEASE_TAG.test(release.tag_name))
    .map((release) => ({ tag: release.tag_name, reasons: ['non-site-or-baseline'] }));

  const currentIndex = siteReleases.findIndex((item) => item.tag === currentReleaseTag);
  const previousStableTag = currentIndex >= 0 ? (siteReleases[currentIndex + 1]?.tag || null) : null;
  const recentKeepSet = new Set(siteReleases.slice(0, recentCount).map((item) => item.tag));

  const kept = [];
  const toDelete = [];

  for (const item of siteReleases) {
    const reasons = [];
    if (item.tag === currentReleaseTag) reasons.push('current');
    if (previousStableTag && item.tag === previousStableTag) reasons.push('previous-stable');
    if (explicitPinned.has(item.tag) || /\[pin\]/i.test(`${item.name}\n${item.body}`)) {
      reasons.push('pinned');
    }
    if (item.timestampMs > cutoffMs) reasons.push('within-retention-window');
    if (recentKeepSet.has(item.tag)) reasons.push('recent-keep-set');

    if (reasons.length > 0) {
      kept.push({ tag: item.tag, createdAt: item.createdAt, reasons });
    } else {
      toDelete.push({ tag: item.tag, createdAt: item.createdAt });
    }
  }

  toDelete.reverse(); // Delete oldest releases first.

  return {
    currentReleaseTag,
    previousStableTag,
    minAgeDays: retentionDays,
    keepRecent: recentCount,
    totalSiteReleases: siteReleases.length,
    protectedOther,
    kept,
    toDelete,
  };
}

async function fetchCurrentReleaseTag(smokeBaseUrl, fetchImpl = globalThis.fetch) {
  if (![DEFAULT_SITE_URL, DEFAULT_GITHUB_ENTRY_URL].includes(smokeBaseUrl)) {
    throw new Error(`Unexpected BLOG_SMOKE_BASE_URL: ${smokeBaseUrl || 'missing'}`);
  }
  const response = await fetchImpl(`${smokeBaseUrl}/content-manifest.json?prune=${Date.now()}`, {
    signal: AbortSignal.timeout(15_000),
    redirect: 'error',
    cache: 'no-store',
  });
  if (!response.ok) {
    throw new Error(`Failed to read live content-manifest.json: HTTP ${response.status}`);
  }
  const manifest = await response.json();
  if (manifest.sourceRepository !== DEFAULT_REPOSITORY || !ANY_VALID_RELEASE_TAG.test(manifest.releaseTag || '')) {
    throw new Error('Live content-manifest.json does not carry a valid releaseTag');
  }
  return manifest.releaseTag;
}

function listAllReleases(repo, readGh) {
  const raw = readGh(['api', '--paginate', '--slurp', `repos/${repo}/releases?per_page=100`]);
  const pages = JSON.parse(raw);
  return Array.isArray(pages) ? pages.flat() : [];
}

function assertSafeApplyContext(repo, readGh) {
  if (process.env.BLOG_PUBLISH_PAUSED !== 'false') {
    throw new Error('Release pruning --apply requires BLOG_PUBLISH_PAUSED=false');
  }
  for (const status of ['queued', 'in_progress', 'waiting', 'pending', 'requested']) {
    const runs = JSON.parse(readGh([
      'api',
      `repos/${repo}/actions/workflows/deploy-blog.yml/runs?status=${status}&per_page=1`,
    ]));
    if (runs.total_count !== 0) {
      throw new Error(`Cannot prune releases while deploy-blog.yml has ${status} runs`);
    }
  }
}

async function runPrune(options, services = {}) {
  const repo = options.repo || DEFAULT_REPOSITORY;
  const smokeBaseUrl = options['smoke-base-url'] || process.env.BLOG_SMOKE_BASE_URL;
  const readGh = services.gh || ghDefault;
  const fetchImpl = services.fetch || globalThis.fetch;

  const currentReleaseTag = options['current-tag'] || await fetchCurrentReleaseTag(smokeBaseUrl, fetchImpl);
  const releases = listAllReleases(repo, readGh);
  const plan = planReleasePruning({
    releases,
    currentReleaseTag,
    nowMs: options.nowMs,
    minAgeDays: options['min-age-days'],
    keepRecent: options['keep-recent'],
    pinnedTags: options.pinnedTags,
  });

  const deleted = [];
  if (options.apply && plan.toDelete.length > 0) {
    assertSafeApplyContext(repo, readGh);
    for (const item of plan.toDelete) {
      readGh(['release', 'delete', item.tag, '--repo', repo, '--yes', '--cleanup-tag']);
      deleted.push(item.tag);
    }
  }

  return {
    mode: options.apply ? 'apply' : 'dry-run',
    repository: repo,
    ...plan,
    deleted,
  };
}

async function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const result = await runPrune(options);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [
      `### Release Pruning (${result.mode})`,
      `- Current live release: \`${result.currentReleaseTag}\``,
      `- Previous stable release: \`${result.previousStableTag || 'none'}\``,
      `- Total \`site-*\` releases: ${result.totalSiteReleases}`,
      `- Kept: ${result.kept.length}, Planned to delete: ${result.toDelete.length}, Deleted: ${result.deleted.length}`,
    ];
    if (result.toDelete.length > 0) {
      lines.push(`- Targets: ${result.toDelete.map((item) => `\`${item.tag}\``).join(', ')}`);
    }
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${lines.join('\n')}\n`);
  }
  console.log(JSON.stringify(result, null, 2));
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[prune-releases] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  SITE_RELEASE_TAG,
  ANY_VALID_RELEASE_TAG,
  planReleasePruning,
  runPrune,
  parseArgs,
};
