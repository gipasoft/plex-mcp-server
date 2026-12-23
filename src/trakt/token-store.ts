/**
 * Persists Trakt OAuth tokens to a JSON file.
 *
 * Trakt rotates the refresh token on every refresh and the old one stops
 * working, so tokens obtained at runtime must survive a restart: otherwise the
 * process comes back with the stale TRAKT_REFRESH_TOKEN from its environment
 * and Trakt asks for a new authentication.
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { TraktTokens } from './types.js';

export interface StoredTraktTokens {
  accessToken: string;
  refreshToken: string;
}

export class TraktTokenStore {
  constructor(private readonly filePath: string) {}

  /** Tokens from the file, or null when it is missing or unusable. */
  load(): StoredTraktTokens | null {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error(`Trakt token file ${this.filePath} could not be read: ${(error as Error).message}`);
      }
      return null;
    }

    try {
      const data = JSON.parse(raw) as Partial<TraktTokens>;
      if (typeof data.access_token === 'string' && data.access_token &&
          typeof data.refresh_token === 'string' && data.refresh_token) {
        return { accessToken: data.access_token, refreshToken: data.refresh_token };
      }
    } catch {
      // fall through
    }
    console.error(`Trakt token file ${this.filePath} is not valid; ignoring it.`);
    return null;
  }

  /**
   * Write the tokens atomically, readable only by the owner.
   * Never throws: a failed write must not break the request that refreshed.
   */
  save(tokens: TraktTokens): void {
    const tmp = `${this.filePath}.tmp`;
    try {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const body = JSON.stringify({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token,
        expires_in: tokens.expires_in,
        created_at: tokens.created_at,
      }, null, 2);
      writeFileSync(tmp, body, { mode: 0o600 });
      renameSync(tmp, this.filePath);
    } catch (error) {
      console.error(`Trakt tokens could not be saved to ${this.filePath}: ${(error as Error).message}`);
    }
  }
}
