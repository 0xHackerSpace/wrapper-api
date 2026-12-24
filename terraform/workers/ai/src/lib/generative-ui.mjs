// POST /v1/generative-ui: turns a user prompt into OpenUI Lang, streamed as
// plain text (no SSE, no JSON), the contract ingredient-generative-ui expects.
import { ValidationError, chatCompletionStream } from "./ai.mjs";
import { GENERATIVE_UI_SYSTEM_PROMPT } from "./generative-ui-prompt.mjs";
import { GENERATIVE_UI_CATALOG_RULES } from "./generative-ui-rules.mjs";

const MAX_PROMPT_LENGTH = 4000;
const MAX_TOKENS = 4096;
const TEMPERATURE = 0.2;

export function validateGenerativeUiRequest(body) {
  const prompt = body?.prompt;
  if (typeof prompt !== "string" || !prompt.trim()) {
    throw new ValidationError("prompt is required and must be a non-empty string");
  }
  if (prompt.length > MAX_PROMPT_LENGTH) {
    throw new ValidationError(`prompt must be at most ${MAX_PROMPT_LENGTH} characters`);
  }
  return prompt;
}

// Failures before the first byte throw (normal JSON error response). Later
// ones abort the stream, so the client doesn't take partial text as complete.
export async function generateUiStream(ai, prompt, model) {
  const { events } = await chatCompletionStream(
    ai,
    [
      { role: "system", content: `${GENERATIVE_UI_SYSTEM_PROMPT}\n\n${GENERATIVE_UI_CATALOG_RULES}` },
      { role: "user", content: prompt },
    ],
    { model, temperature: TEMPERATURE, max_tokens: MAX_TOKENS }
  );

  const encoder = new TextEncoder();
  return new ReadableStream({
    async pull(controller) {
      try {
        while (true) {
          const { done, value } = await events.next();
          if (done) return controller.close();
          if (value.type === "content") return controller.enqueue(encoder.encode(value.content));
        }
      } catch (error) {
        console.error("generative-ui stream failed:", error);
        controller.error(error);
      }
    },
    async cancel() {
      await events.return();
    },
  });
}
