/**
 * Converts assistant text (including streamed partials and legacy saved history)
 * into clean, natural plain chat text without visible Markdown syntax.
 * Preserves ₹ prices, Hindi/Devanagari script, numbers, and natural punctuation.
 */
export function formatPlainChatMessage(raw: string): string {
  if (!raw) return '';

  let text = raw.replace(/\r\n/g, '\n');

  // Remove fenced code block markers while keeping inner text readable
  text = text.replace(/```[a-zA-Z0-9_-]*\n?/g, '');

  // Strip Markdown headings (#, ##, ### ...) at the start of any line
  text = text.replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '');

  // Remove standalone horizontal rules (---, ***, ___)
  text = text.replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '');

  // Convert Markdown bullets (* item, - item, + item) into clean natural lines
  text = text.replace(/^[ \t]*[*+-][ \t]+/gm, '');

  // Convert bold-italic / bold / italic pairs without touching arithmetic like "2 * 3"
  text = text.replace(/\*\*\*([^*\n]+?)\*\*\*/g, '$1');
  text = text.replace(/\*\*([^*\n]+?)\*\*/g, '$1');
  text = text.replace(/___([^_\n]+?)___/g, '$1');
  text = text.replace(/__([^_\n]+?)__/g, '$1');
  text = text.replace(/(?<!\w)\*([^\s*\n](?:[^*\n]*?[^\s*\n])?)\*(?!\w)/g, '$1');
  text = text.replace(/(?<!\w)_([^\s_\n](?:[^_\n]*?[^\s_\n])?)_(?!\w)/g, '$1');

  // Remove inline backticks
  text = text.replace(/`([^`\n]+)`/g, '$1');
  text = text.replace(/`/g, '');

  // Strip stray/unclosed ** or trailing/leading heading hashes or emphasis markers
  text = text.replace(/\*\*/g, '');
  text = text.replace(/^[ \t]*#+[ \t]*$/gm, '');
  text = text.replace(/(^|\s)\*(?=\S)/g, '$1');
  text = text.replace(/(?<=\S)\*(?=$|[\s.,!?;:)\]])/g, '');

  // Strip Markdown link syntax [label](url) -> label
  text = text.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, '$1');

  // Remove redundant blank lines and trailing whitespace on each line
  text = text
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/g, '').replace(/[ \t]{2,}/g, ' '))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  return text;
}
