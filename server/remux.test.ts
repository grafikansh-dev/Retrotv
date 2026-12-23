import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { isFfmpegAvailable, remuxMkvLossless } from './remux.ts';

test('remuxMkvLossless copies H.264 stream from MKV to MP4 without re-encoding', async (t) => {
  const available = await isFfmpegAvailable();
  if (!available) {
    t.skip('ffmpeg not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-remux-'));
  const srcMkv = path.join(tmpDir, 'sample.mkv');
  const outMp4 = path.join(tmpDir, 'sample.mp4');

  try {
    const gen = spawnSync('ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=blue:s=320x180:d=2:r=24',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
      srcMkv,
    ]);
    if (gen.status !== 0) {
      t.skip('libx264 encoder not available in test container');
      return;
    }

    const res = await remuxMkvLossless(srcMkv, outMp4);
    assert.deepEqual(res, { ok: true });
    assert.ok(fs.existsSync(outMp4));
    assert.ok(fs.existsSync(srcMkv), 'original MKV must be preserved');

    const probe = spawnSync('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_name,width,height',
      '-of', 'csv=p=0',
      outMp4,
    ], { encoding: 'utf8' });
    assert.equal(probe.status, 0);
    assert.equal(probe.stdout.trim(), 'h264,320,180');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
