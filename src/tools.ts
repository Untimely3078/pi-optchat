import type { AgentMessage } from '@earendil-works/pi-agent-core';
import type { Compression, Compressor, Entry, Memory } from './core/memory.ts';
import type { Peers } from './core/tools.ts';
import { memoryTools as tools } from './core/tools.ts';
import { runTranscript } from './transcript.ts';
import { Memory as MemoryClass, readMemory } from './memory.ts';
import { storeFor } from './store.ts';
import { dataHome, describeOwner, listProfiles, loadConfig, memoryDirectory, profileOwner, profilePath, type ProfileConfig } from './profiles.ts';
export type { Entry } from './core/memory.ts';

/** zoom and date, where `runs` gives a subagent's messages by run id, live or finished; undefined for no such run. */
export const memoryTools = (memory: () => Memory, runs?: (id: string) => readonly AgentMessage[] | undefined, peers?: Peers) =>
  tools(memory, runs && (id => { const messages = runs(id); return messages && runTranscript(messages); }), peers);

/** Peers as the other profiles' memories under `home`, opened read-only (never locked, never summarized into) and cached
 * briefly, since an open re-reads the whole log. `self` names this session's profile, excluded from the list.
 * `makeCompressor` (optional): when provided, `note` triggers tree compaction after each write using the
 * same `createCompressor` + `Memory.open()` path as live sessions, so the KB's tree stays summarised
 * even though no live Pi runs on it. */
export const peerMemories = (self: () => string | undefined, ttl = 60_000,
  makeCompressor?: (config: ProfileConfig) => Compressor | undefined): Peers => {
  const cache = new Map<string, { memory: Memory; at: number }>();
  const names = () => listProfiles().filter(name => name !== self());
  const open = async (name: string) => {
    if (!names().includes(name)) return undefined;
    const hit = cache.get(name);
    if (hit && Date.now() - hit.at < ttl) return hit.memory;
    let memory: Memory;
    try { memory = await readMemory(memoryDirectory(profilePath(name))); } catch { return undefined; }
    cache.set(name, { memory, at: Date.now() });
    return memory;
  };
  return {
    names,
    open,
    // Appends one message to a peer profile's memory: a fresh store per write (a store refuses to append over what it last saw),
    // the note entered as imported history so summarizers treat it as a record, never as a new request. Refuses while the
    // profile's own Pi is running, since its owner would then find its log grown under it and refuse its next save.
    // After the write, if a compressor is available, opens the profile's memory and compacts any unbuilt tree nodes
    // using the same code path as live sessions (createCompressor + Memory.open + settle('tree')).
    async note(name: string, text: string) {
      if (name === self()) throw new Error(`"${name}" is this session's own profile; use your normal memory, not note.`);
      // A profile that doesn't exist yet becomes one: a dedicated knowledge base is created by its first note.
      const owner = await profileOwner(profilePath(name));
      if (owner) throw new Error(`Profile "${name}" is live (held by ${describeOwner(owner)}); refusing to write into its memory while its owner runs.`);
      const dir = profilePath(name);
      const store = storeFor(memoryDirectory(dir));
      const entries = (await store.load()).entries as Entry[];
      const entry: Entry = { i: entries.reduce((max, e) => Math.max(max, e?.i ?? -1), -1) + 1, kind: 'note', text,
        date: new Date().toISOString(),
        // origin.source keeps the sending bot's own name (this profile) as the author: it is a bot, not a knowledge base, so the label stays "bot:".
        origin: { source: `bot:${self() ?? 'unknown'}`, conversation: 'knowledge-base', message: 'note', title: 'Shared knowledge base' } };
      store.append(entry);
      // Compact the tree so the new note gets summarised, using the same compressor + Memory.open path as live sessions.
      let compacted = 0;
      if (makeCompressor) {
        const config = loadConfig(dir);
        const compressor = makeCompressor(config);
        if (compressor) try {
          const mem = await MemoryClass.open(memoryDirectory(dir), compressor, {
            budget: config.viewBudget, jobs: config.jobs ?? 8, livePriority: false, warn: () => {},
          });
          compacted = mem.pending;
          if (compacted > 0) await mem.settle(AbortSignal.timeout(300_000), 'tree');
          await mem.close();
        } catch { /* non-fatal: the note is written; the tree compacts on the next note or live session */ }
      }
      cache.delete(name);
      const compactNote = compacted > 0 ? `; compacted ${compacted} tree node(s).` : '';
      return `Noted into "${name}" as message ${entry.i}: the tree shows it once the profile's memory next opens.${compactNote}`;
    },
  };
};
export const botsTool = (memory: () => Memory, peers: Peers) => tools(memory, undefined, peers).find(t => t.name === 'bots')!;

