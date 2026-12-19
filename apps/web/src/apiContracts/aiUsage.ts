import { parseBrowserGuestCapabilities } from "./account";
import { parseEntitlementSnapshot } from "./entitlement";
import type { AiUsageAccountKind, AiUsageStatus, BrowserGuestAiTrialFeatureStatus, BrowserGuestAiTrialQuota, BrowserGuestAiTrialStatus, StandaloneGuestChatBudget } from "../types";
import {
  ApiContractError,
  parseBoolean,
  parseEnum,
  parseLiteral,
  parseNullableString,
  parseNonNegativeInteger,
  parseObject,
  parseOptionalField,
  parseRequiredField,
  parseString,
} from "./core";

const aiUsageAccountKinds: ReadonlyArray<AiUsageAccountKind> = ["account", "guest"];

function parseAiUsageAccountKind(value: unknown, endpoint: string, path: string): AiUsageAccountKind {
  return parseEnum(value, endpoint, path, aiUsageAccountKinds);
}

function parseNullableNonNegativeInteger(value: unknown, endpoint: string, path: string): number | null {
  if (value === null) {
    return null;
  }

  return parseNonNegativeInteger(value, endpoint, path);
}

function parseQuotaDate(value: unknown, endpoint: string, path: string): string {
  const date = parseString(value, endpoint, path);
  if (Number.isFinite(Date.parse(date)) === false) throw new ApiContractError(endpoint, path, "ISO date");
  return date;
}

function parseTrialFeature(value: unknown, endpoint: string, path: string): BrowserGuestAiTrialFeatureStatus {
  const object = parseObject(value, endpoint, path);
  return {
    lifetimeLimit: parseRequiredField(object, "lifetimeLimit", endpoint, path, parseNonNegativeInteger),
    lifetimeRemaining: parseRequiredField(object, "lifetimeRemaining", endpoint, path, parseNonNegativeInteger),
    sharedDailyLimit: parseRequiredField(object, "sharedDailyLimit", endpoint, path, parseNonNegativeInteger),
    sharedAvailable: parseRequiredField(object, "sharedAvailable", endpoint, path, parseBoolean),
  };
}

function parseBrowserGuestAiTrial(value: unknown, endpoint: string, path: string): BrowserGuestAiTrialStatus | null {
  if (value === null) return null;
  const object = parseObject(value, endpoint, path);
  return {
    version: parseLiteral(object.version, endpoint, path + ".version", 1),
    enabled: parseRequiredField(object, "enabled", endpoint, path, parseBoolean),
    sharedResetsAt: parseRequiredField(object, "sharedResetsAt", endpoint, path, parseQuotaDate),
    maxRecordingSeconds: parseLiteral(object.maxRecordingSeconds, endpoint, path + ".maxRecordingSeconds", 120),
    chat: parseRequiredField(object, "chat", endpoint, path, parseTrialFeature),
    dictation: parseRequiredField(object, "dictation", endpoint, path, parseTrialFeature),
    images: parseRequiredField(object, "images", endpoint, path, parseTrialFeature),
  };
}

export function parseBrowserGuestAiTrialQuota(value: unknown, endpoint: string): BrowserGuestAiTrialQuota {
  const details = parseObject(value, endpoint, "details");
  const path = "details.browserGuestAiTrial";
  const object = parseRequiredField(details, "browserGuestAiTrial", endpoint, "details", parseObject);
  const resetsAt = parseRequiredField(object, "resetsAt", endpoint, path, parseNullableString);
  return {
    feature: parseEnum(object.feature, endpoint, path + ".feature", ["chat", "dictation", "images"]),
    scope: parseEnum(object.scope, endpoint, path + ".scope", ["guest", "shared"]),
    resetsAt: resetsAt === null ? null : parseQuotaDate(resetsAt, endpoint, path + ".resetsAt"),
  };
}

