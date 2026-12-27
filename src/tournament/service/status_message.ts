/**
 * The status message of a tournament as it stands in Discord: what it shows, what it should show, and the edits in
 * between. It knows nothing about tournaments: the service hands it a StatusView (the text, and the pictures as
 * something that can be drawn) and is told when the message is gone.
 *
 * Text and pictures go at their own pace. The text is edited at most every TEXT_DELAY_MS. A picture is only uploaded
 * when its key changed, after a short pause that lets a burst of changes become one upload, and never more than
 * IMAGE_MAX_PER_WINDOW times within IMAGE_WINDOW_MS however often players press buttons; meanwhile the text (with
 * its counts) is already up to date. A change of the kind of picture (check-in opens, the tournament starts) does
 * not wait: that happens a few times per tournament and no player can cause it.
 *
 * What is shown is only believed after the edit succeeded. A text that could not be written is tried again with the
 * next `update()`, i.e. at the latest with the next tick. Pictures that could not be drawn or uploaded are replaced
 * by the full text until they change (or somebody presses Refresh). A message that turns out to be gone, whenever
 * that is noticed, is reported through `onGone`.
 *
 * Drawing and uploading happen in timers of this class, outside every lock.
 */
import { AttachmentBuilder, Message } from 'discord.js';
import { ESTIMATE_TOLERANCE_MS, ImageFile, ImageSet } from './images';
import type { StatusPayload } from './render';
import { withTimeout } from '../../utils/timeout';

export const TEXT_DELAY_MS = 750;
/** A Refresh with nothing new to show edits the message at most this often. */
export const REFRESH_GAP_MS = 5 * 1000;
/** Changes that follow each other within this time are one upload. */
export const IMAGE_SETTLE_MS = 2 * 1000;
export const IMAGE_MIN_GAP_MS = 5 * 1000;
/** The hard limit: at most this many uploads ... */
export const IMAGE_MAX_PER_WINDOW = 6;
/** ... within any span of this length. */
export const IMAGE_WINDOW_MS = 2 * 60 * 1000;
/** Drawing takes well under a second; looking up the players' names after a restart a few. */
export const RENDER_TIMEOUT_MS = 20 * 1000;

const UNKNOWN_CHANNEL = 10003;
const UNKNOWN_MESSAGE = 10008;

/** Whether the error says that the message (or its whole channel) does not exist any more. */
export function isGone(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return code === UNKNOWN_MESSAGE || code === UNKNOWN_CHANNEL;
}

export interface StatusView {
  /** The text and the buttons: the short text that goes with the pictures, or the full one that stands alone. */
  payload(withImages: boolean): StatusPayload;
  images: ImageSet | null;
}

/** 'gone': the message does not exist any more. */
export type EditOutcome = 'done' | 'gone' | 'failed';

/** Files for one request. A new object every time: discord.js changes the arrays it is given. */
export const uploadOf = (images: ImageFile[]): { files: AttachmentBuilder[] } => ({
  files: images.map(({ name, data }) => new AttachmentBuilder(data, { name })),
});

/** Draws a set, bounded in time. null when there is nothing to show for it. Never throws. */
export async function renderImages(images: ImageSet): Promise<ImageFile[] | null> {
  try {
    const drawn = await withTimeout(images.render(), RENDER_TIMEOUT_MS, 'drawing the tournament images');
    return drawn && drawn.length > 0 ? drawn : null;
  } catch (error) {
    console.error('Could not draw the tournament images, the text is shown instead:', error);
    return null;
  }
}

export class StatusMessage {
  private message: Message | null = null;
  private view: StatusView | null = null;
  private timer: NodeJS.Timeout | null = null;
  /** Requests about the message go out one after the other. */
  private queue: Promise<unknown> = Promise.resolve();
  private busy = false;
  /** Pictures that are being drawn. Not part of the queue: the text (and its buttons) does not wait for them. */
  private drawing: Promise<void> | null = null;

  /** The last text that was written, null when that is not known (just attached, or the edit failed). */
  private shownText: string | null = null;
  private lastEditAt = 0;
  /** A failed text waits for the next update() instead of being tried again at once. */
  private textFailed = false;

  /** Whether the message has pictures (possibly from before a restart, then `shownImages` is null). */
  private attached = false;
  private shownImages: { key: string; estimate?: number } | null = null;
  /** Pictures that could not be drawn or uploaded. */
  private failedKey: string | null = null;
  /** The kind of the last pictures that were tried. */
  private triedKind: ImageSet['kind'] | null = null;
  /** When uploads were tried, oldest first; only the last IMAGE_MAX_PER_WINDOW matter. */
  private uploads: number[] = [];
  /** Since when the shown pictures are out of date. */
  private staleSince: number | null = null;

