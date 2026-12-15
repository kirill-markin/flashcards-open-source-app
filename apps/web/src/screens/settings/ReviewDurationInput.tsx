import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { useLocation } from "react-router";
import { track } from "../../analytics";
import type { AnalyticsReviewActionFailureReason, AnalyticsReviewTimingControl } from "../../analytics/events";
import { maximumReviewDelaySeconds } from "../../apiContracts/account";
import {
  BrowserGuestSessionInvalidatedError,
  readBrowserGuestVerificationGeneration,
  subscribeToBrowserGuestVerification,
} from "../../api/transport/transport";
import { useAppData, type AppDataContextValue } from "../../appData";
import { getErrorMessage } from "../../appData/domain";
import {
  canEditReviewTimingPreferences,
  saveReviewTimingPreferences,
  selectReviewTimingPreferences,
} from "../../appData/session/reviewTimingPreferences";
import { useAppErrorDialog } from "../../appError/AppErrorContext";
import { useI18n, type Locale } from "../../i18n";
import { IndexedDbStorageFullError, isNativeIndexedDbStorageFull } from "../../localDb/core/indexedDbStorageFull";
import { SyncCacheOwnerChangedError } from "../../localDb/sync/cloudSettings";
import { readEntitlementIdentityGeneration, subscribeToEntitlement } from "../../premium/entitlementStore";
import { reviewRoute, settingsHubRoute } from "../../routes";
import type { ReviewTimingField, ReviewTimingPreferences } from "../../types/account";
import { useWorkspacePath } from "../../useWorkspacePath";

const durationFields = {
  review_later: "reviewLaterDelaySeconds",
  practice_again: "practiceAgainSeconds",
  practice_hard: "practiceHardSeconds",
  practice_good: "practiceGoodSeconds",
  practice_easy: "practiceEasySeconds",
  practice_later: "practiceLaterSeconds",
} as const satisfies Record<AnalyticsReviewTimingControl["field"], Exclude<ReviewTimingField, "reviewLaterEnabled">>;

type TimingEdit = (AnalyticsReviewTimingControl & Readonly<{ delaySeconds: number }>)
  | Readonly<{ screen: "settings_later"; enabled: boolean }>;

export type TimingEditor = Readonly<{
  key: string;
  backLink: Readonly<{ label: string; to: string; testId: string }>;
  preferences: ReviewTimingPreferences;
  disabled: boolean;
  isSaving: (field: ReviewTimingField) => boolean;
  save: (edit: TimingEdit) => Promise<void>;
}>;

function failureReason(error: unknown): AnalyticsReviewActionFailureReason {
  if (error instanceof IndexedDbStorageFullError || isNativeIndexedDbStorageFull(error)) return "storage_full";
  if (error instanceof BrowserGuestSessionInvalidatedError) return "unavailable";
  if (error instanceof SyncCacheOwnerChangedError) return "conflict";
  return "storage_error";
}

