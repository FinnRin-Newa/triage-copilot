// Unit tests for the deterministic triage logic (src/triage.js).
// Run: npm test   (node --test test/)
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  TRIAGE_MARKER,
  extractKeywords,
  detectArea,
  scorePriority,
  rankSimilar,
  suggestAssignee,
  buildTriageComment,
} from "../src/triage.js";

describe("extractKeywords", () => {
  it("drops stopwords, short tokens and duplicates", () => {
    const kws = extractKeywords("Login fails when the user tries to login after password reset");
    assert.ok(kws.includes("login"));
    assert.ok(kws.includes("password"));
    assert.ok(!kws.includes("the"));
    assert.ok(!kws.includes("to"));
    assert.equal(new Set(kws).size, kws.length);
  });
});

describe("detectArea", () => {
  it("matches authentication keywords", () => {
    const { area } = detectArea("SSO login returns 403", "Users cannot sign in with SSO");
    assert.equal(area, "Authentication & login");
  });
  it("falls back to general review when nothing matches", () => {
    const { area } = detectArea("Something odd happens", "Not sure what this is");
    assert.equal(area, "General / needs human review");
  });
});

describe("scorePriority", () => {
  it("raises crash reports to Highest with a reason", () => {
    const { priority, reasons } = scorePriority(
      { summary: "App crashes on startup", descriptionText: "crash after update", issueType: "Bug" },
      []
    );
    assert.equal(priority, "Highest");
    assert.ok(reasons.length > 0);
  });
  it("defaults to Medium with an explicit reason when there is no signal", () => {
    const { priority } = scorePriority(
      { summary: "Button label typo", descriptionText: "small text fix", issueType: "Task" },
      []
    );
    assert.equal(priority, "Medium");
  });
  it("raises to High when several similar issues are still open", () => {
    const open = (key) => ({ key, status: "In Progress" });
    const { priority } = scorePriority(
      { summary: "Search returns no results", descriptionText: "", issueType: "Bug" },
      [open("A-1"), open("A-2"), open("A-3")]
    );
    assert.equal(priority, "High");
  });
});

describe("rankSimilar", () => {
  it("ranks by keyword overlap and drops zero-overlap candidates", () => {
    const ranked = rankSimilar(["login", "sso", "403"], [
      { key: "A-1", summary: "SSO login fails with 403", status: "Done" },
      { key: "A-2", summary: "Button colour is wrong", status: "Done" },
      { key: "A-3", summary: "Login page slow", status: "Open" },
    ]);
    assert.deepEqual(ranked.map((r) => r.key), ["A-1", "A-3"]);
    assert.equal(ranked[0].score, 3);
  });
});

describe("suggestAssignee", () => {
  it("prefers the person who fixed the most similar issues", () => {
    const fixer = { accountId: "u1", displayName: "Ada" };
    const other = { accountId: "u2", displayName: "Bo" };
    const got = suggestAssignee(
      [
        { status: "Done", assignee: fixer },
        { status: "Done", assignee: fixer },
        { status: "Done", assignee: other },
        { status: "Open", assignee: other },
      ],
      []
    );
    assert.equal(got.accountId, "u1");
    assert.match(got.reason, /2 similar/);
  });
  it("falls back to the top commenter when nobody fixed a similar issue", () => {
    const got = suggestAssignee([], [
      { name: "Cy", accountId: "u3", comments: 5 },
      { name: "Di", accountId: "u4", comments: 1 },
    ]);
    assert.equal(got.accountId, "u3");
  });
  it("returns null when there is no evidence at all", () => {
    assert.equal(suggestAssignee([], []), null);
  });
});

describe("buildTriageComment", () => {
  it("includes area, priority, assignee, links and the idempotency marker", () => {
    const text = buildTriageComment({
      area: { area: "Search", matchedKeyword: "search" },
      priority: { priority: "High", reasons: ["Recurring problem."] },
      assignee: { accountId: "u1", displayName: "Ada", reason: "Fixed 2 similar issues." },
      similar: [{ key: "A-1", summary: "Search empty", status: "Done", webUrl: "https://x/browse/A-1", matchedKeywords: ["search"] }],
      docs: [{ title: "Search runbook", url: "https://x/wiki/search" }],
      pullRequests: [{ title: "Fix search index", displayId: "12", url: "https://bitbucket/pr/12" }],
      notes: [],
    });
    assert.match(text, /Search/);
    assert.match(text, /Suggested priority: High/);
    assert.match(text, /Ada/);
    assert.match(text, /A-1/);
    assert.match(text, /Search runbook/);
    assert.match(text, /Fix search index/);
    assert.ok(text.includes(TRIAGE_MARKER));
  });
});
