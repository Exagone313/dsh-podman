// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import {
  type JsonSchemaNode,
  ToolArgsError,
  validateJsonSchemaValue,
} from "@deepseek-ai/dsh-tools";
import type { ToolDefinition } from "./tool-defs.js";
import { normalizeToolError } from "./workspace-binding.js";

type ToolArgs = Record<string, unknown>;

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function stringArray(value: unknown): value is string[] {
  return Array.isArray(value) &&
    value.every((entry) => typeof entry === "string");
}

function validateCommandTool(name: string, args: ToolArgs): void {
  switch (name) {
    case "container_bash": {
      // Match the built-in bash tool: a command and description that are
      // absent or only whitespace are argument errors, not shell input.
      if (!nonEmptyString(args.command)) {
        throw new ToolArgsError([
          "invalid command: expected a non-empty string",
        ]);
      }
      if (!nonEmptyString(args.description)) {
        throw new ToolArgsError([
          "invalid description: expected a non-empty string",
        ]);
      }
      if (
        args.timeoutMs !== undefined &&
        (typeof args.timeoutMs !== "number" ||
          !Number.isFinite(args.timeoutMs) ||
          args.timeoutMs <= 0)
      ) {
        throw new ToolArgsError([
          `invalid timeoutMs: expected a positive number, got ${
            JSON.stringify(args.timeoutMs)
          }`,
        ]);
      }
      break;
    }
    case "container_exec":
    case "daemon_start": {
      if (!stringArray(args.argv) || args.argv.length === 0) {
        throw new ToolArgsError(["argv must be a non-empty array of strings"]);
      }
      if (args.argv[0] === "") {
        throw new ToolArgsError(["argv must contain a command"]);
      }
      break;
    }
    case "container_glob": {
      if (typeof args.pattern !== "string" || args.pattern.trim() === "") {
        throw new ToolArgsError(["pattern must be a non-empty string"]);
      }
      if (
        args.path !== undefined &&
        (typeof args.path !== "string" || args.path.trim() === "")
      ) {
        throw new ToolArgsError(["path must be a non-empty string when given"]);
      }
      break;
    }
    case "container_grep": {
      if (typeof args.pattern !== "string" || args.pattern.length === 0) {
        throw new ToolArgsError(["pattern must be a non-empty string"]);
      }
      if (
        args.path !== undefined &&
        (typeof args.path !== "string" || args.path.trim() === "")
      ) {
        throw new ToolArgsError(["path must be a non-empty string when given"]);
      }
      if (
        args.include !== undefined &&
        (typeof args.include !== "string" || args.include.trim() === "")
      ) {
        throw new ToolArgsError([
          "include must be a non-empty glob when given",
        ]);
      }
      break;
    }
    case "container_read":
    case "container_write":
    case "container_edit": {
      if (!nonEmptyString(args.file_path)) {
        throw new ToolArgsError(["file_path must be a non-empty string"]);
      }
      if (name === "container_write" && typeof args.content !== "string") {
        throw new ToolArgsError(["content must be a string"]);
      }
      if (name === "container_edit") {
        if (typeof args.old_string !== "string" || args.old_string === "") {
          throw new ToolArgsError(["old_string must be a non-empty string"]);
        }
        if (typeof args.new_string !== "string") {
          throw new ToolArgsError(["new_string must be a string"]);
        }
        if (args.old_string === args.new_string) {
          throw new ToolArgsError(["old_string and new_string must differ"]);
        }
      }
      break;
    }
  }
}

// validateToolArgs validates a model-generated call with dsh's enforced
// JSON-Schema subset before the handler runs, then applies the semantic checks
// that the schema cannot express. Argument failures use the same ToolArgsError
// shape as the built-in tools, so dsh records INVALID_ARGS.
export function validateToolArgs(tool: ToolDefinition, input: unknown): void {
  const violations = validateJsonSchemaValue(
    tool.parameters as unknown as JsonSchemaNode,
    input,
    "",
  );
  if (violations.length > 0) throw new ToolArgsError(violations);
  validateCommandTool(tool.name, input as ToolArgs);
}

// normalizeToolExecutionError preserves dsh's structured argument failures so
// the pipeline records ToolArgsError with INVALID_ARGS; other errors retain the
// plugin's existing normalization.
export function normalizeToolExecutionError(error: unknown): Error {
  return error instanceof ToolArgsError ? error : normalizeToolError(error);
}