  constructor(private readonly onGone: (messageId: string) => void) {}

  get messageId(): string | null {
    return this.message?.id ?? null;
  }

  /** Works on this message from now on. Nothing happens when it is the one already. */
  attach(message: Message, shown: StatusPayload | null = null): void {
    if (this.message?.id === message.id) return;
    this.detach();
    this.message = message;
    this.attached = message.attachments.size > 0;
    this.shownText = shown ? JSON.stringify(shown) : null;
    this.lastEditAt = Date.now();
  }

  /** Lets go of the message. What was still to be shown is dropped. */
  detach(): void {
    this.clearTimer();
    this.message = null;
    this.view = null;
    this.shownText = null;
    this.textFailed = false;
    this.attached = false;
    this.shownImages = null;
    this.failedKey = null;
    this.staleSince = null;
    // `uploads` and `triedKind` stay: a message that is deleted again and again does not get around the limit.
  }

  /** What the message should show from now on. Written soon; nothing happens when it shows that already. */
  update(view: StatusView): void {
    if (!this.message) return;
    this.view = view;
    this.textFailed = false;
    this.schedule();
  }

  /**
   * Writes the text now, also when nothing changed: that is how a message is found out to be gone. Tells how it
   * went. Pressed many times it costs one edit per REFRESH_GAP_MS.
   */
  async refresh(view: StatusView): Promise<EditOutcome> {
    if (!this.message) return 'gone';
    this.view = view;
    this.failedKey = null;
    const outcome = await this.exclusively(async (): Promise<EditOutcome> => {
      const age = Date.now() - this.lastEditAt;
      if (this.textFailed && age < TEXT_DELAY_MS) return 'failed';
      // Something new is on its way already, or the message was written a moment ago.
      if (this.shownText !== null && age < (this.textDiffers() ? TEXT_DELAY_MS : REFRESH_GAP_MS)) return 'done';
      return this.writeText(true);
    });
    this.schedule();
    return outcome;
  }

  /**
   * The last state of a tournament, written now. `images` are drawn already (null: the full text). Afterwards the
   * message is left alone.
   */
  async finish(view: StatusView, images: ImageFile[] | null): Promise<EditOutcome> {
    this.clearTimer();
    this.view = null;
    return this.exclusively(async (): Promise<EditOutcome> => {
      const message = this.message;
      if (!message) return 'gone';
      if (images) {
        try {
          await message.edit({ ...view.payload(true), ...uploadOf(images), attachments: [] });
          this.attached = true;
          return 'done';
        } catch (error) {
          if (isGone(error)) return this.lost(message);
          console.error('Could not upload the final tournament image, the text is shown instead:', error);
        }
      }
      try {
        await message.edit({ ...view.payload(false), ...(this.attached ? { attachments: [] } : {}) });
        this.attached = false;
        return 'done';
      } catch (error) {
        if (isGone(error)) return this.lost(message);
        console.error('Could not write the final state of a tournament:', error);
        return 'failed';
      }
    });
  }

  /** The bot stops: a text that is waiting is written (no picture), then the message is let go. */
  async shutdown(): Promise<void> {
    this.clearTimer();
    await this.exclusively(async () => {
      if (this.message && this.view && !this.textFailed) await this.writeText(false);
    });
    this.detach();
    // What it draws is dropped, but it must not go on behind the back of the caller.
    await this.drawing;
  }

  // --- what is due -------------------------------------------------------------------------------------------------

  /** Whether the text on the message is the short one, i.e. pictures are (or will stay) attached. */
  private withImages(view: StatusView): boolean {
    return this.attached && view.images !== null && view.images.key !== this.failedKey;
  }

  private textDiffers(): boolean {
    if (!this.view) return false;
    if (this.attached && !this.withImages(this.view)) return true;
    return JSON.stringify(this.view.payload(this.withImages(this.view))) !== this.shownText;
  }

  private needsUpload(): boolean {
    const images = this.view?.images;
    if (!images || images.key === this.failedKey) return false;
    if (!this.shownImages || this.shownImages.key !== images.key) return true;
    if (images.estimate === undefined || this.shownImages.estimate === undefined) return false;
    return Math.abs(images.estimate - this.shownImages.estimate) >= ESTIMATE_TOLERANCE_MS;
  }

