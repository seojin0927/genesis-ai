import { FileSystemService } from "../filesystem/fileSystemService";
import { PathResolver } from "../filesystem/pathResolver";

const PRIVATE_DIRECTORY = ".genesis";
const PRIVATE_GITIGNORE = `${PRIVATE_DIRECTORY}/.gitignore`;

export async function ensurePrivateProjectStateDirectory(
  projectRoot: string
): Promise<string> {
  const directory = PathResolver.resolvePath(PRIVATE_DIRECTORY, projectRoot);
  await FileSystemService.mkdir(directory);

  const ignorePath = PathResolver.resolvePath(PRIVATE_GITIGNORE, projectRoot);
  try {
    await FileSystemService.readFile(ignorePath);
  } catch {
    await FileSystemService.writeFile(ignorePath, "*\n");
  }
  return directory;
}
