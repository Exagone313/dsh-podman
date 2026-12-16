// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import type { ToolOutputDefinition } from "@deepseek-ai/dsh-tools";
import { structuredPatch } from "diff";

export interface ReadLine {
  number: number;
  text: string;
}

export interface ReadWindow {
  path: string;
  offset: number;
  lines: ReadLine[];
  totalLines: number;
  truncatedByBytes?: true;
}

function text(value: string): { type: "text"; text: string }[] {
  return [{ type: "text", text: value }];
}

// langFromPath mirrors the built-in read card's short language hint closely
// enough for the shared ReadBlock highlighter; unknown suffixes stay plain.
export function langFromPath(path: string): string | undefined {
  const name = path.split("/").pop() ?? "";
  if (name === ".env") return "env";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return undefined;
  const extension = name.slice(dot + 1).toLowerCase();
  const aliases: Record<string, string> = {
    bash: "bash",
    c: "c",
    cc: "cpp",
    cpp: "cpp",
    cs: "csharp",
    css: "css",
    go: "go",
    h: "c",
    hpp: "cpp",
    html: "html",
    java: "java",
    js: "js",
    json: "json",
    jsx: "jsx",
    md: "md",
    php: "php",
    py: "py",
    rb: "rb",
    rs: "rs",
    sh: "sh",
    sql: "sql",
    toml: "toml",
    ts: "ts",
    tsx: "tsx",
    xml: "xml",
    yaml: "yaml",
    yml: "yaml",
  };
  return aliases[extension] ?? extension;
}

export function formatReadText(value: ReadWindow): string {
  const endLine = value.lines.at(-1)?.number ??
    Math.max(0, value.offset - 1);
  let footer: string;
  if (value.truncatedByBytes) {
    footer =
      `(Output capped. Showing lines ${value.offset}-${endLine}. Use offset=${
        endLine + 1
      } to continue.)`;
  } else if (endLine < value.totalLines) {
    footer =
      `(Showing lines ${value.offset}-${endLine} of ${value.totalLines}. Use offset=${
        endLine + 1
      } to continue.)`;
  } else {
    footer = `(End of file - total ${value.totalLines} lines)`;
  }
  const body = value.lines.length > 0
    ? `${
      value.lines.map((line) => `${line.number}: ${line.text}`).join("\n")
    }\n\n${footer}`
    : footer;
  return `<path>${value.path}</path>
<type>file</type>
<content>
${body}
</content>`;
}

const READ_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      offset: { type: "integer" },
      lines: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            number: { type: "integer" },
            text: { type: "string" },
          },
          required: ["number", "text"],
        },
      },
      totalLines: { type: "integer" },
      truncatedByBytes: { type: "boolean" },
    },
    required: ["path", "offset", "lines", "totalLines"],
  },
  render: (_args, value) =>
    text(formatReadText(value as unknown as ReadWindow)),
  presentationMeta: (_args, value) => {
    const read = value as unknown as ReadWindow;
    const lang = langFromPath(read.path);
    return {
      path: read.path,
      offset: read.offset,
      lines: read.lines.map((line) => ({
        number: line.number,
        text: line.text,
      })),
      totalLines: read.totalLines,
      ...(lang === undefined ? {} : { lang }),
    } as any;
  },
};

// The default renderer covers management and inspection tools: their values
// are structured JSON but the model reads readable text, not an escaped string
// scalar. Tool-specific renderers replace it where a richer format is needed.
function renderGenericOutput(value: unknown): { type: "text"; text: string }[] {
  if (typeof value === "string") return text(value);
  return text(JSON.stringify(value, null, 2));
}

const GENERIC_OUTPUT: ToolOutputDefinition = {
  schema: {},
  render: (_args, value) => renderGenericOutput(value),
};

export interface FileDiff {
  path: string;
  oldText: string | null;
  newText: string;
}

// computeFileDiffs mirrors dsh-tool-fs's contextual diff presentation: one
// entry per structured-patch hunk with three context lines, carrying both the
// removed and added side so the shared DiffBlock can highlight it.
export function computeFileDiffs(
  path: string,
  before: string,
  after: string,
): FileDiff[] {
  const patch = structuredPatch("", "", before, after, undefined, undefined, {
    context: 3,
  });
  const diffs: FileDiff[] = [];
  for (const hunk of patch.hunks) {
    const oldLines: string[] = [];
    const newLines: string[] = [];
    for (const line of hunk.lines) {
      if (line.startsWith("\\")) continue;
      const text = line.slice(1);
      if (line.startsWith("-")) oldLines.push(text);
      else if (line.startsWith("+")) newLines.push(text);
      else {
        oldLines.push(text);
        newLines.push(text);
      }
    }
    diffs.push({
      path,
      oldText: oldLines.length > 0 ? oldLines.join("\n") : null,
      newText: newLines.join("\n"),
    });
  }
  return diffs;
}

function formatWriteText(value: {
  path: string;
  operation: "create" | "update";
}): string {
  const verb = value.operation === "create" ? "Created" : "Updated";
  return `<path>${value.path}</path>\n<type>file</type>\n<content>\n${verb} file\n</content>`;
}

function formatEditText(
  path: string,
  replaceAll: boolean,
): string {
  return replaceAll
    ? `The file ${path} has been updated. All occurrences were successfully replaced.`
    : `The file ${path} has been updated successfully.`;
}

