# Plugin auto-update

Admins turn this on in **Integrations → Plugin updates**. On the chosen interval (or **Update now**) the manager visits every online computer:

1. `plugins.check`: the OSB plugin asks its OpenCode (`POST /api/plugin/check`) which package plugins are outdated. Branch specs (`github:owner/repo#main`) and npm ranges are reported; pinned tags never are.
2. `plugins.update`:
   - `targets`: the outdated plugins, updated through OpenCode's own `POST /api/plugin/update`. Only targets OpenCode itself reports as outdated are accepted.
   - The OSB plugin itself, when it follows a branch (`github:dtvnpoc/osbplugin#main`, what setup 0.2.128+ writes), is one of those targets like any other plugin.
   - `tag`: for an OSB plugin pinned to a release tag (older setups), the newest `vX.Y.Z` tag of `dtvnpoc/osbplugin` (from the GitHub tag list; `OSB_PLUGIN_TAGS_URL` overrides it). The plugin rewrites its own entry in the global `opencode.json(c)`, keeping comments and options.

OpenCode reloads changed plugins and watches its config, so no restart is needed (the new version loads within a couple of seconds).

Computers need OSB plugin 0.2.124 or newer. Older ones are listed as "Needs OSB plugin 0.2.124+"; update those once by hand (`npx @thedtvn/osb-setup`).

API (admin only):

| Method | Path | Body / result |
| --- | --- | --- |
| GET | `/api/plugin-updates` | `{config, last_run, report, min_plugin}` |
| PUT | `/api/plugin-updates` | `{enabled, every_hours (1–168), osb, others}` |
| POST | `/api/plugin-updates/run` | runs now; returns the same shape |
