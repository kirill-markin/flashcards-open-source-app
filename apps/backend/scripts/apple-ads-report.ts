import { buildAppleAdsAcquisitionSql } from "../src/levelOneReports/appleAds";

const [, , from, to] = process.argv;
if (!from || !to) throw new Error("Provide first and last campaign dates (YYYY-MM-DD, UTC)");
process.stdout.write(buildAppleAdsAcquisitionSql({ from, to }) + ";\n");
