import { Fragment } from 'react';
import { folderLabel, flattenFolders, type Folder } from '@/lib/mail';

/** Folder chain from the mailbox root down to the given folder. */
export function folderPath(tree: Folder[], folderId: string): Folder[] {
  const all = flattenFolders(tree);
  const byId = new Map(all.map((f) => [f.id, f]));
  const path: Folder[] = [];
  for (let current = byId.get(folderId); current && path.length < 50;) {
    path.unshift(current);
    current = current.parent_id ? byId.get(current.parent_id) : undefined;
  }
  return path;
}

/**
 * Discreet breadcrumb next to the mailbox name: "(Cliente 1 / Financeiro)".
 * Upper levels are clickable; nothing is shown at the mailbox root.
 */
export function MailLocation({
  path,
  extra,
  onOpen,
}: {
  path: Folder[];
  extra?: string;
  onOpen: (folderId: string) => void;
}) {
  if (!path.length && !extra) return null;
  const full = [...path.map(folderLabel), ...(extra ? [extra] : [])].join(' / ');
  return (
    <span
      className="min-w-0 truncate text-sm font-normal text-muted-foreground"
      title={full}
      aria-label={'Local: ' + full}
    >
      (
      {path.map((folder, index) => (
        <Fragment key={folder.id}>
          {index > 0 && ' / '}
          {index < path.length - 1 ? (
            <button
              type="button"
              className="rounded-sm hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              onClick={() => onOpen(folder.id)}
            >
              {folderLabel(folder)}
            </button>
          ) : (
            <span className="text-foreground/70">{folderLabel(folder)}</span>
          )}
        </Fragment>
      ))}
      {extra && (
        <>
          {path.length > 0 && ' / '}
          <span className="text-foreground/70">{extra}</span>
        </>
      )}
      )
    </span>
  );
}
