// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// Mount identity and equality, kept free of UI imports so the comparison can be
// unit-tested on its own. The editor's display order is a separate concern:
// orderedMounts() sorts the rows, while the wire order the orchestrator stores
// is whatever its individual mount commands left behind.

import type { MountInput } from "./card-protocol.js";

// The identity a mount keeps across an edit: its source and destination, but
// not its mode, which the row changes in place.
export function mountKey(mount: MountInput): string {
  if (mount.kind === "tmpfs") return `tmpfs|${mount.destination}`;
  if (mount.kind === "volume") {
    return `volume|${mount.volume}|${mount.destination}`;
  }
  if (mount.kind === "secret") {
    return `secret|${mount.secret}|${mount.destination}`;
  }
  return `project|${mount.project}|${mount.destination}`;
}

export function mountInputsEqual(a: MountInput, b: MountInput): boolean {
  return mountKey(a) === mountKey(b) && a.mode === b.mode;
}

// Mounts are compared as a multiset, not a sequence. A template apply adds,
// removes and updates mounts one command at a time, and an add appends to the
// stored list, so the same mounts can reach the snapshot in a different order
// than the draft. Matching each mount against an unmatched copy keeps duplicate
// identities one-to-one while ignoring that order.
export function mountsEqual(
  a: readonly MountInput[],
  b: readonly MountInput[],
): boolean {
  if (a.length !== b.length) return false;
  const unmatched = [...b];
  for (const mount of a) {
    const index = unmatched.findIndex((candidate) =>
      mountInputsEqual(candidate, mount)
    );
    if (index === -1) return false;
    unmatched.splice(index, 1);
  }
  return true;
}
