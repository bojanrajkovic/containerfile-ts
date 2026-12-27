// pattern: Imperative Shell

import { spawnSync } from "node:child_process";
import { describe, it, expect } from "vitest";
import {
  chain,
  comment,
  containerfile,
  from,
  group,
  heredoc,
  run,
  stage,
  render,
} from "../src/index.js";

function renderOk(result: ReturnType<typeof containerfile>): string {
  return result.match(render, (errors) => {
    throw new Error(JSON.stringify(errors));
  });
}

describe("render() with groups", () => {
  it("puts one blank line between adjacent groups and none at the edges", () => {
    const output = renderOk(
      containerfile([group([from("node")]), group([run("a")]), group([run("b")])]),
    );
    expect(output).toBe("FROM node\n\nRUN a\n\nRUN b");
  });

  it("separates a group from ungrouped neighbours, which stay tight", () => {
    const output = renderOk(
      containerfile([from("node"), run("a"), group([run("b"), run("c")]), run("d"), run("e")]),
    );
    expect(output).toBe("FROM node\nRUN a\n\nRUN b\nRUN c\n\nRUN d\nRUN e");
  });

  it("renders a group's comment directly above its first instruction", () => {
    const output = renderOk(
      containerfile([from("node"), group(comment("Build", "twice"), [run("a"), run("b")])]),
    );
    expect(output).toBe("FROM node\n\n# Build\n# twice\nRUN a\nRUN b");
  });

  it("adds no blank line at the start or end of a stage", () => {
    const output = renderOk(
      containerfile([
        stage("one", [group([from("node", { as: "one" })]), run("a")]),
        stage("two", [from("node"), group([run("b")])]),
      ]),
    );
    expect(output).toBe("FROM node AS one\n\nRUN a\n\nFROM node\n\nRUN b");
  });
});

describe("render() with heredocs", () => {
  it("renders a RUN heredoc with a delimiter derived from the script", () => {
    const output = renderOk(containerfile([run(heredoc(["set -e", "npm ci"]))]));
    expect(output).toBe("RUN <<'EOF_f473782a'\nset -e\nnpm ci\nEOF_f473782a");
  });

  it("puts the interpreter before the heredoc", () => {
    const output = renderOk(
      containerfile([
        run(heredoc(["import sys", "print(sys.version)"], { interpreter: "python3" })),
      ]),
    );
    expect(output).toBe(
      "RUN python3 <<'EOF_d2c21e47'\nimport sys\nprint(sys.version)\nEOF_d2c21e47",
    );
  });

  it("passes $VAR, backticks, and trailing backslashes through unchanged", () => {
    const script = heredoc(["echo $HOME `date` a\\\\b \\"], { interpreter: "bash" });
    const output = renderOk(containerfile([run(script)]));
    expect(output.split("\n")[1]).toBe("echo $HOME `date` a\\\\b \\");
    expect(output.split("\n")[0]).toMatch(/^RUN bash <<'EOF_[0-9a-f]{8}'$/);
  });
});

describe("render() with chains", () => {
  it("puts each step after the first on its own line behind &&", () => {
    const output = renderOk(
      containerfile([run(chain(["apt-get update", "apt-get install -y curl", "rm -rf /tmp/x"]))]),
    );
    expect(output).toBe(
      "RUN apt-get update \\\n    && apt-get install -y curl \\\n    && rm -rf /tmp/x",
    );
  });

  it("renders a one-step chain on one line", () => {
    expect(renderOk(containerfile([run(chain(["npm ci"]))]))).toBe("RUN npm ci");
  });

  it.each([
    ["||", "false || true", "{ false || true; }"],
    [";", "true; true", "{ true; true; }"],
    ["a trailing ;", "true;", "{ true; }"],
    ["a trailing ; and a space", "true; ", "{ true; }"],
    ["; and a trailing escaped ;", "true; echo \\;", "{ true; echo \\;; }"],
    ["a trailing &", "true &", "{ true & }"],
    [
      "|| after nested quotes",
      `echo "$(echo "it's")" || echo 'x'`,
      `{ echo "$(echo "it's")" || echo 'x'; }`,
    ],
    ["an escaped > before &", "echo \\>&", "{ echo \\>& }"],
  ])(
    "puts braces around a chain step with %s so the chain stops when an earlier step fails",
    (_name, step, grouped) => {
      const command = (steps: Parameters<typeof chain>[0]) =>
        renderOk(containerfile([run(chain(steps))])).slice("RUN ".length);
      const sh = (script: string) => spawnSync("sh", ["-c", script], { encoding: "utf8" });

      expect(command(["a", step])).toBe(`a \\\n    && ${grouped}`);
      expect(sh(command(["false", step, "echo ran"]))).toMatchObject({ status: 1, stdout: "" });
      expect(sh(command(["true", step, "echo ran"])).stdout).toContain("ran\n");
    },
  );

  it("never puts braces around the first chain step", () => {
    expect(renderOk(containerfile([run(chain(["a || b", "c"]))]))).toBe("RUN a || b \\\n    && c");
  });

  it("leaves a chain step with &&, a redirect, or a quoted operator unchanged", () => {
    expect(
      renderOk(containerfile([run(chain(["a && b", "c 2>&1 | d", "curl 'u?a=1&b=2'"]))])),
    ).toBe("RUN a && b \\\n    && c 2>&1 | d \\\n    && curl 'u?a=1&b=2'");
  });
});
