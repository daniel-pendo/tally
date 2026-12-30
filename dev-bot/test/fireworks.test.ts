import assert from "node:assert/strict";
import { test } from "node:test";
import { chat, chatDetailed, costUsd, FireworksError } from "../lib/fireworks.ts";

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
  assert.deepEqual(reply, { content: '{"op":"write"', finishReason: "length", usage: null });
});

test("json mode asks for a JSON object and the reply carries usage", async () => {
  const captured: { url?: string; init?: RequestInit } = {};
  const reply = await chatDetailed("k", {
    model: "accounts/fireworks/models/glm-5p3-flash", effort: "low", maxTokens: 256,
    messages: [{ role: "user", content: "hi" }], json: true,
  }, fakeFetch(200, {
    choices: [{ message: { content: '{"op":"list"}' }, finish_reason: "stop" }],
    usage: { prompt_tokens: 1000, completion_tokens: 200, prompt_tokens_details: { cached_tokens: 400 } },
  }, captured));
  assert.deepEqual(JSON.parse(String(captured.init?.body)).response_format, { type: "json_object" });
  assert.deepEqual(reply.usage, { promptTokens: 1000, completionTokens: 200, cachedTokens: 400 });
});

test("costUsd prices uncached input, cached input and output, and is null for an unknown model", () => {
  const model = "accounts/fireworks/models/glm-5p3-flash";
  // 600 uncached * 0.15 + 400 cached * 0.03 + 200 output * 0.50, per million.
  assert.equal(costUsd(model, { promptTokens: 1000, completionTokens: 200, cachedTokens: 400 }), (600 * 0.15 + 400 * 0.03 + 200 * 0.50) / 1e6);
  assert.equal(costUsd("accounts/fireworks/models/other", { promptTokens: 1, completionTokens: 1, cachedTokens: 0 }), null);
});

test("chat throws when the response has no content", async () => {
  await assert.rejects(
    chat("k", { model: "m", effort: "low", maxTokens: 1, messages: [] }, fakeFetch(200, { choices: [] })),
    /no content/,
  );
});

test("a 400 rejecting response_format retries once without it", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body));
    bodies.push(body);
    if (body.response_format) {
      return new Response(JSON.stringify({ error: "response_format is not supported by this model" }), { status: 400 });
    }
    return new Response(JSON.stringify({ choices: [{ message: { content: '{"op":"list"}' }, finish_reason: "stop" }] }), { status: 200 });
  }) as typeof fetch;
  const reply = await chatDetailed("k", { model: "m", effort: "low", maxTokens: 10, messages: [], json: true }, fetchImpl);
  assert.equal(reply.content, '{"op":"list"}');
  assert.equal(bodies.length, 2);
  assert.equal(bodies[1]!.response_format, undefined);
});
