const FROM_ADDRESS = "Podgest Alerts <alerts@investing.lostnomadbrewing.com>";
export const OPS_OWNER_EMAIL = "peter.t.zimmerman@gmail.com";

export interface OpsEmailEnv {
  RESEND_API_KEY: string;
}

export interface OpsStartEmailInput {
  problem: string;
  source: string;
  agentUrl: string | null;
}

export interface OpsFinishEmailInput {
  problem: string;
  source: string;
  agentUrl: string | null;
  fix: string;
  prUrl: string | null;
  deployStatus: string;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => ({
    "&": "&amp;",
    "<": "&lt;",
    ">": "&gt;",
    '"': "&quot;",
    "'": "&#039;",
  })[character] ?? character);
}

export function buildOpsStartEmail(input: OpsStartEmailInput): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = "Podgest SRE agent started";
  const text = [
    "A Podgest SRE agent started.",
    "",
    `Problem: ${input.problem}`,
    `Source: ${input.source}`,
    `Agent: ${input.agentUrl ?? "not available"}`,
    "Fix: not yet — the agent is still working.",
    "Deployment: not yet.",
    "",
    "You will get a second email when the agent finishes.",
  ].join("\n");
  const html = `
    <p>A Podgest SRE agent started.</p>
    <p><strong>Problem:</strong> ${escapeHtml(input.problem)}<br>
      <strong>Source:</strong> ${escapeHtml(input.source)}<br>
      <strong>Agent:</strong> ${input.agentUrl ? `<a href="${escapeHtml(input.agentUrl)}">${escapeHtml(input.agentUrl)}</a>` : "not available"}<br>
      <strong>Fix:</strong> not yet — the agent is still working.<br>
      <strong>Deployment:</strong> not yet.</p>
    <p>You will get a second email when the agent finishes.</p>`;
  return { subject, text, html };
}

export function buildOpsFinishEmail(input: OpsFinishEmailInput): {
  subject: string;
  text: string;
  html: string;
} {
  const subject = "Podgest SRE agent finished";
  const text = [
    "A Podgest SRE agent finished.",
    "",
    `Problem: ${input.problem}`,
    `Source: ${input.source}`,
    `Fix: ${input.fix}`,
    `Pull request: ${input.prUrl ?? "none"}`,
    `Deployment: ${input.deployStatus}`,
    `Agent: ${input.agentUrl ?? "not available"}`,
  ].join("\n");
  const html = `
    <p>A Podgest SRE agent finished.</p>
    <p><strong>Problem:</strong> ${escapeHtml(input.problem)}<br>
      <strong>Source:</strong> ${escapeHtml(input.source)}<br>
      <strong>Fix:</strong> ${escapeHtml(input.fix)}<br>
      <strong>Pull request:</strong> ${input.prUrl ? `<a href="${escapeHtml(input.prUrl)}">${escapeHtml(input.prUrl)}</a>` : "none"}<br>
      <strong>Deployment:</strong> ${escapeHtml(input.deployStatus)}<br>
      <strong>Agent:</strong> ${input.agentUrl ? `<a href="${escapeHtml(input.agentUrl)}">${escapeHtml(input.agentUrl)}</a>` : "not available"}</p>`;
  return { subject, text, html };
}

export async function sendOpsOwnerEmail(
  env: OpsEmailEnv,
  message: { subject: string; text: string; html: string }
): Promise<void> {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.RESEND_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      from: FROM_ADDRESS,
      to: [OPS_OWNER_EMAIL],
      subject: message.subject,
      text: message.text,
      html: message.html,
    }),
  });
  if (!response.ok) {
    throw new Error(`Resend ${response.status}: ${(await response.text()).slice(0, 500)}`);
  }
}
