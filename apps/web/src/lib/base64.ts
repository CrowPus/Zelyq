/**
 * A `File`'s bytes as base64 — shared between the chat composer's
 * attachments, the Apps page's box and the Settings page's skill upload.
 * In its own module, with no imports, so a page that only uploads does not
 * load the schemas `files.ts` needs.
 *
 * Chunked rather than one `String.fromCharCode(...bytes)` call: spreading
 * every byte of a large file into that call at once blows the call stack.
 */
export async function fileToBase64(file: Blob): Promise<string> {
  const bytes = new Uint8Array(await file.arrayBuffer());
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}
