// Teamwork Graph (TWG) client for Forge backend functions.
//
// Adapted from the pattern proven live in Oct 2026 (dev.to: "Codegeist 2026 tutorial:
// build a Rovo agent on the Atlassian Teamwork Graph API in Forge"):
// - Every operation needs a name shaped `[company]_[operation]` (company >= 3 chars,
//   operation >= 4). Without it the API answers HTTP 200 with a DataFetchingException.
// - Raw cypherQuery is refused for apps. Use curated queries (typed root fields).
// - Curated connections return at most 25 rows per page. Page with `after`.
// - A rate-limited call can come back with zero rows. Treat "empty plus errors" as
//   "could not read", never as "nothing there", and retry transient errors.
// - @forge/api exposes requestTeamworkGraph on asUser() only. asUser() answers with
//   what the person chatting can see. There is no supported asApp() path.
import api from "@forge/api";

const OP_PREFIX = "triage_";

export const PAGE_SIZE = 25;

const TRANSIENT = /RATE_LIMIT|THROTTL|429|502|503|504/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const userAri = (accountId) => `ari:cloud:identity::user/${accountId}`;
export const workItemAri = (cloudId, issueId) => `ari:cloud:jira:${cloudId}:issue/${issueId}`;

// One GraphQL call as the user, with up to 3 retries on transient errors.
// Answers { ok, data, error, ms } and never throws.
export async function twg(opName, query, variables) {
  const operationName = `${OP_PREFIX}${opName}`;
  const text = query.replace("query OP", `query ${operationName}`);
  const t0 = Date.now();
  for (let attempt = 0; ; attempt++) {
    let status = 0;
    let json = null;
    try {
      const res = await api.asUser().requestTeamworkGraph(text, variables, operationName);
      status = res.status;
      json = await res.json().catch(() => null);
    } catch (e) {
      json = { errors: [{ message: String(e?.message || e) }] };
    }
    const errors = Array.isArray(json?.errors) ? json.errors : [];
    const firstError = errors[0]
      ? `${errors[0].extensions?.classification || errors[0].extensions?.errorType || "error"}: ${String(errors[0].message).slice(0, 160)}`
      : status >= 400
        ? `http-${status}`
        : null;
    if (!firstError && json?.data) return { ok: true, data: json.data, ms: Date.now() - t0 };
    if (attempt < 3 && TRANSIENT.test(`${firstError} ${status}`)) {
      await sleep(Math.min(1200, 200 * 2 ** attempt) + Math.floor(Math.random() * 250));
      continue;
    }
    return { ok: false, error: firstError || "no-data", data: json?.data || null, ms: Date.now() - t0 };
  }
}

// Reads a curated connection page by page. `field` is the root field name in the query.
// Answers { ok, nodes, complete, error }. complete=false means we stopped early
// (maxPages) or a page failed.
export async function twgAll(opName, query, variables, field, maxPages = 4) {
  const nodes = [];
  let after = null;
  for (let page = 0; page < maxPages; page++) {
    const r = await twg(opName, query, { ...variables, first: PAGE_SIZE, after });
    if (!r.ok) return { ok: nodes.length > 0, nodes, complete: false, error: r.error };
    const conn = r.data?.[field];
    if (!conn || !Array.isArray(conn.edges)) return { ok: false, nodes, complete: false, error: "no-connection" };
    for (const e of conn.edges) if (e?.node) nodes.push(e.node);
    // Keep paging while the API says there is more, even when a page came back short.
    if (!conn.pageInfo?.hasNextPage || !conn.pageInfo?.endCursor) return { ok: true, nodes, complete: true };
    after = conn.pageInfo.endCursor;
  }
  return { ok: true, nodes, complete: false, error: "stopped-after-max-pages" };
}

export const Q = {
  workItemComments: `query OP($id: ID!, $since: String!, $first: Int, $after: String) {
    jiraWorkItemComments(id: $id, since: $since, first: $first, after: $after) {
      edges { node { ... on JiraWorkItemComment { createdAt author { name ... on AtlassianUser { accountId } } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  workItemGoals: `query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemGoals(id: $id, first: $first, after: $after) {
      edges { node { ... on AtlassianGoal { name url } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  // ExternalPullRequest fields verified against the TWG object-type reference
  // (title, url, displayId are scalars; status is an object, so it is not
  // selected here — confirm the exact status subfields in GraphiQL on the
  // live site before adding it).
  workItemPullRequests: `query OP($id: ID!, $first: Int, $after: String) {
    jiraWorkItemLinkedExternalPullRequests(id: $id, first: $first, after: $after) {
      edges { node { ... on ExternalPullRequest { title url displayId createdAt author { name } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  assignedWork: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserAssignedJiraWorkItems(userId: $userId, first: $first, after: $after) {
      edges { node { ... on JiraWorkItem { key summary webUrl status { name } } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
  userTeams: `query OP($userId: ID!, $first: Int, $after: String) {
    atlassianUserInTeams(userId: $userId, first: $first, after: $after) {
      edges { node { ... on AtlassianTeam { id displayName } } }
      pageInfo { hasNextPage endCursor }
    }
  }`,
};
