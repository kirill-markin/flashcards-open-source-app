import type { ReactElement, ReactNode } from "react";
import "./TestGroup.css";

export function TestGroup({ id, title, children }: Readonly<{
  id: string;
  title: string;
  children: ReactNode;
}>): ReactElement {
  return (
    <details className="settings-test-group" data-testid={`test-settings-group-${id}`}>
      <summary className="content-card panel-subtitle" data-testid={`test-settings-toggle-${id}`}>{title}</summary>
      <div className="settings-nav-list">{children}</div>
    </details>
  );
}
