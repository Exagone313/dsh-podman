// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { validateJsonSchemaValue } from "@deepseek-ai/dsh-tools";
import { TOOLS } from "./index.js";
import { formatReadText, toolOutputFor } from "./tool-outputs.js";

test("container_read output renders a line-numbered envelope and metadata", () => {
  const output = toolOutputFor("container_read");
  const value = {
    path: "/projects/team/f.ts",
    offset: 2,
    lines: [{ number: 2, text: "const x = 1;" }],
    totalLines: 4,
  };
  assert.deepEqual(
    validateJsonSchemaValue(output.schema, value, "value"),
    [],
  );
  assert.deepEqual(validateJsonSchemaValue(output.schema, {}, "value"), [
    'missing required property "value.path"',
    'missing required property "value.offset"',
    'missing required property "value.lines"',
    'missing required property "value.totalLines"',
  ]);
  const content = output.render({}, value) as { text: string }[];
  assert.equal(
    content[0].text,
    "<path>/projects/team/f.ts</path>\n<type>file</type>\n<content>\n" +
      "2: const x = 1;\n\n(Showing lines 2-2 of 4. Use offset=3 to continue.)\n" +
      "</content>",
  );
  assert.deepEqual(output.presentationMeta?.({}, value), {
    path: "/projects/team/f.ts",
    offset: 2,
    lines: [{ number: 2, text: "const x = 1;" }],
    totalLines: 4,
    lang: "ts",
  });
});

test("formatReadText reports end-of-file and byte truncation", () => {
  assert.equal(
    formatReadText({
      path: "/f",
      offset: 1,
      lines: [{ number: 1, text: "a" }, { number: 2, text: "b" }],
      totalLines: 2,
    }),
    "<path>/f</path>\n<type>file</type>\n<content>\n1: a\n2: b\n\n(End of file - total 2 lines)\n</content>",
  );
  assert.match(
    formatReadText({
      path: "/f",
      offset: 1,
      lines: [{ number: 1, text: "a" }],
      totalLines: 9,
      truncatedByBytes: true,
    }),
    /Output capped\. Showing lines 1-1/,
  );
});

test("generic outputs render readable text instead of quoted JSON scalars", () => {
  const output = toolOutputFor("image_get");
  const blocks = output.render({}, { id: "arch", tags: ["x"] }) as {
    text: string;
  }[];
  assert.equal(
    blocks[0].text,
    '{\n  "id": "arch",\n  "tags": [\n    "x"\n  ]\n}',
  );
  const stringOutput = toolOutputFor("container_template_export");
  const yaml = "image: ubuntu\n";
  assert.equal(
    (stringOutput.render({}, yaml) as { text: string }[])[0].text,
    yaml,
  );
});

test("every registered tool has an output definition", () => {
  for (const tool of TOOLS) {
    const output = toolOutputFor(tool.name);
    assert.equal(typeof output.schema, "object", `${tool.name} schema`);
    assert.equal(typeof output.render, "function", `${tool.name} render`);
  }
});

test("write and edit outputs render status text and diff metadata", () => {
  const write = toolOutputFor("container_write");
  const created = {
    path: "/projects/team/a.txt",
    operation: "create",
    before: null,
    after: "hello\n",
  };
  assert.deepEqual(validateJsonSchemaValue(write.schema, created, "value"), []);
  assert.equal(
    (write.render({}, created) as { text: string }[])[0].text,
    "<path>/projects/team/a.txt</path>\n<type>file</type>\n<content>\nCreated file\n</content>",
  );
  assert.deepEqual(write.presentationMeta?.({}, created), {
    path: "/projects/team/a.txt",
    operation: "create",
    diffs: [],
  });
  const updated = {
    path: "/projects/team/a.txt",
    operation: "update",
    before: "a\nb\n",
    after: "a\nc\n",
  };
  const writeMeta = write.presentationMeta?.({}, updated) as {
    diffs: { path: string; oldText: string; newText: string }[];
  };
  assert.equal(writeMeta.diffs.length, 1);
  assert.equal(writeMeta.diffs[0].path, "/projects/team/a.txt");
  assert.match(writeMeta.diffs[0].oldText, /b/);
  assert.match(writeMeta.diffs[0].newText, /c/);

  const edit = toolOutputFor("container_edit");
  const edited = {
    path: "/projects/team/a.txt",
    before: "a\n",
    after: "b\n",
  };
  assert.deepEqual(validateJsonSchemaValue(edit.schema, edited, "value"), []);
  assert.equal(
    (edit.render({ replace_all: false }, edited) as { text: string }[])[0]
      .text,
    "The file /projects/team/a.txt has been updated successfully.",
  );
  assert.match(
    (edit.render({ replace_all: true }, edited) as { text: string }[])[0].text,
    /All occurrences were successfully replaced/,
  );
  const editMeta = edit.presentationMeta?.({}, edited) as {
    diffs: unknown[];
  };
  assert.equal(editMeta.diffs.length, 1);
});

