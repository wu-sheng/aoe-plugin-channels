// Slack cards for AoE 1.28 native approvals and form elicitations.
//
// Shapes follow web/src/lib/acpTypes.ts (Approval, Elicitation) and the REST
// bodies of src/server/api/acp/prompt.rs: approvals take
// {decision, option_id?}, elicitations take {action, answers?}.
//
// Safety rules:
//   - Untrusted text is rendered only as plain_text (no mentions, links or
//     markdown), except a command, which goes verbatim into rich_text
//     preformatted text elements (also literal, never mrkdwn) so newlines,
//     indentation and backticks survive. The fallback `text` is escaped for
//     mrkdwn.
//   - An approval renders only with complete context: parseable, untruncated
//     args, no unrendered diffs, no secret-looking content, no invisible or
//     bidi characters, unique option ids, within size. Every argument is shown
//     in full (including _aoe_* keys, which AoE does not add to raw approvals);
//     nothing is cut. Anything else returns null so the caller points at the
//     dashboard.
//   - Every allow names an explicit allow_once option. AoE maps a bare Allow
//     to allow_always when no allow_once exists, so a bare Allow is never sent.
//     AllowAlways, reject_always and options whose id or name suggests a
//     broader grant are never offered.
//   - parseAnswer rebuilds the card plan from the request, so only actions the
//     current card offers can resolve it. Typed approval replies must be the
//     literal command (no Slack links, entities or other text).

import { escapeMrkdwn } from "./escape.mjs";

const KEY_RE = /^[0-9a-f]{24}$/;
const VALUE_RE = /^[a-zA-Z0-9_-]{1,64}$/;
const SECTION_MAX = 2900; // Slack text objects allow 3000
const MAX_SECTIONS = 4;
const MAX_OPTIONS = 20;
const MAX_FIELDS = 10;
const MAX_TYPED = 8000;
const MAX_VALUE = 2000;
const APPROVAL_KINDS = new Set(["allow_once", "allow_always", "reject_once", "reject_always"]);
const FIELD_KINDS = new Set(["free_text", "single_select", "multi_select", "number", "integer", "boolean"]);
const BROAD_RE =
  /always|session|bypass|accept[\s_-]*edits|auto|\ball\b|permanent|forever|yolo|danger|don'?t[\s_-]*ask|without[\s_-]*ask|trust|skip[\s_-]*perm|full[\s_-]*access/i;
const SECRET_RES = [
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/,
  /\bxapp-[A-Za-z0-9-]{8,}/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/,
  /\bsk-[A-Za-z0-9_-]{20,}/,
  /\bAIza[0-9A-Za-z_-]{30,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
  /\b[a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:[^\s/@]+@/i,
  // key=value and key: value, including ENV_VAR_TOKEN= and api_key: forms
  /(?:^|[^A-Za-z0-9])[A-Za-z0-9_-]*(?:password|passwd|pwd|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|credentials?)[A-Za-z0-9_-]*["']?\s*[:=]\s*["']?[^\s"',}]{6,}/i,
  // inline flags: --password value, --api-key=value, --token "value"
  /(?:^|[\s"'])--?[A-Za-z0-9-]*(?:password|passwd|secret|token|api-?key|access-?key)[A-Za-z0-9-]*(?:=|\s+)["']?(?!\d+(?:\s|$))[^\s"'<>|&;-][^\s"']{5,}/i,
  /(?:^|\s)(?:-u|--user)[\s=]+[^\s:]+:[^\s]{4,}/,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{12,}/i,
];
// C0/C1 controls except tab and newline, zero-width and bidi overrides.
const INVISIBLE_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g;
// Approvals refuse these instead of stripping them, so Slack never shows a
// command that differs from the one AoE runs. Adds CR, soft hyphen, Arabic
// letter mark, Mongolian vowel separator, line/paragraph separators, variation
// selectors and tag characters to the set above.
const UNSAFE_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u206f\ufe00-\ufe0f\ufeff\u{e0000}-\u{e007f}]/u;
const BUTTON_MAX = 75;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max;
const clean = (s) => String(s ?? "").replace(/\r\n?/g, "\n").replace(INVISIBLE_RE, "");
const plain = (text) => ({ type: "plain_text", text, emoji: false });

function cut(s, n) {
  if (s.length <= n) return s;
  let t = s.slice(0, n - 1);
  if (/[\ud800-\udbff]$/.test(t)) t = t.slice(0, -1);
  return t + "…";
}

function chunks(s) {
  const out = [];
  while (s.length > 0) {
    let n = Math.min(SECTION_MAX, s.length);
    if (n < s.length) {
      const nl = s.lastIndexOf("\n", n);
      if (nl > SECTION_MAX / 2) n = nl + 1;
      else if (/[\ud800-\udbff]/.test(s[n - 1])) n -= 1;
    }
    out.push(s.slice(0, n));
    s = s.slice(n);
  }
  return out;
}

function parseJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    return undefined;
  }
}

