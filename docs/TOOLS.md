# Project Z MCP tool reference

Open the application and navigate to the screen you want to inspect. Then ask Copilot to use Project Z in chat. The names below are MCP tools, not terminal or slash commands. You can name a tool explicitly or describe the task.

For first-time setup, see [Enable in VS Code](../README.md#enable-in-vs-code) and [Browser setup](../README.md#browser-setup).

## Choose a tool

| Tool | Inputs | What it does |
| --- | --- | --- |
| `get_project_status` | None | Reports the server's phase and capabilities. It doesn't check whether a browser is connected. |
| `connect_browser` | `mode`, `browser`; `port` or `profile` depending on mode | Connects to an existing authorized browser and returns its tabs. No tab is selected. |
| `list_browser_tabs` | None | Refreshes the list of tabs with 1-based indices, titles, URLs without queries or fragments, and selection state. |
| `select_browser_tab` | `tabIndex` (integer starting at 1) | Sets the tab that Project Z will inspect. Use the index from the latest tab list. |
| `list_browser_frames` | None | Shows the selected tab's frame hierarchy, parent IDs, iframe attributes and suggested CSS selectors when available. |
| `inspect_scoped_dom` | `scope` (string) | Returns filtered HTML and control metadata for one visible element, such as a heading or dialog. |
| `generate_locators` | `scope`, optional `locatorStyle` | Checks Playwright, CSS and XPath candidates and recommends one verified expression per control in the selected style. |
| `validate_locator` | `selector` (string), `selectorType` (`css` or `xpath`), optional `framePath` (string array) | Checks an existing literal selector in the specified frame or main document and reports matches, visibility and enabled state. |
| `suggest_locator_repair` | `scope`, `selector`, `selectorType`; optional `target`, `selectorScope`, `locatorStyle` | Diagnoses the original locator and proposes a verified replacement only when the intended control is clear. |
| `disconnect_browser` | None | Clears the connection and tab selection without closing the browser or its tabs. |

## Connect and select a tab

Send these prompts separately. Replace `9222` with your local debugging port and `1` with the tab you choose.

> Use `get_project_status` to check that Project Z is running and list its capabilities.

> Use Project Z to connect with `mode: "debug"`, `browser: "port"`, `port: 9222`. Do not use the extension. List the tabs and wait for me to choose one.

> Select tab 1 and use `list_browser_frames` to show the iframe hierarchy and suggested selectors.

Port mode requires a browser already listening on that local port. Project Z does not start the browser or enable debugging. Use one connection at a time.

| Connection method | Example `connect_browser` arguments |
| --- | --- |
| Local port, no browser brand | `{"mode":"debug","browser":"port","port":9222}` |
| Browser-specific debugging | `{"mode":"debug","browser":"edge"}` |
| Playwright extension | `{"mode":"extension","browser":"chrome","profile":"Profile 1"}` |

Use `chrome` or `edge` for the last two methods. `profile` is optional and only valid for the extension. `port` must be an integer from 1 to 65535 and is required only for `browser: "port"`.

## Inspect a screen or generate a page object

Use `inspect_scoped_dom` to understand the markup. Use `generate_locators` when you want tested alternatives for the controls inside a container. Both take the same [scope syntax](../README.md#how-to-write-a-scope): Playwright CSS selectors separated by `>>`, with the frames in outer-to-inner order and the target last. Each step must match exactly one visible element.

**Main document:**

> Use Project Z to inspect `[data-testid="workspace-name-header"]` on the selected tab. Show its filtered HTML and suggest a stable heading locator.

**Dialog inside an iframe:**

> Use `generate_locators` for `iframe[data-testid="iframe-page-planning"] >> [role="dialog"]:has(h2:text-is("Create Query"))`. Draft a TypeScript Playwright page object in chat with reusable checkbox and button methods. Use the verified recommendations and include a short intent comment for each action. Don't click anything or write files.

**Nested frames:** For a scope like `iframe#outer >> iframe#inner >> [role="dialog"]`, include both frames only if one is inside the other. For sibling frames, include only the branch containing your target.

Both generation and repair use **XPath by default**. Saying "Playwright POM" does not change the style. To opt in to native methods, add "Use Playwright built-in locators" to the prompt (`locatorStyle: "playwright"`). The other supported value is `"xpath"`.

Use `recommendedExpression` for each control. The full `candidates` list is for comparison, not permission to fall back to another style. If the recommendation is `null`, read `message` and ask before switching styles. Generated expressions start at `scope`, a Playwright **Locator** for the container, not the input string. For example, with built-ins requested:

```ts
const scope = page
  .frameLocator('iframe[data-testid="iframe-page-planning"]')
  .locator('[role="dialog"]:has(h2:text-is("Create Query"))');
// Submits the selected measures in the Create Query dialog.
const createButton = scope.getByRole('button', { name: 'Create', exact: true });
```

Choose candidates with `status: "unique"`, `matchesTarget: true` and `visible: true`. Check `enabled` before planning an interaction. A single match can still be the wrong element: `getByText("Close")` may find a span inside the button. The generator reports `matches_other_element` in that case. `stability: "review"` flags a risk, not proof that the locator will change.

## Check a stale locator

Unlike `scope`, `framePath` contains **only the frame selectors**. Omit it for the main document. The selector is evaluated in the entire chosen frame, not automatically inside a previously inspected dialog.

> Use `validate_locator` with the arguments below. Report how many matches are visible and enabled. If the locator is stale or ambiguous, generate alternatives for the Create Query dialog and explain which one you recommend. Don't edit any files.

```json
{
  "selectorType": "xpath",
  "selector": "//div[@role='dialog'][.//h2[normalize-space(.)='Create Query']]//button[normalize-space(.)='Create']",
  "framePath": ["iframe[data-testid=\"iframe-page-planning\"]"]
}
```

Results distinguish `invalid` syntax, `no_match`, `unique` and `multiple`. A unique match alone does not prove this is the intended control. The validator accepts literal CSS or XPath, not TypeScript expressions such as `getByRole(...)`.

**If you know only the property name:**

> Find `createQueryButton` in my automation suite. Resolve its literal XPath or CSS value, then validate it with Project Z in `iframe[data-testid="iframe-page-planning"]`. Show the result and any proposed replacement without changing the suite.

Copilot reads the workspace and drafts code. Project Z only inspects the browser; it does not read suite files, save POMs or monitor test failures.

## Request a repair suggestion

> Use Project Z to diagnose `createQueryButton`. In the Create Query dialog it submits the selected measures. Compare the comment, property name and usage with `generate_locators` in `iframe[data-testid="iframe-page-planning"] >> [role="dialog"]:has(h2:text-is("Create Query"))`. Use `suggest_locator_repair` and show the original, diagnosis and proposed change. Don't edit the suite.

Copilot resolves the original CSS or XPath value. A POM comment is a clue, not proof. If it is missing, use the call sites or ask the user. If evidence conflicts, omit `target` and ask for clarification. Do not infer the target solely from a match for the old selector.

For example, suppose the submit button was renamed to "Generate" and the user confirmed its current test ID. Another button might still be labeled "Create":

```json
{
  "scope": "iframe[data-testid=\"iframe-page-planning\"] >> [role=\"dialog\"]:has(h2:text-is(\"Create Query\"))",
  "selectorType": "xpath",
  "selector": ".//button[normalize-space(.)='Create']",
  "target": { "role": "button", "testId": "submit-query" }
}
```

- `selectorType` describes the **original** literal selector (`css` or `xpath`, without an engine prefix). `selectorScope` defaults to `"container"`; set it to `"frame"` if the original starts at the page or frame rather than the container.
- `target` describes the intended **current** control using its exact `name` from `generate_locators` or `testId` (`data-testid`), optionally narrowed by `role`. All supplied fields must match one scoped control. A role alone is insufficient.
- `locatorStyle` selects the **replacement** style independently of the original. `replacement.expression` is always relative to the scoped container, even for frame-level originals.

Read `original` for match counts and syntax errors, `diagnosis` for the failure classification, and `outcome` for the next step:

| Outcome | Meaning |
| --- | --- |
| `suggested` | Review `replacement` and its live visibility, enabled and identity checks. A unique original matching a different control is diagnosed as `matches_other_element`. |
| `no_change` | The original already targets the intended control, or the matched element is hidden or disabled. Check screen state before changing the locator. |
| `needs_clarification` | The target is missing, conflicting or ambiguous. Confirm the intended control rather than selecting the first match. |
| `unavailable` | No verified candidate in the requested style is suitable. Read `message` and ask before changing styles. |

Only `suggested` returns a non-null replacement. No outcome clicks a control, edits a file or saves element history.

## Limits and cleanup

- Inspection, generation and repair reject structured results over 65,536 bytes without truncating them. Generation and repair also reject scopes with more than 25 controls. Choose a smaller container and retry.
- For more than 100 matches, `validate_locator` returns the exact total but leaves visibility and enabled counts unavailable. Narrow the selector.
- When finished, disconnect. If you enabled remote debugging for this session, turn it off separately.

> Use `disconnect_browser` to disconnect Project Z and leave my tabs open.
