#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const { resolveProductionConfig } = require('./lib/utils');

const ALERT_LABEL = 'publish-failure';
const ALERT_TITLE = '[Blog] 自动发布失败';
const { repository: DEFAULT_REPOSITORY } = resolveProductionConfig();

function ghDefault(args) {
  return execFileSync('gh', args, {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 60_000,
  });
}

function parseArgs(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!flag || !flag.startsWith('--') || value === undefined) {
      throw new Error('Expected --key value arguments');
    }
    options[flag.slice(2)] = value;
  }
  return options;
}

function ensureLabel(repo, readGh) {
  try {
    readGh(['api', `repos/${repo}/labels/${ALERT_LABEL}`]);
    return;
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || '');
    if (!/404|not found/i.test(stderr)) {
      throw error;
    }
  }
  try {
    readGh([
      'api',
      '--method', 'POST',
      `repos/${repo}/labels`,
      '-f', `name=${ALERT_LABEL}`,
      '-f', 'color=d93f0b',
      '-f', 'description=Automated blog publish failure alert',
    ]);
  } catch (error) {
    const stderr = String(error?.stderr || error?.message || '');
    if (!/already_exists|422/i.test(stderr)) {
      throw error;
    }
  }
}

function listOpenAlertIssues(repo, readGh) {
  const raw = readGh([
    'api',
    `repos/${repo}/issues?state=open&labels=${encodeURIComponent(ALERT_LABEL)}&per_page=100`,
  ]);
  const items = JSON.parse(raw);
  return Array.isArray(items) ? items.filter((item) => !item.pull_request) : [];
}

function buildFailureBody(options) {
  const lines = [
    '自动发布工作流执行失败，当前线上站点未更新（或需要人工确认状态）。',
    '',
    `- 触发事件：\`${options.event || 'unknown'}\``,
    `- 源码 Commit：\`${options.commit || 'unknown'}\``,
    `- 工作流运行：${options['run-url'] || options.runUrl || 'N/A'}`,
  ];
  if (options.summary) {
    lines.push(`- 失败说明：${options.summary}`);
  }
  lines.push('', '排查并修复后重新触发一次发布，成功后本 Issue 会自动关闭。');
  return lines.join('\n');
}

function buildRecoveryComment(options) {
  const lines = [
    '自动发布已恢复正常，本告警自动关闭。',
    '',
    `- 恢复 Commit：\`${options.commit || 'unknown'}\``,
    `- 工作流运行：${options['run-url'] || options.runUrl || 'N/A'}`,
  ];
  return lines.join('\n');
}

/**
 * Create/update a single tracking issue on publish failure and close open
 * tracking issues automatically when a subsequent publish/check succeeds.
 */
function syncPublishAlert(options, services = {}) {
  const outcome = String(options.outcome || '').trim().toLowerCase();
  if (!['failure', 'success', 'skipped'].includes(outcome)) {
    throw new Error(`Invalid alert outcome: ${options.outcome}`);
  }
  if (outcome === 'skipped') {
    return { action: 'noop', reason: 'skipped' };
  }

  const repo = options.repo || DEFAULT_REPOSITORY;
  const readGh = services.gh || ghDefault;

  if (outcome === 'failure') {
    ensureLabel(repo, readGh);
    const openIssues = listOpenAlertIssues(repo, readGh);
    const body = buildFailureBody(options);
    if (openIssues.length === 0) {
      const created = JSON.parse(readGh([
        'api',
        '--method', 'POST',
        `repos/${repo}/issues`,
        '-f', `title=${ALERT_TITLE}`,
        '-f', `body=${body}`,
        '-f', `labels[]=${ALERT_LABEL}`,
      ]));
      return { action: 'created', issueNumber: created.number };
    }
    const target = openIssues[0];
    readGh([
      'api',
      '--method', 'POST',
      `repos/${repo}/issues/${target.number}/comments`,
      '-f', `body=${body}`,
    ]);
    return { action: 'commented', issueNumber: target.number };
  }

  const openIssues = listOpenAlertIssues(repo, readGh);
  if (openIssues.length === 0) {
    return { action: 'noop', reason: 'no-open-alerts' };
  }
  const comment = buildRecoveryComment(options);
  const closedIssues = [];
  for (const issue of openIssues) {
    readGh([
      'api',
      '--method', 'POST',
      `repos/${repo}/issues/${issue.number}/comments`,
      '-f', `body=${comment}`,
    ]);
    readGh([
      'api',
      '--method', 'PATCH',
      `repos/${repo}/issues/${issue.number}`,
      '-f', 'state=closed',
    ]);
    closedIssues.push(issue.number);
  }
  return { action: 'closed', closedIssues };
}

function main(argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  const result = syncPublishAlert(options);
  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `Publish alert: ${JSON.stringify(result)}\n`);
  }
  console.log(JSON.stringify(result));
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[publish-alert] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  ALERT_LABEL,
  ALERT_TITLE,
  syncPublishAlert,
  parseArgs,
};
