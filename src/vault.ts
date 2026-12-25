import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface Login {
  username: string;
  password: string;
}

/** Which login: a company's, by name, and only for the site it was saved for. */
export interface LoginRef {
  companyId: number;
  loginName: string;
  domain: string;
}

const idOf = (ref: LoginRef) => `${ref.companyId}|${ref.loginName}|${ref.domain}`;

/**
 * Supplier logins, encrypted one by one with AES-256-GCM in one file. Company, name and site are
 * part of what is authenticated, so an entry copied under another key does not open.
 * ponytail: a file, so one instance of this service; move to a managed vault to run several.
 */
export class Vault {
  private readonly file: string;
  private readonly key: Buffer;
  private entries: Record<string, string> | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, encryptionKeyHex: string) {
    this.file = join(dataDir, 'logins.json');
    this.key = Buffer.from(encryptionKeyHex, 'hex');
  }

  async find(ref: LoginRef): Promise<Login | null> {
    const sealed = (await this.load())[idOf(ref)];
    return sealed ? this.open(idOf(ref), sealed) : null;
  }

  /** The sites a company has a login for. Never the logins. */
  async domains(companyId: number): Promise<string[]> {
    return Object.keys(await this.load())
      .filter((id) => id.startsWith(`${companyId}|`))
      .map((id) => id.split('|')[2]!);
  }

  save(ref: LoginRef, login: Login): Promise<void> {
    return this.change((entries) => {
      entries[idOf(ref)] = this.seal(idOf(ref), login);
    });
  }

  async remove(ref: LoginRef): Promise<boolean> {
    let found = false;
    await this.change((entries) => {
      found = idOf(ref) in entries;
      delete entries[idOf(ref)];
    });
    return found;
  }

  /** One write at a time, through a temporary file, so a crash never leaves half a file. */
  private change(edit: (entries: Record<string, string>) => void): Promise<void> {
    const next = this.queue.then(async () => {
      const entries = { ...(await this.load()) };
      edit(entries);
      await mkdir(join(this.file, '..'), { recursive: true });
      await writeFile(`${this.file}.tmp`, JSON.stringify(entries), { mode: 0o600 });
      await rename(`${this.file}.tmp`, this.file);
      this.entries = entries;
    });
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<Record<string, string>> {
    if (this.entries) return this.entries;
    const text = await readFile(this.file, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return '{}';
      throw error;
    });
    return (this.entries = JSON.parse(text) as Record<string, string>);
  }

  private seal(id: string, login: Login): string {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key, iv).setAAD(Buffer.from(id));
    const body = Buffer.concat([cipher.update(JSON.stringify(login), 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64');
  }

  private open(id: string, sealed: string): Login {
    const raw = Buffer.from(sealed, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', this.key, raw.subarray(0, 12))
      .setAAD(Buffer.from(id))
      .setAuthTag(raw.subarray(12, 28));
    const body = Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]);
    return JSON.parse(body.toString('utf8')) as Login;
  }
}
