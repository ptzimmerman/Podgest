import { all, one, run } from "./db";
import {
  classifyApiKeyFailure,
  handlePermanentApiKeyFailure,
  type ApiKeyProvider,
} from "./api-key-alerts";
import {
  buildOpsFinishEmail,
  buildOpsStartEmail,
  sendOpsOwnerEmail,
} from "./ops-email";
import { isNoNewEpisodesError } from "./digest-episodes";

export interface OpsMonitorEnv {
  DB: D1Database;
  RESEND_API_KEY: string;
  CURSOR_API_KEY?: string;
  GITHUB_TOKEN?: string;
}

export type IncidentKind = "user_key" | "product" | "skip";

export interface OpsScanResult {
  scannedDigests: number;
  scannedPipelineFailures: number;
  userKeyIncidents: number;
  productIncidents: number;
  agentsDispatched: number;
  agentDispatchSkipped: number;
}

const LOOKBACK_HOURS = 48;
const PODGEST_REPO = "https://github.com/ptzimmerman/Podgest";

export function fingerprintError(error: string): string {
  return error
    .toLowerCase()
    .replace(/req_[a-z0-9]+/gi, "req_")
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "uuid")
    .replace(/\d{4}-\d{2}-\d{2}t[\d:.]+z/gi, "ts")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 240);
}

export function classifyOpsError(
  error: string,
  providerHint?: ApiKeyProvider
): { kind: IncidentKind; provider?: ApiKeyProvider } {
  const keyFailure = classifyApiKeyFailure(error, providerHint);
  if (keyFailure) return { kind: "user_key", provider: keyFailure.provider };
  return { kind: "product" };
}

export function isOpaqueFailure(error: string): boolean {
  const normalized = error.trim().toLowerCase();
  return (
    normalized === "digest generation failed. please try again later." ||
    normalized.endsWith(" failed")
  );
}

async function resolveFailureError(
  env: OpsMonitorEnv,
  error: string,
  userId: string | null
): Promise<string> {
  if (!userId || !isOpaqueFailure(error)) return error;
  const digest = await one<{ error_message: string | null }>(
    env.DB,
    `SELECT error_message FROM digests
     WHERE user_id = ? AND status = 'failed' AND error_message IS NOT NULL
     ORDER BY created_at DESC LIMIT 1`,
    userId
  );
  return digest?.error_message || error;
}

function lookbackIso(now = new Date()): string {
  return new Date(now.getTime() - LOOKBACK_HOURS * 60 * 60 * 1000).toISOString();
}

async function upsertIncident(
  env: OpsMonitorEnv,
  input: {
    fingerprint: string;
    kind: IncidentKind;
    source: string;
    userId: string | null;
    error: string;
    seenAt: string;
  }
): Promise<{ id: string; agentId: string | null; status: string }> {
  const existing = await one<{
    id: string;
    agent_id: string | null;
    status: string;
    last_seen_at: string;
  }>(
    env.DB,
    `SELECT id, agent_id, status, last_seen_at FROM ops_incidents WHERE fingerprint = ?`,
    input.fingerprint
  );
  if (existing) {
    if (input.seenAt > existing.last_seen_at) {
      await run(
        env.DB,
        `UPDATE ops_incidents
         SET last_seen_at = ?, occurrence_count = occurrence_count + 1,
             error_message = ?, user_id = COALESCE(?, user_id)
         WHERE id = ?`,
        input.seenAt,
        input.error.slice(0, 1000),
        input.userId,
        existing.id
      );
    }
    return { id: existing.id, agentId: existing.agent_id, status: existing.status };
  }

  const id = crypto.randomUUID();
  await run(
    env.DB,
    `INSERT INTO ops_incidents (
       id, fingerprint, kind, source, user_id, error_message,
       first_seen_at, last_seen_at, occurrence_count, status
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 'open')`,
    id,
    input.fingerprint,
    input.kind,
    input.source,
    input.userId,
    input.error.slice(0, 1000),
    input.seenAt,
    input.seenAt
  );
  return { id, agentId: null, status: "open" };
}

