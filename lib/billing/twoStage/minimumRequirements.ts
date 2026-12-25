/** J5 editor preset and limits. Frozen quotes never read the preset. */
export const STANDARD_MINIMUM_REQUIREMENTS = Object.freeze([
  "Processor: Intel Core i5 (8th Gen) or AMD Ryzen 5 3500U",
  "Memory: 8 GB RAM",
  "Storage: 256 GB SSD",
  "Operating System: Windows 11 Home",
  "System Architecture: 64-bit",
  "Display: 13.3-inch HD",
  "Graphics: Integrated graphics",
  "Webcam: 720p",
  "Wireless: Wi-Fi 5",
  "Internet Speed: 10 Mbps",
  "Audio: Built-in microphone and speakers",
  "Battery Life: 3+ hours",
]);
export const STANDARD_MINIMUM_REQUIREMENTS_TEXT = STANDARD_MINIMUM_REQUIREMENTS.join('\n');
export const MINIMUM_REQUIREMENTS_MAX_LINES = 14;
export const MINIMUM_REQUIREMENTS_MAX_LINE_LENGTH = 100;

/** Remove list markup and normalize horizontal spacing before freezing. */
export function normalizeMinimumRequirements(text: string): string[] {
  return text.split(/\r\n?|\n/u).map((line) => line
    .replace(/[ \t\u00a0]+/gu, ' ')
    .replace(/^ +| +$/gu, '')
    .replace(/^(?:[•●◦▪‣] *|[-–—*](?: +|$))/u, ''))
    .filter(Boolean);
}
