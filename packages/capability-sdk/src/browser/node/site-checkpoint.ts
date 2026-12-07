import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'patchright';
import { z } from 'zod';
import { CodedError, ERROR_CODES } from '../../errors.ts';
import { raceWithAbort } from '../../index.ts';

const entries = z.array(z.tuple([z.string(), z.string()]));
const checkpointSchema = z.object({
  url: z.string(),
  savedAt: z.string(),
  storageKeys: z.array(z.string()).min(1).optional(),
  localStorage: entries,
  sessionStorage: entries,
});
export type SiteCheckpoint = z.infer<typeof checkpointSchema>;

function siteScope(url: string) {
  const location = new URL(url);
  if (location.protocol === 'file:' && !location.host) return 'file://' + location.pathname;
  if (['https:', 'http:'].includes(location.protocol) && !location.username && !location.password) return location.origin;
  throw new Error('Open a site or a local HTML document before taking a checkpoint.');
}

export async function captureSiteCheckpoint(page: Page, signal: AbortSignal, storageKeys?: string[]): Promise<SiteCheckpoint> {
  const keys = storageKeys ? [...new Set(storageKeys)] : undefined;
  const checkpoint = await raceWithAbort(page.evaluate(selected => {
    if (location.protocol === 'file:' && !selected?.length) throw new Error('Local files can share browser storage. Specify storageKeys for this document.');
    function read(storage: Storage): [string, string][] {
      const records: [string, string][] = [];
      const names = selected ?? Array.from({length: storage.length}, (_, i) => Storage.prototype.key.call(storage, i));
      for (const key of names) {
        if (key === null) continue;
        const value = Storage.prototype.getItem.call(storage, key);
        if (value !== null) records.push([key, value]);
      }
      return records;
    }
    return { url: location.href, savedAt: new Date().toISOString(), storageKeys: selected, localStorage: read(localStorage), sessionStorage: read(sessionStorage) };
  }, keys), signal);
  siteScope(checkpoint.url);
  return checkpoint;
}

/** Apply Web Storage in an isolated world at document creation, before any application bootstrap. */
export async function restoreSiteCheckpoint(page: Page, checkpoint: SiteCheckpoint, signal: AbortSignal) {
  const scope = siteScope(checkpoint.url);
  if (scope.startsWith('file:') && !checkpoint.storageKeys?.length) throw new Error('Local file restoration requires a checkpoint with explicit storageKeys.');
  const client = await page.context().newCDPSession(page);
  const world = 'checkpoint-' + randomUUID();
  const finished = new AbortController();
  let registration: string | undefined;
  const binding = '__orbitCheckpointReady';
  let report!: (status: string) => void;
  const applied = new Promise<string>(resolve => { report = resolve; });
  client.on('Runtime.bindingCalled', event => { if (event.name === binding) report(event.payload); });
  function install(state: SiteCheckpoint, scope: string, binding: string) {
    if (window !== top) return;
    const here = location.protocol === 'file:' ? 'file://' + location.pathname : location.origin;
    if (here !== scope) return;
    const notify = (globalThis as unknown as Record<string, (message: string) => void>)[binding];
    try {
      function replace(storage: Storage, records: [string, string][]) {
        if (state.storageKeys) {
          for (const key of state.storageKeys) Storage.prototype.removeItem.call(storage, key);
        } else Storage.prototype.clear.call(storage);
        for (const [key, value] of records) Storage.prototype.setItem.call(storage, key, value);
      }
      replace(localStorage, state.localStorage);
      replace(sessionStorage, state.sessionStorage);
      notify('applied');
    } catch (error) {
      notify(String(error));
    }
  }
  try {
    // Finish the old document's unload handlers before installing the saved state.
    if (page.url() !== 'about:blank') await raceWithAbort(page.goto('about:blank', { waitUntil: 'commit' }), signal);
    await client.send('Page.enable');
    await client.send('Runtime.enable');
    await client.send('Runtime.addBinding', { name: binding, executionContextName: world });
    const source = '(' + install.toString() + ')(' + [checkpoint, scope, binding].map(value => JSON.stringify(value)).join(',') + ')';
    registration = (await client.send('Page.addScriptToEvaluateOnNewDocument', { source, worldName: world })).identifier;
    const navigation = page.goto(checkpoint.url, { waitUntil: 'domcontentloaded' }).then(() => {
      if (siteScope(page.url()) !== scope) throw new Error('The checkpoint navigation left the saved site.');
    });
    const restore = async () => {
      const status = await raceWithAbort(applied, AbortSignal.any([signal, finished.signal, AbortSignal.timeout(15_000)]));
      if (status !== 'applied') throw new Error('Site storage restoration failed: ' + status);
      await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registration! });
      registration = undefined;
    };
    await raceWithAbort(Promise.all([navigation, restore()]), signal);
  } finally {
    finished.abort();
    try { if (registration) await client.send('Page.removeScriptToEvaluateOnNewDocument', { identifier: registration }); }
    finally { await client.detach().catch(() => undefined); }
  }
}

/** Checkpoint IDs are private to the configured host scope. Only metadata is returned over MCP. */
export class SiteCheckpointStore {
  private readonly memory = new Map<string, SiteCheckpoint>();
  constructor(private readonly directory?: string) {}

  async save(checkpoint: SiteCheckpoint) {
    const id = randomUUID();
    if (this.directory) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 });
      const file = path.join(this.directory, id + '.json');
      const pending = file + '.partial';
      try {
        await writeFile(pending, JSON.stringify(checkpoint), { flag: 'wx', mode: 0o600 });
        await rename(pending, file);
      } finally { await rm(pending, { force: true }); }
    } else this.memory.set(id, checkpoint);
    return id;
  }

  async read(id: string): Promise<SiteCheckpoint> {
    z.uuid().parse(id);
    if (this.directory) {
      try {
        return checkpointSchema.parse(JSON.parse(await readFile(path.join(this.directory, id + '.json'), 'utf8')));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    const record = this.memory.get(id);
    if (record) return record;
    throw new CodedError(ERROR_CODES.BROWSER_CHECKPOINT_NOT_FOUND, 'Unknown checkpoint in this host scope.');
  }

  async remove(id: string) {
    z.uuid().parse(id);
    if (this.directory) await rm(path.join(this.directory, id + '.json'), { force: true });
    else this.memory.delete(id);
  }
}
