// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { EXPECTED_TOOLS } from "./test-support.js";
import {
  commandResultMeta,
  decodeLegacyScalar,
  diffHunksFor,
  diffResultMeta,
  displayPath,
  readResultMeta,
  searchResultMeta,
  TOOL_PRESENTATION,
  toolPresentation,
  toolResultCode,
} from "./client/tool-presentations.js";
import { en, zh } from "./client/locales.js";

// Every tool this package registers must own a client row, or the shipped
// client silently falls back to "Tool call · <tool name>". The row table is
// React-free precisely so this test can import it: the browser bundle pulls in
// browser-only UI primitives and cannot be loaded here.
test("every tool has a client row with a title in both languages", () => {
  assert.deepEqual(
    Object.keys(TOOL_PRESENTATION).sort(),
    [...EXPECTED_TOOLS].sort(),
    "a tool without a row renders as the generic Tool call fallback",
  );
  for (const [tool, presentation] of Object.entries(TOOL_PRESENTATION)) {
    assert.notEqual(
      en[presentation.titleKey],
      undefined,
      `${tool} has no en title`,
    );
    assert.notEqual(
      zh[presentation.titleKey],
      undefined,
      `${tool} has no zh title`,
    );
  }
});

// A string result reaches the row as its JSON scalar, so the export's YAML
// would otherwise show as one quoted line with escaped newlines. Declaring the
// fence and decoding the envelope is what makes the row render the template as
// a selectable, copyable YAML code block instead.
test("the template export result is presented as fenced YAML", () => {
  const yaml = "image: ubuntu\nmounts:\n  - kind: project\n";
  assert.equal(TOOL_PRESENTATION.container_template_export.resultFence, "yaml");
  assert.deepEqual(
    toolResultCode("container_template_export", JSON.stringify(yaml)),
    { lang: "yaml", code: yaml },
  );
  assert.notEqual(
    toolResultCode("container_template_export", JSON.stringify(yaml))?.code,
    JSON.stringify(yaml),
    "the quoted JSON envelope must not reach the code block",
  );
  // A short status result stays a raw string.
  assert.equal(
    toolResultCode(
      "container_template_save",
      JSON.stringify({ name: "web.yml", path: "/p/.dsh-podman/web.yml" }),
    ),
    null,
  );
  assert.equal(
    toolPresentation("container_template_save")?.resultFence,
    undefined,
  );
});

test("read metadata is validated for the React read card", () => {
  const meta = readResultMeta({
    path: "/projects/team/f",
    offset: 2,
    lines: [{ number: 2, text: "l2" }, { number: 3, text: "l3" }],
    totalLines: 4,
    lang: "ts",
  });
  assert.deepEqual(meta, {
    path: "/projects/team/f",
    offset: 2,
    lines: [{ number: 2, text: "l2" }, { number: 3, text: "l3" }],
    totalLines: 4,
    lang: "ts",
  });
  assert.equal(readResultMeta(null), null);
  assert.equal(
    readResultMeta({ path: "f", offset: 0, lines: [], totalLines: 0 }),
    null,
  );
  assert.equal(
    readResultMeta({
      path: "f",
      offset: 1,
      lines: [{ number: 1, text: 2 }],
      totalLines: 1,
    }),
    null,
  );
  assert.equal(
    readResultMeta({
      path: "f",
      offset: 1,
      lines: [],
      totalLines: 0,
      lang: "",
    }),
    null,
  );
});

test("legacy read results are decoded without touching plain text", () => {
  assert.equal(
    decodeLegacyScalar(JSON.stringify("hello\nworld\n")),
    "hello\nworld\n",
  );
  assert.equal(decodeLegacyScalar('"quoted"'), "quoted");
  assert.equal(decodeLegacyScalar("plain text"), "plain text");
  assert.equal(decodeLegacyScalar('{"old":true}'), '{"old":true}');
});

