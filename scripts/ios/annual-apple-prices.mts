import { nanos, priceBand } from "./annual-markets.mts";
import { text } from "./app-store-connect-client.mts";
import type { Client, Resource } from "./app-store-connect-client.mts";
import { endpoint, indexed, list, only, relatedId } from "./configure-apple-subscription.mts";
import type { RelatedResource } from "./configure-apple-subscription.mts";

const APPLE_COUNTRIES = new Map(`
AFG:AF AGO:AO AIA:AI ALB:AL ARE:AE ARG:AR ARM:AM ATG:AG AUS:AU AUT:AT AZE:AZ BEL:BE BEN:BJ BFA:BF BGR:BG
BHR:BH BHS:BS BIH:BA BLR:BY BLZ:BZ BMU:BM BOL:BO BRA:BR BRB:BB BRN:BN BTN:BT BWA:BW CAN:CA CHE:CH CHL:CL
CHN:CN CIV:CI CMR:CM COD:CD COG:CG COL:CO CPV:CV CRI:CR CYM:KY CYP:CY CZE:CZ DEU:DE DMA:DM DNK:DK DOM:DO
DZA:DZ ECU:EC EGY:EG ESP:ES EST:EE FIN:FI FJI:FJ FRA:FR FSM:FM GAB:GA GBR:GB GEO:GE GHA:GH GMB:GM GNB:GW
GRC:GR GRD:GD GTM:GT GUY:GY HKG:HK HND:HN HRV:HR HUN:HU IDN:ID IND:IN IRL:IE IRQ:IQ ISL:IS ISR:IL ITA:IT
JAM:JM JOR:JO JPN:JP KAZ:KZ KEN:KE KGZ:KG KHM:KH KNA:KN KOR:KR KWT:KW LAO:LA LBN:LB LBR:LR LBY:LY LCA:LC
LKA:LK LTU:LT LUX:LU LVA:LV MAC:MO MAR:MA MDA:MD MDG:MG MDV:MV MEX:MX MKD:MK MLI:ML MLT:MT MMR:MM MNE:ME
MNG:MN MOZ:MZ MRT:MR MSR:MS MUS:MU MWI:MW MYS:MY NAM:NA NER:NE NGA:NG NIC:NI NLD:NL NOR:NO NPL:NP NRU:NR
NZL:NZ OMN:OM PAK:PK PAN:PA PER:PE PHL:PH PLW:PW PNG:PG POL:PL PRT:PT PRY:PY QAT:QA ROU:RO RUS:RU RWA:RW
SAU:SA SEN:SN SGP:SG SLB:SB SLE:SL SLV:SV SRB:RS STP:ST SUR:SR SVK:SK SVN:SI SWE:SE SWZ:SZ SYC:SC TCA:TC
TCD:TD THA:TH TJK:TJ TKM:TM TON:TO TTO:TT TUN:TN TUR:TR TWN:TW TZA:TZ UGA:UG UKR:UA URY:UY USA:US UZB:UZ
VCT:VC VEN:VE VGB:VG VNM:VN VUT:VU XKS:XK YEM:YE ZAF:ZA ZMB:ZM ZWE:ZW
`.trim().split(/\s+/).map((pair) => [pair.slice(0, 3), pair.slice(4)]));

export function market(item: Resource) {
  const country = APPLE_COUNTRIES.get(item.id);
  if (!country) throw new Error(`Unverified Apple territory ${item.id}`);
  const currency = text(item, "currency");
  if (!/^[A-Z]{3}$/.test(currency) || (country === "US" && currency !== "USD")) {
    throw new Error(`Invalid ${country} currency ${currency}`);
  }
  // Apple advertises customerPrice before applicable sales tax only in the US and Canada.
  // https://developer.apple.com/help/glossary/price
  const taxBasis: "inclusive" | "exclusive" = country === "US" || country === "CA" ? "exclusive" : "inclusive";
  return { territory: item.id, country, currency, taxBasis, band: priceBand(country) };
}

function territory(point: RelatedResource): string {
  return relatedId(point, "territory", "territories");
}

