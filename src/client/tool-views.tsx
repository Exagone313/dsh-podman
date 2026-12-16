// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import { type CSSProperties, type ReactNode, useState } from "react";
import {
  CodeBlock,
  DiffBlock,
  type DiffBlockLabels,
  DisclosureRow,
  IconApiOutlineRegular,
  IconArchiveOutlineRegular,
  IconBrowseOutlineRegular,
  IconDataOutlineRegular,
  IconEditOutlineRegular,
  IconFolderOpenOutlineRegular,
  IconLinkOutlineRegular,
  IconPlayOutlineRegular,
  IconPlusOutlineRegular,
  IconRefreshOutlineRegular,
  IconSearchOutlineRegular,
  IconSparkleRegular,
  IconStopFillRegular,
  IconTrashOutlineRegular,
  ReadBlock,
  type ReadBlockLabels,
  SearchBlock,
  type SearchBlockLabels,
  StateDot,
  TerminalBlock,
  type TerminalBlockLabels,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type {
  PropsLocale,
  TranslateNS,
} from "@deepseek-ai/dsh-client-ui-slots";
import type { ToolCallViewProps } from "@deepseek-ai/dsh-client-ui-tool/client";
import { NS } from "./locales.js";
import {
  commandResultMeta,
  decodeLegacyScalar,
  diffHunksFor,
  displayPath,
  readResultMeta,
  searchResultMeta,
  TOOL_PRESENTATION,
  toolPresentation,
  toolResultCode,
} from "./tool-presentations.js";

export { TOOL_VIEW_KEYS } from "./tool-presentations.js";
import { CODE_BLOCK_CLASS, TERMINAL_CLASS } from "./terminal-styles.js";

// A domain-owned row for every podman tool, registered over the keyed
// `tool.call.toolview` slot. Without it the shipped client renders each call as
// "Tool call · <tool name>"; this row owns the icon, title, summary and body.

// The icon each row leads with, exhaustive over the data table: a tool added
// without an icon fails the build rather than silently falling back.
const TOOL_ICONS: Record<keyof typeof TOOL_PRESENTATION, ReactNode> = {
  container_bash: <IconApiOutlineRegular size={14} />,
  container_exec: <IconApiOutlineRegular size={14} />,
  container_read: <IconBrowseOutlineRegular size={14} />,
  container_write: <IconEditOutlineRegular size={14} />,
  container_edit: <IconEditOutlineRegular size={14} />,
  container_glob: <IconSearchOutlineRegular size={14} />,
  container_grep: <IconSearchOutlineRegular size={14} />,
  container_list: <IconDataOutlineRegular size={14} />,
  container_template_load: <IconFolderOpenOutlineRegular size={14} />,
  container_template_export: <IconArchiveOutlineRegular size={14} />,
  container_template_save: <IconEditOutlineRegular size={14} />,
  container_start: <IconPlayOutlineRegular size={14} />,
  container_recreate: <IconRefreshOutlineRegular size={14} />,
  container_remove: <IconTrashOutlineRegular size={14} />,
  container_mount_list: <IconFolderOpenOutlineRegular size={14} />,
  container_mount_add: <IconFolderOpenOutlineRegular size={14} />,
  container_mount_remove: <IconTrashOutlineRegular size={14} />,
  container_mount_update: <IconRefreshOutlineRegular size={14} />,
  container_publish_port: <IconLinkOutlineRegular size={14} />,
  container_unpublish_port: <IconTrashOutlineRegular size={14} />,
  container_path_set: <IconEditOutlineRegular size={14} />,
  container_path_add: <IconPlusOutlineRegular size={14} />,
  container_path_remove: <IconTrashOutlineRegular size={14} />,
  container_secret_add: <IconLinkOutlineRegular size={14} />,
  container_secret_remove: <IconLinkOutlineRegular size={14} />,
  image_list: <IconArchiveOutlineRegular size={14} />,
  image_get: <IconArchiveOutlineRegular size={14} />,
  image_build: <IconPlusOutlineRegular size={14} />,
  image_rebuild: <IconRefreshOutlineRegular size={14} />,
  image_rebuild_all: <IconRefreshOutlineRegular size={14} />,
  image_remove: <IconTrashOutlineRegular size={14} />,
  volume_list: <IconDataOutlineRegular size={14} />,
  volume_create: <IconPlusOutlineRegular size={14} />,
  volume_remove: <IconTrashOutlineRegular size={14} />,
  secret_list: <IconLinkOutlineRegular size={14} />,
  secret_create: <IconPlusOutlineRegular size={14} />,
  secret_remove: <IconTrashOutlineRegular size={14} />,
  daemon_start: <IconPlayOutlineRegular size={14} />,
  daemon_list: <IconPlayOutlineRegular size={14} />,
  daemon_logs: <IconBrowseOutlineRegular size={14} />,
  daemon_restart: <IconRefreshOutlineRegular size={14} />,
  daemon_stop: <IconStopFillRegular size={14} />,
};
const sepStyle: CSSProperties = {
  flex: "none",
  width: "2px",
  height: "2px",
  borderRadius: "1px",
  margin: "0 8px",
  background: "var(--dsw-alias-label-caption)",
};

const summaryStyle: CSSProperties = {
  flex: "1 1 auto",
  minWidth: 0,
  overflow: "hidden",
  textOverflow: "ellipsis",
  whiteSpace: "nowrap",
  fontSize: "14px",
  lineHeight: "24px",
  color: "var(--dsw-alias-label-tertiary)",
};

const errorSummaryStyle: CSSProperties = {
  ...summaryStyle,
  color: "var(--dsw-alias-state-error-primary)",
};

const bodyStyle: CSSProperties = {
  margin: 0,
  padding: "8px 10px",
  maxHeight: "320px",
  overflow: "auto",
  fontFamily: "var(--dsw-font-mono, monospace)",
  fontSize: "12px",
  lineHeight: 1.5,
  whiteSpace: "pre-wrap",
  wordBreak: "break-word",
  background: "var(--dsw-alias-bg-layer-3)",
  border: "1px solid var(--dsw-alias-border-l2)",
  borderRadius: "8px",
};

const errorBodyStyle: CSSProperties = {
  ...bodyStyle,
  color: "var(--dsw-alias-state-error-primary)",
};

function firstLine(text: string): string {
  const newline = text.indexOf("\n");
  return newline === -1 ? text : text.slice(0, newline);
}

// A hard bound on the output lines a result may render, so a multi-megabyte
// result cannot create an unbounded number of DOM nodes. Small outputs pass
// through untouched.
const MAX_RENDERED_LINES = 2000;

function capLines(text: string, max: number): string {
  const lines = text.split("\n");
  return lines.length <= max ? text : lines.slice(0, max).join("\n");
}

function parseArgs(argsRaw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(argsRaw);
    return typeof parsed === "object" && parsed !== null
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function argSummary(
  args: Record<string, unknown>,
  keys: readonly string[],
  fallback: string,
): string {
  for (const key of keys) {
    const value = args[key];
    if (typeof value === "string" && value !== "") return firstLine(value);
    // Numeric operands (a container port) are JSON numbers, not strings.
    if (typeof value === "number") return String(value);
    if (Array.isArray(value) && value.length > 0) {
      return firstLine(value.map((item) => String(item)).join(" "));
    }
  }
  return fallback;
}

function resultText(block: ToolCallViewProps["block"]): string | null {
  if (!("kind" in block)) return null;
  const parts: string[] = [];
  for (const item of block.content) {
    parts.push(
      item.type === "text" ? item.text : JSON.stringify(item, null, 2),
    );
  }
  if (parts.length === 0 && block.error !== undefined) {
    parts.push(`${block.error.name}: ${block.error.code}`);
  }
  return parts.join("\n") || null;
}

// Command results are JSON `{exitCode, signal, stdout, stderr}`; show the
// streams rather than the raw envelope when that shape is recognised.
function prettyOutput(text: string | null): string | null {
  if (text === null) return null;
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data === "object" && data !== null) {
      const record = data as Record<string, unknown>;
      if ("stdout" in record || "stderr" in record) {
        return [record.stdout, record.stderr]
          .filter((value): value is string =>
            typeof value === "string" && value !== ""
          )
          .join("");
      }
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return text;
}

export type PodmanToolRowProps = ToolCallViewProps & PropsLocale<typeof NS>;

// The terminal card the shipped client no longer derives for our command tools
// (0.1.5-rc.2 dropped the host `callView`/`resultView` from the block and only
// recognises the built-in shell tools). Our command results are JSON
// `{exitCode, signal, stdout, stderr}`, so the card is rebuilt from the raw
// arguments and result here.
interface TerminalCard {
  command: string;
  cwd?: string;
  output?: string;
  exitCode?: number;
  signal?: string;
  running: boolean;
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

function terminalCard(
  toolName: string,
  args: Record<string, unknown>,
  block: ToolCallViewProps["block"],
  cwd: string | undefined,
): TerminalCard | null {
  if (toolName !== "container_bash" && toolName !== "container_exec") {
    return null;
  }
  const command = toolName === "container_bash"
    ? typeof args.command === "string" ? args.command : ""
    : Array.isArray(args.argv)
    ? args.argv.map((word) => String(word)).join(" ")
    : "";
  const workdir = typeof args.workdir === "string" && args.workdir !== ""
    ? args.workdir
    : undefined;
  const meta = "kind" in block ? commandResultMeta(resultMeta(block)) : null;
  const base: TerminalCard = {
    command,
    cwd: meta?.cwd ?? workdir ?? cwd,
    running: !("kind" in block),
  };
  if (!("kind" in block)) return base;
  // A failed call keeps the generic error path (red summary + red body).
  if (block.isError) return null;
  const text = resultText(block);
  if (text === null) return null;
  if (meta !== null) {
    // New model-facing command text: strip the exit marker and carry status
    // from persisted metadata.
    const output = stripCommandMarkers(text);
    return {
      ...base,
      output,
      ...(meta.signal !== null ? { signal: meta.signal } : {
        exitCode: meta.exitCode,
      }),
    };
  }
  // Legacy sessions stored the result as a JSON object; keep decoding it.
  try {
    const data: unknown = JSON.parse(text);
    if (typeof data !== "object" || data === null) return null;
    const record = data as Record<string, unknown>;
    const output = [record.stdout, record.stderr]
      .filter((value): value is string =>
        typeof value === "string" && value !== ""
      )
      .join("");
    const signal = typeof record.signal === "string" && record.signal !== ""
      ? record.signal
      : undefined;
    return {
      ...base,
      output,
      ...(signal !== undefined ? { signal } : {
        exitCode: typeof record.exitCode === "number" ? record.exitCode : 0,
      }),
    };
  } catch {
    return null;
  }
}

// Terminal card copy, mirroring ui-tool's terminalBlockLabels; `copy`, `copied`
// and `collapse` resolve from the shared common vocabulary.
function terminalLabels(t: TranslateNS<typeof NS>): TerminalBlockLabels {
  return {
    commandLine: (line) => t("terminalCommandLine", { n: line }),
    signal: (signal) => t("terminalSignal", { signal }),
    exitCode: (code) => t("terminalExitCode", { code }),
    noExitCode: t("terminalNoExitCode"),
    running: t("terminalRunning"),
    failed: t("terminalFailed"),
    done: t("terminalDone"),
    copy: t("copy"),
    copied: t("copied"),
    noOutput: t("terminalNoOutput"),
    collapseAria: t("terminalCollapseAria"),
    collapse: t("collapse"),
    expandAria: (hidden) => t("terminalExpandAria", { n: hidden }),
    expand: (hidden) => t("terminalExpandRest", { n: hidden }),
  };
}

function readLabels(t: TranslateNS<typeof NS>): ReadBlockLabels {
  return {
    codeLabel: t("codeLabel"),
    wrapLabel: t("wrapLabel"),
    unwrapLabel: t("unwrapLabel"),
    window: (shown, total) => t("readWindow", { shown, total }),
    copy: t("copy"),
    copied: t("copied"),
    collapseAria: t("readCollapseAria"),
    expandAria: (hidden) => t("readExpandAria", { n: hidden }),
    collapse: t("collapse"),
    expand: (hidden) => t("readExpandRest", { n: hidden }),
  };
}

function diffLabels(t: TranslateNS<typeof NS>): DiffBlockLabels {
  return {
    codeLabel: t("codeLabel"),
    wrapLabel: t("wrapLabel"),
    unwrapLabel: t("unwrapLabel"),
    copy: t("copy"),
    copied: t("copied"),
    collapseAria: t("readCollapseAria"),
    expandAria: (hidden) => t("readExpandAria", { n: hidden }),
    collapse: t("collapse"),
    expand: (hidden) => t("readExpandRest", { n: hidden }),
  };
}

function searchLabels(t: TranslateNS<typeof NS>): SearchBlockLabels {
  return {
    pathsSummary: (shown, total, truncated) =>
      t(truncated ? "searchPathsTruncated" : "searchPathsSummary", {
        shown,
        total,
      }),
    matchesSummary: (shown, total, files, truncated) =>
      t(truncated ? "searchMatchesTruncated" : "searchMatchesSummary", {
        shown,
        total,
        files,
      }),
    copy: t("copy"),
    copied: t("copied"),
    noResults: t("searchNoResults"),
    collapseAria: t("searchCollapseAria"),
    expandAria: (hidden) => t("searchExpandAria", { n: hidden }),
    collapse: t("collapse"),
    expand: (hidden) => t("searchExpandRest", { n: hidden }),
  };
}

function resultMeta(
  block: ToolCallViewProps["block"],
): unknown {
  return "kind" in block && "meta" in block
    ? (block as { meta?: unknown }).meta
    : undefined;
}

/** Render one podman tool call as an icon-titled, expandable row. */
export function PodmanToolRow({
  toolName,
  block,
  cwd,
  home,
  inspect,
  t,
}: PodmanToolRowProps) {
  const presentation = toolPresentation(toolName);
  const title = presentation === undefined
    ? toolName
    : t(presentation.titleKey);
  const settled = "kind" in block;
  const argsRaw = (settled ? block.call?.argsRaw : block.argsRaw) ?? "";
  const args = parseArgs(argsRaw);
  const terminal = terminalCard(toolName, args, block, cwd);
  const state = !settled
    ? "running"
    : block.error?.code === "interrupted"
    ? "stopped"
    : block.isError
    ? "error"
    : "done";
  const rawOutput = resultText(block);
  const output = prettyOutput(rawOutput);
  const meta = "kind" in block ? resultMeta(block) : undefined;
  const read = toolName === "container_read" && state === "done"
    ? readResultMeta(meta)
    : null;
  const diff =
    (toolName === "container_write" || toolName === "container_edit") &&
      (state === "running" || state === "done")
      ? diffHunksFor(
        toolName,
        args,
        state === "done" ? meta : undefined,
        state === "done",
        false,
      )
      : null;
  const search =
    (toolName === "container_glob" || toolName === "container_grep") &&
      state === "done"
      ? searchResultMeta(meta)
      : null;
  const legacyReadOutput = read === null && toolName === "container_read" &&
      rawOutput !== null
    ? decodeLegacyScalar(rawOutput)
    : output;
  // A declared fenced result is source text, shown as a syntax-highlighted
  // code block rather than the quoted JSON scalar the raw result carries.
  // Failures keep the generic error body.
  const code = state === "done" ? toolResultCode(toolName, output) : null;
  const failureLine = state === "error" && output !== null && output !== ""
    ? firstLine(output)
    : null;
  const summary = failureLine ??
    argSummary(
      args,
      presentation?.summaryKeys ?? [],
      firstLine(argsRaw) || block.callId,
    );
  const [expanded, setExpanded] = useState(false);
  const expandable = terminal !== null || read !== null || diff !== null ||
    search !== null || code !== null || (output !== null && output !== "");
  const leading = state === "error"
    ? <StateDot state="error" />
    : state === "stopped"
    ? <StateDot state="warning" />
    : (
      presentation === undefined
        ? <IconSparkleRegular size={14} />
        : TOOL_ICONS[toolName as keyof typeof TOOL_PRESENTATION]
    );
  void inspect;
  return (
    <DisclosureRow
      icon={leading}
      title={title}
      open={expanded && expandable}
      expandable={expandable}
      onToggle={() => setExpanded((value) => !value)}
      expandOnRowClick
      keepContentWhenOpen
      collapsedContent={
        <>
          <span style={sepStyle} aria-hidden />
          <span style={failureLine !== null ? errorSummaryStyle : summaryStyle}>
            {summary}
          </span>
        </>
      }
    >
      {terminal !== null
        ? (
          <TerminalBlock
            command={terminal.command}
            cwd={terminal.cwd}
            home={home}
            output={terminal.output}
            exitCode={terminal.exitCode}
            signal={terminal.signal}
            running={terminal.running}
            maxLines={MAX_RENDERED_LINES}
            className={TERMINAL_CLASS}
            labels={terminalLabels(t)}
          />
        )
        : read !== null
        ? (
          <ReadBlock
            label={displayPath(read.path, cwd, home)}
            lines={read.lines}
            totalLines={read.totalLines}
            lang={read.lang}
            labels={readLabels(t)}
            maxLines={MAX_RENDERED_LINES}
            className={CODE_BLOCK_CLASS}
          />
        )
        : diff !== null
        ? (
          <DiffBlock
            diffs={[...diff]}
            labels={diffLabels(t)}
            maxLines={MAX_RENDERED_LINES}
            className={CODE_BLOCK_CLASS}
          />
        )
        : search !== null
        ? (
          <SearchBlock
            {...(search.shape === "paths"
              ? {
                kind: "paths" as const,
                paths: [...(search.paths ?? [])],
              }
              : {
                kind: "matches" as const,
                files: (search.files ?? []).map((file) => ({
                  path: file.path,
                  matches: file.matches.map((match) => ({
                    lineNumber: match.lineNumber,
                    line: match.line,
                  })),
                })),
              })}
            truncated={search.truncated}
            total={search.total}
            labels={searchLabels(t)}
            maxLines={MAX_RENDERED_LINES}
            className={CODE_BLOCK_CLASS}
          />
        )
        : code !== null
        ? (
          <CodeBlock
            code={code.code}
            lang={code.lang}
            className={CODE_BLOCK_CLASS}
            copyLabel={t("copy")}
            copiedLabel={t("copied")}
          />
        )
        : expandable
        ? (
          <pre style={state === "error" ? errorBodyStyle : bodyStyle}>
          {capLines(
            (read === null ? legacyReadOutput : output) ?? "",
            MAX_RENDERED_LINES,
          )}
          </pre>
        )
        : null}
    </DisclosureRow>
  );
}
