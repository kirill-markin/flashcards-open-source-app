export const chartAnnotationTargetKeys = [
  "web-engaged",
  "app-store",
  "google-play",
  "who-paid-us",
  "new-and-returning",
  "catalog-installs",
  "social-connections",
  "browser-checks",
  "home-screen-widgets",
] as const;

export type ChartAnnotationTargetKey = (typeof chartAnnotationTargetKeys)[number];

export type AdminChartAnnotationInput = Readonly<{
  at: string;
  shortText: string;
  longText: string;
  sourceUrl: string | null;
  targetKeys: ReadonlyArray<ChartAnnotationTargetKey>;
}>;

export type AdminChartAnnotation = AdminChartAnnotationInput & Readonly<{
  id: string;
  createdAt: string;
  createdBy: string;
  updatedAt: string;
  updatedBy: string;
}>;

export type AdminChartAnnotationListResponse = Readonly<{
  annotations: ReadonlyArray<AdminChartAnnotation>;
}>;
