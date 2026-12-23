/**
 * Trakt.tv API Client
 * Handles authentication, rate limiting, and API communication
 */

import axios, { AxiosInstance, AxiosError } from 'axios';
import {
  TraktConfig,
  TraktTokens,
  TraktUser,
  TraktMovie,
  TraktShow,
  TraktWatchedMovie,
  TraktWatchedShow,
  TraktScrobbleItem,
  TraktScrobbleResponse,
  TraktSyncRequest,
  TraktSyncResult,
  TraktUserStats,
  TraktProgress,
  TraktAPIError,
  TraktDeviceCode,
  TraktDevicePollResult,
} from './types.js';
import {
  TRAKT_OAUTH_URL,
  TRAKT_API_TIMEOUT,
  TRAKT_INITIAL_RATE_LIMIT_DELAY,
  TRAKT_DEFAULT_RETRY_AFTER,
  TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER,
  TRAKT_DEVICE_CODE_PATH,
  TRAKT_DEVICE_TOKEN_PATH,
} from './constants.js';
import { sleep } from '../shared/utils.js';

export interface TraktSearchResult {
  type: string;
  score: number;
  movie?: TraktMovie;
  show?: TraktShow;
}

export class TraktClient {
  private config: TraktConfig;
  private http: AxiosInstance;
  private rateLimitDelay: number = TRAKT_INITIAL_RATE_LIMIT_DELAY;
  private lastRequestTime: number = 0;
  private refreshInFlight?: Promise<TraktTokens>;
  private readonly onTokens?: (tokens: TraktTokens) => void;

  /**
   * @param onTokens called whenever new tokens are obtained (authentication or
   *   refresh), so they can be persisted across restarts.
   */
  constructor(config: TraktConfig, onTokens?: (tokens: TraktTokens) => void) {
    this.config = config;
    this.onTokens = onTokens;
    this.http = axios.create({
      baseURL: config.baseUrl,
      timeout: TRAKT_API_TIMEOUT,
      headers: {
        'Content-Type': 'application/json',
        'trakt-api-version': '2',
        'trakt-api-key': config.clientId,
        'User-Agent': 'PlexMCPServer/1.0'
      }
    });

    this.setupInterceptors();
  }

  private setupInterceptors(): void {
    // Request interceptor for authentication and rate limiting
    this.http.interceptors.request.use(async (config) => {
      // Rate limiting - ensure we don't exceed limits
      const now = Date.now();
      const timeSinceLastRequest = now - this.lastRequestTime;
      if (timeSinceLastRequest < this.rateLimitDelay) {
        await sleep(this.rateLimitDelay - timeSinceLastRequest);
      }
      this.lastRequestTime = Date.now();

      // Add authorization header if we have a token
      if (this.config.accessToken) {
        config.headers = config.headers || {};
        config.headers.Authorization = `Bearer ${this.config.accessToken}`;
      }

      return config;
    });

    // Response interceptor for error handling and token refresh
    this.http.interceptors.response.use(
      (response) => response,
      async (error: AxiosError) => {
        if (error.response?.status === 429) {
          // Rate limited - increase delay and retry
          const retryAfter = parseInt(error.response.headers['retry-after'] || String(TRAKT_DEFAULT_RETRY_AFTER));
          this.rateLimitDelay = Math.max(this.rateLimitDelay * TRAKT_RATE_LIMIT_BACKOFF_MULTIPLIER, retryAfter * 1000);

          console.warn(`Trakt rate limit hit. Waiting ${retryAfter}s before retry. New delay: ${this.rateLimitDelay}ms`);

          await sleep(retryAfter * 1000);
          return this.http.request(error.config!);
        }

        if (error.response?.status === 401) {
          // Unauthorized - try to refresh token. Never for the OAuth calls
          // themselves: a 401 there would wait on its own refresh forever.
          const isOAuthCall = error.config?.url?.startsWith('/oauth/') ?? false;
          if (this.config.refreshToken && !isOAuthCall) {
            try {
              await this.refreshAccessToken();
              // Retry the original request with new token
              if (error.config) {
                error.config.headers = error.config.headers || {};
                error.config.headers.Authorization = `Bearer ${this.config.accessToken}`;
                return this.http.request(error.config);
              }
            } catch (refreshError) {
              throw new Error('Token refresh failed. Re-authentication required.');
            }
          }
        }

        // Handle other errors
        if (error.response?.data) {
          const traktError = error.response.data as TraktAPIError;
          throw new Error(`Trakt API Error: ${traktError.error_description || traktError.error}`);
        }

        throw error;
      }
    );
  }