  /** When the pictures may be uploaded, see the limits at the top. */
  private uploadDue(): number {
    if (this.view?.images?.kind !== this.triedKind) return 0;
    const last = this.uploads[this.uploads.length - 1] ?? Number.NEGATIVE_INFINITY;
    const full = this.uploads[this.uploads.length - IMAGE_MAX_PER_WINDOW] ?? Number.NEGATIVE_INFINITY;
    return Math.max((this.staleSince ?? 0) + IMAGE_SETTLE_MS, last + IMAGE_MIN_GAP_MS, full + IMAGE_WINDOW_MS);
  }

  private schedule(): void {
    this.clearTimer();
    if (!this.message || !this.view || this.busy) return;
    const now = Date.now();
    let due = Number.POSITIVE_INFINITY;
    if (!this.textFailed && this.textDiffers()) due = Math.max(now, this.lastEditAt + TEXT_DELAY_MS);
    if (this.drawing) {
      // Looked at again when it is done.
    } else if (this.needsUpload()) {
      this.staleSince ??= now;
      due = Math.min(due, Math.max(now, this.uploadDue()));
    } else {
      this.staleSince = null;
    }
    if (due === Number.POSITIVE_INFINITY) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      if (!this.drawing && this.needsUpload() && this.uploadDue() <= Date.now()) {
        this.drawing = this.upload()
          .catch((error) => console.error('Error showing the tournament images:', error))
          .then(() => {
            this.drawing = null;
            this.schedule();
          });
        this.schedule();
        return;
      }
      void this.exclusively(async () => {
        if (!this.textFailed) await this.writeText(false);
      }).then(() => this.schedule());
    }, due - now);
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private async exclusively<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      this.busy = true;
      try {
        return await work();
      } finally {
        this.busy = false;
      }
    });
    this.queue = run.catch(() => undefined);
    return run;
  }

  // --- the edits ---------------------------------------------------------------------------------------------------

  private async upload(): Promise<void> {
    const message = this.message;
    const images = this.view?.images;
    if (!message || !images) return;
    this.triedKind = images.kind;
    this.staleSince = null;
    this.uploads = [...this.uploads, Date.now()].slice(-IMAGE_MAX_PER_WINDOW);

    const drawn = await renderImages(images);
    await this.exclusively(() => this.putImages(message, images, drawn));
  }

  private async putImages(message: Message, images: ImageSet, drawn: ImageFile[] | null): Promise<void> {
    // Meanwhile the tournament went on: the newest text goes with the pictures, unless they are of another phase.
    if (this.message !== message || !this.view) return;
    if (this.view.images?.kind !== images.kind) return;
    if (drawn) {
      const payload = this.view.payload(true);
      this.lastEditAt = Date.now();
      try {
        // `attachments: []` drops the old files.
        await message.edit({ ...payload, ...uploadOf(drawn), attachments: [] });
        if (this.message !== message) return;
        this.attached = true;
        this.shownImages = { key: images.key, estimate: images.estimate };
        this.shownText = JSON.stringify(payload);
        return;
      } catch (error) {
        if (isGone(error)) {
          this.lost(message);
          return;
        }
        console.error('Could not upload the tournament images, the text is shown instead:', error);
      }
    }
    this.failedKey = images.key;
    await this.writeText(false);
  }

  /** `force`: also when the message shows this text already. */
  private async writeText(force: boolean): Promise<EditOutcome> {
    const { message, view } = this;
    if (!message || !view) return this.message ? 'done' : 'gone';
    const withImages = this.withImages(view);
    const drop = this.attached && !withImages;
    const payload = view.payload(withImages);
    const text = JSON.stringify(payload);
    if (!force && !drop && text === this.shownText) return 'done';
    this.lastEditAt = Date.now();
    try {
      await message.edit(drop ? { ...payload, attachments: [] } : { ...payload });
    } catch (error) {
      if (isGone(error)) return this.lost(message);
      console.error('Could not update the status message of a tournament:', error);
      if (this.message === message) {
        this.shownText = null;
        this.textFailed = true;
      }
      return 'failed';
    }
    if (this.message !== message) return 'done';
    this.shownText = text;
    this.textFailed = false;
    if (drop) {
      this.attached = false;
      this.shownImages = null;
    }
    return 'done';
  }

  private lost(message: Message): EditOutcome {
    console.log(`The status message ${message.id} of a tournament is gone`);
    if (this.message === message) this.detach();
    this.onGone(message.id);
    return 'gone';
  }
}
