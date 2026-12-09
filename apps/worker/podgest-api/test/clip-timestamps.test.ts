import { describe, expect, it } from "vitest";
import {
  buildTranscriptExcerpt,
  findClipTimestamps,
  type TranscriptSegment,
} from "../src/clip-timestamps";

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
