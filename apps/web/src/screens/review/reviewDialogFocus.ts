const reviewDialogFocusableSelector = [
  "a[href]",
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

function getFocusableElements(dialog: HTMLElement): ReadonlyArray<HTMLElement> {
  return Array.from(dialog.querySelectorAll<HTMLElement>(reviewDialogFocusableSelector))
    .filter((element) => element.tabIndex >= 0 && !element.matches(":disabled, input[type='hidden']")
      && element.closest("[hidden], [inert], [aria-hidden='true']") === null);
}

export function trapFocusInsideDialog(event: Pick<KeyboardEvent, "preventDefault" | "shiftKey">, dialog: HTMLElement): void {
  const focusableElements = getFocusableElements(dialog);
  const firstElement = focusableElements[0];
  const lastElement = focusableElements[focusableElements.length - 1];

  if (firstElement === undefined || lastElement === undefined) {
    event.preventDefault();
    dialog.focus();
    return;
  }

  const activeElement = document.activeElement;
  if (!(activeElement instanceof HTMLElement) || !focusableElements.includes(activeElement)) {
    event.preventDefault();
    if (event.shiftKey) {
      lastElement.focus();
      return;
    }

    firstElement.focus();
    return;
  }

  if (event.shiftKey && activeElement === firstElement) {
    event.preventDefault();
    lastElement.focus();
    return;
  }

  if (!event.shiftKey && activeElement === lastElement) {
    event.preventDefault();
    firstElement.focus();
  }
}
