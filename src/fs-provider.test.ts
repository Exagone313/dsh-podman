// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { FsError } from "@deepseek-ai/dsh-fs";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import {
  createHostFs,
  editGuest,
  editProvider,
  fakeGuest,
  guestProvider,
  providerFor,
  stubResolver,
} from "./test-support.js";
import { createFilesystemProvider } from "./index.js";
import { runInToolExecution } from "./tool-execution.js";

test("filesystem provider resolves absolute safe paths", async () => {
  const provider = guestProvider(stubResolver);
  const target = await provider.resolve("/projects/team/app", { cwd: "/x" });
  assert.equal(target.targetKey, "/projects/team/app");
  assert.equal(target.displayPath, "/projects/team/app");
  assert.deepEqual(target.binding, { kind: "binding" });
});

test("filesystem provider resolves absolute paths without a cwd", async () => {
  const seen: Array<[string, unknown]> = [];
  const provider = guestProvider({
    resolve: async () => ({ kind: "binding" }),
    resolveForPath: async (path: string, cwd: unknown) => {
      seen.push([path, cwd]);
      return { kind: "binding" };
    },
  } as any);
  const target = await provider.resolve("/projects/team/app");
  assert.equal(target.targetKey, "/projects/team/app");
  assert.deepEqual(target.binding, { kind: "binding" });
  assert.deepEqual(seen, [["/projects/team/app", undefined]]);
});

test("filesystem provider resolves relative paths against the cwd", async () => {
  const provider = guestProvider(stubResolver);
  const target = await provider.resolve("README.md", {
    cwd: "/projects/team/app",
  });
  assert.equal(target.targetKey, "/projects/team/app/README.md");
  assert.equal(target.displayPath, "/projects/team/app/README.md");
  assert.deepEqual(target.binding, { kind: "binding" });
});

test("filesystem provider rejects unsafe paths", async () => {
  const provider = guestProvider(stubResolver);
  await assert.rejects(() => provider.resolve("/a/../b"));
  await assert.rejects(() => provider.resolve("/a/b/../../etc"));
  await assert.rejects(() =>
    provider.resolve("../escape", { cwd: "/projects/team/app" })
  );
});

test("filesystem provider collapses aliases of one path to one key", async () => {
  const provider = guestProvider(stubResolver);
  const canonical = "/projects/team/app/README.md";
  const plain = await provider.resolve(canonical, { cwd: "/x" });
  assert.equal(plain.targetKey, canonical);
  for (
    const alias of [
      "/projects/team//app/README.md",
      "/projects/team/./app/README.md",
      "/projects/team/app/README.md/",
      "/projects//team/app//README.md",
    ]
  ) {
    const target = await provider.resolve(alias, { cwd: "/x" });
    assert.equal(target.targetKey, canonical, alias);
    assert.equal(target.displayPath, canonical, alias);
  }
  const relative = await provider.resolve("./app/README.md", {
    cwd: "/projects/team",
  });
  assert.equal(relative.targetKey, canonical);
});

test("filesystem provider maps targets", () => {
  const provider = guestProvider(stubResolver);
  assert.equal(provider.fileUrl({ targetKey: "/a/b" }), "file:///a/b");
  assert.equal(provider.processPath({ targetKey: "/a/b" }), "/a/b");
  const parent = { targetKey: "/a" };
  assert.equal(provider.contains(parent, { targetKey: "/a" }), true);
  assert.equal(provider.contains(parent, { targetKey: "/a/b" }), true);
  assert.equal(provider.contains(parent, { targetKey: "/a2" }), false);
  assert.equal(provider.contains(parent, { targetKey: "/b" }), false);
});

test("filesystem provider lstat maps entry types without following links", async () => {
  const requests: Record<string, unknown>[] = [];
  const provider = guestProvider({
    resolveForPath: async () => ({
      guest: {
        stat: (
          request: Record<string, unknown>,
          _metadata: unknown,
          callback: Function,
        ) => {
          requests.push(request);
          callback(null, {
            exists: true,
            isDir: false,
            isSymlink: true,
            size: "3",
            mode: "Lrwxrwxrwx",
            modifiedAt: "t",
          });
        },
      },
      token: "t",
    }),
  } as any);
  const info = await provider.lstat("/projects/team/link", {
    cwd: "/projects/team",
  });
  assert.equal(info.type, "symlink");
  assert.equal(info.size, 3);
  assert.deepEqual(requests, [{ path: "/projects/team/link", noFollow: true }]);
});

