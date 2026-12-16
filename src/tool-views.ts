// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import { TOOL_UI } from "./tool-schemas.js";

// The command tools render as terminal cards; every other tool gets a generic
// card with its UI title. Views are recomputed on each delivery and never
// persisted (see the harness tool-presentation contract).
export function toolCallView(name: string, args: any): unknown {
  if (name === "container_bash" || name === "container_exec") {
    const command = name === "container_bash"
      ? String(args?.command ?? "")
      : Array.isArray(args?.argv)
      ? args.argv.map((item: unknown) => String(item)).join(" ")
      : "";
    return {
      card: "terminal",
      title: command,
      ...(typeof args?.description === "string" && args.description !== ""
        ? { description: args.description }
        : {}),
    };
  }
  const ui = TOOL_UI[name];
  if (ui === undefined) return undefined;
  return { card: "generic", title: ui.title, kind: ui.kind };
}

function stripCommandMarkers(text: string): string {
  const lines = text.split("\n");
  while (
    lines.length > 0 &&
    /^\[(?:exit code: \d+|killed by signal: .*)\]$/.test(
      lines[lines.length - 1],
    )
  ) {
    lines.pop();
  }
  return lines.join("\n");
}

export function toolResultView(
  name: string,
  _args: any,
  result: any,
): unknown {
  if (result?.isError) return undefined;
  if (name !== "container_bash" && name !== "container_exec") return undefined;
  const text = (result?.content ?? [])
    .filter((block: any) => block?.type === "text")
    .map((block: any) => block.text)
    .join("");
  const meta = result?.meta;
  if (
    typeof meta === "object" && meta !== null &&
    typeof meta.exitCode === "number" &&
    (meta.signal === null || typeof meta.signal === "string")
  ) {
    const output = stripCommandMarkers(text);
    return {
      card: "terminal",
      output,
      ...(meta.signal !== null
        ? { signal: meta.signal }
        : { exitCode: meta.exitCode }),
    };
  }
  // Legacy sessions stored the result as a JSON object.
  let data: any;
  try {
    data = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (data === null || typeof data !== "object") return undefined;
  const output = [data.stdout, data.stderr]
    .filter((value: unknown) => typeof value === "string" && value !== "")
    .join("");
  return {
    card: "terminal",
    output,
    ...(data.signal
      ? { signal: String(data.signal) }
      : { exitCode: Number(data.exitCode ?? 0) }),
  };
}