export function useReviewTimingSettings(): TimingEditor {
  const data = useAppData();
  const { locale, t } = useI18n();
  const { state } = useLocation();
  const workspacePath = useWorkspacePath();
  const { indexedDbOpenRecoveryState, showTechnicalError } = useAppErrorDialog();
  const generation = useSyncExternalStore(subscribeToEntitlement, readEntitlementIdentityGeneration);
  const userId = data.session?.userId;
  const installationId = data.cloudSettings?.installationId;
  const guestId = data.session?.browserGuestCapabilities?.isGuest === true ? userId : undefined;
  const readGuestGeneration = (): number | null => guestId === undefined ? null : readBrowserGuestVerificationGeneration(guestId);
  const guestGeneration = useSyncExternalStore(subscribeToBrowserGuestVerification, readGuestGeneration);
  const disabled = !canEditReviewTimingPreferences(data, generation) || indexedDbOpenRecoveryState.isFailed
    || (guestId !== undefined && guestGeneration === null);
  const owner = useMemo(() => ({ userId, installationId, generation, guestGeneration, disabled }),
    [userId, installationId, generation, guestGeneration, disabled]);
  const current = useRef<Readonly<{ data: AppDataContextValue; owner: typeof owner }> | null>(null);
  useLayoutEffect(() => {
    current.current = { data, owner };
    return () => { current.current = null; };
  }, [data, owner]);

  // Keep only the latest local edit per field until IndexedDB publishes it, even across routes.
  const [pending, setPending] = useState<ReadonlyMap<ReviewTimingField, Readonly<{
    owner: typeof owner;
    patch: Partial<ReviewTimingPreferences>;
  }>>>(new Map());
  let preferences = selectReviewTimingPreferences(data.session);
  for (const entry of pending.values()) {
    if (entry.owner === owner) preferences = { ...preferences, ...entry.patch };
  }

  function readCurrent(): AppDataContextValue | null {
    if (disabled || current.current?.owner !== owner || readEntitlementIdentityGeneration() !== generation
      || readGuestGeneration() !== guestGeneration) return null;
    return current.current.data;
  }

  async function save(edit: TimingEdit): Promise<void> {
    const applied = readCurrent();
    if (applied === null || indexedDbOpenRecoveryState.hasFailed()) return;
    const field = "enabled" in edit ? "reviewLaterEnabled" : durationFields[edit.field];
    const entry = { owner, patch: { [field]: "enabled" in edit ? edit.enabled : edit.delaySeconds } };
    setPending((previous) => new Map(previous).set(field, entry));
    try {
      const changed = await saveReviewTimingPreferences(applied, entry.patch, readCurrent);
      if (!changed || readCurrent() === null) return;
      if ("enabled" in edit) track({ name: "review_later_toggled", ...edit });
      else track({ name: "review_timing_saved", ...edit });
    } catch (error) {
      if (readCurrent() === null) return;
      const reason = failureReason(error);
      if ("enabled" in edit) {
        track({ name: "review_action_failed", screen: edit.screen, action: "toggle_later", reason });
      } else {
        const { delaySeconds, ...control } = edit;
        track({ name: "review_action_failed", ...control, action: "save_timing", reason });
      }
      const captured = showTechnicalError(error, {
        feature: "settings", operation: "account_preferences_update", userId: userId ?? null,
        workspaceId: applied.activeWorkspace?.workspaceId ?? null, installationId: installationId ?? null, entityId: null,
      });
      if (!captured && !indexedDbOpenRecoveryState.hasFailed()) applied.setErrorMessage(getErrorMessage(error));
    } finally {
      setPending((previous) => {
        if (previous.get(field) !== entry) return previous;
        const next = new Map(previous);
        next.delete(field);
        return next;
      });
    }
  }

  const reviewPath = workspacePath(reviewRoute);
  return {
    key: JSON.stringify([owner, locale]),
    backLink: {
      label: t("deckDetail.actions.back"),
      to: state?.parentPath === reviewPath ? reviewPath : workspacePath(settingsHubRoute),
      testId: "review-timing-back",
    },
    preferences,
    disabled,
    isSaving: (field) => pending.get(field)?.owner === owner,
    save,
  };
}

type Duration = number | "reviewTimingSettings.invalidDuration" | "reviewTimingSettings.durationTooLong";
const invalidDuration = "reviewTimingSettings.invalidDuration";

function parseDuration(text: string, locale: Locale, unit: 60 | 3600): Duration {
  const numbers = new Intl.NumberFormat(locale, { useGrouping: false });
  let normalized = text.trim();
  for (let digit = 0; digit < 10; digit += 1) {
    normalized = normalized.replaceAll(numbers.format(digit), String(digit));
  }
  const decimal = numbers.formatToParts(0.5).find((part) => part.type === "decimal");
  if (decimal !== undefined) normalized = normalized.replaceAll(decimal.value, ".");
  if (locale === "ar" || locale === "fa" || locale === "ur") {
    normalized = normalized.replace(/[٠-٩۰-۹]/gu, (digit) => String(digit.charCodeAt(0) % 16)).replaceAll("٫", ".");
  }

  let seconds: number;
  if (normalized.includes(":")) {
    const clock = unit === 3600 ? /^\d+:[0-5]\d:[0-5]\d$/u : /^\d+:[0-5]\d$/u;
    if (!clock.test(normalized)) return invalidDuration;
    seconds = normalized.split(":").reduce((total, part) => total * 60 + Number(part), 0);
  } else {
    if (!/^(?:\d+|\d*\.\d+)$/u.test(normalized)) return invalidDuration;
    const [whole, fraction] = normalized.split(".");
    const digits = fraction?.replace(/0+$/u, "") ?? "";
    // A whole second expressed in decimal hours needs at most four places, or two in minutes.
    if (digits.length > (unit === 3600 ? 4 : 2)) return invalidDuration;
    const fractionalSeconds = Number(digits) * unit / 10 ** digits.length;
    if (!Number.isInteger(fractionalSeconds)) return invalidDuration;
    seconds = Number(whole) * unit + fractionalSeconds;
  }
  if (seconds < 1) return invalidDuration;
  return seconds > maximumReviewDelaySeconds ? "reviewTimingSettings.durationTooLong" : seconds;
}

