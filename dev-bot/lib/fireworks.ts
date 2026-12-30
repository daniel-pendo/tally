import { FIREWORKS_BASE_URL, PRICES } from "../config.ts";

export type Env = Record<string, string | undefined>;
export interface ChatMessage { role: "system" | "user" | "assistant"; content: string; }
export interface ChatOptions {
  model: string; effort: "low" | "medium"; maxTokens: number; messages: ChatMessage[];
  /** JSON mode: the reply is guaranteed to be a JSON object (unless cut off at max_tokens). */
  json?: boolean;
}

export class FireworksError extends Error {
  constructor(readonly status: number, readonly body: string) { super(`Fireworks ${status}: ${body}`); }
}

export interface Usage { promptTokens: number; completionTokens: number; cachedTokens: number; }
export interface ChatReply { content: string; finishReason: string | null; usage: Usage | null; }

/** USD for one call, from the PRICES table; null when the model has no price listed. */
export function costUsd(model: string, usage: Usage): number | null {
  const price = PRICES[model];
  if (!price) return null;
  const cached = Math.min(usage.cachedTokens, usage.promptTokens);
  const uncached = usage.promptTokens - cached;
  return (uncached * price.input + cached * price.cachedInput + usage.completionTokens * price.output) / 1_000_000;
}

function readUsage(raw: unknown): Usage | null {
  if (typeof raw !== "object" || raw === null) return null;
  const usage = raw as Record<string, unknown>;
  if (typeof usage.prompt_tokens !== "number" || typeof usage.completion_tokens !== "number") return null;
  const details = (typeof usage.prompt_tokens_details === "object" && usage.prompt_tokens_details !== null
    ? usage.prompt_tokens_details : {}) as Record<string, unknown>;
  const cached = typeof details.cached_tokens === "number" ? details.cached_tokens : 0;
  return { promptTokens: usage.prompt_tokens, completionTokens: usage.completion_tokens, cachedTokens: cached };
}

/** Like `chat`, but keeps `finish_reason` so a length-truncated reply can be told apart from a malformed one. */
export async function chatDetailed(apiKey: string, opts: ChatOptions, fetchImpl: typeof fetch = fetch): Promise<ChatReply> {
  const send = async (json: boolean) => {
    const res = await fetchImpl(`${FIREWORKS_BASE_URL}/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: opts.model, messages: opts.messages, max_tokens: opts.maxTokens,
        temperature: 0.2, reasoning_effort: opts.effort,
        ...(json ? { response_format: { type: "json_object" } } : {}),
      }),
    });
    return { res, text: await res.text() };
  };
  let { res, text } = await send(Boolean(opts.json));
  // Not every model on Fireworks accepts response_format; a 400 about it retries in plain mode.
  if (!res.ok && opts.json && res.status === 400 && /response_format|json_object|structured/i.test(text)) {
    ({ res, text } = await send(false));
  }
  if (!res.ok) throw new FireworksError(res.status, text);
  const body = JSON.parse(text);
  const choice = body?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string") throw new Error("Fireworks response has no content");
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  return { content, finishReason, usage: readUsage(body?.usage) };
}

export async function chat(apiKey: string, opts: ChatOptions, fetchImpl: typeof fetch = fetch): Promise<string> {
  return (await chatDetailed(apiKey, opts, fetchImpl)).content;
}
