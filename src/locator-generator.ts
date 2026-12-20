import type { Locator } from 'playwright';

type Control = {
  tag: string;
  attributes: Record<string, string>;
  label?: string | undefined;
  text?: string | undefined;
  enabled: boolean;
};

const supportedRoles = [
  'alertdialog', 'button', 'checkbox', 'combobox', 'dialog', 'heading', 'link', 'listbox',
  'menuitem', 'option', 'radio', 'searchbox', 'slider', 'spinbutton', 'switch', 'tab', 'textbox',
] as const;
type SupportedRole = typeof supportedRoles[number];

type LocatorCandidate = {
  type: 'playwright' | 'css' | 'xpath';
  expression: string;
  selector: string | null;
  sourceAttribute: string;
  stability: 'preferred' | 'review';
  riskReasons: string[];
  locate: (scope: Locator) => Locator;
};

const testAttributes = ['data-testid', 'data-test', 'data-qa', 'data-cy', 'data-automation-id'];
const candidateAttributes = [...testAttributes, 'aria-label', 'name', 'placeholder', 'id'];

function quoteCss(value: string) {
  const escaped = Array.from(value, character => {
    const code = character.codePointAt(0) ?? 0;
    if (code === 0) return '\\fffd ';
    if (code < 0x20 || code === 0x7f) return `\\${code.toString(16)} `;
    if (character === '"' || character === '\\') return `\\${character}`;
    return character;
  }).join('');
  return `"${escaped}"`;
}

function quoteXPath(value: string) {
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  const parts = value.split("'");
  const terms: string[] = [];
  parts.forEach((part, index) => {
    if (part) terms.push(`'${part}'`);
    if (index < parts.length - 1) terms.push(`"'"`);
  });
  return `concat(${terms.join(', ')})`;
}

function implicitRole(control: Control): SupportedRole | undefined {
  const explicit = control.attributes.role?.trim().split(/\s+/)[0];
  const explicitRole = supportedRoles.find(role => role === explicit);
  if (explicitRole) return explicitRole;
  const type = (control.attributes.type ?? '').toLowerCase();
  switch (control.tag) {
    case 'a':
      return 'link';
    case 'button':
    case 'summary':
      return 'button';
    case 'input':
      if (type === 'checkbox') return 'checkbox';
      if (type === 'radio') return 'radio';
      if (['button', 'submit', 'reset', 'image'].includes(type)) return 'button';
      if (type === 'search') return 'searchbox';
      if (type === 'number') return 'spinbutton';
      if (type === 'range') return 'slider';
      if (['hidden', 'password', 'color', 'file'].includes(type)) return undefined;
      return 'textbox';
    case 'textarea':
      return 'textbox';
    case 'select':
      return control.attributes.multiple === undefined ? 'combobox' : 'listbox';
    default:
      return undefined;
  }
}

function attributeRisk(attribute: string, value: string) {
  const reasons: string[] = [];
  if (/^(?:radix-|react-aria|headlessui|ember\d|ng-|:r[0-9a-z]+:)/i.test(value)) {
    reasons.push('Looks like a framework-generated identifier.');
  }
  if (/^[0-9]{12,}$/.test(value)) {
    reasons.push('Opaque long numeric value may be generated or data-specific.');
  }
  if (/^(?=[a-f0-9]*[a-f])[a-f0-9]{16,}$/i.test(value)) {
    reasons.push('Long hexadecimal value may be a generated hash.');
  }
  if (/^[a-z0-9_-]{20,}$/i.test(value) && /[a-z]/i.test(value) && /\d/.test(value)) {
    reasons.push('Long mixed alphanumeric value may be generated.');
  }
  if (attribute === 'class' && /(?:^|\s)(?:css-|sc-|jss\d|_[a-z0-9]{6,})(?:\S*)/i.test(value)) {
    reasons.push('Class contains a pattern commonly used by generated styling systems.');
  }
  return reasons;
}

