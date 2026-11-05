import { useEffect, useState } from 'react';
import type { ReactNode } from 'react';
import { useQuery } from '@tanstack/react-query';

import { apiGetBlob } from '../../lib/api';
import type { WireDocumentMetadata } from '../../features/applications/types';
import { ErrorPanel, LoadingPanel } from '../ui/feedback';

/**
 * A stored photograph or signature, shown to someone who is allowed to see it.
 *
 * `src` is not an option: the bytes endpoint takes a bearer header and re-runs the ownership
 * check, so the only way to display one is to fetch it the same way every other request is
 * made.
 *
 * The object URL is made inside the effect and revoked by that effect's own cleanup, which is
 * the only ordering that survives a StrictMode double mount. Made during render instead, the
 * discarded render would create a second URL that nothing ever revokes, and the student's
 * photograph would keep a live handle in the browser for the rest of the session - precisely
 * the leak this component exists to avoid.
 */
function AuthorizedImage({
  contentPath,
  alt,
  objectFit,
}: {
  contentPath: string;
  alt: string;
  objectFit: 'contain' | 'cover';
}): ReactNode {
  const bytes = useQuery({
    queryKey: ['document-bytes', contentPath],
    queryFn: () => apiGetBlob(contentPath),
    // A reviewer who opens and closes the same application twice in a minute should not
    // re-download the image; an hour is long enough to care about and short enough to refresh.
    staleTime: 60 * 60 * 1000,
    gcTime: 60 * 60 * 1000,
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

  const [failed, setFailed] = useState(false);

  if (bytes.isPending) return <LoadingPanel label={`Loading ${alt.toLowerCase()}.`} />;
  if (bytes.isError) return <ErrorPanel error={bytes.error} context={alt.toLowerCase()} />;

  // The bytes arrived but the browser refuses to draw them, or there were no bytes to draw.
  if (!url || failed) {
    return (
      <p className="rounded-md border border-amber-200 bg-amber-50 p-4 text-sm text-warning">
        The stored image could not be displayed.
      </p>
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

export function DocumentImage({
  document,
  kind,
}: {
  document: WireDocumentMetadata | null;
  kind: 'photo' | 'signature';
}): ReactNode {
  const label = kind === 'photo' ? 'Photograph' : 'Signature';

  return (
    <figure className="flex flex-col gap-2">
      <figcaption className="flex items-center justify-between gap-2 text-sm font-semibold text-ink">
        <span>{label}</span>
        {document ? (
          <span className="text-xs font-normal text-ink-muted">
            v{document.version} &middot; {document.widthPx}&times;{document.heightPx}
          </span>
        ) : null}
      </figcaption>

      {document ? (
        <AuthorizedImage
          contentPath={document.contentPath}
          alt={label}
          objectFit={kind === 'photo' ? 'cover' : 'contain'}
        />
      ) : (
        <p className="rounded-md border border-dashed border-hairline bg-surface-muted p-4 text-sm text-ink-muted">
          Nothing has been uploaded for this yet.
        </p>
      )}
    </figure>
  );
}
