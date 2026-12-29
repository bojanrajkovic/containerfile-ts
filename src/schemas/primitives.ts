// pattern: Functional Core

import { Type } from "@sinclair/typebox";
import { TypeCompiler } from "@sinclair/typebox/compiler";
import { Value } from "@sinclair/typebox/value";
import { Result, ok, err } from "neverthrow";
import { ValidationError, validationError } from "../errors.js";

/**
 * Valid port number (0-65535, integer).
 */
export type Port = number & { readonly __brand: "Port" };

/**
 * Valid Docker image name (registry/image:tag@digest format). It may contain variables, such
 * as `${BASE}` or `${REGISTRY}/app:1`.
 */
export type ImageName = string & { readonly __brand: "ImageName" };

/**
 * Valid Docker path (non-empty string).
 */
export type DockerPath = string & { readonly __brand: "DockerPath" };

/**
 * Schema for valid port numbers.
 * Validates: integer, range 0-65535
 */
const PortSchemaBase = Type.Integer({
  minimum: 0,
  maximum: 65535,
});

export const PortSchema = Type.Unsafe<Port>(PortSchemaBase);

/**
 * Schema for Docker image names. `replaceImageVariables()` replaces any variables first.
 * Supports: simple names (nginx), registry paths (ghcr.io/user/app),
 * tags (node:18), and digests (nginx@sha256:abc...).
 *
 * Pattern breakdown:
 * - Optional registry: (hostname:port/ or hostname/)
 * - Image path: one or more path segments separated by /. Within a segment, `.`, `_`, `__`,
 *   or one or more `-` can separate runs of lowercase letters and digits.
 * - Optional tag: :tagname
 * - Optional digest: @algorithm:hash
 */
const ImageNamePattern =
  "^(?:(?:[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?\\.)*[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?(?::[0-9]+)?/)?[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*(?:/[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*)*(?::[a-zA-Z0-9_][a-zA-Z0-9._-]{0,127})?(?:@[a-z0-9]+:[a-f0-9]+)?$";

const ImageNameSchemaBase = Type.String({
  minLength: 1,
  pattern: ImageNamePattern,
});

export const ImageNameSchema = Type.Unsafe<ImageName>(ImageNameSchemaBase);

/**
 * Schema for Docker paths (source/destination paths in COPY, ADD, WORKDIR).
 * Validates: non-empty string.
 */
const DockerPathSchemaBase = Type.String({
  minLength: 1,
});

export const DockerPathSchema = Type.Unsafe<DockerPath>(DockerPathSchemaBase);

const CompiledPortValidator = TypeCompiler.Compile(PortSchema);
const CompiledImageNameValidator = TypeCompiler.Compile(ImageNameSchema);
const CompiledDockerPathValidator = TypeCompiler.Compile(DockerPathSchema);

/**
 * Validate a value as a Port.
 */
export function validatePort(
  value: unknown,
  field: string = "port",
): Result<Port, Array<ValidationError>> {
  if (!CompiledPortValidator.Check(value)) {
    const errors = [...Value.Errors(PortSchema, value)];
    if (errors.length === 0) {
      // Fallback if no specific errors
      return err([validationError(field, "invalid port: must be integer 0-65535", value)]);
    }
    return err(errors.map((e) => validationError(field, e.message ?? "invalid port", value)));
  }
  return ok(value as Port);
}

/**
 * Matches a BuildKit variable, either `$NAME` or `${NAME}` with an optional modifier. The
 * capture group contains the default from `${NAME:-word}` or `${NAME-word}`. The expression
 * skips a `${}` that contains another variable, so `replaceVariables()` applies it repeatedly.
 */