test("filesystem provider lstat reports an absent entry as undefined", async () => {
  const provider = guestProvider({
    resolveForPath: async () => ({
      guest: {
        stat: (_request: unknown, _metadata: unknown, callback: Function) =>
          callback(null, { exists: false }),
      },
      token: "t",
    }),
  } as any);
  assert.equal(
    await provider.lstat("/projects/team/missing", { cwd: "/x" }),
    undefined,
  );
});

test("filesystem provider streamText decodes UTF-8 and rejects binary", async () => {
  const text = providerFor(fakeGuest(Buffer.from("héllo")).guest);
  const textTarget = await text.resolve("/a", { cwd: "/x" });
  let decoded = "";
  for await (const chunk of await text.streamText(textTarget)) decoded += chunk;
  assert.equal(decoded, "héllo");

  const binary = providerFor(fakeGuest(Buffer.from([0x68, 0x00, 0x69])).guest);
  const binaryTarget = await binary.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    async () => {
      for await (const _chunk of await binary.streamText(binaryTarget)) {
        // Drain the stream so the binary sample is inspected.
      }
    },
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "FS_NOT_TEXT",
  );
});

test("filesystem provider readBytes returns content and caps at maxBytes", async () => {
  const fake = fakeGuest(Buffer.from("hello"));
  const provider = providerFor(fake.guest);
  const target = await provider.resolve("/a", { cwd: "/x" });

  const bytes = await provider.readBytes(target, undefined, 10);
  assert.equal(Buffer.from(bytes).toString(), "hello");
  assert.equal(fake.requests[0].length, 11);

  await assert.rejects(
    () => provider.readBytes(target, undefined, 3),
    (error: unknown) =>
      error instanceof Error &&
      (error as { code?: string }).code === "FS_TOO_LARGE",
  );
});

test("filesystem provider readByteRange returns the window and empty for zero length", async () => {
  const fake = fakeGuest(Buffer.from("abcdef"));
  const provider = providerFor(fake.guest);
  const target = await provider.resolve("/a", { cwd: "/x" });

  const empty = await provider.readByteRange(target, { offset: 0, length: 0 });
  assert.equal(empty.length, 0);
  assert.equal(fake.requests.length, 0);

  const window = await provider.readByteRange(target, { offset: 1, length: 3 });
  assert.equal(Buffer.from(window).toString(), "bcd");
  assert.deepEqual(fake.requests[0], { path: "/a", offset: 1, length: 3 });
});

test("filesystem provider editText reports the harness error codes", async () => {
  const binary = editProvider(editGuest({}, Buffer.from([0x68, 0x00, 0x69])));
  const binaryTarget = await binary.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () =>
      binary.editText(binaryTarget, {
        oldString: "h",
        newString: "H",
        replaceAll: false,
      }),
    (error: unknown) => (error as { code?: string }).code === "FS_NOT_TEXT",
  );

  const notFound = editProvider(editGuest({}, Buffer.from("hello")));
  const notFoundTarget = await notFound.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () =>
      notFound.editText(notFoundTarget, {
        oldString: "zzz",
        newString: "x",
        replaceAll: false,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "FS_EDIT_NOT_FOUND",
  );

  const ambiguous = editProvider(editGuest({}, Buffer.from("aa")));
  const ambiguousTarget = await ambiguous.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () =>
      ambiguous.editText(ambiguousTarget, {
        oldString: "a",
        newString: "b",
        replaceAll: false,
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "FS_AMBIGUOUS_EDIT",
  );

  const stale = editProvider(editGuest({}, Buffer.from("hello")));
  const staleTarget = await stale.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () =>
      stale.editText(
        staleTarget,
        { oldString: "h", newString: "H", replaceAll: false },
        { version: "other" },
      ),
    (error: unknown) =>
      (error as { code?: string }).code === "FS_STALE_VERSION",
  );
});

