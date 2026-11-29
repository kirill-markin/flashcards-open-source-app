import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import pg from "pg";
import type { DatabaseExecutor, SqlValue } from "../../../database";
import { createCatalogPublicRoutes } from "../../../routes/catalog/public";
import {
  listPublicCatalogPackagesInExecutor,
  loadPublicCatalogPackageDetailInExecutor,
  loadPublicCatalogPackageVersionInExecutor,
} from "./browse";
import { buildCatalogBrowseIndex } from "./publication/browseIndex";
import { loadPublicCatalogSnapshotInExecutor } from "./public";
import { createPublicCatalogRouteTestApp } from "./testSupport";

const delistedFixturePackageId = "00000000-0000-4000-a105-000000000002";
const delistedFixturePackageVersionId = "00000000-0000-4000-a105-000000000003";
const delistedFixtureCollectionId = "00000000-0000-4000-a107-000000000001";

function requireTestDatabaseAdminUrl(): string {
  const databaseUrl = process.env.TEST_DATABASE_ADMIN_URL?.trim();
  if (databaseUrl === undefined || databaseUrl === "") {
    throw new Error("TEST_DATABASE_ADMIN_URL is required for the public catalog snapshot integration test.");
  }

  return databaseUrl;
}

function createPoolExecutor(pool: pg.Pool): DatabaseExecutor {
  return {
    query<Row extends pg.QueryResultRow>(
      text: string,
      params: ReadonlyArray<SqlValue>,
    ): Promise<pg.QueryResult<Row>> {
      return pool.query<Row>(text, [...params]);
    },
  };
}

