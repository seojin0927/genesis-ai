import { invoke } from "@tauri-apps/api/core";

export interface FileEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: u64;
}

type u64 = number;

export interface FileNode {
  name: string;
  path: string;
  is_dir: boolean;
  children?: FileNode[];
}

export interface GrepResult {
  file_path: string;
  line_number: number;
  content: string;
}

export class FileSystemService {
  // [CV-04] Per-path lock queue: array of resolver functions ensures strict
  // sequential execution without the race between `await` and `Map.set`.
  private static fileLockQueues = new Map<string, Array<() => void>>();

  private static lockKey(path: string): string {
    return path.replace(/\\/g, '/').toLowerCase();
  }

  private static async runWithLock<T>(path: string, operation: () => Promise<T>): Promise<T> {
    const key = this.lockKey(path);
    return new Promise<T>((resolve, reject) => {
      const execute = async () => {
        try {
          resolve(await operation());
        } catch (err) {
          reject(err);
        } finally {
          // Remove self and wake next waiter
          const queue = this.fileLockQueues.get(key);
          if (queue) {
            queue.shift();
            if (queue.length > 0) {
              queue[0]();
            } else {
              this.fileLockQueues.delete(key);
            }
          }
        }
      };

      if (!this.fileLockQueues.has(key)) {
        this.fileLockQueues.set(key, [execute]);
        execute();
      } else {
        this.fileLockQueues.get(key)!.push(execute);
      }
    });
  }
  /**
   * Opens the native folder picker and returns the selected path
   */
  static async selectDirectory(): Promise<string | null> {
    try {
      return await invoke<string | null>("select_directory");
    } catch (error) {
      console.error("selectDirectory failed:", error);
      throw error;
    }
  }

  /**
   * Reads the content of a file
   */
  static async readFile(path: string): Promise<string> {
    return await invoke<string>("read_file", { path });
  }

  /**
   * Writes/overwrites a file with content (Locked)
   */
  static async writeFile(path: string, content: string): Promise<void> {
    return this.runWithLock(path, async () => {
      return await invoke<void>("write_file", { path, content });
    });
  }

  /**
   * Creates an empty file (Locked)
   */
  static async createFile(path: string): Promise<void> {
    return this.runWithLock(path, async () => {
      return await invoke<void>("create_file", { path });
    });
  }

  /**
   * Deletes a file or directory recursively (Locked)
   */
  static async deleteFile(path: string): Promise<void> {
    return this.runWithLock(path, async () => {
      return await invoke<void>("delete_file", { path });
    });
  }

  /**
   * Renames a file or directory (Locked on oldPath) [CV-11]
   */
  static async renameFile(oldPath: string, newPath: string): Promise<void> {
    return this.runWithLock(oldPath, async () => {
      return await invoke<void>("rename_file", { oldPath, newPath });
    });
  }

  /**
   * Moves a file or directory to a new path (Locked on oldPath) [CV-11]
   */
  static async moveFile(oldPath: string, newPath: string): Promise<void> {
    return this.runWithLock(oldPath, async () => {
      return await invoke<void>("move_file", { oldPath, newPath });
    });
  }

  /**
   * Creates a directory recursively
   */
  static async mkdir(path: string): Promise<void> {
    return await invoke<void>("mkdir", { path });
  }

  /**
   * List immediate children of a folder
   */
  static async listDirectory(path: string): Promise<FileEntry[]> {
    return await invoke<FileEntry[]>("list_directory", { path });
  }

  /**
   * Recursively scans a directory and builds a node tree
   */
  static async scanDirectory(path: string): Promise<FileNode> {
    return await invoke<FileNode>("scan_directory", { path });
  }

  /**
   * Search for files by name containment (wildcard style)
   */
  static async searchFiles(projectRoot: string, query: string): Promise<string[]> {
    return await invoke<string[]>("search_files", { projectRoot, query });
  }

  /**
   * Greps for text within files recursively
   */
  static async grepSearch(projectRoot: string, query: string): Promise<GrepResult[]> {
    return await invoke<GrepResult[]>("grep_search", { projectRoot, query });
  }
}