test("filesystem provider writeText reports the harness error codes", async () => {
  const existing = editProvider(editGuest({}, Buffer.from("hello")));
  const target = await existing.resolve("/a", { cwd: "/x" });

  await assert.rejects(
    () => existing.writeText(target, "x", { kind: "createIfAbsent" }),
    (error: unknown) => (error as { code?: string }).code === "FS_NOT_OBSERVED",
  );
  await assert.rejects(
    () =>
      existing.writeText(target, "x", {
        kind: "replaceIfVersion",
        version: "other",
      }),
    (error: unknown) =>
      (error as { code?: string }).code === "FS_STALE_VERSION",
  );

  const dir = editProvider(editGuest({ isDir: true }));
  const dirTarget = await dir.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () => dir.writeText(dirTarget, "x"),
    (error: unknown) =>
      (error as { code?: string }).code === "FS_NOT_REGULAR_FILE",
  );
});

test("filesystem provider raises typed FsError failures", async () => {
  // The harness's tool layer only appends its re-read remedy to a real FsError
  // (`remediateFsError` checks the class), so the guards must not throw a plain
  // Error carrying a code string.
  const existing = editProvider(editGuest({}, Buffer.from("hello")));
  const target = await existing.resolve("/a", { cwd: "/x" });
  await assert.rejects(
    () =>
      existing.writeText(target, "x", {
        kind: "replaceIfVersion",
        version: "other",
      }),
    (error: unknown) =>
      error instanceof FsError && error.code === "FS_STALE_VERSION",
  );
  await assert.rejects(
    () =>
      existing.editText(
        target,
        { oldString: "h", newString: "H", replaceAll: false },
        { version: "other" },
      ),
    (error: unknown) =>
      error instanceof FsError && error.code === "FS_STALE_VERSION",
  );
});

test("filesystem provider reports editing a removed file as not found", async () => {
  // The unguarded edit path stats before writing, so a file removed since the
  // read is reported as absent rather than stale.
  const gone = editProvider(editGuest({ exists: false }));
  const target = await gone.resolve("/a", { cwd: "/x" });
  for (const expected of [undefined, { version: "agent:1:5:-rw-r--r--" }]) {
    await assert.rejects(
      () =>
        gone.editText(
          target,
          { oldString: "a", newString: "b", replaceAll: false },
          expected,
        ),
      (error: unknown) =>
        error instanceof FsError &&
        error.code === "FS_NOT_FOUND" &&
        error.message === 'cannot edit "/a": not found',
    );
  }
});

test("filesystem provider writeText creates a file that was removed", async () => {
  // A read-then-removed path is a new file: creating it destroys nothing, so
  // the write must succeed instead of reporting a stale version.
  const gone = editProvider(editGuest({ exists: false }));
  const target = await gone.resolve("/a", { cwd: "/x" });
  const outcome = await gone.writeText(target, "fresh", {
    kind: "replaceIfVersion",
    version: "agent:1:5:-rw-r--r--",
  });
  assert.equal(outcome.operation, "create");
  assert.equal(outcome.before, null);
  assert.equal(outcome.after, "fresh");
});

test("filesystem provider rejects a pre-aborted signal with FS_ABORTED", async () => {
  const provider = editProvider(editGuest({}, Buffer.from("hello")));
  const target = await provider.resolve("/a", { cwd: "/x" });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    () => provider.readText(target, controller.signal),
    (error: unknown) => (error as { code?: string }).code === "FS_ABORTED",
  );
});

test("filesystem provider editText normalizes line endings for matching", async () => {
  const binding = editGuest({}, Buffer.from("a\r\nb\r\n"));
  const provider = editProvider(binding);
  const target = await provider.resolve("/a", { cwd: "/x" });
  const outcome = await provider.editText(target, {
    oldString: "b",
    newString: "B",
    replaceAll: false,
  });
  // The diff basis is LF-normalized, and the file keeps its CRLF style.
  assert.equal(outcome.before, "a\nb\n");
  assert.equal(outcome.after, "a\nB\n");
  assert.equal(Buffer.concat(binding.writes).toString(), "a\r\nB\r\n");
});

