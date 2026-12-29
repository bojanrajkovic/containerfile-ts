// pattern: Functional Core

import type {
  FromInstruction,
  RunInstruction,
  CopyInstruction,
  AddInstruction,
  WorkdirInstruction,
  EnvInstruction,
  ExposeInstruction,
  CmdInstruction,
  EntrypointInstruction,
  ArgInstruction,
  LabelInstruction,
  UserInstruction,
  StopsignalInstruction,
  VolumeInstruction,
  ShellInstruction,
  HealthcheckInstruction,
  HealthcheckOptions,
  CommentInstruction,
  Containerfile,
  Group,
  NonEmptyArray,
  Instruction,
  Stage,
  FromOptions,
  CopyOptions,
  AddOptions,
  ExposeOptions,
  ArgOptions,
  ValueOptions,
  QuotedValue,
  Heredoc,
  HeredocOptions,
  InlineFile,
  ShellWithHeredocs,
  Chain,
  RunOptions,
} from "./types.js";
// Must load before go-duration, which throws at import if the global Temporal is missing.
import "temporal-polyfill/global";
import { createHash } from "node:crypto";
import { Result, ok, err } from "neverthrow";
import { stringifyDuration } from "@bojanrajkovic/go-duration";
import {
  validateImageName,
  validateNonEmptyString,
  validateOptional,
  validateDockerPath,
  validateLine,
  validateStringArray,
  validateShellCommand,
  validatePort,
  validatePortRange,
  type DockerPath,
} from "./schemas/index.js";
import { blankVariables, joinShellLines, maskQuoted, rejectFlag } from "./schemas/primitives.js";
import {
  ValidationError,
  combineNonEmpty,
  prefixErrors,
  validationError,
  isReadonlyArray,
} from "./errors.js";
import { findHeredocs, readHeredoc, stripTabs } from "./heredocs.js";
import { validateMounts } from "./mounts.js";

/**
 * Validate one Docker path or an array of them.
 * Array must have at least one element.
 * Collects all element-level errors.
 */
function validateDockerPathArray(
  src: string | ReadonlyArray<string>,
  field: string,
): Result<ReadonlyArray<DockerPath>, Array<ValidationError>> {
  // String case: validate and wrap in array
  if (typeof src === "string") {
    return validateDockerPath(src, `${field}[0]`).map((path) => [path]);
  }

  // Defensive: handle type bypass from JS or casting
  if (!isReadonlyArray(src)) {
    return err([validationError(field, "must be a string or array of strings", src)]);
  }

  if (src.length === 0) {
    return err([validationError(field, "must have at least one path", src)]);
  }

  return Result.combineWithAllErrors(
    src.map((path, i) => validateDockerPath(path, `${field}[${i}]`)),
  ).mapErr((errors) => errors.flat());
}

/**
 * Validate a shell-form command for RUN, CMD, or ENTRYPOINT, and reject one that starts with
 * `--`. HEALTHCHECK commands skip this check because they follow the word CMD, and BuildKit
 * stops looking for flags there.
 */
function validateLeadingShellCommand(
  command: string,
  field: string,
): Result<string, Array<ValidationError>> {
  return validateShellCommand(command, field).andThen((text) =>
    rejectFlag(text, field, joinShellLines(text)),
  );
}

type InlineFileResult = Result<InlineFile, Array<ValidationError>>;

/** A COPY or ADD source: a path, or an `inlineFile()` Result. */
type Source = string | InlineFileResult;

/** Reject a path such as `<<EOF`. BuildKit reads it as a heredoc even in JSON form. */
function rejectHeredocPath(
  path: DockerPath,
  field: string,
): Result<DockerPath, Array<ValidationError>> {
  return readHeredoc(path) !== null
    ? err([validationError(field, "must not be a heredoc (`<<NAME`). Use inlineFile()", path)])
    : ok(path);
}

function validateSource(
  source: Source,
  field: string,
): Result<DockerPath | InlineFile, Array<ValidationError>> {
  if (
    typeof source !== "string" &&
    typeof (source as InlineFileResult | null)?.match === "function"
  ) {
    return source.mapErr((errors) => prefixErrors(field, errors));
  }
  return validateDockerPath(source, field).andThen((path) => rejectHeredocPath(path, field));
}

/**
 * Validate the sources and destination of a COPY or ADD. Only the first source is checked for a
 * leading `--`, because BuildKit stops reading flags at the first word without one.
 *
 * @param flags - The instruction's flag values. BuildKit searches the whole line for heredocs,
 *   including the flags.
 */
