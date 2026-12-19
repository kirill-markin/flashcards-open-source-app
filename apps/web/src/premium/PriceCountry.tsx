import { useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactElement } from "react";
import { useI18n } from "../i18n";
import { noMatchingCountries } from "../i18n/priceCountry";
import { pricingCountryCodes } from "./regionalCountry";
import { useStripeBilling } from "./useStripeBilling";

function exactKey(value: string): string {
  return value.trim().toLowerCase().normalize("NFD");
}

function foldKey(value: string): string {
  return value.replace(/[\u0300-\u036f\u064b-\u0652\u0670]/gu, "")
    .replace(/’/gu, "'").replace(/ı/gu, "i");
}

export function PriceCountry({ disabled, onClose }: Readonly<{ disabled: boolean; onClose: () => void }>): ReactElement {
  const { t, locale, direction } = useI18n();
  const { regional } = useStripeBilling();
  const dialog = useRef<HTMLDialogElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const activeOption = useRef<HTMLDivElement>(null);
  const titleId = useId();
  const listId = useId();
  const [query, setQuery] = useState("");
  const [highlight, setHighlight] = useState<string | null>(null);
  const countries = useMemo(() => {
    const names = new Intl.DisplayNames([locale], { type: "region" });
    const english = new Intl.DisplayNames(["en"], { type: "region" });
    const collator = new Intl.Collator(locale);
    return pricingCountryCodes.map((code) => {
      const name = names.of(code) ?? code;
      const exactKeys = [name, english.of(code) ?? code, code].map(exactKey);
      return { code, name, exactKeys, keys: exactKeys.map(foldKey) };
    }).sort((left, right) => collator.compare(left.name, right.name));
  }, [locale]);
  const selected = countries.find(({ code }) => code === regional.country);
  const exact = exactKey(query);
  const key = foldKey(exact);
  const matches = countries.filter(({ keys }) => keys.some((value) => value.includes(key)));
  const preferred = key === "" ? selected : matches.find(({ exactKeys }) => exactKeys.includes(exact))
    ?? matches.find(({ keys }) => keys.includes(key));
  const active = matches.find(({ code }) => code === highlight) ?? preferred ?? matches[0];

  useLayoutEffect(() => {
    const modal = dialog.current;
    if (modal === null) return;
    const trigger = document.activeElement;
    modal.showModal();
    search.current?.focus({ preventScroll: true });
    return () => {
      modal.close();
      if (trigger instanceof HTMLElement && trigger.isConnected) trigger.focus({ preventScroll: true });
    };
  }, []);

  useLayoutEffect(() => {
    activeOption.current?.scrollIntoView({ block: "nearest" });
  }, [active, query]);

  function choose(code: string): void {
    if (disabled) return;
    regional.select(code);
    onClose();
  }

  function handleKey(event: KeyboardEvent<HTMLDialogElement>): void {
    if (event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    if (event.target !== search.current || !["Enter", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (active === undefined) return;
    if (event.key === "Enter") {
      choose(active.code);
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : -1;
    setHighlight(matches[(matches.indexOf(active) + step + matches.length) % matches.length].code);
  }

  return <dialog ref={dialog} className="panel premium-dialog premium-country-dialog" dir={direction}
    aria-labelledby={titleId} aria-modal="true" data-testid="premium-country-dialog" onKeyDown={handleKey}
    onCancel={(event) => { event.preventDefault(); event.stopPropagation(); onClose(); }}>
    <header className="premium-header">
      <div>
        <h3 id={titleId}>{t(selected === undefined ? "stripe.offer.chooseCountry" : "stripe.offer.changeCountry")}</h3>
        {selected === undefined ? null : <p>{t("stripe.offer.pricesFor", { country: selected.name })}</p>}
      </div>
      <button type="button" className="ghost-btn premium-close" data-testid="premium-country-close"
        aria-label={t("premium.close")} onClick={onClose}>
        <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
          <path d="m6 6 12 12M18 6 6 18" />
        </svg>
      </button>
    </header>
    <input ref={search} type="search" role="combobox" className="settings-input" data-testid="premium-country-search"
      autoComplete="off" spellCheck={false} aria-label={t("locale.picker.searchLabel")} placeholder={t("locale.picker.searchLabel")}
      aria-controls={listId} aria-expanded="true" aria-autocomplete="list"
      aria-activedescendant={active === undefined ? undefined : `${listId}-${active.code}`}
      value={query} onChange={(event) => { setQuery(event.target.value); setHighlight(null); }} />
    <div id={listId} role="listbox" className="review-filter-listbox" aria-labelledby={titleId} aria-disabled={disabled}>
      {matches.map((country) => <div key={country.code} id={`${listId}-${country.code}`}
        ref={active === country ? activeOption : null} data-testid={`premium-country-option-${country.code}`}
        role="option" aria-selected={country === selected} onPointerDown={(event) => event.preventDefault()}
        onClick={() => choose(country.code)}
        className={["review-filter-menu-entry", country === selected && "review-filter-menu-entry-active",
          active === country && "review-filter-menu-entry-keyboard-active"].filter(Boolean).join(" ")}>
        <span aria-hidden="true">{country === selected ? "✓" : null}</span>
        <bdi>{country.name}</bdi>
        <bdi dir="ltr">{country.code}</bdi>
      </div>)}
    </div>
    {matches.length === 0 ? <p role="status">{noMatchingCountries[locale]}</p> : null}
  </dialog>;
}
