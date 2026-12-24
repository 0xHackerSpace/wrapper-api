// Strict OpenUI Lang checker for scripts/eval-generative-ui.mjs (issue #30).
// shortcut: own mini parser instead of the front's (@openuidev/lang-core needs
// zod + TS); swap for the real parser if this repo ever takes those deps.
// It is stricter than the front on purpose: a deviation the front tolerates
// (Input type "url", extra Form argument) still counts as a failure here,
// because the goal is to measure the prompt.
import { GENERATIVE_UI_CATALOG } from "../../terraform/workers/ai/src/lib/generative-ui-rules.mjs";

export function checkOpenUi(output, catalog = GENERATIVE_UI_CATALOG) {
  // lang-core renders fenced output fine, so a ``` fence line is not a failure.
  const source = output.replace(/^```.*$/gm, "");
  const errors = [];
  const defined = new Set();
  let pos = 0;

  const line = () => source.slice(0, pos).split("\n").length;
  const fail = (message) => {
    throw new Error(`line ${line()}: ${message}`);
  };
  const skip = () => {
    while (pos < source.length && /\s/.test(source[pos])) pos++;
  };
  const eat = (char) => {
    skip();
    if (source[pos] !== char) fail(`expected '${char}', got '${source[pos] ?? "end of input"}'`);
    pos++;
  };
  const ident = () => {
    skip();
    const match = /^@?[A-Za-z_]\w*/.exec(source.slice(pos));
    if (!match) fail(`unexpected '${source[pos] ?? "end of input"}'`);
    pos += match[0].length;
    return match[0];
  };

  function list(close) {
    const items = [];
    skip();
    while (source[pos] !== close) {
      items.push(expr());
      skip();
      if (source[pos] === ",") pos++;
      else if (source[pos] !== close) fail(`expected ',' or '${close}'`);
      skip();
    }
    pos++;
    return items;
  }

  function checkCall(name, args) {
    if (name.startsWith("@") || name === "Action") return;
    const spec = catalog[name];
    if (!spec) return errors.push(`line ${line()}: unknown component ${name}`);
    const required = spec.params.filter((param) => !param.optional).length;
    if (args.length < required || args.length > spec.params.length) {
      errors.push(`line ${line()}: ${name} takes ${required}-${spec.params.length} arguments, got ${args.length}`);
    }
    spec.params.forEach((param, i) => {
      const arg = args[i];
      if (param.values && arg?.kind === "string" && !param.values.includes(arg.value)) {
        errors.push(`line ${line()}: ${name} ${param.name} "${arg.value}" is not one of ${param.values.join(", ")}`);
      }
    });
  }

  function expr() {
    skip();
    const c = source[pos];
    if (c === '"') {
      const match = /^"((?:[^"\\\n]|\\.)*)"/.exec(source.slice(pos));
      if (!match) fail("unterminated string");
      pos += match[0].length;
      return { kind: "string", value: JSON.parse(match[0]) };
    }
    if (/[-\d]/.test(c)) {
      const match = /^-?\d+(\.\d+)?/.exec(source.slice(pos));
      if (!match) fail(`bad number`);
      pos += match[0].length;
      return { kind: "number" };
    }
    if (c === "[") {
      pos++;
      return { kind: "array", items: list("]") };
    }
    if (c === "{") {
      pos++;
      skip();
      while (source[pos] !== "}") {
        if (source[pos] === '"') expr();
        else ident();
        eat(":");
        expr();
        skip();
        if (source[pos] === ",") pos++;
        else if (source[pos] !== "}") fail("expected ',' or '}'");
        skip();
      }
      pos++;
      return { kind: "object" };
    }
    const name = ident();
    skip();
    if (source[pos] === "(") {
      pos++;
      const args = list(")");
      checkCall(name, args);
      return { kind: "call", name };
    }
    if (name.startsWith("@")) fail(`${name} must be called`);
    return { kind: ["true", "false", "null"].includes(name) ? "literal" : "ref", name };
  }

  try {
    skip();
    if (!source.trim()) fail("empty output");
    while (pos < source.length) {
      const name = ident();
      eat("=");
      const value = expr();
      if (name === "root" && !(value.kind === "call" && value.name === "Stack")) {
        errors.push(`line ${line()}: root must be a Stack(...)`);
      }
      defined.add(name);
      skip();
    }
  } catch (error) {
    errors.push(`parse error: ${error.message}`);
  }
  if (!defined.has("root") && !errors.some((error) => error.startsWith("parse error"))) {
    errors.push("root is not defined");
  }
  return errors;
}