function parseStandaloneGuestChatBudget(value: unknown, endpoint: string, path: string): StandaloneGuestChatBudget | null {
  if (value === null) return null;
  const object = parseObject(value, endpoint, path);
  return {
    guestMonthlyMessages: parseRequiredField(object, "guestMonthlyMessages", endpoint, path, parseNonNegativeInteger),
    sharedDailyMessages: parseRequiredField(object, "sharedDailyMessages", endpoint, path, parseNonNegativeInteger),
    monthlyUsedMessages: parseRequiredField(object, "monthlyUsedMessages", endpoint, path, parseNonNegativeInteger),
    monthlyRemainingMessages: parseRequiredField(object, "monthlyRemainingMessages", endpoint, path, parseNonNegativeInteger),
    sharedDailyRemainingMessages: parseRequiredField(object, "sharedDailyRemainingMessages", endpoint, path, parseNonNegativeInteger),
    remainingMessages: parseRequiredField(object, "remainingMessages", endpoint, path, parseNonNegativeInteger),
    monthStartsAt: parseRequiredField(object, "monthStartsAt", endpoint, path, parseQuotaDate),
    monthEndsAt: parseRequiredField(object, "monthEndsAt", endpoint, path, parseQuotaDate),
    dayEndsAt: parseRequiredField(object, "dayEndsAt", endpoint, path, parseQuotaDate),
  };
}

export function parseAiUsageStatusResponse(value: unknown, endpoint: string, expectedAccountId?: string): AiUsageStatus {
  const objectValue = parseObject(value, endpoint, "");
  if (expectedAccountId !== undefined) parseLiteral(objectValue.canonicalAccountId, endpoint, "canonicalAccountId", expectedAccountId);
  const usageValue = parseRequiredField(objectValue, "usage", endpoint, "", parseObject);
  const entitlement = parseOptionalField(objectValue, "entitlement", endpoint, "", parseEntitlementSnapshot);
  const premiumAiMonthlyMessages = parseOptionalField(objectValue, "premiumAiMonthlyMessages", endpoint, "", parseNullableNonNegativeInteger);
  const usedMessages = parseOptionalField(usageValue, "usedMessages", endpoint, "usage", parseNonNegativeInteger);
  const standaloneGuestChatBudget = parseOptionalField(
    objectValue, "standaloneGuestChatBudget", endpoint, "", parseStandaloneGuestChatBudget,
  );

  const standaloneGuestChatCanSignIn = parseOptionalField(
    objectValue, "standaloneGuestChatCanSignIn", endpoint, "", parseBoolean,
  );
  return {
    browserGuestCapabilities: parseRequiredField(objectValue, "browserGuestCapabilities", endpoint, "", parseBrowserGuestCapabilities),
    browserGuestAiTrial: parseRequiredField(objectValue, "browserGuestAiTrial", endpoint, "", parseBrowserGuestAiTrial),
    ...(standaloneGuestChatBudget === undefined ? {} : { standaloneGuestChatBudget }),
    ...(standaloneGuestChatCanSignIn === undefined ? {} : { standaloneGuestChatCanSignIn }),
    accountKind: parseRequiredField(objectValue, "accountKind", endpoint, "", parseAiUsageAccountKind),
    ...(entitlement === undefined ? {} : { entitlement }),
    ...(premiumAiMonthlyMessages === undefined ? {} : { premiumAiMonthlyMessages }),
    usage: {
      monthEndsAt: parseRequiredField(usageValue, "monthEndsAt", endpoint, "usage", parseQuotaDate),
      ...(usedMessages === undefined ? {} : { usedMessages }),
      remainingMessages: parseRequiredField(
        usageValue,
        "remainingMessages",
        endpoint,
        "usage",
        parseNullableNonNegativeInteger,
      ),
      ownKeyMessages: parseRequiredField(usageValue, "ownKeyMessages", endpoint, "usage", parseNonNegativeInteger),
    },
  };
}
