# Project Z release plan

This document records the agreed product goals and the requirements for each release milestone. Phase status reflects the current implementation; planned phases are acceptance targets, not claims that the functionality already exists.

## Product goal

Project Z is a user-directed Playwright and TypeScript MCP intermediary for browser automation maintenance. It gives Copilot focused, sanitized information about a manually prepared application screen so the user can:

1. Ask Copilot to create a Page Object Model (POM) and reusable methods for a page, dialog or other selected UI.
2. Manually check whether an XPath or locator property from an automation suite still matches the live application, then review a suggested replacement if it does not.

The browser intermediary should inspect only the user-selected tab and explicitly scoped content. Copilot can then apply the automation suite's conventions using workspace context.

## Product requirements and non-goals

- **Manual initiation:** users connect, select the tab, choose a scope and request validation themselves. Do not monitor test runs or automatically react to failed test cases.
- **No automatic test-suite edits:** return findings and suggestions for the user to review. Do not rewrite locator properties, tests or POMs without a separate explicit request and approval.
- **User-authorized browser access:** use the dedicated browser or an explicitly authorized existing Chrome/Edge session. Never select a tab automatically in MCP workflows or close a user's tabs when disconnecting.
- **Focused context:** require a specific target and frame path; do not send an entire application document when a scoped element can answer the request.
- **Privacy by default:** do not return form values, editable text, hidden data, scripts, event handlers, inline styles or query-string/fragment data. Preserve useful structural and accessible attributes, labels, control state and SVG paths. Review captured content before sharing.
- **No separate AI service requirement:** Copilot consumes MCP results. Do not introduce an external model API key or database unless the product scope changes.
- **Explicit errors:** distinguish missing, ambiguous, hidden, invalid and disconnected states. Do not silently select the first match, broaden the scope or return success-shaped fallback data.

## Release milestones

| Milestone | Status | Outcome |
| --- | --- | --- |
| Phase 1 — Manual browser capture | Complete | Interactive browser workflow for scoped HTML and structured control metadata. |
| Phase 2A — MCP foundation | Complete | Copilot can discover and call the local stdio MCP server. |
| Phase 2B — Browser and frame discovery | Complete | MCP can connect to an authorized browser, list/select tabs and discover nested frames. |
| Phase 2C — Scoped DOM inspection | Complete | Return scoped, sanitized HTML and structured controls directly through MCP. |
| Phase 2D — Locator validation | Complete | Check user-supplied XPath/CSS locators and support reviewable alternatives. |
| Phase 3 — Locator generation | Complete | Generate Playwright/CSS/XPath candidates from scoped controls and validate uniqueness against the live DOM. |
| Phase 4 — Locator repair | Implemented | Use POM comments and live DOM checks to suggest replacements that preserve the original test intent. |

These are functional milestones, not assigned semantic version numbers. Decide package/repository versioning separately when preparing a distributable release.

### Phase 1 — Manual browser capture (complete)

**Requirements**

- Support a dedicated Chromium session and the documented existing Chrome/Edge connection options.
- Let the user open the application and modal, then enter an explicit CSS scope. Use `>>` to specify each iframe in order.
- Capture one visible, uniquely matched root and its retained descendants. Never broaden an invalid scope or select the first of multiple matches.
- Save filtered HTML and structured control metadata as separate local files for user review.
- Preserve relevant ARIA and testing attributes, captions, live checkbox/radio state, SVG structure and SVG path data.
- Omit inline styles and sensitive or active content. Do not equate `tabindex` alone with an interactive control.

**Release acceptance**

- Automated browser coverage for the main document, a single iframe, sibling iframes and nested iframes.
- Tests cover privacy filters, SVG paths, attributes, control classification and clear errors for invalid or ambiguous scopes.
- Document setup, browser modes, command syntax, scopes, output and troubleshooting.

### Phase 2A — MCP foundation (complete)

**Requirements**

- Provide a standalone MCP stdio server that VS Code/Copilot can start from the workspace configuration.
- Keep stdout reserved for MCP protocol messages; report startup diagnostics on stderr.
- Expose a read-only status tool that identifies the active phase and pending capabilities.
- Keep MCP independent from the interactive terminal workflow and avoid requiring an external AI API key.

**Release acceptance**

- A configuration-driven MCP client test initializes the registered server, lists its tools and invokes the status tool.
- The tool is actually invoked in the intended Copilot experience before calling the integration verified.

### Phase 2B — Browser and frame discovery (complete)

**Requirements**

- Reuse the Phase 1 Chrome/Edge extension and local remote-debugging connection modes.
- Keep the authorized browser connection for the MCP process session. Reject a second connection until the first is disconnected.
- List application tabs with current 1-based indices; omit browser-internal pages and sensitive URL query/fragment components.
- Require the user to select a tab before frame inspection. Never choose one implicitly.
- Report the main frame and descendant iframe hierarchy with parent relationships, nesting depth, sibling index and a limited set of identifying iframe attributes.
- Disconnect Project Z without closing the browser or its tabs.
- Do not capture page contents or interact with page controls in this phase.

