// Slack native approval and question cards: rendering, limits, fail-closed
// cases and strict answer parsing against AoE 1.28 shapes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCard, parseAnswer } from "../src/slack/native-card.mjs";

const KEY = "0123456789abcdef01234567";
const CODE = KEY.slice(0, 6);
const aref = { sessionId: "s1", nonce: "n1", kind: "approval", createdAt: 1 };
const qref = { sessionId: "s1", nonce: "n1", kind: "question", createdAt: 1 };

const approval = (over = {}) => ({
  nonce: "n1",
  tool_call: { id: "t1", name: "Bash", kind: "execute", args_preview: JSON.stringify({ command: "npm test", description: "Run tests" }), started_at: "x" },
  destructive: false,
  options: [
    { option_id: "allow_always", name: "Always Allow", kind: "allow_always" },
    { option_id: "allow", name: "Allow", kind: "allow_once" },
    { option_id: "reject", name: "Reject", kind: "reject_once" },
  ],
  choice: false,
  requested_at: "x",
  resolved: null,
  ...over,
});

const form = (questions, over = {}) => ({ nonce: "n1", message: "Pick a chart", mode: "form", questions, requested_at: "x", resolved: null, ...over });
const q = (over) => ({ field_key: "question_0", title: "Chart", required: true, kind: "single_select", options: [], ...over });
const select = q({ options: [{ value: "Bar", label: "Bar", description: "Simple" }, { value: "line", label: "Line chart" }] });

const all = (card) => JSON.stringify(card.blocks);
const buttons = (card) => card.blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements);
const valueOf = (card, label) => buttons(card).find((b) => b.text.text === label)?.value;

function assertSlackLimits(card) {
  assert.ok(card.blocks.length <= 50);
  for (const b of card.blocks) {
    if (b.type === "header") assert.ok(b.text.text.length <= 150);
    if (b.type === "section") assert.ok(b.text.text.length <= 3000 && b.text.type === "plain_text");
    if (b.type === "actions") {
      assert.ok(b.elements.length <= 25);
      for (const e of b.elements) {
        assert.ok(e.text.text.length <= 75);
        assert.match(e.action_id, new RegExp(`^native:${KEY}:\\d+$`));
        assert.match(e.value, /^[a-zA-Z0-9_-]{1,64}$/);
      }
    }
  }
  const ids = buttons(card).map((b) => b.action_id);
  assert.deepEqual(ids, ids.map((_, i) => `native:${KEY}:${i}`));
}

test("approval renders command details with allow once and deny, never always", () => {
  const card = buildCard(aref, approval(), KEY, "my-session (claude)", "https://desk.example.org/s/1");
  assert.ok(card);
  assertSlackLimits(card);
  assert.match(all(card), /npm test/);
  assert.match(all(card), /Bash/);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Allow once", "Deny"]);
  assert.doesNotMatch(all(card), /Always Allow/);
  const allow = buttons(card)[0];
  assert.ok(allow.confirm, "allow asks for Slack confirmation");
  assert.match(all(card), new RegExp(`allow ${CODE}`));
  assert.match(all(card), /<https:\/\/desk\.example\.org\/s\/1\|Open the AoE dashboard>/);

  assert.deepEqual(parseAnswer(aref, approval(), KEY, { value: "allow" }), { decision: "Allow", option_id: "allow" });
  assert.deepEqual(parseAnswer(aref, approval(), KEY, { value: "deny" }), { decision: "Deny", option_id: "reject" });
  assert.deepEqual(parseAnswer(aref, approval(), KEY, { text: ` Allow  ${CODE.toUpperCase()} ` }), { decision: "Allow", option_id: "allow" });
  assert.deepEqual(parseAnswer(aref, approval(), KEY, { text: "deny" }), { decision: "Deny", option_id: "reject" });
});

test("approval answers reject anything outside the card", () => {
  const a = approval();
  for (const input of [
    { text: "allow" },
    { text: "allow 000000" },
    { text: "yes" },
    { text: "allow always" },
    { value: "allow_always" },
    { value: "AllowAlways" },
    { value: "opt_0" },
    { value: "bad value!" },
    { value: "allow", text: "allow" },
    {},
    null,
  ]) {
    assert.equal(parseAnswer(aref, a, KEY, input), null, JSON.stringify(input));
  }
  assert.equal(parseAnswer(aref, a, "ABC", { value: "allow" }), null);
  assert.equal(parseAnswer({ ...aref, nonce: "other" }, a, KEY, { value: "allow" }), null);
  assert.equal(parseAnswer(aref, { ...a, resolved: { decision: "Allow" } }, KEY, { value: "allow" }), null);
  assert.equal(parseAnswer(qref, a, KEY, { value: "allow" }), null);
});

