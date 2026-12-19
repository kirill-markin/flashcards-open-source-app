import type { JSX, ReactNode } from "react";

export function MessagePage(props: Readonly<{ children: ReactNode }>): JSX.Element {
  return (
    <main className="shell centered-shell">
      <a className="state-brand" href="https://nibomo.com/" rel="noreferrer" target="_blank">
        Nibomo
      </a>
      <section className="state-panel">{props.children}</section>
    </main>
  );
}
