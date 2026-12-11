import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import type { UploadableDocumentType } from '@rh-sti/shared';

import { apiGetBlob } from '../../lib/api';
import type { WireDocumentMetadata } from '../../features/applications/types';
import { ErrorPanel, LoadingPanel } from '../ui/feedback';

/**
 * One stored upload, as a URL this browser may draw or open.
 *
 * The bytes endpoint takes a bearer header and re-runs the ownership check, so there is no way to
 * display a photograph or a signature except to fetch it the way every other request is made; the
 * path that comes back in `contentPath` is an API path, never something to put in a `src`, which is
 * why this hook - not the caller - is the place where bytes become a URL.
 *
 * The object URL is made inside the effect and revoked by that effect's own cleanup, which is the
 * only ordering that survives a StrictMode double mount. Made during render instead, the discarded
 * render would create a second URL that nothing ever revokes, and the student's photograph would
 * keep a live handle in the browser for the rest of the session - precisely the leak this file
 * exists to avoid.
 *
 * The preview and the print sheet take their picture from here rather than each fetching one, so
 * what the desk looks at and what comes out of the printer are the same bytes from the same
 * request; a second query with its own key would be a second download, and a card whose preview is
 * not its printout is the bug this avoids.
 */
export type DocumentImageState = 'missing' | 'loading' | 'error' | 'ready';

export function useDocumentObjectUrl(contentPath: string | null): {
  readonly url: string | null;
  readonly state: DocumentImageState;
  readonly error: unknown;
} {
  const bytes = useQuery({
    queryKey: ['document-bytes', contentPath],
    queryFn: () => (contentPath === null ? Promise.resolve(null) : apiGetBlob(contentPath)),
    // A reviewer who opens and closes the same application twice in a minute should not
    // re-download the image; an hour is long enough to care about and short enough to refresh.
    staleTime: 60 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
    enabled: contentPath !== null,
  });

  const blob = bytes.data;

  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!blob) {
      setUrl(null);
      return;
    }

    const created = URL.createObjectURL(blob);
    setUrl(created);

    // Also the moment a replaced upload arrives: the old handle goes, the new one is made by
    // the next run of this effect.
    return () => URL.revokeObjectURL(created);
  }, [blob]);

  const state: DocumentImageState =
    contentPath === null
      ? 'missing'
      : bytes.isPending
        ? 'loading'
        : bytes.isError
          ? 'error'
          : url
            ? 'ready'
            : 'missing';

  return { url, state, error: bytes.error };
}

function AuthorizedImage({
  contentPath,
  alt,
  objectFit,
  isPdf = false,
}: {
  contentPath: string;
  alt: string;
  objectFit: 'contain' | 'cover';
  /** A PDF is opened, not drawn: an `<img>` has no page to show it. */
  isPdf?: boolean;
}): ReactNode {
  const { url, state, error } = useDocumentObjectUrl(contentPath);

  const [failed, setFailed] = useState(false);

  if (state === 'loading') return <LoadingPanel label={`Loading ${alt.toLowerCase()}.`} />;
  if (state === 'error') return <ErrorPanel error={error} context={alt.toLowerCase()} />;

  // The bytes arrived but the browser refuses to draw them, or there were no bytes to draw.
  if (!url || failed) {
    return (
      <p className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-warning">
        The stored image could not be displayed.
      </p>
    );
  }

  if (isPdf) {
    return (
      <a
        href={url}
        target="_blank"
        rel="noreferrer"
        className="w-fit rounded-md border border-brand-100 bg-surface px-4 py-2 text-sm font-semibold text-brand-700 transition-colors hover:bg-brand-50"
      >
        Open {alt.toLowerCase()} in a new tab
      </a>
    );
  }

  return (
    <img
      src={url}
      alt={alt}
      onError={() => setFailed(true)}
      className={`max-h-72 w-full rounded-md border border-hairline bg-surface-muted ${
        objectFit === 'contain' ? 'object-contain' : 'object-cover'
      }`}
    />
  );
}

const DOCUMENT_IMAGE_LABELS: Record<UploadableDocumentType, string> = {
  photo: 'Photograph',
  signature: 'Signature',
  affidavit: 'Affidavit of loss',
};

export function DocumentImage({
  document,
  kind,
  showMeta = true,
}: {
  document: WireDocumentMetadata | null;
  kind: UploadableDocumentType;
  /**
   * Print the stored version and its pixels beside the label.
   *
   * Off on the card desk, which ruled on 2026-11-23 that the operator needs to see the picture and not
   * its row: the desk prints from these bytes whatever their size, and the version number is a thing to
   * check when a file has just been replaced - which no longer happens here.
   */
  showMeta?: boolean;
}): ReactNode {
  const label = DOCUMENT_IMAGE_LABELS[kind];
  const isPdf = document?.mimeType === 'application/pdf';

  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="flex items-center justify-between gap-2 text-sm font-semibold text-ink">
        <span>{label}</span>
        {document && showMeta ? (
          <span className="text-xs font-normal text-ink-muted">
            v{document.version} &middot;{' '}
            {isPdf ? 'PDF' : `${document.widthPx}&times;${document.heightPx}`}
          </span>
        ) : null}
      </figcaption>

      {document ? (
        <AuthorizedImage
          contentPath={document.contentPath}
          alt={label}
          objectFit={kind === 'photo' ? 'cover' : 'contain'}
          isPdf={isPdf}
        />
      ) : (
        <p className="rounded-md border border-dashed border-hairline bg-surface-muted p-4 text-sm text-ink-muted">
          Nothing has been uploaded for this yet.
        </p>
      )}
    </figure>
  );
}
