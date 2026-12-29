// pattern: Imperative Shell

import { describe, it, expect } from "vitest";
import * as fc from "fast-check";
import { ok, type Result } from "neverthrow";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import {
  add,
  arg,
  chain,
  cmd,
  comment,
  containerfile,
  type Containerfile,
  copy,
  entrypoint,
  env,
  from,
  type Group,
  heredoc,
  inlineFile,
  shellWithHeredocs,
  type Instruction,
  label,
  type MountOptions,
  type NonEmptyArray,
  render,
  run,
  stopsignal,
  user,
  type ValidationError,
  workdir,
} from "../src/index.js";
import { LINE_BREAK } from "../src/schemas/primitives.js";
import { describeWithBuildKit, parseWithBuildKit } from "./support/buildkit.js";

/** Instruction types the model holds, in order, as BuildKit would count them. */
function modelCommands(cf: Containerfile): Array<string> {
  const entries: ReadonlyArray<Instruction | Group> =
    "instructions" in cf ? cf.instructions : cf.stages.flatMap((s) => s.instructions);
  return entries
    .flatMap((entry) => (entry.type === "GROUP" ? entry.instructions : [entry]))
    .filter((instruction) => instruction.type !== "COMMENT")
    .map((instruction) => instruction.type);
}

function build(
  items: NonEmptyArray<Result<Instruction | Group, Array<ValidationError>>>,
): Containerfile {
  return containerfile(items)._unsafeUnwrap();
}

// Characters that can break, join, or comment out Dockerfile lines.
const lineHostile = fc.string({
  unit: fc.constantFrom("a", " ", "\t", "#", "\\", "\n", "\r", "<", "E", '"', "'"),
  maxLength: 12,
});

