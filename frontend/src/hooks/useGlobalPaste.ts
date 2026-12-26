import { useEffect, useRef } from 'react';

interface GlobalPasteHandlers {
  enabled: boolean;
  onPasteText: (text: string) => void;
  onPasteFiles: (files: File[]) => void;
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return Boolean(target.closest('[contenteditable="true"]'));
}

export function useGlobalPaste({ enabled, onPasteText, onPasteFiles }: GlobalPasteHandlers) {
  const textRef = useRef(onPasteText);
  const filesRef = useRef(onPasteFiles);
  textRef.current = onPasteText;
  filesRef.current = onPasteFiles;

  useEffect(() => {
    if (!enabled) return;

    const handlePaste = (event: ClipboardEvent) => {
      if (isEditableTarget(event.target) || isEditableTarget(document.activeElement)) {
        return;
      }
      const cd = event.clipboardData;
      if (!cd) return;

      // Prioritize pasted images/screenshots or files
      const pastedFiles: File[] = [];
      for (const item of Array.from(cd.items || [])) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) {
            // Give anonymous clipboard screenshots readable timestamped filenames
            if (f.type.startsWith('image/') && (!f.name || f.name === 'image.png')) {
              const ext = f.type.split('/')[1]?.split('+')[0] || 'png';
              const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
              pastedFiles.push(new File([f], `screenshot-${stamp}.${ext}`, { type: f.type }));
            } else {
              pastedFiles.push(f);
            }
          }
        }
      }

      if (pastedFiles.length > 0) {
        event.preventDefault();
        filesRef.current(pastedFiles);
        return;
      }

      const text = cd.getData('text/plain');
      if (text && text.trim().length > 0) {
        event.preventDefault();
        textRef.current(text);
      }
    };

    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [enabled]);
}
