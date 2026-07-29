// File icon and color utilities for the Project Explorer
// Maps file extensions to Lucide-compatible icon names and Tailwind CSS color classes

export interface FileIconDef {
  color: string;       // Tailwind text color class
  bgColor: string;     // Tailwind bg color for badge
  label: string;       // Short display label (e.g. "TS", "PY")
}

const EXT_MAP: Record<string, FileIconDef> = {
  // TypeScript / JavaScript
  ts:    { color: "text-blue-500",    bgColor: "bg-blue-500/10",    label: "TS" },
  tsx:   { color: "text-sky-500",     bgColor: "bg-sky-500/10",     label: "TSX" },
  js:    { color: "text-yellow-400",  bgColor: "bg-yellow-400/10",  label: "JS" },
  jsx:   { color: "text-yellow-500",  bgColor: "bg-yellow-500/10",  label: "JSX" },
  mjs:   { color: "text-yellow-400",  bgColor: "bg-yellow-400/10",  label: "MJS" },
  cjs:   { color: "text-yellow-400",  bgColor: "bg-yellow-400/10",  label: "CJS" },

  // Markup / Web
  html:  { color: "text-orange-500",  bgColor: "bg-orange-500/10",  label: "HTML" },
  htm:   { color: "text-orange-500",  bgColor: "bg-orange-500/10",  label: "HTML" },
  css:   { color: "text-indigo-500",  bgColor: "bg-indigo-500/10",  label: "CSS" },
  scss:  { color: "text-pink-500",    bgColor: "bg-pink-500/10",    label: "SCSS" },
  sass:  { color: "text-pink-500",    bgColor: "bg-pink-500/10",    label: "SASS" },
  less:  { color: "text-purple-500",  bgColor: "bg-purple-500/10",  label: "LESS" },
  svg:   { color: "text-green-500",   bgColor: "bg-green-500/10",   label: "SVG" },

  // Data / Config
  json:  { color: "text-amber-400",   bgColor: "bg-amber-400/10",   label: "JSON" },
  jsonc: { color: "text-amber-400",   bgColor: "bg-amber-400/10",   label: "JSON" },
  yaml:  { color: "text-rose-400",    bgColor: "bg-rose-400/10",    label: "YAML" },
  yml:   { color: "text-rose-400",    bgColor: "bg-rose-400/10",    label: "YAML" },
  toml:  { color: "text-orange-400",  bgColor: "bg-orange-400/10",  label: "TOML" },
  xml:   { color: "text-orange-400",  bgColor: "bg-orange-400/10",  label: "XML" },
  env:   { color: "text-green-400",   bgColor: "bg-green-400/10",   label: "ENV" },
  ini:   { color: "text-gray-400",    bgColor: "bg-gray-400/10",    label: "INI" },

  // Docs
  md:    { color: "text-slate-400",   bgColor: "bg-slate-400/10",   label: "MD" },
  mdx:   { color: "text-slate-500",   bgColor: "bg-slate-500/10",   label: "MDX" },
  txt:   { color: "text-zinc-400",    bgColor: "bg-zinc-400/10",    label: "TXT" },
  pdf:   { color: "text-red-500",     bgColor: "bg-red-500/10",     label: "PDF" },

  // Systems Languages
  rs:    { color: "text-orange-600",  bgColor: "bg-orange-600/10",  label: "RS" },
  go:    { color: "text-cyan-500",    bgColor: "bg-cyan-500/10",    label: "GO" },
  py:    { color: "text-blue-400",    bgColor: "bg-blue-400/10",    label: "PY" },
  rb:    { color: "text-red-500",     bgColor: "bg-red-500/10",     label: "RB" },
  java:  { color: "text-orange-500",  bgColor: "bg-orange-500/10",  label: "JAVA" },
  kt:    { color: "text-purple-500",  bgColor: "bg-purple-500/10",  label: "KT" },
  swift: { color: "text-orange-500",  bgColor: "bg-orange-500/10",  label: "SWIFT" },
  cpp:   { color: "text-blue-600",    bgColor: "bg-blue-600/10",    label: "C++" },
  c:     { color: "text-blue-500",    bgColor: "bg-blue-500/10",    label: "C" },
  h:     { color: "text-blue-400",    bgColor: "bg-blue-400/10",    label: "H" },
  cs:    { color: "text-green-600",   bgColor: "bg-green-600/10",   label: "C#" },
  php:   { color: "text-violet-500",  bgColor: "bg-violet-500/10",  label: "PHP" },

  // Build / Config tools
  lock:  { color: "text-zinc-400",    bgColor: "bg-zinc-400/10",    label: "LOCK" },
  sh:    { color: "text-green-500",   bgColor: "bg-green-500/10",   label: "SH" },
  bash:  { color: "text-green-500",   bgColor: "bg-green-500/10",   label: "BASH" },
  ps1:   { color: "text-blue-500",    bgColor: "bg-blue-500/10",    label: "PS1" },
  bat:   { color: "text-zinc-400",    bgColor: "bg-zinc-400/10",    label: "BAT" },

  // Media / Images
  png:   { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "PNG" },
  jpg:   { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "JPG" },
  jpeg:  { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "JPG" },
  gif:   { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "GIF" },
  webp:  { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "WEBP" },
  ico:   { color: "text-purple-400",  bgColor: "bg-purple-400/10",  label: "ICO" },
};

/**
 * Returns the icon definition for the given filename.
 * Falls back to a neutral default for unknown extensions.
 */
export function getFileIcon(filename: string): FileIconDef {
  const dotIdx = filename.lastIndexOf(".");
  if (dotIdx !== -1) {
    const ext = filename.slice(dotIdx + 1).toLowerCase();
    if (EXT_MAP[ext]) return EXT_MAP[ext];
  }
  return { color: "text-zinc-400", bgColor: "bg-zinc-400/10", label: "FILE" };
}
