import type { TranslationKey, TranslationValues } from "../../../../i18n";

export const aiImportSources = [
  { id: "quizlet", brandName: "Quizlet", formats: null },
  { id: "anki", brandName: "Anki", formats: ".apkg, .colpkg" },
  { id: "noji", brandName: "Noji", formats: ".csv, .ofc" },
  { id: "knowt", brandName: "Knowt", formats: ".pdf" },
  { id: "remnote", brandName: "RemNote", formats: ".apkg, .md, .txt" },
  { id: "brainscape", brandName: "Brainscape", formats: ".csv" },
  { id: "studysmarter", brandName: "StudySmarter", formats: ".csv" },
  { id: "cram", brandName: "Cram", formats: ".csv" },
  { id: "mochi", brandName: "Mochi", formats: ".mochi" },
  { id: "supermemo", brandName: "SuperMemo", formats: ".xml" },
  { id: "ankiapp", brandName: "AlgoApp (formerly AnkiApp)", formats: ".zip, .xml" },
  { id: "gizmo", brandName: "Gizmo", formats: ".pdf" },
  { id: "other", brandName: null, formats: "CSV, TXT, XLSX, PDF" },
] as const;

export type AiImportSource = (typeof aiImportSources)[number];
export type AiImportSourceId = AiImportSource["id"];

type Translate = (key: TranslationKey, values?: TranslationValues) => string;

export function aiImportSourceTitle(source: AiImportSource, t: Translate): string {
  return source.brandName === null
    ? t("workspaceImport.ai.otherTitle")
    : t("workspaceImport.ai.title", { source: source.brandName });
}

export function aiImportSourceSubtitle(source: AiImportSource, t: Translate): string {
  return source.formats ?? t("workspaceImport.ai.quizletSubtitle");
}
