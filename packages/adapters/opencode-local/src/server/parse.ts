import { asNumber, asString, parseJson, parseObject } from "@paperclipai/adapter-utils/server-utils";
import { LONG_CONTEXT_THRESHOLD_TOKENS } from "./pricing.js";

function errorText(value: unknown): string {
  if (typeof value === "string") return value;
  const rec = parseObject(value);
  const message = asString(rec.message, "").trim();
  if (message) return message;
  const data = parseObject(rec.data);
  const nestedMessage = asString(data.message, "").trim();
  if (nestedMessage) return nestedMessage;
  const name = asString(rec.name, "").trim();
  if (name) return name;
  const code = asString(rec.code, "").trim();
  if (code) return code;
  try {
    return JSON.stringify(rec);
  } catch {
    return "";
  }
}

export function parseOpenCodeJsonl(stdout: string) {
  let sessionId: string | null = null;
  const messages: string[] = [];
  const errors: string[] = [];
  const toolErrors: string[] = [];
  const usage = {
    inputTokens: 0,
    cachedInputTokens: 0,
    outputTokens: 0,
    cacheCreationInputTokens: 0,
  };
  // Subset of `usage` from requests above the long-context price tier.
  const longContextUsage = { ...usage };
  let costUsd = 0;

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const event = parseJson(line);
    if (!event) continue;

    const currentSessionId = asString(event.sessionID, "").trim();
    if (currentSessionId) sessionId = currentSessionId;

    const type = asString(event.type, "");

    if (type === "text") {
      const part = parseObject(event.part);
      const text = asString(part.text, "").trim();
      if (text) messages.push(text);
      continue;
    }

    if (type === "step_finish") {
      const part = parseObject(event.part);
      const tokens = parseObject(part.tokens);
      const cache = parseObject(tokens.cache);
      const input = asNumber(tokens.input, 0);
      const cached = asNumber(cache.read, 0);
      const output = asNumber(tokens.output, 0) + asNumber(tokens.reasoning, 0);
      const cacheWrite = asNumber(cache.write, 0);
      usage.inputTokens += input;
      usage.cachedInputTokens += cached;
      usage.outputTokens += output;
      usage.cacheCreationInputTokens += cacheWrite;
      if (input + cached + cacheWrite > LONG_CONTEXT_THRESHOLD_TOKENS) {
        longContextUsage.inputTokens += input;
        longContextUsage.cachedInputTokens += cached;
        longContextUsage.outputTokens += output;
        longContextUsage.cacheCreationInputTokens += cacheWrite;
      }
      costUsd += asNumber(part.cost, 0);
      continue;
    }

    if (type === "tool_use") {
      const part = parseObject(event.part);
      const state = parseObject(part.state);
      if (asString(state.status, "") === "error") {
        const text = asString(state.error, "").trim();
        if (text) toolErrors.push(text);
      }
      continue;
    }

    if (type === "error") {
      const text = errorText(event.error ?? event.message).trim();
      if (text) errors.push(text);
      continue;
    }
  }

  return {
    sessionId,
    summary: messages.join("\n\n").trim(),
    usage,
    longContextUsage,
    costUsd,
    errorMessage: errors.length > 0 ? errors.join("\n") : null,
    toolErrors,
  };
}

export function isOpenCodeUnknownSessionError(stdout: string, stderr: string): boolean {
  const rawHaystack = `${stdout}\n${stderr}`
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");

  if (
    /unknown\s+session|session\b.*\bnot\s+found|resource\s+not\s+found:.*[\\/]session[\\/].*\.json|notfounderror|no session/i.test(
      rawHaystack,
    )
  ) {
    return true;
  }

  const structuredError = parseOpenCodeJsonl(stdout).errorMessage ?? "";
  return /session\s+unavailable/i.test(`${structuredError}\n${stderr}`);
}