async function dispatchProductAgent(
  env: OpsMonitorEnv,
  incident: {
    id: string;
    fingerprint: string;
    source: string;
    error: string;
    occurrenceCount?: number;
  }
): Promise<"dispatched" | "skipped"> {
  if (!env.CURSOR_API_KEY) {
    console.error(JSON.stringify({
      message: "ops agent dispatch skipped: CURSOR_API_KEY is not configured",
      incident_id: incident.id,
      fingerprint: incident.fingerprint,
    }));
    return "skipped";
  }

  const prompt = [
    "A Podgest production error was detected by the ops monitor.",
    "Diagnose the failure, fix product bugs in this repository, add a regression test, and open a pull request.",
    "Do not deploy, do not merge, and do not change any user's API keys.",
    "If the error is only a user billing or expired-key problem, stop and say so without changing code.",
    "End with three lines: PROBLEM: ..., FIX: ..., PR: ...",
    "",
    `Source: ${incident.source}`,
    `Fingerprint: ${incident.fingerprint}`,
    `Error: ${incident.error}`,
  ].join("\n");

  const response = await fetch("https://api.cursor.com/v1/agents", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CURSOR_API_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: `Podgest ops: ${incident.fingerprint.slice(0, 60)}`,
      prompt: { text: prompt },
      repos: [{ url: PODGEST_REPO, startingRef: "main" }],
      autoCreatePR: true,
    }),
  });

  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Cursor agent launch failed: ${response.status} ${body.slice(0, 400)}`);
  }

  const payload = await response.json() as {
    agent?: { id?: string; url?: string };
    id?: string;
    url?: string;
  };
  const agentId = payload.agent?.id ?? payload.id ?? null;
  const agentUrl = payload.agent?.url ?? payload.url ?? null;
  await run(
    env.DB,
    `UPDATE ops_incidents
     SET agent_id = ?, agent_url = ?, agent_dispatched_at = ?, status = 'agent_dispatched'
     WHERE id = ?`,
    agentId,
    agentUrl,
    new Date().toISOString(),
    incident.id
  );
  console.error(JSON.stringify({
    message: "ops agent dispatched",
    incident_id: incident.id,
    agent_id: agentId,
    fingerprint: incident.fingerprint,
  }));
  try {
    await sendOpsOwnerEmail(env, buildOpsStartEmail({
      problem: incident.error,
      source: incident.source,
      agentUrl,
    }));
    await run(
      env.DB,
      `UPDATE ops_incidents SET start_email_sent_at = ? WHERE id = ?`,
      new Date().toISOString(),
      incident.id
    );
  } catch (error) {
    console.error(`[Ops] Start email failed: ${error}`);
  }
  return "dispatched";
}

const TERMINAL_AGENT_STATUSES = new Set([
  "FINISHED",
  "ERROR",
  "EXPIRED",
  "STOPPED",
  "FAILED",
]);

async function cursorGet(
  env: OpsMonitorEnv,
  path: string
): Promise<Record<string, unknown> | null> {
  if (!env.CURSOR_API_KEY) return null;
  const response = await fetch(`https://api.cursor.com${path}`, {
    headers: { Authorization: `Bearer ${env.CURSOR_API_KEY}` },
  });
  if (!response.ok) {
    console.error(`[Ops] Cursor ${path} failed: ${response.status}`);
    return null;
  }
  return await response.json() as Record<string, unknown>;
}

function lastAssistantText(conversation: Record<string, unknown> | null): string {
  const messages = Array.isArray(conversation?.messages) ? conversation.messages : [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { type?: string; text?: string };
    if (message?.type === "assistant_message" && message.text?.trim()) {
      return message.text.trim();
    }
  }
  return "The agent finished without a written summary.";
}

async function githubJson(
  env: OpsMonitorEnv,
  path: string
): Promise<Record<string, unknown> | null> {
  if (!env.GITHUB_TOKEN) return null;
  const response = await fetch(`https://api.github.com${path}`, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "podgest-ops-monitor",
    },
  });
  if (!response.ok) {
    console.error(`[Ops] GitHub ${path} failed: ${response.status}`);
    return null;
  }
  return await response.json() as Record<string, unknown>;
}

