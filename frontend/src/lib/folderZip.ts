import { zip, type AsyncZippable } from 'fflate';

const PRECOMPRESSED_EXTS = new Set([
  'zip', 'gz', 'bz2', 'xz', '7z', 'rar', 'zst', 'tar',
  'jpg', 'jpeg', 'png', 'webp', 'gif', 'avif', 'heic',
  'mp4', 'mkv', 'webm', 'mov', 'avi', 'm4v',
  'mp3', 'aac', 'm4a', 'ogg', 'opus', 'flac',
  'pdf', 'woff2', 'dmg', 'iso',
]);

function isPrecompressed(filename: string): boolean {
  const idx = filename.lastIndexOf('.');
  if (idx < 0) return false;
  return PRECOMPRESSED_EXTS.has(filename.slice(idx + 1).toLowerCase());
}

interface FileSystemEntryLike {
  isFile: boolean;
  isDirectory: boolean;
  name: string;
}

interface FileSystemFileEntryLike extends FileSystemEntryLike {
  file: (success: (f: File) => void, error?: (err: unknown) => void) => void;
}

interface FileSystemDirectoryReaderLike {
  readEntries: (
    success: (entries: FileSystemEntryLike[]) => void,
    error?: (err: unknown) => void
  ) => void;
}

interface FileSystemDirectoryEntryLike extends FileSystemEntryLike {
  createReader: () => FileSystemDirectoryReaderLike;
}

function readAllEntries(reader: FileSystemDirectoryReaderLike): Promise<FileSystemEntryLike[]> {
  return new Promise((resolve, reject) => {
    const collected: FileSystemEntryLike[] = [];
    const step = () => {
      reader.readEntries(
        (batch) => {
          if (batch.length === 0) {
            resolve(collected);
          } else {
            collected.push(...batch);
            step();
          }
        },
        (err) => reject(err)
      );
    };
    step();
  });
}

function getFileFromEntry(entry: FileSystemFileEntryLike): Promise<File> {
  return new Promise((resolve, reject) => entry.file(resolve, reject));
}

async function collectDirectoryFiles(
  entry: FileSystemDirectoryEntryLike,
  prefix: string,
  out: AsyncZippable
): Promise<void> {
  const reader = entry.createReader();
  const children = await readAllEntries(reader);
  for (const child of children) {
    const relPath = prefix ? `${prefix}/${child.name}` : child.name;
    if (child.isFile) {
      const file = await getFileFromEntry(child as FileSystemFileEntryLike);
      const buf = new Uint8Array(await file.arrayBuffer());
      out[relPath] = [buf, { level: isPrecompressed(child.name) ? 0 : 6 }];
    } else if (child.isDirectory) {
      await collectDirectoryFiles(child as FileSystemDirectoryEntryLike, relPath, out);
    }
  }
}

function zipFolderEntry(entry: FileSystemDirectoryEntryLike): Promise<File> {
  return new Promise((resolve, reject) => {
    const tree: AsyncZippable = {};
    collectDirectoryFiles(entry, entry.name, tree)
      .then(() => {
        zip(tree, { level: 6 }, (err, data) => {
          if (err) {
            reject(err);
            return;
          }
          const copy = new Uint8Array(data.byteLength);
          copy.set(data);
          resolve(new File([copy], `${entry.name}.zip`, { type: 'application/zip' }));
        });
      })
      .catch(reject);
  });
}

export interface DroppedBatch {
  files: File[];
  folders: Array<{ name: string; prepare: () => Promise<File> }>;
}

/**
 * Extract dropped files and folders from a DragEvent's DataTransfer.
 * Folders are returned as lazy zip preparers so the UI can show progress immediately.
 */
export function extractDroppedEntries(dataTransfer: DataTransfer): DroppedBatch {
  const files: File[] = [];
  const folders: Array<{ name: string; prepare: () => Promise<File> }> = [];

  const items = Array.from(dataTransfer.items || []);
  const hasEntryApi = items.some(
    (item) => typeof (item as DataTransferItem & { webkitGetAsEntry?: () => unknown }).webkitGetAsEntry === 'function'
  );

  if (!hasEntryApi) {
    return { files: Array.from(dataTransfer.files || []), folders: [] };
  }

  for (const item of items) {
    if (item.kind !== 'file') continue;
    const entry = (
      item as DataTransferItem & { webkitGetAsEntry?: () => FileSystemEntryLike | null }
    ).webkitGetAsEntry?.();
    if (!entry) {
      const f = item.getAsFile();
      if (f) files.push(f);
      continue;
    }
    if (entry.isDirectory) {
      const dirEntry = entry as unknown as FileSystemDirectoryEntryLike;
      folders.push({
        name: `${dirEntry.name}.zip`,
        prepare: () => zipFolderEntry(dirEntry),
      });
    } else if (entry.isFile) {
      const f = item.getAsFile();
      if (f) files.push(f);
    }
  }

  return { files, folders };
}