test("approval with only allow_always or broad allow_once offers no allow", () => {
  const onlyAlways = approval({ options: [{ option_id: "a", name: "Always", kind: "allow_always" }, { option_id: "r", name: "Reject", kind: "reject_once" }] });
  const card = buildCard(aref, onlyAlways, KEY, "s", null);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Deny"]);
  assert.equal(parseAnswer(aref, onlyAlways, KEY, { text: `allow ${CODE}` }), null);
  assert.match(all(card), /dashboard/);

  const sneaky = approval({ options: [{ option_id: "acceptEdits", name: "Yes", kind: "allow_once" }] });
  assert.equal(buildCard(aref, sneaky, KEY, "s", null), null);
  const sneakyName = approval({ options: [{ option_id: "x", name: "Yes, for this session", kind: "allow_once" }] });
  assert.equal(buildCard(aref, sneakyName, KEY, "s", null), null);
});

test("approval fails closed without full context", () => {
  const tc = approval().tool_call;
  const cases = [
    approval({ options: undefined }),
    approval({ options: [] }),
    approval({ options: [{ option_id: "a", name: "A", kind: "allow_once" }, { option_id: "b", name: "B", kind: "allow_once" }, { option_id: "r", name: "R", kind: "reject_once" }] }),
    approval({ options: [{ option_id: "a", name: "A", kind: "weird" }] }),
    approval({ tool_call: { ...tc, args_preview: "" } }),
    approval({ tool_call: { ...tc, args_preview: '{"command":"rm' + "x".repeat(50) + "…[truncated]" } }),
    approval({ tool_call: { ...tc, prompt: "full prompt" } }),
    approval({ tool_call: { ...tc, diffs: [{ path: "a" }] } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ command: "x".repeat(20000) }) } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ command: "curl -H 'Authorization: Bearer abcdefghijklmnop1234'" }) } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ env: "TOKEN=" + "xoxb" + "-1234567890-abcdef" }) } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ k: "AKIA" + "ABCDEFGHIJKLMNOP" }) } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ u: "postgres://me:hunter22@db/x" }) } }),
    approval({ tool_call: { ...tc, args_preview: JSON.stringify({ c: "-----BEGIN RSA PRIVATE KEY-----" }) } }),
    approval({ nonce: "other" }),
    approval({ resolved: { decision: "Allow" } }),
    null,
  ];
  for (const [i, a] of cases.entries()) assert.equal(buildCard(aref, a, KEY, "s", null), null, `case ${i}`);
  assert.equal(buildCard(aref, approval(), "short", "s", null), null);
  assert.equal(buildCard({ ...aref, kind: "other" }, approval(), KEY, "s", null), null);
});

test("untrusted text stays plain: no mentions, links or markdown", () => {
  const a = approval({
    tool_call: { ...approval().tool_call, name: "<!channel> *Bash*", args_preview: JSON.stringify({ command: "echo <@U123> <https://evil|x>" }) },
  });
  const card = buildCard(aref, a, KEY, "<!here> sess\u202e", "javascript:alert(1)");
  assertSlackLimits(card);
  for (const b of card.blocks) {
    if (b.type === "section" || b.type === "header") assert.equal(b.text.type, "plain_text");
    if (b.type === "context") for (const e of b.elements) assert.equal(e.type, "plain_text");
  }
  assert.doesNotMatch(all(card), /\u202e/);
  assert.doesNotMatch(card.text, /<!/);
  assert.match(card.text, /&lt;!here&gt;/);
});

test("destructive approval uses danger styling and confirm", () => {
  const card = buildCard(aref, approval({ destructive: true }), KEY, "s", null);
  const allow = buttons(card)[0];
  assert.equal(allow.style, "danger");
  assert.equal(allow.confirm.style, "danger");
  assert.match(all(card), /Destructive action/);
});

test("choice approval lists options and honors option ids", () => {
  const a = approval({
    choice: true,
    options: [
      { option_id: "opt-a", name: "Use Postgres", kind: "allow_once" },
      { option_id: "opt-b", name: "Use SQLite", kind: "allow_once" },
    ],
  });
  const card = buildCard(aref, a, KEY, "s", null);
  assertSlackLimits(card);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Use Postgres", "Use SQLite", "Dismiss"]);
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: valueOf(card, "Use SQLite") }), { decision: "Allow", option_id: "opt-b" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: "dismiss" }), { decision: "Cancelled" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: "pick 1" }), { decision: "Allow", option_id: "opt-a" });
  assert.equal(parseAnswer(aref, a, KEY, { text: "pick 3" }), null);
  assert.equal(parseAnswer(aref, a, KEY, { value: "opt_2" }), null);

  const destructive = { ...a, destructive: true };
  const dcard = buildCard(aref, destructive, KEY, "s", null);
  assert.ok(buttons(dcard)[0].confirm);
  assert.equal(parseAnswer(aref, destructive, KEY, { text: "pick 1" }), null);
  assert.deepEqual(parseAnswer(aref, destructive, KEY, { text: `pick 1 ${CODE}` }), { decision: "Allow", option_id: "opt-a" });

  const always = { ...a, options: a.options.map((o) => ({ ...o, kind: "allow_always" })) };
  assert.equal(buildCard(aref, always, KEY, "s", null), null);
});

