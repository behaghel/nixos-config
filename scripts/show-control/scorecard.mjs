// The annual WWTBAM pack is local data, not code or an OBS scene collection.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

export function readPack(dir) {
  const hashes = new Map(readFileSync(join(dir, 'SHA256SUMS.txt'), 'utf8').trim().split(/\r?\n/)
    .map(line => [line.slice(66), line.slice(0, 64)]));
  function verified(name) {
    const bytes = readFileSync(join(dir, name));
    if (createHash('sha256').update(bytes).digest('hex') !== hashes.get(name)) {
      throw Error(`Checksum mismatch: ${name}`);
    }
    return bytes;
  }
  const {questions, files, thresholdPercent} = JSON.parse(verified('scorecard.json'));
  const phases = ['question', 'crowd', 'result'];
  if (!questions.length || files.length !== questions.length * phases.length ||
      !Number.isFinite(thresholdPercent) || thresholdPercent < 0) throw Error('Incomplete scorecard');
  for (const [i, q] of questions.entries()) {
    if (!/^[a-z0-9-]+$/.test(q.slug)) throw Error(`Invalid slug at question ${i + 1}`);
    const error = 100 * Math.abs(q.crowd - q.benchmark) / q.benchmark;
    if (!Number.isFinite(q.crowd) || !Number.isFinite(q.benchmark) || q.benchmark <= 0 ||
        q.correct !== (error <= thresholdPercent)) throw Error(`Bad verdict: ${q.slug}`);
    for (const [offset, phase] of phases.entries()) {
      const n = i * phases.length + offset;
      const file = files[n];
      if (file !== `${String(n + 1).padStart(2, '0')}-${q.slug}-${phase}.png`) throw Error(`Unexpected card ${n + 1}`);
      const png = verified(`png/${file}`);
      if (png.length < 24 || png.toString('hex', 0, 8) !== '89504e470d0a1a0a' ||
          png.readUInt32BE(16) !== 1920 || png.readUInt32BE(20) !== 1080) throw Error(`Bad image: ${file}`);
    }
  }
  return {questions, files: files.map(f => join(dir, 'png', f))};
}
