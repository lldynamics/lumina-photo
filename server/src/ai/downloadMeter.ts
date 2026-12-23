/** Received network bytes only. Hashing an existing file does not count as a download. */
export class DownloadMeter {
  private readonly samples: { time: number; bytes: number }[] = [];
  receivedBytes = 0;

  record(bytes: number, now = performance.now()) {
    if (bytes <= 0) return;
    this.receivedBytes += bytes;
    const last = this.samples.at(-1);
    if (last && now - last.time < 500) last.bytes += bytes;
    else this.samples.push({ time: now, bytes });
    if (this.samples.length > 6) this.samples.shift();
  }

  bytesPerSecond(now = performance.now()) {
    const active = this.samples.filter(sample => now - sample.time < 3000);
    if (!active.length) return 0;
    const seconds = Math.max(1, (now - active[0].time) / 1000);
    return Math.round(active.reduce((sum, sample) => sum + sample.bytes, 0) / seconds);
  }
}
