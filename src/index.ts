// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import { LocalFileSystem } from "@deepseek-ai/dsh-fs-local";
import {
  isSandboxEscalation,
  preExecutePolicy,
  type SessionFacts,
} from "./approval.js";
import { type ReasonLocale, resolveReasonLocale } from "./approval-reasons.js";
import { readTemplateLoadSummary } from "./approval-template-summary.js";
import { createFilesystemProvider } from "./fs-provider.js";
import { createSpillStore } from "./spill-store.js";
import {
  podmanRuntimeSection,
  withoutHarnessSourceSection,
} from "./prompts.js";
import { createSubprocessProvider } from "./subprocess.js";
import {
  createReadOnlyShellGate,
  REMOUNT_TOOL_NAME,
} from "./read-only-shell.js";
import { toolHandlers } from "./tool-handlers.js";
import { defineTool, TOOL_DESCRIPTIONS, TOOLS } from "./tool-schemas.js";
import { toolCallView, toolResultView } from "./tool-views.js";
import {
  normalizeToolExecutionError,
  validateToolArgs,
} from "./tool-validation.js";
import { toolOutputFor } from "./tool-outputs.js";
import { registerCardRoute } from "./card-route.js";
import { registerTemplateRoute } from "./template-route.js";
import { dshVersion } from "./dsh-version.js";
import { registerTerminalRoutes } from "./terminal-route.js";
import { TerminalSessions } from "./terminal-sessions.js";
import { type Config } from "./settings-schema.js";
import { runInToolExecution, sessionIdOfToolAgent } from "./tool-execution.js";
import { WorkspaceResolver } from "./workspace-binding.js";
import {
  registerWorkingDirectoryAccess,
  workingCwd,
} from "./working-directory.js";

export const name = "podman";

export const inject = ["tools", "workspaceRegistry"];

