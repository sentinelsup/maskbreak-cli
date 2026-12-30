# maskbreak

Set up [Maskbreak](https://maskbreak.com) in your app from the terminal.

```bash
npx --package=https://maskbreak.com/downloads/maskbreak-0.4.18.tgz maskbreak init
```

Run it in your app's folder. Like every `npx` command, only use it in a project you trust,
because a project's own npm settings can change what npm runs. It:

1. **Finds your API key**: `MASKBREAK_API_KEY`, else `.env.local` or `.env`, else it
   asks (the key is not shown while you paste it). In a script, pipe the key in with
   `--key-stdin`. Never type it into the command: your terminal history and npm's logs
   would keep it. If these sources disagree, `init` stops before sending a request
   or writing files. Choose the project to use and remove or update the conflicting
   key. Setup verifies that key with Maskbreak before it writes anything.
2. **Writes the server check**: one function, `checkVisit()`, in `lib/maskbreak.ts`
   (Next.js, `src/lib/` when you use `src/`) or `maskbreak.js` / `maskbreak.ts`
   (Express and other Node apps; CommonJS or ESM to match your `package.json`). It
   starts in **watch mode**: every check is sent and logged, and your signup, login
   or checkout always continues. Omit `--force` to keep an existing helper.
   To replace it, pass `--force` once without a value. Setup rejects valued or
   repeated flags before it checks your key or writes files.
3. **Saves the key** in `.env.local` (Next.js) or `.env`, readable by you only, when
   you gave it with the prompt or `--key-stdin`. In a Git repository, setup stops
   before writing anything if Git tracks the file or cannot check the index. It
   adds an ignore rule if needed and saves the key only after Git confirms the
   file is ignored. If Git is unavailable, set `MASKBREAK_API_KEY` in your server
   environment and run `init` without `--key-stdin`.
4. **Sends one test check** with a fixed test token (a pretend VPN visitor; fixed test
   tokens are free) and prints the answer.
5. **Prints what is left**: the script tag with your account's site ID, and the two
   lines to add to the route that handles your form.

Use `--flow`, `--origin` and `--project` at most once each. The CLI and
generated server check refuse HTTP redirects. If you have an older helper,
review its changes before replacing it with `init --force`.

Use regular files for the package manifest, helper, environment and Git ignore
settings. Setup rejects symbolic links and hard-linked files in those locations.

Submit the form once in watch mode, then use the verification command from
setup. For example, replace the sample website with your own public origin:

```bash
npx --package=https://maskbreak.com/downloads/maskbreak-0.4.18.tgz maskbreak status --flow=checkout --origin=https://shop.example.com
```

Choose `signup`, `login` or `checkout`. Use the public HTTPS origin on port 443.
The command accepts an explicit `:443` and removes it. Omit credentials, paths,
query strings and fragments. A project key always checks its own project.
With a workspace key, add `--project=42` to both `init` and `status` for project 42.
Pass `--origin` to `init` to include your website in the printed command. A filtered check
without a project uses the default site. Verification looks for both results
in the latest matching live check within
seven days. An unfiltered workspace status can describe an older visit or a
different project.

## Preview and apply form integration

For a Next.js client form or a native Express form, run the packaged installer
from the project root. Preview works offline after npm has downloaded the package.
The installer reads local source and prints the additions. It never uploads your code.

```bash
npx --package=https://maskbreak.com/downloads/maskbreak-0.4.18.tgz maskbreak connect --flow=signup
```

Choose `signup`, `login` or `checkout`. Without a site ID you can preview only.
To install, save the exact HTTPS hostname of your form in
[Projects & sites](https://maskbreak.com/settings?open=projects#api-keys).
Repeat the preview with `--site=YOUR_PUBLIC_SITE_ID` using the public `data-site`
value from that project's script tag. This prints the plan ID. Set
`MASKBREAK_API_KEY` on the server and keep `MASKBREAK_MODE` set to `watch`
while testing. Review the proposed lines and rerun the same command with
`--apply=PLAN_ID`. An edit to any target invalidates the plan. To undo, run
the same package with `maskbreak connect --undo=PLAN_ID`. Keep the local receipt
until you finish testing. It contains hashes and offsets, without source or keys.
Undo refuses to replace files edited after setup.

Check the first live signup in the Visit log. Look for a Mask ID and verified device and network readings. A registered native signup form with `data-maskbreak-wait` waits up to one second for pending readings. Remove the attribute if JavaScript manages submission. Blocked or missing checks can still leave an incomplete visit.

- **Next.js** supports one client form whose async `onSubmit` handler posts
  a JSON object with `fetch` to an App Router `POST` function or a Pages Router API handler. The API handler
  must assign its request body once. Specify `--page=src/components/Join.tsx`
  and `--route=/api/join` when paths differ. The app must reserve the
  `_maskbreak` field for visitor evidence.
- **Express** supports a standard HTML form with a URL-encoded POST and
  an existing `express.urlencoded` parser on the app or the route. Use
  `--page=public/join.html --server=server.js --route=/join` as needed.
  For TypeScript with `rootDir` set to `src`, the helper goes in
  `src/maskbreak.ts`. Choose a server inside that directory, for example
  `--server=src/server.ts`. Connect calculates the import from that file.
  Keep the form fields `monocle`, `sentinel_fp`, `sentinel_tz` and
  `sentinel_probe` available for the browser script.

Run the app, submit your form once, and check [Setup](https://maskbreak.com/dashboard#integration).
Review any existing content security policy, consent requirements, form validation
and other middleware before deploying. For custom routes, use the manual guide below.

### Review changes on GitHub

For Next.js or Express, add `--github` to the preview command. Start from a clean
clone on a branch that matches `origin`. Fetch the latest changes first. Keep the
same flags when you add `--apply=PLAN_ID`. The installer checks your local branch
and edits only your local copy. No GitHub access token is required for this step.

The installer prints commands for a new branch and lists the exact files to stage.
Run them one at a time in your app folder. Read the staged diff, test the form and
check the destination and commit list. Only run the push and `gh pr create --draft`
commands when you're ready to publish. Leave the undo receipt and environment files
out of the commit. If your plan doesn't support draft pull requests, keep the
staged diff locally. A patch can contain surrounding source lines. Review it
before sharing.

### Report an app action (optional)

Reporting is off by default. In the server environment, enable
`MASKBREAK_REPORT_OUTCOMES=1` with a full-scope live key. The generated helper
registers a separate attempt for each check. In your existing handler, call
the reporter once after the corresponding action succeeds. For Express use
`res.locals.maskbreakReportOutcome`. For Next.js use `mbVisit.reportOutcome`.

```js
// Choose the reporter for your framework.
const report = mbVisit.reportOutcome; // Next.js
// const report = res.locals.maskbreakReportOutcome; // Express

// Use the result of your own application action.
if (result.created || result.signedIn || result.orderAccepted) {
  await report('allowed');
} else if (result.verificationStarted) {
  await report('challenged');
} else if (result.refused) {
  await report('blocked');
}
```

Adapt the conditions to your application. Leave errors, abandoned forms and
unknown results unreported. Never derive the action from a recommendation or
an HTTP status. In watch mode a recommended block may still be allowed.
A failed registration leaves the visitor check in place. A failed report
returns `false` and does not change the app response. Only retry the same
outcome on that attempt. Each optional request has a 1.5 second timeout.

Submit your selected form once, then check **Setup** for the reported action.
In **Impact**, review the visit and label it only if you know the result.
A savings estimate requires both a reported block and confirmed abuse on
the same complete visit.

## What you add by hand

Put the script on your form page. Replace `YOUR_SITE_ID` with the public
`data-site` value from the project for that exact HTTPS hostname.

```html
<script async src="https://maskbreak.com/assets/sentinel.js" data-site="YOUR_SITE_ID"></script>
<form class="monocle-enriched" method="POST" action="/signup" data-maskbreak-wait> … </form>
```

And the call in your route, before your existing code (Express):

```javascript
const { checkVisit } = require('./maskbreak');

app.use(express.urlencoded({ extended: false, limit: '64kb' }));
app.post('/signup', async (req, res, next) => {
  const { hold } = await checkVisit(req.body, { email: req.body.email, event: 'signup' });
  if (hold) return res.status(hold[0]).json({ error: hold[1] });
  next();
}, yourExistingSignupHandler);
```

A form your JavaScript submits (React, Next.js, Vue) sends
`await window.Sentinel.collect()` with its data instead; `checkVisit()` reads both
shapes.

## Watch, then enforce

`checkVisit()` logs one `[maskbreak]` line per check (never the key or the browser
tokens) and returns `{ hold: null }` in watch mode. Compare those lines with Events in
the dashboard for a few days, then set `MASKBREAK_MODE=enforce`: a block is answered
403, and a review, a check without its browser part or a check that cannot run is
held with 409 or 503 for your own verification step.

In enforce mode, set `MASKBREAK_QUOTA_VERIFY_ACTIONS=checkout,account_recovery` to hold those actions for verification when the monthly allowance is exhausted. Pass the server-owned action name as the third argument, for example `checkVisit(fields, {}, "checkout")`. The default name is the event in the server-provided second argument. Unlisted actions continue unchecked.

## Options

| Option | |
| --- | --- |
| `--key-stdin` | Read the key from standard input. |
| `--dir=PATH` | The app's folder (default: the current one). |
| `--force` | Replace a helper file that already exists. |

Python and PHP apps: the command checks the key and prints the script tag, then
points you to the SDKs (`pip install maskbreak`, `composer require sentinelsup/sdk`).

The CLI requires Node.js 18 or newer. The download includes `parse5` and `entities`
for HTML and `@babel/parser` for JavaScript and TypeScript, so npm installs nothing else.

See the [full integration guide](https://maskbreak.com/integrate.md).

MIT licence.
