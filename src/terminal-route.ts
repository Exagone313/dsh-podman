// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// The browser-facing terminal routes. They are served below the harness API
// path, so the carrier applies its Host/Origin fence and browser authentication
// before any handler runs; the handlers themselves only speak the terminal
// protocol declared in client/terminal-protocol.ts.

import {
  TERMINAL_PATH,
  TERMINAL_RETAINED_PATH,
  TERMINAL_SHELLS_PATH,
  TERMINAL_TARGET_PATH,
  type TerminalControl,
  type TerminalFrame,
  type TerminalOpenQuery,
  type TerminalTargetView,
  WORKSPACE_PENDING_CODE,
} from "./client/terminal-protocol.js";
import { discoverShells } from "./terminal-shells.js";
import { type TerminalSessions } from "./terminal-sessions.js";
import { type WorkspaceResolver, workspaceSlug } from "./workspace-binding.js";
import { workspaceDirectory } from "./workspace-environment.js";

const MIN_COLS = 2;
const MAX_COLS = 500;
const MIN_ROWS = 1;
const MAX_ROWS = 200;
// A page load may ask before the session or its workspace has registered: the
// target route can wait for it, but only within this budget and by polling at
// this interval.
const MAX_TARGET_WAIT_MS = 5_000;
const TARGET_POLL_INTERVAL_MS = 100;

function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function integer(
  raw: string | null,
  min: number,
  max: number,
): number | undefined {
  if (raw === null || raw === "") return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) return undefined;
  return value;
}

// How long the target route may wait for the session's workspace. Absent or
// malformed means no wait; the maximum bounds one browser request.
function targetWait(raw: string | null): number {
  if (raw === null || raw === "") return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.min(Math.floor(value), MAX_TARGET_WAIT_MS);
}

// Sleep between polls, cut short when the browser goes away.
function targetDelay(ms: number, signal: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    }
    signal.addEventListener("abort", done, { once: true });
  });
}

function sessionOf(ctx: any, sessionId: string): any {
  return ctx?.get?.("sessions")?.get?.(sessionId);
}

function sessionHeaderCwd(ctx: any, sessionId: string): string | undefined {
  const cwd = sessionOf(ctx, sessionId)?.header?.cwd;
  return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
}

function projectNameOf(projectsRoot: string, path: string): string {
  return path.startsWith(`${projectsRoot}/`)
    ? path.slice(projectsRoot.length + 1)
    : path;
}

// workspaceSlugByProjectName resolves an explicitly requested workspace by its
// project name. A shared main directory makes the name ambiguous; the session's
// own workspace is always selected by session id instead.
function workspaceSlugByProjectName(
  workspaceRegistry: any,
  projectsRoot: string,
  projectName: string,
): string {
  const matches = (workspaceRegistry?.list?.() ?? []).filter((workspace: any) =>
    projectNameOf(
      projectsRoot,
      workspaceDirectory(workspaceRegistry, workspace),
    ) === projectName
  );
  if (matches.length === 0) {
    throw new Error(`unknown workspace ${JSON.stringify(projectName)}`);
  }
  if (matches.length > 1) {
    throw new Error(
      `workspace name ${
        JSON.stringify(projectName)
      } is ambiguous: multiple workspaces share this directory`,
    );
  }
  return workspaceSlug(matches[0].id);
}

// The workspace's mirrored path under the projects root, or the session's own
// effective working directory. A request naming the session's workspace opens
// in the session working directory, which may be a sibling mount or a
// subdirectory; a request naming a different workspace keeps that workspace.
function workspaceCwd(
  ctx: any,
  workspaceRegistry: any,
  projectsRoot: string,
  projectName: string,
  sessionId: string,
): string | undefined {
  const session = sessionOf(ctx, sessionId);
  const current = ctx?.get?.("workingDirectory")?.get?.(session);
  const working = typeof current === "string" && current !== ""
    ? current
    : undefined;
  const header = sessionHeaderCwd(ctx, sessionId);
  if (projectName !== "") {
    for (const workspace of workspaceRegistry?.list?.() ?? []) {
      const path = workspaceDirectory(workspaceRegistry, workspace);
      if (projectNameOf(projectsRoot, path) !== projectName) continue;
      return header !== undefined &&
          projectNameOf(projectsRoot, header) === projectName
        ? working ?? path
        : path;
    }
    return undefined;
  }
  return working ?? header;
}

// The workspace one session runs in, resolved from the session id it belongs
// to. The workspace registry accounts sessions by id, so shared directories do
// not make this ambiguous. Everything the client needs about the target comes
// from here, so the browser never reads harness Session internals.
function sessionWorkspace(
  ctx: any,
  workspaceRegistry: any,
  projectsRoot: string,
  sessionId: string,
): TerminalTargetView | undefined {
  const cwd = ctx?.get?.("sessions")?.get?.(sessionId)?.header?.cwd;
  if (typeof cwd !== "string" || cwd === "") return undefined;
  if (typeof workspaceRegistry?.resolveBySession !== "function") {
    return undefined;
  }
  const workspace = workspaceRegistry.resolveBySession(sessionId);
  if (workspace === undefined) return undefined;
  const path = workspaceDirectory(workspaceRegistry, workspace);
  const projectName = path.startsWith(`${projectsRoot}/`)
    ? path.slice(projectsRoot.length + 1)
    : path;
  return { workspace: projectName, workspaceSlug: workspaceSlug(workspace.id) };
}

