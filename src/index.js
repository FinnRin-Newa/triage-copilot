// Triage Copilot — Rovo actions + auto-triage trigger.
//
// Actions run as the user chatting (api.asUser): Teamwork Graph answers with
// what that person can see, and the triage comment is posted as them.
// The jira:issueCreated trigger runs as the app (api.asApp) and uses Jira REST
// only — there is no supported asApp() path for requestTeamworkGraph — so the
// trigger path reuses the same deterministic triage logic over REST data.
import api, { route } from "@forge/api";
import { twgAll, Q, userAri, workItemAri } from "./twg.js";
import {
  TRIAGE_MARKER,
  extractKeywords,
  detectArea,
  scorePriority,
  rankSimilar,
  suggestAssignee,
  buildTriageComment,
} from "./triage.js";

const log = (event, data) => console.log(JSON.stringify({ triage: event, ...data }));

const askerOf = (payload) => payload?.context?.accountId || null;
const issueKeyOf = (payload) =>
  String(payload?.issueKey || payload?.context?.jira?.issueKey || "").trim().toUpperCase();

// ---- Jira / Confluence REST helpers (asUser) ----

function adfToText(node) {
  if (!node) return "";
  if (typeof node === "string") return node;
  if (Array.isArray(node)) return node.map(adfToText).join(" ");
  if (node.type === "text") return node.text || "";
  if (node.content) return node.content.map(adfToText).join(" ");
  return "";
}

async function getIssue(key) {
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${key}?fields=summary,description,assignee,reporter,status,issuetype,project,updated`
  );
  if (res.status === 404) return { error: `${key} does not exist or you cannot see it.` };
  if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
  const j = await res.json();
  return {
    issue: {
      key: j.key,
      id: j.id,
      summary: j.fields.summary,
      descriptionText: adfToText(j.fields.description),
      assignee: j.fields.assignee
        ? { accountId: j.fields.assignee.accountId, displayName: j.fields.assignee.displayName }
        : null,
      reporter: j.fields.reporter?.displayName || null,
      status: j.fields.status?.name || null,
      issueType: j.fields.issuetype?.name || null,
      projectKey: j.fields.project?.key || null,
      updated: j.fields.updated,
      webUrl: `https://${j.self.split("/")[2]}/browse/${j.key}`,
    },
  };
}

async function searchSimilarIssues(issue, keywords) {
  // JQL text search over summary/description/comments, same project, newest first.
  const terms = keywords.slice(0, 5).join(" ");
  if (!terms) return { issues: [], notes: ["No keywords to search similar issues with."] };
  const jql = `project = ${issue.projectKey} AND text ~ "${terms.replace(/"/g, "")}" AND key != ${issue.key} ORDER BY updated DESC`;
  const res = await api.asUser().requestJira(
    route`/rest/api/3/search/jql?jql=${jql}&fields=summary,status,assignee,updated&maxResults=20`
  );
  if (!res.ok) return { issues: [], notes: [`Similar-issue search failed (${res.status}).`] };
  const j = await res.json();
  return {
    issues: (j.issues || []).map((i) => ({
      key: i.key,
      summary: i.fields.summary,
      status: i.fields.status?.name,
      assignee: i.fields.assignee
        ? { accountId: i.fields.assignee.accountId, displayName: i.fields.assignee.displayName }
        : null,
      updated: i.fields.updated,
      webUrl: `https://${i.self.split("/")[2]}/browse/${i.key}`,
    })),
    notes: [],
  };
}

