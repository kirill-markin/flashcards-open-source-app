import type { ReactElement } from "react";
import { useAppData } from "../../../../appData";
import { useI18n } from "../../../../i18n";
import { useStylePreview } from "../../../../premium/styleSettings";

export function SettingsAttentionBadge(): ReactElement {
  const { active } = useStylePreview();
  const { t } = useI18n();
  return <GuestAccountAttentionBadge previewLabel={active === null ? undefined : t("stylePreview.changedSetting")} />;
}

export function GuestAccountAttentionBadge({ previewLabel }: Readonly<{ previewLabel?: string }>): ReactElement | null {
  const { session } = useAppData();
  const { t } = useI18n();
  const reminder = session?.browserGuestCapabilities?.isGuest === true ? t("guest.reminder") : undefined;
  if (reminder === undefined && previewLabel === undefined) return null;

  return (
    <span className="guest-attention" role="img" aria-label={[reminder, previewLabel].filter(Boolean).join(" · ")}
      data-testid={previewLabel === undefined ? undefined : "settings-style-preview-badge"}>
      <span aria-hidden="true">1</span>
    </span>
  );
}
