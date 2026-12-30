import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { LIMITS } from "../config.ts";
import { buildSystemPrompt, parseOp, isAllowedWrite, runAgent, type AgentDeps, type AgentOptions } from "../lib/agent.ts";

test("parseOp accepts plain and fenced JSON ops and rejects prose", () => {
  assert.deepEqual(parseOp('{"op":"list"}'), { ok: true, op: { op: "list" } });
  assert.deepEqual(parseOp('```json\n{"op":"done","summary":"ok"}\n```'), { ok: true, op: { op: "done", summary: "ok" } });
  assert.equal(parseOp("I will now edit the file").ok, false);
  assert.equal(parseOp('{"op":"write","path":"app/x"}').ok, false); // content missing
});

test("isAllowedWrite allows app/, bot/ and docs/ui-map.md only", () => {
  assert.equal(isAllowedWrite("app/src/x.ts"), true);
  assert.equal(isAllowedWrite("bot/actions.ts"), true);
  assert.equal(isAllowedWrite("docs/ui-map.md"), true);
  assert.equal(isAllowedWrite("apps/dev/index.html"), false);
  assert.equal(isAllowedWrite("app/index.html"), false); // holds the __PENDO_* placeholders
  assert.equal(isAllowedWrite("app/node_modules/x.js"), false);
  assert.equal(isAllowedWrite("app/package.json"), false);
  assert.equal(isAllowedWrite("app/package-lock.json"), false);
  assert.equal(isAllowedWrite("bot/package-lock.json"), false);
  assert.equal(isAllowedWrite("docs/runbooks/x.md"), false);
  assert.equal(isAllowedWrite(".github/workflows/ci.yml"), false);
  assert.equal(isAllowedWrite("app/../apps/dev/index.html"), false);
  assert.equal(isAllowedWrite("/etc/passwd"), false);
});

test("isAllowedWrite protects the bot selftest and config files", () => {
  for (const path of [
    "bot/selftest.ts", "bot/./selftest.ts", "app/vite.config.ts", "app/vitest.config.ts", "app/eslint.config.js", "app/src/x.config.mjs",
    "app/tsconfig.json", "app/tsconfig.app.json", "bot/tsconfig.json", "app/src/tsconfig.x.json", "app/.npmrc", "app/vercel.json",
  ]) assert.equal(isAllowedWrite(path), false, path);
  for (const path of ["bot/config.ts", "app/src/lib/config.ts", "app/src/lib/a.test.ts", "app/src/b.test.tsx"]) {
    assert.equal(isAllowedWrite(path), true, path);
  }
});

/** Runs the ops in order, then `done`; returns each op's result as the model saw it. */
async function results(files: Record<string, string>, ops: object[], opts: Partial<AgentOptions> = {}) {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
  const replies = [...ops, { op: "done", summary: "s" }].map((op) => JSON.stringify(op));
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: ops.length + 1, maxMinutes: 5, ...opts });
  return { res, seen: seen.slice(1), file: (path: string) => readFileSync(join(root, path), "utf8") };
}

test("edit replaces the one occurrence, taking the new text literally", async () => {
  const { seen, file } = await results({ "bot/actions.ts": "one\ntwo\nthree\n" }, [
    { op: "edit", path: "bot/actions.ts", old: "two", new: "$& $1" },
  ]);
  assert.match(seen[0], /^edited bot\/actions\.ts/);
  assert.equal(file("bot/actions.ts"), "one\n$& $1\nthree\n");
});

test("edit rejects an old text that is missing, repeated or empty, and a missing or forbidden file", async () => {
  const files = { "bot/a.ts": "aaa b b", "app/package.json": "{}" };
  const { seen, file } = await results(files, [
    { op: "edit", path: "bot/a.ts", old: "zzz", new: "x" },
    { op: "edit", path: "bot/a.ts", old: "b", new: "x" },
    { op: "edit", path: "bot/a.ts", old: "aa", new: "x" }, // overlapping
    { op: "edit", path: "bot/a.ts", old: "", new: "x" },
    { op: "edit", path: "bot/missing.ts", old: "a", new: "x" },
    { op: "edit", path: "app/package.json", old: "{}", new: "x" },
  ]);
  assert.match(seen[0], /Error:.*0 times/);
  assert.match(seen[1], /Error:.*2 times/);
  assert.match(seen[2], /Error:.*2 times/);
  assert.match(seen[3], /Error:.*empty/);
  assert.match(seen[4], /Error:.*ENOENT/);
  assert.match(seen[5], /not allowed/);
  assert.equal(file("bot/a.ts"), files["bot/a.ts"]);
  assert.equal(file("app/package.json"), "{}");
});

