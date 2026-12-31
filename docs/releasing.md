# Releasing

The origin is `git.jb.codes/jb/pi-roam-dictate`; [`codecorsair/pi-roam-dictate`](https://github.com/codecorsair/pi-roam-dictate) on GitHub is its push mirror. Commit and push to Gitea only.

1. Bump `package.json` and `plugin.json` (keep them equal), and the version in the README’s image URLs. Update the README for what changed. If the composer or settings look different, [retake the images](#readme-images). Push to `main`.
2. Gitea CI (`.gitea/workflows/ci.yml`) tests and packs. If npm lacks the version, it pushes the tag `v<version>`.
3. The mirror carries the tag to GitHub, where `.github/workflows/publish.yml` builds it again and stages it on npm through trusted publishing.
4. Approve the staged package on npmjs.com with 2FA.

If staging fails, fix the cause and rerun the GitHub run. If the tag itself is wrong, delete it on Gitea and push again. A manual run of **Publish** builds and packs without staging.

## README images

The browser tests write `media/dictate.png`, `media/cleanup-settings.png` and `media/cleanup-composer.png` when `DICTATE_SHOT` names the folder. With the Pi Roam SDK installed and Chromium available, from the repository root:

```sh
PI_ROAM_BROWSER_TESTS=1 CHROMIUM_BIN=/path/to/chromium DICTATE_SHOT="$PWD/media" \
  node --import @earendil-works/pi-roam/v1/testing/register --test test/roam-integration.ts test/realtime-browser-integration.ts
```

Look at each image before committing it. A new image also goes in `files` in `package.json`, which is what the README’s CDN links serve.

## One-time npm setup

For each package this repository publishes, its trusted publisher on npmjs.com is: GitHub Actions, user `codecorsair`, repository `pi-roam-dictate`, workflow `publish.yml`, no environment, **stage only**. npm expects a first publish within two days of setting it up.