function validateSourcesAndDest(
  src: Source | ReadonlyArray<Source>,
  dest: string,
  flags: ReadonlyArray<string | undefined>,
): Result<Pick<CopyInstruction, "src" | "dest">, Array<ValidationError>> {
  const sources = (isReadonlyArray(src) ? src : [src]) as ReadonlyArray<Source>;
  const [first] = sources;
  const validatedSources: Result<
    ReadonlyArray<DockerPath | InlineFile>,
    Array<ValidationError>
  > = sources.length === 0
    ? err([validationError("src", "must have at least one path", src)])
    : Result.combineWithAllErrors(
        sources.map((source, i) => validateSource(source, `src[${i}]`)),
      ).mapErr((errors) => errors.flat());

  return Result.combineWithAllErrors([
    validatedSources,
    validateDockerPath(dest, "dest").andThen((path) => rejectHeredocPath(path, "dest")),
    typeof first === "string" ? rejectFlag(first, "src[0]") : ok(first),
  ])
    .mapErr((errors) => errors.flat())
    .andThen(([validated, validatedDest]) => {
      const names = validated.flatMap((source) => (typeof source === "string" ? [] : source.name));
      if (new Set(names).size < names.length) {
        return err([validationError("src", "inline files must have different names", names)]);
      }

      // Heredocs work only in plain form. In that form, BuildKit splits a path at a space and
      // ignores every heredoc on a line with an unmatched quote.
      const words = validated.map((source) =>
        typeof source === "string" ? source : `<<${source.name}`,
      );
      const line = [...flags.map((flag) => flag ?? ""), ...words, validatedDest].join(" ");
      const paths = [...validated.filter((source) => typeof source === "string"), validatedDest];
      if (
        names.length > 0 &&
        (paths.some((path) => /\s/.test(path)) || findHeredocs(line).length !== names.length)
      ) {
        return err([
          validationError(
            "src",
            "an inline file can't be combined with a path that contains whitespace or an unmatched quote",
            paths,
          ),
        ]);
      }
      return ok({ src: validated, dest: validatedDest });
    });
}

/**
 * Validate the value of a `--name=value` flag. BuildKit would read text after a space as
 * another flag or an argument.
 */
function validateFlagValue(
  value: unknown,
  field: string = "value",
): Result<string, Array<ValidationError>> {
  return validateNonEmptyString(value, field).andThen((str) =>
    /\s/.test(str) ? err([validationError(field, "must not contain whitespace", value)]) : ok(str),
  );
}

/**
 * Create a FROM instruction.
 *
 * @param image - Docker image name (e.g., "node:18", "ghcr.io/user/app"). It can contain
 *   variables, such as "${BASE}" or "${REGISTRY:-ghcr.io}/app:1".
 * @param options - Optional settings (as, platform)
 * @returns Result with FromInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * from("node:18", { as: "builder" }).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function from(
  image: string,
  options?: FromOptions,
): Result<FromInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateImageName(image, "image"),
    validateOptional(options?.as, validateNonEmptyString, "as"),
    validateOptional(options?.platform, validateFlagValue, "platform"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedImage, asValue, platformValue]) => ({
      type: "FROM" as const,
      image: validatedImage,
      as: asValue,
      platform: platformValue,
    }));
}

/**
 * Validate the command of a RUN, in whichever form it was given.
 */
function validateRunCommand(
  command:
    | string
    | ReadonlyArray<string>
    | Result<Heredoc, Array<ValidationError>>
    | Result<ShellWithHeredocs, Array<ValidationError>>
    | Result<Chain, Array<ValidationError>>,
): Result<RunInstruction["command"], Array<ValidationError>> {
  if (typeof command === "string") {
    return validateLeadingShellCommand(command, "command");
  }

  if (Array.isArray(command)) {
    return validateStringArray(command, "command");
  }

  // Defensive: JS callers can pass anything; only a Result has match().
  if (typeof (command as { match?: unknown } | null)?.match !== "function") {
    return err([
      validationError(
        "command",
        "must be a string, an array of strings, or a heredoc(), shellWithHeredocs(), or chain() Result",
        command,
      ),
    ]);
  }

  return (command as Result<Heredoc | ShellWithHeredocs | Chain, Array<ValidationError>>).mapErr(
    (errors) => prefixErrors("command", errors),
  );
}

/**
 * Create a RUN instruction.
 *
 * @param command - Shell form (string), exec form (array of strings), or a `heredoc()`, `shellWithHeredocs()`, or `chain()` Result
 * @param options - Optional settings (mounts)
 * @returns Result with RunInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * // Shell form
 * const shellResult = run("npm install && npm build");
 *
 * // Exec form
 * const execResult = run(["npm", "install"]);
 *
 * // Heredoc
 * const heredocResult = run(heredoc(["set -e", "npm ci", "npm run build"]));
 *
 * // Cache mount: the npm download cache survives between builds
 * const cached = run("npm ci", { mounts: [{ type: "cache", target: "/root/.npm" }] });
 * ```
 */
export function run(
  command:
    | string
    | ReadonlyArray<string>
    | Result<Heredoc, Array<ValidationError>>
    | Result<ShellWithHeredocs, Array<ValidationError>>
    | Result<Chain, Array<ValidationError>>,
  options?: RunOptions,
): Result<RunInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([validateRunCommand(command), validateMounts(options?.mounts)])
    .mapErr((errors) => errors.flat())
    .map(([validatedCommand, mounts]) => ({
      type: "RUN" as const,
      command: validatedCommand,
      mounts,
    }));
}

