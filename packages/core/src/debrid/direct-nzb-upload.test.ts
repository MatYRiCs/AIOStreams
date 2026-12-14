import { afterEach, before, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
// Load the core entry point first; debrid services and builtins share an import graph.
import '../index.js';
import { settingsStore } from '../config/index.js';
import { SettingsRepository } from '../db/repositories/settings.js';
import {
  appConfig,
  downloadManager,
  GrabHttpError,
  NotAnNzbError,
  NzbTooLargeError,
} from '../utils/index.js';
import { toNzbFile, hashNzbUrl, maybeGrabNzbForDirectUpload } from './utils.js';
import { DebridError, FileInfoSchema, PlaybackInfoSchema } from './base.js';
import { TorboxDebridService } from './torbox.js';
import { StremThruService } from './stremthru.js';
import { NewznabPreset } from '../presets/newznab.js';
import { NZBHydraPreset } from '../presets/nzbhydra.js';
import { NewznabAddon } from '../builtins/newznab/addon.js';

const SAMPLE_NZB = Buffer.from(
  '<?xml version="1.0" encoding="UTF-8"?><nzb xmlns="http://www.newzbin.com/DTD/2003/nzb"></nzb>',
  'utf8'
);
const NZB_URL = 'https://indexer.example/api?t=get&id=12345&apikey=secret';

let originalUploadEnabled = false;
const originalGrabNzb = downloadManager.grabNzb.bind(downloadManager);

function setUploadEnabled(value: boolean) {
  (
    appConfig.builtins.debrid as { uploadNzbDirectlyEnabled: boolean }
  ).uploadNzbDirectlyEnabled = value;
}

before(async () => {
  mock.method(SettingsRepository, 'getAll', async () => []);
  mock.method(SettingsRepository, 'getVersion', async () => 0);
  await settingsStore.initialise();
  originalUploadEnabled = appConfig.builtins.debrid.uploadNzbDirectlyEnabled;
});

afterEach(() => {
  setUploadEnabled(originalUploadEnabled);
  downloadManager.grabNzb = originalGrabNzb;
});

describe('toNzbFile', () => {
  it('creates an application/x-nzb File with .nzb suffix and exact bytes', async () => {
    const backing = Buffer.from('xxHELLOyy', 'utf8');
    const slice = backing.subarray(2, 7);
    const f = toNzbFile(slice, 'My/Release');
    assert.ok(f instanceof File);
    assert.equal(f.name, 'My_Release.nzb');
    assert.equal(f.type, 'application/x-nzb');
    assert.equal(await f.text(), 'HELLO');

    const alreadyNamed = toNzbFile(slice, 'Already.NZB');
    assert.equal(alreadyNamed.name, 'Already.NZB');

    const fallback = toNzbFile(slice, '');
    assert.equal(fallback.name, 'download.nzb');
  });
});

describe('maybeGrabNzbForDirectUpload', () => {
  it('returns null without grabbing when global setting is disabled', async () => {
    setUploadEnabled(false);
    let called = false;
    downloadManager.grabNzb = async () => {
      called = true;
      return SAMPLE_NZB;
    };

    const result = await maybeGrabNzbForDirectUpload(NZB_URL, true);
    assert.equal(result, null);
    assert.equal(called, false);
  });

  it('returns null without grabbing when indexer did not request direct upload', async () => {
    setUploadEnabled(true);
    let called = false;
    downloadManager.grabNzb = async () => {
      called = true;
      return SAMPLE_NZB;
    };

    assert.equal(await maybeGrabNzbForDirectUpload(NZB_URL, false), null);
    assert.equal(await maybeGrabNzbForDirectUpload(NZB_URL, undefined), null);
    assert.equal(called, false);
  });

  it('grabs the NZB via downloadManager.grabNzb and forwards AbortSignal', async () => {
    setUploadEnabled(true);
    const controller = new AbortController();
    let seenUrl: string | undefined;
    let seenSignal: AbortSignal | undefined;

    downloadManager.grabNzb = async (url, opts) => {
      seenUrl = url;
      seenSignal = opts?.signal;
      return SAMPLE_NZB;
    };

    const buf = await maybeGrabNzbForDirectUpload(
      NZB_URL,
      true,
      controller.signal
    );
    assert.equal(seenUrl, NZB_URL);
    assert.equal(seenSignal, controller.signal);
    assert.deepEqual(buf, SAMPLE_NZB);
  });

  it('maps NotAnNzbError, NzbTooLargeError, and GrabHttpError to DebridError', async () => {
    setUploadEnabled(true);

    downloadManager.grabNzb = async () => {
      throw new NotAnNzbError('HTML page');
    };
    await assert.rejects(
      () => maybeGrabNzbForDirectUpload(NZB_URL, true),
      (err: unknown) =>
        err instanceof DebridError &&
        err.statusCode === 502 &&
        err.type === 'upstream_error'
    );

    downloadManager.grabNzb = async () => {
      throw new NzbTooLargeError(50_000_000, 10_000_000);
    };
    await assert.rejects(
      () => maybeGrabNzbForDirectUpload(NZB_URL, true),
      (err: unknown) => err instanceof DebridError && err.statusCode === 413
    );

    downloadManager.grabNzb = async () => {
      throw new GrabHttpError(403, 'Forbidden');
    };
    await assert.rejects(
      () => maybeGrabNzbForDirectUpload(NZB_URL, true),
      (err: unknown) => err instanceof DebridError && err.statusCode === 403
    );
  });

  it('rethrows abort errors unchanged when signal is aborted', async () => {
    setUploadEnabled(true);
    const controller = new AbortController();
    const abortErr = new Error('aborted');
    controller.abort(abortErr);

    downloadManager.grabNzb = async () => {
      throw abortErr;
    };

    await assert.rejects(
      () => maybeGrabNzbForDirectUpload(NZB_URL, true, controller.signal),
      (err: unknown) => err === abortErr
    );
  });
});

describe('NewznabPreset & NZBHydraPreset uploadNzbDirectly option', () => {
  for (const [name, Preset] of [
    ['NewznabPreset', NewznabPreset],
    ['NZBHydraPreset', NZBHydraPreset],
  ] as const) {
    it(`${name} gates uploadNzbDirectly behind uploadNzbDirectlyEnabled`, () => {
      setUploadEnabled(false);
      assert.equal(
        Preset.METADATA.OPTIONS.some((o) => o.id === 'uploadNzbDirectly'),
        false
      );

      setUploadEnabled(true);
      const ids = Preset.METADATA.OPTIONS.map((o) => o.id);
      const proxyIdx = ids.indexOf('proxyAuth');
      const uploadIdx = ids.indexOf('uploadNzbDirectly');
      assert.ok(proxyIdx >= 0);
      assert.equal(uploadIdx, proxyIdx + 1);
    });
  }
});

describe('NewznabAddon direct NZB upload tagging', () => {
  function createAddon(uploadNzbDirectly: boolean) {
    const addon = new NewznabAddon({
      url: 'https://indexer.example/api',
      apiKey: 'test-key',
      services: [{ id: 'torbox', credential: 'tb-key' }],
      uploadNzbDirectly,
    });
    (addon as any).getSearchMetadata = async () => ({
      primaryTitle: 'Test Movie',
      titles: ['Test Movie'],
      type: 'movie',
    });
    (addon as any).performSearch = async () => ({
      results: [
        {
          title: 'Test.Movie.2025.1080p',
          enclosure: [
            {
              url: NZB_URL,
              type: 'application/x-nzb',
              length: 1024,
            },
          ],
          size: 1024,
        },
      ],
      meta: {
        searchType: 'id',
        capabilities: { server: { title: 'TestIndexer' } },
      },
    });
    return addon;
  }

  it('sets uploadDirectly=true and preserves raw URL when enabled', async () => {
    setUploadEnabled(true);
    const addon = createAddon(true);
    const nzbs = await (addon as any)._searchNzbs({
      type: 'movie',
      id: 'tt1234567',
    });
    assert.equal(nzbs.length, 1);
    assert.equal(nzbs[0].nzb, NZB_URL);
    assert.equal(nzbs[0].uploadDirectly, true);
  });

  it('does not set uploadDirectly when global toggle is disabled', async () => {
    setUploadEnabled(false);
    const addon = createAddon(true);
    const nzbs = await (addon as any)._searchNzbs({
      type: 'movie',
      id: 'tt1234567',
    });
    assert.equal(nzbs.length, 1);
    assert.equal(nzbs[0].nzb, NZB_URL);
    assert.equal(nzbs[0].uploadDirectly, undefined);
  });
});

describe('UsenetInfoSchema & PlaybackInfoSchema', () => {
  it('preserves uploadDirectly flag through schema parsing', () => {
    const parsedFileInfo = FileInfoSchema.parse({
      type: 'usenet',
      hash: 'abc123',
      nzb: NZB_URL,
      uploadDirectly: true,
    });
    assert.equal(parsedFileInfo.type, 'usenet');
    assert.equal(parsedFileInfo.uploadDirectly, true);

    const parsedPlaybackInfo = PlaybackInfoSchema.parse({
      type: 'usenet',
      hash: 'abc123',
      nzb: NZB_URL,
      uploadDirectly: true,
    });
    assert.equal(parsedPlaybackInfo.type, 'usenet');
    assert.equal(parsedPlaybackInfo.uploadDirectly, true);
  });
});

describe('TorboxDebridService.addNzb', () => {
  function makeTorboxService() {
    const service = new TorboxDebridService({ token: 'fake-token' });
    const calls: Array<{ apiVersion: string; body: Record<string, unknown> }> =
      [];
    (service as any).torboxApi = {
      usenet: {
        createUsenetDownload: async (
          apiVersion: string,
          body: Record<string, unknown>
        ) => {
          calls.push({ apiVersion, body });
          return {
            data: { data: { usenetdownloadId: 42 } },
            metadata: { status: 200, statusText: 'OK', headers: {} },
          };
        },
      },
    };
    (service as any).listNzbs = async () => [
      {
        id: '42',
        hash: 'abc',
        name: 'Test.Release',
        status: 'downloaded',
        files: [],
      },
    ];
    return { service, calls };
  }

  it('uploads raw NZB File with .nzb filename and application/x-nzb when uploadDirectly is enabled', async () => {
    setUploadEnabled(true);
    const controller = new AbortController();
    let grabbedSignal: AbortSignal | undefined;
    downloadManager.grabNzb = async (_url, opts) => {
      grabbedSignal = opts?.signal;
      return SAMPLE_NZB;
    };

    const { service, calls } = makeTorboxService();
    const download = await service.addNzb(
      NZB_URL,
      'Test.Release',
      true,
      controller.signal
    );

    assert.equal(download.id, '42');
    assert.equal(grabbedSignal, controller.signal);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].apiVersion, 'v1');
    assert.equal(calls[0].body.name, 'Test.Release');
    assert.equal(calls[0].body.link, undefined);
    assert.ok(calls[0].body.file instanceof File);
    const uploaded = calls[0].body.file as File;
    assert.equal(uploaded.name, 'Test.Release.nzb');
    assert.equal(uploaded.type, 'application/x-nzb');
    assert.equal(await uploaded.text(), SAMPLE_NZB.toString('utf8'));
  });

  it('passes NZB link when uploadDirectly is false', async () => {
    setUploadEnabled(true);
    let grabbed = false;
    downloadManager.grabNzb = async () => {
      grabbed = true;
      return SAMPLE_NZB;
    };

    const { service, calls } = makeTorboxService();
    await service.addNzb(NZB_URL, 'Test.Release.nzb', false);

    assert.equal(grabbed, false);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.link, NZB_URL);
    assert.equal(calls[0].body.file, undefined);
  });

  it('remembers URL hash -> TorBox file hash alias so subsequent checkNzbs reports cached', async () => {
    setUploadEnabled(true);
    const aliasNzbUrl =
      'https://indexer.example/getnzb/unique-alias-test.nzb?i=1&r=secret';
    const urlHash = hashNzbUrl(aliasNzbUrl, false);
    const fileHash = 'deadbeefcafe1234567890abcdef1234';

    downloadManager.grabNzb = async () => SAMPLE_NZB;

    const { service } = makeTorboxService();
    const checkedBatches: string[][] = [];
    (service as any).torboxApi.usenet.createUsenetDownload = async () => ({
      data: { data: { usenetdownloadId: 77, hash: fileHash } },
      metadata: { status: 200, statusText: 'OK', headers: {} },
    });
    (service as any).torboxApi.usenet.getUsenetCachedAvailability = async (
      _apiVersion: string,
      params: { hashes: string[] }
    ) => {
      checkedBatches.push(params.hashes);
      return {
        data: {
          success: true,
          data: [
            {
              hash: fileHash,
              size: 1024,
              files: [{ id: 1, shortName: 'Movie.mkv', size: 1024 }],
            },
          ],
        },
        metadata: { status: 200, statusText: 'OK', headers: {} },
      };
    };

    await service.addNzb(aliasNzbUrl, 'Movie', true);

    // First checkNzbs queries TorBox using the file-content hash and maps back to urlHash
    const first = await service.checkNzbs([{ name: 'Movie', hash: urlHash }]);
    assert.deepEqual(checkedBatches, [[fileHash]]);
    assert.equal(first.length, 1);
    assert.equal(first[0].hash, urlHash);
    assert.equal(first[0].status, 'cached');
    assert.equal(first[0].files?.[0]?.name, 'Movie.mkv');

    // Second checkNzbs hits instantAvailabilityCache and still maps back to urlHash
    const second = await service.checkNzbs([{ name: 'Movie', hash: urlHash }]);
    assert.equal(checkedBatches.length, 1);
    assert.equal(second.length, 1);
    assert.equal(second[0].hash, urlHash);
    assert.equal(second[0].status, 'cached');
  });

  it('marks direct-uploaded and manually-uploaded NZBs in TorBox library as cached+library even when checkcached returns empty', async () => {
    setUploadEnabled(true);
    const directUrl =
      'https://indexer.example/getnzb/owned-direct.nzb?i=1&r=secret';
    const directUrlHash = hashNzbUrl(directUrl, false);
    const directFileHash = 'feedface00112233445566778899aabb';
    const manualUrl =
      'https://indexer.example/getnzb/owned-manual.nzb?i=1&r=secret';
    const manualUrlHash = hashNzbUrl(manualUrl, false);

    downloadManager.grabNzb = async () => SAMPLE_NZB;

    const { service } = makeTorboxService();
    (service as any).torboxApi.usenet.createUsenetDownload = async () => ({
      data: { data: { usenetdownloadId: 88, hash: directFileHash } },
      metadata: { status: 200, statusText: 'OK', headers: {} },
    });
    (service as any).torboxApi.usenet.getUsenetCachedAvailability =
      async () => ({
        data: { success: true, data: [] },
        metadata: { status: 200, statusText: 'OK', headers: {} },
      });
    (service as any).listNzbs = async () => [
      {
        id: 88,
        hash: directFileHash,
        name: 'Clayface.2026.2160p-Kitsune',
        status: 'downloaded',
      },
      {
        id: 89,
        hash: 'manualfilehash999',
        name: 'Manual.Upload.2026.2160p-GROUP',
        status: 'downloaded',
      },
    ];

    await service.addNzb(directUrl, 'Clayface.2026.2160p-Kitsune', true);

    const results = await service.checkNzbs(
      [
        { name: 'Different.Title', hash: directUrlHash },
        { name: 'Manual.Upload.2026.2160p-GROUP', hash: manualUrlHash },
      ],
      true
    );

    const byHash = new Map(results.map((r) => [r.hash, r]));
    assert.equal(byHash.get(directUrlHash)?.status, 'cached');
    assert.equal(byHash.get(directUrlHash)?.library, true);
    assert.equal(byHash.get(manualUrlHash)?.status, 'cached');
    assert.equal(byHash.get(manualUrlHash)?.library, true);
  });
});

