// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import {
  detectLineEndings,
  DIFF_BASIS_MAX_BYTES,
  fsError,
  guestChunks,
  guestStat,
  guestStatResponse,
  guestTextChunks,
  guestVersion,
  normalizeLineEndings,
  readDiffBasis,
  readGuestText,
  resolveGuestPath,
  restoreLineEndings,
  throwIfAborted,
  unaryGuest,
  writeGuestFile,
} from "./guest-rpc.js";
import { WorkspaceResolver } from "./workspace-binding.js";
import { guardDecision } from "./fs-guard.js";
import { normalizeFsKey } from "./fs-key.js";
import { activeToolExecution, activeToolFsRoute } from "./tool-execution.js";
import type { FileSystem } from "@deepseek-ai/dsh-fs";
import { applyHunks, type PatchHunk } from "@deepseek-ai/dsh-fs-patch";
import { status as grpcStatus } from "@grpc/grpc-js";
import { isAbsolute, join, resolve as resolvePath } from "node:path";

export interface FilesystemProvider {
  resolve(path: string, opts?: any): Promise<any>;
  processPath(target: any): string;
  processPathFromHostPath(hostPath: string): string | undefined;
  fileUrl(target: any): string;
  contains(parent: any, child: any): boolean;
  readText(target: any, signal?: AbortSignal): Promise<string>;
  streamText(target: any, signal?: AbortSignal): Promise<AsyncIterable<string>>;
  readBytes(
    target: any,
    signal: AbortSignal | undefined,
    maxBytes: number,
  ): Promise<Uint8Array>;
  readByteRange(
    target: any,
    range: { offset: number; length: number },
    signal?: AbortSignal,
  ): Promise<Uint8Array>;
  lstat(
    path: string,
    opts?: any,
    signal?: AbortSignal,
  ): Promise<any | undefined>;
  writeText(
    target: any,
    content: string,
    expected?: any,
    signal?: AbortSignal,
  ): Promise<any>;
  writeBytes(
    target: any,
    data: Uint8Array,
    expected?: any,
    signal?: AbortSignal,
  ): Promise<any>;
  patchText(
    target: any,
    hunks: readonly PatchHunk[],
    expected?: any,
    signal?: AbortSignal,
  ): Promise<any>;
  deleteFile(
    target: any,
    expected?: any,
    signal?: AbortSignal,
  ): Promise<any>;
  moveFile(
    source: any,
    destination: any,
    options: any,
    signal?: AbortSignal,
  ): Promise<any>;
  stat(target: any): Promise<any>;
  listDir(target: any): Promise<any>;
  mkdir(target: any, parents?: boolean): Promise<any>;
  remove(target: any, recursive?: boolean): Promise<any>;
  editText(
    target: any,
    edit: any,
    expected?: any,
    signal?: AbortSignal,
  ): Promise<any>;
  watch(
    target: any,
    changed: (error?: Error) => void,
    signal?: AbortSignal,
  ): Promise<() => Promise<void>>;
}

// The host filesystem serves every non-tool caller (workspace file previews,
// host services, skill probes). Tool executions never use it.
export interface FilesystemProviderOptions {
  readonly hostFs: FileSystem;
}

// Overlapping mutations of one target must not both observe the same version
// and then both write: each guarded mutation holds a per-target lock across
// stat → check → write, so a second one sees the version the first left behind.
// Different targets never wait on each other. The entry is dropped when its
// chain settles, so the map does not grow with every path the session touched.
const targetLocks = new Map<string, Promise<void>>();

async function withTargetLock<T>(
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const previous = targetLocks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  // Queued, not the gate itself: the next caller awaits a promise that settles
  // only when this mutation has finished, whatever its outcome.
  const queued = previous.then(() => gate);
  targetLocks.set(key, queued);
  await previous;
  try {
    return await run();
  } finally {
    release();
    if (targetLocks.get(key) === queued) targetLocks.delete(key);
  }
}

