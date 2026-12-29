// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import {
  closeClients,
  controlClient,
  grpc,
  guestClient,
  unary,
} from "./grpc/runtime-client.js";
import { mergeDefaultEnv } from "./container-env.js";
import { pinnedDshVersion } from "./dsh-version.js";
import { normalizeFsKey } from "./fs-key.js";
import { activeToolExecution } from "./tool-execution.js";
import {
  extraWorkspaceDirectory,
  unsupportedExtraDirectoryError,
  workspaceDirectory,
} from "./workspace-environment.js";
import { isAbsolute, join } from "node:path";
import { VERSION } from "./generated/version.js";

export interface WorkspaceBinding {
  guest: grpc.Client;
  token: string;
  socket: string;
  // The session working directory to use when a command tool is not given an
  // explicit one, or undefined when it is not mounted in the container.
  defaultCwd?: string;
  // The container's mount set, when the binding was built from a real row. It
  // decides whether a working directory is reachable in this binding.
  mounts?: readonly any[];
  // The workspace slug this binding belongs to, so a mounted cwd can still
  // select a named container of the same workspace.
  workspaceSlug?: string;
  // The logical container this binding addresses, so process errors can name it.
  container?: string;
  // refresh re-resolves the binding, dropping any cached credential. A caller
  // that sees the agent reject its token retries once against a refreshed
  // binding instead of failing the turn. Absent on test doubles.
  refresh?: () => Promise<WorkspaceBinding>;
}

// WorkingDirectoryUnreachableError reports a directory that is neither inside
// the session's workspace nor covered by a mount of its default container. The
// access listener uses it to distinguish that recoverable case from a
// container that is merely not ready.
interface WorkspaceInfo {
  readonly workspace: any;
  readonly root: string;
  readonly slug: string;
  readonly projectName: string;
}

export class WorkingDirectoryUnreachableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WorkingDirectoryUnreachableError";
  }
}
export interface BindingConfig {
  socketsRoot: string;
  defaultImage: string;
  projectsRoot: string;
  controlToken: string;
  // Bound on the guest-agent readiness wait, in milliseconds. Defaults to 15s.
  readyTimeoutMs?: number;
  // The environment seeded into a container when it is created, mirroring the
  // settings namespace (see container-env.ts).
  containerEnv?: Record<string, string>;
}

// The control calls that change a container's mount set or recreate it. A
// successful call invalidates the cached binding for that container (or for
// every container of a removed workspace), because the cached mounts decide
// whether the session directory is exposed as the container's default cwd.
const CONTAINER_MUTATIONS: Record<string, "container" | "workspace"> = {
  startContainer: "container",
  recreateContainer: "container",
  removeContainer: "container",
  addContainerMount: "container",
  removeContainerMount: "container",
  updateContainerMount: "container",
  addContainerSecret: "container",
  removeContainerSecret: "container",
  removeWorkspace: "workspace",
};

// PTC_CONTAINER is the reserved logical name of the orchestrator-managed PTC
// container. Its kind marks it as PTC in every snapshot, and the orchestrator
// refuses every user-addressed mutation on this name; only the resolver's own
// binding path may reach it.
export const PTC_CONTAINER = "ptc";

// PTC_BINDING_KEY is the fixed cache key of the one shared PTC binding. The PTC
// container belongs to no workspace, so its entry is neither namespaced by a
// slug nor dropped when a workspace is forgotten.
const PTC_BINDING_KEY = "ptc:shared";

// A working-directory listener refreshes its entry before every access, so a
// small bound is enough and keeps a long-lived plugin from growing without
// limit when a session walks through many directories.
const MAX_MOUNTED_CWDS = 64;