export function generateLocatorCandidates(control: Control) {
  const candidates: LocatorCandidate[] = [];
  function add(candidate: Omit<LocatorCandidate, 'stability'>) {
    candidates.push({ ...candidate, stability: candidate.riskReasons.length ? 'review' : 'preferred' });
  }

  function addSelector(type: 'css' | 'xpath', selector: string, sourceAttribute: string, riskReasons: string[]) {
    const value = type === 'xpath' ? `xpath=${selector}` : selector;
    add({
      type, selector, sourceAttribute, riskReasons,
      expression: `scope.locator(${JSON.stringify(value)})`,
      locate: scope => scope.locator(value),
    });
  }

  const role = implicitRole(control);
  const name = control.label?.trim() || control.text?.trim();
  const testId = control.attributes['data-testid'];
  if (testId?.trim()) {
    add({
      type: 'playwright', selector: null, sourceAttribute: 'data-testid',
      riskReasons: attributeRisk('data-testid', testId),
      expression: `scope.getByTestId(${JSON.stringify(testId)})`,
      locate: scope => scope.getByTestId(testId),
    });
  }

  if (role && name) {
    add({
      type: 'playwright', selector: null, sourceAttribute: control.label ? 'accessible-name' : 'text',
      riskReasons: control.label ? [] : ['Text-based accessible names can change with copy or localization.'],
      expression: `scope.getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)}, exact: true })`,
      locate: scope => scope.getByRole(role, { name, exact: true }),
    });
  }

  if (name && ['input', 'textarea', 'select'].includes(control.tag)) {
    add({
      type: 'playwright', selector: null, sourceAttribute: 'label', riskReasons: [],
      expression: `scope.getByLabel(${JSON.stringify(name)}, { exact: true })`,
      locate: scope => scope.getByLabel(name, { exact: true }),
    });
    if (control.label && !control.attributes['aria-label'] && !control.attributes['aria-labelledby']) {
      const label = `label[normalize-space(.)=${quoteXPath(name.replace(/\s+/g, ' '))}]`;
      const xpath = `.//${label}//${control.tag} | .//${control.tag}[@id=../${label}/@for]`;
      addSelector('xpath', xpath, 'label', ['Label text can change with copy or localization.']);
    }
  }

  const placeholder = control.attributes.placeholder;
  if (placeholder?.trim() && ['input', 'textarea'].includes(control.tag)) {
    add({
      type: 'playwright', selector: null, sourceAttribute: 'placeholder',
      riskReasons: attributeRisk('placeholder', placeholder),
      expression: `scope.getByPlaceholder(${JSON.stringify(placeholder)}, { exact: true })`,
      locate: scope => scope.getByPlaceholder(placeholder, { exact: true }),
    });
  }

  for (const attribute of candidateAttributes) {
    const value = control.attributes[attribute];
    if (!value?.trim()) continue;
    const riskReasons = attributeRisk(attribute, value);
    addSelector('css', `[${attribute}=${quoteCss(value)}]`, attribute, riskReasons);
    addSelector('xpath', `.//*[@${attribute}=${quoteXPath(value)}]`, attribute, riskReasons);
  }

  const text = control.text?.trim().replace(/\s+/g, ' ');
  if (text) {
    const riskReasons = ['Text-based locators can change with copy or localization.'];
    add({
      type: 'playwright', selector: null, sourceAttribute: 'text', riskReasons,
      expression: `scope.getByText(${JSON.stringify(text)}, { exact: true })`,
      locate: scope => scope.getByText(text, { exact: true }),
    });
    const elementTest = control.attributes.role
      ? `*[@role=${quoteXPath(control.attributes.role)}]`
      : control.tag;
    addSelector('xpath', `descendant-or-self::${elementTest}[normalize-space(.)=${quoteXPath(text)}]`, 'text', riskReasons);
  }

  const attributeRisks = Object.entries(control.attributes)
    .flatMap(([attribute, value]) => {
      const reasons = attributeRisk(attribute, value);
      return reasons.length ? [{ attribute, value, reasons }] : [];
    });

  return { role: role ?? null, name: name ?? null, candidates, attributeRisks };
}
