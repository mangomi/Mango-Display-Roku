# Mango Display screensaver (Roku)

The same display the channel shows, running as the Roku screensaver: it
comes up by itself whenever the Roku has been idle, over the home screen
or any app, and again after a power cut.

**Status (2026-11-30): built and packaged, never run on a device.** See
"Not yet verified" below before promising anything to users.

## It is the channel's code

This folder is not a second code base. It holds only what Roku requires
a screensaver to have different, plus the script that builds it:

| File | What it is |
|---|---|
| `manifest` | `screensaver_title` instead of `title`, and its own version numbers |
| `source/main.brs` | `RunScreenSaver()` instead of the channel's `Main()` - no logic |
| `package.sh` | builds the channel, swaps in the two files above, removes video, checks Roku's rules |

Everything on screen comes from `../components`, `../source`,
`../images` and `../fonts`, exactly as packaged for the channel. A change
there is in the next screensaver build with no work here.

`components/MainScene.brs` knows which of the two it is running as from
the manifest (`m.screensaver`, set in `init()`). That flag is the only
place the shared code branches, and it does three things:

- **No pairing.** The screensaver reads the display code the channel
  saved (`roRegistrySection "mangodisplay"`, key `displayCode`) and never
  writes one. Roku shares the registry between apps packaged with the
  same developer ID, so both packages MUST be signed with the same key.
  No code saved yet: it says to open the Mango Display app.
- **No video.** The keep-alive player does not exist in this package, so
  night mode is the black backdrop instead of the black video.
- **No registration.** `PairingTask.readOnly` looks the display up and
  never calls `saveMirror`.

## Build

```bash
screensaver/package.sh          # test environment
screensaver/package.sh prod     # production
```

Output: `screensaver/MangoDisplayScreensaver.zip` (git-ignored). The
build runs in a temporary copy; the working tree, `source/env.brs` and
`MangoDisplayRoku.zip` are not touched.

The script refuses to produce a package when:

- `components/MainScene.xml` does not hold exactly one `<Video>` node,
  the single-line `idleKeepAlive` (the one thing it removes);
- any Video, Audio, SoundEffect, ComponentLibrary or ChannelStore node,
  or roVideoPlayer / roAudioPlayer / roChannelStore / roInput object, is
  left anywhere in the package;
- `Main()` or `RunUserInterface()` is defined, or `RunScreenSaver()` is
  not defined exactly once;
- the manifest has a `title` or a splash screen, or no
  `screensaver_title`;
- `ui_resolutions` or `rsg_version` differ from the channel's manifest;
- the package is over Roku's 4 MB limit.

So a channel change a screensaver may not carry fails here, by name,
instead of at Roku certification.

## Roku's rules for screensavers

From https://developer.roku.com/dev/docs/screensavers (read 2026-11-30):

- Standalone only: a channel may not include a screensaver, so this is a
  separate store listing with its own certification.
- Any remote press ends the screensaver. No interactive functionality.
- No video or audio playback, no ads, no in-app purchases, no deep
  links, no component libraries.
- `RunScreenSaver()` is the entry point; `Main()` and
  `RunUserInterface()` are prohibited.
- The manifest uses `screensaver_title` and must NOT have `title`
  (Static Analysis otherwise reports requirement 4.5).
- It does not appear on the Home screen. The user selects it under
  Settings > Theme > Screensavers.

## Deploys

Nothing in this folder is part of the render service. The Jenkins
service jobs build only on pushes that touch `render-service/`, `fonts/`
or `buildspec.yml` (OPS_RUNBOOK_DETAIL.md section 7.2), so a change here
- or to the channel's `components/` - starts no build and restarts no
fleet. The screensaver talks to the same control endpoint as the
channel and needs no service change.

## Not yet verified (needs a real Roku)

1. The scene starts under `RunScreenSaver()` and reads the channel's
   display code (dev-sideloaded apps share the device's dev registry;
   the store packages share it only when signed with the same key).
2. It keeps running all day, and how Roku TVs' auto power-off behaves.
3. Memory: whether a screensaver gets less than a channel for the page
   images and sprite sheets.
4. `roAppInfo.GetValue("screensaver_title")` returns the manifest value
   in the screensaver and an empty string in the channel.
5. Roku's Static Analysis and certification accept the package.

A sideloaded build takes the device's single dev slot (it replaces a
sideloaded channel build, not the store-installed channel).
