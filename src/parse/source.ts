// pattern: Functional Core

import { DockerfileSyntaxError, parseDockerfileAst } from "@e2b/dockerfile-utils";
import type { HeredocStart } from "../heredocs.js";
import { LINE_CONTINUATION, trimLeadingSpace } from "../schemas/primitives.js";
import type { NonEmptyArray } from "../types.js";

/** A heredoc in an instruction. `lines` is its body as written, including leading tabs. */
export type SourceHeredoc = HeredocStart & { readonly lines: ReadonlyArray<string> };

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
       * Heredoc bodies are in `heredocs` instead.
       */
      readonly raw: string;
      /** `raw` with the continuations joined, the way BuildKit reads the instruction. */
      readonly joined: string;
      /** The instruction's heredocs in order, or "unterminated" when a heredoc has no terminator. */
      readonly heredocs: ReadonlyArray<SourceHeredoc> | "unterminated";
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
  const text = trimLeadingSpace(line).slice(1);
  return (text.startsWith(" ") ? text.slice(1) : text).trimEnd();
}

/** The 0-based line numbers of an instruction. */
type Located = {
  readonly start: number;
  readonly end: number;
  /** The line after the instruction, where any heredoc bodies start. */
  readonly bodyStart: number;
  readonly heredocs: ReadonlyArray<SourceHeredoc> | "unterminated";
};

/** Find the last line of the instruction that starts at `start`, excluding any heredoc body. */
function lastLine(lines: ReadonlyArray<string>, start: number): number {
  const end = lines.findIndex(
    (line, i) =>
      i >= start && !/^(#|$)/.test(trimLeadingSpace(line)) && !LINE_CONTINUATION.test(line),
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
        const end = endLine - 2;
        // Content ends in a line break, so splitting it also counts the terminator line.
        const lengths = heredocs.map(({ content }) => content.split("\n").length);
        const bodyStart = end + 1 - lengths.reduce((sum, length) => sum + length, 0);
        let next = bodyStart;
        return {
          start: startLine - 2,
          end,
          bodyStart,
          heredocs: heredocs.map(({ name, expand, chomp }, i) => {
            const first = next;
            next += lengths[i] ?? 0;
            // Read from `lines`, because `remaining` doesn't have the ONBUILD keywords.
            return { name, expand, chomp, lines: lines.slice(first, next - 1) };
          }),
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
      failed.push({
        start,
        end,
        bodyStart: last + 1,
        heredocs: unterminated ? "unterminated" : [],
      });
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
  // BuildKit skips a byte order mark at the start of the file.
  const lines = text.replace(/^\uFEFF/, "").split("\n");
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
      const { bodyStart, heredocs } = instruction;
      const kept = [trimLeadingSpace(line)];
      for (let j = i + 1; j < bodyStart; j++) {
        const next = lines[j] ?? "";
        if (trimLeadingSpace(next) === "") {
          continue;
        }
        if (trimLeadingSpace(next).startsWith("#")) {
          // BuildKit drops a comment inside a continued instruction. Keep its text above the instruction.
          entries.push({ kind: "comment", line: j + 1, block, lines: [commentText(next)] });
          continue;
        }
        kept.push(next);
      }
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
        raw,
        joined,
        heredocs,
      });
      i = end;
    } else if (trimLeadingSpace(line) === "") {
      afterBlank = true;
    } else if (trimLeadingSpace(line).startsWith("#") && i + 1 !== escape?.line) {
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
