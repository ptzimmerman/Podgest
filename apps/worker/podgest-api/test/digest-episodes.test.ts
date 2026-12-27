import { describe, expect, it } from "vitest";
import {
  COVERED_DIGEST_LOOKBACK_DAYS,
  DIGEST_LOOKBACK_HOURS,
  NO_NEW_EPISODES_ERROR,
  coveredDigestCutoffDate,
  digestLookbackHours,
  episodeLookbackCutoffIso,
  isNoNewEpisodesError,
  selectEligibleDigestEpisodes,
} from "../src/digest-episodes";
import { USABLE_DIGEST_STATUSES } from "../src/digest-recovery";

const episode = (id: string, title: string, description = "") => ({
  id,
  title,
  description,
});

describe("digest episode selection", () => {
  it("looks back far enough to recover uncovered episodes from a missed day", () => {
    expect(DIGEST_LOOKBACK_HOURS).toBe(COVERED_DIGEST_LOOKBACK_DAYS * 24);
    expect(digestLookbackHours()).toBe(168);
    expect(digestLookbackHours(48)).toBe(48);

    const now = new Date("2026-12-27T12:00:00.000Z");
    const cutoff = episodeLookbackCutoffIso(DIGEST_LOOKBACK_HOURS, now);
    const published36HoursAgo = "2026-12-26T00:00:00.000Z";
    expect(published36HoursAgo >= cutoff).toBe(true);
    expect(coveredDigestCutoffDate(now)).toBe("2026-12-20");
  });

  it("keeps an uncovered episode that is older than 24 hours", () => {
    const selected = selectEligibleDigestEpisodes(
      [episode("weekly-1", "Monday interview")],
      new Set(["daily-1"]),
    );
    expect(selected.map((item) => item.id)).toEqual(["weekly-1"]);
  });

  it("drops episodes already covered in recent digests unless force is set", () => {
    const episodes = [
      episode("covered", "Yesterday's show"),
      episode("fresh", "Today's show"),
    ];
    const covered = new Set(["covered"]);

    expect(selectEligibleDigestEpisodes(episodes, covered).map((item) => item.id))
      .toEqual(["fresh"]);
    expect(selectEligibleDigestEpisodes(episodes, covered, { force: true }).map((item) => item.id))
      .toEqual(["covered", "fresh"]);
  });

  it("returns no eligible episodes when every recent episode was already covered", () => {
    const selected = selectEligibleDigestEpisodes(
      [episode("ep-1", "Show A"), episode("ep-2", "Show B")],
      new Set(["ep-1", "ep-2"]),
    );
    expect(selected).toEqual([]);
  });

  it("recognizes the production no-new-episodes error so it can be skipped", () => {
    expect(isNoNewEpisodesError(NO_NEW_EPISODES_ERROR)).toBe(true);
    expect(isNoNewEpisodesError("Claude API error: 401 - invalid x-api-key")).toBe(false);
  });

  it("treats a skipped digest as usable so the watchdog does not requeue it", () => {
    expect(USABLE_DIGEST_STATUSES).toContain("skipped");
  });
});
