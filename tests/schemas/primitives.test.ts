// pattern: Imperative Shell

import { describe, it, expect } from "vitest";
import {
  validatePort,
  validateImageName,
  validateDockerPath,
  validatePortRange,
  validateNonEmptyString,
  validateString,
  validateShellCommand,
  validateStringArray,
  validateOptional,
} from "../../src/schemas/primitives.js";

describe("validatePort", () => {
  it("accepts valid port numbers", () => {
    expect(validatePort(0).isOk()).toBe(true);
    expect(validatePort(80).isOk()).toBe(true);
    expect(validatePort(443).isOk()).toBe(true);
    expect(validatePort(8080).isOk()).toBe(true);
    expect(validatePort(65535).isOk()).toBe(true);
  });

  it("rejects non-integers", () => {
    const result = validatePort(80.5);
    expect(result.isErr()).toBe(true);
  });

  it("rejects negative numbers", () => {
    const result = validatePort(-1);
    expect(result.isErr()).toBe(true);
  });

  it("rejects numbers above 65535", () => {
    const result = validatePort(65536);
    expect(result.isErr()).toBe(true);
  });

  it("rejects non-numbers", () => {
    expect(validatePort("80").isErr()).toBe(true);
    expect(validatePort(null).isErr()).toBe(true);
    expect(validatePort(undefined).isErr()).toBe(true);
  });

  it("includes field name in error", () => {
    const result = validatePort("bad", "customField");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toBe("customField");
    }
  });
});

describe("validateImageName", () => {
  it("accepts simple image names", () => {
    expect(validateImageName("nginx").isOk()).toBe(true);
    expect(validateImageName("node").isOk()).toBe(true);
    expect(validateImageName("alpine").isOk()).toBe(true);
  });

  it.each(["my__app", "my--app", "a---b", "ghcr.io/my__org/my--app:1"])(
    "accepts a double underscore or repeated dashes in a path: %s",
    (image) => {
      expect(validateImageName(image).isOk()).toBe(true);
    },
  );

  it.each(["my___app", "my..app", "my._app", "my-_app", "my-", "_app"])(
    "rejects other separators in a path: %s",
    (image) => {
      expect(validateImageName(image).isErr()).toBe(true);
    },
  );

  it("accepts images with tags", () => {
    expect(validateImageName("node:18").isOk()).toBe(true);
    expect(validateImageName("nginx:latest").isOk()).toBe(true);
    expect(validateImageName("python:3.11-slim").isOk()).toBe(true);
  });

  it("accepts images with registry paths", () => {
    expect(validateImageName("ghcr.io/user/app").isOk()).toBe(true);
    expect(validateImageName("docker.io/library/nginx").isOk()).toBe(true);
    expect(validateImageName("registry.example.com:5000/myapp").isOk()).toBe(true);
  });

  it("accepts images with digests", () => {
    expect(validateImageName("nginx@sha256:abc123def456").isOk()).toBe(true);
  });

  it("rejects empty strings", () => {
    const result = validateImageName("");
    expect(result.isErr()).toBe(true);
  });

  it("rejects invalid formats", () => {
    expect(validateImageName("UPPERCASE").isErr()).toBe(true);
    expect(validateImageName("has spaces").isErr()).toBe(true);
  });

  it.each([
    "${BASE}",
    "$BASE",
    "$BASE-slim",
    "${REGISTRY}/app:1",
    "${REGISTRY}nginx",
    "registry.example.com:${PORT}/app",
    "ghcr.io/${ORG}/app",
    "node${SUFFIX}:18",
    "node:$VERSION",
    "node:${VERSION}-slim",
    "node@${DIGEST}",
    "node@sha256:${HASH}",
  ])("accepts a variable anywhere: %s", (image) => {
    expect(validateImageName(image)._unsafeUnwrap()).toBe(image);
  });

  it.each([
    "${BASE:-node:18}",
    "${BASE-node:18}",
    "${BASE:-${OTHER}}",
    "${REGISTRY:-}node:18",
    "node:${VERSION:-18}",
    "node@${DIGEST:-sha256:abc123}",
    "${REGISTRY:-ghcr.io}/${REGISTRY}/app",
    "node:18${SLIM:+-slim}",
    "node:18${SLIM+-slim}",
    "${BASE:?}",
    "${BASE?unset}",
    "${BASE#*/}",
    "${BASE##*/}",
    "${BASE%:*}",
    "${BASE%%:*}",
    "${BASE%%[0-9]*}",
    "node:${VERSION%????}",
    "node:${VERSION#${PREFIX}}",
    "app:${BRANCH//[^a-z]/-}",
    "${BASE/18/20}",
    "${BASE//18/20}",
  ])("accepts every BuildKit modifier: %s", (image) => {
    expect(validateImageName(image)._unsafeUnwrap()).toBe(image);
  });

  it.each([
    ["an unclosed brace", "${BASE"],
    ["an unclosed brace after a tag", "node:18${"],
    ["a stray closing brace", "node:18}"],
    ["a stray dollar", "node:18$"],
    ["an empty name", "${}"],
    ["a variable name that starts with a digit", "node$1"],
    ["an unknown modifier", "${BASE:=node}"],
    ["a modifier with nothing after the colon", "${BASE:}"],
    ["a replacement with no second slash", "${BASE/18}"],
    ["bad text around a variable", "${REGISTRY}/App:1"],
    ["a bad default", "${BASE:-Node:18}"],
    ["a bad default of a variable used twice", "${REGISTRY:-BAD!}/${REGISTRY}/app"],
    ["a variable inside a variable's name", "${BASE${OTHER}}"],
    ["a default that completes a variable's name", "${BASE${OTHER:-X}}"],
    ["a default that follows a stray dollar", "$${BASE:-node}"],
    ["a default that completes a modifier", "${BASE/${OTHER:-x/y}}"],
    ["a space inside a variable", "${BASE:?must be set}"],
    ["a line break inside a variable", "${BASE:?a\nRUN b}"],
    ["quotes around a variable", "'${BASE}'"],
    ["an escaped variable", "\\$BASE"],
    ["a digest without an algorithm", "${BASE}@0"],
  ])("rejects %s: %s", (_name, image) => {
    expect(validateImageName(image, "image")._unsafeUnwrapErr()).toMatchObject([
      { field: "image", value: image },
    ]);
  });

  it("includes field name in error", () => {
    const result = validateImageName("", "baseImage");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toBe("baseImage");
    }
  });
});