/**
 * Validate one chain step: a single line of shell that the chain can join safely.
 * `#` at the start of a word would make the shell treat this and every later step as a
 * comment and skip them without an error. A trailing `<<` would make BuildKit read the
 * start of the next step as a heredoc delimiter.
 */
function validateChainStep(value: unknown, field: string): Result<string, Array<ValidationError>> {
  return validateShellCommand(value, field).andThen((step) => {
    if (step.includes("\n")) {
      return err([validationError(field, "must be a single line", value)]);
    }
    if (/(^|\s)#/.test(step) || /[;&|()]#/.test(maskQuoted(step))) {
      return err([validationError(field, "must not contain a # comment", value)]);
    }
    if (/(?<!<)<<\s*$/.test(step)) {
      return err([validationError(field, "must not end with a heredoc redirect (`<<`)", value)]);
    }
    return ok(step);
  });
}

/**
 * Create a chain of shell commands for `run()` that stops at the first failing step.
 *
 * Renders as `RUN step1 \` with each later step on its own line as `    && stepN`. Works on
 * every builder, unlike `heredoc()`. Each step must be a complete command on one line, with no
 * `#` comment or heredoc. A step after the first that contains `||`, `;`, or `&` renders as
 * `{ step; }`, which needs a POSIX shell.
 *
 * @param steps - Shell commands, run in order
 * @returns Result with Chain on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * run(chain(["apt-get update", "apt-get install -y curl", "rm -rf /var/lib/apt/lists/*"]));
 * // RUN apt-get update \
 * //     && apt-get install -y curl \
 * //     && rm -rf /var/lib/apt/lists/*
 * ```
 */
export function chain(steps: NonEmptyArray<string>): Result<Chain, Array<ValidationError>> {
  // Defensive: the tuple type stops TypeScript callers, but not JS or casting
  if (!isReadonlyArray(steps) || steps.length === 0) {
    return err([validationError("steps", "must be a non-empty array of strings", steps)]);
  }
  return combineNonEmpty(steps, (step, i) =>
    validateChainStep(step, `steps[${i}]`).andThen((text) =>
      // Only the first step follows RUN.
      i === 0 ? rejectFlag(text, `steps[${i}]`) : ok(text),
    ),
  ).map((validated) => ({ steps: validated }));
}

/**
 * Pick a heredoc delimiter from the script's SHA-256. The same script always gets the same
 * delimiter, so the rendered RUN line, and BuildKit's layer cache key, stay stable.
 */
function heredocDelimiter(lines: NonEmptyArray<string>): string {
  return `EOF_${createHash("sha256").update(lines.join("\n")).digest("hex").slice(0, 8)}`;
}

/**
 * Create a heredoc script for `run()`. Each argument in `lines` is one script line.
 *
 * Renders as `RUN [interpreter ]<<'EOF_xxxxxxxx'`, the lines, then the delimiter. The delimiter
 * is derived from the script, so it never matches a script line, and quoted, so the script
 * reaches the interpreter unchanged: no `$VAR` expansion or `\` handling. Heredocs need BuildKit's
 * Dockerfile frontend 1.4 or later.
 *
 * @param lines - Script lines; may be empty but must not contain line breaks
 * @param options - Optional settings (interpreter, such as "python3")
 * @returns Result with Heredoc on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * run(heredoc(["import sys", "print(sys.version)"], { interpreter: "python3" })).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function heredoc(
  lines: NonEmptyArray<string>,
  options?: HeredocOptions,
): Result<Heredoc, Array<ValidationError>> {
  // Defensive: the tuple type stops TypeScript callers, but not JS or casting
  const validatedLines =
    isReadonlyArray(lines) && lines.length > 0
      ? combineNonEmpty(lines, (line, i) => validateLine(line, `lines[${i}]`))
      : err([validationError("lines", "must be a non-empty array of strings", lines)]);

  return Result.combineWithAllErrors([
    validatedLines,
    validateOptional(options?.interpreter, validateNonEmptyString, "interpreter").andThen(
      (interpreter) => rejectFlag(interpreter ?? "", "interpreter").map(() => interpreter),
    ),
  ])
    .mapErr((errors) => errors.flat())
    .andThen(([script, interpreter]) => {
      const delimiter = heredocDelimiter(script);
      // An unmatched quote or another heredoc in the interpreter changes what BuildKit reads.
      const starts = findHeredocs(`${interpreter ?? ""} <<'${delimiter}'`);
      if (starts.length !== 1 || starts[0]?.name !== delimiter) {
        return err([
          validationError(
            "interpreter",
            "must not contain a heredoc or an unmatched quote",
            interpreter,
          ),
        ]);
      }
      return script.includes(delimiter)
        ? err([validationError("lines", `must not contain the line ${delimiter}`, lines)])
        : ok({ lines: script, interpreter, delimiter });
    });
}

/**
 * Create a command for `run()` that starts one or more heredocs. Use it when `heredoc()` can't
 * express the command:
 *
 * - A pipe or redirect follows the heredoc.
 * - The command starts several heredocs.
 * - The shell expands variables in a body.
 *
 * The command renders as written. Quote a heredoc's name to keep the shell from expanding `$VAR`
 * in its body. Write `<<-` to strip the body's leading tabs.
 *
 * @param command - One line of shell that starts a heredoc, such as `cat <<EOF > /etc/motd`
 * @param bodies - The lines of each heredoc, in the order `command` starts them
 * @returns Result with ShellWithHeredocs on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * run(shellWithHeredocs("cat <<A > /a && cat <<'B' > /b", [["home is $HOME"], ["$5"]]));
 * ```
 */