async function linkedDocs(issue, keywords) {
  const docs = [];
  const notes = [];
  // 1. Remote links on the issue (often Confluence pages linked by the reporter).
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issue.key}/remotelink`);
    if (res.ok) {
      for (const l of await res.json()) {
        if (l.object?.url) docs.push({ title: l.object.title || l.object.url, url: l.object.url });
      }
    } else notes.push(`Remote links could not be read (${res.status}).`);
  } catch (e) {
    notes.push(`Remote links could not be read (${e.message}).`);
  }
  // 2. Confluence CQL text search for pages matching the issue keywords.
  try {
    const terms = keywords.slice(0, 5).join(" ");
    if (terms) {
      const cql = `text ~ "${terms.replace(/"/g, "")}"`;
      const res = await api.asUser().requestConfluence(
        route`/wiki/rest/api/content/search?cql=${cql}&limit=5`
      );
      if (res.ok) {
        const j = await res.json();
        const base = res.url ? new URL(res.url).origin : "";
        for (const r of j.results || []) {
          docs.push({ title: r.title, url: `${base}${r._links?.webui || ""}` });
        }
      } else notes.push(`Confluence search failed (${res.status}).`);
    }
  } catch (e) {
    notes.push(`Confluence search failed (${e.message}).`);
  }
  // De-dupe by URL, keep the first 5.
  const seen = new Set();
  return { docs: docs.filter((d) => d.url && !seen.has(d.url) && seen.add(d.url)).slice(0, 5), notes };
}

// ---- Teamwork Graph context (asUser) ----

async function graphContext(issue, cloudId, notes) {
  const ari = workItemAri(cloudId, issue.id);
  const [comments, prs, goals] = await Promise.all([
    twgAll("workItemComments", Q.workItemComments, { id: ari, since: "P90D" }, "jiraWorkItemComments"),
    twgAll("workItemPullRequests", Q.workItemPullRequests, { id: ari }, "jiraWorkItemLinkedExternalPullRequests"),
    twgAll("workItemGoals", Q.workItemGoals, { id: ari }, "jiraWorkItemGoals"),
  ]);
  if (!comments.ok) notes.push(`Recent comments could not be read: ${comments.error}`);
  if (!prs.ok) notes.push(`Linked pull requests could not be read: ${prs.error}`);
  if (!goals.ok) notes.push(`Linked goals could not be read: ${goals.error}`);
  const byAuthor = new Map();
  for (const c of comments.nodes) {
    const name = c.author?.name || "unknown";
    const row = byAuthor.get(name) || { name, accountId: c.author?.accountId || null, comments: 0, lastAt: null };
    row.comments += 1;
    if (!row.lastAt || c.createdAt > row.lastAt) row.lastAt = c.createdAt;
    byAuthor.set(name, row);
  }
  return {
    commenters: [...byAuthor.values()].sort((a, b) => b.comments - a.comments),
    pullRequests: prs.nodes.map((p) => ({ title: p.title, displayId: p.displayId, url: p.url, author: p.author?.name || null })),
    goals: goals.nodes.map((g) => ({ name: g.name, url: g.url })),
    complete: comments.complete && prs.complete && goals.complete,
  };
}

// ---- Triage assembly (shared by the agent action and the trigger) ----

async function assembleTriage(issue, cloudId, useGraph) {
  const notes = [];
  const keywords = extractKeywords(`${issue.summary} ${issue.descriptionText}`);
  const [similarRes, docsRes] = await Promise.all([
    searchSimilarIssues(issue, keywords),
    linkedDocs(issue, keywords),
  ]);
  notes.push(...similarRes.notes, ...docsRes.notes);
  const similar = rankSimilar(keywords, similarRes.issues).slice(0, 10);
  let graph = { commenters: [], pullRequests: [], goals: [], complete: true };
  if (useGraph && cloudId) {
    graph = await graphContext(issue, cloudId, notes);
  } else if (useGraph) {
    notes.push("No cloudId in context, so Teamwork Graph lookups were skipped.");
  }
  const area = detectArea(issue.summary, issue.descriptionText);
  const priority = scorePriority(issue, similar, { linkedPrCount: graph.pullRequests.length });
  const assignee = suggestAssignee(similar, graph.commenters);
  return {
    issue: { key: issue.key, summary: issue.summary, status: issue.status, issueType: issue.issueType, webUrl: issue.webUrl },
    area,
    priority,
    assignee,
    similar,
    docs: docsRes.docs,
    pullRequests: graph.pullRequests,
    goals: graph.goals,
    notes: [...new Set(notes)],
  };
}

