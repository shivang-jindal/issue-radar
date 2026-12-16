// Fixture fetch: turns a recorded API fixture (test/fixtures/*.json) into a
// fake fetchFn so scans can run fully offline. Never touches the network.

export function fixtureResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => null },
    json: async () => body,
  };
}

export function buildFixtureFetch(fixture) {
  const repos = fixture?.repos ?? {};
  // Replay REST pagination: the client asks per_page=100&page=n, so slice
  // recorded lists exactly like the API would. Missing params mean page 1.
  function paginate(list, u) {
    const rawPer = u.searchParams.get('per_page');
    const rawPage = u.searchParams.get('page');
    const perPage = rawPer === null ? 100 : Number(rawPer);
    const page = rawPage === null ? 1 : Number(rawPage);
    if (!Number.isInteger(perPage) || perPage <= 0 || !Number.isInteger(page) || page < 1) {
      return list;
    }
    const start = (page - 1) * perPage;
    return list.slice(start, start + perPage);
  }
  return async function fixtureFetch(url) {
    const u = new URL(url);
    const parts = u.pathname.replace(/^\//, '').split('/').filter(Boolean);
    // /repos/{o}/{r}
    if (parts[0] === 'repos' && parts.length === 3) {
      const meta = repos[parts[1] + '/' + parts[2]]?.meta;
      return meta
        ? fixtureResponse(200, meta)
        : fixtureResponse(404, { message: 'Not Found' });
    }
    // /repos/{o}/{r}/issues  (API returns issues AND PRs; filter by labels=)
    if (parts[0] === 'repos' && parts.length === 4 && parts[3] === 'issues') {
      const entry = repos[parts[1] + '/' + parts[2]];
      if (!entry) return fixtureResponse(404, { message: 'Not Found' });
      const wanted = (u.searchParams.get('labels') ?? '')
        .split(',')
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean);
      const list = (entry.issues ?? []).filter(
        (issue) =>
          !wanted.length ||
          (issue.labels ?? []).some((l) =>
            wanted.includes(String(typeof l === 'string' ? l : l?.name).toLowerCase()),
          ),
      );
      return fixtureResponse(200, paginate(list, u));
    }
    // /repos/{o}/{r}/issues/{n}/timeline
    if (parts[0] === 'repos' && parts.length === 6 && parts[3] === 'issues' && parts[5] === 'timeline') {
      const entry = repos[parts[1] + '/' + parts[2]];
      const events = entry?.timelines?.[parts[4]];
      if (!entry) return fixtureResponse(404, { message: 'Not Found' });
      return fixtureResponse(200, paginate(events ?? [], u));
    }
    return fixtureResponse(404, { message: `fixture has no route for ${u.pathname}` });
  };
}
