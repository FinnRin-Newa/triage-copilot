// Triage Copilot — deterministic triage logic (no LLM calls, no Forge LLM cost).
//
// Pure functions, unit-tested in test/triage.test.js. The Rovo agent's model writes
// the prose; this module only computes the structured triage from evidence:
//   - likely root-cause area (keyword signals over summary/description/docs)
//   - suggested priority, with reasons (never a silent override of a human)
//   - suggested assignee, from the people who fixed similar past issues
//   - links to related Confluence pages, past issues and pull requests
//
// Design choice: deterministic scoring instead of an LLM. It costs $0 per triage,
// it is explainable (every suggestion carries its reasons), and it keeps the
// agent's answers grounded in what the actions actually returned.

export const TRIAGE_MARKER = "<!-- triage-copilot:v1 -->";

const STOPWORDS = new Set([
  "the", "a", "an", "and", "or", "of", "to", "in", "on", "for", "with", "is",
  "are", "was", "were", "it", "its", "this", "that", "when", "whenever", "after",
  "before", "from", "by", "at", "as", "be", "been", "not", "no", "do", "does",
  "did", "can", "could", "should", "would", "will", "we", "you", "i", "he", "she",
  "they", "them", "our", "your", "his", "her", "their", "but", "if", "then", "than",
  "so", "such", "into", "about", "over", "under", "out", "up", "down", "also",
  "user", "users", "issue", "error", "problem", "please", "help",
]);

// Split text into lower-cased keyword tokens, dropping stopwords and short tokens.
export function extractKeywords(text) {
  if (!text) return [];
  const words = String(text)
    .toLowerCase()
    .replace(/[^a-z0-9_\- ]/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w));
  return [...new Set(words)];
}

// Root-cause area signals. First matching area wins; order is deliberate
// (security and data-loss signals outrank generic ones).
const AREA_SIGNALS = [
  { area: "Authentication & login", keywords: ["login", "logout", "auth", "sso", "oauth", "password", "token", "session", "permission", "forbidden", "401", "403"] },
  { area: "Billing & payments", keywords: ["billing", "payment", "invoice", "charge", "refund", "subscription", "checkout", "card", "price"] },
  { area: "Search", keywords: ["search", "jql", "filter", "index", "query", "results"] },
  { area: "Data loss / corruption", keywords: ["lost", "missing", "deleted", "corrupt", "overwrite", "disappeared", "blank"] },
  { area: "Performance", keywords: ["slow", "timeout", "latency", "hang", "freeze", "lag", "performance", "loading"] },
  { area: "Notifications & email", keywords: ["email", "notification", "notify", "alert", "digest", "mention"] },
  { area: "API & integrations", keywords: ["api", "webhook", "integration", "rest", "graphql", "endpoint", "oauth"] },
  { area: "UI & display", keywords: ["ui", "display", "render", "layout", "button", "screen", "css", "modal", "dialog"] },
  { area: "Mobile", keywords: ["mobile", "ios", "android", "app", "push"] },
  { area: "Infrastructure & availability", keywords: ["outage", "down", "unavailable", "crash", "500", "502", "503", "deploy", "server"] },
];

export function detectArea(summary, description) {
  const tokens = new Set(
    `${summary || ""} ${description || ""}`.toLowerCase().replace(/[^a-z0-9]+/g, " ").split(" ").filter(Boolean)
  );
  for (const { area, keywords } of AREA_SIGNALS) {
    const hit = keywords.find((k) => tokens.has(k));
    if (hit) return { area, matchedKeyword: hit };
  }
  return { area: "General / needs human review", matchedKeyword: null };
}

const PRIORITY_ORDER = ["Lowest", "Low", "Medium", "High", "Highest"];

// Suggest a priority from evidence. Returns { priority, reasons[] }.
// Never invents urgency: every bump names the signal that caused it.
export function scorePriority(issue, similar, { linkedPrCount = 0 } = {}) {
  const reasons = [];
  let level = 2; // Medium
  const text = `${issue.summary || ""} ${issue.descriptionText || ""}`.toLowerCase();
  const type = (issue.issueType || "").toLowerCase();

  if (/crash|data loss|security|vulnerab|outage|unavailable|breach|exploit|deleted all|payment fail/.test(text)) {
    level = 4;
    reasons.push("Keywords point at a severe failure (crash, data loss, security, outage or failed payment).");
  } else if (/blocked|blocker|cannot work|cant work|urgent|production/.test(text)) {
    level = Math.max(level, 3);
    reasons.push("The report says work is blocked or production is affected.");
  }
  if (type === "bug" && level < 3 && /reproduc|steps to reproduce/.test(text)) {
    level = Math.max(level, 3);
    reasons.push("It is a bug with reproduction steps, so it is actionable now.");
  }
  const openSimilar = similar.filter((s) => !/^(done|closed|resolved)$/i.test(s.status || ""));
  if (openSimilar.length >= 3 && level < 3) {
    level = 3;
    reasons.push(`${openSimilar.length} similar issues are still open, so this looks like a recurring problem.`);
  }
  if (openSimilar.length > 0 && openSimilar.length < 3) {
    reasons.push(`${openSimilar.length} similar open issue(s) found — worth checking before duplicating work.`);
  }
  if (linkedPrCount > 0) {
    reasons.push(`${linkedPrCount} linked pull request(s) already touch this area.`);
  }
  if (reasons.length === 0) reasons.push("No severity signals in the report; defaulting to Medium for a human to confirm.");
  return { priority: PRIORITY_ORDER[level], reasons };
}

