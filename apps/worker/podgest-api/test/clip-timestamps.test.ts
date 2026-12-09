import { describe, expect, it } from "vitest";
import {
  alignClipMarkers,
  buildTranscriptExcerpt,
  findClipTimestamps,
  shouldPairClipsByStory,
  type TranscriptSegment,
} from "../src/clip-timestamps";

describe("shouldPairClipsByStory", () => {
  it("uses story pairing when markers are non-sequential story ids", () => {
    expect(shouldPairClipsByStory([3, 1, 2], [1, 2, 3])).toBe(true);
  });

  it("uses order pairing when markers are 1..k but clips carry other story ids", () => {
    expect(shouldPairClipsByStory([1, 2, 3], [8, 9, 4])).toBe(false);
  });

  it("uses story pairing when markers and clips are the same 1..k set", () => {
    expect(shouldPairClipsByStory([1, 2, 3], [1, 2, 3])).toBe(true);
  });
});

describe("alignClipMarkers", () => {
  const clip = (episode: string) => ({ episode_id: episode, audio_url: `https://a/${episode}.mp3`, start_seconds: 1, end_seconds: 30 });

  it("plays each marker's own story even when the clip list is in a different order", () => {
    const script = "Octopus first: [CLIP:3] Then GTA: [CLIP:1] Then encryption: [CLIP:2]";
    const out = alignClipMarkers(script, [
      { storyIndex: 1, quote: "gta quote", resolved: clip("gta") },
      { storyIndex: 2, quote: "crypto quote", resolved: clip("crypto") },
      { storyIndex: 3, quote: "octopus quote", resolved: clip("octopus") },
    ]);
    expect(out.script).toBe("Octopus first: [CLIP:1] Then GTA: [CLIP:2] Then encryption: [CLIP:3]");
    expect(out.clips.map((c) => [c.marker_index, c.episode_id])).toEqual([
      [1, "octopus"],
      [2, "gta"],
      [3, "crypto"],
    ]);
  });

  it("does not treat ordinal [CLIP:1] as story 1 when clips carry real story ids", () => {
    // Live failure mode: host leads into cryptography, marker says [CLIP:1],
    // clips array entry 0 is story 8 (The Daily). Story pairing would play
    // whatever was labeled story 1 (octopus).
    const script =
      "Volz on secrecy: [CLIP:1] AI execs: [CLIP:2] Gaza filmmakers: [CLIP:3]";
    const out = alignClipMarkers(script, [
      { storyIndex: 8, quote: "encryption quote", resolved: clip("daily") },
      { storyIndex: 9, quote: "ai quote", resolved: clip("tyler") },
      { storyIndex: 10, quote: "gaza quote", resolved: clip("freshair") },
    ]);
    expect(out.clips.map((c) => c.episode_id)).toEqual(["daily", "tyler", "freshair"]);
  });

  it("narrates an unmatched quote instead of shifting later clips onto other shows", () => {
    const script = "A: [CLIP:1] B: [CLIP:2] C: [CLIP:3]";
    const out = alignClipMarkers(script, [
      { storyIndex: 1, quote: "first", resolved: clip("one") },
      { storyIndex: 2, quote: "second line", resolved: null },
      { storyIndex: 3, quote: "third", resolved: clip("three") },
    ]);
    expect(out.script).toBe('A: [CLIP:1] B: "second line" C: [CLIP:2]');
    expect(out.clips.map((c) => [c.marker_index, c.episode_id])).toEqual([
      [1, "one"],
      [2, "three"],
    ]);
  });

  it("drops a marker the model gave no clip for", () => {
    const out = alignClipMarkers("Here it is: [CLIP:4] and on.", []);
    expect(out.script).toBe("Here it is: and on.");
    expect(out.clips).toEqual([]);
  });
});