**Release acceptance**

- MCP integration tests cover connection, tab listing and explicit selection, nested and sibling frame relationships, and URL sanitization.
- Verify disconnection leaves the owner browser and its tabs open.
- Reject invalid connection combinations and report disconnected, closed-tab and unavailable-frame states clearly.

### Phase 2C — Scoped DOM inspection (complete)

**Requirements**

- Add an MCP operation that accepts an explicit CSS-based scope and uses the selected tab. Follow the established `selector >> iframe >> selector` frame-path model.
- Reuse Phase 1 scope resolution and extraction rules; do not create a second, inconsistent extractor.
- Return both filtered HTML and structured metadata in the MCP result so Copilot does not require the user to attach generated files.
- Support main-document, sibling-iframe and nested-iframe captures; retain stable locator attributes, ARIA metadata, captions, control state and SVG paths.
- Exclude inline styles by default, form values, editable contents, hidden data, scripts, event handlers and URL query/fragment information.
- Reject page-wide scopes, empty selectors, invalid scopes, no visible match, multiple visible matches and scopes that point to non-frames.
- Keep the operation read-only and manual. Do not navigate, click, submit forms or create local output files as a side effect.
- Limit the serialized structured result to 65,536 bytes. Reject oversized results with a clear error; never silently truncate HTML.

**Release acceptance**

- MCP-level tests assert the returned HTML and JSON shapes as well as privacy and selector behavior.
- Re-run the Phase 1 DOM-layout and extraction regression cases through the MCP operation.
- Manually verify the tool in Copilot using a normal DOM and a nested-iframe screen, and review the returned data for sensitive content.
- Document the scope argument, result format, response limits and failure cases.

**Implemented response limit**

- The serialized structured result is limited to 65,536 bytes. Larger results fail with an actionable error; HTML is never silently truncated.

### Phase 2D — Locator validation (complete)

**Requirements**

- Accept a locator supplied directly as XPath or CSS and evaluate it only in the user-selected tab/frame context.
- Allow the user to provide the automation property name instead of copying its value. Copilot may inspect workspace files to resolve the property, then ask Project Z to validate the resolved locator.
- Report selector syntax errors distinctly from zero matches. For valid selectors, report match count and whether the match is visible and enabled; distinguish no match, one match and multiple matches.
- When a locator is stale or ambiguous, provide evidence-based alternative suggestions from the inspected DOM, preferring stable accessible names, labels and explicit test IDs where suitable.
- Re-check each proposed alternative for uniqueness and visibility before presenting it as a candidate.
- Keep all recommendations advisory. Do not change the automation suite or claim a repair succeeded unless the user separately requests and verifies that change.
- Limit per-element visibility/enabled checks to 100 matches. Above that limit, report the exact total count, explicitly mark those counts unavailable and ask the user to narrow the selector.

**Release acceptance**

- Tests cover valid XPath and CSS, invalid syntax, zero/one/multiple matches, hidden/disabled matches, stale locators and property-name resolution.
- Verify locator checks do not click elements, submit forms or mutate page state.
- Manually validate a known-good and a deliberately stale locator in Copilot, then review the proposed alternative against the live element.
- Document supported selector syntax, property lookup assumptions, result statuses and the manual review workflow.

**Current implementation boundary**

- `validate_locator` evaluates a literal selector and does not search source files for a property name. Copilot resolves a requested property in workspace code, passes its value for validation, and may derive candidates from `inspect_scoped_dom` results. Candidate locators must be validated before recommendation; the MCP server never changes suite files.

### Phase 3 — Locator generation (complete)

**Requirements**

- Accept the existing explicit CSS/frame scope and generate candidates for the visible controls within that container, without requiring the user to inspect each control in DevTools.
- Generate reusable Playwright role/name, label and text expressions, plus CSS and XPath attribute/text candidates where available.
- Validate each candidate against the live selected frame: report total matches and whether a unique result is the intended control, visible and enabled. Never recommend an ambiguous or wrong-element match as unique.
- Prefer accessible names and stable testing attributes. Do not generate long class-chain locators.
- Flag likely dynamic identifiers using explicit heuristics; describe this as a risk signal only because one snapshot cannot prove temporal stability.
- Return multiple candidates for Copilot to review and incorporate into POM code. Keep the tool read-only: it does not create files or edit the automation suite.
- Limit the scope to 25 controls and reject results over 65,536 bytes without truncation. Ask for a narrower scope rather than returning a partial candidate set.

**Release acceptance**

