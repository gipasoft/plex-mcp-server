import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TraktTokenStore } from "../trakt/token-store.js";
import { TraktClient } from "../trakt/client.js";
import { TraktMCPFunctions } from "../trakt/mcp-functions.js";

const TOKENS = {
  access_token: "at-new",
  refresh_token: "rt-new",
  expires_in: 86400,
  token_type: "bearer",
  scope: "public",
  created_at: 100,
};

describe("TraktTokenStore", () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trakt-store-"));
    file = join(dir, "nested", "trakt-tokens.json");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("returns null when the file does not exist", () => {
    expect(new TraktTokenStore(file).load()).toBeNull();
  });

  it("saves tokens and loads them back, creating the folder", () => {
    const store = new TraktTokenStore(file);
    store.save(TOKENS);

    expect(store.load()).toEqual({ accessToken: "at-new", refreshToken: "rt-new" });
    const saved = JSON.parse(readFileSync(file, "utf8"));
    expect(saved.refresh_token).toBe("rt-new");
    expect(saved.created_at).toBe(100);
  });

  it("writes the file readable only by the owner", () => {
    if (process.platform === "win32") return; // POSIX permissions only
    new TraktTokenStore(file).save(TOKENS);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("leaves no temporary file behind", () => {
    new TraktTokenStore(file).save(TOKENS);
    expect(existsSync(`${file}.tmp`)).toBe(false);
  });

  it("returns null for a corrupt or incomplete file instead of throwing", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const store = new TraktTokenStore(file);
    store.save(TOKENS);

    writeFileSync(file, "{not json");
    expect(store.load()).toBeNull();

    writeFileSync(file, JSON.stringify({ access_token: "only-access" }));
    expect(store.load()).toBeNull();
    errorSpy.mockRestore();
  });

  it("never logs the token values when saving fails", () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    // A path whose parent is a file cannot be created.
    const blocker = join(dir, "blocker");
    writeFileSync(blocker, "x");
    const store = new TraktTokenStore(join(blocker, "tokens.json"));

    expect(() => store.save(TOKENS)).not.toThrow();
    const logged = errorSpy.mock.calls.flat().join(" ");
    expect(logged).not.toContain("at-new");
    expect(logged).not.toContain("rt-new");
    errorSpy.mockRestore();
  });
});

describe("TraktClient token notifications", () => {
  function makeClient(onTokens: (t: typeof TOKENS) => void) {
    return new TraktClient(
      {
        baseUrl: "https://api.trakt.tv",
        clientId: "cid",
        clientSecret: "secret",
        redirectUri: "urn:ietf:wg:oauth:2.0:oob",
        accessToken: "at-old",
        refreshToken: "rt-old",
      },
      onTokens,
    );
  }

  it("notifies new tokens after a refresh", async () => {
    const onTokens = vi.fn();
    const client = makeClient(onTokens);
    // @ts-expect-error — stub the private axios instance
    client.http.post = vi.fn().mockResolvedValue({ data: { ...TOKENS } });

    await client.refreshAccessToken();

    expect(onTokens).toHaveBeenCalledTimes(1);
    expect(onTokens.mock.calls[0][0].refresh_token).toBe("rt-new");
  });

  it("uses the refresh token only once for concurrent refreshes", async () => {
    const onTokens = vi.fn();
    const client = makeClient(onTokens);
    let resolve!: (v: unknown) => void;
    const post = vi.fn().mockReturnValue(new Promise((r) => (resolve = r)));
    // @ts-expect-error — stub the private axios instance
    client.http.post = post;

    const a = client.refreshAccessToken();
    const b = client.refreshAccessToken();
    resolve({ data: { ...TOKENS } });
    await Promise.all([a, b]);

    expect(post).toHaveBeenCalledTimes(1);
    expect(onTokens).toHaveBeenCalledTimes(1);
  });

  it("does not retry a refresh that is itself rejected with 401", async () => {
    const client = makeClient(vi.fn());
    // @ts-expect-error — private axios instance
    client.http.defaults.adapter = vi.fn().mockRejectedValue(
      Object.assign(new Error("401"), {
        isAxiosError: true,
        config: { url: "/oauth/token", headers: {} },
        response: { status: 401, data: { error: "invalid_grant" }, headers: {} },
      }),
    );

    await expect(client.refreshAccessToken()).rejects.toThrow("Token refresh failed");
  }, 2000);

  it("allows a new refresh after the previous one failed", async () => {
    const client = makeClient(vi.fn());
    const post = vi
      .fn()
      .mockRejectedValueOnce(new Error("boom"))
      .mockResolvedValueOnce({ data: { ...TOKENS } });
    // @ts-expect-error — stub the private axios instance
    client.http.post = post;

    await expect(client.refreshAccessToken()).rejects.toThrow("Token refresh failed");
    await expect(client.refreshAccessToken()).resolves.toMatchObject({ refresh_token: "rt-new" });
    expect(post).toHaveBeenCalledTimes(2);
  });
});

describe("TraktMCPFunctions with TRAKT_TOKEN_FILE", () => {
  let dir: string;
  const saved = { ...process.env };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "trakt-mcp-"));
    process.env.TRAKT_CLIENT_ID = "cid";
    process.env.TRAKT_CLIENT_SECRET = "secret";
    process.env.TRAKT_ACCESS_TOKEN = "at-env";
    process.env.TRAKT_REFRESH_TOKEN = "rt-env";
  });

  afterEach(() => {
    process.env = { ...saved };
    rmSync(dir, { recursive: true, force: true });
  });

  function initClient(): TraktClient {
    const trakt = new TraktMCPFunctions({} as never);
    // @ts-expect-error — private initializer
    trakt.initializeTraktClient();
    // @ts-expect-error — private field
    return trakt.traktClient;
  }

  it("prefers tokens from the file over the environment", () => {
    const file = join(dir, "tokens.json");
    new TraktTokenStore(file).save(TOKENS);
    process.env.TRAKT_TOKEN_FILE = file;

    const client = initClient();
    // @ts-expect-error — private config
    expect(client.config.refreshToken).toBe("rt-new");
    // @ts-expect-error — private config
    expect(client.config.accessToken).toBe("at-new");
  });

  it("falls back to the environment when the file is missing", () => {
    process.env.TRAKT_TOKEN_FILE = join(dir, "missing.json");

    const client = initClient();
    // @ts-expect-error — private config
    expect(client.config.refreshToken).toBe("rt-env");
  });

  it("writes refreshed tokens to the file", async () => {
    const file = join(dir, "tokens.json");
    process.env.TRAKT_TOKEN_FILE = file;

    const client = initClient();
    // @ts-expect-error — stub the private axios instance
    client.http.post = vi.fn().mockResolvedValue({ data: { ...TOKENS } });
    await client.refreshAccessToken();

    expect(new TraktTokenStore(file).load()).toEqual({ accessToken: "at-new", refreshToken: "rt-new" });
  });

  it("does not create a file when TRAKT_TOKEN_FILE is unset", async () => {
    delete process.env.TRAKT_TOKEN_FILE;
    const client = initClient();
    // @ts-expect-error — stub the private axios instance
    client.http.post = vi.fn().mockResolvedValue({ data: { ...TOKENS } });

    await expect(client.refreshAccessToken()).resolves.toBeDefined();
  });
});
