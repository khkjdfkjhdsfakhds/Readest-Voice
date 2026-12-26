// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { hlcPack } from '@/libs/crdt';
import { createBookshelf } from '@/services/bookshelves/definitions';
import { DEFAULT_SYSTEM_SETTINGS, SETTINGS_FILENAME } from '@/services/constants';
import { loadSettings, saveSettings } from '@/services/settingsService';
import type { Hlc, ReplicaRow } from '@/types/replica';
import type { SystemSettings } from '@/types/settings';
import type { FileSystem } from '@/types/system';

const SHELF_A = '00000000-0000-4000-8000-00000000000a';

const shelfRow = (id: string, name: string, ms: number, userId = 'account'): ReplicaRow => {
  const t = hlcPack(ms, 0, 'device') as Hlc;
  return {
    user_id: userId,
    kind: 'bookshelf',
    replica_id: id,
    fields_jsonb: { definition: { v: createBookshelf(name, id), t, s: 'device' } },
    updated_at_ts: t,
    deleted_at_ts: null,
    manifest_jsonb: null,
    reincarnation: null,
    schema_version: 1,
  };
};

const makeFs = () => {
  const files = new Map<string, string>();
  const writes: string[] = [];
  let failNextWrite = false;
  const fs = {
    readFile: async (path: string) => {
      const value = files.get(path);
      if (value === undefined) throw new Error(`ENOENT: ${path}`);
      return value;
    },
    writeFile: async (path: string, _base: unknown, content: string) => {
      if (path === SETTINGS_FILENAME) {
        if (failNextWrite) {
          failNextWrite = false;
          throw new Error('disk full');
        }
        writes.push(content);
      }
      files.set(path, content);
    },
    getPrefix: async () => 'Books',
  } as unknown as FileSystem;
  return {
    fs,
    files,
    writes,
    failNextWrite: () => {
      failNextWrite = true;
    },
  };
};

const settingsWith = (deviceId: string, bookshelves?: SystemSettings['bookshelves']) =>
  ({
    ...DEFAULT_SYSTEM_SETTINGS,
    replicaDeviceId: deviceId,
    ...(bookshelves ? { bookshelves } : {}),
  }) as SystemSettings;

beforeEach(() => {
  localStorage.clear();
});