export async function resolveDeployStatus(
  env: OpsMonitorEnv,
  prUrl: string | null
): Promise<string> {
  if (!prUrl) return "Deployment did not go out. The agent did not open a pull request.";
  if (!env.GITHUB_TOKEN) {
    return `Deployment status unknown. Pull request: ${prUrl}`;
  }
  const match = prUrl.match(/github\.com\/[^/]+\/[^/]+\/pull\/(\d+)/);
  if (!match) return `Deployment status unknown. Pull request: ${prUrl}`;
  const pr = await githubJson(env, `/repos/ptzimmerman/Podgest/pulls/${match[1]}`);
  if (!pr) return `Deployment status unknown. Pull request: ${prUrl}`;
  if (pr.merged !== true) {
    return `Deployment did not go out. The pull request is still ${String(pr.state ?? "open")}.`;
  }
  const mergedAt = typeof pr.merged_at === "string" ? pr.merged_at : null;
  const runs = await githubJson(
    env,
    "/repos/ptzimmerman/Podgest/actions/workflows/deploy.yml/runs?branch=main&per_page=5"
  );
  const workflowRuns = Array.isArray(runs?.workflow_runs) ? runs.workflow_runs : [];
  const deploy = workflowRuns.find((entry) => {
    const run = entry as { created_at?: string; conclusion?: string | null; status?: string };
    return !mergedAt || (run.created_at ?? "") >= mergedAt;
  }) as { conclusion?: string | null; status?: string; html_url?: string } | undefined;
  if (!deploy) {
    return "The pull request merged, but no production deploy run was found yet.";
  }
  if (deploy.status !== "completed") {
    return `The pull request merged and production deploy is ${deploy.status ?? "running"}.`;
  }
  if (deploy.conclusion === "success") {
    return "Deployment went out. Production deploy succeeded.";
  }
  return `The pull request merged, but production deploy ${deploy.conclusion ?? "failed"}.`;
}

export async function followUpDispatchedAgents(env: OpsMonitorEnv): Promise<number> {
  const rows = await all<{
    id: string;
    source: string;
    error_message: string;
    agent_id: string;
    agent_url: string | null;
  }>(
    env.DB,
    `SELECT id, source, error_message, agent_id, agent_url
     FROM ops_incidents
     WHERE kind = 'product'
       AND agent_id IS NOT NULL
       AND finish_email_sent_at IS NULL
       AND status = 'agent_dispatched'`
  );

  let emailed = 0;
  for (const row of rows) {
    const agent = await cursorGet(env, `/v0/agents/${row.agent_id}`);
    const status = typeof agent?.status === "string" ? agent.status : "";
    if (!TERMINAL_AGENT_STATUSES.has(status)) continue;

    const conversation = await cursorGet(env, `/v0/agents/${row.agent_id}/conversation`);
    const target = (agent?.target ?? {}) as { prUrl?: string; url?: string };
    const prUrl = target.prUrl ?? null;
    const summary = typeof agent?.summary === "string" && agent.summary.trim()
      ? agent.summary.trim()
      : lastAssistantText(conversation);
    const deployStatus = await resolveDeployStatus(env, prUrl);
    const agentUrl = row.agent_url ?? target.url ?? null;

    await run(
      env.DB,
      `UPDATE ops_incidents
       SET agent_summary = ?, pr_url = ?, deploy_status = ?, finished_at = ?
       WHERE id = ?`,
      summary.slice(0, 4000),
      prUrl,
      deployStatus,
      new Date().toISOString(),
      row.id
    );

    try {
      await sendOpsOwnerEmail(env, buildOpsFinishEmail({
        problem: row.error_message,
        source: row.source,
        agentUrl,
        fix: summary,
        prUrl,
        deployStatus,
      }));
      await run(
        env.DB,
        `UPDATE ops_incidents SET finish_email_sent_at = ? WHERE id = ?`,
        new Date().toISOString(),
        row.id
      );
      emailed += 1;
    } catch (error) {
      console.error(`[Ops] Finish email failed: ${error}`);
    }
  }
  return emailed;
}

