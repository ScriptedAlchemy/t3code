/** A codec this client may run now: its release is the one the environment serves, live. */
export interface ContextCodecPin {
  /** `<pluginId>/<localId>`. */
  readonly codecId: string;
  readonly pluginId: string;
  readonly releaseId: string;
  readonly schemaVersion: number;
  readonly generation: string;
}

/** The host takes a codec page's first answer and ignores any later one. */
export const takesContextAnswer = (settled: boolean) => !settled;

/**
 * Whether the codecs a send was prepared with still run exactly as they did: the same release with
 * the same generation. A release that reloaded, changed or left while the page read refuses the
 * send, as web's `current()` does.
 */
export const pinsStillLive = (
  used: ReadonlyArray<ContextCodecPin>,
  now: ReadonlyArray<ContextCodecPin>,
) =>
  used.every((pin) =>
    now.some(
      (live) =>
        live.codecId === pin.codecId &&
        live.releaseId === pin.releaseId &&
        live.schemaVersion === pin.schemaVersion &&
        live.generation === pin.generation,
    ),
  );

/**
 * Whether a send may carry the receipts a page prepared. It fails closed: anything but a prepared
 * answer, or an answer that lands after a release, permission or the thread changed, refuses it.
 */
export const mayCarryReceipts = (input: {
  readonly answer: "prepared" | "unavailable";
  readonly live: boolean;
}) => input.answer === "prepared" && input.live;

/**
 * Whether receipts still stand in for a draft's plugin records at the moment the send goes out:
 * only while the draft holds exactly the context they were read from.
 */
export const receiptsStillCurrent = (preparedFrom: string, draftNow: string) =>
  preparedFrom === draftNow;
