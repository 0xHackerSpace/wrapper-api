import assert from "node:assert/strict";
import test from "node:test";
import { checkOpenUi } from "../scripts/lib/openui-check.mjs";
import { GENERATIVE_UI_CATALOG, GENERATIVE_UI_CATALOG_RULES } from "../terraform/workers/ai/src/lib/generative-ui-rules.mjs";

test("catalog is read from the generated system prompt", () => {
  assert.deepEqual(Object.keys(GENERATIVE_UI_CATALOG), ["Stack", "Card", "TextContent", "Button", "Table", "BarChart", "Form", "Input"]);
  assert.deepEqual(GENERATIVE_UI_CATALOG.Input.params.at(-1), { name: "type", optional: true, values: ["text", "number", "email"] });
  assert.equal(GENERATIVE_UI_CATALOG.Form.params.length, 2);
  assert.match(GENERATIVE_UI_CATALOG_RULES, /Form: exactly 2/);
  assert.match(GENERATIVE_UI_CATALOG_RULES, /Input `type` must be one of "text", "number", "email"/);
  assert.match(GENERATIVE_UI_CATALOG_RULES, /no Input type "url"/);
});

test("checkOpenUi accepts valid output, including tricky strings, actions and objects", () => {
  const program = `root = Stack([title, card], "column", "medium")
title = TextContent("Foo(1, 2) \\"quoted\\", Input(x)", "heading")
card = Card("Contato", [form, chart])
form = Form("contact", [
  Input("email", "E-mail", "you@x.com", "email"),
  Input("age", "Idade", "", "number"),
  Button("Enviar", Action([@OpenUrl("https://x.test"), @ToAssistant("Send", {name: "a", "n": -1.5, ok: true})]), "primary"),
])
chart = BarChart(["a", "b"], [1, 2])`;
  assert.deepEqual(checkOpenUi(program), []);
});

test("checkOpenUi flags the deviations seen in real model output (issue #30)", () => {
  const program = `root = Stack([f])
f = Form("contact", [site, go], "extra")
site = Input("site", "Website", "https://", "url")
go = Button("Send", @ToAssistant("hi"))`;
  const errors = checkOpenUi(program);
  assert.equal(errors.length, 2);
  assert.match(errors[0], /line 2: Form takes 2-2 arguments, got 3/);
  assert.match(errors[1], /line 3: Input type "url" is not one of text, number, email/);
});

test("checkOpenUi flags unknown components, missing args, bad root and parse errors", () => {
  assert.deepEqual(checkOpenUi(`root = Stack([s])\ns = Select("x")\nc = Card("only title")`), [
    "line 2: unknown component Select",
    "line 3: Card takes 2-2 arguments, got 1",
  ]);
  assert.deepEqual(checkOpenUi(`root = Card("t", [])`), ["line 1: root must be a Stack(...)"]);
  assert.deepEqual(checkOpenUi(`t = TextContent("x")`), ["root is not defined"]);
  assert.deepEqual(checkOpenUi("```openui\nroot = Stack([])\n```"), []);
  assert.match(checkOpenUi('root = Stack([TextContent("x)])')[0], /^parse error/);
  assert.match(checkOpenUi("")[0], /parse error: line 1: empty output/);
});
