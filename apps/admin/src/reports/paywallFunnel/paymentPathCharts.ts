import type { FunnelAnchor } from "../funnels/funnelAnchorUrl";
import type { FunnelStage } from "../funnels/FunnelStepsChart";
import type { PaymentPathCounts, PaymentPathsReport } from "./paymentPaths";

const labels = {
  opened: "Opened app on a later day",
  eligible: "Eligible for offer",
  hint: "Saw chat hint",
  hintTapped: "Tapped Premium hint",
  previewed: "Started preview",
  kept: "Tapped Keep",
  tapped: "Tapped Premium",
  paywallOpened: "Paywall opened",
  priced: "Saw price",
  chosePremium: "Chose Premium",
  choseStyles: "Chose Styles",
  checkout: "Requested checkout",
  checkoutLaunched: "Checkout launched (Play)",
  trial: "Started trial",
  paid: "Payment confirmed",
};

const trialSteps = ["paywallOpened", "priced", "chosePremium", "checkout", "checkoutLaunched", "trial"] as const;
const stylesSteps = ["paywallOpened", "priced", "choseStyles", "checkout", "checkoutLaunched", "paid"] as const;

type PaymentStage = FunnelStage<string> & Readonly<{ partial?: boolean }>;

function definePath<Step extends keyof typeof labels>(
  funnelId: string,
  title: string,
  entryLabel: string,
  steps: ReadonlyArray<Step>,
  getCounts: (report: PaymentPathsReport) => PaymentPathCounts & Readonly<Record<Step, number | null>>,
) {
  const anchor: FunnelAnchor<"entered" | Step> = { funnelId, stepIds: ["entered", ...steps] };
  const milestones = anchor.stepIds.map((id) => ({ id, label: id === "entered" ? entryLabel : labels[id] }));
  return {
    anchor,
    title,
    milestones,
    buildView(report: PaymentPathsReport) {
      const counts = getCounts(report);
      const stages: ReadonlyArray<PaymentStage> = milestones.map((step) => {
        const count = counts[step.id];
        const stage = { ...step, count: count ?? 0, unavailable: count === null };
        if (step.id === "tapped" || step.id === "hintTapped") {
          return { ...stage, population: "taps", partial: counts.tapPartial };
        }
        if (step.id === "paywallOpened") {
          const population = counts.tapPartial || counts.openingPartial ? "openings" : "taps";
          return { ...stage, population, partial: counts.openingPartial };
        }
        // Confirmations can match a request even when no launch was recorded.
        if (step.id === "checkoutLaunched") {
          return { ...stage, population: "play", partial: counts.launchPartial };
        }
        return stage;
      });
      const partialSteps = stages.filter((stage) => stage.partial && !stage.unavailable);
      return { stages, hasEntries: counts.entered > 0, maturing: counts.maturing, entered: counts.entered, counts, partialSteps };
    },
  };
}

export const paymentPathCharts = [
  definePath("ai-limit", "AI limit → Premium trial", "Reached AI limit", trialSteps, (report) => report.aiLimit),
  definePath("app-open", "App open after 2+ study days → Premium trial", "Studied on 2+ days",
    ["opened", "eligible", ...trialSteps], (report) => report.appOpen),
  definePath("chat-result", "5+ cards in chat → Premium trial", "Saved 5+ cards in one free chat",
    ["hint", "hintTapped", ...trialSteps], (report) => report.chatResult),
  definePath("settings", "Settings → Premium trial", "Opened Settings",
    ["tapped", ...trialSteps], (report) => report.settings),
  definePath("settings-styles", "Settings → Styles payment", "Opened Settings",
    ["tapped", ...stylesSteps], (report) => report.settingsStyles),
  definePath("styles", "Style settings → Styles payment", "Opened style settings",
    ["previewed", "kept", ...stylesSteps], (report) => report.styles),
];