function formatDuration(seconds: number, locale: Locale, unit: 60 | 3600): string {
  const numbers = new Intl.NumberFormat(locale, { useGrouping: false, maximumFractionDigits: 4 });
  // Use clock notation for repeating decimals so even a one-second delay round-trips exactly.
  if (seconds % (unit === 3600 ? 9 : 3) === 0) return numbers.format(seconds / unit);
  const part = new Intl.NumberFormat(locale, { minimumIntegerDigits: 2 });
  const whole = numbers.format(Math.floor(seconds / unit));
  const minutes = unit === 3600 ? `:${part.format(Math.floor(seconds / 60) % 60)}` : "";
  return `${whole}${minutes}:${part.format(seconds % 60)}`;
}

type ReviewDurationInputProps = Readonly<{
  editor: TimingEditor;
  control: AnalyticsReviewTimingControl;
  label: string;
}>;

export function ReviewDurationInput({ editor, control, label }: ReviewDurationInputProps): ReactElement {
  const { t, locale, formatNumber } = useI18n();
  const id = useId();
  const inputRef = useRef<HTMLInputElement>(null);
  const [draft, setDraft] = useState<string | null>(null);
  const [error, setError] = useState<Exclude<Duration, number> | null>(null);
  const unit = control.field === "review_later" ? 3600 : 60;
  const seconds = editor.preferences[durationFields[control.field]];
  const value = formatDuration(seconds, locale, unit);
  const example = formatDuration(1, locale, unit);

  useEffect(() => {
    const commitBeforeBack = (): void => inputRef.current?.blur();
    window.addEventListener("popstate", commitBeforeBack);
    return () => window.removeEventListener("popstate", commitBeforeBack);
  }, []);

  function validateDraft(): number | null {
    if (draft === null || error !== null || editor.disabled) return null;
    const duration = parseDuration(draft, locale, unit);
    if (typeof duration === "number") return duration;
    setError(duration);
    track({ name: "review_action_failed", ...control, action: "save_timing", reason: "invalid_duration" });
    return null;
  }

  function commit(): void {
    const duration = validateDraft();
    if (duration === null) return;
    setDraft(null);
    void editor.save({ ...control, delaySeconds: duration });
  }

  return (
    <article className="content-card settings-duration-card">
      <label className="panel-subtitle" htmlFor={id}>
        {t(unit === 3600 ? "reviewTimingSettings.hours" : "reviewTimingSettings.minutes", { label })}
      </label>
      <div className="settings-duration-field">
        <input
          ref={inputRef}
          id={id}
          className="settings-input"
          type="text"
          dir="ltr"
          autoComplete="off"
          enterKeyHint="done"
          value={draft ?? value}
          disabled={editor.disabled}
          aria-busy={editor.isSaving(durationFields[control.field])}
          aria-invalid={error !== null}
          aria-describedby={error === null ? `${id}-hint` : `${id}-hint ${id}-error`}
          data-testid={`review-timing-${control.field}`}
          onChange={(event) => {
            setDraft(event.currentTarget.value);
            setError(null);
          }}
          onBlur={commit}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "Enter") {
              event.preventDefault();
              if (draft === null || validateDraft() !== null) event.currentTarget.blur();
            } else if (event.key === "Escape") {
              event.preventDefault();
              setDraft(null);
              setError(null);
            }
          }}
        />
        <span className="cell-secondary" id={`${id}-hint`}>
          <bdi dir="ltr">{example}</bdi> = {formatNumber(1, { style: "unit", unit: "second", unitDisplay: "long" })}
        </span>
      </div>
      {error === null ? null : <p id={`${id}-error`} className="error-banner" role="alert">{t(error)}</p>}
    </article>
  );
}
