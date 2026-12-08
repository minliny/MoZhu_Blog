'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { planReleasePruning } = require('./prune-pages-releases');

function makeRelease(tag, daysAgo, extra = {}) {
  const createdAt = new Date(Date.UTC(2026, 11, 8) - daysAgo * 86_400_000).toISOString();
  return {
    id: extra.id || daysAgo + 1,
    tag_name: tag,
    name: extra.name || tag,
    body: extra.body || '',
    draft: Boolean(extra.draft),
    created_at: createdAt,
    published_at: createdAt,
  };
}

test('planReleasePruning enforces all five protection rules and baseline preservation', () => {
  const nowMs = Date.UTC(2026, 11, 8);
  const releases = [
    makeRelease('site-baseline-20260930-1', 120),
    makeRelease('site-100-1', 1),
    makeRelease('site-99-1', 5),
  ];

  // Add 18 more recent releases (total 20 site-* within keepRecent=20)
  for (let i = 98; i >= 81; i -= 1) {
    releases.push(makeRelease(`site-${i}-1`, 10 + (99 - i)));
  }

  // Add 3 older releases (> 30 days and outside recent 20)
  releases.push(makeRelease('site-50-1', 45, { body: 'Important [pin] snapshot' }));
  releases.push(makeRelease('site-40-1', 60));
  releases.push(makeRelease('site-30-1', 90));

  const plan = planReleasePruning({
    releases,
    currentReleaseTag: 'site-100-1',
    nowMs,
    minAgeDays: 30,
    keepRecent: 20,
    pinnedTags: [],
  });

  assert.equal(plan.previousStableTag, 'site-99-1');
  assert.deepEqual(plan.protectedOther.map((item) => item.tag), ['site-baseline-20260930-1']);
  assert.deepEqual(plan.toDelete.map((item) => item.tag), ['site-30-1', 'site-40-1']);

  const currentEntry = plan.kept.find((item) => item.tag === 'site-100-1');
  assert.ok(currentEntry.reasons.includes('current'));
  const prevEntry = plan.kept.find((item) => item.tag === 'site-99-1');
  assert.ok(prevEntry.reasons.includes('previous-stable'));
  const pinnedEntry = plan.kept.find((item) => item.tag === 'site-50-1');
  assert.deepEqual(pinnedEntry.reasons, ['pinned']);
});

test('planReleasePruning protects previous release even when older than 30 days and outside recent 20', () => {
  const nowMs = Date.UTC(2026, 11, 8);
  const releases = [
    makeRelease('site-200-1', 40),
    makeRelease('site-199-1', 50),
    makeRelease('site-198-1', 60),
  ];

  const plan = planReleasePruning({
    releases,
    currentReleaseTag: 'site-200-1',
    nowMs,
    minAgeDays: 30,
    keepRecent: 1,
  });

  assert.equal(plan.previousStableTag, 'site-199-1');
  assert.deepEqual(plan.toDelete.map((item) => item.tag), ['site-198-1']);
});

test('planReleasePruning requires a valid currentReleaseTag', () => {
  assert.throws(
    () => planReleasePruning({ releases: [], currentReleaseTag: '' }),
    /verified currentReleaseTag is required/
  );
  assert.throws(
    () => planReleasePruning({ releases: [], currentReleaseTag: 'latest' }),
    /verified currentReleaseTag is required/
  );
});
