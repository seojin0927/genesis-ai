import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  extractSseDataPayload,
  LLMProviderService,
  type ActiveProviderConfig,
  type ToolCallStreamDelta,
} from "../../llmProviderService";
import { ResponseParser } from "../parser";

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

function anthropicEvent(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("LLMProviderService streaming events", () => {
  let originalConfig: ActiveProviderConfig;

  beforeEach(() => {
    originalConfig = LLMProviderService.getConfig();
    storage.clear();
    vi.stubGlobal("localStorage", localStorageStub);
  });

  afterEach(() => {
    LLMProviderService.setConfig(originalConfig);
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("extracts data from an SSE event block with an event header", () => {
    expect(
      extractSseDataPayload(
        'event: content_block_delta\ndata: {"type":"content_block_delta"}'
      )
    ).toBe('{"type":"content_block_delta"}');
  });

  it("streams accumulated Anthropic native edit arguments before completion", async () => {
    LLMProviderService.setConfig({
      providerType: "anthropic",
      baseUrl: "https://example.test",
      apiKey: "test-key",
      model: "test-model",
    });

    const partialArguments =
      '{"path":"src/live.ts","old_string":"return 1;","new_string":"return 42;';
    const sse = [
      anthropicEvent("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: {
          type: "tool_use",
          id: "tool-1",
          name: "edit_file",
        },
      }),
      anthropicEvent("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: {
          type: "input_json_delta",
          partial_json: partialArguments,
        },
      }),
      anthropicEvent("message_stop", {
        type: "message_stop",
        message: { stop_reason: "tool_use" },
      }),
    ].join("");
    const encoded = new TextEncoder().encode(sse);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(encoded);
              controller.close();
            },
          }),
          { status: 200, headers: { "Content-Type": "text/event-stream" } }
        );
      })
    );

    const deltas: ToolCallStreamDelta[] = [];
    await LLMProviderService.chatWithHistoryStream(
      [{ role: "user", content: "edit the file" }],
      () => undefined,
      "Use tools.",
      undefined,
      undefined,
      {
        enableNativeTools: true,
        onToolCallDelta: (delta) => deltas.push({ ...delta }),
      }
    );

    expect(deltas.length).toBeGreaterThanOrEqual(2);
    const latest = deltas[deltas.length - 1];
    expect(latest.name).toBe("edit_file");
    expect(latest.argumentsText).toBe(partialArguments);
    const parsed = ResponseParser.parseStreamingToolArguments(
      latest.name,
      latest.argumentsText
    );
    expect(parsed?.arguments.search_string).toBe("return 1;");
    expect(parsed?.arguments.replace_string).toBe("return 42;");
  });
});
