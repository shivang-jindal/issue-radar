import { test } from 'node:test';
import assert from 'node:assert/strict';

import { ApiError, BudgetExhausted, createClient, resolveToken } from '../src/github.js';

function okResponse(body) {
  return { ok: true, status: 200, headers: { get: () => null }, json: async () => body };
}

test('client requests the three endpoints through the injected fetchFn', async () => {
  const seen = [];
  const fetchFn = async (url, init) => {
    seen.push({ url, init });
    if (url.includes('/issues')) return okResponse([]); // list endpoints page
    return okResponse({ path: url });
  };
  const api = createClient({ fetchFn, baseUrl: 'https://api.example.test', token: 'tkn', budget: 10 });

  await api.getRepo('o', 'r');
  await api.listIssues('o', 'r', ['good first issue', 'help wanted']);
  await api.getTimeline('o', 'r', 7);

  assert.equal(seen.length, 3);
  assert.equal(seen[0].url, 'https://api.example.test/repos/o/r');
  assert.match(seen[1].url, /\/repos\/o\/r\/issues\?/);
  assert.match(seen[1].url, /labels=good\+first\+issue%2Chelp\+wanted/);
  assert.match(seen[1].url, /per_page=100&page=1/);
  assert.match(seen[2].url, /\/repos\/o\/r\/issues\/7\/timeline\?per_page=100&page=1/);
  assert.equal(seen[0].init.headers.authorization, 'Bearer tkn');
  assert.equal(seen[0].init.headers.accept, 'application/vnd.github+json');
  assert.equal(api.calls, 3);
  assert.equal(api.remaining, 7);
});

test('no Authorization header when token is null (anonymous)', async () => {
  let init;
  const api = createClient({
    fetchFn: async (url, i) => {
      init = i;
      return okResponse({});
    },
  });
  await api.getRepo('o', 'r');
  assert.equal(init.headers.authorization, undefined);
});

test('budget stops gracefully with BudgetExhausted and never over-fetches', async () => {
  let calls = 0;
  const api = createClient({
    fetchFn: async () => {
      calls += 1;
      return okResponse({});
    },
    budget: 3,
  });
  await api.getRepo('o', 'r');
  await api.getRepo('o', 'r');
  await api.getRepo('o', 'r');
  await assert.rejects(() => api.getRepo('o', 'r'), (err) => {
    assert.ok(err instanceof BudgetExhausted);
    assert.match(err.message, /budget of 3/);
    return true;
  });
  assert.equal(calls, 3);
  assert.equal(api.calls, 3);
  assert.equal(api.remaining, 0);
});