test("read pages through a file with offset and limit", async () => {
  const total = LIMITS.readChars + 10;
  const big = "x".repeat(LIMITS.readChars) + "0123456789";
  const read = (over: object) => ({ op: "read", path: "bot/big.ts", ...over });
  const { seen } = await results({ "bot/big.ts": big, "bot/empty.ts": "" }, [
    read({}), read({ offset: LIMITS.readChars }), read({ offset: LIMITS.readChars + 2, limit: 3 }), read({ limit: total }),
    read({ offset: -1 }), read({ offset: 1.5 }), read({ offset: "5" }), read({ offset: total }), read({ limit: 0 }),
    { op: "read", path: "bot/empty.ts" },
  ]);
  const first = `[chars 0-${LIMITS.readChars} of ${total}]\n${"x".repeat(LIMITS.readChars)}`;
  assert.equal(seen[0], first);
  assert.equal(seen[1], `[chars ${LIMITS.readChars}-${total} of ${total}]\n0123456789`);
  assert.equal(seen[2], `[chars ${LIMITS.readChars + 2}-${LIMITS.readChars + 5} of ${total}]\n234`);
  assert.equal(seen[3], first); // the limit is capped
  for (const error of seen.slice(4, 9)) assert.match(error, /^Error: (offset|limit)/);
  assert.equal(seen[9], "[chars 0-0 of 0]\n");
});

test("write may create any size and rewrite small files, but not replace a large one", async () => {
  const big = "x".repeat(LIMITS.readChars + 1);
  const { seen, file } = await results({ "bot/big.ts": big, "bot/small.ts": "a" }, [
    { op: "write", path: "bot/big.ts", content: "short" },
    { op: "write", path: "bot/small.ts", content: "b" },
    { op: "write", path: "bot/new.ts", content: big },
  ]);
  assert.match(seen[0], /Error:.*edit/);
  assert.equal(file("bot/big.ts"), big);
  assert.equal(file("bot/small.ts"), "b");
  assert.equal(file("bot/new.ts"), big);
});

test("delete rejects test files and the bot selftest", async () => {
  const files = { "app/src/a.test.ts": "a", "app/src/b.test.tsx": "b", "bot/selftest.ts": "c", "app/src/c.ts": "d" };
  const { seen, file } = await results(files, Object.keys(files).map((path) => ({ op: "delete", path })));
  for (const [i, path] of ["app/src/a.test.ts", "app/src/b.test.tsx", "bot/selftest.ts"].entries()) {
    assert.match(seen[i], /not allowed/);
    assert.ok(file(path));
  }
  assert.equal(seen[3], "deleted app/src/c.ts");
});

test("requireBotCoverage rejects done until bot/ and docs/ui-map.md are both touched", async () => {
  const done = { op: "done", summary: "s" };
  const { res, seen } = await results({ "bot/actions.ts": "one", "docs/ui-map.md": "map" }, [
    { op: "write", path: "bot/tmp.ts", content: "x" },
    { op: "delete", path: "bot/tmp.ts" },
    { op: "edit", path: "docs/ui-map.md", old: "nope", new: "x" }, // a failed edit does not count
    done,
    { op: "edit", path: "bot/actions.ts", old: "one", new: "two" },
    done,
    { op: "edit", path: "docs/ui-map.md", old: "map", new: "new map" },
  ], { requireBotCoverage: true });
  assert.match(seen[3], /done rejected.*bot\/.*docs\/ui-map\.md/);
  assert.match(seen[5], /done rejected.*docs\/ui-map\.md/);
  assert.equal(res.ok, true);
  assert.equal(res.turns, 8);
});

