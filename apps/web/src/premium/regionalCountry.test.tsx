import { act } from "react";
import { createRoot } from "react-dom/client";
import { BrowserRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { resetApiClientStateForTests } from "../api/transport/transport";
import { writeBrowserGuestState } from "../appData/session/guest/browserGuestStorage";
import { useRegionalCountry, type RegionalCountry } from "./regionalCountry";

afterEach(() => {
  window.history.replaceState(null, "", "/");
  document.cookie = "nibomo_pricing_country=; Max-Age=0; Path=/";
  window.localStorage.clear();
  resetApiClientStateForTests();
  vi.unstubAllGlobals();
});

it.each(["", "?pricing_country=US"])("keeps the public offer through guest creation at /%s", async (search) => {
  window.history.replaceState(null, "", "/" + search);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const fetchOffer = vi.fn<typeof fetch>().mockImplementationOnce((_url, init) => new Promise<Response>((_, reject) => {
    const signal = init?.signal;
    signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
  })).mockImplementation(async (url) => {
    const country = new URL(String(url)).searchParams.get("country");
    return Response.json({
      state: "offer", countrySource: country === null ? "ip" : "explicit",
      supportedCountryCodes: ["US", "FR"], selectedCountry: country ?? "FR",
      offer: { pricingBand: "full", basePrice: { currency: "usd", unitAmount: 699, interval: "month", taxBehavior: "inclusive" },
        trialDays: 7, trialEligibility: "eligible_new_subscribers", salesAvailable: true, salesUnavailableReason: null },
    });
  });
  vi.stubGlobal("fetch", fetchOffer);
  let region!: RegionalCountry;
  function Pricing(): null {
    region = useRegionalCountry();
    return null;
  }
  const root = createRoot(document.createElement("div"));
  try {
    await act(async () => root.render(<BrowserRouter><Pricing /></BrowserRouter>));
    expect(new URL(String(fetchOffer.mock.calls[0][0])).searchParams.get("country")).toBe(search ? "US" : null);
    await act(async () => {
      writeBrowserGuestState({ status: "creating" });
      writeBrowserGuestState({ status: "owned", owner: {
        userId: "user-1", workspaceId: "workspace-1", initialSeedAllowed: true, pending: null,
      } });
    });
    const country = search ? "US" : "FR";
    expect(region).toMatchObject({ country, error: null, loading: false, quote: { selectedCountry: country } });
    for (const [, init] of fetchOffer.mock.calls) {
      expect(init).toMatchObject({ method: "GET", credentials: "omit", cache: "no-store" });
    }
    const stale = Promise.withResolvers<Response>();
    fetchOffer.mockReturnValueOnce(stale.promise);
    await act(async () => region.retry());
    fetchOffer.mockResolvedValueOnce(Response.json({ error: "Unavailable" }, { status: 503 }));
    const next = search ? "FR" : "US";
    await act(async () => region.select(next));
    await act(async () => stale.resolve(Response.json({ error: "Old country" }, { status: 400 })));
    expect(region).toMatchObject({ country: next, quote: null, error: { statusCode: 503 }, loading: false });
    await act(async () => region.retry());
    expect(region).toMatchObject({ country: next, quote: { selectedCountry: next }, error: null, loading: false });
  } finally {
    await act(async () => root.unmount());
  }
});
