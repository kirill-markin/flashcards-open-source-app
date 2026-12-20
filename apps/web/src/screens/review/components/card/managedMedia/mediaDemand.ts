import type { MediaBlobCacheRecord } from "../../../../../localDb/mediaTransfers";
import type { MediaAsset } from "../../../../../types";
import { mediaFailure, type MediaFileError } from "../../../../../media/offlineMediaErrors";

export type MediaDemand = Readonly<{ signal: AbortSignal; priority: "visible" | "prepare" | "bulk" }>;

export type DeferBackground = (error: MediaFileError) => () => void;

type Consumer = Readonly<{
  priority: MediaDemand["priority"];
  resolve: (record: MediaBlobCacheRecord) => void;
  reject: (error: unknown) => void;
}>;

type Task = {
  assetId: string;
  consumers: Set<Consumer>;
  controller: AbortController;
  deferred: MediaFileError | null;
  run: (signal: AbortSignal, visible: () => boolean, deferBackground: DeferBackground) => Promise<MediaBlobCacheRecord>;
  running: boolean;
};

function rank(task: Task): number {
  let priority = 0;
  for (const consumer of task.consumers) {
    if (consumer.priority === "visible") return 2;
    if (consumer.priority === "prepare") priority = 1;
  }
  return priority;
}

function createScheduler() {
  const tasks = new Map<string, Task>();
  let running = 0;

  // Reserve a slot for mounted media even during a long download and next-card preparation.
  function pump(): void {
    while (running < 3) {
      let selected: Task | undefined;
      let key = "";
      for (const [id, task] of tasks) {
        if (!task.running && (!selected || rank(task) > rank(selected))) {
          selected = task;
          key = id;
        }
      }
      if (!selected || (running === 2 && rank(selected) < 2)) return;
      const task = selected;
      task.running = true;
      running += 1;
      const deferBackground: DeferBackground = (error) => {
        // Only visible consumers may keep a contested lock request alive.
        if (rank(task) !== 2) {
          if (tasks.get(key) === task) tasks.delete(key);
          throw error;
        }
        task.deferred = error;
        for (const consumer of task.consumers) {
          if (consumer.priority === "visible") continue;
          task.consumers.delete(consumer);
          consumer.reject(error);
        }
        return () => { task.deferred = null; };
      };
      void task.run(task.controller.signal, () => rank(task) === 2, deferBackground).then((record) => {
        if (tasks.get(key) === task) tasks.delete(key);
        for (const consumer of task.consumers) consumer.resolve(record);
      }, (error: unknown) => {
        if (tasks.get(key) === task) tasks.delete(key);
        for (const consumer of task.consumers) consumer.reject(error);
      }).finally(() => {
        running -= 1;
        pump();
      });
    }
  }

  return async function schedule(
    asset: MediaAsset, demand: MediaDemand, run: Task["run"],
  ): Promise<MediaBlobCacheRecord> {
    demand.signal.throwIfAborted();
    const key = JSON.stringify([asset.workspaceId, asset.sha256]);
    const task: Task = tasks.get(key) ?? {
      assetId: asset.mediaAssetId, consumers: new Set(), controller: new AbortController(),
      running: false, deferred: null, run,
    };
    if (task.deferred && demand.priority !== "visible") throw task.deferred;
    tasks.set(key, task);
    let release: (() => void) | undefined;
    try {
      return await new Promise<MediaBlobCacheRecord>((resolve, reject) => {
        const consumer = { priority: demand.priority, resolve, reject };
        task.consumers.add(consumer);
        release = () => {
          task.consumers.delete(consumer);
          reject(demand.signal.reason);
          if (task.consumers.size !== 0) return;
          if (tasks.get(key) === task) tasks.delete(key);
          task.controller.abort();
          pump();
        };
        demand.signal.addEventListener("abort", release, { once: true });
        pump();
      });
    } catch (error) {
      demand.signal.throwIfAborted();
      // A 404 for one alias does not rule out another asset serving the same digest.
      if (asset.mediaAssetId === task.assetId || mediaFailure(error) !== "missing") throw error;
      return schedule(asset, demand, run);
    } finally {
      if (release) demand.signal.removeEventListener("abort", release);
    }
  };
}

const schedulers = new WeakMap<AbortSignal, ReturnType<typeof createScheduler>>();

export function requestMedia(
  lifetime: AbortSignal, asset: MediaAsset, demand: MediaDemand, run: Task["run"],
): Promise<MediaBlobCacheRecord> {
  const schedule = schedulers.get(lifetime) ?? createScheduler();
  schedulers.set(lifetime, schedule);
  return schedule(asset, demand, run);
}