export class WorkspaceResolver {
  private readonly bindings = new Map<string, Promise<WorkspaceBinding>>();
  // Named containers get their own cache, keyed by "<slug>:<logical name>", so
  // resolving one does not re-run ensureContainer, rebuild a gRPC channel, and
  // wait for readiness on every tool call. The shared PTC binding uses its own
  // fixed key instead.
  private readonly containerBindings = new Map<
    string,
    Promise<{ binding: WorkspaceBinding; mounts: readonly any[] }>
  >();
  // Mounted cwds resolved by the working-directory listener. The harness's
  // built-in fs/subprocess tools carry only the cwd path, so this index lets
  // their providers find the session's default container without session
  // state. The listener refreshes an entry before every ensure/set.
  private readonly mounted = new Map<string, WorkspaceBinding>();
  constructor(
    // A reader rather than a snapshot: the plugin's preferences are volatile
    // config fields, so every call must observe their current values.
    private readonly config: BindingConfig | (() => BindingConfig),
    private readonly registry: any,
  ) {}
  getConfig(): Readonly<BindingConfig> {
    return typeof this.config === "function" ? this.config() : this.config;
  }
  // dispose closes every cached gRPC channel and drops the cached bindings.
  // Called when the plugin is disposed so a reload does not leak unix sockets.
  dispose(): void {
    this.bindings.clear();
    this.containerBindings.clear();
    this.mounted.clear();
    closeClients();
  }
  // forgetContainer drops the cached binding for one named container, so the
  // next call re-resolves its row and picks up a changed mount set.
  forgetContainer(slug: string, container: string): void {
    this.containerBindings.delete(`${slug}:${container}`);
    // The default binding lives under the slug, not the named-container key.
    // A mount change must re-read its row before the next working-directory
    // validation, or the resolver would trust a stale mount list.
    if (container === "default") this.bindings.delete(slug);
    this.forgetMounted(slug);
  }
  // forgetWorkspace drops every cached container binding of one workspace, so
  // a removed (or recreated) workspace cannot serve stale rows.
  forgetWorkspace(slug: string): void {
    const prefix = `${slug}:`;
    for (const key of Array.from(this.containerBindings.keys())) {
      if (key.startsWith(prefix)) this.containerBindings.delete(key);
    }
    this.bindings.delete(slug);
    this.forgetMounted(slug);
  }
  async resolve(cwd: unknown, signal?: AbortSignal): Promise<WorkspaceBinding> {
    const sessionId = this.activeSessionId();
    if (sessionId !== undefined) {
      return this.resolveSessionBinding(sessionId, cwd, signal);
    }
    const mounted = this.mountedCwd(cwd);
    if (mounted !== undefined) return mounted;
    const workspace = await this.workspaceForCwd(cwd);
    const info = this.workspaceInfo(workspace);
    return this.defaultBindingForWorkspace(info, cwd, signal);
  }
  // resolveSession resolves a session's workspace directly, without consulting
  // a path or the mounted-cwd cache. Tool executions and host operations that
  // have an explicit session use it.
  async resolveSession(
    sessionId: string,
    cwd: unknown,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    if (typeof sessionId !== "string" || sessionId === "") {
      throw new Error("a session id is required to resolve a workspace");
    }
    return this.resolveSessionBinding(sessionId, cwd, signal);
  }
  // resolveWorkspaceBySlug resolves an explicitly named workspace and optional
  // named container without asking a path owner question.
  async resolveWorkspaceBySlug(
    slug: string,
    container = "default",
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const workspace = this.workspaceBySlug(slug);
    if (workspace === undefined) {
      throw new Error(`unknown workspace ${JSON.stringify(slug)}`);
    }
    const info = this.workspaceInfo(workspace);
    if (container === "" || container === "default") {
      return this.defaultBindingForWorkspace(info, undefined, signal);
    }
    return this.containerBindingForWorkspace(
      info,
      container,
      undefined,
      signal,
    );
  }
  // resolveForSession resolves the default-container binding of a session and
  // gives it the requested working directory as its default cwd when one is
  // supplied.
  private async resolveSessionBinding(
    sessionId: string,
    cwd: unknown,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const info = await this.sessionWorkspace(sessionId);
    return this.defaultBindingForWorkspace(info, cwd, signal);
  }
  private activeSessionId(explicit?: string): string | undefined {
    if (explicit !== undefined) {
      if (explicit === "") {
        throw new Error("a session id is required to resolve a workspace");
      }
      return explicit;
    }
    const active = activeToolExecution();
    if (active === undefined) return undefined;
    if (typeof active.sessionId !== "string" || active.sessionId === "") {
      throw new Error("the tool execution has no session context");
    }
    return active.sessionId;
  }
  private async sessionWorkspace(sessionId: string): Promise<WorkspaceInfo> {
    if (typeof this.registry?.resolveBySession !== "function") {
      throw new Error(
        "the workspace registry does not support resolving a session to a workspace",
      );
    }
    const workspace = await this.registry.resolveBySession(sessionId);
    if (workspace === undefined) {
      throw new Error(
        `session ${
          JSON.stringify(sessionId)
        } does not belong to a DH workspace`,
      );
    }
    return this.workspaceInfo(workspace);
  }
  private workspaceInfo(workspace: any): WorkspaceInfo {
    const root = workspaceDirectory(this.registry, workspace);
    const slug = workspaceSlug(workspace.id);
    return {
      workspace,
      root,
      slug,
      projectName: projectNameForPath(this.getConfig().projectsRoot, root),
    };
  }
  private workspaceBySlug(slug: string): any | undefined {
    return (this.registry?.list?.() ?? []).find((workspace: any) =>
      workspaceSlug(workspace.id) === slug
    );
  }
  private rejectExtraDirectory(info: WorkspaceInfo, path: unknown): void {
    const extra = extraWorkspaceDirectory(this.registry, info.workspace, path);
    if (extra !== undefined) throw unsupportedExtraDirectoryError(extra);
  }
  private async defaultBindingForWorkspace(
    info: WorkspaceInfo,
    cwd: unknown,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    this.rejectExtraDirectory(info, cwd);
    const binding = await this.ready(info.slug, info.projectName, signal);
    // The default container always keeps its project mount, so the session
    // directory is always mounted in it.
    const session = defaultCwdOf(cwd);
    return session === undefined
      ? binding
      : { ...binding, defaultCwd: session };
  }
  // recordMountedCwd remembers the binding that serves a working directory.
  // The harness's built-in fs/subprocess calls carry only the path, so this is
  // how they find the container between working-directory access events.
  recordMountedCwd(cwd: unknown, binding: WorkspaceBinding): void {
    if (typeof cwd !== "string" || cwd === "") return;
    const key = normalizeFsKey(cwd);
    this.mounted.set(key, binding);
    if (this.mounted.size > MAX_MOUNTED_CWDS) {
      const oldest = this.mounted.keys().next().value;
      if (oldest !== undefined) this.mounted.delete(oldest);
    }
  }
  // mountedCwd returns the binding serving a path, matching the longest
  // recorded directory prefix, with the caller's path as its default cwd.
  mountedCwd(cwd: unknown): WorkspaceBinding | undefined {
    if (typeof cwd !== "string" || cwd === "") return undefined;
    const key = normalizeFsKey(cwd);
    let matchKey: string | undefined;
    let match: WorkspaceBinding | undefined;
    for (const [root, binding] of this.mounted) {
      if (key !== root && !key.startsWith(`${root}/`)) continue;
      if (matchKey === undefined || root.length > matchKey.length) {
        matchKey = root;
        match = binding;
      }
    }
    return match === undefined ? undefined : { ...match, defaultCwd: key };
  }
  // forgetMounted drops the cached directories of one workspace. A container
  // mount change or a workspace removal can make them stale.
  private forgetMounted(slug: string): void {
    for (const [key, binding] of this.mounted) {
      if (binding.workspaceSlug === slug) this.mounted.delete(key);
    }
  }
  // workspaceSlugFor resolves the workspace that owns a cwd, including a
  // mounted directory recorded by the working-directory listener. A tool
  // execution resolves by its session, never by a path or the cache.
  async workspaceSlugFor(cwd: unknown, sessionId?: string): Promise<string> {
    const session = this.activeSessionId(sessionId);
    if (session !== undefined) {
      return (await this.sessionWorkspace(session)).slug;
    }
    const mounted = this.mountedCwd(cwd);
    if (mounted?.workspaceSlug !== undefined && mounted.workspaceSlug !== "") {
      return mounted.workspaceSlug;
    }
    const workspace = await this.workspaceForCwd(cwd);
    return workspaceSlug(workspace.id);
  }
  // resolveSessionDirectory validates and resolves a session working directory
  // against the session's own workspace and its default container's mounts.
  // The harness's working-directory service calls this through the access
  // listener with the agent's session id; the plugin's tools call it directly
  // from their tool-execution scope.
  async resolveSessionDirectory(
    headerCwd: string,
    targetCwd: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<WorkspaceBinding> {
    if (!isAbsolute(targetCwd)) {
      throw new WorkingDirectoryUnreachableError(
        `working directory ${JSON.stringify(targetCwd)} must be absolute`,
      );
    }
    const session = this.activeSessionId(sessionId);
    const info = session !== undefined
      ? await this.sessionWorkspace(session)
      : this.workspaceInfo(await this.workspaceForCwd(headerCwd));
    this.rejectExtraDirectory(info, targetCwd);
    // Resolve the session's own workspace through the readiness path rather
    // than the mounted-path cache: the cache deliberately skips the Ping that
    // refreshes a rotated agent credential, and the header is always a
    // registered workspace.
    const binding = await this.ready(info.slug, info.projectName, signal);
    const target = normalizeFsKey(targetCwd);
    const root = normalizeFsKey(info.root);
    if (target === root || target.startsWith(`${root}/`)) {
      return { ...binding, defaultCwd: target };
    }
    if (mountCovers(this.getConfig().projectsRoot, binding.mounts, target)) {
      return { ...binding, defaultCwd: target };
    }
    throw new WorkingDirectoryUnreachableError(
      `working directory ${
        JSON.stringify(target)
      } is not mounted in the session's default container`,
    );
  }
  // containerBindingForSession selects a named container of the session's
  // workspace. The working directory becomes its default cwd only when that
  // container exposes the directory; otherwise an explicit workdir still works.
  async containerBindingForSession(
    headerCwd: string,
    workingCwd: string,
    container: string,
    signal?: AbortSignal,
    sessionId?: string,
  ): Promise<WorkspaceBinding> {
    const session = this.activeSessionId(sessionId);
    const info = session !== undefined
      ? await this.sessionWorkspace(session)
      : this.workspaceInfo(await this.workspaceForCwd(headerCwd));
    if (workingCwd !== "") this.rejectExtraDirectory(info, workingCwd);
    const binding = await this.containerBindingForWorkspace(
      info,
      container,
      workingCwd,
      signal,
    );
    if (workingCwd === "") return binding;
    const target = normalizeFsKey(workingCwd);
    const root = normalizeFsKey(info.root);
    if (
      target === root || target.startsWith(`${root}/`) ||
      mountCovers(this.getConfig().projectsRoot, binding.mounts, target)
    ) {
      return { ...binding, defaultCwd: target };
    }
    return binding;
  }
  // Resolve the workspace binding for a filesystem path when the caller did not
  // supply a session working directory. Tool executions resolve their session
  // first; a path-only call is accepted only when exactly one workspace contains
  // the path, and several shared-directory owners are reported as ambiguous
  // rather than silently choosing the first.
  async resolveForPath(
    path: string,
    cwd: unknown,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const sessionId = this.activeSessionId();
    if (sessionId !== undefined) {
      const info = await this.sessionWorkspace(sessionId);
      if (isAbsolute(path)) this.rejectExtraDirectory(info, path);
      return this.defaultBindingForWorkspace(info, cwd, signal);
    }
    if (typeof cwd === "string" && cwd !== "") return this.resolve(cwd, signal);
    const mounted = this.mountedCwd(path);
    if (mounted !== undefined) return mounted;
    if (!isAbsolute(path)) {
      throw new Error(
        `cannot resolve a DH workspace for path ${
          JSON.stringify(path)
        }; pass a session working directory`,
      );
    }
    const workspace = this.uniqueContainingWorkspace(path);
    if (workspace === undefined) {
      throw notFoundError(
        `no DH workspace contains path ${JSON.stringify(path)}`,
      );
    }
    const info = this.workspaceInfo(workspace);
    return this.defaultBindingForWorkspace(info, info.root, signal);
  }
  private uniqueContainingWorkspace(path: string): any | undefined {
    const entries: any[] = this.registry?.list?.() ?? [];
    const matches: { workspace: any; root: string }[] = [];
    for (const workspace of entries) {
      const root = normalizeFsKey(workspaceDirectory(this.registry, workspace));
      if (path !== root && !path.startsWith(`${root}/`)) continue;
      matches.push({ workspace, root });
    }
    if (matches.length === 0) return undefined;
    const longest = Math.max(...matches.map((match) => match.root.length));
    const owners = matches.filter((match) => match.root.length === longest);
    if (owners.length > 1) {
      throw new Error(
        `multiple DH workspaces contain path ${
          JSON.stringify(path)
        }; pass a session id or workspace identifier`,
      );
    }
    return owners[0]!.workspace;
  }
  private async workspaceForCwd(cwd: unknown): Promise<any> {
    if (typeof cwd !== "string" || cwd === "") {
      throw new Error(
        `cannot resolve a DH workspace without a session working directory (got ${
          JSON.stringify(cwd)
        })`,
      );
    }
    if (typeof this.registry?.findByMainDirectory === "function") {
      const matches = await this.registry.findByMainDirectory(cwd);
      if (matches.length === 0) {
        throw new Error(
          `no DH workspace owns session cwd ${JSON.stringify(cwd)}`,
        );
      }
      if (matches.length > 1) {
        throw new Error(
          `multiple DH workspaces share session cwd ${
            JSON.stringify(cwd)
          }; pass a session id or workspace identifier`,
        );
      }
      return matches[0];
    }
    const workspace = await this.registry?.resolveByPath?.(cwd);
    if (workspace === undefined) {
      throw new Error(
        `no DH workspace owns session cwd ${JSON.stringify(cwd)}`,
      );
    }
    return workspace;
  }
  resolveSlug(key: string, signal?: AbortSignal): Promise<WorkspaceBinding> {
    return this.resolveWorkspaceBySlug(key, "default", signal);
  }
  async containerBinding(
    cwd: unknown,
    container: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const sessionId = this.activeSessionId();
    if (sessionId !== undefined) {
      const info = await this.sessionWorkspace(sessionId);
      return this.containerBindingForWorkspace(info, container, cwd, signal);
    }
    const mounted = this.mountedCwd(cwd);
    let info: WorkspaceInfo;
    if (mounted?.workspaceSlug !== undefined && mounted.workspaceSlug !== "") {
      const workspace = this.workspaceBySlug(mounted.workspaceSlug);
      if (workspace === undefined) {
        throw new Error(
          `mounted workspace ${
            JSON.stringify(mounted.workspaceSlug)
          } is no longer registered`,
        );
      }
      info = this.workspaceInfo(workspace);
    } else {
      info = this.workspaceInfo(await this.workspaceForCwd(cwd));
    }
    return this.containerBindingForWorkspace(info, container, cwd, signal);
  }
  private async containerBindingForWorkspace(
    info: WorkspaceInfo,
    container: string,
    workingCwd: unknown,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const { slug } = info;
    const key = `${slug}:${container}`;
    let entry = await this.resolveContainerBinding(
      slug,
      container,
      key,
      signal,
    );
    try {
      entry = {
        binding: await this.ensureAgentReady(entry.binding),
        mounts: entry.mounts,
      };
    } catch {
      this.containerBindings.delete(key);
      await this.recoverContainer(slug, container, signal);
      entry = await this.resolveContainerBinding(slug, container, key, signal);
      entry = {
        binding: await this.ensureAgentReady(entry.binding),
        mounts: entry.mounts,
      };
    }
    const session = defaultCwdOf(workingCwd);
    const binding = {
      ...entry.binding,
      mounts: entry.mounts,
      workspaceSlug: slug,
    };
    if (
      session !== undefined &&
      mountCovers(this.getConfig().projectsRoot, entry.mounts, session)
    ) {
      return { ...binding, defaultCwd: session };
    }
    return binding;
  }
  // ptcBinding resolves the one shared PTC container. It needs no session
  // working directory: the container belongs to no workspace, so its binding is
  // cached under a fixed global key and ensured with an empty workspace slug.
  // It never offers the session directory as a cwd (the PTC container has no
  // project mount) and never asks for a user-addressed recreate when its agent
  // is unreachable: the reserved container is orchestrator-owned, so only
  // EnsureContainer may create or repair it. A retry therefore re-asks the
  // orchestrator, which recreates it lazily when its record is unusable.
  async ptcBinding(signal?: AbortSignal): Promise<WorkspaceBinding> {
    let entry = await this.resolveContainerBinding(
      "",
      PTC_CONTAINER,
      PTC_BINDING_KEY,
      signal,
    );
    try {
      return await this.ensureAgentReady(entry.binding);
    } catch {
      this.containerBindings.delete(PTC_BINDING_KEY);
      entry = await this.resolveContainerBinding(
        "",
        PTC_CONTAINER,
        PTC_BINDING_KEY,
        signal,
      );
      return await this.ensureAgentReady(entry.binding);
    }
  }
  // resolveContainerBinding returns the cached promise for a named container,
  // creating it once. It deliberately stops at an "ensureContainer + build a
  // binding" step: readiness is per-call, so a credential refresh can never
  // recurse through this path.
  private resolveContainerBinding(
    slug: string,
    container: string,
    key: string,
    _signal?: AbortSignal,
  ): Promise<{ binding: WorkspaceBinding; mounts: readonly any[] }> {
    let entry = this.containerBindings.get(key);
    if (entry === undefined) {
      entry = this.buildContainerBinding(slug, container, key).catch(
        (error: unknown) => {
          if (this.containerBindings.get(key) === entry) {
            this.containerBindings.delete(key);
          }
          throw error;
        },
      );
      this.containerBindings.set(key, entry);
    }
    return entry;
  }
  private async buildContainerBinding(
    slug: string,
    container: string,
    key: string,
  ): Promise<{ binding: WorkspaceBinding; mounts: readonly any[] }> {
    const row = await this.ensureContainer(slug, container);
    // refresh re-resolves the container row and swaps the cache entry, so a
    // binding whose token rotated is not re-served from the stale cache.
    const refresh = (): Promise<WorkspaceBinding> => {
      const next = this.buildContainerBinding(slug, container, key);
      this.containerBindings.set(key, next);
      return next.then((fresh) => fresh.binding);
    };
    return {
      binding: this.bindingFor(row, refresh, slug, container),
      mounts: row.mounts ?? [],
    };
  }
  // ready resolves a workspace's default container and waits for its guest
  // agent, recreating the container once when it is reported running but its
  // agent never answers (a crashed agent or a lost socket).
  private async ready(
    key: string,
    projectName: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    let binding = await this.resolveBinding(key, projectName, signal);
    try {
      return await this.ensureAgentReady(binding);
    } catch {
      this.bindings.delete(key);
      binding = await this.resolveBinding(key, projectName, signal);
      try {
        return await this.ensureAgentReady(binding);
      } catch {
        await this.recoverContainer(key, "default", signal);
        this.bindings.delete(key);
        binding = await this.resolveBinding(key, projectName, signal);
        return await this.ensureAgentReady(binding);
      }
    }
  }
  private readyTimeoutMs(): number {
    const configured = Number(this.getConfig().readyTimeoutMs);
    return Number.isFinite(configured) && configured > 0 ? configured : 15000;
  }
  // bindingFor builds a binding from an orchestrator container row. refresh
  // re-resolves it, so a caller can retry once after the agent rejects a token
  // that went stale (the plugin caches bindings for its lifetime).
  private bindingFor(
    row: any,
    refresh: () => Promise<WorkspaceBinding>,
    slug: string,
    container: string,
  ): WorkspaceBinding {
    const socket = row.agentSocketPath as string;
    return {
      guest: guestClient(socket),
      token: row.agentToken as string,
      socket,
      refresh,
      mounts: row.mounts ?? [],
      workspaceSlug: slug,
      container: container || "default",
    };
  }
  // ensureAgentReady waits for the agent and verifies the credential with a
  // Ping. A rejected credential is refreshed once (re-resolving the binding,
  // which re-runs the orchestrator's ensure) and re-verified, so a token that
  // rotated after the binding was cached does not fail the caller.
  private async ensureAgentReady(
    binding: WorkspaceBinding,
  ): Promise<WorkspaceBinding> {
    await waitForReady(binding.guest, this.readyTimeoutMs());
    try {
      await pingAgent(binding);
      return binding;
    } catch (error) {
      if (
        (error as { code?: unknown })?.code !== grpc.status.UNAUTHENTICATED ||
        binding.refresh === undefined
      ) {
        throw error;
      }
      const refreshed = await binding.refresh();
      await waitForReady(refreshed.guest, this.readyTimeoutMs());
      await pingAgent(refreshed);
      return refreshed;
    }
  }
  // recoverContainer best-effort recreates a container whose agent is
  // unreachable. A failure here is not fatal: the caller's retry surfaces the
  // real readiness failure.
  private async recoverContainer(
    slug: string,
    container: string,
    signal?: AbortSignal,
  ): Promise<void> {
    try {
      await this.control("recreateContainer", {
        workspaceSlug: slug,
        container,
      }, signal);
    } catch {
      // Best-effort.
    }
  }
  private resolveBinding(
    key: string,
    projectName: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    let binding = this.bindings.get(key);
    if (binding === undefined) {
      binding = this.create(key, projectName, signal).catch(
        (error: unknown) => {
          if (this.bindings.get(key) === binding) this.bindings.delete(key);
          throw error;
        },
      );
      this.bindings.set(key, binding);
    }
    return binding;
  }
  private async create(
    slug: string,
    projectName: string,
    signal?: AbortSignal,
  ): Promise<WorkspaceBinding> {
    const control = controlClient(
      join(this.getConfig().socketsRoot, "orchestrator.sock"),
    );
    const controlMetadata = metadata(this.getConfig().controlToken, VERSION);
    try {
      await unary<any>(
        control,
        "describeWorkspace",
        {
          workspaceSlug: slug,
        },
        controlMetadata,
        signal,
      );
    } catch (error: any) {
      if (error.code !== grpc.status.NOT_FOUND) throw error;
      // A new workspace's default container is a creation: seed the default
      // environment. An existing one keeps its stored env instead.
      const env = mergeDefaultEnv(this.getConfig().containerEnv, undefined);
      await unary<any>(
        control,
        "createWorkspace",
        {
          workspaceSlug: slug,
          projectName,
          imageId: this.getConfig().defaultImage,
          mounts: [{ projectName, mode: "MOUNT_MODE_READ_WRITE" }],
          ...(Object.keys(env).length > 0 ? { env } : {}),
        },
        controlMetadata,
        signal,
      );
    }
    const row = await this.ensureContainer(slug, "default", signal);
    return this.bindingFor(
      row,
      () => {
        this.bindings.delete(slug);
        return this.resolveBinding(slug, projectName);
      },
      slug,
      "default",
    );
  }
  // ensureContainer asks the orchestrator for a usable container, recreating it
  // when it is missing, stopped, or runs a guest agent from an outdated image,
  // and returns its row. A container the orchestrator does not know is reported
  // as the caller's missing container. The PTC request also carries the harness
  // release the plugin targets, because its image is built on demand for it.
  private async ensureContainer(
    slug: string,
    container: string,
    signal?: AbortSignal,
  ): Promise<any> {
    const request: Record<string, unknown> = {
      workspaceSlug: slug,
      container,
    };
    if (container === PTC_CONTAINER) {
      request.dshVersion = pinnedDshVersion();
    }
    try {
      return await this.control("ensureContainer", request, signal);
    } catch (error: any) {
      if (error.code !== grpc.status.NOT_FOUND) throw error;
      // The PTC container has no workspace, so it is reported alone rather
      // than as missing from an empty workspace.
      throw containerNotFound(container, slug === "" ? undefined : slug);
    }
  }
  async control<T>(
    method: string,
    request: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const result = await unary<T>(
      controlClient(join(this.getConfig().socketsRoot, "orchestrator.sock")),
      method,
      request,
      metadata(this.getConfig().controlToken, VERSION),
      signal,
    );
    this.invalidateAfter(method, request);
    return result;
  }
  // invalidateAfter drops the cached bindings a successful mutation invalidated.
  // Only reachable after the call resolved, so a failed mutation keeps the
  // warm entry it did not change.
  private invalidateAfter(method: string, request: unknown): void {
    const scope = CONTAINER_MUTATIONS[method];
    if (scope === undefined) return;
    const fields =
      (typeof request === "object" && request !== null ? request : {}) as {
        workspaceSlug?: unknown;
        container?: unknown;
      };
    const slug = typeof fields.workspaceSlug === "string"
      ? fields.workspaceSlug
      : "";
    const container = typeof fields.container === "string"
      ? fields.container
      : "";
    if (slug === "") {
      // The explicit workspace-less PTC remove retires the shared container, so
      // its cached binding must not outlive it.
      if (method === "removeContainer" && container === PTC_CONTAINER) {
        this.containerBindings.delete(PTC_BINDING_KEY);
      }
      return;
    }
    if (scope === "workspace") {
      this.forgetWorkspace(slug);
      return;
    }
    if (container === "") return;
    this.forgetContainer(slug, container);
  }
}

// notFoundError builds the harness's missing-path error (`FsErrorCode`
// `'FS_NOT_FOUND'`). A path outside every workspace is not part of any
// container's filesystem, so callers must see it as absent: agent-instructions'
// project-root walk probes ancestors above the workspace and only continues
// when this code comes back.
function notFoundError(message: string): Error {
  const error = new Error(message);
  (error as { code?: string }).code = "FS_NOT_FOUND";
  return error;
}

// containerNotFound is the one not-found shape every container tool reports.
export function containerNotFound(container: string, slug?: string): Error {
  const error = new Error(
    slug === undefined
      ? `container ${JSON.stringify(container)} not found`
      : `container ${JSON.stringify(container)} not found in workspace ${
        JSON.stringify(slug)
      }`,
  );
  (error as { code?: string }).code = "NOT_FOUND";
  return error;
}

// normalizeToolError gives every tool failure one shape: a message without
// grpc's "<code> <NAME>: " prefix, and a string `code` (the grpc status name
// when the error carried one) so callers can branch without parsing text.
export function normalizeToolError(error: unknown): Error {
  const raw = error instanceof Error ? error.message : String(error);
  const code = (error as { code?: unknown }).code;
  const numericCode = typeof code === "number" ? code : undefined;
  // Only a real gRPC status renders the "<code> <NAME>: " prefix; a plain
  // message that merely looks like one must stay intact.
  const message = numericCode === undefined
    ? raw
    : raw.replace(/^\d+\s+[A-Z_]+:\s*/, "");
  const name = numericCode !== undefined
    ? (grpc.status as unknown as Record<number, string>)[numericCode]
    : typeof code === "string"
    ? code
    : undefined;
  const normalized = new Error(message);
  if (name !== undefined) (normalized as { code?: string }).code = name;
  return normalized;
}

function waitForReady(agent: grpc.Client, timeoutMs = 15000): Promise<void> {
  return new Promise((resolve, reject) => {
    agent.waitForReady(
      Date.now() + timeoutMs,
      (error) => error ? reject(error) : resolve(),
    );
  });
}

// pingAgent makes the guest readiness call, which also exercises the credential
// (the agent's auth interceptor guards every call, Ping included). Unlike
// waitForReady, which only proves connectivity, it fails when the token is
// rejected — which is exactly what a rotated credential looks like.
function pingAgent(binding: WorkspaceBinding): Promise<void> {
  return new Promise((resolveDone, reject) => {
    (binding.guest as any).ping(
      {},
      metadata(binding.token),
      (error: Error | null) => (error ? reject(error) : resolveDone()),
    );
  });
}

// workspaceSlug validates the workspace id that names this workspace's pod
// (dsh-podman-<slug>) and containers (dsh-podman-<slug>-<logical>). It must be
// a UUID so a container name can never collide with a pod name.
export function workspaceSlug(id: unknown): string {
  const value = String(id ?? "");
  if (!UUID_PATTERN.test(value)) {
    throw new Error(
      `invalid workspace id ${JSON.stringify(value)}: expected a UUID`,
    );
  }
  return value.toLowerCase();
}
const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// metadata builds the call metadata. The plugin version is sent on control
// calls so the orchestrator can refuse an incompatible plugin; guest calls omit
// it, since the guest agent does not check it.
export function metadata(token: string, pluginVersion?: string): grpc.Metadata {
  const result = new grpc.Metadata();
  if (token !== "") {
    result.set("authorization", `bearer ${token}`);
  }
  if (pluginVersion !== undefined && pluginVersion !== "") {
    result.set("x-dsh-podman-plugin-version", pluginVersion);
  }
  return result;
}

// defaultCwdOf returns the session working directory as a usable container
// path, or undefined when it is unset.
function defaultCwdOf(cwd: unknown): string | undefined {
  return typeof cwd === "string" && cwd !== "" ? cwd : undefined;
}

// projectNameForPath maps a dsh workspace's host path to the project path a
// mount stores: the path relative to the projects root. It is a prefix test,
// not a String.replace, so a root that appears later in the path cannot corrupt
// the name, and a workspace outside the root fails with a clear error instead
// of silently producing an absolute "project name".
function projectNameForPath(projectsRoot: string, path: unknown): string {
  const root = String(projectsRoot ?? "").replace(/\/+$/, "");
  const value = String(path ?? "").replace(/\/+$/, "");
  if (root === "" || value === root) return "";
  if (!value.startsWith(`${root}/`)) {
    throw new Error(
      `workspace path ${JSON.stringify(value)} is not under the projects root ${
        JSON.stringify(root)
      }`,
    );
  }
  return value.slice(root.length + 1);
}

// mountCovers reports whether any container mount makes the given container
// path reachable: the mount destination itself or a path below it. Project
// mounts are addressed by project name; volume, tmpfs and secret mounts carry
// an explicit destination.
export function mountCovers(
  projectsRoot: string,
  mounts: readonly any[] | undefined,
  path: string,
): boolean {
  const target = normalizeFsKey(path);
  const root = normalizeFsKey(String(projectsRoot ?? ""));
  for (const mount of mounts ?? []) {
    let destination: string;
    if (isProjectMount(mount)) {
      const project = typeof mount.projectName === "string"
        ? mount.projectName
        : "";
      destination = project === "" ? root : `${root}/${project}`;
    } else {
      if (typeof mount.destination !== "string" || mount.destination === "") {
        continue;
      }
      destination = normalizeFsKey(mount.destination);
    }
    if (target === destination || target.startsWith(`${destination}/`)) {
      return true;
    }
  }
  return false;
}

// isProjectMount reports whether a proto mount is a project mount. An unset
// kind is the project default.
function isProjectMount(mount: any): boolean {
  const kind = mount?.kind;
  return kind === undefined ||
    kind === "" ||
    kind === "MOUNT_KIND_PROJECT" ||
    kind === "MOUNT_KIND_UNSPECIFIED";
}