export function shellWithHeredocs(
  command: string,
  bodies: NonEmptyArray<ReadonlyArray<string>>,
): Result<ShellWithHeredocs, Array<ValidationError>> {
  // Defensive: the types stop TypeScript callers, but not JS or casting
  if (!isReadonlyArray(bodies) || bodies.length === 0 || !bodies.every(isReadonlyArray)) {
    return err([
      validationError("bodies", "must be a non-empty array of arrays of strings", bodies),
    ]);
  }

  return validateNonEmptyString(command, "command")
    .andThen((text) => rejectFlag(text, "command"))
    .andThen((text) => {
      const starts = findHeredocs(text);
      if (starts.length !== bodies.length) {
        return err([
          validationError(
            "bodies",
            `must have one body for each heredoc in the command, which has ${starts.length}`,
            bodies,
          ),
        ]);
      }
      return combineNonEmpty(bodies, (lines, i) => {
        const { name = "", chomp = false } = starts[i] ?? {};
        return validateHeredocLines(lines, name, chomp, `bodies[${i}]`).map((validated) => ({
          delimiter: name,
          lines: validated,
        }));
      }).map((heredocs) => ({ command: text, heredocs }));
    });
}

/** Validate a heredoc's lines, and reject one that would end the heredoc early. */
function validateHeredocLines(
  lines: ReadonlyArray<string>,
  delimiter: string,
  chomp: boolean,
  field: string,
): Result<ReadonlyArray<string>, Array<ValidationError>> {
  return Result.combineWithAllErrors(
    lines.map((line, i) =>
      validateLine(line, `${field}[${i}]`).andThen((text) =>
        (chomp ? stripTabs(text) : text) === delimiter
          ? err([
              validationError(
                `${field}[${i}]`,
                `must not be ${delimiter}, which ends the heredoc`,
                line,
              ),
            ])
          : ok(text),
      ),
    ),
  ).mapErr((errors) => errors.flat());
}

/** Matches a leading `-`, or a character that would end or change a heredoc's name. */
const FILE_NAME_UNSAFE = /[\s'"\\$<]|^-/;

/**
 * Create a `copy()` or `add()` source whose content is in the Dockerfile.
 *
 * Renders as a heredoc. BuildKit uses `name` as the file name when the destination is a
 * directory. BuildKit copies the content exactly as given. To expand `$VAR` and `${VAR}` in the
 * content, pass `{ expand: true }`.
 *
 * @param name - File name; no whitespace, quotes, `\\`, `$`, `<`, or leading `-`
 * @param lines - Lines of the file; an empty array makes an empty file
 * @param options - Optional settings (expand)
 * @returns Result with InlineFile on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * copy(inlineFile("app.conf", ["port=80"]), "/etc/");
 * // COPY <<'app.conf' /etc/
 * // port=80
 * // app.conf
 * ```
 */
export function inlineFile(
  name: string,
  lines: ReadonlyArray<string>,
  options?: ValueOptions,
): Result<InlineFile, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateNonEmptyString(name, "name").andThen((text) =>
      FILE_NAME_UNSAFE.test(text)
        ? err([
            validationError(
              "name",
              "must not contain whitespace, quotes, \\, $, or <, or start with -",
              name,
            ),
          ])
        : ok(text),
    ),
    isReadonlyArray(lines)
      ? validateHeredocLines(lines, name, false, "lines")
      : err([validationError("lines", "must be an array of strings", lines)]),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedName, validatedLines]) => ({
      name: validatedName,
      lines: validatedLines,
      expand: options?.expand === true,
    }));
}

