// Slack mrkdwn escaping. Slack treats `&`, `<` and `>` specially: `<...>` is
// the syntax for links and for special mentions such as <!channel>, <!here>,
// <@U123> and <#C123>. Escaping these three characters (ampersand first) is
// Slack's documented rule for posting arbitrary text safely, so agent- or
// user-supplied text cannot inject a mention, a broadcast ping, or a link.
export function escapeMrkdwn(text) {
  return String(text ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}