describe("validateDockerPath", () => {
  it("accepts valid paths", () => {
    expect(validateDockerPath("/app").isOk()).toBe(true);
    expect(validateDockerPath("./src").isOk()).toBe(true);
    expect(validateDockerPath("package.json").isOk()).toBe(true);
    expect(validateDockerPath("/usr/local/bin").isOk()).toBe(true);
  });

  it("rejects empty strings", () => {
    const result = validateDockerPath("");
    expect(result.isErr()).toBe(true);
  });

  it("rejects non-strings", () => {
    expect(validateDockerPath(123).isErr()).toBe(true);
    expect(validateDockerPath(null).isErr()).toBe(true);
    expect(validateDockerPath(undefined).isErr()).toBe(true);
  });

  it("includes field name in error", () => {
    const result = validateDockerPath("", "destination");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toBe("destination");
    }
  });
});

describe("validatePortRange", () => {
  it("accepts valid port ranges", () => {
    expect(validatePortRange({ start: 80, end: 90 }).isOk()).toBe(true);
    expect(validatePortRange({ start: 8080, end: 8080 }).isOk()).toBe(true);
    expect(validatePortRange({ start: 0, end: 65535 }).isOk()).toBe(true);
  });

  it("rejects ranges where start > end", () => {
    const result = validatePortRange({ start: 100, end: 50 });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.message).toContain("start");
      expect(result.error[0]?.message).toContain("end");
    }
  });

  it("rejects invalid start port", () => {
    const result = validatePortRange({ start: -1, end: 80 });
    expect(result.isErr()).toBe(true);
  });

  it("rejects invalid end port", () => {
    const result = validatePortRange({ start: 80, end: 70000 });
    expect(result.isErr()).toBe(true);
  });

  it("collects all errors when both ports invalid", () => {
    const result = validatePortRange({ start: -1, end: 70000 });
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      // Should have errors for both start and end
      expect(result.error.length).toBeGreaterThanOrEqual(2);
    }
  });
});

describe("validateNonEmptyString", () => {
  it("accepts non-empty strings", () => {
    expect(validateNonEmptyString("hello").isOk()).toBe(true);
    expect(validateNonEmptyString(" ").isOk()).toBe(true);
    expect(validateNonEmptyString("a").isOk()).toBe(true);
  });

  it("rejects empty strings", () => {
    const result = validateNonEmptyString("");
    expect(result.isErr()).toBe(true);
  });

  it("rejects non-strings", () => {
    expect(validateNonEmptyString(123).isErr()).toBe(true);
    expect(validateNonEmptyString(null).isErr()).toBe(true);
  });
});

