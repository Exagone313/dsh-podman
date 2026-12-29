// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// The tool-execution scope marks every call made on behalf of a model tool.
// Providers read it to choose the container route deterministically instead of
// inferring intent from a path or from whether a workspace happens to exist.
import { AsyncLocalStorage } from "node:async_hooks";

export type ToolFsRoute = "container" | "host-read-only";

export interface ToolExecutionContext {
  readonly sessionId?: string;
  readonly callId?: string;
  // Which filesystem world this tool executes against. Omitted on a tool
  // dispatch means "container"; undefined outside any tool execution.
  readonly fsRoute?: ToolFsRoute;
}

const storage = new AsyncLocalStorage<ToolExecutionContext>();

export function runInToolExecution<T>(
  context: ToolExecutionContext,
  run: () => T,
): T {
  return storage.run(context, run);
}

export function activeToolExecution(): ToolExecutionContext | undefined {
  return storage.getStore();
}

export function activeToolFsRoute(): ToolFsRoute | undefined {
  const active = storage.getStore();
  if (active === undefined) return undefined;
  return active.fsRoute ?? "container";
}

// activeToolSessionId returns the session of the enclosing tool execution, or
// undefined when no tool is executing. A tool execution that carries no session
// is an error: tools must never fall back to the host filesystem or guess a
// workspace from a path.
export function activeToolSessionId(): string | undefined {
  const active = storage.getStore();
  if (active === undefined) return undefined;
  if (typeof active.sessionId !== "string" || active.sessionId === "") {
    throw new Error("the tool execution has no session context");
  }
  return active.sessionId;
}

// sessionIdOfToolAgent extracts the owning session id from a tool execution's
// agent. The agent-loop sets this on every tool call it dispatches.
export function sessionIdOfToolAgent(agent: any): string | undefined {
  const session = agent?.session;
  if (typeof session?.id === "string" && session.id !== "") return session.id;
  if (typeof agent?.id === "string" && agent.id !== "") return agent.id;
  return undefined;
}
