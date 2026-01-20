#!/usr/bin/env node

import fs from 'node:fs/promises';
import os from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import yargs from 'yargs';
import { hideBin } from 'yargs/helpers';
import { Chalk } from 'chalk';
import fg from 'fast-glob';
import { execa } from 'execa';
import checkDiskSpace from 'check-disk-space';
import which from 'which';

const options = yargs(hideBin(process.argv))
  .scriptName('mac-cleanah')
  .usage('$0 [options]')
  .option('update', {
    alias: 'u',
    type: 'boolean',
    default: false,
    describe: 'Run brew update/upgrade before cleanup'
  })
  .option('verbose', {
    alias: 'v',
    type: 'boolean',
    default: false,
    describe: 'Print verbose logs'
  })
  .option('color', {
    type: 'boolean',
    default: true,
    describe: 'Enable colored output'
  })
  .help()
  .strict()
  .parseSync();
const chalk = new Chalk({ level: options.color === false ? 0 : 3 });

const log = (...args) => console.log(...args);
const info = (msg) => log(chalk.cyan(msg));
const success = (msg) => log(chalk.green(msg));
const warn = (msg) => log(chalk.yellow(msg));
const error = (msg) => log(chalk.red(msg));
const debug = (msg) => {
  if (options.verbose) log(chalk.gray(msg));
};

if (process.platform !== 'darwin') {
  error('This cleanup script is intended for macOS.');
  process.exit(1);
}

const homeDir = os.homedir();
const resolvePattern = (pattern) => pattern.replace(/^~(?=$|\/)/, homeDir);

let sudoAvailable = false;
let stopKeepAlive = null;

async function hasCommand(command) {
  try {
    await which(command);
    return true;
  } catch {
    return false;
  }
}

async function ensureSudoKeepAlive() {
  sudoAvailable = await hasCommand('sudo');
  if (!sudoAvailable) {
    warn('sudo is not available; some system cleanups may not run.');
    return null;
  }

  const isRoot = typeof process.geteuid === 'function' && process.geteuid() === 0;
  if (!isRoot) {
    info('Requesting sudo privileges for system-level cleanup...');
    try {
      await execa('sudo', ['-v'], { stdio: 'inherit' });
    } catch (err) {
      throw new Error('sudo authentication is required to continue.');
    }
  }

  const timer = setInterval(async () => {
    try {
      await execa('sudo', ['-n', 'true']);
    } catch {
      clearInterval(timer);
    }
  }, 60_000);

  return () => clearInterval(timer);
}

async function currentDiskFree() {
  const { free } = await checkDiskSpace('/');
  return free;
}

