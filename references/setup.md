# Setup tutorial: what to tell the user

`scripts/safari setup` says which steps are left. Walk the user through them one at a time, in
their language, and wait for their reply before running `setup` again. Replace `<APP>` with the
`caller` that `setup` printed (Terminal, iTerm2, Code, Ghostty...). macOS grants these permissions
to that app, not to Claude.

Every step below is a few clicks in Safari or System Settings. Nothing gets installed.

---

## Step 1: allow `<APP>` to control Safari (Automation)

Usually a dialog appears the first time:

> "<APP>" wants access to control "Safari". Allowing control will provide access to documents and
> data in "Safari", and to perform actions within that app.

Click **Allow** (or **OK**).

If they clicked "Don't Allow" earlier, or no dialog shows up:

1. Open **System Settings → Privacy & Security → Automation** (or run `setup --open automation`).
2. Find **<APP>** in the list and expand it.
3. Turn on the **Safari** switch.

Still nothing? Run `tccutil reset AppleEvents` in a terminal and try again to get the dialog back.
That resets the Automation answers for every app, so they will be asked again elsewhere too.

## Step 2: show the Develop menu, then allow JavaScript from Apple Events

This is the important one. Without it Safari refuses every `do JavaScript` call.

1. Open Safari and press **⌘ ,** (Safari menu → **Settings…**). `setup --open safari` brings Safari
   forward.
2. Go to the **Advanced** tab (the gear icon on the far right).
3. Tick **"Show features for web developers"** at the bottom. In older Safari it is called **"Show
   Develop menu in menu bar"**. A **Develop** menu now appears in the menu bar.
4. Close the Settings window.
5. Open the **Develop** menu and click **"Allow JavaScript from Apple Events"** so it shows a
   checkmark.
   - Safari may ask for your Mac password or Touch ID. That's expected.
   - In Safari 17 and later, the same switch may be in **Develop → Developer Settings…**. Turn it on
     there if it isn't in the menu.
6. Make sure the front Safari tab is a normal web page (any `https://` site), then reply "done".

What it means: while this is on, any app you have granted Automation for Safari can read and run
code in every tab where you're signed in (mail, banking...). Turn it off from the same Develop menu
item when you're finished, unless you use it often.

## Step 3: Screen Recording (only for screenshots)

1. Open **System Settings → Privacy & Security → Screen & System Audio Recording** (or
   `setup --open screen`).
2. Turn on **<APP>**. If it isn't listed, click **+** and add it from /Applications.
3. macOS will say the app must quit and reopen. Do that, then start the agent session again so the
   new permission applies.

If `setup` still reports `todo (or no Safari window on this Space)`, the permission may already be
fine, but there's no Safari window on the current desktop to test with. Open one and run `setup`
again.

## Step 4: Accessibility (optional, rarely needed)

Only needed for OS-level clicks or keystrokes, on sites that ignore synthetic clicks. Skip it
otherwise.

**System Settings → Privacy & Security → Accessibility** → turn on **<APP>** (or
`setup --open accessibility`).

---

## Setup errors and fixes

| Error / status | Meaning | Fix |
|---|---|---|
| "You must enable 'Allow JavaScript from Apple Events'" | Step 2 not done | Develop → Allow JavaScript from Apple Events |
| `-1743` / "Not authorized to send Apple events" | Step 1 denied | Automation pane → turn on Safari for `<APP>`; `tccutil reset AppleEvents` |
| Worked yesterday, fails today in a different terminal or IDE | Permissions belong to each app | Repeat steps 1 and 3 for the new app |
| Hangs or no dialog, over SSH, cron or launchd | No GUI session to show the prompt | Run it from a terminal in the logged-in desktop session |
| "could not create image from window" | Window on another Space or minimized, or no Screen Recording | `open <url> --new-window`, or `--bring`; do step 3 |
| `setup` says step 2 is `unknown` | Front tab isn't a web page (Start Page, Settings, PDF) | Open any https page and run `setup` again |