/**
 * Create a COPY instruction.
 *
 * @param src - Source path(s) in build context, or `inlineFile()` Results (one or an array)
 * @param dest - Destination path in container
 * @param options - Optional settings (from, chown, chmod)
 * @returns Result with CopyInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * copy("package*.json", "/app", { chown: "node:node" }).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function copy(
  src: Source | ReadonlyArray<Source>,
  dest: string,
  options?: CopyOptions,
): Result<CopyInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateSourcesAndDest(src, dest, [options?.from, options?.chown, options?.chmod]),
    validateOptional(options?.from, validateFlagValue, "from"),
    validateOptional(options?.chown, validateFlagValue, "chown"),
    validateOptional(options?.chmod, validateFlagValue, "chmod"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([sources, fromValue, chownValue, chmodValue]) => ({
      type: "COPY" as const,
      ...sources,
      from: fromValue,
      chown: chownValue,
      chmod: chmodValue,
    }));
}

/**
 * Create an ADD instruction.
 *
 * @param src - Source path(s) in build context, or `inlineFile()` Results (one or an array)
 * @param dest - Destination path in container
 * @param options - Optional settings (chown, chmod)
 * @returns Result with AddInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * add("archive.tar.gz", "/app", { chown: "node:node" }).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function add(
  src: Source | ReadonlyArray<Source>,
  dest: string,
  options?: AddOptions,
): Result<AddInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateSourcesAndDest(src, dest, [options?.chown, options?.chmod]),
    validateOptional(options?.chown, validateFlagValue, "chown"),
    validateOptional(options?.chmod, validateFlagValue, "chmod"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([sources, chownValue, chmodValue]) => ({
      type: "ADD" as const,
      ...sources,
      chown: chownValue,
      chmod: chmodValue,
    }));
}

/**
 * Create a WORKDIR instruction.
 *
 * @param path - Working directory path in container
 * @returns Result with WorkdirInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * workdir("/app").match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function workdir(path: string): Result<WorkdirInstruction, Array<ValidationError>> {
  return validateDockerPath(path, "path")
    .andThen((validatedPath) => rejectFlag(validatedPath, "path"))
    .map((validatedPath) => ({
      type: "WORKDIR" as const,
      path: validatedPath,
    }));
}

/**
 * A character an ENV, LABEL, or ARG key can't contain: whitespace or `=` would split the
 * key, and BuildKit processes quotes, `\\`, and `$`.
 */
export const KEY_UNSAFE_CHARACTER = /[\s="'\\$]/;

/**
 * Validate an ENV, LABEL, or ARG key. Whitespace or `=` would split it into a different
 * key and value; quotes, `\\`, and `$` would be processed by BuildKit. A key that starts
 * with `--` would be read as a flag, and BuildKit would drop the pair.
 */
function validateKey(value: unknown, field: string): Result<string, Array<ValidationError>> {
  return validateNonEmptyString(value, field).andThen((str) => {
    if (KEY_UNSAFE_CHARACTER.test(str)) {
      return err([
        validationError(field, "must not contain whitespace, =, quotes, \\, or $", value),
      ]);
    }
    return rejectFlag(str, field);
  });
}

/**
 * Validate a value that renders in double quotes. Only line breaks are rejected: quoting
 * escapes everything else.
 */
function validateQuotedValue(
  value: unknown,
  options: ValueOptions | undefined,
  field: string,
): Result<QuotedValue, Array<ValidationError>> {
  return validateLine(value, field).map((text) => ({ text, expand: options?.expand === true }));
}

/**
 * Create an ENV instruction.
 *
 * The value renders in double quotes and BuildKit stores it exactly as given. Pass
 * `{ expand: true }` to let BuildKit expand `$VAR` and `${VAR}` in it instead.
 *
 * @param key - Environment variable name; no whitespace, `=`, quotes, `\\`, or `$`
 * @param value - Environment variable value; may be empty, must not contain line breaks
 * @param options - Optional settings (expand)
 * @returns Result with EnvInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * env("DB_PASS", "hunter$2go"); // ENV DB_PASS="hunter\\$2go", stored as hunter$2go
 * env("NODE_ENV", "${APP_ENV}", { expand: true }); // reads the APP_ENV build arg
 * ```
 */
export function env(
  key: string,
  value: string,
  options?: ValueOptions,
): Result<EnvInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateKey(key, "key"),
    validateQuotedValue(value, options, "value"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedKey, validatedValue]) => ({
      type: "ENV" as const,
      key: validatedKey,
      value: validatedValue,
    }));
}

/**
 * Create an EXPOSE instruction.
 *
 * @param port - Single port number (0-65535) or port range {start, end}
 * @param options - Optional settings (protocol)
 * @returns Result with ExposeInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * // Single port
 * const singleResult = expose(3000);
 *
 * // Port range
 * const rangeResult = expose({ start: 8000, end: 8100 }, { protocol: "udp" });
 * ```
 */
export function expose(
  port: number | { readonly start: number; readonly end: number },
  options?: ExposeOptions,
): Result<ExposeInstruction, Array<ValidationError>> {
  // Single port
  if (typeof port === "number") {
    return validatePort(port, "port").map((validatedPort) => ({
      type: "EXPOSE" as const,
      ports: validatedPort,
      protocol: options?.protocol ?? null,
    }));
  }

  // Defensive: handle type bypass (null, primitives)
  if (port === null || typeof port !== "object") {
    return err([validationError("port", "must be a number or port range object", port)]);
  }

  // Port range - validatePortRange handles structure validation
  return validatePortRange(port, "port").map((range) => ({
    type: "EXPOSE" as const,
    ports: range,
    protocol: options?.protocol ?? null,
  }));
}