test("filesystem provider maps absolute host paths into the execution world", () => {
  const provider = guestProvider({});
  assert.equal(
    provider.processPathFromHostPath("/home/u/project/f"),
    "/home/u/project/f",
  );
  assert.equal(provider.processPathFromHostPath("rel/f"), undefined);
});

test("filesystem provider listDir returns resolved child targets", async () => {
  const requests: Record<string, unknown>[] = [];
  const provider = guestProvider({
    resolveForPath: async () => ({
      guest: {
        readDir: (
          request: Record<string, unknown>,
          _metadata: unknown,
          callback: Function,
        ) => {
          requests.push(request);
          callback(null, {
            entries: [
              { name: "src", isDir: true, size: "0", type: "directory" },
              { name: "a.txt", isDir: false, size: "3", type: "file" },
              { name: "link", isDir: false, size: "1", type: "other" },
            ],
          });
        },
      },
      token: "t",
    }),
  } as any);
  const target = await provider.resolve("/projects/team", {
    cwd: "/projects/team",
  });
  const entries = await provider.listDir(target);
  assert.deepEqual(requests, [{ path: "/projects/team" }]);
  assert.deepEqual(
    entries.map((entry: any) => ({
      name: entry.name,
      type: entry.type,
      path: entry.target.displayPath,
      binding: entry.target.binding.token,
    })),
    [
      {
        name: "src",
        type: "directory",
        path: "/projects/team/src",
        binding: "t",
      },
      {
        name: "a.txt",
        type: "file",
        path: "/projects/team/a.txt",
        binding: "t",
      },
      {
        name: "link",
        type: "other",
        path: "/projects/team/link",
        binding: "t",
      },
    ],
  );
  assert.equal(entries[1].size, 3);
  assert.equal(entries[0].size, undefined);
});

test("filesystem provider listDir falls back to the directory bit", async () => {
  const provider = guestProvider({
    resolveForPath: async () => ({
      guest: {
        readDir: (_request: unknown, _metadata: unknown, callback: Function) =>
          callback(null, {
            entries: [
              { name: "d", isDir: true, size: "0" },
              { name: "f", isDir: false, size: "1" },
            ],
          }),
      },
      token: "t",
    }),
  } as any);
  const target = await provider.resolve("/w", { cwd: "/w" });
  const entries = await provider.listDir(target);
  assert.deepEqual(entries.map((entry: any) => entry.type), [
    "directory",
    "file",
  ]);
});

test("filesystem provider writeText normalizes the diff basis", async () => {
  const binding = editGuest({}, Buffer.from("a\r\nb\r\n"));
  const provider = editProvider(binding);
  const target = await provider.resolve("/a", { cwd: "/x" });
  const outcome = await provider.writeText(target, "c\r\nd\r\n");
  assert.equal(outcome.before, "a\nb\n");
  assert.equal(outcome.after, "c\nd\n");
  assert.equal(Buffer.concat(binding.writes).toString(), "c\r\nd\r\n");
});

// A guest double whose writeFile completion the test holds open, so an
// overlapping mutation's progress can be observed. Every stat and write is
// recorded; the content is constant, which is all the guards need.
function heldGuest(content = "hello") {
  const stats: string[] = [];
  const writes: Array<() => void> = [];
  return {
    stats,
    writes,
    token: "t",
    guest: {
      stat: (
        request: Record<string, unknown>,
        _metadata: unknown,
        callback: Function,
      ) => {
        stats.push(String(request.path));
        callback(null, {
          exists: true,
          isDir: false,
          isSymlink: false,
          size: String(content.length),
          mode: "-rw-r--r--",
          modifiedAt: "t",
        });
      },
      readFile: () => ({
        async *[Symbol.asyncIterator]() {
          yield { data: Buffer.from(content) };
        },
      }),
      writeFile: (
        _metadata: unknown,
        _options: unknown,
        callback: Function,
      ) => ({
        write() {},
        end() {
          writes.push(() => callback(null, { bytesWritten: 0 }));
        },
      }),
    },
  };
}

// One turn of the event loop, enough for the pending mutation microtasks.
const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

const EDIT = { oldString: "hello", newString: "bye", replaceAll: false };

