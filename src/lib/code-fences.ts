// The code-fence rule of the workbench document view (renderDocument in src/main.ts), shared with the server's artifact clipping so they cannot disagree.

/** A line renderDocument treats as a code fence. Every such line toggles between prose and code; info strings and backtick counts are not matched. */
export const FENCE_LINE = /^\s*```/;

/**
 * The fence line to put before `text.slice(start)` so that it renders every line after its first as `text` does and leaves the same block open at
 * its end, or null when it needs none. The retained first line is the rest of the line the cut falls in, which toggles only if it still reads as a
 * fence on its own. The fence reopens the open block with its own backticks and language, bounded.
 */
export function fenceToReopen(text: string, start: number): string | null {
  const newline = text.indexOf('\n', start), end = newline < 0 ? text.length : newline;
  let open: string | null = null, opener = '```';
  for (const line of text.slice(0, end).split('\n')) if (FENCE_LINE.test(line)) { if (open === null) open = opener = line; else open = null; }
  if (FENCE_LINE.test(text.slice(start, end))) open = open === null ? opener : null;
  return open === null ? null : /^\s*(`{3,}[^`\s]*)/.exec(open)![1].slice(0, 100);
}