test("single select question uses buttons with REST values, skip and cancel", () => {
  const e = form([select]);
  const card = buildCard(qref, e, KEY, "s", null);
  assertSlackLimits(card);
  assert.match(all(card), /Pick a chart/);
  assert.match(all(card), /Simple/);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Bar", "Line chart", "Skip", "Cancel"]);
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: valueOf(card, "Line chart") }), { action: "accept", answers: { question_0: "line" } });
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: "skip" }), { action: "decline" });
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: "cancel" }), { action: "cancel" });
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "1" }), { action: "accept", answers: { question_0: "Bar" } });
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "1: 2" }), { action: "accept", answers: { question_0: "line" } });
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "Skip" }), { action: "decline" });
  for (const text of ["3", "0", "Bar", "1,2", ""]) assert.equal(parseAnswer(qref, e, KEY, { text }), null, text);
  assert.equal(parseAnswer(qref, e, KEY, { value: "opt_9" }), null);
  assert.equal(parseAnswer(qref, e, KEY, { value: "allow" }), null);
});

test("boolean question offers yes and no buttons", () => {
  const e = form([q({ kind: "boolean", title: "Proceed?" })]);
  const card = buildCard(qref, e, KEY, "s", null);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Yes", "No", "Skip", "Cancel"]);
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: "no" }), { action: "accept", answers: { question_0: false } });
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "yes" }), { action: "accept", answers: { question_0: true } });
  assert.equal(parseAnswer(qref, e, KEY, { text: "maybe" }), null);
});

test("notification previews escape question text, keep option labels, and exclude tool commands", () => {
  const e = form([q({ title: "Send to <!here>?", options: [{ label: "A & <@U123>", value: "internal" }] })]);
  const card = buildCard(qref, e, KEY, "Charts", null);
  assert.match(card.text, /^1\. Send to &lt;!here&gt;\? .*A &amp; &lt;@U123&gt;/);
  assert.match(card.text, /reply in this thread/i);
  assert.doesNotMatch(card.text, /internal|<@|<!/);
  assert.doesNotMatch(buildCard(aref, approval(), KEY, "Prompt", null).text, /npm test/);
  const big = form([q({ ...select, description: "&".repeat(5000) })]);
  const preview = buildCard(qref, big, KEY, "Charts", null).text;
  assert.ok(preview.length <= 4000);
  assert.match(preview, /…$/);
  assert.doesNotMatch(preview, /&[a-z]*…$/);
});

test("submit validates card, field, option and multi-select bounds against the original form", () => {
  const multi = q({
    kind: "multi_select", min_items: 2, max_items: 2,
    options: ["a", "b", "c"].map((value) => ({ value, label: "X".repeat(100) })),
  });
  const e = form([multi, q({ field_key: "show", title: "Show?", kind: "boolean" })]);
  const card = buildCard(qref, e, KEY, "Charts", null);
  assertSlackLimits(card);
  const [a, b] = card.blocks.filter((block) => block.accessory);
  assert.equal(a.accessory.type, "multi_static_select");
  assert.equal(b.accessory.type, "static_select");
  assert.ok(a.accessory.options.every((o) => o.text.text.length <= 75));
  assert.match(a.accessory.options[1].text.text, /^2\. X+…$/);
  const state = (picks) => ({
    [a.block_id]: { [a.accessory.action_id]: { type: a.accessory.type, selected_options: picks.map((value) => ({ value })) } },
    [b.block_id]: { [b.accessory.action_id]: { type: b.accessory.type, selected_option: b.accessory.options[1] } },
  });
  const submit = (values, key = KEY) => parseAnswer(qref, e, key, { value: "submit", state: values });
  const valid = state(["1", "3"]);
  const expected = { action: "accept", answers: { question_0: ["a", "c"], show: false } };
  assert.deepEqual(submit(valid), expected);
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "1: 1,3\n2: no" }), expected);
  assert.equal(submit(valid, "b".repeat(24)), null);
  for (const picks of [[], ["1"], ["1", "1"], ["1", "4"], ["1", "2", "3"], ["1", 2], ["1", "2,3"]]) {
    assert.equal(submit(state(picks)), null);
  }
  for (const invalid of [null, undefined, {}, { ...valid, extra: {} }, { ...valid, [b.block_id]: valid[a.block_id] }]) {
    assert.equal(submit(invalid), null);
  }
  assert.equal(parseAnswer(aref, approval(), KEY, { value: "submit", state: valid }), null);
  assert.equal(parseAnswer(qref, form([select]), KEY, { value: "submit", state: valid }), null);
});

