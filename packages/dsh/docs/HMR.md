# Hot reload

Two independent mechanisms cover the two halves of this bundle. Neither needs a
process restart, and neither makes a page refresh unnecessary for the other half.

## Scenario A — Host code (`index.js`, `lib/*.js`)

The base bundle declares:

```yaml
- id: hmr
  name: '@deepseek-ai/dsh-hmr'
  disabled: !!js "!ctx.get('profileContext')"
  config:
    root: []        # configuration watches only
```

`disabled` resolves to enabled whenever a launcher supplies `profileContext`,
which the desktop profile does. With `root: []`, only explicit configuration
watches are active, so editing a source file alone reloads nothing.

### Turn on source watching

Add this to the profile patch layer — `.dsh/profiles/<profile>/cordis.patch.yml`:

```yaml
- id: hmr
  config:
    root: ["."]
```

`config` replaces the whole row config, not a deep merge, so restate every field
the row needs. Then:

- Editing `index.js` or any file under `lib/` restarts the plugin row, which
  re-runs `apply` and re-registers tools and the prompt section.
- Disposers matter here: `apply` returns one that releases every registration,
  so a reload leaves no duplicate `team_plan`.

### When a restart is still required

| Change | Effect |
|---|---|
| `index.js` / `lib/*.js` content | reloads with `root: ["."]` |
| `cordis.patch.yml` config values | reloads (configuration watch, already on) |
| `package.json` dependencies | restart (`ResolutionRestartRequired`) |
| the bundle's install directory moves | restart (`package-moved`) |
| DSH version upgrade | restart |

`awaitWriteFinish` defaults to true, so an edit is applied after the file has
been stable for about two seconds. That delay is expected, not a failure.

### Linked versus copied installs

A bundle installed from a local directory is linked, not copied, so source edits
land in the watched tree. A copied install (a published tarball) has no editable
source in the profile; rebuild and reinstall instead.

## Scenario B — Client code (`client.js`)

`dsh-client-hmr` watches each package's entry artifact and reloads it in the page
without a browser refresh, then re-runs the plugin bundle and remounts it.

This file is hand-written in the `window.__ModuleLoader__.load({...})` format, so
no build watcher is needed: saving `client.js` changes the artifact and the
client HMR picks it up.

### What survives a client reload

| Survives | Lost |
|---|---|
| Session data, workspace list, connection | React component state |
| The projection the tab reads | Local `useState`, scroll offsets, open menus |

The tab therefore derives everything from the Host projection on each render and
holds no state of its own. After a reload it rebuilds the same view.

### Verifying a client reload

1. Save `client.js`.
2. The page reloads the plugin; the Team tab shows the new render.
3. A failed reload appears in the plugin list with a retry action and does not
   break the rest of the page.

## What must not be promised

- A Host reload does not re-render the tab's React tree.
- A Client reload does not reload Host code.
- Neither mechanism reloads dependencies or the DSH runtime.
