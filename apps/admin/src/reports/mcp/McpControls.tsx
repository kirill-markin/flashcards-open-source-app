import { Fragment, useEffect, useLayoutEffect, useRef, useState, type JSX } from "react";
import { getNormalizedSearchValue, visibleUserFilterOptionLimit } from "../../filters/userFilters";
import { mcpFilterFields, type McpFilterField, type McpFilterOptions, type McpFilters } from "./mcpFilters";
import "./mcpControls.css";

const fieldLabels: Readonly<Record<McpFilterField, string>> = {
  user: "User", client: "Client", tool: "Tool", plugin: "Plugin",
  outcome: "Outcome", error: "Error code", origin: "Data source",
};

function optionLabel(field: McpFilterField, value: string, label: string): string {
  if (field === "origin" && value === "server") return "Live";
  if (field === "origin" && value === "backfill") return "Historical";
  if (field === "user" && !label.includes(value)) return `${label} · ${value}`;
  return label;
}

function McpPicker(props: Readonly<{
  field: McpFilterField;
  options: McpFilterOptions[McpFilterField];
  value: string | null;
  summary: string;
  onPick: (value: string | null) => void;
}>): JSX.Element {
  const { field, options, value, onPick } = props;
  const [search, setSearch] = useState("");
  const [limit, setLimit] = useState(visibleUserFilterOptionLimit);
  const query = getNormalizedSearchValue(search);
  const matches = query === "" ? options : options.filter((option) => (
    getNormalizedSearchValue(`${option.label} ${option.value}`).includes(query)
  ));
  const testId = `mcp-filter-${field}`;

  return (
    <div className="filter-popover-content">
      <div className="filter-popover-header">
        <span>{fieldLabels[field]}</span>
        <span>{props.summary}</span>
      </div>
      {field === "user" || field === "tool" || options.length > 15 || search !== "" ? (
        <label className="filter-option-search">
          Search {fieldLabels[field].toLowerCase()}
          <input type="search" data-testid={`${testId}-search`} value={search}
            placeholder={field === "user" ? "Email or user ID" : "Any part of a value"}
            onChange={(event) => {
              setSearch(event.currentTarget.value);
              setLimit(visibleUserFilterOptionLimit);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing && matches.length === 1) onPick(matches[0].value);
            }} />
        </label>
      ) : null}
      <button type="button" className={`filter-checkbox-option${value === null ? " selected" : ""}`}
        aria-pressed={value === null} data-testid={`${testId}-all`} onClick={() => onPick(null)}>All</button>
      {matches.length === 0 ? (
        <p className="filter-option-empty" role="status">
          {options.length === 0 ? "No values in this date range." : "No matching values."}
        </p>
      ) : (
        <div className="filter-option-list">
          {matches.slice(0, limit).map((option, index) => (
            <button type="button" key={option.value} data-testid={`${testId}-option-${option.value}`}
              autoFocus={index > 0 && index === limit - visibleUserFilterOptionLimit}
              className={`filter-checkbox-option${option.value === value ? " selected" : ""}`}
              aria-pressed={option.value === value} onClick={() => onPick(option.value)}>
              {optionLabel(field, option.value, option.label)}
            </button>
          ))}
          {matches.length > limit ? (
            <button type="button" className="filter-button filter-button-compact" data-testid={`${testId}-more`}
              onClick={() => setLimit(limit + visibleUserFilterOptionLimit)}>
              Show more ({limit} of {matches.length})
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

export function McpControls(props: Readonly<{
  filters: McpFilters;
  options: McpFilterOptions | null;
  onChange: (nextFilters: McpFilters) => void;
}>): JSX.Element | null {
  const { filters, options, onChange } = props;
  const [open, setOpen] = useState<McpFilterField | null>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const picker = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (picker.current === null || trigger.current === null) return;
    picker.current.style.left = `min(${trigger.current.offsetLeft}px, max(0px, 100% - 360px))`;
    picker.current.querySelector<HTMLElement>("input, button")?.focus();
  }, [open]);

  useEffect(() => {
    if (open === null) return;
    function closeOutside(event: Event): void {
      if (event.target instanceof Node && !picker.current?.contains(event.target) && !trigger.current?.contains(event.target)) {
        setOpen(null);
      }
    }
    document.addEventListener("pointerdown", closeOutside);
    document.addEventListener("focusin", closeOutside);
    return () => {
      document.removeEventListener("pointerdown", closeOutside);
      document.removeEventListener("focusin", closeOutside);
    };
  }, [open]);

  function closePicker(): void {
    setOpen(null);
    trigger.current?.focus();
  }

  if (options === null && mcpFilterFields.every((field) => filters[field] === null)) return null;

  return (
    <div className="filter-bar mcp-controls" role="group" aria-label="MCP filters" data-testid="mcp-controls"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open !== null) {
          event.preventDefault();
          closePicker();
        }
      }}>
      {mcpFilterFields.map((field) => {
        const value = filters[field];
        if (options === null) {
          return value === null ? null : (
            <button type="button" key={field} className="filter-menu-button filtered" data-testid={`mcp-filter-${field}-clear`}
              onClick={() => onChange({ ...filters, [field]: null })}>
              Clear {fieldLabels[field]}: {optionLabel(field, value, value)}
            </button>
          );
        }
        const selected = value === null ? undefined : options[field].find((option) => option.value === value);
        const suffix = value !== null && selected === undefined ? " (outside date range)" : "";
        const summary = value === null ? "All" : optionLabel(field, value, selected?.label ?? value) + suffix;
        const name = `${fieldLabels[field]}: ${field === "user" && value !== null ? value + suffix : summary}`;
        const expanded = open === field;
        const id = `mcp-filter-${field}`;
        return (
          <Fragment key={field}>
            <button type="button" data-testid={id} aria-label={name} title={name}
              className={`filter-menu-button${expanded ? " active" : ""}${value !== null ? " filtered" : ""}`}
              aria-expanded={expanded} aria-controls={expanded ? `${id}-picker` : undefined}
              onClick={(event) => {
                trigger.current = event.currentTarget;
                setOpen(expanded ? null : field);
              }}>
              {value !== null ? <span className="filter-menu-dot" aria-hidden="true" /> : null}
              {fieldLabels[field]}{suffix}
            </button>
            {expanded ? (
              <div id={`${id}-picker`} className="filter-popover" ref={picker} role="group" aria-label={fieldLabels[field]}>
                <McpPicker field={field} options={options[field]} value={value} summary={summary}
                  onPick={(next) => {
                    closePicker();
                    if (next !== value) onChange({ ...filters, [field]: next });
                  }} />
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
