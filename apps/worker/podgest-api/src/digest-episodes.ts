/** Default lookback matches the already-covered window so a missed day can still pick up uncovered episodes. */
export const DIGEST_LOOKBACK_HOURS = 168;
export const COVERED_DIGEST_LOOKBACK_DAYS = 7;

export const NO_NEW_EPISODES_ERROR =
  "No new episodes to cover - all recent episodes were in previous digests";

export function digestLookbackHours(requested?: number | null): number {
  if (typeof requested === "number" && Number.isFinite(requested) && requested > 0) {
    return requested;
  }
  return DIGEST_LOOKBACK_HOURS;
}

export function isNoNewEpisodesError(error: string | null | undefined): boolean {
  return (error ?? "").trim().toLowerCase() === NO_NEW_EPISODES_ERROR.toLowerCase();
}

export function coveredDigestCutoffDate(now = new Date()): string {
  return new Date(now.getTime() - COVERED_DIGEST_LOOKBACK_DAYS * 24 * 60 * 60 * 1000)
    .toISOString()
    .split("T")[0];
}

export function episodeLookbackCutoffIso(hoursBack: number, now = new Date()): string {
  return new Date(now.getTime() - hoursBack * 60 * 60 * 1000).toISOString();
}

export function selectEligibleDigestEpisodes<T extends {
  id: string;
  title: string;
  description?: string | null;
}>(
  episodes: T[],
  alreadyCovered: Set<string>,
  options: {
    force?: boolean;
    exclude?: (title: string, description: string) => boolean;
  } = {}
): T[] {
  let selected = episodes;
  if (!options.force) {
    selected = selected.filter((episode) => !alreadyCovered.has(episode.id));
  }
  if (options.exclude) {
    selected = selected.filter(
      (episode) => !options.exclude!(episode.title, episode.description || "")
    );
  }
  return selected;
}
