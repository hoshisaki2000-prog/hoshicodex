import { marked } from 'marked';

const options = { gfm: true, breaks: true };

// Re-lex the source so unfinished fences, lists and reference definitions keep
// their normal Markdown meaning. Only changed blocks need HTML parsing and DOM
// sanitizing; completed paragraphs and code controls can stay in place.
export function markdownBlocks(source, previous) {
  if (source === previous?.source) return previous;
  const tokens = marked.lexer(source, options);
  let rawHTML = false;
  marked.walkTokens(tokens, token => { if (token.type === 'html') rawHTML = true; });
  const links = JSON.stringify(tokens.links);
  const mode = rawHTML ? 'document' : 'blocks';
  const input = rawHTML ? [{ type: 'document', raw: source }] : tokens;
  const reusable = previous?.mode === mode && previous.links === links ? previous.blocks : [];
  const blocks = [];
  let retained = 0;
  for (const token of input) {
    const old = reusable[blocks.length];
    if (retained === blocks.length && old?.raw === token.raw && old.type === token.type) {
      blocks.push(old);
      retained++;
    } else {
      const part = Object.assign([token], { links: tokens.links });
      blocks.push({ type: token.type, raw: token.raw,
        html: rawHTML ? marked.parser(tokens, options) : marked.parser(part, options) });
    }
  }
  return { source, mode, links, blocks, retained };
}
