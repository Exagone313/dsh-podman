// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

import { mountKindRank } from "./mount-enums.js";

// Whether a mount is the workspace's primary project mount: a project mount
// that names the workspace's own project. The container editor lists that mount
// first and a template exported from the container starts with it, so both read
// this one predicate rather than each deciding for itself.
export function isPrimaryProjectMount(
  mount: { kind: string; project?: string },
  mainProject: string,
): boolean {
  return mount.kind === "project" && mainProject !== "" &&
    mount.project === mainProject;
}

// The fields a mount order reads. The editor draft's MountInput and a
// template's TemplateMount both satisfy it, so the editor and the template
// renderer share one ordering without either importing the other's module.
export interface MountOrderKey {
  kind: string;
  project?: string;
  destination?: string;
}

// The mount fields an ordered editor list reads.
export interface OrderedMount extends MountOrderKey {
  project: string;
  destination: string;
  mode: string;
}

// The category a mount sorts under in an ordered mounts list: the workspace's
// main project mount first, then other projects, volumes, secrets and tmpfs.
// Project and volume modes do not affect the order. The kind order comes from
// MOUNT_KIND_ORDER, which the template renderer uses too, and the primary
// project mount is the one predicate both list and export use, so the list and
// an exported template never disagree on which mount comes first.
function mountRank(mount: MountOrderKey, mainProject: string): number {
  if (isPrimaryProjectMount(mount, mainProject)) return 0;
  return 1 + mountKindRank(mount.kind);
}

// The path a mount sorts by inside its category: a project mounts at its
// project path/name, while volumes, secrets and tmpfs mount at a destination
// path.
function mountSortPath(mount: MountOrderKey): string {
  return mount.kind === "project"
    ? mount.project ?? ""
    : mount.destination ?? "";
}

// compareMountOrder is the one mount order the container editor and the
// template renderer share: the main project mount first, then one category at a
// time, sorted by project path for projects and by destination path for the
// others. It returns 0 for mounts with the same rank and path, leaving stable
// ties to the caller.
export function compareMountOrder(
  left: MountOrderKey,
  right: MountOrderKey,
  mainProject: string,
): number {
  const rank = mountRank(left, mainProject) - mountRank(right, mainProject);
  if (rank !== 0) return rank;
  const a = mountSortPath(left);
  const b = mountSortPath(right);
  return a < b ? -1 : a > b ? 1 : 0;
}

// The mounts in the one order both the editors and a container block list them
// in: the main project mount first, then one category at a time, sorted by
// project path for projects and by destination path for the others. Each entry
// keeps the index it has in the draft, so an edit or a removal still targets the
// entry behind the row.
export function orderedMounts<T extends OrderedMount>(
  mounts: readonly T[],
  mainProject: string,
): { mount: T; index: number }[] {
  return mounts
    .map((mount, index) => ({ mount, index }))
    .sort((left, right) =>
      compareMountOrder(left.mount, right.mount, mainProject)
    );
}