// Convert the Markdown triage comment to Jira ADF (plain paragraphs; the
// suggested assignee becomes a real @mention when we know their accountId).
function triageToAdf(triage, commentText) {
  const paragraphs = [];
  for (const line of commentText.split("\n")) {
    if (!line.trim()) continue;
    if (line.startsWith("**Suggested assignee:**") && triage.assignee?.accountId) {
      paragraphs.push({
        type: "paragraph",
        content: [
          { type: "text", text: "Suggested assignee: " },
          { type: "mention", attrs: { id: triage.assignee.accountId, text: `@${triage.assignee.displayName}`, accessLevel: "" } },
          { type: "text", text: ` — ${triage.assignee.reason}` },
        ],
      });
    } else {
      paragraphs.push({ type: "paragraph", content: [{ type: "text", text: line.replace(/\*\*/g, "") }] });
    }
  }
  return { type: "doc", version: 1, content: paragraphs };
}

async function postTriageComment(issueKey, triage, asApp = false) {
  const client = asApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ body: triageToAdf(triage, buildTriageComment(triage)) }),
  });
  return res;
}

async function alreadyTriaged(issueKey, asApp = false) {
  const client = asApp ? api.asApp() : api.asUser();
  const res = await client.requestJira(route`/rest/api/3/issue/${issueKey}/comment?maxResults=50`);
  if (!res.ok) return false;
  const j = await res.json();
  return (j.comments || []).some((c) => JSON.stringify(c.body || "").includes("triage-copilot"));
}

// ---- Rovo actions ----

export async function triageIssue(payload) {
  const t0 = Date.now();
  const key = issueKeyOf(payload);
  if (!key) return { error: "Which issue? Give me a key such as ORB-12, or open the agent on an issue." };
  const got = await getIssue(key);
  if (got.error) return { error: got.error };
  const triage = await assembleTriage(got.issue, payload?.context?.cloudId, true);
  if (await alreadyTriaged(key)) {
    return { ...triage, postedComment: false, notes: [...triage.notes, "A Triage Copilot comment already exists on this issue, so no new comment was posted."] };
  }
  const posted = await postTriageComment(key, triage);
  if (!posted.ok) {
    return { ...triage, postedComment: false, notes: [...triage.notes, `Triage computed but the comment could not be posted (${posted.status}).`] };
  }
  log("triage-issue", { ms: Date.now() - t0, key, priority: triage.priority.priority, similar: triage.similar.length });
  return { ...triage, postedComment: true };
}

export async function findSimilarIssues(payload) {
  const t0 = Date.now();
  const notes = [];
  let issue = null;
  let keywords = extractKeywords(String(payload?.text || ""));
  const key = issueKeyOf(payload);
  if (key) {
    const got = await getIssue(key);
    if (got.error) return { error: got.error };
    issue = got.issue;
    keywords = extractKeywords(`${issue.summary} ${issue.descriptionText}`);
  }
  if (!keywords.length) return { error: "Give me an issue key or some text describing the problem." };
  const projectKey = issue?.projectKey;
  const searchIssue = issue || { key: "NONE", projectKey: null };
  // JQL needs a project when searching from an issue; from free text, search all visible projects.
  const terms = keywords.slice(0, 5).join(" ");
  const jql = projectKey
    ? `project = ${projectKey} AND text ~ "${terms.replace(/"/g, "")}" AND key != ${searchIssue.key} ORDER BY updated DESC`
    : `text ~ "${terms.replace(/"/g, "")}" ORDER BY updated DESC`;
  const res = await api.asUser().requestJira(route`/rest/api/3/search/jql?jql=${jql}&fields=summary,status,assignee,updated&maxResults=20`);
  if (!res.ok) return { error: `Similar-issue search failed (${res.status}).` };
  const candidates = (await res.json()).issues.map((i) => ({
    key: i.key,
    summary: i.fields.summary,
    status: i.fields.status?.name,
    assignee: i.fields.assignee
      ? { accountId: i.fields.assignee.accountId, displayName: i.fields.assignee.displayName }
      : null,
    updated: i.fields.updated,
    webUrl: `https://${i.self.split("/")[2]}/browse/${i.key}`,
  }));
  const similar = rankSimilar(keywords, candidates).slice(0, 10);
  log("find-similar-issues", { ms: Date.now() - t0, key: key || null, similar: similar.length });
  return { issue: issue ? { key: issue.key, summary: issue.summary } : null, similar, notes };
}

