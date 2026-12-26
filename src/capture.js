// Film and image export with a transparent background.

const TABLE = Uint32Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(b) { let c = 0xffffffff; for (let i = 0; i < b.length; i++) c = TABLE[(c ^ b[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }

/** ZIP without compression (PNG is compressed already). files: [{ name, data: Uint8Array }] */
export function zip(files) {
  const parts = [], central = [];
  let offset = 0, size = 0;
  for (const { name, data } of files) {
    const id = new TextEncoder().encode(name), crc = crc32(data);
    const head = (signature, length, shift) => {
      const v = new DataView(new ArrayBuffer(length));
      v.setUint32(0, signature, true);
      if (shift) v.setUint16(4, 20, true);
      v.setUint16(4 + shift, 20, true); v.setUint16(6 + shift, 0x0800, true); v.setUint16(12 + shift, 0x21, true);
      v.setUint32(14 + shift, crc, true); v.setUint32(18 + shift, data.length, true); v.setUint32(22 + shift, data.length, true); v.setUint16(26 + shift, id.length, true);
      return v;
    };
    parts.push(head(0x04034b50, 30, 0).buffer, id, data);
    const c = head(0x02014b50, 46, 2);
    c.setUint32(42, offset, true);
    central.push(c.buffer, id);
    offset += 30 + id.length + data.length; size += 46 + id.length;
  }
  if (offset > 0xffffffff) throw new Error('The image sequence is larger than 4 GB');
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true); end.setUint32(12, size, true); end.setUint32(16, offset, true);
  return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
}

export const png = (canvas) => new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('The image is too large'))), 'image/png'));

/** WebM with alpha channel. Chrome and Edge keep the transparency in VP9 and VP8. */
export function webm(canvas, fps, megabits) {
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8'].find((t) => globalThis.MediaRecorder?.isTypeSupported(t));
  if (!type) throw new Error('This browser cannot record WebM. Use Chrome or Edge, or the PNG sequence.');
  const recorder = new MediaRecorder(canvas.captureStream(fps), { mimeType: type, videoBitsPerSecond: megabits * 1e6 });
  const chunks = [];
  recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
  recorder.start(1000);
  return () => new Promise((resolve) => { recorder.onstop = () => resolve(new Blob(chunks, { type: 'video/webm' })); recorder.stop(); });
}
