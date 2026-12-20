// Playwright runs this function in the selected frame. Only the filtered copy leaves the browser.
export function extractModal(root: Element, trackTargets: boolean) {
  if (root.matches('html, body')) {
    throw new Error('Select a modal or container, not the whole document.');
  }

  const output = document.implementation.createHTMLDocument();
  const attributes = [
    'id', 'class', 'role', 'name', 'type', 'for', 'placeholder', 'tabindex',
    'data-testid', 'data-test', 'data-qa', 'data-cy', 'data-automation-id', 'data-state',
  ];
  const svgAttributes = [
    ...attributes, 'xmlns', 'width', 'height', 'viewBox', 'preserveAspectRatio',
    'fill', 'fill-rule', 'clip-rule', 'stroke', 'stroke-width', 'stroke-linecap', 'stroke-linejoin',
    'transform',
  ];
  const pathAttributes = [...svgAttributes, 'd', 'pathLength'];
  const editable = '[contenteditable]:not([contenteditable="false" i])';
  const controls = [
    'input', 'textarea', 'select', 'button', 'a[href]', 'summary', editable,
    '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]', '[role="checkbox"]',
    '[role="radio"]', '[role="switch"]', '[role="textbox"]', '[role="combobox"]', '[role="listbox"]',
    '[role="searchbox"]', '[role="slider"]', '[role="spinbutton"]',
  ].join(',');
  const captions = [
    'label', 'legend', 'button', 'a', 'summary', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'th',
    '[role="heading"]', '[role="button"]', '[role="link"]', '[role="tab"]', '[role="menuitem"]',
  ].join(',');
  const omit = [
    'script', 'style', 'noscript', 'template', 'link', 'meta', 'base', 'iframe', 'frame', 'object',
    'embed', 'canvas', 'input[type="hidden"]', '[hidden]', 'option', 'datalist', 'xmp', 'plaintext',
  ].join(',');
  const fields = `input, textarea, select, ${editable}`;
  const valueContainers = [
    'output', '[role="textbox"]', '[role="combobox"]', '[role="searchbox"]', '[role="spinbutton"]',
    '[role="slider"]', '[role="listbox"]', '[role="option"]',
  ].join(',');
  const labelIds = new Set<string>();
  for (const el of [root, ...root.querySelectorAll('[aria-labelledby]')]) {
    for (const id of el.getAttribute('aria-labelledby')?.split(/\s+/) ?? []) {
      if (id) labelIds.add(id);
    }
  }

  const items: { copy: Element; enabled: boolean }[] = [];
  // Keep the exact source nodes in a browser-side handle, not a second query by DOM position.
  const targets: Element[] = [];
  function copyElement(el: Element, keepText: boolean): Element | null {
    const isSvg = el instanceof SVGSVGElement || el instanceof SVGGElement || el instanceof SVGPathElement;
    if (!(el instanceof HTMLElement || isSvg) || el.matches(omit)) return null;
    const style = getComputedStyle(el);
    if (style.display === 'none' || style.visibility !== 'visible') return null;

    const copy = isSvg
      ? output.createElementNS('http://www.w3.org/2000/svg', el.localName)
      : output.createElement(el.localName);
    const allowed = el instanceof SVGPathElement ? pathAttributes : isSvg ? svgAttributes : attributes;
    for (const key of allowed) {
      const value = el.getAttribute(key);
      if (value === null) continue;
      // SVG paint attributes can reference external resources instead of colors.
      if ((key === 'fill' || key === 'stroke') && !/^(?:[a-z]+|#[a-f0-9]{3,8})$/i.test(value)) continue;
      copy.setAttribute(key, value);
    }
    for (const { name, value } of el.attributes) {
      if (!name.startsWith('aria-')) continue;
      const fieldValue = name === 'aria-valuenow' || name === 'aria-valuetext';
      copy.setAttribute(name, fieldValue ? '[redacted]' : value);
    }
    for (const key of ['readonly', 'required', 'disabled']) {
      if (el.hasAttribute(key)) copy.setAttribute(key, '');
    }
    if (el instanceof HTMLInputElement && el.matches('[type="checkbox"], [type="radio"]') && el.checked) {
      copy.setAttribute('checked', '');
    }
    if (el.matches(editable)) copy.setAttribute('contenteditable', '');
    if (el.matches(controls) && !el.matches('[role="dialog"], [role="alertdialog"], [role="presentation"], [role="none"]')) {
      items.push({ copy, enabled: !el.closest(':disabled, [aria-disabled="true"], [inert]') });
      if (trackTargets) targets.push(el);
    }

    if (el instanceof SVGPathElement || el.matches(fields)) return copy;
    const includeText = !el.matches(valueContainers) && (keepText || el.matches(captions) || labelIds.has(el.id));
    const plainCaption = el.matches('div, span') && !el.closest(valueContainers);
    for (const child of el.childNodes) {
      if (child instanceof Element) {
        const nested = copyElement(child, includeText);
        if (nested) copy.append(nested);
      } else if (!isSvg && child instanceof Text && (includeText || (plainCaption && child.data.trim()))) {
        copy.append(child.data.replace(/\s+/g, ' '));
      }
    }
    return copy;
  }

  const modal = copyElement(root, false);
  if (!modal) throw new Error('Select a visible HTML container inside the correct frame.');
  output.body.append(modal);

  // Resolve label associations only within the sanitized, detached document.
  const elements = items.map(({ copy, enabled }) => {
    const labelIds = copy.getAttribute('aria-labelledby')?.split(/\s+/) ?? [];
    const referenced = labelIds.map(id => output.getElementById(id)?.textContent).join(' ').trim();
    const labels = copy instanceof HTMLInputElement || copy instanceof HTMLSelectElement ||
      copy instanceof HTMLTextAreaElement || copy instanceof HTMLButtonElement ? copy.labels : null;
    const associated = Array.from(labels ?? [], label => label.textContent).join(' ').trim();
    return {
      tag: copy.localName,
      attributes: Object.fromEntries(Array.from(copy.attributes, attr => [attr.name, attr.value])),
      label: referenced || copy.getAttribute('aria-label') || associated || undefined,
      text: copy.textContent.trim() || undefined,
      enabled,
    };
  });
  return { html: modal.outerHTML, elements, targets };
}
