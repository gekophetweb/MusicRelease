export type ProviderName = "spotify" | "tidal";

export interface NormalizedArtist {
  providerId: string;
  name: string;
  imageUrl?: string;
}

export interface NormalizedRelease {
  providerId: string;
  title: string;
  /** The provider's own value, e.g. 'single', 'album', 'EP', 'SINGLE' */
  rawType: string;
  /** As given by the provider: 'YYYY' | 'YYYY-MM' | 'YYYY-MM-DD' */
  releaseDate: string;
  coverUrl?: string;
  url: string;
  totalTracks?: number;
  artistProviderIds: string[];
}

export interface MusicProvider {
  name: ProviderName;
  /**
   * Pages per release group to fetch the first time an artist is synced (unset: every page). Keeps a new
   * library from using up the provider's request quota; later syncs fetch one page.
   */
  firstSyncMaxPages?: number;
  /**
   * Most never-synced artists to fetch in one sync (unset: all). A big new library is spread over several
   * syncs instead of using up the quota at once; artists synced before are always checked.
   */
  newArtistsPerRun?: number;
  /** Most artists fetched at once in a sync (unset: 5). Lower it for a provider that refuses bursts with 429. */
  artistConcurrency?: number;
  /** All artists the user follows (every page). */
  getFollowedArtists(token: string): Promise<NormalizedArtist[]>;
  getArtistReleases(token: string, artistProviderId: string, opts?: { maxPages?: number }): Promise<NormalizedRelease[]>;
}