function amount(point: RelatedResource): bigint {
  return nanos(text(point, "customerPrice"));
}

function nearest(full: RelatedResource, discount: RelatedResource, choices: RelatedResource[]): RelatedResource {
  const value = amount(full);
  const distance = (point: RelatedResource): bigint => {
    const delta = 2n * amount(point) - value;
    return delta < 0n ? -delta : delta;
  };
  if (!choices.some((point) => point.id === full.id && amount(point) === value)) {
    throw new Error(`${territory(full)}: equalization missing from upfront points`);
  }
  const minimum = choices.reduce((min, point) => distance(point) < min ? distance(point) : min, value);
  // Apple often lists both prices equidistant from half. Prefer the one closer to its USD 15.99 equalization.
  const nearestHalf = choices.filter((point) => distance(point) === minimum);
  const target = amount(discount);
  const offset = (point: RelatedResource): bigint => amount(point) < target ? target - amount(point) : amount(point) - target;
  const best = only(nearestHalf.filter((point) => nearestHalf.every((other) => offset(point) <= offset(other))),
    `${territory(full)}: ambiguous half price`);
  if (!best || amount(best) >= value) throw new Error(`${territory(full)}: missing discounted price`);
  return best;
}

export async function annualPoints(client: Client, id: string, territories: Resource[]) {
  const candidates = (codes: string[]): Promise<RelatedResource[]> => list(client,
    endpoint("subscriptions", id, `/pricePoints?filter[planType]=UPFRONT&filter[territory]=${codes.join(",")}&include=territory&limit=8000`),
    "subscriptionPricePoints");
  const anchors = await candidates(["USA"]);
  const equalizations = async (price: string) => {
    const usa = only(anchors.filter((point) => amount(point) === nanos(price)), `USA USD ${price}`);
    if (!usa || territory(usa) !== "USA") throw new Error(`Apple has no unique USA USD ${price} annual price`);
    const equalized = await list(client, endpoint("subscriptionPricePoints", usa.id,
      "/equalizations?filter[planType]=UPFRONT&include=territory&limit=8000"), "subscriptionPricePoints");
    const result = indexed(equalized, territory);
    if (result.has("USA") && result.get("USA")!.id !== usa.id) throw new Error("USA annual equalization mismatch");
    result.set("USA", usa);
    if (result.size !== territories.length || territories.some((item) => !result.has(item.id))) {
      throw new Error(`Apple USD ${price} annual equalization inventory mismatch`);
    }
    return result;
  };
  const full = await equalizations("31.99");
  const discounts = await equalizations("15.99");

  const markets = territories.map(market);
  const discounted = markets.filter((row) => row.band === "discounted").map((row) => row.territory);
  const chosen = new Map(full);
  for (let offset = 0; offset < discounted.length; offset += 8) {
    const codes = discounted.slice(offset, offset + 8);
    const points = Map.groupBy(await candidates(codes), territory);
    for (const code of codes) {
      const base = full.get(code);
      const choices = points.get(code);
      if (!base || !choices) throw new Error(`Missing annual price points for ${code}`);
      chosen.set(code, nearest(base, discounts.get(code)!, choices));
    }
  }
  const rows = markets.map((row) => {
    const base = full.get(row.territory);
    const price = chosen.get(row.territory);
    if (!base || !price) throw new Error(`Missing annual equalization for ${row.territory}`);
    if (amount(base) <= amount(discounts.get(row.territory)!)) throw new Error(`${row.territory}: conflicting annual equalizations`);
    if (row.band === "discounted" && row.currency === "USD" && amount(base) === nanos("31.99") && amount(price) !== nanos("15.99")) {
      throw new Error(`${row.territory}: expected USD 15.99 for USD 31.99`);
    }
    return { ...row, fullPoint: base.id, full: text(base, "customerPrice"),
      discountedAnchor: text(discounts.get(row.territory)!, "customerPrice"), point: price.id, price: text(price, "customerPrice") };
  });
  return { chosen, rows };
}
