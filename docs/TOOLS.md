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
| `generate_locators` | `scope` (string) | Generates Playwright, CSS and XPath candidates for controls in a container. Checks whether each candidate uniquely identifies the intended control. |
| `validate_locator` | `selector` (string), `selectorType` (`css` or `xpath`), optional `framePath` (string array) | Checks an existing literal selector in the specified frame or main document and reports matches, visibility and enabled state. |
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

> Use `generate_locators` for `iframe[data-testid="iframe-page-planning"] >> [role="dialog"]:has(h2:text-is("Create Query"))`. Draft a TypeScript Playwright page object in chat with reusable checkbox and button methods. Prefer unique role/name or test ID locators that match the intended visible control. Explain any dynamic attribute warnings. Don't click anything or write files.

**Nested frames:** For a scope like `iframe#outer >> iframe#inner >> [role="dialog"]`, include both frames only if one is inside the other. For sibling frames, include only the branch containing your target.

Generated expressions such as `scope.getByRole("button", { name: "Create", exact: true })` assume `scope` is a Playwright **Locator** for the container, not the input string. For the dialog above:

```ts
const scope = page
  .frameLocator('iframe[data-testid="iframe-page-planning"]')
  .locator('[role="dialog"]:has(h2:text-is("Create Query"))');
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

## Limits and cleanup

- Inspection and generation reject structured results over 65,536 bytes without truncating them. Generation also rejects scopes with more than 25 controls. Choose a smaller container and retry.
- For more than 100 matches, `validate_locator` returns the exact total but leaves visibility and enabled counts unavailable. Narrow the selector.
- When finished, disconnect. If you enabled remote debugging for this session, turn it off separately.

> Use `disconnect_browser` to disconnect Project Z and leave my tabs open.
