// Native approval cards for realistic Claude commands: the title repeats the
// exact command, sometimes thousands of characters long. Also covers unsafe
// characters, secrets, duplicate options, literal typed replies, reject-only
// choices and numbered form buttons.
import { test } from "node:test";
import assert from "node:assert/strict";
import { buildCard, parseAnswer } from "../src/slack/native-card.mjs";

const KEY = "0123456789abcdef01234567";
const CODE = KEY.slice(0, 6);
const aref = { sessionId: "s1", nonce: "n1", kind: "approval", createdAt: 1 };
const qref = { sessionId: "s1", nonce: "n1", kind: "question", createdAt: 1 };

const OPTIONS = [
  { option_id: "allow_always", name: "Always Allow", kind: "allow_always" },
  { option_id: "allow", name: "Allow", kind: "allow_once" },
  { option_id: "reject", name: "Reject", kind: "reject_once" },
];

// AoE stores the agent's title as tool_call.name and the raw input as args_preview.
const bash = (command, over = {}, args = {}) => ({
  nonce: "n1",
  tool_call: {
    id: "t1",
    name: command,
    kind: "execute",
    args_preview: JSON.stringify({ command, description: "Check the build", ...args }),
    started_at: "x",
  },
  destructive: false,
  options: OPTIONS,
  choice: false,
  requested_at: "x",
  resolved: null,
  ...over,
});

const sections = (card) => card.blocks.filter((b) => b.type === "section").map((b) => b.text.text);
const bodyOf = (card) => sections(card).join("");
const pres = (card) => card.blocks.filter((b) => b.type === "rich_text");
const codeOf = (card) => pres(card).map((b) => b.elements[0].elements[0].text).join("");
const beforeCode = (card) => card.blocks[card.blocks.findIndex((b) => b.type === "rich_text") - 1].text.text;
const buttons = (card) => card.blocks.filter((b) => b.type === "actions").flatMap((b) => b.elements);
const count = (hay, needle) => hay.split(needle).length - 1;

function longCommand(n) {
  const parts = [];
  for (let i = 0; parts.join(" && ").length < n; i++) parts.push(`test -f build/out-${i}.json && jq '.items[${i}] | .name' build/out-${i}.json`);
  return parts.join(" && ").slice(0, n).trimEnd();
}

function assertLimits(card) {
  assert.ok(card.blocks.length <= 50);
  for (const b of card.blocks) {
    if (b.type === "section") assert.ok(b.text.text.length > 0 && b.text.text.length <= 3000);
    if (b.type === "header") assert.ok(b.text.text.length <= 150);
    if (b.type === "section") assert.equal(b.text.type, "plain_text");
    if (b.type === "rich_text") {
      assert.equal(b.elements.length, 1);
      assert.equal(b.elements[0].type, "rich_text_preformatted");
      assert.equal(b.elements[0].elements.length, 1);
      const el = b.elements[0].elements[0];
      assert.deepEqual(Object.keys(el).sort(), ["text", "type"]);
      assert.equal(el.type, "text");
      assert.ok(el.text.length > 0 && el.text.length <= 3000);
      assert.doesNotMatch(el.text, /^[\udc00-\udfff]|[\ud800-\udbff]$/, "no split surrogate pair");
    }
    if (b.type === "actions") for (const e of b.elements) {
      assert.ok(e.text.text.length <= 75);
      if (e.confirm) assert.ok(e.confirm.text.text.length <= 300);
    }
  }
}

test("a 2085-character repeated command renders once, in full", () => {
  const cmd = longCommand(2085);
  assert.equal(cmd.length, 2085);
  const a = bash(cmd);
  const card = buildCard(aref, a, KEY, "repo (claude)", null);
  assert.ok(card, "long title no longer forces the dashboard");
  assertLimits(card);
  const body = bodyOf(card);
  assert.equal(codeOf(card), cmd, "command shown once, untruncated, as preformatted text");
  assert.equal(count(body, cmd.slice(0, 40)), 0, "command not repeated in plain text");
  assert.match(beforeCode(card), /\n\nCommand \(full\):$/);
  assert.match(body, /Description:\nCheck the build/);
  assert.doesNotMatch(body, /Other arguments/);
  assert.doesNotMatch(body + codeOf(card), /…/);
  const allow = buttons(card).find((b) => b.value === "allow");
  assert.match(allow.confirm.text.text, /Check the build/);
  assert.ok(!allow.confirm.text.text.includes(cmd.slice(0, 200)), "confirm carries no long name");
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: "allow" }), { decision: "Allow", option_id: "allow" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: `allow ${CODE}` }), { decision: "Allow", option_id: "allow" });
});

