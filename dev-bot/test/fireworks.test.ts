import assert from "node:assert/strict";
import { test } from "node:test";
import { chat, chatDetailed, FireworksError } from "../lib/fireworks.ts";

function fakeFetch(status: number, body: unknown, captured: { url?: string; init?: RequestInit } = {}) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    captured.url = String(url);
    captured.init = init;
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  }) as typeof fetch;
}

test("chat posts to chat/completions with model, effort and messages", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  const reply = await chat("k", {
    model: "accounts/fireworks/models/glm-5p3",
    effort: "medium",
    maxTokens: 256,
    messages: [{ role: "user", content: "hi" }],
  }, fakeFetch(200, { choices: [{ message: { content: "hello" } }] }, captured));
  assert.equal(reply, "hello");
  assert.equal(captured.url, "https://api.fireworks.ai/inference/v1/chat/completions");
  const body = JSON.parse(String(captured.init?.body));
  assert.equal(body.model, "accounts/fireworks/models/glm-5p3");
  assert.equal(body.reasoning_effort, "medium");
  assert.equal(body.max_tokens, 256);
  assert.equal((captured.init?.headers as Record<string, string>).authorization, "Bearer k");
});

test("chat throws FireworksError with status and body on non-2xx", async () => {
  await assert.rejects(
    chat("k", { model: "m", effort: "low", maxTokens: 1, messages: [] }, fakeFetch(404, { error: "model not found" })),
    (e: unknown) => e instanceof FireworksError && e.status === 404 && e.body.includes("model not found"),
  );
});

test("chatDetailed keeps finish_reason so a truncated reply is distinguishable", async () => {
  const reply = await chatDetailed("k", { model: "m", effort: "low", maxTokens: 1, messages: [] },
    fakeFetch(200, { choices: [{ message: { content: '{"op":"write"' }, finish_reason: "length" }] }));
  assert.deepEqual(reply, { content: '{"op":"write"', finishReason: "length" });
});

test("chat throws when the response has no content", async () => {
  await assert.rejects(
    chat("k", { model: "m", effort: "low", maxTokens: 1, messages: [] }, fakeFetch(200, { choices: [] })),
    /no content/,
  );
});
