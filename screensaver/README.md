# Mango Display screensaver (Roku)

The same display the channel shows, running as the Roku screensaver: it
comes up by itself whenever the Roku has been idle, over the home screen
or any app, and again after a power cut.

**Status (2026-11-30): previewed on one Roku (Express 3960, OS 16.0.4,
sideloaded, test and production builds).** It showed the display the
channel is paired to, pages rotating, with no setup of its own, and ran
22 hours as that Roku's selected screensaver. Not submitted to Roku. See
"Not yet verified" below before promising anything to users.

## It is the channel's code

This folder is not a second code base. It holds only what Roku requires
a screensaver to have different, plus the script that builds it:

| File | What it is |
|---|---|
| `manifest` | `screensaver_title` instead of `title`; no version (the build copies the channel's) |
| `source/main.brs` | `RunScreenSaver()` instead of the channel's `Main()` - no logic |
| `package.sh` | builds the channel, swaps in the two files above, removes video and the remote-key handler, checks Roku's rules |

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
  No code saved yet: it says to open the Mango Display app. With a code
  it shows only "Starting your Mango Display screensaver..." (the
  channel says "Loading your display...", so the two can be told
  apart); the hint to open the app appears after 30 s, not before.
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

**Version.** The package carries the channel's version (`../manifest`),
copied at build time: screensaver 1.0 build 6 is channel 1.0 build 6's
code. To release a screensaver change, bump the channel's
`build_version` as for a channel release - the Roku dashboard wants each
upload higher than the last. Store listing name: "Mango Display
Screensaver" - also what a Roku shows in its screensaver list for the
store install (checked 2026-12-06); a sideloaded copy is listed as
"(dev)".

**Icons.** The screensaver has its own, in `screensaver/images/`: the
channel's logo on a WHITE background, so the two tiles can be told apart
(Dave, 2026-12-09). The build puts them over the channel's dark icons;
`icon_fhd.png` (540x405) is also the store poster. They are generated
from `images/logo.png` and laid out like the channel's icons:

```bash
python3 -I screensaver/make_icons.py . screensaver/images
```

The script refuses to produce a package when:

- `components/MainScene.xml` does not hold exactly one `<Video>` node,
  the single-line `idleKeepAlive` (the one thing it removes);
- any Video, Audio, SoundEffect, ComponentLibrary or ChannelStore node,
  or roVideoPlayer / roAudioPlayer / roChannelStore / roInput object, is
  left anywhere in the package;
- `Main()` or `RunUserInterface()` is defined, or `RunScreenSaver()` is
  not defined exactly once;
- `onKeyEvent()` is left anywhere (Roku's Static Analysis fails a
  screensaver that has one; the build renames the channel's single
  handler out of the way, since any key ends a screensaver anyway);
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

## Verified on a device (2026-11-30, sideloaded, Preview from Settings)

- Installs and compiles clean; the scene starts under `RunScreenSaver()`.
- `roAppInfo.GetValue("screensaver_title")` is set in the screensaver, so
  `m.screensaver` is true (the channel side - empty - is unchanged code
  but has not been re-run on a device since this change).
- It read the display code the store-installed channel uses (device
  keyed with the channel's developer ID) and registered nothing: against
  the test API, which does not know that code, it only polled.
- Production build: first page within about 7 s of starting, both pages
  rotating, slideshow running, `mem: normal` throughout a 13-minute run.

## How to test

Sideload like the channel. `launch/dev` does not start a screensaver;
use the remote: Settings > Theme > Screensavers > the "(dev)" entry >
Preview. The screensaver's console is port 8087 (8085 shows only the
compile). `:8060/query/screensavers` lists it and `query/active-app`
shows `<screensaver id="dev">` while it runs; dev screenshots
(`plugin_inspect`) work while it runs.

## Not yet verified

1. Started by the idle timer over another app (over the Home screen
   it does: selected as the Roku's screensaver, 1-minute wait, it came
   up by itself and loaded the display - Dave, 2026-11-30).
2. How Roku TVs' auto power-off behaves. (On the Express it ran 22 h
   in one session, 2026-11-30 to 12-01: one launch, a poll about every
   49 s with no gap over 2 minutes, `mem=normal` on every poll - from
   the production service log.)
3. Memory over hours on displays heavier than the one tested (2 pages,
   720p).
4. The store packages (channel + screensaver signed with the same key)
   share the code the way the sideloaded build and the store channel do.
5. The name in Roku's screensaver list: the sideloaded build is listed
   with a blank name ("(dev)").
6. Roku's Static Analysis and certification accept the package.

A sideloaded build takes the device's single dev slot (it replaces a
sideloaded channel build, not the store-installed channel).