describe('saveSettings', () => {
  it('keeps a bookshelf row that another window already wrote to disk', async () => {
    const { fs, writes } = makeFs();
    const newer = shelfRow(SHELF_A, 'From the other window', 2000);
    await saveSettings(fs, settingsWith('other', { rows: { [SHELF_A]: newer } }));
    writes.length = 0;

    await saveSettings(
      fs,
      settingsWith('device', { rows: { [SHELF_A]: shelfRow(SHELF_A, 'Stale', 1000) } }),
    );

    const written = JSON.parse(writes.at(-1)!) as SystemSettings;
    expect(written.bookshelves!.rows[SHELF_A]!.fields_jsonb['definition']!.v).toMatchObject({
      name: 'From the other window',
    });
  });

  it('writes even when settings.json is missing', async () => {
    const { fs, files, writes } = makeFs();

    await saveSettings(fs, settingsWith('device'));

    expect(writes).toHaveLength(1);
    expect(JSON.parse(files.get(SETTINGS_FILENAME)!).replicaDeviceId).toBe('device');
  });

  it('coalesces a burst of saves into fewer read/write cycles', async () => {
    const { fs, files, writes } = makeFs();

    await Promise.all([
      saveSettings(fs, settingsWith('d1')),
      saveSettings(fs, settingsWith('d2')),
      saveSettings(fs, settingsWith('d3')),
    ]);

    expect(writes.length).toBeLessThan(3);
    expect(JSON.parse(files.get(SETTINGS_FILENAME)!).replicaDeviceId).toBe('d3');
  });

  // saveSysSettings changes the store's settings object in place, so a save can
  // pass the very object an in-flight write already serialized.
  it('writes a change saved on the same object while its previous write is in flight', async () => {
    const { fs, files } = makeFs();
    files.set(SETTINGS_FILENAME, '{}');
    const writeFile = fs.writeFile.bind(fs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight!: () => void;
    const started = new Promise<void>((resolve) => {
      inFlight = resolve;
    });
    let holdNext = true;
    fs.writeFile = async (path, base, content) => {
      if (path === SETTINGS_FILENAME && holdNext) {
        holdNext = false;
        inFlight();
        await held;
      }
      return writeFile(path, base, content);
    };
    const settings = settingsWith('device');

    const first = saveSettings(fs, settings);
    await started;
    settings.replicaDeviceId = 'changed while writing';
    const second = saveSettings(fs, settings);
    release();
    await Promise.all([first, second]);

    expect(JSON.parse(files.get(SETTINGS_FILENAME)!).replicaDeviceId).toBe('changed while writing');
  });

  it('rejects the caller whose write failed and still lands the queued data', async () => {
    const { fs, files, writes, failNextWrite } = makeFs();
    // A readable file on disk keeps safeLoadJSON off its backup-restore path,
    // so `writes` counts only the writes this save path issues.
    files.set(SETTINGS_FILENAME, '{}');
    failNextWrite();

    const first = saveSettings(fs, settingsWith('d1'));
    const second = saveSettings(fs, settingsWith('d2'));

    await expect(first).rejects.toThrow(/settings.json/);
    await second;

    expect(writes).toHaveLength(1);
    expect(JSON.parse(files.get(SETTINGS_FILENAME)!).replicaDeviceId).toBe('d2');

    await saveSettings(fs, settingsWith('d3'));
    expect(JSON.parse(files.get(SETTINGS_FILENAME)!).replicaDeviceId).toBe('d3');
  });

  // A window re-reads settings.json when another window saves (#8532). The
  // read must not land before this window's own save, or the window drops
  // its own change from memory and writes the old value back later.
  it('loads after a save this window already started', async () => {
    const { fs, files } = makeFs();
    files.set(SETTINGS_FILENAME, JSON.stringify(settingsWith('before')));
    const writeFile = fs.writeFile.bind(fs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let inFlight!: () => void;
    const started = new Promise<void>((resolve) => {
      inFlight = resolve;
    });
    let holdNext = true;
    fs.writeFile = async (path, base, content) => {
      if (path === SETTINGS_FILENAME && holdNext) {
        holdNext = false;
        inFlight();
        await held;
      }
      return writeFile(path, base, content);
    };

    const saving = saveSettings(fs, settingsWith('saved by this window'));
    await started;
    const loading = loadSettings({ fs, isMobile: false, isEink: false, isAppDataSandbox: false });
    release();
    await saving;

    expect((await loading).replicaDeviceId).toBe('saved by this window');
  });

  // A change made while the read is in flight would otherwise be replaced in
  // memory by the older file, and written back as the old value later.
  it('includes a save this window started while it was reading', async () => {
    const { fs, files } = makeFs();
    files.set(SETTINGS_FILENAME, JSON.stringify(settingsWith('before')));
    const readFile = fs.readFile.bind(fs);
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let reading!: () => void;
    const started = new Promise<void>((resolve) => {
      reading = resolve;
    });
    let holdNext = true;
    fs.readFile = (async (path: string, ...rest: unknown[]) => {
      if (path === SETTINGS_FILENAME && holdNext) {
        holdNext = false;
        const content = await (readFile as (...args: unknown[]) => Promise<string>)(path, ...rest);
        reading();
        await held;
        return content;
      }
      return (readFile as (...args: unknown[]) => Promise<string>)(path, ...rest);
    }) as FileSystem['readFile'];

    const loading = loadSettings({ fs, isMobile: false, isEink: false, isAppDataSandbox: false });
    await started;
    const saving = saveSettings(fs, settingsWith('saved during the read'));
    release();
    await saving;

    expect((await loading).replicaDeviceId).toBe('saved during the read');
  });

  // The re-read checks for new saves once; anything it awaits after that check
  // is a gap where a save can start and be missing from the result.
  it('includes a save this window started after reading, before returning', async () => {
    const { fs, files } = makeFs();
    files.set(SETTINGS_FILENAME, JSON.stringify(settingsWith('before')));
    const readFile = fs.readFile.bind(fs);
    const getPrefix = fs.getPrefix.bind(fs);
    let read = false;
    let saving: Promise<void> | undefined;
    fs.readFile = (async (path: string, ...rest: unknown[]) => {
      const content = await (readFile as (...args: unknown[]) => Promise<string>)(path, ...rest);
      if (path === SETTINGS_FILENAME) read = true;
      return content;
    }) as FileSystem['readFile'];
    fs.getPrefix = (async (...args: Parameters<FileSystem['getPrefix']>) => {
      if (read && !saving) saving = saveSettings(fs, settingsWith('saved after the read'));
      return getPrefix(...args);
    }) as FileSystem['getPrefix'];

    const loaded = await loadSettings({
      fs,
      isMobile: false,
      isEink: false,
      isAppDataSandbox: false,
    });
    await saving;

    expect(loaded.replicaDeviceId).toBe(saving ? 'saved after the read' : 'before');
  });

  it('P1-07: serializes read-merge-write across windows via Web Locks (readest-settings-save) so stale window saves never resurrect deleted presets', async () => {
    const { fs, files } = makeFs();
    const initialPresets = [
      {
        id: 'local-qwen3',
        name: 'Qwen3',
        baseUrl: 'http://127.0.0.1:18765/engines/qwen3/v1',
        model: 'qwen3',
        addedAt: 1,
        updatedAt: 1,
      },
    ];
    files.set(
      SETTINGS_FILENAME,
      JSON.stringify({
        ...settingsWith('win-shared'),
        seededCustomTTSPresetIds: ['local-qwen3'],
        customTTSServices: initialPresets,
      }),
    );

    const lockRequests: string[] = [];
    let lockTail: Promise<void> = Promise.resolve();
    const fakeLocks = {
      request: vi.fn((name: string, callback: () => Promise<unknown>) => {
        lockRequests.push(name);
        const run = lockTail.then(() => callback());
        lockTail = run.then(
          () => {},
          () => {},
        );
        return run;
      }),
    };
    const origLocks = Object.getOwnPropertyDescriptor(navigator, 'locks');
    Object.defineProperty(navigator, 'locks', {
      value: fakeLocks,
      configurable: true,
    });

    // Simulate two separate Tauri windows sharing the same Web Locks coordinator and disk.
    vi.resetModules();
    const winA = await import('@/services/settingsService');
    vi.resetModules();
    const winB = await import('@/services/settingsService');

    try {
      const origRead = fs.readFile.bind(fs);
      let releaseWinARead!: () => void;
      const winAReadGate = new Promise<void>((r) => {
        releaseWinARead = r;
      });
      let winAEnteredRead!: () => void;
      const winAReading = new Promise<void>((r) => {
        winAEnteredRead = r;
      });
      let firstRead = true;
      fs.readFile = (async (path: string, ...rest: unknown[]) => {
        const content = await (origRead as (...args: unknown[]) => Promise<string>)(path, ...rest);
        if (path === SETTINGS_FILENAME && firstRead) {
          firstRead = false;
          winAEnteredRead();
          await winAReadGate;
        }
        return content;
      }) as FileSystem['readFile'];

      // Window A deletes local-qwen3.
      const saveA = winA.saveSettings(fs, {
        ...settingsWith('win-a'),
        seededCustomTTSPresetIds: ['local-qwen3'],
        customTTSServices: [],
        customTTSDeletedIds: { 'local-qwen3': 5000 },
      } as SystemSettings);

      await winAReading;

      // Window B (holding stale pre-delete customTTSServices) saves a font size change concurrently.
      const saveB = winB.saveSettings(fs, {
        ...settingsWith('win-b'),
        seededCustomTTSPresetIds: ['local-qwen3'],
        customTTSServices: initialPresets,
      } as SystemSettings);

      await new Promise((r) => setTimeout(r, 15));
      releaseWinARead();
      await Promise.all([saveA, saveB]);

      expect(lockRequests).toContain('readest-settings-save');
      const finalSettings = JSON.parse(files.get(SETTINGS_FILENAME)!) as SystemSettings;
      expect(finalSettings.customTTSServices).toEqual([]);
      expect(finalSettings.customTTSDeletedIds?.['local-qwen3']).toBe(5000);
    } finally {
      if (origLocks) Object.defineProperty(navigator, 'locks', origLocks);
      else delete (navigator as { locks?: unknown }).locks;
    }
  });
});
