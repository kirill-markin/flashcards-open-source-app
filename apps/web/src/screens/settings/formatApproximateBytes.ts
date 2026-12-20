type NumberFormatter = (value: number, options?: Readonly<Intl.NumberFormatOptions>) => string;

export function formatApproximateBytes(byteCount: number, formatNumberValue: NumberFormatter): string {
  const bytesPerKilobyte = 1024;
  const bytesPerMegabyte = bytesPerKilobyte * 1024;
  const bytesPerGigabyte = bytesPerMegabyte * 1024;

  if (byteCount < bytesPerKilobyte) {
    return `${formatNumberValue(byteCount)} B`;
  }

  if (byteCount < bytesPerMegabyte) {
    return `${formatNumberValue(byteCount / bytesPerKilobyte, { maximumFractionDigits: 1 })} KB`;
  }

  if (byteCount < bytesPerGigabyte) {
    return `${formatNumberValue(byteCount / bytesPerMegabyte, { maximumFractionDigits: 1 })} MB`;
  }

  return `${formatNumberValue(byteCount / bytesPerGigabyte, { maximumFractionDigits: 1 })} GB`;
}
