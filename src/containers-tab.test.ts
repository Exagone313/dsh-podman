// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
// Importing the client modules here also typechecks them under the host program,
// which has no DOM lib: they must stay environment-free.
import {
  PODMAN_CONTAINERS_KIND,
  PODMAN_CONTAINERS_TAB_ID,
  resolveContainersOpen,
} from "./client/containers-tab.js";
import {
  openPluginSettings,
  PLUGIN_PACKAGE,
  setPluginNavigation,
} from "./client/plugin-navigation.js";

function clientSource(name: string): string | undefined {
  const url = new URL(`../src/client/${name}`, import.meta.url);
  return existsSync(url) ? readFileSync(url, "utf8") : undefined;
}

test("the containers panel is its own tab type", () => {
  assert.equal(PODMAN_CONTAINERS_KIND, "podman-containers");
  assert.equal(
    PODMAN_CONTAINERS_TAB_ID,
    "@exagone313/dsh-podman#containers",
  );
  // The terminal owns the bundle's plain id; a second type must not collide on
  // the registration id or on the kind.
  assert.notEqual(PODMAN_CONTAINERS_TAB_ID, "@exagone313/dsh-podman");
  assert.notEqual(PODMAN_CONTAINERS_KIND, "podman-terminal");
});

test("the containers panel reloads from a footer action", (t) => {
  const source = clientSource("podman-containers.tsx");
  if (source === undefined) {
    t.skip("not a source checkout");
    return;
  }
  // The refresh is the snapshot reload, worded and gated like the settings
  // page's footer button.
  assert.match(source, /onClick=\{props\.reload\}/);
  assert.match(source, /disabled=\{state\.busy\}/);
  assert.match(source, /state\.busy \? t\("busy"\) : t\("reload"\)/);
  // It sits after the workspace block, before the pane closes, so it stays at
  // the bottom instead of moving into the header.
  const content = source.indexOf("<WorkspaceSection");
  const reload = source.indexOf("onClick={props.reload}");
  const end = source.indexOf("</section>", content);
  assert.ok(content >= 0 && reload > content && reload < end);
});

test("the settings action opens this bundle's page", () => {
  const opened: string[] = [];
  setPluginNavigation({ openBundle: (name) => opened.push(name) });
  openPluginSettings();
  assert.deepEqual(opened, [PLUGIN_PACKAGE]);
  assert.equal(PLUGIN_PACKAGE, "@exagone313/dsh-podman");
  setPluginNavigation(undefined);
  // Without the service the action is a no-op, not a failed click.
  openPluginSettings();
  assert.deepEqual(opened, [PLUGIN_PACKAGE]);
});

test("the command opens the panel at its captured target", () => {
  const opened: Array<[string, string]> = [];
  const captured = { id: "pane-1" };
  const resolution = resolveContainersOpen({
    commandTarget: (target) => target === captured ? captured : undefined,
    openTabFromTarget: (kind, target) => opened.push([kind, target.id]),
  }, captured);
  assert.equal(resolution.status, "handled");
  if (resolution.status === "handled") resolution.run();
  assert.deepEqual(opened, [[PODMAN_CONTAINERS_KIND, "pane-1"]]);

  // No capturable session means the command reports why it was blocked.
  assert.deepEqual(
    resolveContainersOpen({
      commandTarget: () => undefined,
      openTabFromTarget: () => {},
    }, null),
    { status: "blocked" },
  );
});
