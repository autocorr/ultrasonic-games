<!-- SPDX-License-Identifier: GPL-3.0-or-later -->
# Ultrasonic Games

Small versus games for phones in the same room. The phones talk to each other by near-ultrasonic sound:
no server, network, Bluetooth or hotspot, so it also works in airplane mode. The site is plain static
files with no dependencies and no build step.

**State:** early. Three games, *Quads*, *Trios* and *Updraft*, can be played alone or against the computer. Playing together waits for
the sound link, which is being tested on real phones with the diagnostics page.

- [Architecture](docs/architecture.md): the contract and formats
- [Implementation plan](docs/implementation-plan.md): milestones, field results and worklog

## Develop

Needs Node 22 or later. There is nothing to install.

```sh
npm test                 # run all tests
npm run smoke            # run the real pages in headless Firefox, silently (about a minute)
npm run serve            # http://localhost:8080/  (add -- --port N to change)
npm run precache         # regenerate site/precache.js
npm run decode -- CODE   # read a diagnostics report code
node tools/sim-link.mjs  # frame loss of the modem in simulated rooms
```

The smoke test needs Firefox. It feeds each page its own output as a simulated microphone, so it checks the
code but says nothing about real speakers and microphones. `-- --shots DIR` saves screenshots, `--dark` in
the dark theme. After changing `site/icon.svg`, change and run `node tools/build-icons.mjs` to match.

Run `npm run precache` after changing anything in `site/`. The tests and the deploy fail if the list is
stale.

The service worker serves the cached copy first. While developing, a change appears only after the list
is regenerated and every tab of the site has been closed, or after you clear the site's data.

## On a phone

Browsers allow the microphone and offline caching only over **HTTPS** (`localhost` is the exception).
A phone therefore cannot use the local server by its network address; use the deployed site.

Open it once while online and wait for **Ready offline**. After that it works in airplane mode. An update
takes effect the next time the site is opened with no other tab of it left open.

## Deploy

Pushing to `main` runs the tests and publishes `site/` to GitHub Pages. Once, in the repository settings,
set Pages > Source to **GitHub Actions**.

## License

Copyright is held by the contributors. Licensed under the GNU General Public License, version 3 or later
(`GPL-3.0-or-later`); see [LICENSE](LICENSE). There is no warranty.