// Every key is shown; `skip` only names keys already rendered verbatim above.
function renderArgs(args, skip) {
  if (!isObj(args)) return JSON.stringify(args, null, 2);
  return Object.entries(args)
    .filter(([k]) => !skip.has(k))
    .map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v, null, 2)}`)
    .join("\n");
}

const validOption = (o) =>
  isObj(o) && str(o.option_id, 256) && str(o.name, 500) && APPROVAL_KINDS.has(o.kind);
const broad = (o) => BROAD_RE.test(o.option_id) || BROAD_RE.test(o.name);
const oneLine = (v, max) => typeof v === "string" && v.trim() !== "" && v.length <= max && !/\n/.test(v) ? v.trim() : null;

// Button text is cut at 75 characters. When that cut, or a repeated label,
// could make two buttons look alike, number them to match the full text listed
// in the card body.
function numberLabels(labels) {
  const shown = labels.map((l) => clean(l).replace(/\s+/g, " ").trim());
  const seen = new Set(shown.map((l) => l.toLowerCase()));
  const ambiguous = seen.size !== shown.length || shown.some((l) => l.length > BUTTON_MAX);
  return ambiguous ? shown.map((l, i) => `${i + 1}. ${l}`) : labels;
}

function approvalPlan(a, code) {
  const tc = a.tool_call;
  if (!isObj(tc) || !str(tc.name, SECTION_MAX * MAX_SECTIONS) || typeof tc.args_preview !== "string") return null;
  if (tc.prompt != null || (Array.isArray(tc.diffs) && tc.diffs.length > 0)) return null;
  if (tc.diffs != null && !Array.isArray(tc.diffs)) return null;
  const args = parseJson(tc.args_preview);
  if (args === undefined || args === null) return null; // empty or truncated
  const options = a.options;
  if (!Array.isArray(options) || options.length === 0 || options.length > MAX_OPTIONS) return null;
  if (!options.every(validOption)) return null;
  if (new Set(options.map((o) => o.option_id)).size !== options.length) return null;
  if (a.plan != null && typeof a.plan !== "string") return null;
  const destructive = a.destructive === true;
  const choice = a.choice === true;
  const kindText = str(tc.kind, 100) ? tc.kind : null;

  // Claude repeats the exact command as the title. Show it once, in full.
  const command = isObj(args) && typeof args.command === "string" ? args.command : null;
  const title = destructive ? "Destructive action" : choice ? "Question" : "Approval needed";
  const shortName = oneLine(tc.name, 100);
  const sameAsCommand = command !== null && tc.name === command;
  const lines = [sameAsCommand || !shortName ? title : `${title}: ${tc.name}`];
  if (!sameAsCommand && !shortName) lines.push("", "Tool:", tc.name);
  if (kindText) lines.push(`Tool kind: ${kindText}`);
  const skip = new Set();
  // The command is kept out of `lines`; plan() renders it at index cmdAt.
  let cmdAt = -1;
  if (command !== null) {
    lines.push("", "Command (full):");
    cmdAt = lines.length;
    skip.add("command");
    if (typeof args.description === "string") {
      lines.push("Description:", args.description);
      skip.add("description");
    }
  }
  if (a.plan && isObj(args) && args.plan === a.plan) skip.add("plan");
  const argText = renderArgs(args, skip);
  if (argText) lines.push("", command !== null ? "Other arguments:" : "Arguments:", argText);
  if (a.plan) lines.push("", "Plan:", a.plan);
  const raw = [...lines, command ?? "", ...options.flatMap((o) => [o.option_id, o.name])].join("\n");
  if (UNSAFE_RE.test(raw)) return null;
  const summary =
    oneLine(isObj(args) ? args.description : null, 120) ??
    (sameAsCommand ? null : oneLine(tc.name, 120)) ??
    (kindText ? `this ${kindText} request` : "this request");

  const buttons = [];
  const typed = new Map();
  if (choice) {
    const kind = options[0].kind;
    if (kind !== "allow_once" && kind !== "reject_once") return null;
    if (options.some((o) => o.kind !== kind || broad(o))) return null;
    const confirm = destructive && kind === "allow_once";
    // native-api checkBody (and AoE's decision_for_option) pair reject_once with Deny.
    const decision = kind === "allow_once" ? "Allow" : "Deny";
    lines.push("", "Options:", ...options.map((o, i) => `${i + 1}. ${o.name}`));
    const labels = numberLabels(options.map((o) => o.name));
    options.forEach((o, i) => {
      const body = { decision, option_id: o.option_id };
      buttons.push({ value: `opt_${i}`, label: labels[i], body, confirm: confirm ? "Choose this answer" : null });
      typed.set(confirm ? `pick ${i + 1} ${code}` : `pick ${i + 1}`, body);
    });
    buttons.push({ value: "dismiss", label: "Dismiss", body: { decision: "Cancelled" } });
    typed.set("dismiss", { decision: "Cancelled" });
    const pick = confirm ? `pick <number> ${code}` : "pick <number>";
    return { title: destructive ? "Destructive action" : "Question", lines, buttons, typed, help: `Or reply in this thread with “${pick}” or “dismiss”.`, destructive, summary, command, cmdAt };
  }

  const once = options.filter((o) => o.kind === "allow_once");
  const rejects = options.filter((o) => o.kind === "reject_once");
  if (once.length > 1 || rejects.length > 1) return null; // ambiguous
  const allow = once[0] && !broad(once[0]) ? once[0] : null;
  const deny = rejects[0] && !broad(rejects[0]) ? rejects[0] : null;
  if (!allow && !deny) return null;
  const help = [];
  if (allow) {
    const body = { decision: "Allow", option_id: allow.option_id };
    buttons.push({ value: "allow", label: "Allow once", body, style: destructive ? "danger" : "primary", confirm: "Allow once" });
    typed.set(`allow ${code}`, body);
    help.push(`“allow ${code}”`);
  }
  if (deny) {
    const body = { decision: "Deny", option_id: deny.option_id };
    buttons.push({ value: "deny", label: "Deny", body });
    typed.set("deny", body);
    help.push("“deny”");
  }
  let text = `Or reply in this thread with ${help.join(" or ")}.`;
  if (options.length > buttons.length) text += " Other choices are on the dashboard.";
  return { title: destructive ? "Destructive action" : "Approval needed", lines, buttons, typed, help: text, destructive, summary, command, cmdAt };
}

function validQuestion(q) {
  if (!isObj(q) || !str(q.field_key, 128) || !FIELD_KINDS.has(q.kind) || typeof q.required !== "boolean") return false;
  if (q.title != null && typeof q.title !== "string") return false;
  if (q.description != null && typeof q.description !== "string") return false;
  if (!Array.isArray(q.options)) return false;
  const select = q.kind === "single_select" || q.kind === "multi_select";
  if (!select) return q.options.length === 0;
  if (q.options.length === 0 || q.options.length > MAX_OPTIONS) return false;
  const ok = q.options.every(
    (o) => isObj(o) && typeof o.value === "string" && o.value.length <= MAX_VALUE && str(o.label, 1000) &&
      (o.description == null || typeof o.description === "string"),
  );
  return ok && new Set(q.options.map((o) => o.value)).size === q.options.length;
}

const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);

function hint(q) {
  const parts = [];
  if (q.kind === "single_select") parts.push("pick one number");
  if (q.kind === "multi_select") {
    parts.push("numbers separated by commas");
    if (num(q.min_items) != null) parts.push(`at least ${q.min_items}`);
    if (num(q.max_items) != null) parts.push(`at most ${q.max_items}`);
  }
  if (q.kind === "boolean") parts.push("yes or no");
  if (q.kind === "free_text") {
    parts.push("text");
    if (num(q.min_length) != null) parts.push(`at least ${q.min_length} characters`);
    if (num(q.max_length) != null) parts.push(`at most ${q.max_length} characters`);
    if (str(q.format, 50)) parts.push(q.format);
  }
  if (q.kind === "number" || q.kind === "integer") {
    parts.push(q.kind === "integer" ? "whole number" : "number");
    if (num(q.minimum) != null) parts.push(`min ${q.minimum}`);
    if (num(q.maximum) != null) parts.push(`max ${q.maximum}`);
  }
  if (!q.required) parts.push("optional");
  return parts.join(", ");
}

function questionPlan(e) {
  if ((e.mode ?? "form") !== "form" || e.url != null) return null; // URL mode stays on the dashboard
  if (typeof e.message !== "string") return null;
  const qs = e.questions;
  if (!Array.isArray(qs) || qs.length === 0 || qs.length > MAX_FIELDS || !qs.every(validQuestion)) return null;
  if (new Set(qs.map((q) => q.field_key)).size !== qs.length) return null;

  const lines = [];
  if (str(e.title, 1000)) lines.push(e.title);
  if (e.message) lines.push(e.message);
  if (str(e.description, 2000)) lines.push(e.description);
  const fields = qs.map((q, i) => {
    const field = [`${i + 1}. ${q.title || q.field_key} (${hint(q)})`];
    if (q.description) field.push(q.description);
    q.options.forEach((o, j) => {
      const extra = o.description ? ` — ${o.description}` : "";
      field.push(`   ${j + 1}) ${o.label}${extra}${o.preview ? " (preview on dashboard)" : ""}`);
    });
    return field;
  });

  // Claude pairs each choice with an optional "Other" text field. Keep the
  // original field numbers for typed replies, including replies to older cards.
  const pickable = qs.filter((q) => q.options.length || q.kind === "boolean");
  const canPick = pickable.length > 0 && qs.every((q) => !q.required || pickable.includes(q));
  const only = canPick && pickable.length === 1 && pickable[0].kind !== "multi_select" ? pickable[0] : null;
  const menus = canPick && !only;
  const buttons = [];
  if (only?.kind === "single_select") {
    const labels = numberLabels(only.options.map((o) => o.label));
    only.options.forEach((o, j) =>
      buttons.push({ value: `opt_${j}`, label: labels[j], body: accept({ [only.field_key]: o.value }) }),
    );
  } else if (only) {
    buttons.push({ value: "yes", label: "Yes", body: accept({ [only.field_key]: true }) });
    buttons.push({ value: "no", label: "No", body: accept({ [only.field_key]: false }) });
  } else if (menus) {
    buttons.push({ value: "submit", label: "Submit answers", style: "primary" });
  }
  buttons.push({ value: "skip", label: "Skip", body: { action: "decline" } });
  buttons.push({ value: "cancel", label: "Cancel", body: { action: "cancel" }, style: "danger" });
  const help =
    (menus ? "Choose an answer in each menu and press Submit answers. " : "") +
    (menus || only ? "Or reply" : "Reply") +
    (qs.length === 1
      ? " in this thread with your answer. "
      : " in this thread with one line per answer, such as “1: 2”. ") +
    "Use option numbers for choices (commas for several), yes or no, a number, or your text. " +
    "Reply “skip” to continue without answering or “cancel” to stop the tool call.";
  return { title: "Question", lines, fields, menus, buttons, typed: null, questions: qs, help, destructive: false };
}

const accept = (answers) => ({ action: "accept", answers });

function plan(ref, request, key) {
  if (!isObj(ref) || !str(ref.nonce, 256) || !str(ref.sessionId, 256) || typeof key !== "string" || !KEY_RE.test(key)) return null;
  if (!isObj(request) || request.nonce !== ref.nonce || request.resolved != null) return null;
  const p =
    ref.kind === "approval" ? approvalPlan(request, key.slice(0, 6)) : ref.kind === "question" ? questionPlan(request) : null;
  if (!p) return null;
  const text = (ls) => ({ text: clean(ls.join("\n")).trim() });
  let parts = [text(p.lines)];
  if (p.fields) parts.push(...p.fields.map((field, i) => ({ ...text(field), field: i })));
  if (p.command != null) {
    // A command must reach Slack byte for byte; anything clean() would change fails closed.
    if (p.command.trim() === "" || clean(p.command) !== p.command) return null;
    // Slack may reject a whitespace-only preformatted block, so such a chunk fails closed too.
    const pieces = chunks(p.command);
    if (pieces.some((c) => c.trim() === "")) return null;
    parts = [text(p.lines.slice(0, p.cmdAt)), { code: p.command, pieces }, text(p.lines.slice(p.cmdAt))];
  }
  parts = parts.filter((x) => (x.code ?? x.text) !== "");
  const body = parts.map((x) => x.code ?? x.text).join("\n");
  const labels = p.buttons.map((b) => clean(b.label)).join("\n");
  if (!body || body.length > SECTION_MAX * MAX_SECTIONS || SECRET_RES.some((re) => re.test(body) || re.test(labels))) return null;
  return { ...p, parts };
}

const preformatted = (text) => ({ type: "rich_text", elements: [{ type: "rich_text_preformatted", elements: [{ type: "text", text }] }] });

// Slack returns the current selections on the submit click. Use card-scoped
// IDs and option indices only. The original option values stay in AoE.
function menuFor(q, i, key) {
  const labels = q.kind === "boolean" ? ["Yes", "No"] : q.options.map((o) => o.label);
  if (!labels.length) return null;
  const multi = q.kind === "multi_select";
  return {
    block_id: `field:${key}:${i}`,
    accessory: {
      type: multi ? "multi_static_select" : "static_select",
      action_id: `pick:${key}:${i}`,
      placeholder: plain(multi ? "Choose one or more" : "Choose one"),
      options: labels.map((label, j) => ({
        text: plain(cut(`${j + 1}. ${clean(label).replace(/\s+/g, " ").trim()}`, BUTTON_MAX)),
        value: String(j + 1),
      })),
    },
  };
}

function submitMenus(p, key, state) {
  if (!p.menus || !isObj(state)) return null;
  const lines = [];
  for (const [i, q] of p.questions.entries()) {
    const menu = menuFor(q, i, key);
    if (!menu) continue;
    const { action_id, type, options } = menu.accessory;
    const block = state[menu.block_id];
    const item = block?.[action_id];
    if (!isObj(block) || Object.keys(block).length !== 1 || item?.type !== type) return null;
    const picks = type === "static_select" ? [item.selected_option] : item.selected_options;
    if (!Array.isArray(picks) || !picks.length || picks.length > options.length) return null;
    if (!picks.every((pick) => options.some((o) => o.value === pick?.value))) return null;
    const raw = q.kind === "boolean" ? (picks[0].value === "1" ? "yes" : "no") : picks.map((o) => o.value).join(",");
    lines.push(`${i + 1}: ${raw}`);
  }
  return Object.keys(state).length === lines.length ? parseForm(p.questions, lines.join("\n")) : null;
}

// Put choices before the long session heading and descriptions so even a
// short notification can show useful options. Retain context for screen readers.
function notificationText(p, head) {
  if (!p.questions) return escapeMrkdwn(`${head}: ${p.title}`);
  const summary = [];
  for (const [i, q] of p.questions.entries()) {
    const labels = q.kind === "boolean" ? ["Yes", "No"] : q.options.map((o) => o.label);
    if (!labels.length) continue;
    const title = q.title || q.description || q.field_key;
    const options = labels.map((label, j) => `${j + 1}) ${label}`).join(" · ");
    summary.push(clean(`${i + 1}. ${title} — ${options}`).replace(/\s+/g, " "));
  }
  const preview = [...summary, ...p.parts.map((part) => part.text), p.help, head].join("\n");
  return cut(escapeMrkdwn(preview), 4000).replace(/&[a-z]*…$/, "…");
}

function dashboardHref(u) {
  if (typeof u !== "string" || u.length > 500) return null;
  try {
    const x = new URL(u);
    if ((x.protocol !== "https:" && x.protocol !== "http:") || x.username || x.password) return null;
    return /[\s<>|]/.test(x.href) ? null : x.href;
  } catch {
    return null;
  }
}

/**
 * @returns {{text:string, blocks:object[]}|null} null: send the user to the dashboard
 */
export function buildCard(ref, request, key, heading, dashboardLink) {
  const p = plan(ref, request, key);
  if (!p) return null;
  const head = cut(clean(heading).replace(/\s+/g, " ").trim() || "AoE session", 150);
  let index = 0;
  const button = (b) => {
    const el = { type: "button", text: plain(cut(clean(b.label).replace(/\s+/g, " "), BUTTON_MAX)), action_id: `native:${key}:${index++}`, value: b.value };
    if (b.style) el.style = b.style;
    if (b.confirm) {
      el.confirm = {
        title: plain(cut(`${b.confirm}?`, 100)),
        text: plain(cut(`This answers “${clean(p.summary ?? "this request")}” in ${head}. The full request is in the card.`, 300)),
        confirm: plain(cut(b.confirm, 30)),
        deny: plain("Back"),
        ...(p.destructive ? { style: "danger" } : {}),
      };
    }
    return el;
  };
  const answers = p.buttons.filter((b) => !["skip", "cancel", "dismiss"].includes(b.value));
  const controls = p.buttons.filter((b) => !answers.includes(b));
  const blocks = [
    { type: "header", text: plain(head) },
    ...p.parts.flatMap((x) => {
      if (x.code != null) return x.pieces.map(preformatted);
      const sections = chunks(x.text).map((text) => ({ type: "section", text: plain(text) }));
      if (p.menus && x.field != null) Object.assign(sections[0], menuFor(p.questions[x.field], x.field, key));
      return sections;
    }),
  ];
  if (answers.length) blocks.push({ type: "actions", elements: answers.map(button) });
  if (controls.length) blocks.push({ type: "actions", elements: controls.map(button) });
  blocks.push({ type: "context", elements: [plain(p.help)] });
  const href = dashboardHref(dashboardLink);
  if (href) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: `<${escapeMrkdwn(href)}|Open the AoE dashboard>` }] });
  return { text: notificationText(p, head), blocks };
}

// Slack delivers typed text with &<> escaped and links as <url|label>.
function fromSlack(t) {
  if (typeof t !== "string" || t.length > MAX_TYPED || /<[@#!]/.test(t)) return null;
  t = t.replace(/<([^<>|\s]+)(?:\|([^<>]*))?>/g, (_, url, label) => label || url.replace(/^mailto:/, ""));
  if (/[<>]/.test(t)) return null;
  t = t.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&").replace(/\r\n?/g, "\n");
  return clean(t) === t ? t : null;
}

function fieldValue(q, raw) {
  const pick = (s) => (/^\d{1,2}$/.test(s) ? q.options[Number(s) - 1]?.value : undefined);
  switch (q.kind) {
    case "single_select":
      return pick(raw);
    case "multi_select": {
      const vals = raw.split(",").map((s) => pick(s.trim()));
      if (vals.some((v) => v === undefined) || new Set(vals).size !== vals.length) return undefined;
      if (num(q.min_items) != null && vals.length < q.min_items) return undefined;
      if (num(q.max_items) != null && vals.length > q.max_items) return undefined;
      return vals;
    }
    case "boolean":
      return /^(yes|true)$/i.test(raw) ? true : /^(no|false)$/i.test(raw) ? false : undefined;
    case "number":
    case "integer": {
      const re = q.kind === "integer" ? /^-?\d{1,15}$/ : /^-?\d{1,15}(\.\d{1,15})?$/;
      if (!re.test(raw)) return undefined;
      const n = Number(raw);
      if ((num(q.minimum) != null && n < q.minimum) || (num(q.maximum) != null && n > q.maximum)) return undefined;
      return n;
    }
    case "free_text": {
      const len = [...raw].length;
      if (len > MAX_VALUE) return undefined;
      if (num(q.min_length) != null && len < q.min_length) return undefined;
      if (num(q.max_length) != null && len > q.max_length) return undefined;
      return raw; // pattern and format are checked by AoE, which returns invalid
    }
  }
  return undefined;
}

function parseForm(qs, text) {
  const whole = text.trim();
  if (/^skip$/i.test(whole)) return { action: "decline" };
  if (/^cancel$/i.test(whole)) return { action: "cancel" };
  if (qs.length === 1) {
    // One field: the whole reply is the answer, with an optional "1:" prefix.
    const v = whole && fieldValue(qs[0], whole.replace(/^1:\s*/, ""));
    return v === undefined || v === "" ? null : accept({ [qs[0].field_key]: v });
  }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > qs.length) return null;
  const answers = {};
  for (const line of lines) {
    const m = /^(\d{1,2}):\s*(.+)$/.exec(line);
    const q = m && qs[Number(m[1]) - 1];
    if (!q || Object.hasOwn(answers, q.field_key)) return null;
    const v = fieldValue(q, m[2].trim());
    if (v === undefined) return null;
    answers[q.field_key] = v;
  }
  return qs.every((q) => !q.required || Object.hasOwn(answers, q.field_key)) ? accept(answers) : null;
}

/**
 * @param {{value?:string, text?:string, state?:object}} input button and menu state, or a thread reply
 * @returns {object|null} REST body for AoE, or null if invalid
 */
export function parseAnswer(ref, request, key, input) {
  const p = plan(ref, request, key);
  if (!p || !isObj(input)) return null;
  const hasValue = input.value !== undefined;
  if (hasValue === (input.text !== undefined)) return null;
  if (hasValue) {
    if (typeof input.value !== "string" || !VALUE_RE.test(input.value)) return null;
    if (input.value === "submit") return submitMenus(p, key, input.state);
    return p.buttons.find((b) => b.value === input.value)?.body ?? null;
  }
  if (p.questions) {
    const text = fromSlack(input.text);
    return text === null ? null : parseForm(p.questions, text);
  }
  // Approvals: only the literal command, never a Slack link label or entity.
  const t = input.text;
  if (typeof t !== "string" || t.length > 100 || !/^[ \t]*[A-Za-z0-9]+(?:[ \t]+[A-Za-z0-9]+)*[ \t]*$/.test(t)) return null;
  return p.typed.get(t.trim().replace(/[ \t]+/g, " ").toLowerCase()) ?? null;
}
