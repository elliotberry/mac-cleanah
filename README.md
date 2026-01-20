# mac-cleanah

Mac cleanup utility (Node.js port of `fwartner/mac-cleanup`) that removes common caches and stale artifacts on macOS.

## Requirements
- macOS only; Node.js 18+
- `sudo` recommended for system-level cleanups

## Install
- Local: `npm install`
- Optional global CLI: `npm install -g .` (provides `mac-cleanah`)

## Usage
- Local run: `node index.js [options]`
- Global run: `mac-cleanah [options]`
- Options: `-u/--update` (brew update/upgrade first), `-v/--verbose`, `--no-color`

## What it cleans
- Trash, system/user caches and logs (Adobe, JetBrains, Chrome, Mail, etc.)
- Xcode derived data, archives, simulator reset; iOS app backups
- Gradle, Dropbox, Google Drive File Stream caches; Minecraft/Lunar/Steam logs
- Homebrew cleanup, Docker prune, Composer/Gem/npm/Yarn/Pod caches, Pyenv-virtualenv cache
- Microsoft Teams caches; DNS flush and memory purge

## Notes
- Requests sudo and keeps it alive while running.
- Frees disk space summary is printed when finished.
- License: The Unlicense
