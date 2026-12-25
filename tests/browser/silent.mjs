// tests/browser/silent.mjs - proof, before any sound is played, that a test browser cannot be heard.
//
// The flag that does it is --disable-audio-output: Chrome opens no output device at all. --mute-audio is not a second
// guard here. Playwright adds it by itself and drops every flag named in `ignoreDefaultArgs`, the caller's own copy
// included, so it never reached the command line (seen 2026-12-25). And it could not be used if it did: it zeroes each
// tab's sound before tab capture hears it, so every level and timing check would measure silence.
//
// So each launcher asks the process list: is the flag really on the browser that owns this temporary profile, and on
// its audio process if there is one? If not, the browser is ended and the run stops before a tone is played.
import { spawnSync } from 'node:child_process';

export function audioProcesses(profile, ps = spawnSync('ps', ['-axww', '-o', 'pid=,command='], { encoding: 'utf8', maxBuffer: 1 << 26 }).stdout) {
  const mine = String(ps || '').split('\n').filter((l) => l.includes(profile));
  return {
    main: mine.filter((l) => !/ --type=/.test(l)),
    audio: mine.filter((l) => l.includes('--utility-sub-type=audio.mojom.AudioService'))
  };
}

export function silenceProblem({ main, audio }) {
  if (!main.length) return 'the test browser was not found in the process list';
  if (![...main, ...audio].every((l) => / --disable-audio-output( |$)/.test(l))) return '--disable-audio-output is missing from the test browser';
  return null;
}

// Throws (after ending the browser that owns this temporary profile) unless the flag is really in force.
export function assertSilent(profile) {
  const problem = silenceProblem(audioProcesses(profile));
  if (!problem) return;
  spawnSync('pkill', ['-9', '-f', profile]);
  throw new Error(`stopped before playing anything: ${problem}`);
}