async function handleTarget(
  request: Request,
  ctx: any,
  resolver: WorkspaceResolver,
  workspaceRegistry: any,
): Promise<Response> {
  const url = new URL(request.url);
  const sessionId = url.searchParams.get("sessionId") ?? "";
  // Missing ids are misuse, never retried; an unresolvable session may only be
  // one that is still registering.
  if (sessionId === "") return json(400, { error: "sessionId is required" });
  const projectsRoot = resolver.getConfig().projectsRoot;
  const deadline = Date.now() + targetWait(url.searchParams.get("wait"));
  for (;;) {
    const target = sessionWorkspace(
      ctx,
      workspaceRegistry,
      projectsRoot,
      sessionId,
    );
    if (target !== undefined) return json(200, target);
    const remaining = deadline - Date.now();
    if (remaining <= 0 || request.signal.aborted) break;
    await targetDelay(
      Math.min(TARGET_POLL_INTERVAL_MS, remaining),
      request.signal,
    );
  }
  return json(409, {
    error: "Cannot determine this session's workspace",
    code: WORKSPACE_PENDING_CODE,
  });
}

function controlOf(body: any): TerminalControl | undefined {
  if (typeof body?.terminalId !== "string" || body.terminalId === "") {
    return undefined;
  }
  const terminalId = body.terminalId;
  switch (body.kind) {
    case "input":
      return typeof body.data === "string"
        ? { terminalId, kind: "input", data: body.data }
        : undefined;
    case "resize": {
      const cols = integer(String(body.cols ?? ""), MIN_COLS, MAX_COLS);
      const rows = integer(String(body.rows ?? ""), MIN_ROWS, MAX_ROWS);
      return cols === undefined || rows === undefined
        ? undefined
        : { terminalId, kind: "resize", cols, rows };
    }
    case "rename":
      return typeof body.title === "string" && body.title.trim() !== ""
        ? { terminalId, kind: "rename", title: body.title.trim().slice(0, 120) }
        : undefined;
    case "close":
      return { terminalId, kind: "close" };
    default:
      return undefined;
  }
}

async function bindingFor(
  resolver: WorkspaceResolver,
  sessionId: string,
  workspaceSlugValue: string,
  headerCwd: string,
  cwd: string,
  container: string,
  signal: AbortSignal,
) {
  if (sessionId !== "") {
    if (container === "" || container === "default") {
      return await resolver.resolveSessionDirectory(
        headerCwd,
        cwd,
        signal,
        sessionId,
      );
    }
    return await resolver.containerBindingForSession(
      headerCwd,
      cwd,
      container,
      signal,
      sessionId,
    );
  }
  // The shells endpoint may query a named workspace before a session id is
  // present; the workspace slug is still an explicit identity.
  return await resolver.resolveWorkspaceBySlug(
    workspaceSlugValue,
    container === "" ? "default" : container,
    signal,
  );
}

async function handleOpen(
  request: Request,
  ctx: any,
  resolver: WorkspaceResolver,
  sessions: TerminalSessions,
  workspaceRegistry: any,
): Promise<Response> {
  const url = new URL(request.url);
  let options: TerminalOpenQuery & {
    cwd: string;
    headerCwd: string;
    reopen: boolean;
    signal: AbortSignal;
  };
  try {
    const sessionId = url.searchParams.get("sessionId") ?? "";
    const tabId = url.searchParams.get("tabId") ?? "";
    const workspace = url.searchParams.get("workspace") ?? "";
    const container = url.searchParams.get("container") ?? "";
    const shell = url.searchParams.get("shell") ?? "";
    const cols = integer(url.searchParams.get("cols"), MIN_COLS, MAX_COLS);
    const rows = integer(url.searchParams.get("rows"), MIN_ROWS, MAX_ROWS);
    if (
      sessionId === "" || tabId === "" || shell === "" || !shell.startsWith("/")
    ) {
      throw new Error("sessionId, tabId and an absolute shell are required");
    }
    if (cols === undefined || rows === undefined) {
      throw new Error(
        `cols must be ${MIN_COLS}..${MAX_COLS} and rows ${MIN_ROWS}..${MAX_ROWS}`,
      );
    }
    const cwd = workspaceCwd(
      ctx,
      workspaceRegistry,
      resolver.getConfig().projectsRoot,
      workspace,
      sessionId,
    );
    if (cwd === undefined) {
      throw new Error(`unknown workspace ${JSON.stringify(workspace)}`);
    }
    const header = sessionHeaderCwd(ctx, sessionId);
    const projectsRoot = resolver.getConfig().projectsRoot;
    const sameSessionWorkspace = workspace === "" ||
      (header !== undefined &&
        projectNameOf(projectsRoot, header) === workspace);
    const explicitWorkspaceSlug = sameSessionWorkspace
      ? undefined
      : workspaceSlugByProjectName(workspaceRegistry, projectsRoot, workspace);
    const headerCwd = sameSessionWorkspace ? header ?? cwd : cwd;
    options = {
      sessionId,
      tabId,
      workspace,
      cwd,
      headerCwd,
      ...(explicitWorkspaceSlug !== undefined
        ? { workspaceSlug: explicitWorkspaceSlug }
        : {}),
      container,
      shell,
      cols,
      rows,
      reopen: url.searchParams.get("reopen") === "1",
      signal: request.signal,
    };
  } catch (error) {
    return json(400, { error: message(error) });
  }
  let prepared;
  try {
    prepared = await sessions.prepare(options);
  } catch (error) {
    return json(400, { error: message(error) });
  }
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      const write = (frame: TerminalFrame): void => {
        try {
          controller.enqueue(encoder.encode(`${JSON.stringify(frame)}\n`));
        } catch {
          // The consumer is gone; the request signal releases the attachment.
        }
      };
      const detach = sessions.listen(
        prepared.terminalId,
        write,
        request.signal,
        prepared.snapshot,
      );
      request.signal.addEventListener("abort", () => {
        detach();
        try {
          controller.close();
        } catch {
          // Already closed by the consumer.
        }
      }, { once: true });
    },
  });
  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson",
      "cache-control": "no-store",
    },
  });
}