  /**
   * Generate OAuth authorization URL
   */
  generateAuthUrl(state?: string): string {
    const params = new URLSearchParams({
      response_type: 'code',
      client_id: this.config.clientId,
      redirect_uri: this.config.redirectUri,
      state: state || 'default'
    });

    return `${TRAKT_OAUTH_URL}?${params.toString()}`;
  }

  /**
   * Start the device authorization flow.
   * Returns the user-facing code and the page where it must be entered.
   */
  async requestDeviceCode(): Promise<TraktDeviceCode> {
    try {
      const response = await axios.post<TraktDeviceCode>(
        `${this.config.baseUrl}${TRAKT_DEVICE_CODE_PATH}`,
        { client_id: this.config.clientId },
        { timeout: TRAKT_API_TIMEOUT, headers: { 'Content-Type': 'application/json' } }
      );
      return response.data;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Device code request failed: ${msg}`);
    }
  }

  /**
   * Poll once for the tokens belonging to a device code.
   *
   * Deliberately bypasses the shared axios instance: its response interceptor
   * turns every non-2xx into a throw, but here the non-2xx codes *are* the
   * protocol (400 = still waiting, 410 = expired, ...).
   */
  async pollDeviceToken(deviceCode: string): Promise<TraktDevicePollResult> {
    const response = await axios.post<TraktTokens>(
      `${this.config.baseUrl}${TRAKT_DEVICE_TOKEN_PATH}`,
      {
        code: deviceCode,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
      },
      {
        timeout: TRAKT_API_TIMEOUT,
        headers: { 'Content-Type': 'application/json' },
        validateStatus: () => true,
      }
    );

    switch (response.status) {
      case 200: {
        const tokens = response.data;
        tokens.created_at = Math.floor(Date.now() / 1000);
        this.storeTokens(tokens);
        return { status: 'authorized', tokens };
      }
      case 400:
      case 429:
        // 400 = authorization_pending, 429 = polling too fast. Both mean "wait".
        return { status: 'pending' };
      case 409:
        return { status: 'used' };
      case 410:
        return { status: 'expired' };
      case 418:
        return { status: 'denied' };
      default:
        throw new Error(`Device token poll failed with status ${response.status}`);
    }
  }

  /**
   * Exchange authorization code for access token
   */
  async exchangeCodeForToken(code: string): Promise<TraktTokens> {
    try {
      const response = await this.http.post<TraktTokens>('/oauth/token', {
        code,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        grant_type: 'authorization_code'
      });

      const tokens = response.data;
      tokens.created_at = Math.floor(Date.now() / 1000);

      this.storeTokens(tokens);

      return tokens;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Token exchange failed: ${msg}`);
    }
  }

  /**
   * Refresh access token using refresh token
   */
  async refreshAccessToken(): Promise<TraktTokens> {
    if (!this.config.refreshToken) {
      throw new Error('No refresh token available');
    }

    // Trakt invalidates a refresh token once used: concurrent 401s must share
    // a single refresh instead of each spending the same token.
    if (!this.refreshInFlight) {
      this.refreshInFlight = this.doRefresh(this.config.refreshToken).finally(() => {
        this.refreshInFlight = undefined;
      });
    }
    return this.refreshInFlight;
  }

  private async doRefresh(refreshToken: string): Promise<TraktTokens> {
    try {
      const response = await this.http.post<TraktTokens>('/oauth/token', {
        refresh_token: refreshToken,
        client_id: this.config.clientId,
        client_secret: this.config.clientSecret,
        redirect_uri: this.config.redirectUri,
        grant_type: 'refresh_token'
      });

      const tokens = response.data;
      tokens.created_at = Math.floor(Date.now() / 1000);
      this.storeTokens(tokens);

      return tokens;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Token refresh failed: ${msg}`);
    }
  }

  private storeTokens(tokens: TraktTokens): void {
    this.config.accessToken = tokens.access_token;
    this.config.refreshToken = tokens.refresh_token;
    this.onTokens?.(tokens);
  }

  /**
   * Get current user information
   */
  async getCurrentUser(): Promise<TraktUser> {
    const response = await this.http.get<TraktUser>('/users/me');
    return response.data;
  }

  /**
   * Get user's watched movies
   */
  async getWatchedMovies(): Promise<TraktWatchedMovie[]> {
    const response = await this.http.get<TraktWatchedMovie[]>('/sync/watched/movies');
    return response.data;
  }

  /**
   * Get user's watched shows
   */
  async getWatchedShows(): Promise<TraktWatchedShow[]> {
    const response = await this.http.get<TraktWatchedShow[]>('/sync/watched/shows');
    return response.data;
  }

  /**
   * Get user statistics
   */
  async getUserStats(): Promise<TraktUserStats> {
    const response = await this.http.get<TraktUserStats>('/users/me/stats');
    return response.data;
  }

  /**
   * Get watching progress
   */
  async getWatchingProgress(): Promise<TraktProgress[]> {
    const response = await this.http.get<TraktProgress[]>('/sync/playback');
    return response.data;
  }

  /**
   * Sync watched movies to Trakt
   */
  async syncWatchedMovies(movies: TraktSyncRequest['movies']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      movies
    });
    return response.data;
  }

  /**
   * Sync watched shows to Trakt
   */
  async syncWatchedShows(shows: TraktSyncRequest['shows']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      shows
    });
    return response.data;
  }

  /**
   * Sync watched episodes to Trakt
   */
  async syncWatchedEpisodes(episodes: TraktSyncRequest['episodes']): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history', {
      episodes
    });
    return response.data;
  }

  /**
   * Start scrobbling (watching started)
   */
  async scrobbleStart(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/start', item);
    return response.data;
  }

  /**
   * Pause scrobbling (watching paused)
   */
  async scrobblePause(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/pause', item);
    return response.data;
  }

  /**
   * Stop scrobbling (watching stopped/finished)
   */
  async scrobbleStop(item: TraktScrobbleItem): Promise<TraktScrobbleResponse> {
    const response = await this.http.post<TraktScrobbleResponse>('/scrobble/stop', item);
    return response.data;
  }

  /**
   * Remove items from watch history
   */
  async removeFromHistory(request: TraktSyncRequest): Promise<TraktSyncResult> {
    const response = await this.http.post<TraktSyncResult>('/sync/history/remove', request);
    return response.data;
  }

  /**
   * Search for movies/shows on Trakt
   */
  async search(query: string, type?: 'movie' | 'show', year?: number): Promise<TraktSearchResult[]> {
    const params = new URLSearchParams({ query });
    if (type) params.append('type', type);
    if (year) params.append('year', year.toString());

    const response = await this.http.get(`/search/${type || 'movie,show'}?${params.toString()}`);
    return response.data;
  }

  /**
   * Get movie details by Trakt ID
   */
  async getMovie(id: string | number): Promise<TraktMovie> {
    const response = await this.http.get(`/movies/${id}?extended=full`);
    return response.data;
  }

  /**
   * Get show details by Trakt ID
   */
  async getShow(id: string | number): Promise<TraktShow> {
    const response = await this.http.get(`/shows/${id}?extended=full`);
    return response.data;
  }

  /**
   * Test API connection and authentication
   */
  async testConnection(): Promise<{ success: boolean; user?: TraktUser; error?: string }> {
    try {
      if (!this.config.accessToken) {
        return { success: false, error: 'No access token configured' };
      }

      const user = await this.getCurrentUser();
      return { success: true, user };
    } catch (error) {
      return { 
        success: false, 
        error: error instanceof Error ? error.message : 'Unknown error' 
      };
    }
  }

  /**
   * Update configuration (for token updates)
   */
  updateConfig(updates: Partial<TraktConfig>): void {
    this.config = { ...this.config, ...updates };
  }

  /**
   * Get current configuration (excluding sensitive data)
   */
  getConfig(): Omit<TraktConfig, 'clientSecret' | 'accessToken' | 'refreshToken'> {
    const { clientSecret, accessToken, refreshToken, ...safeConfig } = this.config;
    return safeConfig;
  }
}