test("filesystem provider serialises overlapping edits of one path", async () => {
  const fake = heldGuest();
  const provider = editProvider(fake);
  const target = await provider.resolve("/a", { cwd: "/x" });
  const first = provider.editText(target, EDIT);
  await settle();
  const second = provider.editText(target, EDIT);
  await settle();
  assert.equal(fake.stats.length, 1, "the second edit waits before its stat");
  assert.equal(
    fake.writes.length,
    1,
    "only the first edit has reached its write",
  );
  fake.writes[0]();
  await first;
  await settle();
  await settle();
  assert.equal(
    fake.writes.length,
    2,
    "the second edit proceeds once the first finished",
  );
  fake.writes[1]();
  await second;
  assert.deepEqual(fake.stats, ["/a", "/a", "/a", "/a"]);
});

test("filesystem provider does not serialise edits of different paths", async () => {
  const fake = heldGuest();
  const provider = editProvider(fake);
  const first = await provider.resolve("/a", { cwd: "/x" });
  const second = await provider.resolve("/b", { cwd: "/x" });
  const pendingA = provider.editText(first, EDIT);
  await settle();
  const pendingB = provider.editText(second, EDIT);
  await settle();
  await settle();
  assert.equal(
    fake.writes.length,
    2,
    "both edits reach their write without waiting",
  );
  assert.deepEqual(fake.stats, ["/a", "/b"]);
  for (const release of fake.writes.splice(0)) release();
  await Promise.all([pendingA, pendingB]);
  assert.equal(fake.writes.length, 0, "both writes completed");
});

test("filesystem provider reports watching as unsupported", async () => {
  const provider = guestProvider(stubResolver);
  const target = await provider.resolve("/projects/team/app", { cwd: "/x" });
  let notified = false;
  await assert.rejects(
    () =>
      provider.watch(target, () => {
        notified = true;
      }, new AbortController().signal),
    (error: any) =>
      error.code === "FS_IO_ERROR" &&
      error.message ===
        "Filesystem watching is not supported by this provider.",
  );
  assert.equal(
    notified,
    false,
    "changed must not fire when watching is unsupported",
  );

  const aborted = new AbortController();
  aborted.abort();
  assert.throws(
    () => provider.watch(target, () => {}, aborted.signal),
    (error: any) => error.code === "FS_ABORTED",
  );
});

// A throwaway host directory for the host-route tests.
function tempRoot(prefix: string): string {
  const root = resolve(
    tmpdir(),
    `dsh-${prefix}-${process.pid}-${Date.now()}-${Math.random()}`,
  );
  mkdirSync(root, { recursive: true });
  return root;
}

