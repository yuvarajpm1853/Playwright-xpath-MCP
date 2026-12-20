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
  sourceAttribute: string | null;
  stability: 'preferred' | 'review';
  riskReasons: string[];
  strategy: 'role' | 'label' | 'text' | 'attribute';
  role?: SupportedRole;
  name?: string;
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
      if (['hidden', 'range', 'color', 'file'].includes(type)) return undefined;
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

function createCandidate(
  type: LocatorCandidate['type'],
  expression: string,
  selector: string | null,
  sourceAttribute: string | null,
  riskReasons: string[],
  strategy: LocatorCandidate['strategy'],
  role?: SupportedRole,
  name?: string,
): LocatorCandidate {
  return {
    type,
    expression,
    selector,
    sourceAttribute,
    stability: riskReasons.length === 0 ? 'preferred' : 'review',
    riskReasons,
    strategy,
    ...(role ? { role } : {}),
    ...(name ? { name } : {}),
  };
}

export function generateLocatorCandidates(control: Control) {
  const candidates: LocatorCandidate[] = [];
  const seen = new Set<string>();
  const add = (candidate: LocatorCandidate) => {
    const key = `${candidate.type}:${candidate.expression}`;
    if (seen.has(key)) return;
    seen.add(key);
    candidates.push(candidate);
  };

  const role = implicitRole(control);
  const name = control.label?.trim() || control.text?.trim();
  if (role && name) {
    const riskReasons = name === control.text?.trim() && !control.label
      ? ['Text-based accessible names can change with copy or localization.']
      : [];
    add(createCandidate(
      'playwright',
      `scope.getByRole(${JSON.stringify(role)}, { name: ${JSON.stringify(name)}, exact: true })`,
      null,
      control.label ? 'accessible-name' : 'text',
      riskReasons,
      'role',
      role,
      name,
    ));
  }

  if (name && ['input', 'textarea', 'select'].includes(control.tag)) {
    add(createCandidate(
      'playwright',
      `scope.getByLabel(${JSON.stringify(name)}, { exact: true })`,
      null,
      'label',
      [],
      'label',
      undefined,
      name,
    ));
  }

  if (control.text?.trim()) {
    const text = control.text.trim();
    add(createCandidate(
      'playwright',
      `scope.getByText(${JSON.stringify(text)}, { exact: true })`,
      null,
      'text',
      ['Text-based locators can change with copy or localization.'],
      'text',
      undefined,
      text,
    ));

    const elementTest = control.attributes.role
      ? `*[@role=${quoteXPath(control.attributes.role.split(/\s+/)[0] ?? '')}]`
      : control.tag;
    const textTest = `normalize-space(.)=${quoteXPath(text)}`;
    const xpath = `self::${elementTest}[${textTest}] | .//${elementTest}[${textTest}]`;
    add(createCandidate(
      'xpath',
      `scope.locator(${JSON.stringify(`xpath=${xpath}`)})`,
      xpath,
      'text',
      ['Text-based locators can change with copy or localization.'],
      'attribute',
    ));
  }

  for (const attribute of candidateAttributes) {
    const value = control.attributes[attribute]?.trim();
    if (!value) continue;
    const riskReasons = attributeRisk(attribute, value);
    const css = `[${attribute}=${quoteCss(value)}]`;
    const xpath = `//*[@${attribute}=${quoteXPath(value)}]`;
    add(createCandidate(
      'css',
      `scope.locator(${JSON.stringify(css)})`,
      css,
      attribute,
      riskReasons,
      'attribute',
    ));
    add(createCandidate(
      'xpath',
      `scope.locator(${JSON.stringify(`xpath=${xpath}`)})`,
      xpath,
      attribute,
      riskReasons,
      'attribute',
    ));
  }

  const attributeRisks = Object.entries(control.attributes)
    .flatMap(([attribute, value]) => {
      const reasons = attributeRisk(attribute, value);
      return reasons.length ? [{ attribute, value, reasons }] : [];
    });

  return { role: role ?? null, candidates, attributeRisks };
}