/** The matcher this change replaces. Kept so the real-episode test can show the old cut. */
function legacyFindClipTimestamps(
  quote: string,
  segments: TranscriptSegment[]
): { start: number; end: number } | null {
  if (!segments.length) return null;
  const quoteWords = quote.toLowerCase().replace(/[^\w\s]/g, "").trim().split(/\s+/).filter(Boolean);
  if (quoteWords.length < 4) return null;
  const wordEntries: Array<{ word: string; segIdx: number }> = [];
  for (let i = 0; i < segments.length; i++) {
    for (const w of segments[i].text.toLowerCase().replace(/[^\w\s]/g, "").trim().split(/\s+/).filter(Boolean)) {
      wordEntries.push({ word: w, segIdx: i });
    }
  }
  if (!wordEntries.length) return null;
  const matches: Array<{ score: number; startWordIdx: number; endWordIdx: number }> = [];
  const step = Math.max(1, Math.floor(wordEntries.length / 500));
  const scan = (startPos: number) => {
    let matched = 0;
    let quotePtr = 0;
    let lastMatchPos = startPos;
    for (let pos = startPos; pos < Math.min(startPos + quoteWords.length * 3, wordEntries.length); pos++) {
      if (quotePtr >= quoteWords.length) break;
      if (wordEntries[pos].word === quoteWords[quotePtr]) {
        matched++;
        quotePtr++;
        lastMatchPos = pos;
      }
    }
    return { score: matched / quoteWords.length, lastMatchPos };
  };
  for (let startPos = 0; startPos < wordEntries.length; startPos += step) {
    const { score, lastMatchPos } = scan(startPos);
    if (score >= 0.7) matches.push({ score, startWordIdx: startPos, endWordIdx: lastMatchPos });
  }
  if (step > 1) {
    for (const m of [...matches]) {
      for (let startPos = Math.max(0, m.startWordIdx - step); startPos < Math.min(wordEntries.length, m.startWordIdx + step); startPos++) {
        const { score, lastMatchPos } = scan(startPos);
        if (score >= 0.7) matches.push({ score, startWordIdx: startPos, endWordIdx: lastMatchPos });
      }
    }
  }
  if (!matches.length) return null;
  const best = matches.sort((a, b) => {
    const aTime = segments[wordEntries[a.startWordIdx].segIdx].start;
    const bTime = segments[wordEntries[b.startWordIdx].segIdx].start;
    const aIntro = aTime < 90 ? 1 : 0;
    const bIntro = bTime < 90 ? 1 : 0;
    if (aIntro !== bIntro) return aIntro - bIntro;
    return b.score - a.score;
  })[0];
  const start = Math.max(0, segments[wordEntries[best.startWordIdx].segIdx].start - 0.5);
  const end = Math.min(segments[wordEntries[best.endWordIdx].segIdx].end + 1, start + 25);
  return { start, end };
}

function seg(start: number, text: string, dur = 4): TranscriptSegment {
  return { start, end: start + dur, text };
}

describe("findClipTimestamps", () => {
  const promo = "A hiker vanishes from a mountain in Colorado. How can someone just disappear?";
  const early = [
    seg(0, "Welcome to the show."),
    seg(4, promo),
    seg(8, "I'm Lucy and this is the program about missing people and the families they leave behind."),
    seg(40, "Today we talk about a teacher who did not show up for school."),
    seg(80, "The search started the same afternoon and went on for a week."),
    seg(120, "Neighbors said he left for a meeting and never came home that night."),
    seg(124, "The detective reopened the file the following week."),
    seg(160, promo),
    seg(164, "After the break we pick up with the detective who reopened the file."),
  ];

  it("plays the early quote instead of the same promo later in the episode", () => {
    const quote = "a hiker vanishes from a mountain in colorado how can someone just disappear";
    const hit = findClipTimestamps(quote, early);
    expect(hit).not.toBeNull();
    expect(hit!.start).toBeLessThan(10);
    expect(hit!.end - hit!.start).toBeGreaterThanOrEqual(18);
    expect(hit!.end - hit!.start).toBeLessThanOrEqual(45);
    const legacy = legacyFindClipTimestamps(quote, early);
    expect(legacy).not.toBeNull();
    expect(legacy!.start).toBeGreaterThan(90);
  });

  it("starts at a later quote instead of the search window before it", () => {
    const quote = "neighbors said he left for a meeting and never came home that night the detective reopened the file";
    const hit = findClipTimestamps(quote, early);
    expect(hit).not.toBeNull();
    expect(hit!.start).toBeGreaterThan(110);
    expect(hit!.start).toBeLessThan(125);
    expect(hit!.end - hit!.start).toBeGreaterThanOrEqual(18);
  });

  it("still lands when one word in the quote is wrong", () => {
    const quote = "neighbors said he left for a picnic and never came home that night the detective reopened the file";
    const hit = findClipTimestamps(quote, early);
    expect(hit).not.toBeNull();
    expect(hit!.start).toBeGreaterThan(110);
    expect(hit!.start).toBeLessThan(125);
  });

  it("drops a quote that is not actually in the episode", () => {
    const quote = "the federal reserve raised rates and the ten year treasury sold off hard overnight";
    expect(findClipTimestamps(quote, early)).toBeNull();
  });
});

describe("buildTranscriptExcerpt", () => {
  it("includes a later window, not only the opening", () => {
    const segments: TranscriptSegment[] = [];
    for (let t = 0; t < 600; t += 10) {
      segments.push({ start: t, end: t + 9, text: `spoken at second ${t} about topic ${t}` });
    }
    const excerpt = buildTranscriptExcerpt({ text: "unused", segments });
    expect(excerpt).toContain("[~0s]");
    expect(excerpt).toMatch(/\[~2\d\ds\]/);
    expect(excerpt).toMatch(/\[~4\d\ds\]/);
    expect(excerpt.length).toBeLessThanOrEqual(4500);
  });
});
