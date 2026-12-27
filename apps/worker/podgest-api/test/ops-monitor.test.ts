import { describe, expect, it } from "vitest";
import { classifyOpsError, fingerprintError, isOpaqueFailure } from "../src/ops-monitor";
import { isNoNewEpisodesError, NO_NEW_EPISODES_ERROR } from "../src/digest-episodes";

describe("ops monitor classification", () => {
  it("treats an expired OpenAI key as a user-key incident", () => {
    expect(classifyOpsError(
      "Error code: 401 - {'error': {'message': 'Your API key has expired. Create a new API key to continue.', 'code': 'expired_secret_key'}}",
      "openai"
    )).toEqual({ kind: "user_key", provider: "openai" });
  });

  it("treats an unexpected worker exception as a product incident", () => {
    expect(classifyOpsError("Cannot read properties of undefined (reading 'clips')"))
      .toEqual({ kind: "product" });
  });

  it("recognizes the no-new-episodes queue error as an expected skip", () => {
    expect(isNoNewEpisodesError(NO_NEW_EPISODES_ERROR)).toBe(true);
  });

  it("treats generic digest wrappers as opaque so the real key error can be recovered", () => {
    expect(isOpaqueFailure("Digest generation failed. Please try again later.")).toBe(true);
    expect(isOpaqueFailure("queue_message_failed failed")).toBe(true);
    expect(isOpaqueFailure("Claude API error: 401 - invalid x-api-key")).toBe(false);
  });

  it("fingerprints request ids and digest ids out of the error", () => {
    const a = fingerprintError(
      "Claude API error: 401 - invalid x-api-key req_011CiJfR18PFw8qtfCBBpig2 digest 83d117c2-c0a5-424c-9130-276eff5ac7da"
    );
    const b = fingerprintError(
      "Claude API error: 401 - invalid x-api-key req_011CiGmabXY2BnDuhLKZu6xt digest f47a64ba-6014-4849-b4e7-d7c401b17422"
    );
    expect(a).toBe(b);
  });
});