test("non-tool filesystem calls always use the DSH host filesystem", async () => {
  const root = tempRoot("host-route");
  const file = resolve(root, "app/README.md");
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, "host content");
  const asked: string[] = [];
  const provider = createFilesystemProvider({
    resolveForPath: async (path: string) => {
      asked.push(path);
      throw new Error("a non-tool call must not resolve a container");
    },
  } as any, { hostFs: createHostFs(root) });
  try {
    const target = await provider.resolve(file);
    assert.equal(target.host, true);
    assert.equal(await provider.readText(target), "host content");
    const info = await provider.lstat(file);
    assert.equal(info?.type, "file");
    assert.match((await provider.stat(target)).version, /^.+/);
    const entries = await provider.listDir(await provider.resolve(root));
    assert.deepEqual(
      entries.map((entry: any) => [entry.name, entry.target.host]),
      [["app", true]],
    );
    assert.deepEqual(asked, []);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("tool executions always use the container route, never the host", async () => {
  const root = tempRoot("tool-route");
  const file = resolve(root, "app/README.md");
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, "host content");
  const asked: string[] = [];
  const hostFs = {
    resolve: async () => {
      throw new Error("a tool call must not touch the host filesystem");
    },
  } as any;
  const provider = createFilesystemProvider({
    resolveForPath: async (path: string) => {
      asked.push(path);
      return { kind: "binding" };
    },
  } as any, { hostFs });
  const target = await runInToolExecution(
    { sessionId: "session-1" },
    () => provider.resolve(file, { cwd: root }),
  );
  assert.equal(target.host, undefined);
  assert.deepEqual(target.binding, { kind: "binding" });
  assert.deepEqual(asked, [file]);
});

test("a host target cannot be used from a tool execution", async () => {
  const root = tempRoot("host-target-tool");
  const file = resolve(root, "app/README.md");
  mkdirSync(resolve(file, ".."), { recursive: true });
  writeFileSync(file, "host content");
  const provider = createFilesystemProvider({} as any, {
    hostFs: createHostFs(root),
  });
  try {
    const target = await provider.resolve(file);
    assert.equal(target.host, true);
    const refused = (error: any) => error.code === "FS_PERMISSION_DENIED";
    await assert.rejects(
      () =>
        runInToolExecution(
          { sessionId: "session-1" },
          () => provider.readText(target),
        ),
      refused,
    );
    await assert.rejects(
      () =>
        runInToolExecution(
          { sessionId: "session-1" },
          () => provider.writeText(target, "x"),
        ),
      refused,
    );
    await assert.rejects(
      () =>
        runInToolExecution(
          { sessionId: "session-1" },
          () =>
            provider.editText(target, { oldString: "host", newString: "x" }),
        ),
      refused,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a host target delegates mutations to the DSH host filesystem", async () => {
  const root = tempRoot("host-write");
  const file = resolve(root, "file.txt");
  writeFileSync(file, "before");
  const provider = createFilesystemProvider({} as any, {
    hostFs: createHostFs(root),
  });
  try {
    const target = await provider.resolve(file);
    await provider.writeText(target, "after");
    const edited = await provider.editText(target, {
      oldString: "after",
      newString: "final",
      replaceAll: false,
    });
    assert.equal(edited.after, "final");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an ungrouped tool execution fails without touching the host filesystem", async () => {
  let hostTouched = false;
  const hostFs = {
    resolve: async () => {
      hostTouched = true;
      throw new Error("the host filesystem must not be used by a tool");
    },
  } as any;
  const provider = createFilesystemProvider({
    resolveForPath: async () => {
      throw new Error("session does not belong to a DH workspace");
    },
  } as any, { hostFs });
  const root = tempRoot("ungrouped-tool");
  const file = resolve(root, "file.txt");
  writeFileSync(file, "content");
  try {
    await assert.rejects(
      () =>
        runInToolExecution(
          { sessionId: "session-1" },
          () => provider.resolve(file),
        ),
      /does not belong to a DH workspace/,
    );
    await assert.rejects(
      () => runInToolExecution({}, () => provider.resolve(file)),
      /does not belong to a DH workspace|no session context/,
    );
    await assert.rejects(
      () => runInToolExecution({}, () => provider.lstat(file)),
      /does not belong to a DH workspace|no session context/,
    );
    assert.equal(hostTouched, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("non-tool watch delegates to the host filesystem", async () => {
  let watched: any;
  const hostFs = {
    resolve: async () => ({
      targetKey: "/host/file",
      displayPath: "/host/file",
    }),
    watch: async (target: any, _changed: any, signal: AbortSignal) => {
      watched = { target, signal };
      return async () => {};
    },
  } as any;
  const provider = createFilesystemProvider({} as any, { hostFs });
  const target = await provider.resolve("/host/file");
  const controller = new AbortController();
  const close = await provider.watch(target, () => {}, controller.signal);
  assert.equal(watched.target.targetKey, "/host/file");
  assert.equal(watched.signal, controller.signal);
  await close();
});

test("host targets delegate the rc.1 patch, delete, move and writeBytes methods", async () => {
  const root = tempRoot("host-new-methods");
  const patchFile = resolve(root, "patch.txt");
  writeFileSync(patchFile, "a\nb\nc\n");
  const provider = createFilesystemProvider({} as any, {
    hostFs: createHostFs(root),
  });
  try {
    const target = await provider.resolve(patchFile);
    const patched = await provider.patchText(target, [
      { lineNumber: 2, oldLines: ["b"], newLines: ["B"], isEndOfFile: false },
    ]);
    assert.equal(patched.before, "a\nb\nc\n");
    assert.equal(patched.after, "a\nB\nc\n");

    const bytesFile = resolve(root, "bytes.bin");
    const bytesTarget = await provider.resolve(bytesFile);
    await provider.writeBytes(bytesTarget, new Uint8Array([0, 1, 2]));
    assert.deepEqual(
      [...(await provider.readBytes(bytesTarget, undefined, 16))],
      [0, 1, 2],
    );

    const moveSource = resolve(root, "move-source.txt");
    writeFileSync(moveSource, "moved\n");
    const source = await provider.resolve(moveSource);
    const destination = await provider.resolve(resolve(root, "move-dest.txt"));
    const moved = await provider.moveFile(source, destination, {});
    assert.equal(moved.sourceDeleted, true);
    assert.equal(moved.destination.after, "moved\n");

    const deleted = await provider.deleteFile(
      await provider.resolve(bytesFile),
    );
    assert.equal(deleted.before, null);
    assert.equal(await provider.stat(bytesTarget), undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function memoryGuest(initial: Record<string, string>) {
  const files = new Map<string, Buffer>(
    Object.entries(initial).map(([path, content]) => [
      path,
      Buffer.from(content),
    ]),
  );
  return {
    files,
    guest: {
      stat: (request: any, _metadata: any, callback: Function) => {
        const content = files.get(request.path);
        callback(
          null,
          content === undefined ? { exists: false } : {
            exists: true,
            isDir: false,
            isSymlink: false,
            size: String(content.length),
            mode: "-rw-r--r--",
            modifiedAt: "t",
          },
        );
      },
      readFile: (request: any) => {
        const content = files.get(request.path) ?? Buffer.alloc(0);
        return {
          async *[Symbol.asyncIterator]() {
            yield { data: content };
          },
        };
      },
      writeFile: (_metadata: any, _options: any, callback: Function) => {
        let path = "";
        const chunks: Buffer[] = [];
        return {
          write(message: any) {
            if (message?.start?.path) path = message.start.path;
            if (message?.dataChunk) chunks.push(Buffer.from(message.dataChunk));
          },
          end() {
            files.set(path, Buffer.concat(chunks));
            callback(null, { bytesWritten: Buffer.concat(chunks).length });
          },
        };
      },
      delete: (request: any, _metadata: any, callback: Function) => {
        files.delete(request.path);
        callback(null, {});
      },
    },
  };
}

test("guest targets implement the rc.1 patch, delete, move and writeBytes methods", async () => {
  const state = memoryGuest({
    "/w/patch.txt": "a\nb\nc\n",
    "/w/move.txt": "x\ny\n",
    "/w/delete.txt": "bye\n",
  });
  const provider = guestProvider({
    resolveForPath: async () => ({ guest: state.guest, token: "t" }),
  });
  const patchTarget = await provider.resolve("/w/patch.txt");
  const patched = await provider.patchText(patchTarget, [
    { lineNumber: 2, oldLines: ["b"], newLines: ["B"], isEndOfFile: false },
  ]);
  assert.equal(patched.before, "a\nb\nc\n");
  assert.equal(patched.after, "a\nB\nc\n");
  assert.equal(
    state.files.get("/w/patch.txt")?.toString("utf8"),
    "a\nB\nc\n",
  );

  const source = await provider.resolve("/w/move.txt");
  const destination = await provider.resolve("/w/moved.txt");
  const moved = await provider.moveFile(source, destination, {});
  assert.equal(moved.sourceDeleted, true);
  assert.equal(moved.destination.after, "x\ny\n");
  assert.equal(moved.sourceBefore, "x\ny\n");
  assert.equal(state.files.has("/w/move.txt"), false);
  assert.equal(state.files.get("/w/moved.txt")?.toString("utf8"), "x\ny\n");

  const deleted = await provider.deleteFile(
    await provider.resolve("/w/delete.txt"),
  );
  assert.equal(deleted.before, "bye\n");
  assert.equal(state.files.has("/w/delete.txt"), false);

  const binaryTarget = await provider.resolve("/w/bytes.bin");
  const binary = new Uint8Array([0, 255, 7]);
  const written = await provider.writeBytes(binaryTarget, binary);
  assert.equal(written.operation, "create");
  assert.deepEqual([...state.files.get("/w/bytes.bin")!], [0, 255, 7]);
});

test("skill scope reads host skill files without a session or container route", async () => {
  const root = tempRoot("skill-scope-read");
  const bundle = resolve(root, "demo");
  mkdirSync(bundle, { recursive: true });
  const skillFile = resolve(bundle, "SKILL.md");
  writeFileSync(skillFile, "---\nname: demo\n---\n");
  let containerAsked = false;
  const provider = createFilesystemProvider({
    resolveForPath: async () => {
      containerAsked = true;
      throw new Error(
        "the container route must not be called for skill loading",
      );
    },
    containerBinding: async () => {
      containerAsked = true;
      throw new Error(
        "the container route must not be called for skill loading",
      );
    },
  } as any, { hostFs: createHostFs(root) });
  try {
    await runInToolExecution({ fsRoute: "host-read-only" }, async () => {
      const target = await provider.resolve(skillFile);
      assert.equal(target.host, true);
      assert.match(await provider.readText(target), /name: demo/);
      const info = await provider.lstat(skillFile);
      assert.equal(info?.type, "file");
      assert.equal((await provider.stat(target)).type, "file");
      const entries = await provider.listDir(await provider.resolve(bundle));
      assert.deepEqual(entries.map((entry: any) => entry.name), ["SKILL.md"]);
      assert.match(
        Buffer.from(
          await provider.readBytes(target, undefined, 64),
        ).toString("utf8"),
        /name: demo/,
      );
      assert.match(
        Buffer.from(
          await provider.readByteRange(target, { offset: 0, length: 3 }),
        )
          .toString("utf8"),
        /^---/,
      );
    });
    assert.equal(containerAsked, false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("skill scope refuses mutations and explicit container requests", async () => {
  const root = tempRoot("skill-scope-deny");
  const file = resolve(root, "skill.txt");
  const other = resolve(root, "other.txt");
  writeFileSync(file, "original");
  writeFileSync(other, "other");
  const provider = createFilesystemProvider({
    resolveForPath: async () => {
      throw new Error(
        "the container route must not be called for skill loading",
      );
    },
  } as any, { hostFs: createHostFs(root) });
  try {
    const target = await provider.resolve(file);
    const otherTarget = await provider.resolve(other);
    const refused = (error: any) =>
      error.code === "FS_PERMISSION_DENIED" &&
      /read-only|read-only host|skill loading/.test(error.message);
    await runInToolExecution({ fsRoute: "host-read-only" }, async () => {
      await assert.rejects(
        () => provider.writeText(target, "changed"),
        refused,
      );
      await assert.rejects(
        () => provider.writeBytes(target, new Uint8Array([1, 2])),
        refused,
      );
      await assert.rejects(
        () =>
          provider.editText(target, { oldString: "original", newString: "x" }),
        refused,
      );
      await assert.rejects(() => provider.patchText(target, []), refused);
      await assert.rejects(() => provider.deleteFile(target), refused);
      await assert.rejects(
        () => provider.moveFile(target, otherTarget, {}),
        refused,
      );
      await assert.rejects(() => provider.mkdir(target), refused);
      await assert.rejects(() => provider.remove(target), refused);
      await assert.rejects(
        () => provider.resolve("/x", { container: "default" }),
        /explicit container/,
      );
      await assert.rejects(
        () => provider.resolve("/x", { binding: { token: "t" } }),
        /explicit container/,
      );
      await assert.rejects(
        () => provider.lstat("/x", { container: "default" }),
        /explicit container/,
      );
    });
    assert.equal(readFileSync(file, "utf8"), "original");
    assert.equal(readFileSync(other, "utf8"), "other");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("skill scope refuses guest-backed targets", async () => {
  const state = memoryGuest({ "/w/file.txt": "guest" });
  const provider = createFilesystemProvider({
    resolveForPath: async () => ({ guest: state.guest, token: "t" }),
  } as any, { hostFs: createHostFs() });
  const guestTarget = await provider.resolve("/w/file.txt", {
    binding: { guest: state.guest, token: "t" },
  });
  await runInToolExecution({ fsRoute: "host-read-only" }, async () => {
    await assert.rejects(
      () => provider.readText(guestTarget),
      /skill loading uses only the host filesystem/,
    );
    await assert.rejects(
      () => provider.writeText(guestTarget, "x"),
      /skill loading is read-only/,
    );
  });
});
