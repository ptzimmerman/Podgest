// Clip matching for digest audio. Timestamps come from Whisper segments of the
// original enclosure, so the match has to start on the words that were quoted
// and run long enough to hear the point. A loose score plus "prefer after the
// intro" was landing on a different part of the episode, and a 25s cap was
// cutting the quote off.

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
}

const MIN_QUOTE_WORDS = 8;
const MIN_SCORE = 0.9;
const MAX_CLIP_SECONDS = 45;
const MIN_CLIP_SECONDS = 18;
const LEAD_IN_SECONDS = 1.5;

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^\w\s]/g, "")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
}

/**
 * Find a contiguous spoken span for a verbatim quote.
 * Returns null when the quote is not a tight match, so the digest falls back
 * to reading the line instead of playing the wrong part of the episode.
 */
export function findClipTimestamps(
  quote: string,
  segments: TranscriptSegment[]
): { start: number; end: number } | null {
  const quoteWords = wordsOf(quote);
  if (quoteWords.length < MIN_QUOTE_WORDS || segments.length === 0) return null;

  const wordEntries: Array<{ word: string; segIdx: number }> = [];
  for (let i = 0; i < segments.length; i++) {
    for (const word of wordsOf(segments[i].text)) {
      wordEntries.push({ word, segIdx: i });
    }
  }
  if (wordEntries.length === 0) return null;

  const maxGaps = Math.max(2, Math.round(quoteWords.length * 0.15));
  const spanLimit = quoteWords.length + maxGaps + 2;
  type Candidate = { score: number; gaps: number; startWordIdx: number; endWordIdx: number };
  const candidates: Candidate[] = [];

  for (let start = 0; start < wordEntries.length; start++) {
    if (wordEntries[start].word !== quoteWords[0]) continue;

    let q = 1;
    let pos = start + 1;
    let gaps = 0;
    let matched = 1;
    let endWordIdx = start;

    while (q < quoteWords.length && pos < wordEntries.length && pos - start <= spanLimit) {
      if (wordEntries[pos].word === quoteWords[q]) {
        matched++;
        endWordIdx = pos;
        q++;
        pos++;
        continue;
      }
      if (gaps >= maxGaps) break;
      // Whisper sometimes inserts or drops a word. Skip one side, then a substitution.
      if (pos + 1 < wordEntries.length && wordEntries[pos + 1].word === quoteWords[q]) {
        gaps++;
        pos++;
        continue;
      }
      if (q + 1 < quoteWords.length && wordEntries[pos].word === quoteWords[q + 1]) {
        gaps++;
        q++;
        continue;
      }
      gaps++;
      q++;
      pos++;
    }

    const score = matched / quoteWords.length;
    if (score >= MIN_SCORE && gaps <= maxGaps) {
      candidates.push({ score, gaps, startWordIdx: start, endWordIdx });
    }
  }

  if (candidates.length === 0) return null;

  // Tightest match wins. An earlier exact match beats a later looser one.
  candidates.sort(
    (a, b) => b.score - a.score || a.gaps - b.gaps || a.startWordIdx - b.startWordIdx
  );
  const best = candidates[0];
  const startSeg = wordEntries[best.startWordIdx].segIdx;
  const endSeg = wordEntries[best.endWordIdx].segIdx;
  const fileEnd = segments[segments.length - 1].end;

  let start = Math.max(0, segments[startSeg].start - LEAD_IN_SECONDS);
  let end = Math.min(fileEnd, segments[endSeg].end + 2);
  let ext = endSeg;
  while (ext + 1 < segments.length && segments[ext + 1].end - start < MAX_CLIP_SECONDS) {
    ext++;
    end = Math.min(fileEnd, segments[ext].end + 0.8);
  }
  if (end - start < MIN_CLIP_SECONDS) {
    end = Math.min(fileEnd, start + MIN_CLIP_SECONDS);
  }
  if (end - start > MAX_CLIP_SECONDS) {
    end = start + MAX_CLIP_SECONDS;
  }
  if (end <= start) return null;

  console.log(
    `[findClipTimestamps] score=${best.score.toFixed(3)} gaps=${best.gaps} time=${start.toFixed(1)}s-${end.toFixed(1)}s candidates=${candidates.length}`
  );
  return { start, end };
}

export interface ClipCandidate<T> {
  /** Story number the model put in [CLIP:N]. */
  storyIndex: number;
  quote: string;
  resolved: T | null;
}