test("diff and search metadata are validated for React cards", () => {
  const diff = diffResultMeta({
    path: "/projects/team/a.txt",
    operation: "update",
    diffs: [{
      path: "/projects/team/a.txt",
      oldText: "a",
      newText: "b",
    }],
  });
  assert.deepEqual(diff, {
    path: "/projects/team/a.txt",
    operation: "update",
    diffs: [{
      path: "/projects/team/a.txt",
      oldText: "a",
      newText: "b",
    }],
  });
  assert.equal(
    diffResultMeta({ diffs: [{ path: "x", oldText: 1, newText: "" }] }),
    null,
  );
  assert.equal(diffResultMeta({ diffs: "nope" }), null);

  const paths = searchResultMeta({
    shape: "paths",
    paths: ["a.ts"],
    total: 3,
    truncated: true,
  });
  assert.deepEqual(paths, {
    shape: "paths",
    paths: ["a.ts"],
    total: 3,
    truncated: true,
  });
  const matches = searchResultMeta({
    shape: "matches",
    files: [{ path: "a.ts", matches: [{ lineNumber: 2, line: "x" }] }],
    total: 1,
    truncated: false,
  });
  assert.deepEqual(matches, {
    shape: "matches",
    files: [{ path: "a.ts", matches: [{ lineNumber: 2, line: "x" }] }],
    total: 1,
    truncated: false,
  });
  assert.equal(
    searchResultMeta({ shape: "paths", paths: 1, total: 0, truncated: false }),
    null,
  );
  assert.equal(
    searchResultMeta({
      shape: "matches",
      files: [{ path: "a", matches: [{ lineNumber: 0, line: "x" }] }],
      total: 1,
      truncated: false,
    }),
    null,
  );
});

test("command metadata is validated for the terminal card", () => {
  assert.deepEqual(
    commandResultMeta({ cwd: "/projects/team", exitCode: 0, signal: null }),
    { cwd: "/projects/team", exitCode: 0, signal: null },
  );
  assert.deepEqual(
    commandResultMeta({ exitCode: 1, signal: "SIGTERM" }),
    { exitCode: 1, signal: "SIGTERM" },
  );
  assert.equal(commandResultMeta({ exitCode: "0", signal: null }), null);
  assert.equal(commandResultMeta({ exitCode: 0, signal: 3 }), null);
  assert.equal(commandResultMeta({ cwd: "", exitCode: 0, signal: null }), null);
});

test("write and edit cards derive intended diffs like built-in tools", () => {
  const writeArgs = { file_path: "src/a.txt", content: "hello\n" };
  assert.deepEqual(
    diffHunksFor(
      "container_write",
      writeArgs,
      { path: "/p/src/a.txt", operation: "create", diffs: [] },
      true,
      false,
    ),
    [{ path: "src/a.txt", oldText: null, newText: "hello\n" }],
  );
  assert.deepEqual(
    diffHunksFor(
      "container_write",
      writeArgs,
      {
        path: "/p/src/a.txt",
        operation: "update",
        diffs: [{ path: "/p/src/a.txt", oldText: "a", newText: "b" }],
      },
      true,
      false,
    ),
    [{ path: "src/a.txt", oldText: "a", newText: "b" }],
  );
  assert.deepEqual(
    diffHunksFor(
      "container_write",
      writeArgs,
      { diffs: "malformed" },
      true,
      false,
    ),
    [{ path: "src/a.txt", oldText: null, newText: "hello\n" }],
  );
  assert.deepEqual(
    diffHunksFor(
      "container_edit",
      { file_path: "src/a.txt", old_string: "a", new_string: "b" },
      undefined,
      false,
      false,
    ),
    [{ path: "src/a.txt", oldText: "a", newText: "b" }],
  );
  assert.equal(
    diffHunksFor(
      "container_edit",
      { file_path: "src/a.txt", old_string: "a", new_string: "b" },
      { diffs: [] },
      true,
      false,
    ),
    null,
  );
  assert.equal(
    diffHunksFor(
      "container_write",
      writeArgs,
      { path: "/p/src/a.txt", operation: "create", diffs: [] },
      true,
      true,
    ),
    null,
  );
});

test("displayPath shortens workspace-rooted and home-rooted paths", () => {
  assert.equal(
    displayPath("/work/repo/src/a.ts", "/work/repo"),
    "src/a.ts",
  );
  assert.equal(
    displayPath("/home/me/file.ts", undefined, "/home/me"),
    "~/file.ts",
  );
  assert.equal(displayPath("/home/me", undefined, "/home/me"), "~");
  assert.equal(
    displayPath("/tmp/a.ts", "/work/repo", "/home/me"),
    "/tmp/a.ts",
  );
});
