// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import type { ContainerPluginKey } from "./locales.js";

// The data half of the rows this package owns for its own tools: the localized
// title a call shows and the arguments that summarize it. It is deliberately
// React-free, because the coverage test imports it while the browser bundle
// cannot be loaded in Node (its UI primitives are browser-only). The icons live
// in tool-views.tsx, typed against these keys.

export interface ToolPresentation {
  readonly titleKey: ContainerPluginKey;
  readonly summaryKeys: readonly string[];
  /**
   * The fence language when the tool's result is source text to show verbatim
   * (a template YAML document), rather than a status or a JSON payload. The row
   * renders it as a code block — real line breaks, selectable, with a copy
   * control — instead of the raw quoted result string.
   */
  readonly resultFence?: string;
}

export const TOOL_PRESENTATION = {
  container_bash: {
    titleKey: "toolTitle_container_bash",
    summaryKeys: ["description", "command"],
  },
  container_exec: {
    titleKey: "toolTitle_container_exec",
    summaryKeys: ["description", "argv"],
  },
  container_read: {
    titleKey: "toolTitle_container_read",
    summaryKeys: ["file_path"],
  },
  container_write: {
    titleKey: "toolTitle_container_write",
    summaryKeys: ["file_path"],
  },
  container_edit: {
    titleKey: "toolTitle_container_edit",
    summaryKeys: ["file_path"],
  },
  container_glob: {
    titleKey: "toolTitle_container_glob",
    summaryKeys: ["pattern"],
  },
  container_grep: {
    titleKey: "toolTitle_container_grep",
    summaryKeys: ["pattern"],
  },
  container_list: {
    titleKey: "toolTitle_container_list",
    summaryKeys: [],
  },
  container_template_load: {
    titleKey: "toolTitle_container_template_load",
    summaryKeys: ["template", "container"],
  },
  container_template_export: {
    titleKey: "toolTitle_container_template_export",
    summaryKeys: ["container"],
    resultFence: "yaml",
  },
  container_template_save: {
    titleKey: "toolTitle_container_template_save",
    summaryKeys: ["name"],
  },
  container_start: {
    titleKey: "toolTitle_container_start",
    summaryKeys: ["container", "image"],
  },
  container_recreate: {
    titleKey: "toolTitle_container_recreate",
    summaryKeys: ["container", "image"],
  },
  container_remove: {
    titleKey: "toolTitle_container_remove",
    summaryKeys: ["container"],
  },
  container_mount_list: {
    titleKey: "toolTitle_container_mount_list",
    summaryKeys: ["container"],
  },
  container_mount_add: {
    titleKey: "toolTitle_container_mount_add",
    summaryKeys: ["container", "kind"],
  },
  container_mount_remove: {
    titleKey: "toolTitle_container_mount_remove",
    summaryKeys: ["container"],
  },
  container_mount_update: {
    titleKey: "toolTitle_container_mount_update",
    summaryKeys: ["container", "mode"],
  },
  container_publish_port: {
    titleKey: "toolTitle_container_publish_port",
    summaryKeys: ["port", "container"],
  },
  container_unpublish_port: {
    titleKey: "toolTitle_container_unpublish_port",
    summaryKeys: ["port", "container"],
  },
  container_path_set: {
    titleKey: "toolTitle_container_path_set",
    summaryKeys: ["container"],
  },
  container_path_add: {
    titleKey: "toolTitle_container_path_add",
    summaryKeys: ["container", "path"],
  },
  container_path_remove: {
    titleKey: "toolTitle_container_path_remove",
    summaryKeys: ["container", "path"],
  },
  container_secret_add: {
    titleKey: "toolTitle_container_secret_add",
    summaryKeys: ["container", "env"],
  },
  container_secret_remove: {
    titleKey: "toolTitle_container_secret_remove",
    summaryKeys: ["container", "env"],
  },
  image_list: {
    titleKey: "toolTitle_image_list",
    summaryKeys: [],
  },
  image_get: {
    titleKey: "toolTitle_image_get",
    summaryKeys: ["imageId"],
  },
  image_build: {
    titleKey: "toolTitle_image_build",
    summaryKeys: ["imageId", "parent"],
  },
  image_rebuild: {
    titleKey: "toolTitle_image_rebuild",
    summaryKeys: ["imageId"],
  },
  image_rebuild_all: {
    titleKey: "toolTitle_image_rebuild_all",
    summaryKeys: [],
  },
  image_remove: {
    titleKey: "toolTitle_image_remove",
    summaryKeys: ["imageId"],
  },
  volume_list: {
    titleKey: "toolTitle_volume_list",
    summaryKeys: [],
  },
  volume_create: {
    titleKey: "toolTitle_volume_create",
    summaryKeys: ["name"],
  },
  volume_remove: {
    titleKey: "toolTitle_volume_remove",
    summaryKeys: ["name"],
  },
  secret_list: {
    titleKey: "toolTitle_secret_list",
    summaryKeys: [],
  },
  secret_create: {
    titleKey: "toolTitle_secret_create",
    summaryKeys: ["name"],
  },
  secret_remove: {
    titleKey: "toolTitle_secret_remove",
    summaryKeys: ["name"],
  },
  daemon_start: {
    titleKey: "toolTitle_daemon_start",
    summaryKeys: ["name"],
  },
  daemon_list: {
    titleKey: "toolTitle_daemon_list",
    summaryKeys: ["container"],
  },
  daemon_logs: {
    titleKey: "toolTitle_daemon_logs",
    summaryKeys: ["name"],
  },
  daemon_restart: {
    titleKey: "toolTitle_daemon_restart",
    summaryKeys: ["name"],
  },
  daemon_stop: {
    titleKey: "toolTitle_daemon_stop",
    summaryKeys: ["name"],
  },
} as const satisfies Record<string, ToolPresentation>;