test("glob and grep outputs render search text and card metadata", () => {
  const glob = toolOutputFor("container_glob");
  const globValue = {
    files: ["a.ts", "b.ts"],
    total: 5,
    note: "showing 2 of 5 files",
  };
  assert.deepEqual(
    validateJsonSchemaValue(glob.schema, globValue, "value"),
    [],
  );
  assert.equal(
    (glob.render({}, globValue) as { text: string }[])[0].text,
    "a.ts\nb.ts\n\nshowing 2 of 5 files",
  );
  assert.deepEqual(glob.presentationMeta?.({}, globValue), {
    shape: "paths",
    paths: ["a.ts", "b.ts"],
    total: 5,
    truncated: true,
  });
  assert.equal(
    (glob.render({}, { files: [] }) as { text: string }[])[0].text,
    "(no files)",
  );

  const grep = toolOutputFor("container_grep");
  const grepValue = {
    matches: [
      { path: "a.ts", lineNumber: 1, line: "one" },
      { path: "a.ts", lineNumber: 3, line: "three" },
      { path: "b.ts", lineNumber: 2, line: "two" },
    ],
  };
  assert.deepEqual(
    validateJsonSchemaValue(grep.schema, grepValue, "value"),
    [],
  );
  assert.equal(
    (grep.render({}, grepValue) as { text: string }[])[0].text,
    "a.ts:1:one\na.ts:3:three\nb.ts:2:two",
  );
  assert.deepEqual(grep.presentationMeta?.({}, grepValue), {
    shape: "matches",
    files: [
      {
        path: "a.ts",
        matches: [
          { lineNumber: 1, line: "one" },
          { lineNumber: 3, line: "three" },
        ],
      },
      { path: "b.ts", matches: [{ lineNumber: 2, line: "two" }] },
    ],
    total: 3,
    truncated: false,
  });
  assert.equal(
    (grep.render({}, { matches: [] }) as { text: string }[])[0].text,
    "(no matches)",
  );
});

test("command outputs render built-in style text and metadata", () => {
  const output = toolOutputFor("container_bash");
  const value = {
    exitCode: 2,
    signal: null,
    stdout: "out\n",
    stderr: "err\n",
    cwd: "/projects/team",
  };
  assert.deepEqual(validateJsonSchemaValue(output.schema, value, "value"), []);
  assert.equal(
    (output.render({}, value) as { text: string }[])[0].text,
    "out\n[stderr]\nerr\n[exit code: 2]",
  );
  assert.deepEqual(output.presentationMeta?.({}, value), {
    cwd: "/projects/team",
    exitCode: 2,
    signal: null,
  });
  const signalText = (output.render(
    {},
    { exitCode: 0, signal: "SIGTERM", stdout: "", stderr: "" },
  ) as { text: string }[])[0].text;
  assert.equal(signalText, "(no output)\n[killed by signal: SIGTERM]");
  assert.equal(
    (output.render(
      {},
      { exitCode: 0, signal: null, stdout: "hi\n", stderr: "" },
    ) as { text: string }[])[0].text,
    "hi\n",
  );
});