const VARIABLE =
  /\$(?:[a-zA-Z_]\w*|\{[a-zA-Z_]\w*(?::?-([^$}]*)|(?::?[+?]|[#%])[^$}]*|(?:\/\/|\/(?!\/))[^$}/]*\/[^$}]*)?\})/g;

/** Replace every variable in `text`, working from the innermost ones outward. */
function replaceVariables(
  text: string,
  replacement: (defaultWord: string | undefined, variable: string) => string,
): string {
  let previous: string;
  let replaced = text;
  do {
    previous = replaced;
    replaced = previous.replace(VARIABLE, (variable, word?: string) => replacement(word, variable));
  } while (replaced !== previous);
  return replaced;
}

/**
 * Replace each character of every variable in `text` with a space. A search for a separator then
 * skips the variables, and the index it returns is also correct in `text`.
 */
export function blankVariables(text: string): string {
  return replaceVariables(text, (_word, variable) => " ".repeat(variable.length));
}

/**
 * Replace the variables in an image name, so `validateImageName()` can check the text around
 * them. A variable with a non-empty default becomes that default. Every other variable
 * becomes `0`, or `sha256:0` when it is the whole digest, because `0` alone isn't a valid
 * digest.
 */
function replaceImageVariables(
  image: string,
  field: string,
): Result<string, Array<ValidationError>> {
  if (!image.includes("$")) {
    return ok(image);
  }
  // BuildKit splits FROM at whitespace, even inside `${}`.
  if (/[\s"'\\]/.test(image)) {
    return err([
      validationError(
        field,
        "an image with a variable can't contain whitespace, quotes, or a backslash",
        image,
      ),
    ]);
  }

  // A space marks a variable whose value is unknown. The check above rejects whitespace, so
  // every space is a marker. Check the syntax before filling in any default, because a default
  // could join the text before it and form a new variable.
  if (replaceVariables(image, () => " ").includes("$")) {
    return err([
      validationError(field, "has a `$` that doesn't start a valid variable like ${NAME}", image),
    ]);
  }
  const text = replaceVariables(image, (word) => word || " ");
  return ok(text.replace(/@ +$/, "@sha256:0").replace(/ +/g, "0"));
}

/**
 * Validate a value as an ImageName. Variables can appear anywhere in it, with any modifier
 * BuildKit supports. The name must be valid once `replaceImageVariables()` replaces them.
 */
export function validateImageName(
  value: unknown,
  field: string = "image",
): Result<ImageName, Array<ValidationError>> {
  const replaced: Result<unknown, Array<ValidationError>> = typeof value === "string"
    ? replaceImageVariables(value, field)
    : ok(value);
  return replaced.andThen((name) => {
    if (!CompiledImageNameValidator.Check(name)) {
      const errors = [...Value.Errors(ImageNameSchema, name)];
      if (errors.length === 0) {
        return err([validationError(field, "invalid image name format", value)]);
      }
      return err(
        errors.map((e) => validationError(field, e.message ?? "invalid image name", value)),
      );
    }
    return ok(value as ImageName);
  });
}

/**
 * BuildKit continues a line that ends in a single `\`, even with spaces or tabs after it.
 * A doubled `\\` is an escaped backslash and doesn't continue. This mirrors BuildKit's
 * `lineContinuationRegex` in frontend/dockerfile/parser/parser.go.
 */
export const LINE_CONTINUATION = /(?:^|[^\\])\\[ \t]*$/;

/**
 * The `\\` and trailing spaces that end a line continuation. Strip it only from a line
 * that already matches `LINE_CONTINUATION`.
 */
const CONTINUATION_MARKER = /\\[ \t]*$/;

/**
 * A carriage return or newline. Either ends the rendered Dockerfile line.
 */
export const LINE_BREAK = /[\r\n]/;

/**
 * Check that a string fits on one rendered Dockerfile line.
 * A line break would start a new instruction, and a trailing `\` would join the next
 * instruction onto this one, so either lets a value inject instructions.
 */
function validateSingleLine<T extends string>(
  value: T,
  field: string,
): Result<T, Array<ValidationError>> {
  if (LINE_BREAK.test(value)) {
    return err([validationError(field, "must not contain line breaks", value)]);
  }
  if (LINE_CONTINUATION.test(value)) {
    return err([validationError(field, "must not end with a backslash", value)]);
  }
  return ok(value);
}

/**
 * Strip the leading characters that BuildKit treats as whitespace. BuildKit uses Go's
 * `unicode.IsSpace`, which counts U+0085 as whitespace and U+FEFF as text. JavaScript's `\s` and
 * `trimStart()` treat U+FEFF as whitespace and U+0085 as text.
 */
export function trimLeadingSpace(text: string): string {
  return text.replace(/^(?:[^\S\uFEFF]|\u0085)+/, "");
}

/**
 * Return an error for text that starts with `--`. BuildKit skips whitespace at the start of an
 * instruction's text, then reads words as flags until it reaches one that doesn't start with
 * `--`.
 *
 * @param text - The text to check. Pass it when BuildKit changes `value` before it reads flags,
 *   such as when it joins continuations. Defaults to `value`.
 */
export function rejectFlag<T extends string>(
  value: T,
  field: string,
  text: string = value,
): Result<T, Array<ValidationError>> {
  return trimLeadingSpace(text).startsWith("--")
    ? err([validationError(field, "must not start with --, which BuildKit reads as a flag", value)])
    : ok(value);
}

/**
 * Validate a value as a DockerPath.
 */
export function validateDockerPath(
  value: unknown,
  field: string = "path",
): Result<DockerPath, Array<ValidationError>> {
  if (!CompiledDockerPathValidator.Check(value)) {
    const errors = [...Value.Errors(DockerPathSchema, value)];
    if (errors.length === 0) {
      return err([validationError(field, "path must be non-empty string", value)]);
    }
    return err(errors.map((e) => validationError(field, e.message ?? "invalid path", value)));
  }
  return validateSingleLine(value as DockerPath, field);
}

/**
 * Validated port range with start <= end guarantee.
 */
export type PortRange = {
  readonly start: Port;
  readonly end: Port;
} & { readonly __brand: "PortRange" };

/**
 * Validate a port range object.
 * Collects all errors: validates both ports, then checks start <= end.
 */
export function validatePortRange(
  value: { readonly start: number; readonly end: number },
  field: string = "port",
): Result<PortRange, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validatePort(value.start, `${field}.start`),
    validatePort(value.end, `${field}.end`),
  ])
    .mapErr((errors) => errors.flat())
    .andThen(([startPort, endPort]) => {
      // Both ports valid, check start <= end
      if (startPort > endPort) {
        return err([
          validationError(
            field,
            `invalid port range: start (${startPort}) must be <= end (${endPort})`,
            value,
          ),
        ]);
      }
      return ok({ start: startPort, end: endPort } as PortRange);
    });
}

/**
 * Schema for non-empty strings.
 */
const NonEmptyStringSchema = Type.String({ minLength: 1 });
const CompiledNonEmptyStringValidator = TypeCompiler.Compile(NonEmptyStringSchema);

/**
 * Validate a string with no line breaks (allows empty strings and a trailing `\\`).
 * For values rendered where a trailing backslash can't continue the line: quoted values,
 * comment lines, and quoted heredoc bodies.
 */
export function validateLine(
  value: unknown,
  field: string = "value",
): Result<string, Array<ValidationError>> {
  if (typeof value !== "string") {
    return err([validationError(field, "must be a string", value)]);
  }
  if (LINE_BREAK.test(value)) {
    return err([validationError(field, "must not contain line breaks", value)]);
  }
  return ok(value);
}

/**
 * Validate that a value is a single-line string (allows empty strings).
 * Use for runtime type checking when empty strings are valid values.
 * Rejects line breaks and a trailing backslash, which would inject instructions.
 */
export function validateString(
  value: unknown,
  field: string = "value",
): Result<string, Array<ValidationError>> {
  if (typeof value !== "string") {
    return err([validationError(field, "must be a string", value)]);
  }
  return validateSingleLine(value, field);
}

function checkNonEmptyString(
  value: unknown,
  field: string,
): Result<string, Array<ValidationError>> {
  if (!CompiledNonEmptyStringValidator.Check(value)) {
    return err([validationError(field, "must be a non-empty string", value)]);
  }
  return ok(value as string);
}

/**
 * Validate that a value is a non-empty, single-line string.
 * Rejects line breaks and a trailing backslash, which would inject instructions.
 */
export function validateNonEmptyString(
  value: unknown,
  field: string = "value",
): Result<string, Array<ValidationError>> {
  return checkNonEmptyString(value, field).andThen((str) => validateSingleLine(str, field));
}

/**
 * A heredoc redirect. BuildKit treats any shell word matching `^\d*<<-?\s*[^<]+$` as one
 * (`reHeredoc` in frontend/dockerfile/parser/parser.go), so `<<EOF`, `<<\a`, and `<<$x` all
 * count, and so does `<< EOF` with whitespace before the word. This matches `<<` anywhere,
 * then optional whitespace and any character but `<`, which covers every such word.
 * Here-strings (`<<<`) don't match.
 */
export const HEREDOC_REDIRECT = /(?<!<)<<-?\s*[^<\s]/;

/**
 * Replace quoted strings and escaped characters in a line of shell with `_`. Callers search
 * the result for operators and comments, so a quoted `;` or `#` doesn't match. Quotes can nest
 * in a command substitution, and `$'...'` has its own escapes, so a line with either keeps its
 * quoted strings: a false match is safer than a missed one.
 */
export function maskQuoted(line: string): string {
  const hasNestedQuoting = /\$\(|`|\$'/.test(line);
  return line.replace(hasNestedQuoting ? /\\./g : /\\.|'[^']*'|"(?:\\.|[^"\\])*"/g, "_");
}

/**
 * Join a shell command's `\` continuations and drop the comment lines between them, the way
 * BuildKit does before it looks for flags and heredocs.
 */
export function joinShellLines(command: string): string {
  const lines = command.split("\n");
  return lines
    .map((line, i) => (i < lines.length - 1 ? line.replace(CONTINUATION_MARKER, "") : line))
    .filter((line, i) => i === 0 || !trimLeadingSpace(line).startsWith("#"))
    .join("");
}

/**
 * Validate a shell-form command (RUN, CMD, ENTRYPOINT, HEALTHCHECK).
 *
 * Multi-line commands are allowed as `\` line continuations: every line except the last
 * must end with `\` (trailing spaces allowed). The last line must hold a command, so the
 * continuation can't swallow the next instruction. That rules out an empty last line, a
 * comment, or a trailing `\`. Carriage returns and heredoc redirects (`<<EOF`) are
 * rejected: BuildKit would read the following Dockerfile lines as the heredoc body.
 * Use `heredoc()` for multi-line scripts.
 */
export function validateShellCommand(
  value: unknown,
  field: string = "command",
): Result<string, Array<ValidationError>> {
  return checkNonEmptyString(value, field).andThen((str) => {
    if (str.includes("\r")) {
      return err([validationError(field, "must not contain carriage returns", value)]);
    }

    const lines = str.split("\n");
    const last = str.slice(str.lastIndexOf("\n") + 1);
    if (!lines.slice(0, -1).every((line) => LINE_CONTINUATION.test(line))) {
      return err([
        validationError(field, "line breaks must follow a `\\` line continuation", value),
      ]);
    }
    const lastText = trimLeadingSpace(last);
    if (LINE_CONTINUATION.test(last) || lastText === "" || lastText.startsWith("#")) {
      return err([
        validationError(field, "last line must be a command, not empty, a comment, or `\\`", value),
      ]);
    }

    // Check the joined line, because `<\` at the end of one line and `<EOF` on the next become
    // `<<EOF`.
    if (HEREDOC_REDIRECT.test(joinShellLines(str))) {
      return err([validationError(field, "must not start a heredoc (`<<WORD`)", value)]);
    }
    return ok(str);
  });
}

/**
 * Validate an array of non-empty strings for exec (JSON) form.
 * Array must have at least one element.
 * Collects all element-level errors.
 * Elements may contain line breaks: JSON form renders them escaped as `\n`.
 */
export function validateStringArray(
  value: ReadonlyArray<unknown>,
  field: string = "values",
): Result<ReadonlyArray<string>, Array<ValidationError>> {
  if (!Array.isArray(value) || value.length === 0) {
    return err([validationError(field, "must be a non-empty array", value)]);
  }

  return Result.combineWithAllErrors(
    value.map((item, i) => checkNonEmptyString(item, `${field}[${i}]`)),
  ).mapErr((errors) => errors.flat());
}

/**
 * Validate an optional value. Returns ok(null) for undefined/null,
 * otherwise delegates to the provided validator.
 */
export function validateOptional<T>(
  value: unknown,
  validator: (v: unknown, field?: string) => Result<T, Array<ValidationError>>,
  field: string = "value",
): Result<T | null, Array<ValidationError>> {
  if (value === undefined || value === null) {
    return ok(null);
  }
  return validator(value, field);
}
