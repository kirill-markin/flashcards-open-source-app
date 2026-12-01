import { HttpError } from "../../shared/errors";

const mpeg1Layer3BitratesKbps = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0];
const mpeg2Layer3BitratesKbps = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0];
const mpeg1SampleRatesHz = [44_100, 48_000, 32_000, 0];
const id3v2HeaderBytes = 10;
const id3v1TagBytes = 128;

function invalidMp3(reason: string): HttpError {
  return new HttpError(
    415,
    `Cannot import this audio as MP3: ${reason}. Export a playable MP3 and try again.`,
    "MEDIA_ASSET_MP3_INVALID",
  );
}

function readAudioStart(bytes: Buffer): number {
  if (bytes.toString("latin1", 0, 3) !== "ID3") {
    return 0;
  }
  const version = bytes[3];
  if (bytes.length < id3v2HeaderBytes || version < 2 || version > 4 || bytes[4] === 0xff) {
    throw invalidMp3("invalid ID3 tag header");
  }
  let size = 0;
  for (const field of bytes.subarray(6, id3v2HeaderBytes)) {
    if (field >= 0x80) {
      throw invalidMp3("invalid ID3 tag size");
    }
    size = size * 128 + field;
  }
  const tagEnd = id3v2HeaderBytes + size;
  if (version === 4 && (bytes[5] & 0x10) !== 0) {
    if (bytes.toString("latin1", tagEnd, tagEnd + 3) !== "3DI") {
      throw invalidMp3("missing ID3 tag footer");
    }
    return tagEnd + id3v2HeaderBytes;
  }
  return tagEnd;
}

function readLayer3FrameSize(bytes: Buffer, offset: number): number {
  const version = (bytes[offset + 1] >> 3) & 3;
  const layer = (bytes[offset + 1] >> 1) & 3;
  if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xe0) !== 0xe0 || version === 1 || layer !== 1) {
    throw invalidMp3(`expected an MPEG Layer III frame at byte ${offset}`);
  }
  const mpeg1 = version === 3;
  const bitrateIndex = bytes[offset + 2] >> 4;
  const bitrateKbps = (mpeg1 ? mpeg1Layer3BitratesKbps : mpeg2Layer3BitratesKbps)[bitrateIndex];
  const sampleRateIndex = (bytes[offset + 2] >> 2) & 3;
  const sampleRateHz = mpeg1SampleRatesHz[sampleRateIndex] / (mpeg1 ? 1 : version === 2 ? 2 : 4);
  if (bitrateKbps === 0 || sampleRateHz === 0) {
    throw invalidMp3(`unsupported Layer III bitrate or sample rate at byte ${offset}`);
  }
  const paddingBytes = (bytes[offset + 2] >> 1) & 1;
  return Math.floor((mpeg1 ? 144_000 : 72_000) * bitrateKbps / sampleRateHz) + paddingBytes;
}

function isVariableBitrateTagFrame(bytes: Buffer, offset: number, end: number): boolean {
  const mpeg1 = ((bytes[offset + 1] >> 3) & 3) === 3;
  const mono = (bytes[offset + 3] >> 6) === 3;
  const xingSideInfoBytes = mpeg1 ? [32, 17] : [17, 9];
  const xingOffset = offset + 4 + xingSideInfoBytes[mono ? 1 : 0];
  const xingTag = bytes.toString("latin1", xingOffset, Math.min(xingOffset + 4, end));
  const vbriOffset = offset + 4 + 32;
  return xingTag === "Xing" || xingTag === "Info"
    || bytes.toString("latin1", vbriOffset, Math.min(vbriOffset + 4, end)) === "VBRI";
}

export function assertMp3Audio(bytes: Buffer): void {
  const start = readAudioStart(bytes);
  const id3v1Start = bytes.length - id3v1TagBytes;
  const end = id3v1Start >= start && bytes.toString("latin1", id3v1Start, id3v1Start + 3) === "TAG"
    ? id3v1Start
    : bytes.length;
  if (start >= end) {
    throw invalidMp3("the file contains no audio frames");
  }
  // Walk real frame boundaries so an ID3 tag or a sync word alone cannot identify an MP3.
  for (let offset = start; offset < end;) {
    if (end - offset < 4) {
      throw invalidMp3(`incomplete frame header at byte ${offset}`);
    }
    const frameSize = readLayer3FrameSize(bytes, offset);
    const nextOffset = offset + frameSize;
    if (nextOffset > end) {
      throw invalidMp3(`truncated audio frame at byte ${offset}`);
    }
    if (offset === start && nextOffset === end && isVariableBitrateTagFrame(bytes, offset, end)) {
      throw invalidMp3("the file has metadata but no audio frames");
    }
    offset = nextOffset;
  }
}