test("a single multi-select menu accepts multiple choices without a thread reply", () => {
  const e = form([{ ...select, kind: "multi_select" }]);
  const { block_id, accessory } = buildCard(qref, e, KEY, "Charts", null).blocks.find((b) => b.accessory);
  const state = { [block_id]: { [accessory.action_id]: { type: accessory.type, selected_options: accessory.options } } };
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: "submit", state }), {
    action: "accept", answers: { question_0: ["Bar", "line"] },
  });
});

test("multi-field form uses typed lines with strict validation", () => {
  const qs = [
    q({ field_key: "pick", kind: "multi_select", title: "Pick", min_items: 1, max_items: 2, options: [{ value: "a", label: "A" }, { value: "b", label: "B" }, { value: "c", label: "C" }] }),
    q({ field_key: "name", kind: "free_text", title: "Name", max_length: 5 }),
    q({ field_key: "count", kind: "integer", title: "Count", minimum: 1, maximum: 10, required: false }),
    q({ field_key: "ratio", kind: "number", title: "Ratio", required: false }),
  ];
  const e = form(qs);
  const card = buildCard(qref, e, KEY, "s", null);
  assertSlackLimits(card);
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Skip", "Cancel"]);
  assert.match(all(card), /one line per answer/);
  assert.match(all(card), /at most 2/);
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "1: 1, 3\n2: Bob &amp; Al\n3: 4" }), null, "name too long");
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "1: 1, 3\n2: B&amp;A\n3: 4\n4: -0.5" }), {
    action: "accept",
    answers: { pick: ["a", "c"], name: "B&A", count: 4, ratio: -0.5 },
  });
  for (const text of [
    "1: 1",
    "2: Bob",
    "1: 1,2,3\n2: Bob",
    "1: 1,1\n2: Bob",
    "1: 4\n2: Bob",
    "1: 1\n2: Bob\n3: 11",
    "1: 1\n2: Bob\n3: 2.5",
    "1: 1\n2: Bob\n2: Al",
    "1: 1\n2: Bob\n5: x",
    "1: 1\n2: <@U123>",
    "1: 1\n2: Bob\u0007",
  ]) {
    assert.equal(parseAnswer(qref, e, KEY, { text }), null, text);
  }
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "cancel" }), { action: "cancel" });
});

test("single free text accepts the whole reply and decodes Slack links", () => {
  const e = form([q({ kind: "free_text", title: "Notes" })]);
  assert.deepEqual(parseAnswer(qref, e, KEY, { text: "see <https://x.example/a|x.example/a>\nthanks" }), {
    action: "accept",
    answers: { question_0: "see x.example/a\nthanks" },
  });
});

test("question card fails closed for URL mode and malformed forms", () => {
  for (const e of [
    { nonce: "n1", message: "Sign in", mode: "url", url: "https://x", elicitation_id: "e", requested_at: "x", resolved: null },
    form([]),
    form([q({ options: [] })]),
    form([q({ kind: "date" })]),
    form([select, select]),
    form([q({ options: [{ value: "a", label: "A" }, { value: "a", label: "B" }] })]),
    form([q({ kind: "free_text", options: [{ value: "a", label: "A" }] })]),
    form([q({ kind: "free_text", title: "token: abcdefghijklmnop" })]),
    form([select], { resolved: { outcome: "Accepted" } }),
  ]) {
    assert.equal(buildCard(qref, e, KEY, "s", null), null, JSON.stringify(e).slice(0, 80));
  }
});

test("older forms without a mode tag still render", () => {
  const { mode, ...e } = form([select]);
  assert.ok(buildCard(qref, e, KEY, "s", null));
});

test("long option lists stay within Slack limits", () => {
  const options = Array.from({ length: 20 }, (_, i) => ({ value: `v${i}`, label: `Option ${i} ${"x".repeat(120)}`, description: "d".repeat(300) }));
  const e = form([q({ options })]);
  const card = buildCard(qref, e, KEY, "h".repeat(400), null);
  assertSlackLimits(card);
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: buttons(card)[19].value }), { action: "accept", answers: { question_0: "v19" } });
  assert.equal(buildCard(qref, form([q({ options: [...options, { value: "z", label: "Z" }] })]), KEY, "s", null), null);
});