export async function recordOpsFailure(
  env: OpsMonitorEnv,
  input: {
    source: string;
    error: string;
    userId?: string | null;
    providerHint?: ApiKeyProvider;
    seenAt?: string;
  }
): Promise<IncidentKind> {
  const seenAt = input.seenAt ?? new Date().toISOString();
  if (isNoNewEpisodesError(input.error)) {
    console.log(JSON.stringify({
      message: "podgest_ops_skip",
      source: input.source,
      user_id: input.userId ?? null,
      error: input.error.slice(0, 500),
    }));
    return "skip";
  }

  const classified = classifyOpsError(input.error, input.providerHint);
  const fingerprint = `${classified.kind}:${fingerprintError(input.error)}`;
  console.error(JSON.stringify({
    message: "podgest_ops_failure",
    kind: classified.kind,
    source: input.source,
    user_id: input.userId ?? null,
    fingerprint,
    error: input.error.slice(0, 500),
  }));

  if (classified.kind === "user_key" && input.userId) {
    await handlePermanentApiKeyFailure(env, {
      userId: input.userId,
      error: input.error,
      providerHint: input.providerHint ?? classified.provider,
    }).catch((error) => {
      console.error(`[Ops] API-key handling failed: ${error}`);
    });
  }

  const incident = await upsertIncident(env, {
    fingerprint,
    kind: classified.kind,
    source: input.source,
    userId: input.userId ?? null,
    error: input.error,
    seenAt,
  });

  if (classified.kind === "user_key" && incident.status === "open") {
    await run(
      env.DB,
      `UPDATE ops_incidents SET status = 'notified' WHERE id = ?`,
      incident.id
    );
  }

  if (
    classified.kind === "product" &&
    !incident.agentId &&
    incident.status !== "agent_dispatched"
  ) {
    try {
      await dispatchProductAgent(env, {
        id: incident.id,
        fingerprint,
        source: input.source,
        error: input.error,
      });
    } catch (error) {
      console.error(`[Ops] Agent dispatch failed: ${error}`);
    }
  }

  return classified.kind;
}

export async function runOpsMonitor(env: OpsMonitorEnv): Promise<OpsScanResult> {
  const since = lookbackIso();
  const result: OpsScanResult = {
    scannedDigests: 0,
    scannedPipelineFailures: 0,
    userKeyIncidents: 0,
    productIncidents: 0,
    agentsDispatched: 0,
    agentDispatchSkipped: 0,
  };

  const failedDigests = await all<{
    id: string;
    user_id: string;
    error_message: string | null;
    created_at: string;
  }>(
    env.DB,
    `SELECT id, user_id, error_message, created_at
     FROM digests
     WHERE status = 'failed' AND created_at >= ? AND error_message IS NOT NULL
     ORDER BY created_at ASC`,
    since
  );
  result.scannedDigests = failedDigests.length;

  const seen = new Set<string>();
  for (const digest of failedDigests) {
    const error = digest.error_message ?? "digest failed";
    if (isNoNewEpisodesError(error)) continue;
    const key = `${digest.user_id}:${fingerprintError(error)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const before = await one<{ agent_id: string | null }>(
      env.DB,
      `SELECT agent_id FROM ops_incidents WHERE fingerprint = ?`,
      `${classifyOpsError(error).kind}:${fingerprintError(error)}`
    );
    const kind = await recordOpsFailure(env, {
      source: "digest",
      error,
      userId: digest.user_id,
      seenAt: digest.created_at,
    });
    if (kind === "user_key") result.userKeyIncidents += 1;
    else if (kind === "product") result.productIncidents += 1;
    const after = await one<{ agent_id: string | null; status: string }>(
      env.DB,
      `SELECT agent_id, status FROM ops_incidents WHERE fingerprint = ?`,
      `${kind}:${fingerprintError(error)}`
    );
    if (kind === "product") {
      if (after?.agent_id && after.agent_id !== before?.agent_id) result.agentsDispatched += 1;
      else if (!after?.agent_id) result.agentDispatchSkipped += 1;
    }
  }

  const pipelineFailures = await all<{
    step: string;
    error: string | null;
    details: string | null;
    created_at: string;
  }>(
    env.DB,
    `SELECT step, error, details, created_at
     FROM pipeline_logs
     WHERE status = 'failed' AND created_at >= ?
     ORDER BY created_at ASC`,
    since
  );
  result.scannedPipelineFailures = pipelineFailures.length;

  for (const row of pipelineFailures) {
    let details: { user_id?: string; error?: string; final_error?: string } = {};
    try {
      details = row.details ? JSON.parse(row.details) as typeof details : {};
    } catch {
      details = {};
    }
    const userId = details.user_id ?? null;
    const rawError = row.error || details.final_error || details.error || `${row.step} failed`;
    const error = await resolveFailureError(env, rawError, userId);
    if (isNoNewEpisodesError(error)) continue;
    const kind = classifyOpsError(error).kind;
    const fingerprint = `${kind}:${fingerprintError(error)}`;
    if (seen.has(fingerprint)) continue;
    seen.add(fingerprint);
    await recordOpsFailure(env, {
      source: `pipeline:${row.step}`,
      error,
      userId,
      seenAt: row.created_at,
    });
  }

  const finishEmails = await followUpDispatchedAgents(env);
  console.log(JSON.stringify({ message: "ops_monitor_scan", ...result, finishEmails, since }));
  return result;
}