- Tests cover role/name, label/text and attribute-based candidates, CSS and XPath generation, dynamic-attribute warnings, uniqueness, correct target identity and explicit limit failures.
- Verify generation is read-only and remains constrained to the selected tab, frame path and scope.
- Manually ask Copilot to draft a POM from a live nested-frame screen and verify the resulting locators before saving the file.
- Document that dynamic-attribute classification is heuristic and that POM/file generation remains the AI's explicitly requested action.

**Current implementation boundary**

- `generate_locators` returns validated locator expressions and candidate metadata; it does not write a POM. Copilot can use the generated results and user-provided repository instructions to draft a POM at the location the user requests. Candidate dynamic-risk labels are heuristic, not evidence from multiple runs.

### Phase 4 — Locator repair (implemented)

Keep the purpose of a control beside the code that uses it. Do not create or maintain element fingerprints, separate JSON files or a locator history database for repairs.

**Requirements**

- **4A — Diagnose the existing locator.** On request, check a supplied XPath or CSS selector, or have Copilot resolve a POM property. Confirm the selected tab, frame path and screen state before attributing a failure to a changed locator. Distinguish invalid syntax, missing or multiple matches, and hidden or disabled controls.
- **4B — Document intent in the POM.** When drafting a POM, Copilot adds a short comment above the relevant locator or reusable method describing where the control is used and what it accomplishes. Document a parameterized control once, not once per rendered item. Avoid copying selectors, generated IDs or application data into comments.
- **4C — Compare replacements.** Copilot reads the comment, property name and usage, then compares them with candidates from `generate_locators` in the requested scope. Prefer stable test IDs, roles, names and labels. Treat comments as context, not proof. If the evidence conflicts or the intended control is unclear, ask the user rather than guessing.
- **4D — Propose a repair.** Show the original locator, diagnosis, proposed replacement and live validation results. Verify that the replacement uniquely matches the intended visible control in the correct frame and container, and report whether it is enabled. Do not click controls, change assertions or apply edits automatically.

**Locator choice for new POMs and proposed repairs**

Copilot chooses the output style from the user's prompt. This choice does not change the CSS scope or how an existing locator is checked during diagnosis.

**XPath by default.** Use XPath when the prompt requests it or leaves the locator style unspecified. For example, "Create a Playwright POM for Create Query" specifies the framework, not a preference for built-in locators.

```ts
// Submits the selected measures in the Create Query dialog.
this.createButton = this.dialog.locator("xpath=.//button[normalize-space(.)='Create']");
```

**Playwright built-ins on explicit request.** For a prompt such as "Use Playwright's built-in locators for Create Query", choose a suitable method such as `getByRole`, `getByLabel` or `getByTestId`.

```ts
// Submits the selected measures in the Create Query dialog.
this.createButton = this.dialog.getByRole('button', { name: 'Create', exact: true });
```

Both examples target the same dialog action. If no candidate in the selected style can be verified, explain why and ask before switching styles.

**Release acceptance**

- For both POM creation and repair suggestions, verify that an unspecified style and an explicit XPath request produce XPath, while a request for Playwright built-ins produces native locator methods.
- Validate the actual XPath and built-in method against the same control in the main document and in nested frames. Each must uniquely identify the intended visible control within its container and report its enabled state. Reject ambiguous or wrong-element matches without silently changing styles.
- Verify that a renamed button can be identified using its documented purpose and live context, even when another button still matches the old name.
- Support existing POMs without comments and direct selector input without requiring a migration. Test missing, stale and conflicting comments; report uncertainty when no safe replacement can be verified.
- Confirm that a repair request leaves the application and suite unchanged and creates no fingerprint files.

**Current implementation boundary**

- Copilot interprets prompts and reads POM comments, properties and usage. The MCP server does not parse suite files or execute user-supplied TypeScript. It checks the original CSS/XPath selector and the independently confirmed control against the selected screen.
- `generate_locators` reports `recommendedExpression` alongside the candidate list. `suggest_locator_repair` returns a diagnosis and either a checked replacement or a reason to stop. Both default to `locatorStyle: "xpath"` and accept `"playwright"` for native methods. See the [tool reference](./TOOLS.md#request-a-repair-suggestion).

## Shared release gate

Before calling a milestone complete:

1. Run `npm run build` and `npm test`; resolve failures caused by the release.
2. Add focused regression tests for new behavior and retain existing phase tests.
3. Verify MCP tool discovery and invocation using the actual workspace configuration; distinguish a local protocol test from a live Copilot check.
4. Confirm the manual, user-directed workflow and privacy requirements remain intact.
5. Update the README and this roadmap so current behavior, limitations and the next milestone agree.

## Deferred decisions

- A numeric package/repository version scheme has not been agreed.
- Automatic workflows, extension packaging and applying proposed edits to the automation suite require separate scope decisions.
