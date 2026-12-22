import { describe, expect, it } from "vitest";
import { ASSISTANT_MODEL_ID } from "../../src/features/assistant/contract/model.js";
import { resolveApiKey, resolveModelId } from "./guards.js";

describe("resolveApiKey", () => {
  it("reads FIREWORKS_API_KEY", () => {
    expect(resolveApiKey({ FIREWORKS_API_KEY: "test-value" })).toBe("test-value");
  });

  it("is null when unset or blank, and ignores the old Anthropic variable", () => {
    expect(resolveApiKey({})).toBeNull();
    expect(resolveApiKey({ FIREWORKS_API_KEY: "  " })).toBeNull();
    expect(resolveApiKey({ ANTHROPIC_API_KEY: "test-value" })).toBeNull();
  });
});

describe("resolveModelId", () => {
  it("defaults to ASSISTANT_MODEL_ID when unset or blank", () => {
    expect(resolveModelId({})).toBe(ASSISTANT_MODEL_ID);
    expect(resolveModelId({ ASSISTANT_MODEL_ID: " " })).toBe(ASSISTANT_MODEL_ID);
  });

  it("takes the trimmed ASSISTANT_MODEL_ID override", () => {
    expect(resolveModelId({ ASSISTANT_MODEL_ID: " other-model\n" })).toBe("other-model");
  });
});