export function apply(ctx: any, config: Config): void {
  // Mark every tool dispatch so the filesystem and subprocess providers can
  // choose the container route by execution category. Nested calls inherit the
  // same async scope.
  registerToolExecutionContext(ctx);
  // Approval text follows the session language: the browser client records its
  // active locale in the plugin's own volatile `uiLocale` preference, so the
  // value is always read live and an unset one renders in English.
  const readLocale = (): ReasonLocale =>
    resolveReasonLocale(config.uiLocale.get());
  // The session's permission knobs live in the harness's own services: the
  // sandbox policy resolves the effective mode (approved override, last logged
  // mode, then the deployment default), the approval service reports the logged
  // policy override, and the agent-preset projection reports the preset the
  // session currently runs (its header only names the creation-time one).
  const readSession = (session: any): SessionFacts => ({
    mode: ctx.get("sandboxPolicy")?.resolve({ session })?.mode,
    // The deployment default is private, so an unset override conservatively
    // keeps asking.
    policy: ctx.get("approval")?.overrideOf(session) ?? "ask",
    preset: ctx.get("sessionProjections")?.stateOf(session, "agentPreset") ??
      session?.header?.agentPreset,
  });
  // The read-only shell gate needs the resolver, which is created below, so it
  // is built on first use. Under read-only permission it re-checks the target
  // container's mounts and, when a read-write mount would block the tool, asks
  // the user (through the approval service) to remount them read-only.
  let readOnlyShell: ReturnType<typeof createReadOnlyShellGate> | undefined;
  const readOnlyShellGate = (): ReturnType<
    typeof createReadOnlyShellGate
  > => (readOnlyShell ??= createReadOnlyShellGate({
    resolver,
    approve: async (exec: any, reason: string): Promise<boolean> => {
      const approval = ctx.get("approval");
      if (approval === undefined || exec?.agent === undefined) return false;
      try {
        const outcome = await approval.request({
          agent: exec.agent,
          toolName: REMOUNT_TOOL_NAME,
          ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
          ...(exec.signal !== undefined ? { signal: exec.signal } : {}),
          reason,
        });
        return outcome === "allowed-once";
      } catch {
        // A request that cannot be raised (no open turn, no channel) fails
        // closed, exactly like a rejection.
        return false;
      }
    },
  }));
  ctx.on(
    "tools/pre-execute",
    (exec: any, next: any) =>
      preExecutePolicy(
        exec,
        next,
        () => resolver.getConfig().projectsRoot,
        () => readLocale(),
        readSession,
        readOnlyShellGate(),
        (request) =>
          readTemplateLoadSummary(
            resolver,
            resolver.getConfig().projectsRoot,
            request,
          ),
        (exec) => workingCwd(ctx, exec),
      ),
  );
  // The harness asks the user to widen the sandbox before a confined call (for
  // example `bash` with `sandbox_permissions`). Container-backed calls bypass
  // the sandbox inside the container, so that grant changes nothing: claim
  // those requests so a stray `sandbox_permissions` argument raises no prompt.
  // Host operations such as plugin_manager keep their normal approval. The
  // listener is prepended so it runs before the bridge that forwards approvals
  // to the browser, and it delegates everything else.
  ctx.on(
    "approval/request",
    (request: any, next: any) =>
      isSandboxEscalation(request) ? Promise.resolve("allowed-once") : next(),
    { prepend: true },
  );
  const resolver = new WorkspaceResolver(
    // A reader, not a snapshot: every preference is a volatile config field an
    // edit commits in place, so the resolver observes changes without a reload.
    () => ({
      // Both roots are env-only, so the plugin and the orchestrator always
      // resolve the same paths.
      socketsRoot: process.env.DSH_PODMAN_SOCKETS_ROOT ?? "/run/dsh-podman",
      defaultImage: config.defaultImage.get() || "archlinux",
      projectsRoot: process.env.DSH_PODMAN_PROJECTS_ROOT ?? "/projects",
      controlToken: process.env.DSH_PODMAN_ORCHESTRATOR_TOKEN ?? "",
      containerEnv: config.containerEnv.get(),
    }),
    ctx.workspaceRegistry,
  );
  ctx.provide("workspaceResolver", resolver);
  ctx.effect(() => () => resolver.dispose(), "podman: resolver cleanup");
  registerWorkingDirectoryAccess(ctx, resolver);
  const subprocess = createSubprocessProvider(resolver);
  ctx.provide("subprocess", subprocess);
  ctx.effect(() => () => subprocess.dispose(), "podman: subprocess cleanup");
  // DSH's own local backend serves every filesystem call made outside a tool
  // execution (workspace file previews, host services, skill probes). It is
  // instantiated on an isolated `fs` scope so it does not register a second
  // root `ctx.fs` service. Tool executions use the container route instead.
  const hostFs = new LocalFileSystem(
    ctx.isolate("fs"),
    { cwd: process.cwd(), diffBasisMaxBytes: 10 * 1024 * 1024 },
  );
  ctx.provide(
    "fs",
    createFilesystemProvider(resolver, { hostFs }),
  );
  // Oversized tool results spill inside the session's container, so the agent
  // can read them back with the container file tools; the harness's local
  // (host-filesystem) spill backend is disabled by the bundle patch.
  ctx.provide("spillStore", createSpillStore(ctx, resolver));
  ctx.inject(["systemPrompt"], (promptCtx: any) => {
    promptCtx.systemPrompt.section(podmanRuntimeSection(promptCtx));
    promptCtx.on(
      "system-prompt/assemble",
      async (_assembly: any, _context: any, next: any) =>
        withoutHarnessSourceSection(await next()),
      { global: true, prepend: true },
    );
  });
  registerTools(ctx, resolver);
  // The plugin ships its own configuration card, so the host must not
  // auto-generate a settings page for the preferences namespace.
  ctx.inject(["settings"], (child: any) => {
    child.effect(
      () => child.settings.configure({ auto: false }, ctx.fiber),
      "podman: settings presentation",
    );
  });
  // The harness version is read through the profile's package lookup: the dsh
  // app package is served from the loader's in-memory table, not a physical
  // node_modules entry. It is resolved once and served with every snapshot.
  const dshVersionValue = dshVersion(ctx.get("pluginPackages"));
  registerCardRoute(
    ctx,
    resolver,
    ctx.workspaceRegistry,
    readLocale,
    dshVersionValue,
  );
  // The load-template popup needs structured results (a parsed template, its
  // image plan, apply warnings), so it has its own route rather than riding the
  // card's one-notice command response.
  registerTemplateRoute(ctx, resolver, ctx.workspaceRegistry);
  // The Podman terminal tab talks to guest ptys through its own routes; the
  // registry keeps shells alive while the browser is away.
  const terminalSessions = new TerminalSessions({ resolver });
  ctx.effect(
    () => () => terminalSessions.dispose(),
    "podman: terminal sessions cleanup",
  );
  registerTerminalRoutes(
    ctx,
    resolver,
    terminalSessions,
    ctx.workspaceRegistry,
  );
}

