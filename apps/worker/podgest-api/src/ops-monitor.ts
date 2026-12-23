import { all, one, run } from "./db";
import {
  classifyApiKeyFailure,
  handlePermanentApiKeyFailure,
  type ApiKeyProvider,
} from "./api-key-alerts";

export interface OpsMonitorEnv {
  DB: D1Database;
  RESEND_API_KEY: string;
  CURSOR_API_KEY?: string;
}

export type IncidentKind = "user_key" | "product";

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
  return "dispatched";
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
    else result.productIncidents += 1;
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

  console.log(JSON.stringify({ message: "ops_monitor_scan", ...result, since }));
  return result;
}
