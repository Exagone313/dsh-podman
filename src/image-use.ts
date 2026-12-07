// SPDX-FileCopyrightText: 2026 Elouan Martinet <exa@elou.world>
//
// SPDX-License-Identifier: MIT

// The images a configuration uses: every container's image, the configured
// default image and every image named as another image's parent. The settings
// card's Unused chip and the host's template-image cleanup share this one rule,
// so an image the card calls unused is exactly an image cleanup may remove.

export function imageReferences(
  images: readonly { imageId: string; parent?: string }[],
  containers: readonly { imageId: string }[],
  defaultImage: string,
): Set<string> {
  const used = new Set<string>();
  for (const container of containers) {
    if (typeof container.imageId === "string" && container.imageId !== "") {
      used.add(container.imageId);
    }
  }
  for (const image of images) {
    if (image.parent !== undefined && image.parent !== "") {
      used.add(image.parent);
    }
  }
  if (typeof defaultImage === "string" && defaultImage !== "") {
    used.add(defaultImage);
  }
  return used;
}
