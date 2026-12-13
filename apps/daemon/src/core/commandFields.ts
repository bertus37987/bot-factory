import { RpcCommandSchema, type RpcCommand } from "@bot-factory/shared";
import { z } from "zod";

/* --------------------------------------------------------------------------
 * Unknown command fields
 *
 * Zod object schemas drop keys they do not know, so `{ type: "task.update", statuss: "x" }`
 * parses successfully and the typo disappears. The measurement over the whole suite found
 * 0 of more than 380 calls carrying such a key, so the entry can afford to be strict:
 * `executeCommand` rejects them instead of quietly doing something else.
 *
 * Deliberately not applied where a command is built from untrusted arguments
 * (`choice_card.create` parses MCP input): there the parse is the validator, and making
 * it strict would reject a real agent run over a key the schema has not learned yet.
 * ------------------------------------------------------------------------ */

type CommandShape = Record<string, unknown>;

// Built once: executeCommand runs on every command, so this must not scan the union per call.
let shapesByType: Map<string, CommandShape> | null = null;

function shapeForType(type: string): CommandShape | null {
  if (!shapesByType) {
    const map = new Map<string, CommandShape>();
    for (const option of RpcCommandSchema.options) {
      const literal = option.shape.type;
      if (literal instanceof z.ZodLiteral) map.set(String(literal.value), option.shape as CommandShape);
    }
    shapesByType = map;
  }
  return shapesByType.get(type) ?? null;
}

/**
 * Field names the schema for this command type does not know.
 *
 * A key whose value is `undefined` is ignored: it cannot change behaviour, and a helper
 * that spreads optional fields would otherwise reject every call.
 */
/**
 * One sentence for every surface that answers a caller, so HTTP and WebSocket name the same
 * field. Returns null when the command is clean.
 */
export function describeUnknownCommandFields(cmd: unknown): string | null {
  const record = (cmd ?? {}) as Record<string, unknown>;
  const fields = unknownCommandFields(record);
  if (fields.length === 0) return null;
  const type = typeof record.type === "string" ? record.type : "unknown";
  return `invalid_command_fields:${type}:${fields.join(",")}`;
}

export function unknownCommandFields(cmd: RpcCommand | Record<string, unknown>): string[] {
  const record = cmd as Record<string, unknown>;
  const type = typeof record.type === "string" ? record.type : "";
  const shape = shapeForType(type);
  if (!shape) return [];
  const known = new Set(Object.keys(shape));
  return Object.keys(record)
    .filter((key) => !known.has(key) && record[key] !== undefined)
    .sort();
}
