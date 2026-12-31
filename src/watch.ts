import type { Shop } from './shop.ts';

const FRAME_MS = 700;
/** How long a finished job can still be looked at. */
const KEEP_MS = 120_000;
const MAX_STEPS = 20;

/** `id` is made up by the caller and can't be guessed; `viewer` is the one person it is for. */
export interface WatchRequest {
  id: string;
  viewer: string;
}

export interface WatchView {
  /** Base64 JPEG. Null when there is nothing newer than the frame the caller has. */
  picture: string | null;
  frame: number;
  /** The page holds the saved login right now, so it is not shown. */
  hidden: boolean;
  steps: string[];
  ended: boolean;
}

/** One job as the person who asked for it watches it. Nothing is written to disk. */
export class Watch {
  readonly viewer: string;
  private shop: Shop | null = null;
  private steps: string[] = [];
  private picture: string | null = null;
  private frame = 0;
  private hidden = false;
  private ended = false;
  private takenAt = 0;
  private taking: Promise<void> | null = null;

  constructor(viewer: string) {
    this.viewer = viewer;
  }

  say = (step: string): void => {
    this.steps = [...this.steps, step.replace(/\s+/g, ' ').trim().slice(0, 100)].slice(-MAX_STEPS);
  };

  show(shop: Shop): void {
    this.shop = shop;
  }

  /** The page as the job left it, for somebody who was watching. */
  async last(): Promise<void> {
    await this.taking;
    if (this.takenAt) await this.take();
  }

  end(): void {
    this.shop = null;
    this.ended = true;
  }

  /** Pictures are taken only when asked for, so a job nobody watches costs nothing. */
  async view(after?: number): Promise<WatchView> {
    if (after !== undefined && Date.now() - this.takenAt >= FRAME_MS) await this.take();
    const { frame, hidden, steps, ended } = this;
    const isNew = after !== undefined && frame !== after && !hidden;
    return { picture: isNew ? this.picture : null, frame, hidden, steps, ended };
  }

  private take(): Promise<void> {
    this.taking ??= this.glance().finally(() => (this.taking = null));
    return this.taking;
  }

  private async glance(): Promise<void> {
    if (!this.shop) return;
    this.takenAt = Date.now();
    try {
      const jpeg = await this.shop.glance();
      this.hidden = jpeg === null;
      if (!jpeg) return;
      this.picture = jpeg.toString('base64');
      this.frame++;
    } catch {
      // Between two pages. The last picture stands.
    }
  }
}

export class Watches {
  private readonly open = new Map<string, Watch>();

  start({ id, viewer }: WatchRequest): Watch {
    const watch = new Watch(viewer);
    this.open.set(id, watch);
    return watch;
  }

  end(id: string): void {
    this.open.get(id)?.end();
    setTimeout(() => this.open.delete(id), KEEP_MS).unref();
  }

  /** Null for an id that is unknown, over, or somebody else's. */
  async view(id: string, viewer: string, after?: number): Promise<WatchView | null> {
    const watch = this.open.get(id);
    return watch?.viewer === viewer ? watch.view(after) : null;
  }
}