test("the system prompt describes edit, paging and, only when required, bot coverage", () => {
  const opts: AgentOptions = { issue: { id: "feat-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 1, maxMinutes: 1 };
  assert.match(buildSystemPrompt(opts), /"op":"edit"/);
  assert.match(buildSystemPrompt(opts), /"offset"/);
  assert.doesNotMatch(buildSystemPrompt(opts), /done is rejected/);
  assert.match(buildSystemPrompt({ ...opts, requireBotCoverage: true }), /done is rejected/);
});

test("runAgent applies read/write ops and succeeds on green done", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = [
    '{"op":"write","path":"app/src/a.ts","content":"export const x = 2;\\n"}',
    '{"op":"read","path":"app/src/a.ts"}',
    '{"op":"done","summary":"bumped x"}',
  ];
  const seen: string[] = [];
  const deps: AgentDeps = {
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  };
  const res = await runAgent(deps, {
    issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 10, maxMinutes: 5,
  });
  assert.equal(res.ok, true);
  assert.match(seen[0], /fix-0001/);
  assert.equal(readFileSync(join(root, "app/src/a.ts"), "utf8"), "export const x = 2;\n");
  assert.match(seen[2], /export const x = 2/); // the read result went back to the model
});

test("runAgent feeds an invalid reply back and continues", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ["I'll start by reading the code", '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /Invalid reply/i);
});

test("runAgent rejects escaping writes and feeds the error back", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ['{"op":"write","path":"app/../apps/dev/x.ts","content":"bad"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /not allowed/i);
  assert.equal(existsSync(join(root, "apps/dev/x.ts")), false);
});

test("runAgent stops at the turn cap when checks keep failing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let turns = 0;
  const res = await runAgent({
    root,
    chat: async () => { turns++; return { content: '{"op":"done","summary":"s"}' }; },
    run: async () => ({ code: 1, output: "lint error" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 3, maxMinutes: 5 });
  assert.equal(res.ok, false);
  assert.equal(turns, 3);
  assert.equal(res.ok === false && res.reason, "turn-cap");
  assert.match(res.ok === false ? res.detail : "", /Last reply: .*done/); // the failure carries the last reply
});

test("a reply cut off at the output limit tells the model to send a smaller edit", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = [
    { content: '{"op":"write","path":"app/src/x.ts","content":"aaaa', finishReason: "length" },
    { content: '{"op":"done","summary":"s"}', finishReason: "stop" },
  ];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return replies.shift()!; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "feat-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /cut off at the output limit/);
  assert.match(seen[1], /smaller JSON op/);
});

test("fixup mode includes the review comment in the first user message", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let first = "";
  const res = await runAgent({
    root,
    chat: async (m) => { first ||= m[1].content; return { content: '{"op":"done","summary":"s"}' }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "feat-0001", title: "t", body: "b" }, mode: "fixup", reviewComment: "Please add a test", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(first, /Please add a test/);
});

test("runAgent turns a filesystem error into feedback instead of throwing", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ['{"op":"read","path":"app/src/missing.ts"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  const res = await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.equal(res.ok, true);
  assert.match(seen[1], /Error:.*ENOENT/);
});

test("runAgent does not read under .git/", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  mkdirSync(join(root, ".git"));
  writeFileSync(join(root, ".git/config"), "secret-token");
  const replies = ['{"op":"read","path":"app/../.git/config"}', '{"op":"done","summary":"s"}'];
  const seen: string[] = [];
  await runAgent({
    root,
    chat: async (m) => { seen.push(m.at(-1)!.content); return { content: replies.shift()! }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 5, maxMinutes: 5 });
  assert.match(seen[1], /not allowed/i);
  assert.doesNotMatch(seen[1], /secret-token/);
});

test("runAgent stops at the time cap", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let ms = 0;
  const res = await runAgent({
    root,
    now: () => new Date(ms),
    chat: async () => { ms += 90_000; return { content: '{"op":"list"}' }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 10, maxMinutes: 1 });
  assert.equal(res.ok === false && res.reason, "time-cap");
  assert.equal(res.turns, 1);
});

test("runAgent gives up after three invalid replies in a row instead of burning turns", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  let turns = 0;
  const res = await runAgent({
    root,
    chat: async () => { turns++; return { content: "not json" }; },
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 30, maxMinutes: 5 });
  assert.equal(res.ok, false);
  assert.equal(res.ok === false && res.reason, "invalid-ops");
  assert.equal(turns, LIMITS.maxInvalidReplies);
  assert.match(res.ok === false ? res.detail : "", /Invalid reply/);
});

test("a valid op resets the invalid-reply streak", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const replies = ["nope", "nope", '{"op":"list"}', "nope", "nope", '{"op":"done","summary":"s"}'];
  const res = await runAgent({
    root,
    chat: async () => ({ content: replies.shift()! }),
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 10, maxMinutes: 5 });
  assert.equal(res.ok, true);
});

test("runAgent sums token usage and cost over every turn, including on failure", async () => {
  const root = mkdtempSync(join(tmpdir(), "agent-"));
  const usage = { promptTokens: 100, completionTokens: 20, costUsd: 0.001 };
  const ok = await runAgent({
    root,
    chat: async () => ({ content: '{"op":"list"}', usage }),
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 2, maxMinutes: 5 });
  assert.deepEqual(ok.usage, { promptTokens: 200, completionTokens: 40, costUsd: 0.002 });

  const failed = await runAgent({
    root,
    chat: async () => ({ content: '{"op":"list"}', usage: { promptTokens: 10, completionTokens: 1, costUsd: null } }),
    run: async () => ({ code: 0, output: "ok" }),
  }, { issue: { id: "fix-0001", title: "t", body: "b" }, mode: "implement", maxTurns: 1, maxMinutes: 5 });
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.usage, { promptTokens: 10, completionTokens: 1, costUsd: null });
});
