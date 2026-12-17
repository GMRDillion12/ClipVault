import type { Clip, ClipDTO } from "../types.ts";

/**
 * Decide what a clip should look like after a sync round trip.
 * Pure function (no database) so it is easy to test: see test/merge.test.ts.
 *
 * @param local          what this device has now (undefined if it doesn't have the clip)
 * @param pushedVersion  updatedAt of the version we just sent to the server, if we sent one
 * @param remote         the server's copy that came back, if any
 * @returns the clip to store, or undefined to leave things as they are
 */
export function resolveClip(local: Clip | undefined, pushedVersion: number | undefined, remote: ClipDTO | undefined): Clip | undefined {
  let result = local;

  // The server has seen exactly the version we sent, so it's no longer "dirty".
  // (If the user edited it again while the request was in flight, updatedAt differs and it stays dirty.)
  if (result && pushedVersion !== undefined && result.updatedAt === pushedVersion && result.dirty) {
    result = { ...result, dirty: 0 };
  }

  // Take the server's copy if it's at least as new as ours.
  if (remote && (!result || remote.updatedAt >= result.updatedAt)) {
    result = { ...remote, dirty: 0 };
  }

  return result === local ? undefined : result;
}

/** Local edits must always look newer than the version they replace, even if the clock is behind. */
export const nextVersion = (previous: number, now = Date.now()) => Math.max(now, previous + 1);
