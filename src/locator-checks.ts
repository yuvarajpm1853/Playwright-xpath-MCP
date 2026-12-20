import type { JSHandle, Locator, Page } from 'playwright';
import { resolveScope } from './capture.ts';
import { extractModal } from './extract.ts';
import { generateLocatorCandidates } from './locator-generator.ts';

const MAX_LOCATOR_STATUS_MATCHES = 100;
const MAX_LOCATOR_GENERATION_CONTROLS = 25;

type LocatorStyle = 'xpath' | 'playwright';
type Snapshot = ReturnType<typeof extractModal>;
type RepairRequest = {
  scope: string;
  selector: string;
  selectorType: 'css' | 'xpath';
  selectorScope: 'container' | 'frame';
  locatorStyle: LocatorStyle;
  target?: {
    role?: string | undefined;
    name?: string | undefined;
    testId?: string | undefined;
  } | undefined;
};

function isSelectorSyntaxError(error: unknown): error is Error {
  return error instanceof Error &&
    /Unexpected token .* while parsing css selector|not a valid selector|not a valid XPath expression|invalid XPath expression|result is not a node set|failed to parse (?:css|xpath)/i.test(error.message);
}

export async function checkLocator(locator: Locator) {
  let matchCount: number;
  try {
    matchCount = await locator.count();
  } catch (error) {
    if (!isSelectorSyntaxError(error)) throw error;
    return {
      status: 'invalid' as const,
      syntaxError: error.message,
      matchCount: 0,
      visibleMatchCount: 0,
      enabledMatchCount: 0,
      inspectedMatchCount: 0,
      message: null,
    };
  }

  const status = matchCount === 0 ? 'no_match' : matchCount === 1 ? 'unique' : 'multiple';
  let visibleMatchCount: number | null = 0;
  let enabledMatchCount: number | null = 0;
  let inspectedMatchCount = 0;
  let message: string | null = null;
  if (matchCount > MAX_LOCATOR_STATUS_MATCHES) {
    visibleMatchCount = null;
    enabledMatchCount = null;
    message = `Matched ${matchCount} elements. Visibility and enabled state were not inspected because the ${MAX_LOCATOR_STATUS_MATCHES}-match inspection limit was exceeded; narrow the selector and retry.`;
  } else {
    inspectedMatchCount = matchCount;
    for (let index = 0; index < matchCount; index += 1) {
      const match = locator.nth(index);
      if (await match.isVisible()) visibleMatchCount += 1;
      if (await match.isEnabled()) enabledMatchCount += 1;
    }
    if (status === 'no_match') {
      message = 'No element matched. Inspect the intended container with inspect_scoped_dom before choosing a replacement.';
    } else if (status === 'multiple') {
      message = 'The locator is ambiguous. Inspect the intended container and narrow the selector; no match was selected automatically.';
    }
  }
  return { status, syntaxError: null, matchCount, visibleMatchCount, enabledMatchCount, inspectedMatchCount, message } as const;
}

function describeControl(control: Snapshot['elements'][number], index: number) {
  return {
    index: index + 1,
    tag: control.tag,
    enabled: control.enabled,
    attributes: control.attributes,
    ...generateLocatorCandidates(control),
  };
}

type Control = ReturnType<typeof describeControl>;
type LocatorScope = Awaited<ReturnType<typeof resolveScope>> & {
  snapshot: JSHandle<Snapshot>;
  controls: Control[];
};

async function withControls<T>(page: Page, scope: string, inspect: (state: LocatorScope) => Promise<T>) {
  const resolved = await resolveScope(page, scope);
  const snapshot = await resolved.root.evaluateHandle(extractModal, true);
  try {
    const elements = await snapshot.evaluate(state => state.elements);
    if (elements.length > MAX_LOCATOR_GENERATION_CONTROLS) {
      throw new Error(
        `The scope contains ${elements.length} controls, above the ${MAX_LOCATOR_GENERATION_CONTROLS}-control generation limit. Narrow the scope and retry.`,
      );
    }
    const result = await inspect({ ...resolved, snapshot, controls: elements.map(describeControl) });
    const stillInScope = await resolved.root.evaluate((root, state) =>
      state.targets.every(node => root.contains(node)), snapshot, { timeout: 5000 });
    if (!stillInScope) throw new Error('The scoped DOM changed during inspection. Check the screen and retry.');
    return result;
  } finally {
    await snapshot.dispose();
  }
}

function matchesControl(locator: Locator, snapshot: JSHandle<Snapshot>, control: Control) {
  return locator.evaluate((node, { state, index }) => node === state.targets[index],
    { state: snapshot, index: control.index - 1 }, { timeout: 5000 });
}

