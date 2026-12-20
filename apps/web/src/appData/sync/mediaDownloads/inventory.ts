import { workspaceMediaAssets, workspaceMediaCards } from "../../../localDb/mediaTransfers/offlineMedia";
import { collectManagedMediaReferences } from "../../../media/managedMediaMarkdown";
import type { MediaAsset } from "../../../types";

export type MediaInventory = Readonly<{
  files: ReadonlyMap<string, ReadonlyArray<MediaAsset>>;
  unregistered: number;
  pending: number;
  generationFailed: number;
  invalid: number;
}>;

export async function readMediaInventory(workspaceId: string, signal: AbortSignal): Promise<MediaInventory> {
  const ready = new Set<string>();
  const pending = new Set<string>();
  const failed = new Set<string>();
  let lastYield = performance.now();
  for await (const card of workspaceMediaCards(workspaceId, signal)) {
    for (const text of [card.frontText, card.backText]) {
      for (const { mediaAssetId, state } of collectManagedMediaReferences(text)) {
        if (state === "ready") ready.add(mediaAssetId);
        else if (state === "pending") pending.add(mediaAssetId);
        else failed.add(mediaAssetId);
      }
    }
    if (performance.now() - lastYield > 12) {
      await new Promise<void>((resolve) => window.setTimeout(resolve, 0));
      lastYield = performance.now();
    }
  }
  signal.throwIfAborted();
  const files = new Map<string, MediaAsset[]>();
  let invalid = 0;
  if (ready.size > 0) {
    for (const asset of await workspaceMediaAssets(workspaceId)) {
      if (asset.deletedAt !== null || !ready.delete(asset.mediaAssetId)) continue;
      const aliases = files.get(asset.sha256) ?? [];
      if (aliases.length > 0 && aliases[0].sizeBytes !== asset.sizeBytes) {
        invalid += 1;
        continue;
      }
      aliases.push(asset);
      files.set(asset.sha256, aliases);
    }
  }
  return { files, unregistered: ready.size, pending: pending.size, generationFailed: failed.size, invalid };
}
