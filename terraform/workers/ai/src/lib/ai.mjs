import { UpstreamError, ValidationError } from "./auth.mjs";
import { OPENROUTER_MODELS, assertSupportedModel, runModel } from "./openrouter.mjs";

export { ValidationError };

function normalizeMessages(messages) {
  const normalized = [];
  let systemPrompt = "";

  for (const msg of messages) {
    if (msg.role === "system") {
      systemPrompt += (systemPrompt ? "\n\n" : "") + msg.content;
    } else {
      normalized.push(msg);
    }
  }

  if (systemPrompt && normalized.length > 0 && normalized[0].role === "user") {
    normalized[0] = {
      role: "user",
      content: `${systemPrompt}\n\n${normalized[0].content}`,
    };
  }

  return normalized;
}

export async function chatCompletion(ai, messages, options = {}) {
  const {
    model = "@cf/mistral/mistral-7b-instruct-v0.1",
    temperature = 0.7,
    max_tokens = 1024,
    top_p = 1,
  } = options;

  try {
    const normalizedMessages = normalizeMessages(messages);

    const response = await runModel(ai, model, {
      messages: normalizedMessages,
      temperature,
      max_tokens,
      top_p,
    });

    return {
      id: `chatcmpl-${Date.now()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model,
      choices: [
        {
          index: 0,
          message: {
            role: "assistant",
            content: response.response || response,
          },
          finish_reason: "stop",
        },
      ],
      usage: {
        prompt_tokens: response.usage?.prompt_tokens || 0,
        completion_tokens: response.usage?.completion_tokens || 0,
        total_tokens: response.usage?.total_tokens || 0,
      },
    };
  } catch (error) {
    if (error instanceof ValidationError || error instanceof UpstreamError) throw error;
    throw new Error(`AI model error: ${error.message}`);
  }
}

// Parses the raw SSE stream Workers AI returns when ai.run() is called with
// stream: true (`data: {"response":"token"}\n\n`, terminated by
// `data: [DONE]\n\n`) into the decoded JSON events. Buffers across chunk
// boundaries since a single controller.enqueue() on the source stream isn't
// guaranteed to line up with a full "\n\n"-terminated SSE event.
async function* parseRawAiStream(rawStream) {
  const reader = rawStream.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer = (buffer + decoder.decode(value, { stream: true })).replaceAll("\r\n", "\n");

      let boundary;
      while ((boundary = buffer.indexOf("\n\n")) !== -1) {
        const rawEvent = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        // Skips SSE comment lines (": ..."), which OpenRouter sends as keep-alive.
        const dataLine = rawEvent.split("\n").find((line) => line.startsWith("data:"));
        if (!dataLine) continue;
        const payload = dataLine.slice(5).trim();
        if (payload === "[DONE]") return;

        yield JSON.parse(payload);
      }
    }
  } finally {
    reader.releaseLock?.();
  }
}

// Translates raw Workers AI SSE events (or OpenAI-style chunks, from
// OpenRouter models) into a small internal event vocabulary
// ({ type: "content" } for each token, { type: "usage" } once available at
// the end of the stream -- Workers AI doesn't expose partial token counts).
// A failure here (network error, model error mid-generation) surfaces as a
// thrown error from the async generator, which the caller (index.mjs, via
// createChatCompletionChunkStream) turns into an SSE error chunk instead of
// an HTTP error response, since headers/status are already sent by then.
async function* streamChatEvents(rawStream) {
  let hasContent = false;
  let finishReason = null;

  try {
    for await (const event of parseRawAiStream(rawStream)) {
      if (event.error) {
        throw new Error(event.error.message || String(event.error));
      }

      const choice = event.choices?.[0];
      const content = event.response || choice?.delta?.content;
      finishReason = choice?.finish_reason || finishReason;
      if (content) {
        hasContent = true;
        yield { type: "content", content };
      }
      if (event.usage) {
        yield { type: "usage", usage: event.usage };
      }
    }

    if (finishReason && !hasContent) {
      throw new Error(`the model returned an empty response (finish_reason: ${finishReason})`);
    }
  } catch (error) {
    throw new Error(`AI model error: ${error.message}`);
  }
}

// Streaming counterpart to chatCompletion(): calls ai.run() with stream: true
// and returns the chunk metadata (id/created/model, mirroring the
// non-streaming response shape) plus an async generator of translated events.
// Building the actual SSE `chat.completion.chunk` wire format is left to
// createChatCompletionChunkStream() below, kept separate so index.mjs can
// inject session-persistence behavior (buffer + forward) between the content
// events ending and the final chunks being emitted.
export async function chatCompletionStream(ai, messages, options = {}) {
  const {
    model = "@cf/mistral/mistral-7b-instruct-v0.1",
    temperature = 0.7,
    max_tokens = 1024,
    top_p = 1,
  } = options;

  let rawStream;
  try {
    const normalizedMessages = normalizeMessages(messages);
    rawStream = await runModel(ai, model, {
      messages: normalizedMessages,
      temperature,
      max_tokens,
      top_p,
      stream: true,
    });
  } catch (error) {
    if (error instanceof ValidationError || error instanceof UpstreamError) throw error;
    throw new Error(`AI model error: ${error.message}`);
  }

  return {
    id: `chatcmpl-${Date.now()}`,
    created: Math.floor(Date.now() / 1000),
    model,
    events: streamChatEvents(rawStream),
  };
}

// Tool-calling counterpart to chatCompletion() (docs/specs/agent-tool-calling.md).
// Deliberately does NOT call normalizeMessages(): Workers AI's function
// calling requires the native "system" role (and, mid-loop, "tool" role
// messages) to be preserved verbatim, unlike the ADR 0009 normalization the
// rest of this file relies on for models without tool support. Always
// non-streaming -- the caller needs the structured `tool_calls` field on the
// response, which isn't observable while consuming a token stream. `tools`,
// when provided, is passed straight to ai.run(); omitted entirely (not sent
// as an empty array) when null/empty, mirroring how the other functions in
// this file only set optional keys on the input object when they have a value.
export async function chatCompletionWithTools(ai, messages, options = {}) {
  const {
    model = "@cf/meta/llama-3.1-8b-instruct",
    temperature = 0.7,
    max_tokens = 1024,
    top_p = 1,
    tools = null,
  } = options;

  try {
    const input = { messages, temperature, max_tokens, top_p };
    if (tools && tools.length > 0) {
      input.tools = tools;
    }

    const response = await runModel(ai, model, input);

    return {
      content: response.response ?? null,
      toolCalls: response.tool_calls || null,
      usage: {
        prompt_tokens: response.usage?.prompt_tokens || 0,
        completion_tokens: response.usage?.completion_tokens || 0,
        total_tokens: response.usage?.total_tokens || 0,
      },
    };
  } catch (error) {
    if (error instanceof ValidationError || error instanceof UpstreamError) throw error;
    throw new Error(`AI model error: ${error.message}`);
  }
}

function sseLine(data) {
  return `data: ${JSON.stringify(data)}\n\n`;
}

// Builds the client-facing ReadableStream of chat.completion.chunk SSE
// events out of the internal event generator from chatCompletionStream().
// `onComplete(content, usage)`, when provided, runs after all content events
// have been consumed but before the finish_reason/usage/[DONE] chunks are
// emitted -- this is the hook POST /v1/sessions/:id/messages uses to persist
// the full assistant message only once the stream has ended successfully.
// If the source stream (or onComplete) throws, an error chunk is emitted
// instead of the finish_reason/usage chunks, followed by [DONE]; the HTTP
// status stays 200 since headers were already sent when this stream started.
export function createChatCompletionChunkStream(events, { id, created, model }, { onComplete } = {}) {
  const encoder = new TextEncoder();

  return new ReadableStream({
    async start(controller) {
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let content = "";

      try {
        for await (const event of events) {
          if (event.type === "content") {
            content += event.content;
            controller.enqueue(
              encoder.encode(
                sseLine({
                  id,
                  object: "chat.completion.chunk",
                  created,
                  model,
                  choices: [{ index: 0, delta: { content: event.content }, finish_reason: null }],
                })
              )
            );
          } else if (event.type === "usage") {
            usage = {
              prompt_tokens: event.usage.prompt_tokens || 0,
              completion_tokens: event.usage.completion_tokens || 0,
              total_tokens: event.usage.total_tokens || 0,
            };
          }
        }

        if (onComplete) {
          await onComplete(content, usage);
        }

        controller.enqueue(
          encoder.encode(
            sseLine({
              id,
              object: "chat.completion.chunk",
              created,
              model,
              choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
            })
          )
        );
        controller.enqueue(encoder.encode(sseLine({ id, object: "chat.completion.chunk", created, model, usage })));
      } catch (error) {
        controller.enqueue(encoder.encode(sseLine({ error: { message: error.message, type: "internal_error" } })));
      } finally {
        controller.enqueue(encoder.encode("data: [DONE]\n\n"));
        controller.close();
      }
    },
  });
}

export function getAvailableModels() {
  return {
    object: "list",
    data: [
      {
        id: "@cf/meta/llama-2-7b-chat-int8",
        object: "model",
        owned_by: "cloudflare",
        permission: [],
      },
      {
        id: "@cf/mistral/mistral-7b-instruct-v0.1",
        object: "model",
        owned_by: "cloudflare",
        permission: [],
      },
      {
        // The only Workers AI model in this catalog with confirmed tool/function-calling
        // support (docs/specs/agent-tool-calling.md) -- agents that declare
        // `tools` need this model (or another one added here with the same
        // support) to actually get structured tool_calls back from ai.run().
        id: "@cf/meta/llama-3.1-8b-instruct",
        object: "model",
        owned_by: "cloudflare",
        permission: [],
      },
      {
        id: "@cf/baai/bge-base-en-v1.5",
        object: "model",
        owned_by: "cloudflare",
        permission: [],
      },
      ...OPENROUTER_MODELS.map(({ id }) => ({ id, object: "model", owned_by: "openrouter", permission: [] })),
    ],
  };
}

export function validateChatCompletionRequest(body) {
  if (!body.messages || !Array.isArray(body.messages)) {
    throw new ValidationError("messages is required and must be an array");
  }

  if (body.messages.length === 0) {
    throw new ValidationError("messages array cannot be empty");
  }

  for (const msg of body.messages) {
    if (!msg.role || !msg.content) {
      throw new ValidationError("each message must have role and content");
    }

    if (!["user", "assistant", "system"].includes(msg.role)) {
      throw new ValidationError("message role must be user, assistant, or system");
    }
  }

  assertSupportedModel(body.model);

  return {
    model: body.model || "@cf/meta/llama-2-7b-chat-int8",
    messages: body.messages,
    temperature: body.temperature || 0.7,
    max_tokens: body.max_tokens || 1024,
    top_p: body.top_p || 1,
  };
}
