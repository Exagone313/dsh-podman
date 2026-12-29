<!--
SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>

SPDX-License-Identifier: MIT
-->

# Architecture

English | [中文](architecture.zh.md)

dsh-podman has four components:

| Component                 | Runs                                                             | What it does                                                                                           |
| ------------------------- | ---------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| `@exagone313/dsh-podman`  | Inside dsh itself                                                | Routes tool `ctx.subprocess`/`ctx.fs` calls to workspace containers; host calls to DSH's local fs      |
| `dsh-podman-guest-agent`  | Inside every guest container                                     | Serves the exec/filesystem gRPC API for one workspace                                                  |
| `dsh-podman-orchestrator` | A container with access to the Podman API                        | Owns the control socket and persisted state; creates/removes guest containers; builds workspace images |
| `dsh-podman-gateway`      | A container on the host network, shipped by the standard install | Bridges a published pod port to the host loopback                                                      |

The plugin auto-creates a missing workspace using its configured default image
and a single read-write project mount; `container_mount_update` can remount that
mount read-only. Tool executions use the session workspace's default container
and never fall back to host execution; filesystem calls made outside a tool
execution use DSH's own local filesystem on the dsh host instead.

## Control plane

The plugin connects to the orchestrator over a Unix socket at
`<socketsRoot>/orchestrator.sock` and talks gRPC. Requests carry the shared
token (`DSH_PODMAN_ORCHESTRATOR_TOKEN`) as an `authorization: bearer` header.

Requests also carry the plugin's version in an `x-dsh-podman-plugin-version`
header. The plugin and the orchestrator are deployed separately (an npm package
inside the dsh image, and this binary), so the orchestrator refuses a control
call from a plugin whose **major** version differs, naming both versions and
which side is behind — an out-of-sync deployment fails loudly instead of being
misread. A missing or unparseable version is refused as well. A minor or patch
difference is compatible: the call proceeds, the orchestrator logs it once per
plugin version, and the Podman page shows it. `GetVersion` is exempt from the
check, so a plugin can always learn the orchestrator's version.