// Rank past issues by keyword overlap with the current issue.
// Each entry: { key, summary, status, assignee, webUrl, score, matchedKeywords[] }
export function rankSimilar(issueKeywords, candidates) {
  const scored = candidates
    .map((c) => {
      const cKeywords = extractKeywords(`${c.summary || ""} ${c.descriptionText || ""}`);
      const matched = cKeywords.filter((k) => issueKeywords.includes(k));
      return { ...c, matchedKeywords: matched, score: matched.length };
    })
    .filter((c) => c.score > 0)
    .sort((a, b) => b.score - a.score || new Date(b.updated || 0) - new Date(a.updated || 0));
  return scored;
}

// Suggest an assignee from the people who resolved similar issues.
// Prefers fixers of resolved similar issues, then recent commenters.
// Returns { accountId, displayName, reason } or null.
export function suggestAssignee(similar, commenters) {
  const counts = new Map();
  for (const s of similar) {
    if (/^(done|closed|resolved)$/i.test(s.status || "") && s.assignee?.accountId) {
      const row = counts.get(s.assignee.accountId) || { ...s.assignee, fixes: 0 };
      row.fixes += 1;
      counts.set(s.assignee.accountId, row);
    }
  }
  if (counts.size > 0) {
    const best = [...counts.values()].sort((a, b) => b.fixes - a.fixes)[0];
    return { ...best, reason: `Fixed ${best.fixes} similar issue(s) before.` };
  }
  const topCommenter = (commenters || [])
    .filter((c) => c.accountId)
    .sort((a, b) => b.comments - a.comments)[0];
  if (topCommenter) {
    return {
      accountId: topCommenter.accountId,
      displayName: topCommenter.name,
      reason: `Most active commenter on this issue (${topCommenter.comments} comment(s) in the last 90 days).`,
    };
  }
  return null;
}

// Build the triage comment body (Markdown). The marker makes the comment
// findable so auto-triage never posts twice on the same issue.
export function buildTriageComment(triage) {
  const lines = [
    `## Triage Copilot — triage suggestion`,
    ``,
    `**Likely root-cause area:** ${triage.area.area}${triage.area.matchedKeyword ? ` (signal: "${triage.area.matchedKeyword}")` : ""}`,
    ``,
    `**Suggested priority: ${triage.priority.priority}**`,
    ...triage.priority.reasons.map((r) => `- ${r}`),
    ``,
  ];
  if (triage.assignee) {
    lines.push(`**Suggested assignee:** [~accountid:${triage.assignee.accountId}] (${triage.assignee.displayName}) — ${triage.assignee.reason}`, ``);
  } else {
    lines.push(`**Suggested assignee:** none found — no past fixer or active commenter to suggest.`, ``);
  }
  if (triage.similar?.length) {
    lines.push(`**Past similar issues:**`);
    for (const s of triage.similar.slice(0, 5)) {
      lines.push(`- [${s.key}](${s.webUrl || ""}) — ${s.summary} (${s.status || "unknown status"}; matched: ${s.matchedKeywords.join(", ")})`);
    }
    lines.push(``);
  }
  if (triage.docs?.length) {
    lines.push(`**Related docs:**`);
    for (const d of triage.docs.slice(0, 5)) {
      lines.push(`- [${d.title}](${d.url})`);
    }
    lines.push(``);
  }
  if (triage.pullRequests?.length) {
    lines.push(`**Linked pull requests:**`);
    for (const p of triage.pullRequests.slice(0, 5)) {
      lines.push(`- [${p.title || p.displayId}](${p.url})`);
    }
    lines.push(``);
  }
  if (triage.notes?.length) {
    lines.push(`**Notes:** ${triage.notes.join(" ")}`, ``);
  }
  lines.push(`_This is a suggestion from Triage Copilot, based on Teamwork Graph context. A human should confirm the priority and assignee._`);
  lines.push(TRIAGE_MARKER);
  return lines.join("\n");
}
