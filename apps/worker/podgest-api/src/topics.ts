import { aiFetch } from "./ai-gateway";

export interface TopicExtractionResult {
  topics: string[];
  themes: string[];
  summary: string;
  key_points: string[];
  sentiment: "positive" | "negative" | "neutral" | "mixed";
}

export const TOPIC_CHEAP_MODEL = "claude-haiku-5-5";
export const TOPIC_FALLBACK_MODEL = "claude-sonnet-5";

const SENTIMENTS = new Set(["positive", "negative", "neutral", "mixed"]);

const TOPIC_SYSTEM_PROMPT = `You are an expert at analyzing podcast transcripts. Extract structured information from the transcript provided.

Return a JSON object with exactly this structure:
{
  "topics": ["topic1", "topic2", ...],  // Main topics discussed (5-10 items)
  "themes": ["theme1", "theme2", ...],  // Broader themes (3-5 items)
  "summary": "A 2-3 sentence summary of the episode",
  "key_points": ["point1", "point2", ...],  // Key takeaways (3-7 items)
  "sentiment": "positive" | "negative" | "neutral" | "mixed"
}

Be specific with topics (e.g., "Federal Reserve interest rate policy" not just "economics").
Keep the summary concise but informative.
IMPORTANT: Return ONLY the raw JSON object. Do NOT wrap it in markdown code fences. Do NOT include any text before or after the JSON.`;

const FALLBACK_RESULT: TopicExtractionResult = {
  topics: ["Unable to extract topics"],
  themes: ["Unknown"],
  summary: "Topic extraction failed - raw response stored",
  key_points: [],
  sentiment: "neutral",
};

function stripFences(text: string): string {
  let jsonText = text.trim();
  if (jsonText.startsWith("```json")) jsonText = jsonText.slice(7);
  else if (jsonText.startsWith("```")) jsonText = jsonText.slice(3);
  if (jsonText.endsWith("```")) jsonText = jsonText.slice(0, -3);
  return jsonText.trim();
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const items = value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter(Boolean);
  return items;
}

/** Parse and validate a topic-extraction model response. Null means retry. */
export function parseTopicExtraction(text: string): TopicExtractionResult | null {
  try {
    const parsed = JSON.parse(stripFences(text)) as Record<string, unknown>;
    const topics = stringList(parsed.topics);
    const themes = stringList(parsed.themes);
    const keyPoints = stringList(parsed.key_points);
    const summary = typeof parsed.summary === "string" ? parsed.summary.trim() : "";
    const sentiment = typeof parsed.sentiment === "string" ? parsed.sentiment : "";
    if (!topics || topics.length === 0) return null;
    if (!themes || !keyPoints) return null;
    if (!summary) return null;
    if (!SENTIMENTS.has(sentiment)) return null;
    return {
      topics,
      themes,
      summary,
      key_points: keyPoints,
      sentiment: sentiment as TopicExtractionResult["sentiment"],
    };
  } catch {
    return null;
  }
}

function textFromAnthropicBody(data: {
  content?: Array<{ type: string; text?: string }>;
}): string | null {
  const text = (data.content ?? [])
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text || null;
}

async function requestTopics(
  model: string,
  transcriptText: string,
  apiKey: string,
  keyUserId?: string
): Promise<TopicExtractionResult | null> {
  const maxChars = 100_000;
  const text = transcriptText.length > maxChars
    ? `${transcriptText.substring(0, maxChars)}\n\n[Transcript truncated...]`
    : transcriptText;

  const response = await aiFetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
    },
    body: JSON.stringify({
      model,
      max_tokens: 2048,
      // Haiku 5.5 and Sonnet 5 think by default; thinking counts against
      // max_tokens. Extraction only needs the JSON object.
      thinking: { type: "disabled" },
      system: TOPIC_SYSTEM_PROMPT,
      messages: [
        {
          role: "user",
          content: `Analyze this podcast transcript and extract topics:\n\n${text}`,
        },
      ],
    }),
  }, { billing: "byok", user_id: keyUserId, purpose: "topics" });

  if (!response.ok) {
    const err = await response.text();
    console.error(`[Topics] ${model} HTTP ${response.status}: ${err.slice(0, 300)}`);
    return null;
  }

  const data = await response.json() as {
    content?: Array<{ type: string; text?: string }>;
  };
  const raw = textFromAnthropicBody(data);
  if (!raw) {
    console.error(`[Topics] ${model} returned no text content`);
    return null;
  }
  const parsed = parseTopicExtraction(raw);
  if (!parsed) {
    console.error(`[Topics] ${model} returned unusable JSON: ${raw.slice(0, 300)}`);
  }
  return parsed;
}

/**
 * Extract episode topics on Haiku 5.5. If that response is missing, invalid,
 * or fails the schema check, retry once on Sonnet 5. A second failure stores
 * the historical fallback object so the episode is not left without a row.
 */
export async function callClaudeForTopics(
  transcriptText: string,
  apiKey: string,
  keyUserId?: string
): Promise<TopicExtractionResult> {
  const cheap = await requestTopics(TOPIC_CHEAP_MODEL, transcriptText, apiKey, keyUserId);
  if (cheap) {
    console.log(`[Topics] ${TOPIC_CHEAP_MODEL} succeeded`);
    return cheap;
  }
  console.warn(`[Topics] ${TOPIC_CHEAP_MODEL} failed; retrying ${TOPIC_FALLBACK_MODEL}`);
  const fallback = await requestTopics(TOPIC_FALLBACK_MODEL, transcriptText, apiKey, keyUserId);
  if (fallback) {
    console.log(`[Topics] ${TOPIC_FALLBACK_MODEL} retry succeeded`);
    return fallback;
  }
  return FALLBACK_RESULT;
}
