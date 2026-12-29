// pattern: Imperative Shell

import { expect, it } from "vitest";
import * as fc from "fast-check";
import { parse, render } from "../src/index.js";
import {
  type ParsedInstruction,
  describeWithBuildKit,
  parseWithBuildKit,
} from "./support/buildkit.js";

// Fields that record where an instruction was written, which parse() normalizes.
const POSITION_FIELDS = ["Location", "SourceCode", "OrigCmd", "Comments", "DocComment"];

// parse() writes one ENV, LABEL, or ARG per pair. BuildKit keeps the pairs of one instruction
// together, so the comparison runs the pairs of neighboring instructions together too.
const PAIR_FIELDS: Record<string, string> = { ENV: "Env", LABEL: "Labels", ARG: "Args" };

type Meaning = {
  cmd: string;
  error: string | undefined;
  command: Record<string, unknown>;
  mounts: ReadonlyArray<unknown>;
  heredocs: ReadonlyArray<{ expand: boolean; content: string }>;
};

/**
 * Replaces the name of the last heredoc in `command` with a fixed one. For `interpreter <<'NAME'`,
 * parse() derives a new name from the script and writes it in single quotes.
 */
function withoutDelimiters(command: Record<string, unknown>): Record<string, unknown> {
  const strip = (text: unknown) =>
    typeof text === "string" ? text.replace(/<<\s*(['"])[^'"]*\1$/, "<<'DELIM'") : text;
  const { CmdLine, Files } = command;
  return {
    ...command,
    CmdLine: Array.isArray(CmdLine) ? CmdLine.map(strip) : CmdLine,
    Files: Array.isArray(Files)
      ? Files.map((file: unknown) =>
          typeof file === "object" && file !== null ? { ...file, Name: "DELIM" } : file,
        )
      : Files,
  };
}

// BuildKit records whether ENV and LABEL used `name value` or `name=value`.
function withoutNoDelim(pair: unknown): unknown {
  return typeof pair === "object" && pair !== null && "NoDelim" in pair
    ? Object.fromEntries(Object.entries(pair).filter(([key]) => key !== "NoDelim"))
    : pair;
}

function mergePairs(instructions: ReadonlyArray<Meaning>): Array<Meaning> {
  return instructions
    .reduce<Array<Meaning>>((merged, next) => {
      const field = PAIR_FIELDS[next.cmd];
      const previous = merged.at(-1);
      if (field === undefined || previous?.cmd !== next.cmd) {
        return [...merged, next];
      }
      const pairs = [previous.command[field], next.command[field]].flatMap((p) =>
        Array.isArray(p) ? p : [],
      );
      return [
        ...merged.slice(0, -1),
        { ...previous, command: { ...previous.command, [field]: pairs } },
      ];
    }, [])
    .map((item) => {
      const field = PAIR_FIELDS[item.cmd];
      const pairs = field === undefined ? undefined : item.command[field];
      return field === undefined || !Array.isArray(pairs)
        ? item
        : { ...item, command: { ...item.command, [field]: pairs.map(withoutNoDelim) } };
    });
}

/**
 * Returns the script that BuildKit runs for a RUN that is only a heredoc, or null for any other
 * instruction. BuildKit ignores quotes around the name and strips leading tabs for `<<-`.
 */
function loneScript({ cmd, command, heredocs }: ParsedInstruction): string | null {
  const CmdLine = command?.["CmdLine"];
  const [line] = Array.isArray(CmdLine) ? CmdLine : [];
  const [first] = heredocs;
  if (cmd.toUpperCase() !== "RUN" || first === undefined || !/^\d*<<\S+$/.test(String(line))) {
    return null;
  }
  return /^\d*<<-/.test(String(line)) ? first.content.replace(/^\t+/gm, "") : first.content;
}

/** What BuildKit makes of each instruction, without where it was written. */
function meaning(dockerfile: string) {
  const parsed = parseWithBuildKit(dockerfile);
  return {
    warnings: parsed.warnings,
    // The typed command, not the raw words: parse() drops quotes and writes AS in upper case.
    instructions: mergePairs(
      parsed.instructions.map((instruction) => {
        const { cmd, error, command, mounts, heredocs } = instruction;
        const script = loneScript(instruction);
        if (script !== null) {
          return { cmd: "RUN", error, command: { script }, mounts, heredocs: [] };
        }
        return {
          cmd: cmd.toUpperCase(),
          error,
          command: withoutDelimiters(
            Object.fromEntries(
              Object.entries(command ?? {}).filter(([key]) => !POSITION_FIELDS.includes(key)),
            ),
          ),
          mounts,
          // For COPY and ADD, the typed command already contains the files, with tabs stripped.
          heredocs:
            cmd.toUpperCase() === "RUN"
              ? heredocs.map(({ expand, content }) => ({ expand, content }))
              : [],
        };
      }),
    ),
  };
}

/** `meaning`, or null when BuildKit's parser rejects the text. */
function meaningOrNull(dockerfile: string) {
  try {
    return meaning(dockerfile);
  } catch {
    return null;
  }
}

describeWithBuildKit("parse() agrees with BuildKit", () => {
  it.each([
    ["continuations", "FROM a\nRUN apt-get update && \\\n    apt-get install -y curl\nRUN x"],
    ["a comment inside a continuation", "FROM a\nRUN one \\\n  # inner\n  && two\nRUN y"],
    ["exec form over several lines", 'FROM a\nRUN ["a", \\\n  "b c"]'],
    ["quoted words", "FROM a\nVOLUME \"/a\" '/c' /d\nUSER app:grp\nWORKDIR /my app"],
    ["USER with quoted variables", 'FROM a\nUSER "$U"\nUSER "${U}":"$G"\nUSER ${U:-app}:${G:-grp}'],
    ["shell form that looks like exec form", "FROM a\nCMD ['a','b']\nRUN [ -f /x ] && echo ok"],
    ["lower case keywords and extra spaces", "from   a   as   b\n  run   x    y   \n  cmd   z"],
    ["a doubled backslash at the end of a line", "FROM a\nRUN echo a\\\\\nRUN y"],
    [
      "STOPSIGNAL names, numbers, quotes, and variables",
      'FROM a\nSTOPSIGNAL "SIGTERM"\nSTOPSIGNAL \'term\'\nSTOPSIGNAL 9\nSTOPSIGNAL "${S:-SIGQUIT}"',
    ],
    ["ports", "FROM a\nEXPOSE 8000-8010/udp\nEXPOSE 80"],
    [
      "ENV quoting and escapes",
      String.raw`FROM a
ENV A="x y" B='$z' C=a\ b D="a\"b\\c" E=\$F G="a\qb" H=a"b c"'d e'f I= J=""`,
    ],
    ["the legacy ENV form", 'FROM a\nENV A b   c\nENV L $X y\nENV Q "b c"'],
    ["ENV with variables", 'FROM a\nENV A="${B}-x"\nENV C=$D'],
    ["ENV pairs over lines", "FROM a\nENV A=1 \\\n    B=2"],
    [
      "LABEL pairs and the legacy form",
      'FROM a\nLABEL a=b org.x="c d" v=$V\nLABEL legacy some value',
    ],
    ["ARG names and defaults", 'FROM a\nARG A=1 B C="x y" D=\nARG E=$A'],
    ["ARG before FROM", "ARG V=20\nFROM node:${V}"],
    ["a variable as the whole image", 'FROM ${A}\nFROM $A AS b\nFROM "${A}"'],
    ["variables in part of the image", "FROM ${A}/b:1\nFROM a:${B}\nFROM a@${D}"],
    ["image variables with modifiers", "FROM ${A:-b:1}\nFROM ${A%:*}\nFROM a${B:+-c}"],
    [
      "COPY in word, quoted, and JSON form",
      'FROM a\nCOPY a b /d/\nCOPY "a" \'c\'d /e\nCOPY ["f", "g", "/h/"]',
    ],
    [
      "COPY and ADD flags",
      "FROM a AS b\nCOPY --from=b --chown=1:2 --chmod=755 x /d\nADD --chown=app:app --chmod=644 u /d/",
    ],
    [
      "COPY and ADD paths with spaces, in JSON form",
      'FROM a\nCOPY --chown=1:2 ["a b", "c", "/d d/"]\nADD ["a b", "/d/"]',
    ],
    ["a flag-like word after the first path", "FROM a\nCOPY a --chown=1:2 /d"],
    [
      "FROM with a platform",
      "FROM --platform=linux/amd64 a AS b\nFROM --platform=$BUILDPLATFORM c",
    ],
    [
      "HEALTHCHECK with every flag",
      "FROM a\nHEALTHCHECK --interval=90s --timeout=5s --start-period=1m --start-interval=500ms --retries=3 CMD curl -f /",
    ],
    [
      "HEALTHCHECK in exec form and NONE",
      'FROM a\nHEALTHCHECK CMD ["curl", "-f", "/"]\nHEALTHCHECK NONE',
    ],
    [
      "HEALTHCHECK continued over lines",
      "FROM a\nHEALTHCHECK --interval=5s \\\n  CMD a && \\\n  b",
    ],
    [
      "several stages",
      '# syntax=docker/dockerfile:1\nFROM a AS b\nRUN x\n\n# last\nFROM b\nSHELL ["/bin/sh", "-c"]',
    ],
    [
      "every mount type",
      [
        "FROM a",
        "RUN --mount=type=bind,source=.,target=/s true",
        "RUN --mount=type=cache,target=/c,id=i,sharing=private,from=a,source=/x,mode=0755,uid=1,gid=2,ro true",
        "RUN --mount=type=tmpfs,target=/t,size=1g true",
        "RUN --mount=type=secret,id=s,target=/r,env=E,required,mode=0600,uid=3,gid=4 true",
        "RUN --mount=type=ssh,id=default,target=/ssh,required true",
      ].join("\n"),
    ],
    [
      "mount aliases, case, and the default type",
      "FROM a\nRUN --mount=SRC=.,Dst=/s,RW true\nRUN --mount=type=Cache,destination=/c,readonly=true true",
    ],
    [
      "mount booleans spelled out",
      "FROM a\nRUN --mount=type=bind,target=/s,rw=false true\nRUN --mount=type=secret,id=x,required=1 true\nRUN --mount=type=cache,target=/c,ro=false true",
    ],
    [
      "mounts over lines, around a comment",
      "FROM a\nRUN --mount=type=tmpfs,target=/a \\\n  # note\n  --mount=type=tmpfs,target=/b \\\n  npm ci",
    ],
    ["mounts on exec form", 'FROM a\nRUN --mount=type=tmpfs,target=/t ["a", "b c"]'],
    ["a heredoc", "FROM a\nRUN <<'EOF'\nset -e\nnpm ci\nEOF\nCMD x"],
    ["a heredoc with double quotes and an interpreter", 'FROM a\nRUN python3 <<"PY"\nprint(1)\nPY'],
    [
      "a heredoc body with blank lines, comments, keywords, and escapes",
      "FROM a\nRUN <<'EOF'\n# not a comment\n\n  FROM x\ntrailing \\\necho $HOME\ncat <<X\nEOF\nCMD y",
    ],
    [
      "a heredoc with mounts and a continued start line",
      "FROM a\nRUN --mount=type=cache,target=/c \\\n    python3 <<'EOF'\nprint(1)\nEOF",
    ],
    ["heredocs in several stages", "FROM a AS b\nRUN <<'EOF'\nx\nEOF\n\nFROM b\nRUN <<'E2'\ny\nE2"],
    ["a here-string", "FROM a\nRUN cat <<< hi"],
    ["a lone unquoted heredoc", "FROM a\nRUN <<EOF\necho $A\nEOF"],
    ["a lone heredoc that strips tabs", "FROM a\nRUN <<-EOF\n\ta\n\t\tb\n\tEOF"],
    ["several RUN heredocs", "FROM a\nRUN cat <<A > /a && cat <<-'B' | sh\n$1\nA\n\t2\n\tB"],
    [
      "COPY and ADD heredocs",
      "FROM a\nCOPY --chmod=755 <<a.sh <<'b' x /d/\n$A\na.sh\n$B\nb\nADD <<-c /c\n\t1\n\tc",
    ],
  ])("reads %s as the original does", (_name, dockerfile) => {
    const reparsed = render(parse(dockerfile)._unsafeUnwrap());

    expect(meaning(reparsed)).toEqual(meaning(dockerfile));
  });

  it.each(["ENV", "LABEL", "ARG"])(
    "reads any %s value, quoted or not, the way BuildKit does",
    async (keyword) => {
      // Characters BuildKit reads specially in a value: quotes, escapes, expansion, spaces.
      const value = fc.string({
        unit: fc.constantFrom("a", "x", " ", '"', "'", "\\", "$", "{", "}", "="),
        maxLength: 10,
      });
      let compared = 0;

      await fc.assert(
        fc.property(value, (text) => {
          const dockerfile = `FROM a\n${keyword} K=${text}`;
          const original = meaningOrNull(dockerfile);
          const result = parse(dockerfile);
          // Skip input BuildKit rejects, and input the model can't hold: the value mixes
          // an expanding and a literal `$`, or has a second word.
          // A trailing backslash, even with spaces after it, would continue the line.
          if (
            /\\[ \t]*$/.test(text) ||
            original === null ||
            original.instructions.some((i) => i.error) ||
            result.isErr()
          ) {
            return;
          }
          compared++;

          expect(meaning(render(result._unsafeUnwrap()))).toEqual(original);
        }),
        { numRuns: 1000 },
      );

      expect(compared).toBeGreaterThan(100);
    },
  );

  it("reads any FROM image, quoted or not, the way BuildKit does", async () => {
    const image = fc
      .array(
        fc.constantFrom("a", "/", ":", "*", '"', "'", "\\", "$A", "${A}", "${A:-b}", "${A%", "}"),
        { minLength: 1, maxLength: 5 },
      )
      .map((parts) => parts.join(""));
    let compared = 0;

    await fc.assert(
      fc.property(image, (text) => {
        // A trailing backslash would continue the line.
        if (text.endsWith("\\")) {
          return;
        }
        parse(`FROM ${text}`).map((cf) => {
          compared++;
          expect(meaning(render(cf))).toEqual(meaning(`FROM ${text}`));
        });
      }),
      { numRuns: 1000 },
    );

    // Check that parse() accepted enough images to compare.
    expect(compared).toBeGreaterThan(50);
  });

  it("finds the same instructions in any mix of continuations, comments, blank lines, and heredocs", async () => {
    const line = fc.constantFrom(
      "RUN a",
      "RUN b \\",
      "RUN c \\  ",
      "RUN d\\\\",
      "CMD x",
      "RUN\\",
      "RUN <<'EOF'",
      "EOF",
      "WORKDIR /w",
      "  e",
      "  f \\",
      "# note",
      "  # inner",
      "",
    );
    let compared = 0;

    await fc.assert(
      fc.property(fc.array(line, { minLength: 1, maxLength: 8 }), (lines) => {
        const text = ["FROM a", ...lines].join("\n");
        const original = meaningOrNull(text);
        // Skip input BuildKit warns about or rejects, and input the model can't hold, such as
        // a continuation with no command after it.
        const result = parse(text);
        if (
          original === null ||
          original.warnings.length > 0 ||
          original.instructions.some((i) => i.error) ||
          result.isErr()
        ) {
          return;
        }
        compared++;

        expect(meaning(render(result._unsafeUnwrap()))).toEqual(original);
      }),
      { numRuns: 1000 },
    );

    // The skips must not hide the whole property.
    expect(compared).toBeGreaterThan(20);
  });

  it("reads any mix of heredocs the way BuildKit does", async () => {
    const start = fc.constantFrom(
      "<<A",
      "<<'A'",
      '<<"A"',
      "<<-A",
      "<<-'A'",
      "3<<A",
      "<<B",
      "<<'B'",
      "<<",
      "a<<b",
      "\\<<A",
      "'<<A'",
      "x",
      "'",
      "| sh",
      "/d",
    );
    const line = fc.constantFrom("A", "B", "\tA", "A ", "$x", "\t\ty", "", "# c", "RUN z", "z \\");
    let compared = 0;

    await fc.assert(
      fc.property(
        fc.constantFrom("RUN", "COPY", "ADD"),
        fc.array(start, { minLength: 1, maxLength: 4 }),
        fc.array(line, { maxLength: 6 }),
        (keyword, words, lines) => {
          const text = ["FROM a", `${keyword} ${words.join(" ")}`, ...lines].join("\n");
          parse(text).map((cf) => {
            compared++;
            expect(meaning(render(cf))).toEqual(meaning(text));
          });
        },
      ),
      { numRuns: 4000 },
    );

    expect(compared).toBeGreaterThan(20);
  });
});
