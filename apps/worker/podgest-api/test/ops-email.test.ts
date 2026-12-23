import { describe, expect, it } from "vitest";
import { buildOpsFinishEmail, buildOpsStartEmail } from "../src/ops-email";
import { resolveDeployStatus } from "../src/ops-monitor";

describe("SRE owner emails", () => {
  it("start email names the problem and says the fix is not ready", () => {
    const email = buildOpsStartEmail({
      problem: "Cannot read properties of undefined (reading 'clips')",
      source: "digest",
      agentUrl: "https://cursor.com/agents/bc-example",
    });
    expect(email.subject).toBe("Podgest SRE agent started");
    expect(email.text).toContain("Cannot read properties of undefined (reading 'clips')");
    expect(email.text).toContain("Fix: not yet");
    expect(email.text).toContain("Deployment: not yet");
  });

  it("finish email includes the fix and whether production deployed", () => {
    const email = buildOpsFinishEmail({
      problem: "clip timestamps missed the quote",
      source: "digest",
      agentUrl: "https://cursor.com/agents/bc-example",
      fix: "Pinned each clip to its own story window.",
      prUrl: "https://github.com/ptzimmerman/Podgest/pull/99",
      deployStatus: "Deployment did not go out. The pull request is still open.",
    });
    expect(email.subject).toBe("Podgest SRE agent finished");
    expect(email.text).toContain("Pinned each clip to its own story window.");
    expect(email.text).toContain("Deployment did not go out");
    expect(email.text).toContain("https://github.com/ptzimmerman/Podgest/pull/99");
  });

  it("reports that deployment did not go out when no pull request exists", async () => {
    await expect(resolveDeployStatus({
      DB: {} as D1Database,
      RESEND_API_KEY: "test",
    }, null)).resolves.toContain("did not open a pull request");
  });
});
