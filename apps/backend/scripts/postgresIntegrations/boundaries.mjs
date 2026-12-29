import { randomBytes } from "node:crypto";

export const administrativeDatabaseName = "postgres";
export const disposableDatabaseName = "flashcards";
export const lifecycleLockKeys = Object.freeze([1196572995, 1886546277]);
export const lifecycleCleanupMaximumAttempts = 2;
export const lifecycleCleanupTimeoutMilliseconds = 5_000;
export const lifecycleRecoveryPollMilliseconds = 100;
export const mutableWorkShutdownPollMilliseconds = 50;
export const databaseTerminationPollMilliseconds = 100;
export const cleanupClientTeardownReserveMilliseconds = 1_000;
export const emergencyClientTeardownReserveMilliseconds = 50;
export const databaseOidMinimum = 16_384;
export const databaseOidSelectionMaximumAttempts = 64;
export const postgresConnectionTimeoutMilliseconds = 5_000;
export const postgresStartupOptions =
  "-c standard_conforming_strings=on -c client_encoding=UTF8";
export const integrationChildDatabaseEnvironmentVariableNames = Object.freeze([
  "DATABASE_URL",
  "DB_AUTH_SECRET_ARN",
  "DB_BACKEND_SECRET_ARN",
  "DB_HOST",
  "DB_NAME",
  "DB_OWNER_SECRET_ARN",
  "DB_REPORTING_SECRET_ARN",
  "DB_SECRET_ARN",
  "NODE_PG_FORCE_NATIVE",
  "PGCLIENT_ENCODING",
  "PGCLIENTENCODING",
  "PGCONNECT_TIMEOUT",
  "PGDATABASE",
  "PGHOST",
  "PGHOSTADDR",
  "PGOPTIONS",
  "PGPASSFILE",
  "PGPASSWORD",
  "PGPORT",
  "PGREPLICATION",
  "PGREQUIRESSL",
  "PGSERVICE",
  "PGSERVICEFILE",
  "PGSSLCRL",
  "PGSSLCRLDIR",
  "PGSSLCERT",
  "PGSSLKEY",
  "PGSSLMODE",
  "PGSSLNEGOTIATION",
  "PGSSLROOTCERT",
  "PGTARGETSESSIONATTRS",
  "PGUSER",
  "POSTGRES_INTEGRATION_ADMIN_URL",
  "POSTGRES_INTEGRATION_EXPECTED_CLIENT_ENCODING",
  "POSTGRES_INTEGRATION_EXPECTED_DATABASE_NAME",
  "POSTGRES_INTEGRATION_EXPECTED_DATABASE_OID",
  "POSTGRES_INTEGRATION_EXPECTED_OWNER_USERNAME",
  "POSTGRES_INTEGRATION_EXPECTED_RUNTIME_USERNAME",
  "REPORTING_DATABASE_URL",
  "REPORTING_DB_SECRET_ARN",
  "TEST_DATABASE_ADMIN_URL",
]);
export const managedRoleNames = Object.freeze([
  "app",
  "backend_app",
  "auth_app",
  "reporting_readonly",
]);
export const createdRolesByMigration = new Map([
  ["0001_initial_schema.sql", Object.freeze(["app"])],
  ["0024_auth_runtime_roles.sql", Object.freeze(["backend_app", "auth_app"])],
  ["0044_reporting_readonly_role.sql", Object.freeze(["reporting_readonly"])],
]);
// Guest and signed-in account deletion both query the buyer columns even when no purchase exists.
// SQL-only migration contracts retain their original cutoffs.
export const boundaryDefinitions = Object.freeze([
  Object.freeze({
    migrationFileName: "0296_guest_transfer_jobs.sql",
    expectedMigrationCount: 296,
    testFiles: Object.freeze([
      "src/aiConsent/consent.postgres.integration.ts",
      "src/aiUsage/browserGuestTrial/budget.postgres.integration.ts",
      "src/auth/provedAccountUnion.postgres.integration.ts",
      "src/chat/customInstructions.postgres.integration.ts",
      "src/guestAuth/background/transfer.postgres.integration.ts",
      "src/guestAuth/firstCardAdditionOnboarding.postgres.integration.ts",
      "src/guestAuth/upgrade/boundGuestSession.postgres.integration.ts",
      "src/productAnalytics/serverFacts/cardAdditions.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0292_premium_terms.sql",
    expectedMigrationCount: 292,
    testFiles: Object.freeze([
      "src/agent/reviews.postgres.integration.ts",
      "src/aiUsage/aiUsage.postgres.integration.ts",
      "src/auth/accountRetirement.postgres.integration.ts",
      "src/auth/appleLifecycle.postgres.integration.ts",
      "src/auth/stableClientAccountIdentity.postgres.integration.ts",
      "src/auth/surrogateUserId.postgres.integration.ts",
      "src/cards/additionOnboarding.postgres.integration.ts",
      "src/cards/managedMedia/managedImageSnapshotMerge.postgres.integration.ts",
      "src/chatSandbox/sqlBridge/receipts.postgres.integration.ts",
      "src/community/accountUnion.postgres.integration.ts",
      "src/routes/system/account/accountPreferences.postgres.integration.ts",
      "src/sync/freshBootstrap.postgres.integration.ts",
      "src/sync/replication/cardMaintenance.postgres.integration.ts",
      "src/sync/reviewModes.postgres.integration.ts",
      "src/sync/studyActions.postgres.integration.ts",
      "src/workspaces/cardMaintenance.postgres.integration.ts",
      "src/workspaces/starterVisibility.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0286_study_progress.sql",
    expectedMigrationCount: 286,
    testFiles: Object.freeze([
      "src/catalog/distribution/install/install.postgres.integration.ts",
      "src/chat/cardImages/operation.postgres.integration.ts",
      "src/chat/runs/generatedImageAttemptBudget.postgres.integration.ts",
      "src/chat/runs/historyStart.postgres.integration.ts",
      "src/productAnalytics/androidBurstReporting.postgres.integration.ts",
      "src/productAnalytics/reviewMetricsSql.postgres.integration.ts",
      "src/productAnalytics/serverFacts/authoringUpdates.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0297_guest_transfer_session_status.sql",
    expectedMigrationCount: 297,
    deployment: "standalone",
    testFiles: Object.freeze([
      "src/chat/runs/standaloneUserKey.postgres.integration.ts",
      "src/chat/runs/standaloneDispatchLease.postgres.integration.ts",
      "src/chat/runs/standaloneDispatch.postgres.integration.ts",
      "src/guestAuth/background/routes.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0299_derive_server_event_id.sql",
    expectedMigrationCount: 299,
    testFiles: Object.freeze([
      "src/productAnalytics/cardAdditionRecovery.postgres.integration.ts",
      "src/productAnalytics/serverFacts/serverEvents.postgres.integration.ts",
      "src/cards/onboardingDemo.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0277_review_modes.sql",
    expectedMigrationCount: 277,
    testFiles: Object.freeze([
      "src/chat/cardImages/promotion/jobsSettlement.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0276_mcp_file_transfer_connection_opt_in.sql",
    expectedMigrationCount: 276,
    testFiles: Object.freeze([
      "src/feedback/feedbackPromptClaims.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0271_chart_annotations.sql",
    expectedMigrationCount: 271,
    testFiles: Object.freeze([
      "src/admin/chartAnnotations.postgres.integration.ts",
      "src/aiUsage/standaloneGuestChatBudget.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0266_guest_card_addition_onboarding_initialization.sql",
    expectedMigrationCount: 266,
    testFiles: Object.freeze([
      "src/chat/runs/canonicalOwner.postgres.integration.ts",
      "src/chat/cardImages/promotion/jobsAccountOwner.postgres.integration.ts",
      "src/chat/cardImages/promotion/jobsAccountOwnerRace.postgres.integration.ts",
      "src/chat/cardImages/promotion/jobsLeasing.postgres.integration.ts",
      "src/chat/cardImages/promotion/jobsRevocation.postgres.integration.ts",
      "src/mediaAssets/blobLifecycle/cleanup/reconciliation.postgres.integration.ts",
      "src/mediaAssets/blobLifecycle/cleanup/sharedProvenance.postgres.integration.ts",
      "src/cards/managedMedia/generatedImageAppend.postgres.integration.ts",
      "src/catalog/authoring/lockOrder.postgres.integration.ts",
      "src/catalog/authoring/versions/publishedVersionAlignment.postgres.integration.ts",
      "src/catalog/distribution/public/public.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0228_app_event_bot_evidence.sql",
    expectedMigrationCount: 230,
    testFiles: Object.freeze([
      "src/productAnalytics/writer.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0224_anonymous_event_network_and_browser_facts.sql",
    expectedMigrationCount: 226,
    testFiles: Object.freeze([
      "src/productAnalytics/dailyVisitorHash.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0218_browser_guest_sessions.sql",
    expectedMigrationCount: 220,
    testFiles: Object.freeze([
      "src/auth/socialSignIn.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0215_account_connection_preview_binding.sql",
    expectedMigrationCount: 217,
    testFiles: Object.freeze([
      "src/auth/accountConnection.postgres.integration.ts",
      "src/auth/accountConnectionProofs.postgres.integration.ts",
      "src/auth/principalEnrollment.postgres.integration.ts",
      "src/auth/appleConsentReconnect.postgres.integration.ts",
      "src/auth/accountEmailReauthentication.postgres.integration.ts",
      "src/auth/emailAuthAttempt.postgres.integration.ts",
      "src/auth/accountProviderMethods.postgres.integration.ts",
      "src/auth/accountProviderBrowserHandoffs.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0213_account_connection_replay_origin.sql",
    expectedMigrationCount: 215,
    testFiles: Object.freeze([
      "src/auth/accountConnectionPreparation.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0207_community_profile_aliases.sql",
    expectedMigrationCount: 209,
    testFiles: Object.freeze([
      "src/community/leaderboard/profileAliases.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0206_account_billing_union.sql",
    expectedMigrationCount: 208,
    testFiles: Object.freeze([
      "src/billing/entitlement.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0204_multipart_reconciliation_owner.sql",
    expectedMigrationCount: 206,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/completion/completionReconciliation.postgres.integration.ts",
      "src/mediaAssets/multipart/completion/atomicWriterCompletion.postgres.integration.ts",
      "src/mediaAssets/multipart/writerLifecycle/atomicWriterLease.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0203_multipart_creation_claim_owner.sql",
    expectedMigrationCount: 205,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/creation/creationClaimOwner.postgres.integration.ts",
      "src/mediaAssets/multipart/creation/uploadSessionCreation.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0202_multipart_writer_account_owner.sql",
    expectedMigrationCount: 204,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/writerLifecycle/canonicalOwner.postgres.integration.ts",
      "src/mediaAssets/multipart/creation/atomicWriterCreation.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0201_direct_media_account_owner.sql",
    expectedMigrationCount: 203,
    testFiles: Object.freeze([
      "src/mediaAssets/ingestion/directAccountOwner.postgres.integration.ts",
      "src/mediaAssets/ingestion/directIngestionApply.postgres.integration.ts",
      "src/mediaAssets/blobLifecycle/lifecycle.postgres.integration.ts",
      "src/mediaAssets/multipart/writerLifecycle/writerAbandonment.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0197_account_combination_lifecycle.sql",
    expectedMigrationCount: 199,
    testFiles: Object.freeze([
      "src/admin/authz.postgres.integration.ts",
      "src/auth/principalSessions.postgres.integration.ts",
      "src/chat/store/historyService.postgres.integration.ts",
      "src/chat/cardImages/generationBudget.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0188_auth_attempts_and_completions.sql",
    expectedMigrationCount: 190,
    testFiles: Object.freeze([
      "src/auth/authAttempt.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0185_apple_revocation_credentials.sql",
    expectedMigrationCount: 187,
    testFiles: Object.freeze([
      "src/auth/appleCredential.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0184_cognito_native_proof_grants.sql",
    expectedMigrationCount: 186,
    testFiles: Object.freeze([
      "src/auth/nativeProofGrant.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0181_store_analytics_schema.sql",
    expectedMigrationCount: 183,
    testFiles: Object.freeze([
      "src/admin/reportingDb.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0131_require_catalog_educational_subject.sql",
    expectedMigrationCount: 133,
    testFiles: Object.freeze([
      "src/catalog/authoring/versions/requiredEducationalSubject.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0130_backfill_catalog_educational_alignment.sql",
    expectedMigrationCount: 132,
    testFiles: Object.freeze([
      "src/catalog/authoring/versions/educationalAlignmentBackfill.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0129_correct_legacy_catalog_language_tag.sql",
    expectedMigrationCount: 131,
    testFiles: Object.freeze([
      "src/catalog/authoring/versions/legacyLanguageTagCorrection.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0123_backfill_live_review_answered_platform.sql",
    expectedMigrationCount: 125,
    testFiles: Object.freeze([
      "src/productAnalytics/serverFacts/serverEvents.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0107_catalog_test_collection.sql",
    expectedMigrationCount: 109,
    testFiles: Object.freeze([
      "src/database/aiChatInitiatingAuthClassification.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0101_multipart_foreground_completion_fencing.sql",
    expectedMigrationCount: 103,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/writerLifecycle/foregroundFencing.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0100_multipart_replacement_creation_claim.sql",
    expectedMigrationCount: 102,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/creation/replacementCreationClaim.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0099_durable_multipart_completion_reconciliation.sql",
    expectedMigrationCount: 101,
    testFiles: Object.freeze([
      "src/database/deadline.postgres.integration.ts",
      "src/mediaAssets/multipart/writerLifecycle/writerAbortReplay.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0098_multipart_writer_abort_and_terminal_replay.sql",
    expectedMigrationCount: 100,
    testFiles: Object.freeze([
      "src/database/deadline.postgres.integration.ts",
      "src/mediaAssets/multipart/writerLifecycle/writerAbortReplay.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0097_direct_multipart_writer_attempt_fencing.sql",
    expectedMigrationCount: 99,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/writerLifecycle/writerAbortReplay.postgres.integration.ts",
    ]),
  }),
  Object.freeze({
    migrationFileName: "0096_atomic_multipart_completion_resolution.sql",
    expectedMigrationCount: 98,
    testFiles: Object.freeze([
      "src/mediaAssets/multipart/writerLifecycle/writerAttempts.postgres.integration.ts",
    ]),
  }),
]);
const rustfsEnvironmentVariableNames = Object.freeze([
  "RUSTFS_IT_ENDPOINT",
  "RUSTFS_IT_PUBLIC_ENDPOINT",
  "RUSTFS_IT_ACCESS_KEY_ID",
  "RUSTFS_IT_SECRET_ACCESS_KEY",
]);
export const optionalBoundaryDefinitions = Object.freeze([
  Object.freeze({
    optInEnvironmentVariableName: "POSTGRES_INTEGRATION_GUEST_SCALE",
    requiredEnvironmentVariableNames: Object.freeze([]),
    migrationFileName: "0297_guest_transfer_session_status.sql",
    expectedMigrationCount: 297,
    deployment: "standalone",
    testFiles: Object.freeze(["src/guestAuth/upgrade/scale.postgres.integration.ts"]),
  }),
  Object.freeze({
    optInEnvironmentVariableName: "POSTGRES_INTEGRATION_RUSTFS",
    requiredEnvironmentVariableNames: rustfsEnvironmentVariableNames,
    migrationFileName: "0276_mcp_file_transfer_connection_opt_in.sql",
    expectedMigrationCount: 276,
    testFiles: Object.freeze(["src/mcp/fileTransfers.rustfs.postgres.integration.ts"]),
  }),
  Object.freeze({
    optInEnvironmentVariableName: "POSTGRES_INTEGRATION_RUSTFS",
    requiredEnvironmentVariableNames: rustfsEnvironmentVariableNames,
    migrationFileName: "0268_multipart_completed_parts_manifests.sql",
    expectedMigrationCount: 268,
    testFiles: Object.freeze([
      "src/mediaAssets/storage/multipart/rustfsMultipart.postgres.integration.ts",
    ]),
  }),
]);

export function selectBoundaryDefinitions(environment) {
  const selected = [...boundaryDefinitions];
  for (const optional of optionalBoundaryDefinitions) {
    const optIn = environment[optional.optInEnvironmentVariableName];
    if (optIn === undefined || optIn === "") continue;
    if (optIn !== "1") {
      throw new Error(
        `${optional.optInEnvironmentVariableName} must be unset or exactly "1".`,
      );
    }
    const missing = optional.requiredEnvironmentVariableNames
      .filter((name) => (environment[name] ?? "") === "");
    if (missing.length > 0) {
      throw new Error(
        `${optional.optInEnvironmentVariableName}=1 requires ${missing.join(", ")}.`,
      );
    }
    selected.push(Object.freeze({
      migrationFileName: optional.migrationFileName,
      expectedMigrationCount: optional.expectedMigrationCount,
      deployment: optional.deployment,
      testFiles: optional.testFiles,
    }));
  }
  return Object.freeze(selected);
}

export const backendRolePassword =
  `postgres-integration-${randomBytes(18).toString("hex")}`;
