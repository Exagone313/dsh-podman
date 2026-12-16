// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { ToolArgsError } from "@deepseek-ai/dsh-tools";
import { toolHandlers, TOOLS } from "./index.js";
import { fakeToolContext, guestExecRecorder } from "./test-support.js";
import {
  normalizeToolExecutionError,
  validateToolArgs,
} from "./tool-validation.js";

function tool(name: string) {
  const found = TOOLS.find((entry) => entry.name === name);
  assert.ok(found, `${name} is registered`);
  return found;
}

function argsError(run: () => void): ToolArgsError {
  let caught: unknown;
  assert.throws(run, (error: unknown) => {
    caught = error;
    return error instanceof ToolArgsError;
  });
  assert.ok(caught instanceof ToolArgsError);
  return caught;
}

test("validateToolArgs reports a missing command through dsh's validator", () => {
  const error = argsError(() =>
    validateToolArgs(tool("container_bash"), {
      container: "default",
      description: "check",
    })
  );
  assert.equal(error.code, "INVALID_ARGS");
  assert.equal(
    error.message,
    'invalid arguments: missing required property "command"',
  );
});

test("validateToolArgs rejects invalid command argument types", () => {
  for (const command of [7, null, ["ls"]]) {
    const error = argsError(() =>
      validateToolArgs(tool("container_bash"), {
        container: "default",
        command,
        description: "check",
      })
    );
    assert.match(error.message, /"command" must be a string/);
  }
});

test("validateToolArgs matches built-in bash semantic checks", () => {
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_bash"), {
        container: "default",
        command: "   ",
        description: "check",
      })
    ).message,
    /invalid arguments: invalid command: expected a non-empty string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_bash"), {
        container: "default",
        command: "true",
        description: " \t ",
      })
    ).message,
    /invalid arguments: invalid description: expected a non-empty string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_bash"), {
        container: "default",
        command: "true",
        description: "check",
        timeoutMs: 0,
      })
    ).message,
    /invalid arguments: invalid timeoutMs: expected a positive number/,
  );
  assert.doesNotThrow(() =>
    validateToolArgs(tool("container_bash"), {
      container: "default",
      command: "undefined",
      description: "literal command",
    })
  );
});

test("validateToolArgs rejects missing argv and pattern arguments", () => {
  const exec = argsError(() =>
    validateToolArgs(tool("container_exec"), {
      container: "default",
      description: "run",
    })
  );
  assert.match(exec.message, /missing required property "argv"/);
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_exec"), {
        container: "default",
        argv: [],
        description: "run",
      })
    ).message,
    /invalid arguments: argv must be a non-empty array of strings/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_exec"), {
        container: "default",
        argv: ["ls", 7],
        description: "run",
      })
    ).message,
    /"argv\[1\]" must be a string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("daemon_start"), {
        container: "default",
        name: "web",
      })
    ).message,
    /missing required property "argv"/,
  );
  for (const name of ["container_glob", "container_grep"]) {
    const error = argsError(() =>
      validateToolArgs(tool(name), { container: "default" })
    );
    assert.match(error.message, /missing required property "pattern"/);
  }
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_glob"), {
        container: "default",
        pattern: " ",
      })
    ).message,
    /invalid arguments: pattern must be a non-empty string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_grep"), {
        container: "default",
        pattern: "x",
        path: " ",
      })
    ).message,
    /invalid arguments: path must be a non-empty string when given/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_grep"), {
        container: "default",
        pattern: "x",
        include: " ",
      })
    ).message,
    /invalid arguments: include must be a non-empty glob when given/,
  );
});

test("validateToolArgs rejects missing or invalid file arguments", () => {
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_read"), { container: "default" })
    ).message,
    /missing required property "file_path"/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_write"), {
        container: "default",
        file_path: "out.txt",
      })
    ).message,
    /missing required property "content"/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_write"), {
        container: "default",
        file_path: " ",
        content: "x",
      })
    ).message,
    /invalid arguments: file_path must be a non-empty string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_edit"), {
        container: "default",
        file_path: "a.txt",
        old_string: "",
        new_string: "b",
      })
    ).message,
    /invalid arguments: old_string must be a non-empty string/,
  );
  assert.match(
    argsError(() =>
      validateToolArgs(tool("container_edit"), {
        container: "default",
        file_path: "a.txt",
        old_string: "a",
        new_string: "a",
      })
    ).message,
    /invalid arguments: old_string and new_string must differ/,
  );
});

test("normalizeToolExecutionError preserves ToolArgsError identity", () => {
  const error = new ToolArgsError(['missing required property "command"']);
  assert.equal(normalizeToolExecutionError(error), error);
  const normalized = normalizeToolExecutionError(new Error("plain"));
  assert.notEqual(normalized, error);
  assert.equal(normalized.message, "plain");
});

test("command tools reject missing arguments before starting the guest", async () => {
  const exec = { agent: { session: { header: { cwd: "/projects" } } } };
  for (
    const [name, input] of [
      ["container_bash", { container: "default", description: "check" }],
      ["container_bash", {
        container: "default",
        command: "   ",
        description: "check",
      }],
      ["container_exec", { container: "default", description: "run" }],
      ["daemon_start", { container: "default", name: "web" }],
      ["container_glob", { container: "default" }],
      ["container_grep", { container: "default" }],
    ] as const
  ) {
    const recorder = guestExecRecorder("/projects");
    await assert.rejects(
      () =>
        (toolHandlers as any)[name](
          recorder.resolver,
          input,
          exec,
          fakeToolContext(recorder.resolver),
        ),
      (error: unknown) => error instanceof ToolArgsError,
    );
    assert.deepEqual(recorder.starts, [], `${name} must not start the guest`);
  }
});
