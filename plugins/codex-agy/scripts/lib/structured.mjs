import fs from "node:fs";

export function readOutputSchema(schemaPath) {
  return JSON.parse(fs.readFileSync(schemaPath, "utf8"));
}

function tryParse(text) {
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Returns the index of the brace that closes the object opening at `start`, or -1. */
function findBalancedObjectEnd(text, start) {
  let depth = 0;
  let inString = false;
  let escaping = false;
  for (let index = start; index < text.length; index += 1) {
    const character = text[index];
    if (inString) {
      if (escaping) {
        escaping = false;
      } else if (character === "\\") {
        escaping = true;
      } else if (character === "\"") {
        inString = false;
      }
      continue;
    }
    if (character === "\"") {
      inString = true;
    } else if (character === "{") {
      depth += 1;
    } else if (character === "}") {
      depth -= 1;
      if (depth === 0) {
        return index;
      }
    }
  }
  return -1;
}

/**
 * Pulls one JSON object out of a model reply: bare JSON, a fenced ```json block,
 * or the first balanced `{...}` span in surrounding prose. Returns null when none parses.
 */
export function extractJsonObject(rawText) {
  const text = String(rawText ?? "").trim();
  if (!text) {
    return null;
  }

  const direct = tryParse(text);
  if (direct.ok && direct.value && typeof direct.value === "object" && !Array.isArray(direct.value)) {
    return direct.value;
  }

  const fencePattern = /```(?:json|JSON)?\s*\n([\s\S]*?)\n?```/g;
  for (const match of text.matchAll(fencePattern)) {
    const fenced = tryParse(match[1].trim());
    if (fenced.ok && fenced.value && typeof fenced.value === "object" && !Array.isArray(fenced.value)) {
      return fenced.value;
    }
  }

  for (let start = text.indexOf("{"); start !== -1; start = text.indexOf("{", start + 1)) {
    const end = findBalancedObjectEnd(text, start);
    if (end === -1) {
      break;
    }
    const candidate = tryParse(text.slice(start, end + 1));
    if (candidate.ok && candidate.value && typeof candidate.value === "object" && !Array.isArray(candidate.value)) {
      return candidate.value;
    }
  }

  return null;
}

function typeMatches(expected, value) {
  switch (expected) {
    case "object":
      return value !== null && typeof value === "object" && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "integer":
      return Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

/**
 * Validates `value` against the subset of JSON Schema the plugin's schemas use
 * (type, required, properties, additionalProperties:false, items, enum,
 * minLength, minimum, maximum). Returns a list of human-readable errors.
 */
export function validateAgainstSchema(schema, value, pointer = "$") {
  const errors = [];
  if (!schema || typeof schema !== "object") {
    return errors;
  }

  if (schema.type && !typeMatches(schema.type, value)) {
    errors.push(`${pointer}: expected ${schema.type}`);
    return errors;
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    errors.push(`${pointer}: must be one of ${schema.enum.map((entry) => JSON.stringify(entry)).join(", ")}`);
  }
  if (typeof value === "string" && Number.isInteger(schema.minLength) && value.length < schema.minLength) {
    errors.push(`${pointer}: must not be empty`);
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${pointer}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${pointer}: must be <= ${schema.maximum}`);
    }
  }

  if (schema.type === "object") {
    for (const key of schema.required ?? []) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) {
        errors.push(`${pointer}: missing required property "${key}"`);
      }
    }
    const properties = schema.properties ?? {};
    for (const [key, child] of Object.entries(value)) {
      if (Object.prototype.hasOwnProperty.call(properties, key)) {
        errors.push(...validateAgainstSchema(properties[key], child, `${pointer}.${key}`));
      } else if (schema.additionalProperties === false) {
        errors.push(`${pointer}: unexpected property "${key}"`);
      }
    }
  }

  if (schema.type === "array" && schema.items) {
    value.forEach((item, index) => {
      errors.push(...validateAgainstSchema(schema.items, item, `${pointer}[${index}]`));
    });
  }

  return errors;
}

/**
 * Turns a backend's final reply into `{ parsed, parseError, rawOutput }`.
 * `structured` wins when the backend enforced the schema natively (agy --json-schema).
 */
export function parseStructuredReply(rawOutput, schema, options = {}) {
  const raw = typeof rawOutput === "string" ? rawOutput : "";
  const candidate =
    options.structured && typeof options.structured === "object" ? options.structured : extractJsonObject(raw);

  if (!candidate) {
    const failure = String(options.failureMessage ?? "").trim();
    return {
      parsed: null,
      parseError: raw.trim()
        ? "The reply did not contain a JSON object."
        : failure || "The backend returned no final message.",
      rawOutput: raw
    };
  }

  const errors = schema ? validateAgainstSchema(schema, candidate) : [];
  if (errors.length > 0) {
    return {
      parsed: null,
      parseError: `The JSON did not match the review schema: ${errors.slice(0, 5).join("; ")}`,
      rawOutput: raw || JSON.stringify(candidate, null, 2),
      candidate
    };
  }

  return { parsed: candidate, parseError: null, rawOutput: raw || JSON.stringify(candidate, null, 2) };
}