function bytesToHuman(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 Bytes';
  const units = ['Bytes', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'];
  const exponent = Math.min(
    Math.floor(Math.log(bytes) / Math.log(1024)),
    units.length - 1
  );
  const size = bytes / 1024 ** exponent;
  return `${size.toFixed(size >= 10 || exponent === 0 ? 0 : 2)} ${units[exponent]}`;
}

async function removeEntry(target, { useSudo = false } = {}) {
  try {
    await fs.rm(target, { recursive: true, force: true });
    debug(`Deleted ${target}`);
    return;
  } catch (err) {
    if (err.code === 'ENOENT') return;
    if (useSudo && sudoAvailable) {
      try {
        await execa('sudo', ['rm', '-rf', target], {
          stdio: options.verbose ? 'inherit' : 'ignore'
        });
        debug(`Deleted with sudo: ${target}`);
        return;
      } catch (sudoError) {
        warn(`Failed to delete ${target}: ${sudoError.shortMessage || sudoError.message}`);
        return;
      }
    }
    warn(`Failed to delete ${target}: ${err.message}`);
  }
}

async function deletePatterns(label, patterns, { useSudo = false } = {}) {
  const resolvedPatterns = patterns.map(resolvePattern);
  const matches = await fg(resolvedPatterns, {
    dot: true,
    onlyFiles: false,
    unique: true,
    suppressErrors: true,
    followSymbolicLinks: false,
    markDirectories: true,
    absolute: true
  });

  if (!matches.length) {
    debug(`No matches for ${label}`);
    return;
  }

  info(`Initiating cleanup: ${label}`);
  for (const target of matches) {
    await removeEntry(target, { useSudo });
  }
}

async function runCommand(label, command, args, { sudo = false, ignoreErrors = true } = {}) {
  const available = await hasCommand(command);
  if (!available) {
    debug(`Skipping ${label} (missing ${command})`);
    return;
  }

  const bin = sudo ? 'sudo' : command;
  const finalArgs = sudo ? [command, ...args] : args;

  info(label);
  try {
    await execa(bin, finalArgs, {
      stdio: options.verbose ? 'inherit' : 'ignore'
    });
  } catch (err) {
    if (!ignoreErrors) throw err;
    warn(`${label} failed: ${err.shortMessage || err.message}`);
  }
}

async function brewCleanup() {
  if (!(await hasCommand('brew'))) {
    debug('Homebrew not installed, skipping.');
    return;
  }

  if (options.update) {
    await runCommand('Updating Homebrew recipes...', 'brew', ['update']);
    await runCommand('Upgrading and cleaning outdated formulae...', 'brew', ['upgrade']);
  }

  await runCommand('Cleaning up Homebrew cache...', 'brew', ['cleanup', '-s']);
  const cachePathResult = await execa('brew', ['--cache']).catch(() => ({ stdout: '' }));
  const cachePath = cachePathResult.stdout.trim();
  if (cachePath) {
    await removeEntry(cachePath, { useSudo: false });
  }
  await runCommand('Repairing Homebrew taps...', 'brew', ['tap', '--repair']);
}

async function dockerCleanup() {
  if (!(await hasCommand('docker'))) {
    debug('Docker not installed, skipping.');
    return;
  }

  let dockerReady = true;
  try {
    await execa('docker', ['ps'], { stdio: 'ignore' });
  } catch {
    dockerReady = false;
  }

  if (!dockerReady && (await hasCommand('open'))) {
    info('Starting Docker.app...');
    await execa('open', ['--background', '-a', 'Docker'], {
      stdio: options.verbose ? 'inherit' : 'ignore'
    }).catch(() => {});
    await delay(5000);
  }

  await runCommand('Cleaning up Docker...', 'docker', ['system', 'prune', '-af']);
}

async function dnsAndMemoryCleanup() {
  await runCommand('Cleaning up DNS cache...', 'dscacheutil', ['-flushcache'], {
    sudo: true
  });
  await runCommand('Restarting mDNSResponder...', 'killall', ['-HUP', 'mDNSResponder'], {
    sudo: true
  });
  await runCommand('Purging inactive memory...', 'purge', [], { sudo: true });
}

async function simulatorCleanup() {
  if (!(await hasCommand('xcrun'))) {
    debug('xcrun not available, skipping iOS simulator cleanup.');
    return;
  }

  await runCommand('Stopping Simulator services...', 'osascript', [
    '-e',
    'tell application "com.apple.CoreSimulator.CoreSimulatorService" to quit'
  ]);
  await runCommand('Stopping Simulator app...', 'osascript', [
    '-e',
    'tell application "Simulator" to quit'
  ]);
  await runCommand('Shutting down simulators...', 'xcrun', ['simctl', 'shutdown', 'all']);
  await runCommand('Erasing simulators...', 'xcrun', ['simctl', 'erase', 'all']);
}

async function driveFsCleanup() {
  const drivePath = resolvePattern('~/Library/Application Support/Google/DriveFS/');
  try {
    await fs.access(drivePath);
  } catch {
    debug('Google Drive File Stream not detected, skipping.');
    return;
  }

  await runCommand('Stopping Google Drive File Stream...', 'killall', [
    'Google Drive File Stream'
  ]);
  await deletePatterns('Google Drive File Stream cache', [
    '~/Library/Application Support/Google/DriveFS/[0-9a-zA-Z]*/content_cache'
  ]);
}

async function composerCleanup() {
  await runCommand('Cleaning up Composer cache...', 'composer', ['clearcache']);
}

async function gemCleanup() {
  await runCommand('Cleaning up old gem versions...', 'gem', ['cleanup']);
}

async function npmCleanup() {
  await runCommand('Cleaning up npm cache...', 'npm', ['cache', 'clean', '--force']);
}

async function yarnCleanup() {
  await runCommand('Cleaning up Yarn cache...', 'yarn', ['cache', 'clean', '--force']);
}

async function cocoapodsCleanup() {
  await runCommand('Cleaning up CocoaPods cache...', 'pod', ['cache', 'clean', '--all']);
}

async function teamsCleanup() {
  await deletePatterns('Microsoft Teams cache and logs', [
    '~/Library/Application Support/Microsoft/Teams/IndexedDB',
    '~/Library/Application Support/Microsoft/Teams/Cache',
    '~/Library/Application Support/Microsoft/Teams/Application Cache',
    '~/Library/Application Support/Microsoft/Teams/Code Cache',
    '~/Library/Application Support/Microsoft/Teams/blob_storage',
    '~/Library/Application Support/Microsoft/Teams/databases',
    '~/Library/Application Support/Microsoft/Teams/gpucache',
    '~/Library/Application Support/Microsoft/Teams/Local Storage',
    '~/Library/Application Support/Microsoft/Teams/tmp',
    '~/Library/Application Support/Microsoft/Teams/*logs*.txt',
    '~/Library/Application Support/Microsoft/Teams/watchdog',
    '~/Library/Application Support/Microsoft/Teams/*watchdog*.json'
  ]);
}

async function main() {
  try {
    stopKeepAlive = await ensureSudoKeepAlive();
  } catch (err) {
    error(err.message);
    process.exit(1);
  }

  const initialFree = await currentDiskFree().catch(() => null);

  await deletePatterns('Emptying Trash', ['/Volumes/*/.Trashes/*', '~/.Trash/*'], {
    useSudo: true
  });

  await deletePatterns(
    'Clearing System Cache Files',
    [
      '/Library/Caches/*',
      '/System/Library/Caches/*',
      '~/Library/Caches/*',
      '/private/var/folders/bh/*/*/*/*'
    ],
    { useSudo: true }
  );

  await deletePatterns(
    'Clearing Temporary Folders',
    ['/private/var/tmp/*', '/private/tmp/*'],
    { useSudo: true }
  );

  await deletePatterns(
    'Clearing System Log Files',
    [
      '/private/var/log/asl/*.asl',
      '/Library/Logs/DiagnosticReports/*',
      '/Library/Logs/CreativeCloud/*',
      '/Library/Logs/Adobe/*',
      '/Library/Logs/adobegc.log',
      '~/Library/Logs/CoreSimulator/*'
    ],
    { useSudo: true }
  );

  await deletePatterns('Clearing User Diagnostic Reports', ['~/Library/Logs/DiagnosticReports/*']);

  await deletePatterns('Clearing Mail logs', [
    '~/Library/Containers/com.apple.mail/Data/Library/Logs/Mail/*'
  ]);

  await deletePatterns('Clearing JetBrains application logs', [
    '~/Library/Logs/JetBrains/*/**'
  ]);

  await deletePatterns('Clearing Adobe cache files', [
    '~/Library/Application Support/Adobe/Common/Media Cache Files/*'
  ]);

  await deletePatterns('Clearing Safari/WebKit cache files', [
    '~/Library/Caches/com.apple.Safari/*',
    '~/Library/Caches/com.apple.WebKit.Networking/*',
    '~/Library/Caches/com.apple.WebKit.WebContent/*'
  ]);

  await deletePatterns('Clearing Google Chrome cache files', [
    '~/Library/Application Support/Google/Chrome/Default/Application Cache/*',
    '~/Library/Application Support/Google/Chrome/Default/Cache/*',
    '~/Library/Application Support/Google/Chrome/Default/Code Cache/*',
    '~/Library/Application Support/Google/Chrome/Default/GPUCache/*',
    '~/Library/Application Support/Google/Chrome/Default/Service Worker/CacheStorage/*'
  ]);

  await deletePatterns('Clearing VS Code cache files', [
    '~/Library/Application Support/Code/Cache/*',
    '~/Library/Application Support/Code/CachedData/*',
    '~/Library/Application Support/Code/Service Worker/CacheStorage/*',
    '~/Library/Application Support/Code/GPUCache/*'
  ]);

  await deletePatterns('Clearing Slack cache files', [
    '~/Library/Application Support/Slack/Cache/*',
    '~/Library/Application Support/Slack/Code Cache/*',
    '~/Library/Application Support/Slack/Service Worker/CacheStorage/*',
    '~/Library/Application Support/Slack/GPUCache/*'
  ]);

  await deletePatterns('Clearing Discord cache files', [
    '~/Library/Application Support/discord/Cache/*',
    '~/Library/Application Support/discord/Code Cache/*',
    '~/Library/Application Support/discord/GPUCache/*',
    '~/Library/Application Support/discord/Service Worker/CacheStorage/*'
  ]);

  await deletePatterns('Clearing Zoom cache files', [
    '~/Library/Application Support/zoom.us/Cache/*',
    '~/Library/Application Support/zoom.us/data/Cache/*',
    '~/Library/Application Support/zoom.us/GPUCache/*'
  ]);

  await deletePatterns('Cleaning up iOS Applications', [
    '~/Music/iTunes/iTunes Media/Mobile Applications/*'
  ]);

  await deletePatterns('Removing iOS Device Backups', [
    '~/Library/Application Support/MobileSync/Backup/*'
  ]);

  await deletePatterns('Cleaning up Xcode Derived Data and Archives', [
    '~/Library/Developer/Xcode/DerivedData/*',
    '~/Library/Developer/Xcode/Archives/*',
    '~/Library/Developer/Xcode/iOS Device Logs/*'
  ]);

  await deletePatterns('Cleaning up Xcode caches and device support', [
    '~/Library/Developer/Xcode/iOS DeviceSupport/*',
    '~/Library/Caches/com.apple.dt.Xcode/*',
    '~/Library/Developer/Xcode/DocumentationCache/*',
    '~/Library/Developer/CoreSimulator/Caches/*'
  ]);

  await simulatorCleanup();

  await deletePatterns('Cleaning up Gradle cache', ['~/.gradle/caches/**']);

  await deletePatterns('Clearing Dropbox cache files', ['~/Dropbox/.dropbox.cache/*']);

  await driveFsCleanup();

  await composerCleanup();

  await deletePatterns('Clearing pip cache', ['~/Library/Caches/pip/*', '~/.cache/pip/*']);

  await deletePatterns('Clearing Steam Cache, Log, and Temp Files', [
    '~/Library/Application Support/Steam/appcache',
    '~/Library/Application Support/Steam/depotcache',
    '~/Library/Application Support/Steam/logs',
    '~/Library/Application Support/Steam/steamapps/shadercache',
    '~/Library/Application Support/Steam/steamapps/temp',
    '~/Library/Application Support/Steam/steamapps/download'
  ]);

  await deletePatterns('Clearing Minecraft Cache and Log Files', [
    '~/Library/Application Support/minecraft/logs',
    '~/Library/Application Support/minecraft/crash-reports',
    '~/Library/Application Support/minecraft/webcache',
    '~/Library/Application Support/minecraft/webcache2',
    '~/Library/Application Support/minecraft/*.log',
    '~/Library/Application Support/minecraft/launcher_cef_log.txt',
    '~/Library/Application Support/minecraft/.mixin.out'
  ]);

  await deletePatterns('Deleting Lunar Client logs and caches', [
    '~/.lunarclient/game-cache',
    '~/.lunarclient/launcher-cache',
    '~/.lunarclient/logs',
    '~/.lunarclient/offline/*/logs',
    '~/.lunarclient/offline/files/*/logs'
  ]);

  await deletePatterns('Deleting Wget logs', ['~/wget-log', '~/.wget-hsts']);

  await deletePatterns('Clearing Bash/ZSH history', ['~/.bash_history', '~/.zhistory']);

  await deletePatterns('Deleting Cacher logs', ['~/.cacher/logs']);

  await deletePatterns('Deleting Android cache', ['~/.android/cache']);

  await deletePatterns('Clearing Kite logs', ['~/.kite/logs']);

  await brewCleanup();

  await gemCleanup();

  await dockerCleanup();

  if (process.env.PYENV_VIRTUALENV_CACHE_PATH) {
    await deletePatterns('Removing Pyenv-VirtualEnv Cache', [
      process.env.PYENV_VIRTUALENV_CACHE_PATH
    ]);
  }

  await deletePatterns('Clearing node-gyp and npm logs', [
    '~/.cache/node-gyp/*',
    '~/.npm/_logs/*'
  ]);

  await npmCleanup();

  await yarnCleanup();

  await deletePatterns('Clearing CocoaPods cache directory', ['~/Library/Caches/CocoaPods/*']);

  await cocoapodsCleanup();

  await teamsCleanup();

  await deletePatterns('Clearing Quick Look and icon cache', [
    '~/Library/Caches/com.apple.QuickLook.thumbnailcache',
    '~/Library/Caches/com.apple.iconservices.store'
  ]);

  await deletePatterns('Clearing Homebrew user cache', ['~/Library/Caches/Homebrew/*']);

  await dnsAndMemoryCleanup();

  success('Success!');

  const finalFree = await currentDiskFree().catch(() => null);
  if (initialFree !== null && finalFree !== null) {
    const freed = finalFree - initialFree;
    info(`${bytesToHuman(freed)} of space was cleaned up.`);
  }

  if (stopKeepAlive) stopKeepAlive();
}

['SIGINT', 'SIGTERM'].forEach((signal) => {
  process.on(signal, () => {
    if (stopKeepAlive) stopKeepAlive();
    process.exit(1);
  });
});

process.on('exit', () => {
  if (stopKeepAlive) stopKeepAlive();
});

main().catch((err) => {
  error(err.message || err);
  if (stopKeepAlive) stopKeepAlive();
  process.exit(1);
});