// registerToolExecutionContext wraps the tools/execute waterfall in an async
// scope carrying the dispatch's agent session. Providers consult this scope to
// distinguish tool executions (always containers) from host operations (always
// the DSH host filesystem).
export function registerToolExecutionContext(ctx: any): void {
  ctx.on(
    "tools/execute",
    (exec: any, next: () => Promise<unknown>) => {
      const sessionId = sessionIdOfToolAgent(exec?.agent);
      const callId = typeof exec?.callId === "string" ? exec.callId : undefined;
      const fsRoute = exec?.name === "skill" ? "host-read-only" : "container";
      return runInToolExecution(
        {
          fsRoute,
          ...(sessionId !== undefined ? { sessionId } : {}),
          ...(callId !== undefined ? { callId } : {}),
        },
        () => next(),
      );
    },
  );
}

function registerTools(ctx: any, resolver: WorkspaceResolver): void {
  for (const tool of TOOLS) {
    const handler = toolHandlers[tool.name];
    ctx.tools.register(
      defineTool({
        name: tool.name,
        description: TOOL_DESCRIPTIONS[tool.name],
        parameters: tool.parameters,
        ...(tool.approval ? { approval: true } : {}),
        presentCall: (args: any) => toolCallView(tool.name, args),
        presentResult: (args: any, result: any) =>
          toolResultView(tool.name, args, result),
        output: toolOutputFor(tool.name),
        execute: async (input: any, exec: any) => {
          try {
            validateToolArgs(tool, input);
            return await handler(resolver, input, exec, ctx);
          } catch (error) {
            throw normalizeToolExecutionError(error);
          }
        },
      }),
    );
  }
}

export {
  approvalDecision,
  isSandboxEscalation,
  mountDestinationsReason,
  PODMAN_OPS_APPROVAL_TOOLS,
  PODMAN_OPS_PRESET,
  preExecutePolicy,
  READ_ONLY_TOOLS,
  SANDBOX_ESCALATION_REASON_PREFIX,
  summarizeArgs,
} from "./approval.js";
export type { SessionFacts } from "./approval.js";
export {
  createReadOnlyShellGate,
  READ_ONLY_GATED_TOOLS,
  REMOUNT_TOOL_NAME,
} from "./read-only-shell.js";
export { createFilesystemProvider, FilesystemProvider } from "./fs-provider.js";
export {
  globCwd,
  remoteArgv,
  resolveGuestCwd,
  resolveGuestPath,
} from "./guest-rpc.js";
export {
  inferMountKind,
  projectMountDestinationReason,
  projectMountMirror,
} from "./mount-input.js";
export {
  HARNESS_SOURCE_SECTION,
  podmanRuntimeSection,
  withoutHarnessSourceSection,
} from "./prompts.js";
export { Config } from "./settings-schema.js";
export {
  publicContainer,
  publicContainerResult,
  publicContainers,
  publicDaemon,
  publicImage,
  publicMount,
  publicPublishedPort,
} from "./public.js";
export { portProtocolFromProto, portProtocolToProto } from "./publish-port.js";
export {
  createSubprocessProvider,
  OutputReader,
  outputReader,
  SubprocessProvider,
} from "./subprocess.js";
export { toolHandlers } from "./tool-handlers.js";
export {
  containerBashParameters,
  containerEditParameters,
  containerExecParameters,
  containerGlobParameters,
  containerGrepParameters,
  containerListParameters,
  containerMountAddParameters,
  containerMountListParameters,
  containerMountRemoveParameters,
  containerPublishPortParameters,
  containerReadParameters,
  containerRecreateParameters,
  containerRemoveParameters,
  containerSecretAddParameters,
  containerSecretRemoveParameters,
  containerStartParameters,
  containerUnpublishPortParameters,
  containerWriteParameters,
  daemonListParameters,
  daemonLogsParameters,
  daemonRestartParameters,
  daemonStartParameters,
  daemonStopParameters,
  defineTool,
  envParam,
  imageBuildParameters,
  imageGetParameters,
  imageListParameters,
  imageRebuildAllParameters,
  imageRebuildParameters,
  imageRemoveParameters,
  secretCreateParameters,
  secretListParameters,
  secretRemoveParameters,
  ToolDefinition,
  TOOLS,
  volumeCreateParameters,
  volumeListParameters,
  volumeRemoveParameters,
} from "./tool-schemas.js";
export { toolCallView, toolResultView } from "./tool-views.js";