const WRITE_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      operation: { type: "string", enum: ["create", "update"] },
      before: { oneOf: [{ type: "string" }, { type: "null" }] },
      after: { type: "string" },
    },
    required: ["path", "operation", "before", "after"],
  },
  render: (_args, value) =>
    text(formatWriteText(
      value as unknown as {
        path: string;
        operation: "create" | "update";
      },
    )),
  presentationMeta: (_args, value) => {
    const write = value as unknown as {
      path: string;
      operation: "create" | "update";
      before: string | null;
      after: string;
    };
    return {
      path: write.path,
      operation: write.operation,
      diffs: write.before === null
        ? []
        : computeFileDiffs(write.path, write.before, write.after),
    } as any;
  },
};

const EDIT_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      path: { type: "string" },
      before: { type: "string" },
      after: { type: "string" },
    },
    required: ["path", "before", "after"],
  },
  render: (args, value) => {
    const edit = value as unknown as { path: string };
    return text(formatEditText(
      edit.path,
      (args as { replace_all?: unknown } | undefined)?.replace_all === true,
    ));
  },
  presentationMeta: (_args, value) => {
    const edit = value as unknown as {
      path: string;
      before: string;
      after: string;
    };
    return {
      path: edit.path,
      diffs: computeFileDiffs(edit.path, edit.before, edit.after),
    } as any;
  },
};

const GLOB_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      files: { type: "array", items: { type: "string" } },
      total: { type: "integer" },
      note: { type: "string" },
    },
    required: ["files"],
  },
  render: (_args, value) => {
    const glob = value as unknown as {
      files: string[];
      total?: number;
      note?: string;
    };
    const listing = glob.files.length > 0
      ? glob.files.join("\n")
      : "(no files)";
    return text(
      glob.note === undefined ? listing : `${listing}\n\n${glob.note}`,
    );
  },
  presentationMeta: (_args, value) => {
    const glob = value as unknown as {
      files: string[];
      total?: number;
      note?: string;
    };
    return {
      shape: "paths",
      paths: glob.files,
      total: glob.total ?? glob.files.length,
      truncated: glob.note !== undefined,
    } as any;
  },
};

export interface GrepMatch {
  path: string;
  lineNumber: number;
  line: string;
}

const GREP_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    additionalProperties: false,
    properties: {
      matches: {
        type: "array",
        items: {
          type: "object",
          additionalProperties: false,
          properties: {
            path: { type: "string" },
            lineNumber: { type: "integer" },
            line: { type: "string" },
          },
          required: ["path", "lineNumber", "line"],
        },
      },
    },
    required: ["matches"],
  },
  render: (_args, value) => {
    const grep = value as unknown as { matches: GrepMatch[] };
    const lines = grep.matches.map((match) =>
      `${match.path}:${match.lineNumber}:${match.line}`
    );
    return text(lines.length > 0 ? lines.join("\n") : "(no matches)");
  },
  presentationMeta: (_args, value) => {
    const grep = value as unknown as { matches: GrepMatch[] };
    const files: {
      path: string;
      matches: { lineNumber: number; line: string }[];
    }[] = [];
    const byPath = new Map<string, { lineNumber: number; line: string }[]>();
    for (const match of grep.matches) {
      let group = byPath.get(match.path);
      if (group === undefined) {
        group = [];
        byPath.set(match.path, group);
        files.push({ path: match.path, matches: group });
      }
      group.push({ lineNumber: match.lineNumber, line: match.line });
    }
    return {
      shape: "matches",
      files,
      total: grep.matches.length,
      truncated: false,
    } as any;
  },
};

export interface CommandResult {
  exitCode: number;
  signal: string | null;
  stdout: string;
  stderr: string;
  stdoutSpillPath?: string;
  stderrSpillPath?: string;
  note?: string;
  cwd?: string;
}

export function formatCommandText(result: CommandResult): string {
  let body = result.stdout;
  if (result.stderr.length > 0) {
    if (body.length > 0 && !body.endsWith("\n")) body += "\n";
    body += `[stderr]\n${result.stderr}`;
  }
  if (body.length === 0) body = "(no output)";
  const markers: string[] = [];
  if (result.signal !== null) {
    markers.push(`[killed by signal: ${result.signal}]`);
  } else if (result.exitCode !== 0) {
    markers.push(`[exit code: ${result.exitCode}]`);
  }
  if (result.note !== undefined && result.note !== "") {
    markers.push(result.note);
  }
  if (markers.length === 0) return body;
  if (!body.endsWith("\n")) body += "\n";
  return body + markers.join("\n");
}

const COMMAND_OUTPUT: ToolOutputDefinition = {
  schema: {
    type: "object",
    properties: {
      exitCode: { type: "integer" },
      signal: { oneOf: [{ type: "string" }, { type: "null" }] },
      stdout: { type: "string" },
      stderr: { type: "string" },
      stdoutSpillPath: { type: "string" },
      stderrSpillPath: { type: "string" },
      note: { type: "string" },
      cwd: { type: "string" },
    },
    required: ["exitCode", "signal", "stdout", "stderr"],
  },
  render: (_args, value) =>
    text(formatCommandText(value as unknown as CommandResult)),
  presentationMeta: (_args, value) => {
    const result = value as unknown as CommandResult;
    return {
      ...(result.cwd === undefined ? {} : { cwd: result.cwd }),
      exitCode: result.exitCode,
      signal: result.signal,
    } as any;
  },
};

const TOOL_OUTPUTS: Record<string, ToolOutputDefinition> = {
  container_read: READ_OUTPUT,
  container_write: WRITE_OUTPUT,
  container_edit: EDIT_OUTPUT,
  container_glob: GLOB_OUTPUT,
  container_grep: GREP_OUTPUT,
  container_bash: COMMAND_OUTPUT,
  container_exec: COMMAND_OUTPUT,
};

export function toolOutputFor(name: string): ToolOutputDefinition {
  return TOOL_OUTPUTS[name] ?? GENERIC_OUTPUT;
}