export function createFilesystemProvider(
  resolver: WorkspaceResolver,
  options: FilesystemProviderOptions,
): FilesystemProvider {
  const hostFs = options.hostFs;
  const requireHostFs = (): FileSystem => {
    if (hostFs === undefined) {
      throw fsError(
        "FS_IO_ERROR",
        "the host filesystem is not available in this provider",
      );
    }
    return hostFs;
  };
  const isHostTarget = (target: any): boolean => target?.host === true;
  const skillHostReadOnly = (): boolean =>
    activeToolFsRoute() === "host-read-only";
  const rejectHostInTool = (target: any, operation: string): void => {
    if (activeToolFsRoute() === "container") {
      throw fsError(
        "FS_PERMISSION_DENIED",
        `cannot ${operation} "${target.displayPath}": tool executions cannot access the host filesystem`,
      );
    }
  };
  const rejectSkillMutation = (operation: string, target?: any): void => {
    if (!skillHostReadOnly()) return;
    const label = typeof target?.displayPath === "string"
      ? ` "${target.displayPath}"`
      : "";
    throw fsError(
      "FS_PERMISSION_DENIED",
      `cannot ${operation}${label}: skill loading is read-only`,
    );
  };
  const rejectGuestInSkillScope = (operation: string): void => {
    if (skillHostReadOnly()) {
      throw fsError(
        "FS_PERMISSION_DENIED",
        `cannot ${operation}: skill loading uses only the host filesystem`,
      );
    }
  };
  const rejectContainerInSkillScope = (container: string): void => {
    if (skillHostReadOnly() && container !== "") {
      throw fsError(
        "FS_PERMISSION_DENIED",
        "skill loading cannot use an explicit container or binding",
      );
    }
  };
  const delegatedTarget = (target: any): any => ({ ...target, host: true });
  const delegatedEntries = (entries: any[]): any[] =>
    entries.map((entry) => ({
      ...entry,
      target: delegatedTarget(entry.target),
    }));
  const explicitContainer = (opts?: any): string => {
    if (typeof opts?.binding !== "undefined") return "bound";
    const container = typeof opts?.container === "string" ? opts.container : "";
    return container;
  };
  const requireGuestFile = async (
    target: any,
    verb: string,
    expectedVersion: string | undefined,
    signal?: AbortSignal,
  ): Promise<any> => {
    const info: any = await guestStat(target, signal);
    if (info === undefined) {
      throw fsError(
        "FS_STALE_VERSION",
        `cannot ${verb} "${target.displayPath}": file changed since it was read`,
      );
    }
    if (info.type !== "file") {
      throw fsError(
        "FS_NOT_REGULAR_FILE",
        `cannot ${verb} "${target.displayPath}": not a regular file`,
      );
    }
    if (expectedVersion !== undefined && expectedVersion !== info.version) {
      throw fsError(
        "FS_STALE_VERSION",
        `cannot ${verb} "${target.displayPath}": file changed since it was read`,
      );
    }
    return info;
  };
  const beforeBasis = async (
    target: any,
    signal?: AbortSignal,
  ): Promise<string | null> => {
    try {
      const raw = await readDiffBasis(target, signal);
      return raw === null ? null : normalizeLineEndings(raw);
    } catch {
      return null;
    }
  };
  const checkGuestDestination = async (
    target: any,
    expected: any,
    signal?: AbortSignal,
  ): Promise<any> => {
    const info: any = await guestStat(target, signal);
    if (info !== undefined && info.type !== "file") {
      throw fsError(
        "FS_NOT_REGULAR_FILE",
        `cannot write "${target.displayPath}": not a regular file`,
      );
    }
    if (expected?.kind === "replaceIfVersion") {
      if (info === undefined) {
        throw fsError(
          "FS_STALE_VERSION",
          `cannot write "${target.displayPath}": file no longer exists`,
        );
      }
      if (info.version !== expected.version) {
        throw fsError(
          "FS_STALE_VERSION",
          `cannot write "${target.displayPath}": file changed since it was read`,
        );
      }
    } else if (expected?.kind === "createIfAbsent" && info !== undefined) {
      throw fsError(
        "FS_NOT_OBSERVED",
        `cannot overwrite existing "${target.displayPath}" without reading it first`,
      );
    }
    return info;
  };
  return {
    resolve: async (path: string, opts?: any) => {
      throwIfAborted(opts?.signal, "resolve");
      const container = explicitContainer(opts);
      // The skill loader is a read-only host exception. Normal tools and
      // explicit container/binding requests target a guest; untooled calls
      // target the host. There is no fallback between these categories.
      rejectContainerInSkillScope(container);
      const useHost = skillHostReadOnly() ||
        (container === "" && activeToolExecution() === undefined);
      if (useHost) {
        return delegatedTarget(
          await requireHostFs().resolve(path, opts),
        );
      }
      // Collapse the aliases one path can arrive under (a doubled slash, a "."
      // segment, a trailing slash) before anything keys on it, so a read
      // through one spelling satisfies the read-before-write guard for another.
      const resolved = normalizeFsKey(resolveGuestPath(path, opts?.cwd));
      // The plugin's own file tools resolve the exact binding first, including
      // a named container whose mount set may differ.
      if (opts?.binding !== undefined) {
        return {
          targetKey: resolved,
          displayPath: resolved,
          binding: opts.binding,
        };
      }
      const binding = container !== "" && container !== "default"
        ? await resolver.containerBinding(opts?.cwd, container, opts?.signal)
        : await resolver.resolveForPath(resolved, opts?.cwd, opts?.signal);
      return {
        targetKey: resolved,
        displayPath: resolved,
        binding,
      };
    },
    processPath: (target: any) => target.targetKey,
    // The guest mounts each workspace at its mirrored path, so a host path in
    // the execution world names the same path; anything relative has no world.
    processPathFromHostPath: (hostPath: string) =>
      isAbsolute(hostPath) ? resolvePath(hostPath) : undefined,
    fileUrl: (target: any) =>
      isHostTarget(target)
        ? requireHostFs().fileUrl(target)
        : `file://${target.targetKey}`,
    contains: (parent: any, child: any) => {
      if (isHostTarget(parent) && isHostTarget(child)) {
        return requireHostFs().contains(parent, child);
      }
      if (isHostTarget(parent) || isHostTarget(child)) return false;
      return child.targetKey === parent.targetKey ||
        child.targetKey.startsWith(`${parent.targetKey}/`);
    },
    readText: async (target: any, signal?: AbortSignal) => {
      if (isHostTarget(target)) {
        rejectHostInTool(target, "read");
        return await requireHostFs().readText(target, signal);
      }
      rejectGuestInSkillScope("read");
      return await readGuestText(target, signal);
    },
    streamText: (
      target: any,
      signal?: AbortSignal,
    ): Promise<AsyncIterable<string>> => {
      if (isHostTarget(target)) {
        try {
          rejectHostInTool(target, "read");
        } catch (error) {
          return Promise.reject(error);
        }
        return requireHostFs().streamText(target, signal);
      }
      try {
        rejectGuestInSkillScope("read");
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.resolve(guestTextChunks(target, signal));
    },
    readBytes: async (
      target: any,
      signal: AbortSignal | undefined,
      maxBytes: number,
    ) => {
      if (isHostTarget(target)) {
        rejectHostInTool(target, "read");
        return await requireHostFs().readBytes(target, signal, maxBytes);
      }
      rejectGuestInSkillScope("read");
      const chunks: Buffer[] = [];
      let total = 0;
      for await (
        const buffer of guestChunks(
          target,
          { length: maxBytes + 1 },
          signal,
        )
      ) {
        total += buffer.length;
        if (total > maxBytes) {
          throw fsError(
            "FS_TOO_LARGE",
            `cannot read "${target.displayPath}": content exceeds the ${maxBytes}-byte limit`,
          );
        }
        chunks.push(buffer);
      }
      return Buffer.concat(chunks, total);
    },
    readByteRange: async (
      target: any,
      range: { offset: number; length: number },
      signal?: AbortSignal,
    ) => {
      if (isHostTarget(target)) {
        rejectHostInTool(target, "read");
        return await requireHostFs().readByteRange(target, range, signal);
      }
      rejectGuestInSkillScope("read");
      if (range.length === 0) return new Uint8Array(0);
      const chunks: Buffer[] = [];
      let total = 0;
      for await (const buffer of guestChunks(target, range, signal)) {
        total += buffer.length;
        chunks.push(buffer);
      }
      return Buffer.concat(chunks, total);
    },
    lstat: async (path: string, opts?: any, signal?: AbortSignal) => {
      throwIfAborted(signal, "lstat");
      const container = explicitContainer(opts);
      rejectContainerInSkillScope(container);
      if (
        skillHostReadOnly() ||
        (container === "" && activeToolExecution() === undefined)
      ) {
        return await requireHostFs().lstat(path, opts, signal);
      }
      const resolved = resolveGuestPath(path, opts?.cwd);
      const binding = container !== "" && container !== "default"
        ? await resolver.containerBinding(opts?.cwd, container, signal)
        : await resolver.resolveForPath(resolved, opts?.cwd, signal);
      const result: any = await unaryGuest(
        { binding },
        "stat",
        { path: resolved, noFollow: true },
        signal,
      );
      if (!result?.exists) return undefined;
      return {
        version: guestVersion(result),
        type: result.isSymlink
          ? "symlink"
          : result.isDir
          ? "directory"
          : "file",
        ...(result.size !== undefined && result.size !== null
          ? { size: Number(result.size) }
          : {}),
      };
    },
    writeText: async (
      target: any,
      content: string,
      expected?: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("write", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "write");
        throwIfAborted(signal, "write");
        return await requireHostFs().writeText(
          target,
          content,
          expected,
          signal,
        );
      }
      throwIfAborted(signal, "write");
      // The stat, the guard, and the write are one critical section: a second
      // mutation of this path waits here instead of observing the same version
      // and overwriting this one. Different paths never share the lock.
      return await withTargetLock(target.targetKey, async () => {
        const current = await guestStatResponse(target, signal);
        if (current.exists && current.isDir) {
          throw fsError(
            "FS_NOT_REGULAR_FILE",
            `cannot write "${target.displayPath}": not a regular file`,
          );
        }
        const currentVersion = current.exists
          ? guestVersion(current)
          : undefined;
        if (expected?.kind === "replaceIfVersion") {
          // A file that is gone is a new file: creating it destroys nothing, so
          // this backend creates it (the decision reports that as missing).
          // (The harness's fs-local reports FS_STALE_VERSION here; a path the
          // session read and something else removed must stay writable, so the
          // container tools create it.)
          if (guardDecision(expected.version, currentVersion) === "stale") {
            throw fsError(
              "FS_STALE_VERSION",
              `cannot write "${target.displayPath}": file changed since it was read`,
            );
          }
        } else if (expected?.kind === "createIfAbsent" && current.exists) {
          throw fsError(
            "FS_NOT_OBSERVED",
            `cannot overwrite existing "${target.displayPath}" without reading it first`,
          );
        }
        // The basis is gated on both sides: an incoming or existing file at or
        // above the limit yields `before: null` and the consumer falls back to a
        // whole-file diff, so writing one byte into a huge file does not read the
        // whole file back just for presentation. Both sides are LF-normalized so
        // a CRLF overwrite does not read as every line changed.
        const rawBasis = current.exists &&
            Buffer.byteLength(content, "utf8") < DIFF_BASIS_MAX_BYTES &&
            Number(current.size ?? 0) < DIFF_BASIS_MAX_BYTES
          ? await readDiffBasis(target, signal)
          : null;
        const before = rawBasis === null
          ? null
          : normalizeLineEndings(rawBasis);
        await writeGuestFile(
          target.binding,
          target.targetKey,
          content,
          { create: true, truncate: true },
          signal,
        );
        const after = await guestStatResponse(target, signal);
        return {
          operation: current.exists ? "update" : "create",
          version: guestVersion(after),
          before,
          after: normalizeLineEndings(content),
        };
      });
    },
    writeBytes: async (
      target: any,
      data: Uint8Array,
      expected?: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("write", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "write");
        throwIfAborted(signal, "write");
        return await requireHostFs().writeBytes(
          target,
          data,
          expected,
          signal,
        );
      }
      throwIfAborted(signal, "write");
      return await withTargetLock(target.targetKey, async () => {
        const current = await guestStatResponse(target, signal);
        if (current.exists && current.isDir) {
          throw fsError(
            "FS_NOT_REGULAR_FILE",
            `cannot write "${target.displayPath}": not a regular file`,
          );
        }
        const currentVersion = current.exists
          ? guestVersion(current)
          : undefined;
        if (expected?.kind === "replaceIfVersion") {
          if (guardDecision(expected.version, currentVersion) === "stale") {
            throw fsError(
              "FS_STALE_VERSION",
              `cannot write "${target.displayPath}": file changed since it was read`,
            );
          }
        } else if (expected?.kind === "createIfAbsent" && current.exists) {
          throw fsError(
            "FS_NOT_OBSERVED",
            `cannot overwrite existing "${target.displayPath}" without reading it first`,
          );
        }
        await writeGuestFile(
          target.binding,
          target.targetKey,
          data,
          { create: true, truncate: true },
          signal,
        );
        const after = await guestStatResponse(target, signal);
        return {
          operation: current.exists ? "update" : "create",
          version: guestVersion(after),
        };
      });
    },
    patchText: async (
      target: any,
      hunks: readonly PatchHunk[],
      expected?: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("patch", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "patch");
        throwIfAborted(signal, "patch");
        return await requireHostFs().patchText(
          target,
          hunks,
          expected,
          signal,
        );
      }
      throwIfAborted(signal, "patch");
      return await withTargetLock(target.targetKey, async () => {
        await requireGuestFile(target, "patch", expected?.version, signal);
        const raw = await readGuestText(target, signal);
        const before = normalizeLineEndings(raw);
        const lineEndings = detectLineEndings(raw);
        const applied = applyHunks(before, hunks);
        if (!applied.ok) {
          throw fsError(
            "FS_PATCH_MISMATCH",
            `cannot patch "${target.displayPath}": hunk at patch line ${applied.failure.hunkLineNumber} (${applied.failure.stage}) does not match`,
          );
        }
        const after = applied.after;
        await writeGuestFile(
          target.binding,
          target.targetKey,
          restoreLineEndings(after, lineEndings),
          { create: true, truncate: true },
          signal,
        );
        const afterInfo = await guestStatResponse(target, signal);
        return {
          version: guestVersion(afterInfo),
          before,
          after,
        };
      });
    },
    deleteFile: async (
      target: any,
      expected?: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("delete", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "delete");
        throwIfAborted(signal, "delete");
        return await requireHostFs().deleteFile(target, expected, signal);
      }
      throwIfAborted(signal, "delete");
      return await withTargetLock(target.targetKey, async () => {
        await requireGuestFile(target, "delete", expected?.version, signal);
        const before = await beforeBasis(target, signal);
        await unaryGuest(target, "delete", {
          path: target.targetKey,
          recursive: false,
        }, signal);
        return { before };
      });
    },
    moveFile: async (
      source: any,
      destination: any,
      options: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("move", source);
      const sourceHost = isHostTarget(source);
      const destinationHost = isHostTarget(destination);
      if (sourceHost || destinationHost) {
        if (!sourceHost || !destinationHost) {
          throw fsError(
            "FS_IO_ERROR",
            `cannot move "${source.displayPath}" to "${destination.displayPath}": source and destination are in different filesystems`,
          );
        }
        rejectHostInTool(source, "move");
        rejectHostInTool(destination, "move");
        return await requireHostFs().moveFile(
          source,
          destination,
          options,
          signal,
        );
      }
      if (source.targetKey === destination.targetKey) {
        throw fsError(
          "FS_SAME_TARGET",
          `cannot move "${source.displayPath}" to itself`,
        );
      }
      throwIfAborted(signal, "move");
      const sourceKey = String(source.targetKey);
      const destinationKey = String(destination.targetKey);
      const [firstKey, secondKey] = [sourceKey, destinationKey].sort();
      return await withTargetLock(
        firstKey,
        () =>
          withTargetLock(secondKey, async () => {
            const sourceInfo = await requireGuestFile(
              source,
              "move",
              options?.expectedSource?.version,
              signal,
            );
            const raw = await readGuestText(source, signal);
            const before = normalizeLineEndings(raw);
            const lineEndings = detectLineEndings(raw);
            let after = before;
            if (options?.hunks !== undefined) {
              const applied = applyHunks(before, options.hunks);
              if (!applied.ok) {
                throw fsError(
                  "FS_PATCH_MISMATCH",
                  `cannot patch "${source.displayPath}": hunk at patch line ${applied.failure.hunkLineNumber} (${applied.failure.stage}) does not match`,
                );
              }
              after = applied.after;
            }
            const existingDestination = await checkGuestDestination(
              destination,
              options?.expectedDestination,
              signal,
            );
            const destinationBefore = existingDestination !== undefined
              ? await beforeBasis(destination, signal)
              : null;
            const binding = destination.binding ?? source.binding ??
              sourceInfo.binding;
            if (binding === undefined) {
              throw fsError(
                "FS_IO_ERROR",
                `cannot move "${source.displayPath}": the destination has no container binding`,
              );
            }
            await writeGuestFile(
              binding,
              destination.targetKey,
              restoreLineEndings(after, lineEndings),
              { create: true, truncate: true },
              signal,
            );
            const afterInfo = await guestStatResponse(destination, signal);
            const destinationOutcome = {
              operation: existingDestination === undefined
                ? "create"
                : "update",
              version: guestVersion(afterInfo),
              before: destinationBefore,
              after,
            };
            const sourceBefore = Buffer.byteLength(before, "utf8") <
                DIFF_BASIS_MAX_BYTES
              ? before
              : null;
            try {
              await unaryGuest(source, "delete", {
                path: source.targetKey,
                recursive: false,
              }, signal);
              return {
                sourceBefore,
                destination: destinationOutcome,
                sourceDeleted: true,
              };
            } catch (error) {
              const message = error instanceof Error
                ? error.message
                : String(error);
              const code = (error as { code?: unknown })?.code ===
                  grpcStatus.PERMISSION_DENIED
                ? "FS_PERMISSION_DENIED"
                : "FS_IO_ERROR";
              return {
                sourceBefore,
                destination: destinationOutcome,
                sourceDeleted: false,
                sourceFailure: {
                  code,
                  message: `cannot delete "${source.displayPath}": ${message}`,
                },
              };
            }
          }),
      );
    },
    stat: async (target: any, signal?: AbortSignal) => {
      if (isHostTarget(target)) {
        rejectHostInTool(target, "stat");
        return await requireHostFs().stat(target, signal);
      }
      rejectGuestInSkillScope("stat");
      return await guestStat(target, signal);
    },
    listDir: async (target: any, signal?: AbortSignal) => {
      if (isHostTarget(target)) {
        rejectHostInTool(target, "list");
        return delegatedEntries(
          await requireHostFs().listDir(target, signal),
        );
      }
      rejectGuestInSkillScope("list");
      const response: any = await unaryGuest(
        target,
        "readDir",
        { path: target.targetKey },
        signal,
      );
      const entries: any[] = Array.isArray(response?.entries)
        ? response.entries
        : [];
      return entries.map((entry: any) => {
        const childKey = join(target.targetKey, entry.name);
        // Prefer the guest-reported followed type; fall back to the directory
        // bit for an agent that predates the field.
        const type = entry.type === "file" ||
            entry.type === "directory" ||
            entry.type === "other"
          ? entry.type
          : entry.isDir
          ? "directory"
          : "file";
        return {
          name: entry.name,
          type,
          target: {
            targetKey: childKey,
            displayPath: childKey,
            binding: target.binding,
          },
          ...(type === "file" &&
              entry.size !== undefined &&
              entry.size !== null
            ? { size: Number(entry.size) }
            : {}),
        };
      });
    },
    mkdir: async (target: any, parents = true) => {
      rejectSkillMutation("create", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "create");
        throw fsError(
          "FS_IO_ERROR",
          "the host filesystem provider does not expose directory creation",
        );
      }
      return await unaryGuest(target, "mkdir", {
        path: target.targetKey,
        parents,
      });
    },
    remove: async (target: any, recursive = false) => {
      rejectSkillMutation("remove", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "remove");
        throw fsError(
          "FS_IO_ERROR",
          "the host filesystem provider does not expose recursive removal",
        );
      }
      return await unaryGuest(target, "delete", {
        path: target.targetKey,
        recursive,
      });
    },
    editText: async (
      target: any,
      edit: any,
      expected?: any,
      signal?: AbortSignal,
    ) => {
      rejectSkillMutation("edit", target);
      if (isHostTarget(target)) {
        rejectHostInTool(target, "edit");
        throwIfAborted(signal, "edit");
        return await requireHostFs().editText(
          target,
          edit,
          expected,
          signal,
        );
      }
      throwIfAborted(signal, "edit");
      // stat → check → read → write is one critical section, like writeText:
      // overlapping edits of this path queue here rather than both matching
      // against the same version.
      return await withTargetLock(target.targetKey, async () => {
        const current = await guestStatResponse(target, signal);
        const currentVersion = current.exists
          ? guestVersion(current)
          : undefined;
        const decision = guardDecision(expected?.version, currentVersion);
        if (decision === "missing") {
          // A file removed after it was read is gone rather than stale; report
          // the harness's not-found code, the one its read tool also uses.
          throw fsError(
            "FS_NOT_FOUND",
            `cannot edit "${target.displayPath}": not found`,
          );
        }
        if (current.isDir) {
          throw fsError(
            "FS_NOT_REGULAR_FILE",
            `cannot edit "${target.displayPath}": not a regular file`,
          );
        }
        if (decision === "stale") {
          throw fsError(
            "FS_STALE_VERSION",
            `cannot edit "${target.displayPath}": file changed since it was read`,
          );
        }
        const raw = await readGuestText(target, signal);
        const before = normalizeLineEndings(raw);
        const lineEndings = detectLineEndings(raw);
        const oldNorm = normalizeLineEndings(
          typeof edit.oldString === "string" ? edit.oldString : "",
        );
        if (oldNorm.length === 0) {
          throw fsError(
            "FS_EDIT_NOT_FOUND",
            "old_string must be a non-empty string",
          );
        }
        const newNorm = normalizeLineEndings(
          typeof edit.newString === "string" ? edit.newString : "",
        );
        const occurrences = before.split(oldNorm).length - 1;
        if (occurrences === 0) {
          throw fsError(
            "FS_EDIT_NOT_FOUND",
            `old_string was not found in "${target.displayPath}"`,
          );
        }
        if (!edit.replaceAll && occurrences > 1) {
          throw fsError(
            "FS_AMBIGUOUS_EDIT",
            `old_string matched ${occurrences} times in "${target.displayPath}"; provide a more specific old_string or set replace_all to true`,
          );
        }
        const after = before.split(oldNorm).join(newNorm);
        await writeGuestFile(
          target.binding,
          target.targetKey,
          restoreLineEndings(after, lineEndings),
          { create: true, truncate: true },
          signal,
        );
        const afterInfo = await guestStatResponse(target, signal);
        return {
          version: guestVersion(afterInfo),
          before,
          after,
        };
      });
    },
    watch: (
      target: any,
      changed: (error?: Error) => void,
      signal?: AbortSignal,
    ): Promise<() => Promise<void>> => {
      if (isHostTarget(target)) {
        try {
          rejectHostInTool(target, "watch");
        } catch (error) {
          return Promise.reject(error);
        }
        return requireHostFs().watch(
          target,
          changed,
          signal ?? new AbortController().signal,
        );
      }
      try {
        rejectGuestInSkillScope("watch");
      } catch (error) {
        return Promise.reject(error);
      }
      // Watching would need a watcher inside each workspace's container (inotify
      // in the guest, or host-side polling of every open tree node), and every
      // container here is remote and disposable. Report the seam's typed
      // "unsupported" failure instead, as the harness's SSH provider does: the
      // workspace file tree then refreshes on demand rather than live. `changed`
      // is never called — the promise rejects before a watcher becomes active.
      throwIfAborted(signal, "watch");
      return Promise.reject(
        fsError(
          "FS_IO_ERROR",
          "Filesystem watching is not supported by this provider.",
        ),
      );
    },
  };
}