/** The wire tool names this package owns a row for. */
export const TOOL_VIEW_KEYS: readonly string[] = Object.keys(TOOL_PRESENTATION);

/** The presentation of one tool, or undefined when this package has no row. */
export function toolPresentation(name: string): ToolPresentation | undefined {
  return (TOOL_PRESENTATION as Record<string, ToolPresentation>)[name];
}

/** The structured read result metadata the server persists on tool/result. */
export interface ReadResultMeta {
  readonly path: string;
  readonly offset: number;
  readonly lines: readonly { readonly number: number; readonly text: string }[];
  readonly totalLines: number;
  readonly lang?: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate the persisted read metadata; null lets the row fall back. */
export function readResultMeta(meta: unknown): ReadResultMeta | null {
  if (!isRecord(meta)) return null;
  if (typeof meta.path !== "string" || meta.path === "") return null;
  if (
    typeof meta.offset !== "number" || !Number.isInteger(meta.offset) ||
    meta.offset < 1
  ) return null;
  if (
    typeof meta.totalLines !== "number" || !Number.isInteger(meta.totalLines) ||
    meta.totalLines < 0
  ) return null;
  if (!Array.isArray(meta.lines)) return null;
  const lines: { number: number; text: string }[] = [];
  for (const line of meta.lines) {
    if (
      !isRecord(line) || typeof line.number !== "number" ||
      !Number.isInteger(line.number) || line.number < 1 ||
      typeof line.text !== "string"
    ) return null;
    lines.push({ number: line.number, text: line.text });
  }
  if (
    meta.lang !== undefined &&
    (typeof meta.lang !== "string" || meta.lang === "")
  ) return null;
  return {
    path: meta.path,
    offset: meta.offset,
    lines,
    totalLines: meta.totalLines,
    ...(meta.lang === undefined ? {} : { lang: meta.lang }),
  };
}

/**
 * Decode a legacy JSON-scalar result (the old `JSON.stringify` envelope) for
 * display; plain text, including the new model-facing output, stays unchanged.
 */
export function decodeLegacyScalar(text: string): string {
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "string") return value;
  } catch {
    // Not JSON: already plain text.
  }
  return text;
}

