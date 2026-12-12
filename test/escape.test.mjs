// mrkdwn escaping and mention/link spoofing prevention.
import { test } from "node:test";
import assert from "node:assert/strict";
import { escapeMrkdwn } from "../src/slack/escape.mjs";

test("escapes the three Slack-special characters, ampersand first", () => {
  assert.equal(escapeMrkdwn("a & b < c > d"), "a &amp; b &lt; c &gt; d");
  assert.equal(escapeMrkdwn("<&>"), "&lt;&amp;&gt;");
});

test("neutralizes broadcast mentions", () => {
  for (const ping of ["<!channel>", "<!here>", "<!everyone>"]) {
    const out = escapeMrkdwn(`please ${ping} now`);
    assert.doesNotMatch(out, /<!/);
    assert.match(out, /&lt;!/);
  }
});

test("neutralizes user and channel mentions", () => {
  const out = escapeMrkdwn("hi <@U012ABC> see <#C999>");
  assert.doesNotMatch(out, /<[@#]/);
  assert.match(out, /&lt;@U012ABC&gt;/);
});

test("neutralizes link syntax so no clickable link is injected", () => {
  const out = escapeMrkdwn("<https://evil.example|click me>");
  assert.doesNotMatch(out, /<https/);
  assert.match(out, /&lt;https/);
});

test("handles non-string input without throwing", () => {
  assert.equal(escapeMrkdwn(undefined), "");
  assert.equal(escapeMrkdwn(null), "");
  assert.equal(escapeMrkdwn(42), "42");
});
