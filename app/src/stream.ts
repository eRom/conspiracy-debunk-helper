export type ProgressEvent = {
  kind: "session" | "text" | "tool" | "result" | "error";
  text: string;
  sessionId?: string;
};

const MAX_TEXT = 120;
// Premier paramètre parlant d'un outil, par ordre de préférence.
const TOOL_PARAMS = ["command", "file_path", "url", "pattern", "query", "CommandLine"];

function truncate(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > MAX_TEXT ? flat.slice(0, MAX_TEXT - 1) + "…" : flat;
}

function summarizeTool(name: string, input: unknown): string {
  if (input && typeof input === "object") {
    for (const key of TOOL_PARAMS) {
      const value = (input as Record<string, unknown>)[key];
      if (typeof value === "string" && value !== "") return truncate(`${name}: ${value}`);
    }
  }
  return truncate(name);
}

function isRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseClaude(data: Record<string, any>): ProgressEvent[] {
  if (data.type === "system" && data.subtype === "init" && typeof data.session_id === "string") {
    return [{ kind: "session", text: "session", sessionId: data.session_id }];
  }
  if (data.type === "assistant" && Array.isArray(data.message?.content)) {
    // Un message peut mêler texte et appels d'outil : chaque bloc utile donne un événement, dans l'ordre.
    const events: ProgressEvent[] = [];
    for (const block of data.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === "tool_use" && typeof block.name === "string") {
        events.push({ kind: "tool", text: summarizeTool(block.name, block.input) });
      } else if (block.type === "text" && typeof block.text === "string" && block.text.trim() !== "") {
        events.push({ kind: "text", text: block.text.trim() });
      }
    }
    return events;
  }
  if (data.type === "result") {
    const text = typeof data.result === "string" ? data.result.trim() : "";
    // Un sous-type autre que "success" (ex. error_max_turns) est une erreur même sans is_error.
    if (data.is_error === true || data.subtype !== "success") {
      return [{ kind: "error", text: text || String(data.subtype ?? "error") }];
    }
    return [{ kind: "result", text }];
  }
  return [];
}

function parseAgy(data: Record<string, any>): ProgressEvent[] {
  if (data.event === "init" && typeof data.conversation_id === "string") {
    return [{ kind: "session", text: "session", sessionId: data.conversation_id }];
  }
  if (data.event === "step_update" && isRecord(data.step_update)) {
    const step = data.step_update;
    if (step.step_type === "tool" && step.state === "ACTIVE") {
      const info = isRecord(step.tool_info) ? step.tool_info : {};
      const name = typeof info.name === "string" ? info.name : String(step.tool_name ?? "tool");
      return [{ kind: "tool", text: summarizeTool(name, info.parameters) }];
    }
    if (typeof step.text_delta === "string" && step.text_delta.trim() !== "") {
      return [{ kind: "text", text: step.text_delta.trim() }];
    }
    return [];
  }
  if (data.event === "result" && isRecord(data.result)) {
    const response = typeof data.result.response === "string" ? data.result.response.trim() : "";
    if (data.result.status !== "SUCCESS") {
      return [{ kind: "error", text: response || String(data.result.status ?? "error") }];
    }
    return [{ kind: "result", text: response }];
  }
  return [];
}

/** Transforme une ligne stream-json d'un agent en événements lisibles (tableau vide si rien d'utile). */
export function parseStreamLine(kind: "claude" | "agy", line: string): ProgressEvent[] {
  let data: unknown;
  try {
    data = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isRecord(data)) return [];
  return kind === "claude" ? parseClaude(data) : parseAgy(data);
}
