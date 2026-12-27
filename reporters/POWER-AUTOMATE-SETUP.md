# Send the test report to Teams with Power Automate

After every run, the dashboard reporter can send the **summary + the HTML report file** to a Power Automate flow.
The flow then saves the file and posts to a Teams channel.

Nothing is sent unless `POWER_AUTOMATE_URL` is set. If sending fails, your tests are not affected.

## Part 1: build the flow (once, in Power Automate)

1. Go to **make.powerautomate.com** → **Create** → **Instant cloud flow** → choose **When an HTTP request is received** (name it e.g. "PAKYARD test report").
2. In the trigger, click **Use sample payload to generate schema** and paste:

```json
{
  "title": "PAKYARD Smoke test",
  "status": "PASSED",
  "statusEmoji": "✅",
  "startedAt": "18 Dec 2026, 09:53",
  "runTime": "2m 36s",
  "site": "https://dev.pakyard.drinkpak.com",
  "total": 36,
  "passed": 36,
  "passedAfterRetry": 0,
  "failed": 0,
  "skipped": 0,
  "passRate": 100,
  "summaryText": "line 1<br>line 2",
  "failures": [ { "test": "name", "failedAt": "Seal", "whatWentWrong": "text" } ],
  "fileName": "PAKYARD-smoke-test-report_2026-12-18_09-53.html",
  "fileContentBase64": "PGh0bWw+"
}
```

3. **Add an action → SharePoint or OneDrive for Business → Create file**
   - Folder: a shared folder your team can open (e.g. `Test Reports`)
   - File name: `fileName` (from the trigger)
   - File content: `base64ToBinary(triggerBody()?['fileContentBase64'])`   (type this in the *Expression* tab)
4. **Add an action → SharePoint/OneDrive → Create sharing link for a file or folder** (link type: *View*, scope: your organisation) so everyone in the channel can open it.
5. **Add an action → Microsoft Teams → Post message in a chat or channel**
   - Post as: Flow bot, Post in: Channel, pick your Team and Channel
   - Message (use the editor's *Insert dynamic content*):
     `statusEmoji title: status` · `passed of total passed (passRate%)` · `failed failed` · `runTime` ·
     `summaryText` · and a link: **Open HTML report** → the sharing link from step 4.
6. **Save**. Go back to the trigger and copy the **HTTP POST URL**. It is a secret: anyone with it can post to your flow.

> Want the file as an email attachment too? Add **Office 365 Outlook → Send an email (V2)** and attach
> name = `fileName`, content = `base64ToBinary(triggerBody()?['fileContentBase64'])`.

## Part 2: connect the tests to the flow (once, on your computer)

Add this line to the `.env` file in the `pakyard-e2e` folder (never share or commit that file):

```
POWER_AUTOMATE_URL=paste-the-HTTP-POST-URL-here
```

Optional, to post only when something fails:

```
POWER_AUTOMATE_SEND=failures
```

## Part 3: use it

Run the tests as usual, for example `npm run test:smoke`. At the end you will see either
`📨 Sent the report to Power Automate (HTTP 202).` or a ⚠️ line explaining why not.

## Troubleshooting

| You see | Meaning |
|---|---|
| Nothing about Power Automate | `POWER_AUTOMATE_URL` is not set (or has an empty value) |
| `HTTP 401/403` | The URL was copied incompletely, or the flow is turned off |
| `HTTP 400` | The trigger's sample payload (step 2) doesn't match; paste it again |
| `HTTP 413` | The report is too big (many embedded screenshots) |
| Flow runs but no Teams message | Check the flow's **Run history** in Power Automate for the failing step |
