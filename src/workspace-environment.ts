// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// rc.1 workspaces own their environment: the project directory is the main
// directory of the workspace's default environment, not a `path` field on the
// workspace itself.
import { normalizeFsKey } from "./fs-key.js";

export function workspaceDirectory(registry: any, workspace: any): string {
  const workspaceId = String(workspace?.id ?? "");
  const environmentId = workspace?.defaultEnvironmentId;
  if (typeof environmentId !== "string" || environmentId === "") {
    throw new Error(
      `workspace ${JSON.stringify(workspaceId)} has no default environment`,
    );
  }
  const environments = registry?.environments;
  if (typeof environments?.mainDirectory !== "function") {
    throw new Error(
      `workspace registry cannot resolve environment ${
        JSON.stringify(environmentId)
      } for workspace ${JSON.stringify(workspaceId)}`,
    );
  }
  let directory: unknown;
  try {
    directory = environments.mainDirectory(environmentId);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `workspace ${JSON.stringify(workspaceId)} environment ${
        JSON.stringify(environmentId)
      } is unavailable: ${message}`,
    );
  }
  if (typeof directory !== "string" || directory === "") {
    throw new Error(
      `workspace ${JSON.stringify(workspaceId)} environment ${
        JSON.stringify(environmentId)
      } has no main directory`,
    );
  }
  return directory;
}

// extraWorkspaceDirectory returns an additional environment directory that
// contains the path but is outside the main directory's project mount. rc.1
// allows several directories in one environment; dsh-podman mounts only the
// main directory, so operations on the others fail explicitly.
export function extraWorkspaceDirectory(
  registry: any,
  workspace: any,
  path: unknown,
): string | undefined {
  if (typeof path !== "string" || path === "") return undefined;
  const environments = registry?.environments;
  const environmentId = workspace?.defaultEnvironmentId;
  if (
    typeof environments?.require !== "function" ||
    typeof environmentId !== "string" ||
    environmentId === ""
  ) {
    return undefined;
  }
  const environment = environments.require(environmentId);
  const resources = environment?.resources;
  if (!Array.isArray(resources) || resources.length <= 1) return undefined;
  const main = workspaceDirectory(registry, workspace);
  const mainKey = normalizeFsKey(main);
  const targetKey = normalizeFsKey(path);
  if (targetKey === mainKey || targetKey.startsWith(`${mainKey}/`)) {
    return undefined;
  }
  for (const resource of resources.slice(1)) {
    const directory = resource?.path;
    if (typeof directory !== "string" || directory === "") continue;
    const key = normalizeFsKey(directory);
    if (targetKey === key || targetKey.startsWith(`${key}/`)) {
      return directory;
    }
  }
  return undefined;
}

export function unsupportedExtraDirectoryError(directory: string): Error {
  return new Error(
    `workspace environment directory ${
      JSON.stringify(directory)
    } is not mounted in the workspace container; dsh-podman supports only a workspace's main directory`,
  );
}
