export interface DiffLine {
  type: "added" | "removed" | "normal";
  content: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}
