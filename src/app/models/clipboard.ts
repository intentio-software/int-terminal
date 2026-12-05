/**
 * Turning a pasted image into something a terminal can carry.
 *
 * A terminal is a stream of bytes with no idea what a picture is, so an image
 * on the clipboard has to become a path on disk before it can be handed to
 * whatever is running in the tab. Writing the file is Rust's job; this is the
 * part worth testing on its own.
 */

/** The file extension an image of this type should be saved under. */
export function imageExtension(mime: string): string {
  const kind = mime.trim().toLowerCase().split(";")[0];
  switch (kind) {
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    case "image/gif":
      return "gif";
    case "image/webp":
      return "webp";
    case "image/tiff":
      return "tiff";
    default:
      // A screenshot is a PNG, and so is anything the webview converts for
      // us. Guessing png for the rest is better than refusing to paste.
      return "png";
  }
}

/**
 * Bytes to base64, the long way round.
 *
 * `btoa(String.fromCharCode(...bytes))` is the short way and it throws on a
 * screenshot: spreading a million-element array into a call blows the
 * argument limit. Chunked, it is a few milliseconds and never fails.
 */
export function toBase64(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let binary = "";
  for (let at = 0; at < bytes.length; at += CHUNK) {
    binary += String.fromCharCode(...bytes.subarray(at, at + CHUNK));
  }
  return btoa(binary);
}

/**
 * The image on a paste, if there is one.
 *
 * Text wins when the clipboard holds both, because the clipboard usually
 * holds both: copying from a page leaves text alongside a rendering of it,
 * and somebody pasting into a shell means the text. Only when there is no
 * text at all is the paste about the picture.
 */
export function imageOnPaste(data: DataTransfer | null): File | null {
  if (!data || data.getData("text/plain")) {
    return null;
  }
  const file = Array.from(data.files ?? []).find((one) => one.type.startsWith("image/"));
  if (file) {
    return file;
  }
  // Safari reports some pastes through items rather than files. getAsFile has
  // to be called while the event is still being handled, which is why this is
  // all synchronous.
  for (const item of Array.from(data.items ?? [])) {
    if (item.kind === "file" && item.type.startsWith("image/")) {
      const got = item.getAsFile();
      if (got) {
        return got;
      }
    }
  }
  return null;
}
