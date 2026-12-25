import { randomBytes } from 'node:crypto';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

const KEEP_MS = 24 * 60 * 60 * 1000;

/** Cart screenshots, reachable for a day by a link nobody can guess. */
export class Shots {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, 'shots');
  }

  async save(png: Buffer): Promise<string> {
    await mkdir(this.dir, { recursive: true });
    await this.sweep();
    const id = randomBytes(24).toString('hex');
    await writeFile(join(this.dir, `${id}.png`), png, { mode: 0o600 });
    return id;
  }

  async read(id: string, now = Date.now()): Promise<Buffer | null> {
    if (!/^[0-9a-f]{48}$/.test(id)) return null;
    const file = join(this.dir, `${id}.png`);
    try {
      return now - (await stat(file)).mtimeMs > KEEP_MS ? null : await readFile(file);
    } catch {
      return null;
    }
  }

  private async sweep(): Promise<void> {
    for (const name of await readdir(this.dir)) {
      const file = join(this.dir, name);
      const { mtimeMs } = await stat(file).catch(() => ({ mtimeMs: Date.now() }));
      if (Date.now() - mtimeMs > KEEP_MS) await unlink(file).catch(() => undefined);
    }
  }
}