/**
 * Create a CMD instruction.
 *
 * @param command - Shell form (string) or exec form (array of strings)
 * @returns Result with CmdInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * // Shell form
 * cmd("npm start").match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 *
 * // Exec form
 * cmd(["npm", "start"]).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function cmd(
  command: string | ReadonlyArray<string>,
): Result<CmdInstruction, Array<ValidationError>> {
  if (typeof command === "string") {
    return validateLeadingShellCommand(command, "command").map(() => ({
      type: "CMD" as const,
      command,
    }));
  }

  return validateStringArray(command, "command").map((validatedCommand) => ({
    type: "CMD" as const,
    command: validatedCommand,
  }));
}

/**
 * Create an ENTRYPOINT instruction.
 *
 * @param command - Shell form (string) or exec form (array of strings)
 * @returns Result with EntrypointInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * // Shell form
 * entrypoint("/entrypoint.sh").match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 *
 * // Exec form
 * entrypoint(["node", "server.js"]).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function entrypoint(
  command: string | ReadonlyArray<string>,
): Result<EntrypointInstruction, Array<ValidationError>> {
  if (typeof command === "string") {
    return validateLeadingShellCommand(command, "command").map(() => ({
      type: "ENTRYPOINT" as const,
      command,
    }));
  }

  return validateStringArray(command, "command").map((validatedCommand) => ({
    type: "ENTRYPOINT" as const,
    command: validatedCommand,
  }));
}

/**
 * Create an ARG instruction.
 *
 * A default value renders in double quotes and is used exactly as given, unless
 * `expand: true` lets BuildKit expand `$VAR` in it.
 *
 * @param name - Build argument name; no whitespace, `=`, quotes, `\\`, or `$`
 * @param options - Optional settings (defaultValue, expand)
 * @returns Result with ArgInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * arg("NODE_VERSION", { defaultValue: "18" }).match(
 *   (instruction) => console.log(instruction), // renders as `ARG NODE_VERSION="18"`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function arg(
  name: string,
  options?: ArgOptions,
): Result<ArgInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateKey(name, "name"),
    options?.defaultValue === undefined
      ? ok(null)
      : validateQuotedValue(options.defaultValue, options, "defaultValue"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedName, defaultValue]) => ({
      type: "ARG" as const,
      name: validatedName,
      defaultValue,
    }));
}

/**
 * Create a LABEL instruction.
 *
 * The value renders in double quotes and is stored exactly as given, unless
 * `{ expand: true }` lets BuildKit expand `$VAR` in it.
 *
 * @param key - Label key; no whitespace, `=`, quotes, `\\`, or `$`
 * @param value - Label value; may be empty, must not contain line breaks
 * @param options - Optional settings (expand)
 * @returns Result with LabelInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * label("org.opencontainers.image.version", "${VERSION}", { expand: true }).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function label(
  key: string,
  value: string,
  options?: ValueOptions,
): Result<LabelInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateKey(key, "key"),
    validateQuotedValue(value, options, "value"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedKey, validatedValue]) => ({
      type: "LABEL" as const,
      key: validatedKey,
      value: validatedValue,
    }));
}

/**
 * Validate one side of USER's `user[:group]`: a non-empty string with no whitespace, and no ":"
 * outside a variable such as `${NAME:-app}`. Whitespace, or a ":" anywhere else, would change
 * which part of the rendered line is the user and which is the group.
 */
function validateUserPart(value: unknown, field: string): Result<string, Array<ValidationError>> {
  return validateNonEmptyString(value, field).andThen((str) =>
    /\s/.test(str) || blankVariables(str).includes(":")
      ? err([
          validationError(
            field,
            "must not contain whitespace, and can contain ':' only inside a variable like ${NAME:-app}",
            value,
          ),
        ])
      : ok(str),
  );
}

/**
 * Create a USER instruction.
 *
 * @param user - User name or UID (may be a `${VAR}` reference)
 * @param group - Optional group name or GID
 * @returns Result with UserInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * user("app", "app").match(
 *   (instruction) => console.log(instruction), // renders as `USER app:app`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function user(
  user: string,
  group?: string,
): Result<UserInstruction, Array<ValidationError>> {
  return Result.combineWithAllErrors([
    validateUserPart(user, "user").andThen((name) => rejectFlag(name, "user")),
    group === undefined ? ok(null) : validateUserPart(group, "group"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([validatedUser, validatedGroup]) => ({
      type: "USER" as const,
      user: validatedUser,
      group: validatedGroup,
    }));
}

/**
 * Matches a signal name from `SignalMap` in github.com/moby/sys/signal, in any case and with or
 * without `SIG`, or a number from 1 to 64. BuildKit also accepts larger numbers, but 64 is the
 * highest signal number on Linux.
 */
const SIGNAL =
  /^(?:(?:SIG)?(?:ABRT|ALRM|BUS|CHLD|CLD|CONT|FPE|HUP|ILL|INT|IO|IOT|KILL|PIPE|POLL|PROF|PWR|QUIT|SEGV|STKFLT|STOP|SYS|TERM|TRAP|TSTP|TTIN|TTOU|URG|USR1|USR2|VTALRM|WINCH|XCPU|XFSZ|RTMIN(?:\+(?:[1-9]|1[0-5]))?|RTMAX(?:-(?:[1-9]|1[0-4]))?)|[1-9]|[1-5]\d|6[0-4])$/i;