export interface DiffViewMeta {
  readonly path?: string;
  readonly operation?: string;
  readonly diffs: readonly {
    readonly path: string;
    readonly oldText: string | null;
    readonly newText: string;
  }[];
}

/** Validate persisted write/edit diff metadata; null falls back to text. */
export function diffResultMeta(meta: unknown): DiffViewMeta | null {
  if (!isRecord(meta)) return null;
  if (
    meta.path !== undefined &&
    (typeof meta.path !== "string" || meta.path === "")
  ) return null;
  if (
    meta.operation !== undefined &&
    meta.operation !== "create" && meta.operation !== "update"
  ) return null;
  if (!Array.isArray(meta.diffs)) return null;
  const diffs: { path: string; oldText: string | null; newText: string }[] = [];
  for (const diff of meta.diffs) {
    if (
      !isRecord(diff) || typeof diff.path !== "string" ||
      (diff.oldText !== null && typeof diff.oldText !== "string") ||
      typeof diff.newText !== "string"
    ) return null;
    diffs.push({
      path: diff.path,
      oldText: diff.oldText,
      newText: diff.newText,
    });
  }
  return {
    ...(meta.path === undefined ? {} : { path: meta.path }),
    ...(meta.operation === undefined ? {} : { operation: meta.operation }),
    diffs,
  };
}

export interface DiffHunkView {
  readonly path: string;
  readonly oldText: string | null;
  readonly newText: string;
}

/** The whole-file diff a write call shows before its result replaces it. */
export function intendedWriteDiff(args: unknown): DiffHunkView | null {
  if (!isRecord(args)) return null;
  const path = args.file_path;
  const content = args.content;
  if (
    typeof path !== "string" || path.trim() === "" ||
    typeof content !== "string"
  ) return null;
  return { path, oldText: null, newText: content };
}

/** The intended edit diff a running edit call shows until metadata arrives. */
export function intendedEditDiff(args: unknown): DiffHunkView | null {
  if (!isRecord(args)) return null;
  const path = args.file_path;
  const oldText = args.old_string;
  const newText = args.new_string;
  if (
    typeof path !== "string" || path.trim() === "" ||
    typeof oldText !== "string" || typeof newText !== "string"
  ) return null;
  return { path, oldText: oldText === "" ? null : oldText, newText };
}

/**
 * Derive write/edit diff hunks the way dsh's built-in file mutation rows do:
 * running calls use the intended arguments; settled calls use applied metadata,
 * mapping its absolute path back to the authored path. A successful write with
 * empty or missing metadata falls back to the whole-file argument diff, which
 * is how creates and identical overwrites show a card.
 */
export function diffHunksFor(
  toolName: string,
  args: unknown,
  meta: unknown,
  settled: boolean,
  isError: boolean,
): readonly DiffHunkView[] | null {
  if (toolName !== "container_write" && toolName !== "container_edit") {
    return null;
  }
  const intended = toolName === "container_write"
    ? intendedWriteDiff(args)
    : intendedEditDiff(args);
  if (!settled) return intended === null ? null : [intended];
  if (isError) return null;
  const applied = diffResultMeta(meta);
  if (applied !== null && applied.diffs.length > 0) {
    const authoredPath = intended?.path;
    return applied.diffs.map((diff) => {
      if (
        authoredPath === undefined || applied.path === undefined ||
        diff.path !== applied.path
      ) {
        return diff;
      }
      return {
        path: authoredPath,
        oldText: diff.oldText,
        newText: diff.newText,
      };
    });
  }
  return toolName === "container_write" && intended !== null
    ? [intended]
    : null;
}

