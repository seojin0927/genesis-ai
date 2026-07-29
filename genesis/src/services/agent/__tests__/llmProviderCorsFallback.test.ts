import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// `@tauri-apps/api/core`'s `invoke` is what actually reaches the Rust
// backend (native reqwest — never subject to browser CORS). We mock it here
// so these tests can assert on the *fallback* behaviour of
// `chatWithHistoryStream` without needing a real Tauri runtime.
const invokeMock = vi.fn();
vi.mock("@tauri-apps/api/core", () => ({
  invoke: (...args: unknown[]) => invokeMock(...args),
}));

// Import after the mock is registered so the module under test picks it up.
import { LLMProviderService, type ActiveProviderConfig } from "../../llmProviderService";

const storage = new Map<string, string>();
const localStorageStub: Storage = {
  get length() {
    return storage.size;
  },
  clear: () => storage.clear(),
  getItem: (key) => storage.get(key) ?? null,
  key: (index) => [...storage.keys()][index] ?? null,
  removeItem: (key) => {
    storage.delete(key);
  },
  setItem: (key, value) => {
    storage.set(key, value);
  },
};

describe("LLMProviderService CORS/native fallback (custom & other API-key providers)", () => {
  let originalConfig: ActiveProviderConfig;

  beforeEach(() => {
    originalConfig = LLMProviderService.getConfig();
    storage.clear();
    vi.stubGlobal("localStorage", localStorageStub);
    invokeMock.mockReset();
    LLMProviderService.setConfig({
      providerType: "custom",
      baseUrl: "https://integrate.api.nvidia.com/v1",
      apiKey: "nvapi-test-key",
      model: "meta/llama-3.3-70b-instruct",
    });
  });

  afterEach(() => {
    LLMProviderService.setConfig(originalConfig);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("falls back to native invoke (and still returns content) when the browser fetch is CORS-blocked", async () => {
    // Simulate exactly what a browser does when a cross-origin POST is
    // rejected for missing CORS headers: fetch() rejects with a TypeError
    // and no Response is ever produced.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    invokeMock.mockResolvedValue("네, 구현해 드릴게요.\n```python\nprint('hi')\n```");

    const chunks: string[] = [];
    const result = await LLMProviderService.chatWithHistoryStream(
      [{ role: "user", content: "코드 짜줘" }],
      (chunk) => chunks.push(chunk),
      "system",
      undefined,
      undefined,
      {}
    );

    expect(invokeMock).toHaveBeenCalledWith(
      "chat_with_history",
      expect.objectContaining({
        providerType: "custom",
        baseUrl: "https://integrate.api.nvidia.com/v1",
        apiKey: "nvapi-test-key",
        model: "meta/llama-3.3-70b-instruct",
      })
    );
    expect(chunks.join("")).toContain("print('hi')");
    expect(typeof result === "string" ? result : result.text).toContain(
      "print('hi')"
    );
  }, 10000);

  it("throws a provider-appropriate error (no Colab/ngrok wording) when native invoke also fails for a non-Genesis provider", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new TypeError("Failed to fetch");
      })
    );
    invokeMock.mockRejectedValue(new Error("API 오류: Invalid API Key"));

    let caught: Error | null = null;
    try {
      await LLMProviderService.chatWithHistoryStream(
        [{ role: "user", content: "hi" }],
        () => undefined,
        undefined,
        undefined,
        undefined,
        {}
      );
    } catch (err) {
      caught = err as Error;
    }

    expect(caught).not.toBeNull();
    expect(caught?.message).toMatch(/Invalid API Key/);
    expect(caught?.message).toMatch(/API 키.*Base URL.*모델명/);
    expect(caught?.message).not.toMatch(/Colab|ngrok/);
  }, 15000);

  it("also falls back to native invoke when the server responds with a real HTTP error status (not a CORS failure)", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response("Unauthorized", {
          status: 401,
          statusText: "Unauthorized",
        });
      })
    );
    invokeMock.mockResolvedValue("복구된 응답");

    const chunks: string[] = [];
    await LLMProviderService.chatWithHistoryStream(
      [{ role: "user", content: "hi" }],
      (chunk) => chunks.push(chunk),
      undefined,
      undefined,
      undefined,
      {}
    );

    expect(invokeMock).toHaveBeenCalledWith(
      "chat_with_history",
      expect.objectContaining({ providerType: "custom" })
    );
    expect(chunks.join("")).toContain("복구된 응답");
  }, 10000);
});