/**
 * Create a STOPSIGNAL instruction.
 *
 * @param signal - A signal name (in any case, with or without `SIG`), a number from 1 to 64, or
 *   text with a variable. When the text has a variable, the name isn't checked, because the
 *   variable's value is unknown until the build.
 * @returns Result with StopsignalInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * stopsignal("SIGQUIT").match(
 *   (instruction) => console.log(instruction), // renders as `STOPSIGNAL SIGQUIT`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function stopsignal(signal: string): Result<StopsignalInstruction, Array<ValidationError>> {
  return validateNonEmptyString(signal, "signal")
    .andThen((str) => rejectFlag(str, "signal"))
    .andThen((str) => {
      if (str.includes("$")) {
        return /[\s"'\\]/.test(str)
          ? err([
              validationError(
                "signal",
                "a signal with a variable can't contain whitespace, quotes, or a backslash",
                signal,
              ),
            ])
          : ok(str);
      }
      return SIGNAL.test(str)
        ? ok(str)
        : err([
            validationError(
              "signal",
              "must be a Linux signal name such as SIGTERM, or a number from 1 to 64",
              signal,
            ),
          ]);
    })
    .map((validated) => ({ type: "STOPSIGNAL" as const, signal: validated }));
}

/**
 * Create a VOLUME instruction.
 *
 * @param paths - Mount point path or array of paths
 * @returns Result with VolumeInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * volume(["/data", "/logs"]).match(
 *   (instruction) => console.log(instruction), // renders as `VOLUME ["/data", "/logs"]`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function volume(
  paths: string | ReadonlyArray<string>,
): Result<VolumeInstruction, Array<ValidationError>> {
  return validateDockerPathArray(paths, "paths").map((validatedPaths) => ({
    type: "VOLUME" as const,
    paths: validatedPaths,
  }));
}

/**
 * Create a SHELL instruction.
 *
 * @param command - Shell executable followed by its arguments (exec form only)
 * @returns Result with ShellInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * shell(["/bin/bash", "-c"]).match(
 *   (instruction) => console.log(instruction), // renders as `SHELL ["/bin/bash", "-c"]`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function shell(
  command: ReadonlyArray<string>,
): Result<ShellInstruction, Array<ValidationError>> {
  return validateStringArray(command, "command").map((validatedCommand) => ({
    type: "SHELL" as const,
    command: validatedCommand,
  }));
}

/**
 * Validate a Temporal.Duration and convert it to Go syntax (e.g. "1m30s").
 * stringifyDuration throws RangeError for calendar units or values outside int64 nanoseconds.
 */
function validateDuration(
  value: unknown,
  field: string = "duration",
): Result<string, Array<ValidationError>> {
  if (!(value instanceof Temporal.Duration)) {
    return err([validationError(field, "must be a Temporal.Duration", value)]);
  }
  if (value.sign < 0) {
    return err([validationError(field, "must not be negative", value)]);
  }

  try {
    return ok(stringifyDuration(value));
  } catch (error) {
    if (error instanceof RangeError) {
      return err([validationError(field, error.message, value)]);
    }
    throw error;
  }
}

function validateRetries(
  value: unknown,
  field: string = "retries",
): Result<number, Array<ValidationError>> {
  return typeof value === "number" && Number.isInteger(value) && value >= 1
    ? ok(value)
    : err([validationError(field, "must be a positive integer", value)]);
}

/**
 * Create a HEALTHCHECK instruction that runs a command.
 *
 * @param command - Shell form (string) or exec form (array of strings)
 * @param options - Optional settings (interval, timeout, startPeriod, startInterval, retries)
 * @returns Result with HealthcheckInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * healthcheck(["curl", "-f", "http://localhost/"], {
 *   interval: Temporal.Duration.from({ seconds: 30 }),
 *   retries: 3,
 * }).match(
 *   (instruction) => console.log(instruction),
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function healthcheck(
  command: string | ReadonlyArray<string>,
  options?: HealthcheckOptions,
): Result<HealthcheckInstruction, Array<ValidationError>> {
  const validatedCommand =
    typeof command === "string"
      ? validateShellCommand(command, "command")
      : validateStringArray(command, "command");

  return Result.combineWithAllErrors([
    validatedCommand,
    validateOptional(options?.interval, validateDuration, "interval"),
    validateOptional(options?.timeout, validateDuration, "timeout"),
    validateOptional(options?.startPeriod, validateDuration, "startPeriod"),
    validateOptional(options?.startInterval, validateDuration, "startInterval"),
    validateOptional(options?.retries, validateRetries, "retries"),
  ])
    .mapErr((errors) => errors.flat())
    .map(([cmdValue, interval, timeout, startPeriod, startInterval, retries]) => ({
      type: "HEALTHCHECK" as const,
      check: "CMD" as const,
      command: cmdValue,
      interval,
      timeout,
      startPeriod,
      startInterval,
      retries,
    }));
}

/**
 * Create a `HEALTHCHECK NONE` instruction, which disables any healthcheck inherited from the base image.
 */
