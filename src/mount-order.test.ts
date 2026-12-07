// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { type OrderedMount, orderedMounts } from "./mount-order.js";

function mount(
  kind: string,
  project: string,
  destination: string,
  mode: string,
): OrderedMount {
  return { kind, project, destination, mode };
}

function labels(
  ordered: readonly { mount: OrderedMount }[],
): string[] {
  return ordered.map(({ mount }) =>
    mount.kind === "project"
      ? `project:${mount.project}`
      : `${mount.kind}:${mount.destination}`
  );
}

test("the main project mount is first and other projects sort by name", () => {
  const mounts = [
    mount("volume", "", "/cache", "read_write"),
    mount("project", "zeta", "", "read_write"),
    mount("project", "app", "", "read_only"),
    mount("project", "alpha", "", "read_write"),
  ];

  const ordered = orderedMounts(mounts, "app");

  assert.deepEqual(labels(ordered), [
    "project:app",
    "project:alpha",
    "project:zeta",
    "volume:/cache",
  ]);
  // The rows keep the index they had in the draft.
  assert.deepEqual(ordered.map(({ index }) => index), [2, 3, 1, 0]);
});

test("project mode does not split the project group", () => {
  const mounts = [
    mount("project", "beta", "", "read_only"),
    mount("project", "alpha", "", "read_write"),
    mount("project", "gamma", "", "read_only"),
  ];

  assert.deepEqual(
    labels(orderedMounts(mounts, "app")),
    ["project:alpha", "project:beta", "project:gamma"],
  );
});

test("kinds keep their order and paths sort inside each kind", () => {
  const mounts = [
    mount("secret", "", "/run/b", "read_only"),
    mount("volume", "", "/z", "read_write"),
    mount("tmpfs", "", "/tmp", "read_write"),
    mount("project", "z", "", "read_write"),
    mount("project", "app", "", "read_only"),
    mount("volume", "", "/a", "read_only"),
    mount("project", "a", "", "read_write"),
    mount("secret", "", "/run/a", "read_only"),
    mount("tmpfs", "", "/var/tmp", "read_write"),
  ];

  const ordered = orderedMounts(mounts, "app");

  assert.deepEqual(labels(ordered), [
    "project:app",
    "project:a",
    "project:z",
    "volume:/a",
    "volume:/z",
    "secret:/run/a",
    "secret:/run/b",
    "tmpfs:/tmp",
    "tmpfs:/var/tmp",
  ]);
  assert.deepEqual(
    ordered.map(({ index }) => index),
    [4, 6, 3, 5, 1, 7, 0, 2, 8],
  );
});

test("volume mode does not split the volume group", () => {
  const mounts = [
    mount("volume", "", "/z", "read_write"),
    mount("volume", "", "/a", "read_only"),
    mount("volume", "", "/m", "read_write"),
  ];

  assert.deepEqual(
    labels(orderedMounts(mounts, "app")),
    ["volume:/a", "volume:/m", "volume:/z"],
  );
});

test("equal paths keep the draft order", () => {
  const mounts = [
    mount("volume", "", "/cache", "read_write"),
    mount("volume", "", "/cache", "read_only"),
    mount("project", "same", "", "read_write"),
    mount("project", "same", "", "read_only"),
  ];

  const ordered = orderedMounts(mounts, "");

  assert.deepEqual(labels(ordered), [
    "project:same",
    "project:same",
    "volume:/cache",
    "volume:/cache",
  ]);
  assert.deepEqual(ordered.map(({ index }) => index), [2, 3, 0, 1]);
});

test("without a primary project, projects still come first", () => {
  const mounts = [
    mount("volume", "", "/cache", "read_write"),
    mount("project", "z", "", "read_only"),
    mount("project", "a", "", "read_write"),
  ];

  assert.deepEqual(
    labels(orderedMounts(mounts, "")),
    ["project:a", "project:z", "volume:/cache"],
  );
});