async function checkCandidates(state: LocatorScope, control: Control, style: LocatorStyle) {
  const candidates = [];
  for (const { locate, ...candidate } of control.candidates) {
    const locator = locate(state.root);
    const matchCount = await locator.count();
    const [matchesTarget, visible, enabled] = matchCount === 1
      ? await Promise.all([matchesControl(locator, state.snapshot, control), locator.isVisible(), locator.isEnabled()])
      : [null, null, null];
    const status = matchCount === 0 ? 'no_match' : matchCount > 1 ? 'multiple'
      : matchesTarget ? 'unique' : 'matches_other_element';
    candidates.push({ ...candidate, matchCount, matchesTarget, status, visible, enabled } as const);
  }

  const requested = candidates.filter(candidate => candidate.type === style);
  const verified = requested.filter(candidate => candidate.status === 'unique' && candidate.visible);
  // Text can be localized, but is still preferable to a generated ID.
  const recommendation = verified.find(candidate => candidate.stability === 'preferred')
    ?? verified.find(candidate => candidate.sourceAttribute === 'text' || candidate.sourceAttribute === 'label')
    ?? null;
  if (recommendation) return { candidates, recommendation, message: null };

  const label = style === 'xpath' ? 'XPath' : 'Playwright built-in';
  const reason = !requested.length ? `No ${label} candidate could be generated from this control's attributes or caption.`
    : !verified.length ? `No ${label} candidate uniquely matched the intended visible control.`
    : `The only matching ${label} candidates rely on potentially dynamic attributes.`;
  return { candidates, recommendation: null, message: `${reason} Ask before switching styles.` };
}

export function generateLocators(page: Page, scope: string, locatorStyle: LocatorStyle) {
  return withControls(page, scope, async state => {
    const targets = [];
    for (const control of state.controls) {
      const { candidates, recommendation, message } = await checkCandidates(state, control, locatorStyle);
      targets.push({ ...control, candidates, recommendedExpression: recommendation?.expression ?? null, message });
    }
    return {
      scope, framePath: state.framePath, locatorStyle, targetCount: targets.length,
      dynamicAttributeDetection: 'heuristic' as const, targets,
    };
  });
}

export function suggestLocatorRepair(page: Page, request: RepairRequest) {
  const { scope, selector, selectorType, selectorScope, locatorStyle, target } = request;
  return withControls(page, scope, async state => {
    const base = selectorScope === 'frame' ? state.context : state.root;
    const locator = base.locator(`${selectorType}=${selector}`);
    const check = await checkLocator(locator);

    // The old locator is not evidence of intent: it might now match a different control.
    const matches = target?.name || target?.testId ? state.controls.filter(control =>
      (!target.role || control.role === target.role) &&
      (!target.name || control.name === target.name) &&
      (!target.testId || control.attributes['data-testid'] === target.testId)) : null;
    const intended = matches?.length === 1 ? matches[0] : undefined;
    const matchesTarget = intended && check.status === 'unique'
      ? await matchesControl(locator, state.snapshot, intended) : null;
    const diagnosis = check.status !== 'unique' ? check.status
      : !check.visibleMatchCount ? 'hidden'
      : !check.enabledMatchCount ? 'disabled'
      : matchesTarget === false ? 'matches_other_element' : 'unique';
    const result = {
      scope, framePath: state.framePath, selectorScope, locatorStyle,
      original: { selector, selectorType, ...check, matchesTarget },
      diagnosis,
      targetMatchCount: matches?.length ?? null,
      target: intended ? {
        index: intended.index, role: intended.role, name: intended.name,
        testId: intended.attributes['data-testid'] ?? null, enabled: intended.enabled,
      } : null,
      replacement: null,
    } as const;

    if (diagnosis === 'hidden' || diagnosis === 'disabled') {
      return {
        ...result, outcome: 'no_change' as const,
        message: `The existing locator resolves to a ${diagnosis} element. Check the screen state before changing the locator.`,
      };
    }
    if (!intended) {
      const reason = matches === null ? 'No independent target name or test ID was provided.'
        : matches.length === 0 ? 'No scoped control matches all of the supplied target details.'
        : `${matches.length} scoped controls match the supplied target details.`;
      return {
        ...result, outcome: 'needs_clarification' as const,
        message: `${reason} Check the POM intent and usage or ask the user to confirm the intended control.`,
      };
    }
    if (matchesTarget) {
      return { ...result, outcome: 'no_change' as const, message: 'The original locator uniquely identifies the intended visible control.' };
    }
    const { recommendation, message } = await checkCandidates(state, intended, locatorStyle);
    return {
      ...result,
      outcome: recommendation ? 'suggested' as const : 'unavailable' as const,
      replacement: recommendation,
      message: message ?? 'Review the verified replacement relative to the scoped container. No changes were applied.',
    };
  });
}
