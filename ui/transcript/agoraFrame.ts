/** One bus message as Agora's hook framed it for the agent. `at` is the UTC time of day; `ref` names a team record. */
export interface BusMessage { sender: string; at: string; ref?: string; text: string }

// Agora's interrupt.Frame (internal/core/interrupt/frame.go): per message a header line, then the text; messages are joined by a
// blank line. Only the sender is Go-quoted (%q): it holds no raw quote or newline, so it cannot break its own header, but a
// message body is raw and can imitate a second frame after a blank line. That only splits the display, which is all this is
// for. The rest of the header line after ")" is advice to the agent, matched loosely so a wording change still parses.
const HEAD = /(?<=^|\n\n)Message from Agora \(sender: ("(?:[^"\\\n]|\\.)*"), at (\d\d:\d\d:\d\d) UTC(?:, ref ([^)\s]+))?\)[^\n]*\n/g;

const ESCAPES: Record<string, string> = { a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v' };
/** Undo Go's strconv.Quote. */
const unquote = (quoted: string) => quoted.slice(1, -1).replace(/\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8}|[0-7]{3}|.)/g, (_, e: string) =>
  /^[xuU]/.test(e) ? String.fromCodePoint(parseInt(e.slice(1), 16))
  : /^[0-7]{3}$/.test(e) ? String.fromCodePoint(parseInt(e, 8))
  : ESCAPES[e] ?? e);

/** The bus messages in a transcript entry's text, or null when the text does not start with an Agora frame. */
export function parseAgoraFrame(text: string): BusMessage[] | null {
  const heads = [...text.matchAll(HEAD)];
  if (heads[0]?.index !== 0) return null;
  return heads.map((h, i) => {
    const start = h.index + h[0].length;
    const end = i + 1 < heads.length ? heads[i + 1].index - 2 : text.length;
    return { sender: unquote(h[1]), at: h[2], ...(h[3] && { ref: h[3] }), text: text.slice(start, end) };
  });
}
