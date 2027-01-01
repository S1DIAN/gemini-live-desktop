// WebView2 has native typed-array codecs. Node 24 uses Buffer instead.
export function encodeMedia(buffer: ArrayBuffer): string {
  return typeof Buffer === "undefined"
    ? (new Uint8Array(buffer) as Uint8Array & { toBase64(): string }).toBase64()
    : Buffer.from(buffer).toString("base64");
}

export function decodeMedia(data: string): Uint8Array {
  return typeof Buffer === "undefined"
    ? (Uint8Array as typeof Uint8Array & { fromBase64(value: string): Uint8Array }).fromBase64(data)
    : Buffer.from(data, "base64");
}
