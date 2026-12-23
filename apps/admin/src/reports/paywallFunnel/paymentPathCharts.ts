import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";
import type { FunnelStage } from "../funnels/FunnelStepsChart";
import type { PaymentPathsReport } from "./paymentPaths";

const labels = {
  opened: "Opened app on a later day",
  eligible: "Eligible for offer",
  hint: "Saw chat hint",
  previewed: "Started preview",
  kept: "Tapped Keep",
  tapped: "Tapped Premium",
  paywallOpened: "Paywall opened",
  priced: "Saw price",
  chosePremium: "Chose Premium",
  choseStyles: "Chose Styles",
  checkout: "Requested checkout",
  trial: "Started trial",
  paid: "Payment confirmed",
};

const trialSteps = ["priced", "chosePremium", "checkout", "trial"] as const;

function definePath<Step extends keyof typeof labels>(
  funnelId: string,
  title: string,
  entryLabel: string,
  steps: ReadonlyArray<Step>,
  getCounts: (report: PaymentPathsReport) => Readonly<Record<"entered" | "maturing" | Step, number>>,
) {
  const anchor: FunnelAnchor<"entered" | Step> = { funnelId, stepIds: ["entered", ...steps] };
  const milestones = anchor.stepIds.map((id) => ({ id, label: id === "entered" ? entryLabel : labels[id] }));
  return {
    anchor,
    title,
    milestones,
    buildView(report: PaymentPathsReport) {
      const counts = getCounts(report);
      const stages: ReadonlyArray<FunnelStage<string>> = milestones.map((step) => {
        const stage = { ...step, count: counts[step.id] };
        if (step.id === "tapped") return { ...stage, population: "taps", unavailable: !report.settings.tapAvailable };
        if (step.id === "paywallOpened") {
          return { ...stage, population: report.settings.partial ? "openings" : "taps", unavailable: !report.settings.openingAvailable };
        }
        return stage;
      });
      return { stages, hasEntries: counts.entered > 0, maturing: counts.maturing, entered: counts.entered };
    },
  };
}

export const paymentPathCharts = [
  definePath("ai-limit", "AI limit → Premium trial", "Reached AI limit", trialSteps, (report) => report.aiLimit),
  definePath("app-open", "App open after 2+ study days → Premium trial", "Studied on 2+ days",
    ["opened", "eligible", ...trialSteps], (report) => report.appOpen),
  definePath("chat-result", "5+ cards in chat → Premium trial", "Saved 5+ cards in one free chat",
    ["hint", ...trialSteps], (report) => report.chatResult),
  definePath("settings", "Settings → Premium trial", "Opened Settings",
    ["tapped", "paywallOpened", ...trialSteps], (report) => report.settings),
  definePath("styles", "Style settings → Styles payment", "Opened style settings",
    ["previewed", "kept", "priced", "choseStyles", "checkout", "paid"], (report) => report.styles),
];