export async function issueContext(payload) {
  const t0 = Date.now();
  const notes = [];
  const key = issueKeyOf(payload);
  if (!key) return { error: "Which issue? Give me a key such as ORB-12, or open the agent on an issue." };
  const got = await getIssue(key);
  if (got.error) return { error: got.error };
  const issue = got.issue;
  const graph = await graphContext(issue, payload?.context?.cloudId, notes);
  const assigneeTeams = [];
  if (issue.assignee?.accountId) {
    const r = await twgAll("userTeams", Q.userTeams, { userId: userAri(issue.assignee.accountId) }, "atlassianUserInTeams");
    if (r.ok) assigneeTeams.push(...r.nodes.map((tm) => tm.displayName));
    else notes.push(`Assignee teams could not be read: ${r.error}`);
  }
  log("issue-context", { ms: Date.now() - t0, key, commenters: graph.commenters.length, prs: graph.pullRequests.length });
  return {
    issue: { key: issue.key, summary: issue.summary, status: issue.status, webUrl: issue.webUrl },
    assignee: issue.assignee ? { name: issue.assignee.displayName, teams: assigneeTeams } : null,
    reporter: issue.reporter,
    commentersLast90Days: graph.commenters,
    pullRequests: graph.pullRequests,
    goals: graph.goals,
    notes: [...new Set(notes)],
  };
}

// ---- Auto-triage trigger (jira:issueCreated, runs as the app) ----

export async function autoTriage(event) {
  const key = event?.issue?.key || event?.issueKey;
  if (!key) return;
  const t0 = Date.now();
  // Only auto-triage Bugs and Tasks, and never twice.
  const gotIssue = await (async () => {
    const res = await api.asApp().requestJira(route`/rest/api/3/issue/${key}?fields=summary,description,assignee,reporter,status,issuetype,project,updated`);
    if (!res.ok) return { error: `Could not read ${key} (${res.status}).` };
    const j = await res.json();
    return {
      issue: {
        key: j.key,
        id: j.id,
        summary: j.fields.summary,
        descriptionText: adfToText(j.fields.description),
        assignee: j.fields.assignee ? { accountId: j.fields.assignee.accountId, displayName: j.fields.assignee.displayName } : null,
        reporter: j.fields.reporter?.displayName || null,
        status: j.fields.status?.name || null,
        issueType: j.fields.issuetype?.name || null,
        projectKey: j.fields.project?.key || null,
        updated: j.fields.updated,
        webUrl: `https://${j.self.split("/")[2]}/browse/${j.key}`,
      },
    };
  })();
  if (gotIssue.error) {
    log("auto-triage-skip", { key, reason: gotIssue.error });
    return;
  }
  const issue = gotIssue.issue;
  if (!["bug", "task"].includes((issue.issueType || "").toLowerCase())) {
    log("auto-triage-skip", { key, reason: `issue type ${issue.issueType} is not auto-triaged` });
    return;
  }
  if (await alreadyTriaged(key, true)) {
    log("auto-triage-skip", { key, reason: "already triaged" });
    return;
  }
  // Trigger path uses Jira REST only (no asApp Teamwork Graph path exists yet).
  const triage = await assembleTriage(issue, null, false);
  const posted = await postTriageComment(key, triage, true);
  log("auto-triage", { ms: Date.now() - t0, key, posted: posted.ok, status: posted.status });
}
