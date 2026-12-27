import countries from "../../apps/backend/src/billing/regionalPricing/countries.json" with { type: "json" };

export function priceBand(code: string): "full" | "discounted" {
  const full = countries.fullPriceCountries.filter((entry) => entry.code === code);
  const discounted = countries.discountedCountries.filter((entry) => entry.code === code);
  if (full.length + discounted.length !== 1) throw new Error(`Unknown or ambiguous pricing country: ${code}`);
  return full.length === 1 ? "full" : "discounted";
}

export function nanos(amount: string): bigint {
  if (!/^(0|[1-9]\d*)(\.\d{1,9})?$/.test(amount)) throw new Error(`Invalid store price: ${amount}`);
  const [whole, fraction] = amount.split(".");
  const value = BigInt(whole + (fraction ?? "").padEnd(9, "0"));
  if (value === 0n) throw new Error("Store price must be positive");
  return value;
}
