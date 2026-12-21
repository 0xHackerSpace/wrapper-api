// OpenRouter models, reached through Cloudflare AI Gateway with the same
// env.AI binding used for Workers AI. The OpenRouter key is stored in the
// gateway itself, so this worker holds no secret for it and must not send an
// Authorization header. runModel() returns the same shapes as ai.run(), so
// lib/ai.mjs doesn't need to know which provider answered.
import { UpstreamError, ValidationError } from "./auth.mjs";

const GATEWAY_ID = "default";
const MODEL_PREFIX = "openrouter/";

// Only free models are allowed: anything else would spend the account's
// OpenRouter balance. `reasoning` is sent as is: glm can't turn it off and
// defaults to effort "max", which would use up max_tokens before any answer.
export const OPENROUTER_MODELS = [
  { id: "openrouter/z-ai/glm-5.3:free", reasoning: { effort: "low", exclude: true } },
  { id: "openrouter/nvidia/nemotron-3.5-super-vl:free", reasoning: { enabled: false } },
];

// Keeps conversation text out of the gateway logs (metadata only).
const LOG_HEADERS = { "cf-aig-collect-log-payload": "false" };

function isOpenRouterModel(model) {
  return typeof model === "string" && model.startsWith(MODEL_PREFIX);
}

export function assertSupportedModel(model) {
  if (isOpenRouterModel(model) && !OPENROUTER_MODELS.some(({ id }) => id === model)) {
    throw new ValidationError(`Unsupported OpenRouter model: ${model}`);
  }
}

// Converts the Workers AI style tool messages built by lib/agent-turn.mjs to
// the OpenAI format, pairing each tool result with its call by order. Tool
// messages reloaded from session history have no preceding tool_calls and are
// dropped, since OpenAI-style APIs reject them.
function toOpenAiMessages(messages) {
  const usedIds = new Set();
  let pendingIds = [];
  const converted = [];

  for (const msg of messages) {
    if (msg.role === "tool") {
      const toolCallId = pendingIds.shift();
      if (toolCallId) {
        converted.push({ role: "tool", tool_call_id: toolCallId, content: msg.content });
      }
      continue;
    }

    pendingIds = [];
    if (!msg.tool_calls?.length) {
      converted.push({ role: msg.role, content: msg.content });
      continue;
    }

    const toolCalls = msg.tool_calls.map((call) => {
      const id = call.id && !usedIds.has(call.id) ? call.id : `call_${crypto.randomUUID()}`;
      usedIds.add(id);
      pendingIds.push(id);
      return { id, type: "function", function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) } };
    });
    converted.push({ role: msg.role, content: msg.content, tool_calls: toolCalls });
  }

  return converted;
}

function parseToolArguments(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

async function runOpenRouter(ai, model, input) {
  assertSupportedModel(model);
  const { reasoning } = OPENROUTER_MODELS.find(({ id }) => id === model);

  const query = {
    ...input,
    model: model.slice(MODEL_PREFIX.length),
    messages: toOpenAiMessages(input.messages),
    reasoning,
  };
  if (input.stream) {
    query.stream_options = { include_usage: true };
  }

  const response = await ai.gateway(GATEWAY_ID).run(
    {
      provider: "openrouter",
      endpoint: "chat/completions",
      headers: { "Content-Type": "application/json", ...LOG_HEADERS },
      query,
    },
    { extraHeaders: LOG_HEADERS }
  );

  // A JSON body on a streaming request is an error, even with status 200.
  const isJson = response.headers.get("content-type")?.includes("application/json");
  if (input.stream && response.ok && !isJson) {
    return response.body;
  }

  const body = await response.json().catch(() => null);
  if (!response.ok || !body || body.error) {
    // AI Gateway's own errors come as an array, OpenRouter's as an object.
    const error = Array.isArray(body?.error) ? body.error[0] : body?.error;
    const status = response.ok ? (error?.code ?? response.status) : response.status;
    const message = `OpenRouter request failed (${status}): ${error?.message || "no error message in the response"}`;
    throw new UpstreamError(status === 429 ? 429 : 502, message, response.headers.get("retry-after"));
  }

  const choice = body.choices?.[0];
  const content = choice?.message?.content;
  // Tool calls are only honored when tools were offered: callers that offer
  // none expect text.
  const toolCalls = input.tools ? choice?.message?.tool_calls : null;

  if (!content && !toolCalls?.length) {
    throw new UpstreamError(502, `OpenRouter returned an empty response (finish_reason: ${choice?.finish_reason ?? "unknown"})`);
  }

  return {
    response: content || null,
    tool_calls: toolCalls?.length
      ? toolCalls.map((call) => ({
          id: call.id,
          name: call.function?.name,
          arguments: parseToolArguments(call.function?.arguments),
        }))
      : undefined,
    usage: body.usage,
  };
}

export async function runModel(ai, model, input) {
  return isOpenRouterModel(model) ? runOpenRouter(ai, model, input) : ai.run(model, input);
}
