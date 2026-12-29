<!--
SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>

SPDX-License-Identifier: MIT
-->

# Install DeepSeek Harness & dsh-podman with rootless Podman

English | [中文](install-dsh-and-dsh-podman.zh.md)

## Goals

The goal of this guide is to install:

- [DeepSeek Harness](https://deepseek.com/harness), referred to later as _dsh_,
  in its own Podman container
- the dsh-podman plugin in dsh, which routes tool filesystem and shell access
  into workspace containers
- the dsh-podman orchestrator, a separate Podman container that integrates with
  Podman
- the dsh-podman gateway, a container used for publishing container ports on
  localhost

Note that if there is existing installation data at `~/.dsh`, it will be reused.

Having the dsh plugin and the orchestrator running as separate containers is an
important part of the security design of dsh-podman: dsh itself doesn't have
direct access to Podman, only the orchestrator does, with limitations. dsh
shouldn't be able to escalate privileges using this path, as the capabilities
provided to dsh are constrained:

- the names of pods, containers, volumes and secrets are prefixed with
  `dsh-podman-`
- mounted paths are limited to bind-mounted project directories and managed
  volumes
- containers are dealt with separately for each dsh workspace.

Nevertheless, it is recommended to run dsh as a dedicated user instead of your
main user.

Note that, for now, network access is not constrained, but support for this
could be added in the future.

## Terminology

- **dsh**: DeepSeek Harness, a plugin-oriented AI agent harness developed by
  DeepSeek
- **dsh-podman**: this project
- **dsh-podman plugin**: the plugin installed in dsh, which provides tools to
  agents and a UI for manual settings, and connects to the orchestrator;
  referred to later as _plugin_
- **dsh-podman orchestrator**: the daemon that receives connections from the
  dsh-podman plugin, has access to the Podman socket and manages containers and
  other resources; it runs in a container; referred to later as _orchestrator_
- **dsh-podman gateway**: the host-network container that publishes guest pod
  ports on the host's loopback (localhost); referred to later as _gateway_
- **Podman socket**: while the Podman client can be used without a daemon, it is
  still possible to enable management through a socket, which is required by the
  orchestrator to work as if it were running on the host system
- **guest container**: a container created by the dsh-podman orchestrator, in
  relation to a dsh workspace
- **dsh workspace**: in dsh, a project uses the name _workspace_, with its own
  dedicated directory

## Requirements

- A user to run dsh as (not root)
- A Linux distribution powered by systemd
- Podman 5 or later; Podman 6 is recommended
- A systemd session as your dsh user (**`sudo -iu` will not work**):
  - by using machinectl (recommended; on some distributions, this command is
    part of the `systemd-container` package; it needs to be run as root or as
    part of the _wheel_ group):
    ```bash
    machinectl shell --uid=your-username
    ```
  - by connecting via SSH
  - by connecting on a tty

## Recommendations

- If you want to start dsh at boot,
  [enable _user lingering_ for your user](https://www.freedesktop.org/software/systemd/man/loginctl.html#enable-linger%20USER%E2%80%A6)
  as root:
  ```bash
  loginctl enable-linger your-username
  ```
- Ensure that Podman is working correctly as your dsh user (⚠️ the first command
  may stop existing containers!):
  ```bash
  podman system migrate
  podman run --rm quay.io/podman/hello
  podman rmi quay.io/podman/hello
  ```

## Preparation

- You need to choose a project root directory. This directory will be mounted
  read-only in dsh (necessary for the integrated project manager) and read-write
  in guest containers. In this guide we will use `${HOME}/project`
  (`%h/project`) but you are free to choose another path, as long as your user
  has read-write access to it.
- Create a project inside the chosen directory. This will be useful to create a
  workspace in dsh to validate the setup.

## Installation

This installation uses
[Podman Quadlet](https://docs.podman.io/en/latest/markdown/podman-systemd.unit.5.html),
which adds Podman integration into systemd.

Note that the dsh-podman plugin will be installed at dsh container startup,
which requires online access.

1. Create the Quadlet directory for your user:
   ```bash
   mkdir -p ~/.config/containers/systemd
   ```
2. Copy the files [dsh.container](../quadlet/dsh.container),
   [dsh-podman-orchestrator.container](../quadlet/dsh-podman-orchestrator.container)
   and [dsh-podman-gateway.container](../quadlet/dsh-podman-gateway.container)
   to `~/.config/containers/systemd/`.
   ```bash
   cp quadlet/* ~/.config/containers/systemd/
   ```
   - Adapt the files to your desired project directory if you wish to change it.
3. Reload systemd session configuration:
   ```bash
   systemctl --user daemon-reload
   ```
4. Check if there are errors in the configuration:
   ```bash
   journalctl --user -e
   ```
5. Start dsh, dsh-podman-orchestrator and dsh-podman-gateway:
   ```bash
   systemctl --user start dsh dsh-podman-orchestrator dsh-podman-gateway
   ```
6. Check if there are startup errors from any container:
   ```bash
   journalctl --user -eu dsh
   ```
   ```bash
   journalctl --user -eu dsh-podman-orchestrator
   ```
   ```bash
   journalctl --user -eu dsh-podman-gateway
   ```
7. View the dsh container logs:
   ```bash
   podman logs dsh
   ```
8. Visit the given URL in the form `http://127.0.0.1:3080/?token=xxx` to access
   dsh.
9. Once your web browser has saved this token, you'll be able to access dsh with
   the URL [http://127.0.0.1:3080/](http://127.0.0.1:3080/).

## Verification

1. Open the sidebar's **Plugins** panel.
2. In the **Installed** section, click on **dsh-podman**.
3. Open the **Status** tab.
4. Check that **dsh-podman**, **dsh-podman-orchestrator** and
   **dsh-podman-gateway** are **ready** and the versions match.

## Set Git identity (recommended)

1. Open the sidebar's **Plugins** panel.
2. In the **Installed** section, click on **dsh-podman**.
3. Open the **Defaults** tab.
4. Next to **Default environment variables**, click on **Git identity**.
5. Enter the name, the email and click on **Apply**.
6. Click on **Save**.
7. Click on **Add missing variables to containers**.
8. Choose **All containers** and click on **Apply**.

## Updating dsh & dsh-podman

Read the [update documentation](./update.md) to know how to manually update or
set up auto-updates.
