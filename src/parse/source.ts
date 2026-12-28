// pattern: Functional Core

import { DockerfileSyntaxError, parseDockerfileAst } from "@e2b/dockerfile-utils";
import { LINE_CONTINUATION } from "../schemas/primitives.js";
import type { NonEmptyArray } from "../types.js";

/**
 * One comment or instruction of a Dockerfile, in source order. `line` is 1-based and
 * `block` numbers the runs of lines that blank lines separate.
 */
export type SourceEntry =
  | {
      readonly kind: "comment";
      readonly line: number;
      readonly block: number;
      readonly lines: NonEmptyArray<string>;
    }
  | {
      readonly kind: "instruction";
      readonly line: number;
      readonly block: number;
      /** The keyword in upper case. */
      readonly keyword: string;
      /**
       * Text after the keyword, `\` continuations kept and comment lines inside it removed.
       * A heredoc's body follows the line that starts it, line for line.
       */
      readonly raw: string;
      /** `raw` with the continuations joined, the way BuildKit reads the instruction. */
      readonly joined: string;
    };

export type Source = {
  readonly entries: ReadonlyArray<SourceEntry>;
  /** The `# escape=` parser directive, if the file has one. */
  readonly escape: { readonly line: number; readonly value: string } | null;
};

// A `\` that ends a line continues it, unless the `\` is itself escaped.
const CONTINUATION = /(^|[^\\])\\[ \t]*\n/g;

/** Text with its `\` continuations joined, the way BuildKit reads it. */
export function joinContinuations(text: string): string {
  return text.replace(CONTINUATION, "$1");
}

function commentText(line: string): string {
  const text = line.trim().slice(1);
  return (text.startsWith(" ") ? text.slice(1) : text).trimEnd();
}

/** The 0-based line numbers of an instruction. */
type Located = {
  readonly start: number;
  readonly end: number;
  /** The first line of its heredoc bodies, or null for an instruction without a heredoc. */
  readonly bodyStart: number | null;
};

/** Find the last line of the instruction that starts at `start`, excluding any heredoc body. */
function lastLine(lines: ReadonlyArray<string>, start: number): number {
  const end = lines.findIndex(
    (line, i) => i >= start && !/^\s*(#|$)/.test(line) && !LINE_CONTINUATION.test(line),
  );
  return end === -1 ? lines.length - 1 : end;
}

/**
 * Find every instruction with `parseDockerfileAst()`, which stops at the first one it can't
 * parse. To find the rest, record that instruction, blank out its lines, and parse again.
 * Blank lines keep the later line numbers correct.
 */
function locate(lines: ReadonlyArray<string>): ReadonlyArray<Located> {
  // The library doesn't look for heredocs after ONBUILD, so leave that keyword out.
  const remaining = lines.map((line) => line.replace(/^\s*ONBUILD\s+(?=(RUN|COPY|ADD)\s)/i, ""));
  const failed: Array<Located> = [];

  for (;;) {
    try {
      // The library throws on an invalid parser directive, so a leading blank line makes it
      // skip directives. readSource() reads `# escape=` itself.
      const { instructions } = parseDockerfileAst(["", ...remaining].join("\n"));
      const found = instructions.map(({ startLine, endLine, heredocs }) => {
        // Content ends in a line break, so splitting it also counts the terminator line.
        const bodyLines = heredocs.reduce((n, { content }) => n + content.split("\n").length, 0);
        return {
          start: startLine - 2,
          end: endLine - 2,
          bodyStart: bodyLines === 0 ? null : endLine - 1 - bodyLines,
        };
      });
      return [...found, ...failed];
    } catch (error) {
      if (!(error instanceof DockerfileSyntaxError) || error.line === undefined) {
        throw error;
      }
      const start = error.line - 2;
      const last = lastLine(remaining, start);
      // With no terminator, the body runs to the end of the text.
      const unterminated = error.message.endsWith("unterminated heredoc");
      const end = unterminated ? lines.length - 1 : last;
      failed.push({ start, end, bodyStart: unterminated ? last + 1 : null });
      remaining.fill("", start, end + 1);
    }
  }
}

/** Matches a parser directive, such as `# escape=\`. BuildKit reads them only at the top of the file. */
const DIRECTIVE = /^\s*#\s*(?<name>syntax|escape|check)\s*=\s*(?<value>\S.*?)\s*$/i;

function readEscape(lines: ReadonlyArray<string>): Source["escape"] {
  for (const [i, line] of lines.entries()) {
    const directive = DIRECTIVE.exec(line)?.groups;
    if (directive === undefined) {
      return null;
    }
    if (directive["name"]?.toLowerCase() === "escape") {
      return { line: i + 1, value: directive["value"] ?? "" };
    }
  }
  return null;
}

/**
 * Split Dockerfile text into comments and instructions. `parseDockerfileAst()` finds where
 * each instruction starts and ends. `readSource()` reads everything else from the text, because
 * the library drops comments and blank lines.
 *
 * @param text - Dockerfile text with `\n` line endings
 */
export function readSource(text: string): Source {
  const lines = text.split("\n");
  const instructions = new Map(
    locate(lines).map((instruction) => [instruction.start, instruction]),
  );
  const escape = readEscape(lines);

  const entries: Array<SourceEntry> = [];
  let block = 0;
  let afterBlank = false;
  const enter = () => {
    if (afterBlank) {
      block++;
      afterBlank = false;
    }
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? "";
    const instruction = instructions.get(i);

    if (instruction !== undefined) {
      enter();
      const end = instruction.end;
      // A heredoc body is text: blank lines, `#` lines, and `\` endings mean nothing in it.
      const bodyStart = instruction.bodyStart ?? end + 1;
      const body = lines.slice(bodyStart, end + 1);
      const kept = [line.trimStart()];
      for (let j = i + 1; j < bodyStart; j++) {
        const next = lines[j] ?? "";
        if (next.trim() === "") {
          continue;
        }
        if (next.trim().startsWith("#")) {
          // BuildKit drops a comment inside a continued instruction. Keep its text above the instruction.
          entries.push({ kind: "comment", line: j + 1, block, lines: [commentText(next)] });
          continue;
        }
        kept.push(next);
      }
      // The body keeps its end: a terminator with trailing spaces doesn't end a heredoc.
      const head = kept.join("\n").trimEnd();
      const joinedHead = joinContinuations(head);
      const [keyword = ""] = joinedHead.split(/\s/, 1);
      const joined = joinedHead.slice(keyword.length).trimStart();
      // A continuation can split the keyword. Then `head` doesn't start with it, so use the joined text.
      const raw = head.startsWith(keyword) ? head.slice(keyword.length).trimStart() : joined;
      entries.push({
        kind: "instruction",
        line: i + 1,
        block,
        keyword: keyword.toUpperCase(),
        raw: [raw, ...body].join("\n"),
        joined: [joined, ...body].join("\n"),
      });
      i = end;
    } else if (line.trim() === "") {
      afterBlank = true;
    } else if (line.trim().startsWith("#") && i + 1 !== escape?.line) {
      enter();
      const previous = entries.at(-1);
      if (
        previous?.kind === "comment" &&
        previous.block === block &&
        previous.line + previous.lines.length === i + 1
      ) {
        entries[entries.length - 1] = {
          ...previous,
          lines: [...previous.lines, commentText(line)],
        };
      } else {
        entries.push({ kind: "comment", line: i + 1, block, lines: [commentText(line)] });
      }
    }
  }

  return { entries, escape };
}
