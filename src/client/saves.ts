// The player's save, kept in this browser between visits: the stage lists and variables in src/game/saves.ts.
// Offline play loads it before the first frame and writes it back while the game runs. Online games load the save
// the host sent with the start on every machine, so all of them start the same, and only the host's page writes it.
// A game that starts from a save skips the intro.
import type { Value } from '../engine/cast.ts';
import type { Runtime } from '../engine/runtime.ts';
import { cleanCode, repairSaved, SAVE_LISTS, SAVE_VARS, shownCode, SKIP_INTRO } from '../game/saves.ts';
import { STORAGE_PREFIX } from '../game/page.ts';
import { downloadFile, fileName } from './download.ts';

const KEY = `${STORAGE_PREFIX}.save`;
/** How often a running game's save is written, at most. */
const WRITE_EVERY_MS = 2000;

interface SaveFile {
  format: 1;
  lists: Record<string, Value[]>;
  vars: Record<string, Value>;
}

/** Only strings, numbers and booleans go into lists and variables. */
const isValue = (v: unknown): v is Value => typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v)) || typeof v === 'boolean';

/** A save from its text, or null when the text is not one. Online, the text comes from another player's page. */
function parse(text: string | null): SaveFile | null {
  try {
    const v = JSON.parse(text ?? 'null') as SaveFile | null;
    if (!v || v.format !== 1 || !v.lists || typeof v.lists !== 'object' || !v.vars || typeof v.vars !== 'object') return null;
    return v;
  } catch {
    return null;
  }
}

function stored(): SaveFile | null {
  try {
    return parse(localStorage.getItem(KEY));
  } catch {
    return null;
  }
}

/** This browser's save as text for an online game's start, or undefined when there is none or it is over `max`. */
export function saveForOnline(max: number): string | undefined {
  const save = stored();
  const text = save && JSON.stringify(save);
  return text && text.length <= max ? text : undefined;
}

function capture(rt: Runtime): SaveFile {
  const def = rt.stage.sprite.def;
  const lists: Record<string, Value[]> = {};
  for (const name of SAVE_LISTS) {
    const prop = def.listNames?.[name];
    if (prop !== undefined) lists[name] = rt.stage.l[prop].slice();
  }
  const vars: Record<string, Value> = {};
  for (const name of SAVE_VARS) {
    const prop = def.varNames?.[name];
    if (prop !== undefined) vars[name] = rt.stage.v[prop];
  }
  return { format: 1, lists, vars };
}

/** Puts a save into a runtime that has not run a frame yet. Values of the wrong kind are skipped. */
function load(rt: Runtime, save: SaveFile): void {
  const def = rt.stage.sprite.def;
  for (const name of SAVE_LISTS) {
    const prop = def.listNames?.[name];
    const items = save.lists[name];
    if (prop !== undefined && Array.isArray(items) && items.every(isValue)) rt.stage.l[prop].splice(0, Infinity, ...repairSaved(name, items));
  }
  for (const name of SAVE_VARS) {
    const prop = def.varNames?.[name];
    const v = save.vars[name];
    if (prop !== undefined && isValue(v)) rt.stage.v[prop] = v;
  }
}

/**
 * Turns on the skip-intro setting in a runtime that has not run a frame yet, and puts the save's own value back at the
 * end of the first frame, once the stage has read it. A rollback that runs the first frame again puts it back again,
 * so every player's game holds the same value.
 */
function skipIntro(rt: Runtime): void {
  const prop = rt.stage.sprite.def.listNames?.[SKIP_INTRO.list];
  const i = SKIP_INTRO.item - 1;
  if (prop === undefined || i >= rt.stage.l[prop].length) return;
  const own = rt.stage.l[prop][i];
  rt.stage.l[prop][i] = 1;
  rt.afterFrame = (r) => {
    const list = r.stage.l[prop];
    if (r.frame === 1 && list[i] === 1) list[i] = own;
  };
}

/** A game's save: loaded before the first frame, and written back to this browser while the game runs. */
export interface SaveSession {
  /** True when the game started from a save. */
  loaded: boolean;
  /** Call after each drawn frame. */
  afterFrame(): void;
  /** Writes the save once more and stops. */
  stop(): void;
}

/** Writing starts after the first frame, so the save never keeps the skip-intro setting that the intro needed. */
function session(game: () => Runtime, save: SaveFile | null, write: boolean): SaveSession {
  if (save) {
    load(game(), save);
    skipIntro(game());
  }
  let stopWriting: (() => void) | null = null;
  return {
    loaded: save !== null,
    afterFrame() {
      if (stopWriting || !write || game().frame < 1) return;
      stopWriting = keepSaving(game);
    },
    stop() {
      stopWriting?.();
    },
  };
}

/** Offline play: this browser's save goes into a runtime that has not run a frame yet, and progress goes back to it. */
export function startOffline(game: () => Runtime): SaveSession {
  return session(game, stored(), true);
}

/**
 * An online game: every player's runtime loads the save the host sent with the start, so all of them start the same.
 * Only the host's page writes the game's progress, into the host's own save. A host whose save did not go out with
 * the start writes nothing, so a save too long to send stays as it was.
 */
export function startOnline(game: () => Runtime, text: string | undefined, isHost: boolean): SaveSession {
  const save = text === undefined ? null : parse(text);
  return session(game, save, isHost && (save !== null || stored() === null));
}

/**
 * Downloads each new code the game shows for copying (`shownCode` in src/game/saves.ts) as a text file, and calls
 * `onSaved` with its name. Returns the check to run after each drawn frame.
 */
export function codeFiles(onSaved: (name: string) => void): (rt: Runtime) => void {
  let last = '';
  return (rt) => {
    const shown = shownCode(rt);
    if (!shown || shown.code === last) return;
    last = shown.code;
    const name = fileName(shown.name);
    downloadFile(new Blob([cleanCode(shown.code)], { type: 'text/plain' }), name);
    onSaved(name);
  };
}

/**
 * Keeps writing a running game's save: at most every two seconds while it changes, and when the page is hidden or
 * closed. Returns a function that writes once more and stops.
 */
function keepSaving(game: () => Runtime): () => void {
  let last = JSON.stringify(capture(game()));
  const flush = () => {
    const text = JSON.stringify(capture(game()));
    if (text === last) return;
    last = text;
    try {
      localStorage.setItem(KEY, text);
    } catch {
      // Storage may be blocked or full.
    }
  };
  const timer = setInterval(flush, WRITE_EVERY_MS);
  const onHide = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  document.addEventListener('visibilitychange', onHide);
  window.addEventListener('pagehide', flush);
  return () => {
    flush();
    clearInterval(timer);
    document.removeEventListener('visibilitychange', onHide);
    window.removeEventListener('pagehide', flush);
  };
}