export function healthcheckNone(): Result<HealthcheckInstruction, Array<ValidationError>> {
  return ok({ type: "HEALTHCHECK" as const, check: "NONE" as const });
}

/**
 * Validate one comment line. A line break would end the comment and start an instruction.
 * A trailing `\` is fine: BuildKit drops comment lines before it joins continuations.
 * `escape=` is rejected because, as a parser directive, it changes the escape character
 * that every line-continuation check depends on.
 */
function validateCommentLine(
  value: unknown,
  field: string,
): Result<string, Array<ValidationError>> {
  return validateLine(value, field).andThen((line) =>
    /^\s*escape\s*=/i.test(line)
      ? err([validationError(field, "must not be an escape= parser directive", value)])
      : ok(line),
  );
}

/**
 * Create a full-line comment. Each argument is one line.
 *
 * Lines may be empty (rendered as a bare `#`), but must not contain line breaks. A comment
 * at the very top of a Dockerfile in `key=value` form, such as `syntax=docker/dockerfile:1`,
 * is read by BuildKit as a parser directive. `escape=` is rejected: the line-break checks
 * assume the default `\` escape character.
 *
 * @param line - First comment line
 * @param more - Further comment lines
 * @returns Result with CommentInstruction on success, ValidationError[] on failure
 *
 * @example
 * ```typescript
 * comment("Install dependencies", "", "Uses the lockfile only.").match(
 *   (instruction) => console.log(instruction), // renders three lines: `# Install…`, `#`, `# Uses…`
 *   (errors) => console.error(errors),
 * );
 * ```
 */
export function comment(
  line: string,
  ...more: ReadonlyArray<string>
): Result<CommentInstruction, Array<ValidationError>> {
  return combineNonEmpty([line, ...more], (text, i) =>
    validateCommentLine(text, `lines[${i}]`),
  ).map((lines) => ({ type: "COMMENT" as const, lines }));
}

type EntryResults = NonEmptyArray<Result<Instruction | Group, Array<ValidationError>>>;
type StageResults = NonEmptyArray<Result<Stage, Array<ValidationError>>>;

/**
 * Type guard to check if array contains instruction Results.
 */
function isInstructionArray(arr: EntryResults | StageResults): arr is EntryResults {
  // Find any Ok result to determine if it's an instruction or stage
  for (const item of arr) {
    const isInstruction = item.match(
      (value) => "type" in value,
      () => null,
    );
    if (isInstruction !== null) {
      return isInstruction;
    }
  }
  // All are Err - default to instruction (doesn't matter, will return Err anyway)
  return true;
}

/**
 * Create a Containerfile definition supporting single-stage and multi-stage builds.
 *
 * @param items - One or more instruction or group Results (single-stage), or one or more
 *   stage Results (multi-stage)
 * @returns Result with Containerfile on success, all ValidationErrors on failure
 *
 * @example
 * ```typescript
 * // Single-stage
 * const cf1 = containerfile([
 *   from("node:18"),
 *   workdir("/app"),
 *   copy(["package.json", "package-lock.json"], "/app"),
 *   run("npm install"),
 * ]);
 *
 * // Multi-stage (note: FROM must have { as: "name" } for --from references to work)
 * const cf2 = containerfile([
 *   stage("builder", [from("node:18", { as: "builder" }), run("npm install")]),
 *   stage("runtime", [from("node:18-alpine"), copy("./dist", "/app", { from: "builder" })]),
 * ]);
 *
 * // A computed array must be narrowed to NonEmptyArray first
 * const steps = commands.map((c) => run(c));
 * if (steps.length > 0) {
 *   containerfile([from("node:18"), ...steps]);
 * }
 * ```
 */
export function containerfile(items: EntryResults): Result<Containerfile, Array<ValidationError>>;
export function containerfile(items: StageResults): Result<Containerfile, Array<ValidationError>>;
export function containerfile(
  items: EntryResults | StageResults,
): Result<Containerfile, Array<ValidationError>> {
  // Defensive: the tuple type stops TypeScript callers, but not JS or casting
  if (!isReadonlyArray(items)) {
    return err([
      validationError("items", "must be an array of instruction or stage Results", items),
    ]);
  }

  if (items.length === 0) {
    return err([
      validationError("items", "containerfile must have at least one instruction or stage", items),
    ]);
  }

  if (isInstructionArray(items)) {
    return combineNonEmpty(items, (item, i) =>
      item.mapErr((errors) => prefixErrors(`instructions[${i}]`, errors)),
    ).map((instructions) => ({ instructions }));
  }

  return combineNonEmpty(items, (item, i) =>
    item.mapErr((errors) => prefixErrors(`stages[${i}]`, errors)),
  ).map((stages) => ({ stages }));
}