describeWithBuildKit("BuildKit parses rendered output as modeled", () => {
  const fixturesDir = join(import.meta.dirname, "fixtures");
  const fixtures = readdirSync(fixturesDir, { withFileTypes: true }).filter((d) => d.isDirectory());

  for (const { name } of fixtures) {
    it(`fixture ${name} has the modeled instructions and no warnings`, async () => {
      const { fixture } = (await import(join(fixturesDir, name, "generator.ts"))) as {
        fixture: Containerfile;
      };
      const parsed = parseWithBuildKit(render(fixture));

      expect(parsed.warnings).toEqual([]);
      expect(parsed.instructions.map((i) => i.error ?? null)).toEqual(
        parsed.instructions.map(() => null),
      );
      expect(parsed.instructions.map((i) => i.cmd.toUpperCase())).toEqual(modelCommands(fixture));
    });
  }

  it("BuildKit expands every image that from() accepts", async () => {
    const image = fc
      .array(
        fc.oneof(
          fc.constantFrom("a", "/", ":", "@", "$", "{", "}", "$A", "$1", " ", "\n", '"', "\\"),
          fc
            .tuple(
              fc.constantFrom("", ":-", "-", ":+", "+", ":?", "?", "#", "%", "/", "//", ":=", ":"),
              fc.constantFrom("", "a", "*", "a/b", "${B}", "${B:-b/c}", " "),
            )
            .map(([modifier, word]) => `\${A${modifier}${word}}`),
        ),
        { minLength: 1, maxLength: 4 },
      )
      .map((parts) => parts.join(""));
    let accepted = 0;

    await fc.assert(
      fc.property(image, (text) => {
        from(text).map((instruction) => {
          accepted++;
          const parsed = parseWithBuildKit(render(build([ok(instruction), run("true")])));
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN"]);
          expect(parsed.instructions[0]?.args).toEqual([text]);
          expect(parsed.instructions[0]?.error).toBeUndefined();
          // BuildKit read every `$` as part of a variable.
          expect(parsed.instructions[0]?.command?.["BaseName"]).not.toMatch(/[${}]/);
        });
      }),
      { numRuns: 1000 },
    );

    expect(accepted).toBeGreaterThan(50);
  });

  it("an accepted shell-form run() is exactly one RUN", async () => {
    await fc.assert(
      fc.property(lineHostile, (command) => {
        run(command).map((instruction) => {
          const parsed = parseWithBuildKit(render(build([from("alpine"), ok(instruction)])));
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN"]);
          expect(parsed.instructions[1]?.heredocs).toEqual([]);
        });
      }),
      { numRuns: 200 },
    );
  });

  it("factories reject every value that BuildKit would read as a flag", async () => {
    const text = fc
      .array(fc.constantFrom("-", "--", "x", " ", "\t", "\\\n", "# \\\n", "\u0085", '"', "="), {
        minLength: 1,
        maxLength: 6,
      })
      .map((parts) => parts.join(""));
    let accepted = 0;

    await fc.assert(
      fc.property(text, (value) => {
        const results = [
          run(value),
          run(chain([value, "b"])),
          run(heredoc(["a"], { interpreter: value })),
          cmd(value),
          entrypoint(value),
          workdir(value),
          user(value),
          copy(value, "/d"),
          add(value, "/d"),
        ];
        for (const result of results) {
          result.map((instruction) => {
            accepted++;
            const parsed = parseWithBuildKit(render(build([from("alpine"), ok(instruction)])));
            expect(parsed.instructions[1]?.flags).toEqual([]);
          });
        }
      }),
      { numRuns: 300 },
    );

    expect(accepted).toBeGreaterThan(100);
  });

  it.each([
    ["a flag after a comment line indented with U+0085", "\\\n\u0085# \\\n--x"],
    ["a last line that contains only U+0085", "a \\\n\u0085"],
    ["a last line that is a comment indented with U+0085", "a \\\n\u0085# x"],
  ])("rejects a command with %s", (_name, command) => {
    expect(run(command).isErr()).toBe(true);
  });

  it("accepts U+FEFF before --, because BuildKit reads both as part of the command", () => {
    const parsed = parseWithBuildKit(render(build([from("alpine"), run("\ufeff--x")])));
    expect(parsed.instructions[1]).toMatchObject({ args: ["\ufeff--x"], flags: [] });
  });

  it.each([
    ["SIGRTMIN+3", "SIGRTMIN+3"],
    ["${SIG:-SIGQUIT}", "SIGQUIT"],
  ])("BuildKit reads STOPSIGNAL %s as %s", (signal, expected) => {
    const parsed = parseWithBuildKit(render(build([from("alpine"), stopsignal(signal)])));
    expect(parsed.instructions[1]?.command?.["Signal"]).toBe(expected);
  });

  it("COPY paths that look like an empty JSON array reach BuildKit unchanged", () => {
    const parsed = parseWithBuildKit(render(build([from("alpine"), copy("[", "]")])));
    expect(parsed.instructions[1]?.args).toEqual(["[", "]"]);
  });

  it("COPY and ADD paths with whitespace reach BuildKit unchanged", async () => {
    const path = fc
      .string({
        unit: fc.constantFrom("a", "/", ".", "[", "]", ",", " ", "\t", "<", "<<"),
        minLength: 1,
      })
      .filter((s) => s.trim() !== "");
    await fc.assert(
      fc.property(
        fc.constantFrom(copy, add),
        fc.array(path, { minLength: 1 }),
        path,
        (make, src, dest) => {
          // A path that is a heredoc, such as `<<a`, is an error.
          make(src, dest).map((instruction) => {
            const parsed = parseWithBuildKit(render(build([from("alpine"), ok(instruction)])));
            expect(parsed.instructions[1]?.args).toEqual([...src, dest]);
            expect(parsed.instructions[1]?.command?.["SourceContents"]).toBeNull();
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("a heredoc script reaches BuildKit unchanged and unexpanded", async () => {
    const scriptLine = fc.string({ maxLength: 16 }).filter((s) => !LINE_BREAK.test(s));
    await fc.assert(
      fc.property(fc.array(scriptLine, { minLength: 1, maxLength: 5 }), (lines) => {
        const [first, ...rest] = lines;
        const parsed = parseWithBuildKit(
          render(build([from("alpine"), run(heredoc([first ?? "", ...rest]))])),
        );
        expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN"]);
        const [doc] = parsed.instructions[1]?.heredocs ?? [];
        expect(doc?.expand).toBe(false);
        expect(doc?.content).toBe(`${lines.join("\n")}\n`);
      }),
      { numRuns: 200 },
    );
  });

  it("an accepted shellWithHeredocs() reaches BuildKit unchanged", async () => {
    const command = fc
      .array(
        fc.constantFrom("cat", "<<A", "<<-'B'", '<<"C D"', "'", '"', "\\", "| sh", "<<", "#"),
        {
          minLength: 1,
          maxLength: 5,
        },
      )
      .map((words) => words.join(" "));
    const body = fc.array(fc.oneof(lineHostile, fc.constantFrom("A", "\tB", "RUN x")), {
      maxLength: 3,
    });
    let accepted = 0;
    await fc.assert(
      fc.property(command, body, fc.array(body, { maxLength: 1 }), (text, first, rest) => {
        shellWithHeredocs(text, [first, ...rest]).map((validated) => {
          accepted++;
          const parsed = parseWithBuildKit(
            render(build([from("alpine"), run(ok(validated)), run("true")])),
          );
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN", "RUN"]);
          expect(parsed.instructions[1]?.command?.["CmdLine"]).toEqual([text.trim()]);
          expect(parsed.instructions[1]?.heredocs.map((h) => h.content)).toEqual(
            [first, ...rest].map((lines) => lines.map((line) => `${line}\n`).join("")),
          );
        });
      }),
      { numRuns: 4000 },
    );
    expect(accepted).toBeGreaterThan(50);
  });

  it("an accepted inlineFile() reaches BuildKit as one file with its content", async () => {
    const name = fc.string({
      unit: fc.constantFrom("a", ".", "/", "-", "#", ",", "[", "]", "<", "'", '"', "$", "\\", " "),
      minLength: 1,
      maxLength: 4,
    });
    const files = fc.array(
      fc.record({ name, lines: fc.array(lineHostile, { maxLength: 3 }), expand: fc.boolean() }),
      { minLength: 1, maxLength: 2 },
    );
    let accepted = 0;
    await fc.assert(
      fc.property(fc.constantFrom(copy, add), files, name, name, (make, list, path, dest) => {
        make([path, ...list.map((f) => inlineFile(f.name, f.lines, f))], dest).map(
          (instruction) => {
            accepted++;
            const parsed = parseWithBuildKit(
              render(build([from("alpine"), ok(instruction), run("true")])),
            );
            expect(parsed.instructions).toHaveLength(3);
            expect(parsed.instructions[1]?.args).toHaveLength(list.length + 2);
            expect(
              parsed.instructions[1]?.heredocs.map(({ name, expand, content }) => ({
                name,
                expand,
                content,
              })),
            ).toEqual(
              list.map((f) => ({
                name: f.name,
                expand: f.expand,
                content: f.lines.map((line) => `${line}\n`).join(""),
              })),
            );
          },
        );
      }),
      { numRuns: 4000 },
    );
    expect(accepted).toBeGreaterThan(50);
  });

  it("an accepted chain() is one RUN that runs every step", async () => {
    await fc.assert(
      fc.property(fc.array(lineHostile, { minLength: 1, maxLength: 4 }), (steps) => {
        const [first, ...rest] = steps;
        chain([first ?? "", ...rest]).map((validated) => {
          const text = render(build([from("alpine"), run(ok(validated)), run("true")]));
          const parsed = parseWithBuildKit(text);
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN", "RUN"]);
          const cmdLine = parsed.instructions[1]?.command?.["CmdLine"] as ReadonlyArray<string>;
          // BuildKit joins each continuation onto the next line and trims the ends.
          const chainText = text.slice("FROM alpine\nRUN ".length, -"\nRUN true".length);
          expect(cmdLine).toEqual([chainText.replaceAll("\\\n", "").trim()]);
          for (const step of validated.steps) {
            expect(chainText).toContain(step.trimEnd());
          }
        });
      }),
      { numRuns: 200 },
    );
  });

  it("an accepted comment() never becomes an instruction", async () => {
    await fc.assert(
      fc.property(fc.array(lineHostile, { minLength: 1, maxLength: 3 }), (lines) => {
        const [first, ...rest] = lines;
        comment(first ?? "", ...rest).map((instruction) => {
          const parsed = parseWithBuildKit(
            render(build([from("alpine"), ok(instruction), run("true")])),
          );
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN"]);
        });
      }),
      { numRuns: 200 },
    );
  });

  describe("RUN --mount", () => {
    function parsedMounts(mounts: ReadonlyArray<MountOptions>) {
      const parsed = parseWithBuildKit(
        render(build([from("alpine"), run("true", { mounts }), run("true")])),
      );
      expect(parsed.warnings).toEqual([]);
      expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", "RUN", "RUN"]);
      expect(parsed.instructions[1]?.error).toBeUndefined();
      return parsed.instructions[1]?.mounts ?? [];
    }

    it("reads every option of every mount type as modeled", () => {
      expect(
        parsedMounts([
          { type: "bind", source: ".", target: "/src", from: "build", readwrite: true },
          { type: "bind", target: "/ro" },
          {
            type: "cache",
            target: "/c",
            id: "npm",
            sharing: "locked",
            from: "base",
            source: "/s",
            mode: 0o755,
            uid: 1000,
            gid: 1001,
            readonly: true,
          },
          { type: "cache", target: "/rw" },
          { type: "tmpfs", target: "/tmp", size: "64m" },
          {
            type: "secret",
            id: "npmrc",
            target: "/root/.npmrc",
            env: "NPM_TOKEN",
            required: true,
            mode: 0o600,
            uid: 0,
            gid: 2,
          },
          { type: "ssh", id: "default", target: "/ssh", required: true, mode: 0o600, uid: 3 },
        ]),
      ).toMatchObject([
        { Type: "bind", Source: ".", Target: "/src", From: "build", ReadOnly: false },
        { Type: "bind", Target: "/ro", ReadOnly: true },
        {
          Type: "cache",
          Target: "/c",
          CacheID: "npm",
          CacheSharing: "locked",
          From: "base",
          Source: "/s",
          Mode: 0o755,
          UID: 1000,
          GID: 1001,
          ReadOnly: true,
        },
        { Type: "cache", Target: "/rw", ReadOnly: false },
        { Type: "tmpfs", Target: "/tmp", SizeLimit: 64 * 1024 * 1024 },
        {
          Type: "secret",
          CacheID: "npmrc",
          Target: "/root/.npmrc",
          Env: "NPM_TOKEN",
          Required: true,
          Mode: 0o600,
          UID: 0,
          GID: 2,
        },
        { Type: "ssh", CacheID: "default", Target: "/ssh", Required: true, Mode: 0o600, UID: 3 },
      ]);
    });

    it("reads a mount and a heredoc on the same RUN", () => {
      const parsed = parseWithBuildKit(
        render(
          build([
            from("alpine"),
            run(heredoc(["print(1)"], { interpreter: "python3" }), {
              mounts: [{ type: "cache", target: "/c", id: "pip" }],
            }),
          ]),
        ),
      );

      expect(parsed.instructions[1]?.error).toBeUndefined();
      expect(parsed.instructions[1]?.mounts).toMatchObject([
        { Type: "cache", Target: "/c", CacheID: "pip" },
      ]);
      expect(parsed.instructions[1]?.heredocs.map((h) => [h.expand, h.content])).toEqual([
        [false, "print(1)\n"],
      ]);
    });

    it("an accepted mount is one mount with the modeled target, whatever the characters", async () => {
      // `$` is left out: BuildKit expands it, by design, so the target wouldn't match.
      const text = fc.string({
        unit: fc.constantFrom(
          "a",
          "/",
          ",",
          '"',
          "=",
          " ",
          "\t",
          "'",
          "\\",
          "#",
          "\n",
          "<",
          "&",
          ";",
          "`",
          "{",
        ),
        minLength: 1,
        maxLength: 10,
      });
      await fc.assert(
        fc.property(text, text, (target, id) => {
          const result = run("true", { mounts: [{ type: "cache", target, id }] });
          result.map(() => {
            const [mount, ...more] = parsedMounts([{ type: "cache", target, id }]);
            expect(more).toEqual([]);
            expect(mount).toMatchObject({ Type: "cache", Target: target, CacheID: id });
          });
        }),
        { numRuns: 300 },
      );
    });
  });

  describe("ENV, LABEL, and ARG values", () => {
    // Characters BuildKit treats specially in a value: quotes, escapes, expansion, splitting.
    const value = fc.string({
      unit: fc.constantFrom("a", " ", "\t", '"', "'", "\\", "$", "{", "}", "=", "#", "`"),
      maxLength: 12,
    });
    const key = fc.constantFrom("K", "org.example.key", "MY_VAR-1");

    type Pair = { readonly Key: string; readonly Value: string | null };
    const firstPair = (parsed: ReturnType<typeof parseWithBuildKit>, field: string): Pair =>
      (parsed.instructions[1]?.command?.[field] as ReadonlyArray<Pair>)[0] as Pair;

    it.each([
      ["ENV", "Env", (k: string, v: string) => env(k, v)],
      ["LABEL", "Labels", (k: string, v: string) => label(k, v)],
      ["ARG", "Args", (k: string, v: string) => arg(k, { defaultValue: v })],
    ] as const)("%s stores any accepted value exactly", async (cmd, field, make) => {
      await fc.assert(
        fc.property(key, value, (k, v) => {
          const parsed = parseWithBuildKit(render(build([from("alpine"), make(k, v)])));
          expect(parsed.instructions.map((i) => i.cmd)).toEqual(["FROM", cmd]);
          expect(firstPair(parsed, field)).toMatchObject({ Key: k, Value: v });
        }),
        { numRuns: 200 },
      );
    });

    it("expand: true lets BuildKit expand variables", () => {
      const parsed = parseWithBuildKit(
        render(build([from("alpine"), env("K", 'a ${UNSET}"b', { expand: true })])),
      );
      expect(firstPair(parsed, "Env")).toMatchObject({ Key: "K", Value: 'a "b' });
    });
  });
});
