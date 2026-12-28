// pattern: Functional Core

import {
  add,
  containerfile,
  copy,
  from,
  heredoc,
  inlineFile,
  run,
  shellWithHeredocs,
} from "../../../src/index.js";

/**
 * A script, a command with several heredocs, and three inline files: one literal, one expanded,
 * and one empty.
 */
const result = containerfile([
  from("alpine:3"),
  run(heredoc(["set -e", "apk add nginx"])),
  run(shellWithHeredocs("cat <<A > /a && cat <<-'B' | sh", [["home is $HOME"], ["\techo '$5'"]])),
  copy([inlineFile("app.conf", ["price=$5", ""]), "extra.conf"], "/etc/app/"),
  copy(inlineFile("version", ["${VERSION}"], { expand: true }), "/etc/version", { chmod: "644" }),
  add(inlineFile("empty", []), "/etc/empty"),
]);

if (result.isErr()) {
  throw new Error(`Fixture generation failed: ${JSON.stringify(result.error)}`);
}

export const fixture = result.value;
