import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { AdminChartAnnotation, ChartAnnotationTargetKey } from "../../../backend/src/admin/chartAnnotationContract";
import { fetchAdminChartAnnotations } from "../adminApi";
import type { AdminAppConfig } from "../config";

export type ChartAnnotationsState =
  | Readonly<{ status: "loading" }>
  | Readonly<{ status: "error"; message: string }>
  | Readonly<{ status: "ready"; annotations: ReadonlyArray<AdminChartAnnotation> }>;

const noAnnotations: ReadonlyArray<AdminChartAnnotation> = [];

export const ChartAnnotationsContext = createContext<ChartAnnotationsState>({ status: "loading" });

export function useChartAnnotations(): ReadonlyArray<AdminChartAnnotation> {
  const state = useContext(ChartAnnotationsContext);
  return state.status === "ready" ? state.annotations : noAnnotations;
}

export function selectChartAnnotations(
  annotations: ReadonlyArray<AdminChartAnnotation>,
  targets: ReadonlyArray<ChartAnnotationTargetKey>,
): ReadonlyArray<AdminChartAnnotation> {
  return targets.length === 0 ? noAnnotations : annotations.filter((annotation) =>
    targets.some((target) => annotation.targetKeys.includes(target)));
}

export function useChartAnnotationNotes(target: ChartAnnotationTargetKey | undefined): ReadonlyArray<AdminChartAnnotation> {
  const annotations = useChartAnnotations();
  return useMemo(() => target === undefined ? noAnnotations : selectChartAnnotations(annotations, [target]), [annotations, target]);
}

export type AdminChartAnnotations = Readonly<{
  state: ChartAnnotationsState;
  retry: () => void;
  onSaved: (annotation: AdminChartAnnotation) => void;
  onDeleted: (id: string) => void;
}>;

export function useAdminChartAnnotations(
  config: AdminAppConfig | null,
  onTerminalAdminError: (error: unknown, config: AdminAppConfig) => boolean,
): AdminChartAnnotations {
  const [state, setState] = useState<ChartAnnotationsState>({ status: "loading" });
  const [revision, setRevision] = useState<number>(0);

  useEffect(() => {
    if (config === null) return;
    const controller = new AbortController();
    void fetchAdminChartAnnotations(config, controller.signal).then((annotations) => {
      if (!controller.signal.aborted) setState({ status: "ready", annotations });
    }).catch((error: unknown) => {
      if (controller.signal.aborted || onTerminalAdminError(error, config)) return;
      setState({ status: "error", message: error instanceof Error ? error.message : String(error) });
    });
    return () => controller.abort();
  }, [config, onTerminalAdminError, revision]);

  const retry = useCallback((): void => {
    setState({ status: "loading" });
    setRevision((value) => value + 1);
  }, []);

  const onSaved = useCallback((annotation: AdminChartAnnotation): void => {
    setState((current) => current.status === "ready" ? {
      status: "ready",
      annotations: [...current.annotations.filter(({ id }) => id !== annotation.id), annotation]
        .sort((left, right) => left.at.localeCompare(right.at) || left.id.localeCompare(right.id)),
    } : current);
  }, []);

  const onDeleted = useCallback((id: string): void => {
    setState((current) => current.status === "ready" ? {
      status: "ready",
      annotations: current.annotations.filter((annotation) => annotation.id !== id),
    } : current);
  }, []);

  return { state, retry, onSaved, onDeleted };
}