/** Display a path relative to the session workspace, then shorten the home. */
export function displayPath(
  path: string,
  cwd?: string,
  home?: string,
): string {
  let display = path;
  if (cwd !== undefined && cwd !== "") {
    const root = cwd.replace(/[/\\]+$/, "");
    if (display.startsWith(`${root}/`) || display.startsWith(`${root}\\`)) {
      display = display.slice(root.length + 1);
    }
  }
  if (
    home !== undefined && home !== "" && !display.includes("\\")
  ) {
    const root = home.replace(/\/+$/, "");
    if (root !== "" && root !== "/") {
      if (display.replace(/\/+$/, "") === root) display = "~";
      else if (display.startsWith(`${root}/`)) {
        display = `~${display.slice(root.length)}`;
      }
    }
  }
  return display;
}

export interface SearchViewMeta {
  readonly shape: "paths" | "matches";
  readonly total: number;
  readonly truncated: boolean;
  readonly paths?: readonly string[];
  readonly files?: readonly {
    readonly path: string;
    readonly matches: readonly {
      readonly lineNumber: number;
      readonly line: string;
    }[];
  }[];
}

export interface CommandResultMeta {
  readonly cwd?: string;
  readonly exitCode: number;
  readonly signal: string | null;
}

/** Validate persisted command metadata; null means a legacy JSON result. */
export function commandResultMeta(meta: unknown): CommandResultMeta | null {
  if (!isRecord(meta)) return null;
  if (
    typeof meta.exitCode !== "number" || !Number.isInteger(meta.exitCode) ||
    (meta.signal !== null && typeof meta.signal !== "string")
  ) return null;
  if (
    meta.cwd !== undefined && (typeof meta.cwd !== "string" || meta.cwd === "")
  ) {
    return null;
  }
  return {
    ...(meta.cwd === undefined ? {} : { cwd: meta.cwd }),
    exitCode: meta.exitCode,
    signal: meta.signal,
  };
}

/** Validate persisted glob/grep metadata; null falls back to text. */
export function searchResultMeta(meta: unknown): SearchViewMeta | null {
  if (!isRecord(meta)) return null;
  if (
    meta.shape !== "paths" && meta.shape !== "matches"
  ) return null;
  if (
    typeof meta.total !== "number" || !Number.isInteger(meta.total) ||
    meta.total < 0
  ) return null;
  if (typeof meta.truncated !== "boolean") return null;
  if (meta.shape === "paths") {
    if (
      !Array.isArray(meta.paths) ||
      !meta.paths.every((path): path is string => typeof path === "string")
    ) return null;
    return {
      shape: "paths",
      paths: [...meta.paths],
      total: meta.total,
      truncated: meta.truncated,
    };
  }
  if (!Array.isArray(meta.files)) return null;
  const files: {
    path: string;
    matches: { lineNumber: number; line: string }[];
  }[] = [];
  for (const file of meta.files) {
    if (!isRecord(file) || typeof file.path !== "string") return null;
    if (!Array.isArray(file.matches)) return null;
    const matches: { lineNumber: number; line: string }[] = [];
    for (const match of file.matches) {
      if (
        !isRecord(match) ||
        typeof match.lineNumber !== "number" ||
        !Number.isInteger(match.lineNumber) || match.lineNumber < 1 ||
        typeof match.line !== "string"
      ) return null;
      matches.push({ lineNumber: match.lineNumber, line: match.line });
    }
    files.push({ path: file.path, matches });
  }
  return {
    shape: "matches",
    files,
    total: meta.total,
    truncated: meta.truncated,
  };
}

/** The source text a fenced result renders, with its fence language. */
export interface ToolResultCode {
  readonly lang: string;
  readonly code: string;
}

/**
 * The code block a tool's result presents as, or null when the tool declares no
 * fenced result. A string-returning tool's model-facing result is the
 * JSON-encoded scalar, so decode that envelope before rendering the source;
 * any other payload stays verbatim.
 */
export function toolResultCode(
  name: string,
  text: string | null,
): ToolResultCode | null {
  const lang = toolPresentation(name)?.resultFence;
  if (lang === undefined || text === null) return null;
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "string") return { lang, code: value };
  } catch {
    // Not JSON: the result is already the source text.
  }
  return { lang, code: text };
}
