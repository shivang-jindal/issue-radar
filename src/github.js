// Minimal GitHub REST client. Everything is injected: fetchFn, budget.
// No global fetch is ever called by this module directly.

import { spawnSync } from 'node:child_process';

export class ApiError extends Error {
  constructor(message, { status = 0, url = '', cause, rateLimited = false } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.url = url;
    this.rateLimited = rateLimited;
    this.isApiError = true;
    if (cause) this.cause = cause;
  }
}

export class BudgetExhausted extends Error {
  constructor(budget) {
    super(`API budget of ${budget} calls exhausted — stopping gracefully with partial results`);
    this.name = 'BudgetExhausted';
    this.budget = budget;
    this.isBudget = true;
  }
}

const USER_AGENT = 'issue-radar/0.2.0';

// REST list endpoints return at most this many items per page.
export const PAGE_SIZE = 100;

function headerOf(res, name) {
  const headers = res?.headers;
  if (!headers || typeof headers.get !== 'function') return null;
  const value = headers.get(name);
  return value === undefined || value === null || value === '' ? null : String(value);
}

// 429 is always a rate limit. 403 is one only when GitHub says so
// (remaining: 0 or a retry-after) — otherwise it is a permissions error, and
// treating it as a rate limit would wrongly stop the whole scan.
function rateLimitOf(res, status) {
  const resetAt = headerOf(res, 'x-ratelimit-reset');
  const retryAfter = headerOf(res, 'retry-after');
  if (status === 429) return { limited: true, resetAt, retryAfter };
  if (status !== 403) return { limited: false, resetAt: null, retryAfter: null };
  const remaining = headerOf(res, 'x-ratelimit-remaining');
  const limited = (remaining !== null && Number(remaining) === 0) || retryAfter !== null;
  return { limited, resetAt, retryAfter };
}

function rateLimitMessage(status, path, { resetAt, retryAfter }) {
  let msg = `rate limited (HTTP ${status}) on ${path}`;
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) {
    msg += `; retry after ${retryAfter}s`;
  } else if (resetAt !== null && Number.isFinite(Number(resetAt))) {
    msg += `; resets at ${new Date(Number(resetAt) * 1000).toISOString()}`;
  }
  return msg;
}

export function createClient({
  fetchFn,
  baseUrl = 'https://api.github.com',
  token = null,
  budget = 60,
} = {}) {
  if (typeof fetchFn !== 'function') {
    throw new TypeError('createClient requires an injected fetchFn');
  }
  let calls = 0;
  const root = String(baseUrl).replace(/\/+$/, '');

  async function request(path) {
    if (calls >= budget) throw new BudgetExhausted(budget);
    calls += 1;
    const url = path.startsWith('http') ? path : `${root}${path}`;
    const headers = {
      accept: 'application/vnd.github+json',
      'x-github-api-version': '2022-11-28',
      'user-agent': USER_AGENT,
    };
    if (token) headers.authorization = `Bearer ${token}`;
    let res;
    try {
      res = await fetchFn(url, { headers });
    } catch (err) {
      throw new ApiError(`network error requesting ${path}: ${err.message}`, { url, cause: err });
    }
    if (!res || !res.ok) {
      const status = res ? res.status : 0;
      const rl = rateLimitOf(res, status);
      throw new ApiError(
        rl.limited ? rateLimitMessage(status, path, rl) : `HTTP ${status} on ${path}`,
        { status, url, rateLimited: rl.limited },
      );
    }
    try {
      return await res.json();
    } catch (err) {
      throw new ApiError(`invalid JSON from ${path}`, { status: res.status, url, cause: err });
    }
  }

  // Follow REST page pagination until a short page. Every page is a budgeted
  // request; running out mid-way throws BudgetExhausted instead of silently
  // returning a truncated list (budget exhaustion is reported, never hidden).
  async function requestPages(path) {
    const items = [];
    for (let page = 1; ; page++) {
      const sep = path.includes('?') ? '&' : '?';
      const batch = await request(`${path}${sep}per_page=${PAGE_SIZE}&page=${page}`);
      if (!Array.isArray(batch)) {
        throw new ApiError(`expected a list from ${path} (page ${page})`, { url: path });
      }
      for (const item of batch) items.push(item);
      if (batch.length < PAGE_SIZE) return items;
    }
  }

  return {
    get calls() {
      return calls;
    },
    get budget() {
      return budget;
    },
    get remaining() {
      return Math.max(0, budget - calls);
    },
    request,
    getRepo(owner, repo) {
      return request(`/repos/${owner}/${repo}`);
    },
    listIssues(owner, repo, labels) {
      const q = new URLSearchParams({ state: 'open' });
      if (labels && labels.length) q.set('labels', labels.join(','));
      return requestPages(`/repos/${owner}/${repo}/issues?${q}`);
    },
    getTimeline(owner, repo, number) {
      return requestPages(`/repos/${owner}/${repo}/issues/${number}/timeline`);
    },
  };
}

function defaultRunGh() {
  const res = spawnSync('gh', ['auth', 'token'], {
    encoding: 'utf8',
    timeout: 3000,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  if (res && res.status === 0 && res.stdout && res.stdout.trim()) {
    return res.stdout.trim();
  }
  return null;
}

// Token order: GITHUB_TOKEN / GH_TOKEN env → `gh auth token` → anonymous (warn).
export function resolveToken({ env = process.env, runGh = defaultRunGh, warn = () => {} } = {}) {
  const fromEnv = env.GITHUB_TOKEN || env.GH_TOKEN;
  if (fromEnv && String(fromEnv).trim()) {
    return { token: String(fromEnv).trim(), source: 'env' };
  }
  try {
    const fromGh = runGh();
    if (fromGh && String(fromGh).trim()) {
      return { token: String(fromGh).trim(), source: 'gh' };
    }
  } catch {
    // gh missing or not logged in — fall through to anonymous.
  }
  warn(
    'warning: no GitHub token found (set GITHUB_TOKEN or run `gh auth token`); ' +
      'scanning anonymously with a 60 requests/hour limit',
  );
  return { token: null, source: 'anonymous' };
}
