import { FIREWORKS_BASE_URL } from "../config.ts";

export type Env = Record<string, string | undefined>;
export interface ChatMessage { role: "system" | "user" | "assistant"; content: string; }
export interface ChatOptions { model: string; effort: "low" | "medium"; maxTokens: number; messages: ChatMessage[]; }

export class FireworksError extends Error {
  constructor(readonly status: number, readonly body: string) { super(`Fireworks ${status}: ${body}`); }
}

export async function chat(apiKey: string, opts: ChatOptions, fetchImpl: typeof fetch = fetch): Promise<string> {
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
  const content = JSON.parse(text)?.choices?.[0]?.message?.content;
  if (typeof content !== "string") throw new Error("Fireworks response has no content");
  return content;
}
