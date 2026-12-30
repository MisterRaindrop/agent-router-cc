import { isAutoModel } from "../catalog.mjs";

export function buildClaudeArgs({
  prompt,
  config,
  providerConfig = {},
  sessionId = null,
  newSession = false,
}) {
  const args = ["-p", "--output-format", "json"];
  const model = config.model && !isAutoModel(config.model) ? String(config.model).trim() : null;
  if (model) {
    args.push("--model", model);
  }

  if (config.effort) {
    args.push("--effort", config.effort);
  }

  if (sessionId && !newSession) {
    args.push("--resume", sessionId);
  }

  if (config.fast) {
    const fastArgs =
      Array.isArray(providerConfig.fastArgs) && providerConfig.fastArgs.length > 0
        ? providerConfig.fastArgs
        : ["--settings", '{"fastMode":true}'];
    args.push(...fastArgs);
  }

  const extraArgs = Array.isArray(providerConfig.extraArgs) ? providerConfig.extraArgs : [];
  args.push(...extraArgs, prompt);
  return args;
}

function tryParseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function parseClaudeJson(stdout) {
  const raw = String(stdout || "").trim();
  if (!raw) {
    return { sessionId: null, text: "" };
  }

  let parsed = tryParseJson(raw);
  if (!parsed) {
    const lines = raw.split(/\r?\n/).reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith("{") && candidate.endsWith("}")) {
        parsed = tryParseJson(candidate);
        if (parsed) break;
      }
    }
  }

  if (!parsed || typeof parsed !== "object") {
    return { sessionId: null, text: raw };
  }

  const sessionId =
    (typeof parsed.session_id === "string" && parsed.session_id) ||
    (typeof parsed.sessionId === "string" && parsed.sessionId) ||
    null;

  let text = "";
  if (typeof parsed.result === "string") {
    text = parsed.result;
  } else if (typeof parsed.text === "string") {
    text = parsed.text;
  } else if (typeof parsed.content === "string") {
    text = parsed.content;
  } else {
    text = raw;
  }

  return { sessionId, text };
}

export const claudeProvider = {
  name: "claude",
  buildArgs: buildClaudeArgs,
  parseOutput: parseClaudeJson,
};