test('non-2xx responses become ApiError with status', async () => {
  const headers = (map) => ({ get: (name) => map[name.toLowerCase()] ?? null });
  const limited = createClient({
    fetchFn: async () => ({
      ok: false,
      status: 403,
      headers: headers({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1760000000' }),
      json: async () => ({}),
    }),
  });
  await assert.rejects(() => limited.getRepo('o', 'r'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.status, 403);
    assert.equal(err.rateLimited, true);
    assert.match(err.message, /rate limited/);
    assert.match(err.message, /resets at 2025-10-09T\d\d:\d\d:\d\d\.000Z/);
    return true;
  });
  // the failed call still consumed budget
  assert.equal(limited.calls, 1);

  // A plain 403 is a permissions error, not a rate limit: it must not stop a scan.
  const forbidden = createClient({
    fetchFn: async () => ({ ok: false, status: 403, headers: headers({}), json: async () => ({}) }),
  });
  await assert.rejects(() => forbidden.getRepo('o', 'r'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.equal(err.rateLimited, false);
    assert.match(err.message, /HTTP 403/);
    return true;
  });
});

test('429 and retry-after are always classified as rate limits', async () => {
  const api = createClient({
    fetchFn: async () => ({
      ok: false,
      status: 429,
      headers: { get: (n) => (n.toLowerCase() === 'retry-after' ? '30' : null) },
      json: async () => ({}),
    }),
  });
  await assert.rejects(() => api.getRepo('o', 'r'), (err) => {
    assert.equal(err.rateLimited, true);
    assert.match(err.message, /retry after 30s/);
    return true;
  });
});

test('list endpoints follow pages until a short page', async () => {
  const urls = [];
  const fetchFn = async (url) => {
    urls.push(url);
    const page = Number(new URL(url).searchParams.get('page'));
    if (page === 1) {
      return okResponse(Array.from({ length: 100 }, (_, i) => ({ id: i, number: i + 1 })));
    }
    return okResponse([{ id: 100, number: 101 }]);
  };
  const api = createClient({ fetchFn, budget: 5 });
  const issues = await api.listIssues('o', 'r');
  assert.equal(issues.length, 101, 'both pages are aggregated');
  assert.equal(urls.length, 2);
  assert.match(urls[0], /page=1/);
  assert.match(urls[1], /page=2/);
});

test('timeline pagination aggregates every page', async () => {
  let calls = 0;
  const api = createClient({
    fetchFn: async () => {
      calls += 1;
      return okResponse(calls === 1 ? Array.from({ length: 100 }, (_, i) => ({ event: 'commented', i })) : []);
    },
    budget: 5,
  });
  const events = await api.getTimeline('o', 'r', 7);
  assert.equal(events.length, 100);
  assert.equal(calls, 2, 'a full page is followed by one more request');
});

test('budget exhaustion mid-pagination is honest (BudgetExhausted, not a truncated list)', async () => {
  const api = createClient({
    fetchFn: async () => okResponse(Array.from({ length: 100 }, (_, i) => ({ id: i }))),
    budget: 1,
  });
  await assert.rejects(() => api.listIssues('o', 'r'), (err) => err instanceof BudgetExhausted);
  assert.equal(api.calls, 1);
});

test('a non-list response for a list endpoint is an ApiError', async () => {
  const api = createClient({ fetchFn: async () => okResponse({ message: 'nope' }) });
  await assert.rejects(() => api.listIssues('o', 'r'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.match(err.message, /expected a list/);
    return true;
  });
});

test('network failures and bad JSON become ApiError', async () => {
  const thrower = createClient({
    fetchFn: async () => {
      throw new Error('ECONNRESET');
    },
  });
  await assert.rejects(() => thrower.getRepo('o', 'r'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.match(err.message, /network error/);
    return true;
  });

  const badJson = createClient({
    fetchFn: async () => ({
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => {
        throw new SyntaxError('bad');
      },
    }),
  });
  await assert.rejects(() => badJson.getRepo('o', 'r'), (err) => {
    assert.ok(err instanceof ApiError);
    assert.match(err.message, /invalid JSON/);
    return true;
  });
});

test('resolveToken prefers env over gh', () => {
  const warnings = [];
  const { token, source } = resolveToken({
    env: { GITHUB_TOKEN: 'from-env' },
    runGh: () => 'from-gh',
    warn: (m) => warnings.push(m),
  });
  assert.equal(token, 'from-env');
  assert.equal(source, 'env');
  assert.equal(warnings.length, 0);
});

test('resolveToken falls back to `gh auth token`', () => {
  const { token, source } = resolveToken({
    env: {},
    runGh: () => 'gh-token\n',
    warn: () => {
      throw new Error('should not warn');
    },
  });
  assert.equal(token, 'gh-token');
  assert.equal(source, 'gh');
});

test('resolveToken degrades to anonymous with a warning', () => {
  const warnings = [];
  const { token, source } = resolveToken({
    env: {},
    runGh: () => {
      throw new Error('gh not installed');
    },
    warn: (m) => warnings.push(m),
  });
  assert.equal(token, null);
  assert.equal(source, 'anonymous');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /anonymous/);
  assert.match(warnings[0], /60 requests\/hour/);
});
