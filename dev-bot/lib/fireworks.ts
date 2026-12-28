import { FIREWORKS_BASE_URL } from "../config.ts";

export type Env = Record<string, string | undefined>;
export interface ChatMessage { role: "system" | "user" | "assistant"; content: string; }
export interface ChatOptions { model: string; effort: "low" | "medium"; maxTokens: number; messages: ChatMessage[]; }

export class FireworksError extends Error {
  constructor(readonly status: number, readonly body: string) { super(`Fireworks ${status}: ${body}`); }
}

export interface ChatReply { content: string; finishReason: string | null; }

/** Like `chat`, but keeps `finish_reason` so a length-truncated reply can be told apart from a malformed one. */
export async function chatDetailed(apiKey: string, opts: ChatOptions, fetchImpl: typeof fetch = fetch): Promise<ChatReply> {
  const res = await fetchImpl(`${FIREWORKS_BASE_URL}/chat/completions`, {
    method: "POST",
    headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: opts.model, messages: opts.messages, max_tokens: opts.maxTokens,
      temperature: 0.2, reasoning_effort: opts.effort,
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new FireworksError(res.status, text);
  const choice = JSON.parse(text)?.choices?.[0];
  const content = choice?.message?.content;
  if (typeof content !== "string") throw new Error("Fireworks response has no content");
  const finishReason = typeof choice?.finish_reason === "string" ? choice.finish_reason : null;
  return { content, finishReason };
}

export async function chat(apiKey: string, opts: ChatOptions, fetchImpl: typeof fetch = fetch): Promise<string> {
  return (await chatDetailed(apiKey, opts, fetchImpl)).content;
}