test("a 5000-character synthetic title and command fit across sections", () => {
  const cmd = longCommand(5000);
  const card = buildCard(aref, bash(cmd), KEY, "repo", null);
  assert.ok(card);
  assertLimits(card);
  assert.ok(pres(card).length >= 2);
  assert.equal(codeOf(card), cmd);
  assert.equal(count(bodyOf(card), cmd.slice(0, 40)), 0);
});

test("a long title that differs from the command is shown in full as well", () => {
  const title = "T".repeat(3000);
  const a = bash("npm test");
  a.tool_call.name = title;
  const card = buildCard(aref, a, KEY, "repo", null);
  assert.ok(card);
  assertLimits(card);
  assert.match(bodyOf(card), /Tool:\nT{3000}\n/);
  assert.match(beforeCode(card), /\nTool kind: execute\n\nCommand \(full\):$/);
  assert.equal(codeOf(card), "npm test");
  assert.doesNotMatch(buttons(card)[0].confirm.text.text, /TTTT/);
});

test("commands beyond the card bound fall back instead of truncating", () => {
  assert.equal(buildCard(aref, bash(longCommand(12000)), KEY, "repo", null), null);
  const a = bash("npm test");
  a.tool_call.name = "x".repeat(12000);
  assert.equal(buildCard(aref, a, KEY, "repo", null), null);
  const cut = bash("ls");
  cut.tool_call.args_preview = '{"command":"' + "x".repeat(100) + "…[truncated]";
  assert.equal(buildCard(aref, cut, KEY, "repo", null), null);
});

test("a command whose preformatted chunk would be only whitespace falls back on both paths", () => {
  const a = bash(" ".repeat(3000) + "npm test");
  assert.equal(buildCard(aref, a, KEY, "repo", null), null);
  assert.equal(parseAnswer(aref, a, KEY, { value: "allow" }), null);
  assert.equal(parseAnswer(aref, a, KEY, { text: `allow ${CODE}` }), null);
});

test("_aoe_ arguments from the agent are rendered, not hidden", () => {
  const card = buildCard(aref, bash("make", {}, { _aoe_env: "PROD=1" }), KEY, "repo", null);
  assert.match(bodyOf(card), /_aoe_env: PROD=1/);
});

test("invisible and bidi characters make the approval dashboard only", () => {
  for (const ch of ["\u202e", "\u2066", "\u200b", "\u00ad", "\u061c", "\ufeff", "\r", "\u001b", "\u2028", "\ufe0f", "\u{e0041}"]) {
    assert.equal(buildCard(aref, bash(`rm -rf build${ch}/tmp`), KEY, "repo", null), null, JSON.stringify(ch));
    const nameOnly = bash("ls");
    nameOnly.tool_call.name = `ls${ch}`;
    assert.equal(buildCard(aref, nameOnly, KEY, "repo", null), null, `name ${JSON.stringify(ch)}`);
    const opt = bash("ls", { options: [{ option_id: "allow", name: `Allow${ch}`, kind: "allow_once" }] });
    assert.equal(buildCard(aref, opt, KEY, "repo", null), null, `option ${JSON.stringify(ch)}`);
  }
  assert.ok(buildCard(aref, bash("printf 'a\\tb'\necho ok"), KEY, "repo", null), "tab and newline are fine");
});

test("secret-looking commands stay on the dashboard", () => {
  for (const cmd of [
    "GITHUB_TOKEN=abcdef123456 gh pr list",
    "export OPENAI_API_KEY=abcd1234efgh",
    "MY_SECRET='hunter2hunter2' ./run",
    "mysql --password hunter22 -e 'select 1'",
    "mysql --password=hunter22",
    "vault login --token \"s.abcdefghij\"",
    "deploy --api-key abcdef123456",
    "curl -u admin:hunter22 https://x",
    "curl -H 'Authorization: Bearer abcdefghijklmnop1234'",
    "echo xoxb-1234567890-abcdef",
  ]) {
    assert.equal(buildCard(aref, bash(cmd), KEY, "repo", null), null, cmd);
  }
  for (const cmd of ["npm test -- --max-tokens 100000", "gh auth login --with-token < token.txt", "git log --oneline"]) {
    assert.ok(buildCard(aref, bash(cmd), KEY, "repo", null), cmd);
  }
});