async function handleControl(
  request: Request,
  sessions: TerminalSessions,
): Promise<Response> {
  let body: any;
  try {
    body = await request.json();
  } catch {
    return json(400, { error: "invalid terminal control" });
  }
  const control = controlOf(body);
  if (control === undefined) {
    return json(400, { error: "unknown terminal control" });
  }
  return sessions.control(control)
    ? json(200, { ok: true })
    : json(404, { error: "unknown terminal" });
}

async function handleShells(
  request: Request,
  ctx: any,
  resolver: WorkspaceResolver,
  workspaceRegistry: any,
): Promise<Response> {
  const url = new URL(request.url);
  const workspace = url.searchParams.get("workspace") ?? "";
  const container = url.searchParams.get("container") ?? "";
  const sessionId = url.searchParams.get("sessionId") ?? "";
  const cwd = workspaceCwd(
    ctx,
    workspaceRegistry,
    resolver.getConfig().projectsRoot,
    workspace,
    sessionId,
  );
  if (cwd === undefined) {
    return json(400, {
      error: `unknown workspace ${JSON.stringify(workspace)}`,
    });
  }
  try {
    const header = sessionHeaderCwd(ctx, sessionId);
    const projectsRoot = resolver.getConfig().projectsRoot;
    const sameSessionWorkspace = sessionId !== "" && (workspace === "" ||
      (header !== undefined &&
        projectNameOf(projectsRoot, header) === workspace));
    const explicitWorkspaceSlug = sameSessionWorkspace
      ? undefined
      : workspaceSlugByProjectName(workspaceRegistry, projectsRoot, workspace);
    const headerCwd = sameSessionWorkspace ? header ?? cwd : cwd;
    const binding = await bindingFor(
      resolver,
      sameSessionWorkspace ? sessionId : "",
      explicitWorkspaceSlug ?? workspace,
      headerCwd,
      cwd,
      container,
      request.signal,
    );
    return json(200, {
      shells: await discoverShells(binding, cwd, request.signal),
    });
  } catch (error) {
    return json(502, { error: message(error) });
  }
}

function handleRetained(
  request: Request,
  sessions: TerminalSessions,
): Response {
  const sessionId = new URL(request.url).searchParams.get("sessionId") ?? "";
  if (sessionId === "") return json(400, { error: "sessionId is required" });
  return json(200, { terminals: sessions.retained(sessionId) });
}

/**
 * Register the terminal routes on the connection service.
 * @param ctx - plugin host context carrying the connection service.
 * @param resolver - workspace/container resolver.
 * @param sessions - live terminal registry.
 * @param workspaceRegistry - the harness workspace registry, when present.
 */
export function registerTerminalRoutes(
  ctx: any,
  resolver: WorkspaceResolver,
  sessions: TerminalSessions,
  workspaceRegistry?: any,
): void {
  ctx.inject(["connection"], (connectionCtx: any) => {
    connectionCtx.connection.fetch.register({
      path: TERMINAL_PATH,
      methods: ["GET", "POST"],
      requestBody: "buffered",
      fetch: (request: Request) =>
        request.method === "POST"
          ? handleControl(request, sessions)
          : handleOpen(request, ctx, resolver, sessions, workspaceRegistry),
    });
    connectionCtx.connection.fetch.register({
      path: TERMINAL_SHELLS_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: (request: Request) =>
        handleShells(request, ctx, resolver, workspaceRegistry),
    });
    connectionCtx.connection.fetch.register({
      path: TERMINAL_TARGET_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: (request: Request) =>
        handleTarget(request, ctx, resolver, workspaceRegistry),
    });
    connectionCtx.connection.fetch.register({
      path: TERMINAL_RETAINED_PATH,
      methods: ["GET"],
      requestBody: "buffered",
      fetch: (request: Request) => handleRetained(request, sessions),
    });
  });
}
