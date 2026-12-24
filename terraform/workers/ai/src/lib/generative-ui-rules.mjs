// Extra rules appended to the generated GENERATIVE_UI_SYSTEM_PROMPT (issue #30).
// Kept out of generative-ui-prompt.mjs because that file is regenerated from
// ingredient-generative-ui. The catalog is read back from the prompt's
// "## Component Signatures" lines, so the rules follow a regenerated prompt.
import { GENERATIVE_UI_SYSTEM_PROMPT } from "./generative-ui-prompt.mjs";

// Splits on commas outside (), [], {} and strings.
export function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = false;
  let start = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quote) {
      if (c === "\\") i++;
      else if (c === '"') quote = false;
    } else if (c === '"') quote = true;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth--;
    else if (c === "," && depth === 0) {
      parts.push(text.slice(start, i).trim());
      start = i + 1;
    }
  }
  const last = text.slice(start).trim();
  if (last) parts.push(last);
  return parts;
}

// { Input: { params: [{ name, optional, values? }] }, ... }; `values` only for
// string enums like type?: "text" | "number" | "email".
export function parseCatalog(prompt = GENERATIVE_UI_SYSTEM_PROMPT) {
  const section = prompt.split("## Component Signatures")[1]?.split("\n## ")[0] ?? "";
  const catalog = {};
  for (const line of section.split("\n")) {
    const match = line.match(/^([A-Z]\w*)\((.*)\) — /);
    if (!match) continue;
    const params = splitTopLevel(match[2]).map((param) => {
      const [, name, optional, type] = param.match(/^(\w+)(\??):\s*(.*)$/);
      const options = type.split("|").map((option) => option.trim());
      const values = options.every((option) => /^"[^"]*"$/.test(option))
        ? options.map((option) => option.slice(1, -1))
        : undefined;
      return { name, optional: optional === "?", values };
    });
    catalog[match[1]] = { params };
  }
  return catalog;
}

export const GENERATIVE_UI_CATALOG = parseCatalog();

function arity({ params }) {
  const required = params.filter((param) => !param.optional).length;
  return required === params.length ? `exactly ${required}` : `${required} to ${params.length}`;
}

function quoted(values) {
  return values.map((value) => `"${value}"`).join(", ");
}

export function buildCatalogRules(catalog = GENERATIVE_UI_CATALOG) {
  const names = Object.keys(catalog);
  const invented = ["Select", "Checkbox", "TextArea", "Image", "Link"].filter((name) => !catalog[name]);
  const lines = [
    "## Catalog Rules (STRICT)",
    `- The only components are: ${names.join(", ")}. Never invent other components${invented.length ? ` (no ${invented.join(", ")}, etc.)` : ""}.`,
    "- Never pass more arguments than a component's signature lists. Number of positional arguments per component:",
    ...names.map((name) => `  - ${name}: ${arity(catalog[name])}`),
  ];
  for (const name of names) {
    for (const param of catalog[name].params) {
      if (param.values) {
        lines.push(`- ${name} \`${param.name}\` must be one of ${quoted(param.values)}. Nothing else.`);
      }
    }
  }
  if (catalog.Input && catalog.Form) {
    const type = catalog.Input.params.find((param) => param.name === "type");
    // "url" was seen in real model output (issue #30); the others are HTML types it may reach for.
    const missing = ["url", "tel", "date", "password"].filter((value) => !type?.values?.includes(value));
    if (type?.values && missing.length) {
      lines.push(
        `- There is no Input type ${quoted(missing)}: for those fields use type "${type.values[0]}" or omit the type.`
      );
    }
    lines.push(
      `- Form takes only (${catalog.Form.params.map((param) => param.name).join(", ")}). Put every Input and Button inside its children array; never add a submit label, action or any extra argument to Form.`
    );
  }
  return lines.join("\n");
}

export const GENERATIVE_UI_CATALOG_RULES = buildCatalogRules();