describe('StremThruService.addNzb', () => {
  function makeStremThruService() {
    const service = new StremThruService({
      serviceName: 'stremthru_newz',
      stremthru: { baseUrl: 'http://stremthru.test', token: 'fake' },
      capabilities: { torrents: false, usenet: true },
    });
    const calls: Array<Record<string, unknown>> = [];
    (service as any).stremthru = {
      store: {
        addNewz: async (body: Record<string, unknown>) => {
          calls.push(body);
          return { data: { id: 'nzb-1', hash: 'h1', status: 'downloaded' } };
        },
      },
    };
    (service as any).getNzb = async () => ({
      id: 'nzb-1',
      hash: 'h1',
      name: 'Test.Release',
      status: 'downloaded',
      files: [],
    });
    return { service, calls };
  }

  it('uploads a File with application/x-nzb when uploadDirectly is enabled', async () => {
    setUploadEnabled(true);
    downloadManager.grabNzb = async () => SAMPLE_NZB;

    const { service, calls } = makeStremThruService();
    const download = await service.addNzb(NZB_URL, 'Test.Release.nzb', true);

    assert.equal(download.id, 'nzb-1');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].link, undefined);
    assert.ok(calls[0].file instanceof File);
    const uploaded = calls[0].file as File;
    assert.equal(uploaded.name, 'Test.Release.nzb');
    assert.equal(uploaded.type, 'application/x-nzb');
    assert.equal(await uploaded.text(), SAMPLE_NZB.toString('utf8'));
  });

  it('passes link when uploadDirectly is false', async () => {
    setUploadEnabled(true);
    const { service, calls } = makeStremThruService();
    await service.addNzb(NZB_URL, 'Test.Release.nzb', false);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].link, NZB_URL);
    assert.equal(calls[0].file, undefined);
  });
});