/**
 * Decide whether [CLIP:N] numbers are real story ids or just 1..k ordinals.
 *
 * The model is told N = story number, but it often writes [CLIP:1], [CLIP:2]…
 * in appearance order while putting the real story ids only in the clips
 * array. Pairing those ordinals to story 1 / story 2 audio is what made
 * cutaways play the wrong show (e.g. octopus audio under a cryptography
 * lead-in). Use story pairing only when the marker set matches the clip
 * story set; otherwise consume clips in array order.
 */
export function shouldPairClipsByStory(
  markerNums: number[],
  storyIndexes: number[]
): boolean {
  if (markerNums.length === 0 || storyIndexes.length === 0) return false;
  const stories = new Set(storyIndexes);
  if (!markerNums.every((n) => stories.has(n))) return false;
  const sequential = markerNums.every((n, i) => n === i + 1);
  if (!sequential) return true;
  const sortedMarkers = [...markerNums].sort((a, b) => a - b);
  const sortedStories = [...storyIndexes].sort((a, b) => a - b);
  return sortedMarkers.join(",") === sortedStories.join(",");
}

function takeCandidate<T>(
  candidate: ClipCandidate<T>,
  clips: Array<T & { marker_index: number; quote: string }>
): string {
  if (candidate.resolved) {
    const marker = clips.length + 1;
    clips.push({
      ...candidate.resolved,
      marker_index: marker,
      quote: candidate.quote,
    });
    return `[CLIP:${marker}]`;
  }
  return candidate.quote.trim() ? ` "${candidate.quote.trim()}" ` : " ";
}

/**
 * Pin each script cutaway to the right resolved clip, then renumber markers
 * 1..k so the audio builder can only play clip k at [CLIP:k].
 *
 * Unresolved clips become narrated quotes (or drop) so they never shift a
 * later cutaway onto another show's audio.
 */
export function alignClipMarkers<T>(
  script: string,
  candidates: ClipCandidate<T>[]
): { script: string; clips: Array<T & { marker_index: number; quote: string }> } {
  const markerNums = [...script.matchAll(/\[CLIP:(\d+)\]/g)].map((m) => Number(m[1]));
  const pairByStory = shouldPairClipsByStory(
    markerNums,
    candidates.map((c) => c.storyIndex)
  );
  const used = new Set<number>();
  const clips: Array<T & { marker_index: number; quote: string }> = [];
  let orderIdx = 0;

  const rewritten = script.replace(/\[CLIP:(\d+)\]/g, (_match, raw: string) => {
    const story = Number(raw);

    if (pairByStory) {
      let fallback: ClipCandidate<T> | null = null;
      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i];
        if (used.has(i) || candidate.storyIndex !== story) continue;
        if (candidate.resolved) {
          used.add(i);
          return takeCandidate(candidate, clips);
        }
        if (!fallback) {
          fallback = candidate;
          used.add(i);
        }
      }
      return fallback ? takeCandidate(fallback, clips) : " ";
    }

    // Ordinal markers: k-th cutaway plays the k-th clips[] entry (by episode_id).
    while (orderIdx < candidates.length) {
      const i = orderIdx++;
      if (used.has(i)) continue;
      used.add(i);
      return takeCandidate(candidates[i], clips);
    }
    return " ";
  });
  return { script: rewritten.replace(/[ \t]{2,}/g, " "), clips };
}

/** Opening, middle, and late windows so a quote can come from the episode, not only its first minute. */
export function buildTranscriptExcerpt(
  transcript: { text?: string; segments?: TranscriptSegment[] } | null | undefined
): string {
  const segments = transcript?.segments ?? [];
  if (segments.length === 0) return (transcript?.text ?? "").slice(0, 4500);

  const duration = segments[segments.length - 1].end || 0;
  const anchors = [0, duration * 0.35, duration * 0.7];
  const seen = new Set<number>();
  const parts: string[] = [];

  for (const anchor of anchors) {
    let i = segments.findIndex((s) => s.start >= anchor);
    if (i < 0) i = Math.max(0, segments.length - 14);
    if (seen.has(i)) continue;
    seen.add(i);
    const slice = segments.slice(i, i + 14);
    const text = slice
      .map((s) => s.text.trim())
      .filter(Boolean)
      .join(" ")
      .replace(/\s+/g, " ");
    if (!text) continue;
    parts.push(`[~${Math.round(slice[0].start)}s] ${text}`);
  }

  return parts.join("\n\n").slice(0, 4500);
}
