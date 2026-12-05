import { describe, expect, it } from "vitest";

import { imageExtension, imageOnPaste, toBase64 } from "./clipboard";

/** Just enough of a DataTransfer to paste with. */
function transfer(options: { text?: string; files?: File[]; items?: File[] }): DataTransfer {
  const items = (options.items ?? []).map((file) => ({
    kind: "file",
    type: file.type,
    getAsFile: () => file
  }));
  return {
    getData: (kind: string) => (kind === "text/plain" ? (options.text ?? "") : ""),
    files: options.files ?? [],
    items
  } as unknown as DataTransfer;
}

function png(name = "shot.png"): File {
  return new File([new Uint8Array([137, 80, 78, 71])], name, { type: "image/png" });
}

describe("imageExtension", () => {
  it("names the ones a clipboard actually produces", () => {
    expect(imageExtension("image/png")).toBe("png");
    expect(imageExtension("image/jpeg")).toBe("jpg");
    expect(imageExtension("image/gif")).toBe("gif");
    expect(imageExtension("image/tiff")).toBe("tiff");
  });

  it("ignores the parameters a mime type can carry", () => {
    expect(imageExtension("image/jpeg; charset=binary")).toBe("jpg");
  });

  it("falls back to png rather than refusing", () => {
    expect(imageExtension("image/something-new")).toBe("png");
  });
});

describe("toBase64", () => {
  it("round-trips", () => {
    const bytes = new Uint8Array([0, 1, 2, 250, 251, 255]);
    expect(Uint8Array.from(atob(toBase64(bytes)), (c) => c.charCodeAt(0))).toEqual(bytes);
  });

  it("survives a screenshot", () => {
    // The short way round - spreading the array into fromCharCode - throws on
    // anything this size, which is every screenshot.
    const bytes = new Uint8Array(400_000).map((_, at) => at % 256);
    expect(toBase64(bytes).length).toBeGreaterThan(500_000);
  });
});

describe("imageOnPaste", () => {
  it("finds an image pasted on its own", () => {
    expect(imageOnPaste(transfer({ files: [png()] }))?.name).toBe("shot.png");
  });

  it("finds one offered through items instead of files", () => {
    expect(imageOnPaste(transfer({ items: [png("from-items.png")] }))?.name).toBe("from-items.png");
  });

  it("leaves a text paste alone", () => {
    // Copying from a page leaves both on the clipboard, and somebody pasting
    // into a shell means the text.
    expect(imageOnPaste(transfer({ text: "npm test", files: [png()] }))).toBeNull();
  });

  it("is nothing to do when there is nothing there", () => {
    expect(imageOnPaste(null)).toBeNull();
    expect(imageOnPaste(transfer({}))).toBeNull();
  });
});