test("the public catalog preserves legacy data and applies explicit audience filters across projections", async () => {
  const pool = new pg.Pool({
    connectionString: requireTestDatabaseAdminUrl(),
    application_name: "public-catalog-snapshot-integration",
  });
  const suffix = randomUUID().replaceAll("-", "");
  const authorId = randomUUID();
  const packageId = randomUUID();
  const packageVersionId = randomUUID();
  const cardIds = [randomUUID(), randomUUID()] as const;
  const collectionId = randomUUID();
  const authorSlug = `public-snapshot-author-${suffix}`;
  const packageSlug = `public-snapshot-package-${suffix}`;
  const packageVersionSlug = `public-snapshot-version-${suffix}`;
  const collectionSlug = `public-snapshot-collection-${suffix}`;
  const adminEmail = "public-snapshot@example.test";
  // Every catalog row carries a subject since the column became NOT NULL, so the fixture carries
  // one too and the snapshot projection is read for it below.
  const packageEducationalSubject = "Public snapshot subject";

  try {
    const setupClient = await pool.connect();
    try {
      await setupClient.query("BEGIN");
      await setupClient.query(
        [
          "INSERT INTO catalog.authors",
          "(author_id, slug, display_name, bio, website_url)",
          "VALUES ($1, $2, $3, $4, NULL)",
        ].join(" "),
        [authorId, authorSlug, "Public Snapshot Author", "Integration-owned catalog author."],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.packages",
          "(package_id, author_id, slug, title, summary, description, language_tags,",
          "educational_subject, license)",
          "VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
        ].join(" "),
        [
          packageId,
          authorId,
          packageSlug,
          "Public Snapshot Package",
          "Integration-owned snapshot package.",
          "Valid public catalog data created by the snapshot integration test.",
          ["en"],
          packageEducationalSubject,
          "CC0-1.0",
        ],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_versions",
          "(package_version_id, package_id, version_number, slug, title, summary, description,",
          "language_tags, educational_subject, license, card_count, created_by_admin_email)",
          "VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8, $9, 2, $10)",
        ].join(" "),
        [
          packageVersionId,
          packageId,
          packageVersionSlug,
          "Public Snapshot Package",
          "Integration-owned snapshot package.",
          "Valid public catalog data created by the snapshot integration test.",
          ["en"],
          packageEducationalSubject,
          "CC0-1.0",
          adminEmail,
        ],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_cards",
          "(package_card_id, package_version_id, stable_card_key, ordinal, front_text, back_text,",
          "card_type, metadata, tags, media_asset_keys)",
          "VALUES",
          "($1, $3, 'snapshot-1', 1, 'What does the first snapshot card verify?',",
          "'The first ordered card.', 'basic', '{\"version\":1,\"source\":null}'::jsonb, ARRAY['integration'], ARRAY[]::text[]),",
          "($2, $3, 'snapshot-2', 2, 'What does the second snapshot card verify?',",
          "'The second ordered card.', 'basic', '{\"version\":1,\"source\":null}'::jsonb, ARRAY['integration'], ARRAY[]::text[])",
        ].join(" "),
        [cardIds[0], cardIds[1], packageVersionId],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_review_events",
          "(package_id, package_version_id, from_status, to_status, actor_admin_email, note)",
          "VALUES ($1, $2, NULL, 'draft', $3, NULL)",
        ].join(" "),
        [packageId, packageVersionId, adminEmail],
      );
      await setupClient.query(
        [
          "UPDATE catalog.package_versions",
          "SET status = 'submitted', submitted_at = now()",
          "WHERE package_version_id = $1 AND status = 'draft'",
        ].join(" "),
        [packageVersionId],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_review_events",
          "(package_id, package_version_id, from_status, to_status, actor_admin_email, note)",
          "VALUES ($1, $2, 'draft', 'submitted', $3, NULL)",
        ].join(" "),
        [packageId, packageVersionId, adminEmail],
      );
      await setupClient.query(
        [
          "UPDATE catalog.package_versions",
          "SET status = 'approved', reviewed_by_admin_email = $2, reviewed_at = now()",
          "WHERE package_version_id = $1 AND status = 'submitted'",
        ].join(" "),
        [packageVersionId, adminEmail],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_review_events",
          "(package_id, package_version_id, from_status, to_status, actor_admin_email, note)",
          "VALUES ($1, $2, 'submitted', 'approved', $3, NULL)",
        ].join(" "),
        [packageId, packageVersionId, adminEmail],
      );
      await setupClient.query(
        [
          "UPDATE catalog.package_versions",
          "SET status = 'published', published_at = now()",
          "WHERE package_version_id = $1 AND status = 'approved'",
        ].join(" "),
        [packageVersionId],
      );
      await setupClient.query(
        [
          "UPDATE catalog.packages",
          "SET status = 'published', published_at = now()",
          "WHERE package_id = $1 AND status = 'draft'",
        ].join(" "),
        [packageId],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.package_review_events",
          "(package_id, package_version_id, from_status, to_status, actor_admin_email, note)",
          "VALUES ($1, $2, 'approved', 'published', $3, NULL)",
        ].join(" "),
        [packageId, packageVersionId, adminEmail],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.collections",
          "(collection_id, slug, title, summary, description, language_tags, cover_package_id)",
          "VALUES ($1, $2, $3, $4, $5, $6, $7)",
        ].join(" "),
        [
          collectionId,
          collectionSlug,
          "Public Snapshot Collection",
          "Integration-owned snapshot collection.",
          "Valid ordered catalog collection created by the snapshot integration test.",
          ["en"],
          packageId,
        ],
      );
      await setupClient.query(
        [
          "UPDATE catalog.collections",
          "SET status = 'published', published_at = now()",
          "WHERE collection_id = $1 AND status = 'draft'",
        ].join(" "),
        [collectionId],
      );
      await setupClient.query(
        [
          "INSERT INTO catalog.collection_packages (collection_id, package_id, ordinal)",
          "VALUES ($1, $2, 1)",
        ].join(" "),
        [collectionId, packageId],
      );
      await setupClient.query("COMMIT");
    } catch (error) {
      await setupClient.query("ROLLBACK");
      throw error;
    } finally {
      setupClient.release();
    }

    const executor = createPoolExecutor(pool);
    const catalogMediaCdnBaseUrl = "https://catalog-cdn.flashcards-open-source-app.com";
    const loadSnapshot = () => loadPublicCatalogSnapshotInExecutor(executor, {
      publicApiBaseUrl: "https://api.flashcards-open-source-app.com/v1",
      publicAppBaseUrl: "https://flashcards-open-source-app.com",
      catalogMediaCdnBaseUrl,
      generatedAt: "2026-08-14T00:00:00.000Z",
    });
    const snapshot = await loadSnapshot();

    const author = snapshot.authors.find((candidate) => candidate.authorId === authorId);
    const catalogPackage = snapshot.packages.find((candidate) => candidate.packageId === packageId);
    const packageVersion = snapshot.packageVersions.find(
      (candidate) => candidate.packageVersionId === packageVersionId,
    );
    const cards = snapshot.cards.filter(
      (candidate) => candidate.packageVersionId === packageVersionId,
    );
    const collection = snapshot.collections.find(
      (candidate) => candidate.collectionId === collectionId,
    );
    const collectionPackage = snapshot.collectionPackages.find(
      (candidate) => candidate.collectionId === collectionId
        && candidate.packageId === packageId,
    );

    assert.equal(snapshot.schemaVersion, 3);
    assert.deepEqual(author, {
      authorId,
      slug: authorSlug,
      displayName: "Public Snapshot Author",
      bio: "Integration-owned catalog author.",
      websiteUrl: null,
    });
    assert.equal(catalogPackage?.authorId, authorId);
    assert.equal(catalogPackage?.slug, packageSlug);
    assert.equal(catalogPackage?.status, "published");
    assert.equal(catalogPackage?.latestPackageVersionId, packageVersionId);
    assert.equal(catalogPackage?.versionCount, 1);
    assert.equal(packageVersion?.packageId, packageId);
    assert.equal(packageVersion?.versionNumber, 1);
    assert.equal(packageVersion?.educationalSubject, packageEducationalSubject);
    assert.equal(packageVersion?.status, "published");
    assert.equal(packageVersion?.slug, packageVersionSlug);
    assert.equal(packageVersion?.title, "Public Snapshot Package");
    assert.equal(packageVersion?.summary, "Integration-owned snapshot package.");
    assert.equal(
      packageVersion?.description,
      "Valid public catalog data created by the snapshot integration test.",
    );
    assert.deepEqual(packageVersion?.languageTags, ["en"]);
    assert.deepEqual(packageVersion?.audienceLanguageTags, ["en-us", "en-gb", "en-ca", "en-au"]);
    assert.equal(packageVersion?.license, "CC0-1.0");
    assert.equal(packageVersion?.contentWarning, null);
    assert.equal(packageVersion?.coverMediaAssetId, null);
    assert.equal(packageVersion?.cardCount, 2);
    assert.equal(
      packageVersion?.installUrl,
      `https://flashcards-open-source-app.com/catalog/import/${packageVersionId}`,
    );
    assert.deepEqual(cards, [
      {
        packageCardId: cardIds[0],
        packageVersionId,
        ordinal: 1,
        frontText: "What does the first snapshot card verify?",
        backText: "The first ordered card.",
        cardType: "basic",
        tags: ["integration"],
        mediaAssetIds: [],
      },
      {
        packageCardId: cardIds[1],
        packageVersionId,
        ordinal: 2,
        frontText: "What does the second snapshot card verify?",
        backText: "The second ordered card.",
        cardType: "basic",
        tags: ["integration"],
        mediaAssetIds: [],
      },
    ]);
    assert.equal(collection?.slug, collectionSlug);
    assert.equal(collection?.title, "Public Snapshot Collection");
    assert.equal(collection?.status, "published");
    assert.equal(collection?.coverPackageId, packageId);
    assert.equal("coverDownloadUrl" in (collection ?? {}), false);
    assert.deepEqual(collectionPackage, {
      collectionId,
      packageId,
      ordinal: 1,
    });
    assert.equal(
      snapshot.packages.some((candidate) => candidate.packageId === delistedFixturePackageId),
      false,
    );
    assert.equal(
      snapshot.packageVersions.some(
        (candidate) => candidate.packageVersionId === delistedFixturePackageVersionId,
      ),
      false,
    );
    assert.equal(
      snapshot.collections.some(
        (candidate) => candidate.collectionId === delistedFixtureCollectionId,
      ),
      false,
    );

    const app = createPublicCatalogRouteTestApp(createCatalogPublicRoutes({
      listPublicCatalogPackagesFn: (input) => listPublicCatalogPackagesInExecutor(executor, input),
      loadPublicCatalogPackageVersionFn: (versionId) => loadPublicCatalogPackageVersionInExecutor(executor, versionId),
    }));
    const listPackages = async (languageTag: string): Promise<unknown> => {
      const query = new URLSearchParams({ q: packageSlug, languageTag });
      const response = await app.request(`https://api.example.test/catalog/packages?${query}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    const legacyResults = await listPackages("en_GB");
    assert.deepEqual(legacyResults, await listPackages("en"));
    assert.notDeepEqual(legacyResults, { catalogPackages: [] });

    const authoredAudienceTags = ["en-us", "zh-hant"];
    await executor.query(
      "UPDATE catalog.package_versions SET audience_language_tags = $2 WHERE package_version_id = $1",
      [packageVersionId, authoredAudienceTags],
    );

    assert.deepEqual(await listPackages("en_GB"), { catalogPackages: [] });
    assert.deepEqual(await listPackages("ZH_HANS"), { catalogPackages: [] });
    const [listEntry] = await listPublicCatalogPackagesInExecutor(executor, {
      search: packageSlug,
      limit: 1,
      languageTag: "en",
    });
    assert.equal(listEntry?.packageId, packageId);
    assert.deepEqual(listEntry?.languageTags, ["en"]);
    assert.deepEqual(listEntry?.audienceLanguageTags, authoredAudienceTags);
    assert.deepEqual(listEntry?.latestVersion.audienceLanguageTags, authoredAudienceTags);
    assert.deepEqual(await listPackages("en-US"), { catalogPackages: [listEntry] });
    assert.deepEqual(await listPackages("ZH_TW"), { catalogPackages: [listEntry] });

    const packageDetail = await loadPublicCatalogPackageDetailInExecutor(executor, packageSlug, catalogMediaCdnBaseUrl);
    assert.deepEqual(packageDetail.audienceLanguageTags, authoredAudienceTags);

    const correctedSnapshot = await loadSnapshot();
    const browseIndex = buildCatalogBrowseIndex({
      ...correctedSnapshot,
      packages: correctedSnapshot.packages.filter((entry) => entry.packageId === packageId),
    });
    assert.equal(correctedSnapshot.audienceByLocale.en, "en-us");
    assert.equal(correctedSnapshot.audienceByLocale["zh-hans"], "zh");
    assert.equal(correctedSnapshot.audienceByLocale["zh-hant"], "zh-hant");
    assert.deepEqual(browseIndex.audienceByLocale, correctedSnapshot.audienceByLocale);
    assert.deepEqual(
      correctedSnapshot.packageVersions.find((version) => version.packageVersionId === packageVersionId)
        ?.audienceLanguageTags,
      authoredAudienceTags,
    );
    const browseEntry = browseIndex.decks.find((deck) => deck.packageId === packageId);
    assert.deepEqual(browseEntry?.languageTags, ["en"]);
    assert.deepEqual(browseEntry?.audienceLanguageTags, authoredAudienceTags);

    const secondVersionId = randomUUID();
    const secondAudienceTags = ["en-gb"];
    await executor.query(
      `INSERT INTO catalog.package_versions (
         package_version_id, package_id, version_number, slug, title, summary, description,
         language_tags, audience_language_tags, educational_subject, license, card_count, created_by_admin_email
       )
       SELECT $2, package_id, 2, slug, title, summary, description,
              language_tags, $3, educational_subject, license, card_count, created_by_admin_email
       FROM catalog.package_versions
       WHERE package_version_id = $1`,
      [packageVersionId, secondVersionId, secondAudienceTags],
    );
    await executor.query(
      `INSERT INTO catalog.package_cards (
         package_card_id, package_version_id, stable_card_key, ordinal, front_text, back_text,
         card_type, metadata, tags, media_asset_keys
       )
       SELECT gen_random_uuid(), $2, stable_card_key, ordinal, front_text, back_text,
              card_type, metadata, tags, media_asset_keys
       FROM catalog.package_cards
       WHERE package_version_id = $1`,
      [packageVersionId, secondVersionId],
    );
    await executor.query(
      "UPDATE catalog.package_versions SET status = 'submitted', submitted_at = now() WHERE package_version_id = $1",
      [secondVersionId],
    );
    await executor.query(
      "UPDATE catalog.package_versions SET status = 'approved', reviewed_by_admin_email = $2, reviewed_at = now() WHERE package_version_id = $1",
      [secondVersionId, adminEmail],
    );
    await executor.query(
      "UPDATE catalog.package_versions SET status = 'published', published_at = now() WHERE package_version_id = $1",
      [secondVersionId],
    );
    assert.deepEqual(await listPackages("en-US"), { catalogPackages: [] });

    const requestVersion = (versionId: string): Response | Promise<Response> => (
      app.request(`https://api.example.test/catalog/package-versions/${versionId}`)
    );
    for (const [versionId, audienceTags] of [
      [packageVersionId, authoredAudienceTags],
      [secondVersionId, secondAudienceTags],
    ] as const) {
      const response = await requestVersion(versionId);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert(body !== null && typeof body === "object" && "catalogPackageVersion" in body);
      const version = body.catalogPackageVersion;
      assert(version !== null && typeof version === "object");
      assert("packageVersionId" in version && "audienceLanguageTags" in version);
      assert.equal(version.packageVersionId, versionId);
      assert.deepEqual(version.audienceLanguageTags, audienceTags);
    }

    await executor.query(
      "UPDATE catalog.package_versions SET audience_language_tags = $2 WHERE package_version_id = $1",
      [secondVersionId, ["en"]],
    );
    assert.deepEqual(await listPackages("en"), { catalogPackages: [listEntry] });
    assert.deepEqual(await listPackages("en-US"), { catalogPackages: [listEntry] });
    assert.deepEqual(await listPackages("en-GB"), { catalogPackages: [] });
    const eligibleDetail = await loadPublicCatalogPackageDetailInExecutor(executor, packageSlug, catalogMediaCdnBaseUrl);
    assert.equal(eligibleDetail.latestVersion.packageVersionId, packageVersionId);
    const eligibleSnapshot = await loadSnapshot();
    assert.equal(
      eligibleSnapshot.packages.find((candidate) => candidate.packageId === packageId)?.latestPackageVersionId,
      packageVersionId,
    );
    assert.equal(eligibleSnapshot.packageVersions.some((version) => version.packageVersionId === secondVersionId), false);
    const invalidVersionResponse = await requestVersion(secondVersionId);
    assert.equal(invalidVersionResponse.status, 409);
    assert.partialDeepStrictEqual(await invalidVersionResponse.json(), { code: "CATALOG_PUBLIC_AUDIENCE_INVALID" });
  } finally {
    await pool.end();
  }
});
