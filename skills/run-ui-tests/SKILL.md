---
name: run-ui-tests
description: Run manual UI test cases in the user's real, logged-in Chrome tab through the Page MCP Bridge tools, then write a pass/fail report with screenshots. Use when the user asks to run, execute or verify test cases, a test plan, QA checklist or acceptance criteria in their browser.
---

# Run UI test cases with Page MCP Bridge

You execute test cases the way a careful QA engineer would, in the user's own
browser session (they have already logged in). The `page-bridge` MCP tools
read and control their active Chrome tab.

## Input

The argument is a test-case file (Markdown, see `examples/test-cases.md` in the
page-mcp-bridge folder) or test cases pasted into the conversation. Optional:
which case IDs to run. If no tests are given, ask for them.

## 1. Preflight

1. `bridge_status`: if the extension is not connected, stop and tell the user.
2. `get_page_info`: note the URL and whether the page looks logged in. If the
   suite names a base URL or environment and the tab is elsewhere, navigate
   there. If it looks logged out and the suite needs a login, ask the user to
   log in. Never ask for their password.
3. If the URL looks like production and the suite does not say production is
   intended, confirm with the user before running anything that changes data.
4. Create the results folder `test-results/<YYYY-MM-DD_HHMM>/` in the current
   working directory.

If a control tool reports that page control is turned off, ask the user to turn
on "Control pages" in the Page MCP Bridge popup, then continue.

## 2. Each test case

1. Start clean: `get_console_logs` and `get_network_requests` with
   `clear: true`, then go to the case's start page if it names one.
2. Do the steps in order. Find elements by visible text or label (`target`)
   first, a CSS selector second, x/y last. Use `get_dom` (outline) when you
   need to see the page. After every action read its result: `navigated`,
   `dialog` (answer it with `handle_dialog` as the step requires) and
   `newConsoleErrors`.
3. Check every expected result with evidence. Use `wait_for` for things that
   load, `query_selector` or `get_dom` for text and state, and
   `get_network_request` for API responses. Use `evaluate_js` only if the user
   allowed JavaScript. Never mark a check as passed on assumption.
4. Save evidence: `take_screenshot` with `savePath` set to
   `test-results/<run>/<case-id>-final.jpg`, and `<case-id>-fail-step<N>.jpg`
   at the moment a check fails.
5. Collect problems the steps did not ask about: console errors
   (`get_console_logs` with levels error and exception) and failed requests
   (`get_network_requests` with `onlyFailed`).

Statuses:
- **PASS**: every step ran and every expected result was observed.
- **FAIL**: a step ran but an expected result was not observed. Record expected
  versus actual.
- **BLOCKED**: a step could not be done (element missing, page error,
  precondition not met). Say which step and why.
- **SKIPPED**: not run (filtered out, or depends on a blocked case).

Rules:
- Follow the steps as written. Don't take a different path to make a case pass.
  If a step is ambiguous, pick the most literal reading and note it.
- You may retry a step once if it looks flaky (timing, animation). Say so in the
  report.
- Before an action that can't be undone and that the test does not explicitly
  call for (payments, sending messages or email, deleting data), stop and ask.
- Don't echo passwords or tokens. If a step types a password, report it as
  `[password]`.
- Continue with the next case after a FAIL or BLOCKED, unless later cases
  depend on it.

## 3. Report

Write `test-results/<run>/report.md`:

```markdown
# UI test report: <suite name>
Run: <date time> · Environment: <base URL> · Browser: <from bridge_status>

| Case | Title | Status | Notes |
| --- | --- | --- | --- |
| TC-01 | ... | PASS | |
| TC-02 | ... | FAIL | Total shows $0.00, expected > $0 |

## TC-02 <title>: FAIL
- Failed at: step 3, "Total is not $0.00"
- Expected: ...
- Actual: ...
- Evidence: TC-02-fail-step3.jpg
- Console errors: ...
- Failed requests: POST /api/cart 500

## Problems seen outside the expected results
...
```

Then give the user the summary table, the count by status, and the report path.
If cases failed, give a short suspected cause for each, with the evidence.