The orchestrator service exposes these gRPC methods (backing both the UI and the
tools): `ListContainers` (returns only the guest containers the orchestrator
created — containers it does not own are never exposed),
`EnsureContainer{workspace_slug, container}` (the single attach path: returns
the named container, recreating it first when it is missing, stopped, or running
an outdated guest agent), `StartContainer{workspace_slug, container, image_id,
mounts, env, secret_env, paths}` (creates or replaces a container in the
workspace's pod; an empty `container` targets the default container and other
names are validated), `RecreateContainer{workspace_slug, container, image_id,
mounts, env, paths}` (stops, removes, and recreates a container, optionally with
a new image, project mounts, environment, or PATH additions; an empty `image_id`
keeps the workspace's current image), `RemoveContainer`, `AddContainerMount`,
`UpdateContainerMount`, `RemoveContainerMount`, `SetContainerPaths`,
`AddContainerSecret`, and `RemoveContainerSecret`. The service also exposes the
workspace, volume, secret, image (build, rebuild, remove and base-image pull),
and cache (list and clean) operations that back the Podman page, plus
`GetVersion`, `GetGatewayStatus`, and `PublishPort` / `UnpublishPort` /
`ListPublishedPorts` for [published ports](#published-ports).

## Workspaces and pods

Each workspace maps to a **podman pod** (`dsh-podman-<slug>`, where `<slug>` is
the workspace UUID) so its containers share a network namespace. Every workspace
has a **default container** (`dsh-podman-<slug>-default`); additional, named
containers (`dsh-podman-<slug>-<name>`) can be created inside the same pod.
Containers' root filesystems are mounted read-only, with podman's read-write
tmpfs on `/tmp`, `/var/tmp`, and `/run` (and `/dev` and `/dev/shm` left
writable). All other writable state lives in the project bind mount, named
volumes, or tmpfs mounts. `/tmp` and `/var/tmp` are reachable through the guest
file API, and the guest agent spills oversized command output under
`/tmp/dsh-podman`. Oversized tool results are spilled there too, under
`/tmp/dsh-podman/spill/<session>/`, by the plugin's `ctx.spillStore` — so the
model reads the artifact back with the container file tools instead of a host
path the container cannot reach.

A workspace's pod is torn down when its last container is removed, or directly
through `RemoveWorkspace` (the Podman page's **Remove containers** action),
which stops the containers' daemons, removes the pod and its containers, cleans
their socket directories, and drops the stored workspace. Volumes, secrets, and
project data are left untouched.

Beyond project mounts, a container can mount named volumes (prefixed
`DSH_PODMAN_VOLUME_PREFIX`, default `dsh-podman-`, and auto-created by podman on
first use), secrets, or tmpfs at arbitrary container paths — except where they
would overlap a reserved path:

- `DSH_PODMAN_PROJECTS_ROOT`, reserved for project mounts;
- `DSH_PODMAN_SOCKETS_ROOT`, which carries the guest agent's socket;
- `DSH_PODMAN_GUEST_AGENT_IMAGE_MOUNT`, which the container runs its entry point
  from;
- `/tmp`, which podman mounts as the read-write tmpfs the guest file API reaches
  and where command output is spilled.

A destination that contains a reserved path is refused as well as one that sits
inside it, since it would hide everything beneath it.

Commands run through the guest exec API get `/dev/null` on stdin unless the
caller explicitly asks for a pipe, so a command that reads stdin sees EOF
instead of blocking (a bare `rg`/`grep` with no path therefore searches the
working directory rather than reading an empty pipe). `container_glob` and
`container_grep` also pass their resolved path to ripgrep as the search
directory, never as a `--glob` pattern (a path containing `/` would never match
one), and a ripgrep failure (exit code 2) is reported as a tool error rather
than an empty result. Ripgrep anchors a `--glob` pattern containing `/` to the
process working directory, so a discovery listing the harness starts with an
absolute search root runs from that root: `glob`'s `pattern` then anchors to its
`path` while the printed paths stay absolute.

Project mounts must contain no symlink component and are confined to the
projects root, so a symlink inside a writable project can neither redirect the
bind mount to a path outside it nor make the path the orchestrator validates
differ from the path podman mounts. Two containers may also not hold nested
project mounts when the outer one is read-write, whichever was created first:
the outer container's agent could otherwise rename a component of the inner path
to a symlink before podman resolves it, on a create or on any later restart. A
container being replaced is stopped before its mounts are resolved again, so its
own processes cannot race the create either.

Filesystem routing follows the execution category, never a path or workspace
lookup. Every tool dispatch runs inside the `tools/execute` scope and uses the
session workspace's default container; a tool execution with no owning workspace
is refused rather than falling back to the host. Filesystem calls made outside a
tool execution use DSH's own local filesystem backend
(`@deepseek-ai/dsh-fs-local`) in the dsh container: the local skill provider
probes `<project>/.dsh/skills`, `<project>/.agents/skills`, and the user roots
`<dshHome>/skills` and `<agentsHome>/skills` there, as do host-side workspace
file previews and watchers. The dsh container's mounts (including the read-only
projects root) still bound what that host backend can read or write. Subprocess
calls are container-only for tools; a host caller names its session explicitly.

The dsh container mounts `~/.agents` read-only, and the orchestrator adds the
configured host skill directory — one read-only bind whose source and
destination are the same path, listed in the guest file API — to every guest
container. A directory under the DSH root is never mounted into a container: the
dsh container mounts `~/.dsh` read-write itself, so a symlink swapped in there
would be followed by podman, the hazard the project-mount rule above already
prevents. An rc.1 workspace environment may list several directories, but
dsh-podman maps only the main directory to the workspace project mount;
operations targeting another directory fail explicitly.

The dsh image build also removes every packaged skill under
`@deepseek-ai/dsh-agent-preset` while keeping the package's preset code and an
empty `skills` directory as the presets' custom skill root. Those packaged
skills document the DSH installation and its host filesystem, which guest
containers cannot see; project, user, and other providers' skills are
unaffected.

## Guest agent and daemons

The orchestrator starts the guest agent inside each container over the
container's socket directory. The guest agent serves the exec/filesystem gRPC
API for that workspace, runs and supervises background **daemons**, and reads
and writes files. Each guest container gets exactly one socket directory
bind-mounted into it, so a guest never sees the orchestrator's control socket
nor any other workspace's socket directory.

The guest agent also serves `WriteTemplate`, which saves a container-template
YAML into the project's `.dsh-podman` directory: it creates the directory when
missing, refuses a name that is not a plain basename, and reports a read-only
project mount as `PermissionDenied` before any I/O. The plugin's own host view
of the project is read-only (the dsh container mounts the projects root that
way), so listing and inspecting templates happen on the host while saving always
goes through this RPC.

The guest API exposes no watcher, so container-backed filesystem targets report
`FS_IO_ERROR` (`Filesystem watching is not supported by this provider.`) for
`watch`. Host-side workspace file previews and change watches use DSH's local
filesystem backend and its native watcher; only container-targeted watches stay
unsupported.

Commands and daemons inherit the guest agent's environment, minus the reserved
`DSH_PODMAN` namespace: the agent's own token stays with the agent instead of
being copied into everything it starts. A daemon started with `inheritEnv=false`
instead receives only the `PATH`/`HOME` baseline plus its own `env`.

Each container also carries ordered **PATH additions**. The orchestrator
persists them (`SetContainerPaths`) and hands them to the guest agent as
`DSH_PODMAN_GUEST_PATHS` on every create or recreate; the agent holds them in
memory (`SetPaths`/`GetPaths` over its gRPC API) and prepends them to the PATH
of every process it starts, including the plugin's `ctx.subprocess` provider, so
the built-in shell and filesystem tools see them too. Changing the list does not
recreate the container, so daemons started earlier keep their old PATH.

Under `read-only` permission the harness sandbox cannot confine commands (the
plugin replaces `ctx.subprocess`/`ctx.fs` and unwraps the `landlock-run`
wrapper), so the plugin enforces the mode itself: a shell or file tool runs only
when every mount that carries a mode is `read_only`. Otherwise the plugin asks
through the approval service under the reserved tool name
`dsh_podman_builtin_remount_read_only` — which the browser half renders with its
own **Remount & run** labels — and, on approval, recreates the container with
the read-write mounts forced read-only before running the tool. The harness's
`sandbox_permissions` escalation is granted without prompting for the same
reason: the widening it asks for has no effect here.

Read-only is enforced on the container a tool targets, not on the whole
workspace. Other containers in the same workspace may still hold read-write
mounts and run daemons, and a workspace's containers share a pod network
namespace, so a command that is allowed under read-only can reach a sibling
container over localhost and have it write. Read-only confines the session's own
container; it is not a guarantee that nothing in the workspace can be written.

Recreating a container or shutting down the orchestrator first asks the
container's guest agent to gracefully stop its daemons (SIGTERM, ~10s grace)
before podman tears the container down.

## Published ports

A daemon listening inside a pod is not reachable from the host: each pod has its
own network namespace and nothing publishes ports. `container_publish_port`
brings one TCP port out, through two forwards:

```
client -> <address>:<port> -> gateway -> unix socket (socket root) -> guest agent -> 127.0.0.1:<pod port>
```

The **guest agent** listens on a short, deterministic Unix socket inside the
container's own socket directory — the one shared with the orchestrator and the
plugin, where its own `guest.sock` lives — and forwards each connection to
`127.0.0.1:<port>` inside the pod. The **gateway** — a container the standard
install ships, on the host network — mounts the same socket root, binds
`127.0.0.1:<host port>` and forwards to that socket. It returns the address
alongside the port, so the tool can answer `tcp://127.0.0.1:6666`; the address
belongs to the gateway, which is what would let a later HTTP publish answer a
hostname instead.

The **orchestrator** owns the lifecycle. It records every published port on the
container, re-creates the guest socket after a container recreate (the gateway
binding survives, so the host port does not move) and releases the binding when
the port is unpublished, the container is removed, or its workspace is torn
down. No published port lives only in the gateway: it holds bindings only while
the orchestrator keeps a lease stream open, so an orchestrator that stops or
crashes cannot leave a host port behind, and a gateway that restarts is re-bound
from the store.

Only TCP is implemented. The wire format, the stored record and the returned
address string already carry a protocol, so a later UDP or HTTP publish does not
have to change them. The gateway is optional: only publishing needs it, and
without it that tool reports it is not running while every other feature is
unaffected.

## Images

The orchestrator builds workspace images through Podman (see
[Usage](usage.md#image-model) for the primitive/base/custom tiers). Base images
are built locally from their primitive reference (or pulled when
`DSH_PODMAN_BASE_IMAGE_PREFIX` points at a registry) without any guest-agent
binary. The guest agent is provided at container creation by mounting its own
image read-only into the container (see [Configuration](configuration.md)).
Custom images are layered on top of a parent image and add extra packages. Every
build streams its context to the Podman API as a tar holding the generated
Containerfile, so a build writes nothing to the orchestrator's state directory.

Container templates build a deterministic custom image per template:
`template-<sanitized file basename>-<first 8 hex of sha256(absolute template
path)>`. The plugin compares the template's canonical package list with what
`ListImages` reports and rebuilds only when it (or the parent base) differs; a
template whose packages are all base built-ins names the base image instead and
builds nothing, and a template-built image is removed after its last container
changes image or is removed, or when a base-only template supersedes it,
provided no container, default image or parent image uses it. Loading a template
creates a container through `CreateWorkspace`/`StartContainer`; the default
container gets the workspace project mount added first (a mode the template
declares is kept, and it is read-write when omitted), while a named container
gets exactly the mounts the template writes. The template's ports are published
after the container exists — a publishing failure is a warning, not a failed
load. Replacing an existing container is an edit: the popup opens the edit
editor with the template's fields filled in (the fields it omits stay as the
container currently has them, and its ports stay out of the editor) and the
normal edit-apply path updates the container, so nothing is removed or recreated
up front. The template's ports are then published through the same warning-only
path.

`image_rebuild_all` first ensures every base image (building locally or pulling
from a public registry per `DSH_PODMAN_BASE_IMAGE_PREFIX`), then rebuilds the
stored custom images **in dependency order** — each parent before the images
derived from it. An image whose rebuild fails, and every image that depends on
it, is reported in `skipped` while the rest continue. A base image the call
could not build or pull is reported there too, by its short name; `rebuilt`
lists only the custom images, so it never names a base the call had to ensure.

When a host cache is configured (`DSH_PODMAN_HOST_*_CACHE`, mounted into both
the build container and the orchestrator), builds reuse downloaded packages. The
Podman page reports each cache's size and can clean it — keep the newest version
of every package, or empty the cache. The builder serializes a cleanup against
builds with a read/write lock, so a cleanup never deletes a package out from
under a running build.

## Podman page transport

The Podman page talks to the host over authenticated fetch routes below the
harness API path, registered on the connection service so the carrier applies
its Host/Origin fence and browser authentication first. The settings card uses
`/api/podman/card`:

- `GET` returns the live orchestrator snapshot (containers, images, workspaces,
  volumes, secrets, caches), built fresh on every request.
- `POST` runs exactly one command (`remove` / `recreate` / `create` /
  `image_rebuild` / `image_rebuild_all` / volume / secret / secret-env / mount
  ops) against the orchestrator and returns the notice to show.

The load-template popup uses its own route (`/api/podman/templates`), because
its operations return structured results rather than one notice: `GET` lists the
project's `.dsh-podman` templates from the host filesystem (the read-only view
the workspace directory picker also reads), and `POST` inspects a template
(including an upload), builds the image it needs, creates a container from it,
or publishes the ports of a template whose replace the edit editor applied.

The plugin's own config therefore holds **only real preferences**: the default
image, the default environment, and the page's active locale (`uiLocale`, so the
host can render approval text in the session language — see
[Approval](usage.md#approval)). They are volatile fields, so an edit applies
without reloading the plugin. Nothing derived from the orchestrator is
persisted, and no command round-trips through the config document.

## Podman terminal transport

The Podman terminal tab talks to guest ptys through its own authenticated routes
on the same connection service (`/api/podman/terminal`,
`/api/podman/terminal/shells`, `/api/podman/terminal/retained`). The open route
streams newline-delimited JSON frames (ready, snapshot, base64 output, title,
exit, error, detached) and takes control requests (input, resize, rename, close)
over a POST; the carrier applies the same Host/Origin fence and browser
authentication as the card route.

Each terminal is keyed by `(sessionId, tabId)` and retained by the host: the
guest pty stays alive while no browser is attached, and every chunk is also fed
to a headless terminal emulator whose serialized screen is replayed on reattach,
so a reload keeps the shell and its scrollback. Shell discovery runs inside the
target container: candidate names are resolved with POSIX `command -v` on the
container's PATH (including the deployment's PATH additions) and merged with
`/etc/shells` and `$SHELL`, so only shells the container really provides are
offered, most capable first — the order mirrors the harness's own candidate
preference and ends with the minimal POSIX shells, and the first entry is the
client's default. The tab's workspace is resolved by the host from the session's
original project — never chosen, shown or defaulted in the browser — while the
shell opens in the session's effective working directory when that directory is
inside the workspace or covered by a mount of the same default container. A
persisted directory outside both is restored to the original project before the
shell starts. The client only uses the project name and workspace slug it is
given; the selected path is re-verified before the shell starts.
