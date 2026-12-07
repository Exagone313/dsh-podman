// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import test from "node:test";
import assert from "node:assert/strict";
import { imageReferences } from "./image-use.js";

test("image use collects containers, parents and the default image", () => {
  const used = imageReferences(
    [
      { imageId: "base", parent: "ubuntu" },
      { imageId: "child", parent: "template-web-12345678" },
      { imageId: "other", parent: "" },
    ],
    [{ imageId: "container-image" }, { imageId: "" }],
    "default-image",
  );
  assert.deepEqual([...used].sort(), [
    "container-image",
    "default-image",
    "template-web-12345678",
    "ubuntu",
  ]);
});

test("an image nothing references stays unused", () => {
  const used = imageReferences(
    [{ imageId: "template-web-12345678", parent: "ubuntu" }],
    [{ imageId: "another-image" }],
    "ubuntu",
  );
  assert.equal(used.has("template-web-12345678"), false);
});

test("empty parents and an empty default image add nothing", () => {
  const used = imageReferences(
    [{ imageId: "image", parent: "" }],
    [],
    "",
  );
  assert.deepEqual([...used], []);
});
