'use strict';

const assert = require('node:assert/strict');
const test = require('node:test');
const { syncPublishAlert } = require('./publish-alert');

test('syncPublishAlert creates issue on first failure, comments on repeat, and closes on recovery', () => {
  const calls = [];
  let openIssues = [];
  let labelExists = false;

  const gh = (args) => {
    calls.push(args);
    const endpoint = args.find((item) => item.startsWith('repos/')) || '';
    const methodIdx = args.indexOf('--method');
    const method = methodIdx >= 0 ? args[methodIdx + 1] : 'GET';

    if (endpoint.includes('/labels/') && method === 'GET') {
      if (!labelExists) {
        const err = new Error('HTTP 404');
        err.stderr = 'gh: Not Found (HTTP 404)';
        throw err;
      }
      return JSON.stringify({ name: 'publish-failure' });
    }
    if (endpoint.endsWith('/labels') && method === 'POST') {
      labelExists = true;
      return JSON.stringify({ name: 'publish-failure' });
    }
    if (endpoint.includes('/issues?') && method === 'GET') {
      return JSON.stringify(openIssues);
    }
    if (endpoint.endsWith('/issues') && method === 'POST') {
      const created = { number: 42, state: 'open' };
      openIssues = [created];
      return JSON.stringify(created);
    }
    if (endpoint.endsWith('/comments') && method === 'POST') {
      return JSON.stringify({ id: 99 });
    }
    if (/\/issues\/\d+$/.test(endpoint) && method === 'PATCH') {
      openIssues = [];
      return JSON.stringify({ number: 42, state: 'closed' });
    }
    throw new Error(`Unexpected gh call: ${args.join(' ')}`);
  };

  assert.deepEqual(syncPublishAlert({ outcome: 'skipped' }, { gh }), { action: 'noop', reason: 'skipped' });
  assert.deepEqual(syncPublishAlert({ outcome: 'success', repo: 'minliny/minliny.github.io' }, { gh }), {
    action: 'noop',
    reason: 'no-open-alerts',
  });

  const first = syncPublishAlert({
    outcome: 'failure',
    repo: 'minliny/minliny.github.io',
    commit: 'abc123',
    event: 'schedule',
    summary: 'build=failure, publish=skipped',
    'run-url': 'https://github.com/minliny/minliny.github.io/actions/runs/1',
  }, { gh });
  assert.deepEqual(first, { action: 'created', issueNumber: 42 });

  const second = syncPublishAlert({
    outcome: 'failure',
    repo: 'minliny/minliny.github.io',
    commit: 'abc123',
    event: 'schedule',
    summary: 'build=failure, publish=skipped',
    'run-url': 'https://github.com/minliny/minliny.github.io/actions/runs/2',
  }, { gh });
  assert.deepEqual(second, { action: 'commented', issueNumber: 42 });

  const recovered = syncPublishAlert({
    outcome: 'success',
    repo: 'minliny/minliny.github.io',
    commit: 'def456',
    'run-url': 'https://github.com/minliny/minliny.github.io/actions/runs/3',
  }, { gh });
  assert.deepEqual(recovered, { action: 'closed', closedIssues: [42] });
  assert.equal(openIssues.length, 0);
});