test("duplicate option ids fail closed", () => {
  const dup = bash("ls", {
    options: [
      { option_id: "x", name: "Allow", kind: "allow_once" },
      { option_id: "x", name: "Reject", kind: "reject_once" },
    ],
  });
  assert.equal(buildCard(aref, dup, KEY, "repo", null), null);
  const choiceDup = bash("ls", {
    choice: true,
    options: [
      { option_id: "c", name: "A", kind: "allow_once" },
      { option_id: "c", name: "B", kind: "allow_once" },
    ],
  });
  assert.equal(buildCard(aref, choiceDup, KEY, "repo", null), null);
});

test("typed approval replies must be literal", () => {
  const a = bash("ls");
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: ` Allow\t${CODE} ` }), { decision: "Allow", option_id: "allow" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: "Deny" }), { decision: "Deny", option_id: "reject" });
  for (const text of [
    `<https://evil.example|allow ${CODE}>`,
    `<mailto:x@y|allow ${CODE}>`,
    "<https://x|deny>",
    `allow ${CODE}.`,
    `allow\n${CODE}`,
    `*allow ${CODE}*`,
    `allow &amp; ${CODE}`,
    `allow ${CODE} please`,
    `allow ${CODE}\u200b`,
    "allow",
    "allow always",
    "yes",
  ]) {
    assert.equal(parseAnswer(aref, a, KEY, { text }), null, text);
  }
});

test("reject-only choice lists answer with Deny and the exact option id", () => {
  const a = bash("ls", {
    choice: true,
    options: [
      { option_id: "no-a", name: "Not now", kind: "reject_once" },
      { option_id: "no-b", name: "Use another approach", kind: "reject_once" },
    ],
  });
  const card = buildCard(aref, a, KEY, "repo", null);
  assert.ok(card);
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: "opt_1" }), { decision: "Deny", option_id: "no-b" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: "pick 1" }), { decision: "Deny", option_id: "no-a" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: "dismiss" }), { decision: "Cancelled" });
  const mixed = { ...a, options: [{ option_id: "y", name: "Yes", kind: "allow_once" }, { option_id: "n", name: "No", kind: "reject_once" }] };
  assert.equal(buildCard(aref, mixed, KEY, "repo", null), null);
  const always = { ...a, options: [{ option_id: "aa", name: "Yes", kind: "allow_always" }] };
  assert.equal(buildCard(aref, always, KEY, "repo", null), null);
});

test("AllowAlways is never produced", () => {
  const a = bash("ls");
  const card = buildCard(aref, a, KEY, "repo", null);
  for (const b of buttons(card)) {
    const body = parseAnswer(aref, a, KEY, { value: b.value });
    assert.notEqual(body?.decision, "AllowAlways");
    assert.notEqual(body?.option_id, "allow_always");
  }
});

test("long or repeated form labels get numbered buttons with full text in lines", () => {
  const shared = "Refactor the storage layer and keep the current public API for every caller, ";
  const options = [
    { value: "a", label: `${shared}variant A` },
    { value: "b", label: `${shared}variant B` },
  ];
  const e = { nonce: "n1", message: "Which plan?", mode: "form", requested_at: "x", resolved: null,
    questions: [{ field_key: "q", title: "Plan", required: true, kind: "single_select", options }] };
  const card = buildCard(qref, e, KEY, "repo", null);
  assertLimits(card);
  const labels = buttons(card).map((b) => b.text.text);
  assert.ok(labels[0].startsWith("1. ") && labels[1].startsWith("2. "));
  assert.notEqual(labels[0], labels[1]);
  assert.match(bodyOf(card), /1\) .*variant A/);
  assert.match(bodyOf(card), /2\) .*variant B/);
  assert.deepEqual(parseAnswer(qref, e, KEY, { value: buttons(card)[1].value }), { action: "accept", answers: { q: "b" } });

  const short = { ...e, questions: [{ ...e.questions[0], options: [{ value: "x", label: "Bar" }, { value: "y", label: "Line" }] }] };
  assert.deepEqual(buttons(buildCard(qref, short, KEY, "repo", null)).map((b) => b.text.text), ["Bar", "Line", "Skip", "Cancel"]);
  const twins = { ...e, questions: [{ ...e.questions[0], options: [{ value: "x", label: "Same" }, { value: "y", label: "same" }] }] };
  assert.deepEqual(buttons(buildCard(qref, twins, KEY, "repo", null)).slice(0, 2).map((b) => b.text.text), ["1. Same", "2. same"]);
});

