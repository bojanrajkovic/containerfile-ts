// pattern: Functional Core

import { ShellLex, parseHeredoc } from "@e2b/dockerfile-utils";

/** The name and options in the text that starts a heredoc, such as `<<-'EOF'`. */
export type HeredocStart = {
  readonly name: string;
  /** False when any part of the name is quoted. */
  readonly expand: boolean;
  /** True for `<<-`, which strips leading tabs from the body and its terminator. */
  readonly chomp: boolean;
};

/** Parse a word that starts a heredoc, such as `<<EOF`. Returns null for any other word. */
export function readHeredoc(word: string): HeredocStart | null {
  try {
    return parseHeredoc(word) ?? null;
  } catch {
    // `parseHeredoc()` throws when the name has an unterminated quote.
    return null;
  }
}

/**
 * Find the heredocs that BuildKit reads in a RUN, COPY, or ADD line. Returns an empty array for a
 * line that BuildKit can't split into words, such as a line with an unterminated quote.
 */
export function findHeredocs(line: string): ReadonlyArray<HeredocStart> {
  try {
    return new ShellLex("\\", { rawQuotes: true, rawEscapes: true })
      .processWords(line)
      .flatMap((word) => readHeredoc(word) ?? []);
  } catch {
    return [];
  }
}

/** Strip a line's leading tabs, as `<<-` does. */
export function stripTabs(line: string): string {
  return line.replace(/^\t+/, "");
}