describe("validateStringArray", () => {
  it("accepts arrays of non-empty strings", () => {
    expect(validateStringArray(["a", "b", "c"]).isOk()).toBe(true);
    expect(validateStringArray(["single"]).isOk()).toBe(true);
  });

  it("rejects empty arrays", () => {
    const result = validateStringArray([]);
    expect(result.isErr()).toBe(true);
  });

  it("rejects arrays with empty strings", () => {
    const result = validateStringArray(["valid", "", "also-valid"]);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toContain("[1]");
    }
  });

  it("collects all errors for multiple invalid elements", () => {
    const result = validateStringArray(["", "", ""]);
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error.length).toBe(3);
    }
  });

  it("uses custom field name", () => {
    const result = validateStringArray([""], "command");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toBe("command[0]");
    }
  });
});

describe("validateOptional", () => {
  it("returns ok(null) for undefined", () => {
    const result = validateOptional(undefined, validateNonEmptyString);
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toBeNull();
    }
  });

  it("returns ok(null) for null", () => {
    const result = validateOptional(null, validateNonEmptyString);
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toBeNull();
    }
  });

  it("validates present values", () => {
    const result = validateOptional("hello", validateNonEmptyString);
    expect(result.isOk()).toBe(true);
    if (result.isOk()) {
      expect(result.value).toBe("hello");
    }
  });

  it("returns errors for invalid present values", () => {
    const result = validateOptional("", validateNonEmptyString);
    expect(result.isErr()).toBe(true);
  });
});

describe("line-break checks", () => {
  it.each([
    ["validateNonEmptyString", validateNonEmptyString],
    ["validateString", validateString],
    ["validateDockerPath", validateDockerPath],
  ] as const)("%s rejects line breaks and a trailing backslash", (_name, validate) => {
    for (const bad of ["a\nUSER root", "a\rb", "a\r\nb", "C:\\", "x\\ ", "x\\\t"]) {
      const result = validate(bad, "field");
      expect(result.isErr()).toBe(true);
      if (result.isErr()) {
        expect(result.error[0]?.field).toBe("field");
        expect(result.error[0]?.value).toBe(bad);
      }
    }
  });

  it("allows a backslash that is not at the end", () => {
    expect(validateNonEmptyString("C:\\app").isOk()).toBe(true);
  });

  it("allows a doubled trailing backslash, which BuildKit reads as a literal backslash", () => {
    expect(validateNonEmptyString("C:\\\\").isOk()).toBe(true);
  });

  it("validateStringArray allows line breaks, which JSON form escapes", () => {
    expect(validateStringArray(["sh", "-c", "echo a\necho b"]).isOk()).toBe(true);
  });
});

describe("validateShellCommand", () => {
  it("accepts single-line commands", () => {
    expect(validateShellCommand("npm ci && npm test").isOk()).toBe(true);
  });

  it("accepts line continuations", () => {
    expect(validateShellCommand("apt-get update && \\\n    apt-get install -y curl").isOk()).toBe(
      true,
    );
    expect(validateShellCommand("a \\\n  # note \\\n  b").isOk()).toBe(true);
    expect(validateShellCommand("a \\ \nb").isOk()).toBe(true);
    expect(validateShellCommand("cat <<< hello").isOk()).toBe(true);
  });

  it.each([
    ["empty", ""],
    ["bare line break", "echo a\nUSER root"],
    ["heredoc", "<<EOF\nnpm ci\nEOF"],
    ["carriage return", "echo a \\\r\necho b"],
    ["trailing backslash", "echo a \\"],
    ["trailing backslash and space", "echo a \\ "],
    ["escaped backslash before a line break", "echo a \\\\\nUSER root"],
    ["inline heredoc", "cat <<EOF"],
    ["heredoc with an escaped word", "cat <<\\a"],
    ["heredoc with a numeric word", "cat <<1"],
    ["heredoc on a file descriptor", "cat 3<<EOF"],
    ["heredoc with a space before the word", "cat << EOF"],
    ["heredoc split by a continuation", "cat <\\\n<EOF"],
    ["quoted heredoc", "cat <<-'EOF'"],
    ["continuation into an empty line", "echo a \\\n   "],
    ["continuation into a comment", "echo a \\\n# done"],
  ])("rejects %s", (_name, command) => {
    const result = validateShellCommand(command, "command");
    expect(result.isErr()).toBe(true);
    if (result.isErr()) {
      expect(result.error[0]?.field).toBe("command");
    }
  });
});
