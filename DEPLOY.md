# Put LFB online (free, all in your browser)

Works from a phone or computer. You don't install anything.

1. Go to **https://render.com** and tap **Sign up with GitHub**. Allow Render to see your repositories.
2. Tap **New +** → **Blueprint**. (On a phone, turn it sideways or use your browser's "Desktop site" option
   if the button is hard to find.)
3. Pick the **lfb** repository. Render reads the `render.yaml` file and fills in the settings for you.
4. It asks for **`LFB_ADMIN_PASSWORD`**: type a password with **10 or more characters** and remember it.
5. Tap **Apply** (or **Deploy Blueprint**). Wait about 2 minutes until it says **Live**.
6. Open the link at the top of the service page, e.g. `https://lfb-abcd.onrender.com`.
7. Sign in with username **`admin`** and your password.

## Good to know

- **Cost:** the free plan is used. If Render asks for a credit card, that's a verification check; if you
  don't want to add one, stop and use a different host. Never pick a paid plan unless you mean to.
- **Sleeping:** after ~15 minutes with no visitors it sleeps; the next visit takes about a minute.
- **Resets:** the free plan's storage is temporary, so bookmarks, history and admin-dashboard settings
  reset when it restarts. Your password keeps working (it's stored in Render).
- **Allowed sites:** by default only a few sites are allowed (Wikipedia, DuckDuckGo, example.com, …).
  To allow any public website permanently: in Render open the service → **Environment** → **Add
  Environment Variable** → key `LFB_DESTINATION_MODE`, value `open` → **Save**. Or change it in the app
  under ⚙ Settings → Admin dashboard (resets on restart).
- **Change password:** Render → service → **Environment** → edit `LFB_ADMIN_PASSWORD` → Save. (The in-app
  "Change password" also works but resets when the free server restarts.)
- **Rules:** check Render's acceptable-use policy (render.com/acceptable-use). Hosts can remove services
  they consider to break their rules.

## Something wrong?

| What you see | Fix |
|---|---|
| "Misdirected request" | The site was opened through an address other than its `.onrender.com` link. Use that link. |
| "Incorrect username or password" | Username is `admin` (lowercase). Re-check the password in Render → Environment. |
| Very slow first load | It was asleep. Wait a minute and refresh. |
| "Destination blocked" | That site isn't on the allowlist; see "Allowed sites" above. |
| Deploy failed | Open the service's **Logs** tab in Render and copy the red lines into the chat. |

## Linux desktop in a browser tab (optional)

The same blueprint also creates **lfb-desktop**: a small Linux desktop (terminal, file manager, Firefox) that
you use in a browser tab. Nothing is installed on your computer.

1. Deploy the blueprint as above. Render also asks for **`DESKTOP_PASSWORD`** (10 or more characters).
   Already deployed LFB? Render picks up the new service on its own; if it asks, open **Blueprints** → your
   blueprint → **Sync**, then enter the password.
2. Wait for **lfb-desktop** to say **Live** (the first build takes a few minutes), then open its link.
3. Sign in with username **`admin`** and your desktop password.
4. **Right-click** the desktop for the menu: Terminal emulator, Web browser, Applications.

Free plan limits: **512 MB of memory** (Firefox with one or two light tabs fits; heavy sites can crash it),
it **sleeps after ~15 minutes** without visitors, and **everything resets** when it restarts.
