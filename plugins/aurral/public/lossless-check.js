// Can this browser decode FLAC (WebCodecs)? The answer goes in a cookie the
// server reads when a track starts: lossless FLAC if yes, AAC if not. Loaded on
// the browse page and in the player, so it is known before the first track.

const COOKIE = 'au_lossless';

// A FLAC stream header ("fLaC" + STREAMINFO: 4096-sample blocks, 44.1 kHz, stereo, 16-bit),
// which a FLAC decoder needs as its description.
function streamInfo() {
  const bytes = new Uint8Array(4 + 4 + 34);
  bytes.set([0x66, 0x4c, 0x61, 0x43, 0x80, 0x00, 0x00, 0x22]); // "fLaC", last block, STREAMINFO, 34 bytes
  const view = new DataView(bytes.buffer);
  view.setUint16(8, 4096);
  view.setUint16(10, 4096);
  // 20 bits sample rate, 3 bits channels - 1, 5 bits bits-per-sample - 1, 36 bits total samples.
  const packed = (44100n << 44n) | (1n << 41n) | (15n << 36n);
  view.setBigUint64(18, packed);
  return bytes;
}

async function flacDecodes() {
  if (typeof AudioDecoder === 'undefined') return false;
  try {
    const { supported } = await AudioDecoder.isConfigSupported({ codec: 'flac', sampleRate: 44100, numberOfChannels: 2, description: streamInfo() });
    return !!supported;
  } catch { return false; }
}

flacDecodes().then((ok) => {
  const secure = location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `${COOKIE}=${ok ? 1 : 0}; Path=/; Max-Age=2592000; SameSite=Strict${secure}`;
});
