/**
 * Cloudflare Worker: Notion Automation Webhook -> GitHub repository_dispatch
 *
 * Environment variables / Secrets required on the Worker:
 *   - WEBHOOK_SECRET: Random shared secret sent by Notion via `X-Webhook-Secret`
 *   - GITHUB_TOKEN: Fine-grained GitHub PAT with `Contents: Read and write` on target repo only
 *   - GITHUB_REPOSITORY: Target repository, e.g. "minliny/minliny.github.io"
 *   - DISPATCH_EVENT_TYPE: Optional, defaults to "notion_publish"
 */

function constantTimeEqual(left, right) {
  const encoder = new TextEncoder();
  const a = encoder.encode(String(left || ''));
  const b = encoder.encode(String(right || ''));
  if (a.length !== b.length || a.length === 0) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

function jsonResponse(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export default {
  async fetch(request, env) {
    if (request.method !== 'POST') {
      return jsonResponse({ ok: false, error: 'Method Not Allowed' }, 405);
    }

    const expectedSecret = String(env.WEBHOOK_SECRET || '').trim();
    const providedSecret = request.headers.get('x-webhook-secret') || '';
    if (!expectedSecret || !constantTimeEqual(providedSecret, expectedSecret)) {
      return jsonResponse({ ok: false, error: 'Unauthorized' }, 401);
    }

    const repo = String(env.GITHUB_REPOSITORY || '').trim();
    const token = String(env.GITHUB_TOKEN || '').trim();
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || !token) {
      return jsonResponse({ ok: false, error: 'Worker misconfigured' }, 500);
    }

    const eventType = String(env.DISPATCH_EVENT_TYPE || 'notion_publish').trim();
    const response = await fetch(`https://api.github.com/repos/${repo}/dispatches`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/vnd.github+json',
        'content-type': 'application/json',
        'user-agent': 'mozhu-notion-webhook-worker/1.0',
        'x-github-api-version': '2022-11-28',
      },
      body: JSON.stringify({
        event_type: eventType,
        client_payload: { source: 'notion_automation', triggered_at: new Date().toISOString() },
      }),
    });

    if (response.status === 204) {
      return jsonResponse({ ok: true, dispatched: eventType, repository: repo }, 202);
    }

    const detail = await response.text();
    return jsonResponse(
      { ok: false, error: `GitHub dispatch returned ${response.status}`, detail },
      502
    );
  },
};
