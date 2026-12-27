# Spec: how the app looks and works now

The web app is where a feature is designed. These files say what it does today, so an agent can build the same thing on
the Mac, iPhone and Android without guessing. They describe the present only: history is in git, plans in `PLAN.md`.

| Where | What it holds |
|---|---|
| `ui/` | Anything you see: a page, or a part shared by pages, such as the sidebar. What's on it, in what order, its exact words, what a tap does. |
| `features/` | Anything that works across pages: its rules, how it goes from page to page, and every place it appears. |
| `ported/` | For each native app, the version of each spec it last matched. Written by a command, never by hand. |
| `tokens.json`, `ui-visibility.json`, `vectors/`, `feeds-vectors.json` | Rules with one right answer, run as tests on every platform. Put a rule here rather than in words when it fits. |

Being tried on Feeds and the sidebar first. Everything else is still in `PARITY.md`.

## Writing one

- **Once only.** Used on one page: that page's file. Needed by a second: a feature file, which both link to.
- **Only what the code doesn't make obvious.** API types and tests are the truth for the server and MCP; name them, don't
  copy them.
- **Phone and desktop.** iPhone and Android copy the web's phone layout; the Mac and tablets copy its desktop layout.
- **Deliberate choices** are what a port would otherwise "fix". Give the reason.
- **Platform differences** lists every one that's allowed. Anything not listed must match the web.
- **Rewrite, don't append.** No dates, no "since". The check limits a file's length.

The header lists what the check needs:

```
---
status: draft        draft while the design may still change; final once the owner says so
code:                web and server files it describes
  - src/ui/Example.tsx
features:            in ui/: the features on this screen (in features/: "appears", the screens it's on)
  - features/example
screens:             its ids in scripts/screenshots/screens.json
  - example
---
```

## Changing the web app

A pull request that changes a file under `code:` updates that spec too. CI checks it. If nothing a person sees or relies on
changed, say so in a commit message: `Spec-Unchanged: ui/example - ` and why.

**If the owner asked for the change but hasn't said it's final, set the spec back to `draft` in the same pull
request.** What's `final` is what the native apps build next.

CI can tell that a spec was updated, not that it's right, so the review compares the two. It doesn't watch `styles.css`, which
everything shares: a change to a size, a colour or an order made there needs its spec updated all the same.

## Porting

1. `node scripts/ci/specs.mjs pending android` (or `mac`, `iphone`) prints every final spec that app doesn't match yet, and
   what changed in it. That's the work; no list of pull requests is needed.
2. Build it. Follow the `features:` and `appears:` links, so no place is missed.
3. Compare screenshots of both apps with the spec, line by line.
4. `node scripts/ci/specs.mjs ported android ui/example` records it, in the same pull request. Only once all of the spec
   matches: otherwise leave it pending and say what's left. This file is always part of a port, even when the task says to
   touch only `android/**` or `apple/**`. In a merge clash, take main's and run the command again.

If a change starts on a native app, list it under Platform differences in that pull request. The rest of the spec changes only
when the web does.
