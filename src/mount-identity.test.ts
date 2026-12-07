// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import type { MountInput } from "./client/card-protocol.js";
import { mountsEqual } from "./client/mount-identity.js";

const project = (mode = "read_write"): MountInput => ({
  kind: "project",
  project: "app",
  destination: "",
  mode,
  volume: "",
  secret: "",
});

const volume = (mode = "read_write"): MountInput => ({
  kind: "volume",
  project: "",
  destination: "/cache",
  mode,
  volume: "cache",
  secret: "",
});

const tmpfs = (): MountInput => ({
  kind: "tmpfs",
  project: "",
  destination: "/tmp/scratch",
  mode: "read_write",
  volume: "",
  secret: "",
});

test("mounts compare without their order", () => {
  assert.equal(
    mountsEqual([project(), volume(), tmpfs()], [tmpfs(), project(), volume()]),
    true,
  );
});

test("a mount appended by the server still equals the template draft", () => {
  // The template draft lists the volume before the tmpfs, while applying the
  // template appended the tmpfs after the volume already stored on the server.
  const draft = [project(), volume(), tmpfs()];
  const server = [project(), tmpfs(), volume()];
  assert.equal(mountsEqual(server, draft), true);
});

test("a mode change still makes the mount list different", () => {
  assert.equal(
    mountsEqual([project("read_write")], [project("read_only")]),
    false,
  );
  assert.equal(
    mountsEqual([volume("read_write")], [volume("read_only")]),
    false,
  );
});

test("an added or removed mount still makes the list different", () => {
  assert.equal(mountsEqual([project()], [project(), volume()]), false);
  assert.equal(mountsEqual([project(), volume()], [project(), tmpfs()]), false);
});

test("duplicate identities match one to one", () => {
  const readWrite = project("read_write");
  const readOnly = project("read_only");
  assert.equal(mountsEqual([readWrite, readOnly], [readOnly, readWrite]), true);
  assert.equal(
    mountsEqual([readWrite, readOnly], [readWrite, readWrite]),
    false,
  );
});
