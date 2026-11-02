// Turns what agents print into what people read: no protocol blocks, one plain sentence for a failure.

const BLOCK = /<superagent-(report|assessment)>[\s\S]*?(?:<\/superagent-\1>|$)/g;
const OPENING = /<superagent-(report|assessment)>/;
const ACTIVITY_CHARS = 120;
const SENTENCE_CHARS = 200;

export const stripBlocks = (text) => String(text ?? '').replace(BLOCK, '').trim();

/** Plain agents print line by line, so a block can span events. The filter remembers it is inside one. */
export function createBlockFilter() {
  let inside = null;
  return (text) => {
    let rest = String(text ?? '');
    if (inside) {
      const close = `</superagent-${inside}>`;
      const end = rest.indexOf(close);
      if (end < 0) return '';
      rest = rest.slice(end + close.length);
      inside = null;
    }
    const withoutWhole = rest.replace(/<superagent-(report|assessment)>[\s\S]*?<\/superagent-\1>/g, '');
    const open = OPENING.exec(withoutWhole);
    if (!open) return withoutWhole.trim();
    inside = open[1];
    return withoutWhole.slice(0, open.index).trim();
  };
}

export function oneLine(text, limit = ACTIVITY_CHARS) {
  const line = String(text ?? '').replace(/\s+/g, ' ').trim();
  return line.length > limit ? `${line.slice(0, limit - 1)}…` : line;
}

export function lastSentence(text) {
  const lines = stripBlocks(text).split('\n').map((l) => l.trim()).filter(Boolean);
  const sentences = (lines.at(-1) ?? '').split(/(?<=[.!?])\s+/).filter(Boolean);
  return oneLine(sentences.at(-1) ?? '', SENTENCE_CHARS);
}

export function noReportSummary(finalText) {
  const said = lastSentence(finalText);
  const quoted = said ? ` Its last words were: "${/[.!?…]$/.test(said) ? said : `${said}.`}"` : '';
  return `The agent stopped without saying whether it finished.${quoted} Send a message asking it to continue, or Retry.`;
}

const CAUSES = [
  [
    /not (signed|logged) in|unauthori[sz]ed|\b401\b|invalid[ _-]?api[ _-]?key|authentication[ _-](failed|error|required)|(please|must) (log|sign) ?in|login required/i,
    ({ name, cli }) => (cli ? `${name} is not signed in. Run \`${cli}\` once in a terminal to sign in, then Retry.` : `${name} reported a sign-in problem. Check it in a terminal, then Retry.`),
  ],
  [
    /model\b.{0,60}(not found|not supported|does not exist|isn't available|not available|unavailable|no access)|(unknown|invalid|unsupported) model/i,
    () => "This model isn't available on your account. Choose another in settings.",
  ],
  [
    /command not found|not installed|not on your PATH|\bENOENT\b/i,
    ({ name }) => `${name} could not be started because its command was not found. Install it, or choose another agent in settings, then Retry.`,
  ],
  [
    /rate.?limit|\b429\b|quota|usage limit/i,
    ({ name }) => `${name} hit a usage limit. Wait a while, then Retry.`,
  ],
  [
    /still running after \d+ minutes/i,
    () => 'The agent ran for too long, so it was stopped. Retry, or split the request into smaller parts.',
  ],
];

const EXIT_LINE = /^\S+ (exited with code (\d+)|was killed by a signal)(: ?|$)/;
const NOISE = /^(at\s|node:internal|\^+$|~+$|Node\.js v|\{|\}|\[|\])/;
const TELLING = /error|failed|failure|cannot|can't|could not|couldn't|denied|fatal|refused|missing|invalid|exception/i;
const LINE_CHARS = 160;

/** The single most useful line of a failure, without stack frames and without naming the shell that ran it. */
export function usefulLine(output) {
  const text = String(output ?? '').trim();
  const exit = EXIT_LINE.exec(text);
  const body = exit ? text.slice(exit[0].length) : text;
  const lines = body.split('\n').map((l) => l.trim()).filter((l) => l && !NOISE.test(l));
  const line = lines.findLast((l) => TELLING.test(l)) ?? lines.at(-1);
  if (line) return oneLine(line, LINE_CHARS).replace(/[.:;,\s]+$/, '');
  if (!exit) return '';
  return exit[2] ? `it exited with code ${exit[2]}` : 'it was killed by a signal';
}

/** One plain sentence with a next step. The raw output belongs in `errorDetail`, never here. */
export function explainAgentFailure(output, { name, cli, subject }) {
  const match = CAUSES.find(([pattern]) => pattern.test(output));
  if (match) return match[1]({ name, cli });
  const line = usefulLine(output);
  return `${subject} stopped unexpectedly${line ? `: ${line}` : ''}. Retry, or see the technical details.`;
}

/** Keeps a message written for a person, and replaces anything that looks like raw tool output. */
export function plainOr(text, fallback) {
  const message = String(text ?? '').trim();
  const looksRaw = !message || message.includes('\n') || /\bfatal:|\berror:|\bat .+:\d+|\bgit \w+/i.test(message);
  return looksRaw ? fallback : message;
}