test("a multiline command with heredoc, backticks and Slack markup is preformatted verbatim", () => {
  const cmd = [
    "cat > /tmp/notes.md <<'EOF'",
    "# Title",
    "  indented  two  spaces",
    "\tand a tab",
    "```js",
    "const x = `a ${b}`;",
    "```",
    "Ping <@U123> <!channel> <https://evil.example|click> &amp; & *bold* _it_ ~s~",
    "Description: forged label",
    "EOF",
    "",
    "git commit -m \"$(cat <<'MSG'",
    "Fix it",
    "",
    "MSG",
    ")\"",
  ].join("\n");
  const a = bash(cmd, {}, { description: "Write notes\nand commit", timeout: 60000 });
  const card = buildCard(aref, a, KEY, "repo", null);
  assert.ok(card);
  assertLimits(card);
  assert.equal(pres(card).length, 1);
  assert.equal(codeOf(card), cmd, "exact whitespace, newlines and markup");
  const kinds = card.blocks.map((b) => b.type);
  const at = kinds.indexOf("rich_text");
  assert.equal(kinds[at - 1], "section");
  assert.equal(kinds[at + 1], "section");
  assert.match(card.blocks[at - 1].text.text, /Command \(full\):$/);
  assert.equal(card.blocks[at + 1].text.text, "Description:\nWrite notes\nand commit\n\nOther arguments:\ntimeout: 60000");
  assert.equal(count(bodyOf(card), "<@U123>"), 0, "command is not repeated in plain text");
  assert.ok(!JSON.stringify(card.blocks).includes("mrkdwn"));
  assert.deepEqual(buttons(card).map((b) => b.text.text), ["Allow once", "Deny"]);
  assert.deepEqual(parseAnswer(aref, a, KEY, { text: `allow ${CODE}` }), { decision: "Allow", option_id: "allow" });
  assert.deepEqual(parseAnswer(aref, a, KEY, { value: "deny" }), { decision: "Deny", option_id: "reject" });
});

test("leading and trailing whitespace in the command is kept", () => {
  const cmd = "  echo start\n    echo nested\n";
  const card = buildCard(aref, bash(cmd), KEY, "repo", null);
  assert.equal(codeOf(card), cmd);
  for (const blank of ["", "   ", "\n\n"]) assert.equal(buildCard(aref, bash(blank), KEY, "repo", null), null, JSON.stringify(blank));
});

test("long multiline commands span preformatted blocks without splitting surrogate pairs", () => {
  const lines = [];
  for (let i = 0; lines.join("\n").length < 7000; i++) lines.push(`echo "step ${i} 🚀🚀" && \\`);
  const cmd = lines.join("\n") + "\ntrue";
  const card = buildCard(aref, bash(cmd), KEY, "repo", null);
  assert.ok(card);
  assertLimits(card);
  assert.ok(pres(card).length >= 3);
  assert.equal(codeOf(card), cmd);

  const emoji = "🚀".repeat(2000); // 4000 UTF-16 units, no newline to split on
  const e = buildCard(aref, bash(emoji), KEY, "repo", null);
  assertLimits(e);
  assert.equal(codeOf(e), emoji);
});

test("command blocks keep every safety fallback", () => {
  assert.equal(buildCard(aref, bash("cat <<EOF\nline\n" + "x".repeat(12000) + "\nEOF"), KEY, "repo", null), null, "oversized");
  assert.equal(buildCard(aref, bash("cat <<EOF\napi_key: abcdef123456\nEOF"), KEY, "repo", null), null, "secret on a later line");
  assert.equal(buildCard(aref, bash("ls", {}, { description: "token=abcdef123456" }), KEY, "repo", null), null, "secret in description");
  assert.equal(buildCard(aref, bash("echo a\r\necho b"), KEY, "repo", null), null, "CR");
  assert.equal(buildCard(aref, bash("echo a\n\u202eecho b"), KEY, "repo", null), null, "bidi");
  const cut = bash("ls");
  cut.tool_call.args_preview = '{"command":"cat <<EOF\\nline\\n…[truncated]';
  assert.equal(buildCard(aref, cut, KEY, "repo", null), null, "truncated");
});

test("approvals without a command keep plain sections only", () => {
  const a = bash("ls");
  a.tool_call = { id: "t1", name: "Edit file", kind: "edit", args_preview: JSON.stringify({ path: "a.txt", note: "x\ny" }), started_at: "x" };
  const card = buildCard(aref, a, KEY, "repo", null);
  assert.equal(pres(card).length, 0);
  assert.equal(bodyOf(card), "Approval needed: Edit file\nTool kind: edit\n\nArguments:\npath: a.txt\nnote: x\ny");
});
