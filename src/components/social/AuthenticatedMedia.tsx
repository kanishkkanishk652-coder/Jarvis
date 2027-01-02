import type { ReactNode } from 'react';
import { useState } from 'react';
import {
  downloadAuthenticatedMedia,
  useAuthenticatedMediaUrl,
} from '../../lib/authenticatedMedia';

export function AuthenticatedVideo({
  src,
  className = '',
  controls = true,
}: {
  src: string | null | undefined;
  className?: string;
  controls?: boolean;
}) {
  const { src: resolvedSrc, loading, error } = useAuthenticatedMediaUrl(src);

  if (loading) {
    return (
      <div
        className={`flex items-center justify-center bg-black/80 text-on-surface-variant font-mono text-[11px] rounded ${className}`}
      >
        Loading authenticated video…
      </div>
    );
  }
  if (error || !resolvedSrc) {
    return (
      <div
        role="alert"
        className={`flex items-center justify-center bg-black/80 text-error font-body text-[11px] px-3 py-2 text-center rounded ${className}`}
      >
        {error || 'Video unavailable.'}
      </div>
    );
  }
  return <video src={resolvedSrc} controls={controls} className={className} />;
}

export function AuthenticatedAudio({
  src,
  className = '',
  controls = true,
}: {
  src: string | null | undefined;
  className?: string;
  controls?: boolean;
}) {
  const { src: resolvedSrc, loading, error } = useAuthenticatedMediaUrl(src);

  if (loading) {
    return (
      <span className="font-mono text-[11px] text-on-surface-variant">
        Loading audio track…
      </span>
    );
  }
  if (error || !resolvedSrc) {
    return (
      <span role="alert" className="font-body text-[11px] text-error">
        {error || 'Audio unavailable.'}
      </span>
    );
  }
  return <audio src={resolvedSrc} controls={controls} className={className} />;
}

export function AuthenticatedImage({
  src,
  alt,
  className = '',
}: {
  src: string | null | undefined;
  alt: string;
  className?: string;
}) {
  const { src: resolvedSrc, loading, error } = useAuthenticatedMediaUrl(src);

  if (loading) {
    return (
      <div
        aria-label={alt}
        className={`flex items-center justify-center bg-surface-container-low text-on-surface-variant font-mono text-[10px] rounded ${className}`}
      >
        Loading…
      </div>
    );
  }
  if (error || !resolvedSrc) {
    return (
      <div
        role="alert"
        className={`flex items-center justify-center bg-surface-container-low text-error font-body text-[10px] px-2 text-center rounded ${className}`}
      >
        {error || 'Image unavailable'}
      </div>
    );
  }
  return <img src={resolvedSrc} alt={alt} className={className} />;
}

export function AuthenticatedDownloadButton({
  url,
  fileName,
  className = '',
  children,
}: {
  url: string;
  fileName: string;
  className?: string;
  children: ReactNode;
}) {
  const [downloading, setDownloading] = useState(false);
  const [downloadError, setDownloadError] = useState<string | null>(null);

  const handleClick = async () => {
    if (downloading) return;
    setDownloading(true);
    setDownloadError(null);
    try {
      await downloadAuthenticatedMedia(url, fileName);
    } catch (err) {
      setDownloadError(err instanceof Error ? err.message : 'Download failed.');
    } finally {
      setDownloading(false);
    }
  };

  return (
    <span className="inline-flex flex-col gap-0.5">
      <button
        type="button"
        disabled={downloading}
        onClick={() => void handleClick()}
        className={`${className} disabled:opacity-50 cursor-pointer`}
      >
        {downloading ? 'Downloading…' : children}
      </button>
      {downloadError && (
        <span role="alert" className="font-body text-[10px] text-error">
          {downloadError}
        </span>
      )}
    </span>
  );
}
